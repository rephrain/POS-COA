// Run on the server: node apps/api/src/platform-admin.ts grant|revoke email
import { createDatabase } from '@pos/db';
import { required } from './env.ts';
import { setPlatformAdmin } from './modules/identity/platform-admin.ts';

const [action, email] = process.argv.slice(2);
if ((action !== 'grant' && action !== 'revoke') || !email) {
  console.error('Usage: platform-admin.ts grant|revoke email');
  process.exit(1);
}
const { db, pool } = createDatabase(required('DATABASE_URL'));
try {
  const changed = await setPlatformAdmin(db, email, action === 'grant');
  const state = action === 'grant' ? 'is a platform administrator' : 'is not a platform administrator';
  console.log(`${email} ${state}${changed ? ' now' : ' already'}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
