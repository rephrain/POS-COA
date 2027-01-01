import { isIPv6 } from 'node:net';
import { AppError } from '../../errors.ts';

/**
 * Who a request comes from, for limits. One IPv6 connection has at least 2^64 addresses, the last
 * four groups, so those count as one. Otherwise a limit per address would stop nobody.
 */
export function visitor({ ip }: { ip: string }): string {
  if (!isIPv6(ip)) return ip;
  const mapped = /^::ffff:([\d.]+)$/i.exec(ip)?.[1];
  if (mapped) return mapped;
  const [start = [], end] = ip.split('::').map((part) => part.split(':').filter(Boolean));
  const groups = [...start, ...Array<string>(end ? Math.max(0, 8 - start.length - end.length) : 0).fill('0'), ...(end ?? [])];
  return `${groups.slice(0, 4).map((group) => Number.parseInt(group, 16).toString(16)).join(':')}::/64`;
}

/**
 * Counts attempts per key in a fixed time window. Kept in memory because one app process
 * serves all requests; a restart clears the counts.
 */
export class RateLimiter {
  readonly #limit: number;
  readonly #windowMs: number;
  #counts = new Map<string, number>();
  #windowEnds = 0;

  constructor(limit: number, windowMs: number) {
    this.#limit = limit;
    this.#windowMs = windowMs;
  }

  /** Counts one attempt and throws when the key is over its limit. */
  hit(key: string): void {
    const now = Date.now();
    if (now >= this.#windowEnds) {
      this.#counts.clear();
      this.#windowEnds = now + this.#windowMs;
    }
    const count = (this.#counts.get(key) ?? 0) + 1;
    this.#counts.set(key, count);
    if (count > this.#limit) {
      throw new AppError('rate_limited', 'Too many attempts. Try again later', {
        details: { retryAfterSeconds: Math.ceil((this.#windowEnds - now) / 1000) },
      });
    }
  }

  reset(key: string): void {
    this.#counts.delete(key);
  }
}
