import { createHash } from 'node:crypto';
import { idempotencyKeys, withTenant, type Database, type Transaction } from '@pos/db';
import { ALERT_ACCESS, type AlertKind } from '@pos/shared';
import { sql } from 'drizzle-orm';
import type { Auth } from '../app.ts';
import type { Mailer } from '../mail.ts';
import { lockMonths, openMonths } from '../modules/accounting/period-jobs.ts';
import { closeFinishedYears } from '../modules/accounting/year-closes.ts';
import { reorder } from '../modules/purchasing/reorder.ts';
import { openAlerts, openMessages, resolveAlerts, type Problem } from '../modules/reporting/alerts.ts';
import { findMismatches } from '../modules/reporting/reconciliation.ts';
import { addressOf, membersWith, systemAuth } from '../modules/tenancy/automation.ts';
import { loadTenantSettings, type Settings } from '../modules/tenancy/settings.ts';

/** Only ids, because the job queue is not separated by company. */
export interface DailyJob {
  tenantId: string;
  job: JobName;
}
export interface AlertMail {
  tenantId: string;
  userId: string;
  kind: AlertKind;
  alertIds: string[];
}
/** Queues an email in the same transaction, so it is sent if and only if the alert exists. */
export type QueueMail = (tx: Transaction, mail: AlertMail) => Promise<void>;

interface Job {
  /** In words, for an alert. */
  title: string;
  /** All statements see the same moment. */
  snapshot?: true;
  /** Returns what needs a person, for a job that looks for that. */
  run: (tx: Transaction, auth: Auth, settings: Settings) => Promise<{ kind: AlertKind; problems: Problem[] } | undefined>;
}

/** A job that finds nothing for people to do. */
const quietly = (work: (tx: Transaction, auth: Auth, settings: Settings) => Promise<void>): Job['run'] => async (...args) => {
  await work(...args);
  return undefined;
};

/** What is done for every company once a day. Each is one transaction, so none stops another. */
const JOBS = {
  'open-months': { title: 'Opening new months', run: quietly(openMonths) },
  'lock-months': { title: 'Closing old months', run: quietly(lockMonths) },
  'close-years': { title: 'The year-end close', run: quietly(closeFinishedYears) },
  reorder: {
    title: 'Ordering what is low',
    run: async (tx, auth) => ({ kind: 'reorder', problems: await reorder(tx, auth) }),
  },
  reconciliation: {
    title: 'The check of the books',
    snapshot: true,
    run: async (tx, _auth, { decimals }) => ({ kind: 'mismatch', problems: await findMismatches(tx, decimals) }),
  },
} as const satisfies Record<string, Job>;
export type JobName = keyof typeof JOBS;
export const JOB_NAMES = Object.keys(JOBS) as JobName[];

async function raise(tx: Transaction, auth: Auth, kind: AlertKind, problems: Problem[], queueMail: QueueMail) {
  const alertIds = await openAlerts(tx, auth, kind, problems);
  if (alertIds.length === 0) return;
  for (const userId of await membersWith(tx, auth.tenantId, ALERT_ACCESS[kind])) {
    await queueMail(tx, { tenantId: auth.tenantId, userId, kind, alertIds });
  }
}

/** True the first time on a day of the company's own time zone. */
async function claimDay(tx: Transaction, auth: Auth, job: JobName, today: string): Promise<boolean> {
  const key = `daily ${job} ${today}`;
  const claimed = await tx
    .insert(idempotencyKeys)
    .values({
      tenantId: auth.tenantId,
      createdBy: auth.userId,
      key,
      requestHash: createHash('sha256').update(key).digest('hex'),
      // Longer than any day, also when clocks change.
      expiresAt: sql`now() + interval '48 hours'`,
    })
    .onConflictDoNothing()
    .returning({ id: idempotencyKeys.id });
  return claimed.length > 0;
}

/**
 * Does one job for one company, unless it was done that day. Returns what it found, or null if
 * there was nothing to do. If it throws, nothing has changed and it can be tried again.
 */
export async function runDaily(db: Database, { tenantId, job }: DailyJob, queueMail: QueueMail): Promise<Problem[] | null> {
  const { run, snapshot }: Job = JOBS[job];
  return withTenant(
    db,
    tenantId,
    async (tx) => {
      const auth = await systemAuth(tx, tenantId);
      if (!auth) return null;
      const settings = await loadTenantSettings(tx, tenantId);
      if (!(await claimDay(tx, auth, job, settings.today))) return null;
      const found = await run(tx, auth, settings);
      if (found) {
        await resolveAlerts(tx, found.kind, { except: found.problems });
        await raise(tx, auth, found.kind, found.problems, queueMail);
      }
      await resolveAlerts(tx, 'job_failed', { subject: job });
      return found?.problems ?? [];
    },
    { snapshot: snapshot ?? false },
  );
}

/** Tells people that a job did not finish, after the last try. */
export async function reportFailure(db: Database, { tenantId, job }: DailyJob, queueMail: QueueMail): Promise<void> {
  await withTenant(db, tenantId, async (tx) => {
    const auth = await systemAuth(tx, tenantId);
    if (!auth) return;
    const message = `${JOBS[job].title} did not finish. Nothing was changed, and it is tried again every hour. If this stays, tell the people who run the app.`;
    await raise(tx, auth, 'job_failed', [{ subject: job, message }], queueMail);
  });
}

const SUBJECT: Record<AlertKind, string> = {
  mismatch: 'The books do not agree',
  job_failed: 'Nightly work did not finish',
  reorder: 'Items are low and could not be ordered',
};
const MEANING: Record<AlertKind, string> = {
  mismatch: 'The nightly check compared the ledger with the documents and found a difference. This is a mistake in the app, not in your work. Nothing was corrected. Tell the people who run the app.',
  job_failed: 'Work that the app does every night did not finish.',
  reorder: 'These items are at or below their reorder point, but the app could not draft an order for them.',
};

/** Emails the alerts that are still open, to one person who may still see them. */
export async function sendAlertMail(
  db: Database,
  { mailer, publicUrl }: { mailer: Mailer; publicUrl: string },
  { tenantId, userId, kind, alertIds }: AlertMail,
): Promise<void> {
  const mail = await withTenant(db, tenantId, async (tx) => {
    const address = await addressOf(tx, tenantId, userId, ALERT_ACCESS[kind]);
    return address && { ...address, messages: await openMessages(tx, alertIds) };
  });
  if (!mail || mail.messages.length === 0) return;
  await mailer.send({
    to: mail.email,
    subject: `${SUBJECT[kind]} at ${mail.company}`,
    text: [MEANING[kind], mail.messages.map((message) => `- ${message}`).join('\n'), `See ${publicUrl}/alerts`].join('\n\n'),
  });
}
