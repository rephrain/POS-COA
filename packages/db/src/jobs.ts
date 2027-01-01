import { Client } from 'pg';
import { PgBoss, type Queue } from 'pg-boss';

export const QUEUES = {
  /** Every hour: starts the daily jobs of every company. */
  sweep: 'sweep',
  daily: 'daily',
  /** Daily jobs that failed after all retries. */
  failed: 'daily-failed',
  alertMail: 'alert-mail',
  /** Every hour: looks whether backups, disks and jobs are well. */
  server: 'server',
  problemMail: 'problem-mail',
  /** Every 5 minutes: tells a service outside the server that all is well. */
  signOfLife: 'sign-of-life',
} as const;

/** `short` keeps one waiting job per key, so nothing piles up while the worker is down. */
const SETTINGS: Queue[] = [
  { name: QUEUES.sweep, policy: 'short', retryLimit: 3, retryDelay: 60 },
  { name: QUEUES.failed, retryLimit: 10, retryDelay: 60, retryBackoff: true },
  { name: QUEUES.daily, policy: 'short', retryLimit: 3, retryDelay: 60, retryBackoff: true, deadLetter: QUEUES.failed },
  { name: QUEUES.server, policy: 'short', retryLimit: 3, retryDelay: 60 },
  // About a day, because a mail service can be down for hours.
  { name: QUEUES.problemMail, retryLimit: 12, retryDelay: 60, retryBackoff: true, retryDelayMax: 4 * 3600 },
  { name: QUEUES.alertMail, retryLimit: 12, retryDelay: 60, retryBackoff: true, retryDelayMax: 4 * 3600 },
  { name: QUEUES.signOfLife, policy: 'short', retryLimit: 0 },
];

/** Creates or updates the tables of the job queue, as pos_owner. pos_app may only use them. */
export async function installJobs(ownerUrl: string): Promise<void> {
  const boss = new PgBoss({ connectionString: ownerUrl, supervise: false, schedule: false });
  const errors: Error[] = [];
  boss.on('error', (error) => errors.push(error));
  await boss.start();
  try {
    for (const { name, policy, ...settings } of SETTINGS) {
      if (await boss.getQueue(name)) await boss.updateQueue(name, settings);
      else await boss.createQueue(name, { ...settings, ...(policy && { policy }) });
    }
  } finally {
    await boss.stop();
  }
  if (errors[0]) throw errors[0];
  const client = new Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query(`
      GRANT USAGE ON SCHEMA pgboss TO pos_app;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgboss TO pos_app`);
  } finally {
    await client.end();
  }
}

/** The job queue for the worker. It cannot change tables, so run `installJobs` first. */
export const createJobs = (connectionString: string) =>
  new PgBoss({ connectionString, migrate: false, createSchema: false, max: 5 });

export type Jobs = PgBoss;
export { fromDrizzle } from 'pg-boss';
