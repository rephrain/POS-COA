import { randomUUID } from 'node:crypto';
import { items, paymentMethods, periods, suppliers, taxCodes, warehouses, withTenant } from '@pos/db';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import {
  type GoodsReceipt,
  type Payable,
  type SupplierBill,
  type Unbilled,
} from '@pos/shared';
import { sql } from 'drizzle-orm';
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

async function addItem(
  name = 'Kopi',
  kind: 'stock' | 'service' | 'non_stock' = 'stock',
): Promise<string> {
  const id = randomUUID();
  const item = { id, kind, name, sku: id, price: '0', taxCodeId: noTax };
  await inTenant((tx) =>
    tx.insert(items).values({ ...item, tenantId: auth.tenantId, createdBy: auth.userId }),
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
/** Bought without a receipt: services, or anything when it is paid at once. */
type Bought = Record<string, [quantity: string, price: string, accountId?: string]>;
const billBody = async (lines: Bought, change: object = {}, taxCodeId = noTax) => ({
  supplierId: jaya,
  supplierRef: null,
  docDate: await today(),
  dueDate: null,
  taxCreditable: true,
  note: null,
  lines: Object.entries(lines).map(([itemId, [qty, price, accountId]]) => ({
    itemId,
    qty,
    price,
    taxCodeId,
    ...(accountId && { accountId }),
  })),
  ...change,
});
const now = () => ({ methodId: transfer, warehouseId: shop });
const draftBill = async (...args: Parameters<typeof billBody>) =>
  ok<SupplierBill>(send('POST', 'supplier-bills', await billBody(...args)));
const buy = async (...args: Parameters<typeof billBody>) =>
  ok<SupplierBill>(postBill(await draftBill(...args)));
const postBill = ({ id, version }: SupplierBill, key?: string) =>
  send('POST', `supplier-bills/${id}/post`, { version }, key);
const reverseBill = ({ id }: SupplierBill) => send('POST', `supplier-bills/${id}/reverse`, {});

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



const movements = () =>
  query<{ source: string; qty: string; value: string }>(`
    SELECT source_type AS source, trim_scale(qty)::text AS qty, trim_scale(value)::text AS value
    FROM stock_movements ORDER BY id`);
const expenseAccount = async () => {
  const [parent] = await query<{ id: string }>(`SELECT account_id AS id FROM account_roles WHERE role = 'OPEX'`);
  const id = randomUUID();
  await query(`INSERT INTO accounts (id, tenant_id, created_by, code, name, type, parent_id)
    VALUES ('${id}', '${auth.tenantId}', '${auth.userId}', '6999', 'Sewa', 'expense', '${parent?.id}')`);
  return id;
};
const balanceOf = async (account: string) =>
  (await query<{ b: string }>(`SELECT trim_scale(sum(debit - credit))::text AS b FROM journal_lines
    WHERE account_id = '${account}'`))[0]?.b;

test('goods paid at once come into the stock without a receipt or a debt', async () => {
  const kopi = await addItem();
  const bought = await buy({ [kopi]: ['10', '5000'] }, now());
  expect(bought).toMatchObject({
    status: 'posted',
    number: `BILL-${(await today()).slice(0, 4)}-000001`,
    methodId: transfer,
    warehouseId: shop,
    total: '50000.0000',
    openAmount: '0',
    lines: [{ kind: 'stock', receiptLineId: null, receiptNumber: null, accountId: null }],
  });
  expect(bought.dueDate).toBe(bought.docDate);
  expect(await ledger()).toEqual({ INVENTORY: '50000', BANK: '-50000' });
  expect(await stock()).toBe('10 @ 50000');
  expect(await movements()).toEqual([{ source: 'direct_purchase', qty: '10', value: '50000' }]);
  const entries = await query(`SELECT source_type FROM journal_entries`);
  expect(entries).toEqual([{ source_type: 'direct_purchase' }]);
  // It was never owed, so it can neither be paid nor billed again.
  expect(await ok<Payable>(send('GET', `supplier-payments/open?supplierId=${jaya}`))).toEqual({
    credit: '0.0000',
    bills: [],
  });
  const payment = {
    supplierId: jaya,
    docDate: await today(),
    methodId: transfer,
    amount: '1',
    note: null,
    allocations: [{ billId: bought.id, amount: '1' }],
  };
  expect(result(await send('POST', 'supplier-payments', payment))).toEqual([422, 'invalid_reference']);
});

test('services and non-stock items create no stock, on credit or paid at once', async () => {
  const [kurir, plastik] = [await addItem('Kurir', 'service'), await addItem('Plastik', 'non_stock')];
  const rent = await expenseAccount();
  const later = await buy({ [kurir]: ['1', '30000'], [plastik]: ['2', '1000', rent] });
  expect(later).toMatchObject({ openAmount: '32000.0000', warehouseId: null });
  expect(await ledger()).toEqual({ OPEX: '30000', AP: '-32000' });
  expect(await balanceOf(rent)).toBe('2000');
  // A warehouse says nothing without goods.
  expect(await buy({ [kurir]: ['1', '5000'] }, now())).toMatchObject({ warehouseId: null });
  expect(await ledger()).toEqual({ OPEX: '35000', BANK: '-5000', AP: '-32000' });
  expect(await movements()).toEqual([]);
  expect(await query('SELECT 1 FROM stock_balances')).toEqual([]);
  // What is owed for a service is paid like any other bill.
  const owed = await ok<Payable>(send('GET', `supplier-payments/open?supplierId=${jaya}`));
  expect(owed.bills.map(({ id }) => id)).toEqual([later.id]);
});

test('one bill can have received goods and the service that came with them', async () => {
  const [kopi, kurir] = [await addItem(), await addItem('Kurir', 'service')];
  const { line } = await receive({ [kopi]: ['10', '1000'] });
  const goods = { receiptLineId: line(kopi), qty: '10', price: '1100', taxCodeId: noTax };
  const service = { itemId: kurir, qty: '1', price: '500', taxCodeId: noTax };
  const bill = await buy({}, { lines: [goods, service] });
  expect(await ledger()).toEqual({ INVENTORY: '11000', OPEX: '500', AP: '-11500' });
  expect(await stock()).toBe('10 @ 11000');
  // Only the goods can go back.
  const { items: back } = await ok<{ items: { name: string }[] }>(
    send('GET', `purchase-returns/returnable?billId=${bill.id}`),
  );
  expect(back.map(({ name }) => name)).toEqual(['Kopi']);
});

test('tax is input tax if it can be claimed back, and part of the cost if not', async () => {
  const [kopi, kurir] = [await addItem(), await addItem('Kurir', 'service')];
  const lines: Bought = { [kopi]: ['1', '100000'], [kurir]: ['1', '10000'] };
  // Not registered, whatever was ticked.
  await buy(lines, now(), ppn);
  expect(await ledger()).toEqual({ INVENTORY: '111000', OPEX: '11100', BANK: '-122100' });
  await register('2020-01-01');
  await buy(lines, now(), ppn);
  await buy({ [kurir]: ['1', '10000'] }, {}, ppn);
  expect(await ledger()).toEqual({
    INVENTORY: '211000',
    OPEX: '31100',
    TAX_IN: '13200',
    BANK: '-244200',
    AP: '-11100',
  });
  expect(await stock()).toBe('2 @ 211000');
});

test('reversing takes the goods out again, unless they are gone', async () => {
  const [kopi, kurir] = [await addItem(), await addItem('Kurir', 'service')];
  const first = await buy({ [kopi]: ['10', '100'], [kurir]: ['1', '50'] }, now());
  expect(await ok(reverseBill(first))).toMatchObject({ reversesId: first.id, methodId: transfer, lines: [] });
  expect(result(await reverseBill(first))).toEqual([422, 'not_reversible']);
  expect(await ledger()).toEqual({});
  expect(await stock()).toBe('0 @ 0');
  const second = await buy({ [kopi]: ['10', '100'] }, now());
  await sell(kopi, '1');
  expect(result(await reverseBill(second))).toEqual([422, 'insufficient_stock']);
});

test('a repeated request buys once', async () => {
  const kopi = await addItem();
  const draft = await draftBill({ [kopi]: ['10', '100'] }, now());
  const responses = await Promise.all([postBill(draft, 'same'), postBill(draft, 'same')]);
  expect(responses.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
  expect(await stock()).toBe('10 @ 1000');
});

test('goods are dated today, and services on any day', async () => {
  const [kopi, kurir] = [await addItem(), await addItem('Kurir', 'service')];
  const docDate = '2020-01-15';
  const goods = await draftBill({ [kopi]: ['1', '100'] }, { ...now(), docDate });
  expect(result(await postBill(goods))).toEqual([422, 'stock_date']);
  expect((await buy({ [kurir]: ['1', '100'] }, { ...now(), docDate })).docDate).toBe(docDate);
  expect(await query('SELECT entry_date::text AS d FROM journal_entries')).toEqual([{ d: docDate }]);
});

test('what does not fit together is refused when the draft is saved', async () => {
  const [kopi, kurir] = [await addItem(), await addItem('Kurir', 'service')];
  const refused = async (...args: Parameters<typeof billBody>) =>
    result(await send('POST', 'supplier-bills', await billBody(...args)));
  // Goods to pay later need a receipt.
  expect(await refused({ [kopi]: ['1', '1'] })).toEqual([422, 'not_received']);
  expect(await refused({ [kopi]: ['1', '1'] }, { methodId: transfer })).toEqual([400, 'no_warehouse']);
  const { line } = await receive({ [kopi]: ['10', '1000'] });
  const received = { receiptLineId: line(kopi), qty: '1', price: '1', taxCodeId: noTax };
  expect(await refused({}, { ...now(), lines: [received] })).toEqual([422, 'not_direct']);
  // A line is either received goods or an item.
  expect(await refused({}, { lines: [{ ...received, itemId: kurir }] })).toEqual([400, 'validation']);
  expect(await refused({}, { lines: [{ ...received, receiptLineId: null }] })).toEqual([400, 'validation']);
  // Accounts: only for services, and only expenses.
  const rent = await expenseAccount();
  expect(await refused({ [kopi]: ['1', '1', rent] }, now())).toEqual([400, 'invalid_account']);
  expect(await refused({ [kurir]: ['1', '1', bank] })).toEqual([422, 'invalid_account']);
  expect(await refused({ [kurir]: ['1', '1', randomUUID()] }, now())).toEqual([422, 'invalid_account']);
  expect(await refused({ [kurir]: ['1', '1'] }, { methodId: randomUUID() })).toEqual([422, 'invalid_reference']);
  expect(await refused({ [randomUUID()]: ['1', '1'] })).toEqual([422, 'invalid_reference']);
  await query(`UPDATE items SET active = false WHERE id = '${kurir}'`);
  expect(await refused({ [kurir]: ['1', '1'] })).toEqual([422, 'invalid_reference']);
  await query('UPDATE warehouses SET active = false');
  expect(await refused({ [kopi]: ['1', '1'] }, now())).toEqual([422, 'invalid_reference']);
});

test('a manager prepares a purchase that is paid at once, but does not pay it', async () => {
  const [kopi, kurir] = [await addItem(), await addItem('Kurir', 'service')];
  const owner = auth;
  auth = { ...owner, role: 'manager' };
  const draft = await draftBill({ [kopi]: ['1', '100'] }, now());
  expect(result(await postBill(draft))).toEqual([403, 'forbidden']);
  // On credit no money moves, so a manager can post it.
  await buy({ [kurir]: ['1', '100'] });
  auth = { ...owner, role: 'accountant' };
  expect((await postBill(draft)).statusCode).toBe(403);
  auth = owner;
  expect((await postBill(draft)).statusCode).toBe(200);
  auth = { ...owner, role: 'manager' };
  expect((await reverseBill(draft)).statusCode).toBe(403);
});

test('posting waits for a change of the PPN dates that is being saved', async () => {
  await register('2000-01-01');
  const draft = await draftBill({ [await addItem()]: ['1', '10000'] }, now(), ppn);
  let posting: ReturnType<typeof postBill> | undefined;
  await inTenant(async (tx) => {
    await tx.execute(sql`UPDATE tenants SET tax_registered_from = NULL WHERE id = ${auth.tenantId}`);
    posting = postBill(draft);
    await Promise.race([posting, new Promise((resolve) => setTimeout(resolve, 500))]);
  });
  expect((await posting)?.json()).toMatchObject({ code: 'not_registered' });
});

test('companies cannot use the items, methods, warehouses or accounts of another', async () => {
  const [kopi, kurir] = [await addItem(), await addItem('Kurir', 'service')];
  const theirs = { kopi, kurir, method: transfer, warehouse: shop, account: await expenseAccount() };
  await newCompany();
  const [own, service] = [await addItem(), await addItem('Kurir', 'service')];
  const refused = async (...args: Parameters<typeof billBody>) =>
    (await send('POST', 'supplier-bills', await billBody(...args))).statusCode;
  expect(await refused({ [theirs.kurir]: ['1', '1'] })).toBe(422);
  expect(await refused({ [own]: ['1', '1'] }, { ...now(), methodId: theirs.method })).toBe(422);
  expect(await refused({ [own]: ['1', '1'] }, { ...now(), warehouseId: theirs.warehouse })).toBe(422);
  expect(await refused({ [service]: ['1', '1', theirs.account] })).toBe(422);
});
