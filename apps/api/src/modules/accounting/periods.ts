import { periods, withTenant, type Database } from '@pos/db';
import {
  API_PREFIX,
  createPeriodSchema,
  listQuerySchema,
  listResponseSchema,
  periodSchema,
  updatePeriodSchema,
} from '@pos/shared';
import { desc, eq, lt, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { idParams, requireAuth } from '../../access.ts';
import { writeAudit } from '../../audit.ts';
import { AppError, assertVersion, onDuplicate } from '../../errors.ts';
import { toPage } from '../../list.ts';
import { loadTenantSettings } from '../tenancy/settings.ts';
import { assertNotInClosedYear, holdPeriods } from './year-closes.ts';

const querySchema = listQuerySchema
  .pick({ limit: true })
  .extend({ cursor: z.iso.date().optional() });

export function registerPeriods(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();

  app.get(
    `${API_PREFIX}/periods`,
    {
      config: { access: 'manage_accounting' },
      schema: { querystring: querySchema, response: { 200: listResponseSchema(periodSchema) } },
    },
    async (request) => {
      const { cursor, limit } = request.query;
      const rows = await withTenant(db, requireAuth(request).tenantId, (tx) =>
        tx
          .select()
          .from(periods)
          .where(cursor ? lt(periods.startsOn, cursor) : undefined)
          .orderBy(desc(periods.startsOn))
          .limit(limit + 1),
      );
      return toPage(rows, limit, (period) => period.startsOn);
    },
  );

  // Opens the month before the first period or after the last, so there are never gaps.
  app.post(
    `${API_PREFIX}/periods`,
    {
      config: { access: 'manage_accounting' },
      schema: { body: createPeriodSchema, response: { 201: periodSchema } },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const startsOn = `${request.body.month}-01`;
      const created = await withTenant(db, auth.tenantId, async (tx) => {
        // One at a time per company: overlap checks of simultaneous inserts can deadlock.
        await holdPeriods(tx, auth.tenantId);
        await assertNotInClosedYear(tx, startsOn);
        const [row] = await onDuplicate(
          'This month already has a period',
          tx
            .insert(periods)
            .values({
              tenantId: auth.tenantId,
              createdBy: auth.userId,
              startsOn,
              endsOn: sql`(${startsOn}::date + interval '1 month - 1 day')::date`,
            })
            .returning(),
        );
        if (!row) throw new Error('Period was not created');
        const { rows } = await tx.execute<{ adjacent: boolean }>(sql`
          SELECT coalesce(bool_or(ends_on + 1 = ${row.startsOn}::date
                                  OR starts_on - 1 = ${row.endsOn}::date), true) AS adjacent
          FROM periods WHERE id <> ${row.id}`);
        if (!rows[0]?.adjacent) {
          throw new AppError('business_rule', 'Open the months in between first', {
            code: 'period_gap',
          });
        }
        await writeAudit(tx, auth, {
          action: 'create',
          entity: 'periods',
          entityId: row.id,
          after: { startsOn: row.startsOn, endsOn: row.endsOn },
        });
        return row;
      });
      return reply.status(201).send(created);
    },
  );

  // Closes a period, or opens it again for a reason that is logged. Waits for entries that are being posted into it.
  app.patch(
    `${API_PREFIX}/periods/:id`,
    {
      config: { access: 'manage_accounting' },
      schema: { params: idParams, body: updatePeriodSchema, response: { 200: periodSchema } },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { status, version, reason } = request.body;
      return withTenant(db, auth.tenantId, async (tx) => {
        const target = eq(periods.id, request.params.id);
        const [before] = await tx.select().from(periods).where(target).for('no key update');
        if (!before) throw new AppError('not_found', 'Period not found');
        assertVersion(before, version);
        if (status === 'open') await assertNotInClosedYear(tx, before.startsOn);
        const { today } = await loadTenantSettings(tx, auth.tenantId);
        const [after] = await tx
          .update(periods)
          .set({ status, version: version + 1, ...(status === 'open' && { reopenedOn: today }) })
          .where(target)
          .returning();
        if (!after) throw new Error('Period was not updated');
        await writeAudit(tx, auth, {
          action: 'update',
          entity: 'periods',
          entityId: before.id,
          before: { status: before.status },
          after: { status, ...(reason && { reason }) },
        });
        return after;
      });
    },
  );
}
