import { randomUUID } from 'node:crypto';
import {
  cashShifts,
  customers,
  items,
  paymentMethods,
  periods,
  registers,
  suppliers,
  taxCodes,
  warehouses,
  withTenant,
} from '@pos/db';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import {
  Decimal,
  type CustomerReceipt,
  type BalanceSheet,
  type Invoice,
  type ProfitAndLoss,
  type ReportSection,
  type ReportTable,
  type TrialBalance,
  type MoneyEntry,
  type Role,
  type Sale,
  type SalesReturn,
  type Shift,
  type Unbilled,
} from '@pos/shared';
import { sql } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Auth } from '../src/app.ts';
import { createAccountingSetup } from '../src/modules/accounting/template.ts';
import { checkBooks, checkReports, createApp } from './helpers.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof createApp>>;
let auth: Auth;
/** The open shift of the owner. */
let shift: string;
let shop: string;
let till: string;
let cash: string;
let bank: string;
let card: string;
let plus10: string;
let with10: string;
let none: string;
let jaya: string;
let budi: string;
let today: string;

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

const inTenant = <T>(work: Parameters<typeof withTenant<T>>[2]) =>
  withTenant(database.db, auth.tenantId, work);
const query = async <T extends Record<string, unknown>>(statement: string) =>
  (await inTenant((tx) => tx.execute<T>(sql.raw(statement)))).rows;

async function newCompany(): Promise<void> {
  auth = { ...(await createTenant(database.db)), role: 'owner' };
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  [shop, till, cash, bank, card, plus10, with10, none, jaya, budi] = [
    randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(),
    randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(),
  ];
  shift = randomUUID();
  await inTenant(async (tx) => {
    await createAccountingSetup(tx, auth, 'en');
    await tx.insert(periods).values({ ...owned, startsOn: '2000-01-01', endsOn: '2099-12-31' });
    await tx.insert(taxCodes).values([
      { ...owned, id: plus10, name: 'plus10', rate: '10', inclusive: false },
      { ...owned, id: with10, name: 'with10', rate: '10', inclusive: true },
      { ...owned, id: none, name: 'none', rate: '0', inclusive: false },
    ]);
    await tx.insert(warehouses).values({ ...owned, id: shop, name: 'Toko' });
    await tx.insert(registers).values({ ...owned, id: till, name: 'Kasir 1', warehouseId: shop });
    await tx.insert(suppliers).values({ ...owned, id: jaya, name: 'PT Jaya', code: 'S-1' });
    await tx.insert(customers).values({ ...owned, id: budi, name: 'Budi', code: 'C-1', paymentTermsDays: 30 });
  });
  const accounts = await query<{ role: string; id: string }>('SELECT role, account_id AS id FROM account_roles');
  const account = (role: string) => accounts.find((found) => found.role === role)?.id ?? '';
  await inTenant((tx) =>
    tx.insert(paymentMethods).values([
      { ...owned, id: cash, name: 'Laci', kind: 'cash', accountId: account('CASH') },
      { ...owned, id: bank, name: 'Transfer', kind: 'bank', accountId: account('BANK') },
      { ...owned, id: card, name: 'QR', kind: 'clearing', accountId: account('CLEARING') },
    ]),
  );
  await query(`UPDATE tenants SET tax_registered_from = '2000-01-01' WHERE id = '${auth.tenantId}'`);
  await inTenant((tx) =>
    tx.insert(cashShifts).values({
      ...owned, id: shift, registerId: till, userId: auth.userId, methodId: cash, openingCash: '0',
    }),
  );
  const [zone] = await query<{ d: string }>(
    `SELECT (now() AT TIME ZONE timezone)::date::text AS d FROM tenants WHERE id = '${auth.tenantId}'`,
  );
  today = zone?.d ?? '';
}
beforeEach(newCompany);

const as = async <T>(role: Role, work: () => Promise<T>): Promise<T> => {
  const before = auth;
  auth = { ...auth, role };
  try {
    return await work();
  } finally {
    auth = before;
  }
};
const send = (method: 'GET' | 'POST' | 'PUT', path: string, body?: object, key: string = randomUUID()) =>
  app.inject({
    method,
    url: `/api/v1/${path}`,
    headers: { 'idempotency-key': key },
    ...(body && { body }),
  });
const result = (response: Awaited<ReturnType<typeof send>>) =>
  [response.statusCode, response.json<{ code?: string }>().code] as const;

async function ok<T>(sent: ReturnType<typeof send>): Promise<T> {
  const response = await sent;
  expect([200, 201], response.body).toContain(response.statusCode);
  return response.json<T>();
}
const plain = (amount: string | undefined) => new Decimal(amount ?? 'NaN').toFixed();
/** Balances by role, positive for debit. */
const ledger = async () => {
  const rows = await query<{ role: string; balance: string }>(`
    SELECT r.role, trim_scale(sum(l.debit - l.credit))::text AS balance
    FROM journal_lines l JOIN account_roles r ON r.account_id = l.account_id
    GROUP BY r.role HAVING sum(l.debit - l.credit) <> 0`);
  return Object.fromEntries(rows.map(({ role, balance }) => [role, balance]));
};
const stock = async () =>
  (await query<{ s: string }>(`SELECT trim_scale(coalesce(sum(quantity), 0)) || ' @ '
    || trim_scale(coalesce(sum(total_value), 0)) AS s FROM stock_balances`))[0]?.s;

async function addItem(taxCodeId = none, kind: 'stock' | 'service' = 'service'): Promise<string> {
  const id = randomUUID();
  const item = { id, kind, name: 'Kopi', sku: id, price: '1000', taxCodeId };
  await inTenant((tx) => tx.insert(items).values({ ...item, tenantId: auth.tenantId, createdBy: auth.userId }));
  return id;
}
async function addCustomer(name: string, change: Partial<typeof customers.$inferInsert> = {}): Promise<string> {
  const id = randomUUID();
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  await inTenant((tx) => tx.insert(customers).values({ ...owned, id, name, code: id.slice(0, 8), ...change }));
  return id;
}

type Line = [itemId: string, qty: string, price: string, discount?: string];
type Paid = [methodId: string, amount: string];
const trySale = (lines: Line[], payments: Paid[], credit = '0', customerId: string | null = credit === '0' ? null : budi) =>
  send('POST', 'sales', {
    shiftId: shift,
    lines: lines.map(([itemId, qty, price, discount = '0']) => ({ itemId, qty, price, discount })),
    payments: payments.map(([methodId, amount]) => ({ methodId, amount })),
    customerId,
    credit,
  });
const sell = (...sale: Parameters<typeof trySale>) => ok<Sale>(trySale(...sale));
/** Sells a service without tax for this much, all on credit. */
const lend = async (amount: string, customerId = budi) => sell([[await addItem(), '1', amount]], [], amount, customerId);

const tryReceive = (paid: Record<string, string>, change: object = {}, key?: string) =>
  send('POST', 'customer-receipts', {
    customerId: budi,
    methodId: bank,
    docDate: today,
    allocations: Object.entries(paid).map(([saleId, amount]) => ({ saleId, amount })),
    ...change,
  }, key);
const receive = (...paid: Parameters<typeof tryReceive>) => ok<CustomerReceipt>(tryReceive(...paid));
const intoDrawer = () => ({ methodId: cash, shiftId: shift });
const undo = ({ id }: CustomerReceipt, body: object = {}, key?: string) =>
  send('POST', `customer-receipts/${id}/reverse`, body, key);
const voidSale = ({ id }: Sale) => send('POST', `sales/${id}/void`);

/** What is open, by invoice number. */
const open = async (filter = 'open=true') => {
  const { items: found } = await ok<{ items: Invoice[] }>(send('GET', `invoices?limit=100&${filter}`));
  return Object.fromEntries(found.map(({ number, openAmount }) => [number, plain(openAmount)]));
};
const openOf = async ({ number }: Sale) => (await open(''))[number ?? ''];

async function draftReturn(sale: Sale, qty: string, change: object = {}, line = 0): Promise<SalesReturn> {
  const ids = await query<{ id: string }>(`SELECT id FROM sale_lines WHERE parent_id = '${sale.id}' ORDER BY line_no`);
  return ok<SalesReturn>(send('POST', 'sales-returns', {
    saleId: sale.id, shiftId: shift, lines: [{ saleLineId: ids[line]?.id, qty, restock: true }], ...change,
  }));
}
const approve = ({ id, version }: SalesReturn) => send('POST', `sales-returns/${id}/post`, { version });
const giveBack = async (...draft: Parameters<typeof draftReturn>) => ok<SalesReturn>(approve(await draftReturn(...draft)));
const undoReturn = ({ id }: SalesReturn) => send('POST', `sales-returns/${id}/reverse`);

const tryWriteOff = ({ id }: Sale, amount: string, change: object = {}) =>
  send('POST', 'money-entries', {
    kind: 'bad_debt', docDate: today, amount, fromAccountId: null, toAccountId: null, saleId: id, note: null, ...change,
  });
const postEntry = ({ id, version }: MoneyEntry) => send('POST', `money-entries/${id}/post`, { version });
const writeOff = async (sale: Sale, amount: string) => ok<MoneyEntry>(postEntry(await ok<MoneyEntry>(tryWriteOff(sale, amount))));
const undoEntry = ({ id }: MoneyEntry) => send('POST', `money-entries/${id}/reverse`, {});

/** The books agree with the invoices, and every receivable names its customer. */
async function checkReceivables(): Promise<void> {
  const owed = await query<{ customer: string | null; amount: string }>(`
    SELECT l.customer_id AS customer, trim_scale(sum(l.debit - l.credit))::text AS amount
    FROM journal_lines l JOIN account_roles r ON r.account_id = l.account_id WHERE r.role = 'AR'
    GROUP BY l.customer_id HAVING sum(l.debit - l.credit) <> 0`);
  const { items: found } = await ok<{ items: Invoice[] }>(send('GET', 'invoices?limit=100&open=true'));
  const byCustomer = Map.groupBy(found, ({ customerId }) => customerId);
  expect(Object.fromEntries(owed.map(({ customer, amount }) => [customer, amount]))).toEqual(
    Object.fromEntries([...byCustomer].map(([id, all]) => [id, Decimal.sum(0, ...all.map((i) => i.openAmount)).toFixed()])),
  );
}

/** The rows of a report, with amounts as short as possible. */
const rowsOf = async (path: string) => {
  const { columns, rows } = await ok<ReportTable>(send('GET', `reports/${path}`));
  return rows.map(({ cells }) =>
    cells.map((cell, index) => (cell !== null && columns[index]?.type === 'number' ? plain(cell) : cell)),
  );
};
const get = (path: string) => send('GET', path);
/** Moves the company to a time zone where it is one or two days later than on day 1. */
async function setDay(day: 1 | 2): Promise<void> {
  const zone = day === 1 ? 'Etc/GMT+12' : 'Pacific/Kiritimati';
  await query(`UPDATE tenants SET timezone = '${zone}' WHERE id = '${auth.tenantId}'`);
  today = (await query<{ d: string }>(`SELECT (now() AT TIME ZONE '${zone}')::date::text AS d`))[0]?.d ?? '';
}
const later = async (days: number) =>
  (await query<{ d: string }>(`SELECT ('${today}'::date + ${days})::text AS d`))[0]?.d ?? '';

// --- The golden scenario of docs/plan.md, with the figures typed from there

test('the full golden scenario', async () => {
  const kopi = await addItem(plus10, 'stock');
  const post = <T>(path: string, { id, version }: { id: string; version: number }) =>
    ok<T>(send('POST', `${path}/${id}/post`, { version }));
  type Draft = { id: string; version: number };
  const receiveGoods = async (qty: string, cost: string): Promise<string> => {
    const { number } = await post<{ number: string }>('goods-receipts', await ok<Draft>(send('POST', 'goods-receipts', {
      poId: null, supplierId: jaya, warehouseId: shop, note: null, lines: [{ itemId: kopi, qty, cost }],
    })));
    const { items: waiting } = await ok<{ items: Unbilled[] }>(send('GET', `supplier-bills/unbilled?supplierId=${jaya}`));
    return waiting.find(({ receiptNumber }) => receiptNumber === number)?.receiptLineId ?? '';
  };
  const bill = async (receiptLineId: string, qty: string, price: string) =>
    post<{ id: string }>('supplier-bills', await ok<Draft>(send('POST', 'supplier-bills', {
      supplierId: jaya, supplierRef: null, docDate: today, dueDate: null, taxCreditable: true, note: null,
      lines: [{ receiptLineId, qty, price, taxCodeId: none }],
    })));

  const first = await bill(await receiveGoods('10', '10000'), '10', '10000');
  expect(await stock()).toBe('10 @ 100000');
  await bill(await receiveGoods('10', '12000'), '10', '12000');
  expect(await stock()).toBe('20 @ 220000');

  const third = await sell([[kopi, '5', '20000']], [[cash, '110000']]);
  expect(await stock()).toBe('15 @ 165000');
  await giveBack(third, '1');
  expect(await stock()).toBe('16 @ 176000');

  // The price of this one includes the tax.
  await query(`UPDATE items SET tax_code_id = '${with10}' WHERE id = '${kopi}'`);
  const fifth = await sell([[kopi, '2', '22000', '4400']], [], '39600');
  expect(await stock()).toBe('14 @ 154000');
  expect((await ledger()).AR).toBe('39600');
  await receive({ [fifth.id]: '39600' }, intoDrawer());
  expect(await stock()).toBe('14 @ 154000');
  expect((await ledger()).AR).toBeUndefined();
  await query(`UPDATE items SET tax_code_id = '${plus10}' WHERE id = '${kopi}'`);

  const seventh = await receiveGoods('10', '11000');
  expect(await stock()).toBe('24 @ 264000');
  await sell([[kopi, '18', '20000']], [[cash, '396000']]);
  expect(await stock()).toBe('6 @ 66000');
  await bill(seventh, '10', '12000');
  expect(await stock()).toBe('6 @ 72000');

  const { items: returnable } = await ok<{ items: { receiptLineId: string }[] }>(
    send('GET', `purchase-returns/returnable?billId=${first.id}`),
  );
  await post('purchase-returns', await ok<Draft>(send('POST', 'purchase-returns', {
    supplierId: jaya, billId: first.id, docDate: today, note: null,
    lines: [{ receiptLineId: returnable[0]?.receiptLineId, qty: '2', creditPrice: '10000' }],
  })));
  expect(await stock()).toBe('4 @ 48000');

  await query(`UPDATE tenants SET cash_rounding_step = 100 WHERE id = '${auth.tenantId}'`);
  await sell([[kopi, '1', '19950']], [[cash, '21900']]);
  expect(await stock()).toBe('3 @ 36000');

  const books = await ledger();
  expect(books).toEqual({
    CASH: '545500', INVENTORY: '36000', COGS: '276000', SALES_DISCOUNT: '4000', SALES_RETURN: '20000',
    PPV: '8000', ROUNDING: '45', AP: '-320000', SALES: '-519950', TAX_OUT: '-49595',
  });
  const debits = Object.values(books).filter((balance) => !balance.startsWith('-'));
  expect(Decimal.sum(...debits).toFixed()).toBe('889545');
  // The drawer agrees: the shift closes without a difference.
  const closed = await ok<Shift>(send('POST', `shifts/${shift}/close`, { countedCash: '545500', version: 1 }));
  expect(plain(closed.expectedCash ?? undefined)).toBe('545500');
  expect(await ledger()).toEqual(books);

  // The reports, with the figures worked out by hand from the trial balance of the plan.
  const trial = await ok<TrialBalance>(send('GET', `reports/trial-balance?to=${today}`));
  expect(trial.accounts.map(({ name, debit, credit }) => [name, plain(debit), plain(credit)])).toEqual([
    ['Cash on Hand', '545500', '0'],
    ['Inventory', '36000', '0'],
    ['Accounts Payable', '0', '320000'],
    ['Output Tax', '0', '49595'],
    ['Sales Revenue', '0', '519950'],
    ['Sales Returns', '20000', '0'],
    ['Sales Discounts', '4000', '0'],
    ['Cost of Goods Sold', '276000', '0'],
    ['Purchase Price Variance', '8000', '0'],
    ['Cash Rounding', '45', '0'],
  ]);
  expect([trial.debit, trial.credit].map(plain)).toEqual(['889545', '889545']);

  const amounts = ({ accounts: listed, total }: ReportSection) => [...listed.map(({ amount }) => plain(amount)), plain(total)];
  const profit = await ok<ProfitAndLoss>(send('GET', `reports/profit-and-loss?from=${today}&to=${today}`));
  expect(amounts(profit.netSales)).toEqual(['519950', '-20000', '-4000', '495950']);
  expect(amounts(profit.costOfSales)).toEqual(['276000', '8000', '284000']);
  expect(plain(profit.grossProfit)).toBe('211950');
  expect(amounts(profit.otherIncome)).toEqual(['0']);
  expect(amounts(profit.expenses)).toEqual(['45', '45']);
  expect(plain(profit.netProfit)).toBe('211905');

  const sheet = await ok<BalanceSheet>(send('GET', `reports/balance-sheet?to=${today}`));
  expect(amounts(sheet.assets)).toEqual(['545500', '36000', '581500']);
  expect(amounts(sheet.liabilities)).toEqual(['320000', '49595', '369595']);
  expect(amounts(sheet.equity)).toEqual(['0']);
  expect([sheet.earlierEarnings, sheet.currentYearEarnings, sheet.totalEquity].map(plain)).toEqual(['0', '211905', '211905']);
  expect(plain(sheet.totalLiabilitiesAndEquity)).toBe('581500');

  const days = `from=${today}&to=${today}`;
  expect(await rowsOf(`cash-flow?${days}`)).toEqual([
    ['Cash and bank at the start', '0'],
    ['Business', null], ['Received from customers', '545500'], ['Cash from the business', '545500'],
    ['Owner', null], ['Cash from the owner', '0'], ['Other', null], ['Other cash', '0'],
    ['Change', '545500'], ['Cash and bank at the end', '545500'],
  ]);
  expect(await rowsOf(`receivables-aging?to=${today}`)).toEqual([[null, 'Total', '0', '0', '0', '0', '0', '0']]);
  expect(await rowsOf(`payables-aging?to=${today}`)).toEqual([
    ['S-1', 'PT Jaya', '320000', '0', '0', '0', '0', '0', '320000'],
    [null, 'Total', '320000', '0', '0', '0', '0', '0', '320000'],
  ]);
  expect(await rowsOf(`stock-valuation?to=${today}`)).toEqual([
    [kopi, 'Kopi', null, '3', '12000', '36000'], [null, 'Total', null, null, null, '36000'],
  ]);
  expect(await rowsOf(`sales-summary?${days}`)).toEqual([
    [kopi, 'Kopi', '26', '1', '495950', '276000', '219950'],
    [null, 'Total', null, null, '495950', '276000', '219950'],
  ]);
  expect(await rowsOf(`purchase-summary?${days}`)).toEqual([
    ['S-1', 'PT Jaya', '340000', '20000', '0', '320000'], [null, 'Total', '340000', '20000', '0', '320000'],
  ]);
  expect(await rowsOf(`tax-summary?${days}`)).toEqual([
    ['Sales', null, null, null], ['plus10', '10', '459950', '45995'], ['with10', '10', '36000', '3600'],
    ['Output tax', null, '495950', '49595'],
    ['Purchases with tax that can be credited', null, null, null], ['none', '0', '320000', '0'],
    ['Input tax', null, '320000', '0'], ['Output tax less input tax', null, null, '49595'],
  ]);
  const card = await rowsOf(`stock-card?itemId=${kopi}&${days}`);
  expect(card[0]).toEqual([today, 'Stock at the start', null, null, null, '0', '0']);
  expect(card.at(-1)).toEqual([today, 'Sale', 'Toko', '-1', '-12000', '3', '36000']);
  await checkReports(get, [today]);
  await checkBooks(database.db, auth.tenantId);
});

// --- Reports on earlier days

test('what is late moves through the columns of the aging report', async () => {
  const ani = await addCustomer('Ani', { code: 'A-1', paymentTermsDays: 0 });
  await lend('500', ani);
  const sale = await lend('1000');
  await receive({ [sale.id]: '100' });
  const columnOf = async (days: number) => {
    const [first, second] = await rowsOf(`receivables-aging?to=${await later(days)}`);
    expect(first?.slice(0, 2)).toEqual(['A-1', 'Ani']);
    expect(second?.slice(0, 2)).toEqual(['C-1', 'Budi']);
    expect(second?.at(-1)).toBe('900');
    return second?.indexOf('900', 2);
  };
  // Due after 30 days.
  expect(await Promise.all([0, 30, 31, 60, 61, 90, 91, 120, 121].map(columnOf))).toEqual([2, 2, 3, 3, 4, 4, 5, 5, 6]);
  expect(await rowsOf(`receivables-aging?to=${await later(-1)}`)).toHaveLength(1);
});

test('a report of an earlier day shows what was true then', async () => {
  await setDay(1);
  const first = today;
  const kopi = await addItem(plus10, 'stock');
  const supply = async <T>(path: string, body: object) => {
    const draft = await ok<{ id: string; version: number }>(send('POST', path, body));
    return ok<T>(send('POST', `${path}/${draft.id}/post`, { version: draft.version }));
  };
  await supply('goods-receipts', {
    poId: null, supplierId: jaya, warehouseId: shop, note: null, lines: [{ itemId: kopi, qty: '10', cost: '1000' }],
  });
  const voided = await sell([[kopi, '1', '2000']], [], '2200');
  const returned = await sell([[kopi, '2', '2000']], [], '4400');
  const paid = await sell([[kopi, '1', '2000']], [], '2200');
  const receipt = await receive({ [paid.id]: '2200' });
  const early = await giveBack(returned, '1');
  const lost = await writeOff(await lend('70'), '70');
  const before = [await rowsOf(`receivables-aging?to=${first}`), await rowsOf(`sales-summary?from=${first}&to=${first}`)];
  expect(before[0]?.at(-1)?.at(-1)).toBe('4400');

  await setDay(2);
  expect(today > first).toBe(true);
  await ok(voidSale(voided));
  await ok(undoReturn(early));
  await ok(undo(receipt));
  await ok(undoEntry(lost));
  await giveBack(returned, '2');
  // Entered today, but the bill has the date of the first day.
  const { items: waiting } = await ok<{ items: Unbilled[] }>(send('GET', `supplier-bills/unbilled?supplierId=${jaya}`));
  await supply('supplier-bills', {
    supplierId: jaya, supplierRef: null, docDate: first, dueDate: null, taxCreditable: true, note: null,
    lines: [{ receiptLineId: waiting[0]?.receiptLineId, qty: '10', price: '1000', taxCodeId: plus10 }],
  });

  expect(await rowsOf(`receivables-aging?to=${first}`)).toEqual(before[0]);
  expect(await rowsOf(`sales-summary?from=${first}&to=${first}`)).toEqual(before[1]);
  const [now] = await rowsOf(`receivables-aging?to=${today}`);
  expect(now?.at(-1)).toBe('2270');
  // The second day has only what was undone, less what came back.
  expect((await rowsOf(`sales-summary?from=${today}&to=${today}`)).find(([, name]) => name === 'Kopi')?.slice(2, 5)).toEqual(['-1', '1', '-4000']);
  await checkReports(get, [first, today]);
  await checkBooks(database.db, auth.tenantId);
});

test('cash flow names every movement, and leaves out money that only changes place', async () => {
  const accounts = await query<{ code: string; id: string }>('SELECT code, id FROM accounts');
  const id = (code: string) => accounts.find((account) => account.code === code)?.id ?? '';
  const enter = async (kind: string, amount: string, from: string | null, to: string | null) =>
    ok(postEntry(await ok<MoneyEntry>(send('POST', 'money-entries', {
      kind, docDate: today, amount, fromAccountId: from && id(from), toAccountId: to && id(to), note: null,
    }))));
  await enter('capital', '10000', null, '1100');
  await enter('cash_transfer', '4000', '1100', '1110');
  await enter('expense', '300', '1100', '6100');
  await enter('drawings', '200', '1110', null);
  await ok(send('POST', 'journals', { date: today, memo: null, lines: [
    { accountId: id('1110'), debit: '4500', credit: '0' },
    { accountId: id('7100'), debit: '500', credit: '0' },
    { accountId: id('2300'), debit: '0', credit: '5000' },
  ] }));
  // Without cash, so it is no cash flow.
  await ok(send('POST', 'journals', { date: today, memo: null, lines: [
    { accountId: id('6500'), debit: '90', credit: '0' }, { accountId: id('1590'), debit: '0', credit: '90' },
  ] }));
  expect(await rowsOf(`cash-flow?from=${today}&to=${today}`)).toEqual([
    ['Cash and bank at the start', '0'],
    ['Business', null], ['Expenses', '-300'], ['Cash from the business', '-300'],
    ['Owner', null], ['Put in by the owner', '10000'], ['Taken out by the owner', '-200'], ['Cash from the owner', '9800'],
    ['Other', null], ['2300 Loans', '5000'], ['7100 Interest Expense', '-500'], ['Other cash', '4500'],
    ['Change', '14000'], ['Cash and bank at the end', '14000'],
  ]);
  const next = await later(1);
  const after = await rowsOf(`cash-flow?from=${next}&to=${next}`);
  expect([after[0], after.at(-1)]).toEqual([['Cash and bank at the start', '14000'], ['Cash and bank at the end', '14000']]);
});

test('every report can be exported, whole and safe to open in a spreadsheet', async () => {
  const kopi = await addItem();
  await query(`UPDATE items SET name = '=1+1, "Kopi"', sku = 'K-1' WHERE id = '${kopi}'`);
  await sell([[kopi, '2', '1500']], [[cash, '3000']]);
  await sell([[kopi, '1', '0']], [[cash, '0']]);
  const [account] = await query<{ id: string }>(`SELECT account_id AS id FROM account_roles WHERE role = 'SALES'`);
  const days = `from=${today}&to=${today}`;
  const csv = async (path: string) => {
    const response = await send('GET', `reports/${path}&format=csv`);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['content-type']).toBe('text/csv; charset=utf-8');
    return response;
  };
  const summary = await csv(`sales-summary?${days}`);
  expect(summary.headers['content-disposition']).toBe(`attachment; filename="sales-summary_${today}_${today}.csv"`);
  expect(summary.body).toBe(
    '\uFEFFSKU,Item,Sold,Returned,Net sales,Cost,Gross profit\r\n' +
    `K-1,"'=1+1, ""Kopi""",3,0,3000,0,3000\r\n,Total,,,3000,0,3000\r\n`,
  );
  expect((await csv(`profit-and-loss?${days}`)).body).toContain('\r\n4100,Sales Revenue,3000\r\n,Net sales,3000\r\n');
  expect((await csv(`trial-balance?to=${today}`)).body).toContain('1100,Cash on Hand,3000,0\r\n');
  expect((await csv(`balance-sheet?to=${today}`)).body).toContain(',Total liabilities and equity,3000\r\n');
  expect((await csv(`ledger?accountId=${account?.id ?? ''}&${days}&limit=1`)).body).toContain(',Total and closing balance,,,0,3000,3000\r\n');
  // Not only the first page.
  expect((await csv(`journal?${days}&limit=1`)).body.trim().split('\r\n')).toHaveLength(3);
  for (const path of [`cash-flow?${days}`, `receivables-aging?to=${today}`, `payables-aging?to=${today}`, `stock-valuation?to=${today}`,
    `stock-card?itemId=${kopi}&${days}`, `purchase-summary?${days}`, `tax-summary?${days}`]) {
    expect((await csv(path)).body.split('\r\n').length).toBeGreaterThan(1);
  }
  expect((await send('GET', `reports/trial-balance?to=${today}&format=pdf`)).statusCode).toBe(400);
  expect((await send('GET', `reports/trial-balance?to=${today}&format=csv&language=fr`)).statusCode).toBe(400);
});

test('a download for Excel with Indonesian settings has semicolons, decimal commas and Indonesian words', async () => {
  const kopi = await addItem();
  await query(`UPDATE items SET name = 'Kopi; 1,5 L', sku = 'K-1' WHERE id = '${kopi}'`);
  await query(`UPDATE tenants SET decimals = 2`);
  await sell([[kopi, '2.5', '1500.50']], [[cash, '3751.25']]);
  const [account] = await query<{ id: string }>(`SELECT account_id AS id FROM account_roles WHERE role = 'SALES'`);
  const days = `from=${today}&to=${today}`;
  const lines = async (path: string) => {
    const response = await send('GET', `reports/${path}&format=csv&language=id`);
    expect(response.statusCode, response.body).toBe(200);
    return response.body.trim().split('\r\n');
  };
  expect(await lines(`sales-summary?${days}`)).toEqual([
    'SKU;Barang;Terjual;Diretur;Penjualan bersih;Harga pokok;Laba kotor',
    'K-1;"Kopi; 1,5 L";2,5;0;3751,25;0;3751,25',
    ';Total;;;3751,25;0;3751,25',
  ]);
  // Names of accounts are those of the company.
  expect(await lines(`profit-and-loss?${days}`)).toEqual([
    'Kode;Akun;Jumlah', ';Penjualan;', '4100;Sales Revenue;3751,25', ';Penjualan bersih;3751,25', ';Harga pokok penjualan;',
    ';Total harga pokok penjualan;0', ';Laba kotor;3751,25', ';Pendapatan lain;', ';Total pendapatan lain;0', ';Beban;',
    ';Total beban;0', ';Laba bersih;3751,25',
  ]);
  expect(await lines(`balance-sheet?to=${today}`)).toEqual([
    'Kode;Akun;Jumlah', ';Aset;', '1100;Cash on Hand;3751,25', ';Total aset;3751,25', ';Liabilitas;', ';Total liabilitas;0', ';Ekuitas;',
    ';"Laba tahun-tahun sebelumnya, belum ditutup";0', ';Laba tahun ini;3751,25', ';Total ekuitas;3751,25',
    ';Total liabilitas dan ekuitas;3751,25',
  ]);
  expect((await lines(`trial-balance?to=${today}`)).slice(0, 2)).toEqual(['Kode;Akun;Debit;Kredit', '1100;Cash on Hand;3751,25;0']);
  const ledger = await lines(`ledger?accountId=${account?.id ?? ''}&${days}`);
  expect(ledger[0]).toBe('Tanggal;Transaksi;Nomor;Keterangan;Debit;Kredit;Saldo');
  expect(ledger[1]).toBe(`${today};Saldo awal;;;;;0`);
  expect(ledger[2]).toMatch(new RegExp(`^${today};Penjualan;;INV-[\\d-]+;0;3751,25;3751,25$`));
  expect(ledger[3]).toBe(';Total dan saldo akhir;;;0;3751,25;3751,25');
  expect((await lines(`journal?${days}`))[0]).toBe('Tanggal;Transaksi;Nomor;Keterangan;Kode;Akun;Debit;Kredit');
  expect(await lines(`cash-flow?${days}`)).toContain('Diterima dari pelanggan;3751,25');
});

test('the journal and the stock card come in pages, without gaps', async () => {
  const kopi = await addItem(none, 'stock');
  await ok(send('POST', 'goods-receipts', {
    poId: null, supplierId: jaya, warehouseId: shop, note: null, lines: [{ itemId: kopi, qty: '5', cost: '1000' }],
  }).then(async (draft) => {
    const { id, version } = draft.json<{ id: string; version: number }>();
    return send('POST', `goods-receipts/${id}/post`, { version });
  }));
  for (let n = 0; n < 2; n += 1) await sell([[kopi, '1', '2000']], [[cash, '2000']]);
  for (const path of [`journal?from=${today}&to=${today}`, `stock-card?itemId=${kopi}&from=${today}&to=${today}`]) {
    const all = await ok<ReportTable>(send('GET', `reports/${path}`));
    expect(all.nextCursor).toBeNull();
    const rows: ReportTable['rows'] = [];
    let cursor = '';
    do {
      const page = await ok<ReportTable>(send('GET', `reports/${path}&limit=1${cursor}`));
      rows.push(...page.rows);
      cursor = page.nextCursor ? `&cursor=${page.nextCursor}` : '';
    } while (cursor && rows.length < 50);
    expect(rows).toEqual(all.rows);
    expect(rows.length).toBeGreaterThan(3);
  }
});

test('the new reports are for owners and accountants, of their own company', async () => {
  const kopi = await addItem();
  await sell([[kopi, '1', '1000']], [], '1000');
  const span = `from=${today}&to=${today}`;
  const paths = [
    `journal?${span}`, `cash-flow?${span}`, `receivables-aging?to=${today}`, `payables-aging?to=${today}`, `stock-valuation?to=${today}`,
    `sales-summary?${span}`, `purchase-summary?${span}`, `tax-summary?${span}`, `stock-card?itemId=${kopi}&${span}`,
  ];
  for (const [role, status] of [['accountant', 200], ['manager', 403], ['cashier', 403]] as const) {
    await as(role, async () => {
      for (const path of paths) expect((await send('GET', `reports/${path}`)).statusCode, path).toBe(status);
      expect((await send('GET', `reports/${paths[0] ?? ''}&format=csv`)).statusCode).toBe(status);
    });
  }
  await newCompany();
  for (const path of paths.slice(0, -1)) {
    const { rows } = await ok<ReportTable>(send('GET', `reports/${path}`));
    expect(JSON.stringify(rows)).not.toContain('1000');
  }
  expect((await send('GET', `reports/${paths.at(-1) ?? ''}`)).statusCode).toBe(404);
  expect((await send('GET', `reports/journal?from=${today}&to=2000-01-01`)).statusCode).toBe(400);
});

// --- Selling on credit

test('a sale can be paid in part, and only the part paid in cash is rounded', async () => {
  await query(`UPDATE tenants SET cash_rounding_step = 100 WHERE id = '${auth.tenantId}'`);
  const item = await addItem();
  const sale = await sell([[item, '1', '10049']], [[card, '2000'], [cash, '3000']], '5000');
  expect(sale).toMatchObject({ customerId: budi, customerName: 'Budi' });
  expect([sale.total, sale.rounding, sale.credit].map(plain)).toEqual(['10000', '-49', '5000']);
  const [due] = await query<{ d: string }>(`SELECT ('${today}'::date + 30)::text AS d`);
  expect(sale.dueDate).toBe(due?.d);
  expect(await ledger()).toEqual({ AR: '5000', CLEARING: '2000', CASH: '3000', ROUNDING: '49', SALES: '-10049' });
  expect(await openOf(sale)).toBe('5000');
  await checkReceivables();
  const { items: listed } = await ok<{ items: Sale[] }>(send('GET', 'sales'));
  expect(plain(listed[0]?.credit)).toBe('5000');
});

test('credit needs a customer, and must match what is not paid', async () => {
  const item = await addItem();
  const line: Line[] = [[item, '1', '1000']];
  const stranger = randomUUID();
  const gone = await addCustomer('Gone', { active: false });
  expect((await trySale(line, [], '1000', null)).statusCode).toBe(400);
  expect((await trySale(line, [[cash, '1000']], '0', budi)).statusCode).toBe(400);
  for (const [paid, credit] of [['0', '999'], ['0', '1001'], ['400', '601'], ['1000', '1']] as const) {
    const payments: Paid[] = paid === '0' ? [] : [[bank, paid]];
    expect(result(await trySale(line, payments, credit))).toEqual([422, 'wrong_amount']);
  }
  expect((await trySale(line, [], '0.5')).statusCode).toBe(400);
  expect(result(await trySale(line, [], '1000', stranger))).toEqual([422, 'invalid_reference']);
  expect(result(await trySale(line, [], '1000', gone))).toEqual([422, 'invalid_reference']);
  expect(await ledger()).toEqual({});
});

test('the credit limit counts everything that is open', async () => {
  const [small, no] = [await addCustomer('Small', { creditLimit: '1000' }), await addCustomer('No', { creditLimit: '0' })];
  const item = await addItem();
  const lendTo = (customerId: string, amount: string) => trySale([[item, '1', amount]], [], amount, customerId);
  expect(result(await lendTo(no, '1'))).toEqual([422, 'credit_limit']);
  const sale = await ok<Sale>(lendTo(small, '700'));
  const refused = await lendTo(small, '301');
  expect(refused.json()).toMatchObject({ code: 'credit_limit', message: 'Small has only 300 credit left' });
  await receive({ [sale.id]: '1' }, { customerId: small });
  expect((await lendTo(small, '301')).statusCode).toBe(201);
  expect((await lendTo(small, '1')).json()).toMatchObject({ message: 'Small has no credit left' });
  // A lower limit than what is owed is allowed, and leaves nothing.
  await query(`UPDATE customers SET credit_limit = 10 WHERE id = '${small}'`);
  expect(result(await lendTo(small, '1'))).toEqual([422, 'credit_limit']);
  // Paying at once is always possible, and others are not affected.
  await sell([[item, '1', '5000']], [[cash, '5000']]);
  await lend('999999');
});

test('sales on credit at the same moment never pass the limit', async () => {
  const small = await addCustomer('Small', { creditLimit: '1000' });
  const item = await addItem();
  const sent = await Promise.all(
    Array.from({ length: 6 }, () => trySale([[item, '1', '400']], [], '400', small)),
  );
  expect(sent.map(({ statusCode }) => statusCode).sort()).toEqual([201, 201, 422, 422, 422, 422]);
  expect((await ledger()).AR).toBe('800');
});

test('voiding takes the credit back, unless it was paid or written off since', async () => {
  const [plainSale, paid, lost] = [await lend('1000'), await lend('2000'), await lend('3000')];
  expect((await voidSale(plainSale)).statusCode).toBe(201);
  expect(await open()).toEqual({ [paid.number ?? '']: '2000', [lost.number ?? '']: '3000' });
  await checkReceivables();
  const receipt = await receive({ [paid.id]: '500' });
  const entry = await writeOff(lost, '3000');
  expect(result(await voidSale(paid))).toEqual([422, 'collected']);
  expect(result(await voidSale(lost))).toEqual([422, 'collected']);
  await ok(undo(receipt));
  await ok(undoEntry(entry));
  expect((await voidSale(paid)).statusCode).toBe(201);
  expect((await voidSale(lost)).statusCode).toBe(201);
  expect(await ledger()).toEqual({});
  expect(result(await tryReceive({ [paid.id]: '1' }))).toEqual([422, 'invalid_reference']);
  expect(result(await tryWriteOff(paid, '1'))).toEqual([422, 'invalid_reference']);
});

// --- Receipts

test('a customer pays several invoices in parts, never more than is open', async () => {
  const [a, b] = [await lend('1000'), await lend('500')];
  const receipt = await receive({ [a.id]: '400', [b.id]: '500' }, { note: 'BCA' });
  expect(receipt).toMatchObject({
    number: `RCP-${today.slice(0, 4)}-000001`, status: 'posted', customerName: 'Budi', methodName: 'Transfer',
    amount: '900.0000', shiftId: null,
    allocations: [{ saleNumber: a.number, amount: '400.0000' }, { saleNumber: b.number, amount: '500.0000' }],
  });
  expect(await ledger()).toEqual({ BANK: '900', AR: '600', SALES: '-1500' });
  expect(await open()).toEqual({ [a.number ?? '']: '600' });
  expect(await open('')).toEqual({ [a.number ?? '']: '600', [b.number ?? '']: '0' });
  await checkReceivables();
  expect(result(await tryReceive({ [a.id]: '601' }))).toEqual([422, 'over_paid']);
  expect(result(await tryReceive({ [b.id]: '1' }))).toEqual([422, 'over_paid']);
  expect((await tryReceive({ [a.id]: '0' })).statusCode).toBe(400);
  expect((await tryReceive({})).statusCode).toBe(400);
  const twice = { allocations: [{ saleId: a.id, amount: '1' }, { saleId: a.id, amount: '1' }] };
  expect((await tryReceive({}, twice)).statusCode).toBe(400);

  const { items: found } = await ok<{ items: CustomerReceipt[] }>(send('GET', 'customer-receipts?q=budi'));
  expect(found.map(({ number }) => number)).toEqual([receipt.number]);
  expect(await ok(send('GET', 'customer-receipts?q=nobody'))).toMatchObject({ items: [] });
});

test('a receipt that does not fit is refused', async () => {
  const ani = await addCustomer('Ani');
  const sale = await lend('1000');
  const [before] = await query<{ d: string }>(`SELECT ('${today}'::date - 1)::text AS d`);
  const paidAtOnce = await sell([[await addItem(), '1', '5']], [[cash, '5']]);
  for (const [paid, change, code] of [
    [sale, { customerId: ani }, 'invalid_reference'],
    [paidAtOnce, {}, 'invalid_reference'],
    [sale, { methodId: card }, 'invalid_reference'],
    [sale, { methodId: randomUUID() }, 'invalid_reference'],
    [sale, { docDate: before?.d }, 'invalid_date'],
    [sale, { ...intoDrawer(), methodId: bank }, 'other_drawer'],
    [sale, { ...intoDrawer(), shiftId: randomUUID() }, 'no_shift'],
    // Cash of a drawer in use must go through its shift.
    [sale, { methodId: cash }, 'choose_shift'],
  ] as const) {
    expect(result(await tryReceive({ [paid.id]: '1' }, change)), code).toEqual([422, code]);
  }
  const [after] = await query<{ d: string }>(`SELECT ('${today}'::date + 1)::text AS d`);
  expect(result(await tryReceive({ [sale.id]: '1' }, { ...intoDrawer(), docDate: after?.d }))).toEqual([422, 'invalid_date']);
  expect((await ledger()).AR).toBe('1000');
});

test('cash for an invoice counts in the drawer that took it, and that gave it back', async () => {
  const sale = await lend('1000');
  const first = await receive({ [sale.id]: '300' }, intoDrawer());
  const second = await receive({ [sale.id]: '200' }, intoDrawer());
  await ok(undo(second, { shiftId: shift }));
  const close = async (countedCash: string) =>
    plain((await ok<Shift>(send('POST', `shifts/${shift}/close`, { countedCash, version: 1 }))).expectedCash ?? undefined);
  expect(await close('300')).toBe('300');
  expect(await ledger()).toEqual({ CASH: '300', AR: '700', SALES: '-1000' });

  shift = (await ok<Shift>(send('POST', 'shifts', { registerId: till, methodId: cash, openingCash: '300' }))).id;
  expect(result(await undo(first))).toEqual([422, 'choose_shift']);
  await ok(undo(first, { shiftId: shift }));
  expect(await close('0')).toBe('0');
  expect(await ledger()).toEqual({ AR: '1000', SALES: '-1000' });
  // Without an open drawer, cash is simply cash.
  await receive({ [sale.id]: '1000' }, { methodId: cash });
  expect(await ledger()).toEqual({ CASH: '1000', SALES: '-1000' });
});

test('reversing a receipt opens its invoices again, once', async () => {
  const sale = await lend('1000');
  const receipt = await receive({ [sale.id]: '1000' });
  const key = randomUUID();
  const [one, same] = await Promise.all([undo(receipt, {}, key), undo(receipt, {}, key)]);
  // The second waits, or is told that the first is still busy.
  expect([one.statusCode, same.statusCode]).toContain(201);
  expect(result(await undo(receipt))).toEqual([422, 'not_reversible']);
  const { items: listed } = await ok<{ items: CustomerReceipt[] }>(send('GET', 'customer-receipts'));
  expect(listed.map(({ status }) => status)).toEqual(['posted', 'reversed']);
  expect(result(await undo(listed[0] as CustomerReceipt))).toEqual([422, 'not_reversible']);
  expect(await openOf(sale)).toBe('1000');
  expect(await ledger()).toEqual({ AR: '1000', SALES: '-1000' });
  await checkReceivables();
});

test('paying the same invoice at once never pays it twice', async () => {
  const sale = await lend('1000');
  const lost = await ok<MoneyEntry>(tryWriteOff(sale, '700'));
  const sent = await Promise.all([
    ...Array.from({ length: 4 }, () => tryReceive({ [sale.id]: '600' })),
    postEntry(lost),
  ]);
  expect(sent.filter(({ statusCode }) => statusCode < 300)).toHaveLength(1);
  const key = randomUUID();
  const before = await openOf(sale);
  await ok(tryReceive({ [sale.id]: '1' }, {}, key));
  await ok(tryReceive({ [sale.id]: '1' }, {}, key));
  expect(await openOf(sale)).toBe(new Decimal(before ?? 0).minus(1).toFixed());
  await checkReceivables();
});

test('a posted receipt cannot change', async () => {
  const sale = await lend('1000');
  const { id } = await receive({ [sale.id]: '1000' });
  for (const statement of [
    `UPDATE customer_receipts SET status = 'draft' WHERE id = '${id}'`,
    `UPDATE customer_receipts SET amount = 1 WHERE id = '${id}'`,
    `DELETE FROM customer_receipts WHERE id = '${id}'`,
    `UPDATE receipt_allocations SET amount = 1`,
    `DELETE FROM receipt_allocations`,
    `INSERT INTO receipt_allocations (tenant_id, created_by, parent_id, line_no, sale_id, amount)
       SELECT tenant_id, created_by, parent_id, 2, sale_id, 1 FROM receipt_allocations`,
    `UPDATE sales SET customer_id = NULL, due_date = NULL WHERE id = '${sale.id}'`,
  ]) {
    await expect(query(statement), statement).rejects.toThrow();
  }
});

// --- Returns of sales on credit

test('a return lowers the unpaid invoice first, and refunds only the rest', async () => {
  const item = await addItem();
  const sale = await sell([[item, '5', '1000']], [[card, '1000']], '4000');
  await receive({ [sale.id]: '1500' });
  const first = await giveBack(sale, '2');
  expect([first.appliedAmount, first.total].map(plain)).toEqual(['2000', '2000']);
  expect(first.refunds).toEqual([]);
  expect(await openOf(sale)).toBe('500');
  // 500 is still open. Of what was paid, the customer wants the transfer back.
  const second = await giveBack(sale, '1', { refundMethodId: bank });
  expect(plain(second.appliedAmount)).toBe('500');
  expect(second.refunds.map(({ methodName, amount }) => [methodName, plain(amount)])).toEqual([['Transfer', '500']]);
  expect(await openOf(sale)).toBe('0');
  const third = await giveBack(sale, '2', { refundMethodId: bank });
  expect(third.refunds.map(({ methodName, amount }) => [methodName, plain(amount)])).toEqual([['Transfer', '1000'], ['QR', '1000']]);
  expect(await ledger()).toEqual({ SALES: '-5000', SALES_RETURN: '5000' });
  await checkReceivables();

  for (const back of [third, second, first]) await ok(undoReturn(back));
  expect(await openOf(sale)).toBe('2500');
  expect(await ledger()).toEqual({ AR: '2500', BANK: '1500', CLEARING: '1000', SALES: '-5000' });
  await checkReceivables();
});

test('undoing a return waits for a sale that is checking the credit limit', async () => {
  const sale = await lend('1000');
  const back = await giveBack(sale, '1');
  let done = false;
  let undone: Promise<unknown> | undefined;
  await inTenant(async (tx) => {
    await tx.execute(sql`SELECT 1 FROM customers WHERE id = ${budi} FOR NO KEY UPDATE`);
    undone = ok(undoReturn(back)).then(() => { done = true; });
    // Starts the request, and gives it time to finish if it does not wait.
    await Promise.race([undone, new Promise((resolve) => setTimeout(resolve, 500))]);
    expect(done).toBe(false);
  });
  await undone;
  expect(await openOf(sale)).toBe('1000');
});

test('what was refunded keeps its payment, and what was written off is not returned', async () => {
  const item = await addItem();
  const sale = await sell([[item, '2', '1000']], [], '2000');
  const receipt = await receive({ [sale.id]: '2000' });
  const back = await giveBack(sale, '1');
  expect(back.customerName).toBe('Budi');
  expect(result(await undo(receipt))).toEqual([422, 'refunded']);
  await ok(undoReturn(back));
  await ok(undo(receipt));
  // Lowers only the invoice, so the payment can still be undone.
  const part = await receive({ [sale.id]: '500' });
  await giveBack(sale, '1');
  await ok(undo(part));
  expect(await openOf(sale)).toBe('1000');

  const draft = await draftReturn(sale, '1');
  const entry = await writeOff(sale, '400');
  expect(result(await approve(draft))).toEqual([422, 'written_off']);
  await ok(undoEntry(entry));
  expect((await approve(draft)).statusCode).toBe(200);
  expect(await ledger()).toEqual({ SALES: '-2000', SALES_RETURN: '2000' });
});

// --- Bad debt

test('a bad debt writes off what is open, and can be undone when the customer pays after all', async () => {
  const sale = await lend('1000');
  await receive({ [sale.id]: '300' });
  expect(result(await tryWriteOff(sale, '701'))).toEqual([422, 'over_paid']);
  const early = await ok<MoneyEntry>(tryWriteOff(sale, '700'));
  await receive({ [sale.id]: '100' });
  expect(result(await postEntry(early))).toEqual([422, 'over_paid']);
  const entry = await writeOff(sale, '600');
  expect(entry.number).toBe(`BDT-${today.slice(0, 4)}-000001`);
  expect(await ledger()).toEqual({ BANK: '400', BAD_DEBT: '600', SALES: '-1000' });
  expect(await open()).toEqual({});
  await checkReceivables();
  const { items: listed } = await ok<{ items: MoneyEntry[] }>(send('GET', `money-entries?q=${sale.number}`));
  expect(listed.map(({ saleNumber }) => saleNumber)).toEqual([sale.number, sale.number]);

  await ok(undoEntry(entry));
  await receive({ [sale.id]: '600' });
  expect(await ledger()).toEqual({ BANK: '1000', SALES: '-1000' });
  await checkReceivables();
});

test('a bad debt names an invoice and no account, and nothing else does', async () => {
  const sale = await lend('1000');
  const books = await ledger();
  const [account] = await query<{ id: string }>(`SELECT account_id AS id FROM account_roles WHERE role = 'CASH'`);
  for (const change of [{ saleId: null }, { toAccountId: account?.id }, { kind: 'capital', toAccountId: account?.id }]) {
    expect((await tryWriteOff(sale, '1', change)).statusCode).toBe(400);
  }
  expect(await ledger()).toEqual(books);
});

// --- Who may do what

test('cashiers find customers by name only, and do not take invoice payments', async () => {
  await addCustomer('Budiman', { active: false });
  await addCustomer('Citra', { phone: '0812' });
  await as('cashier', async () => {
    expect(await ok(send('GET', 'customers/choices?q=bud'))).toEqual({ items: [{ id: budi, code: 'C-1', name: 'Budi' }] });
    expect(await ok(send('GET', 'customers/choices?q=c-1'))).toMatchObject({ items: [{ name: 'Budi' }] });
    expect(await ok(send('GET', 'customers/choices?q=0812'))).toEqual({ items: [] });
    expect((await send('GET', 'customers/choices')).statusCode).toBe(400);
    expect((await send('GET', 'customers')).statusCode).toBe(403);
    expect((await send('GET', 'invoices')).statusCode).toBe(403);
    expect((await send('GET', 'customer-receipts')).statusCode).toBe(403);
    await query(`UPDATE items SET price = 1000`);
    const sale = await lend('1000');
    expect((await tryReceive({ [sale.id]: '1' })).statusCode).toBe(403);
  });
  await as('accountant', async () => {
    const [number] = Object.keys(await open());
    expect(number).toBeTruthy();
    expect((await send('GET', 'customers/choices?q=bud')).statusCode).toBe(403);
  });
});

test('another company cannot see or use the invoice, the customer or the receipt', async () => {
  const sale = await lend('1000');
  const receipt = await receive({ [sale.id]: '100' });
  const theirs = budi;
  await newCompany();
  expect(await ok(send('GET', 'invoices'))).toEqual({ items: [], nextCursor: null });
  expect(await ok(send('GET', 'customer-receipts'))).toEqual({ items: [], nextCursor: null });
  expect((await undo(receipt)).statusCode).toBe(404);
  expect(result(await tryReceive({ [sale.id]: '1' }))).toEqual([422, 'invalid_reference']);
  expect(result(await tryReceive({ [sale.id]: '1' }, { customerId: theirs }))).toEqual([422, 'invalid_reference']);
  expect(result(await tryWriteOff(sale, '1'))).toEqual([422, 'invalid_reference']);
  expect(result(await trySale([[await addItem(), '1', '5']], [], '5', theirs))).toEqual([422, 'invalid_reference']);
});

// --- Everything together

test('paying, returning, voiding, writing off and closing at once keep the books right', async () => {
  const kopi = await addItem();
  for (let round = 0; round < 5; round += 1) {
    const [a, b] = [
      await sell([[kopi, '4', '1000']], [], '4000'),
      await sell([[kopi, '4', '1000']], [[cash, '1000']], '3000'),
    ];
    const back = [await draftReturn(a, '2'), await draftReturn(b, '4')];
    const lost = await ok<MoneyEntry>(tryWriteOff(b, '2000'));
    const early = await receive({ [a.id]: '1000' }, intoDrawer());
    const sent = await Promise.all([
      ...back.map(approve),
      voidSale(a),
      voidSale(b),
      postEntry(lost),
      tryReceive({ [b.id]: '2000', [a.id]: '1500' }, intoDrawer()),
      tryReceive({ [a.id]: '1500', [b.id]: '1500' }, intoDrawer()),
      undo(early, { shiftId: shift }),
      send('POST', 'shifts', { registerId: till, methodId: cash, openingCash: '0' }),
    ]);
    for (const { statusCode, body } of sent) expect([200, 201, 409, 422], body).toContain(statusCode);
    await checkReceivables();
    const found = Object.values(await open(''));
    expect(found.every((amount) => !amount.startsWith('-'))).toBe(true);
  }
  const { CASH = '0' } = await ledger();
  const closed = await ok<Shift>(send('POST', `shifts/${shift}/close`, { countedCash: CASH, version: 1 }));
  expect(plain(closed.expectedCash ?? undefined)).toBe(CASH);
}, 30_000);

test('random trading on credit: receivables match the invoices, and the drawer matches the books', async () => {
  const step = fc.record({
    act: fc.constantFrom('sell', 'sell', 'receive', 'receive', 'return', 'writeOff', 'void', 'undoReceipt', 'undoReturn', 'undoEntry'),
    pick: fc.nat(20),
    qty: fc.integer({ min: 1, max: 4 }),
    price: fc.integer({ min: 1, max: 9999 }),
    share: fc.constantFrom(0, 30, 100),
    inCash: fc.boolean(),
    step: fc.constantFrom(0, 100),
  });
  await fc.assert(
    fc.property(fc.array(step, { minLength: 4, maxLength: 16 }), async (steps) => {
      await newCompany();
      const kopi = await addItem(plus10);
      const [sold, receipts, returns, entries]: [Sale[], CustomerReceipt[], SalesReturn[], MoneyEntry[]] = [[], [], [], []];
      const chosen = <T>(from: T[], pick: number) => from[pick % from.length];
      await setDay(1);
      const first = today;
      for (const [index, { act, pick, qty, price, share, inCash, step: rounding }] of steps.entries()) {
        if (index === Math.floor(steps.length / 2)) await setDay(2);
        const sale = chosen(sold, pick);
        const drawer = inCash ? intoDrawer() : {};
        let sent: Awaited<ReturnType<typeof send>> | undefined;
        if (act === 'sell') {
          await query(`UPDATE tenants SET cash_rounding_step = ${rounding} WHERE id = '${auth.tenantId}'`);
          const due = qty * price + Math.round((qty * price) / 10);
          const now = Math.floor((due * share) / 100);
          const credit = due - now;
          const paid = inCash && rounding ? Math.round(now / rounding) * rounding : now;
          sent = await trySale([[kopi, String(qty), String(price)]], now ? [[inCash ? cash : bank, String(paid)]] : [], String(credit));
          expect(sent.statusCode, sent.body).toBe(201);
          sold.push(sent.json<Sale>());
        } else if (act === 'receive' && sale) {
          const left = Number(await openOf(sale) ?? 0);
          sent = await tryReceive({ [sale.id]: String(Math.max(1, Math.ceil((left * (share || 60)) / 100))) }, drawer);
          if (sent.statusCode === 201) receipts.push(sent.json<CustomerReceipt>());
        } else if (act === 'return' && sale) {
          const ids = await query<{ id: string }>(`SELECT id FROM sale_lines WHERE parent_id = '${sale.id}'`);
          const draft = await send('POST', 'sales-returns', {
            saleId: sale.id, shiftId: shift, lines: [{ saleLineId: ids[0]?.id, qty: '1', restock: true }],
          });
          if (draft.statusCode === 201) {
            sent = await approve(draft.json<SalesReturn>());
            if (sent.statusCode === 200) returns.push(sent.json<SalesReturn>());
          }
        } else if (act === 'writeOff' && sale) {
          const draft = await tryWriteOff(sale, '100');
          if (draft.statusCode === 201) entries.push(await ok<MoneyEntry>(postEntry(draft.json<MoneyEntry>())));
        } else if (act === 'void' && sale) sent = await voidSale(sale);
        else if (act === 'undoReceipt') {
          const receipt = chosen(receipts, pick);
          if (receipt) sent = await undo(receipt, { shiftId: receipt.shiftId });
        } else if (act === 'undoReturn') {
          const back = chosen(returns, pick);
          if (back) sent = await undoReturn(back);
        } else if (act === 'undoEntry') {
          const entry = chosen(entries, pick);
          if (entry) sent = await undoEntry(entry);
        }
        if (sent) expect([200, 201, 422], sent.body).toContain(sent.statusCode);
      }
      await checkReceivables();
      expect(Object.values(await open('')).every((amount) => !amount.startsWith('-'))).toBe(true);
      await checkReports(get, [first, today]);
      await checkBooks(database.db, auth.tenantId);
      const { CASH = '0' } = await ledger();
      const closed = await send('POST', `shifts/${shift}/close`, { countedCash: CASH.replace('-', ''), version: 1 });
      expect(plain(closed.json<Shift>().expectedCash ?? undefined)).toBe(CASH);
    }),
    { numRuns: 40 },
  );
}, 60_000);
