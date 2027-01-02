import type { FileHandle } from 'node:fs/promises';
import { withTenant, type Database, type Transaction } from '@pos/db';
import { memberships, tenants, users } from '@pos/db/platform';
import type { Language } from '@pos/shared';
import { eq, sql, type SQL } from 'drizzle-orm';
import type { Auth } from '../../app.ts';
import { writeAudit } from '../../audit.ts';
import { readInParts } from '../../downloads.ts';
import { CSV, csvNumber, guard, quote } from '../reporting/table.ts';
import { ZipWriter } from './zip.ts';

interface Column {
  name: string;
  /** Anything else is written as it is. */
  type: 'text' | 'number' | 'other';
}

/**
 * The tables of a company, also those added later. Only isolated ones, so RLS limits what is read.
 * Without the answers stored for repeated requests, which are copies and disappear after a day.
 */
async function listTables(tx: Transaction) {
  const { rows } = await tx.execute<{ name: string; columns: Column[] }>(sql`
    SELECT c.relname AS name,
           json_agg(json_build_object('name', a.attname, 'type', CASE
             WHEN a.atttypid IN ('text'::regtype, 'jsonb'::regtype) THEN 'text'
             WHEN a.atttypid = 'numeric'::regtype THEN 'number' ELSE 'other' END)
                    ORDER BY a.attnum) AS columns
    FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND c.relrowsecurity
      AND c.relname <> 'idempotency_keys'
    GROUP BY c.relname ORDER BY c.relname`);
  return rows;
}

async function* toCsv(language: Language, tx: Transaction, columns: Column[], query: SQL): AsyncGenerator<string> {
  const line = (cells: string[]) => `${cells.join(CSV[language].separator)}\r\n`;
  yield `\uFEFF${line(columns.map(({ name }) => quote(name)))}`;
  for await (const rows of readInParts(tx, query)) {
    yield rows
      .map((row) =>
        line(
          columns.map(({ name, type }) => {
            const value = row[name] ?? '';
            if (type === 'number') return csvNumber(language, value);
            return quote(type === 'text' ? guard(value) : value);
          }),
        ),
      )
      .join('');
  }
}

const select = (columns: Column[]) =>
  sql.join(columns.map(({ name }) => sql`${sql.identifier(name)}::text AS ${sql.identifier(name)}`), sql`, `);

/** Tables and columns have their names in the database, and amounts stay exact. */
async function writeAll(language: Language, tx: Transaction, tenantId: string, zip: ZipWriter): Promise<void> {
  const text = (...names: string[]) => names.map((name): Column => ({ name, type: 'text' }));

  // These two have no RLS, so they are limited to the company here.
  const company = [
    ...text('name', 'slug', 'timezone', 'currency', 'decimals'),
    { name: 'cash_rounding_step', type: 'number' as const },
    ...text('go_live_date', 'tax_registered_from', 'tax_registered_until', 'period_lock_days', 'language', 'address', 'phone',
      'tax_number', 'receipt_note', 'created_at'),
  ];
  await zip.add('company.csv', toCsv(language, tx, company, sql`SELECT ${select(company)} FROM ${tenants} WHERE id = ${sql.raw(`'${tenantId}'`)}`));
  const people = text('id', 'email', 'role', 'active', 'joined_at');
  await zip.add(
    'users.csv',
    toCsv(language, tx, people, sql`
      SELECT ${users.id}::text AS id, ${users.email} AS email, ${memberships.role} AS role,
             ${memberships.active}::text AS active, ${memberships.createdAt}::text AS joined_at
      FROM ${memberships} JOIN ${users} ON ${users.id} = ${memberships.userId}
      WHERE ${memberships.tenantId} = ${sql.raw(`'${tenantId}'`)} ORDER BY ${users.email}`),
  );

  for (const { name, columns } of await listTables(tx)) {
    const shown = columns.filter((column) => column.name !== 'tenant_id');
    const order = columns.some((column) => column.name === 'id') ? sql` ORDER BY id` : sql``;
    await zip.add(`${name}.csv`, toCsv(language, tx, shown, sql`SELECT ${select(shown)} FROM ${sql.identifier(name)}${order}`));
  }
}

/** All data of a company at one moment, as a zip file of tables. */
export async function exportTenant(db: Database, auth: Auth, language: Language, file: FileHandle): Promise<void> {
  const zip = new ZipWriter(file);
  await withTenant(db, auth.tenantId, (tx) => writeAll(language, tx, auth.tenantId, zip), { snapshot: true });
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
}
