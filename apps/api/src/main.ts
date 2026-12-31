import { assertRestrictedRole, createDatabase } from '@pos/db';
import { buildApp } from './app.ts';

const url = process.env['DATABASE_URL'];
if (!url) throw new Error('DATABASE_URL is required');
const webRoot = process.env['WEB_ROOT'];

const { db, pool } = createDatabase(url);
await assertRestrictedRole(db);
const app = await buildApp({ db, logger: true, ...(webRoot && { webRoot }) });
pool.on('error', (error) => {
  app.log.error(error, 'Idle database connection failed');
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void app.close().then(() => pool.end());
  });
}

await app.listen({ host: process.env['HOST'] ?? '127.0.0.1', port: Number(process.env['PORT'] ?? 3000) });
