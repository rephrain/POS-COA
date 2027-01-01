import { AppError } from './errors.ts';

/** Lets so many pieces of work run at once. The others wait for their turn. */
class Turns {
  readonly #waiting: (() => void)[] = [];
  readonly #atOnce: number;
  #running = 0;

  constructor(atOnce: number) {
    this.#atOnce = atOnce;
  }
  get size(): number {
    return this.#running + this.#waiting.length;
  }
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.#running >= this.#atOnce) await new Promise<void>((start) => { this.#waiting.push(start); });
    else this.#running += 1;
    try {
      return await work();
    } finally {
      // Hands its place to the next one, if there is one.
      const next = this.#waiting.shift();
      if (next) next();
      else this.#running -= 1;
    }
  }
}

interface Limits {
  perCompany: number;
  /** Of all companies together. Each needs a database connection, and the rest must be left for selling. */
  atOnce: number;
  /** Of one company, with those that are running. More are refused. */
  waiting: number;
}

/** For slow work, so that one company that asks for a lot of it does not stop the others. */
export class CompanyTurns {
  readonly #limits: Limits;
  readonly #companies = new Map<string, Turns>();
  readonly #all: Turns;

  constructor(limits: Limits) {
    this.#limits = limits;
    this.#all = new Turns(limits.atOnce);
  }

  async run<T>(tenantId: string, work: () => Promise<T>): Promise<T> {
    const company = this.#companies.get(tenantId) ?? new Turns(this.#limits.perCompany);
    if (company.size >= this.#limits.waiting) {
      throw new AppError('rate_limited', 'Your company is already waiting for many of these. Try again in a minute');
    }
    this.#companies.set(tenantId, company);
    try {
      return await company.run(() => this.#all.run(work));
    } finally {
      if (company.size === 0) this.#companies.delete(tenantId);
    }
  }
}
