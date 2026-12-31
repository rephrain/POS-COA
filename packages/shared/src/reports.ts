import { z } from 'zod';
import { accountTypeSchema } from './accounting.ts';
import { datedQuerySchema } from './api.ts';

const accountName = { id: z.uuid(), code: z.string(), name: z.string() };
/** Accounts with their part of a total. Contra accounts, such as returns, are negative. */
const reportSectionSchema = z.object({
  accounts: z.array(z.object({ ...accountName, amount: z.string() })),
  total: z.string(),
});
export type ReportSection = z.infer<typeof reportSectionSchema>;

/** For reports of balances at the end of a day. */
export const balancesQuerySchema = z.object({ to: z.iso.date() });
const inOrder = ({ from, to }: { from: string; to: string }) => from <= to;
const ORDER = 'The first day cannot be after the last';
export const spanQuerySchema = z
  .object({ from: z.iso.date(), to: z.iso.date() })
  .refine(inOrder, ORDER);
export const ledgerQuerySchema = datedQuerySchema
  .omit({ q: true })
  .extend({ accountId: z.uuid(), from: z.iso.date(), to: z.iso.date() })
  .refine(inOrder, ORDER);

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
