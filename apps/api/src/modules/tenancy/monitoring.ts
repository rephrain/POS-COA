import type { Database } from '@pos/db';
import { QUEUES } from '@pos/db/jobs';
import { users } from '@pos/db/platform';
import { and, eq, sql } from 'drizzle-orm';

export interface Problem {
  subject: string;
  message: string;
}

/** How old the last good one may be, in hours. A day or a month, and time to finish. */
const KINDS = [
  { kind: 'backup', name: 'backup', maxHours: 30 },
  { kind: 'dump', name: 'dump', maxHours: 30 },
  { kind: 'restore_test', name: 'test of restoring', maxHours: 32 * 24 },
  // Every hour, but it waits while something else is done, and a test of restoring may take 4.
  { kind: 'disk', name: 'check of the disks', maxHours: 6 },
] as const;

/** What is wrong with the backups and the disks they see, for the people who run the app. */
export async function findBackupProblems(db: Database): Promise<Problem[]> {
  const problems: Problem[] = [];
  for (const { kind, name, maxHours } of KINDS) {
    const { rows } = await db.execute<{ last_good: string | null; late: boolean; error: string | null }>(sql`
      WITH good AS (SELECT max(started_at) AS at FROM backup_runs WHERE kind = ${kind} AND ok)
      SELECT to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS last_good,
             coalesce(at < now() - ${maxHours} * interval '1 hour', true) AS late,
             (SELECT detail FROM backup_runs WHERE kind = ${kind} AND NOT ok AND (at IS NULL OR started_at > at)
              ORDER BY started_at DESC LIMIT 1) AS error
      FROM good`);
    const found = rows[0];
    if (!found || (!found.late && found.error === null)) continue;
    const last = found.last_good ? `The last good one started at ${found.last_good} UTC.` : 'There is no good one yet.';
    problems.push({
      subject: kind,
      message: [`The ${name} ${found.error === null ? 'is missing' : 'failed'}. ${last}`, found.error].filter(Boolean).join('\n'),
    });
  }
  // PostgreSQL tries again by itself, so only a failure that lasts is a problem.
  const { rows } = await db.execute<{ failing: boolean }>(sql`
    SELECT last_failed_time > coalesce(last_archived_time, '-infinity')
           AND coalesce(last_archived_time, stats_reset, '-infinity') < now() - interval '15 minutes' AS failing
    FROM pg_stat_archiver`);
  if (rows[0]?.failing) {
    problems.push({
      subject: 'archive',
      message: 'Changes of the last 15 minutes or more are not in the backup. If the server is lost now, they are lost too.',
    });
  }
  return problems;
}

/**
 * Work that failed after all retries in the last day, such as an email that was never sent. Not the
 * sign of life, or one that failed would hold back the next ones.
 */
export async function findFailedJobs(db: Database): Promise<Problem[]> {
  const { rows } = await db.execute<{ name: string; count: number }>(sql`
    SELECT name, count(*)::int AS count FROM pgboss.job
    WHERE state = 'failed' AND name <> ${QUEUES.signOfLife} AND completed_on > now() - interval '1 day' GROUP BY name ORDER BY name`);
  if (rows.length === 0) return [];
  const list = rows.map(({ name, count }) => `${name} (${count})`).join(', ');
  return [{
    subject: 'jobs',
    message: `Work of the last day failed: ${list}. The reason is in: docker compose -p pos logs worker`,
  }];
}

/** Where to write about the app itself. */
export const platformAdmins = (db: Database) =>
  db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(and(eq(users.isPlatformAdmin, true), eq(users.status, 'active')));
