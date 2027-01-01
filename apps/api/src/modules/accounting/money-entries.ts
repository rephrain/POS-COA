import { moneyEntries, withTenant, type Database, type Transaction } from '@pos/db';
import {
  API_PREFIX,
  createMoneyEntrySchema,
  datedQuerySchema,
  idempotencyHeadersSchema,
  listResponseSchema,
  moneyEntrySchema,
  reverseSchema,
  updateMoneyEntrySchema,
  versionSchema,
  type MoneyKind,
} from '@pos/shared';
import { and, getTableColumns, desc, eq, gte, lte, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { z } from 'zod';
import { idParams, requireAuth } from '../../access.ts';
import { assertDecimals } from '../../amounts.ts';
import type { Auth } from '../../app.ts';
import { writeAudit } from '../../audit.ts';
import { AppError, assertVersion, onDuplicate } from '../../errors.ts';
import { runOnce } from '../../idempotency.ts';
import { toPage } from '../../list.ts';
import { nextNumber } from '../../numbering.ts';
import { assertCredit, lockSupplier } from '../purchasing/payables.ts';
import { assertOpen, holdInvoice } from '../sales/receivables.ts';
import { loadTenantSettings, openingDate, requireGoLive } from '../tenancy/settings.ts';
import { assertDue } from './tax-settlements.ts';
import { checkEvent, post, reverse } from './posting/engine.ts';
import type { PostingEvents } from './posting/rules.ts';

type Entry = typeof moneyEntries.$inferSelect;
type Fields = z.infer<typeof createMoneyEntrySchema>;

const NUMBER_PREFIX: Record<MoneyKind, string> = {
  expense: 'EXP',
  cash_transfer: 'TRF',
  capital: 'CAP',
  drawings: 'DRW',
  opening_balance: 'OPM',
  supplier_refund: 'RFS',
  bad_debt: 'BDT',
  tax_payment: 'TXP',
};

/** The event to post. Each kind of money entry has a posting rule of the same name. */
function toEvent(entry: Fields): PostingEvents[MoneyKind] {
  const { kind, amount, fromAccountId, toAccountId } = entry;
  const chosen = (id: string | null) => {
    if (!id) throw new Error(`A ${kind} entry lacks an account`);
    return id;
  };
  switch (kind) {
    case 'expense':
      return { accountId: chosen(fromAccountId), expenseAccountId: chosen(toAccountId), amount };
    case 'cash_transfer':
      return { fromAccountId: chosen(fromAccountId), toAccountId: chosen(toAccountId), amount };
    case 'capital':
    case 'supplier_refund':
      return { accountId: chosen(toAccountId), amount };
    case 'bad_debt':
      return { amount };
    case 'tax_payment':
      return { bankAccountId: chosen(fromAccountId), amount };
    case 'drawings':
      return { accountId: chosen(fromAccountId), amount };
    case 'opening_balance': {
      const money = [{ accountId: chosen(toAccountId), amount }];
      return { stock: '0', money, inputTax: '0', outputTax: '0', taxDue: '0' };
    }
  }
}

/** Catches mistakes when a draft is saved. They are checked again when it is posted. */
async function checkDraft(tx: Transaction, auth: Auth, entry: Fields): Promise<Fields> {
  assertDecimals(entry.amount, (await loadTenantSettings(tx, auth.tenantId)).decimals);
  await checkEvent(tx, auth, entry.kind, toEvent(entry));
  if (entry.supplierId) await assertCredit(tx, entry.supplierId, entry.amount);
  if (entry.saleId) await assertOpen(tx, entry.saleId, entry.amount, entry.docDate);
  if (entry.taxSettlementId) await assertDue(tx, entry.taxSettlementId, entry.amount, entry.docDate);
  return entry.kind === 'opening_balance'
    ? { ...entry, docDate: await requireGoLive(tx, auth.tenantId) }
    : entry;
}

/** Holds the entry, so two requests cannot post, edit or reverse it together. */
async function lockEntry(tx: Transaction, id: string): Promise<Entry> {
  const [entry] = await tx
    .select()
    .from(moneyEntries)
    .where(eq(moneyEntries.id, id))
    .for('no key update');
  if (!entry) throw new AppError('not_found', 'Money entry not found');
  return entry;
}

function assertDraft({ status }: Entry): void {
  if (status !== 'draft') {
    throw new AppError('business_rule', 'This entry is already posted', { code: 'not_draft' });
  }
}

const memo = (number: string, note: string) => (note ? `${number}: ${note}` : number);
const fieldsOf = ({ kind, docDate, amount, fromAccountId, toAccountId, supplierId, saleId, taxSettlementId, note }: Entry) => ({
  kind,
  docDate,
  amount,
  fromAccountId,
  toAccountId,
  supplierId,
  saleId,
  taxSettlementId,
  note,
});

export function registerMoneyEntries(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();
  const access = 'manage_accounting';

  app.get(
    `${API_PREFIX}/money-entries`,
    {
      config: { access },
      schema: {
        querystring: datedQuerySchema,
        response: { 200: listResponseSchema(moneyEntrySchema) },
      },
    },
    async (request) => {
      const { cursor, limit, from, to, q } = request.query;
      const { docDate, id, number, note } = moneyEntries;
      const saleNumber = sql<string | null>`(SELECT s.number FROM sales s WHERE s.id = money_entries.sale_id)`;
      const taxSettlementNumber = sql<string | null>`(SELECT t.number FROM tax_settlements t WHERE t.id = money_entries.tax_settlement_id)`;
      const rows = await withTenant(db, requireAuth(request).tenantId, (tx) =>
        tx
          .select({ ...getTableColumns(moneyEntries), saleNumber, taxSettlementNumber })
          .from(moneyEntries)
          .where(
            and(
              cursor
                ? sql`(${docDate}, ${id}) < (SELECT c.doc_date, c.id FROM money_entries c WHERE c.id = ${cursor})`
                : undefined,
              from ? gte(docDate, from) : undefined,
              to ? lte(docDate, to) : undefined,
              q
                ? sql`position(lower(${q}) in lower(concat_ws(' ', ${number}, ${note}, ${saleNumber}, ${taxSettlementNumber}))) > 0`
                : undefined,
            ),
          )
          .orderBy(desc(docDate), desc(id))
          .limit(limit + 1),
      );
      return toPage(rows, limit, (entry) => entry.id);
    },
  );

  app.post(
    `${API_PREFIX}/money-entries`,
    {
      config: { access },
      schema: { body: createMoneyEntrySchema, response: { 201: moneyEntrySchema } },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const created = await withTenant(db, auth.tenantId, async (tx) => {
        const input = await checkDraft(tx, auth, request.body);
        const [row] = await tx
          .insert(moneyEntries)
          .values({ ...input, tenantId: auth.tenantId, createdBy: auth.userId })
          .returning();
        if (!row) throw new Error('Money entry was not created');
        await writeAudit(tx, auth, {
          action: 'create',
          entity: 'money_entries',
          entityId: row.id,
          after: input,
        });
        return row;
      });
      return reply.status(201).send(created);
    },
  );

  app.patch(
    `${API_PREFIX}/money-entries/:id`,
    {
      config: { access },
      schema: {
        params: idParams,
        body: updateMoneyEntrySchema,
        response: { 200: moneyEntrySchema },
      },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { version, ...fields } = request.body;
      return withTenant(db, auth.tenantId, async (tx) => {
        const before = await lockEntry(tx, request.params.id);
        assertDraft(before);
        assertVersion(before, version);
        const input = await checkDraft(tx, auth, fields);
        const [after] = await tx
          .update(moneyEntries)
          .set({ ...input, version: version + 1 })
          .where(eq(moneyEntries.id, before.id))
          .returning();
        if (!after) throw new Error('Money entry was not updated');
        await writeAudit(tx, auth, {
          action: 'update',
          entity: 'money_entries',
          entityId: before.id,
          before: fieldsOf(before),
          after: input,
        });
        return after;
      });
    },
  );

  app.post(
    `${API_PREFIX}/money-entries/:id/post`,
    {
      config: { access },
      schema: {
        params: idParams,
        headers: idempotencyHeadersSchema,
        body: versionSchema,
        response: { 200: moneyEntrySchema },
      },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => {
        const entry = await lockEntry(tx, request.params.id);
        assertDraft(entry);
        assertVersion(entry, request.body.version);
        const { id, kind } = entry;
        const isOpening = kind === 'opening_balance';
        if (entry.supplierId) await assertCredit(tx, entry.supplierId, entry.amount);
        // Again, because a payment since the draft leaves less to write off.
        const invoice = entry.saleId && (await assertOpen(tx, entry.saleId, entry.amount, entry.docDate));
        const settled =
          entry.taxSettlementId && (await assertDue(tx, entry.taxSettlementId, entry.amount, entry.docDate));
        const date = isOpening ? await openingDate(tx, auth.tenantId) : entry.docDate;
        const number = await nextNumber(tx, auth, NUMBER_PREFIX[kind], Number(date.slice(0, 4)));
        await post(tx, auth, kind, toEvent(entry), {
          id,
          date,
          memo: memo(number, [invoice && invoice.number, settled, entry.note].filter(Boolean).join(', ')),
          ...(entry.supplierId && { supplierId: entry.supplierId }),
          ...(invoice && { customerId: invoice.customerId }),
        });
        const [posted] = await onDuplicate(
          'This account already has an opening balance',
          tx
            .update(moneyEntries)
            .set({
              status: 'posted',
              number,
              docDate: date,
              postedAt: sql`now()`,
              version: entry.version + 1,
            })
            .where(eq(moneyEntries.id, id))
            .returning(),
        );
        if (!posted) throw new Error('Money entry was not posted');
        await writeAudit(tx, auth, {
          action: 'post',
          entity: 'money_entries',
          entityId: id,
          after: { number },
        });
        return { status: 200, body: posted };
      });
      return body;
    },
  );

  // Returns the reversal, a document of its own that points to the original.
  app.post(
    `${API_PREFIX}/money-entries/:id/reverse`,
    {
      config: { access },
      schema: {
        params: idParams,
        headers: idempotencyHeadersSchema,
        body: reverseSchema,
        response: { 201: moneyEntrySchema },
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => {
        const original = await lockEntry(tx, request.params.id);
        if (original.status !== 'posted' || original.reversesId) {
          throw new AppError('business_rule', 'Only a posted entry can be reversed, and only once', {
            code: 'not_reversible',
          });
        }
        const { id, kind, docDate } = original;
        const { today } = await loadTenantSettings(tx, auth.tenantId);
        // An opening balance is undone on its own date, as if it had never been there.
        const date =
          kind === 'opening_balance'
            ? docDate
            : (request.body.date ?? (today > docDate ? today : docDate));
        if (original.supplierId) await lockSupplier(tx, original.supplierId);
        if (original.saleId) await holdInvoice(tx, original.saleId);
        const number = await nextNumber(tx, auth, NUMBER_PREFIX[kind], Number(date.slice(0, 4)));
        const note = `Reversal of ${original.number ?? ''}`;
        await reverse(tx, auth, kind, id, { date, memo: memo(number, note) });
        const [reversal] = await tx
          .insert(moneyEntries)
          .values({
            ...fieldsOf(original),
            tenantId: auth.tenantId,
            createdBy: auth.userId,
            docDate: date,
            note,
            number,
            status: 'posted',
            postedAt: sql`now()`,
            reversesId: id,
          })
          .returning();
        if (!reversal) throw new Error('Reversal was not created');
        await tx
          .update(moneyEntries)
          .set({ status: 'reversed', reversedById: reversal.id, version: original.version + 1 })
          .where(eq(moneyEntries.id, id));
        await writeAudit(tx, auth, {
          action: 'reverse',
          entity: 'money_entries',
          entityId: id,
          after: { reversedBy: number },
        });
        return { status: 201, body: reversal };
      });
      return reply.status(201).send(body);
    },
  );
}
