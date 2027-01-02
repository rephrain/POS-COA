import { z } from 'zod';
import { accountTypeSchema } from './accounting.ts';
import { languageSchema } from './language.ts';

const accountName = { id: z.uuid(), code: z.string(), name: z.string() };
/** Accounts with their part of a total. Contra accounts, such as returns, are negative. */
const reportSectionSchema = z.object({
  accounts: z.array(z.object({ ...accountName, amount: z.string() })),
  total: z.string(),
});
export type ReportSection = z.infer<typeof reportSectionSchema>;

/** How a file is written: for Excel with Indonesian settings, or plain with commas and decimal points. */
export const downloadQuerySchema = z.object({ language: languageSchema.default('en') });
const formatField = { format: z.enum(['json', 'csv']).default('json'), ...downloadQuerySchema.shape };
/** For reports of balances at the end of a day. */
export const balancesQuerySchema = z.object({ to: z.iso.date(), ...formatField });
const span = z.object({ from: z.iso.date(), to: z.iso.date(), ...formatField });
const inOrder = ({ from, to }: { from: string; to: string }) => from <= to;
const ORDER = 'The first day cannot be after the last';
export const spanQuerySchema = span.refine(inOrder, ORDER);
/** For reports that list lines, the oldest first, in pages. The totals are of all pages. */
const pagedSpan = span.extend({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(200),
});
export const journalQuerySchema = pagedSpan.refine(inOrder, ORDER);
export const ledgerQuerySchema = pagedSpan.extend({ accountId: z.uuid() }).refine(inOrder, ORDER);
export const stockCardQuerySchema = pagedSpan.extend({ itemId: z.uuid() }).refine(inOrder, ORDER);

/** A report as a table, ready to show or to export. */
export const reportTableSchema = z.object({
  /** What it is about, such as the item of a stock card. */
  subject: z.string().nullable(),
  columns: z.array(z.object({ name: z.string(), type: z.enum(['text', 'date', 'number']) })),
  rows: z.array(
    z.object({
      kind: z.enum(['line', 'heading', 'total']),
      /** One for each column. */
      cells: z.array(z.string().nullable()),
      itemId: z.uuid().optional(),
    }),
  ),
  /** Totals of documents, next to what the ledger says. Any difference is a mistake in the app. */
  checks: z.array(z.object({ name: z.string(), report: z.string(), ledger: z.string() })),
  nextCursor: z.string().nullable(),
});
export type ReportTable = z.infer<typeof reportTableSchema>;

export const trialBalanceSchema = z.object({
  /** Each account is on the side of its balance. Those at zero are left out. */
  accounts: z.array(z.object({ ...accountName, debit: z.string(), credit: z.string() })),
  debit: z.string(),
  credit: z.string(),
});
export type TrialBalance = z.infer<typeof trialBalanceSchema>;

/** Leaves out the entries that close a year, so a closed year still shows its result. */
export const profitAndLossSchema = z.object({
  /** Revenue less returns and discounts. */
  netSales: reportSectionSchema,
  costOfSales: reportSectionSchema,
  grossProfit: z.string(),
  otherIncome: reportSectionSchema,
  expenses: reportSectionSchema,
  netProfit: z.string(),
});
export type ProfitAndLoss = z.infer<typeof profitAndLossSchema>;

export const balanceSheetSchema = z.object({
  assets: reportSectionSchema,
  liabilities: reportSectionSchema,
  equity: reportSectionSchema,
  /** Results that no closing entry moved into Retained Earnings yet. */
  earlierEarnings: z.string(),
  currentYearEarnings: z.string(),
  totalEquity: z.string(),
  totalLiabilitiesAndEquity: z.string(),
});
export type BalanceSheet = z.infer<typeof balanceSheetSchema>;

/**
 * One account, the oldest line first. Balances are positive on the normal side of the account:
 * debit for assets and expenses, credit for the others.
 */
export const ledgerSchema = z.object({
  account: z.object({ ...accountName, type: accountTypeSchema }),
  opening: z.string(),
  debit: z.string(),
  credit: z.string(),
  closing: z.string(),
  items: z.array(
    z.object({
      id: z.uuid(),
      date: z.string(),
      sourceType: z.string(),
      number: z.string().nullable(),
      memo: z.string().nullable(),
      debit: z.string(),
      credit: z.string(),
      balance: z.string(),
    }),
  ),
  nextCursor: z.string().nullable(),
});
export type Ledger = z.infer<typeof ledgerSchema>;
