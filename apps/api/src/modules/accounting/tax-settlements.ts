import { taxSettlements, withTenant, type Database, type Transaction } from '@pos/db';
import {
  API_PREFIX,
  createTaxSettlementSchema,
  datedQuerySchema,
  Decimal,
  idempotencyHeadersSchema,
  listResponseSchema,
  nextSettlementQuerySchema,
  nextSettlementSchema,
  taxSettlementSchema,
  type Amount,
  type NextSettlement,
} from '@pos/shared';
import { and, desc, eq, getTableColumns, inArray, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { z } from 'zod';
import { idParams, requireAuth } from '../../access.ts';
import { assertDecimals } from '../../amounts.ts';
import type { Auth } from '../../app.ts';
import { AppError } from '../../errors.ts';
import { runOnce } from '../../idempotency.ts';
import { loadTenantSettings } from '../tenancy/settings.ts';
import { createPosted, holdPosted, listPosted, undoPosted, type PostedKind } from './posted-documents.ts';
import { firstEntryDate, roleBalance } from './posting/queries.ts';

const ALL: PostedKind<'tax_settlement'> = {
  table: taxSettlements,
  entity: 'tax_settlements',
  label: 'tax settlement',
  prefix: 'TAX',
  type: 'tax_settlement',
};
const SETTLEMENT = { ...ALL, where: eq(taxSettlements.isOpening, false) };
const stands = and(eq(taxSettlements.status, 'posted'), isNull(taxSettlements.reversesId));

/** One settlement at a time per company, because each starts where the one before ends. */
export const holdTax = (tx: Transaction, tenantId: string) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`tax ${tenantId}`}, 0))`);

/** The last settlement that stands, apart from the opening one. */
export async function lastSettlement(tx: Transaction) {
  const [last] = await tx
    .select()
    .from(taxSettlements)
    .where(and(stands, eq(taxSettlements.isOpening, false)))
    .orderBy(desc(taxSettlements.toDate))
    .limit(1);
  return last;
}

/** What was paid of a settlement. Written out, as Drizzle leaves out the table name. */
const paid = sql<string>`coalesce((SELECT sum(m.amount) FROM money_entries m
  WHERE m.tax_settlement_id = tax_settlements.id AND m.status = 'posted' AND m.reverses_id IS NULL), 0)::numeric(19,4)::text`;

const load = (tx: Transaction, ids: string[]) =>
  tx
    .select({ ...getTableColumns(taxSettlements), paid })
    .from(taxSettlements)
    .where(inArray(taxSettlements.id, ids))
    .orderBy(desc(taxSettlements.docDate), desc(taxSettlements.id));
async function loadOne(tx: Transaction, id: string) {
  const [found] = await load(tx, [id]);
  if (!found) throw new Error('The tax settlement was not loaded');
  return found;
}

/** Holds a settlement, and refuses to pay more than is due. Returns its number. */
export async function assertDue(
  tx: Transaction,
  id: string,
  amount: Amount,
  date: string,
): Promise<string> {
  const [held] = await tx
    .select({ number: taxSettlements.number, docDate: taxSettlements.docDate, due: taxSettlements.due })
    .from(taxSettlements)
    .where(and(eq(taxSettlements.id, id), stands))
    .for('no key update');
  if (!held?.number) {
    throw new AppError('business_rule', 'The tax settlement does not exist, or was reversed', {
      code: 'invalid_reference',
    });
  }
  const left = new Decimal(held.due).minus((await loadOne(tx, id)).paid);
  if (left.lt(amount)) {
    throw new AppError('business_rule', `Only ${left.toFixed()} is due on ${held.number}`, {
      code: 'over_paid',
      details: { due: left.toFixed(4) },
    });
  }
  if (date < held.docDate) {
    throw new AppError(
      'business_rule',
      `The date cannot be before ${held.number} of ${held.docDate}`,
      { code: 'invalid_date' },
    );
  }
  return held.number;
}

/** Refuses to undo a settlement that was paid. Hold it first. */
export async function assertUnpaid(tx: Transaction, id: string): Promise<void> {
  const { rows } = await tx.execute<{ number: string }>(sql`
    SELECT number FROM money_entries
    WHERE tax_settlement_id = ${id} AND status = 'posted' AND reverses_id IS NULL LIMIT 1`);
  if (rows[0]) {
    throw new AppError('business_rule', `Reverse ${rows[0].number} first, which pays this tax`, {
      code: 'settled',
    });
  }
}

/** What is due on all settlements and not paid yet. */
export async function unpaidTax(tx: Transaction): Promise<string> {
  const { rows } = await tx.execute<{ amount: string }>(sql`
    SELECT (coalesce((SELECT sum(due) FROM tax_settlements WHERE status = 'posted' AND reverses_id IS NULL), 0)
      - coalesce((SELECT sum(amount) FROM money_entries
          WHERE tax_settlement_id IS NOT NULL AND status = 'posted' AND reverses_id IS NULL), 0))::text AS amount`);
  return rows[0]?.amount ?? '0';
}

/** Everything on the books up to a day that was not settled yet, whenever it was entered. */
async function findNext(tx: Transaction, auth: Auth, to: string): Promise<NextSettlement> {
  const { today, goLiveDate } = await loadTenantSettings(tx, auth.tenantId);
  if (to >= today) {
    throw new AppError('business_rule', 'Settle tax once the last day is over', { code: 'invalid_date' });
  }
  const last = await lastSettlement(tx);
  let from = goLiveDate ?? (await firstEntryDate(tx)) ?? to;
  if (last) {
    const { rows } = await tx.execute<{ next: string }>(sql`SELECT (${last.toDate}::date + 1)::text AS next`);
    from = rows[0]?.next ?? '';
  }
  if (to < from) {
    throw new AppError(
      'business_rule',
      last
        ? `Tax up to ${last.toDate} was settled already with ${last.number ?? ''}`
        : `The books start on ${from}`,
      { code: 'invalid_date' },
    );
  }
  const output = new Decimal(await roleBalance(tx, 'TAX_OUT', to)).negated().plus(0).toFixed(4);
  return { from, to, output, input: await roleBalance(tx, 'TAX_IN', to) };
}

async function settle(
  tx: Transaction,
  auth: Auth,
  { to, output, input, note }: z.infer<typeof createTaxSettlementSchema>,
): Promise<string> {
  assertDecimals(input, (await loadTenantSettings(tx, auth.tenantId)).decimals);
  await holdTax(tx, auth.tenantId);
  const next = await findNext(tx, auth, to);
  if (!new Decimal(output).eq(next.output)) {
    throw new AppError('conflict', 'The output tax changed meanwhile. Check the amounts again', {
      code: 'changed',
    });
  }
  // A balance below zero is owed back, so it cannot be left out.
  const claimable = new Decimal(next.input);
  if (claimable.lt(input) || Decimal.min(claimable, 0).gt(input)) {
    throw new AppError('business_rule', `The input tax on the books is ${claimable.toFixed()}`, {
      code: 'wrong_amount',
      details: { input: next.input },
    });
  }
  const due = new Decimal(output).minus(Decimal.min(input, output)).toFixed(4);
  return createPosted(
    tx,
    auth,
    SETTLEMENT,
    { docDate: to, fromDate: next.from, toDate: to, output, input, due, note },
    { output, input },
  );
}

async function undo(tx: Transaction, auth: Auth, id: string): Promise<string> {
  await holdTax(tx, auth.tenantId);
  const original = await holdPosted(tx, SETTLEMENT, id);
  const last = await lastSettlement(tx);
  if (last && last.id !== id) {
    throw new AppError('business_rule', `Reverse ${last.number ?? ''} first, which came later`, {
      code: 'not_last',
    });
  }
  await assertUnpaid(tx, id);
  return undoPosted(tx, auth, SETTLEMENT, original);
}

export function registerTaxSettlements(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();
  const path = `${API_PREFIX}/tax-settlements`;
  const access = 'manage_accounting';

  // Also the opening tax, because it is paid here too.
  app.get(
    path,
    {
      config: { access },
      schema: {
        querystring: datedQuerySchema,
        response: { 200: listResponseSchema(taxSettlementSchema) },
      },
    },
    async (request) =>
      withTenant(db, requireAuth(request).tenantId, async (tx) => {
        const page = await listPosted(tx, ALL, request.query);
        return { ...page, items: await load(tx, page.items.map(({ id }) => id)) };
      }),
  );

  app.get(
    `${path}/next`,
    {
      config: { access },
      schema: { querystring: nextSettlementQuerySchema, response: { 200: nextSettlementSchema } },
    },
    async (request) => {
      const auth = requireAuth(request);
      return withTenant(db, auth.tenantId, (tx) => findNext(tx, auth, request.query.to));
    },
  );

  app.post(
    path,
    {
      config: { access },
      schema: {
        headers: idempotencyHeadersSchema,
        body: createTaxSettlementSchema,
        response: { 201: taxSettlementSchema },
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => ({
        status: 201,
        body: await loadOne(tx, await settle(tx, auth, request.body)),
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
        response: { 201: taxSettlementSchema },
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => ({
        status: 201,
        body: await loadOne(tx, await undo(tx, auth, request.params.id)),
      }));
      return reply.status(201).send(body);
    },
  );
}
