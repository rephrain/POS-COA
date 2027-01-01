import type { ClientBase } from 'pg';

/**
 * Tables that are not isolated by RLS, each for a reason. Adding one here exposes its rows to
 * every request, so it needs the same review as a change to an RLS policy.
 */
export const PLATFORM_TABLES = new Set([
  'public.schema_migrations', // Not readable by the app.
  'public.tenants', // These five are read before a tenant is known.
  'public.users',
  'public.memberships',
  'public.sessions',
  'public.user_tokens',
  'public.platform_log', // About companies, not of them. It outlives them.
  'public.backup_runs', // About the whole database.
]);

/**
 * The tables of the job queue, which are not per company. Jobs hold only the ids of a company, its
 * users and alerts, never business data. jobs.test.ts checks that.
 */
const isExempt = (name: string) => PLATFORM_TABLES.has(name) || name.startsWith('pgboss.');

const POLICY = "(tenant_id = (current_setting('app.tenant_id'::text))::uuid)";

interface Relation {
  oid: number;
  name: string;
  kind: string;
  rls: boolean;
  forced: boolean;
  invoker: boolean;
  tenant_column: string | null;
}

async function relations(client: ClientBase): Promise<Relation[]> {
  const { rows } = await client.query<Relation>(`
    SELECT c.oid, n.nspname || '.' || c.relname AS name, c.relkind AS kind,
           c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
           coalesce('security_invoker=true' = ANY (c.reloptions), false) AS invoker,
           (SELECT format_type(a.atttypid, NULL) || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END
            FROM pg_attribute a
            WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
           ) AS tenant_column
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%'
    ORDER BY 2`);
  return rows;
}

const isTable = ({ kind }: Relation) => kind === 'r' || kind === 'p';

/** Every table that must be isolated: all of them, except the platform tables. */
export async function tenantTables(client: ClientBase): Promise<string[]> {
  return (await relations(client))
    .filter((relation) => isTable(relation) && !isExempt(relation.name))
    .map(({ name }) => name);
}

/** Lists everything in the schema that breaks the tenant isolation rules. */
export async function isolationProblems(client: ClientBase): Promise<string[]> {
  const problems: string[] = [];
  for (const relation of await relations(client)) {
    const { oid, name, kind, rls, forced, invoker, tenant_column: tenantColumn } = relation;
    const report = (problem: string) => problems.push(`${name}: ${problem}`);
    if (isExempt(name)) continue;
    if (kind === 'v') {
      if (!invoker) report('view must set security_invoker = true, or it skips the reader’s RLS');
      continue;
    }
    if (!isTable(relation)) {
      report('materialized views and foreign tables cannot be isolated');
      continue;
    }

    if (tenantColumn !== 'uuid not null') report('needs tenant_id uuid NOT NULL');
    if (!rls) report('RLS is not enabled');
    if (!forced) report('RLS is not forced');

    const policies = await client.query<{ ok: boolean }>(
      `SELECT permissive = 'PERMISSIVE' AND cmd = 'ALL' AND roles::text = '{public}'
              AND qual = $2 AND with_check = $2 AS ok
       FROM pg_policies WHERE format('%I.%I', schemaname, tablename)::regclass = $1::oid`,
      [oid, POLICY],
    );
    if (policies.rows.length !== 1 || !policies.rows[0]?.ok) {
      report('must have only the policy made by protect_tenant_table');
    }

    const keys = await client.query<{ name: string; target: string; pairs: string[] }>(
      `SELECT k.conname AS name, n.nspname || '.' || t.relname AS target,
              ARRAY(SELECT a.attname || '>' || b.attname
                    FROM unnest(k.conkey, k.confkey) AS p (own, other)
                    JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = p.own
                    JOIN pg_attribute b ON b.attrelid = k.confrelid AND b.attnum = p.other
              )::text[] AS pairs
       FROM pg_constraint k
       JOIN pg_class t ON t.oid = k.confrelid JOIN pg_namespace n ON n.oid = t.relnamespace
       WHERE k.contype = 'f' AND k.conrelid = $1`,
      [oid],
    );
    const toTenants = keys.rows.filter(({ target }) => target === 'public.tenants');
    if (!toTenants.some(({ pairs }) => pairs.join() === 'tenant_id>id')) {
      report('tenant_id must reference tenants (id)');
    }
    for (const key of keys.rows) {
      if (!toTenants.includes(key) && !key.pairs.includes('tenant_id>tenant_id')) {
        report(`foreign key ${key.name} must include tenant_id`);
      }
    }

    const indexes = await client.query<{ name: string }>(
      `SELECT i.indexrelid::regclass::text AS name FROM pg_index i
       WHERE i.indrelid = $1 AND i.indisunique
         AND pg_get_indexdef(i.indexrelid) NOT LIKE '%(id)'
         AND NOT EXISTS (SELECT FROM pg_attribute a
                         WHERE a.attrelid = i.indrelid AND a.attname = 'tenant_id'
                           AND a.attnum = ANY (i.indkey))`,
      [oid],
    );
    for (const index of indexes.rows) report(`unique index ${index.name} must include tenant_id`);
  }
  return problems;
}

const SAMPLE: Record<string, string> = {
  uuid: 'gen_random_uuid()',
  text: "'x'",
  bytea: "'x'",
  jsonb: "'{}'",
  boolean: 'true',
  smallint: '1',
  integer: '1',
  bigint: '1',
  numeric: '1',
  date: 'current_date',
  'timestamp with time zone': 'now()',
};

/** Builds an INSERT that fills only the required columns, for the tenant given as $1. */
export async function sampleInsert(client: ClientBase, table: string): Promise<string> {
  const { rows } = await client.query<{ name: string; type: string }>(
    `SELECT quote_ident(attname) AS name, format_type(atttypid, NULL) AS type FROM pg_attribute
     WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped AND attname <> 'tenant_id'
       AND attnotnull AND NOT atthasdef AND attidentity = ''`,
    [table],
  );
  const values = rows.map(({ name, type }) => {
    const value = type.endsWith('[]') ? "'{}'" : SAMPLE[type];
    if (!value) throw new Error(`Add a sample value for type ${type} (${table}.${name})`);
    return value;
  });
  const columns = ['tenant_id', ...rows.map(({ name }) => name)].join(', ');
  return `INSERT INTO ${table} (${columns}) VALUES (${['$1', ...values].join(', ')})`;
}
