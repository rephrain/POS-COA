import { taxCodes, withTenant, type Database } from '@pos/db';
import {
  API_PREFIX,
  createTaxCodeSchema,
  listResponseSchema,
  pageQuerySchema,
  renameSchema,
  taxCodeSchema,
} from '@pos/shared';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { idParams, requireAuth } from '../../access.ts';
import { writeAudit } from '../../audit.ts';
import { AppError, assertVersion, onDuplicate } from '../../errors.ts';
import { toPage } from '../../list.ts';

const DUPLICATE = 'Another tax code has this name';

export function registerTaxCodes(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();

  // Every role reads these, because items and sales use them.
  app.get(
    `${API_PREFIX}/tax-codes`,
    {
      config: { access: 'view_items' },
      schema: { querystring: pageQuerySchema, response: { 200: listResponseSchema(taxCodeSchema) } },
    },
    async (request) => {
      const { cursor, limit, q } = request.query;
      const name = sql`lower(${taxCodes.name})`;
      const rows = await withTenant(db, requireAuth(request).tenantId, (tx) =>
        tx
          .select()
          .from(taxCodes)
          .where(
            and(
              cursor ? gt(name, sql`lower(${cursor})`) : undefined,
              q ? sql`position(lower(${q}) in ${name}) > 0` : undefined,
            ),
          )
          .orderBy(asc(name))
          .limit(limit + 1),
      );
      return toPage(rows, limit, (taxCode) => taxCode.name);
    },
  );

  app.post(
    `${API_PREFIX}/tax-codes`,
    {
      config: { access: 'manage_accounting' },
      schema: { body: createTaxCodeSchema, response: { 201: taxCodeSchema } },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const input = request.body;
      const created = await withTenant(db, auth.tenantId, async (tx) => {
        const [row] = await onDuplicate(
          DUPLICATE,
          tx
            .insert(taxCodes)
            .values({ ...input, tenantId: auth.tenantId, createdBy: auth.userId })
            .returning(),
        );
        if (!row) throw new Error('Tax code was not created');
        await writeAudit(tx, auth, {
          action: 'create',
          entity: 'tax_codes',
          entityId: row.id,
          after: input,
        });
        return row;
      });
      return reply.status(201).send(created);
    },
  );

  app.patch(
    `${API_PREFIX}/tax-codes/:id`,
    {
      config: { access: 'manage_accounting' },
      schema: { params: idParams, body: renameSchema, response: { 200: taxCodeSchema } },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { name, active, version } = request.body;
      return withTenant(db, auth.tenantId, async (tx) => {
        const target = eq(taxCodes.id, request.params.id);
        const [before] = await tx.select().from(taxCodes).where(target).for('no key update');
        if (!before) throw new AppError('not_found', 'Tax code not found');
        assertVersion(before, version);
        const [after] = await onDuplicate(
          DUPLICATE,
          tx
            .update(taxCodes)
            .set({ name, active, version: version + 1 })
            .where(target)
            .returning(),
        );
        if (!after) throw new Error('Tax code was not updated');
        await writeAudit(tx, auth, {
          action: 'update',
          entity: 'tax_codes',
          entityId: before.id,
          before: { name: before.name, active: before.active },
          after: { name, active },
        });
        return after;
      });
    },
  );
}
