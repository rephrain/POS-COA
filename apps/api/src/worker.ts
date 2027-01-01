import { assertRestrictedRole, createDatabase } from '@pos/db';
import { required } from './env.ts';
import { startWorker } from './jobs/start.ts';
import { smtpMailer } from './mail.ts';

const connectionString = required('DATABASE_URL');
const log = (level: 'info' | 'error', message: string, details: object = {}) => {
  console[level](JSON.stringify({ level, time: new Date().toISOString(), message, ...details }));
};

const { db, pool } = createDatabase(connectionString);
await assertRestrictedRole(db);
pool.on('error', (error) => { log('error', 'Idle database connection failed', { error: error.message }); });
const jobs = await startWorker({
  db,
  connectionString,
  mailer: smtpMailer(required('SMTP_URL'), required('MAIL_FROM')),
  publicUrl: new URL(required('PUBLIC_URL')).origin,
  log,
});
log('info', 'The worker started');

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    // Waits for the job that is running.
    void jobs.stop().then(() => pool.end());
  });
}
