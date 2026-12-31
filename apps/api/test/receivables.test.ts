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
import { createApp } from './helpers.ts';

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
    await createAccountingSetup(tx, auth);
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
      for (const { act, pick, qty, price, share, inCash, step: rounding } of steps) {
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
      const { CASH = '0' } = await ledger();
      const closed = await send('POST', `shifts/${shift}/close`, { countedCash: CASH.replace('-', ''), version: 1 });
      expect(plain(closed.json<Shift>().expectedCash ?? undefined)).toBe(CASH);
    }),
    { numRuns: 40 },
  );
}, 60_000);
