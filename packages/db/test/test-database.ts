import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { inject } from 'vitest';
import { createDatabase } from '../src/client.ts';
import { migrate } from '../src/migrate.ts';

/** Creates an empty database on the shared test server and returns its URL. */
export async function createEmptyDatabase(): Promise<string> {
  const url = new URL(inject('postgresUrl'));
  const name = `test_${randomUUID().replaceAll('-', '')}`;
  const admin = new Client({ connectionString: url.href });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  url.pathname = name;
  return url.href;
}

/** Creates a fully migrated database. Close the pool when done. */
export async function createTestDatabase() {
  const url = await createEmptyDatabase();
  await migrate(url);
  return createDatabase(url);
}
