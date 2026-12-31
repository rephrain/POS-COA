import { createHash, randomBytes } from 'node:crypto';
import type { Database, Transaction } from '@pos/db';
import { users, userTokens } from '@pos/db/platform';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { AppError } from '../../errors.ts';

type Purpose = (typeof userTokens.$inferSelect)['purpose'];

const LIFETIME = {
  password_reset: '1 hour',
  invitation: '7 days',
  signup: '1 day',
} satisfies Record<Purpose, string>;

/** A new random token and the hash to store. The token itself is never stored. */
export function newToken() {
  const token = randomBytes(32).toString('base64url');
  return { token, tokenHash: hashToken(token) };
}

export const hashToken = (token: string) => createHash('sha256').update(token).digest();

const isLive = and(isNull(userTokens.revokedAt), gt(userTokens.expiresAt, sql`now()`));

/** Creates a one-time link token. The caller must hold a lock on the user row. */
export async function issueToken(
  tx: Transaction,
  userId: string,
  target:
    | { purpose: 'password_reset' | 'signup' }
    | {
        purpose: 'invitation';
        tenantId: string;
        role: NonNullable<(typeof userTokens.$inferSelect)['role']>;
        createdBy: string;
      },
) {
  const { purpose } = target;
  await tx
    .update(userTokens)
    .set({ revokedAt: sql`now()` })
    .where(
      and(
        eq(userTokens.userId, userId),
        eq(userTokens.purpose, purpose),
        isNull(userTokens.revokedAt),
        target.purpose === 'invitation' ? eq(userTokens.tenantId, target.tenantId) : undefined,
      ),
    );
  const { token, tokenHash } = newToken();
  const [row] = await tx
    .insert(userTokens)
    .values({
      ...target,
      userId,
      tokenHash,
      expiresAt: sql`now() + ${LIFETIME[purpose]}::interval`,
    })
    .returning({ id: userTokens.id });
  if (!row) throw new Error('Token was not created');
  return { token, id: row.id };
}

const invalidLink = () =>
  new AppError('business_rule', 'This link has expired or was already used', {
    code: 'invalid_link',
  });

export async function findToken(db: Pick<Database, 'select'>, token: string, purpose: Purpose) {
  const [row] = await db
    .select()
    .from(userTokens)
    .where(
      and(eq(userTokens.tokenHash, hashToken(token)), eq(userTokens.purpose, purpose), isLive),
    );
  if (!row) throw invalidLink();
  return row;
}

/** Uses up a token and returns it with its locked user. Of two simultaneous uses, one fails. */
export async function useToken(tx: Transaction, token: string, purpose: Purpose) {
  const { id, userId } = await findToken(tx, token, purpose);
  // The user is locked before the token, in the same order as when a token is issued.
  const [user] = await tx.select().from(users).where(eq(users.id, userId)).for('update');
  const [used] = await tx
    .update(userTokens)
    .set({ revokedAt: sql`now()` })
    .where(and(eq(userTokens.id, id), isLive))
    .returning();
  if (!user || !used) throw invalidLink();
  return { user, used };
}
