import { randomUUID } from 'node:crypto';
import { users } from '@pos/db/platform';
import { createJobs, installJobs, QUEUES } from '@pos/db/jobs';
import { createTestDatabase } from '@pos/db/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { checkBackups, sendBackupMail } from '../src/jobs/backups.ts';
import { startWorker } from '../src/jobs/start.ts';
import type { Message } from '../src/mail.ts';
import { findBackupProblems } from '../src/modules/tenancy/backups.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let boss: string;
let outbox: Message[];
const mailer = { send: (message: Message) => { outbox.push(message); return Promise.resolve(); } };

async function person(values: Partial<typeof users.$inferInsert> = {}): Promise<string> {
  const id = randomUUID();
  await database.db.insert(users).values({ id, email: `${id}@example.com`, passwordHash: 'x', ...values });
  return id;
}
beforeAll(async () => {
  database = await createTestDatabase();
  boss = await person({ isPlatformAdmin: true });
  await person();
  await person({ isPlatformAdmin: true, status: 'disabled' });
});
beforeEach(async () => {
  outbox = [];
  await database.owner.query('TRUNCATE backup_runs');
});
afterAll(() => database.close());

/** As the backup service records it. */
const ran = (kind: string, hoursAgo: number, error?: string) =>
  database.owner.query(
    `INSERT INTO backup_runs (kind, started_at, ok, detail) VALUES ($1, now() - $2 * interval '1 hour', $3, $4)`,
    [kind, hoursAgo, error === undefined, error ?? 'fine'],
  );
const allGood = async () => {
  for (const kind of ['backup', 'dump', 'restore_test']) await ran(kind, 1);
};
const subjects = async () => (await findBackupProblems(database.db)).map(({ subject }) => subject);

test('nothing is wrong while every kind went well in time', async () => {
  await ran('backup', 29);
  await ran('dump', 29);
  await ran('restore_test', 31 * 24);
  expect(await subjects()).toEqual([]);
});

test('a missing, old or failed backup is a problem until one goes well', async () => {
  expect(await subjects()).toEqual(['backup', 'dump', 'restore_test']);
  await ran('backup', 31);
  await ran('dump', 5);
  await ran('dump', 2, 'No space left');
  await ran('restore_test', 33 * 24);
  const found = await findBackupProblems(database.db);
  expect(found.map(({ subject }) => subject)).toEqual(['backup', 'dump', 'restore_test']);
  expect(found[0]?.message).toMatch(/^The backup is missing\. The last good one started at \d{4}-\d\d-\d\d \d\d:\d\d UTC\.$/);
  expect(found[1]?.message).toMatch(/^The dump failed\. The last good one .*\nNo space left$/);
  // A failure before the last good one is over.
  await ran('dump', 1);
  await ran('backup', 1);
  await ran('restore_test', 1);
  expect(await subjects()).toEqual([]);
});

test('a dump may be as old as a backup', async () => {
  await allGood();
  await database.owner.query(`UPDATE backup_runs SET started_at = now() - interval '31 hours' WHERE kind = 'dump'`);
  expect(await subjects()).toEqual(['dump']);
});

test.each([
  ['is sent', { archived: 1, failed: null }, []],
  ['failed for a moment and was sent again', { archived: 20, failed: 30 }, []],
  ['fails since a few minutes', { archived: 14, failed: 1 }, []],
  ['fails for too long', { archived: 16, failed: 1 }, ['archive']],
  ['was never sent', { archived: null, failed: 1 }, ['archive']],
])('the log %s', async (_, { archived, failed }, expected) => {
  await allGood();
  // The server of the tests has no archive, so a table takes the place of the view with the same name.
  const found = await database.db.transaction(async (tx) => {
    await tx.execute(sql`CREATE TEMP TABLE pg_stat_archiver ON COMMIT DROP AS SELECT
      now() - ${archived}::int * interval '1 minute' AS last_archived_time,
      now() - ${failed}::int * interval '1 minute' AS last_failed_time,
      now() - interval '1 day' AS stats_reset`);
    await tx.execute(sql`SET LOCAL search_path = pg_temp, public, pg_catalog`);
    return findBackupProblems(tx as unknown as typeof database.db);
  });
  expect(found.map(({ subject }) => subject)).toEqual(expected);
});

test('only active administrators get an email, without one when it is solved', async () => {
  await ran('backup', 1, 'The storage cannot be reached');
  await ran('dump', 1);
  await ran('restore_test', 1);
  const queued: [object, string][] = [];
  await checkBackups(database.db, (mail, key) => { queued.push([mail, key]); return Promise.resolve(); });
  expect(queued).toEqual([[{ userId: boss }, `${boss} backup`]]);
  await sendBackupMail(database.db, mailer, { userId: boss });
  expect(outbox).toMatchObject([{ to: `${boss}@example.com`, subject: 'The backups of POS need attention' }]);
  expect(outbox[0]?.text).toContain('The storage cannot be reached');

  await ran('backup', 0);
  await sendBackupMail(database.db, mailer, { userId: boss });
  expect(outbox).toHaveLength(1);
  await database.db.update(users).set({ isPlatformAdmin: false }).where(eq(users.id, boss));
  await ran('backup', 0, 'again');
  await sendBackupMail(database.db, mailer, { userId: boss });
  expect(outbox).toHaveLength(1);
  await database.db.update(users).set({ isPlatformAdmin: true }).where(eq(users.id, boss));
});

test('the worker looks every hour and writes once a day, and not at all without backups', async () => {
  await installJobs(database.urls.owner);
  const jobs = createJobs(database.urls.app);
  const options = {
    db: database.db, connectionString: database.urls.app, mailer, publicUrl: 'https://pos.example', log: () => undefined, pollingIntervalSeconds: 0.5,
  };
  await jobs.start();
  const schedules = async () => (await jobs.getSchedules()).filter(({ name }) => name === QUEUES.backups).map(({ cron }) => cron);
  const watching = await startWorker({ ...options, watchBackups: true });
  try {
    expect(await schedules()).toEqual(['35 * * * *']);
    const look = async () => {
      const id = await jobs.send(QUEUES.backups, {});
      await vi.waitFor(async () => {
        expect((await jobs.findJobs(QUEUES.backups, { id: id ?? '' }))[0]?.state).toBe('completed');
      }, { timeout: 10_000, interval: 100 });
    };
    await look();
    await vi.waitFor(() => { expect(outbox).toHaveLength(1); }, { timeout: 10_000 });
    await look();
    const { rows } = await database.owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM pgboss.job WHERE name = '${QUEUES.backupMail}'`);
    expect(rows).toEqual([{ n: 1 }]);
    expect(outbox[0]?.text).toContain('The backup is missing. There is no good one yet.');
  } finally {
    await watching.stop();
  }
  const local = await startWorker(options);
  expect(await schedules()).toEqual([]);
  await local.stop();
  await jobs.stop();
});

test('the app reads how backups went, but cannot write it', async () => {
  await allGood();
  await expect(database.db.execute('DELETE FROM backup_runs')).rejects.toMatchObject({
    cause: { message: expect.stringContaining('permission denied') as string },
  });
});
