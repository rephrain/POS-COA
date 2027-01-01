import { withTenant, type Database } from '@pos/db';
import { memberships, users } from '@pos/db/platform';
import { createTenant } from '@pos/db/testing';
import { Decimal, type BalanceSheet, type ReportTable, type Role } from '@pos/shared';
import { eq } from 'drizzle-orm';
import { expect } from 'vitest';
import { buildApp } from '../src/app.ts';
import type { Mailer } from '../src/mail.ts';
import { hashPassword } from '../src/modules/identity/password.ts';
import { findMismatches } from '../src/modules/reporting/reconciliation.ts';
import { loadTenantSettings } from '../src/modules/tenancy/settings.ts';

export const SECRET_KEY = Buffer.alloc(32, 7);
export const PASSWORD = 'correct horse battery';
const passwordHash = await hashPassword(PASSWORD);

const noMail: Mailer = { send: () => Promise.reject(new Error('Unexpected email')) };

export const createApp = (db: Database, mailer = noMail) =>
  buildApp({ db, secretKey: SECRET_KEY, mailer, publicUrl: 'https://pos.example' });

/** A user who can sign in, in a company of their own. */
export async function createUser(db: Database, role: Role = 'cashier') {
  const { tenantId, userId } = await createTenant(db);
  await db.update(users).set({ passwordHash }).where(eq(users.id, userId));
  await db.update(memberships).set({ role }).where(eq(memberships.userId, userId));
  return { tenantId, userId, email: `${userId}@example.com` };
}

/** What the nightly check finds now. */
export const mismatches = (db: Database, tenantId: string) =>
  withTenant(
    db,
    tenantId,
    async (tx) => findMismatches(tx, (await loadTenantSettings(tx, tenantId)).decimals),
    { snapshot: true },
  );

/** The nightly check finds nothing wrong with documents that were entered as people do. */
export async function checkBooks(db: Database, tenantId: string, without: string[] = []): Promise<void> {
  expect((await mismatches(db, tenantId)).filter(({ subject }) => !without.includes(subject))).toEqual([]);
}

/** Every report that adds up documents agrees with the ledger, on each day and over all of them. */
export async function checkReports(
  get: (path: string) => Promise<{ statusCode: number; body: string }>,
  days: string[],
  /** For tests that move stock without a journal entry. */
  without: string[] = [],
): Promise<void> {
  const load = async <T>(path: string) => {
    const response = await get(`reports/${path}`);
    expect(response.statusCode, response.body).toBe(200);
    return JSON.parse(response.body) as T;
  };
  const spans = [...days.map((day) => [day, day]), ['2000-01-01', '2099-12-31']];
  for (const [from = '', to = ''] of spans) {
    for (const name of ['receivables-aging', 'payables-aging', 'stock-valuation', 'sales-summary', 'purchase-summary', 'tax-summary']) {
      const { checks } = await load<ReportTable>(`${name}?${name.endsWith('summary') ? `from=${from}&` : ''}to=${to}`);
      expect(checks.length).toBeGreaterThan(0);
      for (const { name: account, report, ledger } of checks) {
        if (!without.includes(account)) expect(report, `${name} from ${from} to ${to}: ${account}`).toBe(ledger);
      }
    }
    const { rows } = await load<ReportTable>(`cash-flow?from=${from}&to=${to}`);
    const { assets } = await load<BalanceSheet>(`balance-sheet?to=${to}`);
    const money = assets.accounts.filter(({ code }) => ['1100', '1110'].includes(code)).map(({ amount }) => amount);
    expect(rows.at(-1)?.cells[1]).toBe(Decimal.sum(0, ...money).toFixed(4));
  }
}
