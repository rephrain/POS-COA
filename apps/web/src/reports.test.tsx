import type { BalanceSheet, Ledger, ProfitAndLoss, ReportTable, Role, SessionState, TrialBalance } from '@pos/shared';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from './app.tsx';
import { today } from './amounts.ts';

const uuid = () => crypto.randomUUID();
const [cash, sales, returns] = [uuid(), uuid(), uuid()];
const none = { accounts: [], total: '0.0000' };
const profit: ProfitAndLoss = {
  netSales: {
    accounts: [
      { id: sales, code: '4100', name: 'Sales Revenue', amount: '519950.0000' },
      { id: returns, code: '4200', name: 'Sales Returns', amount: '-20000.0000' },
    ],
    total: '499950.0000',
  },
  costOfSales: none, grossProfit: '499950.0000', otherIncome: none, expenses: none, netProfit: '499950.0000',
};
const sheet: BalanceSheet = {
  assets: { accounts: [{ id: cash, code: '1100', name: 'Cash on Hand', amount: '581500.0000' }], total: '581500.0000' },
  liabilities: none, equity: none, earlierEarnings: '0.0000', currentYearEarnings: '581500.0000',
  totalEquity: '581500.0000', totalLiabilitiesAndEquity: '581500.0000',
};
const trial: TrialBalance = {
  accounts: [
    { id: cash, code: '1100', name: 'Cash on Hand', debit: '889545.0000', credit: '0.0000' },
    { id: sales, code: '4100', name: 'Sales Revenue', debit: '0.0000', credit: '889545.0000' },
  ],
  debit: '889545.0000', credit: '889545.0000',
};
const line = (n: number): Ledger['items'][number] => ({
  id: uuid(), date: '2026-05-01', sourceType: 'manual_journal', number: `JV-${n}`, memo: 'Loan', debit: '10.0000', credit: '0.0000',
  balance: `${n * 10}.0000`,
});
const account = (id: string, code: string, name: string, role: string | null) => ({
  id, code, name, role, type: 'asset', parentId: null, isSystem: true, isControl: false, active: true, version: 1,
});

let asked: string[];
let answers: Record<string, (query: URLSearchParams) => Response>;
function openWith(role: Role, path: string) {
  const tenant = { id: uuid(), name: 'Shop', role };
  const session: SessionState = { status: 'ready', email: 'me@example.com', tenant, tenants: [tenant] };
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    const { pathname, searchParams } = new URL(url, 'http://x');
    const route = pathname.replace('/api/v1', '');
    if (route === '/session') return Promise.resolve(Response.json(session));
    asked.push(url.replace('/api/v1', ''));
    return Promise.resolve(answers[route]?.(searchParams) ?? Response.json({ code: 'not_found', message: route }, { status: 404 }));
  }));
  render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);
}
beforeEach(() => {
  asked = [];
  answers = {
    '/reports/profit-and-loss': () => Response.json(profit),
    '/reports/balance-sheet': () => Response.json(sheet),
    '/reports/trial-balance': () => Response.json(trial),
    '/accounts': () => Response.json({
      items: [account(sales, '4100', 'Sales Revenue', 'SALES'), account(cash, '1100', 'Cash on Hand', 'CASH')], nextCursor: null,
    }),
    '/reports/ledger': (query) => Response.json({
      account: { id: cash, code: '1100', name: 'Cash on Hand', type: 'asset' },
      opening: '0.0000', debit: '20.0000', credit: '0.0000', closing: '20.0000',
      ...(query.get('cursor') ? { items: [line(201)], nextCursor: null }
        : { items: Array.from({ length: 200 }, (_, n) => line(n + 1)), nextCursor: uuid() }),
    }),
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const rowOf = async (name: string) => (await screen.findByText(name)).closest('tr')?.textContent;

test('profit and loss starts with this month, and follows the days that are chosen', async () => {
  openWith('accountant', '/reports/profit-and-loss');
  expect(await rowOf('Net sales')).toBe('Net sales499,950');
  expect(await rowOf('4200 Sales Returns')).toBe('4200 Sales Returns-20,000');
  expect(await rowOf('Net profit')).toBe('Net profit499,950');
  expect(screen.queryByText('Other income')).toBeNull();
  const now = today();
  expect(asked).toEqual([`/reports/profit-and-loss?from=${now.slice(0, 7)}-01&to=${now}`]);

  answers['/reports/profit-and-loss'] = () => Response.json({ ...profit, netProfit: '-5.0000' });
  type('From', '2026-01-01');
  type('To', '2026-03-31');
  fireEvent.click(screen.getByRole('button', { name: 'Show' }));
  expect(await rowOf('Net loss')).toBe('Net loss-5');
  expect(asked[1]).toBe('/reports/profit-and-loss?from=2026-01-01&to=2026-03-31');
  // An account leads to its lines for the same days.
  expect(screen.getByRole('link', { name: '4100 Sales Revenue' }).getAttribute('href')).toBe(
    `/reports/ledger?accountId=${sales}&from=2026-01-01&to=2026-03-31`,
  );
});

test('a refused report shows why, and never old figures', async () => {
  openWith('owner', '/reports/profit-and-loss');
  await screen.findByText('Net profit');
  answers['/reports/profit-and-loss'] = () =>
    Response.json({ code: 'validation', message: 'The request is not valid' }, { status: 400 });
  type('From', '2099-01-01');
  fireEvent.click(screen.getByRole('button', { name: 'Show' }));
  // At once, not only when the answer is there.
  expect(screen.queryByText('Net profit')).toBeNull();
  expect((await screen.findByRole('alert')).textContent).toBe('The request is not valid');
  expect(screen.queryByText('Net profit')).toBeNull();
});

test('the balance sheet shows earnings, and earlier years only when they are open', async () => {
  openWith('owner', '/reports/balance-sheet?to=2026-12-31');
  expect(await rowOf('Total assets')).toBe('Total assets581,500');
  expect(await rowOf('Earnings of this year')).toBe('Earnings of this year581,500');
  expect(await rowOf('Total liabilities and equity')).toBe('Total liabilities and equity581,500');
  expect(screen.queryByText(/earlier years/)).toBeNull();
  answers['/reports/balance-sheet'] = () => Response.json({ ...sheet, earlierEarnings: '7.0000' });
  type('At the end of', '2025-12-31');
  fireEvent.click(screen.getByRole('button', { name: 'Show' }));
  expect(await rowOf('Earnings of earlier years, not closed yet')).toContain('7');
  expect(asked).toEqual(['/reports/balance-sheet?to=2026-12-31', '/reports/balance-sheet?to=2025-12-31']);
});

test('the trial balance leads to the ledger, which shows more on request', async () => {
  openWith('accountant', '/reports/trial-balance?to=2026-12-31');
  expect(await rowOf('Total')).toBe('Total889,545889,545');
  expect(await rowOf('4100 Sales Revenue')).toBe('4100 Sales Revenue889,545');
  fireEvent.click(screen.getByRole('link', { name: '1100 Cash on Hand' }));
  expect(await rowOf('Manual journal JV-1 Loan')).toBe('May 1, 2026Manual journal JV-1 Loan1010');
  expect(screen.getByLabelText<HTMLSelectElement>('Account').value).toBe(cash);
  expect(await rowOf('Total and closing balance')).toBe('Total and closing balance20020');
  expect(screen.getByText('The totals include entries that are not shown yet.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
  expect(await rowOf('Manual journal JV-201 Loan')).toContain('2,010');
  await waitFor(() => { expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull(); });
  type('Account', sales);
  fireEvent.click(screen.getByRole('button', { name: 'Show' }));
  await waitFor(() => { expect(asked.at(-1)).toContain(`accountId=${sales}&from=2026-01-01&to=2026-12-31`); });
});

test('managers and cashiers have no reports in the menu', async () => {
  openWith('manager', '/');
  await screen.findByRole('link', { name: 'Sales' });
  expect(screen.queryByRole('link', { name: 'Reports' })).toBeNull();
});

const table = (change: Partial<ReportTable> = {}): ReportTable => ({
  subject: null,
  columns: [{ name: 'SKU', type: 'text' }, { name: 'Moved', type: 'date' }, { name: 'Value', type: 'number' }],
  rows: [
    { kind: 'line', cells: ['K-1', '2026-05-01', '36000.0000'], itemId: sales },
    { kind: 'total', cells: ['Total', null, '-36000.0000'] },
  ],
  checks: [{ name: 'Inventory', report: '36000.0000', ledger: '36000.0000' }],
  nextCursor: null,
  ...change,
});

test('a table report shows its cells by type, agrees with the ledger, and leads to the stock card', async () => {
  answers['/reports/stock-valuation'] = () => Response.json(table());
  answers['/reports/stock-card'] = (query) => Response.json(table({
    subject: 'K-1 Kopi', checks: [], ...(query.get('cursor') ? {} : { nextCursor: cash }),
  }));
  openWith('accountant', '/reports/stock-valuation?to=2026-12-31');
  expect(await rowOf('K-1')).toBe('K-1May 1, 202636,000');
  expect(await rowOf('Total')).toBe('Total-36,000');
  expect(screen.getByText('The same as in the ledger: Inventory 36,000.')).toBeTruthy();
  expect(screen.queryByLabelText('From')).toBeNull();
  expect(screen.getByRole('link', { name: 'Download as CSV' }).getAttribute('href')).toBe(
    '/api/v1/reports/stock-valuation?to=2026-12-31&format=csv&language=en',
  );
  fireEvent.click(screen.getByRole('link', { name: 'K-1' }));
  expect(await screen.findByRole('heading', { name: 'K-1 Kopi' })).toBeTruthy();
  expect(asked.at(-1)).toBe(`/reports/stock-card?itemId=${sales}&from=2026-01-01&to=2026-12-31`);
  fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
  await waitFor(() => { expect(screen.getAllByText('K-1')).toHaveLength(2); });
  // Other days are of the same item.
  type('From', '2026-06-01');
  fireEvent.click(screen.getByRole('button', { name: 'Show' }));
  await waitFor(() => { expect(asked.at(-1)).toBe(`/reports/stock-card?itemId=${sales}&from=2026-06-01&to=2026-12-31`); });
});

test('a difference with the ledger is shown as a mistake', async () => {
  answers['/reports/receivables-aging'] = () =>
    Response.json(table({ checks: [{ name: 'Accounts Receivable', report: '5.0000', ledger: '7.0000' }] }));
  openWith('owner', '/reports/receivables-aging');
  expect((await screen.findByRole('alert')).textContent).toContain('Accounts Receivable is 7 in the ledger, but 5 here.');
});

test('every report is in the list, and an unknown one leads to the first', async () => {
  answers['/reports/journal'] = () => Response.json(table({ rows: [], checks: [] }));
  openWith('owner', '/reports/nothing');
  await screen.findByText('Net profit');
  const names = [...screen.getByRole('navigation', { name: 'Reports' }).children].map(({ textContent }) => textContent);
  expect(names).toEqual([
    'Profit and loss', 'Balance sheet', 'Trial balance', 'General ledger', 'Cash flow', 'Journal', 'Customers owe',
    'Owed to suppliers', 'Stock value', 'Sales by item', 'Purchases by supplier', 'Tax',
  ]);
  fireEvent.click(screen.getByRole('link', { name: 'Journal' }));
  expect(await screen.findByText('Nothing was posted on these days.')).toBeTruthy();
});
