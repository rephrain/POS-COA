import { randomUUID } from 'node:crypto';
import { items, periods, taxCodes, warehouses, withTenant } from '@pos/db';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import { accountSchema, listResponseSchema, type MoneyEntry, type OpeningStock } from '@pos/shared';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Auth } from '../src/app.ts';
import { createAccountingSetup } from '../src/modules/accounting/template.ts';
import { moveStock } from '../src/modules/inventory/stock.ts';
import { checkBooks, checkReports, createApp } from './helpers.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof createApp>>;
let auth: Auth;
let shop: string;
let taxCodeId: string;
let cash: string;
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
const send = (method: 'GET' | 'POST' | 'PATCH' | 'PUT', path: string, body?: object) =>
  app.inject({
    method,
    url: `/api/v1/${path}`,
    headers: { 'idempotency-key': randomUUID() },
    ...(body && { body }),
  });
const result = (response: Awaited<ReturnType<typeof send>>) =>
  [response.statusCode, response.json<{ code?: string }>().code] as const;

async function newCompany(): Promise<void> {
  auth = { ...(await createTenant(database.db)), role: 'owner' };
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  [shop, taxCodeId] = [randomUUID(), randomUUID()];
  await inTenant(async (tx) => {
    await createAccountingSetup(tx, auth, 'en');
    await tx.insert(periods).values({ ...owned, startsOn: '2020-01-01', endsOn: '2099-12-31' });
    await tx.insert(taxCodes).values({ ...owned, id: taxCodeId, name: 'x', rate: '0', inclusive: false });
    await tx.insert(warehouses).values({ ...owned, id: shop, name: 'Toko' });
  });
  const { items: chart } = listResponseSchema(accountSchema).parse((await send('GET', 'accounts')).json());
  const idOf = (role: string) => chart.find((account) => account.role === role)?.id ?? '';
  [cash, bank] = [idOf('CASH'), idOf('BANK')];
}
beforeEach(newCompany);

async function addItem(name = 'Kopi'): Promise<string> {
  const id = randomUUID();
  const item = { id, kind: 'stock' as const, name, sku: id, price: '0', taxCodeId };
  await inTenant((tx) =>
    tx.insert(items).values({ ...item, tenantId: auth.tenantId, createdBy: auth.userId }),
  );
  return id;
}
const GO_LIVE = '2026-01-01';
async function setGoLive(date = GO_LIVE) {
  const { version } = (await send('GET', 'go-live')).json<{ version: number }>();
  return send('PUT', 'go-live', { date, version });
}
const money = (toAccountId: string, amount: string) => ({
  kind: 'opening_balance',
  docDate: '2026-06-06',
  amount,
  fromAccountId: null,
  toAccountId,
  note: null,
});
const stock = (lines: [string, string, string][]) => ({
  warehouseId: shop,
  note: null,
  lines: lines.map(([itemId, qty, unitCost]) => ({ itemId, qty, unitCost })),
});
type Document = MoneyEntry | OpeningStock;
async function draft<T extends Document>(path: string, body: object): Promise<T> {
  const response = await send('POST', path, body);
  expect(response.statusCode, response.body).toBe(201);
  return response.json<T>();
}
const postIt = (path: string, { id, version }: Document) =>
  send('POST', `${path}/${id}/post`, { version });
const reverseIt = (path: string, { id }: Document) => send('POST', `${path}/${id}/reverse`, {});
const drop = (itemId: string, quantity: string, value?: string) =>
  inTenant((tx) =>
    moveStock(tx, auth, 'test', [
      { sourceLineId: randomUUID(), itemId, warehouseId: shop, quantity, ...(value && { value }) },
    ]),
  );

/** Balances by role, positive for debit. */
const ledger = async () => {
  const rows = await query<{ role: string; balance: string }>(`
    SELECT r.role, trim_scale(sum(l.debit - l.credit))::text AS balance
    FROM journal_lines l JOIN account_roles r ON r.account_id = l.account_id
    GROUP BY r.role HAVING sum(l.debit - l.credit) <> 0`);
  return Object.fromEntries(rows.map(({ role, balance }) => [role, balance]));
};
const dates = async () =>
  (
    await query<{ d: string }>(`
      SELECT entry_date::text AS d FROM journal_entries
      UNION SELECT movement_date::text FROM stock_movements ORDER BY 1`)
  ).map(({ d }) => d);

test('opening stock, cash and bank are dated at go-live and balance against opening equity', async () => {
  expect((await setGoLive()).json()).toMatchObject({ date: GO_LIVE });
  const [kopi, teh] = [await addItem(), await addItem('Teh')];
  const opening = await draft<OpeningStock>('opening-stock', stock([[kopi, '3', '33.3333'], [teh, '2', '50']]));
  expect(opening).toMatchObject({ status: 'draft', docDate: GO_LIVE });
  const posted = await postIt('opening-stock', opening);
  expect(posted.json()).toMatchObject({
    status: 'posted',
    number: 'OPS-2026-000001',
    docDate: GO_LIVE,
    lines: [{ qty: '3.0000', unitCost: '33.3333' }, { qty: '2.0000' }],
  });
  for (const [account, amount] of [[cash, '1000'], [bank, '5000']] as const) {
    const entry = await draft<MoneyEntry>('money-entries', money(account, amount));
    expect(entry.docDate).toBe(GO_LIVE);
    expect((await postIt('money-entries', entry)).statusCode).toBe(200);
  }
  expect(await ledger()).toEqual({ INVENTORY: '200', CASH: '1000', BANK: '5000', OPENING: '-6200' });
  expect(await dates()).toEqual([GO_LIVE]);
  const [value] = await query('SELECT trim_scale(sum(total_value))::text AS v FROM stock_balances');
  expect(value).toEqual({ v: '200' });
  // Counts are another list, and an opening cannot be reached through them.
  expect((await send('GET', 'stock-counts')).json()).toMatchObject({ items: [] });
  expect((await send('GET', 'opening-stock')).json<{ items: object[] }>().items).toHaveLength(1);
  expect((await reverseIt('stock-counts', opening)).statusCode).toBe(404);
});

test('reports agree with the ledger on the go-live date, also after an opening is undone', async () => {
  await setGoLive();
  const kopi = await addItem();
  const opening = await draft<OpeningStock>('opening-stock', stock([[kopi, '2', '500']]));
  await postIt('opening-stock', opening);
  await postIt('money-entries', await draft<MoneyEntry>('money-entries', money(cash, '70')));
  const get = (path: string) => send('GET', path);
  await checkReports(get, [GO_LIVE]);
  await checkBooks(database.db, auth.tenantId);
  await reverseIt('opening-stock', opening);
  await checkReports(get, [GO_LIVE]);
  await checkBooks(database.db, auth.tenantId);
});

test('a posted opening is undone on its own date, and can then be entered again', async () => {
  await setGoLive();
  const kopi = await addItem();
  const first = await draft<OpeningStock>('opening-stock', stock([[kopi, '3', '100']]));
  await postIt('opening-stock', first);
  const again = await draft<OpeningStock>('opening-stock', stock([[kopi, '4', '100']]));
  expect(result(await postIt('opening-stock', again))).toEqual([422, 'already_moved']);
  expect((await reverseIt('opening-stock', first)).statusCode).toBe(201);
  expect((await postIt('opening-stock', again)).statusCode).toBe(200);

  const entry = await draft<MoneyEntry>('money-entries', money(cash, '1000'));
  await postIt('money-entries', entry);
  const second = await draft<MoneyEntry>('money-entries', money(cash, '2000'));
  expect(result(await postIt('money-entries', second))).toEqual([409, 'duplicate']);
  expect((await reverseIt('money-entries', entry)).json()).toMatchObject({ docDate: GO_LIVE });
  expect((await postIt('money-entries', second)).statusCode).toBe(200);
  expect(await ledger()).toEqual({ INVENTORY: '400', CASH: '2000', OPENING: '-2400' });
  expect(await dates()).toEqual([GO_LIVE]);
});

test('opening stock comes before every other movement of the item', async () => {
  await setGoLive();
  const [kopi, teh] = [await addItem(), await addItem('Teh')];
  await drop(kopi, '1', '100');
  await drop(kopi, '-1');
  const late = await draft<OpeningStock>('opening-stock', stock([[kopi, '3', '100']]));
  const refused = await postIt('opening-stock', late);
  expect(result(refused)).toEqual([422, 'already_moved']);
  expect(refused.json<{ message: string }>().message).toContain('Kopi has moved here already');

  // Other items can still get theirs. Once sold, it can no longer be undone.
  const other = await draft<OpeningStock>('opening-stock', stock([[teh, '3', '100']]));
  expect((await postIt('opening-stock', other)).statusCode).toBe(200);
  await drop(teh, '-1');
  expect(result(await reverseIt('opening-stock', other))).toEqual([422, 'already_moved']);
});

test('the go-live date is needed, and openings cannot be posted before it', async () => {
  const kopi = await addItem();
  expect(result(await send('POST', 'opening-stock', stock([[kopi, '1', '1']])))).toEqual([422, 'no_go_live']);
  expect(result(await send('POST', 'money-entries', money(cash, '1')))).toEqual([422, 'no_go_live']);
  await setGoLive('2099-01-01');
  const early = await draft<OpeningStock>('opening-stock', stock([[kopi, '1', '1']]));
  expect(result(await postIt('opening-stock', early))).toEqual([422, 'before_go_live']);
  const entry = await draft<MoneyEntry>('money-entries', money(cash, '1'));
  expect(result(await postIt('money-entries', entry))).toEqual([422, 'before_go_live']);
  // A draft takes the date that is set when it is posted.
  await setGoLive('2026-02-01');
  expect((await postIt('money-entries', entry)).json()).toMatchObject({ docDate: '2026-02-01' });
});

test('the go-live date cannot pass entries, or change under posted openings', async () => {
  const capital = { ...money(cash, '10'), kind: 'capital', docDate: '2026-01-10' };
  await postIt('money-entries', await draft<MoneyEntry>('money-entries', capital));
  expect(result(await setGoLive('2026-01-11'))).toEqual([422, 'entries_before']);
  expect((await setGoLive('2026-01-10')).statusCode).toBe(200);
  const before = await draft<MoneyEntry>('money-entries', { ...capital, docDate: '2026-01-09' });
  expect(result(await postIt('money-entries', before))).toEqual([422, 'before_go_live']);

  const kopi = await addItem();
  for (const [path, body] of [
    ['money-entries', money(bank, '5')],
    ['opening-stock', stock([[kopi, '1', '5']])],
  ] as const) {
    const opening = await draft(path, body);
    expect((await postIt(path, opening)).statusCode).toBe(200);
    expect(result(await setGoLive('2026-01-05'))).toEqual([422, 'opening_posted']);
    expect((await reverseIt(path, opening)).statusCode).toBe(201);
  }
  expect((await setGoLive('2026-01-05')).statusCode).toBe(200);
  const stale = await send('PUT', 'go-live', { date: GO_LIVE, version: 1 });
  expect(result(stale)).toEqual([409, 'stale_version']);
});

test('only the owner sets the go-live date, for their own company', async () => {
  const owner = auth;
  for (const role of ['manager', 'accountant', 'cashier'] as const) {
    auth = { ...owner, role };
    expect((await send('GET', 'go-live')).statusCode).toBe(role === 'cashier' ? 403 : 200);
    expect((await send('PUT', 'go-live', { date: GO_LIVE, version: 1 })).statusCode).toBe(403);
  }
  auth = owner;
  await setGoLive();
  const opening = await draft<OpeningStock>('opening-stock', stock([[await addItem(), '1', '1']]));
  await newCompany();
  expect((await send('GET', 'go-live')).json()).toMatchObject({ date: null });
  expect((await send('GET', 'opening-stock')).json()).toMatchObject({ items: [] });
  expect((await postIt('opening-stock', opening)).statusCode).toBe(404);
});

test('changing the go-live date while openings are posted leaves them on one date', async () => {
  await setGoLive();
  const entry = await draft<MoneyEntry>('money-entries', money(cash, '5'));
  const [posted, moved] = await Promise.all([postIt('money-entries', entry), setGoLive('2026-01-02')]);
  expect(posted.statusCode).toBe(200);
  const { date } = (await send('GET', 'go-live')).json<{ date: string }>();
  expect(date).toBe(moved.statusCode === 200 ? '2026-01-02' : GO_LIVE);
  expect(await dates()).toEqual([date]);
});
