import { sql } from 'drizzle-orm';
import { jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

// The SQL migrations are the source of truth. These definitions only type the queries.
export const idempotencyKeys = pgTable('idempotency_keys', {
  id: uuid().primaryKey().default(sql`uuidv7()`),
  tenantId: uuid('tenant_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: uuid('created_by').notNull(),
  key: text().notNull(),
  requestHash: text('request_hash').notNull(),
  response: jsonb().$type<{ status: number; body: unknown }>(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

export const auditLog = pgTable('audit_log', {
  id: uuid().primaryKey().default(sql`uuidv7()`),
  tenantId: uuid('tenant_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  userId: uuid('user_id').notNull(),
  action: text().notNull(),
  entity: text().notNull(),
  entityId: uuid('entity_id').notNull(),
  before: jsonb().$type<Record<string, unknown>>(),
  after: jsonb().$type<Record<string, unknown>>(),
});
