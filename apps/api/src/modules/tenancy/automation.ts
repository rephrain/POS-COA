import type { Database, Transaction } from '@pos/db';
import { memberships, SYSTEM_USER_ID, tenants, users } from '@pos/db/platform';
import { PERMISSIONS, type Permission } from '@pos/shared';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Auth } from '../../app.ts';

const isActive = eq(tenants.status, 'active');

/** The companies that the worker works for. Suspended ones are read-only. */
export async function listActiveTenants(db: Database): Promise<string[]> {
  const rows = await db.select({ id: tenants.id }).from(tenants).where(isActive).orderBy(asc(tenants.id));
  return rows.map(({ id }) => id);
}

/** Acts as the app itself in a company. Null if the company is suspended. */
export async function systemAuth(tx: Transaction, tenantId: string): Promise<Auth | null> {
  const [tenant] = await tx
    .select({ id: tenants.id })
    .from(tenants)
    .where(and(eq(tenants.id, tenantId), isActive));
  if (!tenant) return null;
  // Inactive, so it has no access and does not count as an owner.
  await tx
    .insert(memberships)
    .values({ tenantId, userId: SYSTEM_USER_ID, createdBy: SYSTEM_USER_ID, role: 'owner', active: false })
    .onConflictDoNothing();
  return { tenantId, userId: SYSTEM_USER_ID, role: 'owner' };
}

const isMember = (tenantId: string, permission: Permission) =>
  and(
    eq(memberships.tenantId, tenantId),
    eq(memberships.active, true),
    eq(users.status, 'active'),
    inArray(memberships.role, [...PERMISSIONS[permission]]),
  );

/** The people of a company who may do something. */
export async function membersWith(tx: Transaction, tenantId: string, permission: Permission): Promise<string[]> {
  const rows = await tx
    .select({ id: users.id })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(isMember(tenantId, permission));
  return rows.map(({ id }) => id);
}

/** Where to write to a person, if they still may see this. */
export async function addressOf(tx: Transaction, tenantId: string, userId: string, permission: Permission) {
  const [found] = await tx
    .select({ email: users.email, company: tenants.name, language: tenants.language })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .innerJoin(tenants, eq(tenants.id, memberships.tenantId))
    .where(and(isMember(tenantId, permission), eq(users.id, userId)));
  return found;
}
