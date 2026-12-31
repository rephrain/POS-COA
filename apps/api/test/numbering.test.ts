import { withTenant } from '@pos/db';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Auth } from '../src/app.ts';
import { nextNumber } from '../src/numbering.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let auth: Auth;

beforeAll(async () => {
  database = await createTestDatabase();
});
beforeEach(async () => {
  auth = { ...(await createTenant(database.db)), role: 'owner' };
});
afterAll(() => database.close());

const next = (docType = 'INV', year = 2027, as = auth) =>
  withTenant(database.db, as.tenantId, (tx) => nextNumber(tx, as, docType, year));

test('numbers count up separately per company, type and year', async () => {
  expect(await next()).toBe('INV-2027-000001');
  expect(await next()).toBe('INV-2027-000002');
  expect(await next('PO')).toBe('PO-2027-000001');
  expect(await next('INV', 2028)).toBe('INV-2028-000001');
  const other: Auth = { ...(await createTenant(database.db)), role: 'owner' };
  expect(await next('INV', 2027, other)).toBe('INV-2027-000001');
  expect(await next()).toBe('INV-2027-000003');
});

test('simultaneous requests get different numbers without gaps', async () => {
  const numbers = await Promise.all(Array.from({ length: 25 }, () => next()));
  const expected = Array.from(
    { length: 25 },
    (_, i) => `INV-2027-${String(i + 1).padStart(6, '0')}`,
  );
  expect(numbers.sort()).toEqual(expected);
});

test('a number is given back when its transaction fails', async () => {
  await next();
  const failed = withTenant(database.db, auth.tenantId, async (tx) => {
    expect(await nextNumber(tx, auth, 'INV', 2027)).toBe('INV-2027-000002');
    throw new Error('later step failed');
  });
  await expect(failed).rejects.toThrow('later step failed');
  expect(await next()).toBe('INV-2027-000002');
});
