import type { Database } from '@pos/db';
import type { Mailer } from '../mail.ts';
import { findBackupProblems, platformAdmins } from '../modules/tenancy/backups.ts';

/** Only an id, because the job queue holds no addresses. */
export interface BackupMail {
  userId: string;
}

/** Queues one email per administrator for the same problems, at most once a day. */
export async function checkBackups(
  db: Database,
  queue: (mail: BackupMail, key: string) => Promise<void>,
): Promise<string[]> {
  const subjects = (await findBackupProblems(db)).map(({ subject }) => subject);
  if (subjects.length > 0) {
    for (const { id } of await platformAdmins(db)) await queue({ userId: id }, `${id} ${subjects.join(' ')}`);
  }
  return subjects;
}

/** Looks again when it is sent, so nobody hears of a problem that is gone. */
export async function sendBackupMail(db: Database, mailer: Mailer, { userId }: BackupMail): Promise<void> {
  const [problems, admins] = [await findBackupProblems(db), await platformAdmins(db)];
  const admin = admins.find(({ id }) => id === userId);
  if (!admin || problems.length === 0) return;
  await mailer.send({
    to: admin.email,
    subject: 'The backups of POS need attention',
    text: [
      ...problems.map(({ message }) => message),
      'To see more, run on the server: docker compose -p pos logs --tail 100 backup',
      'You get this email once a day until it is solved.',
    ].join('\n\n'),
  });
}
