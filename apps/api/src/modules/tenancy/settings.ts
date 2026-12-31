import type { Transaction } from '@pos/db';
import { tenants } from '@pos/db/platform';
import { eq, sql } from 'drizzle-orm';

/** The settings that other modules need. `today` is the date in the tenant's time zone. */
export async function loadTenantSettings(tx: Transaction, tenantId: string) {
  const [settings] = await tx
    .select({
      decimals: tenants.decimals,
      cashRoundingStep: tenants.cashRoundingStep,
      taxRegistration: { from: tenants.taxRegisteredFrom, until: tenants.taxRegisteredUntil },
      today: sql<string>`(now() AT TIME ZONE ${tenants.timezone})::date::text`,
    })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  if (!settings) throw new Error('Tenant not found');
  return settings;
}
