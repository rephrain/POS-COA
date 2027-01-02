import { randomUUID } from 'node:crypto';
import { items, periods, taxCodes, warehouses, withTenant } from '@pos/db';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import { Decimal, type StockCount, type Transfer } from '@pos/shared';
import { sql } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Auth } from '../src/app.ts';
import { post } from '../src/modules/accounting/posting/engine.ts';
import { createAccountingSetup } from '../src/modules/accounting/template.ts';
import { moveStock } from '../src/modules/inventory/stock.ts';
import { checkBooks, checkReports, createApp } from './helpers.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof createApp>>;
let auth: Auth;
let taxCodeId: string;
let shop: string;
let store: string;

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
  [taxCodeId, shop, store] = [randomUUID(), randomUUID(), randomUUID()];
  await inTenant(async (tx) => {
    await createAccountingSetup(tx, auth, 'en');
    await tx.insert(periods).values({ ...owned, startsOn: '2000-01-01', endsOn: '2099-12-31' });
    await tx.insert(taxCodes).values({ ...owned, id: taxCodeId, name: 'x', rate: '0', inclusive: false });
    await tx.insert(warehouses).values([
      { ...owned, id: shop, name: 'Toko' },
      { ...owned, id: store, name: 'Gudang' },
    ]);
  });
}
beforeEach(newCompany);

async function addItem(name = 'Kopi', kind: 'stock' | 'service' = 'stock'): Promise<string> {
  const id = randomUUID();
  const item = { id, kind, name, sku: id, price: '0', taxCodeId };
  await inTenant((tx) =>
    tx.insert(items).values({ ...item, tenantId: auth.tenantId, createdBy: auth.userId }),
  );
  return id;
}

/** Stands in for a goods receipt, or for a sale when the quantity is negative. */
const trade = (itemId: string, quantity: string, value?: string, warehouseId = shop) =>
  inTenant(async (tx) => {
    const id = randomUUID();
    const line = { sourceLineId: id, itemId, warehouseId, quantity, ...(value && { value }) };
    if (value) {
      await moveStock(tx, auth, 'goods_receipt', [line]);
      await post(tx, auth, 'goods_receipt', { cost: value }, { id });
      return;
    }
    const [cost] = await moveStock(tx, auth, 'sale', [line]);
    // Any event that credits Inventory by the cost will do.
    await post(tx, auth, 'stock_count', { loss: cost?.negated() ?? '0', gain: '0' }, { id });
  });

type Path = 'stock-counts' | 'transfers';
const send = (
  method: 'GET' | 'POST' | 'PATCH',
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

const countBody = (counted: Record<string, string>, change: object = {}) => ({
  warehouseId: shop,
  note: 'Akhir bulan',
  lines: Object.entries(counted).map(([itemId, countedQty]) => ({ itemId, countedQty })),
  ...change,
});
const transferBody = (moved: Record<string, string>, change: object = {}) => ({
  fromWarehouseId: shop,
  toWarehouseId: store,
  note: null,
  lines: Object.entries(moved).map(([itemId, qty]) => ({ itemId, qty })),
  ...change,
});
async function draft<T extends StockCount | Transfer>(path: Path, body: object): Promise<T> {
  const response = await send('POST', path, body);
  expect(response.statusCode, response.body).toBe(201);
  return response.json<T>();
}
const draftCount = (counted: Record<string, string>, change?: object) =>
  draft<StockCount>('stock-counts', countBody(counted, change));
const draftTransfer = (moved: Record<string, string>, change?: object) =>
  draft<Transfer>('transfers', transferBody(moved, change));
const postIt = (path: Path, { id, version }: StockCount | Transfer, key?: string) =>
  send('POST', `${path}/${id}/post`, { version }, key);
const reverseIt = (path: Path, { id }: StockCount | Transfer, key?: string) =>
  send('POST', `${path}/${id}/reverse`, {}, key);

const stock = async (itemId: string, warehouseId = shop) => {
  const [row] = await query<{ stock: string }>(`
    SELECT trim_scale(quantity) || ' worth ' || trim_scale(total_value) AS stock FROM stock_balances
    WHERE item_id = '${itemId}' AND warehouse_id = '${warehouseId}'`);
  return row?.stock ?? 'none';
};
/** Balances by role, positive for debit. */
const ledger = async () => {
  const rows = await query<{ role: string; balance: string }>(`
    SELECT r.role, trim_scale(sum(l.debit - l.credit))::text AS balance
    FROM journal_lines l JOIN account_roles r ON r.account_id = l.account_id
    GROUP BY r.role HAVING sum(l.debit - l.credit) <> 0`);
  return Object.fromEntries(rows.map(({ role, balance }) => [role, balance]));
};
async function expectInventoryToMatch(): Promise<void> {
  const [row] = await query<{ value: string }>(
    'SELECT trim_scale(coalesce(sum(total_value), 0))::text AS value FROM stock_balances',
  );
  expect((await ledger()).INVENTORY ?? '0').toBe(row?.value);
}
const today = async () =>
  (await query<{ d: string }>(`SELECT (now() AT TIME ZONE 'Asia/Jakarta')::date::text AS d`))[0]?.d ?? '';

// --- Counts

test('a count posts its losses and gains at average cost, and can be reversed', async () => {
  const [kopi, teh, gula] = [await addItem(), await addItem('Teh'), await addItem('Gula')];
  await trade(kopi, '10', '1000');
  await trade(teh, '4', '200');
  await trade(gula, '3', '90');
  const count = await draftCount({ [kopi]: '7', [teh]: '5', [gula]: '3' });
  expect(count).toMatchObject({ status: 'draft', number: null, warehouseId: shop, note: 'Akhir bulan' });
  expect(count.lines).toMatchObject([
    { name: 'Kopi', expectedQty: '10.0000', countedQty: '7.0000' },
    { name: 'Teh', expectedQty: '4.0000', countedQty: '5.0000' },
    { name: 'Gula', expectedQty: '3.0000', countedQty: '3.0000' },
  ]);
  expect(await stock(kopi)).toBe('10 worth 1000');

  const date = await today();
  const posted = (await postIt('stock-counts', count)).json<StockCount>();
  expect(posted).toMatchObject({
    status: 'posted',
    number: `CNT-${date.slice(0, 4)}-000001`,
    docDate: date,
    lines: count.lines,
  });
  expect([await stock(kopi), await stock(teh), await stock(gula)]).toEqual([
    '7 worth 700',
    '5 worth 250',
    '3 worth 90',
  ]);
  expect(await ledger()).toEqual({ INVENTORY: '1040', GRNI: '-1290', SHRINKAGE: '250' });
  const entries = await query(`SELECT memo, entry_date::text AS date FROM journal_entries
    WHERE source_type = 'stock_count'`);
  expect(entries).toEqual([{ memo: `${posted.number ?? ''}: Akhir bulan`, date }]);

  const reversal = await reverseIt('stock-counts', posted);
  expect(reversal.statusCode).toBe(201);
  expect(reversal.json()).toMatchObject({
    status: 'posted',
    number: `CNT-${date.slice(0, 4)}-000002`,
    reversesId: count.id,
    note: `Reversal of ${posted.number ?? ''}`,
    lines: [],
  });
  expect([await stock(kopi), await stock(teh)]).toEqual(['10 worth 1000', '4 worth 200']);
  expect(await ledger()).toEqual({ INVENTORY: '1290', GRNI: '-1290' });
  expect(result(await reverseIt('stock-counts', posted))).toEqual([422, 'not_reversible']);
  expect(result(await reverseIt('stock-counts', reversal.json<StockCount>()))).toEqual([
    422,
    'not_reversible',
  ]);
});

test('sales between counting and posting are not undone', async () => {
  const kopi = await addItem();
  await trade(kopi, '10', '1000');
  const count = await draftCount({ [kopi]: '9' });
  await trade(kopi, '-2');
  expect((await postIt('stock-counts', count)).statusCode).toBe(200);
  expect(await stock(kopi)).toBe('7 worth 700');
  await expectInventoryToMatch();
});

test('editing a count compares only the numbers that changed with the stock now', async () => {
  const [kopi, teh] = [await addItem(), await addItem('Teh')];
  await trade(kopi, '10', '1000');
  await trade(teh, '10', '1000');
  const count = await draftCount({ [kopi]: '9', [teh]: '9' });
  await trade(kopi, '-2');
  await trade(teh, '-2');
  const edit = (change: object, version: number) =>
    send('PATCH', `stock-counts/${count.id}`, { ...countBody({}, change), version });
  const lines = [
    { itemId: teh, countedQty: '8' },
    { itemId: kopi, countedQty: '9.0' },
  ];
  const edited = await edit({ lines }, 1);
  expect(edited.json<StockCount>().lines).toMatchObject([
    { name: 'Teh', expectedQty: '8.0000', countedQty: '8.0000' },
    { name: 'Kopi', expectedQty: '10.0000', countedQty: '9.0000' },
  ]);
  expect(result(await edit({ lines }, 1))).toEqual([409, 'stale_version']);
  // In another warehouse, every number is new.
  const moved = await edit({ lines, warehouseId: store }, 2);
  expect(moved.json<StockCount>().lines.map((line) => line.expectedQty)).toEqual(['0.0000', '0.0000']);
});

test('a count without differences posts no journal entry', async () => {
  const kopi = await addItem();
  await trade(kopi, '2', '100');
  const count = await draftCount({ [kopi]: '2' });
  const before = await ledger();
  const posted = (await postIt('stock-counts', count)).json<StockCount>();
  expect(posted.status).toBe('posted');
  expect(await ledger()).toEqual(before);
  expect((await reverseIt('stock-counts', posted)).statusCode).toBe(201);
  expect(await stock(kopi)).toBe('2 worth 100');
});

test('stock found when none is left takes the last known cost, and needs one', async () => {
  const kopi = await addItem();
  const count = await draftCount({ [kopi]: '3' });
  const refused = await postIt('stock-counts', count);
  expect(result(refused)).toEqual([422, 'no_cost']);
  expect(refused.json<{ message: string }>().message).toContain('Kopi has no cost yet');
  // Known from another warehouse, where it is sold out too.
  await trade(kopi, '2', '250', store);
  await trade(kopi, '-2', undefined, store);
  expect((await postIt('stock-counts', count)).statusCode).toBe(200);
  expect(await stock(kopi)).toBe('3 worth 375');
  await expectInventoryToMatch();
});

test('a count is refused when more is missing than there is by now', async () => {
  const kopi = await addItem();
  await trade(kopi, '10', '1000');
  const count = await draftCount({ [kopi]: '4' });
  await trade(kopi, '-5');
  expect(result(await postIt('stock-counts', count))).toEqual([422, 'insufficient_stock']);
  expect(await stock(kopi)).toBe('5 worth 500');
  expect((await send('GET', 'stock-counts')).json()).toMatchObject({ items: [{ status: 'draft' }] });
});

test('nothing moves when the month is closed', async () => {
  const kopi = await addItem();
  await trade(kopi, '10', '1000');
  const count = await draftCount({ [kopi]: '9' });
  await query(`UPDATE periods SET status = 'closed'`);
  expect(result(await postIt('stock-counts', count))).toEqual([422, 'period_closed']);
  expect(await stock(kopi)).toBe('10 worth 1000');
});

// --- Transfers

test('a transfer keeps the value, posts no journal, and can be reversed', async () => {
  const [kopi, teh] = [await addItem(), await addItem('Teh')];
  await trade(kopi, '3', '100');
  await trade(kopi, '1', '500', store);
  await trade(teh, '2', '50');
  const before = await ledger();
  const transfer = await draftTransfer({ [kopi]: '2', [teh]: '2' });
  const posted = (await postIt('transfers', transfer)).json<Transfer>();
  expect(posted).toMatchObject({ status: 'posted', docDate: await today() });
  expect(posted.number).toMatch(/^STF-\d{4}-000001$/);
  expect([await stock(kopi), await stock(kopi, store)]).toEqual(['1 worth 33', '3 worth 567']);
  expect([await stock(teh), await stock(teh, store)]).toEqual(['0 worth 0', '2 worth 50']);
  expect(await ledger()).toEqual(before);
  await expectInventoryToMatch();

  expect((await reverseIt('transfers', posted)).statusCode).toBe(201);
  expect([await stock(kopi), await stock(kopi, store)]).toEqual(['3 worth 100', '1 worth 500']);
  expect([await stock(teh), await stock(teh, store)]).toEqual(['2 worth 50', '0 worth 0']);
});

test('a transfer needs the stock, and so does its reversal', async () => {
  const kopi = await addItem();
  await trade(kopi, '3', '300');
  expect(result(await postIt('transfers', await draftTransfer({ [kopi]: '3.5' })))).toEqual([
    422,
    'insufficient_stock',
  ]);
  const posted = (await postIt('transfers', await draftTransfer({ [kopi]: '3' }))).json<Transfer>();
  await trade(kopi, '-1', undefined, store);
  expect(result(await reverseIt('transfers', posted))).toEqual([422, 'insufficient_stock']);
  expect(await stock(kopi, store)).toBe('2 worth 200');
});

test('a draft transfer can be changed', async () => {
  const [kopi, teh] = [await addItem(), await addItem('Teh')];
  const { id } = await draftTransfer({ [kopi]: '1' });
  const change = { fromWarehouseId: store, toWarehouseId: shop, note: 'Balik', version: 1 };
  const edited = await send('PATCH', `transfers/${id}`, transferBody({ [teh]: '4' }, change));
  expect(edited.json()).toMatchObject({
    fromWarehouseId: store,
    toWarehouseId: shop,
    note: 'Balik',
    version: 2,
    lines: [{ itemId: teh, name: 'Teh', qty: '4.0000' }],
  });
  const [audit] = await query<{ before: unknown; after: unknown }>(
    `SELECT before, after FROM audit_log WHERE action = 'update'`,
  );
  expect(audit).toMatchObject({
    before: { fromWarehouseId: shop, note: null, lines: [{ itemId: kopi }] },
    after: { fromWarehouseId: store, note: 'Balik', lines: [{ itemId: teh, qty: '4' }] },
  });
});

// --- Both

const PATHS = ['stock-counts', 'transfers'] as const;
const bodyFor = (path: Path, lines: Record<string, string>, change: object = {}) =>
  path === 'transfers' ? transferBody(lines, change) : countBody(lines, change);

test.each(PATHS)('%s: a repeated request posts once, and a posted document is final', async (path) => {
  const kopi = await addItem();
  await trade(kopi, '5', '500');
  const document = await draft(path, bodyFor(path, { [kopi]: '1' }));
  const responses = await Promise.all([
    postIt(path, document, 'same'),
    postIt(path, document, 'same'),
    postIt(path, document, 'other'),
  ]);
  expect(responses.map(({ statusCode }) => statusCode).sort()).toEqual(
    // The third either lost, or came first and made both others lose.
    responses[0].statusCode === 200 ? [200, 200, 422] : [200, 422, 422],
  );
  expect(await stock(kopi)).toBe(path === 'transfers' ? '4 worth 400' : '1 worth 100');
  const edit = await send('PATCH', `${path}/${document.id}`, {
    ...bodyFor(path, { [kopi]: '2' }),
    version: 2,
  });
  expect(result(edit)).toEqual([422, 'not_draft']);

  const undone = await Promise.all([reverseIt(path, document), reverseIt(path, document)]);
  expect(undone.map(({ statusCode }) => statusCode).sort()).toEqual([201, 422]);
  expect(await stock(kopi)).toBe('5 worth 500');
});

test.each(PATHS)('%s: invalid documents are refused', async (path) => {
  const kopi = await addItem();
  const refused = async (body: object) => result(await send('POST', path, body));
  const quantity = path === 'transfers' ? 'qty' : 'countedQty';
  const line = { itemId: kopi, [quantity]: '1' };
  expect(await refused(bodyFor(path, {}))).toEqual([400, 'validation']);
  expect(await refused(bodyFor(path, {}, { lines: [line, line] }))).toEqual([400, 'validation']);
  expect(await refused(bodyFor(path, { [kopi]: '-1' }))).toEqual([400, 'validation']);
  expect(await refused(bodyFor(path, { [kopi]: '0.00001' }))).toEqual([400, 'validation']);
  expect(await refused(bodyFor(path, { [randomUUID()]: '1' }))).toEqual([422, 'not_stock']);
  const service = await addItem('Jasa', 'service');
  expect(await refused(bodyFor(path, { [service]: '1' }))).toEqual([422, 'not_stock']);
  if (path === 'transfers') {
    expect(await refused(transferBody({ [kopi]: '0' }))).toEqual([400, 'validation']);
    expect(await refused(transferBody({ [kopi]: '1' }, { toWarehouseId: shop }))).toEqual([
      400,
      'validation',
    ]);
  }
  await query(`UPDATE warehouses SET active = false WHERE id = '${shop}'`);
  expect(await refused(bodyFor(path, { [kopi]: '1' }))).toEqual([422, 'invalid_reference']);
});

test.each(PATHS)('%s: managers change, accountants look, cashiers see nothing', async (path) => {
  const kopi = await addItem();
  const document = await draft(path, bodyFor(path, { [kopi]: '1' }));
  const owner = auth;
  for (const [role, read, write] of [
    ['manager', 200, 201],
    ['accountant', 200, 403],
    ['cashier', 403, 403],
  ] as const) {
    auth = { ...owner, role };
    expect((await send('GET', path)).statusCode).toBe(read);
    expect((await send('POST', path, bodyFor(path, { [kopi]: '1' }))).statusCode).toBe(write);
    if (write === 201) continue;
    expect((await postIt(path, document)).statusCode).toBe(403);
    expect((await reverseIt(path, document)).statusCode).toBe(403);
  }
});

test.each(PATHS)('%s: another company sees and changes nothing', async (path) => {
  const kopi = await addItem();
  await trade(kopi, '5', '500');
  const document = await draft(path, bodyFor(path, { [kopi]: '1' }));
  const theirs = { shop, store };
  await newCompany();
  expect((await send('GET', path)).json()).toMatchObject({ items: [] });
  expect((await postIt(path, document)).statusCode).toBe(404);
  expect((await reverseIt(path, document)).statusCode).toBe(404);
  const own = await addItem();
  const edit = { ...bodyFor(path, { [own]: '1' }), version: 1 };
  expect((await send('PATCH', `${path}/${document.id}`, edit)).statusCode).toBe(404);
  expect(result(await send('POST', path, bodyFor(path, { [kopi]: '1' })))).toEqual([422, 'not_stock']);
  const elsewhere = { warehouseId: theirs.shop, fromWarehouseId: theirs.shop, toWarehouseId: theirs.store };
  expect(result(await send('POST', path, bodyFor(path, { [own]: '1' }, elsewhere)))).toEqual([
    422,
    'invalid_reference',
  ]);
});

test.each(PATHS)('%s: listed newest first, searched and paged', async (path) => {
  const kopi = await addItem();
  for (const note of ['Satu', 'Dua', 'Tiga']) await draft(path, bodyFor(path, { [kopi]: '1' }, { note }));
  type Page = { items: { note: string; lines: object[] }[]; nextCursor: string };
  const page = async (search: string) => (await send('GET', `${path}?${search}`)).json<Page>();
  const first = await page('limit=2');
  expect(first.items.map(({ note }) => note)).toEqual(['Tiga', 'Dua']);
  expect(first.items[0]?.lines).toHaveLength(1);
  const rest = await page(`limit=2&cursor=${first.nextCursor}`);
  expect(rest.items.map(({ note }) => note)).toEqual(['Satu']);
  expect((await page('q=DUA')).items).toHaveLength(1);
  expect((await page('to=2000-01-01')).items).toEqual([]);
});

test.each([
  ['stock_counts', 'stock_count_lines', 'stock-counts'],
  ['transfers', 'transfer_lines', 'transfers'],
] as const)('%s: the database protects posted documents and their lines', async (table, lines, path) => {
  const kopi = await addItem();
  await trade(kopi, '5', '500');
  const document = await draft(path, bodyFor(path, { [kopi]: '1' }));
  expect((await postIt(path, document)).statusCode).toBe(200);
  const other = await draft(path, bodyFor(path, { [kopi]: '1' }));
  // As the owner of the tables, whom no missing permission stops.
  const owner = await database.owner.connect();
  try {
    await owner.query("SELECT set_config('app.tenant_id', $1, false)", [auth.tenantId]);
    const columns = path === 'transfers' ? ['qty', '1'] : ['expected_qty, counted_qty', '1, 1'];
    for (const statement of [
      `UPDATE ${table} SET note = 'x' WHERE id = '${document.id}'`,
      `DELETE FROM ${table} WHERE id = '${document.id}'`,
      `TRUNCATE ${table} CASCADE`,
      `UPDATE ${lines} SET line_no = 9 WHERE parent_id = '${document.id}'`,
      `DELETE FROM ${lines} WHERE parent_id = '${document.id}'`,
      `TRUNCATE ${lines}`,
      `INSERT INTO ${lines} (tenant_id, created_by, parent_id, line_no, item_id, ${columns[0] ?? ''})
       SELECT tenant_id, created_by, '${document.id}', 2, item_id, ${columns[1] ?? ''} FROM ${lines}`,
    ]) {
      await expect(owner.query(statement), statement).rejects.toThrow('cannot be changed');
    }
    const move = `UPDATE ${lines} SET parent_id = '${document.id}' WHERE parent_id = '${other.id}'`;
    await expect(owner.query(move)).rejects.toThrow('cannot move');
  } finally {
    owner.release(true);
  }
});

// --- The Inventory account equals the stock value

const step = fc.record({
  kind: fc.constantFrom('receive', 'sell', 'count', 'transfer', 'reverse'),
  item: fc.nat(1),
  toStore: fc.boolean(),
  units: fc.integer({ min: 1, max: 100_000 }),
  value: fc.integer({ min: 1, max: 1_000_000 }),
  pick: fc.nat(),
});

test('random events: the Inventory account equals the stock value after every one', async () => {
  let reversals = 0;
  await fc.assert(
    fc.property(fc.array(step, { minLength: 5, maxLength: 20 }), async (steps) => {
      const ids = [await addItem(), await addItem()];
      const posted: [Path, StockCount | Transfer][] = [];
      for (const { kind, item, toStore, units, value, pick } of steps) {
        const itemId = ids[item] ?? '';
        const quantity = new Decimal(units).div(10_000).toFixed();
        const [from, to] = toStore ? [shop, store] : [store, shop];
        if (kind === 'receive') await trade(itemId, quantity, value.toString(), from);
        else if (kind === 'sell') {
          await trade(itemId, `-${quantity}`, undefined, from).catch((error: unknown) => {
            expect(error).toMatchObject({ code: 'insufficient_stock' });
          });
        } else if (kind === 'reverse') {
          const [target] = posted.splice(pick % Math.max(posted.length, 1), 1);
          if (!target) continue;
          const response = await reverseIt(...target);
          if (response.statusCode === 201) reversals += 1;
          else expect(['insufficient_stock', 'stock_value']).toContain(result(response)[1]);
        } else {
          const path = kind === 'count' ? 'stock-counts' : 'transfers';
          const places = { warehouseId: from, fromWarehouseId: from, toWarehouseId: to };
          const document = await draft(path, bodyFor(path, { [itemId]: quantity }, places));
          const response = await postIt(path, document);
          if (response.statusCode === 200) posted.push([path, document]);
          else expect(['insufficient_stock', 'no_cost']).toContain(result(response)[1]);
        }
        await expectInventoryToMatch();
      }
      // Goods are bought and sold here without documents, so only the stock can be compared.
      await checkReports((path) => app.inject({ url: `/api/v1/${path}` }), [], [
        'Net sales', 'Cost of Goods Sold', 'Accounts Payable', 'Accounts Payable, Cash and Bank for purchases',
      ]);
      await checkBooks(database.db, auth.tenantId, ['Accounts Payable', 'Goods Received Not Invoiced']);
    }),
    { numRuns: 25 },
  );
  // Otherwise the test would say nothing about them.
  expect(reversals).toBeGreaterThan(0);
});

test('concurrent counts, transfers both ways and sales neither deadlock nor lose value', async () => {
  const ids = await Promise.all(['A', 'B', 'C'].map((name) => addItem(name)));
  for (const id of ids) {
    await trade(id, '100', '10007');
    await trade(id, '100', '20011', store);
  }
  const places = [
    { fromWarehouseId: shop, toWarehouseId: store, warehouseId: shop },
    { fromWarehouseId: store, toWarehouseId: shop, warehouseId: store },
  ];
  const documents: [Path, StockCount | Transfer][] = [];
  for (let i = 0; i < 40; i++) {
    const order = i % 3 === 0 ? ids : [...ids].reverse();
    const path = i % 4 === 0 ? 'stock-counts' : 'transfers';
    const quantity = path === 'transfers' ? '1.5' : '99';
    const lines = Object.fromEntries(order.map((id) => [id, quantity]));
    documents.push([path, await draft(path, bodyFor(path, lines, places[i % 2]))]);
  }
  const responses = await Promise.all([
    ...documents.map(([path, document]) => postIt(path, document).then((r) => r.statusCode)),
    ...Array.from({ length: 30 }, (_, i) => trade(ids[i % 3] ?? '', '-1').then(() => 200)),
  ]);
  expect(new Set(responses)).toEqual(new Set([200]));
  await expectInventoryToMatch();
  const [total] = await query<{ quantity: string }>(
    'SELECT trim_scale(sum(quantity))::text AS quantity FROM stock_balances',
  );
  // 600 at first, less 30 sold, and 10 counts that each miss one of all three items.
  expect(total?.quantity).toBe('540');
});
