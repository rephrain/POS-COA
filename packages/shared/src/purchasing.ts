import { z } from 'zod';
import { nonNegativeDecimalString, positiveDecimalString } from './decimal.ts';
import { entryDateSchema, noteSchema, versionSchema } from './entries.ts';
import { documentItem, itemLines, stockDocumentSchema } from './inventory.ts';

/**
 * - `approved`: sent to the supplier, nothing received yet
 * - `partial`: some of it received
 * - `closed`: all of it received, or the rest will not come
 */
export const orderStatusSchema = z.enum(['draft', 'approved', 'partial', 'closed', 'cancelled']);
export type OrderStatus = z.infer<typeof orderStatusSchema>;

export const createPurchaseOrderSchema = z.object({
  supplierId: z.uuid(),
  note: noteSchema,
  lines: itemLines(
    z.object({
      itemId: z.uuid(),
      qty: positiveDecimalString,
      /** Per unit, without tax that can be claimed back. */
      price: nonNegativeDecimalString,
    }),
  ),
});
export const updatePurchaseOrderSchema = createPurchaseOrderSchema.extend(versionSchema.shape);
export const purchaseOrderSchema = z.object({
  id: z.uuid(),
  /** Given when approved. */
  number: z.string().nullable(),
  status: orderStatusSchema,
  docDate: z.string(),
  supplierId: z.uuid(),
  supplierName: z.string(),
  note: z.string().nullable(),
  version: z.number().int(),
  lines: z.array(
    documentItem.extend({
      qty: z.string(),
      price: z.string(),
      /** By posted receipts. */
      receivedQty: z.string(),
    }),
  ),
});
export type PurchaseOrder = z.infer<typeof purchaseOrderSchema>;

export const createGoodsReceiptSchema = z.object({
  /** Null for goods that were not ordered. */
  poId: z.uuid().nullable(),
  supplierId: z.uuid(),
  warehouseId: z.uuid(),
  note: noteSchema,
  lines: itemLines(
    z.object({
      itemId: z.uuid(),
      qty: positiveDecimalString,
      /** Per unit, without tax that can be claimed back. */
      cost: nonNegativeDecimalString,
    }),
  ),
});
export const updateGoodsReceiptSchema = createGoodsReceiptSchema.extend(versionSchema.shape);
export const goodsReceiptSchema = stockDocumentSchema.extend({
  poId: z.uuid().nullable(),
  poNumber: z.string().nullable(),
  supplierId: z.uuid(),
  supplierName: z.string(),
  warehouseId: z.uuid(),
  lines: z.array(documentItem.extend({ qty: z.string(), cost: z.string() })),
});
export type GoodsReceipt = z.infer<typeof goodsReceiptSchema>;

export const createSupplierBillSchema = z.object({
  supplierId: z.uuid(),
  /** The number on the supplier's own bill. */
  supplierRef: z.string().trim().max(100).transform((ref) => ref || null).nullable(),
  docDate: entryDateSchema,
  /** Null for the usual payment terms of the supplier. */
  dueDate: entryDateSchema.nullable(),
  /** Whether the tax can be claimed back. It never can while the company is not registered. */
  taxCreditable: z.boolean(),
  note: noteSchema,
  lines: z
    .array(
      z.object({
        receiptLineId: z.uuid(),
        qty: positiveDecimalString,
        /** Per unit, before tax, also when the tax code is meant for prices that contain it. */
        price: nonNegativeDecimalString,
        taxCodeId: z.uuid(),
      }),
    )
    .min(1, 'Add goods that were received')
    .max(1000, 'Use at most 1000 lines')
    .refine(
      (lines) => new Set(lines.map(({ receiptLineId }) => receiptLineId)).size === lines.length,
      'List each received item once',
    ),
});
export const updateSupplierBillSchema = createSupplierBillSchema.extend(versionSchema.shape);
export const supplierBillSchema = stockDocumentSchema.extend({
  supplierId: z.uuid(),
  supplierName: z.string(),
  supplierRef: z.string().nullable(),
  dueDate: z.string(),
  taxCreditable: z.boolean(),
  /** With tax. */
  total: z.string(),
  lines: z.array(
    documentItem.extend({
      receiptLineId: z.uuid(),
      receiptNumber: z.string().nullable(),
      qty: z.string(),
      price: z.string(),
      taxCodeId: z.uuid(),
      netAmount: z.string(),
      taxBase: z.string(),
      taxRate: z.string(),
      taxAmount: z.string(),
    }),
  ),
});
export type SupplierBill = z.infer<typeof supplierBillSchema>;

/** Received goods of a supplier that are not billed yet, or only in part. */
export const unbilledQuerySchema = z.object({ supplierId: z.uuid() });
export const unbilledSchema = z.object({
  items: z.array(
    documentItem.extend({
      receiptLineId: z.uuid(),
      receiptNumber: z.string(),
      receivedOn: z.string(),
      openQty: z.string(),
      cost: z.string(),
      /** That of the item. */
      taxCodeId: z.uuid(),
    }),
  ),
});
export type Unbilled = z.infer<typeof unbilledSchema>['items'][number];
