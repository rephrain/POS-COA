import {
  accounts,
  bankReconciliations,
  reconciliationLines,
  withTenant,
  type Database,
  type Transaction,
} from '@pos/db';
import {
  API_PREFIX,
  createReconciliationSchema,
  Decimal,
  idempotencyHeadersSchema,
  listResponseSchema,
  MAX_BANK_LINES,
  reconciliationQuerySchema,
  reconciliationSchema,
  unreconciledQuerySchema,
  unreconciledSchema,
} from '@pos/shared';
import { and, count, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { z } from 'zod';
import { idParams, requireAuth } from '../../access.ts';
import { assertDecimals } from '../../amounts.ts';
import type { Auth } from '../../app.ts';
import { writeAudit } from '../../audit.ts';
import { AppError, onDuplicate } from '../../errors.ts';
import { runOnce } from '../../idempotency.ts';
import { toPage } from '../../list.ts';
import { loadTenantSettings } from '../tenancy/settings.ts';
import { listUnreconciled, reconciledBalance } from './posting/queries.ts';

type Reconciliation = typeof bankReconciliations.$inferSelect;

async function withCounts(tx: Transaction, rows: Reconciliation[]) {
  const counts = await tx
    .select({ id: reconciliationLines.parentId, lines: count() })
    .from(reconciliationLines)
    .where(inArray(reconciliationLines.parentId, rows.map(({ id }) => id)))
    .groupBy(reconciliationLines.parentId);
  const byId = new Map(counts.map(({ id, lines }) => [id, lines]));
  return rows.map((row) => ({
    ...row,
    undoneAt: row.undoneAt?.toISOString() ?? null,
    lineCount: byId.get(row.id) ?? 0,
  }));
}

/** An account counts as a bank account if it, or the nearest one above it with a role, is Bank. */
async function assertBank(tx: Transaction, accountId: string): Promise<void> {
  const { rows } = await tx.execute<{ role: string }>(sql`
    WITH RECURSIVE above AS (
      SELECT a.id, a.parent_id, 1 AS level FROM accounts a WHERE a.id = ${accountId}
      UNION ALL
      SELECT p.id, p.parent_id, above.level + 1 FROM accounts p JOIN above ON p.id = above.parent_id
    )
    SELECT r.role FROM above JOIN account_roles r ON r.account_id = above.id ORDER BY above.level LIMIT 1`);
  if (rows[0]?.role !== 'BANK') {
    throw new AppError('business_rule', 'Choose a bank account', { code: 'invalid_account' });
  }
}

async function lastStatement(tx: Transaction, accountId: string): Promise<Reconciliation | undefined> {
  const [last] = await tx
    .select()
    .from(bankReconciliations)
    .where(and(eq(bankReconciliations.accountId, accountId), isNull(bankReconciliations.undoneAt)))
    .orderBy(desc(bankReconciliations.statementDate), desc(bankReconciliations.id))
    .limit(1);
  return last;
}

/** One statement of an account at a time. */
const lockAccount = (tx: Transaction, accountId: string) =>
  tx.select({ id: accounts.id }).from(accounts).where(eq(accounts.id, accountId)).for('no key update');

async function reconcile(
  tx: Transaction,
  auth: Auth,
  input: z.infer<typeof createReconciliationSchema>,
): Promise<Reconciliation> {
  const { accountId, statementDate, statementBalance, lineIds } = input;
  assertDecimals(statementBalance, (await loadTenantSettings(tx, auth.tenantId)).decimals);
  await lockAccount(tx, accountId);
  await assertBank(tx, accountId);
  const last = await lastStatement(tx, accountId);
  if (last && statementDate < last.statementDate) {
    throw new AppError('business_rule', `The last statement was of ${last.statementDate}`, {
      code: 'invalid_date',
    });
  }
  const lines = await listUnreconciled(tx, accountId, statementDate, { ids: lineIds });
  if (lines.length < lineIds.length) {
    throw new AppError(
      'conflict',
      'One of these entries was reconciled meanwhile, or is after the statement date. Check the list again',
      { code: 'not_open' },
    );
  }
  const before = await reconciledBalance(tx, accountId);
  const difference = new Decimal(statementBalance)
    .minus(before)
    .minus(Decimal.sum(0, ...lines.map(({ amount }) => amount)));
  if (!difference.isZero()) {
    throw new AppError(
      'business_rule',
      `The entries differ from the statement by ${difference.toFixed()}`,
      { code: 'not_reconciled', details: { difference: difference.toFixed(4) } },
    );
  }

  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  const [created] = await tx
    .insert(bankReconciliations)
    .values({ ...owned, accountId, statementDate, statementBalance })
    .returning();
  if (!created) throw new Error('The reconciliation was not created');
  await onDuplicate(
    'One of these entries was reconciled meanwhile',
    tx
      .insert(reconciliationLines)
      .values(lineIds.map((journalLineId) => ({ ...owned, parentId: created.id, journalLineId }))),
  );
  await writeAudit(tx, auth, {
    action: 'create',
    entity: 'bank_reconciliations',
    entityId: created.id,
    after: input,
  });
  return created;
}

/** Undoes the last statement of an account, to correct it. Earlier ones are built upon. */
async function undo(tx: Transaction, auth: Auth, id: string): Promise<Reconciliation> {
  const target = eq(bankReconciliations.id, id);
  const [found] = await tx.select().from(bankReconciliations).where(target);
  if (!found) throw new AppError('not_found', 'Reconciliation not found');
  await lockAccount(tx, found.accountId);
  if ((await lastStatement(tx, found.accountId))?.id !== id) {
    throw new AppError('business_rule', 'Only the last statement of an account can be undone', {
      code: 'not_last',
    });
  }
  await tx
    .update(reconciliationLines)
    .set({ undone: true })
    .where(eq(reconciliationLines.parentId, id));
  const [undone] = await tx
    .update(bankReconciliations)
    .set({ undoneAt: sql`now()` })
    .where(target)
    .returning();
  if (!undone) throw new Error('The reconciliation was not undone');
  await writeAudit(tx, auth, { action: 'undo', entity: 'bank_reconciliations', entityId: id });
  return undone;
}

export function registerReconciliations(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();
  const path = `${API_PREFIX}/bank-reconciliations`;
  const access = 'manage_accounting';
  const one = async (tx: Transaction, row: Reconciliation) => {
    const [found] = await withCounts(tx, [row]);
    if (!found) throw new Error('The reconciliation was not loaded');
    return found;
  };

  app.get(
    path,
    {
      config: { access },
      schema: {
        querystring: reconciliationQuerySchema,
        response: { 200: listResponseSchema(reconciliationSchema) },
      },
    },
    async (request) => {
      const { cursor, limit, accountId } = request.query;
      return withTenant(db, requireAuth(request).tenantId, async (tx) => {
        const rows = await tx
          .select()
          .from(bankReconciliations)
          .where(
            and(
              accountId ? eq(bankReconciliations.accountId, accountId) : undefined,
              cursor ? lt(bankReconciliations.id, cursor) : undefined,
            ),
          )
          .orderBy(desc(bankReconciliations.id))
          .limit(limit + 1);
        const page = toPage(rows, limit, ({ id }) => id);
        return { ...page, items: await withCounts(tx, page.items) };
      });
    },
  );

  app.get(
    `${path}/unreconciled`,
    {
      config: { access },
      schema: { querystring: unreconciledQuerySchema, response: { 200: unreconciledSchema } },
    },
    async (request) => {
      const { accountId, to } = request.query;
      return withTenant(db, requireAuth(request).tenantId, async (tx) => {
        await assertBank(tx, accountId);
        const items = await listUnreconciled(tx, accountId, to, { limit: MAX_BANK_LINES + 1 });
        return {
          reconciled: await reconciledBalance(tx, accountId),
          lastDate: (await lastStatement(tx, accountId))?.statementDate ?? null,
          items: items.slice(0, MAX_BANK_LINES),
          hasMore: items.length > MAX_BANK_LINES,
        };
      });
    },
  );

  app.post(
    path,
    {
      config: { access },
      schema: {
        headers: idempotencyHeadersSchema,
        body: createReconciliationSchema,
        response: { 201: reconciliationSchema },
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => ({
        status: 201,
        body: await one(tx, await reconcile(tx, auth, request.body)),
      }));
      return reply.status(201).send(body);
    },
  );

  app.post(
    `${path}/:id/undo`,
    {
      config: { access },
      schema: {
        params: idParams,
        headers: idempotencyHeadersSchema,
        response: { 200: reconciliationSchema },
      },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => ({
        status: 200,
        body: await one(tx, await undo(tx, auth, request.params.id)),
      }));
      return body;
    },
  );
}
