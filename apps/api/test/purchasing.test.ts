import { randomUUID } from 'node:crypto';
import { items, periods, suppliers, taxCodes, warehouses, withTenant } from '@pos/db';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import { Decimal, type GoodsReceipt, type PurchaseOrder } from '@pos/shared';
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
let taxCodeId: string;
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
  [taxCodeId, shop, jaya] = [randomUUID(), randomUUID(), randomUUID()];
  await inTenant(async (tx) => {
    await createAccountingSetup(tx, auth, 'en');
    await tx.insert(periods).values({ ...owned, startsOn: '2000-01-01', endsOn: '2099-12-31' });
    await tx.insert(taxCodes).values({ ...owned, id: taxCodeId, name: 'x', rate: '0', inclusive: false });
    await tx.insert(warehouses).values({ ...owned, id: shop, name: 'Toko' });
    await tx.insert(suppliers).values({ ...owned, id: jaya, name: 'PT Jaya', code: 'S-1' });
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
async function addSupplier(name: string): Promise<string> {
  const id = randomUUID();
  await inTenant((tx) =>
    tx
      .insert(suppliers)
      .values({ id, name, code: `S-${id.slice(0, 8)}`, tenantId: auth.tenantId, createdBy: auth.userId }),
  );
  return id;
}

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
const make = async <T>(path: string, body: object): Promise<T> => {
  const response = await send('POST', path, body);
  expect(response.statusCode, response.body).toBe(201);
  return response.json<T>();
};

type Lines = Record<string, [quantity: string, price: string]>;
const orderBody = (lines: Lines, change: object = {}) => ({
  supplierId: jaya,
  note: null,
  lines: Object.entries(lines).map(([itemId, [qty, price]]) => ({ itemId, qty, price })),
  ...change,
});
const receiptBody = (poId: string | null, lines: Lines, change: object = {}) => ({
  poId,
  supplierId: jaya,
  warehouseId: shop,
  note: null,
  lines: Object.entries(lines).map(([itemId, [qty, cost]]) => ({ itemId, qty, cost })),
  ...change,
});
const act = ({ id, version }: PurchaseOrder, action: string, key?: string) =>
  send('POST', `purchase-orders/${id}/${action}`, { version }, key);
const getOrder = async (id: string) =>
  (await send('GET', `purchase-orders/${id}`)).json<PurchaseOrder>();
async function approved(lines: Lines): Promise<PurchaseOrder> {
  const response = await act(await make<PurchaseOrder>('purchase-orders', orderBody(lines)), 'approve');
  expect(response.statusCode, response.body).toBe(200);
  return response.json<PurchaseOrder>();
}
const draftReceipt = (poId: string | null, lines: Lines, change?: object) =>
  make<GoodsReceipt>('goods-receipts', receiptBody(poId, lines, change));
const postReceipt = ({ id, version }: GoodsReceipt, key?: string) =>
  send('POST', `goods-receipts/${id}/post`, { version }, key);
const reverseReceipt = ({ id }: GoodsReceipt) => send('POST', `goods-receipts/${id}/reverse`, {});
async function receive(poId: string | null, lines: Lines): Promise<GoodsReceipt> {
  const response = await postReceipt(await draftReceipt(poId, lines));
  expect(response.statusCode, response.body).toBe(200);
  return response.json<GoodsReceipt>();
}

/** Balances by role, positive for debit. */
const ledger = async () => {
  const rows = await query<{ role: string; balance: string }>(`
    SELECT r.role, trim_scale(sum(l.debit - l.credit))::text AS balance
    FROM journal_lines l JOIN account_roles r ON r.account_id = l.account_id
    GROUP BY r.role HAVING sum(l.debit - l.credit) <> 0`);
  return Object.fromEntries(rows.map(({ role, balance }) => [role, balance]));
};
const stockValue = async () =>
  (
    await query<{ v: string }>(
      'SELECT trim_scale(coalesce(sum(total_value), 0))::text AS v FROM stock_balances',
    )
  )[0]?.v;
const year = async () =>
  (await query<{ y: string }>(`SELECT to_char(now() AT TIME ZONE 'Asia/Jakarta', 'YYYY') AS y`))[0]?.y ?? '';

// --- Orders

test('an order is drafted, changed and approved, and posts nothing', async () => {
  const [kopi, teh] = [await addItem(), await addItem('Teh')];
  const draft = await make<PurchaseOrder>('purchase-orders', orderBody({ [kopi]: ['10', '100'] }));
  expect(draft).toMatchObject({ status: 'draft', number: null, supplierName: 'PT Jaya' });
  const edited = await send('PATCH', `purchase-orders/${draft.id}`, {
    ...orderBody({ [teh]: ['5', '33.3333'], [kopi]: ['12', '100'] }, { note: 'Segera' }),
    version: 1,
  });
  expect(edited.json()).toMatchObject({
    note: 'Segera',
    version: 2,
    lines: [
      { name: 'Teh', qty: '5.0000', price: '33.3333', receivedQty: '0' },
      { name: 'Kopi', qty: '12.0000' },
    ],
  });
  expect(result(await act(draft, 'approve'))).toEqual([409, 'stale_version']);
  const order = (await act(edited.json<PurchaseOrder>(), 'approve')).json<PurchaseOrder>();
  expect(order).toMatchObject({ status: 'approved', number: `PO-${await year()}-000001` });
  expect(await ledger()).toEqual({});
  const late = { ...orderBody({ [kopi]: ['1', '1'] }), version: order.version };
  expect(result(await send('PATCH', `purchase-orders/${order.id}`, late))).toEqual([422, 'not_draft']);
});

test('what can be done with an order depends on its status', async () => {
  const kopi = await addItem();
  const draft = () => make<PurchaseOrder>('purchase-orders', orderBody({ [kopi]: ['10', '100'] }));
  const refused = async (id: string, ...actions: string[]) => {
    for (const action of actions) {
      expect(result(await act(await getOrder(id), action)), action).toEqual([422, 'wrong_status']);
    }
  };
  const dropped = await draft();
  await refused(dropped.id, 'close');
  expect((await act(dropped, 'cancel')).json()).toMatchObject({ status: 'cancelled', number: null });
  await refused(dropped.id, 'approve', 'cancel', 'close');

  const order = await approved({ [kopi]: ['10', '100'] });
  await refused(order.id, 'approve', 'close');
  await receive(order.id, { [kopi]: ['4', '100'] });
  await refused(order.id, 'approve', 'cancel');
  expect((await act(await getOrder(order.id), 'close')).json()).toMatchObject({ status: 'closed' });
  await refused(order.id, 'approve', 'cancel', 'close');
  // The rest will not come, so nothing more can be received.
  const late = await send('POST', 'goods-receipts', receiptBody(order.id, { [kopi]: ['1', '100'] }));
  expect(result(late)).toEqual([422, 'order_not_open']);
});

test('invalid orders are refused', async () => {
  const kopi = await addItem();
  const refused = async (lines: Lines, change: object = {}) =>
    result(await send('POST', 'purchase-orders', orderBody(lines, change)));
  expect(await refused({})).toEqual([400, 'validation']);
  expect(await refused({ [kopi]: ['0', '1'] })).toEqual([400, 'validation']);
  expect(await refused({ [kopi]: ['1', '-1'] })).toEqual([400, 'validation']);
  expect(await refused({ [kopi]: ['1', '1.250'] })).toEqual([400, 'invalid_amount']);
  expect(await refused({ [await addItem('Jasa', 'service')]: ['1', '1'] })).toEqual([422, 'not_stock']);
  expect(await refused({ [kopi]: ['1', '1'] }, { supplierId: randomUUID() })).toEqual([
    422,
    'invalid_reference',
  ]);
  await query(`UPDATE items SET active = false WHERE id = '${kopi}'`);
  expect(await refused({ [kopi]: ['1', '1'] })).toEqual([422, 'invalid_reference']);
});

// --- Receipts

test('partial receipts post GRNI once each, and complete the order', async () => {
  const [kopi, teh] = [await addItem(), await addItem('Teh')];
  const order = await approved({ [kopi]: ['10', '100'], [teh]: ['3', '33.3333'] });
  const first = await receive(order.id, { [kopi]: ['4', '100'] });
  expect(first).toMatchObject({
    status: 'posted',
    number: `GR-${await year()}-000001`,
    poId: order.id,
    poNumber: order.number,
    supplierName: 'PT Jaya',
  });
  expect(await ledger()).toEqual({ INVENTORY: '400', GRNI: '-400' });
  expect(await getOrder(order.id)).toMatchObject({
    status: 'partial',
    lines: [{ receivedQty: '4.0000' }, { receivedQty: '0' }],
  });

  // The cost can differ from the order, for example after a price change.
  await receive(order.id, { [teh]: ['3', '33.3333'], [kopi]: ['6', '110'] });
  expect(await ledger()).toEqual({ INVENTORY: '1160', GRNI: '-1160' });
  expect(await stockValue()).toBe('1160');
  expect(await getOrder(order.id)).toMatchObject({
    status: 'closed',
    lines: [{ receivedQty: '10.0000' }, { receivedQty: '3.0000' }],
  });
  const entries = await query(`SELECT source_type, count(*)::int AS n FROM journal_entries GROUP BY 1`);
  expect(entries).toEqual([{ source_type: 'goods_receipt', n: 2 }]);
});

test('a repeated request receives once', async () => {
  const kopi = await addItem();
  const order = await approved({ [kopi]: ['10', '100'] });
  const draft = await draftReceipt(order.id, { [kopi]: ['4', '100'] });
  const responses = await Promise.all([postReceipt(draft, 'same'), postReceipt(draft, 'same')]);
  expect(responses.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
  expect(result(await postReceipt(draft))).toEqual([422, 'not_draft']);
  expect(await ledger()).toEqual({ INVENTORY: '400', GRNI: '-400' });
});

test('no more is received than ordered, also with two receipts at once', async () => {
  const kopi = await addItem();
  const order = await approved({ [kopi]: ['10', '100'] });
  const tooMuch = await send('POST', 'goods-receipts', receiptBody(order.id, { [kopi]: ['10.5', '100'] }));
  expect(result(tooMuch)).toEqual([422, 'over_received']);
  expect(tooMuch.json<{ message: string }>().message).toBe(
    'Only 10 of Kopi can still be received on this order',
  );
  // Each fits alone, but only one of them together.
  const drafts = [
    await draftReceipt(order.id, { [kopi]: ['6', '100'] }),
    await draftReceipt(order.id, { [kopi]: ['7', '100'] }),
  ];
  const codes = (await Promise.all(drafts.map((draft) => postReceipt(draft)))).map(result);
  expect(codes.sort()).toEqual([[200, undefined], [422, 'over_received']]);
  expect((await getOrder(order.id)).status).toBe('partial');
});

test('reversing a receipt opens the order again', async () => {
  const kopi = await addItem();
  const order = await approved({ [kopi]: ['10', '100'] });
  const first = await receive(order.id, { [kopi]: ['4', '100'] });
  const second = await receive(order.id, { [kopi]: ['6', '100'] });
  expect((await getOrder(order.id)).status).toBe('closed');
  expect((await reverseReceipt(second)).json()).toMatchObject({ poNumber: order.number, lines: [] });
  expect(await getOrder(order.id)).toMatchObject({ status: 'partial', lines: [{ receivedQty: '4.0000' }] });
  expect((await reverseReceipt(first)).statusCode).toBe(201);
  expect((await getOrder(order.id)).status).toBe('approved');
  expect(await ledger()).toEqual({});
  expect(await stockValue()).toBe('0');
  expect((await receive(order.id, { [kopi]: ['10', '100'] })).status).toBe('posted');
});

test('a receipt whose goods are sold already cannot be reversed', async () => {
  const kopi = await addItem();
  const order = await approved({ [kopi]: ['10', '100'] });
  const receipt = await receive(order.id, { [kopi]: ['10', '100'] });
  await inTenant((tx) =>
    moveStock(tx, auth, 'sale', [
      { sourceLineId: randomUUID(), itemId: kopi, warehouseId: shop, quantity: '-1' },
    ]),
  );
  expect(result(await reverseReceipt(receipt))).toEqual([422, 'insufficient_stock']);
  expect((await getOrder(order.id)).status).toBe('closed');
});

test('goods can be received without an order', async () => {
  const kopi = await addItem();
  const receipt = await receive(null, { [kopi]: ['3', '33.3333'] });
  expect(receipt).toMatchObject({ poId: null, poNumber: null, lines: [{ cost: '33.3333' }] });
  expect(await ledger()).toEqual({ INVENTORY: '100', GRNI: '-100' });
});

test('a receipt fits its order', async () => {
  const [kopi, teh] = [await addItem(), await addItem('Teh')];
  const refused = async (poId: string | null, lines: Lines, change: object = {}) =>
    result(await send('POST', 'goods-receipts', receiptBody(poId, lines, change)));
  const draft = await make<PurchaseOrder>('purchase-orders', orderBody({ [kopi]: ['10', '100'] }));
  expect(await refused(draft.id, { [kopi]: ['1', '100'] })).toEqual([422, 'order_not_open']);
  const order = (await act(draft, 'approve')).json<PurchaseOrder>();
  expect(await refused(order.id, { [teh]: ['1', '100'] })).toEqual([422, 'not_ordered']);
  const supplierId = await addSupplier('CV Lain');
  expect(await refused(order.id, { [kopi]: ['1', '1'] }, { supplierId })).toEqual([
    422,
    'invalid_reference',
  ]);
  expect(await refused(randomUUID(), { [kopi]: ['1', '1'] })).toEqual([404, 'not_found']);
  expect(await refused(null, { [kopi]: ['1', '12.500'] })).toEqual([400, 'invalid_amount']);

  // A supplier that was deactivated can still deliver what was ordered, but nothing else.
  await query(`UPDATE suppliers SET active = false WHERE id = '${jaya}'`);
  expect(await refused(null, { [kopi]: ['1', '1'] })).toEqual([422, 'invalid_reference']);
  const waiting = await draftReceipt(order.id, { [kopi]: ['1', '100'] });
  expect((await act(await getOrder(order.id), 'cancel')).statusCode).toBe(200);
  expect(result(await postReceipt(waiting))).toEqual([422, 'order_not_open']);
  expect(await ledger()).toEqual({});
});

// --- Both

test('orders are found by supplier, number and note', async () => {
  const kopi = await addItem();
  await approved({ [kopi]: ['1', '1'] });
  const supplierId = await addSupplier('CV Lain');
  await make('purchase-orders', orderBody({ [kopi]: ['1', '1'] }, { supplierId, note: 'Lebaran' }));
  const find = async (search: string) =>
    (await send('GET', `purchase-orders?${search}`))
      .json<{ items: PurchaseOrder[] }>()
      .items.map(({ supplierName }) => supplierName);
  expect(await find('q=jaya')).toEqual(['PT Jaya']);
  expect(await find('q=po-')).toEqual(['PT Jaya']);
  expect(await find('q=lebaran')).toEqual(['CV Lain']);
  const page = (await send('GET', 'purchase-orders?limit=1')).json<{ nextCursor: string }>();
  expect(await find(`limit=1&cursor=${page.nextCursor}`)).toEqual(['PT Jaya']);
});

test('managers change, accountants look, cashiers see nothing, and companies stay apart', async () => {
  const kopi = await addItem();
  const order = await approved({ [kopi]: ['10', '100'] });
  const receipt = await draftReceipt(order.id, { [kopi]: ['1', '100'] });
  const owner = auth;
  for (const [role, read, write] of [
    ['manager', 200, 201],
    ['accountant', 200, 403],
    ['cashier', 403, 403],
  ] as const) {
    auth = { ...owner, role };
    for (const path of ['purchase-orders', 'goods-receipts', `purchase-orders/${order.id}`]) {
      expect((await send('GET', path)).statusCode).toBe(read);
    }
    const lines = { [kopi]: ['1', '1'] } satisfies Lines;
    expect((await send('POST', 'purchase-orders', orderBody(lines))).statusCode).toBe(write);
    expect((await send('POST', 'goods-receipts', receiptBody(null, lines))).statusCode).toBe(write);
    if (write === 201) continue;
    expect((await act(order, 'cancel')).statusCode).toBe(403);
    expect((await postReceipt(receipt)).statusCode).toBe(403);
  }
  await newCompany();
  for (const path of ['purchase-orders', 'goods-receipts']) {
    expect((await send('GET', path)).json()).toMatchObject({ items: [] });
  }
  expect((await send('GET', `purchase-orders/${order.id}`)).statusCode).toBe(404);
  expect((await act(order, 'cancel')).statusCode).toBe(404);
  expect((await postReceipt(receipt)).statusCode).toBe(404);
  const own = await addItem();
  const body = receiptBody(order.id, { [own]: ['1', '1'] });
  expect((await send('POST', 'goods-receipts', body)).statusCode).toBe(404);
});

test('the database keeps approved orders and posted receipts as they are', async () => {
  const kopi = await addItem();
  const order = await approved({ [kopi]: ['10', '100'] });
  const receipt = await receive(order.id, { [kopi]: ['4', '100'] });
  const cancelled = await approved({ [kopi]: ['1', '1'] });
  await act(cancelled, 'cancel');
  // As the owner of the tables, whom no missing permission stops.
  const owner = await database.owner.connect();
  try {
    await owner.query("SELECT set_config('app.tenant_id', $1, false)", [auth.tenantId]);
    for (const statement of [
      `UPDATE purchase_orders SET note = 'x' WHERE id = '${order.id}'`,
      `UPDATE purchase_orders SET status = 'draft', number = NULL WHERE id = '${order.id}'`,
      `UPDATE purchase_orders SET status = 'cancelled' WHERE id = '${order.id}'`,
      `UPDATE purchase_orders SET status = 'approved' WHERE id = '${cancelled.id}'`,
      `DELETE FROM purchase_orders WHERE id = '${cancelled.id}'`,
      `UPDATE po_lines SET qty = 99 WHERE parent_id = '${order.id}'`,
      `DELETE FROM po_lines WHERE parent_id = '${order.id}'`,
      `UPDATE goods_receipts SET note = 'x' WHERE id = '${receipt.id}'`,
      `UPDATE receipt_lines SET cost = 1 WHERE parent_id = '${receipt.id}'`,
      `DELETE FROM receipt_lines WHERE parent_id = '${receipt.id}'`,
      'TRUNCATE purchase_orders CASCADE',
      'TRUNCATE receipt_lines CASCADE',
    ]) {
      await expect(owner.query(statement), statement).rejects.toThrow('cannot be changed');
    }
  } finally {
    owner.release(true);
  }
});

const step = fc.record({
  kind: fc.constantFrom('receive', 'receive', 'reverse'),
  item: fc.nat(1),
  units: fc.integer({ min: 1, max: 60_000 }),
  cost: fc.integer({ min: 0, max: 10_000_000 }),
  pick: fc.nat(),
});

test('random receipts: GRNI equals the open receipts, and the order follows them', async () => {
  let reversals = 0;
  await fc.assert(
    fc.property(fc.array(step, { minLength: 4, maxLength: 12 }), async (steps) => {
      const ids = [await addItem(), await addItem('Teh')];
      const order = await approved({ [ids[0] ?? '']: ['10', '1'], [ids[1] ?? '']: ['5', '1'] });
      const posted: GoodsReceipt[] = [];
      for (const { kind, item, units, cost, pick } of steps) {
        if (kind === 'reverse') {
          const [target] = posted.splice(pick % Math.max(posted.length, 1), 1);
          if (!target) continue;
          const response = await reverseReceipt(target);
          if (response.statusCode === 201) reversals += 1;
          else {
            expect(result(response)).toEqual([422, 'stock_value']);
            posted.push(target);
          }
        } else {
          const lines: Lines = {
            [ids[item] ?? '']: [
              new Decimal(units).div(10_000).toFixed(4),
              new Decimal(cost).div(10_000).toFixed(4),
            ],
          };
          const draft = await send('POST', 'goods-receipts', receiptBody(order.id, lines));
          if (draft.statusCode === 201) {
            expect((await postReceipt(draft.json<GoodsReceipt>())).statusCode).toBe(200);
            posted.push(draft.json<GoodsReceipt>());
          } else expect(['over_received', 'order_not_open']).toContain(result(draft)[1]);
        }
        const { status, lines } = await getOrder(order.id);
        const received = lines.map((line) => new Decimal(line.receivedQty));
        for (const [index, line] of lines.entries()) {
          const mine = posted.flatMap((receipt) => receipt.lines).filter((l) => l.itemId === line.itemId);
          const sum = Decimal.sum(0, ...mine.map(({ qty }) => qty));
          expect(received[index]?.toFixed()).toBe(sum.toFixed());
          expect(sum.lte(line.qty)).toBe(true);
        }
        const complete = lines.every((line) => new Decimal(line.receivedQty).eq(line.qty));
        expect(status).toBe(complete ? 'closed' : posted.length > 0 ? 'partial' : 'approved');
        const { INVENTORY = '0', GRNI = '0' } = await ledger();
        expect(INVENTORY).toBe(await stockValue());
        expect(new Decimal(GRNI).negated().toFixed()).toBe(INVENTORY);
      }
    }),
    { numRuns: 15 },
  );
  // Otherwise the test would say nothing about them.
  expect(reversals).toBeGreaterThan(0);
});
