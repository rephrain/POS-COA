import { randomUUID } from 'node:crypto';
import {
  cashShifts, customers, items, paymentMethods, registers, suppliers, taxCodes, warehouses, withTenant,
} from '@pos/db';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import {
  Decimal, type Account, type BalanceSheet, type Invoice, type MoneyEntry, type NextSettlement, type OpeningDebt,
  type Payable, type Period, type ProfitAndLoss, type Role, type TaxSettlement, type Unbilled, type YearClose,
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
let today: string;
/** The year before this one, which can be closed. */
let year: number;
let chart: Map<string, string>;
let shop: string;
let shift: string;
let cash: string;
let bank: string;
let card: string;
let ppn: string;
let none: string;
let jaya: string;
let budi: string;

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

const inTenant = <T>(work: Parameters<typeof withTenant<T>>[2]) => withTenant(database.db, auth.tenantId, work);
const query = async <T extends Record<string, unknown>>(statement: string) =>
  (await inTenant((tx) => tx.execute<T>(sql.raw(statement)))).rows;
const send = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, body?: object, key: string = randomUUID()) =>
  app.inject({ method, url: `/api/v1/${path}`, headers: { 'idempotency-key': key }, ...(body && { body }) });
const get = (path: string) => send('GET', path);
async function ok<T>(sent: ReturnType<typeof send>): Promise<T> {
  const response = await sent;
  expect([200, 201], response.body).toContain(response.statusCode);
  return response.json<T>();
}
const result = async (sent: ReturnType<typeof send>) => {
  const response = await sent;
  return [response.statusCode, response.json<{ code?: string }>().code];
};

async function newCompany(): Promise<void> {
  auth = { ...(await createTenant(database.db)), role: 'owner' };
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  [shop, shift, cash, bank, card, ppn, none, jaya, budi] = [
    randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(),
  ];
  const [zone] = await query<{ d: string }>(
    `SELECT (now() AT TIME ZONE timezone)::date::text AS d FROM tenants WHERE id = '${auth.tenantId}'`,
  );
  today = zone?.d ?? '';
  year = Number(today.slice(0, 4)) - 1;
  const till = randomUUID();
  await inTenant(async (tx) => {
    await createAccountingSetup(tx, auth, 'en');
    // Months, as in the app, of the last three years and this one.
    await tx.execute(sql`
      INSERT INTO periods (tenant_id, created_by, starts_on, ends_on)
      SELECT ${auth.tenantId}, ${auth.userId}, m::date, (m + interval '1 month - 1 day')::date
      FROM generate_series(make_date(${year - 2}, 1, 1), make_date(${year + 1}, 12, 1), interval '1 month') m`);
    await tx.insert(taxCodes).values([
      { ...owned, id: ppn, name: 'PPN', rate: '12', inclusive: false, baseNumerator: 11, baseDenominator: 12 },
      { ...owned, id: none, name: 'none', rate: '0', inclusive: false },
    ]);
    await tx.insert(warehouses).values({ ...owned, id: shop, name: 'Toko' });
    await tx.insert(registers).values({ ...owned, id: till, name: 'Kasir 1', warehouseId: shop });
    await tx.insert(suppliers).values({ ...owned, id: jaya, name: 'PT Jaya', code: 'S-1' });
    await tx.insert(customers).values({ ...owned, id: budi, name: 'Budi', code: 'C-1' });
  });
  const { items: accounts } = await ok<{ items: Account[] }>(get('accounts'));
  chart = new Map(accounts.flatMap(({ id, code, role }) => [[code, id], [role ?? code, id]]));
  await inTenant(async (tx) => {
    await tx.insert(paymentMethods).values([
      { ...owned, id: cash, name: 'Laci', kind: 'cash', accountId: account('CASH') },
      { ...owned, id: bank, name: 'Transfer', kind: 'bank', accountId: account('BANK') },
      { ...owned, id: card, name: 'QR', kind: 'clearing', accountId: account('CLEARING') },
    ]);
    await tx.insert(cashShifts).values({
      ...owned, id: shift, registerId: till, userId: auth.userId, methodId: cash, openingCash: '0',
    });
  });
  await query(`UPDATE tenants SET tax_registered_from = '2000-01-01' WHERE id = '${auth.tenantId}'`);
}
beforeEach(newCompany);

/** By code or role. */
const account = (key: string) => chart.get(key) ?? '';
const as = async <T>(role: Role, work: () => Promise<T>): Promise<T> => {
  const before = auth;
  auth = { ...auth, role };
  try {
    return await work();
  } finally {
    auth = before;
  }
};
const plain = (amount: string) => new Decimal(amount).toFixed();
/** Balances by role, positive for debit. */
const ledger = async () => {
  const rows = await query<{ role: string; balance: string }>(`
    SELECT r.role, trim_scale(sum(l.debit - l.credit))::text AS balance
    FROM journal_lines l JOIN account_roles r ON r.account_id = l.account_id
    GROUP BY r.role HAVING sum(l.debit - l.credit) <> 0`);
  return Object.fromEntries(rows.map(({ role, balance }) => [role, balance]));
};

async function setGoLive(date: string) {
  const { version } = await ok<{ version: number }>(get('go-live'));
  return send('PUT', 'go-live', { date, version });
}
async function addItem(kind: 'stock' | 'service', price: string, taxCodeId = ppn): Promise<string> {
  const id = randomUUID();
  const item = { id, kind, name: 'Kopi', sku: id, price, taxCodeId };
  await inTenant((tx) => tx.insert(items).values({ ...item, tenantId: auth.tenantId, createdBy: auth.userId }));
  return id;
}
/** Drafts and posts. */
async function enter<T>(path: string, body: object): Promise<T> {
  const draft = await ok<{ id: string; version: number }>(send('POST', path, body));
  return ok<T>(send('POST', `${path}/${draft.id}/post`, { version: draft.version }));
}
const money = (kind: string, amount: string, from: string | null, to: string | null, change: object = {}) =>
  enter<MoneyEntry>('money-entries', {
    kind, docDate: today, amount, fromAccountId: from && account(from), toAccountId: to && account(to), note: null, ...change,
  });
type Move = [debit: string, credit: string, amount: string];
const journal = (date: string, ...moves: Move[]) =>
  ok(send('POST', 'journals', {
    date, memo: null,
    lines: moves.flatMap(([debit, credit, amount]) => [
      { accountId: account(debit), debit: amount, credit: '0' }, { accountId: account(credit), debit: '0', credit: amount },
    ]),
  }));
/** A service from a supplier, whose price is before tax. */
const buy = async (date: string, price: string) =>
  enter<{ id: string }>('supplier-bills', {
    supplierId: jaya, supplierRef: null, docDate: date, dueDate: null, taxCreditable: true, note: null,
    lines: [{ itemId: await addItem('service', '0'), qty: '1', price, taxCodeId: ppn }],
  });
/** Puts output tax on the books of an earlier day, which a sale through the app cannot do. */
const owe = (date: string, tax: string) =>
  inTenant(async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`
      INSERT INTO journal_entries (tenant_id, created_by, entry_date, period_id, source_type, source_id, rule_version)
      SELECT ${auth.tenantId}, ${auth.userId}, ${date}, id, 'sale', uuidv7(), 1 FROM periods
      WHERE ${date} BETWEEN starts_on AND ends_on RETURNING id`);
    for (const [index, role] of (tax.startsWith('-') ? ['TAX_OUT', 'CASH'] : ['CASH', 'TAX_OUT']).entries()) {
      await tx.execute(sql`
        INSERT INTO journal_lines (tenant_id, created_by, entry_id, line_no, account_id, debit, credit)
        VALUES (${auth.tenantId}, ${auth.userId}, ${rows[0]?.id}, ${index + 1}, ${account(role)},
          ${index ? '0' : tax.replace('-', '')}, ${index ? tax.replace('-', '') : '0'})`);
    }
  });

const next = (to: string) => ok<NextSettlement>(get(`tax-settlements/next?to=${to}`));
/** Claims all input tax, unless given. */
async function trySettle(to: string, input?: string, key?: string) {
  const found = await next(to);
  return send('POST', 'tax-settlements', { to, output: found.output, input: input ?? plain(found.input) }, key);
}
const settle = (...args: Parameters<typeof trySettle>) => ok<TaxSettlement>(trySettle(...args));
const undoTax = ({ id }: TaxSettlement) => send('POST', `tax-settlements/${id}/reverse`);
const taxPayment = ({ id }: TaxSettlement, amount: string, docDate = today) => ({
  kind: 'tax_payment', docDate, amount, fromAccountId: account('BANK'), toAccountId: null, taxSettlementId: id, note: null,
});
const payTax = (tax: TaxSettlement, amount: string) => enter<MoneyEntry>('money-entries', taxPayment(tax, amount));
const undoMoney = ({ id }: MoneyEntry) => ok(send('POST', `money-entries/${id}/reverse`, {}));
const shown = ({ fromDate, toDate, output, input, due, paid }: TaxSettlement) =>
  [fromDate, toDate, ...[output, input, due, paid].map(plain)];

// --- Tax

test('the accountant’s month, through the real documents', async () => {
  // Two days: the tax of the first is settled on the second.
  const setDay = async (zone: string) => {
    await query(`UPDATE tenants SET timezone = '${zone}' WHERE id = '${auth.tenantId}'`);
    today = (await query<{ d: string }>(`SELECT (now() AT TIME ZONE '${zone}')::date::text AS d`))[0]?.d ?? '';
  };
  await setDay('Etc/GMT+12');
  const first = today;
  await ok(setGoLive(first));
  const kopi = await addItem('stock', '1000');
  await enter('opening-stock', { warehouseId: shop, note: null, lines: [{ itemId: kopi, qty: '500', unitCost: '1000' }] });
  await money('opening_balance', '200000', null, 'CASH');
  await money('opening_balance', '1000000', null, 'BANK');
  await ok(send('POST', 'opening-tax', { output: '0', input: '22000', due: '0' }));

  await enter('goods-receipts', {
    poId: null, supplierId: jaya, warehouseId: shop, note: null, lines: [{ itemId: kopi, qty: '1000', cost: '1000' }],
  });
  const { items: [line] } = await ok<{ items: Unbilled[] }>(get(`supplier-bills/unbilled?supplierId=${jaya}`));
  const bill = await enter<{ id: string }>('supplier-bills', {
    supplierId: jaya, supplierRef: null, docDate: today, dueDate: null, taxCreditable: true, note: null,
    lines: [{ receiptLineId: line?.receiptLineId, qty: '1000', price: '1000', taxCodeId: ppn }],
  });
  await enter('supplier-payments', {
    supplierId: jaya, docDate: today, methodId: bank, amount: '600000', note: null, allocations: [{ billId: bill.id, amount: '600000' }],
  });
  // 900 units for 1,500,000 before tax, and 300 for 500,000.
  await ok(send('POST', 'sales', {
    shiftId: shift, payments: [{ methodId: cash, amount: '1665000' }],
    lines: [{ itemId: kopi, qty: '600', price: '1500', discount: '0' }, { itemId: kopi, qty: '300', price: '2000', discount: '0' }],
  }));
  await ok(send('POST', 'sales', {
    shiftId: shift, payments: [{ methodId: card, amount: '555000' }],
    lines: [{ itemId: kopi, qty: '200', price: '1500', discount: '0' }, { itemId: kopi, qty: '100', price: '2000', discount: '0' }],
  }));
  const { items: [payout] } = await ok<{ items: { id: string }[] }>(get(`settlements/unsettled?methodId=${card}`));
  await ok(send('POST', 'settlements', {
    methodId: card, bankAccountId: account('BANK'), date: today, fee: '3885', note: null, paymentIds: [payout?.id],
  }));
  await money('expense', '222000', 'BANK', 'OPEX');
  await enter('stock-counts', { warehouseId: shop, note: null, lines: [{ itemId: kopi, countedQty: '310' }] });

  await setDay('Pacific/Kiritimati');
  const tax = await settle(first);
  expect(shown(tax)).toEqual([first, first, '220000', '132000', '88000', '0']);
  expect(tax.number).toBe(`TAX-${first.slice(0, 4)}-000001`);
  expect(await ledger()).toMatchObject({ TAX_DUE: '-88000' });
  await payTax(tax, '88000');
  // Typed from the worked example in posting-engine.test.ts.
  expect(await ledger()).toEqual({
    CASH: '1865000', BANK: '641115', INVENTORY: '310000', AP: '-510000', OPENING: '-1722000', SALES: '-2000000',
    COGS: '1200000', SHRINKAGE: '-10000', OPEX: '222000', FEES: '3885',
  });
  await checkReports(get, [first, today]);
  await checkBooks(database.db, auth.tenantId);
  const { rows } = await ok<{ rows: { cells: (string | null)[] }[] }>(get(`reports/cash-flow?from=${today}&to=${today}`));
  expect(rows.find(({ cells }) => cells[0] === 'Tax')?.cells[1]).toBe('-88000.0000');
});

test('each settlement starts where the last one ended, and takes in what was entered late', async () => {
  await owe(`${year}-01-10`, '100');
  await buy(`${year}-01-20`, '1000');
  await owe(`${year}-02-05`, '500');
  expect(await next(`${year}-01-31`)).toEqual({ from: `${year}-01-10`, to: `${year}-01-31`, output: '100.0000', input: '110.0000' });
  // More input than output: the rest carries forward.
  const january = await settle(`${year}-01-31`);
  expect(shown(january)).toEqual([`${year}-01-10`, `${year}-01-31`, '100', '110', '0', '0']);
  expect(january.docDate).toBe(`${year}-01-31`);
  expect(await result(trySettle(`${year}-01-31`).catch(() => get(`tax-settlements/next?to=${year}-01-31`)))).toEqual([422, 'invalid_date']);
  // A bill that comes late, dated in the settled month.
  await buy(`${year}-01-25`, '2000');
  expect(await next(`${year}-02-28`)).toEqual({ from: `${year}-02-01`, to: `${year}-02-28`, output: '500.0000', input: '230.0000' });
  // The tax return claims only a part.
  const february = await settle(`${year}-02-28`, '200');
  expect(shown(february).slice(2)).toEqual(['500', '200', '300', '0']);
  expect(await ledger()).toMatchObject({ TAX_IN: '30', TAX_DUE: '-300' });
  expect((await ledger()).TAX_OUT).toBeUndefined();

  expect(await result(undoTax(january))).toEqual([422, 'not_last']);
  await ok(undoTax(february));
  expect(await result(undoTax(february))).toEqual([422, 'not_reversible']);
  // As if it had never been there, so the same month can be settled again.
  expect(shown(await settle(`${year}-02-28`)).slice(2)).toEqual(['500', '230', '270', '0']);
});

test('returns can leave a balance on the other side, which a settlement must take along', async () => {
  await buy(`${year}-01-05`, '1000');
  await owe(`${year}-01-06`, '110');
  await settle(`${year}-01-31`);
  // A bill whose tax was claimed is undone in February.
  const [bill] = await query<{ id: string }>('SELECT id FROM supplier_bills');
  await ok(send('POST', `supplier-bills/${bill?.id ?? ''}/reverse`, { date: `${year}-02-10` }));
  await owe(`${year}-02-11`, '50');
  expect(await next(`${year}-02-28`)).toMatchObject({ output: '50.0000', input: '-110.0000' });
  expect(await result(trySettle(`${year}-02-28`, '0'))).toEqual([422, 'wrong_amount']);
  expect(shown(await settle(`${year}-02-28`)).slice(2)).toEqual(['50', '-110', '160', '0']);
  await owe(`${year}-03-10`, '-20');
  await buy(`${year}-03-11`, '1000');
  expect(shown(await settle(`${year}-03-31`)).slice(2)).toEqual(['-20', '110', '0', '0']);
  expect(await ledger()).toMatchObject({ TAX_IN: '130', TAX_DUE: '-160' });
});

test('a settlement is refused when it is early, claims too much, or no longer fits', async () => {
  await owe(`${year}-01-10`, '100');
  await buy(`${year}-01-20`, '1000');
  const to = `${year}-01-31`;
  expect(await result(get(`tax-settlements/next?to=${today}`))).toEqual([422, 'invalid_date']);
  expect(await result(trySettle(to, '110.01'))).toEqual([400, 'invalid_amount']);
  expect(await result(trySettle(to, '111'))).toEqual([422, 'wrong_amount']);
  expect(await result(trySettle(to, '-1'))).toEqual([422, 'wrong_amount']);
  await owe(`${year}-01-11`, '5');
  expect(await result(send('POST', 'tax-settlements', { to, output: '100', input: '0' }))).toEqual([409, 'changed']);
  const key = randomUUID();
  const body = { to, output: '105', input: '0' };
  const [one, two] = await Promise.all([1, 2].map(() => ok<TaxSettlement>(send('POST', 'tax-settlements', body, key))));
  expect(one?.id).toBe(two?.id);
  const january = (await ok<{ items: Period[] }>(get('periods?limit=100'))).items.find(({ startsOn }) => startsOn === `${year}-01-01`);
  await ok(send('PATCH', `periods/${january?.id ?? ''}`, { status: 'closed', version: january?.version }));
  expect(await result(undoTax(one as TaxSettlement))).toEqual([422, 'period_closed']);
});

test('settling at the same time counts everything once', async () => {
  await owe(`${year}-01-10`, '100');
  const statuses = await Promise.all(
    [1, 2, 3, 4].map((n) => send('POST', 'tax-settlements', { to: `${year}-0${n}-28`, output: '100', input: '0' }).then((r) => r.statusCode)),
  );
  expect(statuses.filter((status) => status === 201)).toHaveLength(1);
  // The others are told why, instead of failing on the database.
  expect(statuses.filter((status) => status === 409 || status === 422)).toHaveLength(3);
  expect(await ledger()).toEqual({ CASH: '100', TAX_DUE: '-100' });
});

test('settled tax is paid in parts, never too much, and a payment can be undone', async () => {
  await owe(`${year}-01-10`, '100');
  const tax = await settle(`${year}-01-31`);
  const draft = (amount: string, date?: string) => send('POST', 'money-entries', taxPayment(tax, amount, date));
  expect(await result(draft('101'))).toEqual([422, 'over_paid']);
  expect(await result(draft('1', `${year}-01-30`))).toEqual([422, 'invalid_date']);
  expect(await result(send('POST', 'money-entries', { ...taxPayment(tax, '1'), fromAccountId: account('CASH') }))).toEqual([422, 'invalid_account']);
  expect(await result(send('POST', 'money-entries', { ...taxPayment(tax, '1'), taxSettlementId: null }))).toEqual([400, 'validation']);
  const drafts = await Promise.all([1, 2, 3].map(() => ok<MoneyEntry>(draft('60'))));
  const posted = await Promise.all(drafts.map(({ id, version }) => send('POST', `money-entries/${id}/post`, { version })));
  expect(posted.map(({ statusCode }) => statusCode).sort()).toEqual([200, 422, 422]);
  await payTax(tax, '40');
  const list = async () => (await ok<{ items: TaxSettlement[] }>(get('tax-settlements'))).items;
  expect((await list())[0]?.paid).toBe('100.0000');
  expect(await ledger()).toEqual({ CASH: '100', BANK: '-100' });
  expect(await result(undoTax(tax))).toEqual([422, 'settled']);
  const { items: payments } = await ok<{ items: MoneyEntry[] }>(get(`money-entries?q=${tax.number ?? ''}`));
  expect(payments.filter(({ status }) => status === 'posted')).toHaveLength(2);
  expect(payments[0]).toMatchObject({ taxSettlementNumber: tax.number, kind: 'tax_payment' });
  for (const payment of payments.filter(({ status }) => status === 'posted')) await undoMoney(payment);
  expect((await list())[0]?.paid).toBe('0.0000');
  await ok(undoTax(tax));
  expect(await ledger()).toEqual({ CASH: '100', TAX_OUT: '-100' });
  expect(await result(draft('1'))).toEqual([422, 'invalid_reference']);
});

// --- Year-end

const closeYear = (which: number, key?: string) => send('POST', 'year-closes', { year: which }, key);
const undoClose = ({ id }: YearClose) => send('POST', `year-closes/${id}/reverse`, { reason: 'A late bill' });
const months = async () => (await ok<{ items: Period[] }>(get('periods?limit=100'))).items;
const profit = async (which: number) =>
  plain((await ok<ProfitAndLoss>(get(`reports/profit-and-loss?from=${which}-01-01&to=${which}-12-31`))).netProfit);
const sheet = (to: string) => ok<BalanceSheet>(get(`reports/balance-sheet?to=${to}`));

test('a closed year still shows its results, and its result moves to retained earnings', async () => {
  await ok(send('POST', 'accounts', { code: '3151', name: 'Prive', type: 'equity', parentId: account('3150') })).then((created) =>
    chart.set('3151', (created as Account).id),
  );
  await journal(`${year}-03-01`, ['1100', '4100', '1000'], ['6100', '1100', '300'], ['4200', '1100', '50'], ['3150', '1100', '70'], ['3151', '1100', '30']);
  await journal(`${year}-12-31`, ['1100', '4900', '20']);
  await journal(`${year + 1}-01-01`, ['1100', '4100', '7']);
  const report = await ok<ProfitAndLoss>(get(`reports/profit-and-loss?from=${year}-01-01&to=${year}-12-31`));
  const before = await sheet(`${year}-12-31`);
  // An account that is no longer used is emptied too.
  await query(`UPDATE accounts SET active = false WHERE code = '3151'`);
  const december = (await months()).find(({ startsOn }) => startsOn === `${year}-12-01`);
  await ok(send('PATCH', `periods/${december?.id ?? ''}`, { status: 'closed', version: december?.version }));

  const closed = await ok<YearClose>(closeYear(year));
  expect(closed).toMatchObject({ number: `YEC-${year}-000001`, year, netProfit: '670.0000', drawings: '100.0000', docDate: `${year}-12-31` });
  expect(await ok<ProfitAndLoss>(get(`reports/profit-and-loss?from=${year}-01-01&to=${year}-12-31`))).toEqual(report);
  const after = await sheet(`${year}-12-31`);
  expect(after.totalEquity).toBe(before.totalEquity);
  expect(after.equity.accounts.map(({ code, amount }) => [code, plain(amount)])).toEqual([['3200', '570']]);
  expect([after.currentYearEarnings, after.earlierEarnings].map(plain)).toEqual(['0', '0']);
  const later = await sheet(`${year + 1}-12-31`);
  expect([later.currentYearEarnings, later.earlierEarnings].map(plain)).toEqual(['7', '0']);
  await checkReports(get, [`${year}-12-31`]);
  await checkBooks(database.db, auth.tenantId);
  expect((await ok<{ items: YearClose[] }>(get('year-closes'))).items).toHaveLength(1);
});

test('nothing can be entered in a closed year, until the close is reversed for a reason', async () => {
  await journal(`${year}-06-01`, ['1100', '4100', '100']);
  const closed = await ok<YearClose>(closeYear(year));
  const isClosed = async (last: number) =>
    (await months()).every(({ status, startsOn }) => (status === 'closed') === (startsOn <= `${last}-12-31`));
  expect(await isClosed(year)).toBe(true);
  const entry = { date: `${year}-06-02`, memo: null, lines: [
    { accountId: account('1100'), debit: '1', credit: '0' }, { accountId: account('4100'), debit: '0', credit: '1' },
  ] };
  expect(await result(send('POST', 'journals', entry))).toEqual([422, 'period_closed']);
  const all = await months();
  const [june, oldest] = [all.find(({ startsOn }) => startsOn === `${year}-06-01`), all.at(-1)];
  const reopen = (month: Period | undefined) =>
    send('PATCH', `periods/${month?.id ?? ''}`, { status: 'open', version: month?.version, reason: 'Late bill' });
  expect(await result(reopen(june))).toEqual([422, 'year_closed']);
  // Nor in a year before it, and no month can be added there.
  expect(await result(reopen(oldest))).toEqual([422, 'year_closed']);
  expect(await result(send('POST', 'periods', { month: `${year - 3}-12` }))).toEqual([422, 'year_closed']);
  expect(await result(closeYear(year))).toEqual([422, 'year_closed']);
  expect(await result(send('POST', `year-closes/${closed.id}/reverse`, {}))).toEqual([400, 'validation']);

  const reversal = await ok<YearClose>(undoClose(closed));
  expect(reversal).toMatchObject({ note: `Reversal of ${closed.number ?? ''}: A late bill`, docDate: `${year}-12-31` });
  expect(await result(undoClose(closed))).toEqual([422, 'not_reversible']);
  expect(await isClosed(year)).toBe(true);
  expect((await ledger()).RETAINED).toBeUndefined();
  await ok(reopen(june));
  await ok(send('POST', 'journals', entry));
  expect(await ok<YearClose>(closeYear(year))).toMatchObject({ number: `YEC-${year}-000003`, netProfit: '101.0000' });
  expect(await profit(year)).toBe('101');
  expect((await ledger()).RETAINED).toBe('-101');
});

test('years are closed in order, once they are over, and undone in the other order', async () => {
  await journal(`${year - 1}-06-01`, ['1100', '4100', '100']);
  await journal(`${year}-06-01`, ['6100', '1100', '40']);
  expect(await result(closeYear(year + 1))).toEqual([422, 'invalid_date']);
  expect(await result(closeYear(year))).toEqual([422, 'earlier_year']);
  expect(await result(closeYear(year - 3))).toEqual([422, 'no_period']);
  const earlier = await ok<YearClose>(closeYear(year - 1));
  const key = randomUUID();
  const [last, same] = await Promise.all([1, 2].map(() => ok<YearClose>(closeYear(year, key))));
  expect(same).toEqual(last);
  expect(last).toMatchObject({ netProfit: '-40.0000' });
  expect([await profit(year - 1), await profit(year)]).toEqual(['100', '-40']);
  expect((await ledger()).RETAINED).toBe('-60');
  expect(await result(undoClose(earlier))).toEqual([422, 'not_last']);
  await ok(undoClose(last as YearClose));
  await ok(undoClose(earlier));
  expect((await ledger()).RETAINED).toBeUndefined();
});

test('a year without results can be closed too', async () => {
  expect(await ok<YearClose>(closeYear(year))).toMatchObject({ netProfit: '0.0000', drawings: '0.0000' });
  expect(await query('SELECT id FROM journal_entries')).toEqual([]);
});

test('an entry made while the year closes is in its result, or refused', async () => {
  for (let round = 0; round < 5; round += 1) {
    await newCompany();
    await journal(`${year}-06-01`, ['1100', '4100', '100']);
    const [closed, ...entries] = await Promise.all([
      closeYear(year),
      ...[1, 2, 3, 4].map((n) => send('POST', 'journals', { date: `${year}-0${n}-05`, memo: null, lines: [
        { accountId: account('1100'), debit: '1', credit: '0' }, { accountId: account('4100'), debit: '0', credit: '1' },
      ] })),
    ]);
    const made = entries.filter(({ statusCode }) => statusCode === 201).length;
    expect(closed.json()).toMatchObject({ netProfit: `${100 + made}.0000` });
    expect(entries.every(({ statusCode }) => [201, 422].includes(statusCode))).toBe(true);
    expect((await ledger()).SALES).toBeUndefined();
  }
});

// --- Openings

const invoice = (change: object = {}) =>
  send('POST', 'opening-invoices', { customerId: budi, amount: '900', dueDate: `${year}-05-01`, note: 'Faktur 12', ...change });
const openingBill = (change: object = {}) =>
  send('POST', 'opening-bills', { supplierId: jaya, supplierRef: 'J-7', amount: '700', dueDate: `${year}-07-01`, ...change });
const openInvoices = async () => (await ok<{ items: Invoice[] }>(get('invoices?open=true'))).items;
const receive = (saleId: string, amount: string) =>
  ok<{ id: string }>(send('POST', 'customer-receipts', {
    customerId: budi, methodId: bank, docDate: today, allocations: [{ saleId, amount }],
  }));

test('opening invoices and bills are collected and paid like any other, and are no sales or purchases', async () => {
  expect(await result(invoice())).toEqual([422, 'no_go_live']);
  const goLive = `${year}-06-15`;
  await ok(setGoLive(goLive));
  const owed = await ok<OpeningDebt>(invoice());
  const due = await ok<OpeningDebt>(openingBill());
  expect(owed).toMatchObject({ number: `OPI-${year}-000001`, docDate: goLive, dueDate: `${year}-05-01`, total: '900.0000', partnerName: 'Budi' });
  expect(due).toMatchObject({ number: `OPB-${year}-000001`, docDate: goLive, supplierRef: 'J-7', partnerName: 'PT Jaya' });
  expect(await ledger()).toEqual({ AR: '900', AP: '-700', OPENING: '-200' });
  expect(await result(setGoLive(`${year}-06-10`))).toEqual([422, 'opening_posted']);

  // Late already on the first day.
  const aging = async (name: string, to: string) =>
    (await ok<{ rows: { cells: string[] }[] }>(get(`reports/${name}-aging?to=${to}`))).rows[0]?.cells.slice(2, 6).map(plain);
  expect(await aging('receivables', goLive)).toEqual(['0', '0', '900', '0']);
  expect(await aging('payables', goLive)).toEqual(['700', '0', '0', '0']);

  expect((await openInvoices())[0]).toMatchObject({ number: owed.number, note: 'Faktur 12', openAmount: '900.0000' });
  const receipt = await receive(owed.id, '400');
  const payable = await ok<Payable>(get(`supplier-payments/open?supplierId=${jaya}`));
  expect(payable.bills[0]).toMatchObject({ id: due.id, supplierRef: 'J-7', openAmount: '700.0000' });
  const payment = await enter<{ id: string }>('supplier-payments', {
    supplierId: jaya, docDate: today, methodId: bank, amount: '700', note: null, allocations: [{ billId: due.id, amount: '700' }],
  });
  expect(await ledger()).toEqual({ AR: '500', BANK: '-300', OPENING: '-200' });
  await checkReports(get, [goLive, today]);
  await checkBooks(database.db, auth.tenantId);

  // They are not among the sales and bills, and cannot be undone or returned there.
  for (const path of ['sales', 'supplier-bills']) expect((await ok<{ items: object[] }>(get(path))).items).toEqual([]);
  expect((await get(`sales/${owed.id}`)).statusCode).toBe(404);
  expect((await send('POST', `sales/${owed.id}/void`)).statusCode).toBe(422);
  expect((await send('POST', `supplier-bills/${due.id}/reverse`, {})).statusCode).toBe(404);
  expect((await get(`sales-returns/returnable?saleId=${owed.id}`)).statusCode).toBeGreaterThanOrEqual(400);

  // Undone on the go-live day, once nothing depends on them.
  const undoInvoice = () => send('POST', `opening-invoices/${owed.id}/reverse`);
  const undoBill = () => send('POST', `opening-bills/${due.id}/reverse`);
  expect(await result(undoInvoice())).toEqual([422, 'collected']);
  expect(await result(undoBill())).toEqual([422, 'settled']);
  await ok(send('POST', `customer-receipts/${receipt.id}/reverse`, {}));
  await ok(send('POST', `supplier-payments/${payment.id}/reverse`, {}));
  expect(await ok(undoInvoice())).toMatchObject({ docDate: goLive, reversesId: owed.id });
  await ok(undoBill());
  expect(await result(undoInvoice())).toEqual([422, 'not_reversible']);
  expect(await ledger()).toEqual({});
  expect(await openInvoices()).toEqual([]);
  await checkReports(get, [goLive, today]);
  await checkBooks(database.db, auth.tenantId);
  // Openings that were undone do not hold the date, also not for a later one.
  for (const date of [`${year}-06-10`, `${year}-06-20`]) await ok(setGoLive(date));
  for (const path of ['opening-invoices', 'opening-bills']) expect((await ok<{ items: object[] }>(get(path))).items).toHaveLength(2);
});

test('an opening invoice counts for the credit limit, but is not stopped by it, and can be written off', async () => {
  await ok(setGoLive(today));
  await query(`UPDATE customers SET credit_limit = 1000`);
  const owed = await ok<OpeningDebt>(invoice({ amount: '1500' }));
  const service = await addItem('service', '100', none);
  const sale = { shiftId: shift, lines: [{ itemId: service, qty: '1', price: '100', discount: '0' }], payments: [], customerId: budi, credit: '100' };
  expect(await result(send('POST', 'sales', sale))).toEqual([422, 'credit_limit']);
  await enter('money-entries', {
    kind: 'bad_debt', docDate: today, amount: '1500', fromAccountId: null, toAccountId: null, saleId: owed.id, note: null,
  });
  expect(await ledger()).toEqual({ BAD_DEBT: '1500', OPENING: '-1500' });
  await ok(send('POST', 'sales', sale));
  const partners = await query<{ customer: string | null; supplier: string | null }>(`
    SELECT DISTINCT customer_id AS customer, supplier_id AS supplier FROM journal_lines l
    JOIN account_roles r ON r.account_id = l.account_id WHERE r.role IN ('AR', 'AP')`);
  expect(partners).toEqual([{ customer: budi, supplier: null }]);
});

test('opening tax is settled and paid with the rest', async () => {
  await ok(setGoLive(`${year}-02-01`));
  const opening = await ok<TaxSettlement>(send('POST', 'opening-tax', { output: '100', input: '30', due: '45' }));
  expect(opening).toMatchObject({ number: `OPT-${year}-000001`, isOpening: true, due: '45.0000' });
  expect(await ledger()).toEqual({ TAX_IN: '30', TAX_OUT: '-100', TAX_DUE: '-45', OPENING: '115' });
  expect(await result(send('POST', 'opening-tax', { output: '1', input: '0', due: '0' }))).toEqual([422, 'duplicate']);
  expect(await result(undoTax(opening))).toEqual([404, 'not_found']);
  const paid = await payTax(opening, '45');
  const undoOpening = () => send('POST', `opening-tax/${opening.id}/reverse`);
  expect(await result(undoOpening())).toEqual([422, 'settled']);
  const february = await settle(`${year}-02-28`);
  expect(shown(february)).toEqual([`${year}-02-01`, `${year}-02-28`, '100', '30', '70', '0']);
  expect((await ok<{ items: TaxSettlement[] }>(get('tax-settlements'))).items.map(({ number }) => number)).toEqual([february.number, opening.number]);
  await undoMoney(paid);
  expect(await result(undoOpening())).toEqual([422, 'not_last']);
  await ok(undoTax(february));
  await ok(undoOpening());
  expect(await ledger()).toEqual({});
  await ok(settle(`${year}-02-28`).then(() => get('tax-settlements')));
  expect(await result(send('POST', 'opening-tax', { output: '5', input: '0', due: '0' }))).toEqual([422, 'not_last']);
});

test('each opening document holds the go-live date, names its partner, and is undone at its own address', async () => {
  await ok(setGoLive(`${year}-02-01`));
  const creates = [
    ['opening-invoices', () => invoice()], ['opening-bills', () => openingBill()],
    ['opening-tax', () => send('POST', 'opening-tax', { output: '5', input: '0', due: '0' })],
  ] as const;
  for (const [path, create] of creates) {
    const { id } = await ok<{ id: string }>(create());
    expect(await result(setGoLive(`${year}-01-01`)), path).toEqual([422, 'opening_posted']);
    for (const [other] of creates) {
      if (other !== path) expect((await send('POST', `${other}/${id}/reverse`)).statusCode).toBe(404);
    }
    await ok(send('POST', `${path}/${id}/reverse`));
    await ok(setGoLive(`${year}-02-01`));
  }
  const partners = await query<{ role: string; customer: string | null; supplier: string | null }>(`
    SELECT DISTINCT r.role, customer_id AS customer, supplier_id AS supplier FROM journal_lines l
    JOIN account_roles r ON r.account_id = l.account_id WHERE r.role IN ('AR', 'AP') ORDER BY 1`);
  expect(partners).toEqual([{ role: 'AP', customer: null, supplier: jaya }, { role: 'AR', customer: budi, supplier: null }]);
  // An ordinary bill or settlement is not an opening one.
  const bill = await buy(`${year}-02-10`, '100');
  expect((await send('POST', `opening-bills/${bill.id}/reverse`)).statusCode).toBe(404);
  const tax = await settle(`${year}-02-28`);
  expect((await send('POST', `opening-tax/${tax.id}/reverse`)).statusCode).toBe(404);
});

test('openings need an amount, a partner of the company, and the go-live day to have come', async () => {
  await ok(setGoLive(`${year + 5}-01-01`));
  expect(await result(invoice())).toEqual([422, 'before_go_live']);
  await ok(setGoLive(today));
  expect(await result(invoice({ amount: '0' }))).toEqual([400, 'validation']);
  expect(await result(invoice({ amount: '1.50' }))).toEqual([400, 'invalid_amount']);
  expect(await result(invoice({ customerId: randomUUID() }))).toEqual([422, 'invalid_reference']);
  expect(await result(openingBill({ supplierId: randomUUID() }))).toEqual([422, 'invalid_reference']);
  expect(await result(send('POST', 'opening-tax', { output: '0', input: '0', due: '0' }))).toEqual([400, 'validation']);
  const key = randomUUID();
  const body = { customerId: budi, amount: '900', dueDate: today };
  await Promise.all([1, 2].map(() => ok(send('POST', 'opening-invoices', body, key))));
  expect(await openInvoices()).toHaveLength(1);
});

test('all of this is for owners and accountants, of their own company', async () => {
  await ok(setGoLive(`${year}-02-01`));
  const [owed, due] = [await ok<OpeningDebt>(invoice()), await ok<OpeningDebt>(openingBill())];
  const opening = await ok<TaxSettlement>(send('POST', 'opening-tax', { output: '100', input: '0', due: '0' }));
  const tax = await settle(`${year}-02-28`);
  const closed = await ok<YearClose>(closeYear(year));
  const calls = [
    ...['opening-invoices', 'opening-bills', 'tax-settlements', `tax-settlements/next?to=${year}-03-31`, 'year-closes'].map((path) => ['GET', path, undefined] as const),
    ...[`opening-invoices/${owed.id}`, `opening-bills/${due.id}`, `opening-tax/${opening.id}`, `tax-settlements/${tax.id}`, `year-closes/${closed.id}`]
      .map((path) => ['POST', `${path}/reverse`, { reason: 'x' }] as const),
    ['POST', 'opening-invoices', { customerId: budi, amount: '1', dueDate: today }] as const,
    ['POST', 'opening-bills', { supplierId: jaya, amount: '1', dueDate: today }] as const,
    ['POST', 'opening-tax', { output: '1', input: '0', due: '0' }] as const,
    ['POST', 'tax-settlements', { to: `${year}-03-31`, output: '0', input: '0' }] as const,
    ['POST', 'year-closes', { year }] as const,
  ];
  for (const role of ['manager', 'cashier'] as const) {
    await as(role, async () => {
      for (const [method, path, body] of calls) expect((await send(method, path, body)).statusCode, path).toBe(403);
    });
  }
  await as('accountant', async () => {
    for (const [method, path] of calls.slice(0, 5)) expect((await send(method, path)).statusCode, path).toBe(200);
  });
  await newCompany();
  for (const [, path] of calls.slice(0, 5)) expect((await get(path)).body).toMatch(/"items":\[\]|"output":"0.0000"/);
  for (const [, path, body] of calls.slice(5, 10)) expect((await send('POST', path, body)).statusCode, path).toBe(404);
  await ok(setGoLive(today));
  expect(await result(send('POST', 'opening-invoices', { customerId: owed.partnerId, amount: '1', dueDate: today }))).toEqual([422, 'invalid_reference']);
  expect(await result(send('POST', 'money-entries', taxPayment(tax, '1')))).toEqual([422, 'invalid_reference']);
});

test('random years: tax and results add up, whatever is settled, paid, closed and undone', async () => {
  const step = fc.record({
    kind: fc.constantFrom('owe', 'owe', 'buy', 'buy', 'settle', 'settle', 'settle', 'pay', 'pay', 'pay', 'unpay', 'unsettle', 'earn', 'spend', 'close', 'reopen'),
    month: fc.integer({ min: 1, max: 12 }),
    back: fc.integer({ min: 0, max: 1 }),
    amount: fc.integer({ min: 1, max: 5000 }),
    share: fc.constantFrom(0, 1, 2),
  });
  const everyKind = (['owe', 'buy', 'settle', 'pay', 'unpay', 'unsettle', 'earn', 'spend', 'close', 'reopen'] as const)
    .map((kind) => ({ kind, month: 3, back: 0, amount: 1000, share: 0 as const }));
  const done = new Set<string>();
  await fc.assert(
    fc.property(fc.array(step, { minLength: 12, maxLength: 25 }), async (steps) => {
      await newCompany();
      const earned = new Map<number, number>();
      for (const { kind, month, back, amount, share } of steps) {
        const which = year - back;
        const date = `${which}-${String(month).padStart(2, '0')}-15`;
        const open = (await months()).some(({ startsOn, status }) => startsOn === `${date.slice(0, 7)}-01` && status === 'open');
        const { items: taxes } = await ok<{ items: TaxSettlement[] }>(get('tax-settlements?limit=100'));
        const standing = taxes.filter(({ status, reversesId }) => status === 'posted' && !reversesId);
        const { items: closes } = await ok<{ items: YearClose[] }>(get('year-closes'));
        const lastClose = closes.find(({ status, reversesId }) => status === 'posted' && !reversesId);
        let happened = false;
        if (kind === 'owe' && open) { await owe(date, String(amount)); happened = true; }
        else if (kind === 'buy' && open) {
          await buy(date, String(amount));
          earned.set(which, (earned.get(which) ?? 0) - amount);
          happened = true;
        } else if ((kind === 'earn' || kind === 'spend') && open) {
          await journal(date, kind === 'earn' ? ['1100', '4900', String(amount)] : ['6500', '1100', String(amount)]);
          earned.set(which, (earned.get(which) ?? 0) + (kind === 'earn' ? amount : -amount));
          happened = true;
        } else if (kind === 'settle') {
          const response = await get(`tax-settlements/next?to=${date}`);
          if (response.statusCode === 200) {
            const found = response.json<NextSettlement>();
            const input = Decimal.max(found.input, 0).times(share).div(2).floor().toFixed();
            const sent = await send('POST', 'tax-settlements', { to: date, output: found.output, input });
            happened = sent.statusCode === 201;
            if (!happened) expect(sent.json()).toMatchObject({ code: 'period_closed' });
          }
        } else if (kind === 'pay') {
          const unpaid = standing.find(({ due, paid }) => new Decimal(due).gt(paid));
          if (unpaid) {
            await payTax(unpaid, share ? new Decimal(unpaid.due).minus(unpaid.paid).toFixed() : '1');
            happened = true;
          }
        } else if (kind === 'unpay') {
          const { items: entries } = await ok<{ items: MoneyEntry[] }>(get('money-entries?limit=100'));
          const payment = entries.find((entry) => entry.status === 'posted' && !entry.reversesId);
          if (payment) { await undoMoney(payment); happened = true; }
        } else if (kind === 'unsettle' && standing[0]) {
          const response = await undoTax(standing[0]);
          happened = response.statusCode === 201;
          if (!happened) expect(['settled', 'period_closed']).toContain(response.json<{ code: string }>().code);
        } else if (kind === 'close') {
          const response = await closeYear(which);
          happened = response.statusCode === 201;
          if (happened) expect(Number(response.json<YearClose>().netProfit)).toBe(earned.get(which) ?? 0);
          else expect(['year_closed', 'earlier_year']).toContain(response.json<{ code: string }>().code);
        } else if (kind === 'reopen' && lastClose) {
          await ok(undoClose(lastClose));
          for (const { id, version, startsOn } of (await months()).filter(({ status }) => status === 'closed')) {
            // The months of an earlier year stay closed while that year is.
            const response = await send('PATCH', `periods/${id}`, { status: 'open', version, reason: 'Test' });
            if (response.statusCode !== 200) expect(startsOn < `${lastClose.year}-01-01`).toBe(true);
          }
          happened = true;
        }
        if (happened) done.add(kind);
        // Tax due always equals the settlements less their payments.
        const { items: now } = await ok<{ items: TaxSettlement[] }>(get('tax-settlements?limit=100'));
        const due = now.filter((tax) => tax.status === 'posted' && !tax.reversesId).reduce((sum, tax) => sum.plus(tax.due).minus(tax.paid), new Decimal(0));
        expect(new Decimal((await ledger()).TAX_DUE ?? 0).negated().plus(0).toFixed()).toBe(due.toFixed());
        await checkBooks(database.db, auth.tenantId);
      }
      for (const which of [year - 1, year]) expect(Number(await profit(which))).toBe(earned.get(which) ?? 0);
      const { totalEquity } = await sheet(`${year}-12-31`);
      expect(Number(totalEquity)).toBe((earned.get(year) ?? 0) + (earned.get(year - 1) ?? 0));
    }),
    // One year with every kind first, because 30 random ones can miss a kind.
    { numRuns: 31, examples: [[everyKind]] },
  );
  for (const kind of ['owe', 'buy', 'settle', 'pay', 'unpay', 'unsettle', 'close', 'reopen']) expect(done, kind).toContain(kind);
}, 60_000);
