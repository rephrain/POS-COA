import { API_PREFIX, errorSchema, IDEMPOTENCY_HEADER, type ApiError } from '@pos/shared';
import type { z } from 'zod';
import { t } from './language.ts';

export class ApiRequestError extends Error {
  override readonly name = 'ApiRequestError';
  readonly status: number;
  readonly error: ApiError;

  constructor(status: number, error: ApiError) {
    super(error.message);
    this.status = status;
    this.error = error;
  }
}

interface Options {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH';
  body?: unknown;
  /** Create one per user action and reuse it when retrying that action. */
  idempotencyKey?: string;
}

/** Calls the API and checks the response against its shared schema. */
export async function api<T extends z.ZodType>(
  path: string,
  schema: T,
  { method = 'GET', body, idempotencyKey }: Options = {},
): Promise<z.infer<T>> {
  const headers = new Headers();
  if (body !== undefined) headers.set('content-type', 'application/json');
  if (idempotencyKey) headers.set(IDEMPOTENCY_HEADER, idempotencyKey);

  const response = await fetch(`${API_PREFIX}${path}`, {
    method,
    headers,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  if (response.status === 204) return schema.parse(undefined);
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = errorSchema.safeParse(data);
    throw new ApiRequestError(
      response.status,
      error.data ?? { code: 'unavailable', message: t`The server is not available` },
    );
  }
  return schema.parse(data);
}
