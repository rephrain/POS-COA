import { z } from 'zod';
import { decimalString, nonNegativeDecimalString, positiveDecimalString } from './decimal.ts';
import { entryDateSchema, noteSchema } from './entries.ts';
import { stockDocumentSchema } from './inventory.ts';

// --- Tax settlements

/** What can be settled up to a day: everything on the books since the settlement before. */
export const nextSettlementSchema = z.object({
  from: z.string(),
  to: z.string(),
  output: z.string(),
  /** The most that can be claimed. */
  input: z.string(),
});
export type NextSettlement = z.infer<typeof nextSettlementSchema>;
export const nextSettlementQuerySchema = z.object({ to: entryDateSchema });
export const createTaxSettlementSchema = z.object({
  to: entryDateSchema,
  /** As the user saw it. Refused when it changed since. */
  output: decimalString,
  /** What the tax return claims. */
  input: decimalString,
  note: noteSchema.default(null),
});
export const taxSettlementSchema = stockDocumentSchema.extend({
  fromDate: z.string(),
  toDate: z.string(),
  output: z.string(),
  input: z.string(),
  due: z.string(),
  paid: z.string(),
  isOpening: z.boolean(),
});
export type TaxSettlement = z.infer<typeof taxSettlementSchema>;

// --- Year-end

export const createYearCloseSchema = z.object({ year: z.number().int().min(2000).max(9998) });
export const reverseYearCloseSchema = z.object({ reason: z.string().trim().min(1).max(400) });
export const yearCloseSchema = stockDocumentSchema.extend({
  year: z.number().int(),
  netProfit: z.string(),
  drawings: z.string(),
});
export type YearClose = z.infer<typeof yearCloseSchema>;

// --- What was open at go-live

export const createOpeningInvoiceSchema = z.object({
  customerId: z.uuid(),
  /** What the customer still owes, with tax. */
  amount: positiveDecimalString,
  /** Can be before go-live. */
  dueDate: entryDateSchema,
  /** Such as the number of the old invoice. */
  note: noteSchema.default(null),
});
export const createOpeningBillSchema = z.object({
  supplierId: z.uuid(),
  supplierRef: noteSchema.default(null),
  amount: positiveDecimalString,
  dueDate: entryDateSchema,
  note: noteSchema.default(null),
});
export const createOpeningTaxSchema = z
  .object({
    /** On sales, and not settled yet. */
    output: nonNegativeDecimalString,
    /** On purchases, and not claimed yet. */
    input: nonNegativeDecimalString,
    /** Settled already, and not paid yet. */
    due: nonNegativeDecimalString,
    note: noteSchema.default(null),
  })
  .refine(({ output, input, due }) => /[1-9]/.test(output + input + due), 'Enter at least one amount');
/** An invoice or a bill. */
export const openingDebtSchema = stockDocumentSchema.extend({
  partnerId: z.uuid(),
  partnerName: z.string(),
  supplierRef: z.string().nullable(),
  dueDate: z.string(),
  total: z.string(),
});
export type OpeningDebt = z.infer<typeof openingDebtSchema>;
