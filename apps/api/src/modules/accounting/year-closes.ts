import { periods, withTenant, yearCloses, type Database, type Transaction } from '@pos/db';
import {
  API_PREFIX,
  createYearCloseSchema,
  datedQuerySchema,
  Decimal,
  idempotencyHeadersSchema,
  listResponseSchema,
  reverseYearCloseSchema,
  yearCloseSchema,
} from '@pos/shared';
import { and, asc, desc, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { idParams, requireAuth } from '../../access.ts';
import type { Auth } from '../../app.ts';
import { writeAudit } from '../../audit.ts';
import { AppError } from '../../errors.ts';
import { runOnce } from '../../idempotency.ts';
import { loadTenantSettings, type Settings } from '../tenancy/settings.ts';
import { createPosted, holdPosted, listPosted, undoPosted, type PostedKind } from './posted-documents.ts';
import { unclosedBalances } from './posting/queries.ts';

const CLOSE: PostedKind<'year_end'> = {
  table: yearCloses,
  entity: 'year_closes',
  label: 'year-end close',
  prefix: 'YEC',
  type: 'year_end',
};

/** One change of periods at a time per company: simultaneous overlap checks can deadlock. */
export const holdPeriods = (tx: Transaction, tenantId: string) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`periods ${tenantId}`}, 0))`);

async function lastClose(tx: Transaction) {
  const [last] = await tx
    .select()
    .from(yearCloses)
    .where(and(eq(yearCloses.status, 'posted'), isNull(yearCloses.reversesId)))
    .orderBy(desc(yearCloses.year))
    .limit(1);
  return last;
}

/** Refuses to open a month whose result is in Retained Earnings. Hold the period first. */
export async function assertNotInClosedYear(tx: Transaction, startsOn: string): Promise<void> {
  const last = await lastClose(tx);
  if (last && startsOn <= last.docDate) {
    throw new AppError(
      'business_rule',
      `The year ${last.year} is closed. Reverse ${last.number ?? ''} first, with a reason`,
      { code: 'year_closed' },
    );
  }
}

/** Holds the months up to the end of a year, which waits for entries being posted into them. */
async function holdMonths(tx: Transaction, end: string) {
  const months = await tx
    .select()
    .from(periods)
    .where(lte(periods.endsOn, end))
    .orderBy(asc(periods.startsOn))
    .for('no key update');
  const december = months.at(-1);
  if (december?.endsOn !== end) {
    throw new AppError('business_rule', `Open December ${end.slice(0, 4)} first, under Periods`, {
      code: 'no_period',
    });
  }
  return { months, december };
}
const setStatus = (tx: Transaction, ids: string[], status: 'open' | 'closed') =>
  tx
    .update(periods)
    .set({ status, version: sql`${periods.version} + 1` })
    .where(and(inArray(periods.id, ids), sql`${periods.status} <> ${status}`));

/** Closing takes the months out of use, so the result cannot change after it was moved. */
async function close(tx: Transaction, auth: Auth, year: number): Promise<string> {
  const end = `${year}-12-31`;
  if (end >= (await loadTenantSettings(tx, auth.tenantId)).today) {
    throw new AppError('business_rule', `The year ${year} is not over yet`, { code: 'invalid_date' });
  }
  await holdPeriods(tx, auth.tenantId);
  const last = await lastClose(tx);
  if (last && last.year >= year) {
    throw new AppError('business_rule', `The year ${year} is closed already`, { code: 'year_closed' });
  }
  const { months, december } = await holdMonths(tx, end);
  if ((await unclosedBalances(tx, `${year - 1}-12-31`)).length > 0) {
    throw new AppError('business_rule', `Close ${year - 1} first`, { code: 'earlier_year' });
  }
  const accounts = await unclosedBalances(tx, end);
  const sum = (isDrawings: boolean) =>
    Decimal.sum(0, ...accounts.filter((account) => account.isDrawings === isDrawings).map(({ balance }) => balance));
  await setStatus(tx, [december.id], 'open');
  const id = await createPosted(
    tx,
    auth,
    CLOSE,
    {
      docDate: end,
      year,
      netProfit: sum(false).negated().plus(0).toFixed(4),
      drawings: sum(true).toFixed(4),
      note: null,
    },
    { accounts },
  );
  await setStatus(tx, months.map((month) => month.id), 'closed');
  const wereOpen = months.filter(({ status }) => status === 'open').map(({ startsOn }) => startsOn);
  await writeAudit(tx, auth, { action: 'close', entity: 'periods', entityId: id, after: { closed: wereOpen } });
  return id;
}

/** The months stay closed. Each can be opened again after this, with a reason of its own. */
async function undo(tx: Transaction, auth: Auth, id: string, reason: string): Promise<string> {
  await holdPeriods(tx, auth.tenantId);
  const original = await holdPosted(tx, CLOSE, id);
  const last = await lastClose(tx);
  if (last && last.id !== id) {
    throw new AppError('business_rule', `Reverse ${last.number ?? ''} first, which came later`, {
      code: 'not_last',
    });
  }
  const { december } = await holdMonths(tx, original.docDate);
  await setStatus(tx, [december.id], 'open');
  const reversal = await undoPosted(tx, auth, CLOSE, original, reason);
  await setStatus(tx, [december.id], 'closed');
  return reversal;
}

/**
 * Closes the years whose months are all closed and whose days of grace are over. A year that
 * somebody opened again is left to people, and so are the years after it.
 */
export async function closeFinishedYears(
  tx: Transaction,
  auth: Auth,
  { today, periodLockDays }: Pick<Settings, 'today' | 'periodLockDays'>,
): Promise<void> {
  if (periodLockDays === null) return;
  await holdPeriods(tx, auth.tenantId);
  const { rows } = await tx.execute<{ year: number }>(sql`
    SELECT extract(year FROM p.ends_on)::int AS year FROM periods p
    WHERE to_char(p.ends_on, 'MM-DD') = '12-31' AND p.ends_on + ${periodLockDays}::int < ${today}::date
      AND NOT EXISTS (SELECT FROM periods o WHERE o.starts_on <= p.ends_on AND o.status = 'open')
      AND NOT EXISTS (SELECT FROM year_closes c WHERE c.year >= extract(year FROM p.ends_on))
    ORDER BY p.ends_on`);
  for (const { year } of rows) {
    if ((await unclosedBalances(tx, `${year - 1}-12-31`)).length > 0) return;
    await close(tx, auth, year);
  }
}

async function loadOne(tx: Transaction, id: string) {
  const [found] = await tx.select().from(yearCloses).where(eq(yearCloses.id, id));
  if (!found) throw new Error('The year-end close was not loaded');
  return found;
}

export function registerYearCloses(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();
  const path = `${API_PREFIX}/year-closes`;
  const access = 'manage_accounting';

  app.get(
    path,
    {
      config: { access },
      schema: {
        querystring: datedQuerySchema,
        response: { 200: listResponseSchema(yearCloseSchema) },
      },
    },
    async (request) =>
      withTenant(db, requireAuth(request).tenantId, async (tx) => {
        const page = await listPosted(tx, CLOSE, request.query);
        const items = await tx
          .select()
          .from(yearCloses)
          .where(inArray(yearCloses.id, page.items.map(({ id }) => id)))
          .orderBy(desc(yearCloses.docDate), desc(yearCloses.id));
        return { ...page, items };
      }),
  );

  app.post(
    path,
    {
      config: { access },
      schema: {
        headers: idempotencyHeadersSchema,
        body: createYearCloseSchema,
        response: { 201: yearCloseSchema },
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => ({
        status: 201,
        body: await loadOne(tx, await close(tx, auth, request.body.year)),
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
        body: reverseYearCloseSchema,
        response: { 201: yearCloseSchema },
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => ({
        status: 201,
        body: await loadOne(tx, await undo(tx, auth, request.params.id, request.body.reason)),
      }));
      return reply.status(201).send(body);
    },
  );
}
