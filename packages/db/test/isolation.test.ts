import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { withTenant } from '../src/client.ts';
import { idempotencyKeys } from '../src/schema.ts';
import { createTenant, createTestDatabase } from './test-database.ts';

type Tenant = Awaited<ReturnType<typeof createTenant>>;
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let a: Tenant;
let b: Tenant;

const row = (tenant: Tenant, key = 'k') => ({
  tenantId: tenant.tenantId,
  createdBy: tenant.userId,
  key,
  requestHash: 'h',
  expiresAt: new Date(),
});
const causedBy = (text: string) => ({
  cause: { message: expect.stringContaining(text) as string },
});

beforeAll(async () => {
  database = await createTestDatabase();
  a = await createTenant(database.db);
  b = await createTenant(database.db);
  await withTenant(database.db, a.tenantId, (tx) => tx.insert(idempotencyKeys).values(row(a)));
});
afterAll(() => database.close());

test('a tenant sees and changes only its own rows', async () => {
  const { db } = database;
  expect(await withTenant(db, a.tenantId, (tx) => tx.select().from(idempotencyKeys))).toHaveLength(1);
  await withTenant(db, b.tenantId, async (tx) => {
    expect(await tx.select().from(idempotencyKeys)).toHaveLength(0);
    expect(await tx.update(idempotencyKeys).set({ key: 'x' }).returning()).toHaveLength(0);
    expect(await tx.delete(idempotencyKeys).returning()).toHaveLength(0);
  });
});

test('a tenant cannot write rows for another tenant', async () => {
  const { db } = database;
  await expect(
    withTenant(db, b.tenantId, (tx) => tx.insert(idempotencyKeys).values(row(a, 'new'))),
  ).rejects.toMatchObject(causedBy('row-level security'));
  await expect(
    withTenant(db, a.tenantId, (tx) =>
      tx.update(idempotencyKeys).set({ tenantId: b.tenantId }).where(eq(idempotencyKeys.key, 'k')),
    ),
  ).rejects.toMatchObject(causedBy('row-level security'));
});

test('a row cannot name an author from another tenant', async () => {
  await expect(
    withTenant(database.db, a.tenantId, (tx) =>
      tx.insert(idempotencyKeys).values({ ...row(a, 'new'), createdBy: b.userId }),
    ),
  ).rejects.toMatchObject(causedBy('foreign key'));
});

test('the tenant does not outlive its transaction', async () => {
  await withTenant(database.db, a.tenantId, (tx) => tx.select().from(idempotencyKeys));
  await expect(database.db.select().from(idempotencyKeys)).rejects.toThrow();
});
