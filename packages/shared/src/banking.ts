import { z } from 'zod';
import { datedQuerySchema } from './api.ts';
import { decimalString, nonNegativeDecimalString } from './decimal.ts';
import { entryDateSchema, noteSchema } from './entries.ts';
import { stockDocumentSchema } from './inventory.ts';

/** The most lines that are listed or saved at once. */
export const MAX_BANK_LINES = 2000;
const chosen = z
  .array(z.uuid())
  .min(1, 'Choose at least one')
  .max(MAX_BANK_LINES)
  .refine((ids) => new Set(ids).size === ids.length, 'Choose each only once');

/** A card, e-wallet or QR payment that has not arrived at the bank yet, or a refund of one. */
export const unsettledSchema = z.object({
  /** Of the payment or refund. A sale can have several. */
  id: z.uuid(),
  /** Of the sale, or of the return. */
  saleNumber: z.string(),
  docDate: z.string(),
  /** Negative for a refund, which lowers the payout. */
  amount: z.string(),
  reference: z.string().nullable(),
});
export type Unsettled = z.infer<typeof unsettledSchema>;
export const unsettledQuerySchema = z.object({ methodId: z.uuid() });
/** The oldest first. `hasMore` is true when there are more than fit in one payout. */
export const unsettledListSchema = z.object({
  items: z.array(unsettledSchema),
  hasMore: z.boolean(),
});

export const createSettlementSchema = z.object({
  methodId: z.uuid(),
  bankAccountId: z.uuid(),
  /** The day the money arrived. */
  date: entryDateSchema,
  /** What was kept from the payments. The rest arrived. */
  fee: nonNegativeDecimalString,
  /** Payments and refunds. */
  paymentIds: chosen,
  note: noteSchema.default(null),
});
export const settlementSchema = stockDocumentSchema.extend({
  methodId: z.uuid(),
  methodName: z.string(),
  bankAccountId: z.uuid(),
  gross: z.string(),
  fee: z.string(),
  net: z.string(),
});
export type Settlement = z.infer<typeof settlementSchema>;

/** An entry on a bank account. Positive for money that came in. */
export const bankLineSchema = z.object({
  /** Of the journal line. */
  id: z.uuid(),
  date: z.string(),
  sourceType: z.string(),
  number: z.string().nullable(),
  memo: z.string().nullable(),
  amount: z.string(),
});
export type BankLine = z.infer<typeof bankLineSchema>;
export const unreconciledQuerySchema = z.object({ accountId: z.uuid(), to: entryDateSchema });
export const unreconciledSchema = z.object({
  /** The sum of all entries that were on earlier statements. */
  reconciled: z.string(),
  /** The date of the last statement. */
  lastDate: z.string().nullable(),
  items: z.array(bankLineSchema),
  hasMore: z.boolean(),
});

export const createReconciliationSchema = z.object({
  accountId: z.uuid(),
  statementDate: entryDateSchema,
  statementBalance: decimalString,
  /** The journal lines that are on this statement, and on no earlier one. */
  lineIds: chosen,
});
export const reconciliationSchema = z.object({
  id: z.uuid(),
  accountId: z.uuid(),
  statementDate: z.string(),
  statementBalance: z.string(),
  undoneAt: z.iso.datetime().nullable(),
  lineCount: z.number().int(),
});
export type Reconciliation = z.infer<typeof reconciliationSchema>;
export const reconciliationQuerySchema = datedQuerySchema
  .omit({ q: true, from: true, to: true })
  .extend({ accountId: z.uuid().optional() });
