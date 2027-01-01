import type { Database, Transaction } from '@pos/db';
import { memberships, platformLog, tenants, users } from '@pos/db/platform';
import {
  API_PREFIX,
  deleteTenantSchema,
  listResponseSchema,
  pageQuerySchema,
  platformReasonSchema,
  platformTenantSchema,
  type PlatformTenant,
} from '@pos/shared';
import { and, asc, eq, gt, sql, type SQL } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { idParams, requireAuth } from '../../access.ts';
import type { Downloads } from '../../downloads.ts';
import { AppError } from '../../errors.ts';
import { toPage } from '../../list.ts';
import type { Mailer } from '../../mail.ts';
import { RateLimiter } from '../identity/rate-limit.ts';
import { requireSession } from '../identity/routes.ts';
import { exportTenant } from './export.ts';

interface PlatformOptions {
  db: Database;
  mailer: Mailer;
  publicUrl: string;
  downloads: Downloads;
}

const time = (value: SQL): SQL<Date | null> =>
  sql`${value}`.mapWith((text: string) => new Date(text));
const columns = {
  id: tenants.id,
  name: tenants.name,
  slug: tenants.slug,
  createdAt: tenants.createdAt,
  suspendedAt: tenants.suspendedAt,
  exportedAt: tenants.exportedAt,
  askedAt: time(sql`(SELECT min(l.created_at) FROM platform_log l
    WHERE l.tenant_id = tenants.id AND l.action = 'export' AND l.created_at >= tenants.suspended_at)`),
  deletableFrom: time(sql`deletable_from(tenants)`),
  owners: sql<string[]>`ARRAY(SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id
    WHERE m.tenant_id = tenants.id AND m.role = 'owner' AND m.active AND u.status = 'active' ORDER BY u.email)`,
};
type Found = Omit<PlatformTenant, 'createdAt' | 'suspendedAt' | 'exportedAt' | 'askedAt' | 'deletableFrom'> &
  Record<'suspendedAt' | 'exportedAt' | 'askedAt' | 'deletableFrom', Date | null> & { createdAt: Date; slug: string };

const show = ({ id, name, owners, createdAt, ...dates }: Found): PlatformTenant => ({
  id,
  name,
  owners,
  createdAt: createdAt.toISOString(),
  suspendedAt: dates.suspendedAt?.toISOString() ?? null,
  exportedAt: dates.exportedAt?.toISOString() ?? null,
  askedAt: dates.askedAt?.toISOString() ?? null,
  deletableFrom: dates.deletableFrom?.toISOString() ?? null,
});

/** Holds the company until the change is saved. */
async function lockTenant(tx: Transaction, id: string): Promise<Found> {
  await tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, id)).for('no key update');
  const [found] = await tx.select(columns).from(tenants).where(eq(tenants.id, id));
  if (!found) throw new AppError('not_found', 'Company not found');
  return found;
}

/**
 * What platform administrators do with companies, each recorded in platform_log. They see who owns
 * a company, never its business data. Its owners download that themselves.
 */
export function registerPlatform(root: FastifyInstance, { db, mailer, publicUrl, downloads }: PlatformOptions): void {
  const app = root.withTypeProvider<ZodTypeProvider>();
  const exportsPerTenant = new RateLimiter(10, 60 * 60_000);

  app.get(
    `${API_PREFIX}/export`,
    { config: { access: 'administer' } },
    async (request, reply) => {
      const auth = requireAuth(request);
      exportsPerTenant.hit(auth.tenantId);
      const file = await downloads.make(auth.tenantId, (target) => exportTenant(db, auth, target));
      const day = new Date().toISOString().slice(0, 10);
      return reply
        .header('content-type', 'application/zip')
        .header('content-disposition', `attachment; filename="company-data-${day}.zip"`)
        .send(file.createReadStream({ start: 0 }));
    },
  );

  app.get(
    `${API_PREFIX}/platform/tenants`,
    {
      config: { access: 'platform' },
      schema: {
        querystring: pageQuerySchema,
        response: { 200: listResponseSchema(platformTenantSchema) },
      },
    },
    async (request) => {
      const { limit, cursor, q } = request.query;
      const text = q?.toLowerCase();
      const rows = await db
        .select(columns)
        .from(tenants)
        .where(
          and(
            cursor ? gt(tenants.slug, cursor) : undefined,
            text
              ? sql`(position(${text} in lower(${tenants.name})) > 0 OR EXISTS (
                  SELECT FROM ${memberships} JOIN ${users} ON ${users.id} = ${memberships.userId}
                  WHERE ${memberships.tenantId} = ${tenants.id} AND ${memberships.role} = 'owner'
                    AND ${memberships.active} AND position(${text} in ${users.email}) > 0))`
              : undefined,
          ),
        )
        .orderBy(asc(tenants.slug))
        .limit(limit + 1);
      const page = toPage(rows, limit, ({ slug }) => slug);
      return { ...page, items: page.items.map(show) };
    },
  );

  /** Records what was done, in the same transaction. */
  const record = (
    tx: Pick<Database, 'insert'>,
    action: 'suspend' | 'resume' | 'export',
    userId: string,
    { id, name }: Pick<Found, 'id' | 'name'>,
    reason?: string,
  ) => tx.insert(platformLog).values({ userId, action, tenantId: id, tenantName: name, reason });

  for (const [action, status] of [['suspend', 'suspended'], ['resume', 'active']] as const) {
    app.post(
      `${API_PREFIX}/platform/tenants/:id/${action}`,
      {
        config: { access: 'platform' },
        schema: { params: idParams, body: platformReasonSchema, response: { 200: platformTenantSchema } },
      },
      async (request) => {
        const { userId } = requireSession(request);
        const { id } = request.params;
        return db.transaction(async (tx) => {
          const before = await lockTenant(tx, id);
          if ((before.suspendedAt !== null) === (status === 'suspended')) {
            throw new AppError('conflict', `This company is ${status} already`, { code: `already_${status}` });
          }
          await tx.update(tenants).set({ status }).where(eq(tenants.id, id));
          await record(tx, action, userId, before, request.body.reason);
          return show(await lockTenant(tx, id));
        });
      },
    );
  }

  // Asks the owners to download the data, because administrators may not see it.
  app.post(
    `${API_PREFIX}/platform/tenants/:id/export`,
    { config: { access: 'platform' }, schema: { params: idParams, response: { 200: platformTenantSchema } } },
    async (request) => {
      const { userId } = requireSession(request);
      const { id } = request.params;
      const [company] = await db
        .select({ ...columns, ifAskedNow: time(sql`now() + suspension_period()`) })
        .from(tenants)
        .where(eq(tenants.id, id));
      if (!company) throw new AppError('not_found', 'Company not found');
      const deletable = (company.deletableFrom ?? company.ifAskedNow)?.toISOString().slice(0, 10) ?? '';
      try {
        for (const email of company.owners) {
          await mailer.send({
            to: email,
            subject: `Download the data of ${company.name}`,
            text: [
              `Please download all data of ${company.name} and keep it. The law can require you to keep your books for years.`,
              `Sign in and choose Download all data:\n${publicUrl}/company-settings`,
              ...(company.suspendedAt
                ? [`The company is suspended. It can be deleted for good, with all its data, from ${deletable}, or earlier once an owner has downloaded the data.`]
                : []),
            ].join('\n\n'),
          });
        }
      } catch (error) {
        request.log.error(error, 'Export email failed');
        throw new AppError('unavailable', 'The email could not be sent. Try again', { code: 'email_failed' });
      }
      return db.transaction(async (tx) => {
        await record(tx, 'export', userId, await lockTenant(tx, id));
        return show(await lockTenant(tx, id));
      });
    },
  );

  app.post(
    `${API_PREFIX}/platform/tenants/:id/delete`,
    { config: { access: 'platform' }, schema: { params: idParams, body: deleteTenantSchema } },
    async (request, reply) => {
      const { userId } = requireSession(request);
      const { id } = request.params;
      const { name, reason } = request.body;
      await db.transaction(async (tx) => {
        const company = await lockTenant(tx, id);
        if (name.trim() !== company.name) {
          throw new AppError('business_rule', 'The name is not the name of this company', { code: 'wrong_name' });
        }
        if (!company.deletableFrom || company.deletableFrom > new Date()) {
          throw new AppError(
            'business_rule',
            'A company can be deleted 30 days after it was suspended and its owners were asked to download the data',
            { code: 'not_deletable' },
          );
        }
        // Checks the same again, and is the only way to delete posted records.
        await tx.execute(sql`SELECT delete_tenant(${id}, ${userId}, ${reason})`);
      });
      return reply.status(204).send();
    },
  );
}
