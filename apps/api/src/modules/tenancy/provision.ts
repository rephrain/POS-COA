import { periods, type Transaction } from '@pos/db';
import { memberships, tenants } from '@pos/db/platform';
import type { companySchema } from '@pos/shared';
import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { Auth } from '../../app.ts';
import { writeAudit } from '../../audit.ts';
import { AppError } from '../../errors.ts';
import { createAccountingSetup } from '../accounting/template.ts';
import { createCatalogSetup } from '../catalog/template.ts';
import { loadTenantSettings } from './settings.ts';

type Company = z.infer<typeof companySchema>;

const currencies = new Set(Intl.supportedValuesOf('currency'));

/** A readable, unique name for web addresses, such as `toko-maju-3f9a1c`. */
function newSlug(name: string, tenantId: string): string {
  const words = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 40)
    .replace(/^-+|-+$/g, '');
  // The end of a UUIDv7 is random.
  return `${words || 'company'}-${tenantId.slice(-6)}`;
}

/**
 * Creates a company with everything it needs to start working. Runs in the caller's transaction,
 * which must already be set to the new tenant, so a company exists completely or not at all.
 */
export async function provisionTenant(tx: Transaction, auth: Auth, company: Company): Promise<void> {
  const { tenantId, userId } = auth;
  const { rows } = await tx.execute(
    sql`SELECT FROM pg_timezone_names WHERE name = ${company.timezone}`,
  );
  if (rows.length === 0) throw new AppError('validation', 'Choose a time zone from the list');
  if (!currencies.has(company.currency)) {
    throw new AppError('validation', 'Choose a currency from the list');
  }

  await tx
    .insert(tenants)
    .values({ id: tenantId, slug: newSlug(company.name, tenantId), ...company });
  await tx.insert(memberships).values({ tenantId, userId, createdBy: userId, role: 'owner' });
  await createAccountingSetup(tx, auth, company.language);
  await createCatalogSetup(tx, auth, company.language);

  const { today } = await loadTenantSettings(tx, tenantId);
  await tx.insert(periods).values({
    tenantId,
    createdBy: userId,
    startsOn: sql`date_trunc('month', ${today}::date)::date`,
    endsOn: sql`(date_trunc('month', ${today}::date) + interval '1 month - 1 day')::date`,
  });
  await writeAudit(tx, auth, {
    action: 'create',
    entity: 'tenants',
    entityId: tenantId,
    after: company,
  });
}
