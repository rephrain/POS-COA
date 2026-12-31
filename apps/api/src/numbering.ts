import type { Transaction } from '@pos/db';
import { sql } from 'drizzle-orm';
import type { Auth } from './app.ts';

/**
 * Takes the next document number, such as INV-2027-000001. The counter stays locked until the
 * transaction ends: numbers have no gaps, but others wait. Call it as late as possible.
 * The year is that of the accounting date in the tenant's time zone.
 */
export async function nextNumber(
  tx: Transaction,
  auth: Auth,
  docType: string,
  year: number,
): Promise<string> {
  const { rows } = await tx.execute<{ value: string }>(sql`
    INSERT INTO number_sequences AS s (tenant_id, created_by, doc_type, year, next_value)
    VALUES (${auth.tenantId}, ${auth.userId}, ${docType}, ${year}, 2)
    ON CONFLICT (tenant_id, doc_type, year) DO UPDATE SET next_value = s.next_value + 1
    RETURNING next_value - 1 AS value`);
  const value = rows[0]?.value;
  if (value === undefined) throw new Error('No number was issued');
  return `${docType}-${year}-${value.padStart(6, '0')}`;
}
