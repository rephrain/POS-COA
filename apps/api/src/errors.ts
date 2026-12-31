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
