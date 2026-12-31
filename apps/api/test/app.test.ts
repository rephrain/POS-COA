import { createTestDatabase } from '@pos/db/testing';
import { errorSchema } from '@pos/shared';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { z } from 'zod';
import { buildApp } from '../src/app.ts';
import { AppError } from '../src/errors.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof buildApp>>;

beforeAll(async () => {
  database = await createTestDatabase();
  app = await buildApp({ db: database.db, secretKey: Buffer.alloc(32) });
  const config = { access: 'public' } as const;
  const schema = { body: z.object({ name: z.string() }) };
  app.post('/api/v1/test/echo', { config, schema }, (request) => request.body);
  app.get('/api/v1/test/rule', { config }, () => {
    throw new AppError('business_rule', 'Out of stock', { details: { item: 'A' } });
  });
  app.get('/api/v1/test/crash', { config }, () => {
    throw new Error('secret connection string');
  });
});
afterAll(async () => {
  await app.close();
  await database.close();
});

test('health checks the database', async () => {
  const response = await app.inject('/api/v1/health');
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ status: 'ok' });
});

test('publishes OpenAPI generated from the Zod schemas', async () => {
  const response = await app.inject('/api/v1/openapi.json');
  expect(response.json()).toHaveProperty(['paths', '/api/v1/health', 'get']);
});

test('validation failures return 400 with the failing path', async () => {
  const response = await app.inject({ method: 'POST', url: '/api/v1/test/echo', body: { name: 1 } });
  expect(response.statusCode).toBe(400);
  expect(response.json()).toMatchObject({ code: 'validation', details: [{ path: 'body/name' }] });
});

test('malformed JSON uses the shared error shape', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/test/echo',
    headers: { 'content-type': 'application/json' },
    body: '{',
  });
  expect(response.statusCode).toBe(400);
  expect(errorSchema.safeParse(response.json()).success).toBe(true);
});

test('business errors keep their status and details', async () => {
  const response = await app.inject('/api/v1/test/rule');
  expect(response.statusCode).toBe(422);
  expect(response.json()).toEqual({
    code: 'business_rule',
    message: 'Out of stock',
    details: { item: 'A' },
  });
});

test('unexpected errors do not leak their message', async () => {
  const response = await app.inject('/api/v1/test/crash');
  expect(response.statusCode).toBe(500);
  expect(response.json()).toEqual({ code: 'internal', message: 'Something went wrong' });
});

test('unknown routes return 404', async () => {
  const response = await app.inject('/api/v1/nope');
  expect(response.statusCode).toBe(404);
  expect(response.json()).toMatchObject({ code: 'not_found' });
});
