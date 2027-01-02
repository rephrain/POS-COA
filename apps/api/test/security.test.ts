import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withTenant } from '@pos/db';
import { memberships, sessions, users } from '@pos/db/platform';
import { createTestDatabase } from '@pos/db/testing';
import type { Role } from '@pos/shared';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildApp, type Auth } from '../src/app.ts';
import { visitor } from '../src/modules/identity/rate-limit.ts';
import { createSession } from '../src/modules/identity/sessions.ts';
import { provisionTenant } from '../src/modules/tenancy/provision.ts';
import { CompanyTurns } from '../src/turns.ts';
import { createApp, SECRET_KEY } from './helpers.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof createApp>>;
beforeAll(async () => {
  database = await createTestDatabase();
  app = await createApp(database.db);
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await database.close();
});

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
/** Every route of the API, so a new one is tested without listing it here. */
const routes = () => {
  const { paths } = app.swagger() as unknown as { paths: Record<string, Record<string, unknown>> };
  return Object.entries(paths).flatMap(([path, methods]) =>
    Object.keys(methods).map((method) => ({ method: method.toUpperCase() as Method, path })));
};
const fill = (path: string, id: string) => path.replaceAll(/\{\w+\}/g, id);

// --- Who gets in

// Typed by hand. Add a route here only if strangers may use it.
const OPEN = [
  'GET /health',
  'POST /invitations/accept',
  'POST /invitations/lookup',
  'POST /login',
  'POST /logout',
  'POST /password-reset',
  'POST /password-reset/confirm',
  'POST /signup',
  'POST /signup/complete',
  'POST /signup/lookup',
];

test('these routes are all that answers without signing in', async () => {
  const open: string[] = [];
  for (const { method, path } of routes()) {
    const { statusCode } = await app.inject({ method, url: fill(path, randomUUID()), ...(method !== 'GET' && { body: {} }) });
    if (statusCode !== 401) open.push(`${method} ${path.replace('/api/v1', '')}`);
  }
  expect(open.sort()).toEqual(OPEN);
  expect(routes().length).toBeGreaterThan(130);
});

test('another website cannot send a change to any route', async () => {
  for (const { method, path } of routes().filter((route) => route.method !== 'GET')) {
    for (const headers of [{ 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { origin: 'https://evil.example' }, { origin: 'null' }]) {
      const response = await app.inject({ method, url: fill(path, randomUUID()), headers, body: {} });
      expect([response.statusCode, response.json<{ message: string }>().message], `${method} ${path}`)
        .toEqual([403, 'Cross-site requests are not allowed']);
    }
  }
});

/**
 * Who may use each route of a company. Compared with the permissions in docs/spec.md by hand. Do not
 * change a line only to make the test pass: without this, a route with the wrong permission goes
 * unnoticed.
 */
const MAY_USE: Record<string, string> = {
  'owner': `
    GET /export
    GET /invitations
    GET /users
    PATCH /users/{id}
    POST /invitations
    POST /invitations/{id}/cancel
    PUT /company-settings
    PUT /go-live
    PUT /tax-registration
  `,
  'owner accountant': `
    GET /accounts
    GET /bank-reconciliations
    GET /bank-reconciliations/unreconciled
    GET /journals
    GET /money-entries
    GET /opening-bills
    GET /opening-invoices
    GET /periods
    GET /reports/balance-sheet
    GET /reports/cash-flow
    GET /reports/journal
    GET /reports/ledger
    GET /reports/payables-aging
    GET /reports/profit-and-loss
    GET /reports/purchase-summary
    GET /reports/receivables-aging
    GET /reports/sales-summary
    GET /reports/stock-card
    GET /reports/stock-valuation
    GET /reports/tax-summary
    GET /reports/trial-balance
    GET /settlements
    GET /settlements/unsettled
    GET /tax-settlements
    GET /tax-settlements/next
    GET /year-closes
    PATCH /accounts/{id}
    PATCH /money-entries/{id}
    PATCH /payment-methods/{id}
    PATCH /periods/{id}
    PATCH /supplier-payments/{id}
    PATCH /tax-codes/{id}
    POST /accounts
    POST /bank-reconciliations
    POST /bank-reconciliations/{id}/undo
    POST /journals
    POST /journals/{id}/reverse
    POST /money-entries
    POST /money-entries/{id}/post
    POST /money-entries/{id}/reverse
    POST /opening-bills
    POST /opening-bills/{id}/reverse
    POST /opening-invoices
    POST /opening-invoices/{id}/reverse
    POST /opening-tax
    POST /opening-tax/{id}/reverse
    POST /payment-methods
    POST /periods
    POST /settlements
    POST /settlements/{id}/reverse
    POST /supplier-payments
    POST /supplier-payments/{id}/post
    POST /supplier-payments/{id}/reverse
    POST /tax-codes
    POST /tax-settlements
    POST /tax-settlements/{id}/reverse
    POST /year-closes
    POST /year-closes/{id}/reverse
  `,
  'owner manager': `
    PATCH /categories/{id}
    PATCH /customers/{id}
    PATCH /goods-receipts/{id}
    PATCH /items/{id}
    PATCH /opening-stock/{id}
    PATCH /purchase-orders/{id}
    PATCH /purchase-returns/{id}
    PATCH /registers/{id}
    PATCH /stock-counts/{id}
    PATCH /supplier-bills/{id}
    PATCH /suppliers/{id}
    PATCH /transfers/{id}
    PATCH /units/{id}
    PATCH /warehouses/{id}
    POST /categories
    POST /customers
    POST /goods-receipts
    POST /goods-receipts/{id}/post
    POST /goods-receipts/{id}/reverse
    POST /imports
    POST /items
    POST /opening-stock
    POST /opening-stock/{id}/post
    POST /opening-stock/{id}/reverse
    POST /purchase-orders
    POST /purchase-orders/{id}/approve
    POST /purchase-orders/{id}/cancel
    POST /purchase-orders/{id}/close
    POST /purchase-returns
    POST /purchase-returns/{id}/post
    POST /purchase-returns/{id}/reverse
    POST /registers
    POST /sales-returns/{id}/post
    POST /sales-returns/{id}/reverse
    POST /sales/{id}/void
    POST /stock-counts
    POST /stock-counts/{id}/post
    POST /stock-counts/{id}/reverse
    POST /supplier-bills
    POST /supplier-bills/{id}/post
    POST /supplier-bills/{id}/reverse
    POST /suppliers
    POST /transfers
    POST /transfers/{id}/post
    POST /transfers/{id}/reverse
    POST /units
    POST /warehouses
  `,
  'owner accountant manager': `
    GET /alerts
    GET /customer-receipts
    GET /customers
    GET /go-live
    GET /goods-receipts
    GET /invoices
    GET /opening-stock
    GET /purchase-orders
    GET /purchase-orders/{id}
    GET /purchase-returns
    GET /purchase-returns/returnable
    GET /stock
    GET /stock-counts
    GET /stock/{id}/movements
    GET /supplier-bills
    GET /supplier-bills/unbilled
    GET /supplier-payments
    GET /supplier-payments/open
    GET /suppliers
    GET /transfers
    POST /customer-receipts
    POST /customer-receipts/{id}/reverse
  `,
  'owner manager cashier': `
    GET /customers/choices
    GET /sales-returns/returnable
    PATCH /sales-returns/{id}
    POST /sales
    POST /sales-returns
    POST /shifts
    POST /shifts/{id}/close
  `,
  'owner accountant manager cashier': `
    GET /categories
    GET /company-settings
    GET /items
    GET /payment-methods
    GET /registers
    GET /sales
    GET /sales-returns
    GET /sales/{id}
    GET /shifts
    GET /tax-codes
    GET /tax-registration
    GET /units
    GET /warehouses
  `,
};

test('each role reaches exactly the routes it should', async () => {
  // Without a session, so that no limit on requests gets in the way.
  const other = await createApp(database.db);
  let role: Role = 'owner';
  other.addHook('onRequest', (request, _reply, done) => {
    request.auth = { tenantId: randomUUID(), userId: randomUUID(), role };
    done();
  });
  const expected = Object.entries(MAY_USE).flatMap(([who, list]) =>
    list.trim().split(/\n\s*/).map((route) => `${route}: ${who}`));
  const found: string[] = [];
  for (const { method, path } of routes()) {
    const short = path.replace('/api/v1', '');
    if (/^\/(platform|session|totp)/.test(short) || OPEN.includes(`${method} ${short}`)) continue;
    const may: Role[] = [];
    for (role of ['owner', 'accountant', 'manager', 'cashier'] as const) {
      const { statusCode } = await other.inject({ method, url: fill(path, randomUUID()), ...(method !== 'GET' && { body: {} }) });
      if (statusCode !== 403) may.push(role);
    }
    found.push(`${method} ${short}: ${may.join(' ')}`);
  }
  expect(found.sort()).toEqual(expected.sort());
  await other.close();
});

// --- Other companies

const partner = { phone: null, email: null, taxNumber: null, paymentTermsDays: 0 };
async function company() {
  const [tenantId, userId] = [randomUUID(), randomUUID()];
  await database.db.insert(users).values({ id: userId, email: `${userId}@example.com`, passwordHash: 'x', totpSecret: Buffer.from('x'), totpEnabledAt: sql`now()` });
  const auth: Auth = { tenantId, userId, role: 'owner' };
  await withTenant(database.db, tenantId, (tx) =>
    provisionTenant(tx, auth, { name: 'Toko', timezone: 'Asia/Jakarta', currency: 'IDR', decimals: 0, language: 'en' }));
  const cookie = await createSession(database.db, userId);
  await database.db.update(sessions).set({ totpVerifiedAt: sql`now()` }).where(eq(sessions.userId, userId));
  const send = (method: Method, url: string, body?: object, headers: Record<string, string> = {}) =>
    app.inject({
      method, url, cookies: { '__Host-session': cookie }, headers: { 'idempotency-key': randomUUID(), ...headers }, ...(body && { body }),
    });
  const make = async (path: string, body: object) => {
    const response = await send('POST', `/api/v1${path}`, body);
    expect(response.statusCode, `${path}: ${response.body}`).toBe(201);
    return response.json<{ id: string; version: number }>();
  };
  return { ...auth, send, make };
}

test('nothing of another company can be read, listed or changed by its ID', async () => {
  let ours = await company();
  const theirs = await company();
  const first = async (path: string) =>
    (await theirs.send('GET', `/api/v1${path}`)).json<{ items: { id: string; kind?: string }[] }>().items;
  const unit = await theirs.make('/units', { name: 'pcs' });
  const taxCodeId = (await first('/tax-codes'))[0]?.id ?? (await theirs.make('/tax-codes', { name: 'None', rate: '0', inclusive: false })).id;
  const item = await theirs.make('/items', { sku: 'A', name: 'A', unitId: unit.id, taxCodeId, kind: 'service', price: '1000', barcode: null, categoryId: null, reorderPoint: null, reorderQty: null, preferredSupplierId: null });
  await theirs.make('/customers', { ...partner, code: 'C', name: 'Secret customer', creditLimit: null });
  await theirs.make('/suppliers', { ...partner, code: 'S', name: 'Secret supplier' });
  const cash = (await first('/payment-methods')).find(({ kind }) => kind === 'cash')?.id ?? '';
  const registerId = (await first('/registers'))[0]?.id ?? '';
  const shift = await theirs.make('/shifts', { registerId, methodId: cash, openingCash: '0' });
  await theirs.make('/sales', { shiftId: shift.id, lines: [{ itemId: item.id, qty: '1', price: '1000' }], payments: [{ methodId: cash, amount: '1000' }] });

  // One record of every table that has any.
  const { rows: tables } = await database.owner.query<{ name: string }>(`
    SELECT c.relname AS name FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'id'
    WHERE c.relkind = 'r' AND c.relrowsecurity AND c.relnamespace = 'public'::regnamespace`);
  const ids: string[] = [];
  for (const { name } of tables) {
    const { rows } = await withTenant(database.db, theirs.tenantId, (tx) => tx.execute<{ id: string }>(sql`SELECT id FROM ${sql.identifier(name)} LIMIT 1`));
    ids.push(...rows.map(({ id }) => id));
  }
  expect(ids.length).toBeGreaterThan(15);

  const personal = /\/(platform|session|invitations|totp|login|logout|signup|password-reset)/;
  let seen = 0;
  const refused = new Map<number, number>();
  for (const { method, path } of routes().filter((route) => route.path.includes('{') && !personal.test(route.path))) {
    // Otherwise the limit of requests per company would refuse them, which proves nothing.
    ours = await company();
    const answers = await Promise.all(ids.map(async (id) => {
      const url = fill(path, id);
      // That their own people find it shows that the refusal means something.
      if (method === 'GET' && (await theirs.send('GET', url)).statusCode === 200) seen += 1;
      return (await ours.send(method, url, method === 'GET' ? undefined : { version: 1 })).statusCode;
    }));
    for (const status of answers) {
      expect([400, 404, 409, 422], `${method} ${path}`).toContain(status);
      refused.set(status, (refused.get(status) ?? 0) + 1);
    }
  }
  expect(seen).toBeGreaterThan(0);
  // Refused because it is not there, and not only because the request was incomplete.
  expect(refused.get(404)).toBeGreaterThan(300);

  for (const { path } of routes().filter((route) => route.method === 'GET' && !route.path.includes('{') && !/export$/.test(route.path))) {
    const { body } = await ours.send('GET', path);
    for (const id of ids) expect(body, path).not.toContain(id);
    expect(body, path).not.toContain('Secret');
  }
}, 60_000);

test('the company comes from the session, not from what the request says', async () => {
  const [ours, theirs] = [await company(), await company()];
  await theirs.make('/customers', { ...partner, code: 'C', name: 'Secret customer', creditLimit: null });
  const list = await ours.send('GET', `/api/v1/customers?tenantId=${theirs.tenantId}&tenant_id=${theirs.tenantId}`, undefined, { 'x-tenant-id': theirs.tenantId });
  expect(list.body).not.toContain('Secret');
  const made = await ours.make('/customers', { ...partner, code: 'D', name: 'Ours', creditLimit: null, tenantId: theirs.tenantId });
  expect((await theirs.send('GET', '/api/v1/customers')).body).not.toContain(made.id);
  expect((await ours.send('PUT', '/api/v1/session/tenant', { tenantId: theirs.tenantId })).statusCode).toBe(403);
});

test('SQL in a search or an ID is only text', async () => {
  const ours = await company();
  for (const text of [`' OR 1=1 --`, `'; DROP TABLE items; --`, `\\'; SELECT pg_sleep(5) --`, '%', '\u0000']) {
    for (const path of ['customers', 'items', 'sales', 'accounts', 'journals', 'users', 'suppliers']) {
      const { statusCode, body } = await ours.send('GET', `/api/v1/${path}?q=${encodeURIComponent(text)}`);
      expect(statusCode, `${path} ${text}: ${body}`).toBe(text === '\u0000' ? 400 : 200);
    }
    expect((await ours.send('GET', `/api/v1/items/${encodeURIComponent(text)}`)).statusCode).toBeLessThan(500);
  }
});

// --- Browsers

test('every answer tells the browser what it may do, and keeps company data out of its cache', async () => {
  const webRoot = await mkdtemp(join(tmpdir(), 'web-'));
  await writeFile(join(webRoot, 'index.html'), '<p>POS</p>');
  const options = { db: database.db, secretKey: SECRET_KEY, mailer: { send: () => Promise.resolve() }, publicUrl: 'https://pos.example', webRoot };
  const full = await buildApp(options);
  for (const [url, status] of [['/', 200], ['/sales', 200], ['/api/v1/health', 200], ['/api/v1/nothing', 404], ['/api/v1/sales', 401]] as const) {
    const { statusCode, headers } = await full.inject(url);
    expect([url, statusCode]).toEqual([url, status]);
    const policy = String(headers['content-security-policy']);
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("script-src 'self';");
    expect(policy).not.toMatch(/https?:|\*/);
    expect(headers).toMatchObject({ 'x-content-type-options': 'nosniff', 'strict-transport-security': 'max-age=31536000' });
    expect(headers['cache-control'] === 'no-store', url).toBe(url.startsWith('/api/'));
  }
  // Files next to the web app stay out of reach.
  for (const url of ['/../package.json', '/%2e%2e/package.json', '/..%2fpackage.json', '/%2e%2e%2f%2e%2e%2fetc/passwd', '/..\\package.json', '//etc/passwd']) {
    const { body } = await full.inject(url);
    expect(body, url).not.toMatch(/"name"|root:/);
  }
  await full.close();

  const local = await buildApp({ ...options, secureCookies: false });
  expect((await local.inject('/')).headers['strict-transport-security']).toBeUndefined();
  await local.close();
});

// --- Too much at once

test('all addresses of one IPv6 connection count as one visitor', async () => {
  const of = (ip: string) => visitor({ ip });
  expect(of('203.0.113.7')).toBe('203.0.113.7');
  expect(of('::ffff:203.0.113.7')).toBe('203.0.113.7');
  expect(of('2001:db8:1:2:a:b:c:d')).toBe('2001:db8:1:2::/64');
  expect(of('2001:0DB8:0001:0002::1')).toBe('2001:db8:1:2::/64');
  expect(of('2001:db8::5')).toBe('2001:db8:0:0::/64');
  expect(of('::1')).toBe('0:0:0:0::/64');
  expect(of('2001:db8:1:3::1')).not.toBe(of('2001:db8:1:2::1'));

  const guess = (n: number) =>
    app.inject({
      method: 'POST', url: '/api/v1/login', remoteAddress: `2001:db8:5:5::${n.toString(16)}`,
      body: { email: 'victim@example.com', password: `a wrong password ${n}` },
    });
  const statuses = [];
  for (let n = 1; n <= 11; n++) statuses.push((await guess(n)).statusCode);
  expect(statuses).toEqual([...Array.from({ length: 10 }, () => 401), 429]);
});

test('slow work of one company waits for itself, and leaves room for the others', async () => {
  const turns = new CompanyTurns({ perCompany: 2, atOnce: 3, waiting: 5 });
  const running: string[] = [];
  const finish: (() => void)[] = [];
  const start = (tenant: string) =>
    turns.run(tenant, async () => {
      running.push(tenant);
      await new Promise<void>((done) => { finish.push(done); });
      return tenant;
    });
  const settled = () => new Promise((done) => setTimeout(done, 5));
  const greedy = Array.from({ length: 5 }, () => start('a'));
  await settled();
  expect(running).toEqual(['a', 'a']);
  await expect(start('a')).rejects.toMatchObject({ status: 429 });
  const others = [start('b'), start('c')];
  await settled();
  expect(running).toEqual(['a', 'a', 'b']);
  finish.shift()?.();
  await settled();
  expect(running).toEqual(['a', 'a', 'b', 'c']);
  for (let i = 0; i < 10; i++) { finish.splice(0).forEach((done) => { done(); }); await settled(); }
  expect(await Promise.all([...greedy, ...others])).toEqual(['a', 'a', 'a', 'a', 'a', 'b', 'c']);
  // One that failed gives its place back.
  await expect(turns.run('a', () => Promise.reject(new Error('broken')))).rejects.toThrow('broken');
  expect(await turns.run('a', () => Promise.resolve(1))).toBe(1);
});

test('a download has every line in order with the totals, however many there are', async () => {
  const ours = await company();
  const from = new Date(Date.now() - 86_400_000 * 40).toISOString().slice(0, 10);
  const to = new Date(Date.now() + 86_400_000 * 2).toISOString().slice(0, 10);
  const accounts = (await ours.send('GET', '/api/v1/accounts?limit=200')).json<{ items: { id: string; code: string }[] }>().items;
  const [cash, capital] = ['1100', '3100'].map((code) => accounts.find((account) => account.code === code)?.id ?? '');
  // More than the 1,000 rows that are read at once. Each has two lines. Not entered by date.
  await withTenant(database.db, ours.tenantId, (tx) => tx.execute(sql`
    WITH e AS (
      INSERT INTO journal_entries (tenant_id, created_by, entry_date, period_id, source_type, source_id, rule_version, memo)
      SELECT ${ours.tenantId}, ${ours.userId}, starts_on + n % 2, id, 'test', gen_random_uuid(), 1, '=1+1 ' || n FROM periods, generate_series(1, 1200) n
      WHERE starts_on = (SELECT min(starts_on) FROM periods) RETURNING id)
    INSERT INTO journal_lines (tenant_id, created_by, entry_id, line_no, account_id, debit, credit)
    SELECT ${ours.tenantId}, ${ours.userId}, e.id, x.no, x.account::uuid, x.debit, x.credit
    FROM e, (VALUES (1, ${cash}, 10, 0), (2, ${capital}, 0, 10)) x (no, account, debit, credit)`));
  const lines = async (path: string) => {
    const response = await ours.send('GET', `/api/v1/reports/${path}&from=${from}&to=${to}&format=csv`);
    expect(response.statusCode, response.body.slice(0, 200)).toBe(200);
    return response.body.trimEnd().split('\r\n');
  };
  const journal = await lines('journal?x=1');
  expect(journal).toHaveLength(2401);
  expect(new Set(journal).size).toBeGreaterThan(2400);
  const ledger = await lines(`ledger?accountId=${cash ?? ''}`);
  expect(ledger).toHaveLength(1203);
  expect(ledger[1]).toMatch(/,Opening balance,,,,,0$/);
  expect(ledger.slice(2, -1).map((row) => Number(row.split(',').at(-1)))).toEqual(Array.from({ length: 1200 }, (_, i) => (i + 1) * 10));
  expect(ledger.at(-1)).toMatch(/Total and closing balance,,,12000,0,12000$/);
  expect(ledger[2]).toContain("'=1+1");
  // Refused as JSON, not as a file.
  const missing = await ours.send('GET', `/api/v1/reports/ledger?accountId=${randomUUID()}&from=${from}&to=${to}&format=csv`);
  expect([missing.statusCode, missing.headers['content-type'], missing.headers['content-disposition']])
    .toEqual([404, 'application/json; charset=utf-8', undefined]);
});

test('a cashier with no rights gets nothing out of reports or downloads', async () => {
  const ours = await company();
  await database.db.update(memberships).set({ role: 'cashier' }).where(eq(memberships.userId, ours.userId));
  for (const { path } of routes().filter((route) => route.method === 'GET' && /\/(reports|export)/.test(route.path))) {
    expect((await ours.send('GET', fill(path, randomUUID()))).statusCode, path).toBe(403);
  }
});
