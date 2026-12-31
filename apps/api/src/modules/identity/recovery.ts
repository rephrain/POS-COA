import { createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { base32 } from './totp.ts';

const CODES = 8;

/** Codes such as ABCDE-FGHJK, each with 50 random bits. */
export function newRecoveryCodes(): string[] {
  return Array.from({ length: CODES }, () => {
    const text = base32(randomBytes(7)).slice(0, 10);
    return `${text.slice(0, 5)}-${text.slice(5)}`;
  });
}

/** Keyed, so a leaked database alone is not enough to guess codes. Ignores case, spaces and dashes. */
export function hashRecoveryCode(secretKey: Buffer, userId: string, code: string): Buffer {
  const key = Buffer.from(hkdfSync('sha256', secretKey, '', 'recovery-codes', 32));
  const text = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return createHmac('sha256', key).update(`${userId}:${text}`).digest();
}
