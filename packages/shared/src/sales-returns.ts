import { z } from 'zod';
import { positiveDecimalString } from './decimal.ts';
import { noteSchema, versionSchema } from './entries.ts';
import { documentItem, stockDocumentSchema } from './inventory.ts';

const fields = z.object({
  /** An open shift: where the goods come back, and whose drawer gives the cash. */
  shiftId: z.uuid(),
  /** Used first when the sale was paid in several ways. Null for the first of them. */
  refundMethodId: z.uuid().nullable().default(null),
  note: noteSchema.default(null),
  lines: z
    .array(
      z.object({
        saleLineId: z.uuid(),
        qty: positiveDecimalString,
        /** False for damaged goods. They are written off. */
        restock: z.boolean(),
      }),
    )
    .min(1, 'Enter how much comes back')
    .max(500)
    .refine(
      (lines) => new Set(lines.map(({ saleLineId }) => saleLineId)).size === lines.length,
      'List each line of the sale once',
    ),
});
export const createSalesReturnSchema = fields.extend({ saleId: z.uuid() });
export const updateSalesReturnSchema = fields.extend(versionSchema.shape);

export const salesReturnSchema = stockDocumentSchema.extend({
  saleId: z.uuid(),
  saleNumber: z.string(),
  customerName: z.string().nullable(),
  postedAt: z.string().nullable(),
  shiftId: z.uuid(),
  registerName: z.string(),
  /** A return can be approved and reversed only while its shift is open. */
  shiftOpen: z.boolean(),
  refundMethodId: z.uuid().nullable(),
  /** After discount and before tax. */
  subtotal: z.string(),
  tax: z.string(),
  /** Negative when cash rounding lowered the refund. */
  rounding: z.string(),
  /** What the customer gets back. Worked out again when the return is approved. */
  total: z.string(),
  lines: z.array(
    documentItem.extend({
      saleLineId: z.uuid(),
      qty: z.string(),
      restock: z.boolean(),
      netAmount: z.string(),
      taxAmount: z.string(),
    }),
  ),
  /** The part that lowers the unpaid invoice. The refunds are the rest. */
  appliedAmount: z.string(),
  refunds: z.array(z.object({ methodId: z.uuid(), methodName: z.string(), amount: z.string() })),
});
export type SalesReturn = z.infer<typeof salesReturnSchema>;

export const returnableSaleQuerySchema = z.object({ saleId: z.uuid() });
/** What can still come back of a sale. */
export const returnableSaleSchema = z.object({
  saleId: z.uuid(),
  saleNumber: z.string(),
  /** How the sale was paid, also later. */
  methods: z.array(z.object({ id: z.uuid(), name: z.string() })),
  items: z.array(
    documentItem.extend({
      saleLineId: z.uuid(),
      openQty: z.string(),
      price: z.string(),
      /** Whether it is kept in stock, so that it can come back damaged. */
      isStock: z.boolean(),
    }),
  ),
});
export type ReturnableSale = z.infer<typeof returnableSaleSchema>;
