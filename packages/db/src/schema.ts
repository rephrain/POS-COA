import type {
  AccountRole,
  AccountType,
  DocumentStatus,
  ItemKind,
  MoneyKind,
  OrderStatus,
  PaymentKind,
} from '@pos/shared';
import { sql } from 'drizzle-orm';
import { boolean, date, integer, jsonb, numeric, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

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

const masterData = {
  id: uuid().primaryKey().default(sql`uuidv7()`),
  tenantId: uuid('tenant_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: uuid('created_by').notNull(),
  active: boolean().notNull().default(true),
  version: integer().notNull().default(1),
  name: text().notNull(),
};

export const accounts = pgTable('accounts', {
  ...masterData,
  code: text().notNull(),
  type: text().$type<AccountType>().notNull(),
  parentId: uuid('parent_id'),
  isSystem: boolean('is_system').notNull().default(false),
  isControl: boolean('is_control').notNull().default(false),
});

export const accountRoles = pgTable('account_roles', {
  id: uuid().primaryKey().default(sql`uuidv7()`),
  tenantId: uuid('tenant_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: uuid('created_by').notNull(),
  role: text().$type<AccountRole>().notNull(),
  accountId: uuid('account_id').notNull(),
});

export const taxCodes = pgTable('tax_codes', {
  ...masterData,
  rate: numeric({ precision: 7, scale: 4 }).notNull(),
  inclusive: boolean().notNull(),
  baseNumerator: integer('base_numerator').notNull().default(1),
  baseDenominator: integer('base_denominator').notNull().default(1),
});

export const paymentMethods = pgTable('payment_methods', {
  ...masterData,
  kind: text().$type<PaymentKind>().notNull(),
  accountId: uuid('account_id').notNull(),
});

/** Units, categories and warehouses have only a name, so they share one type. */
const namedTable = (name: string) => pgTable(name, masterData);
export type NamedTable = ReturnType<typeof namedTable>;
export const units = namedTable('units');
export const categories = namedTable('categories');
export const warehouses = namedTable('warehouses');

export const registers = pgTable('registers', {
  ...masterData,
  warehouseId: uuid('warehouse_id').notNull(),
});

const partner = {
  ...masterData,
  code: text().notNull(),
  phone: text(),
  email: text(),
  taxNumber: text('tax_number'),
  paymentTermsDays: integer('payment_terms_days').notNull().default(0),
};
export const suppliers = pgTable('suppliers', partner);
export const customers = pgTable('customers', {
  ...partner,
  creditLimit: numeric('credit_limit', { precision: 19, scale: 4 }),
});

export const items = pgTable('items', {
  ...masterData,
  sku: text().notNull(),
  barcode: text(),
  kind: text().$type<ItemKind>().notNull(),
  unitId: uuid('unit_id'),
  categoryId: uuid('category_id'),
  price: numeric({ precision: 19, scale: 4 }).notNull(),
  taxCodeId: uuid('tax_code_id').notNull(),
  reorderPoint: numeric('reorder_point', { precision: 19, scale: 4 }),
  reorderQty: numeric('reorder_qty', { precision: 19, scale: 4 }),
  preferredSupplierId: uuid('preferred_supplier_id'),
});

export const periods = pgTable('periods', {
  id: uuid().primaryKey().default(sql`uuidv7()`),
  tenantId: uuid('tenant_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: uuid('created_by').notNull(),
  version: integer().notNull().default(1),
  startsOn: date('starts_on').notNull(),
  endsOn: date('ends_on').notNull(),
  status: text({ enum: ['open', 'closed'] }).notNull().default('open'),
  reopenedOn: date('reopened_on'),
});

export const alerts = pgTable('alerts', {
  id: uuid().primaryKey().default(sql`uuidv7()`),
  tenantId: uuid('tenant_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: uuid('created_by').notNull(),
  kind: text({ enum: ['mismatch', 'job_failed', 'reorder'] }).notNull(),
  subject: text().notNull(),
  message: text().notNull(),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
});

/** The columns every document has. */
const document = {
  id: uuid().primaryKey().default(sql`uuidv7()`),
  tenantId: uuid('tenant_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: uuid('created_by').notNull(),
  version: integer().notNull().default(1),
  number: text(),
  status: text().$type<DocumentStatus>().notNull().default('draft'),
  docDate: date('doc_date').notNull(),
  postedAt: timestamp('posted_at', { withTimezone: true }),
  reversesId: uuid('reverses_id'),
  reversedById: uuid('reversed_by_id'),
};

export const moneyEntries = pgTable('money_entries', {
  ...document,
  kind: text().$type<MoneyKind>().notNull(),
  fromAccountId: uuid('from_account_id'),
  toAccountId: uuid('to_account_id'),
  amount: numeric({ precision: 19, scale: 4 }).notNull(),
  supplierId: uuid('supplier_id'),
  saleId: uuid('sale_id'),
  taxSettlementId: uuid('tax_settlement_id'),
  note: text(),
});

/** The columns that most documents share. */
const stockDocument = { ...document, note: text() };
export type StockDocumentTable = ReturnType<typeof pgTable<string, typeof stockDocument>>;

export const stockCounts = pgTable('stock_counts', {
  ...stockDocument,
  warehouseId: uuid('warehouse_id').notNull(),
  isOpening: boolean('is_opening').notNull().default(false),
});
export const transfers = pgTable('transfers', {
  ...stockDocument,
  fromWarehouseId: uuid('from_warehouse_id').notNull(),
  toWarehouseId: uuid('to_warehouse_id').notNull(),
});

/** The columns every line of a document has. */
const documentLine = {
  id: uuid().primaryKey().default(sql`uuidv7()`),
  tenantId: uuid('tenant_id').notNull(),
  createdBy: uuid('created_by').notNull(),
  parentId: uuid('parent_id').notNull(),
  lineNo: integer('line_no').notNull(),
};
export const stockCountLines = pgTable('stock_count_lines', {
  ...documentLine,
  itemId: uuid('item_id').notNull(),
  expectedQty: numeric('expected_qty', { precision: 19, scale: 4 }).notNull(),
  countedQty: numeric('counted_qty', { precision: 19, scale: 4 }).notNull(),
  unitCost: numeric('unit_cost', { precision: 19, scale: 4 }),
});
export const transferLines = pgTable('transfer_lines', {
  ...documentLine,
  itemId: uuid('item_id').notNull(),
  qty: numeric({ precision: 19, scale: 4 }).notNull(),
});

export const purchaseOrders = pgTable('purchase_orders', {
  id: uuid().primaryKey().default(sql`uuidv7()`),
  tenantId: uuid('tenant_id').notNull(),
  createdBy: uuid('created_by').notNull(),
  version: integer().notNull().default(1),
  number: text(),
  status: text().$type<OrderStatus>().notNull().default('draft'),
  docDate: date('doc_date').notNull(),
  supplierId: uuid('supplier_id').notNull(),
  note: text(),
});
export const poLines = pgTable('po_lines', {
  ...documentLine,
  itemId: uuid('item_id').notNull(),
  qty: numeric({ precision: 19, scale: 4 }).notNull(),
  price: numeric({ precision: 19, scale: 4 }).notNull(),
});
export const goodsReceipts = pgTable('goods_receipts', {
  ...stockDocument,
  poId: uuid('po_id'),
  supplierId: uuid('supplier_id').notNull(),
  warehouseId: uuid('warehouse_id').notNull(),
});
export const receiptLines = pgTable('receipt_lines', {
  ...documentLine,
  poLineId: uuid('po_line_id'),
  itemId: uuid('item_id').notNull(),
  qty: numeric({ precision: 19, scale: 4 }).notNull(),
  cost: numeric({ precision: 19, scale: 4 }).notNull(),
});
export const supplierBills = pgTable('supplier_bills', {
  ...stockDocument,
  supplierId: uuid('supplier_id').notNull(),
  supplierRef: text('supplier_ref'),
  dueDate: date('due_date').notNull(),
  taxCreditable: boolean('tax_creditable').notNull(),
  methodId: uuid('method_id'),
  warehouseId: uuid('warehouse_id'),
  isOpening: boolean('is_opening').notNull().default(false),
  total: numeric({ precision: 19, scale: 4 }).notNull(),
});
export const billLines = pgTable('bill_lines', {
  ...documentLine,
  receiptLineId: uuid('receipt_line_id'),
  itemId: uuid('item_id').notNull(),
  accountId: uuid('account_id'),
  qty: numeric({ precision: 19, scale: 4 }).notNull(),
  price: numeric({ precision: 19, scale: 4 }).notNull(),
  taxCodeId: uuid('tax_code_id').notNull(),
  netAmount: numeric('net_amount', { precision: 19, scale: 4 }).notNull(),
  taxBase: numeric('tax_base', { precision: 19, scale: 4 }).notNull(),
  taxRate: numeric('tax_rate', { precision: 7, scale: 4 }).notNull(),
  taxAmount: numeric('tax_amount', { precision: 19, scale: 4 }).notNull(),
  receivedValue: numeric('received_value', { precision: 19, scale: 4 }),
});
export const supplierPayments = pgTable('supplier_payments', {
  ...stockDocument,
  supplierId: uuid('supplier_id').notNull(),
  methodId: uuid('method_id'),
  amount: numeric({ precision: 19, scale: 4 }).notNull(),
});
export const paymentAllocations = pgTable('payment_allocations', {
  ...documentLine,
  billId: uuid('bill_id').notNull(),
  amount: numeric({ precision: 19, scale: 4 }).notNull(),
});
export const purchaseReturns = pgTable('purchase_returns', {
  ...stockDocument,
  supplierId: uuid('supplier_id').notNull(),
  billId: uuid('bill_id'),
  total: numeric({ precision: 19, scale: 4 }).notNull(),
  appliedAmount: numeric('applied_amount', { precision: 19, scale: 4 }).notNull().default('0'),
});
export const purchaseReturnLines = pgTable('purchase_return_lines', {
  ...documentLine,
  receiptLineId: uuid('receipt_line_id').notNull(),
  itemId: uuid('item_id').notNull(),
  qty: numeric({ precision: 19, scale: 4 }).notNull(),
  creditPrice: numeric('credit_price', { precision: 19, scale: 4 }).notNull(),
  netAmount: numeric('net_amount', { precision: 19, scale: 4 }).notNull(),
  taxAmount: numeric('tax_amount', { precision: 19, scale: 4 }).notNull(),
});
export const cashShifts = pgTable('cash_shifts', {
  id: uuid().primaryKey().default(sql`uuidv7()`),
  tenantId: uuid('tenant_id').notNull(),
  createdBy: uuid('created_by').notNull(),
  version: integer().notNull().default(1),
  registerId: uuid('register_id').notNull(),
  userId: uuid('user_id').notNull(),
  methodId: uuid('method_id').notNull(),
  openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  openingCash: numeric('opening_cash', { precision: 19, scale: 4 }).notNull(),
  countedCash: numeric('counted_cash', { precision: 19, scale: 4 }),
  expectedCash: numeric('expected_cash', { precision: 19, scale: 4 }),
});
export const sales = pgTable('sales', {
  ...stockDocument,
  /** Null for an opening invoice. */
  registerId: uuid('register_id'),
  isOpening: boolean('is_opening').notNull().default(false),
  shiftId: uuid('shift_id'),
  customerId: uuid('customer_id'),
  dueDate: date('due_date'),
  subtotal: numeric({ precision: 19, scale: 4 }).notNull(),
  discount: numeric({ precision: 19, scale: 4 }).notNull(),
  tax: numeric({ precision: 19, scale: 4 }).notNull(),
  rounding: numeric({ precision: 19, scale: 4 }).notNull(),
  total: numeric({ precision: 19, scale: 4 }).notNull(),
});
export const saleLines = pgTable('sale_lines', {
  ...documentLine,
  itemId: uuid('item_id').notNull(),
  qty: numeric({ precision: 19, scale: 4 }).notNull(),
  price: numeric({ precision: 19, scale: 4 }).notNull(),
  discount: numeric({ precision: 19, scale: 4 }).notNull(),
  taxCodeId: uuid('tax_code_id').notNull(),
  netAmount: numeric('net_amount', { precision: 19, scale: 4 }).notNull(),
  taxBase: numeric('tax_base', { precision: 19, scale: 4 }).notNull(),
  taxRate: numeric('tax_rate', { precision: 7, scale: 4 }).notNull(),
  taxAmount: numeric('tax_amount', { precision: 19, scale: 4 }).notNull(),
  unitCost: numeric('unit_cost', { precision: 19, scale: 4 }),
});
export const salePayments = pgTable('sale_payments', {
  ...documentLine,
  methodId: uuid('method_id').notNull(),
  amount: numeric({ precision: 19, scale: 4 }).notNull(),
  reference: text(),
  settlementId: uuid('settlement_id'),
});
export const settlements = pgTable('settlements', {
  ...stockDocument,
  methodId: uuid('method_id').notNull(),
  bankAccountId: uuid('bank_account_id').notNull(),
  gross: numeric({ precision: 19, scale: 4 }).notNull(),
  fee: numeric({ precision: 19, scale: 4 }).notNull(),
  net: numeric({ precision: 19, scale: 4 }).notNull(),
});
export const salesReturns = pgTable('sales_returns', {
  ...stockDocument,
  saleId: uuid('sale_id').notNull(),
  shiftId: uuid('shift_id').notNull(),
  refundMethodId: uuid('refund_method_id'),
  appliedAmount: numeric('applied_amount', { precision: 19, scale: 4 }).notNull().default('0'),
  subtotal: numeric({ precision: 19, scale: 4 }).notNull(),
  tax: numeric({ precision: 19, scale: 4 }).notNull(),
  rounding: numeric({ precision: 19, scale: 4 }).notNull(),
  total: numeric({ precision: 19, scale: 4 }).notNull(),
});
export const customerReceipts = pgTable('customer_receipts', {
  ...stockDocument,
  customerId: uuid('customer_id').notNull(),
  methodId: uuid('method_id').notNull(),
  shiftId: uuid('shift_id'),
  amount: numeric({ precision: 19, scale: 4 }).notNull(),
});
export const receiptAllocations = pgTable('receipt_allocations', {
  ...documentLine,
  saleId: uuid('sale_id').notNull(),
  amount: numeric({ precision: 19, scale: 4 }).notNull(),
});
export const salesReturnLines = pgTable('sales_return_lines', {
  ...documentLine,
  saleLineId: uuid('sale_line_id').notNull(),
  qty: numeric({ precision: 19, scale: 4 }).notNull(),
  restock: boolean().notNull(),
  netAmount: numeric('net_amount', { precision: 19, scale: 4 }).notNull(),
  taxAmount: numeric('tax_amount', { precision: 19, scale: 4 }).notNull(),
  cost: numeric({ precision: 19, scale: 4 }),
});
export const salesReturnRefunds = pgTable('sales_return_refunds', {
  ...documentLine,
  methodId: uuid('method_id').notNull(),
  amount: numeric({ precision: 19, scale: 4 }).notNull(),
  settlementId: uuid('settlement_id'),
});
export const bankReconciliations = pgTable('bank_reconciliations', {
  id: uuid().primaryKey().default(sql`uuidv7()`),
  tenantId: uuid('tenant_id').notNull(),
  createdBy: uuid('created_by').notNull(),
  accountId: uuid('account_id').notNull(),
  statementDate: date('statement_date').notNull(),
  statementBalance: numeric('statement_balance', { precision: 19, scale: 4 }).notNull(),
  undoneAt: timestamp('undone_at', { withTimezone: true }),
});
export const reconciliationLines = pgTable('reconciliation_lines', {
  id: uuid().primaryKey().default(sql`uuidv7()`),
  tenantId: uuid('tenant_id').notNull(),
  createdBy: uuid('created_by').notNull(),
  parentId: uuid('parent_id').notNull(),
  journalLineId: uuid('journal_line_id').notNull(),
  undone: boolean().notNull().default(false),
});
export const taxSettlements = pgTable('tax_settlements', {
  ...stockDocument,
  fromDate: date('from_date').notNull(),
  toDate: date('to_date').notNull(),
  output: numeric({ precision: 19, scale: 4 }).notNull(),
  input: numeric({ precision: 19, scale: 4 }).notNull(),
  due: numeric({ precision: 19, scale: 4 }).notNull(),
  isOpening: boolean('is_opening').notNull().default(false),
});
export const yearCloses = pgTable('year_closes', {
  ...stockDocument,
  year: integer().notNull(),
  netProfit: numeric('net_profit', { precision: 19, scale: 4 }).notNull(),
  drawings: numeric({ precision: 19, scale: 4 }).notNull(),
});
