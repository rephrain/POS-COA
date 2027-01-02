import { randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { inject } from 'vitest';
import { createDatabase, type Database } from '../src/client.ts';
import { migrate } from '../src/migrate.ts';
import { memberships, tenants, users } from '../src/platform.ts';

/** Creates an empty database on the shared test server and returns its URL for pos_owner. */
export async function createEmptyDatabase(): Promise<string> {
  const url = new URL(inject('postgresUrl'));
  const name = `test_${randomUUID().replaceAll('-', '')}`;
  const admin = new Client({ connectionString: url.href });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name} OWNER pos_owner`);
  await admin.end();
  url.pathname = name;
  url.username = 'pos_owner';
  return url.href;
}

/**
 * Creates a fully migrated database. `db` connects as pos_app, like the real app.
 * `owner` connects as pos_owner, for test-only tables.
 */
export async function createTestDatabase() {
  const ownerUrl = await createEmptyDatabase();
  const url = new URL(ownerUrl);
  await migrate(url.href);
  const owner = new Pool({ connectionString: url.href });
  url.username = 'pos_app';
  const { db, pool } = createDatabase(url.href);
  return {
    db,
    owner,
    /** For tests of the job queue, which has connections of its own. */
    urls: { app: url.href, owner: ownerUrl },
    close: async () => {
      await Promise.all([pool.end(), owner.end()]);
    },
  };
}

/** As if everything that was done with this company on the platform happened so many days earlier. */
export async function passDays(owner: Pool, tenantId: string, days: number): Promise<void> {
  await owner.query(`
    BEGIN;
    ALTER TABLE tenants DISABLE TRIGGER suspended_at;
    ALTER TABLE platform_log DISABLE TRIGGER append_only;
    UPDATE tenants SET suspended_at = suspended_at - interval '${days} days',
      exported_at = exported_at - interval '${days} days' WHERE id = '${tenantId}';
    UPDATE platform_log SET created_at = created_at - interval '${days} days' WHERE tenant_id = '${tenantId}';
    ALTER TABLE tenants ENABLE TRIGGER suspended_at;
    ALTER TABLE platform_log ENABLE TRIGGER append_only;
    COMMIT`);
}

/** Creates a tenant with one owner. */
export async function createTenant(db: Database): Promise<{ tenantId: string; userId: string }> {
  const [tenantId, userId] = [randomUUID(), randomUUID()];
  await db.insert(tenants).values({
    id: tenantId,
    name: 'Test shop',
    slug: tenantId,
    timezone: 'Asia/Jakarta',
    currency: 'IDR',
    decimals: 0,
    language: 'en',
  });
  await db.insert(users).values({ id: userId, email: `${userId}@example.com`, passwordHash: 'x' });
  await db.insert(memberships).values({ tenantId, userId, createdBy: userId, role: 'owner' });
  return { tenantId, userId };
}
