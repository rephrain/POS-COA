import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  customType,
  date,
  integer,
  numeric,
  pgTable,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

// Platform tables have no RLS. Lint allows this import only in the identity and tenancy modules.

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });
// Passed straight to pg, because Drizzle's own array mapping does not encode Buffers.
const byteaArray = customType<{ data: Buffer[] }>({ dataType: () => 'bytea[]' });
const id = () => uuid().primaryKey().default(sql`uuidv7()`);
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const tenants = pgTable('tenants', {
  id: id(),
  createdAt: createdAt(),
  name: text().notNull(),
  slug: text().notNull(),
  timezone: text().notNull(),
  currency: text().notNull(),
  decimals: smallint().notNull(),
  cashRoundingStep: numeric('cash_rounding_step', { precision: 19, scale: 4 }).notNull().default('0'),
  status: text({ enum: ['active', 'suspended'] }).notNull().default('active'),
  goLiveDate: date('go_live_date'),
  version: integer().notNull().default(1),
  taxRegisteredFrom: date('tax_registered_from'),
  taxRegisteredUntil: date('tax_registered_until'),
  periodLockDays: integer('period_lock_days'),
  language: text({ enum: ['id', 'en'] }).notNull().default('id'),
  address: text(),
  phone: text(),
  taxNumber: text('tax_number'),
  /** Closes a receipt, such as the rules for returns. */
  receiptNote: text('receipt_note'),
  /** Set by a trigger when the status changes. */
  suspendedAt: timestamp('suspended_at', { withTimezone: true }),
  exportedAt: timestamp('exported_at', { withTimezone: true }),
});

export const platformLog = pgTable('platform_log', {
  id: id(),
  createdAt: createdAt(),
  userId: uuid('user_id').notNull(),
  action: text({ enum: ['suspend', 'resume', 'export', 'delete', 'grant_admin', 'revoke_admin'] }).notNull(),
  tenantId: uuid('tenant_id'),
  tenantName: text('tenant_name'),
  reason: text(),
});

/** Has the work that the app does by itself. See migration 0028. */
export const SYSTEM_USER_ID = '00000000-0000-7000-8000-000000000001';

export const users = pgTable('users', {
  id: id(),
  createdAt: createdAt(),
  email: text().notNull(),
  passwordHash: text('password_hash'),
  totpSecret: bytea('totp_secret'),
  totpEnabledAt: timestamp('totp_enabled_at', { withTimezone: true }),
  totpLastStep: bigint('totp_last_step', { mode: 'number' }),
  recoveryCodeHashes: byteaArray('recovery_code_hashes').notNull().default([]),
  isPlatformAdmin: boolean('is_platform_admin').notNull().default(false),
  status: text({ enum: ['invited', 'active', 'disabled'] }).notNull().default('active'),
});

export const memberships = pgTable('memberships', {
  id: id(),
  tenantId: uuid('tenant_id').notNull(),
  createdAt: createdAt(),
  createdBy: uuid('created_by').notNull(),
  userId: uuid('user_id').notNull(),
  role: text({ enum: ['owner', 'accountant', 'manager', 'cashier'] }).notNull(),
  active: boolean().notNull().default(true),
  version: integer().notNull().default(1),
});

export const sessions = pgTable('sessions', {
  id: id(),
  createdAt: createdAt(),
  userId: uuid('user_id').notNull(),
  tenantId: uuid('tenant_id'),
  tokenHash: bytea('token_hash').notNull(),
  totpVerifiedAt: timestamp('totp_verified_at', { withTimezone: true }),
  recoveredAt: timestamp('recovered_at', { withTimezone: true }),
  pendingTotpSecret: bytea('pending_totp_secret'),
  pendingRecoveryCodes: byteaArray('pending_recovery_codes'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
});

export const userTokens = pgTable('user_tokens', {
  id: id(),
  createdAt: createdAt(),
  userId: uuid('user_id').notNull(),
  purpose: text({ enum: ['password_reset', 'invitation', 'signup'] }).notNull(),
  tokenHash: bytea('token_hash').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  tenantId: uuid('tenant_id'),
  role: text({ enum: ['owner', 'accountant', 'manager', 'cashier'] }),
  createdBy: uuid('created_by'),
});
