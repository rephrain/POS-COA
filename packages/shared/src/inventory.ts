import { z } from 'zod';
import { MAX_ROWS } from './imports.ts';
import { nonNegativeDecimalString, positiveDecimalString } from './decimal.ts';
import { documentStatusSchema, noteSchema, versionSchema } from './entries.ts';

/** One stock item over all warehouses, and how much each warehouse has. */
export const stockSchema = z.object({
  itemId: z.uuid(),
  sku: z.string(),
  name: z.string(),
  unit: z.string().nullable(),
  active: z.boolean(),
  quantity: z.string(),
  value: z.string(),
  /** Null when there is no stock. */
  averageCost: z.string().nullable(),
  warehouses: z.array(
    z.object({ id: z.uuid(), name: z.string(), quantity: z.string(), value: z.string() }),
  ),
});
export type Stock = z.infer<typeof stockSchema>;

/** A line of the stock card. The balances are those of its warehouse, just after the movement. */
export const stockMovementSchema = z.object({
  id: z.uuid(),
  date: z.string(),
  warehouse: z.string(),
  sourceType: z.string(),
  quantity: z.string(),
  value: z.string(),
  balanceQuantity: z.string(),
  balanceValue: z.string(),
});
export type StockMovement = z.infer<typeof stockMovementSchema>;

export const itemLines = <T extends z.ZodObject<{ itemId: z.ZodUUID }>>(line: T) =>
  z
    .array(line)
    .min(1, 'Add an item')
    .max(MAX_ROWS, `Use at most ${MAX_ROWS} items`)
    .refine(
      (lines) => new Set(lines.map(({ itemId }) => itemId)).size === lines.length,
      'List each item once',
    );

const countFields = z.object({
  warehouseId: z.uuid(),
  note: noteSchema,
  lines: itemLines(z.object({ itemId: z.uuid(), countedQty: nonNegativeDecimalString })),
});
export const createStockCountSchema = countFields;
export const updateStockCountSchema = countFields.extend(versionSchema.shape);

const transferFields = z.object({
  fromWarehouseId: z.uuid(),
  toWarehouseId: z.uuid(),
  note: noteSchema,
  lines: itemLines(z.object({ itemId: z.uuid(), qty: positiveDecimalString })),
});
const twoWarehouses = (transfer: { fromWarehouseId: string; toWarehouseId: string }) =>
  transfer.fromWarehouseId !== transfer.toWarehouseId;
const WAREHOUSES_MESSAGE = 'Choose two different warehouses';
export const createTransferSchema = transferFields.refine(twoWarehouses, WAREHOUSES_MESSAGE);
export const updateTransferSchema = transferFields
  .extend(versionSchema.shape)
  .refine(twoWarehouses, WAREHOUSES_MESSAGE);

export const stockDocumentSchema = z.object({
  id: z.uuid(),
  /** Given when posted. */
  number: z.string().nullable(),
  status: documentStatusSchema,
  docDate: z.string(),
  note: z.string().nullable(),
  /** A reversal has no lines. They are those of the document it reverses. */
  reversesId: z.uuid().nullable(),
  reversedById: z.uuid().nullable(),
  version: z.number().int(),
});
export const documentItem = z.object({ itemId: z.uuid(), sku: z.string(), name: z.string() });
export const stockCountSchema = stockDocumentSchema.extend({
  warehouseId: z.uuid(),
  /** The expected quantity is the stock when the line was counted. */
  lines: z.array(documentItem.extend({ expectedQty: z.string(), countedQty: z.string() })),
});
export type StockCount = z.infer<typeof stockCountSchema>;
export const transferSchema = stockDocumentSchema.extend({
  fromWarehouseId: z.uuid(),
  toWarehouseId: z.uuid(),
  lines: z.array(documentItem.extend({ qty: z.string() })),
});
export type Transfer = z.infer<typeof transferSchema>;

/** Stock on the day the company starts using the app. */
export const createOpeningStockSchema = z.object({
  warehouseId: z.uuid(),
  note: noteSchema,
  lines: itemLines(
    z.object({ itemId: z.uuid(), qty: positiveDecimalString, unitCost: nonNegativeDecimalString }),
  ),
});
export const updateOpeningStockSchema = createOpeningStockSchema.extend(versionSchema.shape);
export const openingStockSchema = stockDocumentSchema.extend({
  warehouseId: z.uuid(),
  lines: z.array(documentItem.extend({ qty: z.string(), unitCost: z.string() })),
});
export type OpeningStock = z.infer<typeof openingStockSchema>;
