import type { Database } from '@pos/db';
import type { Mailer } from '../mail.ts';
import { findBackupProblems, findFailedJobs, platformAdmins } from '../modules/tenancy/monitoring.ts';

/** Only an id, because the job queue holds no addresses. */
export interface ProblemMail {
  userId: string;
}

/** Everything about the server itself that someone must look at. */
export const findProblems = async (db: Database) => [...(await findBackupProblems(db)), ...(await findFailedJobs(db))];

/** Queues one email per administrator for the same problems, at most once a day. */
export async function checkServer(
  db: Database,
  queue: (mail: ProblemMail, key: string) => Promise<void>,
): Promise<string[]> {
  const subjects = (await findProblems(db)).map(({ subject }) => subject);
  if (subjects.length > 0) {
    for (const { id } of await platformAdmins(db)) await queue({ userId: id }, `${id} ${subjects.join(' ')}`);
  }
  return subjects;
}

/** Looks again when it is sent, so nobody hears of a problem that is gone. */
export async function sendProblemMail(db: Database, mailer: Mailer, { userId }: ProblemMail): Promise<void> {
  const [problems, admins] = [await findProblems(db), await platformAdmins(db)];
  const admin = admins.find(({ id }) => id === userId);
  if (!admin || problems.length === 0) return;
  await mailer.send({
    to: admin.email,
    subject: 'The server of POS needs attention',
    text: [
      ...problems.map(({ message }) => message),
      'To see more about backups and disks, run on the server: docker compose -p pos logs --tail 100 backup',
      'You get this email once a day until it is solved.',
    ].join('\n\n'),
  });
}

/**
 * Tells a service outside the server that all is well. That service writes to people when it hears
 * nothing, which also works when the server, its internet or the email is down. Returns why not.
 */
export async function sendSignOfLife(db: Database, { appUrl, heartbeatUrl }: { appUrl: string; heartbeatUrl: string }): Promise<string | null> {
  const reach = async (name: string, url: string) => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      await response.body?.cancel();
      return response.ok ? null : `${name} answered ${response.status}`;
    } catch {
      // Without the address, which anyone could use to report that all is well.
      return `${name} cannot be reached`;
    }
  };
  const problems = (await findProblems(db)).map(({ subject }) => subject);
  if (problems.length > 0) return `These need attention: ${problems.join(', ')}`;
  return (await reach('The app', `${appUrl}/api/v1/health`)) ?? reach('The service that waits for it', heartbeatUrl);
}
