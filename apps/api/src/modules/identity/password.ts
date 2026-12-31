import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { Transaction } from '@pos/db';
import { users } from '@pos/db/platform';
import { eq } from 'drizzle-orm';
import { AppError } from '../../errors.ts';

const argon2Async = promisify(argon2);
// OWASP minimum for argon2id: 19 MiB, 2 passes, 1 lane.
const CURRENT = { memory: 19_456, passes: 2, parallelism: 1 };
const FORMAT = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([^$]+)\$([^$]+)$/;

const derive = (password: string, nonce: Buffer, cost: typeof CURRENT) =>
  argon2Async('argon2id', { ...cost, message: password.normalize('NFKC'), nonce, tagLength: 32 });

const encode = (bytes: Buffer) => bytes.toString('base64').replaceAll('=', '');

/** Returns a standard PHC string, so the cost can be raised later without breaking old hashes. */
export async function hashPassword(password: string): Promise<string> {
  const nonce = randomBytes(16);
  const tag = await derive(password, nonce, CURRENT);
  const { memory, passes, parallelism } = CURRENT;
  return `$argon2id$v=19$m=${memory},t=${passes},p=${parallelism}$${encode(nonce)}$${encode(tag)}`;
}

const decoy = hashPassword(randomBytes(16).toString('hex'));

/** Without a hash it does the same work and fails, so timing does not reveal which emails exist. */
export async function verifyPassword(password: string, hash: string | null | undefined): Promise<boolean> {
  const [, memory, passes, parallelism, nonce, tag] = FORMAT.exec(hash ?? (await decoy)) ?? [];
  if (!nonce || !tag) throw new Error('Stored password hash is not valid');
  const cost = { memory: Number(memory), passes: Number(passes), parallelism: Number(parallelism) };
  const actual = await derive(password, Buffer.from(nonce, 'base64'), cost);
  return timingSafeEqual(actual, Buffer.from(tag, 'base64')) && hash != null;
}

/**
 * Finishes the account of someone who opened a link in an email. A new person must choose a
 * password. The password of an existing account must never change this way.
 */
export async function activateUser(
  tx: Transaction,
  user: typeof users.$inferSelect,
  password: string | undefined,
): Promise<void> {
  if (user.status !== 'invited') {
    if (password) throw new AppError('validation', 'You already have a password. Sign in with it');
    return;
  }
  if (!password) throw new AppError('validation', 'Choose a password');
  const passwordHash = await hashPassword(password);
  await tx.update(users).set({ passwordHash, status: 'active' }).where(eq(users.id, user.id));
}
