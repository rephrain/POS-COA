import { randomUUID } from 'node:crypto';
import { withTenant, periods } from '@pos/db';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import {
  Decimal,
  type Account,
  type AccountRole,
  type BalanceSheet,
  type Ledger,
  type ProfitAndLoss,
  type ReportSection,
  type TrialBalance,
} from '@pos/shared';
import { sql } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Auth } from '../src/app.ts';
import { createAccountingSetup } from '../src/modules/accounting/template.ts';
import { createApp } from './helpers.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof createApp>>;
let auth: Auth;
let chart: Map<string, Account>;

beforeAll(async () => {
  database = await createTestDatabase();
  app = await createApp(database.db);
  // Stands in for the session lookup, which identity.test.ts covers.
  app.addHook('onRequest', (request, _reply, done) => {
    request.auth = auth;
    done();
  });
});
afterAll(async () => {
  await app.close();
  await database.close();
});

const send = (method: 'GET' | 'POST', path: string, body?: object) =>
  app.inject({
    method,
    url: `/api/v1/${path}`,
    headers: { 'idempotency-key': randomUUID() },
    ...(body && { body }),
  });
async function ok<T>(sent: ReturnType<typeof send>): Promise<T> {
  const response = await sent;
  expect([200, 201], response.body).toContain(response.statusCode);
  return response.json<T>();
}
async function newCompany(): Promise<void> {
  auth = { ...(await createTenant(database.db)), role: 'owner' };
  await withTenant(database.db, auth.tenantId, async (tx) => {
    await createAccountingSetup(tx, auth, 'en');
    await tx.insert(periods).values({
      tenantId: auth.tenantId, createdBy: auth.userId, startsOn: '2000-01-01', endsOn: '2099-12-31',
    });
  });
  const { items } = await ok<{ items: Account[] }>(send('GET', 'accounts?limit=200'));
  chart = new Map(items.map((account) => [account.code, account]));
}
beforeEach(newCompany);

const byRole = (role: AccountRole) => [...chart.values()].find((account) => account.role === role)?.code ?? '';
const id = (code: string) => chart.get(code)?.id ?? '';
/** One amount from the second account to the first: debit, credit, amount. */
type Move = [debit: string, credit: string, amount: string];
const journal = (date: string, ...moves: Move[]) =>
  ok(send('POST', 'journals', {
    date,
    memo: 'Test',
    lines: moves.flatMap(([debit, credit, amount]) => [
      { accountId: id(debit), debit: amount, credit: '0' },
      { accountId: id(credit), debit: '0', credit: amount },
    ]),
  }));
/** T33 adds the year-end close. This posts what it will post. */
const close = (date: string, ...moves: Move[]) =>
  withTenant(database.db, auth.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`
      INSERT INTO journal_entries (tenant_id, created_by, entry_date, period_id, source_type, source_id, rule_version, is_closing)
      SELECT ${auth.tenantId}, ${auth.userId}, ${date}, id, 'year_end', uuidv7(), 1, true FROM periods RETURNING id`);
    for (const [index, [debit, credit, amount]] of moves.entries()) {
      for (const [side, code] of [[0, debit], [1, credit]] as const) {
        await tx.execute(sql`
          INSERT INTO journal_lines (tenant_id, created_by, entry_id, line_no, account_id, debit, credit)
          VALUES (${auth.tenantId}, ${auth.userId}, ${rows[0]?.id}, ${index * 2 + side + 1}, ${id(code)},
            ${side ? '0' : amount}, ${side ? amount : '0'})`);
      }
    }
  });
async function addAccount(code: string, type: string, parent?: string): Promise<void> {
  const parentId = parent ? id(parent) : null;
  chart.set(code, await ok<Account>(send('POST', 'accounts', { code, name: `Account ${code}`, type, parentId })));
}

const plain = (amount: string) => new Decimal(amount).toFixed();
const lines = ({ accounts, total }: ReportSection) => [
  ...accounts.map(({ code, amount }) => [code, plain(amount)]), ['total', plain(total)],
];
const trial = (to: string) => ok<TrialBalance>(send('GET', `reports/trial-balance?to=${to}`));
const profit = (from: string, to: string) => ok<ProfitAndLoss>(send('GET', `reports/profit-and-loss?from=${from}&to=${to}`));
const sheet = (to: string) => ok<BalanceSheet>(send('GET', `reports/balance-sheet?to=${to}`));
const ledger = (code: string, from: string, to: string, rest = '') =>
  ok<Ledger>(send('GET', `reports/ledger?accountId=${id(code)}&from=${from}&to=${to}${rest}`));

test('a new company has empty reports', async () => {
  expect(await trial('2026-12-31')).toEqual({ accounts: [], debit: '0.0000', credit: '0.0000' });
  const { netProfit, expenses } = await profit('2026-01-01', '2026-12-31');
  expect([netProfit, expenses]).toEqual(['0.0000', { accounts: [], total: '0.0000' }]);
  expect(await sheet('2026-12-31')).toMatchObject({ totalLiabilitiesAndEquity: '0.0000', currentYearEarnings: '0.0000' });
  expect(await ledger('1100', '2026-01-01', '2026-12-31')).toMatchObject({
    account: { code: '1100', type: 'asset' }, opening: '0.0000', closing: '0.0000', items: [], nextCursor: null,
  });
});

test('every account has its place, also sub-accounts and accounts without a role', async () => {
  await addAccount('4110', 'revenue', '4100');
  await addAccount('4111', 'revenue', '4110');
  await addAccount('4950', 'revenue');
  await addAccount('5110', 'expense', '5100');
  await journal(
    '2026-05-01',
    ['1100', '4100', '1000'], ['1100', '4111', '500'], ['4200', '1100', '100'], ['4300', '1100', '50'],
    ['1100', '4900', '20'], ['1100', '4950', '30'],
    ['5110', '1100', '400'], ['5200', '1100', '10'], ['5300', '1100', '5'],
    ['6100', '1100', '60'], ['7100', '1100', '7'], ['8100', '1100', '8'],
    ['6500', '1590', '9'], ['1110', '2300', '800'], ['1110', '3100', '2000'], ['3150', '1110', '300'],
  );
  const result = await profit('2026-05-01', '2026-05-31');
  expect(lines(result.netSales)).toEqual([['4100', '1000'], ['4111', '500'], ['4200', '-100'], ['4300', '-50'], ['total', '1350']]);
  expect(lines(result.costOfSales)).toEqual([['5110', '400'], ['5200', '10'], ['5300', '5'], ['total', '415']]);
  expect(lines(result.otherIncome)).toEqual([['4900', '20'], ['4950', '30'], ['total', '50']]);
  expect(lines(result.expenses)).toEqual([['6100', '60'], ['6500', '9'], ['7100', '7'], ['8100', '8'], ['total', '84']]);
  expect([result.grossProfit, result.netProfit].map(plain)).toEqual(['935', '901']);

  // Each ledger is positive on the normal side of its account.
  for (const [code, balance] of [['6100', '60'], ['4100', '1000'], ['4200', '-100'], ['3150', '-300'], ['2300', '800'], ['1590', '-9']] as const) {
    expect(plain((await ledger(code, '2026-05-01', '2026-05-31')).closing), code).toBe(balance);
  }

  const position = await sheet('2026-05-31');
  // Contra accounts lower their group: depreciation and drawings.
  expect(lines(position.assets)).toEqual([['1100', '910'], ['1110', '2500'], ['1590', '-9'], ['total', '3401']]);
  expect(lines(position.liabilities)).toEqual([['2300', '800'], ['total', '800']]);
  expect(lines(position.equity)).toEqual([['3100', '2000'], ['3150', '-300'], ['total', '1700']]);
  expect([position.currentYearEarnings, position.totalEquity, position.totalLiabilitiesAndEquity].map(plain)).toEqual(['901', '2601', '3401']);
});

test('the first and the last day count, and nothing outside them', async () => {
  for (const [date, amount] of [['2026-04-30', '1'], ['2026-05-01', '10'], ['2026-05-31', '100'], ['2026-06-01', '1000']] as const) {
    await journal(date, ['1100', '4100', amount]);
  }
  expect(plain((await profit('2026-05-01', '2026-05-31')).netProfit)).toBe('110');
  expect(plain((await trial('2026-05-31')).debit)).toBe('111');
  expect(plain((await sheet('2026-05-31')).assets.total)).toBe('111');
  const cash = await ledger('1100', '2026-05-01', '2026-05-31');
  expect([cash.opening, cash.debit, cash.credit, cash.closing].map(plain)).toEqual(['1', '110', '0', '111']);
  expect(cash.items.map(({ date, balance }) => [date, plain(balance)])).toEqual([['2026-05-01', '11'], ['2026-05-31', '111']]);
});

test('an account that is back at zero is left out of balances, and stays in its ledger', async () => {
  await journal('2026-05-01', ['1100', '3100', '500']);
  await journal('2026-05-02', ['1110', '1100', '500']);
  expect((await trial('2026-05-31')).accounts.map(({ code }) => code)).toEqual(['1110', '3100']);
  expect((await sheet('2026-05-31')).assets.accounts.map(({ code }) => code)).toEqual(['1110']);
  expect((await ledger('1100', '2026-05-01', '2026-05-31')).items).toHaveLength(2);
});

test('a closed year still shows its result, and the balance sheet moves it to retained earnings', async () => {
  await journal('2025-06-01', ['1100', '4100', '1000'], ['6100', '1100', '300'], ['3150', '1100', '100']);
  await journal('2026-02-01', ['1100', '4100', '50']);
  const open = await sheet('2026-12-31');
  expect([open.earlierEarnings, open.currentYearEarnings, open.totalEquity].map(plain)).toEqual(['700', '50', '650']);
  expect(plain((await sheet('2025-12-31')).currentYearEarnings)).toBe('700');

  await close('2025-12-31', ['4100', '3200', '1000'], ['3200', '6100', '300'], ['3200', '3150', '100']);
  expect(plain((await profit('2025-01-01', '2025-12-31')).netProfit)).toBe('700');
  const closed = await sheet('2025-12-31');
  expect(lines(closed.equity)).toEqual([['3200', '600'], ['total', '600']]);
  expect([closed.earlierEarnings, closed.currentYearEarnings, closed.totalEquity].map(plain)).toEqual(['0', '0', '600']);
  const next = await sheet('2026-12-31');
  expect([next.earlierEarnings, next.currentYearEarnings, next.totalEquity, next.assets.total].map(plain)).toEqual(['0', '50', '650', '650']);
  expect((await trial('2025-12-31')).accounts.map(({ code }) => code)).toEqual(['1100', '3200']);
});

test('the ledger is oldest first, with a balance on the normal side, in pages', async () => {
  // Entered later, but dated earlier.
  await journal('2026-05-03', ['1100', '2300', '300'], ['2300', '1100', '50']);
  await journal('2026-05-01', ['1100', '2300', '1000']);
  await journal('2026-05-03', ['2300', '1100', '1200']);
  const loans = await ledger('2300', '2026-05-02', '2026-05-31');
  expect(plain(loans.opening)).toBe('1000');
  expect(loans.items.map(({ debit, credit, balance }) => [debit, credit, balance].map(plain))).toEqual([
    ['0', '300', '1300'], ['50', '0', '1250'], ['1200', '0', '50'],
  ]);
  expect(loans.items[0]).toMatchObject({ date: '2026-05-03', sourceType: 'manual_journal', number: 'JV-2026-000001', memo: 'Test' });
  expect([loans.debit, loans.credit, loans.closing].map(plain)).toEqual(['1250', '300', '50']);

  const found: Ledger['items'] = [];
  let cursor = '';
  do {
    const page = await ledger('2300', '2026-05-02', '2026-05-31', `&limit=1${cursor}`);
    // The totals are of the whole ledger, on every page.
    expect({ ...page, items: 0, nextCursor: 0 }).toEqual({ ...loans, items: 0, nextCursor: 0 });
    found.push(...page.items);
    cursor = page.nextCursor ? `&cursor=${page.nextCursor}` : '';
  } while (cursor && found.length < 9);
  expect(found).toEqual(loans.items);
});

test('days must be given, real and in order', async () => {
  const account = id('1100');
  for (const path of [
    'trial-balance', 'trial-balance?to=2026-02-30', 'balance-sheet?to=today', 'profit-and-loss?to=2026-01-01',
    'profit-and-loss?from=2026-01-02&to=2026-01-01', `ledger?accountId=${account}&from=2026-01-02&to=2026-01-01`,
    `ledger?accountId=${account}&to=2026-01-01`, 'ledger?from=2026-01-01&to=2026-01-02',
  ]) {
    expect((await send('GET', `reports/${path}`)).statusCode, path).toBe(400);
  }
});

test('only owners and accountants see reports, and only of their own company', async () => {
  await journal('2026-05-01', ['1100', '4100', '1000']);
  const account = id('1100');
  const paths = [
    'trial-balance?to=2026-12-31', 'balance-sheet?to=2026-12-31', 'profit-and-loss?from=2026-01-01&to=2026-12-31',
    `ledger?accountId=${account}&from=2026-01-01&to=2026-12-31`,
  ];
  for (const [role, status] of [['owner', 200], ['accountant', 200], ['manager', 403], ['cashier', 403]] as const) {
    auth = { ...auth, role };
    for (const path of paths) expect((await send('GET', `reports/${path}`)).statusCode).toBe(status);
  }
  await newCompany();
  expect((await trial('2026-12-31')).accounts).toEqual([]);
  expect((await profit('2026-01-01', '2026-12-31')).netSales.accounts).toEqual([]);
  expect((await sheet('2026-12-31')).assets.accounts).toEqual([]);
  expect((await send('GET', `reports/${paths[3] ?? ''}`)).statusCode).toBe(404);
});

test('random journals: every report agrees with the others and with the journal', async () => {
  const codes = ['1100', '1110', '1590', '2300', '3100', '3150', '4100', '4200', '4900', '5100', '5200', '6100', '8100'];
  const dates = ['2025-01-01', '2025-12-31', '2026-01-01', '2026-06-15', '2026-12-31', '2027-01-01'];
  const move = fc.record({
    date: fc.constantFrom(...dates),
    pair: fc.uniqueArray(fc.constantFrom(...codes), { minLength: 2, maxLength: 2 }),
    amount: fc.integer({ min: 1, max: 1_000_000 }),
  });
  await fc.assert(
    fc.property(fc.array(move, { minLength: 1, maxLength: 12 }), fc.constantFrom(...dates), async (moves, to) => {
      await newCompany();
      const expected = new Map<string, number>();
      for (const { date, pair: [debit = '', credit = ''], amount } of moves) {
        await journal(date, [debit, credit, String(amount)]);
        if (date > to) continue;
        expected.set(debit, (expected.get(debit) ?? 0) + amount);
        expected.set(credit, (expected.get(credit) ?? 0) - amount);
      }
      const { accounts, debit, credit } = await trial(to);
      expect(debit).toBe(credit);
      expect(Object.fromEntries(accounts.map((a) => [a.code, Number(a.debit) - Number(a.credit)]))).toEqual(
        Object.fromEntries([...expected].filter(([, balance]) => balance !== 0)),
      );
      const position = await sheet(to);
      expect(position.assets.total).toBe(position.totalLiabilitiesAndEquity);
      const year = to.slice(0, 4);
      expect((await profit(`${year}-01-01`, to)).netProfit).toBe(position.currentYearEarnings);
      expect(Number((await profit('2000-01-01', to)).netProfit)).toBe(
        Number(position.currentYearEarnings) + Number(position.earlierEarnings),
      );
      const cash = await ledger('1100', `${year}-01-01`, to);
      expect(Number(cash.closing)).toBe(expected.get('1100') ?? 0);
      expect(cash.items.at(-1)?.balance ?? cash.opening).toBe(cash.closing);
    }),
    { numRuns: 25 },
  );
}, 60_000);

test('roles resolve for every system account', () => {
  // Guards the test above: a renamed template code would make it pass for the wrong account.
  expect(['SALES', 'COGS', 'PPV', 'SHRINKAGE', 'OTHER_INCOME'].map((role) => byRole(role as AccountRole))).toEqual(
    ['4100', '5100', '5200', '5300', '4900'],
  );
});
