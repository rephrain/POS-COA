import type { Database } from '@pos/db';
import { platformLog, users } from '@pos/db/platform';
import { and, eq, ne } from 'drizzle-orm';
import { revokeUserSessions } from './sessions.ts';

/** Gives or takes away the management of all companies. Returns false if there was nothing to do. */
export async function setPlatformAdmin(db: Database, email: string, isPlatformAdmin: boolean): Promise<boolean> {
  return db.transaction(async (tx) => {
    const own = and(eq(users.email, email.trim().toLowerCase()), eq(users.status, 'active'));
    const [user] = await tx.select({ id: users.id }).from(users).where(own);
    if (!user) throw new Error(`No active account has the address ${email}. Sign up with it first`);
    const changed = await tx
      .update(users)
      .set({ isPlatformAdmin })
      .where(and(own, ne(users.isPlatformAdmin, isPlatformAdmin)))
      .returning({ id: users.id });
    if (changed.length === 0) return false;
    await tx.insert(platformLog).values({
      userId: user.id,
      action: isPlatformAdmin ? 'grant_admin' : 'revoke_admin',
    });
    // So that they sign in again, with two-factor.
    await revokeUserSessions(tx, user.id);
    return true;
  });
}
