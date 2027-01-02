import { Decimal, LOCALES } from '@pos/shared';
import { showAmount } from './amounts.ts';
import { language, t } from './language.ts';

// The practice week of docs/pilot.md, where these events were entered in the app and checked by hand.
// Every figure on the public page comes from here. The entries follow the posting rules of the server.

export type Side = 'debit' | 'credit';
export interface EntryLine {
  account: string;
  side: Side;
  amount: string;
  /** The amount in the document that it comes from. */
  from?: string | undefined;
}
export interface WeekEvent {
  name: string;
  date: string;
  /** Empty for a shift, which has no number. */
  number: string;
  about: string;
  entry: EntryLine[];
}

export const CASH = t`Cash on Hand`;
export const BANK = t`Bank`;
const CLEARING = t`Payment Clearing`;
export const RECEIVABLE = t`Accounts Receivable`;
export const INVENTORY = t`Inventory`;
export const INPUT_TAX = t`Input Tax`;
export const PAYABLE = t`Accounts Payable`;
export const NOT_INVOICED = t`Goods Received Not Invoiced`;
export const OUTPUT_TAX = t`Output Tax`;
const DRAWINGS = t`Owner Drawings`;
export const REVENUE = t`Sales Revenue`;
export const RETURNS = t`Sales Returns`;
export const COST = t`Cost of Goods Sold`;
export const SHRINKAGE = t`Inventory Shrinkage`;
const EXPENSES = t`Operating Expenses`;
const FEES = t`Payment Fees`;
const DIFFERENCE = t`Cash Over/Short`;

/** The accounts that the week touches, in the order of the chart, with what they started with. */
export const ACCOUNTS: { name: string; side: Side; opening: string }[] = [
  { name: CASH, side: 'debit', opening: '2000000' },
  { name: BANK, side: 'debit', opening: '10000000' },
  { name: CLEARING, side: 'debit', opening: '0' },
  { name: RECEIVABLE, side: 'debit', opening: '300000' },
  { name: INVENTORY, side: 'debit', opening: '1500000' },
  { name: INPUT_TAX, side: 'debit', opening: '0' },
  { name: PAYABLE, side: 'credit', opening: '800000' },
  { name: NOT_INVOICED, side: 'credit', opening: '0' },
  { name: OUTPUT_TAX, side: 'credit', opening: '0' },
  { name: DRAWINGS, side: 'debit', opening: '0' },
  { name: REVENUE, side: 'credit', opening: '0' },
  { name: RETURNS, side: 'debit', opening: '0' },
  { name: COST, side: 'debit', opening: '0' },
  { name: SHRINKAGE, side: 'debit', opening: '0' },
  { name: EXPENSES, side: 'debit', opening: '0' },
  { name: FEES, side: 'debit', opening: '0' },
  { name: DIFFERENCE, side: 'debit', opening: '0' },
];

type Booked = [account: string, amount: string, from?: string];
const entry = (debits: Booked[], credits: Booked[]): EntryLine[] => [
  ...debits.map(([account, amount, from]) => ({ account, side: 'debit' as const, amount, from })),
  ...credits.map(([account, amount, from]) => ({ account, side: 'credit' as const, amount, from })),
];

const BY_CASH = t`Paid in cash`;
const BY_TRANSFER = t`By bank transfer`;
export const WEEK: [WeekEvent, ...WeekEvent[]] = [
  {
    name: t`Cash sale`, date: '2027-01-25', number: 'INV-2027-000002', about: t`10 Kopi and 20 Teh`,
    entry: entry(
      [[CASH, '555000', 'total'], [COST, '300000', 'cost']],
      [[REVENUE, '500000', 'total'], [OUTPUT_TAX, '55000', 'tax'], [INVENTORY, '300000', 'cost']],
    ),
  },
  {
    name: t`QR sale`, date: '2027-01-25', number: 'INV-2027-000003', about: t`5 Kopi, the provider pays out later`,
    entry: entry([[CLEARING, '166500'], [COST, '100000']], [[REVENUE, '150000'], [OUTPUT_TAX, '16500'], [INVENTORY, '100000']]),
  },
  {
    name: t`Goods receipt`, date: '2027-01-26', number: 'GR-2027-000001', about: t`35 Kopi from PT Jaya`,
    entry: entry([[INVENTORY, '770000']], [[NOT_INVOICED, '770000']]),
  },
  {
    name: t`Supplier bill`, date: '2027-01-26', number: 'BILL-2027-000002', about: t`From PT Jaya, for the 35 Kopi`,
    entry: entry([[NOT_INVOICED, '770000', 'goods'], [INPUT_TAX, '84700', 'tax']], [[PAYABLE, '854700', 'total']]),
  },
  {
    name: t`Sale on credit`, date: '2027-01-27', number: 'INV-2027-000004', about: t`10 Kopi for Bu Sari`,
    entry: entry([[RECEIVABLE, '333000'], [COST, '210000']], [[REVENUE, '300000'], [OUTPUT_TAX, '33000'], [INVENTORY, '210000']]),
  },
  {
    name: t`Sales return`, date: '2027-01-27', number: 'RET-2027-000001', about: t`1 Teh came back`,
    entry: entry([[RETURNS, '10000'], [OUTPUT_TAX, '1100'], [INVENTORY, '5000']], [[CASH, '11100'], [COST, '5000']]),
  },
  {
    name: t`Customer payment`, date: '2027-01-28', number: 'RCP-2027-000001', about: t`Bu Sari, by bank transfer`,
    entry: entry([[BANK, '300000', 'total']], [[RECEIVABLE, '300000', 'total']]),
  },
  {
    name: t`Supplier payment`, date: '2027-01-28', number: 'PAY-2027-000001', about: BY_TRANSFER,
    entry: entry([[PAYABLE, '800000']], [[BANK, '800000']]),
  },
  {
    name: t`QR payout`, date: '2027-01-28', number: 'STL-2027-000001', about: t`The provider keeps its fee`,
    entry: entry([[BANK, '165000'], [FEES, '1500']], [[CLEARING, '166500']]),
  },
  {
    name: t`Expense`, date: '2027-01-29', number: 'EXP-2027-000001', about: BY_CASH,
    entry: entry([[EXPENSES, '150000']], [[CASH, '150000']]),
  },
  {
    name: t`Cash to the bank`, date: '2027-01-29', number: 'TRF-2027-000001', about: t`The till had more than it needs`,
    entry: entry([[BANK, '500000']], [[CASH, '500000']]),
  },
  {
    name: t`Cash sale`, date: '2027-01-30', number: 'INV-2027-000005', about: t`30 Teh`,
    entry: entry([[CASH, '333000'], [COST, '150000']], [[REVENUE, '300000'], [OUTPUT_TAX, '33000'], [INVENTORY, '150000']]),
  },
  {
    name: t`Shift closed`, date: '2027-01-30', number: '', about: t`The count is 2,000 short`,
    entry: entry([[DIFFERENCE, '2000']], [[CASH, '2000']]),
  },
  {
    name: t`Stock count`, date: '2027-01-31', number: 'CNT-2027-000001', about: t`1 Kopi is missing`,
    entry: entry([[SHRINKAGE, '21000', 'cost']], [[INVENTORY, '21000', 'cost']]),
  },
  {
    name: t`Owner drawings`, date: '2027-01-31', number: 'DRW-2027-000001', about: BY_TRANSFER,
    entry: entry([[DRAWINGS, '200000']], [[BANK, '200000']]),
  },
];

/** What is on an account after the first `count` events of the week. */
export function balanceAfter(name: string, count: number): string {
  const account = ACCOUNTS.find((other) => other.name === name);
  let balance = new Decimal(account?.opening ?? 0);
  for (const { entry } of WEEK.slice(0, count)) {
    for (const line of entry) {
      if (line.account !== name) continue;
      balance = line.side === account?.side ? balance.plus(line.amount) : balance.minus(line.amount);
    }
  }
  return balance.toFixed();
}
export const totalOf = (lines: EntryLine[], side: Side): string =>
  Decimal.sum(0, ...lines.filter((line) => line.side === side).map(({ amount }) => amount)).toFixed();

/** An event as the person in the shop sees it. */
interface Story {
  event: WeekEvent;
  screen: string;
  who: string;
  lines: { name: string; detail: string; amount: string; id?: string }[];
  sums: { label: string; amount: string; id?: string; strong?: boolean }[];
  happened: { text: string; amount?: string; id?: string };
}
const eventOf = (number: string): WeekEvent => WEEK.find((event) => event.number === number) ?? WEEK[0];
export const STORIES: [Story, ...Story[]] = [
  {
    event: eventOf('INV-2027-000002'),
    screen: t`Sell`,
    who: BY_CASH,
    lines: [
      { name: 'Kopi', detail: `10 × ${showAmount('33300')}`, amount: '333000' },
      { name: 'Teh', detail: `20 × ${showAmount('11100')}`, amount: '222000' },
    ],
    sums: [
      { label: t`Tax in the total`, amount: '55000', id: 'tax' },
      { label: t`Total`, amount: '555000', id: 'total', strong: true },
    ],
    happened: { text: t`10 Kopi and 20 Teh leave the stock, at average cost`, amount: '300000', id: 'cost' },
  },
  {
    event: eventOf('BILL-2027-000002'),
    screen: t`Supplier bills`,
    who: 'PT Jaya, F-100',
    lines: [{ name: 'Kopi', detail: `35 × ${showAmount('22000')}`, amount: '770000', id: 'goods' }],
    sums: [
      { label: t`Tax that is claimed back`, amount: '84700', id: 'tax' },
      { label: t`Total`, amount: '854700', id: 'total', strong: true },
    ],
    happened: { text: t`The goods came in earlier, with goods receipt GR-2027-000001` },
  },
  {
    event: eventOf('RCP-2027-000001'),
    screen: t`Customer payments`,
    who: t`Bu Sari, by bank transfer`,
    lines: [{ name: 'INV-2027-000001', detail: t`Paid in full`, amount: '300000' }],
    sums: [{ label: t`Total`, amount: '300000', id: 'total', strong: true }],
    happened: { text: t`Stock stays as it is` },
  },
  {
    event: eventOf('CNT-2027-000001'),
    screen: t`Stock counts`,
    who: t`Main warehouse`,
    lines: [{ name: 'Kopi', detail: t`60 expected, 59 counted`, amount: '-1' }],
    sums: [],
    happened: { text: t`The stock follows the count, at average cost`, amount: '21000', id: 'cost' },
  },
];

const day = new Intl.DateTimeFormat(LOCALES[language], { day: 'numeric', month: 'short', timeZone: 'UTC' });
const weekday = new Intl.DateTimeFormat(LOCALES[language], { weekday: 'short', timeZone: 'UTC' });
export const showDay = (date: string) => day.format(new Date(date));
export const showWeekday = (date: string) => weekday.format(new Date(date));
