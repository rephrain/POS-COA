import { z } from 'zod';
import { decimalString, nonNegativeDecimalString, positiveDecimalString } from './decimal.ts';

export const documentStatusSchema = z.enum(['draft', 'posted', 'reversed']);
export type DocumentStatus = z.infer<typeof documentStatusSchema>;

/** The accounting date of a record. */
export const entryDateSchema = z.iso.date().refine((date) => date >= '2000-01-01', 'Must be 2000 or later');
export const noteSchema = z.string().trim().max(500).transform((note) => note || null).nullable();

/** Posts or edits the version the user saw, not one that someone else changed since. */
export const versionSchema = z.object({ version: z.number().int() });
/** Without a date, a reversal is dated today, or like the original if that is later. */
export const reverseSchema = z.object({ date: entryDateSchema.optional() });

export const periodSchema = z.object({
  id: z.uuid(),
  startsOn: z.string(),
  endsOn: z.string(),
  status: z.enum(['open', 'closed']),
  version: z.number().int(),
});
export type Period = z.infer<typeof periodSchema>;
export const createPeriodSchema = z.object({
  month: z.string().regex(/^2\d{3}-(0[1-9]|1[0-2])$/, 'Must be a month such as 2027-01'),
});
export const updatePeriodSchema = periodSchema
  .pick({ status: true, version: true })
  .extend({ reason: z.string().trim().min(1).max(500).optional() })
  .refine(({ status, reason }) => status === 'closed' || reason, 'Give a reason to reopen');

export const moneyKindSchema = z.enum([
  'expense',
  'cash_transfer',
  'capital',
  'drawings',
  'opening_balance',
  'supplier_refund',
  'bad_debt',
  'tax_payment',
]);
export type MoneyKind = z.infer<typeof moneyKindSchema>;
/** The accounts a person chooses. The rest follow from the posting rules. */
export const MONEY_KIND_ACCOUNTS = {
  expense: { from: true, to: true },
  cash_transfer: { from: true, to: true },
  capital: { from: false, to: true },
  drawings: { from: true, to: false },
  opening_balance: { from: false, to: true },
  supplier_refund: { from: false, to: true },
  bad_debt: { from: false, to: false },
  tax_payment: { from: true, to: false },
} as const satisfies Record<MoneyKind, { from: boolean; to: boolean }>;

const moneyEntryFields = z.object({
  kind: moneyKindSchema,
  /** Ignored for an opening balance, which is dated at go-live. */
  docDate: entryDateSchema,
  amount: positiveDecimalString,
  fromAccountId: z.uuid().nullable(),
  /** For an expense, the expense account. */
  toAccountId: z.uuid().nullable(),
  /** Only for a refund: the supplier that pays back a credit. */
  supplierId: z.uuid().nullable().default(null),
  /** Only for a bad debt: the invoice that is written off. */
  saleId: z.uuid().nullable().default(null),
  /** Only for a tax payment: the settlement that is paid. */
  taxSettlementId: z.uuid().nullable().default(null),
  note: noteSchema,
});
function hasFittingAccounts(entry: z.infer<typeof moneyEntryFields>): boolean {
  const { from, to } = MONEY_KIND_ACCOUNTS[entry.kind];
  return (
    (entry.fromAccountId !== null) === from &&
    (entry.toAccountId !== null) === to &&
    (!to || entry.fromAccountId !== entry.toAccountId) &&
    (entry.supplierId !== null) === (entry.kind === 'supplier_refund') &&
    (entry.saleId !== null) === (entry.kind === 'bad_debt') &&
    (entry.taxSettlementId !== null) === (entry.kind === 'tax_payment')
  );
}
const ACCOUNTS_MESSAGE = 'Choose the accounts this kind needs, two different ones, a supplier only for a refund, an invoice only for a bad debt and a settlement only for a tax payment';
export const createMoneyEntrySchema = moneyEntryFields.refine(hasFittingAccounts, ACCOUNTS_MESSAGE);
export const updateMoneyEntrySchema = moneyEntryFields
  .extend(versionSchema.shape)
  .refine(hasFittingAccounts, ACCOUNTS_MESSAGE);

export const moneyEntrySchema = z.object({
  id: z.uuid(),
  /** Given when posted. */
  number: z.string().nullable(),
  status: documentStatusSchema,
  docDate: z.string(),
  kind: moneyKindSchema,
  amount: decimalString,
  fromAccountId: z.uuid().nullable(),
  toAccountId: z.uuid().nullable(),
  supplierId: z.uuid().nullable(),
  saleId: z.uuid().nullable(),
  /** Of the invoice that is written off. Only in the list. */
  saleNumber: z.string().nullish(),
  taxSettlementId: z.uuid().nullish(),
  /** Of the settlement that is paid. Only in the list. */
  taxSettlementNumber: z.string().nullish(),
  note: z.string().nullable(),
  reversesId: z.uuid().nullable(),
  reversedById: z.uuid().nullable(),
  version: z.number().int(),
});
export type MoneyEntry = z.infer<typeof moneyEntrySchema>;

const journalLineSchema = z.object({
  accountId: z.uuid(),
  debit: nonNegativeDecimalString,
  credit: nonNegativeDecimalString,
});
export const createJournalSchema = z.object({
  date: entryDateSchema,
  memo: noteSchema,
  lines: z
    .array(
      journalLineSchema.refine(
        ({ debit, credit }) => /[1-9]/.test(debit) !== /[1-9]/.test(credit),
        'Fill in either a debit or a credit',
      ),
    )
    .min(2)
    .max(200),
});
export const journalSchema = z.object({
  id: z.uuid(),
  /** Only manual journals have one. The number of a document is in the memo. */
  number: z.string().nullable(),
  date: z.string(),
  /** The event that posted it, such as `expense` or `manual_journal_reversal`. */
  sourceType: z.string(),
  memo: z.string().nullable(),
  reversed: z.boolean(),
  lines: z.array(journalLineSchema),
});
export type Journal = z.infer<typeof journalSchema>;
