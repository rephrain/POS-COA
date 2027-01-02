import { randomUUID } from 'node:crypto';
import { items, periods, suppliers, taxCodes, warehouses, withTenant } from '@pos/db';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import { Decimal, type GoodsReceipt, type SupplierBill, type Unbilled } from '@pos/shared';
import { sql } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Auth } from '../src/app.ts';
import { createAccountingSetup } from '../src/modules/accounting/template.ts';
import { moveStock } from '../src/modules/inventory/stock.ts';
import { createApp } from './helpers.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof createApp>>;
let auth: Auth;
let noTax: string;
let ppn: string;
let shop: string;
let jaya: string;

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
}
beforeEach(newCompany);

async function addItem(name = 'Kopi'): Promise<string> {
  const id = randomUUID();
  const item = { id, kind: 'stock' as const, name, sku: id, price: '0', taxCodeId: noTax };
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
const ledger = async (where = '') => {
  const rows = await query<{ role: string; balance: string }>(`
    SELECT r.role, trim_scale(sum(l.debit - l.credit))::text AS balance
    FROM journal_lines l JOIN account_roles r ON r.account_id = l.account_id
    JOIN journal_entries e ON e.id = l.entry_id ${where}
    GROUP BY r.role HAVING sum(l.debit - l.credit) <> 0`);
  return Object.fromEntries(rows.map(({ role, balance }) => [role, balance]));
};
const ofBills = `WHERE e.source_type LIKE 'supplier_bill%'`;
const stock = async () =>
  (
    await query<{ s: string }>(
      `SELECT trim_scale(sum(quantity)) || ' @ ' || trim_scale(sum(total_value)) AS s FROM stock_balances`,
    )
  )[0]?.s;
const register = (from: string | null) =>
  query(`UPDATE tenants SET tax_registered_from = ${from ? `'${from}'` : 'NULL'}`);

// --- Price differences

test('a bill at the price of the receipt moves GRNI to the supplier', async () => {
  const kopi = await addItem();
  const { line } = await receive({ [kopi]: ['10', '10000'] });
  const posted = await bill({ [line(kopi)]: ['10', '10000'] }, { supplierRef: 'INV-7' });
  expect(posted).toMatchObject({
    status: 'posted',
    number: `BILL-${(await today()).slice(0, 4)}-000001`,
    supplierName: 'PT Jaya',
    supplierRef: 'INV-7',
    total: '100000.0000',
    lines: [{ name: 'Kopi', netAmount: '100000.0000', taxAmount: '0.0000' }],
  });
  expect(await ledger()).toEqual({ INVENTORY: '100000', AP: '-100000' });
  expect(await stock()).toBe('10 @ 100000');
  // The payable belongs to the supplier.
  const owed = await query(`SELECT supplier_id FROM journal_lines WHERE supplier_id IS NOT NULL`);
  expect(owed).toEqual([{ supplier_id: jaya }]);
  expect(await unbilled()).toEqual([]);
});

test('steps 7 to 9 of the golden scenario: a higher bill is split over units on hand and gone', async () => {
  const kopi = await addItem();
  const before = await receive({ [kopi]: ['14', '11000'] });
  await bill({ [before.line(kopi)]: ['14', '11000'] });
  const { line } = await receive({ [kopi]: ['10', '11000'] });
  await sell(kopi, '18');
  expect(await stock()).toBe('6 @ 66000');
  await bill({ [line(kopi)]: ['10', '12000'] });
  expect(await stock()).toBe('6 @ 72000');
  const difference = await ledger(`${ofBills} AND l.entry_id = (SELECT max(id::text)::uuid FROM journal_entries)`);
  expect(difference).toEqual({ GRNI: '110000', INVENTORY: '6000', PPV: '4000', AP: '-120000' });
});

test('a lower bill lowers the stock and the variance', async () => {
  const kopi = await addItem();
  const { line } = await receive({ [kopi]: ['10', '11000'] });
  await sell(kopi, '4');
  await bill({ [line(kopi)]: ['10', '10000'] });
  expect(await stock()).toBe('6 @ 60000');
  expect(await ledger(ofBills)).toEqual({
    GRNI: '110000',
    INVENTORY: '-6000',
    PPV: '-4000',
    AP: '-100000',
  });
});

test('all on hand changes only the stock, and all gone only the variance', async () => {
  const [kopi, teh] = [await addItem(), await addItem('Teh')];
  const { line } = await receive({ [kopi]: ['10', '100'], [teh]: ['10', '100'] });
  await sell(teh, '10');
  // More on hand than was received does not count for more than all of it.
  await receive({ [kopi]: ['30', '100'] });
  await bill({ [line(kopi)]: ['10', '110'] });
  expect(await ledger(ofBills)).toEqual({ GRNI: '1000', INVENTORY: '100', AP: '-1100' });
  // Its warehouse may even be closed since.
  await query(`UPDATE warehouses SET active = false`);
  await bill({ [line(teh)]: ['10', '120'] }, { docDate: await today() });
  expect(await ledger(ofBills)).toEqual({
    GRNI: '2000',
    INVENTORY: '100',
    PPV: '200',
    AP: '-2300',
  });
});

test('a lower bill never takes out more than the stock is worth', async () => {
  const kopi = await addItem();
  await receive({ [kopi]: ['10', '0'] });
  const { line } = await receive({ [kopi]: ['10', '100'] });
  await sell(kopi, '10');
  expect(await stock()).toBe('10 @ 500');
  await bill({ [line(kopi)]: ['10', '0'] });
  expect(await stock()).toBe('10 @ 0');
  expect(await ledger(ofBills)).toEqual({ GRNI: '1000', INVENTORY: '-500', PPV: '-500' });
});

test('bills for a part each clear their share, and together all of GRNI', async () => {
  const kopi = await addItem();
  // Worth 3 rupiah, which does not divide by five.
  const { line } = await receive({ [kopi]: ['5', '0.5'] });
  for (let n = 0; n < 5; n++) {
    expect((await unbilled())[0]?.openQty).toBe(`${5 - n}.0000`);
    await bill({ [line(kopi)]: ['1', '1'] });
  }
  expect(await ledger()).toEqual({ INVENTORY: '5', AP: '-5' });
  expect(await stock()).toBe('5 @ 5');
  expect(await unbilled()).toEqual([]);
});

// --- Tax

test('tax that can be claimed back is input tax, on 11/12 of the price', async () => {
  await register('2020-01-01');
  const kopi = await addItem();
  const { line } = await receive({ [kopi]: ['10', '100000'] });
  const posted = await bill({}, { lines: withTax({ [line(kopi)]: ['10', '100000'] }) });
  expect(posted).toMatchObject({
    taxCreditable: true,
    total: '1110000.0000',
    lines: [{ netAmount: '1000000.0000', taxBase: '916667.0000', taxRate: '12.0000', taxAmount: '110000.0000' }],
  });
  expect(await ledger()).toEqual({ INVENTORY: '1000000', TAX_IN: '110000', AP: '-1110000' });
});

test('tax that cannot be claimed back is part of the cost', async () => {
  const kopi = await addItem();
  const { line } = await receive({ [kopi]: ['10', '100000'] });
  await sell(kopi, '5');
  // The company is not registered, whatever was ticked.
  const lines = withTax({ [line(kopi)]: ['5', '100000'] });
  expect(await bill({}, { lines })).toMatchObject({ taxCreditable: false, total: '555000.0000' });
  // A registered company can also be unable to claim it.
  await register('2020-01-01');
  expect(await bill({}, { lines, taxCreditable: false })).toMatchObject({ taxCreditable: false });
  // 110,000 of tax, half of the units still here.
  expect(await ledger(ofBills)).toEqual({
    GRNI: '1000000',
    INVENTORY: '55000',
    PPV: '55000',
    AP: '-1110000',
  });
  expect(await stock()).toBe('5 @ 555000');
});

test('a draft is refused if the registration it relied on is gone', async () => {
  await register('2020-01-01');
  const kopi = await addItem();
  const { line } = await receive({ [kopi]: ['1', '100000'] });
  const draft = await draftBill({}, { lines: withTax({ [line(kopi)]: ['1', '100000'] }) });
  await register(null);
  expect(result(await postBill(draft))).toEqual([422, 'not_registered']);
});

// --- Dates

test('the due date follows the terms of the supplier, unless given', async () => {
  const kopi = await addItem();
  const { line } = await receive({ [kopi]: ['3', '100'] });
  const docDate = '2050-01-20';
  const lines: Lines = { [line(kopi)]: ['1', '100'] };
  expect((await draftBill(lines, { docDate })).dueDate).toBe('2050-02-03');
  expect((await draftBill(lines, { docDate, dueDate: '2050-01-20' })).dueDate).toBe('2050-01-20');
  const early = await billBody(lines, { docDate, dueDate: '2050-01-19' });
  expect(result(await send('POST', 'supplier-bills', early))).toEqual([400, 'invalid_date']);
});

test('a bill can have another date, but not before the goods, nor if it changes the stock', async () => {
  const kopi = await addItem();
  const { line } = await receive({ [kopi]: ['10', '100'] });
  const old = await billBody({ [line(kopi)]: ['1', '100'] }, { docDate: '2020-01-01' });
  expect(result(await send('POST', 'supplier-bills', old))).toEqual([422, 'invalid_date']);

  const docDate = '2050-01-20';
  const later = await bill({ [line(kopi)]: ['1', '100'] }, { docDate });
  const dates = await query(`SELECT entry_date::text AS d FROM journal_entries WHERE source_type = 'supplier_bill'`);
  expect(dates).toEqual([{ d: docDate }]);
  // Reversed on its own date, because today is before it.
  expect((await ok<SupplierBill>(reverseBill(later))).docDate).toBe(docDate);

  const other = await draftBill({ [line(kopi)]: ['1', '110'] }, { docDate });
  expect(result(await postBill(other))).toEqual([422, 'stock_date']);
  expect(await stock()).toBe('10 @ 1000');
  // Nothing of it was kept, so its number is still free.
  const number = (await bill({ [line(kopi)]: ['1', '110'] })).number;
  expect(number).toBe(`BILL-${(await today()).slice(0, 4)}-000001`);
});

// --- Limits, reversals and concurrency

test('a draft can be edited until it is posted, once', async () => {
  const [kopi, teh] = [await addItem(), await addItem('Teh')];
  const { line } = await receive({ [kopi]: ['10', '100'], [teh]: ['4', '50'] });
  const draft = await draftBill({ [line(kopi)]: ['10', '100'] });
  const body = { ...(await billBody({ [line(teh)]: ['4', '50'] }, { note: 'Teh saja' })), version: 1 };
  const edited = await ok<SupplierBill>(send('PATCH', `supplier-bills/${draft.id}`, body));
  expect(edited).toMatchObject({ version: 2, note: 'Teh saja', total: '200.0000', lines: [{ name: 'Teh' }] });
  expect(result(await postBill(draft))).toEqual([409, 'stale_version']);
  const responses = await Promise.all([postBill(edited, 'same'), postBill(edited, 'same')]);
  expect(responses.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
  expect(result(await postBill(edited))).toEqual([422, 'not_draft']);
  expect(result(await send('PATCH', `supplier-bills/${draft.id}`, { ...body, version: 3 }))).toEqual([
    422,
    'not_draft',
  ]);
  expect(await ledger(ofBills)).toEqual({ GRNI: '200', AP: '-200' });
});

test('no more is billed than received, also with two bills at once', async () => {
  const kopi = await addItem();
  const { line } = await receive({ [kopi]: ['10', '100'] });
  const tooMuch = await send('POST', 'supplier-bills', await billBody({ [line(kopi)]: ['10.5', '100'] }));
  expect(result(tooMuch)).toEqual([422, 'over_billed']);
  // Each fits alone, but only one of them together.
  const drafts = [
    await draftBill({ [line(kopi)]: ['6', '100'] }),
    await draftBill({ [line(kopi)]: ['7', '110'] }),
  ];
  const codes = (await Promise.all(drafts.map((draft) => postBill(draft)))).map(result);
  expect(codes.sort()).toEqual([[200, undefined], [422, 'over_billed']]);
});

test('billing and reversing at the same time neither deadlock nor break the books', async () => {
  const [kopi, teh] = [await addItem(), await addItem('Teh')];
  const [a, b] = [
    await receive({ [kopi]: ['10', '100'], [teh]: ['10', '100'] }),
    await receive({ [teh]: ['10', '100'], [kopi]: ['10', '100'] }),
  ];
  const old = await bill({ [a.line(kopi)]: ['5', '110'], [b.line(teh)]: ['5', '90'] });
  const drafts = [
    await draftBill({ [a.line(teh)]: ['10', '120'], [b.line(kopi)]: ['10', '80'] }),
    await draftBill({ [b.line(teh)]: ['5', '130'], [a.line(kopi)]: ['5', '70'] }),
  ];
  const responses = await Promise.all([reverseBill(old), ...drafts.map((draft) => postBill(draft))]);
  expect(responses.map(({ statusCode }) => statusCode)).toEqual([201, 200, 200]);
  const { INVENTORY, GRNI } = await ledger();
  expect((await stock())?.split(' @ ')[1]).toBe(INVENTORY);
  // The goods of the reversed bill are open again.
  expect(GRNI).toBe('-1000');
});

test('reversing a bill restores the stock and opens the goods again', async () => {
  const kopi = await addItem();
  const { id, line } = await receive({ [kopi]: ['10', '100'] });
  await sell(kopi, '4');
  const posted = await bill({ [line(kopi)]: ['10', '110'] });
  const undo = () => send('POST', `goods-receipts/${id}/reverse`, {});
  expect(result(await undo())).toEqual([422, 'billed']);

  expect(await ok(reverseBill(posted))).toMatchObject({ status: 'posted', reversesId: posted.id, lines: [] });
  expect(result(await reverseBill(posted))).toEqual([422, 'not_reversible']);
  expect(await ledger(ofBills)).toEqual({});
  expect(await stock()).toBe('6 @ 600');
  expect(await unbilled()).toMatchObject([{ openQty: '10.0000', cost: '100.0000' }]);
  // Billed again, correctly.
  await bill({ [line(kopi)]: ['10', '100'] });
  expect(await ledger(ofBills)).toEqual({ GRNI: '1000', AP: '-1000' });
});

test('a reversal is refused while the stock that took the difference is gone', async () => {
  const kopi = await addItem();
  const { line } = await receive({ [kopi]: ['10', '100'] });
  const posted = await bill({ [line(kopi)]: ['10', '110'] });
  await sell(kopi, '10');
  expect(result(await reverseBill(posted))).toEqual([422, 'stock_value']);
  await receive({ [kopi]: ['1', '500'] });
  expect((await reverseBill(posted)).statusCode).toBe(201);
});

test('a receipt can be reversed while only a draft bills it, and then the draft fails', async () => {
  const kopi = await addItem();
  const { id, line } = await receive({ [kopi]: ['10', '100'] });
  const draft = await draftBill({ [line(kopi)]: ['10', '100'] });
  expect((await send('POST', `goods-receipts/${id}/reverse`, {})).statusCode).toBe(201);
  expect(await unbilled()).toEqual([]);
  expect(result(await postBill(draft))).toEqual([422, 'invalid_reference']);
});

test('a bill and the reversal of its receipt cannot both succeed', async () => {
  for (let n = 0; n < 4; n++) {
    const kopi = await addItem();
    const { id, line } = await receive({ [kopi]: ['10', '100'] });
    const draft = await draftBill({ [line(kopi)]: ['10', '100'] });
    const both = await Promise.all([postBill(draft), send('POST', `goods-receipts/${id}/reverse`, {})]);
    expect(both.filter(({ statusCode }) => statusCode < 300)).toHaveLength(1);
  }
  expect((await ledger()).GRNI).toBeUndefined();
});

test('invalid bills are refused', async () => {
  const kopi = await addItem();
  const { line } = await receive({ [kopi]: ['10', '100'] });
  const refused = async (lines: Lines, change?: object) =>
    result(await send('POST', 'supplier-bills', await billBody(lines, change)));
  const good: Lines = { [line(kopi)]: ['1', '100'] };
  expect(await refused({})).toEqual([400, 'validation']);
  expect(await refused({ [line(kopi)]: ['0', '1'] })).toEqual([400, 'validation']);
  expect(await refused({ [line(kopi)]: ['1', '1.250'] })).toEqual([400, 'invalid_amount']);
  expect(await refused({ [randomUUID()]: ['1', '1'] })).toEqual([422, 'invalid_reference']);
  const [twice] = withTax(good);
  expect(await refused({}, { lines: [twice, twice] })).toEqual([400, 'validation']);
  const supplierId = await addSupplier('CV Lain');
  expect(await refused(good, { supplierId })).toEqual([422, 'invalid_reference']);
  await query(`UPDATE tax_codes SET active = false WHERE id = '${ppn}'`);
  expect(await refused({}, { lines: withTax(good) })).toEqual([422, 'invalid_reference']);
});

test('managers change, accountants look, cashiers see nothing, and companies stay apart', async () => {
  const kopi = await addItem();
  const { line } = await receive({ [kopi]: ['10', '100'] });
  const draft = await draftBill({ [line(kopi)]: ['1', '100'] }, { supplierRef: 'INV-7' });
  const body = await billBody({ [line(kopi)]: ['1', '100'] });
  const owner = auth;
  for (const [role, read, write] of [
    ['manager', 200, 201],
    ['accountant', 200, 403],
    ['cashier', 403, 403],
  ] as const) {
    auth = { ...owner, role };
    expect((await send('GET', 'supplier-bills?q=inv-7')).statusCode).toBe(read);
    expect((await send('GET', `supplier-bills/unbilled?supplierId=${jaya}`)).statusCode).toBe(read);
    expect((await send('POST', 'supplier-bills', body)).statusCode).toBe(write);
    if (write === 403) {
      expect((await postBill(draft)).statusCode).toBe(403);
      expect((await reverseBill(draft)).statusCode).toBe(403);
    }
  }
  auth = owner;
  const found = await ok<{ items: SupplierBill[] }>(send('GET', 'supplier-bills?q=inv-7'));
  expect(found.items.map(({ id }) => id)).toEqual([draft.id]);
  const theirs = jaya;
  await newCompany();
  expect(await ok(send('GET', 'supplier-bills'))).toMatchObject({ items: [] });
  expect(await unbilled(theirs)).toEqual([]);
  expect((await postBill(draft)).statusCode).toBe(404);
  const stolen = { ...body, supplierId: jaya, lines: body.lines.map((l) => ({ ...l, taxCodeId: noTax })) };
  expect(result(await send('POST', 'supplier-bills', stolen))).toEqual([422, 'invalid_reference']);
});

test('the database keeps posted bills as they are', async () => {
  const kopi = await addItem();
  const { line } = await receive({ [kopi]: ['10', '100'] });
  const { id } = await bill({ [line(kopi)]: ['10', '100'] });
  // As the owner of the tables, whom no missing permission stops.
  const owner = await database.owner.connect();
  try {
    await owner.query("SELECT set_config('app.tenant_id', $1, false)", [auth.tenantId]);
    for (const statement of [
      `UPDATE supplier_bills SET total = 1 WHERE id = '${id}'`,
      `DELETE FROM supplier_bills WHERE id = '${id}'`,
      `UPDATE bill_lines SET received_value = 1 WHERE parent_id = '${id}'`,
      `DELETE FROM bill_lines WHERE parent_id = '${id}'`,
      'TRUNCATE supplier_bills CASCADE',
      'TRUNCATE bill_lines',
    ]) {
      await expect(owner.query(statement), statement).rejects.toThrow('cannot be changed');
    }
  } finally {
    owner.release(true);
  }
});

const step = fc.record({
  kind: fc.constantFrom('receive', 'bill', 'bill', 'bill', 'sell', 'reverse'),
  units: fc.integer({ min: 1, max: 100_000 }),
  cost: fc.integer({ min: 0, max: 50_000_000 }),
  taxed: fc.boolean(),
  pick: fc.nat(),
});

test('random bills: GRNI is what is not billed, AP the open bills, and inventory the stock', async () => {
  const seen = { bill: 0, reverse: 0 };
  await register('2020-01-01');
  await fc.assert(
    fc.property(fc.array(step, { minLength: 6, maxLength: 16 }), async (steps) => {
      const kopi = await addItem();
      const start = await ledger();
      const change = async (role: string) =>
        new Decimal((await ledger())[role] ?? 0).minus(start[role] ?? 0);
      const posted: SupplierBill[] = [];
      let sold = new Decimal(0);
      let receivedValue = new Decimal(0);
      for (const { kind, units, cost, taxed, pick } of steps) {
        const qty = new Decimal(units).div(10_000);
        const price = new Decimal(cost).div(10_000).toFixed(4);
        if (kind === 'receive') {
          await receive({ [kopi]: [qty.toFixed(4), price] });
          receivedValue = receivedValue.plus(qty.times(price).toDecimalPlaces(0, Decimal.ROUND_HALF_UP));
        } else if (kind === 'bill') {
          const open = (await unbilled()).filter(({ itemId }) => itemId === kopi);
          const target = open[pick % Math.max(open.length, 1)];
          if (!target) continue;
          const part = Decimal.min(qty, target.openQty).toFixed(4);
          const lines: Lines = { [target.receiptLineId]: [part, price] };
          posted.push(await bill(lines, taxed ? { lines: withTax(lines), taxCreditable: pick % 2 === 0 } : {}));
          seen.bill += 1;
        } else if (kind === 'sell') {
          const [left] = await query<{ q: string }>(
            `SELECT quantity::text AS q FROM stock_balances WHERE item_id = '${kopi}'`,
          );
          const out = Decimal.min(qty, left?.q ?? 0);
          if (out.isZero()) continue;
          const [value] = await sell(kopi, out.toFixed(4));
          sold = sold.minus(value ?? 0);
        } else {
          const [target] = posted.splice(pick % Math.max(posted.length, 1), 1);
          if (!target) continue;
          const response = await reverseBill(target);
          if (response.statusCode === 201) seen.reverse += 1;
          else {
            expect(result(response)).toEqual([422, 'stock_value']);
            posted.push(target);
          }
        }
        const [totals] = await query<{ stock: string; billed: string }>(`
          SELECT (SELECT coalesce(sum(total_value), 0) FROM stock_balances WHERE item_id = '${kopi}')::text AS stock,
            (SELECT coalesce(sum(l.received_value), 0) FROM bill_lines l JOIN supplier_bills b
             ON b.id = l.parent_id WHERE b.status = 'posted' AND l.item_id = '${kopi}')::text AS billed`);
        // The sales post no journal here, so their cost is still in the account.
        expect((await change('INVENTORY')).minus(sold).toFixed()).toBe(new Decimal(totals?.stock ?? 'NaN').toFixed());
        expect((await change('GRNI')).negated().toFixed()).toBe(receivedValue.minus(totals?.billed ?? 'NaN').toFixed());
        expect((await change('AP')).negated().toFixed()).toBe(
          Decimal.sum(0, ...posted.map(({ total }) => total)).toFixed(),
        );
      }
      // Billing all that is left clears GRNI completely.
      for (const { receiptLineId, openQty, cost } of await unbilled()) {
        await bill({ [receiptLineId]: [openQty, cost] });
      }
      expect((await ledger()).GRNI).toBeUndefined();
    }),
    { numRuns: 15 },
  );
  // Otherwise the test would say nothing about them.
  expect(seen.bill).toBeGreaterThan(10);
  expect(seen.reverse).toBeGreaterThan(0);
}, 30_000);
