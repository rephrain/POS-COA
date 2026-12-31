import { AppError } from '../../errors.ts';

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
