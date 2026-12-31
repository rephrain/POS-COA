import { randomUUID } from 'node:crypto';
import { items, taxCodes, warehouses, withTenant } from '@pos/db';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import { Decimal, type Stock, type StockMovement } from '@pos/shared';
import { sql } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Auth } from '../src/app.ts';
import { AppError } from '../src/errors.ts';
import { moveStock, type StockLine } from '../src/modules/inventory/stock.ts';
import { createApp } from './helpers.ts';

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

async function newCompany(): Promise<void> {
  auth = { ...(await createTenant(database.db)), role: 'owner' };
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  [taxCodeId, shop, store] = [randomUUID(), randomUUID(), randomUUID()];
  await inTenant(async (tx) => {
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

const line = (itemId: string, quantity: string, value?: string, warehouseId = shop): StockLine => ({
  sourceLineId: randomUUID(),
  itemId,
  warehouseId,
  quantity,
  ...(value !== undefined && { value }),
});
/** Moves stock in a transaction of its own, and returns the values as text. */
const move = async (...lines: StockLine[]) =>
  (await inTenant((tx) => moveStock(tx, auth, 'test', lines))).map((value) => value.toFixed());
const refusal = (work: Promise<unknown>) =>
  work.then(
    () => 'allowed',
    (error: unknown) => (error instanceof AppError ? error.code : String(error)),
  );

const balances = async () => {
  const { rows } = await inTenant((tx) =>
    tx.execute<{ item: string; warehouse: string; quantity: string; value: string }>(sql`
      SELECT item_id AS item, warehouse_id AS warehouse, quantity, total_value AS value
      FROM stock_balances WHERE quantity <> 0 ORDER BY item_id, warehouse_id`),
  );
  return rows;
};
const sums = async () => {
  const { rows } = await inTenant((tx) =>
    tx.execute<{ item: string; warehouse: string; quantity: string; value: string }>(sql`
      SELECT item_id AS item, warehouse_id AS warehouse, sum(qty) AS quantity, sum(value) AS value
      FROM stock_movements GROUP BY 1, 2 HAVING sum(qty) <> 0 OR sum(value) <> 0
      ORDER BY item_id, warehouse_id`),
  );
  return rows;
};
const balanceOf = async (item: string, warehouse = shop) => {
  const row = (await balances()).find((b) => b.item === item && b.warehouse === warehouse);
  return [new Decimal(row?.quantity ?? 0).toFixed(), new Decimal(row?.value ?? 0).toFixed()];
};

test('stock goes out at the moving average, and the last units take what is left', async () => {
  const kopi = await addItem();
  expect(await move(line(kopi, '10', '1000'))).toEqual(['1000']);
  expect(await move(line(kopi, '5', '800'))).toEqual(['800']);
  expect(await balanceOf(kopi)).toEqual(['15', '1800']);
  expect(await move(line(kopi, '-3'))).toEqual(['-360']);
  // 1,440 / 12 = 120 each, so a new price moves the average to 1,740 / 14.
  expect(await move(line(kopi, '2', '300'))).toEqual(['300']);
  expect(await move(line(kopi, '-1'))).toEqual(['-124']);
  expect(await move(line(kopi, '-13'))).toEqual(['-1616']);
  expect(await balanceOf(kopi)).toEqual(['0', '0']);
});

test('no rounding difference stays behind', async () => {
  const kopi = await addItem();
  await move(line(kopi, '3', '100'));
  expect(await move(line(kopi, '-1'))).toEqual(['-33']);
  expect(await move(line(kopi, '-1'))).toEqual(['-34']);
  expect(await move(line(kopi, '-1'))).toEqual(['-33']);
  expect(await balances()).toEqual([]);
});

test('lines of one document see the ones before them', async () => {
  const kopi = await addItem();
  const lines = [line(kopi, '4', '400'), line(kopi, '-1'), line(kopi, '1', '200'), line(kopi, '-4')];
  expect(await move(...lines)).toEqual(['400', '-100', '200', '-500']);
  expect(await balances()).toEqual([]);
});

test('warehouses keep their own average, and a transfer keeps its value', async () => {
  const kopi = await addItem();
  await move(line(kopi, '10', '1000'), line(kopi, '10', '3000', store));
  expect(await move(line(kopi, '-5'))).toEqual(['-500']);
  const id = randomUUID();
  const [out, back] = [line(kopi, '-5'), line(kopi, '5', '500', store)];
  await move({ ...out, sourceLineId: id }, { ...back, sourceLineId: id });
  expect(await balanceOf(kopi)).toEqual(['0', '0']);
  expect(await balanceOf(kopi, store)).toEqual(['15', '3500']);
});

test('more than is in stock is refused, and then nothing of the document moves', async () => {
  const [kopi, teh] = [await addItem(), await addItem('Teh')];
  await move(line(kopi, '2.5', '100'), line(teh, '1', '50'));
  const work = move(line(teh, '-1'), line(kopi, '-2.5001'));
  await expect(work).rejects.toMatchObject({
    status: 422,
    code: 'insufficient_stock',
    message: 'Not enough stock of Kopi: 2.5 left',
    details: { itemId: kopi, warehouseId: shop, available: '2.5000' },
  });
  expect(await balanceOf(teh)).toEqual(['1', '50']);
  expect(await refusal(move(line(await addItem('Baru'), '-1')))).toBe('insufficient_stock');
  // Stock elsewhere does not count.
  expect(await refusal(move(line(kopi, '-1', undefined, store)))).toBe('insufficient_stock');
});

test('a price difference changes only the value, while there is stock', async () => {
  const kopi = await addItem();
  await move(line(kopi, '4', '400'));
  await move(line(kopi, '0', '-40'));
  expect(await balanceOf(kopi)).toEqual(['4', '360']);
  expect(await refusal(move(line(kopi, '0', '-361')))).toBe('stock_value');
  await move(line(kopi, '-4'));
  expect(await refusal(move(line(kopi, '0', '1')))).toBe('stock_value');
});

test('a receipt can be undone at its own cost, unless that no longer fits', async () => {
  const kopi = await addItem();
  await move(line(kopi, '1', '100'), line(kopi, '1', '300'));
  expect(await move(line(kopi, '-1', '-300'))).toEqual(['-300']);
  expect(await balanceOf(kopi)).toEqual(['1', '100']);
  // Taking out the last unit for less would leave value without stock, and for more is too much.
  expect(await refusal(move(line(kopi, '-1', '-60')))).toBe('stock_value');
  expect(await refusal(move(line(kopi, '-1', '-101')))).toBe('stock_value');
});

test('a document line moves stock only once', async () => {
  const kopi = await addItem();
  const receipt = line(kopi, '1', '100');
  await move(receipt);
  expect(await refusal(move(receipt))).toBe('duplicate');
  expect(await balanceOf(kopi)).toEqual(['1', '100']);
});

test('only stock items of the company, in an active warehouse of the company', async () => {
  const kopi = await addItem();
  expect(await refusal(move(line(await addItem('Jasa', 'service'), '1', '1')))).toBe('not_stock');
  expect(await refusal(move(line(randomUUID(), '1', '1')))).toBe('not_stock');
  expect(await refusal(move(line(kopi, '1', '1', randomUUID())))).toBe('invalid_reference');
  const theirs = shop;
  await newCompany();
  expect(await refusal(move(line(kopi, '1', '1')))).toBe('not_stock');
  expect(await refusal(move(line(await addItem(), '1', '1', theirs)))).toBe('invalid_reference');
});

test.each([
  ['stock coming in without a value', '1', undefined, 'valued at the average'],
  ['a value that is not rounded', '1', '1.5', 'rounded to 0 decimals'],
  ['too fine a quantity', '0.00001', '1', 'up to 4 decimals'],
  ['opposite directions', '1', '-1', 'the same way'],
  ['no change at all', '0', '0', 'Failed query'],
])('mistakes of the code are caught: %s', async (_name, quantity, value, message) => {
  await expect(move(line(await addItem(), quantity, value))).rejects.toThrow(message);
});

// Each is one movement, for one of two items in one of two warehouses.
const action = fc.record({
  item: fc.nat(1),
  warehouse: fc.nat(1),
  units: fc.integer({ min: 1, max: 200_000 }),
  /** For stock coming in. Null takes stock out. */
  value: fc.option(fc.integer({ min: 0, max: 1_000_000 }), { freq: 2 }),
});

test('random movements: balances are the sum of the movements, exact and never negative', async () => {
  await fc.assert(
    fc.property(fc.array(action, { minLength: 1, maxLength: 25 }), async (actions) => {
      const ids = [await addItem(), await addItem()];
      const places = [shop, store];
      const model = new Map<string, { quantity: Decimal; value: Decimal }>();
      for (const { item, warehouse, units, value } of actions) {
        const [itemId, place] = [ids[item] ?? '', places[warehouse] ?? ''];
        const key = `${itemId} ${place}`;
        const held = model.get(key) ?? { quantity: new Decimal(0), value: new Decimal(0) };
        const quantity = new Decimal(units).div(10_000);
        if (value !== null) {
          await move(line(itemId, quantity.toFixed(), value.toString(), place));
          model.set(key, { quantity: held.quantity.plus(quantity), value: held.value.plus(value) });
          continue;
        }
        const work = move(line(itemId, quantity.negated().toFixed(), undefined, place));
        if (quantity.gt(held.quantity)) {
          expect(await refusal(work)).toBe('insufficient_stock');
          continue;
        }
        const cost = new Decimal((await work)[0] ?? 0).negated();
        const left = { quantity: held.quantity.minus(quantity), value: held.value.minus(cost) };
        if (left.quantity.isZero()) expect(left.value.toFixed()).toBe('0');
        // Within half a rupiah of the exact average cost.
        else expect(held.value.times(quantity).div(held.quantity).minus(cost).abs().lte(0.5)).toBe(true);
        expect(left.value.gte(0)).toBe(true);
        model.set(key, left);
      }
      for (const [key, { quantity, value }] of model) {
        const [itemId = '', place] = key.split(' ');
        expect(await balanceOf(itemId, place)).toEqual([quantity.toFixed(), value.toFixed()]);
      }
      expect(await balances()).toEqual(await sums());
    }),
    { numRuns: 30 },
  );
});

test('concurrent movements: none is lost, sold twice or deadlocked', async () => {
  const ids = await Promise.all(['A', 'B', 'C', 'D'].map((name) => addItem(name)));
  // Every document has several items in its own order, and the first ones create the balances.
  const documents = await fc.sample(
    fc.array(action, { minLength: 2, maxLength: 6 }).chain((actions) =>
      fc.shuffledSubarray(ids, { minLength: 2 }).map((order) =>
        actions.map(({ warehouse, units, value }, index) =>
          line(
            order[index % order.length] ?? '',
            new Decimal(units).div(value === null ? -10_000 : 10_000).toFixed(),
            value?.toString(),
            warehouse === 0 ? shop : store,
          ),
        ),
      ),
    ),
    { numRuns: 300 },
  );
  const outcomes = await Promise.all(
    documents.map(async (lines) => ({ lines, outcome: await refusal(move(...lines)) })),
  );
  // A deadlock or a broken constraint would show here by its own message.
  expect(new Set(outcomes.map(({ outcome }) => outcome))).toEqual(
    new Set(['allowed', 'insufficient_stock']),
  );

  const expected = new Map<string, Decimal>();
  for (const { lines, outcome } of outcomes) {
    if (outcome !== 'allowed') continue;
    for (const { itemId, warehouseId, quantity } of lines) {
      const key = `${itemId} ${warehouseId}`;
      expected.set(key, (expected.get(key) ?? new Decimal(0)).plus(quantity));
    }
  }
  const after = await balances();
  expect(after).toEqual(await sums());
  expect(Object.fromEntries(after.map((b) => [`${b.item} ${b.warehouse}`, b.quantity]))).toEqual(
    Object.fromEntries(
      [...expected].filter(([, n]) => !n.isZero()).map(([key, n]) => [key, n.toFixed(4)]),
    ),
  );
});

test('the last unit is sold once, however many try', async () => {
  const kopi = await addItem();
  await move(line(kopi, '1', '100'));
  const outcomes = await Promise.all(Array.from({ length: 20 }, () => refusal(move(line(kopi, '-1')))));
  expect(outcomes.filter((outcome) => outcome === 'allowed')).toHaveLength(1);
  expect(new Set(outcomes)).toEqual(new Set(['allowed', 'insufficient_stock']));
});

test('the database refuses changed movements and impossible balances', async () => {
  const kopi = await addItem();
  await move(line(kopi, '1', '100'));
  const attempt = (statement: string) =>
    inTenant((tx) => tx.execute(sql.raw(statement))).then(
      () => 'allowed',
      (error: unknown) => String((error as Error).cause),
    );
  for (const statement of [
    'UPDATE stock_movements SET qty = 2',
    'DELETE FROM stock_movements',
    'TRUNCATE stock_movements',
    'DELETE FROM stock_balances',
  ]) {
    expect(await attempt(statement)).toContain('permission denied');
  }
  expect(await attempt('UPDATE stock_balances SET quantity = -1, total_value = 0')).toContain('not_negative');
  expect(await attempt(`UPDATE stock_balances SET total_value = 'NaN'`)).toContain('not_negative');
  expect(await attempt('UPDATE stock_balances SET quantity = 0')).toContain('no_residue');
  // Even the owner of the tables cannot rewrite the ledger.
  const owner = await database.owner.connect();
  try {
    await owner.query("SELECT set_config('app.tenant_id', $1, false)", [auth.tenantId]);
    for (const statement of [
      'UPDATE stock_movements SET qty = 2',
      'DELETE FROM stock_movements',
      'TRUNCATE stock_movements',
    ]) {
      await expect(owner.query(statement)).rejects.toThrow('cannot be changed');
    }
  } finally {
    owner.release(true);
  }
});

const get = (path: string) => app.inject({ url: `/api/v1${path}` });
const closeShop = () =>
  app.inject({
    method: 'PATCH',
    url: `/api/v1/warehouses/${shop}`,
    body: { name: 'Toko', active: false, version: 1 },
  });

test('a warehouse closes only when it is empty, also while stock comes in', async () => {
  const kopi = await addItem();
  await move(line(kopi, '1', '100'));
  const refused = await closeShop();
  expect([refused.statusCode, refused.json<{ code: string }>().code]).toEqual([422, 'warehouse_in_use']);
  await move(line(kopi, '-1'));

  const [closed, received] = await Promise.all([closeShop(), refusal(move(line(kopi, '1', '100')))]);
  expect([closed.statusCode, received]).toEqual(
    closed.statusCode === 200 ? [200, 'invalid_reference'] : [422, 'allowed'],
  );
});

test('the stock list adds up the warehouses', async () => {
  const kopi = await addItem();
  const teh = await addItem('Teh');
  await addItem('Jasa', 'service');
  await move(line(kopi, '2', '300'), line(kopi, '1', '200', store));
  const { items: found } = (await get('/stock')).json<{ items: Stock[] }>();
  expect(found).toHaveLength(2);
  expect(found.find(({ itemId }) => itemId === kopi)).toMatchObject({
    name: 'Kopi',
    quantity: '3.0000',
    value: '500.0000',
    averageCost: '166.6667',
    warehouses: [
      { id: store, name: 'Gudang', quantity: '1.0000', value: '200.0000' },
      { id: shop, name: 'Toko', quantity: '2.0000', value: '300.0000' },
    ],
  });
  expect(found.find(({ itemId }) => itemId === teh)).toMatchObject({
    quantity: '0.0000',
    averageCost: null,
    warehouses: [],
  });
  expect((await get('/stock?q=teh')).json<{ items: Stock[] }>().items).toHaveLength(1);
  const first = (await get('/stock?limit=1')).json<{ items: Stock[]; nextCursor: string }>();
  const second = (await get(`/stock?limit=1&cursor=${first.nextCursor}`)).json<{ items: Stock[] }>();
  expect([...first.items, ...second.items].map(({ itemId }) => itemId).sort()).toEqual([kopi, teh].sort());
});

test('the stock card shows the balance after each movement, newest first', async () => {
  const kopi = await addItem();
  await move(line(kopi, '3', '300'), line(kopi, '9', '900', store));
  await move(line(kopi, '-1'));
  await move(line(kopi, '-2'));
  type Page = { items: StockMovement[]; nextCursor: string | null };
  const card = async (query = '') => (await get(`/stock/${kopi}/movements${query}`)).json<Page>();
  const show = ({ items: rows }: Page) =>
    rows.map((m) => [m.warehouse, m.quantity, m.value, m.balanceQuantity, m.balanceValue].join(' '));
  const all = [
    'Toko -2.0000 -200.0000 0.0000 0.0000',
    'Toko -1.0000 -100.0000 2.0000 200.0000',
    'Gudang 9.0000 900.0000 9.0000 900.0000',
    'Toko 3.0000 300.0000 3.0000 300.0000',
  ];
  expect(show(await card())).toEqual(all);
  // A later page still counts the movements that are not on it.
  const first = await card('?limit=2');
  expect(show(first)).toEqual(all.slice(0, 2));
  expect(show(await card(`?limit=2&cursor=${first.nextCursor ?? ''}`))).toEqual(all.slice(2));
  expect((await card('?to=2000-01-01')).items).toEqual([]);
  const { rows } = await inTenant((tx) =>
    tx.execute<{ today: string }>(sql`SELECT (now() AT TIME ZONE 'Asia/Jakarta')::date::text AS today`),
  );
  expect((await card()).items[0]?.date).toBe(rows[0]?.today);
});

test('another company and cashiers see no stock', async () => {
  const kopi = await addItem();
  await move(line(kopi, '1', '100'));
  const owner = auth;
  auth = { ...owner, role: 'accountant' };
  expect((await get('/stock')).statusCode).toBe(200);
  auth = { ...owner, role: 'cashier' };
  expect((await get('/stock')).statusCode).toBe(403);
  expect((await get(`/stock/${kopi}/movements`)).statusCode).toBe(403);
  await newCompany();
  expect((await get('/stock')).json()).toMatchObject({ items: [] });
  expect((await get(`/stock/${kopi}/movements`)).statusCode).toBe(404);
  expect(await balances()).toEqual([]);
});
