import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { crc32, inflateRawSync } from 'node:zlib';
import { auditLog, customers, withTenant } from '@pos/db';
import { memberships, platformLog, sessions, tenants, users } from '@pos/db/platform';
import { createTestDatabase, passDays } from '@pos/db/testing';
import { PERMISSIONS, sessionSchema, type Permission, type PlatformTenant, type Role } from '@pos/shared';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Message } from '../src/mail.ts';
import { setPlatformAdmin } from '../src/modules/identity/platform-admin.ts';
import { createSession } from '../src/modules/identity/sessions.ts';
import { provisionTenant } from '../src/modules/tenancy/provision.ts';
import { createApp, createUser } from './helpers.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof createApp>>;
let outbox: Message[];
let mailWorks: boolean;
type Person = Awaited<ReturnType<typeof createUser>> & { cookie: string };
let boss: Person;
let shop: Person;

/** Signs in with two-factor done, which identity.test.ts covers. */
async function signIn(user: Omit<Person, 'cookie'>): Promise<Person> {
  await database.db.update(users).set({ totpSecret: Buffer.from('x'), totpEnabledAt: sql`now()` }).where(eq(users.id, user.userId));
  const cookie = await createSession(database.db, user.userId);
  await database.db.update(sessions).set({ totpVerifiedAt: sql`now()` }).where(eq(sessions.userId, user.userId));
  return { ...user, cookie };
}
/** A company as signup makes it, with the given person as its owner. */
async function newShop(name: string): Promise<Person> {
  const userId = randomUUID();
  const email = `${userId}@example.com`;
  await database.db.insert(users).values({ id: userId, email, passwordHash: 'secret-hash' });
  const tenantId = randomUUID();
  await withTenant(database.db, tenantId, (tx) =>
    provisionTenant(tx, { tenantId, userId, role: 'owner' }, { name, timezone: 'Asia/Jakarta', currency: 'IDR', decimals: 0, language: 'en' }));
  return signIn({ tenantId, userId, email });
}

beforeAll(async () => {
  database = await createTestDatabase();
  const user = await createUser(database.db, 'cashier');
  await setPlatformAdmin(database.db, user.email, true);
  boss = await signIn(user);
});
beforeEach(async () => {
  outbox = [];
  mailWorks = true;
  app = await createApp(database.db, {
    send: (message) => {
      if (!mailWorks) return Promise.reject(new Error('SMTP is down'));
      outbox.push(message);
      return Promise.resolve();
    },
  });
  shop = await newShop('Toko Maju');
});
afterEach(() => app.close());
afterAll(async () => {
  await database.close();
});

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const send = (who: Person, method: Method, path: string, body?: object) =>
  app.inject({
    method,
    url: `/api/v1${path}`,
    cookies: { '__Host-session': who.cookie },
    headers: { 'idempotency-key': randomUUID() },
    ...(body && { body }),
  });
const act = (action: string, body?: object, who = boss, id = shop.tenantId) =>
  send(who, 'POST', `/platform/tenants/${id}/${action}`, body);
const suspend = async () => {
  const response = await act('suspend', { reason: 'Not paid' });
  expect(response.statusCode, response.body).toBe(200);
};
const answer = (response: { statusCode: number; json: () => unknown }) =>
  [response.statusCode, (response.json() as { code?: string }).code];
const SUSPENDED = [403, 'suspended'];
const age = (days: number) => passDays(database.owner, shop.tenantId, days);
const log = () =>
  database.db.select().from(platformLog).where(eq(platformLog.tenantId, shop.tenantId)).orderBy(platformLog.id);

// --- Suspended companies

interface Operation { method: Method; path: string }
/** Every route of the API, so a new one is tested without listing it here. */
const operations = (): Operation[] => {
  const { paths } = app.swagger() as unknown as { paths: Record<string, Record<string, unknown>> };
  return Object.entries(paths).flatMap(([path, methods]) =>
    Object.keys(methods).map((method) => ({
      method: method.toUpperCase() as Method,
      path: path.replace('/api/v1', '').replaceAll(/\{\w+\}/g, randomUUID()),
    })),
  );
};
/** Not about one company: signing in, and managing companies. */
const OUTSIDE = /^\/(login|logout|session|totp|password-reset|signup|invitations\/(lookup|accept)|platform)(\/|$)/;

test('a suspended company is read-only: every change is refused and reading still works', async () => {
  await app.ready();
  const inside = operations().filter(({ path }) => !OUTSIDE.test(path));
  const changes = inside.filter(({ method }) => method !== 'GET');
  const lists = inside.filter(({ method, path }) => method === 'GET' && path !== '/export');
  expect(changes.length).toBeGreaterThan(80);
  expect(lists.length).toBeGreaterThan(40);
  const read = () => Promise.all(lists.map(async ({ path }) => [path, (await send(shop, 'GET', path)).statusCode]));
  const before = await read();
  expect(before.filter(([, status]) => status === 200).length).toBeGreaterThan(30);

  await suspend();
  for (const { method, path } of changes) {
    expect(answer(await send(shop, method, path, {})), `${method} ${path}`).toEqual(SUSPENDED);
  }
  expect(await read()).toEqual(before);

  expect((await act('resume', { reason: 'Paid' })).statusCode).toBe(200);
  expect((await send(shop, 'POST', '/units', { name: 'pcs' })).statusCode).toBe(201);
});

test('a change that started before the suspension is refused too', async () => {
  // Here the session still says that the company is active, so only PostgreSQL can refuse.
  app.addHook('onRequest', (request, _reply, done) => {
    if (request.session?.state.tenant) request.session.state.tenant.suspended = false;
    done();
  });
  await suspend();
  for (const [path, body] of [
    ['/units', { name: 'pcs' }],
['/year-closes', { year: 2020 }],
    ['/invitations', { email: 'new@example.com', role: 'cashier' }],
  ] as const) {
    const response = await send(shop, 'POST', path, body);
    expect(answer(response), `${path}: ${response.body}`).toEqual(SUSPENDED);
  }
  expect(outbox).toEqual([]);
});

test('nobody joins a suspended company, but its people can sign in and see that it is suspended', async () => {
  await send(shop, 'POST', '/invitations', { email: `${randomUUID()}@example.com`, role: 'cashier' });
  const token = outbox[0]?.text.split('accept-invitation#')[1]?.split('\n')[0];
  const state = async () => sessionSchema.parse((await send(shop, 'GET', '/session')).json());
  expect(await state()).toMatchObject({ tenant: { suspended: false }, platformAdmin: false });
  await suspend();
  const join = { token, password: 'a new long password' };
  expect(answer(await app.inject({ method: 'POST', url: '/api/v1/invitations/accept', body: join }))).toEqual(SUSPENDED);
  expect(await state()).toMatchObject({ status: 'ready', tenant: { id: shop.tenantId, suspended: true } });
  expect((await send(shop, 'PUT', '/session/tenant', { tenantId: shop.tenantId })).statusCode).toBe(200);

  await act('resume', { reason: 'Paid' });
  expect((await app.inject({ method: 'POST', url: '/api/v1/invitations/accept', body: join })).statusCode).toBe(204);
});

// --- Platform administrators

test('administrators find companies by name or owner, without their business data', async () => {
  const other = await newShop('Warung 100%');
  const find = async (q: string) =>
    (await send(boss, 'GET', `/platform/tenants?q=${encodeURIComponent(q)}`)).json<{ items: PlatformTenant[] }>().items;
  const [found, ...rest] = await find(other.email);
  expect(rest).toEqual([]);
  expect(found).toEqual({
    id: other.tenantId, name: 'Warung 100%', owners: [other.email], createdAt: expect.any(String) as string,
    suspendedAt: null, exportedAt: null, askedAt: null, deletableFrom: null,
  });
  expect((await find('0%')).map(({ id }) => id)).toContain(other.tenantId);
  expect(await find('nothing like this')).toEqual([]);

  const ids: string[] = [];
  let cursor: string | null = '';
  while (cursor !== null) {
    const page: { items: PlatformTenant[]; nextCursor: string | null } =
      (await send(boss, 'GET', `/platform/tenants?limit=2${cursor && `&cursor=${cursor}`}`)).json();
    ids.push(...page.items.map(({ id }) => id));
    cursor = page.nextCursor;
  }
  const all = (await database.db.select().from(tenants)).map(({ id }) => id);
  expect(ids.sort()).toEqual(all.sort());
});

test('an administrator gets into no company, and owners into no administration', async () => {
  for (const path of ['/export', '/items', '/reports/trial-balance?to=2027-01-31']) {
    const loner = { ...boss, cookie: await createSession(database.db, boss.userId) };
    await database.db.update(sessions).set({ totpVerifiedAt: sql`now()`, tenantId: null }).where(eq(sessions.userId, boss.userId));
    expect((await send(loner, 'GET', path)).statusCode, path).toBe(403);
    expect((await send(loner, 'PUT', '/session/tenant', { tenantId: shop.tenantId })).statusCode).toBe(403);
  }
  expect((await send(shop, 'GET', '/platform/tenants')).statusCode).toBe(403);
  for (const action of ['suspend', 'resume', 'export', 'delete']) {
    expect(answer(await act(action, { reason: 'x', name: 'Toko Maju' }, shop)), action).toEqual([403, 'forbidden']);
  }
  expect(await log()).toEqual([]);
});

test('suspending and resuming need a reason, happen once and are recorded', async () => {
  expect((await act('suspend', { reason: ' ' })).statusCode).toBe(400);
  expect((await act('suspend', { reason: 'x' }, boss, randomUUID())).statusCode).toBe(404);
  expect(answer(await act('resume', { reason: 'x' }))).toEqual([409, 'already_active']);
  const both = await Promise.all([act('suspend', { reason: 'Not paid' }), act('suspend', { reason: 'Not paid' })]);
  expect(both.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
  await act('resume', { reason: 'Paid' });
  expect(await log()).toMatchObject([
    { action: 'suspend', userId: boss.userId, tenantName: 'Toko Maju', reason: 'Not paid' },
    { action: 'resume', userId: boss.userId, tenantName: 'Toko Maju', reason: 'Paid' },
  ]);
});

test('the owners are asked to download their data, and it counts only if the email was sent', async () => {
  await suspend();
  mailWorks = false;
  expect(answer(await act('export'))).toEqual([503, 'email_failed']);
  expect(await log()).toHaveLength(1);
  mailWorks = true;
  const asked = (await act('export')).json<PlatformTenant>();
  const DAYS = 24 * 60 * 60_000;
  expect(Date.parse(asked.deletableFrom ?? '') - Date.parse(asked.askedAt ?? '')).toBe(30 * DAYS);
  expect(outbox.map(({ to }) => to)).toEqual([shop.email]);
  expect(outbox[0]?.text).toContain('https://pos.example/company-settings');
  expect(outbox[0]?.text).toContain(`from ${asked.deletableFrom?.slice(0, 10) ?? ''}`);
  // Asking again does not start the 30 days again.
  await age(3);
  const again = (await act('export')).json<PlatformTenant>();
  expect(Date.parse(asked.deletableFrom ?? '') - Date.parse(again.deletableFrom ?? '')).toBe(3 * DAYS);
  expect(outbox[1]?.text).toContain(`from ${again.deletableFrom?.slice(0, 10) ?? ''}`);
  await database.owner.query("UPDATE tenants SET language = 'id' WHERE id = $1", [shop.tenantId]);
  await act('export');
  expect(outbox[2]).toMatchObject({ subject: 'Unduh data Toko Maju' });
  expect(outbox[2]?.text).toMatch(/Unduh semua data:\nhttps:[^]* selamanya mulai \d+ [A-Z][a-z]+ \d{4}, /);
});

test('a company with real records is deleted after 30 days, with its name typed', async () => {
  const other = await newShop('Toko Lain');
  const accounts = (await send(shop, 'GET', '/accounts?limit=200')).json<{ items: { id: string; code: string }[] }>().items;
  const account = (code: string) => accounts.find((found) => found.code === code)?.id ?? '';
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
  const made = await send(shop, 'POST', '/money-entries', {
    kind: 'capital', docDate: today, amount: '500', fromAccountId: null, toAccountId: account('1100'), note: 'Modal',
  });
  expect(made.statusCode, made.body).toBe(201);
  const { id } = made.json<{ id: string }>();
  expect((await send(shop, 'POST', `/money-entries/${id}/post`, { version: 1 })).statusCode).toBe(200);
  const reversed = await send(shop, 'POST', `/money-entries/${id}/reverse`, { version: 2 });
  expect(reversed.statusCode, reversed.body).toBeLessThan(300);
  expect((await send(shop, 'GET', '/journals')).json<{ items: unknown[] }>().items).toHaveLength(2);

  const remove = (name = 'Toko Maju') => act('delete', { name, reason: 'Asked by the owner' });
  expect(answer(await remove())).toEqual([422, 'not_deletable']);
  await suspend();
  await act('export');
  await age(29);
  expect(answer(await remove())).toEqual([422, 'not_deletable']);
  await age(2);
  expect(answer(await remove('Toko maju'))).toEqual([422, 'wrong_name']);
  expect((await act('delete', { name: 'Toko Maju' })).statusCode).toBe(400);
  expect((await send(shop, 'GET', '/session')).statusCode).toBe(200);
  const gone = await remove();
  expect(gone.statusCode, gone.body).toBe(204);

  expect((await send(shop, 'GET', '/session')).statusCode).toBe(401);
  expect((await remove()).statusCode).toBe(404);
  expect((await send(other, 'GET', '/accounts')).statusCode).toBe(200);
  expect((await log()).map(({ action }) => action)).toEqual(['suspend', 'export', 'delete']);
});

test('administrators are made and unmade on the server, and must sign in again', async () => {
  const before = await send(shop, 'GET', '/platform/tenants');
  expect(before.statusCode).toBe(403);
  expect(await setPlatformAdmin(database.db, ` ${shop.email.toUpperCase()} `, true)).toBe(true);
  expect(await setPlatformAdmin(database.db, shop.email, true)).toBe(false);
  expect((await send(shop, 'GET', '/session')).statusCode).toBe(401);
  shop = await signIn(shop);
  expect((await send(shop, 'GET', '/platform/tenants')).statusCode).toBe(200);
  await setPlatformAdmin(database.db, shop.email, false);
  shop = await signIn(shop);
  expect((await send(shop, 'GET', '/platform/tenants')).statusCode).toBe(403);
  await expect(setPlatformAdmin(database.db, 'nobody@example.com', true)).rejects.toThrow('No active account');
  const rows = await database.db.select().from(platformLog).where(eq(platformLog.userId, shop.userId)).orderBy(platformLog.id);
  expect(rows.map(({ action }) => action)).toEqual(['grant_admin', 'revoke_admin']);
});

// --- Downloading the data

/** Reads a zip file by its directory, as other programs do, and checks each checksum. */
function unzip(archive: Buffer): Record<string, string> {
  const end = archive.lastIndexOf('PK\x05\x06');
  const files: Record<string, string> = {};
  let at = archive.readUInt32LE(end + 16);
  for (let i = 0; i < archive.readUInt16LE(end + 10); i++) {
    expect(archive.toString('latin1', at, at + 4)).toBe('PK\x01\x02');
    const [checksum, packed, size] = [16, 20, 24].map((field) => archive.readUInt32LE(at + field));
    const nameEnd = at + 46 + archive.readUInt16LE(at + 28);
    const start = archive.readUInt32LE(at + 42);
    expect(archive.subarray(start + 4, start + 30)).toEqual(archive.subarray(at + 6, at + 32));
    const body = start + 30 + archive.readUInt16LE(start + 26);
    const data = inflateRawSync(archive.subarray(body, body + (packed ?? 0)));
    expect([crc32(data), data.length]).toEqual([checksum, size]);
    files[archive.toString('utf8', at + 46, nameEnd)] = data.toString('utf8');
    at = nameEnd;
  }
  return files;
}
const download = async (who = shop, query = '') => {
  const response = await send(who, 'GET', `/export${query}`);
  expect(response.statusCode, response.body.slice(0, 200)).toBe(200);
  expect(response.headers['content-disposition']).toMatch(/^attachment; filename="company-data-\d{4}-\d\d-\d\d\.zip"$/);
  return unzip(response.rawPayload);
};

test('an owner downloads every table of the company, also while it is suspended', async () => {
  const other = await newShop('Toko Lain');
  const add = (who: Person, count: number, name: string) =>
    withTenant(database.db, who.tenantId, (tx) =>
      tx.insert(customers).values(Array.from({ length: count }, (_, i) => ({
        tenantId: who.tenantId, createdBy: who.userId, code: `C${i}`, name,
      }))));
  // More than is read at once.
  await add(shop, 2500, '=1+1, "Toko"\nbaru é');
  await add(other, 3, 'Rahasia lain');
  await suspend();
  const temporary = async () => (await readdir(tmpdir())).filter((name) => name.startsWith('export-'));
  const before = await temporary();
  const files = await download();
  expect(await temporary()).toEqual(before);

  const { rows } = await database.owner.query<{ name: string }>(
    "SELECT relname AS name FROM pg_class WHERE relkind = 'r' AND relrowsecurity AND relnamespace = 'public'::regnamespace",
  );
  const expected = [...rows.map(({ name }) => name).filter((name) => name !== 'idempotency_keys'), 'company', 'users'];
  expect(Object.keys(files).sort()).toEqual(expected.map((name) => `${name}.csv`).sort());

  const lines = files['customers.csv']?.split('\r\n') ?? [];
  expect(lines).toHaveLength(2502);
  expect(lines[0]).toMatch(/^\uFEFFid,created_at,created_by,/);
  expect(lines[1]).toContain(`"'=1+1, ""Toko""\nbaru é"`);
  expect(new Set(lines.slice(1, -1).map((text) => /C\d+/.exec(text.slice(70))?.[0])).size).toBe(2500);
  expect(files['company.csv']).toContain('Toko Maju');
  expect(files['users.csv']).toContain(`${shop.userId},${shop.email},owner,true,`);
  const everything = Object.values(files).join('');
  for (const secret of ['secret-hash', 'Rahasia lain', other.tenantId, other.userId, other.email]) {
    expect(everything).not.toContain(secret);
  }

  const found = (await send(boss, 'GET', `/platform/tenants?q=${shop.email}`)).json<{ items: PlatformTenant[] }>().items[0];
  expect(Date.now() - Date.parse(found?.exportedAt ?? '')).toBeLessThan(60_000);
  const audit = await withTenant(database.db, shop.tenantId, (tx) =>
    tx.select().from(auditLog).where(eq(auditLog.action, 'export')));
  expect(audit).toMatchObject([{ entity: 'tenants', userId: shop.userId }]);
});

test('the tables open in Excel with Indonesian settings if that was asked', async () => {
  await database.db.update(tenants).set({ cashRoundingStep: '0.5' }).where(eq(tenants.id, shop.tenantId));
  await withTenant(database.db, shop.tenantId, (tx) =>
    tx.insert(customers).values({ tenantId: shop.tenantId, createdBy: shop.userId, code: 'C1', name: 'Budi; 1.5', creditLimit: '1250.5' }));
  const cellsOf = (text: string | undefined, separator: string) => {
    const [header = '', row = ''] = text?.replace('\uFEFF', '').split('\r\n') ?? [];
    return (name: string) => row.split(separator)[header.split(separator).indexOf(name)];
  };
  const files = await download(shop, '?language=id');
  expect(cellsOf(files['company.csv'], ';')('cash_rounding_step')).toBe('0,5000');
  expect(files['customers.csv']).toMatch(/;"Budi; 1\.5";/);
  expect(files['customers.csv']).toContain(';1250,5000\r\n');
  expect(cellsOf((await download())['company.csv'], ',')('cash_rounding_step')).toBe('0.5000');
});

test('only owners download, and not more than 10 times an hour', async () => {
  const roles = PERMISSIONS['administer' satisfies Permission] as readonly Role[];
  expect(roles).toEqual(['owner']);
  await database.db.update(memberships).set({ role: 'accountant' }).where(eq(memberships.userId, shop.userId));
  expect((await send(shop, 'GET', '/export')).statusCode).toBe(403);
  await database.db.update(memberships).set({ role: 'owner' }).where(eq(memberships.userId, shop.userId));
  const statuses = await Promise.all(Array.from({ length: 11 }, async () => (await send(shop, 'GET', '/export')).statusCode));
  expect(statuses.sort()).toEqual([...Array.from({ length: 10 }, () => 200), 429]);
});
