import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { withTenant, type Transaction } from '../src/client.ts';
import { idempotencyKeys } from '../src/schema.ts';
import { createTestDatabase } from './test-database.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
const role = `plain_${randomUUID().replaceAll('-', '')}`;
const [tenantA, tenantB] = [randomUUID(), randomUUID()];

beforeAll(async () => {
  database = await createTestDatabase();
  // The test user is a superuser, which skips RLS. T05 replaces this with the real app role.
  await database.pool.query(`CREATE ROLE ${role}; GRANT ALL ON idempotency_keys TO ${role}`);
  await asTenant(tenantA, (tx) => tx.insert(idempotencyKeys).values(row(tenantA)));
});
afterAll(async () => {
  await database.pool.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
  await database.pool.end();
});

const row = (tenantId: string) => ({
  tenantId,
  createdBy: randomUUID(),
  key: 'k',
  requestHash: 'h',
  expiresAt: new Date(),
});

function asTenant<T>(tenantId: string, work: (tx: Transaction) => Promise<T>) {
  return withTenant(database.db, tenantId, async (tx) => {
    await tx.execute(sql.raw(`SET LOCAL ROLE ${role}`));
    return work(tx);
  });
}

test('a tenant sees and changes only its own rows', async () => {
  expect(await asTenant(tenantA, (tx) => tx.select().from(idempotencyKeys))).toHaveLength(1);
  expect(await asTenant(tenantB, (tx) => tx.select().from(idempotencyKeys))).toHaveLength(0);
  const deleted = await asTenant(tenantB, (tx) => tx.delete(idempotencyKeys).returning());
  expect(deleted).toHaveLength(0);
});

test('a tenant cannot write rows for another tenant', async () => {
  await expect(
    asTenant(tenantB, (tx) => tx.insert(idempotencyKeys).values(row(tenantA))),
  ).rejects.toMatchObject({ cause: { message: expect.stringContaining('row-level security') as string } });
});

test('queries without a tenant fail instead of returning rows', async () => {
  const query = database.db.transaction(async (tx) => {
    await tx.execute(sql.raw(`SET LOCAL ROLE ${role}`));
    return tx.select().from(idempotencyKeys);
  });
  await expect(query).rejects.toThrow();
});
