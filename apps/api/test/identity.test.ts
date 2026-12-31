import { memberships, sessions, users } from '@pos/db/platform';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import { sessionSchema, totpSetupSchema } from '@pos/shared';
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { hashPassword, verifyPassword } from '../src/modules/identity/password.ts';
import {
  base32,
  matchTotp,
  openSecret,
  sealSecret,
  totpCode,
} from '../src/modules/identity/totp.ts';

const PASSWORD = 'correct horse battery';
const key = Buffer.alloc(32, 7);
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof buildApp>>;
let passwordHash: string;

beforeAll(async () => {
  database = await createTestDatabase();
  passwordHash = await hashPassword(PASSWORD);
});
// A fresh app per test starts with empty rate limits.
beforeEach(async () => {
  app = await buildApp({ db: database.db, secretKey: key });
  app.get('/api/v1/test/auth', { config: { access: 'public' } }, (request) => ({ auth: request.auth }));
});
afterEach(async () => {
  vi.useRealTimers();
  await app.close();
});
afterAll(() => database.close());

type Role = 'owner' | 'cashier';

async function createUser(role: Role = 'cashier') {
  const { tenantId, userId } = await createTenant(database.db);
  await database.db.update(users).set({ passwordHash }).where(eq(users.id, userId));
  await database.db.update(memberships).set({ role }).where(eq(memberships.userId, userId));
  return { tenantId, userId, email: `${userId}@example.com` };
}

/** Sends requests like one browser: it keeps the session cookie. */
function browser() {
  let cookies: Record<string, string> = {};
  const send = async (method: 'GET' | 'POST' | 'PUT', path: string, body?: object) => {
    const response = await app.inject({
      method,
      url: `/api/v1${path}`,
      cookies,
      ...(body && { body }),
    });
    for (const { name, value } of response.cookies) cookies = value ? { [name]: value } : {};
    return response;
  };
  return {
    send,
    login: (email: string, password = PASSWORD) => send('POST', '/login', { email, password }),
    state: async () => sessionSchema.parse((await send('GET', '/session')).json()),
    copy: () => ({ ...cookies }),
  };
}

/** Moves the clock, because each code works once per 30 seconds. */
const laterBy = (ms: number) =>
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms });

async function readSecret(userId: string) {
  // A setup in progress is on the session. A confirmed one is on the user.
  const [pending] = await database.db
    .select({ secret: sessions.pendingTotpSecret })
    .from(sessions)
    .where(and(eq(sessions.userId, userId), isNotNull(sessions.pendingTotpSecret)))
    .orderBy(desc(sessions.createdAt));
  const [user] = await database.db.select().from(users).where(eq(users.id, userId));
  const stored = pending?.secret ?? user?.totpSecret;
  if (!stored) throw new Error('No secret');
  return { stored, secret: openSecret(key, userId, stored) };
}
const codeNow = async (userId: string) =>
  totpCode((await readSecret(userId)).secret, Math.floor(Date.now() / 30_000));

async function enableTotp(userId: string, client: ReturnType<typeof browser>) {
  const setup = totpSetupSchema.parse((await client.send('POST', '/totp')).json());
  const response = await client.send('POST', '/totp/verify', { code: await codeNow(userId) });
  expect(response.json()).toMatchObject({ status: 'ready' });
  return setup.recoveryCodes;
}

test('login sets a hardened cookie and gives access to the only company', async () => {
  const user = await createUser();
  const client = browser();
  const response = await client.login(` ${user.email.toUpperCase()} `);
  expect(response.statusCode).toBe(200);
  expect(response.cookies).toMatchObject([
    { name: '__Host-session', httpOnly: true, secure: true, sameSite: 'Strict', path: '/' },
  ]);
  expect(response.json()).toMatchObject({ status: 'ready', tenant: { id: user.tenantId } });
  expect((await client.send('GET', '/test/auth')).json()).toEqual({
    auth: { tenantId: user.tenantId, userId: user.userId, role: 'cashier' },
  });
});

test('the database stores no usable session token', async () => {
  const user = await createUser();
  const client = browser();
  await client.login(user.email);
  const { rows } = await database.owner.query<{ hash: Buffer }>(
    'SELECT token_hash AS hash FROM sessions WHERE user_id = $1',
    [user.userId],
  );
  expect(rows[0]?.hash).toHaveLength(32);
  expect(Object.values(client.copy())).not.toContain(rows[0]?.hash.toString('base64url'));
});

test('a wrong password, an unknown email and a disabled user get the same answer', async () => {
  const user = await createUser();
  const disabled = await createUser();
  await database.db.update(users).set({ status: 'disabled' }).where(eq(users.id, disabled.userId));
  const responses = [
    await browser().login(user.email, 'wrong'),
    await browser().login('nobody@example.com'),
    await browser().login(disabled.email),
  ];
  for (const response of responses) {
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual(responses[0]?.json());
    expect(response.cookies).toEqual([]);
  }
});

test('a session is refused after logout, even with a copied cookie', async () => {
  const user = await createUser();
  const client = browser();
  await client.login(user.email);
  const cookies = client.copy();
  expect((await client.send('POST', '/logout')).statusCode).toBe(204);
  expect(client.copy()).toEqual({});
  const response = await app.inject({ url: '/api/v1/session', cookies });
  expect(response.statusCode).toBe(401);
});

test.each([
  ['revoked', 'UPDATE sessions SET revoked_at = now() WHERE user_id = $1'],
  ['expired', 'UPDATE sessions SET expires_at = now() WHERE user_id = $1'],
  ['of a disabled user', "UPDATE users SET status = 'disabled' WHERE id = $1"],
])('a session that is %s is refused at once', async (_name, statement) => {
  const user = await createUser();
  const client = browser();
  await client.login(user.email);
  expect((await client.send('GET', '/session')).statusCode).toBe(200);
  await database.owner.query(statement, [user.userId]);
  expect((await client.send('GET', '/session')).statusCode).toBe(401);
  expect((await client.send('GET', '/test/auth')).json()).toEqual({ auth: null });
});

test('logging in again ends the previous session', async () => {
  const user = await createUser();
  const client = browser();
  await client.login(user.email);
  const cookies = client.copy();
  await client.login(user.email);
  expect((await app.inject({ url: '/api/v1/session', cookies })).statusCode).toBe(401);
  expect((await client.state()).status).toBe('ready');
});

test('a user with two companies must choose, and only among their own', async () => {
  const [user, other, stranger] = [await createUser(), await createUser(), await createUser()];
  const { userId } = user;
  const membership = { tenantId: other.tenantId, userId, createdBy: userId };
  await database.db.insert(memberships).values({ ...membership, role: 'cashier' });
  const client = browser();
  await client.login(user.email);
  expect(await client.state()).toMatchObject({ status: 'tenant_required', tenant: null });
  expect((await client.send('GET', '/test/auth')).json()).toEqual({ auth: null });

  const choose = (tenantId: string) => client.send('PUT', '/session/tenant', { tenantId });
  expect((await choose(stranger.tenantId)).statusCode).toBe(403);
  expect((await choose(other.tenantId)).json()).toMatchObject({
    status: 'ready',
    tenant: { id: other.tenantId },
  });

  // Losing the membership ends access without a new login.
  await database.db
    .update(memberships)
    .set({ active: false })
    .where(and(eq(memberships.userId, userId), eq(memberships.tenantId, other.tenantId)));
  expect((await client.send('GET', '/test/auth')).json()).toEqual({ auth: null });
});

test('an owner gets no access until two-factor is set up', async () => {
  const user = await createUser('owner');
  const client = browser();
  expect((await client.login(user.email)).json()).toMatchObject({
    status: 'totp_setup_required',
    tenants: [],
  });
  expect((await client.send('GET', '/test/auth')).json()).toEqual({ auth: null });

  const setup = totpSetupSchema.parse((await client.send('POST', '/totp')).json());
  const { stored, secret } = await readSecret(user.userId);
  expect(setup.secret).toBe(base32(secret));
  expect(setup.uri).toContain(`secret=${setup.secret}`);
  expect(stored.includes(secret)).toBe(false);

  const verified = await client.send('POST', '/totp/verify', { code: await codeNow(user.userId) });
  expect(verified.json()).toMatchObject({ status: 'ready' });
});

test('platform administrators must use two-factor too', async () => {
  const user = await createUser();
  await database.db.update(users).set({ isPlatformAdmin: true }).where(eq(users.id, user.userId));
  expect((await browser().login(user.email)).json()).toMatchObject({
    status: 'totp_setup_required',
  });
});

test('with two-factor on, a password alone gives no access and cannot replace the secret', async () => {
  const user = await createUser('owner');
  const first = browser();
  await first.login(user.email);
  const other = browser();
  await other.login(user.email);
  await enableTotp(user.userId, first);
  // A session opened before two-factor was turned on must verify as well.
  expect((await other.state()).status).toBe('totp_required');
  expect((await other.send('GET', '/test/auth')).json()).toEqual({ auth: null });
  expect((await other.send('POST', '/totp')).statusCode).toBe(409);

  const wrong = await other.send('POST', '/totp/verify', { code: '000000' });
  expect(wrong.statusCode).toBe(401);
  laterBy(60_000);
  const right = await other.send('POST', '/totp/verify', { code: await codeNow(user.userId) });
  expect(right.json()).toMatchObject({ status: 'ready' });
});

test('a two-factor code works once, even when sent twice at the same moment', async () => {
  const user = await createUser('owner');
  const first = browser();
  await first.login(user.email);
  await enableTotp(user.userId, first);
  laterBy(60_000);
  const clients = [browser(), browser()];
  for (const client of clients) await client.login(user.email);
  const code = await codeNow(user.userId);
  const responses = await Promise.all(
    clients.map((client) => client.send('POST', '/totp/verify', { code })),
  );
  expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 401]);
});

async function lostAuthenticator() {
  const user = await createUser('owner');
  const old = browser();
  await old.login(user.email);
  const codes = await enableTotp(user.userId, old);
  const client = browser();
  await client.login(user.email);
  const recover = (code: string, from = client) => from.send('POST', '/totp/recover', { code });
  return { user, old, codes, client, recover };
}

test('a recovery code leads to a new authenticator, which replaces everything old', async () => {
  const { user, old, codes, client, recover } = await lostAuthenticator();
  expect(new Set(codes).size).toBe(8);
  expect(codes[0]).toMatch(/^[A-Z2-7]{5}-[A-Z2-7]{5}$/);

  // Case, spaces and dashes do not matter.
  const typed = ` ${(codes[0] ?? '').toLowerCase().replace('-', ' ')}`;
  expect((await recover(typed)).json()).toMatchObject({
    status: 'totp_setup_required',
    tenants: [],
  });
  expect((await client.send('GET', '/test/auth')).json()).toEqual({ auth: null });

  const newCodes = await enableTotp(user.userId, client);
  expect((await old.send('GET', '/session')).statusCode).toBe(401);
  const next = browser();
  await next.login(user.email);
  expect((await recover(codes[1] ?? '', next)).statusCode).toBe(401);
  expect((await recover(newCodes[0] ?? '', next)).statusCode).toBe(200);
});

test('an abandoned recovery uses up its code but keeps the authenticator', async () => {
  const { user, old, codes, client, recover } = await lostAuthenticator();
  await recover(codes[0] ?? '');
  await client.send('POST', '/logout');
  await client.login(user.email);
  expect((await client.state()).status).toBe('totp_required');
  expect((await recover(codes[0] ?? '')).statusCode).toBe(401);
  expect((await old.state()).status).toBe('ready');
  laterBy(60_000);
  const code = await codeNow(user.userId);
  expect((await client.send('POST', '/totp/verify', { code })).json()).toMatchObject({
    status: 'ready',
  });
});

test('a recovery code works once, even when sent twice at the same moment', async () => {
  const { user, codes, client, recover } = await lostAuthenticator();
  const other = browser();
  await other.login(user.email);
  const responses = await Promise.all([
    recover(codes[0] ?? '', client),
    recover(codes[0] ?? '', other),
  ]);
  expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 401]);
});

test('recovery codes belong to one user, and guesses share the two-factor limit', async () => {
  const [a, b] = [await lostAuthenticator(), await lostAuthenticator()];
  expect((await a.recover(b.codes[0] ?? '')).statusCode).toBe(401);
  for (let i = 0; i < 9; i++) await a.recover('AAAAA-AAAAA');
  expect((await a.recover(a.codes[0] ?? '')).statusCode).toBe(429);
});

test('setup finished in one session blocks a setup already started in another', async () => {
  const user = await createUser('owner');
  const [first, second] = [browser(), browser()];
  // codeNow reads the newest session with a setup in progress, so `first` signs in last.
  await second.login(user.email);
  await first.login(user.email);
  await second.send('POST', '/totp');
  const code = await codeNow(user.userId);
  await enableTotp(user.userId, first);
  expect((await second.send('POST', '/totp/verify', { code })).statusCode).toBe(401);
  expect((await second.state()).status).toBe('totp_required');
});

test('login attempts are limited per account and address, then allowed again', async () => {
  const [user, colleague] = [await createUser(), await createUser()];
  for (let i = 0; i < 10; i++) {
    expect((await browser().login(user.email, 'wrong')).statusCode).toBe(401);
  }
  const blocked = await browser().login(user.email);
  expect(blocked.statusCode).toBe(429);
  expect(blocked.json()).toMatchObject({ code: 'rate_limited' });
  expect((await browser().login(colleague.email)).statusCode).toBe(200);
  laterBy(15 * 60_000);
  expect((await browser().login(user.email)).statusCode).toBe(200);
});

test('two-factor guesses are limited across sessions', async () => {
  const user = await createUser('owner');
  const first = browser();
  await first.login(user.email);
  await enableTotp(user.userId, first);
  laterBy(60_000);
  const code = await codeNow(user.userId);
  const wrong = code === '000000' ? '000001' : '000000';
  for (let i = 0; i < 10; i++) {
    const client = browser();
    await client.login(user.email);
    expect((await client.send('POST', '/totp/verify', { code: wrong })).statusCode).toBe(401);
  }
  const client = browser();
  await client.login(user.email);
  expect((await client.send('POST', '/totp/verify', { code })).statusCode).toBe(429);
});

test.each([
  [{ 'sec-fetch-site': 'cross-site' }, 403],
  [{ 'sec-fetch-site': 'same-site' }, 403],
  [{ origin: 'https://evil.example' }, 403],
  [{ origin: 'null' }, 403],
  [{ 'sec-fetch-site': 'same-origin' }, 204],
  [{ origin: 'https://shop.example' }, 204],
])('a state change with headers %o returns %i', async (headers, status) => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/logout',
    headers: { host: 'shop.example', ...headers },
  });
  expect(response.statusCode).toBe(status);
});

test('an encoded path does not skip the cross-site check', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/%61pi/v1/logout',
    headers: { 'sec-fetch-site': 'cross-site' },
  });
  expect(response.statusCode).toBe(403);
});

test('codes match the RFC 6238 test vectors', () => {
  const secret = Buffer.from('12345678901234567890');
  const at = (seconds: number) => totpCode(secret, Math.floor(seconds / 30));
  expect([at(59), at(1111111109), at(1234567890), at(20000000000)]).toEqual([
    '287082',
    '081804',
    '005924',
    '353130',
  ]);
  expect(base32(secret)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  expect(matchTotp(secret, '287082', 59_000 + 30_000)).toBe(1);
  expect(matchTotp(secret, '287082', 59_000 + 61_000)).toBeNull();
});

test('a sealed secret opens only for its own user', () => {
  const sealed = sealSecret(key, 'a', Buffer.from('secret'));
  expect(openSecret(key, 'a', sealed).toString()).toBe('secret');
  expect(() => openSecret(key, 'b', sealed)).toThrow();
});

test('password hashes are salted argon2id', async () => {
  expect(passwordHash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  expect(await hashPassword(PASSWORD)).not.toBe(passwordHash);
  expect(await verifyPassword(PASSWORD, passwordHash)).toBe(true);
  expect(await verifyPassword('wrong', passwordHash)).toBe(false);
  expect(await verifyPassword(PASSWORD, undefined)).toBe(false);
});
