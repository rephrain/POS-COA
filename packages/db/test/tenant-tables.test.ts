import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, afterEach, beforeEach, expect, inject, test } from 'vitest';
import { createEmptyDatabase } from './test-database.ts';
import { installJobs } from '../src/jobs.ts';
import { migrate } from '../src/migrate.ts';
import { isolationProblems, PLATFORM_TABLES, sampleInsert, tenantTables } from './tenant-tables.ts';

// Reads the real schema, so a table added by a migration is tested without listing it here.
const ownerUrl = await createEmptyDatabase();
await migrate(ownerUrl);
await installJobs(ownerUrl);
const adminUrl = new URL(inject('postgresUrl'));
adminUrl.pathname = new URL(ownerUrl).pathname;
const admin = new Client({ connectionString: adminUrl.href });
await admin.connect();
const tables = await tenantTables(admin);

beforeEach(() => admin.query('BEGIN'));
afterEach(() => admin.query('ROLLBACK'));
afterAll(() => admin.end());

test('every table follows the isolation rules', async () => {
  expect(await isolationProblems(admin)).toEqual([]);
});

test('the search finds tenant tables, and every exempt table exists', async () => {
  expect(tables).toEqual(expect.arrayContaining(['public.audit_log', 'public.idempotency_keys']));
  for (const table of PLATFORM_TABLES) {
    const { rows } = await admin.query('SELECT to_regclass($1) IS NOT NULL AS found', [table]);
    expect(rows, table).toEqual([{ found: true }]);
  }
});

/** Runs a statement as the app and returns its error, keeping the transaction usable. */
async function refusal(statement: string, values: string[] = []): Promise<string> {
  await admin.query('SAVEPOINT attempt');
  try {
    await admin.query(statement, values);
    return 'allowed';
  } catch (error) {
    return (error as Error).message;
  } finally {
    await admin.query('ROLLBACK TO attempt');
  }
}

test.each(tables)('%s: a tenant cannot reach another tenant’s rows', async (table) => {
  const [a, b] = [randomUUID(), randomUUID()];
  // Leave only RLS standing between the app and the rows. All of this is rolled back.
  await admin.query(`SET LOCAL session_replication_role = replica`); // No foreign keys or triggers.
  const checks = await admin.query<{ name: string }>(
    `SELECT quote_ident(conname) AS name FROM pg_constraint
     WHERE conrelid = $1::regclass AND contype = 'c'`,
    [table],
  );
  for (const { name } of checks.rows) await admin.query(`ALTER TABLE ${table} DROP CONSTRAINT ${name}`);
  await admin.query(`GRANT ALL ON ${table} TO pos_app`);
  const insert = await sampleInsert(admin, table);
  await admin.query(insert, [a]);
  await admin.query(insert, [b]);

  await admin.query('SET LOCAL ROLE pos_app');
  // The setting is unknown on a new connection, and empty on one that served a tenant before.
  expect(await refusal(`SELECT * FROM ${table}`)).toMatch(
    /^(unrecognized configuration parameter "app.tenant_id"|invalid input syntax for type uuid: "")$/,
  );

  await admin.query("SELECT set_config('app.tenant_id', $1, true)", [a]);
  const seen = await admin.query(`SELECT tenant_id FROM ${table}`);
  expect(seen.rows).toEqual([{ tenant_id: a }]);
  expect(await refusal(insert, [b])).toContain('row-level security');
  expect(await refusal(`UPDATE ${table} SET tenant_id = $1`, [b])).toContain('row-level security');
  expect((await admin.query(`UPDATE ${table} SET tenant_id = tenant_id`)).rowCount).toBe(1);
  expect((await admin.query(`DELETE FROM ${table}`)).rowCount).toBe(1);
  // After the delete, because sample rows of one tenant can share a unique key.
  expect(await refusal(insert, [a])).toBe('allowed');

  await admin.query('RESET ROLE');
  const left = await admin.query(`SELECT tenant_id FROM ${table}`);
  expect(left.rows).toEqual([{ tenant_id: b }]);
});

const GOOD = `CREATE TABLE t (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants (id), code text,
  UNIQUE (tenant_id, id));`;

test('a table made the documented way passes', async () => {
  await admin.query(`${GOOD} SELECT protect_tenant_table('t')`);
  expect(await isolationProblems(admin)).toEqual([]);
  expect(await tenantTables(admin)).toContain('public.t');
});

test.each([
  ['no protection', GOOD, 'RLS is not enabled'],
  ['no tenant_id', 'CREATE TABLE t (id uuid)', 'needs tenant_id'],
  [
    'an optional tenant_id',
    `${GOOD} SELECT protect_tenant_table('t'); ALTER TABLE t ALTER tenant_id DROP NOT NULL`,
    'needs tenant_id',
  ],
  [
    'RLS that the owner skips',
    `${GOOD} SELECT protect_tenant_table('t'); ALTER TABLE t NO FORCE ROW LEVEL SECURITY`,
    'RLS is not forced',
  ],
  [
    'a second, open policy',
    `${GOOD} SELECT protect_tenant_table('t'); CREATE POLICY open ON t USING (true)`,
    'must have only the policy',
  ],
  [
    'a policy that checks only reads',
    `${GOOD} ALTER TABLE t ENABLE ROW LEVEL SECURITY; ALTER TABLE t FORCE ROW LEVEL SECURITY;
     CREATE POLICY p ON t FOR SELECT USING (tenant_id = current_setting('app.tenant_id')::uuid)`,
    'must have only the policy',
  ],
  [
    'no reference to tenants',
    `CREATE TABLE t (id uuid, tenant_id uuid NOT NULL); SELECT protect_tenant_table('t')`,
    'tenant_id must reference tenants',
  ],
  [
    'a foreign key without tenant_id',
    `${GOOD} SELECT protect_tenant_table('t');
     ALTER TABLE t ADD COLUMN log_id uuid REFERENCES audit_log (id)`,
    'foreign key t_log_id_fkey must include tenant_id',
  ],
  [
    'an author outside the tenant',
    `${GOOD} SELECT protect_tenant_table('t');
     ALTER TABLE t ADD COLUMN created_by uuid REFERENCES users (id)`,
    'foreign key t_created_by_fkey must include tenant_id',
  ],
  [
    'uniqueness across tenants',
    `${GOOD} SELECT protect_tenant_table('t'); CREATE UNIQUE INDEX t_code ON t (code)`,
    'unique index t_code must include tenant_id',
  ],
  ['another schema', 'CREATE SCHEMA s; CREATE TABLE s.t (id uuid)', 's.t: RLS is not enabled'],
  ['a view', 'CREATE VIEW v AS SELECT * FROM audit_log', 'security_invoker'],
  ['a materialized view', 'CREATE MATERIALIZED VIEW m AS SELECT 1 AS x', 'cannot be isolated'],
])('a new table with %s is reported', async (_name, statement, problem) => {
  await admin.query(statement);
  expect((await isolationProblems(admin)).join('\n')).toContain(problem);
});
