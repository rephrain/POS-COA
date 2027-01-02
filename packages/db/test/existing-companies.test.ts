import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { expect, test } from 'vitest';
import { migrate } from '../src/migrate.ts';
import { createEmptyDatabase } from './test-database.ts';

const MIGRATIONS = new URL('../migrations/', import.meta.url).pathname;

test('0011 and 0013 give existing companies what signup now creates', async () => {
  const url = await createEmptyDatabase();
  const directory = await mkdtemp(join(tmpdir(), 'migrations-'));
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    for (const name of await readdir(MIGRATIONS)) {
      if (name < '0011') await cp(join(MIGRATIONS, name), join(directory, name));
    }
    await migrate(url, directory);

    const [user, set, unset] = [1, 2, 3].map((n) => `00000000-0000-0000-0000-00000000000${n}`);
    await client.query(`INSERT INTO users (id, email, password_hash) VALUES ('${user}', 'a@b.c', 'x')`);
    for (const id of [set, unset]) {
      await client.query(
        `INSERT INTO tenants (id, name, slug, timezone, currency, decimals)
         VALUES ($1::uuid, 'x', $1::uuid::text, 'UTC', 'IDR', 0)`,
        [id],
      );
      await client.query(
        `INSERT INTO memberships (tenant_id, user_id, created_by, role) VALUES ($1, $2, $2, 'owner')`,
        [id, user],
      );
    }
    await client.query("SELECT set_config('app.tenant_id', $1, false)", [set]);
    // Two codes the migration wants are taken: one for a system account, one for an ordinary one.
    await client.query(`
      INSERT INTO accounts (tenant_id, created_by, code, name, type, is_system) VALUES
        ('${set}', '${user}', '1100', 'Cash', 'asset', true),
        ('${set}', '${user}', '6990', 'Cash Over/Short and Rounding', 'expense', true),
        ('${set}', '${user}', '2210', 'Mine', 'liability', false),
        ('${set}', '${user}', '1500', 'Mine too', 'asset', false);
      INSERT INTO account_roles (tenant_id, created_by, role, account_id)
      SELECT tenant_id, created_by, CASE code WHEN '1100' THEN 'CASH' ELSE 'ROUNDING' END, id
      FROM accounts WHERE is_system`);

    await migrate(url);
    const { rows } = await client.query<{ line: string }>(`
      SELECT concat_ws(' ', regexp_replace(a.code, '-[0-9a-f]{6}$', '-*'), a.name, r.role,
                       CASE WHEN is_control THEN 'control' END) AS line
      FROM accounts a LEFT JOIN account_roles r ON r.account_id = a.id ORDER BY a.code`);
    expect(rows.map(({ line }) => line)).toEqual([
      '1100 Cash CASH',
      '1410 Prepaid Expenses',
      '1420 Supplier Advances',
      '1500 Mine too',
      '1590 Accumulated Depreciation',
      '2120 Customer Deposits',
      '2130 Accrued Expenses',
      '2210 Mine',
      '2210-* Tax Payable TAX_DUE control',
      '2300 Loans',
      '6500 Depreciation',
      '6980 Cash Over/Short CASH_DIFF',
      '6990 Cash Rounding ROUNDING',
      '7100 Interest Expense',
      '8100 Income Tax',
    ]);
    const places = await client.query(`
      SELECT w.name AS warehouse, r.name AS register, r.tenant_id
      FROM registers r JOIN warehouses w ON w.id = r.warehouse_id`);
    expect(places.rows).toEqual([
      { warehouse: 'Main warehouse', register: 'Register 1', tenant_id: set },
    ]);
    // 0033 makes them Indonesian for emails and receipts; the names above stayed as they were.
    expect((await client.query('SELECT DISTINCT language FROM tenants')).rows).toEqual([{ language: 'id' }]);
    // A company without accounts stays without.
    await client.query("SELECT set_config('app.tenant_id', $1, false)", [unset]);
    expect((await client.query('SELECT FROM accounts')).rowCount).toBe(0);
    expect((await client.query('SELECT FROM warehouses')).rowCount).toBe(0);
  } finally {
    await client.end();
    await rm(directory, { recursive: true });
  }
});
