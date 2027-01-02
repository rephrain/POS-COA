import { randomUUID } from 'node:crypto';
import { withTenant } from '@pos/db';
import { createTestDatabase } from '@pos/db/testing';
import { sessionSchema } from '@pos/shared';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import type { Message } from '../src/mail.ts';
import { post } from '../src/modules/accounting/posting/engine.ts';
import { createApp, createUser, PASSWORD } from './helpers.ts';

const NEW_PASSWORD = 'a new long password';
const COMPANY = { name: 'Toko Maju', timezone: 'Asia/Jakarta', currency: 'IDR', decimals: 0 };
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof createApp>>;
let outbox: Message[];

beforeAll(async () => {
  database = await createTestDatabase();
});
beforeEach(async () => {
  outbox = [];
  app = await createApp(database.db, {
    send: (message) => {
      outbox.push(message);
      return Promise.resolve();
    },
  });
});
afterEach(() => app.close());
afterAll(() => database.close());

const send = (path: string, body: object) =>
  app.inject({ method: 'POST', url: `/api/v1${path}`, body });
const newEmail = () => `${randomUUID()}@example.com`;
async function signupToken(email: string, language?: 'id' | 'en'): Promise<string> {
  const sent = outbox.length;
  expect((await send('/signup', { email, language })).statusCode).toBe(204);
  await vi.waitFor(() => { expect(outbox.length).toBe(sent + 1); });
  const token = outbox.at(-1)?.text.split('https://pos.example/create-company#')[1]?.split('\n')[0];
  if (!token) throw new Error('No signup link was sent');
  return token;
}
const complete = (token: string, company: object = {}, password: string | null = NEW_PASSWORD) =>
  send('/signup/complete', {
    token,
    company: { ...COMPANY, ...company },
    ...(password && { password }),
  });
const login = (email: string, password: string) => send('/login', { email, password });

/** Rows of every table, except tokens, which a failed attempt may already have created. */
async function countRows(): Promise<Record<string, number>> {
  const client = await database.owner.connect();
  try {
    // Read as the owner with RLS lifted, inside a transaction that is rolled back.
    await client.query('BEGIN');
    const { rows: tables } = await client.query<{ name: string }>(
      `SELECT relname AS name FROM pg_class
       WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace AND relname <> 'user_tokens'`,
    );
    const counts: Record<string, number> = {};
    for (const { name } of tables) {
      await client.query(`ALTER TABLE ${name} NO FORCE ROW LEVEL SECURITY`);
      const { rows } = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${name}`);
      counts[name] = rows[0]?.n ?? -1;
    }
    return counts;
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

test('signing up creates a complete company in one step', async () => {
  const email = newEmail();
  const token = await signupToken(email);
  expect((await login(email, NEW_PASSWORD)).statusCode).toBe(401);
  expect((await send('/signup/lookup', { token })).json()).toEqual({ email, needsPassword: true });

  const before = await countRows();
  expect((await complete(token)).statusCode).toBe(204);
  const after = await countRows();
  const added = Object.entries(after)
    .map(([table, count]) => [table, count - (before[table] ?? 0)] as const)
    .filter(([, count]) => count !== 0);
  expect(Object.fromEntries(added)).toEqual({
    tenants: 1,
    memberships: 1,
    accounts: 36,
    account_roles: 26,
    tax_codes: 1,
    payment_methods: 3,
    periods: 1,
    warehouses: 1,
    registers: 1,
    audit_log: 1,
  });

  // Owners must set up two-factor before they see the company.
  const session = sessionSchema.parse((await login(email, NEW_PASSWORD)).json());
  expect(session).toMatchObject({ status: 'totp_setup_required', email });
});

test('a company starts with names and emails in the language that was chosen, Indonesian unless told', async () => {
  const names = async (email: string) => {
    const { rows } = await database.owner.query<{ id: string; language: string }>(
      `SELECT t.id, t.language FROM users u JOIN memberships m ON m.user_id = u.id JOIN tenants t ON t.id = m.tenant_id
       WHERE u.email = $1`,
      [email],
    );
    const { id = '', language } = rows[0] ?? {};
    const found = await withTenant(database.db, id, (tx) => tx.execute<{ name: string }>(`
      SELECT name FROM accounts UNION ALL SELECT name FROM payment_methods UNION ALL SELECT name FROM tax_codes
      UNION ALL SELECT name FROM warehouses UNION ALL SELECT name FROM registers`));
    return { language, names: found.rows.map(({ name }) => name) };
  };
  const indonesian = newEmail();
  await complete(await signupToken(indonesian));
  expect(outbox.at(-1)).toMatchObject({ subject: 'Buat perusahaan Anda di POS' });
  const first = await names(indonesian);
  expect(first.language).toBe('id');
  expect(first.names).toEqual(expect.arrayContaining([
    'Kas', 'Persediaan Barang Dagang', 'PPN Keluaran', 'Beban Penyusutan', 'Tunai', 'Transfer bank', 'Tanpa pajak', 'Gudang utama', 'Kasir 1',
  ]));

  const english = newEmail();
  await complete(await signupToken(english, 'en'), { language: 'en' });
  expect(outbox.at(-1)).toMatchObject({ subject: 'Create your company on POS' });
  const second = await names(english);
  expect(second.language).toBe('en');
  expect(second.names).toEqual(expect.arrayContaining([
    'Cash on Hand', 'Inventory', 'Output Tax', 'Depreciation', 'Cash', 'Bank transfer', 'No tax', 'Main warehouse', 'Register 1',
  ]));
  // No name was forgotten. Only a bank is a bank in both.
  expect(first.names.filter((name) => second.names.includes(name))).toEqual(['Bank']);
  expect((await complete(await signupToken(newEmail()), { language: 'fr' })).statusCode).toBe(400);
});

test('the new company can post at once, in the current month of its own time zone', async () => {
  const email = newEmail();
  await complete(await signupToken(email), { timezone: 'Pacific/Kiritimati', decimals: 2 });
  const { rows } = await database.owner.query<Record<string, string>>(
    `SELECT t.id, m.user_id, t.name, t.slug, t.timezone, t.currency, t.decimals, m.role
     FROM users u JOIN memberships m ON m.user_id = u.id JOIN tenants t ON t.id = m.tenant_id
     WHERE u.email = $1`,
    [email],
  );
  const { id: tenantId = '', user_id: userId = '', slug, ...rest } = rows[0] ?? {};
  expect(rest).toEqual({
    name: 'Toko Maju',
    timezone: 'Pacific/Kiritimati',
    currency: 'IDR',
    decimals: 2,
    role: 'owner',
  });
  expect(slug).toMatch(/^toko-maju-[0-9a-f]{6}$/);

  const { period, entry } = await withTenant(database.db, tenantId, async (tx) => {
    const auth = { tenantId, userId, role: 'owner' } as const;
    return {
      entry: await post(tx, auth, 'opening_invoice', { amount: '12.50' }, { id: randomUUID() }),
      period: (
        await tx.execute('SELECT starts_on::text, ends_on::text, status FROM periods')
      ).rows,
    };
  });
  expect(entry).toBeTruthy();
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Kiritimati' }).format();
  const [year = 0, month = 0] = today.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  expect(period).toEqual([
    { starts_on: `${today.slice(0, 7)}-01`, ends_on: lastDay, status: 'open' },
  ]);
});

test.each(['tenants', 'memberships', 'accounts', 'payment_methods', 'periods', 'warehouses', 'registers', 'audit_log'])(
  'nothing is left behind when saving %s fails, and the link still works',
  async (table) => {
    const email = newEmail();
    const token = await signupToken(email);
    const before = await countRows();
    await database.owner.query(`
      CREATE FUNCTION fail() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$;
      CREATE TRIGGER fail AFTER INSERT ON ${table} EXECUTE FUNCTION fail()`);
    try {
      expect((await complete(token)).statusCode).toBe(500);
    } finally {
      await database.owner.query('DROP FUNCTION fail CASCADE');
    }
    expect(await countRows()).toEqual(before);
    expect((await login(email, NEW_PASSWORD)).statusCode).toBe(401);
    expect((await complete(token)).statusCode).toBe(204);
    expect((await login(email, NEW_PASSWORD)).statusCode).toBe(200);
  },
);

test('a link creates one company, even when sent twice at the same moment', async () => {
  const token = await signupToken(newEmail());
  const before = await countRows();
  const responses = await Promise.all([complete(token), complete(token)]);
  expect(responses.map((response) => response.statusCode).sort()).toEqual([204, 422]);
  expect((await countRows())['tenants']).toBe((before['tenants'] ?? 0) + 1);
  expect((await complete(token)).json()).toMatchObject({ code: 'invalid_link' });
});

test('expired, replaced and made-up links fail', async () => {
  const email = newEmail();
  const replaced = await signupToken(email);
  const expired = await signupToken(email);
  await database.owner.query('UPDATE user_tokens SET expires_at = now() WHERE revoked_at IS NULL');
  for (const token of [replaced, expired, 'made-up']) {
    expect((await complete(token)).json()).toMatchObject({ code: 'invalid_link' });
    expect((await send('/signup/lookup', { token })).statusCode).toBe(422);
  }
});

test('someone with an account adds a company and keeps their password', async () => {
  const person = await createUser(database.db);
  const token = await signupToken(person.email);
  expect((await send('/signup/lookup', { token })).json()).toMatchObject({ needsPassword: false });
  expect((await complete(token)).statusCode).toBe(400);
  expect((await complete(token, {}, null)).statusCode).toBe(204);
  expect((await login(person.email, NEW_PASSWORD)).statusCode).toBe(401);
  expect((await login(person.email, PASSWORD)).statusCode).toBe(200);
});

test('someone invited elsewhere can sign up first and still accept', async () => {
  const email = newEmail();
  await database.db.transaction(async (tx) => {
    await tx.execute(`INSERT INTO users (email, status) VALUES ('${email}', 'invited')`);
  });
  expect((await complete(await signupToken(email))).statusCode).toBe(204);
  expect((await login(email, NEW_PASSWORD)).statusCode).toBe(200);
});

test('a disabled account gets the same answer but no email', async () => {
  const person = await createUser(database.db);
  await database.owner.query("UPDATE users SET status = 'disabled' WHERE id = $1", [person.userId]);
  const response = await send('/signup', { email: person.email });
  expect([response.statusCode, response.body]).toEqual([204, '']);
  const other = newEmail();
  // A real request afterwards shows that the earlier one had time to send.
  await signupToken(other);
  expect(outbox.map(({ to }) => to)).toEqual([other]);
});

test.each([
  ['an unknown time zone', { timezone: 'Mars/Olympus' }],
  ['an offset as time zone', { timezone: '+07' }],
  ['an unknown currency', { currency: 'ZZZ' }],
  ['too many decimals', { decimals: 5 }],
  ['a blank name', { name: '  ' }],
])('%s is refused without using up the link', async (_name, company) => {
  const token = await signupToken(newEmail());
  expect((await complete(token, company)).statusCode).toBe(400);
  expect((await complete(token)).statusCode).toBe(204);
});

test('names without Latin letters still get an address', async () => {
  const email = newEmail();
  expect((await complete(await signupToken(email), { name: '雑貨店' })).statusCode).toBe(204);
  const { rows } = await database.owner.query<{ slug: string }>(
    "SELECT slug FROM tenants WHERE name = '雑貨店'",
  );
  expect(rows[0]?.slug).toMatch(/^company-[0-9a-f]{6}$/);
});
