import { withTenant } from '@pos/db';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import { idempotencyHeadersSchema } from '@pos/shared';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { z } from 'zod';
import { buildApp, type Auth } from '../src/app.ts';
import { AppError } from '../src/errors.ts';
import { runOnce } from '../src/idempotency.ts';

const URL = '/api/v1/test/post';
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof buildApp>>;
let auth: Auth | null;
let failNext = false;

beforeAll(async () => {
  database = await createTestDatabase();
  await database.owner.query(`
    CREATE TABLE posted (id serial, amount numeric(19,4));
    GRANT ALL ON posted, posted_id_seq TO pos_app`);
  app = await buildApp({ db: database.db, secretKey: Buffer.alloc(32) });
  // Stands in for the session lookup.
  app.addHook('onRequest', (request, _reply, done) => {
    request.auth = auth;
    done();
  });
  const body = z.object({ amount: z.string(), note: z.string().optional() });
  const config = { access: 'sell' } as const;
  const schema = { headers: idempotencyHeadersSchema, body };
  app.post(URL, { config, schema }, async (request, reply) => {
    const result = await runOnce(database.db, request, async (tx) => {
      const { rows } = await tx.execute(
        sql`INSERT INTO posted (amount) VALUES (${request.body.amount}) RETURNING id, amount`,
      );
      await tx.execute(sql`SELECT pg_sleep(0.05)`);
      if (failNext) {
        failNext = false;
        throw new AppError('business_rule', 'Rejected');
      }
      return { status: 201, body: rows[0] };
    });
    return reply.status(result.status).send(result.body);
  });
});
afterAll(async () => {
  await app.close();
  await database.close();
});
beforeEach(async () => {
  auth = { ...(await createTenant(database.db)), role: 'owner' };
  await database.owner.query('TRUNCATE posted');
});

const post = (key: string | null, body: object = { amount: '10.5000' }) =>
  app.inject({ method: 'POST', url: URL, headers: key ? { 'idempotency-key': key } : {}, body });

const postedCount = async () =>
  (await database.db.execute(sql`SELECT count(*)::int AS n FROM posted`)).rows[0]?.['n'];

test('a repeated request runs once and gets the same response', async () => {
  const first = await post('k', { amount: '1', note: 'x' });
  const repeat = await post('k', { note: 'x', amount: '1' });
  expect(first.statusCode).toBe(201);
  expect(repeat.statusCode).toBe(201);
  expect(repeat.json()).toEqual(first.json());
  expect(await postedCount()).toBe(1);
});

test('simultaneous repeats run once', async () => {
  const responses = await Promise.all(Array.from({ length: 8 }, () => post('k')));
  expect(new Set(responses.map((r) => `${r.statusCode} ${r.body}`)).size).toBe(1);
  expect(responses[0]?.statusCode).toBe(201);
  expect(await postedCount()).toBe(1);
});

test('reusing a key with a different body returns 409', async () => {
  await post('k');
  const response = await post('k', { amount: '11' });
  expect(response.statusCode).toBe(409);
  expect(response.json()).toMatchObject({ code: 'idempotency_key_reused' });
  expect(await postedCount()).toBe(1);
});

test('a failed request writes nothing and can be retried', async () => {
  failNext = true;
  expect((await post('k')).statusCode).toBe(422);
  expect(await postedCount()).toBe(0);
  expect((await post('k')).statusCode).toBe(201);
  expect(await postedCount()).toBe(1);
});

test('an expired key can be used again', async () => {
  const { tenantId } = (auth = { ...(await createTenant(database.db)), role: 'owner' });
  await post('k');
  await withTenant(database.db, tenantId, (tx) =>
    tx.execute(sql`UPDATE idempotency_keys SET expires_at = now() - interval '1 second'`),
  );
  expect((await post('k', { amount: '2' })).statusCode).toBe(201);
  expect(await postedCount()).toBe(2);
});

test('tenants do not share keys', async () => {
  await post('k');
  auth = { ...(await createTenant(database.db)), role: 'owner' };
  expect((await post('k')).statusCode).toBe(201);
  expect(await postedCount()).toBe(2);
});

test('the key is required', async () => {
  expect((await post(null)).statusCode).toBe(400);
});

test('signed-out requests are refused', async () => {
  auth = null;
  expect((await post('k')).statusCode).toBe(401);
  expect(await postedCount()).toBe(0);
});
