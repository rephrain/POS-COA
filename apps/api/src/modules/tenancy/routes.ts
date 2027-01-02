import { withTenant, type Database, type Transaction } from '@pos/db';
import { tenants } from '@pos/db/platform';
import {
  API_PREFIX,
  companySettingsSchema,
  goLiveSchema,
  taxRegistrationSchema,
  updateCompanySettingsSchema,
  updateGoLiveSchema,
  updateTaxRegistrationSchema,
  type TaxRegistration,
} from '@pos/shared';
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { requireAuth } from '../../access.ts';
import { assertDecimals } from '../../amounts.ts';
import { writeAudit } from '../../audit.ts';
import { AppError, assertVersion } from '../../errors.ts';
import { firstEntryDate } from '../accounting/posting/queries.ts';

const registration = {
  from: tenants.taxRegisteredFrom,
  until: tenants.taxRegisteredUntil,
  version: tenants.version,
};

const company = {
  name: tenants.name,
  currency: tenants.currency,
  timezone: tenants.timezone,
  decimals: tenants.decimals,
  cashRoundingStep: tenants.cashRoundingStep,
  periodLockDays: tenants.periodLockDays,
  language: tenants.language,
  address: tenants.address,
  phone: tenants.phone,
  taxNumber: tenants.taxNumber,
  receiptNote: tenants.receiptNote,
  version: tenants.version,
};

type Dates = Pick<TaxRegistration, 'from' | 'until'>;
const covers = (column: string, { from, until }: Dates) =>
  sql`coalesce(${sql.raw(column)} >= ${from}::date AND ${sql.raw(column)} <= coalesce(${until}::date, 'infinity'), false)`;

/** Refuses new dates that would make the tax on posted sales or bills wrong afterwards. */
async function assertTaxStays(tx: Transaction, before: Dates, after: Dates): Promise<void> {
  const { rows } = await tx.execute<{ number: string; date: string }>(sql`
    SELECT s.number, s.doc_date::text AS date FROM sales s
    WHERE s.status = 'posted' AND s.reverses_id IS NULL
      AND ${covers('s.doc_date', before)} <> ${covers('s.doc_date', after)}
      -- Without a rate there is no tax either way.
      AND EXISTS (SELECT 1 FROM sale_lines l JOIN tax_codes c ON c.id = l.tax_code_id
        WHERE l.parent_id = s.id AND c.rate > 0)
    UNION ALL
    SELECT b.number, b.doc_date::text FROM supplier_bills b
    WHERE b.status = 'posted' AND b.reverses_id IS NULL AND b.tax_creditable
      AND NOT ${covers('b.doc_date', after)}
      AND EXISTS (SELECT 1 FROM bill_lines l WHERE l.parent_id = b.id AND l.tax_amount > 0)
    LIMIT 1`);
  if (rows[0]) {
    throw new AppError(
      'business_rule',
      `${rows[0].number} of ${rows[0].date} was posted with the tax of the current dates, so they cannot change for that day`,
      { code: 'tax_posted' },
    );
  }
}

const goLive = { date: tenants.goLiveDate, version: tenants.version };

export function registerTenancy(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();

  // Every role reads this, because sales depend on it.
  app.get(
    `${API_PREFIX}/tax-registration`,
    { config: { access: 'view_items' }, schema: { response: { 200: taxRegistrationSchema } } },
    async (request) => {
      const [found] = await db
        .select(registration)
        .from(tenants)
        .where(eq(tenants.id, requireAuth(request).tenantId));
      if (!found) throw new AppError('not_found', 'Company not found');
      return found;
    },
  );

  app.put(
    `${API_PREFIX}/tax-registration`,
    {
      config: { access: 'administer' },
      schema: { body: updateTaxRegistrationSchema, response: { 200: taxRegistrationSchema } },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { from, until, version } = request.body;
      return withTenant(db, auth.tenantId, async (tx) => {
        // Tenants has no RLS, so the company always comes from the session.
        const own = eq(tenants.id, auth.tenantId);
        const [before] = await tx.select(registration).from(tenants).where(own).for('no key update');
        if (!before) throw new AppError('not_found', 'Company not found');
        assertVersion(before, version);
        await assertTaxStays(tx, before, { from, until });
        const [after] = await tx
          .update(tenants)
          .set({ taxRegisteredFrom: from, taxRegisteredUntil: until, version: version + 1 })
          .where(own)
          .returning(registration);
        if (!after) throw new Error('Tax registration was not updated');
        await writeAudit(tx, auth, {
          action: 'update',
          entity: 'tenants',
          entityId: auth.tenantId,
          before: { taxRegisteredFrom: before.from, taxRegisteredUntil: before.until },
          after: { taxRegisteredFrom: from, taxRegisteredUntil: until },
        });
        return after;
      });
    },
  );

  app.get(
    `${API_PREFIX}/company-settings`,
    { config: { access: 'view_items' }, schema: { response: { 200: companySettingsSchema } } },
    async (request) => {
      const [found] = await db
        .select(company)
        .from(tenants)
        .where(eq(tenants.id, requireAuth(request).tenantId));
      if (!found) throw new AppError('not_found', 'Company not found');
      return found;
    },
  );

  app.put(
    `${API_PREFIX}/company-settings`,
    {
      config: { access: 'administer' },
      schema: { body: updateCompanySettingsSchema, response: { 200: companySettingsSchema } },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { version, ...change } = request.body;
      return withTenant(db, auth.tenantId, async (tx) => {
        const own = eq(tenants.id, auth.tenantId);
        const [before] = await tx.select(company).from(tenants).where(own).for('no key update');
        if (!before) throw new AppError('not_found', 'Company not found');
        assertVersion(before, version);
        if (change.cashRoundingStep) assertDecimals(change.cashRoundingStep, before.decimals);
        const [after] = await tx
          .update(tenants)
          .set({ ...change, version: version + 1 })
          .where(own)
          .returning(company);
        if (!after) throw new Error('The company settings were not updated');
        await writeAudit(tx, auth, {
          action: 'update',
          entity: 'tenants',
          entityId: auth.tenantId,
          before: Object.fromEntries(Object.entries(before).filter(([name]) => name in change)),
          after: change,
        });
        return after;
      });
    },
  );

  app.get(
    `${API_PREFIX}/go-live`,
    { config: { access: 'view_operations' }, schema: { response: { 200: goLiveSchema } } },
    async (request) => {
      const [found] = await db
        .select(goLive)
        .from(tenants)
        .where(eq(tenants.id, requireAuth(request).tenantId));
      if (!found) throw new AppError('not_found', 'Company not found');
      return found;
    },
  );

  app.put(
    `${API_PREFIX}/go-live`,
    {
      config: { access: 'administer' },
      schema: { body: updateGoLiveSchema, response: { 200: goLiveSchema } },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { date, version } = request.body;
      return withTenant(db, auth.tenantId, async (tx) => {
        const own = eq(tenants.id, auth.tenantId);
        const [before] = await tx.select(goLive).from(tenants).where(own).for('no key update');
        if (!before) throw new AppError('not_found', 'Company not found');
        assertVersion(before, version);

        const { rows } = await tx.execute(sql`
          SELECT 1 FROM money_entries WHERE kind = 'opening_balance' AND status = 'posted' AND reverses_id IS NULL
          UNION ALL SELECT 1 FROM stock_counts WHERE is_opening AND status = 'posted' AND reverses_id IS NULL
          UNION ALL SELECT 1 FROM sales WHERE is_opening AND status = 'posted' AND reverses_id IS NULL
          UNION ALL SELECT 1 FROM supplier_bills WHERE is_opening AND status = 'posted' AND reverses_id IS NULL
          UNION ALL SELECT 1 FROM tax_settlements WHERE status = 'posted' AND reverses_id IS NULL
          LIMIT 1`);
        if (rows.length > 0) {
          throw new AppError('business_rule', 'Reverse the posted opening balances first', {
            code: 'opening_posted',
          });
        }
        const first = await firstEntryDate(tx);
        if (first && first < date) {
          throw new AppError('business_rule', `There are entries from ${first}, before this date`, {
            code: 'entries_before',
          });
        }
        const [after] = await tx
          .update(tenants)
          .set({ goLiveDate: date, version: version + 1 })
          .where(own)
          .returning(goLive);
        if (!after) throw new Error('The go-live date was not updated');
        await writeAudit(tx, auth, {
          action: 'update',
          entity: 'tenants',
          entityId: auth.tenantId,
          before: { goLiveDate: before.date },
          after: { goLiveDate: date },
        });
        return after;
      });
    },
  );
}
