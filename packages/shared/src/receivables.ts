import { z } from 'zod';
import { datedQuerySchema } from './api.ts';
import { positiveDecimalString } from './decimal.ts';
import { entryDateSchema, noteSchema, reverseSchema } from './entries.ts';
import { stockDocumentSchema } from './inventory.ts';

/** What a cashier may see of a customer: enough to pick the right one. */
export const customerChoiceSchema = z.object({ id: z.uuid(), code: z.string(), name: z.string() });
export type CustomerChoice = z.infer<typeof customerChoiceSchema>;
export const customerChoiceQuerySchema = z.object({ q: z.string().trim().min(1).max(100) });
export const customerChoicesSchema = z.object({ items: z.array(customerChoiceSchema) });

/** A sale that was at least partly on credit. */
export const invoiceSchema = z.object({
  id: z.uuid(),
  number: z.string(),
  /** For an invoice from before go-live, usually its old number. */
  note: z.string().nullish(),
  customerId: z.uuid(),
  customerName: z.string(),
  docDate: z.string(),
  dueDate: z.string(),
  /** Of the whole sale. */
  total: z.string(),
  /** Not paid, returned or written off yet. */
  openAmount: z.string(),
});
export type Invoice = z.infer<typeof invoiceSchema>;
export const invoiceQuerySchema = datedQuerySchema.extend({
  customerId: z.uuid().optional(),
  /** Leaves out invoices with nothing open. */
  open: z.literal('true').optional(),
});

export const createReceiptSchema = z.object({
  customerId: z.uuid(),
  /** Cash or bank. */
  methodId: z.uuid(),
  /** Whose drawer takes the cash. Null for a bank, or for cash that no open shift uses. */
  shiftId: z.uuid().nullable().default(null),
  docDate: entryDateSchema,
  note: noteSchema.default(null),
  /** What is paid of each invoice. Together this is the money received. */
  allocations: z
    .array(z.object({ saleId: z.uuid(), amount: positiveDecimalString }))
    .min(1, 'Enter what is paid')
    .max(500)
    .refine(
      (lines) => new Set(lines.map(({ saleId }) => saleId)).size === lines.length,
      'List each invoice once',
    ),
});
/** The shift is the one whose drawer gives cash back. */
export const reverseReceiptSchema = reverseSchema.extend({
  shiftId: z.uuid().nullable().default(null),
});
export const customerReceiptSchema = stockDocumentSchema.extend({
  customerId: z.uuid(),
  customerName: z.string(),
  methodId: z.uuid(),
  methodName: z.string(),
  shiftId: z.uuid().nullable(),
  amount: z.string(),
  allocations: z.array(
    z.object({ saleId: z.uuid(), saleNumber: z.string().nullable(), amount: z.string() }),
  ),
});
export type CustomerReceipt = z.infer<typeof customerReceiptSchema>;
