import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, inject, test } from 'vitest';
import { withTenant } from '../src/client.ts';
import { memberships, platformLog, sessions, tenants, users, userTokens } from '../src/platform.ts';
import { sampleInsert, tenantTables } from './tenant-tables.ts';
import { createTenant, createTestDatabase, passDays } from './test-database.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let admin: Client;
let boss: string;
let a: Awaited<ReturnType<typeof createTenant>>;
let b: Awaited<ReturnType<typeof createTenant>>;

beforeAll(async () => {
  database = await createTestDatabase();
  const url = new URL(inject('postgresUrl'));
  url.pathname = new URL(database.urls.owner).pathname;
  admin = new Client({ connectionString: url.href });
  await admin.connect();
  boss = (await createTenant(database.db)).userId;
  await database.db.update(users).set({ isPlatformAdmin: true }).where(eq(users.id, boss));
});
afterAll(async () => {
  await admin.end();
  await database.close();
});
beforeEach(async () => {
  a = await createTenant(database.db);
  b = await createTenant(database.db);
});

const refusal = async (work: PromiseLike<unknown>) => {
  try {
    await work;
    return 'allowed';
  } catch (error) {
    const { cause, message } = error as Error;
    return cause instanceof Error ? cause.message : message;
  }
};
const remove = (tenantId: string, by = boss) =>
  database.db.execute(sql`SELECT delete_tenant(${tenantId}, ${by}, 'Closed')`);
const suspend = (tenantId: string) =>
  database.db.update(tenants).set({ status: 'suspended' }).where(eq(tenants.id, tenantId));
const ask = (tenantId: string) =>
  database.db.insert(platformLog).values({ userId: boss, action: 'export', tenantId, tenantName: 'Test shop' });

/** Does something as the superuser, without triggers and foreign keys. */
async function unchecked(...statements: string[]): Promise<void> {
  await admin.query('BEGIN');
  await admin.query('SET LOCAL session_replication_role = replica');
  for (const statement of statements) await admin.query(statement);
  await admin.query('COMMIT');
}
const age = (tenantId: string, days: number) => passDays(database.owner, tenantId, days);
async function makeDeletable(tenantId: string): Promise<void> {
  await suspend(tenantId);
  await ask(tenantId);
  await age(tenantId, 31);
}

test('a company is deleted from every table, posted records too, and no other company is touched', async () => {
  const tables = await tenantTables(admin);
  const { rows: checks } = await admin.query<{ statement: string }>(
    `SELECT format('ALTER TABLE %s DROP CONSTRAINT %I', conrelid::regclass, conname) AS statement
     FROM pg_constraint WHERE contype = 'c' AND conrelid::regclass::text = ANY ($1)`,
    [tables.map((name) => name.replace('public.', ''))],
  );
  // One posted row in each table, made without documents around it. apps/api tests real ones.
  await unchecked(...checks.map(({ statement }) => statement));
  for (const table of tables) {
    const insert = await sampleInsert(admin, table);
    for (const { tenantId } of [a, b]) await unchecked(insert.replaceAll('$1', `'${tenantId}'`));
  }
  const { rows: documents } = await admin.query<{ name: string }>(
    "SELECT attrelid::regclass::text AS name FROM pg_attribute JOIN pg_class c ON c.oid = attrelid WHERE attname = 'status' AND relrowsecurity",
  );
  for (const { name } of documents) await unchecked(`UPDATE ${name} SET status = 'posted'`);
  const count = async (tenantId: string) => {
    const counts: Record<string, number> = {};
    for (const table of tables) {
      const { rowCount } = await admin.query(`SELECT FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      counts[table] = rowCount ?? 0;
    }
    return counts;
  };
  const one = Object.fromEntries(tables.map((table) => [table, 1]));
  expect(await count(a.tenantId)).toEqual(one);

  await makeDeletable(a.tenantId);
  expect(await refusal(remove(a.tenantId))).toBe('allowed');
  expect(await count(a.tenantId)).toEqual(Object.fromEntries(tables.map((table) => [table, 0])));
  expect(await count(b.tenantId)).toEqual(one);
  expect((await database.db.select().from(tenants)).map(({ id }) => id)).not.toContain(a.tenantId);
  expect(await database.db.select().from(memberships).where(eq(memberships.tenantId, b.tenantId))).toHaveLength(1);
  expect(
    await database.db.select().from(platformLog).where(eq(platformLog.tenantId, a.tenantId)),
  ).toMatchObject([{ action: 'export' }, { action: 'delete', userId: boss, tenantName: 'Test shop', reason: 'Closed' }]);
});

test('only after 30 days of suspension, in which the owners could download their data', async () => {
  const NOT_YET = 'This company cannot be deleted yet';
  expect(await refusal(remove(a.tenantId))).toBe(NOT_YET);
  await ask(a.tenantId);
  await age(a.tenantId, 40);
  expect(await refusal(remove(a.tenantId)), 'not suspended').toBe(NOT_YET);
  await suspend(a.tenantId);
  await age(a.tenantId, 40);
  expect(await refusal(remove(a.tenantId)), 'asked only before it was suspended').toBe(NOT_YET);
  await ask(a.tenantId);
  await age(a.tenantId, 29);
  expect(await refusal(remove(a.tenantId)), 'asked 29 days ago').toBe(NOT_YET);
  await age(a.tenantId, 2);
  expect(await refusal(remove(a.tenantId))).toBe('allowed');

  // Downloading takes the place of asking, but not of the 30 days.
  await suspend(b.tenantId);
  await database.db.update(tenants).set({ exportedAt: sql`now()` }).where(eq(tenants.id, b.tenantId));
  await age(b.tenantId, 29);
  expect(await refusal(remove(b.tenantId))).toBe(NOT_YET);
  await age(b.tenantId, 2);
  expect(await refusal(remove(b.tenantId))).toBe('allowed');
});

test('the app cannot change when a company was suspended, and a new suspension starts again', async () => {
  await suspend(a.tenantId);
  await ask(a.tenantId);
  await age(a.tenantId, 40);
  const since = async () =>
    (await database.db.select().from(tenants).where(eq(tenants.id, a.tenantId)))[0]?.suspendedAt?.getTime() ?? null;
  const first = await since();
  await database.db.update(tenants).set({ suspendedAt: new Date(0) }).where(eq(tenants.id, a.tenantId));
  await suspend(a.tenantId);
  expect(await since()).toBe(first);
  await database.db.update(tenants).set({ status: 'active' }).where(eq(tenants.id, a.tenantId));
  expect(await since()).toBeNull();
  await suspend(a.tenantId);
  expect(await since()).toBeGreaterThan(Date.now() - 60_000);
  expect(await refusal(remove(a.tenantId))).toContain('cannot be deleted yet');
});

test('only a platform administrator can delete', async () => {
  await makeDeletable(a.tenantId);
  expect(await refusal(remove(a.tenantId, a.userId))).toContain('Only a platform administrator');
  await database.db.update(users).set({ status: 'disabled' }).where(eq(users.id, boss));
  expect(await refusal(remove(a.tenantId))).toContain('Only a platform administrator');
  await database.db.update(users).set({ status: 'active' }).where(eq(users.id, boss));
});

test('the app cannot use the way around the rules for posted records', async () => {
  const grant = 'GRANT DELETE ON audit_log, journal_entries, stock_movements TO pos_app';
  await database.owner.query(grant);
  await unchecked(`INSERT INTO journal_entries (tenant_id, created_by, entry_date, period_id, source_type, source_id, rule_version)
    VALUES ('${a.tenantId}', '${a.userId}', '2027-01-01', '${randomUUID()}', 'x', '${randomUUID()}', 1)`);
  const deletion = withTenant(database.db, a.tenantId, async (tx) => {
    await tx.execute(sql`SELECT set_config('app.deleting_tenant', ${a.tenantId}, true)`);
    await tx.execute(sql`DELETE FROM journal_entries`);
  });
  expect(await refusal(deletion)).toContain('cannot be changed');
  await database.owner.query(grant.replace('GRANT', 'REVOKE').replace(' TO ', ' FROM '));
  for (const statement of ["UPDATE platform_log SET reason = 'x'", 'DELETE FROM platform_log']) {
    expect(await refusal(database.db.execute(statement))).toContain('permission denied');
  }
  await ask(a.tenantId);
  expect(await refusal(database.owner.query('DELETE FROM platform_log'))).toContain('cannot be changed');
});

test('people who were only in that company are deleted, and others stay', async () => {
  const person = async (...companies: string[]) => {
    const id = randomUUID();
    await database.db.insert(users).values({ id, email: `${id}@example.com`, passwordHash: 'x' });
    for (const tenantId of companies) {
      await database.db.insert(memberships).values({ tenantId, userId: id, createdBy: a.userId, role: 'cashier' });
    }
    return id;
  };
  const link = (userId: string, purpose: 'invitation' | 'signup' | 'password_reset', tenant?: typeof a) =>
    database.db.insert(userTokens).values({
      userId, purpose, tokenHash: Buffer.from(randomUUID()), expiresAt: new Date(Date.now() + 1e6),
      ...(tenant && { tenantId: tenant.tenantId, createdBy: tenant.userId, role: 'cashier' as const }),
    });
  // The owner of a also added people to b, which must not keep that owner or stop the deletion.
  await database.db.insert(memberships).values({ tenantId: b.tenantId, userId: a.userId, createdBy: a.userId, role: 'owner' });
  const onlyHere = await person(a.tenantId);
  const both = await person(a.tenantId, b.tenantId);
  const [invitedHere, invitedToBoth, starting] = [await person(), await person(), await person(a.tenantId)];
  await link(onlyHere, 'password_reset');
  await link(invitedHere, 'invitation', a);
  await link(invitedToBoth, 'invitation', a);
  await link(invitedToBoth, 'invitation', b);
  await link(starting, 'signup');
  const inCompany = { tenantId: a.tenantId, expiresAt: new Date(Date.now() + 1e6) };
  await database.db.insert(sessions).values([onlyHere, both].map((userId) =>
    ({ ...inCompany, userId, tokenHash: Buffer.from(randomUUID()) })));

  await makeDeletable(a.tenantId);
  await remove(a.tenantId);
  const left = (await database.db.select().from(users)).map(({ id }) => id);
  expect(left).toEqual(expect.arrayContaining([a.userId, both, invitedToBoth, starting]));
  expect(left).not.toContain(onlyHere);
  expect(left).not.toContain(invitedHere);
  expect(await database.db.select().from(sessions)).toMatchObject([{ userId: both, tenantId: null, revokedAt: null }]);
});

test('PostgreSQL refuses every change for a suspended company, and reading works', async () => {
  const insert = sql`INSERT INTO units (tenant_id, created_by, name) VALUES (${a.tenantId}, ${a.userId}, 'pcs')`;
  await withTenant(database.db, a.tenantId, (tx) => tx.execute(insert));
  await suspend(a.tenantId);
  for (const statement of [insert, sql`UPDATE units SET name = 'x'`, sql`UPDATE tenants SET name = 'x'`,
    sql`SELECT FROM units FOR UPDATE`, sql`SELECT delete_tenant(${a.tenantId}, ${boss}, 'x')`]) {
    for (const snapshot of [false, true]) {
      const attempt = withTenant(database.db, a.tenantId, (tx) => tx.execute(statement), { snapshot });
      expect(await refusal(attempt)).toContain('read-only transaction');
    }
  }
  const read = await withTenant(database.db, a.tenantId, (tx) => tx.execute(sql`SELECT name FROM units`));
  expect(read.rows).toEqual([{ name: 'pcs' }]);
  // The next transaction on the same connections can write again.
  for (let i = 0; i < 20; i++) {
    await withTenant(database.db, b.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO units (tenant_id, created_by, name) VALUES (${b.tenantId}, ${b.userId}, ${`u${i}`})`));
  }
});
