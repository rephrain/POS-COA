import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

export function createDatabase(connectionString: string) {
  const pool = new Pool({ connectionString });
  return { pool, db: drizzle({ client: pool }) };
}

export type Database = ReturnType<typeof createDatabase>['db'];
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

/**
 * Runs work in one transaction that can only see the given tenant's rows. PostgreSQL refuses every
 * change in it while the company is suspended.
 */
export function withTenant<T>(
  db: Database,
  tenantId: string,
  work: (tx: Transaction) => Promise<T>,
  /**
   * `snapshot`: every statement sees the same moment. A concurrent change can make it fail.
   * `evenSuspended`: may write for a suspended company. Only to record that it took its data.
   */
  { snapshot = false, evenSuspended = false } = {},
): Promise<T> {
  return db.transaction(
    async (tx) => {
      await tx.execute(sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`);
      if (!evenSuspended) {
        await tx.execute(sql`
          SELECT set_config('transaction_read_only', 'on', true) FROM tenants
          WHERE id = ${tenantId} AND status = 'suspended'`);
      }
      return work(tx);
    },
    snapshot ? { isolationLevel: 'repeatable read' } : undefined,
  );
}

/** True if PostgreSQL refused a change because the company is suspended. */
export function isReadOnlyError(error: unknown): boolean {
  const cause = error instanceof Error ? (error.cause ?? error) : undefined;
  return cause instanceof Error && 'code' in cause && cause.code === '25006';
}

/** Throws if the connected role could get around Row-Level Security. Call before serving requests. */
export async function assertRestrictedRole(db: Database): Promise<void> {
  const { rows } = await db.execute<{ name: string; unsafe: boolean }>(sql`
    SELECT current_user AS name,
           bool_or(r.rolsuper OR r.rolbypassrls OR EXISTS (
             SELECT FROM pg_class c
             WHERE c.relowner = r.oid AND c.relnamespace = 'public'::regnamespace
           )) AS unsafe
    FROM pg_roles r
    WHERE pg_has_role(current_user, r.oid, 'MEMBER')`);
  if (rows[0]?.unsafe !== false) {
    throw new Error(`Database role ${rows[0]?.name ?? ''} can bypass RLS. Connect as pos_app`);
  }
}
