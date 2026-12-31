import type { Transaction } from '@pos/db';
import { sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { AppError } from '../../errors.ts';

/** Checks a chosen record is active, and holds it so it cannot be deactivated meanwhile. */
export async function assertUsable(
  tx: Transaction,
  table: PgTable,
  id: string,
  label: string,
): Promise<void> {
  const { rows } = await tx.execute<{ active: boolean }>(
    sql`SELECT active FROM ${table} WHERE id = ${id} FOR SHARE`,
  );
  if (!rows[0]?.active) {
    throw new AppError('business_rule', `Choose an active ${label}`, { code: 'invalid_reference' });
  }
}
