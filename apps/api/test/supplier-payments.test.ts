import { randomUUID } from 'node:crypto';
import { items, paymentMethods, periods, suppliers, taxCodes, warehouses, withTenant } from '@pos/db';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import {
  Decimal,
  type GoodsReceipt,
  type Payable,
  type PurchaseReturn,
  type SupplierBill,
  type SupplierPayment,
  type Unbilled,
  type ReportTable,
} from '@pos/shared';
import { sql } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Auth } from '../src/app.ts';
import { createAccountingSetup } from '../src/modules/accounting/template.ts';
import { moveStock } from '../src/modules/inventory/stock.ts';
import { checkBooks, checkReports, createApp } from './helpers.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof createApp>>;
let auth: Auth;
let noTax: string;
let ppn: string;
let shop: string;
let jaya: string;
let transfer: string;
let bank: string;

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
  [noTax, ppn, shop, jaya] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await inTenant(async (tx) => {
    await createAccountingSetup(tx, auth, 'en');
    await tx.insert(periods).values({ ...owned, startsOn: '2000-01-01', endsOn: '2099-12-31' });
    await tx.insert(taxCodes).values([
      { ...owned, id: noTax, name: 'x', rate: '0', inclusive: false },
      // For selling prices that contain it. On a bill, prices never do.
      { ...owned, id: ppn, name: 'PPN', rate: '12', inclusive: true, baseNumerator: 11, baseDenominator: 12 },
    ]);
    await tx.insert(warehouses).values({ ...owned, id: shop, name: 'Toko' });
    await tx
      .insert(suppliers)
      .values({ ...owned, id: jaya, name: 'PT Jaya', code: 'S-1', paymentTermsDays: 14 });
  });
  const [account] = await query<{ id: string }>(
    `SELECT account_id AS id FROM account_roles WHERE role = 'BANK'`,
  );
  [bank, transfer] = [account?.id ?? '', randomUUID()];
  await inTenant((tx) =>
    tx
      .insert(paymentMethods)
      .values({ ...owned, id: transfer, name: 'Transfer', kind: 'bank', accountId: bank }),
  );
}
beforeEach(newCompany);

async function addItem(name = 'Kopi', kind: 'stock' | 'service' = 'stock'): Promise<string> {
  const id = randomUUID();
  const item = { id, kind, name, sku: id, price: '0', taxCodeId: noTax };
  await inTenant((tx) =>
    tx.insert(items).values({ ...item, tenantId: auth.tenantId, createdBy: auth.userId }),
  );
  return id;
}
async function addSupplier(name: string): Promise<string> {
  const id = randomUUID();
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  await inTenant((tx) =>
    tx.insert(suppliers).values({ ...owned, id, name, code: `S-${id.slice(0, 8)}` }),
  );
  return id;
}

const send = (
  method: 'GET' | 'POST' | 'PATCH' | 'PUT',
  path: string,
  body?: object,
  key: string = randomUUID(),
) =>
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

const unbilled = async (supplierId = jaya) =>
  (await ok<{ items: Unbilled[] }>(send('GET', `supplier-bills/unbilled?supplierId=${supplierId}`)))
    .items;
type Lines = Record<string, [quantity: string, price: string]>;
/** Receives goods, and returns the ID of the receipt and of each of its lines, by item. */
async function receive(lines: Lines, supplierId = jaya) {
  const draft = await ok<GoodsReceipt>(
    send('POST', 'goods-receipts', {
      poId: null,
      supplierId,
      warehouseId: shop,
      note: null,
      lines: Object.entries(lines).map(([itemId, [qty, cost]]) => ({ itemId, qty, cost })),
    }),
  );
  const { id, number } = await ok<GoodsReceipt>(
    send('POST', `goods-receipts/${draft.id}/post`, { version: draft.version }),
  );
  const mine = (await unbilled(supplierId)).filter(({ receiptNumber }) => receiptNumber === number);
  const line = (itemId: string) => mine.find((l) => l.itemId === itemId)?.receiptLineId ?? '';
  return { id, line };
}
const sell = (itemId: string, quantity: string) =>
  inTenant((tx) =>
    moveStock(tx, auth, 'sale', [
      { sourceLineId: randomUUID(), itemId, warehouseId: shop, quantity: `-${quantity}` },
    ]),
  );

const today = async () =>
  (await query<{ d: string }>(`SELECT (now() AT TIME ZONE 'Asia/Jakarta')::date::text AS d`))[0]?.d ?? '';
const billBody = async (lines: Lines, change: object = {}) => ({
  supplierId: jaya,
  supplierRef: null,
  docDate: await today(),
  dueDate: null,
  taxCreditable: true,
  note: null,
  lines: Object.entries(lines).map(([receiptLineId, [qty, price]]) => ({
    receiptLineId,
    qty,
    price,
    taxCodeId: noTax,
  })),
  ...change,
});
const withTax = (lines: Lines) =>
  Object.entries(lines).map(([receiptLineId, [qty, price]]) => ({
    receiptLineId,
    qty,
    price,
    taxCodeId: ppn,
  }));
const draftBill = async (lines: Lines, change?: object) =>
  ok<SupplierBill>(send('POST', 'supplier-bills', await billBody(lines, change)));
const postBill = ({ id, version }: SupplierBill, key?: string) =>
  send('POST', `supplier-bills/${id}/post`, { version }, key);
const reverseBill = ({ id }: SupplierBill, body: object = {}) =>
  send('POST', `supplier-bills/${id}/reverse`, body);
const bill = async (lines: Lines, change?: object) =>
  ok<SupplierBill>(postBill(await draftBill(lines, change)));

/** Balances by role, positive for debit. The sales in these tests post no journal. */
const ledger = async () => {
  const rows = await query<{ role: string; balance: string }>(`
    SELECT r.role, trim_scale(sum(l.debit - l.credit))::text AS balance
    FROM journal_lines l JOIN account_roles r ON r.account_id = l.account_id
    GROUP BY r.role HAVING sum(l.debit - l.credit) <> 0`);
  return Object.fromEntries(rows.map(({ role, balance }) => [role, balance]));
};
const stock = async () =>
  (
    await query<{ s: string }>(
      `SELECT trim_scale(sum(quantity)) || ' @ ' || trim_scale(sum(total_value)) AS s FROM stock_balances`,
    )
  )[0]?.s;
const register = (from: string | null) =>
  query(`UPDATE tenants SET tax_registered_from = ${from ? `'${from}'` : 'NULL'}`);


const open = (supplierId = jaya) =>
  ok<Payable>(send('GET', `supplier-payments/open?supplierId=${supplierId}`));
const paymentBody = async (bills: Record<string, string>, change: object = {}) => ({
  supplierId: jaya,
  docDate: await today(),
  methodId: transfer,
  amount: Decimal.sum(0, ...Object.values(bills)).toFixed(),
  note: null,
  allocations: Object.entries(bills).map(([billId, amount]) => ({ billId, amount })),
  ...change,
});
const draftPayment = async (bills: Record<string, string>, change?: object) =>
  ok<SupplierPayment>(send('POST', 'supplier-payments', await paymentBody(bills, change)));
const postPayment = ({ id, version }: SupplierPayment, key?: string) =>
  send('POST', `supplier-payments/${id}/post`, { version }, key);
const pay = async (bills: Record<string, string>, change?: object) =>
  ok<SupplierPayment>(postPayment(await draftPayment(bills, change)));
/** Pays with supplier credit only. */
const useCredit = (bills: Record<string, string>) => pay(bills, { methodId: null, amount: '0' });

/** Without a price, the supplier credits what was billed. */
type Back = Record<string, [quantity: string, creditPrice?: string]>;
const returnBody = (billId: string | null, lines: Back, change: object = {}) => ({
  supplierId: jaya,
  billId,
  note: null,
  lines: Object.entries(lines).map(([receiptLineId, [qty, creditPrice]]) => ({
    receiptLineId,
    qty,
    creditPrice: creditPrice ?? null,
  })),
  ...change,
});
const draftReturn = (billId: string | null, lines: Back) =>
  ok<PurchaseReturn>(send('POST', 'purchase-returns', returnBody(billId, lines)));
const postReturn = ({ id, version }: PurchaseReturn, key?: string) =>
  send('POST', `purchase-returns/${id}/post`, { version }, key);
const sendBack = async (billId: string | null, lines: Back) =>
  ok<PurchaseReturn>(postReturn(await draftReturn(billId, lines)));
const undo = (path: string, { id }: { id: string }) => send('POST', `${path}/${id}/reverse`, {});

const refund = async (amount: string) => {
  const draft = await ok<{ id: string; version: number }>(
    send('POST', 'money-entries', {
      kind: 'supplier_refund',
      docDate: await today(),
      amount,
      fromAccountId: null,
      toAccountId: bank,
      supplierId: jaya,
      note: null,
    }),
  );
  return ok<{ id: string; number: string }>(
    send('POST', `money-entries/${draft.id}/post`, { version: draft.version }),
  );
};

/** Receives and bills goods at one price. */
async function billed(itemId: string, qty: string, price: string, change?: object) {
  const receipt = await receive({ [itemId]: [qty, price] });
  const line = receipt.line(itemId);
  return { receipt, line, bill: await bill({ [line]: [qty, price] }, change) };
}

// --- Payments

test('a bill is paid in parts, and never more than it is worth', async () => {
  const { bill: first } = await billed(await addItem(), '10', '10000', { supplierRef: 'INV-7' });
  expect(first.openAmount).toBe('100000.0000');
  const part = await pay({ [first.id]: '40000' });
  expect(part).toMatchObject({
    number: `PAY-${(await today()).slice(0, 4)}-000001`,
    supplierName: 'PT Jaya',
    amount: '40000.0000',
    allocations: [{ billNumber: first.number, supplierRef: 'INV-7', amount: '40000.0000' }],
  });
  expect(await ledger()).toEqual({ INVENTORY: '100000', BANK: '-40000', AP: '-60000' });
  expect(await open()).toMatchObject({ credit: '0.0000', bills: [{ id: first.id, openAmount: '60000.0000' }] });
  // The payable of this supplier went down, not one of nobody.
  const owed = await query(`SELECT count(*)::int AS n FROM journal_lines l JOIN account_roles r
    ON r.account_id = l.account_id WHERE r.role = 'AP' AND l.supplier_id IS DISTINCT FROM '${jaya}'`);
  expect(owed).toEqual([{ n: 0 }]);

  const tooMuch = await send('POST', 'supplier-payments', await paymentBody({ [first.id]: '60001' }));
  expect(result(tooMuch)).toEqual([422, 'over_paid']);
  // Each fits alone, but only one of them together.
  const drafts = [await draftPayment({ [first.id]: '40000' }), await draftPayment({ [first.id]: '50000' })];
  const codes = (await Promise.all(drafts.map((draft) => postPayment(draft)))).map(result);
  expect(codes.sort()).toEqual([[200, undefined], [422, 'over_paid']]);
});

test('one payment settles several bills, and reversing it opens them again', async () => {
  const kopi = await addItem();
  const [a, b] = [await billed(kopi, '1', '1000'), await billed(kopi, '2', '1000')];
  const draft = await draftPayment({ [a.bill.id]: '1000', [b.bill.id]: '500' });
  const body = { ...(await paymentBody({ [a.bill.id]: '1000', [b.bill.id]: '2000' })), version: 1 };
  const edited = await ok<SupplierPayment>(send('PATCH', `supplier-payments/${draft.id}`, body));
  const both = await Promise.all([postPayment(edited, 'same'), postPayment(edited, 'same')]);
  expect(both.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
  expect(await ledger()).toEqual({ INVENTORY: '3000', BANK: '-3000' });
  expect((await open()).bills).toEqual([]);

  // A paid bill is reversed only after its payment.
  expect(result(await reverseBill(a.bill))).toEqual([422, 'settled']);
  expect(await ok(undo('supplier-payments', edited))).toMatchObject({ reversesId: edited.id, allocations: [] });
  expect(result(await undo('supplier-payments', edited))).toEqual([422, 'not_reversible']);
  expect((await open()).bills.map(({ openAmount }) => openAmount)).toEqual(['1000.0000', '2000.0000']);
  expect((await reverseBill(a.bill)).statusCode).toBe(201);
  expect(await ledger()).toEqual({ INVENTORY: '3000', GRNI: '-1000', AP: '-2000' });
});

test('invalid payments are refused', async () => {
  const { bill: mine } = await billed(await addItem(), '10', '100');
  const refused = async (bills: Record<string, string>, change?: object) =>
    result(await send('POST', 'supplier-payments', await paymentBody(bills, change)));
  expect(await refused({})).toEqual([400, 'validation']);
  expect(await refused({ [mine.id]: '1.5' })).toEqual([400, 'invalid_amount']);
  expect(await refused({ [randomUUID()]: '1' })).toEqual([422, 'invalid_reference']);
  expect(await refused({ [mine.id]: '1' }, { supplierId: await addSupplier('CV Lain') })).toEqual([422, 'invalid_reference']);
  expect(await refused({ [mine.id]: '1' }, { docDate: '2020-01-01' })).toEqual([422, 'invalid_date']);
  // Money without a method, or a method without money.
  expect(await refused({ [mine.id]: '1' }, { methodId: null })).toEqual([400, 'invalid_method']);
  expect(await refused({ [mine.id]: '1' }, { amount: '0' })).toEqual([400, 'invalid_method']);
  // An advance: more money than bills.
  expect(await refused({ [mine.id]: '1' }, { amount: '2' })).toEqual([422, 'not_allocated']);
  // Less money than bills needs credit.
  expect(await refused({ [mine.id]: '2' }, { amount: '1' })).toEqual([422, 'no_credit']);
  const [clearing] = await query<{ id: string }>(`SELECT account_id AS id FROM account_roles WHERE role = 'CLEARING'`);
  const card = randomUUID();
  await inTenant((tx) =>
    tx.insert(paymentMethods).values({
      tenantId: auth.tenantId,
      createdBy: auth.userId,
      id: card,
      name: 'Card',
      kind: 'clearing',
      accountId: clearing?.id ?? '',
    }),
  );
  expect(await refused({ [mine.id]: '1' }, { methodId: card })).toEqual([422, 'invalid_account']);
});

// --- Returns

test('step 10 of the golden scenario: goods leave at average cost, credited at the billed price', async () => {
  const kopi = await addItem();
  const first = await billed(kopi, '2', '10000');
  await billed(kopi, '4', '13000');
  expect(await stock()).toBe('6 @ 72000');
  const before = await ledger();
  const returned = await sendBack(first.bill.id, { [first.line]: ['2'] });
  expect(returned).toMatchObject({
    number: `RTS-${(await today()).slice(0, 4)}-000001`,
    billNumber: first.bill.number,
    total: '20000.0000',
    lines: [{ creditPrice: '10000.0000' }],
  });
  expect(await stock()).toBe('4 @ 48000');
  expect(before).toEqual({ INVENTORY: '72000', AP: '-72000' });
  expect(await ledger()).toEqual({ INVENTORY: '48000', PPV: '4000', AP: '-52000' });
  // The first bill is settled by it, so only the other is open.
  expect(await open()).toMatchObject({ credit: '0.0000', bills: [{ openAmount: '52000.0000' }] });
});

test('a return of paid goods leaves a credit, for another bill or a refund', async () => {
  const kopi = await addItem();
  const first = await billed(kopi, '10', '1000');
  await pay({ [first.bill.id]: '7000' });
  // 3,000 was still open, so 2,000 of the 5,000 is credit.
  const back = await sendBack(first.bill.id, { [first.line]: ['5'] });
  expect(await open()).toEqual({ credit: '2000.0000', bills: [] });
  expect((await ledger()).AP).toBe('2000');

  const second = await billed(kopi, '3', '1000');
  const applied = await useCredit({ [second.bill.id]: '1500' });
  expect(applied).toMatchObject({ methodId: null, amount: '0.0000' });
  expect(await open()).toMatchObject({ credit: '500.0000', bills: [{ openAmount: '1500.0000' }] });
  const mixed = await paymentBody({ [second.bill.id]: '1500' }, { amount: '999' });
  expect(result(await send('POST', 'supplier-payments', mixed))).toEqual([422, 'no_credit']);
  await pay({ [second.bill.id]: '1300' }, { amount: '1000' });
  expect((await open()).credit).toBe('200.0000');

  const money = await refund('200');
  expect(money.number).toMatch(/^RFS-/);
  await expect(refund('1')).rejects.toThrow('no_credit');
  expect(await open()).toMatchObject({ credit: '0.0000', bills: [{ openAmount: '200.0000' }] });
  expect((await ledger()).AP).toBe('-200');

  // The credit is used, so what gave it cannot be undone before what used it.
  expect(result(await undo('purchase-returns', back))).toEqual([422, 'no_credit']);
  expect((await undo('money-entries', money)).statusCode).toBe(201);
  expect((await undo('supplier-payments', applied)).statusCode).toBe(201);
  expect((await open()).credit).toBe('1700.0000');
});

test('credit is not used twice at the same moment', async () => {
  const kopi = await addItem();
  const first = await billed(kopi, '10', '1000');
  await pay({ [first.bill.id]: '10000' });
  await sendBack(first.bill.id, { [first.line]: ['3'] });
  const second = await billed(kopi, '10', '1000');
  const drafts = await Promise.all(
    ['2000', '2500'].map((amount) => draftPayment({ [second.bill.id]: amount }, { methodId: null, amount: '0' })),
  );
  const codes = (await Promise.all(drafts.map((draft) => postPayment(draft)))).map(result);
  expect(codes.sort()).toEqual([[200, undefined], [422, 'no_credit']]);
});

test('a lower credit than billed goes to the variance', async () => {
  const { bill: mine, line } = await billed(await addItem(), '10', '1000');
  await sendBack(mine.id, { [line]: ['4', '900'] });
  expect(await ledger()).toEqual({ INVENTORY: '6000', PPV: '400', AP: '-6400' });
  const more = returnBody(mine.id, { [line]: ['1', '1000.5'] });
  expect(result(await send('POST', 'purchase-returns', more))).toEqual([422, 'over_credited']);
});

test('input tax goes back with the goods, to the last rupiah', async () => {
  await register('2020-01-01');
  const kopi = await addItem();
  const { line } = await receive({ [kopi]: ['3', '3333.3333'] });
  const mine = await bill({}, { lines: withTax({ [line(kopi)]: ['3', '3333.3333'] }) });
  expect(mine).toMatchObject({ total: '11100.0000', lines: [{ taxAmount: '1100.0000' }] });
  for (let n = 0; n < 3; n++) await sendBack(mine.id, { [line(kopi)]: ['1'] });
  expect(await ledger()).toEqual({});
  expect(await open()).toEqual({ credit: '0.0000', bills: [] });
});

test('tax that was part of the cost comes out as cost', async () => {
  const kopi = await addItem();
  const { line } = await receive({ [kopi]: ['10', '1000'] });
  const mine = await bill({}, { lines: withTax({ [line(kopi)]: ['10', '1000'] }) });
  expect(await ledger()).toEqual({ INVENTORY: '11100', AP: '-11100' });
  await sendBack(mine.id, { [line(kopi)]: ['5'] });
  expect(await ledger()).toEqual({ INVENTORY: '5550', AP: '-5550' });
});

test('goods that are not billed go back against GRNI, and are not billed later', async () => {
  const kopi = await addItem();
  const { id, line } = await receive({ [kopi]: ['10', '1000'] });
  await sendBack(null, { [line(kopi)]: ['4'] });
  expect(await ledger()).toEqual({ INVENTORY: '6000', GRNI: '-6000' });
  expect(await unbilled()).toMatchObject([{ openQty: '6.0000' }]);
  expect((await open()).credit).toBe('0.0000');
  const tooMuch = await billBody({ [line(kopi)]: ['7', '1000'] });
  expect(result(await send('POST', 'supplier-bills', tooMuch))).toEqual([422, 'over_billed']);
  expect(result(await undo('goods-receipts', { id }))).toEqual([422, 'billed']);
  // All six that were kept are still here, so all of the difference is stock.
  const mine = await bill({ [line(kopi)]: ['6', '1100'] });
  expect(await ledger()).toEqual({ INVENTORY: '6600', AP: '-6600' });
  // Billed goods go back on their bill.
  expect(result(await send('POST', 'purchase-returns', returnBody(null, { [line(kopi)]: ['1'] })))).toEqual([
    422,
    'over_returned',
  ]);
  expect((await sendBack(mine.id, { [line(kopi)]: ['1'] })).total).toBe('1100.0000');
});

test('no more goes back than was billed, or than is in stock', async () => {
  const kopi = await addItem();
  const { bill: mine, line } = await billed(kopi, '10', '1000');
  const drafts = [await draftReturn(mine.id, { [line]: ['6'] }), await draftReturn(mine.id, { [line]: ['7'] })];
  const codes = (await Promise.all(drafts.map((draft) => postReturn(draft)))).map(result);
  expect(codes.sort()).toEqual([[200, undefined], [422, 'over_returned']]);
  const { items: left } = await ok<{ items: { openQty: string }[] }>(
    send('GET', `purchase-returns/returnable?billId=${mine.id}`),
  );
  expect(['3.0000', '4.0000']).toContain(left[0]?.openQty);
  await sell(kopi, '2');
  const rest = await draftReturn(mine.id, { [line]: [left[0]?.openQty ?? ''] });
  expect(result(await postReturn(rest))).toEqual([422, 'insufficient_stock']);
});

test('reversing a return brings the goods and the debt back', async () => {
  const kopi = await addItem();
  const { bill: mine, line } = await billed(kopi, '10', '1000');
  await billed(kopi, '10', '2000');
  const before = await ledger();
  const back = await sendBack(mine.id, { [line]: ['5'] });
  expect(result(await reverseBill(mine))).toEqual([422, 'settled']);
  expect(await ok(undo('purchase-returns', back))).toMatchObject({ reversesId: back.id, lines: [] });
  expect(await ledger()).toEqual(before);
  expect(await stock()).toBe('20 @ 30000');
  expect((await open()).bills.map(({ openAmount }) => openAmount)).toEqual(['10000.0000', '20000.0000']);
  expect((await reverseBill(mine)).statusCode).toBe(201);
});

test('invalid returns are refused', async () => {
  const { bill: mine, line } = await billed(await addItem(), '10', '1000');
  const refused = async (billId: string | null, lines: Back, change?: object) =>
    result(await send('POST', 'purchase-returns', returnBody(billId, lines, change)));
  expect(await refused(mine.id, {})).toEqual([400, 'validation']);
  expect(await refused(mine.id, { [line]: ['0'] })).toEqual([400, 'validation']);
  expect(await refused(mine.id, { [line]: ['1', '1.000'] })).toEqual([400, 'invalid_amount']);
  expect(await refused(mine.id, { [randomUUID()]: ['1'] })).toEqual([422, 'invalid_reference']);
  expect(await refused(randomUUID(), { [line]: ['1'] })).toEqual([422, 'invalid_reference']);
  const supplierId = await addSupplier('CV Lain');
  expect(await refused(mine.id, { [line]: ['1'] }, { supplierId })).toEqual([422, 'invalid_reference']);
});

// --- Both

test('owners and accountants pay, owners and managers return, and companies stay apart', async () => {
  const { bill: mine, line } = await billed(await addItem(), '10', '1000');
  const payment = await draftPayment({ [mine.id]: '1000' });
  const back = await draftReturn(mine.id, { [line]: ['1'] });
  const [payBody, backBody] = [await paymentBody({ [mine.id]: '1' }), returnBody(mine.id, { [line]: ['1'] })];
  const owner = auth;
  for (const [role, read, paying, returning] of [
    ['manager', 200, 403, 201],
    ['accountant', 200, 201, 403],
    ['cashier', 403, 403, 403],
  ] as const) {
    auth = { ...owner, role };
    for (const path of [
      'supplier-payments',
      'purchase-returns',
      `supplier-payments/open?supplierId=${jaya}`,
      `purchase-returns/returnable?billId=${mine.id}`,
    ]) {
      expect((await send('GET', path)).statusCode, `${role} ${path}`).toBe(read);
    }
    expect((await send('POST', 'supplier-payments', payBody)).statusCode).toBe(paying);
    expect((await send('POST', 'purchase-returns', backBody)).statusCode).toBe(returning);
    if (paying === 403) expect((await postPayment(payment)).statusCode).toBe(403);
    if (returning === 403) expect((await postReturn(back)).statusCode).toBe(403);
  }
  auth = owner;
  const theirs = jaya;
  await newCompany();
  expect(await ok(send('GET', 'supplier-payments'))).toMatchObject({ items: [] });
  expect(await ok(send('GET', 'purchase-returns'))).toMatchObject({ items: [] });
  expect(await open(theirs)).toEqual({ credit: '0.0000', bills: [] });
  expect((await send('GET', `purchase-returns/returnable?billId=${mine.id}`)).statusCode).toBe(404);
  expect((await postPayment(payment)).statusCode).toBe(404);
  expect((await postReturn(back)).statusCode).toBe(404);
  const stolen = { ...payBody, supplierId: jaya, methodId: transfer };
  expect(result(await send('POST', 'supplier-payments', stolen))).toEqual([422, 'invalid_reference']);
});

test('the database keeps posted payments and returns as they are', async () => {
  const { bill: mine, line } = await billed(await addItem(), '10', '1000');
  const payment = await pay({ [mine.id]: '1000' });
  const back = await sendBack(mine.id, { [line]: ['1'] });
  // As the owner of the tables, whom no missing permission stops.
  const owner = await database.owner.connect();
  try {
    await owner.query("SELECT set_config('app.tenant_id', $1, false)", [auth.tenantId]);
    for (const statement of [
      `UPDATE supplier_payments SET amount = 1 WHERE id = '${payment.id}'`,
      `DELETE FROM payment_allocations WHERE parent_id = '${payment.id}'`,
      `UPDATE purchase_returns SET applied_amount = 0 WHERE id = '${back.id}'`,
      `UPDATE purchase_return_lines SET net_amount = 1 WHERE parent_id = '${back.id}'`,
      'TRUNCATE supplier_payments CASCADE',
      'TRUNCATE purchase_returns CASCADE',
    ]) {
      await expect(owner.query(statement), statement).rejects.toThrow('cannot be changed');
    }
  } finally {
    owner.release(true);
  }
});

const step = fc.record({
  kind: fc.constantFrom(
    'receive', 'direct', 'service', 'bill', 'pay', 'pay', 'return', 'return', 'unbilled', 'credit', 'credit', 'refund', 'refund', 'undo',
  ),
  units: fc.integer({ min: 1, max: 50_000 }),
  cost: fc.integer({ min: 1, max: 5_000_000 }),
  share: fc.constantFrom(1, 1, 2, 3),
  taxed: fc.boolean(),
  pick: fc.nat(),
});

/** Goods that are paid and then go back, so that every run starts with a credit and a bill to
 * use it on. Then goods that go back before they are billed. */
const START = (['bill', 'pay', 'return', 'bill', 'receive', 'unbilled'] as const).map((kind) => ({
  kind,
  units: 50_000,
  cost: 5_000_000,
  share: 1,
  taxed: false,
  pick: 0,
}));

test('reports split a bill and its return by tax code and supplier', async () => {
  await register('2000-01-01');
  const [kopi, other] = [await addItem(), await addItem()];
  const { line } = await receive({ [kopi]: ['10', '1000'], [other]: ['4', '500'] });
  const [taxed, free] = [line(kopi), line(other)];
  const day = await today();
  const { id } = await bill({}, {
    lines: [...withTax({ [taxed]: ['10', '1000'] }), { receiptLineId: free, qty: '4', price: '500', taxCodeId: noTax }],
  });
  await sendBack(id, { [taxed]: ['3'], [free]: ['1'] });
  const rows = async (name: string) =>
    (await ok<ReportTable>(send('GET', `reports/${name}?from=${day}&to=${day}`))).rows.map(({ cells }) =>
      cells.slice(2).map((cell) => cell && new Decimal(cell).toFixed()),
    );
  // Bought for 10,000 with 1,100 tax and 2,000 without. Back went 3,000 with 330 and 500 without.
  expect((await rows('purchase-summary'))[0]).toEqual(['12000', '3500', '770', '9270']);
  const purchases = (await rows('tax-summary')).slice(3, 5);
  expect(purchases).toHaveLength(2);
  expect(purchases).toEqual(expect.arrayContaining([['7000', '770'], ['1500', '0']]));
  await checkReports((path) => send('GET', path), [day]);
  await checkBooks(database.db, auth.tenantId);
});

test('random purchases: AP equals open bills less credits, whatever happens', async () => {
  await register('2020-01-01');
  const seen = new Map<string, number>();
  await fc.assert(
    fc.property(fc.array(step, { minLength: 10, maxLength: 22 }), async (steps) => {
      // Everything of this run belongs to one new supplier and item.
      jaya = await addSupplier('PT Baru');
      const kopi = await addItem();
      const service = await addItem('Kurir', 'service');
      const start = await ledger();
      const change = async (role: string) => new Decimal((await ledger())[role] ?? 0).minus(start[role] ?? 0);
      const bills: { bill: SupplierBill; line: string }[] = [];
      const done: { path: string; id: string }[] = [];
      const at = <T>(list: T[], pick: number) => list[pick % Math.max(list.length, 1)];
      for (const { kind, units, cost, share, taxed, pick } of [...START, ...steps]) {
        const payable = await open();
        const target = at(payable.bills, pick);
        const part = (amount: string) => new Decimal(amount).div(share).ceil().toFixed();
        let did = true;
        if (kind === 'receive' || kind === 'bill') {
          const qty = new Decimal(units).div(10_000).toFixed(4);
          const price = new Decimal(cost).div(10_000).toFixed(4);
          const receipt = await receive({ [kopi]: [qty, price] });
          const line = receipt.line(kopi);
          if (kind === 'receive') {
            seen.set(kind, (seen.get(kind) ?? 0) + 1);
            continue;
          }
          const lines = taxed ? { lines: withTax({ [line]: [qty, price] }), taxCreditable: pick % 2 === 0 } : {};
          const made = await bill({ [line]: [qty, price] }, lines);
          bills.push({ bill: made, line });
          done.push({ path: 'supplier-bills', id: made.id });
        } else if (kind === 'direct' || kind === 'service') {
          const price = new Decimal(cost).div(10_000).toFixed(4);
          const itemId = kind === 'direct' ? kopi : service;
          const line = { itemId, qty: '2.5', price, taxCodeId: taxed ? ppn : noTax };
          const way = kind === 'direct' ? { methodId: transfer, warehouseId: shop } : {};
          done.push({ path: 'supplier-bills', id: (await bill({}, { ...way, lines: [line] })).id });
        } else if (kind === 'pay' && target) {
          done.push({ path: 'supplier-payments', id: (await pay({ [target.id]: part(target.openAmount) })).id });
        } else if (kind === 'credit' && target && new Decimal(payable.credit).gt(0)) {
          const amount = Decimal.min(part(payable.credit), target.openAmount).toFixed(0);
          done.push({ path: 'supplier-payments', id: (await useCredit({ [target.id]: amount })).id });
        } else if (kind === 'refund' && new Decimal(payable.credit).gt(0)) {
          done.push({ path: 'money-entries', id: (await refund(part(payable.credit))).id });
        } else if (kind === 'return' || kind === 'unbilled') {
          const source = kind === 'return' ? at(bills, pick) : undefined;
          let goods: { receiptLineId: string; openQty: string } | undefined;
          if (source) {
            const response = await send('GET', `purchase-returns/returnable?billId=${source.bill.id}`);
            if (response.statusCode === 200) goods = response.json<{ items: Unbilled[] }>().items[0];
          } else if (kind === 'unbilled') goods = at(await unbilled(), pick);
          if (!goods) continue;
          const qty = new Decimal(goods.openQty).div(share).toDecimalPlaces(4, Decimal.ROUND_UP).toFixed(4);
          const draft = await draftReturn(source?.bill.id ?? null, { [goods.receiptLineId]: [qty] });
          expect((await postReturn(draft)).statusCode).toBe(200);
          done.push({ path: 'purchase-returns', id: draft.id });
        } else if (kind === 'undo') {
          const target = at(done, pick);
          if (!target) continue;
          const response = await undo(target.path, target);
          did = response.statusCode === 201;
          if (did) done.splice(done.indexOf(target), 1);
          else expect(['settled', 'no_credit', 'stock_value', 'insufficient_stock']).toContain(result(response)[1]);
        } else continue;
        if (did) seen.set(kind, (seen.get(kind) ?? 0) + 1);

        const { credit, bills: left } = await open();
        const owed = Decimal.sum(0, ...left.map(({ openAmount }) => openAmount)).minus(credit);
        expect((await change('AP')).negated().toFixed()).toBe(owed.toFixed());
        expect(new Decimal(credit).isNegative()).toBe(false);
        const [value] = await query<{ v: string }>(
          `SELECT total_value::text AS v FROM stock_balances WHERE item_id = '${kopi}'`,
        );
        expect((await change('INVENTORY')).toFixed()).toBe(new Decimal(value?.v ?? 0).toFixed());
        // With everything billed or sent back, nothing may stay behind.
        if ((await unbilled()).length === 0) expect((await change('GRNI')).toFixed()).toBe('0');
      }
      await checkReports((path) => send('GET', path), [await today()]);
      await checkBooks(database.db, auth.tenantId);
    }),
    { numRuns: 15 },
  );
  // Otherwise the test would say nothing about them.
  for (const kind of ['direct', 'service', 'bill', 'pay', 'return', 'unbilled', 'credit', 'refund', 'undo']) {
    expect(seen.get(kind) ?? 0, kind).toBeGreaterThan(0);
  }
}, 60_000);
