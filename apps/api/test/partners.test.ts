import { randomUUID } from 'node:crypto';
import { periods, taxCodes, withTenant } from '@pos/db';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import type { Customer, Item, Supplier } from '@pos/shared';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Auth } from '../src/app.ts';
import { post, reverse } from '../src/modules/accounting/posting/engine.ts';
import { createAccountingSetup } from '../src/modules/accounting/template.ts';
import { createApp } from './helpers.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof createApp>>;
let auth: Auth;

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
const newCompany = async () => {
  auth = { ...(await createTenant(database.db)), role: 'owner' };
};
beforeEach(newCompany);

const send = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: object) =>
  app.inject({ method, url: `/api/v1${path}`, ...(body && { body }) });
const result = (response: Awaited<ReturnType<typeof send>>) =>
  [response.statusCode, response.json<{ code?: string }>().code] as const;
const list = async (path: string) =>
  (await send('GET', path)).json<{ items: Customer[]; nextCursor: string | null }>();

const BUDI = {
  code: 'C-001',
  name: 'Budi',
  phone: '+62 812-3456-7890',
  email: 'budi@example.com',
  taxNumber: '01.234.567.8-901.000',
  paymentTermsDays: 30,
};
const PATHS = ['/customers', '/suppliers'] as const;
type Path = (typeof PATHS)[number];
const body = (path: Path, change: object = {}) => ({
  ...BUDI,
  ...(path === '/customers' && { creditLimit: '5000000' }),
  ...change,
});
async function add(path: Path, change: object = {}): Promise<Customer> {
  const response = await send('POST', path, body(path, change));
  expect(response.statusCode, response.body).toBe(201);
  return response.json<Customer>();
}
const edit = (path: Path, { id, version }: Supplier, change: object) =>
  send('PATCH', `${path}/${id}`, { ...body(path), active: true, version, ...change });

test.each(PATHS)('%s: added, edited and deactivated', async (path) => {
  const partner = await add(path, { email: ' Budi@Example.com ' });
  expect(partner).toMatchObject({ ...BUDI, active: true, version: 1 });
  expect((await edit(path, partner, { phone: null, email: null, taxNumber: null })).json()).toMatchObject({
    phone: null,
    email: null,
    taxNumber: null,
    version: 2,
  });
  expect(result(await edit(path, partner, {}))).toEqual([409, 'stale_version']);
  const off = await edit(path, { ...partner, version: 2 }, { active: false });
  expect(off.json()).toMatchObject({ active: false, version: 3 });
  expect((await send('DELETE', `${path}/${partner.id}`)).statusCode).toBe(404);
});

test('a customer has an exact credit limit, none, or no credit at all', async () => {
  expect((await add('/customers')).creditLimit).toBe('5000000.0000');
  const free = await add('/customers', { code: 'B', creditLimit: null });
  expect(free.creditLimit).toBeNull();
  expect((await edit('/customers', free, { code: 'B', creditLimit: '0' })).json()).toMatchObject({
    creditLimit: '0.0000',
  });
  expect(result(await edit('/customers', { ...free, version: 2 }, { code: 'B', creditLimit: '1.000' }))).toEqual([
    400,
    'invalid_amount',
  ]);
  // Suppliers have none, so it is ignored.
  expect(await add('/suppliers', { creditLimit: '5' })).not.toHaveProperty('creditLimit');
});

test.each(PATHS)('%s: codes are unique in a company, also when only the case differs', async (path) => {
  await add(path);
  const again = await send('POST', path, body(path, { code: 'c-001' }));
  expect(result(again)).toEqual([409, 'duplicate']);
  const other = await add(path, { code: 'C-002' });
  expect(result(await edit(path, other, { code: 'C-001' }))).toEqual([409, 'duplicate']);
  await newCompany();
  await add(path);
});

const INVALID: [string, object][] = [
  ['no code', { code: '' }],
  ['a space in the code', { code: 'C 1' }],
  ['a long code', { code: 'x'.repeat(21) }],
  ['a blank name', { name: '  ' }],
  ['letters in the phone number', { phone: 'call me' }],
  ['an empty phone number', { phone: '' }],
  ['a bad email', { email: 'budi@' }],
  ['a bad tax number', { taxNumber: '<01>' }],
  ['negative terms', { paymentTermsDays: -1 }],
  ['terms over a year', { paymentTermsDays: 366 }],
  ['half a day', { paymentTermsDays: 1.5 }],
];
test.each(PATHS.flatMap((path) => INVALID.map(([name, change]) => ({ path, name, change }))))(
  '$path: $name is refused',
  async ({ path, change }) => {
    const partner = await add(path, { code: 'OK' });
    expect(result(await send('POST', path, body(path, change)))).toEqual([400, 'validation']);
    expect(result(await edit(path, partner, change))).toEqual([400, 'validation']);
  },
);

test('a negative credit limit is refused', async () => {
  const response = await send('POST', '/customers', body('/customers', { creditLimit: '-1' }));
  expect(result(response)).toEqual([400, 'validation']);
});

test.each(PATHS)('%s: found by code, name, phone or email, and paged', async (path) => {
  await add(path, { code: 'b', name: 'Sari', phone: null, email: null });
  await add(path, { code: 'A', name: 'Budi' });
  await add(path, { code: 'c', name: 'Toko Jaya', phone: '021-555', email: null });
  const codes = async (query: string) => (await list(`${path}?${query}`)).items.map(({ code }) => code);
  expect(await codes('')).toEqual(['A', 'b', 'c']);
  expect(await codes('q=JAYA')).toEqual(['c']);
  expect(await codes('q=021-5')).toEqual(['c']);
  expect(await codes('q=budi@')).toEqual(['A']);
  expect((await list(`${path}?limit=1`)).nextCursor).toBe('A');
  expect(await codes('limit=1&cursor=A')).toEqual(['b']);
});

test.each(PATHS)('%s: another company sees and changes nothing', async (path) => {
  const partner = await add(path);
  await newCompany();
  expect((await list(path)).items).toEqual([]);
  expect((await list(`${path}?q=budi`)).items).toEqual([]);
  expect((await edit(path, partner, { name: 'Taken' })).statusCode).toBe(404);
});

test.each(PATHS)('%s: managers change, accountants look, cashiers see nothing', async (path) => {
  const partner = await add(path);
  const owner = auth;
  for (const [role, read, write] of [
    ['manager', 200, 201],
    ['accountant', 200, 403],
    ['cashier', 403, 403],
  ] as const) {
    auth = { ...owner, role };
    expect((await send('GET', path)).statusCode).toBe(read);
    expect((await send('POST', path, body(path, { code: role }))).statusCode).toBe(write);
    if (write === 403) expect((await edit(path, partner, {})).statusCode).toBe(403);
  }
});

test('changes are in the audit log with the old and new values', async () => {
  const partner = await add('/customers');
  await edit('/customers', partner, { creditLimit: '100' });
  const { rows } = await withTenant(database.db, auth.tenantId, (tx) =>
    tx.execute<{ before: object | null; after: object }>(
      sql`SELECT before, after FROM audit_log ORDER BY id`,
    ),
  );
  expect(rows).toEqual([
    { before: null, after: body('/customers') },
    {
      before: { ...body('/customers'), creditLimit: '5000000.0000', active: true },
      after: { ...body('/customers'), creditLimit: '100', active: true },
    },
  ]);
});

test('an item has a preferred supplier of its own company', async () => {
  const supplier = await add('/suppliers');
  const tax = async () => {
    const [row] = await withTenant(database.db, auth.tenantId, (tx) =>
      tx
        .insert(taxCodes)
        .values({ tenantId: auth.tenantId, createdBy: auth.userId, name: 'x', rate: '0', inclusive: false })
        .returning(),
    );
    return row?.id;
  };
  const item = {
    sku: 'A',
    barcode: null,
    name: 'A',
    unitId: null,
    categoryId: null,
    price: '1',
    taxCodeId: await tax(),
    reorderPoint: null,
    reorderQty: null,
    preferredSupplierId: supplier.id,
  };
  const created = (await send('POST', '/items', { ...item, kind: 'stock' })).json<Item>();
  expect(created.preferredSupplierId).toBe(supplier.id);
  await edit('/suppliers', supplier, { active: false });
  const change = { ...item, name: 'B', active: true, version: 1 };
  expect((await send('PATCH', `/items/${created.id}`, change)).statusCode).toBe(200);
  const another = await send('POST', '/items', { ...item, sku: 'B', kind: 'stock' });
  expect(result(another)).toEqual([422, 'invalid_reference']);

  await newCompany();
  const theirs = await send('POST', '/items', { ...item, taxCodeId: await tax(), kind: 'stock' });
  expect(result(theirs)).toEqual([422, 'invalid_reference']);
});

test('receivable and payable lines name their partner, also when reversed', async () => {
  const customerId = (await add('/customers')).id;
  const supplierId = (await add('/suppliers')).id;
  const postAndReverse = (type: 'opening_invoice' | 'opening_bill', partner: object) =>
    withTenant(database.db, auth.tenantId, async (tx) => {
      const id = randomUUID();
      await post(tx, auth, type, { amount: '100' }, { id, ...partner });
      await reverse(tx, auth, type, id);
    });
  await withTenant(database.db, auth.tenantId, async (tx) => {
    await createAccountingSetup(tx, auth, 'en');
    const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
    await tx.insert(periods).values({ ...owned, startsOn: '2000-01-01', endsOn: '2099-12-31' });
  });
  await postAndReverse('opening_invoice', { customerId });
  await postAndReverse('opening_bill', { supplierId });
  const { rows } = await withTenant(database.db, auth.tenantId, (tx) =>
    tx.execute<Record<string, string | null>>(sql`
      SELECT r.role, l.customer_id, l.supplier_id, count(*)::int AS lines
      FROM journal_lines l JOIN account_roles r ON r.account_id = l.account_id
      GROUP BY 1, 2, 3 ORDER BY 1`),
  );
  expect(rows).toEqual([
    { role: 'AP', customer_id: null, supplier_id: supplierId, lines: 2 },
    { role: 'AR', customer_id: customerId, supplier_id: null, lines: 2 },
    { role: 'OPENING', customer_id: null, supplier_id: null, lines: 4 },
  ]);

  await newCompany();
  await withTenant(database.db, auth.tenantId, async (tx) => {
    await createAccountingSetup(tx, auth, 'en');
    const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
    await tx.insert(periods).values({ ...owned, startsOn: '2000-01-01', endsOn: '2099-12-31' });
  });
  await expect(postAndReverse('opening_invoice', { customerId })).rejects.toThrow();
});
