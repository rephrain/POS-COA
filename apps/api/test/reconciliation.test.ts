import { randomUUID } from 'node:crypto';
import { accounts, periods, withTenant } from '@pos/db';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import type { MoneyEntry, Reconciliation, unreconciledSchema } from '@pos/shared';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { z } from 'zod';
import type { Auth } from '../src/app.ts';
import { createAccountingSetup } from '../src/modules/accounting/template.ts';
import { createApp } from './helpers.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof createApp>>;
let auth: Auth;
let bank: string;
let cash: string;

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

const query = async <T extends Record<string, unknown>>(statement: string) =>
  (await withTenant(database.db, auth.tenantId, (tx) => tx.execute<T>(sql.raw(statement)))).rows;

async function newCompany(): Promise<void> {
  auth = { ...(await createTenant(database.db)), role: 'owner' };
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  await withTenant(database.db, auth.tenantId, async (tx) => {
    await createAccountingSetup(tx, auth, 'en');
    await tx.insert(periods).values({ ...owned, startsOn: '2027-01-01', endsOn: '2027-12-31' });
  });
  const roles = await query<{ role: string; id: string }>('SELECT role, account_id AS id FROM account_roles');
  const account = (role: string) => roles.find((found) => found.role === role)?.id ?? '';
  [bank, cash] = [account('BANK'), account('CASH')];
}
beforeEach(newCompany);

const send = (method: 'GET' | 'POST', path: string, body?: object, key: string = randomUUID()) =>
  app.inject({
    method,
    url: `/api/v1/${path}`,
    headers: { 'idempotency-key': key },
    ...(body && { body }),
  });
const result = (response: Awaited<ReturnType<typeof send>>) =>
  [response.statusCode, response.json<{ code?: string }>().code] as const;

/** Money that comes into a bank account, or goes out of it if the amount is negative. */
async function move(amount: number, docDate: string, account = bank): Promise<MoneyEntry> {
  const comesIn = amount > 0;
  const draft = await send('POST', 'money-entries', {
    kind: comesIn ? 'capital' : 'drawings',
    docDate,
    amount: String(Math.abs(amount)),
    fromAccountId: comesIn ? null : account,
    toAccountId: comesIn ? account : null,
    supplierId: null,
    note: null,
  });
  expect(draft.statusCode, draft.body).toBe(201);
  const { id, version } = draft.json<MoneyEntry>();
  const posted = await send('POST', `money-entries/${id}/post`, { version });
  expect(posted.statusCode, posted.body).toBe(200);
  return posted.json<MoneyEntry>();
}
type Open = z.infer<typeof unreconciledSchema>;
const open = async (to = '2027-12-31', account = bank) =>
  (await send('GET', `bank-reconciliations/unreconciled?accountId=${account}&to=${to}`)).json<Open>();
const linesOf = ({ items }: Open) => items.map(({ date, amount }) => `${date} ${Number(amount)}`);
const reconcile = (lineIds: string[], balance: string, date: string, account = bank, key?: string) =>
  send('POST', 'bank-reconciliations', {
    accountId: account, statementDate: date, statementBalance: balance, lineIds,
  }, key);
const idsOf = async (to: string, account = bank) => (await open(to, account)).items.map(({ id }) => id);
const undo = ({ id }: Reconciliation, key?: string) =>
  send('POST', `bank-reconciliations/${id}/undo`, undefined, key);

test('each statement adds up from the ones before it', async () => {
  await move(1_000_000, '2027-03-01');
  await move(-200_000, '2027-03-05');
  await move(50_000, '2027-03-28');
  const march = await open('2027-03-20');
  expect(march).toMatchObject({ reconciled: '0.0000', lastDate: null, hasMore: false });
  expect(linesOf(march)).toEqual(['2027-03-01 1000000', '2027-03-05 -200000']);
  expect(march.items[0]).toMatchObject({ sourceType: 'capital' });
  expect(march.items[0]?.memo).toMatch(/^CAP-2027-000001/);
  const ids = march.items.map(({ id }) => id);

  const off = await reconcile(ids.slice(0, 1), '800000', '2027-03-20');
  expect(result(off)).toEqual([422, 'not_reconciled']);
  expect(off.json<{ message: string }>().message).toContain('by -200000');
  const first = await reconcile(ids, '800000', '2027-03-20');
  expect(first.statusCode, first.body).toBe(201);
  expect(first.json()).toMatchObject({ statementBalance: '800000.0000', lineCount: 2, undoneAt: null });

  const rest = await open();
  expect(rest).toMatchObject({ reconciled: '800000.0000', lastDate: '2027-03-20' });
  expect(linesOf(rest)).toEqual(['2027-03-28 50000']);
  const restIds = rest.items.map(({ id }) => id);
  // Not before its own date, nor before the last statement, nor with an entry of that statement.
  expect(result(await reconcile(restIds, '850000', '2027-03-27'))).toEqual([409, 'not_open']);
  expect(result(await reconcile(restIds, '850000', '2027-03-19'))).toEqual([422, 'invalid_date']);
  expect(result(await reconcile([...ids, ...restIds], '1650000', '2027-03-31'))).toEqual([409, 'not_open']);
  expect((await reconcile(restIds, '850000', '2027-03-31')).statusCode).toBe(201);
  expect((await open()).items).toEqual([]);
});

test('an entry that is not on the statement stays for the next one, and a reversal is a new entry', async () => {
  await move(100, '2027-03-01');
  const mistake = await move(30, '2027-03-02');
  const [first, second] = await idsOf('2027-03-31');
  expect((await reconcile([first ?? ''], '100', '2027-03-31')).statusCode).toBe(201);
  expect(await idsOf('2027-04-30')).toEqual([second]);
  await send('POST', `money-entries/${mistake.id}/reverse`, { date: '2027-04-01' });
  const both = await open('2027-04-30');
  expect(linesOf(both)).toEqual(['2027-03-02 30', '2027-04-01 -30']);
  expect((await reconcile(both.items.map(({ id }) => id), '100', '2027-04-30')).statusCode).toBe(201);
});

test('an overdrawn account has a negative balance', async () => {
  await move(-500, '2027-03-01');
  const ids = await idsOf('2027-03-31');
  expect(result(await reconcile(ids, '500', '2027-03-31'))).toEqual([422, 'not_reconciled']);
  expect((await reconcile(ids, '-500', '2027-03-31')).statusCode).toBe(201);
});

test('only the last statement can be undone, and then its entries are open again', async () => {
  await move(100, '2027-03-01');
  await move(40, '2027-04-01');
  const [first, second] = await idsOf('2027-04-30');
  const march = (await reconcile([first ?? ''], '100', '2027-03-31')).json<Reconciliation>();
  const april = (await reconcile([second ?? ''], '140', '2027-04-30')).json<Reconciliation>();
  expect(result(await undo(march))).toEqual([422, 'not_last']);
  const key = randomUUID();
  expect((await undo(april, key)).json<Reconciliation>().undoneAt).toBeTruthy();
  expect((await undo(april, key)).statusCode).toBe(200);
  expect(result(await undo(april))).toEqual([422, 'not_last']);
  expect(await open()).toMatchObject({ reconciled: '100.0000', lastDate: '2027-03-31', items: [{ id: second }] });
  expect((await reconcile([second ?? ''], '140', '2027-04-30')).statusCode).toBe(201);
  const listed = (await send('GET', `bank-reconciliations?accountId=${bank}`)).json<{ items: Reconciliation[] }>();
  expect(listed.items.map(({ undoneAt, lineCount }) => [undoneAt === null, lineCount])).toEqual([
    [true, 1], [false, 1], [true, 1],
  ]);
});

test('the same statement twice at once is saved once', async () => {
  await move(100, '2027-03-01');
  const ids = await idsOf('2027-03-31');
  const key = randomUUID();
  const sent = await Promise.all([
    ...[1, 2, 3].map(() => reconcile(ids, '100', '2027-03-31')),
    ...[1, 2].map(() => reconcile(ids, '100', '2027-03-31', bank, key)),
  ]);
  const saved = sent.filter(({ statusCode }) => statusCode === 201);
  expect(new Set(saved.map((response) => response.json<Reconciliation>().id)).size).toBe(1);
  expect(sent.every(({ statusCode }) => [201, 409].includes(statusCode))).toBe(true);
  expect(await query('SELECT id FROM bank_reconciliations')).toHaveLength(1);
});

test('each bank account has its own statements, and other accounts have none', async () => {
  const second = randomUUID();
  await withTenant(database.db, auth.tenantId, (tx) =>
    tx.insert(accounts).values({
      id: second, tenantId: auth.tenantId, createdBy: auth.userId, code: '1111', name: 'BCA', type: 'asset', parentId: bank,
    }),
  );
  await move(100, '2027-03-01');
  await move(70, '2027-03-01', second);
  await move(5, '2027-03-01', cash);
  const [mine, theirs] = [await idsOf('2027-03-31'), await idsOf('2027-03-31', second)];
  expect([mine.length, theirs.length]).toEqual([1, 1]);
  expect(result(await reconcile([...mine, ...theirs], '170', '2027-03-31'))).toEqual([409, 'not_open']);
  expect((await reconcile(theirs, '70', '2027-03-31', second)).statusCode).toBe(201);
  expect(await idsOf('2027-03-31')).toEqual(mine);
  const inHand = await send('GET', `bank-reconciliations/unreconciled?accountId=${cash}&to=2027-03-31`);
  expect(result(inHand)).toEqual([422, 'invalid_account']);
  expect(result(await reconcile(mine, '100', '2027-03-31', cash))).toEqual([422, 'invalid_account']);
});

test('only an owner or accountant of the company reconciles', async () => {
  await move(100, '2027-03-01');
  const ids = await idsOf('2027-03-31');
  const owner = auth;
  for (const role of ['manager', 'cashier'] as const) {
    auth = { ...owner, role };
    expect((await reconcile(ids, '100', '2027-03-31')).statusCode).toBe(403);
    expect((await send('GET', 'bank-reconciliations')).statusCode).toBe(403);
  }
  auth = { ...owner, role: 'accountant' };
  const saved = (await reconcile(ids, '100', '2027-03-31')).json<Reconciliation>();
  expect(saved.lineCount).toBe(1);

  const theirs = bank;
  await newCompany();
  expect((await send('GET', 'bank-reconciliations')).json()).toEqual({ items: [], nextCursor: null });
  expect((await undo(saved)).statusCode).toBe(404);
  expect(result(await reconcile(ids, '100', '2027-03-31', theirs))).toEqual([422, 'invalid_account']);
  expect(result(await reconcile(ids, '100', '2027-03-31'))).toEqual([409, 'not_open']);
});

test('a saved reconciliation cannot change', async () => {
  await move(100, '2027-03-01');
  const saved = (await reconcile(await idsOf('2027-03-31'), '100', '2027-03-31')).json<Reconciliation>();
  const refused = [
    'UPDATE bank_reconciliations SET statement_balance = 5',
    'DELETE FROM bank_reconciliations',
    'DELETE FROM reconciliation_lines',
  ];
  for (const statement of refused) await expect(query(statement), statement).rejects.toThrow();
  await undo(saved);
  for (const statement of [
    ...refused,
    'UPDATE bank_reconciliations SET undone_at = NULL',
    'UPDATE reconciliation_lines SET undone = false',
  ]) {
    await expect(query(statement), statement).rejects.toThrow();
  }
});
