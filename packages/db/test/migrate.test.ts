import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { migrate } from '../src/migrate.ts';
import { createEmptyDatabase } from './test-database.ts';

let directory: string;
let url: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'migrations-'));
  url = await createEmptyDatabase();
  await writeFile(join(directory, '0001_a.sql'), 'CREATE TABLE a (id int);');
});
afterEach(() => rm(directory, { recursive: true }));

async function tables(): Promise<string[]> {
  const client = new Client({ connectionString: url });
  await client.connect();
  const { rows } = await client.query<{ name: string }>(
    "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY 1",
  );
  await client.end();
  return rows.map((row) => row.name);
}

test('applies only pending migrations', async () => {
  expect(await migrate(url, directory)).toEqual(['0001_a.sql']);
  await writeFile(join(directory, '0002_b.sql'), 'CREATE TABLE b (id int);');
  expect(await migrate(url, directory)).toEqual(['0002_b.sql']);
  expect(await migrate(url, directory)).toEqual([]);
  expect(await tables()).toEqual(['a', 'b', 'schema_migrations']);
});

test('concurrent runners apply each migration once', async () => {
  const results = await Promise.all([1, 2, 3].map(() => migrate(url, directory)));
  expect(results.flat()).toEqual(['0001_a.sql']);
});

test('refuses to run when an applied migration was edited', async () => {
  await migrate(url, directory);
  await writeFile(join(directory, '0001_a.sql'), 'CREATE TABLE a (id bigint);');
  await expect(migrate(url, directory)).rejects.toThrow('was changed or removed');
});

test('rolls back a failing migration completely', async () => {
  await writeFile(join(directory, '0002_b.sql'), 'CREATE TABLE b (id int); SELECT nope;');
  await expect(migrate(url, directory)).rejects.toThrow('0002_b.sql failed');
  expect(await tables()).toEqual(['a', 'schema_migrations']);
});

test('rejects gaps in the sequence', async () => {
  await writeFile(join(directory, '0003_c.sql'), 'SELECT 1;');
  await expect(migrate(url, directory)).rejects.toThrow('out of sequence');
});
