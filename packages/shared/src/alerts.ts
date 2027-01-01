import { z } from 'zod';
import { pageQuerySchema } from './api.ts';
import type { Permission } from './permissions.ts';

export const alertKindSchema = z.enum(['mismatch', 'job_failed', 'reorder']);
export type AlertKind = z.infer<typeof alertKindSchema>;

/** Who sees an alert and gets it by email. */
export const ALERT_ACCESS = {
  mismatch: 'view_reports',
  job_failed: 'view_reports',
  reorder: 'manage_operations',
} as const satisfies Record<AlertKind, Permission>;

export const alertSchema = z.object({
  id: z.uuid(),
  kind: alertKindSchema,
  message: z.string(),
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
});
export type Alert = z.infer<typeof alertSchema>;
export const alertsQuerySchema = pageQuerySchema.pick({ limit: true }).extend({
  cursor: z.uuid().optional(),
  state: z.enum(['open', 'resolved']).default('open'),
});
