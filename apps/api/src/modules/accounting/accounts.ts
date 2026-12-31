import { accountRoles, accounts, paymentMethods, withTenant, type Database, type Transaction } from '@pos/db';
import {
  accountSchema,
  API_PREFIX,
  createAccountSchema,
  listResponseSchema,
  pageQuerySchema,
  updateAccountSchema,
} from '@pos/shared';
import { and, asc, eq, gt, or, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { idParams, requireAuth } from '../../access.ts';
import { writeAudit } from '../../audit.ts';
import { AppError, assertVersion, onDuplicate } from '../../errors.ts';
import { toPage } from '../../list.ts';

const refuse = (message: string, code: string) => new AppError('business_rule', message, { code });

export function registerAccounts(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();

  const columns = {
    id: accounts.id,
    code: accounts.code,
    name: accounts.name,
    type: accounts.type,
    parentId: accounts.parentId,
    role: accountRoles.role,
    isSystem: accounts.isSystem,
    isControl: accounts.isControl,
    active: accounts.active,
    version: accounts.version,
  };
  const selectAccounts = (tx: Transaction) =>
    tx
      .select(columns)
      .from(accounts)
      .leftJoin(accountRoles, eq(accountRoles.accountId, accounts.id));

  async function readAccount(tx: Transaction, id: string) {
    const [account] = await selectAccounts(tx).where(eq(accounts.id, id));
    if (!account) throw new Error('Account not found after saving');
    return account;
  }

  /** Reads a parent and holds it, so it cannot be deactivated until this change is saved. */
  async function assertUsableParent(tx: Transaction, parentId: string) {
    const [parent] = await tx.select().from(accounts).where(eq(accounts.id, parentId)).for('share');
    if (!parent) throw refuse('The parent account does not exist', 'invalid_parent');
    if (!parent.active) throw refuse('The parent account is not active', 'invalid_parent');
    if (parent.isControl) {
      throw refuse(
        `${parent.name} always matches its detail records and cannot have sub-accounts`,
        'invalid_parent',
      );
    }
    return parent;
  }

  app.get(
    `${API_PREFIX}/accounts`,
    {
      config: { access: 'manage_accounting' },
      schema: { querystring: pageQuerySchema, response: { 200: listResponseSchema(accountSchema) } },
    },
    async (request) => {
      const { cursor, limit, q } = request.query;
      const rows = await withTenant(db, requireAuth(request).tenantId, (tx) =>
        selectAccounts(tx)
          .where(
            and(
              cursor ? gt(accounts.code, cursor) : undefined,
              q
                ? or(
                    sql`position(lower(${q}) in lower(${accounts.code})) > 0`,
                    sql`position(lower(${q}) in lower(${accounts.name})) > 0`,
                  )
                : undefined,
            ),
          )
          .orderBy(asc(accounts.code))
          .limit(limit + 1),
      );
      return toPage(rows, limit, (account) => account.code);
    },
  );

  app.post(
    `${API_PREFIX}/accounts`,
    {
      config: { access: 'manage_accounting' },
      schema: { body: createAccountSchema, response: { 201: accountSchema } },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const input = request.body;
      const account = await withTenant(db, auth.tenantId, async (tx) => {
        if (input.parentId) {
          const parent = await assertUsableParent(tx, input.parentId);
          if (parent.type !== input.type) {
            throw refuse('A sub-account must have the type of its parent', 'invalid_parent');
          }
        }
        const [created] = await onDuplicate(
          'This account code is already used',
          tx
            .insert(accounts)
            .values({ ...input, tenantId: auth.tenantId, createdBy: auth.userId })
            .returning({ id: accounts.id }),
        );
        if (!created) throw new Error('Account was not created');
        await writeAudit(tx, auth, {
          action: 'create',
          entity: 'accounts',
          entityId: created.id,
          after: input,
        });
        return readAccount(tx, created.id);
      });
      return reply.status(201).send(account);
    },
  );

  app.patch(
    `${API_PREFIX}/accounts/:id`,
    {
      config: { access: 'manage_accounting' },
      schema: { params: idParams, body: updateAccountSchema, response: { 200: accountSchema } },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { id } = request.params;
      const { code, name, active, version } = request.body;
      return withTenant(db, auth.tenantId, async (tx) => {
        const [before] = await tx
          .select()
          .from(accounts)
          .where(eq(accounts.id, id))
          .for('no key update');
        if (!before) throw new AppError('not_found', 'Account not found');
        assertVersion(before, version);
        if (before.active && !active) await assertUnused(tx, before);
        if (!before.active && active && before.parentId) {
          await assertUsableParent(tx, before.parentId);
        }
        await onDuplicate(
          'This account code is already used',
          tx
            .update(accounts)
            .set({ code, name, active, version: version + 1 })
            .where(eq(accounts.id, id)),
        );
        await writeAudit(tx, auth, {
          action: 'update',
          entity: 'accounts',
          entityId: id,
          before: { code: before.code, name: before.name, active: before.active },
          after: { code, name, active },
        });
        return readAccount(tx, id);
      });
    },
  );

  async function assertUnused(tx: Transaction, account: typeof accounts.$inferSelect) {
    if (account.isSystem) {
      throw refuse('Automatic posting needs this account, so it must stay active', 'system_account');
    }
    const [child] = await tx
      .select({ name: accounts.name })
      .from(accounts)
      .where(and(eq(accounts.parentId, account.id), eq(accounts.active, true)))
      .limit(1);
    if (child) throw refuse(`Deactivate its sub-account ${child.name} first`, 'account_in_use');
    const [method] = await tx
      .select({ name: paymentMethods.name })
      .from(paymentMethods)
      .where(and(eq(paymentMethods.accountId, account.id), eq(paymentMethods.active, true)))
      .limit(1);
    if (method) throw refuse(`The payment method ${method.name} uses this account`, 'account_in_use');
  }
}
