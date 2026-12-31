import { withTenant, type Database } from '@pos/db';
import { tenants } from '@pos/db/platform';
import { API_PREFIX, taxRegistrationSchema, updateTaxRegistrationSchema } from '@pos/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { requireAuth } from '../../access.ts';
import { writeAudit } from '../../audit.ts';
import { AppError, assertVersion } from '../../errors.ts';

const registration = {
  from: tenants.taxRegisteredFrom,
  until: tenants.taxRegisteredUntil,
  version: tenants.version,
};

export function registerTenancy(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();

  // Every role reads this, because sales depend on it.
  app.get(
    `${API_PREFIX}/tax-registration`,
    { config: { access: 'view_items' }, schema: { response: { 200: taxRegistrationSchema } } },
    async (request) => {
      const [found] = await db
        .select(registration)
        .from(tenants)
        .where(eq(tenants.id, requireAuth(request).tenantId));
      if (!found) throw new AppError('not_found', 'Company not found');
      return found;
    },
  );

  app.put(
    `${API_PREFIX}/tax-registration`,
    {
      config: { access: 'administer' },
      schema: { body: updateTaxRegistrationSchema, response: { 200: taxRegistrationSchema } },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { from, until, version } = request.body;
      return withTenant(db, auth.tenantId, async (tx) => {
        // Tenants has no RLS, so the company always comes from the session.
        const own = eq(tenants.id, auth.tenantId);
        const [before] = await tx.select(registration).from(tenants).where(own).for('no key update');
        if (!before) throw new AppError('not_found', 'Company not found');
        assertVersion(before, version);
        const [after] = await tx
          .update(tenants)
          .set({ taxRegisteredFrom: from, taxRegisteredUntil: until, version: version + 1 })
          .where(own)
          .returning(registration);
        if (!after) throw new Error('Tax registration was not updated');
        await writeAudit(tx, auth, {
          action: 'update',
          entity: 'tenants',
          entityId: auth.tenantId,
          before: { taxRegisteredFrom: before.from, taxRegisteredUntil: before.until },
          after: { taxRegisteredFrom: from, taxRegisteredUntil: until },
        });
        return after;
      });
    },
  );
}
