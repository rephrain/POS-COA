import { randomUUID } from 'node:crypto';
import {
  goodsReceipts, items, periods, poLines, purchaseOrders, receiptLines, suppliers, taxCodes, warehouses, withTenant,
} from '@pos/db';
import { installJobs } from '@pos/db/jobs';
import { memberships, SYSTEM_USER_ID, tenants, users } from '@pos/db/platform';
import { stockBalances, stockMovements } from '@pos/db/stock';
import { createTestDatabase } from '@pos/db/testing';
import type { Alert, Member, PurchaseOrder, Role } from '@pos/shared';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import type { Auth } from '../src/app.ts';
import { JOB_NAMES, reportFailure, runDaily, sendAlertMail, type AlertMail, type JobName } from '../src/jobs/daily.ts';
import { startWorker } from '../src/jobs/start.ts';
import type { Message } from '../src/mail.ts';
import { lockMonths, openMonths } from '../src/modules/accounting/period-jobs.ts';
import { closeFinishedYears } from '../src/modules/accounting/year-closes.ts';
import { provisionTenant } from '../src/modules/tenancy/provision.ts';
import { checkBooks, createApp, mismatches } from './helpers.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof createApp>>;
let auth: Auth;
/** The manager, accountant and cashier of the company, by role. */
let people: Record<Role, string>;
let mails: AlertMail[];

beforeAll(async () => {
  database = await createTestDatabase();
  await installJobs(database.urls.owner);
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
  const { db } = database;
  const tenantId = randomUUID();
  const add = async () => {
    const id = randomUUID();
    await db.insert(users).values({ id, email: `${id}@example.com`, passwordHash: 'x' });
    return id;
  };
  const owner = await add();
  auth = { tenantId, userId: owner, role: 'owner' };
  await withTenant(db, tenantId, (tx) =>
    provisionTenant(tx, auth, { name: 'Toko', timezone: 'Asia/Jakarta', currency: 'IDR', decimals: 0, language: 'en' }),
  );
  people = { owner, accountant: await add(), manager: await add(), cashier: await add() };
  for (const role of ['accountant', 'manager', 'cashier'] as const) {
    await db.insert(memberships).values({ tenantId, userId: people[role], createdBy: owner, role });
  }
}
beforeEach(async () => {
  mails = [];
  await newCompany();
});

const inTenant = <T>(work: Parameters<typeof withTenant<T>>[2]) => withTenant(database.db, auth.tenantId, work);
const query = async <T extends Record<string, unknown>>(statement: string) =>
  (await inTenant((tx) => tx.execute<T>(sql.raw(statement)))).rows;
const queueMail = (_tx: unknown, mail: AlertMail) => {
  mails.push(mail);
  return Promise.resolve();
};
const run = (job: JobName, tenantId = auth.tenantId) => runDaily(database.db, { tenantId, job }, queueMail);
const setTenant = (values: Partial<typeof tenants.$inferInsert>) =>
  database.db.update(tenants).set(values).where(eq(tenants.id, auth.tenantId));
/** As on the next day, when no job was done yet. */
const moveDay = () => query("DELETE FROM idempotency_keys WHERE key LIKE 'daily %'");
const get = async <T>(path: string, role: Role = 'owner') => {
  auth = { ...auth, role };
  const response = await app.inject({ url: `/api/v1/${path}` });
  auth = { ...auth, role: 'owner' };
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{ items: T[]; nextCursor: string | null }>();
};
const alertsOf = async (role: Role = 'owner', state = 'open') =>
  (await get<Alert>(`alerts?state=${state}`, role)).items.map(({ message }) => message);
const mailedTo = () => mails.map(({ userId }) => Object.entries(people).find(([, id]) => id === userId)?.[0]).sort();

/** Writes an entry as a mistake in the app would: balanced, but without a document. */
async function inject(role: string, amount: number, other = 'OPENING'): Promise<void> {
  const [debit, credit] = amount > 0 ? [role, other] : [other, role];
  const line = (no: number, of: string | undefined, sums: string) => `
    INSERT INTO journal_lines (tenant_id, created_by, entry_id, line_no, account_id, debit, credit)
    SELECT '${auth.tenantId}', '${auth.userId}', (SELECT id FROM e), ${no}, account_id, ${sums}
    FROM account_roles WHERE role = '${of ?? ''}' RETURNING id`;
  const size = Math.abs(amount);
  await query(`
    WITH e AS (
      INSERT INTO journal_entries (tenant_id, created_by, entry_date, period_id, source_type, source_id, rule_version)
      SELECT '${auth.tenantId}', '${auth.userId}', starts_on, id, 'mistake', uuidv7(), 1 FROM periods LIMIT 1 RETURNING id
    ), a AS (${line(1, debit, `${size}, 0`)}), b AS (${line(2, credit, `0, ${size}`)}) SELECT 1`);
}
/** Runs SQL as the owner of the tables, past the rules that hold for the app. */
async function asOwner(...statements: string[]): Promise<void> {
  const client = await database.owner.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [auth.tenantId]);
    for (const statement of statements) await client.query(statement);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

// --- The check of the books

test('a mismatch raises an alert and mails those who see the books, once', async () => {
  expect(await run('reconciliation')).toEqual([]);
  expect(await alertsOf()).toEqual([]);

  await inject('INVENTORY', 5000);
  expect(await run('reconciliation'), 'done for today').toBeNull();
  await moveDay();
  await run('reconciliation');
  const message = 'Inventory: the ledger has 5000, but the documents add up to 0.';
  expect(await alertsOf()).toEqual([message]);
  expect(mailedTo()).toEqual(['accountant', 'owner']);
  // Nothing was corrected.
  expect((await mismatches(database.db, auth.tenantId)).map((problem) => problem.message)).toEqual([message]);

  // The next night it is still there and has grown: the same alert, and no second email.
  await inject('INVENTORY', 1);
  await moveDay();
  await run('reconciliation');
  expect(await alertsOf()).toEqual(['Inventory: the ledger has 5001, but the documents add up to 0.']);
  expect(mails).toHaveLength(2);

  await inject('INVENTORY', -5001);
  await moveDay();
  await run('reconciliation');
  expect(await alertsOf()).toEqual([]);
  expect(await alertsOf('accountant', 'resolved')).toHaveLength(1);

  // A new mistake in the same place is a new alert.
  await inject('INVENTORY', 7);
  await moveDay();
  await run('reconciliation');
  expect(mails).toHaveLength(4);
});

test.each([
  ['AR', 'Accounts Receivable: the ledger has 3, but the documents add up to 0.'],
  ['AP', 'Accounts Payable: the ledger has -3, but the documents add up to 0.'],
  ['INVENTORY', 'Inventory: the ledger has 3, but the documents add up to 0.'],
  ['GRNI', 'Goods Received Not Invoiced: the ledger has -3, but the documents add up to 0.'],
  ['TAX_DUE', 'Tax Payable: the ledger has -3, but the documents add up to 0.'],
])('an entry on %s without a document is found', async (role, message) => {
  await checkBooks(database.db, auth.tenantId);
  await inject(role, 3);
  expect((await mismatches(database.db, auth.tenantId)).map((problem) => problem.message)).toEqual([message]);
});

test('entries that do not balance are found, also when they make up for each other', async () => {
  const unbalance = (...lines: [debit: number, credit: number][]) =>
    asOwner(
      'ALTER TABLE journal_lines DISABLE TRIGGER USER',
      ...lines.map(([debit, credit]) => `
        INSERT INTO journal_lines (tenant_id, created_by, entry_id, line_no, account_id, debit, credit)
        SELECT tenant_id, created_by, entry_id, line_no + 2, account_id, ${debit}, ${credit} FROM journal_lines
        WHERE line_no < 3 AND account_id = (SELECT account_id FROM account_roles WHERE role = 'CASH')
          AND ${debit > 0 ? 'debit' : 'credit'} > 0`),
      'ALTER TABLE journal_lines ENABLE TRIGGER USER',
    );
  await inject('CASH', 100, 'SALES');
  await inject('CASH', -100, 'SALES');
  await unbalance([5, 0], [0, 5]);
  expect((await mismatches(database.db, auth.tenantId)).map(({ message }) => message)).toEqual([
    'Journal entries: entries that do not balance: 2, but there should be 0.',
  ]);
  await unbalance();
  await asOwner(
    'ALTER TABLE journal_lines DISABLE TRIGGER USER',
    'DELETE FROM journal_lines WHERE line_no > 2 AND credit > 0',
    'ALTER TABLE journal_lines ENABLE TRIGGER USER',
  );
  expect((await mismatches(database.db, auth.tenantId)).map(({ message }) => message)).toEqual([
    'Trial balance: debits are 5, but credits are 0.',
    'Journal entries: entries that do not balance: 1, but there should be 0.',
  ]);
});

/** A stock item with an amount on hand, without documents. */
async function addItem(values: Partial<typeof items.$inferInsert>, onHand: string | null = null): Promise<string> {
  const id = randomUUID();
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  await inTenant(async (tx) => {
    const [code] = await tx.select().from(taxCodes).limit(1);
    await tx.insert(items).values({
      ...owned, sku: id, name: 'Kopi', kind: 'stock', price: '0', taxCodeId: code?.id ?? '', ...values, id,
    });
    if (onHand === null) return;
    const [warehouse] = await tx.select().from(warehouses);
    const where = { ...owned, itemId: id, warehouseId: warehouse?.id ?? '' };
    await tx.insert(stockBalances).values({ ...where, quantity: onHand });
    if (onHand === '0') return;
    await tx.insert(stockMovements).values({
      ...where, movementDate: '2027-01-01', qty: onHand, value: '0', sourceType: 'test', sourceLineId: randomUUID(),
    });
  });
  return id;
}

test('a stock balance that differs from its movements is found, also without a difference in value', async () => {
  await addItem({}, '5');
  await checkBooks(database.db, auth.tenantId);
  const expected = ['Stock on hand: items that differ from their movements: 1, but there should be 0.'];
  for (const change of ['quantity = 4', 'quantity = 5, total_value = 1']) {
    await query(`UPDATE stock_balances SET ${change}`);
    expect((await mismatches(database.db, auth.tenantId)).map(({ message }) => message), change).toEqual(expected);
  }
});

test('the check sees one moment, so entries that are being posted are no mismatch', async () => {
  const [supplier, item] = [randomUUID(), await addItem({})];
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  const [warehouse] = await inTenant(async (tx) => {
    await tx.insert(suppliers).values({ ...owned, id: supplier, code: 'S', name: 'PT Jaya' });
    return tx.select().from(warehouses);
  });
  let posting = true;
  const post = async () => {
    for (let count = 0; count < 25; count++) {
      const send = (path: string, payload: object) =>
        app.inject({ method: 'POST', url: `/api/v1/goods-receipts${path}`, payload, headers: { 'idempotency-key': randomUUID() } });
      const draft = await send('', {
        poId: null, supplierId: supplier, warehouseId: warehouse?.id, note: null, lines: [{ itemId: item, qty: '1', cost: '100' }],
      });
      const posted = await send(`/${draft.json<{ id: string }>().id}/post`, { version: 1 });
      expect(posted.statusCode, posted.body).toBe(200);
    }
    posting = false;
  };
  const check = async () => {
    let checks = 0;
    while (posting) {
      await moveDay();
      const found = await run('reconciliation');
      if (found) checks++;
      expect(found ?? []).toEqual([]);
    }
    return checks;
  };
  const [, checks] = await Promise.all([post(), check()]);
  expect(checks).toBeGreaterThan(3);
  await checkBooks(database.db, auth.tenantId);
});

// --- Who sees what

test('each role sees and gets only the alerts that concern it', async () => {
  await inject('AR', 3);
  await addItem({ name: 'Teh', reorderPoint: '5', reorderQty: '10' });
  await run('reconciliation');
  await run('reorder');
  await reportFailure(database.db, { tenantId: auth.tenantId, job: 'open-months' }, queueMail);
  const count = async (role: Role) => (await alertsOf(role)).length;
  expect([await count('owner'), await count('accountant'), await count('manager')]).toEqual([3, 2, 1]);
  expect((await alertsOf('manager'))[0]).toBe('Teh is low, with 0 left or on order, but it has no preferred supplier. Change the item, or order it yourself.');
  expect(mailedTo()).toEqual(['accountant', 'accountant', 'manager', 'owner', 'owner', 'owner']);
  auth = { ...auth, role: 'cashier' };
  expect((await app.inject({ url: '/api/v1/alerts' })).statusCode).toBe(403);
});

test('alerts come in pages, newest first', async () => {
  for (const name of ['A', 'B', 'C']) await addItem({ name, reorderPoint: '5', reorderQty: '1' });
  await run('reorder');
  const first = await get<Alert>('alerts?limit=2');
  expect(first.items.map(({ message }) => message.slice(0, 1))).toEqual(['C', 'B']);
  const second = await get<Alert>(`alerts?limit=2&cursor=${first.nextCursor ?? ''}`);
  expect(second.items.map(({ message }) => message.slice(0, 1))).toEqual(['A']);
  expect(second.nextCursor).toBeNull();
});

test('an email has the open alerts, and goes only to people who may still see them', async () => {
  const sent: Message[] = [];
  const mailer = { send: (message: Message) => { sent.push(message); return Promise.resolve(); } };
  const send = () => Promise.all(mails.map((mail) => sendAlertMail(database.db, { mailer, publicUrl: 'https://pos.example' }, mail)));
  await inject('AR', 3);
  await inject('AP', 4);
  await run('reconciliation');
  await database.db.update(memberships).set({ role: 'cashier' }).where(eq(memberships.userId, people.accountant));
  await send();
  expect(sent).toEqual([{
    to: `${people.owner}@example.com`,
    subject: 'The books do not agree at Toko',
    text: expect.stringMatching(/mistake in the app[^]*\n- Accounts Receivable: [^\n]* 3, [^\n]*\n- Accounts Payable: [^\n]* -4, [^\n]*\n\nSee https:\/\/pos\.example\/alerts$/) as string,
  }]);

  // In the language of the company.
  await database.db.update(tenants).set({ language: 'id' }).where(eq(tenants.id, auth.tenantId));
  await send();
  expect(sent[1]).toMatchObject({
    subject: 'Pembukuan tidak cocok di Toko',
    text: expect.stringMatching(/kesalahan aplikasi[^]*\n- Piutang Usaha: di buku besar 3, [^\n]*\n- Utang Usaha: di buku besar -4, [^\n]*\n\nLihat https:\/\/pos\.example\/alerts$/) as string,
  });

  // Solved before the mail went out.
  await inject('AR', -3);
  await inject('AP', -4);
  await moveDay();
  await run('reconciliation');
  await send();
  expect(sent).toHaveLength(2);
  // The company of another person's alert stays closed.
  const [mail] = mails;
  await newCompany();
  if (mail) await sendAlertMail(database.db, { mailer, publicUrl: 'x' }, { ...mail, tenantId: auth.tenantId, userId: people.owner });
  expect(sent).toHaveLength(2);
});

test('the app itself is no user of the company', async () => {
  await run('open-months');
  const members = (await get<Member>('users')).items;
  expect(members.map(({ role }) => role).sort()).toEqual(['accountant', 'cashier', 'manager', 'owner']);
  const change = await app.inject({
    method: 'PATCH', url: `/api/v1/users/${SYSTEM_USER_ID}`, payload: { role: 'owner', active: true, version: 1 },
  });
  expect(change.statusCode).toBe(404);
  expect(await query(`SELECT active FROM memberships WHERE tenant_id = '${auth.tenantId}' AND user_id = '${SYSTEM_USER_ID}'`)).toEqual([{ active: false }]);
  // So the last owner still cannot leave.
  const leave = await app.inject({
    method: 'PATCH', url: `/api/v1/users/${people.owner}`, payload: { role: 'owner', active: false, version: 1 },
  });
  expect(leave.json()).toMatchObject({ code: 'last_owner' });
});

// --- Once a day

test('each job runs once a day, also when two workers start it together', async () => {
  await addItem({ reorderPoint: '5', reorderQty: '10' });
  for (const job of JOB_NAMES) {
    const results = await Promise.allSettled([run(job), run(job), run(job)]);
    const done = results.filter((result) => result.status === 'fulfilled' && result.value !== null);
    expect(done, job).toHaveLength(1);
    expect(await run(job), job).toBeNull();
  }
  expect(await alertsOf()).toHaveLength(1);
});

test('the day is that of the company, not of the server', async () => {
  const at = async (timezone: string) => {
    await setTenant({ timezone });
    return run('open-months');
  };
  // These two never have the same date.
  expect(await at('Etc/GMT+12')).toEqual([]);
  expect(await at('Etc/GMT+12')).toBeNull();
  expect(await at('Pacific/Kiritimati')).toEqual([]);
  expect(await at('Pacific/Kiritimati')).toBeNull();
  const marks = await query<{ k: string; zone: string }>(`SELECT key AS k, to_char(now() AT TIME ZONE 'Pacific/Kiritimati', 'YYYY-MM-DD') AS zone
    FROM idempotency_keys ORDER BY key DESC LIMIT 1`);
  expect(marks[0]?.k).toBe(`daily open-months ${marks[0]?.zone ?? ''}`);
});

test('a suspended company is left alone', async () => {
  await inject('AR', 3);
  await setTenant({ status: 'suspended' });
  for (const job of JOB_NAMES) expect(await run(job)).toBeNull();
  await reportFailure(database.db, { tenantId: auth.tenantId, job: 'reorder' }, queueMail);
  expect([await query('SELECT FROM alerts'), await query('SELECT FROM idempotency_keys'), mails]).toEqual([[], [], []]);
});

test('a job that failed changes nothing and can run again, which resolves its alert', async () => {
  await addItem({ name: 'Teh', reorderPoint: '5', reorderQty: '10' });
  const broken = () => Promise.reject(new Error('The queue is down'));
  await expect(runDaily(database.db, { tenantId: auth.tenantId, job: 'reorder' }, broken)).rejects.toThrow('The queue is down');
  expect(await alertsOf()).toEqual([]);

  const fail = (job: JobName) => reportFailure(database.db, { tenantId: auth.tenantId, job }, queueMail);
  await fail('reorder');
  await fail('reorder');
  await fail('close-years');
  expect(mailedTo(), 'no second email while it lasts').toEqual(['accountant', 'accountant', 'owner', 'owner']);
  await run('reorder');
  expect((await alertsOf('accountant')).map((message) => message.split(' did not')[0])).toEqual(['The year-end close']);
});

// --- Periods

const month = (day: string) => `('${auth.tenantId}', '${auth.userId}', '${day}', ('${day}'::date + interval '1 month - 1 day')::date)`;
const addMonths = (...days: string[]) =>
  query(`INSERT INTO periods (tenant_id, created_by, starts_on, ends_on) VALUES ${days.map(month).join()}`);
const statuses = async () =>
  Object.fromEntries((await query<{ m: string; status: string }>(
    "SELECT to_char(starts_on, 'YYYY-MM') AS m, status FROM periods ORDER BY starts_on")).map(({ m, status }) => [m, status]));
/** A company that started long ago, with these months only. */
async function withMonths(...days: string[]): Promise<void> {
  await asOwner('DELETE FROM periods');
  if (days.length > 0) await addMonths(...days);
  await run('reconciliation');
}
const system = () => ({ ...auth, userId: SYSTEM_USER_ID });

test('a month opens a week early, without gaps', async () => {
  await withMonths('2031-01-01');
  const at = (today: string) => inTenant((tx) => openMonths(tx, system(), { today }));
  await at('2031-01-24');
  expect(Object.keys(await statuses())).toEqual(['2031-01']);
  await at('2031-01-25');
  expect(Object.keys(await statuses())).toEqual(['2031-01', '2031-02']);
  await at('2031-01-26');
  // The worker was off for a long time.
  await at('2031-06-30');
  expect(Object.keys(await statuses())).toEqual(['2031-01', '2031-02', '2031-03', '2031-04', '2031-05', '2031-06', '2031-07']);
  const ends = await query<{ e: string }>('SELECT ends_on::text AS e FROM periods ORDER BY ends_on');
  expect(ends.slice(0, 3).map(({ e }) => e)).toEqual(['2031-01-31', '2031-02-28', '2031-03-31']);
  expect(await query(`SELECT FROM audit_log WHERE entity = 'periods' AND user_id = '${SYSTEM_USER_ID}'`)).toHaveLength(6);

  await withMonths();
  await at('2031-05-20');
  expect(Object.keys(await statuses())).toEqual(['2031-05']);
});

test('the daily job opens the month of today', async () => {
  await withMonths('2026-11-01');
  await run('open-months');
  const rows = await query(`SELECT FROM periods p JOIN tenants t ON t.id = p.tenant_id
    WHERE (now() AT TIME ZONE t.timezone)::date BETWEEN starts_on AND ends_on AND p.status = 'open'`);
  expect(rows).toHaveLength(1);
});

test('months close after the days the company chose, counted again when one is reopened', async () => {
  await withMonths('2031-01-01', '2031-02-01', '2031-03-01');
  const at = (today: string, periodLockDays: number | null = 10) =>
    inTenant((tx) => lockMonths(tx, system(), { today, periodLockDays }));
  await at('2039-01-01', null);
  await at('2031-02-10');
  expect(await statuses()).toEqual({ '2031-01': 'open', '2031-02': 'open', '2031-03': 'open' });
  await at('2031-02-11');
  expect(await statuses()).toEqual({ '2031-01': 'closed', '2031-02': 'open', '2031-03': 'open' });
  const [log] = await query(`SELECT user_id, before, after FROM audit_log WHERE entity = 'periods' AND action = 'update'`);
  expect(log).toEqual({ user_id: SYSTEM_USER_ID, before: { status: 'open' }, after: { status: 'closed', periodLockDays: 10 } });

  const [january] = await inTenant((tx) => tx.select().from(periods).where(eq(periods.startsOn, '2031-01-01')));
  const reopened = await app.inject({
    method: 'PATCH', url: `/api/v1/periods/${january?.id ?? ''}`, payload: { status: 'open', version: 2, reason: 'Late bill' },
  });
  expect(reopened.statusCode, reopened.body).toBe(200);
  const [dates] = await query<{ same: boolean }>(
    `SELECT reopened_on = (now() AT TIME ZONE 'Asia/Jakarta')::date AS same FROM periods WHERE id = '${january?.id ?? ''}'`);
  expect(dates?.same).toBe(true);
  await query(`UPDATE periods SET reopened_on = '2031-02-20' WHERE id = '${january?.id ?? ''}'`);
  await at('2031-03-02');
  expect((await statuses())['2031-01']).toBe('open');
  await at('2031-03-03');
  expect((await statuses())['2031-01']).toBe('closed');
  await at('2031-04-11');
  expect(new Set(Object.values(await statuses()))).toEqual(new Set(['closed']));
});

test('the owner chooses the days, and changes only what was sent', async () => {
  const put = (payload: object, role: Role = 'owner') => {
    auth = { ...auth, role };
    return app.inject({ method: 'PUT', url: '/api/v1/company-settings', payload });
  };
  const first = await put({ periodLockDays: 40, version: 1 });
  expect(first.json()).toMatchObject({ periodLockDays: 40, cashRoundingStep: '0.0000', version: 2 });
  expect((await put({ cashRoundingStep: '100', version: 2 })).json()).toMatchObject({ periodLockDays: 40, cashRoundingStep: '100.0000' });
  const [log] = await query(`SELECT before, after FROM audit_log WHERE entity = 'tenants' AND action = 'update' ORDER BY id LIMIT 1`);
  expect(log).toEqual({ before: { periodLockDays: null }, after: { periodLockDays: 40 } });
  expect((await put({ periodLockDays: null, version: 3 })).json()).toMatchObject({ periodLockDays: null });
  for (const periodLockDays of [-1, 367, 1.5]) expect((await put({ periodLockDays, version: 4 })).statusCode).toBe(400);
  expect((await put({ periodLockDays: 1, version: 4 }, 'accountant')).statusCode).toBe(403);
});

test('a year closes once its months are closed and its days are over, unless people took over', async () => {
  const months = (year: number) => Array.from({ length: 12 }, (_, index) => `${year}-${String(index + 1).padStart(2, '0')}-01`);
  await withMonths(...months(2024), ...months(2025));
  await inject('CASH', 700, 'SALES');
  const at = (today: string, periodLockDays: number | null = 30) =>
    inTenant((tx) => closeFinishedYears(tx, system(), { today, periodLockDays }));
  const closes = async () =>
    (await query<{ c: string }>(`SELECT year || ' ' || net_profit::int || ' ' || status AS c FROM year_closes WHERE reverses_id IS NULL ORDER BY year`)).map(({ c }) => c);
  const close = (where: string) => query(`UPDATE periods SET status = 'closed' WHERE ${where}`);

  await close("starts_on < '2024-06-01' OR starts_on BETWEEN '2024-07-01' AND '2024-12-31'");
  await at('2026-06-01');
  expect(await closes(), 'June is still open').toEqual([]);
  await close("starts_on = '2024-06-01'");
  await at('2025-01-30');
  await at('2026-06-01', null);
  expect(await closes()).toEqual([]);
  await at('2025-01-31');
  expect(await closes()).toEqual(['2024 700 posted']);
  await at('2025-02-01');
  expect(await closes()).toHaveLength(1);

  // People reversed it, so that year and the next are theirs.
  const [closed] = await query<{ id: string }>('SELECT id FROM year_closes');
  const reversed = await app.inject({
    method: 'POST', url: `/api/v1/year-closes/${closed?.id ?? ''}/reverse`, payload: { reason: 'Late bill' },
    headers: { 'idempotency-key': randomUUID() },
  });
  expect(reversed.statusCode, reversed.body).toBe(201);
  await close('true');
  await at('2026-06-01');
  expect(await closes()).toEqual(['2024 700 reversed']);
  const again = await app.inject({
    method: 'POST', url: '/api/v1/year-closes', payload: { year: 2024 }, headers: { 'idempotency-key': randomUUID() },
  });
  expect(again.statusCode, again.body).toBe(201);
  await at('2026-06-01');
  expect(await closes()).toEqual(['2024 700 reversed', '2024 700 posted', '2025 0 posted']);
});

// --- Reordering

const orders = async () => (await get<PurchaseOrder>('purchase-orders')).items;
const plain = (amount: string) => String(Number(amount));
const addSupplier = async (name: string, active = true) => {
  const id = randomUUID();
  await inTenant((tx) => tx.insert(suppliers).values({ tenantId: auth.tenantId, createdBy: auth.userId, id, code: name.replace(' ', '-'), name, active }));
  return id;
};

test('low stock drafts one order per supplier, in whole lots', async () => {
  const [jaya, maju] = [await addSupplier('PT Jaya'), await addSupplier('CV Maju')];
  const low = { reorderPoint: '5', reorderQty: '10', preferredSupplierId: jaya };
  await addItem({ ...low, name: 'At the point' }, '5');
  await addItem({ ...low, name: 'Above it' }, '5.0001');
  await addItem({ ...low, name: 'Never had' });
  await addItem({ ...low, name: 'Needs two lots', reorderQty: '2.5' }, '1');
  await addItem({ ...low, name: 'Other supplier', preferredSupplierId: maju }, '0');
  await addItem({ ...low, name: 'Inactive', active: false }, '0');
  await addItem({ name: 'No point', preferredSupplierId: jaya, reorderQty: '1' }, '0');
  expect(await run('reorder')).toEqual([]);

  const made = await orders();
  const lines = Object.fromEntries(made.map((order) => [order.supplierName, order.lines.map(({ name, qty, price }) => [name, plain(qty), plain(price)])]));
  expect(lines).toEqual({
    'PT Jaya': [['At the point', '10', '0'], ['Needs two lots', '5', '0'], ['Never had', '10', '0']],
    'CV Maju': [['Other supplier', '10', '0']],
  });
  expect(made.map(({ status, number, note }) => [status, number, note?.startsWith('Made automatically')])).toEqual([
    ['draft', null, true], ['draft', null, true],
  ]);
  // The drafts count as on order.
  await moveDay();
  await run('reorder');
  expect(await orders()).toHaveLength(2);
  // Without the draft it is low again.
  await query("UPDATE purchase_orders SET status = 'cancelled'");
  await moveDay();
  await run('reorder');
  expect(await orders()).toHaveLength(4);
});

test('only what is still to come counts as on order, and the last cost is the price', async () => {
  const [jaya, maju] = [await addSupplier('PT Jaya'), await addSupplier('CV Maju')];
  const kopi = await addItem({ reorderPoint: '5', reorderQty: '10', preferredSupplierId: jaya }, '0');
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  const [warehouse] = await inTenant((tx) => tx.select().from(warehouses));
  const [po, line] = [randomUUID(), randomUUID()];
  const day = '2027-01-01';
  /** Received on a day, as part of the order if given. */
  const receive = (supplierId: string, qty: string, cost: string, hour: number, poLineId: string | null) =>
    inTenant(async (tx) => {
      const id = randomUUID();
      await tx.insert(goodsReceipts).values({ ...owned, id, docDate: day, supplierId, warehouseId: warehouse?.id ?? '', poId: poLineId && po });
      await tx.insert(receiptLines).values({ ...owned, parentId: id, lineNo: 1, itemId: kopi, qty, cost, poLineId });
      await tx.update(goodsReceipts).set({ status: 'posted', number: id, postedAt: new Date(Date.UTC(2027, 0, 1, hour)) }).where(eq(goodsReceipts.id, id));
    });
  await inTenant(async (tx) => {
    await tx.insert(purchaseOrders).values({ ...owned, id: po, supplierId: jaya, docDate: day });
    await tx.insert(poLines).values({ ...owned, id: line, parentId: po, lineNo: 1, itemId: kopi, qty: '10', price: '1' });
    await tx.update(purchaseOrders).set({ status: 'approved', number: 'PO-1' }).where(eq(purchaseOrders.id, po));
  });
  await receive(jaya, '4', '900', 1, line);
  await query("UPDATE purchase_orders SET status = 'partial'");
  await run('reorder');
  expect(await orders(), '6 are still to come').toHaveLength(1);

  await receive(jaya, '1', '950', 2, line);
  // Newer, but from someone else.
  await receive(maju, '1', '500', 3, null);
  await moveDay();
  await run('reorder');
  const [draft] = (await orders()).filter(({ status }) => status === 'draft');
  expect(draft?.lines.map(({ qty, price }) => [plain(qty), plain(price)])).toEqual([['10', '950']]);

  // The rest will not come.
  await query("UPDATE purchase_orders SET status = 'cancelled' WHERE status = 'draft'");
  await query("UPDATE purchase_orders SET status = 'closed' WHERE status = 'partial'");
  await query(`UPDATE items SET preferred_supplier_id = '${maju}'`);
  await moveDay();
  await run('reorder');
  const [next] = (await orders()).filter(({ status }) => status === 'draft');
  expect([next?.supplierName, next && plain(next.lines[0]?.price ?? '')]).toEqual(['CV Maju', '500']);
});

test('an item that was bought and paid at once has the net price of that bill', async () => {
  const jaya = await addSupplier('PT Jaya');
  const kopi = await addItem({ reorderPoint: '5', reorderQty: '10', preferredSupplierId: jaya });
  const [method] = await query<{ id: string }>("SELECT id FROM payment_methods WHERE kind = 'cash' LIMIT 1");
  const [code] = await query<{ id: string }>('SELECT id FROM tax_codes WHERE rate = 0 LIMIT 1');
  const [warehouse] = await inTenant((tx) => tx.select().from(warehouses));
  const [zoneDay] = await query<{ d: string }>("SELECT (now() AT TIME ZONE 'Asia/Jakarta')::date::text AS d");
  const send = (path: string, payload: object) =>
    app.inject({ method: 'POST', url: `/api/v1/supplier-bills${path}`, payload, headers: { 'idempotency-key': randomUUID() } });
  const draft = await send('', {
    supplierId: jaya, supplierRef: null, docDate: zoneDay?.d, dueDate: null, methodId: method?.id, warehouseId: warehouse?.id,
    taxCreditable: false, note: null,
    lines: [{ receiptLineId: null, itemId: kopi, accountId: null, qty: '3', price: '1200', taxCodeId: code?.id }],
  });
  expect(draft.statusCode, draft.body).toBe(201);
  const posted = await send(`/${draft.json<{ id: string }>().id}/post`, { version: 1 });
  expect(posted.statusCode, posted.body).toBe(200);
  await run('reorder');
  expect((await orders())[0]?.lines.map(({ qty, price }) => [plain(qty), plain(price)])).toEqual([['10', '1200']]);
});

test('an item that cannot be ordered raises an alert until it can', async () => {
  const [jaya, gone] = [await addSupplier('PT Jaya'), await addSupplier('CV Gone', false)];
  const low = { reorderPoint: '5', reorderQty: '10', preferredSupplierId: jaya };
  await addItem({ ...low, name: 'A', reorderQty: null }, '2');
  await addItem({ ...low, name: 'B', preferredSupplierId: null }, '2');
  await addItem({ ...low, name: 'C', preferredSupplierId: gone }, '2');
  await addItem({ ...low, name: 'D' }, '2');
  await run('reorder');
  expect((await alertsOf('manager')).map((message) => message.split(', ').slice(1, 3).join()).sort()).toEqual([
    'with 2 left or on order,but it has an inactive supplier. Change the item',
    'with 2 left or on order,but it has no preferred supplier. Change the item',
    'with 2 left or on order,but it has no reorder quantity. Change the item',
  ]);
  expect(mailedTo()).toEqual(['manager', 'owner']);
  expect(await orders()).toHaveLength(1);
  await query(`UPDATE items SET preferred_supplier_id = '${jaya}', reorder_qty = 10`);
  await moveDay();
  await run('reorder');
  expect(await alertsOf('manager')).toEqual([]);
  expect((await orders()).map(({ lines }) => lines.length).sort()).toEqual([1, 3]);
});

// --- The worker

test('the worker does all of this by itself, retries mail, and reports what keeps failing', async () => {
  await database.db.update(tenants).set({ status: 'suspended' }).where(sql`id <> ${auth.tenantId}`);
  const healthy = { ...auth };
  await inject('AR', 3);
  await newCompany();
  const broken = { ...auth };
  await setTenant({ timezone: 'No/Such-Zone' });

  const sent: Message[] = [];
  let refusals = 2;
  const logs: unknown[][] = [];
  const mailer = {
    send: (message: Message) => {
      if (refusals-- > 0) return Promise.reject(new Error('The mail service is down'));
      sent.push(message);
      return Promise.resolve();
    },
  };
  // No waiting between tries here.
  await database.owner.query(`UPDATE pgboss.queue SET retry_delay = 0, retry_backoff = false, retry_delay_max = NULL`);
  const jobs = await startWorker({
    db: database.db, connectionString: database.urls.app, mailer, publicUrl: 'https://pos.example', pollingIntervalSeconds: 0.5,
    log: (...entry) => { logs.push(entry); },
  });
  try {
    await vi.waitFor(() => { expect(sent.map(({ subject }) => subject)).toContain('The books do not agree at Toko'); }, 15_000);
    auth = healthy;
    await vi.waitFor(async () => {
      expect(await query("SELECT FROM idempotency_keys WHERE key LIKE 'daily %'")).toHaveLength(JOB_NAMES.length);
    }, 15_000);
    expect(await alertsOf()).toEqual(['Accounts Receivable: the ledger has 3, but the documents add up to 0.']);
    auth = broken;
    await vi.waitFor(async () => { expect(await alertsOf()).toHaveLength(JOB_NAMES.length); }, 15_000);
    const reports = () => sent.filter(({ subject, to }) => subject.startsWith('Nightly work') && to.startsWith(people.owner));
    await vi.waitFor(() => { expect(reports()).toHaveLength(JOB_NAMES.length); }, 15_000);

    // The queue is shared by all companies, so it may hold no data of them.
    const { rows } = await database.owner.query<{ data: object }>('SELECT DISTINCT data FROM pgboss.job WHERE data IS NOT NULL');
    const keys = new Set(rows.flatMap(({ data }) => Object.keys(data)));
    expect([...keys].sort()).toEqual(['alertIds', 'job', 'kind', 'tenantId', 'userId']);
    expect(logs.filter(([, message]) => message === 'The books do not agree')).toEqual([
      ['error', 'The books do not agree', { tenantId: healthy.tenantId, checks: ['Accounts Receivable'] }],
    ]);
    expect(JSON.stringify(await jobs.getSchedules())).toContain('"5 * * * *"');
  } finally {
    await jobs.stop();
  }
}, 60_000);
