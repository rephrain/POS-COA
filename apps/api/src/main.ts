import { assertRestrictedRole, createDatabase } from '@pos/db';
import { buildApp } from './app.ts';
import { smtpMailer } from './mail.ts';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const url = required('DATABASE_URL');
const publicUrl = new URL(required('PUBLIC_URL')).origin;
const mailer = smtpMailer(required('SMTP_URL'), required('MAIL_FROM'));
const webRoot = process.env['WEB_ROOT'];

const secretKey = Buffer.from(process.env['APP_SECRET_KEY'] ?? '', 'base64');
if (secretKey.length !== 32) throw new Error('APP_SECRET_KEY must be 32 bytes in base64');
const secureCookies = process.env['INSECURE_COOKIES'] !== 'true';

const { db, pool } = createDatabase(url);
await assertRestrictedRole(db);
const app = await buildApp({ db, secretKey, secureCookies, mailer, publicUrl, logger: true, ...(webRoot && { webRoot }) });
pool.on('error', (error) => {
  app.log.error(error, 'Idle database connection failed');
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void app.close().then(() => pool.end());
  });
}

await app.listen({ host: process.env['HOST'] ?? '127.0.0.1', port: Number(process.env['PORT'] ?? 3000) });
