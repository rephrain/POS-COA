import type { Database } from '@pos/db';
import { memberships, sessions, tenants, users } from '@pos/db/platform';
import type { SessionState } from '@pos/shared';
import { and, asc, eq, gt, isNull, ne, sql } from 'drizzle-orm';
import { hashToken, newToken } from './tokens.ts';

export interface Session {
  id: string;
  userId: string;
  isPlatformAdmin: boolean;
  /** A recovery code was used, so a new authenticator must be set up. */
  recovered: boolean;
  state: SessionState;
}

function activeTenants(db: Database, userId: string) {
  return db
    .select({
      id: tenants.id,
      name: tenants.name,
      role: memberships.role,
      suspended: sql<boolean>`${tenants.status} = 'suspended'`,
    })
    .from(memberships)
    .innerJoin(tenants, eq(tenants.id, memberships.tenantId))
    .where(and(eq(memberships.userId, userId), eq(memberships.active, true)))
    .orderBy(asc(tenants.name), asc(tenants.id));
}

/** Starts a session and returns its token. Only a hash is stored. */
export async function createSession(db: Database, userId: string): Promise<string> {
  const { token, tokenHash } = newToken();
  const available = await activeTenants(db, userId);
  await db.insert(sessions).values({
    userId,
    tenantId: available.length === 1 ? (available[0]?.id ?? null) : null,
    tokenHash,
    expiresAt: sql`now() + interval '12 hours'`,
  });
  return token;
}

/**
 * Loads a live session. User status, memberships and two-factor are read again on every
 * request, so disabling a user or removing a role takes effect at once.
 */
export async function loadSession(db: Database, token: string): Promise<Session | null> {
  const [row] = await db
    .select({
      id: sessions.id,
      userId: users.id,
      tenantId: sessions.tenantId,
      verified: sessions.totpVerifiedAt,
      recovered: sessions.recoveredAt,
      enabled: users.totpEnabledAt,
      email: users.email,
      isPlatformAdmin: users.isPlatformAdmin,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(
      and(
        eq(sessions.tokenHash, hashToken(token)),
        isNull(sessions.revokedAt),
        gt(sessions.expiresAt, sql`now()`),
        eq(users.status, 'active'),
      ),
    );
  if (!row) return null;

  const available = await activeTenants(db, row.userId);
  const mustUseTotp = row.isPlatformAdmin || available.some(({ role }) => role === 'owner');
  const session = {
    id: row.id,
    userId: row.userId,
    isPlatformAdmin: row.isPlatformAdmin,
    recovered: row.recovered !== null,
  };
  const waiting = { email: row.email, tenant: null, tenants: [] };

  if (row.enabled && !row.verified && !row.recovered) {
    return { ...session, state: { ...waiting, status: 'totp_required' } };
  }
  if (row.recovered || (!row.enabled && mustUseTotp)) {
    return { ...session, state: { ...waiting, status: 'totp_setup_required' } };
  }
  const tenant = available.find(({ id }) => id === row.tenantId) ?? null;
  return {
    ...session,
    state: {
      status: tenant ? 'ready' : 'tenant_required',
      email: row.email,
      tenant,
      tenants: available,
      platformAdmin: row.isPlatformAdmin,
    },
  };
}

/** Ends all sessions of a user, except the one to keep if given. */
export async function revokeUserSessions(
  tx: Pick<Database, 'update'>,
  userId: string,
  keepId?: string,
): Promise<void> {
  await tx
    .update(sessions)
    .set({ revokedAt: sql`now()` })
    .where(
      and(
        eq(sessions.userId, userId),
        keepId ? ne(sessions.id, keepId) : undefined,
        isNull(sessions.revokedAt),
      ),
    );
}

export async function revokeSession(db: Database, id: string): Promise<void> {
  await db
    .update(sessions)
    .set({ revokedAt: sql`now()` })
    .where(and(eq(sessions.id, id), isNull(sessions.revokedAt)));
}
