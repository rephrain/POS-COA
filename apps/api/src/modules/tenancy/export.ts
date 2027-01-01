import { mkdtemp, open, rm, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withTenant, type Database, type Transaction } from '@pos/db';
import { memberships, tenants, users } from '@pos/db/platform';
import { eq, sql, type SQL } from 'drizzle-orm';
import type { Auth } from '../../app.ts';
import { writeAudit } from '../../audit.ts';
import { guard, quote } from '../reporting/table.ts';
import { ZipWriter } from './zip.ts';

const BATCH = 1000;

interface Column {
  name: string;
  isText: boolean;
}

/**
 * The tables of a company, also those added later. Only isolated ones, so RLS limits what is read.
 * Without the answers stored for repeated requests, which are copies and disappear after a day.
 */
async function listTables(tx: Transaction) {
  const { rows } = await tx.execute<{ name: string; columns: Column[] }>(sql`
    SELECT c.relname AS name,
           json_agg(json_build_object('name', a.attname, 'isText', a.atttypid IN ('text'::regtype, 'jsonb'::regtype))
                    ORDER BY a.attnum) AS columns
    FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND c.relrowsecurity
      AND c.relname <> 'idempotency_keys'
    GROUP BY c.relname ORDER BY c.relname`);
  return rows;
}

const line = (cells: string[]) => `${cells.join(',')}\r\n`;

/** Everything a query returns, as CSV. Read in parts, because a table can be larger than memory. */
async function* toCsv(tx: Transaction, columns: Column[], query: SQL): AsyncGenerator<string> {
  yield `\uFEFF${line(columns.map(({ name }) => quote(name)))}`;
  await tx.execute(sql`DECLARE export NO SCROLL CURSOR FOR ${query}`);
  for (;;) {
    const { rows } = await tx.execute<Record<string, string | null>>(sql.raw(`FETCH ${BATCH} FROM export`));
    yield rows
      .map((row) =>
        line(
          columns.map(({ name, isText }) => {
            const value = row[name] ?? '';
            return quote(isText ? guard(value) : value);
          }),
        ),
      )
      .join('');
    if (rows.length < BATCH) break;
  }
  await tx.execute(sql`CLOSE export`);
}

const select = (columns: Column[]) =>
  sql.join(columns.map(({ name }) => sql`${sql.identifier(name)}::text AS ${sql.identifier(name)}`), sql`, `);

/** Columns are written as they are in the database, so amounts stay exact. */
async function writeAll(tx: Transaction, tenantId: string, zip: ZipWriter): Promise<void> {
  const text = (...names: string[]) => names.map((name) => ({ name, isText: true }));

  // These two have no RLS, so they are limited to the company here.
  const company = text('name', 'slug', 'timezone', 'currency', 'decimals', 'cash_rounding_step', 'go_live_date',
    'tax_registered_from', 'tax_registered_until', 'period_lock_days', 'created_at');
  await zip.add('company.csv', toCsv(tx, company, sql`SELECT ${select(company)} FROM ${tenants} WHERE id = ${sql.raw(`'${tenantId}'`)}`));
  const people = text('id', 'email', 'role', 'active', 'joined_at');
  await zip.add(
    'users.csv',
    toCsv(tx, people, sql`
      SELECT ${users.id}::text AS id, ${users.email} AS email, ${memberships.role} AS role,
             ${memberships.active}::text AS active, ${memberships.createdAt}::text AS joined_at
      FROM ${memberships} JOIN ${users} ON ${users.id} = ${memberships.userId}
      WHERE ${memberships.tenantId} = ${sql.raw(`'${tenantId}'`)} ORDER BY ${users.email}`),
  );

  for (const { name, columns } of await listTables(tx)) {
    const shown = columns.filter((column) => column.name !== 'tenant_id');
    const order = columns.some((column) => column.name === 'id') ? sql` ORDER BY id` : sql``;
    await zip.add(`${name}.csv`, toCsv(tx, shown, sql`SELECT ${select(shown)} FROM ${sql.identifier(name)}${order}`));
  }
}

/**
 * All data of a company at one moment, as a zip file of tables. The file has no name any more, so
 * it disappears once it is closed, also if the app stops.
 */
export async function exportTenant(db: Database, auth: Auth): Promise<FileHandle> {
  const directory = await mkdtemp(join(tmpdir(), 'export-'));
  let file: FileHandle;
  try {
    file = await open(join(directory, 'data.zip'), 'wx+', 0o600);
  } finally {
    await rm(directory, { recursive: true });
  }
  try {
    const zip = new ZipWriter(file);
    await withTenant(db, auth.tenantId, (tx) => writeAll(tx, auth.tenantId, zip), { snapshot: true });
    await zip.finish();
    await withTenant(
      db,
      auth.tenantId,
      async (tx) => {
        await tx.update(tenants).set({ exportedAt: sql`now()` }).where(eq(tenants.id, auth.tenantId));
        await writeAudit(tx, auth, { action: 'export', entity: 'tenants', entityId: auth.tenantId });
      },
      { evenSuspended: true },
    );
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}
