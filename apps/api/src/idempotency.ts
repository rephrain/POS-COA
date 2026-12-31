import { createHash } from 'node:crypto';
import { idempotencyKeys, withTenant, type Database, type Transaction } from '@pos/db';
import { IDEMPOTENCY_HEADER } from '@pos/shared';
import { and, eq, lt, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { AppError } from './errors.ts';

interface Result<T> {
  status: number;
  body: T;
}

/** JSON with sorted object keys, so equal bodies always hash the same. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item,
  );
}

/**
 * Runs one business event in one tenant transaction, at most once per Idempotency-Key.
 * A repeat returns the stored response. If the work throws, nothing is stored and the
 * same key may be retried.
 */
export async function runOnce<T>(
  db: Database,
  request: FastifyRequest,
  work: (tx: Transaction) => Promise<Result<T>>,
): Promise<Result<T>> {
  const { auth } = request;
  if (!auth) throw new AppError('unauthenticated', 'Sign in to continue');

  const key = request.headers[IDEMPOTENCY_HEADER];
  if (typeof key !== 'string' || key === '') {
    throw new AppError('validation', 'The Idempotency-Key header is required');
  }
  const requestHash = createHash('sha256')
    .update(canonicalJson([auth.userId, request.method, request.url, request.body ?? null]))
    .digest('hex');

  return withTenant(db, auth.tenantId, async (tx) => {
    const sameKey = and(eq(idempotencyKeys.tenantId, auth.tenantId), eq(idempotencyKeys.key, key));
    await tx.delete(idempotencyKeys).where(and(sameKey, lt(idempotencyKeys.expiresAt, sql`now()`)));

    // A concurrent request with the same key blocks here until the first one finishes.
    const claimed = await tx
      .insert(idempotencyKeys)
      .values({
        tenantId: auth.tenantId,
        createdBy: auth.userId,
        key,
        requestHash,
        expiresAt: sql`now() + interval '24 hours'`,
      })
      .onConflictDoNothing()
      .returning({ id: idempotencyKeys.id });

    if (claimed.length === 0) {
      const [stored] = await tx.select().from(idempotencyKeys).where(sameKey);
      if (stored?.requestHash !== requestHash || !stored.response) {
        throw new AppError('conflict', 'This Idempotency-Key was used for a different request', {
          code: 'idempotency_key_reused',
        });
      }
      return stored.response as Result<T>;
    }

    const result = await work(tx);
    await tx.update(idempotencyKeys).set({ response: result }).where(sameKey);
    return result;
  });
}
