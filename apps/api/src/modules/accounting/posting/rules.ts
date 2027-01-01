import { Decimal, type AccountRole, type Amount } from '@pos/shared';

/**
 * The posting table of docs/architecture.md, section 6, as code. Each rule turns one business
 * event into journal lines and does nothing else. Raise the version when a rule changes.
 */
export const RULE_VERSION = 3;

/** An account found by its role, or a chosen account limited to what the rule allows. */
export type Target =
  | AccountRole
  | {
      accountId: string;
      allowed: readonly AccountRole[] | 'operating_expense' | 'non_control' | 'result';
    };

export interface Line {
  target: Target;
  debit: Decimal;
  credit: Decimal;
}

/** Money moving through a chosen account, such as the one of a payment method. */
interface Money {
  accountId: string;
  amount: Amount;
}
/** Without an account, the amount goes to Operating Expenses. */
interface Expense {
  accountId?: string;
  amount: Amount;
}

/**
 * Amounts are zero or more, except those marked as signed. On purchases, `tax` is only the tax
 * that can be credited. Any other tax is part of the cost of the goods or the expense.
 */
export interface PostingEvents {
  sale: {
    payments: Money[];
    /** The unpaid part. */
    receivable: Amount;
    /** Before tax and discount. */
    revenue: Amount;
    discount: Amount;
    tax: Amount;
    /** Signed: what the customer pays minus the exact total. */
    rounding: Amount;
    cost: Amount;
  };
  sales_return: {
    refunds: Money[];
    /** The part that reduces an unpaid invoice. */
    receivable: Amount;
    /** Before tax, after discount. */
    returned: Amount;
    tax: Amount;
    /** Signed: what is refunded minus the exact total. */
    rounding: Amount;
    /** At the original cost. */
    restocked: Amount;
    /** The part of the restocked goods that is damaged, at its value in stock. */
    damaged: Amount;
  };
  customer_receipt: Money;
  settlement: { clearingAccountId: string; bankAccountId: string; gross: Amount; fee: Amount };
  bad_debt: { amount: Amount };
  goods_receipt: { cost: Amount };
  supplier_bill: {
    /** The receipt cost of the goods billed. */
    received: Amount;
    /** Signed: billed minus received, for units still on hand. */
    onHandDifference: Amount;
    /** Signed: billed minus received, for units already gone. */
    goneDifference: Amount;
    expenses: Expense[];
    tax: Amount;
    total: Amount;
  };
  direct_purchase: { payments: Money[]; stock: Amount; expenses: Expense[]; tax: Amount };
  supplier_payment: Money;
  purchase_return: {
    billed: boolean;
    /** What the supplier credits, before tax. For unbilled goods, their receipt cost. */
    credit: Amount;
    tax: Amount;
    /** At the current average cost. */
    cost: Amount;
  };
  supplier_refund: Money;
  stock_count: { loss: Amount; gain: Amount };
  opening_balance: {
    stock: Amount;
    money: Money[];
    /** Input tax not yet credited, including any carried forward. */
    inputTax: Amount;
    /** Output tax of a period not yet settled. */
    outputTax: Amount;
    /** Net tax of settled periods, not yet paid. */
    taxDue: Amount;
  };
  /** Goods received but not billed. Their value is part of the opening stock. */
  opening_receipt: { amount: Amount };
  opening_invoice: { amount: Amount };
  opening_bill: { amount: Amount };
  cash_transfer: { fromAccountId: string; toAccountId: string; amount: Amount };
  capital: Money;
  drawings: Money;
  /**
   * At the end of a tax period. The input tax is only what is claimed in that return. Signed: below
   * zero when more came back than was sold or bought.
   */
  tax_settlement: { output: Amount; input: Amount };
  tax_payment: { bankAccountId: string; amount: Amount };
  expense: Money & { expenseAccountId?: string };
  /** Signed: counted minus expected cash. */
  shift_difference: { accountId: string; difference: Amount };
  /** Moves the result and the drawings of a year into Retained Earnings. Signed: debit less credit. */
  year_end: { accounts: { accountId: string; balance: Amount }[] };
  /** Written by an accountant, for events without a rule of their own, such as loans. */
  manual_journal: { lines: { accountId: string; debit: Amount; credit: Amount }[] };
}
export type EventType = keyof PostingEvents;

function positive(amount: Amount): Decimal {
  const value = new Decimal(amount);
  // Written so that NaN fails too.
  if (!value.isFinite() || !value.gte(0)) {
    throw new Error(`Amount ${value.toString()} must not be negative`);
  }
  return value;
}
const ZERO = new Decimal(0);
const debit = (target: Target, amount: Amount): Line => ({
  target,
  debit: positive(amount),
  credit: ZERO,
});
const credit = (target: Target, amount: Amount): Line => ({
  target,
  debit: ZERO,
  credit: positive(amount),
});
/** Debits a positive amount and credits a negative one. */
function signed(target: Target, amount: Amount): Line {
  const value = new Decimal(amount);
  return value.isNegative() ? credit(target, value.abs()) : debit(target, value);
}
const minus = (amount: Amount) => new Decimal(amount).negated();

const CASH_OR_BANK = ['CASH', 'BANK'] as const;
const ANY_MONEY = ['CASH', 'BANK', 'CLEARING'] as const;
const money = (accountId: string, allowed: readonly AccountRole[] = CASH_OR_BANK): Target => ({
  accountId,
  allowed,
});
const expense = (accountId: string | undefined): Target =>
  accountId ? { accountId, allowed: 'operating_expense' } : 'OPEX';

const RULES: { [T in EventType]: (event: PostingEvents[T]) => Line[] } = {
  sale: (e) => [
    ...e.payments.map(({ accountId, amount }) => debit(money(accountId, ANY_MONEY), amount)),
    debit('AR', e.receivable),
    debit('SALES_DISCOUNT', e.discount),
    credit('SALES', e.revenue),
    credit('TAX_OUT', e.tax),
    signed('ROUNDING', minus(e.rounding)),
    debit('COGS', e.cost),
    credit('INVENTORY', e.cost),
  ],
  sales_return: (e) => [
    debit('SALES_RETURN', e.returned),
    debit('TAX_OUT', e.tax),
    credit('AR', e.receivable),
    ...e.refunds.map(({ accountId, amount }) => credit(money(accountId, ANY_MONEY), amount)),
    signed('ROUNDING', e.rounding),
    debit('INVENTORY', e.restocked),
    credit('COGS', e.restocked),
    debit('SHRINKAGE', e.damaged),
    credit('INVENTORY', e.damaged),
  ],
  customer_receipt: (e) => [debit(money(e.accountId), e.amount), credit('AR', e.amount)],
  settlement: (e) => [
    debit(money(e.bankAccountId, ['BANK']), new Decimal(e.gross).minus(e.fee)),
    debit('FEES', e.fee),
    credit(money(e.clearingAccountId, ['CLEARING']), e.gross),
  ],
  bad_debt: (e) => [debit('BAD_DEBT', e.amount), credit('AR', e.amount)],
  goods_receipt: (e) => [debit('INVENTORY', e.cost), credit('GRNI', e.cost)],
  supplier_bill: (e) => [
    debit('GRNI', e.received),
    signed('INVENTORY', e.onHandDifference),
    signed('PPV', e.goneDifference),
    ...e.expenses.map(({ accountId, amount }) => debit(expense(accountId), amount)),
    debit('TAX_IN', e.tax),
    credit('AP', e.total),
  ],
  direct_purchase: (e) => [
    debit('INVENTORY', e.stock),
    ...e.expenses.map(({ accountId, amount }) => debit(expense(accountId), amount)),
    debit('TAX_IN', e.tax),
    ...e.payments.map(({ accountId, amount }) => credit(money(accountId), amount)),
  ],
  supplier_payment: (e) => [debit('AP', e.amount), credit(money(e.accountId), e.amount)],
  purchase_return: (e) => {
    if (!e.billed && !new Decimal(e.tax).isZero()) {
      throw new Error('Goods that were not billed have no input tax to return');
    }
    return [
      debit(e.billed ? 'AP' : 'GRNI', new Decimal(e.credit).plus(e.tax)),
      signed('PPV', new Decimal(e.cost).minus(e.credit)),
      credit('INVENTORY', e.cost),
      credit('TAX_IN', e.tax),
    ];
  },
  supplier_refund: (e) => [debit(money(e.accountId), e.amount), credit('AP', e.amount)],
  stock_count: (e) => [
    debit('SHRINKAGE', e.loss),
    credit('INVENTORY', e.loss),
    debit('INVENTORY', e.gain),
    // Gains often undo an earlier loss that was a counting mistake.
    credit('SHRINKAGE', e.gain),
  ],
  opening_balance: (e) => [
    debit('INVENTORY', e.stock),
    ...e.money.map(({ accountId, amount }) => debit(money(accountId), amount)),
    debit('TAX_IN', e.inputTax),
    credit('TAX_OUT', e.outputTax),
    credit('TAX_DUE', e.taxDue),
    signed(
      'OPENING',
      e.money
        .reduce((sum, { amount }) => sum.minus(amount), new Decimal(e.outputTax))
        .plus(e.taxDue)
        .minus(e.stock)
        .minus(e.inputTax),
    ),
  ],
  opening_receipt: (e) => [debit('OPENING', e.amount), credit('GRNI', e.amount)],
  opening_invoice: (e) => [debit('AR', e.amount), credit('OPENING', e.amount)],
  opening_bill: (e) => [debit('OPENING', e.amount), credit('AP', e.amount)],
  cash_transfer: (e) => {
    if (e.fromAccountId === e.toAccountId) throw new Error('A transfer needs two accounts');
    return [debit(money(e.toAccountId), e.amount), credit(money(e.fromAccountId), e.amount)];
  },
  capital: (e) => [debit(money(e.accountId), e.amount), credit('CAPITAL', e.amount)],
  drawings: (e) => [debit('DRAWINGS', e.amount), credit(money(e.accountId), e.amount)],
  tax_settlement: (e) => {
    // Input tax above the output tax carries forward to a later period.
    const offset = Decimal.min(e.input, e.output);
    return [
      signed('TAX_OUT', e.output),
      signed('TAX_IN', offset.negated()),
      credit('TAX_DUE', new Decimal(e.output).minus(offset)),
    ];
  },
  tax_payment: (e) => [
    debit('TAX_DUE', e.amount),
    credit(money(e.bankAccountId, ['BANK']), e.amount),
  ],
  expense: (e) => [
    debit(expense(e.expenseAccountId), e.amount),
    credit(money(e.accountId), e.amount),
  ],
  shift_difference: (e) => [
    signed(money(e.accountId, ['CASH']), e.difference),
    signed('CASH_DIFF', minus(e.difference)),
  ],
  year_end: (e) => [
    ...e.accounts.map(({ accountId, balance }) =>
      signed({ accountId, allowed: 'result' }, minus(balance)),
    ),
    signed(
      'RETAINED',
      e.accounts.reduce((sum, { balance }) => sum.plus(balance), ZERO),
    ),
  ],
  manual_journal: (e) =>
    e.lines.map((line) => ({
      target: { accountId: line.accountId, allowed: 'non_control' },
      debit: positive(line.debit),
      credit: positive(line.credit),
    })),
};

export const EVENT_TYPES = Object.keys(RULES) as EventType[];

/** Builds the lines of an event, without zero amounts. Throws if they do not balance. */
export function buildLines<T extends EventType>(type: T, event: PostingEvents[T]): Line[] {
  const lines = RULES[type](event).filter((line) => !line.debit.isZero() || !line.credit.isZero());
  const difference = lines.reduce((sum, line) => sum.plus(line.debit).minus(line.credit), ZERO);
  if (!difference.isZero()) {
    throw new Error(`Amounts of ${type} do not balance: off by ${difference.toString()}`);
  }
  return lines;
}
