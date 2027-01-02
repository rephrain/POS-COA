import { randomUUID } from 'node:crypto';
import { accounts, moneyEntries, periods, withTenant } from '@pos/db';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import {
  accountSchema,
  journalSchema,
  listResponseSchema,
  moneyEntrySchema,
  periodSchema,
  type AccountRole,
  type MoneyEntry,
  type Period,
} from '@pos/shared';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Auth } from '../src/app.ts';
import { createAccountingSetup } from '../src/modules/accounting/template.ts';
import { createApp } from './helpers.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof createApp>>;
let auth: Auth;
let chart: Map<AccountRole | null, string>;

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

type Method = 'GET' | 'POST' | 'PATCH';
const send = (method: Method, path: string, body?: object, key: string = randomUUID()) =>
  app.inject({
    method,
    url: `/api/v1${path}`,
    headers: { 'idempotency-key': key },
    ...(body && { body }),
  });
const id = (role: AccountRole): string => {
  const found = chart.get(role);
  if (!found) throw new Error(`No ${role} account`);
  return found;
};

async function newCompany(): Promise<void> {
  auth = { ...(await createTenant(database.db)), role: 'owner' };
  await withTenant(database.db, auth.tenantId, async (tx) => {
    await createAccountingSetup(tx, auth, 'en');
    await tx.insert(periods).values({
      tenantId: auth.tenantId,
      createdBy: auth.userId,
      startsOn: '2027-03-01',
      endsOn: '2027-03-31',
    });
  });
  const { items } = listResponseSchema(accountSchema).parse((await send('GET', '/accounts')).json());
  chart = new Map(items.map((account) => [account.role, account.id]));
}
beforeEach(newCompany);

/** Balances by role, positive for debit, without accounts at zero. */
async function balances(): Promise<Record<string, string>> {
  const { rows } = await withTenant(database.db, auth.tenantId, (tx) =>
    tx.execute<{ role: string; balance: string }>(sql`
      SELECT r.role, trim_scale(sum(l.debit - l.credit))::text AS balance
      FROM journal_lines l JOIN account_roles r ON r.account_id = l.account_id
      GROUP BY r.role HAVING sum(l.debit - l.credit) <> 0`),
  );
  return Object.fromEntries(rows.map(({ role, balance }) => [role, balance]));
}
const listPeriods = async () =>
  listResponseSchema(periodSchema).parse((await send('GET', '/periods')).json()).items;
async function setPeriod(status: Period['status']) {
  const [period] = await listPeriods();
  const response = await send('PATCH', `/periods/${period?.id ?? ''}`, {
    status,
    version: period?.version,
    ...(status === 'open' && { reason: 'Late invoice' }),
  });
  expect(response.statusCode).toBe(200);
}

const expense = () => ({
  kind: 'expense',
  docDate: '2027-03-10',
  amount: '1000',
  fromAccountId: id('CASH'),
  toAccountId: id('OPEX'),
  note: 'Electricity',
});
async function draft(change: object = {}): Promise<MoneyEntry> {
  const response = await send('POST', '/money-entries', { ...expense(), ...change });
  expect(response.statusCode).toBe(201);
  return moneyEntrySchema.parse(response.json());
}
const postEntry = ({ id: entryId, version }: MoneyEntry, key?: string) =>
  send('POST', `/money-entries/${entryId}/post`, { version }, key);
async function posted(change: object = {}): Promise<MoneyEntry> {
  const response = await postEntry(await draft(change));
  expect(response.statusCode).toBe(200);
  return moneyEntrySchema.parse(response.json());
}
const reverseEntry = (entryId: string, body: object = { date: '2027-03-20' }, key?: string) =>
  send('POST', `/money-entries/${entryId}/reverse`, body, key);

const journal = (change: object = {}) => ({
  date: '2027-03-10',
  memo: 'Loan',
  lines: [
    { accountId: id('BANK'), debit: '500', credit: '0' },
    { accountId: id('RETAINED'), debit: '0', credit: '500' },
  ],
  ...change,
});

// --- Money entries

test.each([
  ['expense', 'CASH', 'OPEX', { CASH: '-1000', OPEX: '1000' }, 'EXP-2027-000001'],
  ['cash_transfer', 'CASH', 'BANK', { CASH: '-1000', BANK: '1000' }, 'TRF-2027-000001'],
  ['capital', null, 'BANK', { BANK: '1000', CAPITAL: '-1000' }, 'CAP-2027-000001'],
  ['drawings', 'CASH', null, { CASH: '-1000', DRAWINGS: '1000' }, 'DRW-2027-000001'],
] as const)('%s: drafted, posted and reversed', async (kind, from, to, expected, number) => {
  const accountsOf = { fromAccountId: from && id(from), toAccountId: to && id(to) };
  const entry = await draft({ kind, ...accountsOf });
  expect(entry).toMatchObject({ status: 'draft', number: null });
  expect(await balances()).toEqual({});

  expect((await postEntry(entry)).json()).toMatchObject({ status: 'posted', number });
  expect(await balances()).toEqual(expected);

  const reversal = moneyEntrySchema.parse((await reverseEntry(entry.id)).json());
  expect(reversal).toMatchObject({
    status: 'posted',
    number: number.replace(/1$/, '2'),
    docDate: '2027-03-20',
    reversesId: entry.id,
  });
  expect(await balances()).toEqual({});
  const { items } = listResponseSchema(moneyEntrySchema).parse(
    (await send('GET', '/money-entries')).json(),
  );
  expect(items.map(({ id: entryId, status }) => [entryId, status])).toEqual([
    [reversal.id, 'posted'],
    [entry.id, 'reversed'],
  ]);
  expect(items[1]?.reversedById).toBe(reversal.id);
});

test('a draft can be edited, but only from its latest version', async () => {
  const entry = await draft();
  const edit = (version: number, amount: string) =>
    send('PATCH', `/money-entries/${entry.id}`, { ...expense(), amount, version });
  expect((await edit(1, '2000')).json()).toMatchObject({ amount: '2000.0000', version: 2 });
  expect((await edit(1, '3000')).json()).toMatchObject({ code: 'stale_version' });
  // Someone who saw 1,000 must not post 2,000.
  expect((await postEntry(entry)).json()).toMatchObject({ code: 'stale_version' });
  expect((await postEntry({ ...entry, version: 2 })).statusCode).toBe(200);
  expect(await balances()).toEqual({ CASH: '-2000', OPEX: '2000' });
  expect((await edit(3, '9')).json()).toMatchObject({ code: 'not_draft' });
});

test('repeating a request posts and reverses once', async () => {
  const entry = await draft();
  const [first, repeat] = [await postEntry(entry, 'a'), await postEntry(entry, 'a')];
  expect([first.statusCode, repeat.statusCode]).toEqual([200, 200]);
  expect(repeat.json()).toEqual(first.json());
  const again = await postEntry({ ...entry, version: 2 });
  expect(again.json()).toMatchObject({ code: 'not_draft' });

  const reversals = await Promise.all([1, 2, 3].map(() => reverseEntry(entry.id)));
  expect(reversals.map(({ statusCode }) => statusCode).sort()).toEqual([201, 422, 422]);
  expect(await balances()).toEqual({});
});

test('posting the same draft at the same moment posts it once, without a gap in the numbers', async () => {
  const entry = await draft();
  const responses = await Promise.all([1, 2, 3].map(() => postEntry(entry)));
  expect(responses.map(({ statusCode }) => statusCode).sort()).toEqual([200, 422, 422]);
  expect(await balances()).toEqual({ CASH: '-1000', OPEX: '1000' });
  expect((await posted()).number).toBe('EXP-2027-000002');
});

test('drafts and reversals cannot be reversed, and nothing can be dated before its original', async () => {
  const code = async (entryId: string, date: string) =>
    (await reverseEntry(entryId, { date })).json<{ code: string }>().code;
  expect(await code((await draft()).id, '2027-03-20')).toBe('not_reversible');
  const entry = await posted();
  expect(await code(entry.id, '2027-03-09')).toBe('invalid_date');
  const reversal = moneyEntrySchema.parse((await reverseEntry(entry.id)).json());
  expect(await code(reversal.id, '2027-03-20')).toBe('not_reversible');
});

test('without a date, a reversal is never dated before its original', async () => {
  // Well after today, whenever this runs.
  await withTenant(database.db, auth.tenantId, (tx) =>
    tx.insert(periods).values({
      tenantId: auth.tenantId,
      createdBy: auth.userId,
      startsOn: '2999-01-01',
      endsOn: '2999-01-31',
    }),
  );
  const entry = await posted({ docDate: '2999-01-15' });
  expect((await reverseEntry(entry.id, {})).json()).toMatchObject({ docDate: '2999-01-15' });
});

interface Change {
  kind?: string;
  docDate?: string;
  amount?: string;
  fromAccountId?: AccountRole | null;
  toAccountId?: AccountRole;
}
test.each<[string, Change, number]>([
  ['a control account', { toAccountId: 'AR' }, 422],
  ['cost of goods sold as an expense', { toAccountId: 'COGS' }, 422],
  ['money from a control account', { fromAccountId: 'INVENTORY' }, 422],
  ['money from clearing', { fromAccountId: 'CLEARING' }, 422],
  ['a transfer to an expense', { kind: 'cash_transfer' }, 422],
  ['a transfer to the same account', { kind: 'cash_transfer', toAccountId: 'CASH' }, 400],
  ['no account to pay from', { fromAccountId: null }, 400],
  ['an account that does not belong', { kind: 'capital' }, 400],
  ['a zero amount', { amount: '0.00' }, 400],
  ['a negative amount', { amount: '-5' }, 400],
  ['a thousands separator', { amount: '1.000' }, 400],
  ['a date that does not exist', { docDate: '2027-02-30' }, 400],
  ['a date before 2000', { docDate: '1999-12-31' }, 400],
])('%s is refused as soon as the draft is saved', async (_name, change, status) => {
  const { fromAccountId: from, toAccountId: to, ...rest } = change;
  const response = await send('POST', '/money-entries', {
    ...expense(),
    ...rest,
    ...(from !== undefined && { fromAccountId: from && id(from) }),
    ...(to !== undefined && { toAccountId: id(to) }),
  });
  expect(response.statusCode).toBe(status);
});

test('a draft is checked again when it is posted', async () => {
  const [wages] = await withTenant(database.db, auth.tenantId, (tx) =>
    tx
      .insert(accounts)
      .values({
        tenantId: auth.tenantId,
        createdBy: auth.userId,
        code: '6110',
        name: 'Wages',
        type: 'expense',
      })
      .returning(),
  );
  const entry = await draft({ toAccountId: wages?.id });
  await withTenant(database.db, auth.tenantId, (tx) =>
    tx.update(accounts).set({ active: false }).where(eq(accounts.code, '6110')),
  );
  expect((await postEntry(entry)).json()).toMatchObject({ code: 'invalid_account' });
  // The failed attempt used no number.
  expect((await posted()).number).toBe('EXP-2027-000001');
});

test('the database itself protects posted money entries', async () => {
  const entry = await posted();
  const change = (set: Partial<typeof moneyEntries.$inferInsert>) =>
    withTenant(database.db, auth.tenantId, (tx) =>
      tx.update(moneyEntries).set(set).where(eq(moneyEntries.id, entry.id)),
    );
  const refused = { cause: { message: expect.stringContaining('cannot be changed') as string } };
  await expect(change({ amount: '1' })).rejects.toMatchObject(refused);
  await expect(change({ note: null })).rejects.toMatchObject(refused);
  await expect(change({ status: 'draft', number: null, postedAt: null })).rejects.toMatchObject(refused);
  const other = await posted();
  const both = change({ status: 'reversed', reversedById: other.id, amount: '1' });
  await expect(both).rejects.toMatchObject(refused);
  const asOwner = async (statement: string) => {
    const client = await database.owner.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [auth.tenantId]);
      await client.query(statement);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  };
  await expect(asOwner('DELETE FROM money_entries')).rejects.toThrow('cannot be changed');
  await expect(asOwner('TRUNCATE money_entries')).rejects.toThrow('cannot be changed');
});

// --- Manual journals

test('a manual journal posts at once and can be reversed once', async () => {
  const response = await send('POST', '/journals', journal());
  expect(response.statusCode).toBe(201);
  const entry = journalSchema.parse(response.json());
  expect(entry).toMatchObject({
    number: 'JV-2027-000001',
    sourceType: 'manual_journal',
    memo: 'Loan',
    reversed: false,
  });
  expect(entry.lines).toEqual([
    { accountId: id('BANK'), debit: '500.0000', credit: '0.0000' },
    { accountId: id('RETAINED'), debit: '0.0000', credit: '500.0000' },
  ]);
  expect(await balances()).toEqual({ BANK: '500', RETAINED: '-500' });

  const reverse = (entryId: string) =>
    send('POST', `/journals/${entryId}/reverse`, { date: '2027-03-31' });
  const reversals = await Promise.all([reverse(entry.id), reverse(entry.id)]);
  expect(reversals.map(({ statusCode }) => statusCode).sort()).toEqual([201, 409]);
  expect(await balances()).toEqual({});

  const { items } = listResponseSchema(journalSchema).parse((await send('GET', '/journals')).json());
  expect(items.map(({ sourceType, reversed }) => [sourceType, reversed])).toEqual([
    ['manual_journal_reversal', false],
    ['manual_journal', true],
  ]);
  // The refused attempt used no number.
  expect(items[0]).toMatchObject({ number: 'JV-2027-000002', memo: 'Reversal of JV-2027-000001' });
  expect((await reverse(items[0]?.id ?? '')).json()).toMatchObject({ code: 'not_reversible' });
  expect((await reverse(randomUUID())).statusCode).toBe(404);
});

test('repeating a manual journal posts it once', async () => {
  const [first, repeat] = [
    await send('POST', '/journals', journal(), 'j'),
    await send('POST', '/journals', journal(), 'j'),
  ];
  expect(repeat.json()).toEqual(first.json());
  expect(await balances()).toEqual({ BANK: '500', RETAINED: '-500' });
  const reused = await send('POST', '/journals', journal({ memo: 'Other' }), 'j');
  expect(reused.json()).toMatchObject({ code: 'idempotency_key_reused' });
  const missing = await app.inject({ method: 'POST', url: '/api/v1/journals', body: journal() });
  expect(missing.statusCode).toBe(400);
});

test('the journal of a document can only be reversed through the document', async () => {
  await posted();
  const { items } = listResponseSchema(journalSchema).parse((await send('GET', '/journals')).json());
  expect(items[0]).toMatchObject({ sourceType: 'expense', memo: 'EXP-2027-000001: Electricity' });
  const response = await send('POST', `/journals/${items[0]?.id ?? ''}/reverse`, {});
  expect(response.json()).toMatchObject({ code: 'not_reversible' });
});

// Typed by hand from the control accounts in docs/architecture.md.
test.each(['AR', 'INVENTORY', 'TAX_IN', 'AP', 'GRNI', 'TAX_OUT', 'TAX_DUE'] as const)(
  'a manual journal cannot touch the control account %s',
  async (role) => {
    for (const [own, other] of [[['500', '0'], ['0', '500']], [['0', '500'], ['500', '0']]] as const) {
      const lines = [
        { accountId: id(role), debit: own[0], credit: own[1] },
        { accountId: id('BANK'), debit: other[0], credit: other[1] },
      ];
      const response = await send('POST', '/journals', journal({ lines }));
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({ code: 'invalid_account' });
    }
    expect(await balances()).toEqual({});
  },
);

test('a manual journal must balance, with one side on every line', async () => {
  const post = async (...sides: [string, string][]) => {
    const lines = sides.map(([debit, credit]) => ({ accountId: id('BANK'), debit, credit }));
    const response = await send('POST', '/journals', journal({ lines }));
    return [response.statusCode, response.json<{ code: string }>().code];
  };
  expect(await post(['500', '0'], ['0', '499'])).toEqual([422, 'unbalanced']);
  expect(await post(['500', '500'], ['500', '500'])).toEqual([400, 'validation']);
  expect(await post(['500', '0'], ['0', '500'], ['0', '0'])).toEqual([400, 'validation']);
  expect(await post(['500', '0'])).toEqual([400, 'validation']);
  expect(await post(['-500', '0'], ['0', '-500'])).toEqual([400, 'validation']);
  expect(await post(['1.000', '0'], ['0', '1.000'])).toEqual([400, 'invalid_amount']);
  expect(await balances()).toEqual({});
});

// --- Periods

test('a closed period rejects every kind of entry until it is opened again', async () => {
  const entry = await posted();
  const waiting = await draft();
  const manual = journalSchema.parse((await send('POST', '/journals', journal())).json());
  const before = await balances();
  await setPeriod('closed');

  const attempts = () =>
    Promise.all([
      postEntry(waiting),
      reverseEntry(entry.id),
      send('POST', '/journals', journal()),
      send('POST', `/journals/${manual.id}/reverse`, { date: '2027-03-31' }),
    ]);
  for (const response of await attempts()) {
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ code: 'period_closed' });
  }
  expect(await balances()).toEqual(before);

  await setPeriod('open');
  const codes = (await attempts()).map(({ statusCode }) => statusCode);
  expect(codes).toEqual([200, 201, 201, 201]);
});

test('closing a period waits for an entry that is being posted', async () => {
  const entries = await Promise.all(Array.from({ length: 5 }, () => draft()));
  const [period] = await listPeriods();
  const [closing, ...posts] = await Promise.all([
    send('PATCH', `/periods/${period?.id ?? ''}`, { status: 'closed', version: 1 }),
    ...entries.map((entry) => postEntry(entry)),
  ]);
  expect(closing.statusCode).toBe(200);
  const done = posts.filter(({ statusCode }) => statusCode === 200).length;
  expect(posts.every(({ statusCode }) => statusCode === 200 || statusCode === 422)).toBe(true);
  // Every accepted entry is complete, and every refused one left nothing.
  const total = String(done * 1000);
  expect(await balances()).toEqual(done ? { CASH: `-${total}`, OPEX: total } : {});
});

test('months are opened next to existing ones, once', async () => {
  const add = async (month: string) => {
    const response = await send('POST', '/periods', { month });
    return [response.statusCode, response.json<{ code?: string }>().code];
  };
  expect(await add('2027-03')).toEqual([409, 'duplicate']);
  expect(await add('2027-05')).toEqual([422, 'period_gap']);
  expect(await add('2027-01')).toEqual([422, 'period_gap']);
  expect(await add('2027-13')).toEqual([400, 'validation']);
  expect(await add('2027-04')).toEqual([201, undefined]);
  expect(await add('2027-02')).toEqual([201, undefined]);
  const both = await Promise.all([add('2027-05'), add('2027-05')]);
  expect(both.map(([status]) => status).sort()).toEqual([201, 409]);
  expect((await listPeriods()).map(({ startsOn, endsOn }) => `${startsOn} ${endsOn}`)).toEqual([
    '2027-05-01 2027-05-31',
    '2027-04-01 2027-04-30',
    '2027-03-01 2027-03-31',
    '2027-02-01 2027-02-28',
  ]);
  const page = await send('GET', '/periods?limit=2&cursor=2027-04-01');
  expect(page.json()).toMatchObject({ nextCursor: null, items: [{ startsOn: '2027-03-01' }, {}] });
  expect((await posted({ docDate: '2027-02-28' })).status).toBe('posted');
});

test('opening the same month many times at once never fails with a server error', async () => {
  for (const month of ['2027-04', '2027-05', '2027-06', '2027-07', '2027-08']) {
    const responses = await Promise.all(
      Array.from({ length: 8 }, () => send('POST', '/periods', { month })),
    );
    const statuses = responses.map(({ statusCode }) => statusCode).sort();
    expect(statuses).toEqual([201, ...Array.from({ length: 7 }, () => 409)]);
  }
});

test('a stale period change is refused', async () => {
  const [period] = await listPeriods();
  await setPeriod('closed');
  const response = await send('PATCH', `/periods/${period?.id ?? ''}`, {
    status: 'open',
    version: 1,
    reason: 'x',
  });
  expect(response.json()).toMatchObject({ code: 'stale_version' });
});

test('reopening a period needs a reason, which is logged', async () => {
  const [period] = await listPeriods();
  await setPeriod('closed');
  const reopen = (extra: object) =>
    send('PATCH', `/periods/${period?.id ?? ''}`, { status: 'open', version: 2, ...extra });
  expect((await reopen({})).statusCode).toBe(400);
  expect((await reopen({ reason: '  ' })).statusCode).toBe(400);
  expect((await reopen({ reason: 'Late invoice' })).statusCode).toBe(200);
  const { rows } = await withTenant(database.db, auth.tenantId, (tx) =>
    tx.execute<{ after: object }>(sql`SELECT after FROM audit_log ORDER BY id DESC LIMIT 1`),
  );
  expect(rows).toEqual([{ after: { status: 'open', reason: 'Late invoice' } }]);
});

// --- Both lists, and access

test('lists page by date and filter', async () => {
  for (const [docDate, note] of [['2027-03-05', 'b'], ['2027-03-09', 'Rent'], ['2027-03-05', 'a']]) {
    await posted({ docDate, note });
  }
  for (const [path, date] of [['/money-entries', 'docDate'], ['/journals', 'date']] as const) {
    const get = async (query: string) =>
      (await send('GET', `${path}?${query}`)).json<{
        items: Record<string, string>[];
        nextCursor: string | null;
      }>();
    const seen: Record<string, string>[] = [];
    let cursor: string | null = null;
    do {
      const page = await get(`limit=1${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen.map((item) => item[date])).toEqual(['2027-03-09', '2027-03-05', '2027-03-05']);
    expect(new Set(seen.map((item) => item['id'])).size).toBe(3);
    expect((await get('q=rent')).items).toHaveLength(1);
    expect((await get('q=exp-2027-000003')).items).toHaveLength(1);
    expect((await get('from=2027-03-06')).items).toHaveLength(1);
    expect((await get('to=2027-03-06')).items).toHaveLength(2);
    expect((await send('GET', `${path}?cursor=nonsense`)).statusCode).toBe(400);
  }
});

test('another company sees and changes nothing', async () => {
  const entry = await posted();
  const theirDraft = await draft();
  const manual = journalSchema.parse((await send('POST', '/journals', journal())).json());
  const [period] = await listPeriods();
  const theirCash = id('CASH');
  await newCompany();
  for (const path of ['/money-entries', '/journals']) {
    expect((await send('GET', path)).json()).toEqual({ items: [], nextCursor: null });
  }
  const responses = await Promise.all([
    postEntry(theirDraft),
    reverseEntry(entry.id),
    send('PATCH', `/money-entries/${theirDraft.id}`, { ...expense(), version: 1 }),
    send('POST', `/journals/${manual.id}/reverse`, {}),
    send('PATCH', `/periods/${period?.id ?? ''}`, { status: 'closed', version: 1 }),
  ]);
  expect(responses.map(({ statusCode }) => statusCode)).toEqual([404, 404, 404, 404, 404]);
  const response = await send('POST', '/money-entries', { ...expense(), fromAccountId: theirCash });
  expect(response.json()).toMatchObject({ code: 'invalid_account' });
});

test.each(['manager', 'cashier'] as const)('a %s has no access', async (role) => {
  auth = { ...auth, role };
  const responses = await Promise.all([
    ...['/periods', '/money-entries', '/journals'].map((path) => send('GET', path)),
    send('POST', '/periods', { month: '2027-04' }),
    send('POST', '/money-entries', expense()),
    send('POST', '/journals', journal()),
  ]);
  expect(responses.map(({ statusCode }) => statusCode)).toEqual([403, 403, 403, 403, 403, 403]);
});

test('every change is in the audit log', async () => {
  const entry = await posted();
  await reverseEntry(entry.id);
  await send('POST', '/journals', journal());
  await send('POST', '/periods', { month: '2027-04' });
  const { rows } = await withTenant(database.db, auth.tenantId, (tx) =>
    tx.execute<{ change: string }>(
      sql`SELECT entity || ' ' || action AS change FROM audit_log ORDER BY id`,
    ),
  );
  expect(rows.map(({ change }) => change)).toEqual([
    'money_entries create',
    'money_entries post',
    'money_entries reverse',
    'journal_entries post',
    'periods create',
  ]);
});
