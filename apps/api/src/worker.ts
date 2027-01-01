import { assertRestrictedRole, createDatabase, databaseUrl, required } from '@pos/db';
import { startWorker } from './jobs/start.ts';
import { smtpMailer } from './mail.ts';

const connectionString = databaseUrl('DATABASE_URL');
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
  ...(process.env['HEARTBEAT_URL'] && {
    watch: { heartbeatUrl: required('HEARTBEAT_URL'), appUrl: required('APP_URL') },
  }),
});
log('info', 'The worker started');

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    // Waits for the job that is running.
    void jobs.stop().then(() => pool.end());
  });
}
