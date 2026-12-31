import { registers, warehouses, withTenant, type Database } from '@pos/db';
import {
  API_PREFIX,
  createRegisterSchema,
  listResponseSchema,
  pageQuerySchema,
  registerSchema,
  updateRegisterSchema,
} from '@pos/shared';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { idParams, requireAuth } from '../../access.ts';
import { writeAudit } from '../../audit.ts';
import { AppError, assertVersion, onDuplicate } from '../../errors.ts';
import { toPage } from '../../list.ts';
import { assertNoOpenShift } from '../sales/shifts.ts';
import { assertUsable } from './references.ts';

const DUPLICATE = 'Another register has this name';

export function registerRegisters(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();

  app.get(
    `${API_PREFIX}/registers`,
    {
      config: { access: 'view_items' },
      schema: { querystring: pageQuerySchema, response: { 200: listResponseSchema(registerSchema) } },
    },
    async (request) => {
      const { cursor, limit, q } = request.query;
      const name = sql`lower(${registers.name})`;
      const rows = await withTenant(db, requireAuth(request).tenantId, (tx) =>
        tx
          .select()
          .from(registers)
          .where(
            and(
              cursor ? gt(name, sql`lower(${cursor})`) : undefined,
              q ? sql`position(lower(${q}) in ${name}) > 0` : undefined,
            ),
          )
          .orderBy(asc(name))
          .limit(limit + 1),
      );
      return toPage(rows, limit, (register) => register.name);
    },
  );

  app.post(
    `${API_PREFIX}/registers`,
    {
      config: { access: 'manage_operations' },
      schema: { body: createRegisterSchema, response: { 201: registerSchema } },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const input = request.body;
      const created = await withTenant(db, auth.tenantId, async (tx) => {
        await assertUsable(tx, warehouses, input.warehouseId, 'warehouse');
        const [row] = await onDuplicate(
          DUPLICATE,
          tx
            .insert(registers)
            .values({ ...input, tenantId: auth.tenantId, createdBy: auth.userId })
            .returning(),
        );
        if (!row) throw new Error('Register was not created');
        await writeAudit(tx, auth, {
          action: 'create',
          entity: 'registers',
          entityId: row.id,
          after: input,
        });
        return row;
      });
      return reply.status(201).send(created);
    },
  );

  app.patch(
    `${API_PREFIX}/registers/:id`,
    {
      config: { access: 'manage_operations' },
      schema: { params: idParams, body: updateRegisterSchema, response: { 200: registerSchema } },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { name, warehouseId, active, version } = request.body;
      return withTenant(db, auth.tenantId, async (tx) => {
        // The warehouse is locked before the register, in the same order as when it is deactivated.
        if (active) await assertUsable(tx, warehouses, warehouseId, 'warehouse');
        const target = eq(registers.id, request.params.id);
        const [before] = await tx.select().from(registers).where(target).for('no key update');
        if (!before) throw new AppError('not_found', 'Register not found');
        assertVersion(before, version);
        if (!active && warehouseId !== before.warehouseId) {
          throw new AppError('business_rule', 'An inactive register cannot move', {
            code: 'invalid_reference',
          });
        }
        // Its sales take stock from this warehouse.
        if (!active || warehouseId !== before.warehouseId) {
          await assertNoOpenShift(tx, { registerId: before.id });
        }
        const [after] = await onDuplicate(
          DUPLICATE,
          tx
            .update(registers)
            .set({ name, warehouseId, active, version: version + 1 })
            .where(target)
            .returning(),
        );
        if (!after) throw new Error('Register was not updated');
        await writeAudit(tx, auth, {
          action: 'update',
          entity: 'registers',
          entityId: before.id,
          before: { name: before.name, warehouseId: before.warehouseId, active: before.active },
          after: { name, warehouseId, active },
        });
        return after;
      });
    },
  );
}
