import { randomUUID } from 'node:crypto';
import { taxCodes, withTenant } from '@pos/db';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import type { Item, Named, Register } from '@pos/shared';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Auth } from '../src/app.ts';
import { createCatalogSetup } from '../src/modules/catalog/template.ts';
import { createApp } from './helpers.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof createApp>>;
let auth: Auth;
let taxCodeId: string;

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

async function newCompany(): Promise<void> {
  auth = { ...(await createTenant(database.db)), role: 'owner' };
  taxCodeId = await withTenant(database.db, auth.tenantId, async (tx) => {
    await createCatalogSetup(tx, auth, 'en');
    const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
    const [row] = await tx
      .insert(taxCodes)
      .values({ ...owned, name: 'No tax', rate: '0', inclusive: false })
      .returning();
    return row?.id ?? '';
  });
}
beforeEach(newCompany);

const send = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: object) =>
  app.inject({ method, url: `/api/v1${path}`, ...(body && { body }) });
const list = async <T>(path: string) => (await send('GET', path)).json<{ items: T[] }>().items;
const created = async <T>(path: string, body: object): Promise<T> => {
  const response = await send('POST', path, body);
  expect(response.statusCode, response.body).toBe(201);
  return response.json<T>();
};
const result = (response: Awaited<ReturnType<typeof send>>) =>
  [response.statusCode, response.json<{ code?: string }>().code] as const;

const fields = (change: object = {}) => ({
  sku: 'KOPI-250',
  barcode: '8991234567890',
  name: 'Kopi 250 g',
  kind: 'stock',
  unitId: null,
  categoryId: null,
  price: '20000',
  taxCodeId,
  reorderPoint: '5',
  reorderQty: '20.5',
  preferredSupplierId: null,
  ...change,
});
const addItem = (change: object = {}) => created<Item>('/items', fields(change));
const editItem = ({ id, ...item }: Item, change: object) =>
  send('PATCH', `/items/${id}`, { ...item, price: '20000', ...change });

test('a new company has a main warehouse with a register', async () => {
  const [warehouses, registers] = [
    await list<Named>('/warehouses'),
    await list<Register>('/registers'),
  ];
  expect(warehouses).toMatchObject([{ name: 'Main warehouse', active: true }]);
  expect(registers).toMatchObject([{ name: 'Register 1', warehouseId: warehouses[0]?.id }]);
});

test.each(['units', 'categories', 'warehouses'])('%s: added, renamed and deactivated', async (path) => {
  const record = await created<Named>(`/${path}`, { name: ' Baru ' });
  expect(record).toMatchObject({ name: 'Baru', active: true, version: 1 });
  expect(result(await send('POST', `/${path}`, { name: 'BARU' }))).toEqual([409, 'duplicate']);
  expect(result(await send('POST', `/${path}`, { name: ' ' }))).toEqual([400, 'validation']);
  const edit = (body: object) => send('PATCH', `/${path}/${record.id}`, body);
  const change = { name: 'Lama', active: false, version: 1 };
  expect((await edit(change)).json()).toMatchObject({ name: 'Lama', active: false, version: 2 });
  expect(result(await edit(change))).toEqual([409, 'stale_version']);
  expect((await send('DELETE', `/${path}/${record.id}`)).statusCode).toBe(404);
  expect((await list<Named>(`/${path}?q=lam`)).map(({ id }) => id)).toEqual([record.id]);
});

test('a warehouse with an active register stays active', async () => {
  const [main] = await list<Named>('/warehouses');
  const [register] = await list<Register>('/registers');
  if (!main || !register) throw new Error('No setup');
  const close = () =>
    send('PATCH', `/warehouses/${main.id}`, { name: main.name, active: false, version: 1 });
  expect(result(await close())).toEqual([422, 'warehouse_in_use']);

  const second = await created<Named>('/warehouses', { name: 'Gudang 2' });
  const move = (change: object) =>
    send('PATCH', `/registers/${register.id}`, {
      name: 'Kasir',
      warehouseId: second.id,
      active: true,
      version: 1,
      ...change,
    });
  expect((await move({})).json()).toMatchObject({ name: 'Kasir', warehouseId: second.id });
  expect((await close()).statusCode).toBe(200);

  // Nothing can start using a closed warehouse.
  expect(result(await move({ warehouseId: main.id, version: 2 }))).toEqual([422, 'invalid_reference']);
  const add = await send('POST', '/registers', { name: 'Kasir 2', warehouseId: main.id });
  expect(result(add)).toEqual([422, 'invalid_reference']);
  const inactive = { warehouseId: main.id, active: false, version: 2 };
  expect(result(await move(inactive))).toEqual([422, 'invalid_reference']);
});

test('a warehouse cannot close while a register is being added to it', async () => {
  for (let i = 0; i < 10; i++) {
    const { id, name } = await created<Named>('/warehouses', { name: `W${i}` });
    const [add, close] = await Promise.all([
      send('POST', '/registers', { name: `R${i}`, warehouseId: id }),
      send('PATCH', `/warehouses/${id}`, { name, active: false, version: 1 }),
    ]);
    expect([add.statusCode, close.statusCode].sort()).toSatisfy(
      ([first, second]: number[]) => second === 422 && (first === 200 || first === 201),
    );
  }
});

test('an item keeps exact amounts, and its kind is fixed', async () => {
  const unit = await created<Named>('/units', { name: 'pcs' });
  const category = await created<Named>('/categories', { name: 'Minuman' });
  const item = await addItem({ unitId: unit.id, categoryId: category.id });
  expect(item).toMatchObject({
    sku: 'KOPI-250',
    kind: 'stock',
    unitId: unit.id,
    categoryId: category.id,
    price: '20000.0000',
    reorderQty: '20.5000',
    version: 1,
  });
  const edited = await editItem(item, { name: 'Kopi', price: '21000', kind: 'service', barcode: null });
  expect(edited.json()).toMatchObject({
    name: 'Kopi',
    price: '21000.0000',
    kind: 'stock',
    barcode: null,
    version: 2,
  });
  expect(result(await editItem(item, {}))).toEqual([409, 'stale_version']);
  await expect(
    withTenant(database.db, auth.tenantId, (tx) => tx.execute(sql`UPDATE items SET kind = 'service'`)),
  ).rejects.toMatchObject({ cause: { message: 'permission denied for table items' } });
});

test('SKU and barcode are unique in a company, also when only the case differs', async () => {
  await addItem();
  const add = (change: object) => send('POST', '/items', fields(change));
  expect(result(await add({ sku: 'kopi-250', barcode: null }))).toEqual([409, 'duplicate']);
  expect(result(await add({ sku: 'B' }))).toEqual([409, 'duplicate']);
  await addItem({ sku: 'B', barcode: null });
  await addItem({ sku: 'C', barcode: null });
  await newCompany();
  await addItem();
});

test.each([
  ['a space in the SKU', { sku: 'A B' }, 400],
  ['no SKU', { sku: '' }, 400],
  ['an empty barcode', { barcode: '' }, 400],
  ['no name', { name: ' ' }, 400],
  ['an unknown kind', { kind: 'gift' }, 400],
  ['a negative price', { price: '-1' }, 400],
  ['a number as price', { price: 20000 }, 400],
  ['a thousands separator', { price: '20.000' }, 400],
  ['a zero reorder quantity', { reorderQty: '0' }, 400],
  ['a reorder point on a service', { kind: 'service', reorderQty: null }, 422],
  ['an unknown tax code', { taxCodeId: randomUUID() }, 422],
  ['an unknown unit', { unitId: randomUUID() }, 422],
  ['an unknown category', { categoryId: randomUUID() }, 422],
])('%s is refused', async (_name, change, status) => {
  expect((await send('POST', '/items', fields(change))).statusCode).toBe(status);
});

test('services and non-stock items need no reorder settings', async () => {
  for (const kind of ['service', 'non_stock']) {
    const plain = { sku: kind, barcode: null, kind, reorderPoint: null, reorderQty: null };
    const item = await addItem({ ...plain, price: '0' });
    expect(item).toMatchObject({ kind, price: '0.0000' });
    expect(result(await editItem(item, { reorderPoint: '1' }))).toEqual([422, 'not_stock']);
  }
});

test('an item keeps a unit that was deactivated, but cannot take one', async () => {
  const unit = await created<Named>('/units', { name: 'dus' });
  const item = await addItem({ unitId: unit.id });
  const off = await send('PATCH', `/units/${unit.id}`, { name: 'dus', active: false, version: 1 });
  expect(off.statusCode).toBe(200);
  expect((await editItem(item, { name: 'Baru' })).statusCode).toBe(200);
  const other = await send('POST', '/items', fields({ sku: 'X', barcode: null, unitId: unit.id }));
  expect(result(other)).toEqual([422, 'invalid_reference']);
});

test('items are found by SKU, barcode or name, and paged', async () => {
  await addItem({ sku: 'b', barcode: '111', name: 'Teh' });
  await addItem({ sku: 'A', barcode: '222', name: 'Gula' });
  await addItem({ sku: 'c', barcode: null, name: 'Kopi susu' });
  const skus = async (query: string) => (await list<Item>(`/items?${query}`)).map(({ sku }) => sku);
  expect(await skus('')).toEqual(['A', 'b', 'c']);
  expect(await skus('q=222')).toEqual(['A']);
  expect(await skus('q=SUSU')).toEqual(['c']);
  expect(await skus('limit=1&cursor=a')).toEqual(['b']);
  // A scan finds the whole code only, including an item whose SKU is that barcode.
  await addItem({ sku: '111', barcode: null, name: 'Beras' });
  expect(await skus('code=111')).toEqual(['111', 'b']);
  expect(await skus('code=a')).toEqual(['A']);
  expect(await skus('code=11')).toEqual([]);
  expect(await skus('code=Teh')).toEqual([]);
});

test('another company sees and changes nothing', async () => {
  const item = await addItem();
  const [warehouse] = await list<Named>('/warehouses');
  const [register] = await list<Register>('/registers');
  const theirTax = taxCodeId;
  await newCompany();
  expect(await list('/items')).toEqual([]);
  const edit = { name: 'X', active: true, version: 1 };
  const theirs = { ...edit, warehouseId: (await list<Named>('/warehouses'))[0]?.id };
  const responses = await Promise.all([
    editItem({ ...item, taxCodeId }, {}),
    send('PATCH', `/warehouses/${warehouse?.id ?? ''}`, edit),
    send('PATCH', `/registers/${register?.id ?? ''}`, theirs),
    send('POST', '/registers', { name: 'X', warehouseId: warehouse?.id }),
    send('POST', '/items', fields({ taxCodeId: theirTax })),
  ]);
  expect(responses.map(({ statusCode }) => statusCode)).toEqual([404, 404, 404, 422, 422]);
});

test('every role can look, but only owners and managers can change', async () => {
  const paths = ['/items', '/units', '/categories', '/warehouses', '/registers'];
  const owner = auth;
  for (const [role, status] of [['manager', 201], ['accountant', 403], ['cashier', 403]] as const) {
    auth = { ...owner, role };
    for (const path of paths) expect((await send('GET', path)).statusCode).toBe(200);
    expect((await send('POST', '/items', fields({ sku: role }))).statusCode).toBe(status);
    expect((await send('POST', '/units', { name: role })).statusCode).toBe(status);
  }
});

test('every change is in the audit log', async () => {
  const item = await addItem();
  await editItem(item, { price: '25000' });
  const { rows } = await withTenant(database.db, auth.tenantId, (tx) =>
    tx.execute<Record<string, string>>(
      sql`SELECT entity, action, before->>'price' AS before, after->>'price' AS after
          FROM audit_log ORDER BY id`,
    ),
  );
  expect(rows).toEqual([
    { entity: 'items', action: 'create', before: null, after: '20000' },
    { entity: 'items', action: 'update', before: '20000.0000', after: '25000' },
  ]);
});
