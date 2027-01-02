import { z } from 'zod';
import { languageSchema } from './language.ts';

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

const tenantSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  role: roleSchema,
  /** Nothing can be changed in the company. */
  suspended: z.boolean().optional(),
});

/** What the signed-in user must do next, or `ready`. Companies are listed only after two-factor. */
export const sessionSchema = z.object({
  status: z.enum(['totp_setup_required', 'totp_required', 'tenant_required', 'ready']),
  email: z.string(),
  tenant: tenantSchema.nullable(),
  tenants: z.array(tenantSchema),
  /** May manage all companies, on the Platform screen. */
  platformAdmin: z.boolean().optional(),
});
export type SessionState = z.infer<typeof sessionSchema>;

export const emailSchema = loginSchema.shape.email;
export const newPasswordSchema = z.string().min(12, 'Use at least 12 characters').max(200);
const linkTokenSchema = z.string().min(1).max(200);

/** In what language to write, for emails to someone who may not be in a company yet. */
const linkRequest = z.object({ email: emailSchema, language: languageSchema.default('id') });
export const requestPasswordResetSchema = linkRequest;
export const resetPasswordSchema = z.object({ token: linkTokenSchema, password: newPasswordSchema });

export const inviteSchema = z.object({ email: emailSchema, role: roleSchema });
export const lookUpInvitationSchema = z.object({ token: linkTokenSchema });
export const invitationDetailsSchema = z.object({
  company: z.string(),
  email: z.string(),
  /** False when the person already has an account and only joins another company. */
  needsPassword: z.boolean(),
});
export const acceptInvitationSchema = z.object({
  token: linkTokenSchema,
  password: newPasswordSchema.optional(),
});

export const invitationSchema = z.object({
  id: z.uuid(),
  email: z.string(),
  role: roleSchema,
  expiresAt: z.iso.datetime(),
});
export const memberSchema = z.object({
  id: z.uuid(),
  email: z.string(),
  role: roleSchema,
  active: z.boolean(),
  version: z.number().int(),
});
export type Member = z.infer<typeof memberSchema>;

export const updateMemberSchema = z.object({
  role: roleSchema,
  active: z.boolean(),
  version: z.number().int(),
});

export const requestSignupSchema = linkRequest;
export const lookUpSignupSchema = z.object({ token: linkTokenSchema });
export const signupDetailsSchema = z.object({ email: z.string(), needsPassword: z.boolean() });

/** Time zone and currency are fixed once a company has records, so they are asked at signup. */
export const companySchema = z.object({
  name: z.string().trim().min(1).max(100),
  timezone: z.string().min(1).max(100),
  currency: z.string().regex(/^[A-Z]{3}$/),
  /** Decimals used in amounts, such as 0 for rupiah. */
  decimals: z.number().int().min(0).max(4),
  /** Of its emails, its receipts and the names it starts with. */
  language: languageSchema.default('id'),
});
export const completeSignupSchema = z.object({
  token: linkTokenSchema,
  password: newPasswordSchema.optional(),
  company: companySchema,
});
