import { randomUUID } from 'node:crypto';
import { auditLog, withTenant } from '@pos/db';
import { memberships, users } from '@pos/db/platform';
import { createTestDatabase } from '@pos/db/testing';
import type { Role } from '@pos/shared';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import type { Auth } from '../src/app.ts';
import type { Message } from '../src/mail.ts';
import { createApp, createUser, PASSWORD } from './helpers.ts';

const NEW_PASSWORD = 'a new long password';
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof createApp>>;
let owner: Awaited<ReturnType<typeof createUser>>;
let auth: Auth | null;
let outbox: Message[];
let mailWorks: boolean;

beforeAll(async () => {
  database = await createTestDatabase();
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
  // Stands in for the session of a signed-in owner, which identity.test.ts covers.
  app.addHook('onRequest', (request, _reply, done) => {
    if (auth) request.auth = auth;
    done();
  });
  owner = await createUser(database.db, 'owner');
  auth = { tenantId: owner.tenantId, userId: owner.userId, role: 'owner' };
});
afterEach(() => app.close());
afterAll(() => database.close());

const send = (method: 'GET' | 'POST' | 'PATCH', path: string, body?: object) =>
  app.inject({ method, url: `/api/v1${path}`, ...(body && { body }) });
const login = (email: string, password: string) => send('POST', '/login', { email, password });
const newEmail = () => `${randomUUID()}@example.com`;
const invite = (email: string, role: Role = 'cashier') =>
  send('POST', '/invitations', { email, role });

/** Reads the token from the last email, as a person opening the link would. */
function linkToken(page: 'accept-invitation' | 'reset-password'): string {
  const token = outbox.at(-1)?.text.split(`https://pos.example/${page}#`)[1]?.split('\n')[0];
  if (!token) throw new Error(`No ${page} link was sent`);
  return token;
}
async function invited(email = newEmail(), role: Role = 'cashier') {
  expect((await invite(email, role)).statusCode).toBe(204);
  return { email, token: linkToken('accept-invitation') };
}
async function resetToken(email: string, language?: 'id' | 'en') {
  const sent = outbox.length;
  expect((await send('POST', '/password-reset', { email, language })).statusCode).toBe(204);
  await vi.waitFor(() => { expect(outbox.length).toBe(sent + 1); });
  return linkToken('reset-password');
}
const accept = (token: string, password: string | undefined = NEW_PASSWORD) =>
  send('POST', '/invitations/accept', { token, password });
const confirmReset = (token: string, password = NEW_PASSWORD) =>
  send('POST', '/password-reset/confirm', { token, password });
const expireTokens = () =>
  database.owner.query("UPDATE user_tokens SET expires_at = now() WHERE revoked_at IS NULL");
const INVALID = { code: 'invalid_link' };

test('invitations follow the language of the company, and password links that of the device', async () => {
  const setLanguage = (language: string) =>
    database.owner.query('UPDATE tenants SET language = $1', [language]);
  await setLanguage('id');
  try {
    await invited(newEmail(), 'manager');
  } finally {
    await setLanguage('en');
  }
  expect(outbox.at(-1)?.subject).toBe('Bergabung dengan Test shop di POS');
  expect(outbox.at(-1)?.text).toMatch(/sebagai manajer\.\n\n.*dalam 7 hari:\nhttps:/s);

  const { email, token } = await invited();
  await accept(token);
  await resetToken(email);
  expect(outbox.at(-1)?.subject).toBe('Atur ulang kata sandi Anda');
  await resetToken(email, 'en');
  expect(outbox.at(-1)?.subject).toBe('Reset your password');
});

test('an invited person chooses a password and joins with the offered role', async () => {
  const { email, token } = await invited(newEmail(), 'manager');
  expect(outbox).toMatchObject([{ to: email, subject: 'Join Test shop on POS' }]);
  expect((await login(email, NEW_PASSWORD)).statusCode).toBe(401);

  const lookup = await send('POST', '/invitations/lookup', { token });
  expect(lookup.json()).toEqual({ company: 'Test shop', email, needsPassword: true });
  expect((await send('POST', '/invitations/accept', { token })).statusCode).toBe(400);
  expect((await accept(token, 'too short')).statusCode).toBe(400);
  // Neither failure used up the link.
  expect((await accept(token)).statusCode).toBe(204);
  expect((await login(email, NEW_PASSWORD)).json()).toMatchObject({
    status: 'ready',
    tenant: { id: owner.tenantId, role: 'manager' },
  });
});

test('used, replaced, cancelled, expired and made-up invitations fail', async () => {
  const { token: used } = await invited();
  await accept(used);

  const { email, token: replaced } = await invited();
  const { token: current } = await invited(email);

  const { email: other, token: cancelled } = await invited();
  const list = await send('GET', `/invitations?q=${other.toUpperCase()}`);
  const { items } = list.json<{ items: { id: string }[] }>();
  expect(items).toHaveLength(1);
  expect((await send('POST', `/invitations/${items[0]?.id ?? ''}/cancel`)).statusCode).toBe(204);

  for (const token of [used, replaced, cancelled, 'made-up']) {
    expect((await accept(token)).json()).toMatchObject(INVALID);
    expect((await send('POST', '/invitations/lookup', { token })).json()).toMatchObject(INVALID);
  }
  await expireTokens();
  const expired = await accept(current);
  expect(expired.statusCode).toBe(422);
  expect(expired.json()).toMatchObject(INVALID);
});

test('an invitation accepted twice at the same moment works once', async () => {
  const { token } = await invited();
  const codes = (await Promise.all([accept(token), accept(token)])).map((r) => r.statusCode);
  expect(codes.sort()).toEqual([204, 422]);
});

test('someone with an account joins another company and keeps their password', async () => {
  const person = await createUser(database.db);
  const { token } = await invited(person.email);
  const lookup = await send('POST', '/invitations/lookup', { token });
  expect(lookup.json()).toMatchObject({ needsPassword: false });
  // The link must not work as a password reset.
  expect((await accept(token)).statusCode).toBe(400);
  expect((await send('POST', '/invitations/accept', { token })).statusCode).toBe(204);
  expect((await login(person.email, NEW_PASSWORD)).statusCode).toBe(401);
  const session = await login(person.email, PASSWORD);
  expect(session.json<{ tenants: unknown[] }>().tenants).toHaveLength(2);
});

test('a link works only for its own purpose', async () => {
  const { token } = await invited();
  expect((await confirmReset(token)).json()).toMatchObject(INVALID);
  const person = await createUser(database.db);
  expect((await accept(await resetToken(person.email))).json()).toMatchObject(INVALID);
});

test('members cannot be invited again', async () => {
  expect((await invite(owner.email)).json()).toMatchObject({ code: 'already_member' });
  expect(outbox).toEqual([]);
});

test('a failed email is reported, and inviting again works', async () => {
  const email = newEmail();
  mailWorks = false;
  const response = await invite(email);
  expect(response.statusCode).toBe(503);
  expect(response.json()).toMatchObject({ code: 'email_failed' });
  mailWorks = true;
  expect((await accept((await invited(email)).token)).statusCode).toBe(204);
});

test('a password reset replaces the password and ends every session', async () => {
  const person = await createUser(database.db);
  const session = await login(person.email, PASSWORD);
  const cookies = Object.fromEntries(session.cookies.map(({ name, value }) => [name, value]));
  const token = await resetToken(person.email);
  expect((await confirmReset(token, 'too short')).statusCode).toBe(400);
  expect((await confirmReset(token)).statusCode).toBe(204);

  expect((await app.inject({ url: '/api/v1/session', cookies })).statusCode).toBe(401);
  expect((await login(person.email, PASSWORD)).statusCode).toBe(401);
  expect((await login(person.email, NEW_PASSWORD)).statusCode).toBe(200);
});

test('used, replaced, expired and made-up reset links fail', async () => {
  const person = await createUser(database.db);
  const replaced = await resetToken(person.email);
  const used = await resetToken(person.email);
  const simultaneous = await Promise.all([confirmReset(used), confirmReset(used)]);
  expect(simultaneous.map((r) => r.statusCode).sort()).toEqual([204, 422]);
  const expired = await resetToken(person.email);
  await expireTokens();
  for (const token of [replaced, used, expired, 'made-up']) {
    const response = await confirmReset(token, 'another long password');
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject(INVALID);
  }
  expect((await login(person.email, NEW_PASSWORD)).statusCode).toBe(200);
});

test('asking for a reset does not reveal who has an account, and sends them nothing', async () => {
  const disabled = await createUser(database.db);
  await database.db.update(users).set({ status: 'disabled' }).where(eq(users.id, disabled.userId));
  const pending = await invited();
  for (const email of [newEmail(), disabled.email, pending.email]) {
    const response = await send('POST', '/password-reset', { email });
    expect([response.statusCode, response.body]).toEqual([204, '']);
  }
  // A real request afterwards shows that the earlier ones had time to send.
  const person = await createUser(database.db);
  await resetToken(person.email);
  expect(outbox.map(({ to }) => to)).toEqual([pending.email, person.email]);
});

test('the database stores no usable link', async () => {
  const { token } = await invited();
  const { rows } = await database.owner.query<{ row: string }>(
    'SELECT user_tokens::text AS row FROM user_tokens',
  );
  expect(rows.some(({ row }) => row.includes(token))).toBe(false);
});

const member = async (role: Role) => {
  const { email, token } = await invited(newEmail(), role);
  await accept(token);
  const { items } = (await send('GET', `/users?q=${email}`)).json<{ items: { id: string }[] }>();
  return { email, id: items[0]?.id ?? '' };
};

test('changing a user takes effect at once, is audited, and refuses stale edits', async () => {
  const { email, id } = await member('cashier');
  const session = await login(email, NEW_PASSWORD);
  const cookies = Object.fromEntries(session.cookies.map(({ name, value }) => [name, value]));
  const patch = (role: Role, active: boolean, version: number) =>
    send('PATCH', `/users/${id}`, { role, active, version });

  expect((await patch('manager', true, 1)).json()).toEqual({
    id,
    email,
    role: 'manager',
    active: true,
    version: 2,
  });
  const stale = await patch('cashier', true, 1);
  expect(stale.statusCode).toBe(409);
  expect((await patch('manager', false, 2)).statusCode).toBe(200);
  const state = await app.inject({ url: '/api/v1/session', cookies });
  expect(state.json()).toMatchObject({ status: 'tenant_required', tenants: [] });
  expect((await invite(email)).statusCode).toBe(409);

  const log = await withTenant(database.db, owner.tenantId, (tx) =>
    tx.select().from(auditLog).orderBy(auditLog.id),
  );
  expect(log).toMatchObject([
    { action: 'invite', userId: owner.userId, after: { email, role: 'cashier' } },
    { action: 'create', userId: id, after: { role: 'cashier', active: true } },
    { action: 'update', before: { role: 'cashier' }, after: { role: 'manager' } },
    { action: 'update', before: { active: true }, after: { active: false } },
  ]);
});

test('a company always keeps an active owner, even when two leave at once', async () => {
  const demote = (id: string) =>
    send('PATCH', `/users/${id}`, { role: 'cashier', active: true, version: 1 });
  const alone = await demote(owner.userId);
  expect(alone.statusCode).toBe(422);
  expect(alone.json()).toMatchObject({ code: 'last_owner' });

  const second = await member('owner');
  const codes = await Promise.all([demote(owner.userId), demote(second.id)]);
  expect(codes.map((r) => r.statusCode).sort()).toEqual([200, 422]);
});

test('users and invitations of another company are out of reach', async () => {
  const { token } = await invited();
  const mine = (await send('GET', '/invitations')).json<{ items: { id: string }[] }>().items[0];
  const stranger = await createUser(database.db, 'owner');
  auth = { tenantId: stranger.tenantId, userId: stranger.userId, role: 'owner' };

  expect((await send('GET', '/users')).json()).toMatchObject({ items: [{ email: stranger.email }] });
  expect((await send('GET', '/invitations')).json()).toEqual({ items: [], nextCursor: null });
  expect((await send('POST', `/invitations/${mine?.id ?? ''}/cancel`)).statusCode).toBe(404);
  const change = { role: 'cashier', active: false, version: 1 };
  expect((await send('PATCH', `/users/${owner.userId}`, change)).statusCode).toBe(404);
  expect((await accept(token)).statusCode).toBe(204);
});

test('only owners manage users', async () => {
  for (const role of ['accountant', 'manager', 'cashier'] as const) {
    auth = { tenantId: owner.tenantId, userId: owner.userId, role };
    expect((await send('GET', '/users')).statusCode).toBe(403);
    expect((await invite(newEmail(), 'owner')).statusCode).toBe(403);
  }
  auth = null;
  expect((await send('GET', '/users')).statusCode).toBe(401);
});

test('the user list is paged by email', async () => {
  for (const letter of ['a', 'b', 'c']) {
    const userId = randomUUID();
    const email = `${letter}-${userId}@example.com`;
    await database.db.insert(users).values({ id: userId, email, passwordHash: 'x' });
    const { tenantId } = owner;
    await database.db
      .insert(memberships)
      .values({ tenantId, userId, createdBy: userId, role: 'cashier' });
  }
  type Page = { items: { email: string }[]; nextCursor: string | null };
  const seen: string[] = [];
  let cursor: string | null = '';
  while (cursor !== null) {
    const query: string = cursor && `&cursor=${encodeURIComponent(cursor)}`;
    const page: Page = (await send('GET', `/users?limit=2${query}`)).json<Page>();
    expect(page.items.length).toBeLessThanOrEqual(2);
    seen.push(...page.items.map(({ email }) => email));
    cursor = page.nextCursor;
  }
  expect(seen).toHaveLength(4);
  expect(seen).toEqual([...new Set(seen)].sort());
});
