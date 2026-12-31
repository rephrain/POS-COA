import { sql } from 'drizzle-orm';
import { boolean, date, integer, numeric, pgTable, text, uuid } from 'drizzle-orm/pg-core';

// Lint allows this import only in the posting engine, the one place that writes journals.
// Columns that only the database fills are left out.

export const journalEntries = pgTable('journal_entries', {
  id: uuid().primaryKey().default(sql`uuidv7()`),
  tenantId: uuid('tenant_id').notNull(),
  createdBy: uuid('created_by').notNull(),
  entryDate: date('entry_date').notNull(),
  periodId: uuid('period_id').notNull(),
  sourceType: text('source_type').notNull(),
  sourceId: uuid('source_id').notNull(),
  ruleVersion: integer('rule_version').notNull(),
  isClosing: boolean('is_closing').notNull().default(false),
  memo: text(),
  number: text(),
});

export const journalLines = pgTable('journal_lines', {
  id: uuid().primaryKey().default(sql`uuidv7()`),
  tenantId: uuid('tenant_id').notNull(),
  createdBy: uuid('created_by').notNull(),
  entryId: uuid('entry_id').notNull(),
  lineNo: integer('line_no').notNull(),
  accountId: uuid('account_id').notNull(),
  debit: numeric({ precision: 19, scale: 4 }).notNull(),
  credit: numeric({ precision: 19, scale: 4 }).notNull(),
  customerId: uuid('customer_id'),
  supplierId: uuid('supplier_id'),
});
