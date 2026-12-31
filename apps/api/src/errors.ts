const STATUS = {
  validation: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  business_rule: 422,
  rate_limited: 429,
  unavailable: 503,
} as const;

/** An expected failure that is safe to show to the caller. */
export class AppError extends Error {
  override readonly name = 'AppError';
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  /** The kind sets the HTTP status. Pass a code when callers must tell errors of one kind apart. */
  constructor(
    kind: keyof typeof STATUS,
    message: string,
    options: { code?: string; details?: unknown } = {},
  ) {
    super(message);
    this.status = STATUS[kind];
    this.code = options.code ?? kind;
    this.details = options.details;
  }
}

/** Refuses an edit based on an older version of a record than the current one. */
export function assertVersion(current: { version: number }, version: number): void {
  if (current.version !== version) {
    throw new AppError('conflict', 'Someone else changed this. Reload and try again', {
      code: 'stale_version',
    });
  }
}

/** A unique value that exists already, or a date range that overlaps another. */
const DUPLICATE_CODES: unknown[] = ['23505', '23P01'];

/** Turns a unique or overlap constraint violation into a conflict the user can act on. */
export async function onDuplicate<T>(message: string, query: PromiseLike<T>): Promise<T> {
  try {
    return await query;
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined;
    if (cause instanceof Error && 'code' in cause && DUPLICATE_CODES.includes(cause.code)) {
      throw new AppError('conflict', message, { code: 'duplicate' });
    }
    throw error;
  }
}
