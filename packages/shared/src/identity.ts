import { z } from 'zod';

export const roleSchema = z.enum(['owner', 'accountant', 'manager', 'cashier']);

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  // Capped because hashing cost grows with length.
  password: z.string().min(1).max(200),
});

export const totpCodeSchema = z.object({
  code: z
    .string()
    .transform((value) => value.replaceAll(' ', ''))
    .pipe(z.string().regex(/^\d{6}$/, 'Enter the 6 digits')),
});

export const recoverySchema = z.object({ code: z.string().trim().min(1).max(50) });

export const totpSetupSchema = z.object({
  secret: z.string(),
  uri: z.string(),
  recoveryCodes: z.array(z.string()),
});

export const chooseTenantSchema = z.object({ tenantId: z.uuid() });

const tenantSchema = z.object({ id: z.uuid(), name: z.string(), role: roleSchema });

/** What the signed-in user must do next, or `ready`. Companies are listed only after two-factor. */
export const sessionSchema = z.object({
  status: z.enum(['totp_setup_required', 'totp_required', 'tenant_required', 'ready']),
  email: z.string(),
  tenant: tenantSchema.nullable(),
  tenants: z.array(tenantSchema),
});
export type SessionState = z.infer<typeof sessionSchema>;
