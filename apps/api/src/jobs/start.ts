import type { Database } from '@pos/db';
import { createJobs, fromDrizzle, QUEUES, type Jobs } from '@pos/db/jobs';
import { sql } from 'drizzle-orm';
import type { Mailer } from '../mail.ts';
import { listActiveTenants } from '../modules/tenancy/automation.ts';
import { checkBackups, sendBackupMail, type BackupMail } from './backups.ts';
import { JOB_NAMES, reportFailure, runDaily, sendAlertMail, type AlertMail, type DailyJob, type QueueMail } from './daily.ts';

interface Options {
  db: Database;
  connectionString: string;
  mailer: Mailer;
  publicUrl: string;
  log: (level: 'info' | 'error', message: string, details?: object) => void;
  /** Off for local use, where no backups are made. */
  watchBackups?: boolean;
  pollingIntervalSeconds?: number;
}

/** Starts the scheduled work. Every step can run twice without doing its work twice. */
export async function startWorker({
  db, connectionString, mailer, publicUrl, log, watchBackups = false, pollingIntervalSeconds = 2,
}: Options): Promise<Jobs> {
  const jobs = createJobs(connectionString);
  jobs.on('error', (error) => { log('error', 'The job queue failed', { error: error.message }); });
  const queueMail: QueueMail = async (tx, mail) => {
    await jobs.send(QUEUES.alertMail, mail, { db: fromDrizzle(tx, sql) });
  };
  // Waits between jobs only when there are none left, or many companies would take hours.
  const options = { pollingIntervalSeconds, burstWhenBatchFull: true };
  const handle = (queue: string, work: (data: object) => Promise<void>) =>
    jobs.work<object>(queue, options, async (batch) => {
      for (const { data } of batch) {
        try {
          await work(data);
        } catch (error) {
          log('error', `${queue} failed`, { ...data, error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
          throw error;
        }
      }
    });

  await jobs.start();
  await handle(QUEUES.failed, (data) => reportFailure(db, data as DailyJob, queueMail));
  await handle(QUEUES.alertMail, (data) => sendAlertMail(db, { mailer, publicUrl }, data as AlertMail));
  await handle(QUEUES.daily, async (data) => {
    const { tenantId, job } = data as DailyJob;
    const problems = await runDaily(db, { tenantId, job }, queueMail);
    if (!problems) return;
    // Without the amounts, which are nobody else's business.
    if (job === 'reconciliation' && problems.length > 0) {
      log('error', 'The books do not agree', { tenantId, checks: problems.map(({ subject }) => subject) });
    } else log('info', 'Done', { tenantId, job });
  });
  await handle(QUEUES.sweep, async () => {
    for (const tenantId of await listActiveTenants(db)) {
      for (const job of JOB_NAMES) {
        await jobs.send(QUEUES.daily, { tenantId, job } satisfies DailyJob, { singletonKey: `${tenantId} ${job}` });
      }
    }
  });
  // Every hour, because midnight comes at a different time in each time zone. Also now, to catch up.
  await jobs.schedule(QUEUES.sweep, '5 * * * *');
  await jobs.send(QUEUES.sweep, {}, { singletonKey: 'now' });

  if (watchBackups) {
    await handle(QUEUES.backupMail, (data) => sendBackupMail(db, mailer, data as BackupMail));
    await handle(QUEUES.backups, async () => {
      const problems = await checkBackups(db, async (mail, singletonKey) => {
        await jobs.send(QUEUES.backupMail, mail, { singletonKey, singletonSeconds: 24 * 3600 });
      });
      if (problems.length > 0) log('error', 'The backups need attention', { problems });
    });
    // Not when it starts, because a new server makes its first backup then.
    await jobs.schedule(QUEUES.backups, '35 * * * *');
  } else await jobs.unschedule(QUEUES.backups);
  return jobs;
}
