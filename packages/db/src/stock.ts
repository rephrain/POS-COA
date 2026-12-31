import { sql } from 'drizzle-orm';
import { date, numeric, pgTable, text, uuid } from 'drizzle-orm/pg-core';

// Lint allows this import only in the inventory module, the one place that writes stock.
// Columns that only the database fills are left out.

export const stockMovements = pgTable('stock_movements', {
  id: uuid().primaryKey().default(sql`uuidv7()`),
  tenantId: uuid('tenant_id').notNull(),
  createdBy: uuid('created_by').notNull(),
  movementDate: date('movement_date').notNull(),
  itemId: uuid('item_id').notNull(),
  warehouseId: uuid('warehouse_id').notNull(),
  qty: numeric({ precision: 19, scale: 4 }).notNull(),
  value: numeric({ precision: 19, scale: 4 }).notNull(),
  sourceType: text('source_type').notNull(),
  sourceLineId: uuid('source_line_id').notNull(),
});

export const stockBalances = pgTable('stock_balances', {
  id: uuid().primaryKey().default(sql`uuidv7()`),
  tenantId: uuid('tenant_id').notNull(),
  createdBy: uuid('created_by').notNull(),
  itemId: uuid('item_id').notNull(),
  warehouseId: uuid('warehouse_id').notNull(),
  quantity: numeric({ precision: 19, scale: 4 }).notNull().default('0'),
  totalValue: numeric('total_value', { precision: 19, scale: 4 }).notNull().default('0'),
});
