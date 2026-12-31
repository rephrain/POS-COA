import type { Transaction } from '@pos/db';
import {
  Decimal,
  type AccountRole,
  type AccountType,
  type BalanceSheet,
  type ProfitAndLoss,
  type ReportSection,
  type TrialBalance,
} from '@pos/shared';
import { sql, type SQL } from 'drizzle-orm';

// Financial reports read journal lines only, and never store what they add up.

interface Balance extends Record<string, unknown> {
  id: string;
  code: string;
  name: string;
  type: AccountType;
  /** Of the account, or of the nearest one above it with a role. */
  role: AccountRole | null;
  /** Debit less credit. */
  amount: string;
  /** The part of it from the given day on. */
  recent: string;
}

/** A recursive CTE: the role of each account, or of the nearest one above it with a role. */
export const ROLES = sql`roles (id, role) AS (
  SELECT account_id, role FROM account_roles
  UNION ALL
  SELECT a.id, roles.role FROM accounts a JOIN roles ON a.parent_id = roles.id
  WHERE NOT EXISTS (SELECT FROM account_roles r WHERE r.account_id = a.id)
)`;

/** Balances of the lines that match, by account code, without accounts that had none. */
async function loadBalances(tx: Transaction, where: SQL, recentFrom: string): Promise<Balance[]> {
  const { rows } = await tx.execute<Balance>(sql`
    WITH RECURSIVE ${ROLES}, sums AS (
      SELECT l.account_id, sum(l.debit - l.credit) AS amount,
        coalesce(sum(l.debit - l.credit) FILTER (WHERE e.entry_date >= ${recentFrom}), 0) AS recent
      FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
      WHERE ${where}
      GROUP BY l.account_id
    )
    SELECT a.id, a.code, a.name, a.type, roles.role, s.amount::text, s.recent::text
    FROM sums s JOIN accounts a ON a.id = s.account_id LEFT JOIN roles ON roles.id = a.id
    ORDER BY a.code`);
  return rows;
}

const add = (amounts: (Decimal | string)[]) => Decimal.sum(0, ...amounts);
const money = (amount: Decimal) => amount.toFixed(4);

/** What is normally a credit is shown as positive with the sign -1. */
function toSection(balances: Balance[], sign: 1 | -1): ReportSection {
  const accounts = balances
    .map(({ id, code, name, amount }) => ({ id, code, name, amount: new Decimal(amount).times(sign) }))
    .filter(({ amount }) => !amount.isZero());
  return {
    accounts: accounts.map((account) => ({ ...account, amount: money(account.amount) })),
    total: money(add(accounts.map(({ amount }) => amount))),
  };
}

export async function trialBalance(tx: Transaction, to: string): Promise<TrialBalance> {
  const balances = await loadBalances(tx, sql`e.entry_date <= ${to}`, to);
  const accounts = balances
    .filter(({ amount }) => !new Decimal(amount).isZero())
    .map(({ id, code, name, amount }) => ({
      id,
      code,
      name,
      debit: money(Decimal.max(amount, 0)),
      credit: money(Decimal.max(new Decimal(amount).negated(), 0)),
    }));
  return {
    accounts,
    debit: money(add(accounts.map(({ debit }) => debit))),
    credit: money(add(accounts.map(({ credit }) => credit))),
  };
}

const SALES: (AccountRole | null)[] = ['SALES', 'SALES_RETURN', 'SALES_DISCOUNT'];
const COST: (AccountRole | null)[] = ['COGS', 'PPV', 'SHRINKAGE'];

export async function profitAndLoss(tx: Transaction, from: string, to: string): Promise<ProfitAndLoss> {
  const balances = await loadBalances(
    tx,
    sql`e.entry_date BETWEEN ${from} AND ${to} AND NOT e.is_closing`,
    from,
  );
  const revenue = balances.filter(({ type }) => type === 'revenue');
  const expense = balances.filter(({ type }) => type === 'expense');
  const netSales = toSection(revenue.filter(({ role }) => SALES.includes(role)), -1);
  const otherIncome = toSection(revenue.filter(({ role }) => !SALES.includes(role)), -1);
  const costOfSales = toSection(expense.filter(({ role }) => COST.includes(role)), 1);
  const expenses = toSection(expense.filter(({ role }) => !COST.includes(role)), 1);
  const grossProfit = new Decimal(netSales.total).minus(costOfSales.total);
  return {
    netSales,
    costOfSales,
    grossProfit: money(grossProfit),
    otherIncome,
    expenses,
    netProfit: money(grossProfit.plus(otherIncome.total).minus(expenses.total)),
  };
}

/** The year is the calendar year. Closing entries count here, as they move results into equity. */
export async function balanceSheet(tx: Transaction, to: string): Promise<BalanceSheet> {
  const balances = await loadBalances(tx, sql`e.entry_date <= ${to}`, `${to.slice(0, 4)}-01-01`);
  const ofType = (type: AccountType) => balances.filter((balance) => balance.type === type);
  const results = [...ofType('revenue'), ...ofType('expense')];
  const earnings = add(results.map(({ amount }) => amount)).negated();
  const currentYear = add(results.map(({ recent }) => recent)).negated();
  const [assets, liabilities, equity] = [
    toSection(ofType('asset'), 1),
    toSection(ofType('liability'), -1),
    toSection(ofType('equity'), -1),
  ];
  const totalEquity = earnings.plus(equity.total);
  return {
    assets,
    liabilities,
    equity,
    earlierEarnings: money(earnings.minus(currentYear)),
    currentYearEarnings: money(currentYear),
    totalEquity: money(totalEquity),
    totalLiabilitiesAndEquity: money(totalEquity.plus(liabilities.total)),
  };
}
