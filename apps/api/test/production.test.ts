import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createDatabase, databaseUrl, required } from '@pos/db';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { SECRET_KEY } from './helpers.ts';

// The files only. deploy/check-production.sh starts the stack and tries to reach the database.
const run = promisify(execFile);
const DEPLOY = new URL('../../../deploy/', import.meta.url).pathname;
const SETTINGS = {
  SECRETS_DIR: '/outside', PUBLIC_URL: 'https://pos.example', MAIL_FROM: 'POS <a@pos.example>',
  HEARTBEAT_URL: 'https://watch.example/1', BACKUP_DIR: '/elsewhere', OFFSITE_ENDPOINT: 's3.example', OFFSITE_REGION: 'here', OFFSITE_BUCKET: 'backups',
};
const config = (settings: Record<string, string>) =>
  run('docker', ['compose', '-f', join(DEPLOY, 'production.yaml'), '--profile', 'restore', 'config', '--format', 'json'], {
    env: { PATH: process.env['PATH'], HOME: process.env['HOME'], ...settings },
  });

interface Service {
  image: string;
  ports?: unknown[];
  network_mode?: string;
  privileged?: boolean;
  init?: boolean;
  mem_limit?: string;
  command?: string[] | null;
  volumes?: { source: string; target: string; read_only?: boolean }[];
  networks: Record<string, unknown>;
  secrets?: { source: string }[];
  environment?: Record<string, string>;
}
let stack: { services: Record<string, Service>; networks: Record<string, { internal?: boolean }> };
let folder: string;

beforeAll(async () => {
  stack = JSON.parse((await config(SETTINGS)).stdout) as typeof stack;
  folder = await mkdtemp(join(tmpdir(), 'production-'));
});
afterAll(() => rm(folder, { recursive: true }));
afterEach(() => { vi.unstubAllEnvs(); });

test('no port is published, and only the services that need it share a network with the database', () => {
  const { services, networks } = stack;
  for (const [name, { ports, network_mode: mode, privileged }] of Object.entries(services)) {
    expect([name, ports, mode, privileged]).toEqual([name, undefined, undefined, undefined]);
  }
  // The second one only to send its log to the off-site storage. Nobody else is in it.
  expect(Object.keys(services['db']?.networks ?? {}).sort()).toEqual(['data', 'offsite']);
  const offsite = Object.keys(services).filter((name) => 'offsite' in (services[name]?.networks ?? {}));
  expect(offsite.sort()).toEqual(['backup', 'db', 'restore']);
  expect(networks['data']?.internal).toBe(true);
  const near = Object.keys(services).filter((name) => 'data' in (services[name]?.networks ?? {}));
  expect(near.sort()).toEqual(['app', 'db', 'migrate', 'worker']);
});

test('each service gets only its own secrets, as files, and images have a fixed version', () => {
  const secrets = Object.fromEntries(
    Object.entries(stack.services).map(([name, service]) => [name, service.secrets?.map(({ source }) => source).sort()]),
  );
  expect(secrets).toEqual({
    db: ['backup_passphrase', 'db_app_password', 'db_owner_password', 'offsite_key_id', 'offsite_key_secret', 'postgres_password'],
    backup: ['backup_passphrase', 'offsite_key_id', 'offsite_key_secret'],
    restore: ['backup_passphrase', 'offsite_key_id', 'offsite_key_secret'],
    migrate: ['db_owner_password'],
    app: ['app_secret_key', 'db_app_password', 'smtp_url'],
    worker: ['db_app_password', 'smtp_url'],
    tunnel: ['tunnel_token'],
  });
  for (const { image, environment = {} } of Object.values(stack.services)) {
    expect(image).toMatch(/:(production|\d+\.\d+[\w.-]*)$/);
    for (const [name, value] of Object.entries(environment)) {
      if (/PASSWORD|SECRET|TOKEN|SMTP/.test(name)) expect([name, value]).toEqual([expect.stringMatching(/_FILE$/), expect.stringMatching(/^\/run\/secrets\//)]);
      expect(name).not.toBe('INSECURE_COOKIES');
      expect(value).not.toMatch(/:\/\/[^/@]*:[^/@]*@/);
    }
  }
});

test('at most 5 minutes of work are not in the backup, and the database does not restart by itself', () => {
  const { db, backup } = stack.services;
  expect(db?.command).toContain('archive_timeout=5min');
  expect(db?.command).toContain('archive_mode=on');
  expect(db?.command).toContain('archive_command=pos-pgbackrest archive-push %p');
  // Without it, PostgreSQL takes the end of a process that pgBackRest left for a crash of its own.
  expect(db?.init).toBe(true);
  expect(backup?.volumes?.find(({ target }) => target === '/var/lib/postgresql')).toMatchObject({ source: 'db', read_only: true });
  for (const service of [db, backup]) {
    expect(service?.volumes).toContainEqual(expect.objectContaining({ source: '/elsewhere', target: '/backups' }));
  }
});

test('nothing that runs all the time can take all the memory of the server', () => {
  const limits = Object.entries(stack.services).filter(([name]) => name !== 'migrate').map(([name, { mem_limit: limit }]) => [name, Number(limit) > 0]);
  expect(limits).toEqual(limits.map(([name]) => [name, true]));
});

test.each(Object.keys(SETTINGS))('the stack does not start without %s', async (name) => {
  const rest = Object.fromEntries(Object.entries(SETTINGS).filter(([key]) => key !== name));
  await expect(config(rest)).rejects.toThrow(`Set ${name}`);
});

test('secrets are made once, outside the repository, in a folder that is closed to others', async () => {
  const make = (directory: string) => run('sh', [join(DEPLOY, 'make-secrets.sh'), directory]);
  const directory = join(folder, 'secrets');
  await make(directory);
  const read = async () => Object.fromEntries(await Promise.all(
    (await readdir(directory)).map(async (name) => [name, await readFile(join(directory, name), 'utf8')] as const)));
  const first = await read();
  expect(Object.keys(first).sort()).toEqual(['app_secret_key', 'backup_passphrase', 'db_app_password', 'db_owner_password', 'postgres_password']);
  expect(new Set(Object.values(first)).size).toBe(5);
  expect(Buffer.from(first['app_secret_key'] ?? '', 'base64')).toHaveLength(32);
  expect(first['db_app_password']).toMatch(/^[0-9a-f]{64}\n$/);
  expect((await stat(directory)).mode & 0o777).toBe(0o700);

  const { stdout } = await make(directory);
  expect(stdout).toContain('app_secret_key: exists, kept');
  expect(await read()).toEqual(first);
  await expect(make(join(DEPLOY, 'secrets'))).rejects.toThrow('outside the repository');
  expect(await readdir(DEPLOY)).not.toContain('secrets');
  await expect(make(folder), 'a folder in use').rejects.toThrow('holds other files');
});

test('a setting comes from a file when one is named, and a password fits in an address', async () => {
  const file = join(folder, 'password');
  await writeFile(file, 'a/b@c:%41 d\n');
  vi.stubEnv('SMTP_URL', 'smtp://plain');
  expect(required('SMTP_URL')).toBe('smtp://plain');
  vi.stubEnv('SMTP_URL_FILE', file);
  expect(required('SMTP_URL')).toBe('a/b@c:%41 d');

  vi.stubEnv('DATABASE_URL', 'postgres://pos_app@db:5432/pos');
  vi.stubEnv('DATABASE_PASSWORD_FILE', file);
  expect(decodeURIComponent(new URL(databaseUrl('DATABASE_URL')).password)).toBe('a/b@c:%41 d');

  await writeFile(file, '\n');
  expect(() => required('SMTP_URL')).toThrow('SMTP_URL_FILE names an empty file');
  vi.stubEnv('MAIL_FROM', '');
  expect(() => required('MAIL_FROM')).toThrow('MAIL_FROM is required');
});

test('behind the tunnel, a visitor counts by the address the tunnel reports, which cannot be invented', async () => {
  const { db, pool } = createDatabase('postgres://nobody@127.0.0.1:1/none');
  const address = async (trustProxy: string | undefined, remoteAddress: string) => {
    const app = await buildApp({
      db, secretKey: SECRET_KEY, mailer: { send: () => Promise.resolve() }, publicUrl: 'https://pos.example',
      ...(trustProxy && { trustProxy }),
    });
    app.get('/ip', (request) => request.ip);
    // Cloudflare adds the real address at the end of what the visitor sent.
    const headers = { 'x-forwarded-for': '198.51.100.9, 203.0.113.7' };
    const { body } = await app.inject({ url: '/ip', remoteAddress, headers });
    await app.close();
    return body;
  };
  expect(await address('uniquelocal', '172.20.0.5')).toBe('203.0.113.7');
  expect(await address('uniquelocal', '203.0.113.50'), 'not through the tunnel').toBe('203.0.113.50');
  expect(await address(undefined, '172.20.0.5')).toBe('172.20.0.5');
  await pool.end();
});
