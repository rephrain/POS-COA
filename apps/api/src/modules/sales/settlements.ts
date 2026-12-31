import {
  paymentMethods,
  salePayments,
  sales,
  salesReturnRefunds,
  salesReturns,
  settlements,
  withTenant,
  type Database,
  type Transaction,
} from '@pos/db';
import {
  API_PREFIX,
  createSettlementSchema,
  datedQuerySchema,
  Decimal,
  idempotencyHeadersSchema,
  listResponseSchema,
  MAX_BANK_LINES,
  reverseSchema,
  settlementSchema,
  unsettledListSchema,
  unsettledQuerySchema,
} from '@pos/shared';
import { and, asc, desc, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { z } from 'zod';
import { idParams, requireAuth } from '../../access.ts';
import { assertDecimals } from '../../amounts.ts';
import type { Auth } from '../../app.ts';
import { writeAudit } from '../../audit.ts';
import { AppError } from '../../errors.ts';
import { runOnce } from '../../idempotency.ts';
import { toPage } from '../../list.ts';
import { nextNumber } from '../../numbering.ts';
import { post, reverse } from '../accounting/posting/engine.ts';
import { loadTenantSettings } from '../tenancy/settings.ts';

type Settlement = typeof settlements.$inferSelect;
const PREFIX = 'STL';
const memo = (number: string, note: string | null) => (note ? `${number}: ${note}` : number);

async function withNames(tx: Transaction, rows: Settlement[]) {
  const methods = await tx
    .select({ id: paymentMethods.id, name: paymentMethods.name })
    .from(paymentMethods)
    .where(inArray(paymentMethods.id, rows.map(({ methodId }) => methodId)));
  const names = new Map(methods.map(({ id, name }) => [id, name]));
  return rows.map((row) => ({ ...row, methodName: names.get(row.methodId) ?? '' }));
}

/** Payments of sales that stand, and that no payout covers yet. */
const isUnsettled = and(
  isNull(salePayments.settlementId),
  eq(sales.status, 'posted'),
  isNull(sales.reversesId),
);

/** Refunds of returns that stand, and that no payout kept back yet. */
const isUnsettledRefund = and(
  isNull(salesReturnRefunds.settlementId),
  eq(salesReturns.status, 'posted'),
  isNull(salesReturns.reversesId),
);

/** Refuses to void a sale when money of it arrived. Holds its payments, so none can be settled. */
export async function assertNotSettled(tx: Transaction, saleId: string): Promise<void> {
  const payments = await tx
    .select({ settlementId: salePayments.settlementId })
    .from(salePayments)
    .where(eq(salePayments.parentId, saleId))
    .orderBy(salePayments.id)
    .for('no key update');
  if (payments.some(({ settlementId }) => settlementId !== null)) {
    throw new AppError(
      'business_rule',
      'A payment of this sale was settled with the bank already. Use a return instead',
      { code: 'settled' },
    );
  }
}

async function settle(
  tx: Transaction,
  auth: Auth,
  input: z.infer<typeof createSettlementSchema>,
): Promise<Settlement> {
  const { methodId, bankAccountId, date, fee, paymentIds, note } = input;
  assertDecimals(fee, (await loadTenantSettings(tx, auth.tenantId)).decimals);
  // Also a method that was deactivated since, because its last payments still arrive.
  const [method] = await tx.select().from(paymentMethods).where(eq(paymentMethods.id, methodId));
  if (method?.kind !== 'clearing') {
    throw new AppError('business_rule', 'Choose a card, e-wallet or QR payment method', {
      code: 'invalid_reference',
    });
  }

  await tx
    .select({ id: salePayments.id })
    .from(salePayments)
    .where(inArray(salePayments.id, paymentIds))
    .orderBy(salePayments.id)
    .for('no key update');
  await tx
    .select({ id: salesReturnRefunds.id })
    .from(salesReturnRefunds)
    .where(inArray(salesReturnRefunds.id, paymentIds))
    .orderBy(salesReturnRefunds.id)
    .for('no key update');
  // Read after they are held, so a void or another payout that came first is seen.
  const received = await tx
    .select({ amount: salePayments.amount, madeOn: sales.docDate })
    .from(salePayments)
    .innerJoin(sales, eq(sales.id, salePayments.parentId))
    .where(and(inArray(salePayments.id, paymentIds), eq(salePayments.methodId, methodId), isUnsettled));
  const refunded = await tx
    .select({ amount: sql<string>`(-${salesReturnRefunds.amount})::text`, madeOn: salesReturns.docDate })
    .from(salesReturnRefunds)
    .innerJoin(salesReturns, eq(salesReturns.id, salesReturnRefunds.parentId))
    .where(
      and(
        inArray(salesReturnRefunds.id, paymentIds),
        eq(salesReturnRefunds.methodId, methodId),
        isUnsettledRefund,
      ),
    );
  const payments = [...received, ...refunded];
  if (payments.length < paymentIds.length) {
    throw new AppError(
      'conflict',
      'One of these payments was settled or undone meanwhile. Check the list again',
      { code: 'not_open' },
    );
  }
  if (payments.some(({ madeOn }) => madeOn > date)) {
    throw new AppError('business_rule', 'The money cannot arrive before the sale or refund', {
      code: 'invalid_date',
    });
  }
  const gross = Decimal.sum(0, ...payments.map(({ amount }) => amount));
  if (gross.lte(0)) {
    throw new AppError(
      'business_rule',
      'The refunds are not less than the payments. Settle them with a later payout',
      { code: 'wrong_amount' },
    );
  }
  if (gross.lt(fee)) {
    throw new AppError('business_rule', 'The fee is more than the payments', { code: 'wrong_amount' });
  }

  const [draft] = await tx
    .insert(settlements)
    .values({
      tenantId: auth.tenantId,
      createdBy: auth.userId,
      docDate: date,
      note,
      methodId,
      bankAccountId,
      gross: gross.toFixed(4),
      fee,
      net: gross.minus(fee).toFixed(4),
    })
    .returning();
  if (!draft) throw new Error('The settlement was not created');
  await tx
    .update(salePayments)
    .set({ settlementId: draft.id })
    .where(inArray(salePayments.id, paymentIds));
  await tx
    .update(salesReturnRefunds)
    .set({ settlementId: draft.id })
    .where(inArray(salesReturnRefunds.id, paymentIds));
  const number = await nextNumber(tx, auth, PREFIX, Number(date.slice(0, 4)));
  await post(
    tx,
    auth,
    'settlement',
    { clearingAccountId: method.accountId, bankAccountId, gross, fee },
    { id: draft.id, date, memo: memo(number, note) },
  );
  const [posted] = await tx
    .update(settlements)
    .set({ status: 'posted', number, postedAt: sql`now()` })
    .where(eq(settlements.id, draft.id))
    .returning();
  if (!posted) throw new Error('The settlement was not posted');
  await writeAudit(tx, auth, {
    action: 'post',
    entity: 'settlements',
    entityId: draft.id,
    after: { ...input, number, gross: posted.gross },
  });
  return posted;
}

/** Undoes a payout. Its payments are then waiting for one again. */
async function undo(
  tx: Transaction,
  auth: Auth,
  id: string,
  wanted: string | undefined,
): Promise<Settlement> {
  const target = eq(settlements.id, id);
  const [original] = await tx.select().from(settlements).where(target).for('no key update');
  if (!original) throw new AppError('not_found', 'Settlement not found');
  if (original.status !== 'posted' || original.reversesId) {
    throw new AppError('business_rule', 'Only a posted settlement can be reversed, and only once', {
      code: 'not_reversible',
    });
  }
  const { today } = await loadTenantSettings(tx, auth.tenantId);
  const date = wanted ?? (today > original.docDate ? today : original.docDate);
  await tx
    .select({ id: salePayments.id })
    .from(salePayments)
    .where(eq(salePayments.settlementId, id))
    .orderBy(salePayments.id)
    .for('no key update');
  const released = await tx
    .update(salePayments)
    .set({ settlementId: null })
    .where(eq(salePayments.settlementId, id))
    .returning({ id: salePayments.id });
  await tx
    .select({ id: salesReturnRefunds.id })
    .from(salesReturnRefunds)
    .where(eq(salesReturnRefunds.settlementId, id))
    .orderBy(salesReturnRefunds.id)
    .for('no key update');
  const refunds = await tx
    .update(salesReturnRefunds)
    .set({ settlementId: null })
    .where(eq(salesReturnRefunds.settlementId, id))
    .returning({ id: salesReturnRefunds.id });
  const number = await nextNumber(tx, auth, PREFIX, Number(date.slice(0, 4)));
  const note = `Reversal of ${original.number ?? ''}`;
  await reverse(tx, auth, 'settlement', id, { date, memo: memo(number, note) });
  const { id: reversesId, version, ...copied } = original;
  const [reversal] = await tx
    .insert(settlements)
    .values({ ...copied, createdBy: auth.userId, docDate: date, note, number, postedAt: sql`now()`, reversesId })
    .returning();
  if (!reversal) throw new Error('The reversal was not created');
  await tx
    .update(settlements)
    .set({ status: 'reversed', reversedById: reversal.id, version: version + 1 })
    .where(target);
  await writeAudit(tx, auth, {
    action: 'reverse',
    entity: 'settlements',
    entityId: id,
    before: { paymentIds: [...released, ...refunds].map((payment) => payment.id) },
    after: { reversedBy: number },
  });
  return reversal;
}

export function registerSettlements(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();
  const path = `${API_PREFIX}/settlements`;
  const access = 'manage_accounting';
  const one = async (tx: Transaction, settlement: Settlement) => {
    const [found] = await withNames(tx, [settlement]);
    if (!found) throw new Error('The settlement was not loaded');
    return found;
  };

  app.get(
    path,
    {
      config: { access },
      schema: {
        querystring: datedQuerySchema,
        response: { 200: listResponseSchema(settlementSchema) },
      },
    },
    async (request) => {
      const { cursor, limit, from, to, q } = request.query;
      const { docDate, id, number, note } = settlements;
      return withTenant(db, requireAuth(request).tenantId, async (tx) => {
        const rows = await tx
          .select()
          .from(settlements)
          .where(
            and(
              cursor
                ? sql`(${docDate}, ${id}) < (SELECT c.doc_date, c.id FROM settlements c WHERE c.id = ${cursor})`
                : undefined,
              from ? gte(docDate, from) : undefined,
              to ? lte(docDate, to) : undefined,
              q ? sql`position(lower(${q}) in lower(concat_ws(' ', ${number}, ${note}))) > 0` : undefined,
            ),
          )
          .orderBy(desc(docDate), desc(id))
          .limit(limit + 1);
        const page = toPage(rows, limit, (row) => row.id);
        return { ...page, items: await withNames(tx, page.items) };
      });
    },
  );

  app.get(
    `${path}/unsettled`,
    {
      config: { access },
      schema: { querystring: unsettledQuerySchema, response: { 200: unsettledListSchema } },
    },
    async (request) => {
      const { methodId } = request.query;
      const limit = MAX_BANK_LINES + 1;
      const rows = await withTenant(db, requireAuth(request).tenantId, async (tx) => {
        const payments = await tx
          .select({
            id: salePayments.id,
            saleNumber: sql<string>`${sales.number}`,
            docDate: sales.docDate,
            amount: salePayments.amount,
            reference: salePayments.reference,
          })
          .from(salePayments)
          .innerJoin(sales, eq(sales.id, salePayments.parentId))
          .where(and(eq(salePayments.methodId, methodId), isUnsettled))
          .orderBy(asc(sales.docDate), asc(salePayments.id))
          .limit(limit);
        const refunds = await tx
          .select({
            id: salesReturnRefunds.id,
            saleNumber: sql<string>`${salesReturns.number}`,
            docDate: salesReturns.docDate,
            amount: sql<string>`(-${salesReturnRefunds.amount})::text`,
            reference: sql<null>`NULL`,
          })
          .from(salesReturnRefunds)
          .innerJoin(salesReturns, eq(salesReturns.id, salesReturnRefunds.parentId))
          .where(and(eq(salesReturnRefunds.methodId, methodId), isUnsettledRefund))
          .orderBy(asc(salesReturns.docDate), asc(salesReturnRefunds.id))
          .limit(limit);
        // The oldest first. A refund made on the same day comes after the payments.
        return [...payments, ...refunds].sort((a, b) =>
          a.docDate < b.docDate ? -1 : Number(a.docDate > b.docDate),
        );
      });
      return { items: rows.slice(0, MAX_BANK_LINES), hasMore: rows.length > MAX_BANK_LINES };
    },
  );

  // Creates and posts the settlement at once.
  app.post(
    path,
    {
      config: { access },
      schema: {
        headers: idempotencyHeadersSchema,
        body: createSettlementSchema,
        response: { 201: settlementSchema },
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => ({
        status: 201,
        body: await one(tx, await settle(tx, auth, request.body)),
      }));
      return reply.status(201).send(body);
    },
  );

  app.post(
    `${path}/:id/reverse`,
    {
      config: { access },
      schema: {
        params: idParams,
        headers: idempotencyHeadersSchema,
        body: reverseSchema,
        response: { 201: settlementSchema },
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => ({
        status: 201,
        body: await one(tx, await undo(tx, auth, request.params.id, request.body.date)),
      }));
      return reply.status(201).send(body);
    },
  );
}
