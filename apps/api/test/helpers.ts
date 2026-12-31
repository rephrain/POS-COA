import type { Database } from '@pos/db';
import { memberships, users } from '@pos/db/platform';
import { createTenant } from '@pos/db/testing';
import type { Role } from '@pos/shared';
import { eq } from 'drizzle-orm';
import { buildApp } from '../src/app.ts';
import type { Mailer } from '../src/mail.ts';
import { hashPassword } from '../src/modules/identity/password.ts';

export const SECRET_KEY = Buffer.alloc(32, 7);
export const PASSWORD = 'correct horse battery';
const passwordHash = await hashPassword(PASSWORD);

const noMail: Mailer = { send: () => Promise.reject(new Error('Unexpected email')) };

export const createApp = (db: Database, mailer = noMail) =>
  buildApp({ db, secretKey: SECRET_KEY, mailer, publicUrl: 'https://pos.example' });

/** A user who can sign in, in a company of their own. */
export async function createUser(db: Database, role: Role = 'cashier') {
  const { tenantId, userId } = await createTenant(db);
  await db.update(users).set({ passwordHash }).where(eq(users.id, userId));
  await db.update(memberships).set({ role }).where(eq(memberships.userId, userId));
  return { tenantId, userId, email: `${userId}@example.com` };
}
