import type { Database } from '@pos/db';
import { createJobs, fromDrizzle, QUEUES, type Jobs } from '@pos/db/jobs';
import { sql } from 'drizzle-orm';
import type { Mailer } from '../mail.ts';
import { listActiveTenants } from '../modules/tenancy/automation.ts';
import { JOB_NAMES, reportFailure, runDaily, sendAlertMail, type AlertMail, type DailyJob, type QueueMail } from './daily.ts';
import { checkServer, sendProblemMail, sendSignOfLife, type ProblemMail } from './monitoring.ts';

interface Options {
  db: Database;
  connectionString: string;
  mailer: Mailer;
  publicUrl: string;
  log: (level: 'info' | 'error', message: string, details?: object) => void;
  /** Watches the server itself. Left out for local use, where no backups are made. */
  watch?: {
    /** Where the worker reaches the app. */
    appUrl: string;
    /** Where the service outside waits for a sign of life. */
    heartbeatUrl: string;
  } | undefined;
  pollingIntervalSeconds?: number;
}

/** Starts the scheduled work. Every step can run twice without doing its work twice. */
export async function startWorker({
  db, connectionString, mailer, publicUrl, log, watch, pollingIntervalSeconds = 2,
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

  if (watch) {
    await handle(QUEUES.problemMail, (data) => sendProblemMail(db, mailer, data as ProblemMail));
    await handle(QUEUES.server, async () => {
      const problems = await checkServer(db, async (mail, singletonKey) => {
        await jobs.send(QUEUES.problemMail, mail, { singletonKey, singletonSeconds: 24 * 3600 });
      });
      if (problems.length > 0) log('error', 'The server needs attention', { problems });
    });
    await handle(QUEUES.signOfLife, async () => {
      const problem = await sendSignOfLife(db, watch);
      if (problem) log('error', 'No sign of life was sent', { problem });
    });
    // Not when it starts, because a new server makes its first backup then.
    await jobs.schedule(QUEUES.server, '35 * * * *');
    await jobs.schedule(QUEUES.signOfLife, '*/5 * * * *');
  } else {
    await jobs.unschedule(QUEUES.server);
    await jobs.unschedule(QUEUES.signOfLife);
  }
  return jobs;
}
