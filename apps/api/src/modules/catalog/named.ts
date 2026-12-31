import { withTenant, type Database, type NamedTable, type Transaction } from '@pos/db';
import {
  API_PREFIX,
  createNamedSchema,
  listResponseSchema,
  namedSchema,
  pageQuerySchema,
  renameSchema,
} from '@pos/shared';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { idParams, requireAuth } from '../../access.ts';
import { writeAudit } from '../../audit.ts';
import { AppError, assertVersion, onDuplicate } from '../../errors.ts';
import { toPage } from '../../list.ts';

interface Options {
  /** The table and the path of its endpoints, which have the same name. */
  entity: 'units' | 'categories' | 'warehouses';
  table: NamedTable;
  /** Such as `unit`, for messages. */
  label: string;
  /** Throws if the record is still needed. */
  assertUnused?: (tx: Transaction, id: string) => Promise<void>;
}

/** Endpoints for records that have only a name. */
export function registerNamed(
  root: FastifyInstance,
  db: Database,
  { entity, table, label, assertUnused }: Options,
): void {
  const app = root.withTypeProvider<ZodTypeProvider>();
  const path = `${API_PREFIX}/${entity}`;
  const duplicate = `Another ${label} has this name`;

  app.get(
    path,
    {
      config: { access: 'view_items' },
      schema: { querystring: pageQuerySchema, response: { 200: listResponseSchema(namedSchema) } },
    },
    async (request) => {
      const { cursor, limit, q } = request.query;
      const name = sql`lower(${table.name})`;
      const rows = await withTenant(db, requireAuth(request).tenantId, (tx) =>
        tx
          .select()
          .from(table)
          .where(
            and(
              cursor ? gt(name, sql`lower(${cursor})`) : undefined,
              q ? sql`position(lower(${q}) in ${name}) > 0` : undefined,
            ),
          )
          .orderBy(asc(name))
          .limit(limit + 1),
      );
      return toPage(rows, limit, (row) => row.name);
    },
  );

  app.post(
    path,
    {
      config: { access: 'manage_operations' },
      schema: { body: createNamedSchema, response: { 201: namedSchema } },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const { name } = request.body;
      const created = await withTenant(db, auth.tenantId, async (tx) => {
        const [row] = await onDuplicate(
          duplicate,
          tx.insert(table).values({ name, tenantId: auth.tenantId, createdBy: auth.userId }).returning(),
        );
        if (!row) throw new Error(`The ${label} was not created`);
        await writeAudit(tx, auth, { action: 'create', entity, entityId: row.id, after: { name } });
        return row;
      });
      return reply.status(201).send(created);
    },
  );

  app.patch(
    `${path}/:id`,
    {
      config: { access: 'manage_operations' },
      schema: { params: idParams, body: renameSchema, response: { 200: namedSchema } },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { name, active, version } = request.body;
      return withTenant(db, auth.tenantId, async (tx) => {
        const target = eq(table.id, request.params.id);
        const [before] = await tx.select().from(table).where(target).for('no key update');
        if (!before) throw new AppError('not_found', `This ${label} was not found`);
        assertVersion(before, version);
        if (before.active && !active) await assertUnused?.(tx, before.id);
        const [after] = await onDuplicate(
          duplicate,
          tx.update(table).set({ name, active, version: version + 1 }).where(target).returning(),
        );
        if (!after) throw new Error(`The ${label} was not updated`);
        await writeAudit(tx, auth, {
          action: 'update',
          entity,
          entityId: before.id,
          before: { name: before.name, active: before.active },
          after: { name, active },
        });
        return after;
      });
    },
  );
}
