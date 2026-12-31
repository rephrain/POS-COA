import { accounts, paymentMethods, withTenant, type Database, type Transaction } from '@pos/db';
import {
  API_PREFIX,
  createPaymentMethodSchema,
  listResponseSchema,
  pageQuerySchema,
  PAYMENT_KIND_ROLE,
  paymentMethodSchema,
  renameSchema,
  type PaymentKind,
} from '@pos/shared';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { idParams, requireAuth } from '../../access.ts';
import { writeAudit } from '../../audit.ts';
import { AppError, assertVersion, onDuplicate } from '../../errors.ts';
import { toPage } from '../../list.ts';
import { assertNoOpenShift } from '../sales/shifts.ts';

const DUPLICATE = 'Another payment method has this name';

/** Checks the account fits the kind, and holds it so it cannot be deactivated meanwhile. */
async function assertUsableAccount(tx: Transaction, accountId: string, kind: PaymentKind) {
  const [account] = await tx.select().from(accounts).where(eq(accounts.id, accountId)).for('share');
  if (!account?.active) {
    throw new AppError('business_rule', 'Choose an active account', { code: 'invalid_account' });
  }
  const { rows } = await tx.execute<{ fits: boolean }>(sql`
    WITH RECURSIVE line AS (
      SELECT id, parent_id FROM accounts WHERE id = ${accountId}
      UNION ALL
      SELECT a.id, a.parent_id FROM accounts a JOIN line ON a.id = line.parent_id
    )
    SELECT EXISTS (
      SELECT FROM line JOIN account_roles r ON r.account_id = line.id
      WHERE r.role = ${PAYMENT_KIND_ROLE[kind]}
    ) AS fits`);
  if (!rows[0]?.fits) {
    throw new AppError(
      'business_rule',
      `A ${kind} payment method must use the ${kind} account or one of its sub-accounts`,
      { code: 'invalid_account' },
    );
  }
}

export function registerPaymentMethods(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();

  // Every role reads these, because sales use them.
  app.get(
    `${API_PREFIX}/payment-methods`,
    {
      config: { access: 'view_items' },
      schema: {
        querystring: pageQuerySchema,
        response: { 200: listResponseSchema(paymentMethodSchema) },
      },
    },
    async (request) => {
      const { cursor, limit, q } = request.query;
      const name = sql`lower(${paymentMethods.name})`;
      const rows = await withTenant(db, requireAuth(request).tenantId, (tx) =>
        tx
          .select()
          .from(paymentMethods)
          .where(
            and(
              cursor ? gt(name, sql`lower(${cursor})`) : undefined,
              q ? sql`position(lower(${q}) in ${name}) > 0` : undefined,
            ),
          )
          .orderBy(asc(name))
          .limit(limit + 1),
      );
      return toPage(rows, limit, (method) => method.name);
    },
  );

  app.post(
    `${API_PREFIX}/payment-methods`,
    {
      config: { access: 'manage_accounting' },
      schema: { body: createPaymentMethodSchema, response: { 201: paymentMethodSchema } },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const input = request.body;
      const created = await withTenant(db, auth.tenantId, async (tx) => {
        await assertUsableAccount(tx, input.accountId, input.kind);
        const [row] = await onDuplicate(
          DUPLICATE,
          tx
            .insert(paymentMethods)
            .values({ ...input, tenantId: auth.tenantId, createdBy: auth.userId })
            .returning(),
        );
        if (!row) throw new Error('Payment method was not created');
        await writeAudit(tx, auth, {
          action: 'create',
          entity: 'payment_methods',
          entityId: row.id,
          after: input,
        });
        return row;
      });
      return reply.status(201).send(created);
    },
  );

  app.patch(
    `${API_PREFIX}/payment-methods/:id`,
    {
      config: { access: 'manage_accounting' },
      schema: { params: idParams, body: renameSchema, response: { 200: paymentMethodSchema } },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { name, active, version } = request.body;
      return withTenant(db, auth.tenantId, async (tx) => {
        const target = eq(paymentMethods.id, request.params.id);
        const [found] = await tx.select().from(paymentMethods).where(target);
        // The account is locked before the method, in the same order as when it is deactivated.
        if (found && active) await assertUsableAccount(tx, found.accountId, found.kind);
        const [before] = await tx.select().from(paymentMethods).where(target).for('no key update');
        if (!before) throw new AppError('not_found', 'Payment method not found');
        assertVersion(before, version);
        if (!active) await assertNoOpenShift(tx, { methodId: before.id });
        const [after] = await onDuplicate(
          DUPLICATE,
          tx
            .update(paymentMethods)
            .set({ name, active, version: version + 1 })
            .where(target)
            .returning(),
        );
        if (!after) throw new Error('Payment method was not updated');
        await writeAudit(tx, auth, {
          action: 'update',
          entity: 'payment_methods',
          entityId: before.id,
          before: { name: before.name, active: before.active },
          after: { name, active },
        });
        return after;
      });
    },
  );
}
