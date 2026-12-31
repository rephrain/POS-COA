import { z } from 'zod';

export const API_PREFIX = '/api/v1';

/** The single error shape returned by every endpoint. */
export const errorSchema = z.object({
  code: z.string(),
  message: z.string(),
  details: z.unknown().optional(),
});
export type ApiError = z.infer<typeof errorSchema>;

export const IDEMPOTENCY_HEADER = 'idempotency-key';

/** Required on every posting request. */
export const idempotencyHeadersSchema = z.object({
  [IDEMPOTENCY_HEADER]: z.string().min(1).max(200),
});

/** Query parameters accepted by every list endpoint. */
export const listQuerySchema = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  q: z.string().trim().min(1).optional(),
});

/** For lists ordered by code or name, where date filters do not apply. */
export const pageQuerySchema = listQuerySchema.omit({ from: true, to: true });

export function listResponseSchema<T extends z.ZodType>(item: T) {
  return z.object({ items: z.array(item), nextCursor: z.string().nullable() });
}

export const healthSchema = z.object({ status: z.literal('ok') });

/** For lists ordered by date, newest first. The cursor is the ID of the last record. */
export const datedQuerySchema = listQuerySchema.extend({ cursor: z.uuid().optional() });
