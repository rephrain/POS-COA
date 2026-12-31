import { z } from 'zod';
import { itemKindSchema } from './catalog.ts';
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
  /** How it was paid at once. Null for a bill that is paid later. */
  methodId: z.uuid().nullable().default(null),
  /** Where stock items paid at once arrive. */
  warehouseId: z.uuid().nullable().default(null),
  note: noteSchema,
  lines: z
    .array(
      z.object({
        /** Goods that were received before, on a bill that is paid later. */
        receiptLineId: z.uuid().nullable().default(null),
        /** Anything else: a service, or a stock item that is paid at once. */
        itemId: z.uuid().nullable().default(null),
        /** The expense account of a service. Null for Operating Expenses. */
        accountId: z.uuid().nullable().default(null),
        qty: positiveDecimalString,
        /** Per unit, before tax, also when the tax code is meant for prices that contain it. */
        price: nonNegativeDecimalString,
        taxCodeId: z.uuid(),
      }),
    )
    .min(1, 'Add what was bought')
    .max(1000, 'Use at most 1000 lines')
    .refine(
      (lines) => lines.every((line) => (line.receiptLineId === null) !== (line.itemId === null)),
      'Each line has either received goods or an item',
    )
    .refine((lines) => {
      const received = lines.flatMap(({ receiptLineId }) => receiptLineId ?? []);
      return new Set(received).size === received.length;
    }, 'List each received item once'),
});
export const updateSupplierBillSchema = createSupplierBillSchema.extend(versionSchema.shape);
export const supplierBillSchema = stockDocumentSchema.extend({
  supplierId: z.uuid(),
  supplierName: z.string(),
  supplierRef: z.string().nullable(),
  dueDate: z.string(),
  taxCreditable: z.boolean(),
  methodId: z.uuid().nullable(),
  warehouseId: z.uuid().nullable(),
  /** With tax. */
  total: z.string(),
  /** Not yet paid or credited. */
  openAmount: z.string(),
  lines: z.array(
    documentItem.extend({
      kind: itemKindSchema,
      receiptLineId: z.uuid().nullable(),
      receiptNumber: z.string().nullable(),
      accountId: z.uuid().nullable(),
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

// --- Payments

export const createSupplierPaymentSchema = z.object({
  supplierId: z.uuid(),
  docDate: entryDateSchema,
  /** Null when no money is paid, because supplier credit covers everything. */
  methodId: z.uuid().nullable(),
  /** The money paid. If the bills add up to more, supplier credit pays the rest. */
  amount: nonNegativeDecimalString,
  note: noteSchema,
  allocations: z
    .array(z.object({ billId: z.uuid(), amount: positiveDecimalString }))
    .min(1, 'Choose a bill to pay')
    .max(1000, 'Pay at most 1000 bills at once')
    .refine(
      (lines) => new Set(lines.map(({ billId }) => billId)).size === lines.length,
      'List each bill once',
    ),
});
export const updateSupplierPaymentSchema = createSupplierPaymentSchema.extend(versionSchema.shape);
export const supplierPaymentSchema = stockDocumentSchema.extend({
  supplierId: z.uuid(),
  supplierName: z.string(),
  methodId: z.uuid().nullable(),
  amount: z.string(),
  allocations: z.array(
    z.object({
      billId: z.uuid(),
      billNumber: z.string().nullable(),
      supplierRef: z.string().nullable(),
      amount: z.string(),
    }),
  ),
});
export type SupplierPayment = z.infer<typeof supplierPaymentSchema>;

/** What a supplier is still owed, bill by bill, and what the supplier owes back. */
export const payableSchema = z.object({
  /** From returns of goods that were paid already. */
  credit: z.string(),
  bills: z.array(
    z.object({
      id: z.uuid(),
      number: z.string(),
      supplierRef: z.string().nullable(),
      docDate: z.string(),
      dueDate: z.string(),
      total: z.string(),
      openAmount: z.string(),
    }),
  ),
});
export type Payable = z.infer<typeof payableSchema>;

// --- Returns

export const createPurchaseReturnSchema = z.object({
  supplierId: z.uuid(),
  /** Null for goods that are not billed yet. */
  billId: z.uuid().nullable(),
  note: noteSchema,
  lines: z
    .array(
      z.object({
        receiptLineId: z.uuid(),
        qty: positiveDecimalString,
        /** Per unit, before tax. Null for the price on the bill, or the cost of unbilled goods. */
        creditPrice: nonNegativeDecimalString.nullable(),
      }),
    )
    .min(1, 'Enter how much goes back')
    .max(1000, 'Use at most 1000 lines')
    .refine(
      (lines) => new Set(lines.map(({ receiptLineId }) => receiptLineId)).size === lines.length,
      'List each received item once',
    ),
});
export const updatePurchaseReturnSchema = createPurchaseReturnSchema.extend(versionSchema.shape);
export const purchaseReturnSchema = stockDocumentSchema.extend({
  supplierId: z.uuid(),
  supplierName: z.string(),
  billId: z.uuid().nullable(),
  billNumber: z.string().nullable(),
  /** What the supplier credits, with tax. */
  total: z.string(),
  lines: z.array(
    documentItem.extend({
      receiptLineId: z.uuid(),
      receiptNumber: z.string().nullable(),
      qty: z.string(),
      creditPrice: z.string(),
      netAmount: z.string(),
      taxAmount: z.string(),
    }),
  ),
});
export type PurchaseReturn = z.infer<typeof purchaseReturnSchema>;

/** The goods of a bill that can still go back. For unbilled goods, see `unbilledSchema`. */
export const returnableQuerySchema = z.object({ billId: z.uuid() });
export const returnableSchema = z.object({
  supplierId: z.uuid(),
  supplierName: z.string(),
  billNumber: z.string(),
  items: z.array(
    documentItem.extend({
      receiptLineId: z.uuid(),
      receiptNumber: z.string(),
      openQty: z.string(),
      price: z.string(),
    }),
  ),
});
export type Returnable = z.infer<typeof returnableSchema>;
