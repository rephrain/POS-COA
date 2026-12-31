import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { withTenant, type Transaction } from '../src/client.ts';
import { accounts } from '../src/schema.ts';
import { createTenant, createTestDatabase } from './test-database.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let tenantId: string;
let userId: string;
let cash: string;
let sales: string;
let january: string;

beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(() => database.close());

const asApp = <T>(work: (tx: Transaction) => Promise<T>) => withTenant(database.db, tenantId, work);

async function addPeriod(startsOn: string, endsOn: string): Promise<string> {
  const { rows } = await asApp((tx) =>
    tx.execute<{ id: string }>(sql`
      INSERT INTO periods (tenant_id, created_by, starts_on, ends_on)
      VALUES (${tenantId}, ${userId}, ${startsOn}, ${endsOn}) RETURNING id`),
  );
  return rows[0]?.id ?? '';
}

beforeEach(async () => {
  ({ tenantId, userId } = await createTenant(database.db));
  const owned = { tenantId, createdBy: userId };
  [cash, sales] = [randomUUID(), randomUUID()];
  await asApp((tx) =>
    tx.insert(accounts).values([
      { ...owned, id: cash, code: '1', name: 'Cash', type: 'asset' },
      { ...owned, id: sales, code: '2', name: 'Sales', type: 'revenue' },
    ]),
  );
  january = await addPeriod('2027-01-01', '2027-01-31');
});

interface EntryInput {
  id?: string;
  date?: string;
  period?: string;
  sourceId?: string;
  ruleVersion?: number;
}
async function addEntry(tx: Transaction, input: EntryInput = {}): Promise<string> {
  const { id = randomUUID(), date = '2027-01-15', period = january } = input;
  const { sourceId = randomUUID(), ruleVersion = 1 } = input;
  await tx.execute(sql`
    INSERT INTO journal_entries
      (id, tenant_id, created_by, entry_date, period_id, source_type, source_id, rule_version)
    VALUES (${id}, ${tenantId}, ${userId}, ${date}, ${period}, 'test', ${sourceId}, ${ruleVersion})`);
  return id;
}
const addLine = (
  tx: Transaction,
  entryId: string,
  lineNo: number,
  account: string,
  debit: string,
  credit: string,
) =>
  tx.execute(sql`
    INSERT INTO journal_lines
      (tenant_id, created_by, entry_id, line_no, account_id, debit, credit)
    VALUES (${tenantId}, ${userId}, ${entryId}, ${lineNo}, ${account}, ${debit}, ${credit})`);

/** Posts debit cash, credit sales. */
const post = (debit = '100', credit = '100', input: EntryInput = {}) =>
  asApp(async (tx) => {
    const id = await addEntry(tx, input);
    await addLine(tx, id, 1, cash, debit, '0');
    await addLine(tx, id, 2, sales, '0', credit);
    return id;
  });

/** All messages of an error, because Drizzle keeps the database error as the cause. */
async function refusal(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    const messages: string[] = [];
    for (let e = error; e instanceof Error; e = e.cause) messages.push(e.message);
    return messages.join('\n');
  }
  return 'allowed';
}
const entryCount = async () => {
  const { rows } = await asApp((tx) =>
    tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM journal_entries`),
  );
  return rows[0]?.n;
};

/** Runs as the owner of the tables, who has every permission but not the right to skip triggers. */
async function asOwner(work: (client: PoolClient) => Promise<unknown>) {
  const client = await database.owner.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    await work(client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

test('a balanced entry is stored exactly', async () => {
  const id = await post('0.1000', '0.1');
  const { rows } = await asApp((tx) =>
    tx.execute(sql`SELECT debit, credit FROM journal_lines WHERE entry_id = ${id} ORDER BY line_no`),
  );
  expect(rows).toEqual([
    { debit: '0.1000', credit: '0.0000' },
    { debit: '0.0000', credit: '0.1000' },
  ]);
});

test('an unbalanced entry is rejected whole, even by the smallest amount', async () => {
  expect(await refusal(post('100', '99.9999'))).toContain('does not balance');
  expect(await refusal(post('100', '200'))).toContain('does not balance');
  expect(await entryCount()).toBe(0);
});

test('an entry needs lines', async () => {
  expect(await refusal(asApp((tx) => addEntry(tx)))).toContain('does not balance: 0 lines');
  const single = asApp(async (tx) => addLine(tx, await addEntry(tx), 1, cash, '1', '0'));
  expect(await refusal(single)).toContain('does not balance');
  expect(await entryCount()).toBe(0);
});

test('checking early does not let an unbalanced line in afterwards', async () => {
  const work = asApp(async (tx) => {
    const id = await addEntry(tx);
    await addLine(tx, id, 1, cash, '100', '0');
    await addLine(tx, id, 2, sales, '0', '100');
    await tx.execute(sql`SET CONSTRAINTS ALL IMMEDIATE`);
    await tx.execute(sql`SET CONSTRAINTS ALL DEFERRED`);
    await addLine(tx, id, 3, cash, '5', '0');
  });
  expect(await refusal(work)).toContain('does not balance');
});

test.each([
  ['both sides', '5', '5'],
  ['neither side', '0', '0'],
  ['a negative debit', '-5', '0'],
  ['a negative credit', '0', '-5'],
  ['not a number', 'NaN', '0'],
])('a line with %s is rejected', async (_name, debit, credit) => {
  const work = asApp(async (tx) => addLine(tx, await addEntry(tx), 1, cash, debit, credit));
  expect(await refusal(work)).toContain('journal_lines_one_side');
});

test.each([
  'UPDATE journal_entries SET memo = $$x$$',
  'DELETE FROM journal_entries',
  'UPDATE journal_lines SET debit = 1',
  'DELETE FROM journal_lines',
  'TRUNCATE journal_lines, journal_entries CASCADE',
])('a posted entry survives: %s', async (statement) => {
  await post();
  expect(await refusal(asApp((tx) => tx.execute(statement)))).toContain('permission denied');
  expect(await refusal(asOwner((client) => client.query(statement)))).toContain(
    'cannot be changed. Reverse them instead',
  );
  expect(await entryCount()).toBe(1);
});

test('no lines can be added to a posted entry, not even balanced ones', async () => {
  const id = await post();
  const work = asApp(async (tx) => {
    await addLine(tx, id, 3, cash, '5', '0');
    await addLine(tx, id, 4, sales, '0', '5');
  });
  expect(await refusal(work)).toContain('Lines cannot be added to a posted entry');
});

test('the app cannot forge the transaction or time of an entry', async () => {
  for (const column of ['posted_in', 'created_at']) {
    const work = asApp((tx) =>
      tx.execute(sql.raw(`INSERT INTO journal_entries (${column}) VALUES (NULL)`)),
    );
    expect(await refusal(work)).toContain('permission denied');
  }
});

test('entries can be posted inside a savepoint', async () => {
  const id = await asApp((tx) =>
    tx.transaction(async (inner) => {
      const entry = await addEntry(inner);
      await addLine(inner, entry, 1, cash, '1', '0');
      await inner.transaction((deep) => addLine(deep, entry, 2, sales, '0', '1'));
      return entry;
    }),
  );
  expect(id).toBeTruthy();
  expect(await entryCount()).toBe(1);
});

test('one source is posted once, whatever the rule version', async () => {
  const sourceId = randomUUID();
  await post('1', '1', { sourceId });
  expect(await refusal(post('1', '1', { sourceId, ruleVersion: 2 }))).toContain(
    'journal_entries_source',
  );
});

const close = (period: string) =>
  asApp((tx) => tx.execute(sql`UPDATE periods SET status = 'closed' WHERE id = ${period}`));

test('a closed period, a wrong date and an unknown period are rejected', async () => {
  expect(await refusal(post('1', '1', { date: '2027-02-01' }))).toContain('outside its accounting');
  expect(await refusal(post('1', '1', { date: '2026-12-31' }))).toContain('outside its accounting');
  await post('1', '1', { date: '2027-01-01' });
  await post('1', '1', { date: '2027-01-31' });
  await close(january);
  expect(await refusal(post())).toContain('period is closed');
  expect(await refusal(post('1', '1', { period: randomUUID() }))).toContain('period is closed');
  expect(await entryCount()).toBe(2);
});

test('closing a period waits for an entry being posted, and later entries are refused', async () => {
  const order: string[] = [];
  let closing: Promise<unknown> = Promise.resolve();
  await asApp(async (tx) => {
    const id = await addEntry(tx);
    closing = close(january).then(() => order.push('closed'));
    await tx.execute(sql`SELECT pg_sleep(0.2)`);
    await addLine(tx, id, 1, cash, '1', '0');
    await addLine(tx, id, 2, sales, '0', '1');
    order.push('posted');
  });
  await closing;
  expect(order).toEqual(['posted', 'closed']);
  expect(await refusal(post())).toContain('period is closed');
});

test('an entry waiting for a period to close is refused', async () => {
  let posting: Promise<string> = Promise.resolve('');
  await asApp(async (tx) => {
    await tx.execute(sql`UPDATE periods SET status = 'closed' WHERE id = ${january}`);
    posting = refusal(post());
    await tx.execute(sql`SELECT pg_sleep(0.2)`);
  });
  expect(await posting).toContain('period is closed');
});

test('periods of one company cannot overlap, and their dates are fixed', async () => {
  expect(await refusal(addPeriod('2027-01-31', '2027-02-28'))).toContain('periods_overlap');
  await addPeriod('2027-02-01', '2027-02-28');
  expect(await refusal(addPeriod('2027-04-30', '2027-04-01'))).toContain('violates check');
  const move = asApp((tx) => tx.execute(sql`UPDATE periods SET ends_on = '2027-01-10'`));
  expect(await refusal(move)).toContain('permission denied');
  ({ tenantId, userId } = await createTenant(database.db));
  await addPeriod('2027-01-01', '2027-01-31');
});

test('an entry cannot use an account or period of another company', async () => {
  const [otherCash, otherJanuary] = [cash, january];
  ({ tenantId, userId } = await createTenant(database.db));
  expect(await refusal(post('1', '1', { period: otherJanuary }))).toContain('period is closed');
  january = await addPeriod('2027-01-01', '2027-01-31');
  const work = asApp(async (tx) => addLine(tx, await addEntry(tx), 1, otherCash, '1', '0'));
  expect(await refusal(work)).toContain('foreign key');
});
