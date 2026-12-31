import type { Transaction } from '@pos/db';
import { memberships, users } from '@pos/db/platform';
import { and, eq, inArray } from 'drizzle-orm';

/** The email addresses of members of this company, by user. Users have no RLS. */
export async function loadEmails(
  tx: Transaction,
  tenantId: string,
  userIds: string[],
): Promise<Map<string, string>> {
  const rows = await tx
    .select({ id: users.id, email: users.email })
    .from(users)
    .innerJoin(memberships, eq(memberships.userId, users.id))
    .where(and(eq(memberships.tenantId, tenantId), inArray(users.id, userIds)));
  return new Map(rows.map(({ id, email }) => [id, email]));
}
