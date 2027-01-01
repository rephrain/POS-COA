import { z } from 'zod';

/** A company as platform administrators see it: who runs it, and nothing of its business. */
export const platformTenantSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  owners: z.array(z.string()),
  createdAt: z.iso.datetime(),
  suspendedAt: z.iso.datetime().nullable(),
  /** When an owner last downloaded all data. */
  exportedAt: z.iso.datetime().nullable(),
  /** When its owners were first asked to download the data since it was suspended. */
  askedAt: z.iso.datetime().nullable(),
  /** From when it can be deleted. Null if it is not suspended, or its owners were not asked yet. */
  deletableFrom: z.iso.datetime().nullable(),
});
export type PlatformTenant = z.infer<typeof platformTenantSchema>;

const reason = z.string().trim().min(1).max(500);
export const platformReasonSchema = z.object({ reason });
/** The name is typed again, so the wrong company is not deleted by accident. */
export const deleteTenantSchema = z.object({ name: z.string(), reason });
