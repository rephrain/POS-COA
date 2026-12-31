import { drizzle } from 'drizzle-orm/node-postgres';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { assertRestrictedRole } from '../src/client.ts';
import { createTenant, createTestDatabase } from './test-database.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;

beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(() => database.close());

test('the app role is restricted and the owner role is refused', async () => {
  await expect(assertRestrictedRole(database.db)).resolves.toBeUndefined();
  await expect(assertRestrictedRole(drizzle({ client: database.owner }))).rejects.toThrow(
    'can bypass RLS',
  );
});

test.each([
  ['become the owner', 'SET ROLE pos_owner', 'permission denied'],
  ['turn RLS off on a table', 'ALTER TABLE idempotency_keys DISABLE ROW LEVEL SECURITY', 'must be owner'],
  ['drop a policy', 'DROP POLICY tenant_isolation ON idempotency_keys', 'must be owner'],
  ['give itself BYPASSRLS', 'ALTER ROLE pos_app BYPASSRLS', 'permission denied'],
  ['create tables', 'CREATE TABLE t (id int)', 'permission denied'],
  ['read migration history', 'SELECT * FROM schema_migrations', 'permission denied'],
  ['delete tenants', 'DELETE FROM tenants', 'permission denied'],
])('the app role cannot %s', async (_name, statement, message) => {
  await expect(database.db.execute(statement)).rejects.toMatchObject({
    cause: { message: expect.stringContaining(message) as string },
  });
});

test('turning row_security off raises an error instead of returning rows', async () => {
  const { tenantId } = await createTenant(database.db);
  const query = database.db.transaction(async (tx) => {
    await tx.execute(`SET LOCAL app.tenant_id = '${tenantId}'`);
    await tx.execute('SET LOCAL row_security = off');
    return tx.execute('SELECT * FROM idempotency_keys');
  });
  await expect(query).rejects.toMatchObject({
    cause: { message: expect.stringContaining('row-level security') as string },
  });
});

test('protect_tenant_table isolates a new table, even from its owner', async () => {
  const [a, b] = [await createTenant(database.db), await createTenant(database.db)];
  await database.owner.query(`
    CREATE TABLE sample (tenant_id uuid NOT NULL);
    INSERT INTO sample VALUES ('${a.tenantId}'), ('${b.tenantId}');
    SELECT protect_tenant_table('sample')`);
  await expect(database.owner.query('SELECT * FROM sample')).rejects.toThrow('app.tenant_id');

  const client = await database.owner.connect();
  await client.query('BEGIN');
  await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [a.tenantId]);
  const { rows } = await client.query('SELECT tenant_id FROM sample');
  await client.query('ROLLBACK');
  client.release();
  expect(rows).toEqual([{ tenant_id: a.tenantId }]);
});
