import { Decimal, type BalanceSheet, type Ledger, type ProfitAndLoss, type ReportSection, type ReportTable, type TrialBalance } from '@pos/shared';

type Column = ReportTable['columns'][number];
export type Row = ReportTable['rows'][number];

/** Columns by name. The type is number unless given. */
export const columns = (names: Record<string, Column['type']>): Column[] =>
  Object.entries(names).map(([name, type]) => ({ name, type }));
export const line = (...cells: Row['cells']): Row => ({ kind: 'line', cells });
export const total = (...cells: Row['cells']): Row => ({ kind: 'total', cells });
export const heading = (...cells: Row['cells']): Row => ({ kind: 'heading', cells });
export const table = (
  names: Record<string, Column['type']>,
  rows: Row[],
  rest: Partial<Pick<ReportTable, 'subject' | 'checks' | 'nextCursor'>> = {},
): ReportTable => ({ subject: null, columns: columns(names), rows, checks: [], nextCursor: null, ...rest });

/** Adds up amounts exactly. */
export const add = (amounts: (string | Decimal)[]) => Decimal.sum(0, ...amounts).toFixed(4);
/** What posted a journal entry or moved stock, in words. */
export const eventName = (sourceType: string) => {
  const words = sourceType.replaceAll('_', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** A spreadsheet runs a cell that starts like this as a formula, so a quote makes it text. */
export const guard = (text: string) => (/^[=+\-@\t\r]/.test(text) ? `'${text}` : text);
export const quote = (cell: string) => (/[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell);

/** With commas and decimal points. The mark at the start tells Excel that it is UTF-8. */
export function toCsv({ columns: names, rows }: ReportTable): string {
  const lines = rows.map(({ cells }) =>
    cells.map((cell, index) => {
      if (!cell) return '';
      return names[index]?.type === 'number' ? new Decimal(cell).toFixed() : quote(guard(cell));
    }),
  );
  return `\uFEFF${[names.map(({ name }) => quote(name)), ...lines].map((cells) => `${cells.join(',')}\r\n`).join('')}`;
}

// --- The statements as tables

const ACCOUNT = { Code: 'text', Account: 'text' } as const;
const section = (title: string, { accounts, total: sum }: ReportSection, name: string): Row[] => [
  heading(null, title, null),
  ...accounts.map(({ code, name: account, amount }) => line(code, account, amount)),
  total(null, name, sum),
];

export const trialBalanceTable = ({ accounts, debit, credit }: TrialBalance) =>
  table({ ...ACCOUNT, Debit: 'number', Credit: 'number' }, [
    ...accounts.map((account) => line(account.code, account.name, account.debit, account.credit)),
    total(null, 'Total', debit, credit),
  ]);

export const profitAndLossTable = (result: ProfitAndLoss) =>
  table({ ...ACCOUNT, Amount: 'number' }, [
    ...section('Sales', result.netSales, 'Net sales'),
    ...section('Cost of sales', result.costOfSales, 'Total cost of sales'),
    total(null, 'Gross profit', result.grossProfit),
    ...section('Other income', result.otherIncome, 'Total other income'),
    ...section('Expenses', result.expenses, 'Total expenses'),
    total(null, 'Net profit', result.netProfit),
  ]);

export const balanceSheetTable = (sheet: BalanceSheet) =>
  table({ ...ACCOUNT, Amount: 'number' }, [
    ...section('Assets', sheet.assets, 'Total assets'),
    ...section('Liabilities', sheet.liabilities, 'Total liabilities'),
    heading(null, 'Equity', null),
    ...sheet.equity.accounts.map(({ code, name, amount }) => line(code, name, amount)),
    line(null, 'Earnings of earlier years, not closed yet', sheet.earlierEarnings),
    line(null, 'Earnings of this year', sheet.currentYearEarnings),
    total(null, 'Total equity', sheet.totalEquity),
    total(null, 'Total liabilities and equity', sheet.totalLiabilitiesAndEquity),
  ]);

export const ledgerTable = (ledger: Ledger, from: string) =>
  table(
    { Date: 'date', Event: 'text', Number: 'text', Memo: 'text', Debit: 'number', Credit: 'number', Balance: 'number' },
    [
      line(from, 'Opening balance', null, null, null, null, ledger.opening),
      ...ledger.items.map(({ date, sourceType, number, memo, debit, credit, balance }) =>
        line(date, eventName(sourceType), number, memo, debit, credit, balance),
      ),
      total(null, 'Total and closing balance', null, null, ledger.debit, ledger.credit, ledger.closing),
    ],
  );
