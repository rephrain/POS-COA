import type { Transaction } from '@pos/db';
import { tenants } from '@pos/db/platform';
import { eq, sql } from 'drizzle-orm';
import { AppError } from '../../errors.ts';

/** The settings that other modules need. `today` is the date in the tenant's time zone. */
export async function loadTenantSettings(tx: Transaction, tenantId: string) {
  const [settings] = await tx
    .select({
      decimals: tenants.decimals,
      cashRoundingStep: tenants.cashRoundingStep,
      taxRegistration: { from: tenants.taxRegisteredFrom, until: tenants.taxRegisteredUntil },
      goLiveDate: tenants.goLiveDate,
      periodLockDays: tenants.periodLockDays,
      today: sql<string>`(now() AT TIME ZONE ${tenants.timezone})::date::text`,
    })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  if (!settings) throw new Error('Tenant not found');
  return settings;
}

export type Settings = Awaited<ReturnType<typeof loadTenantSettings>>;

/** The date of opening balances. Holds it, so it cannot change until they are saved. */
export async function requireGoLive(tx: Transaction, tenantId: string): Promise<string> {
  const { goLiveDate } = await holdTenantSettings(tx, tenantId);
  if (!goLiveDate) {
    throw new AppError('business_rule', 'Set the go-live date first, on the Opening balances screen', {
      code: 'no_go_live',
    });
  }
  return goLiveDate;
}

/** As `requireGoLive`, but only from that day on, because stock cannot move in the future. */
export async function openingDate(tx: Transaction, tenantId: string): Promise<string> {
  const date = await requireGoLive(tx, tenantId);
  if (date > (await loadTenantSettings(tx, tenantId)).today) {
    throw new AppError('business_rule', `Opening balances can be posted from ${date} on`, {
      code: 'before_go_live',
    });
  }
  return date;
}

/** As `loadTenantSettings`, but held, so the owner cannot change them until the work is saved. */
export async function holdTenantSettings(tx: Transaction, tenantId: string) {
  await tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, tenantId)).for('share');
  return loadTenantSettings(tx, tenantId);
}
