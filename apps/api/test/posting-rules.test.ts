import { Decimal } from '@pos/shared';
import * as fc from 'fast-check';
import { expect, test } from 'vitest';
import {
  buildLines,
  EVENT_TYPES,
  type EventType,
  type PostingEvents,
} from '../src/modules/accounting/posting/rules.ts';

/** Lines as text, such as `Dr CASH 100`. Chosen accounts are shown by their ID. */
function lines<T extends EventType>(type: T, event: PostingEvents[T]): string[] {
  return buildLines(type, event).map(({ target, debit, credit }) => {
    const account = typeof target === 'string' ? target : target.accountId;
    return debit.isZero()
      ? `Cr ${account} ${credit.toString()}`
      : `Dr ${account} ${debit.toString()}`;
  });
}

const SALE = {
  payments: [],
  receivable: '0',
  revenue: '0',
  discount: '0',
  tax: '0',
  rounding: '0',
  cost: '0',
};
const RETURN = {
  refunds: [],
  receivable: '0',
  returned: '0',
  tax: '0',
  rounding: '0',
  restocked: '0',
  damaged: '0',
};
const BILL = {
  received: '0',
  onHandDifference: '0',
  goneDifference: '0',
  expenses: [],
  tax: '0',
  total: '0',
};
const OPENING = { stock: '0', money: [], inputTax: '0', outputTax: '0', taxDue: '0' };
const PURCHASE = { payments: [], stock: '0', expenses: [], tax: '0' };

// One test for each row of the posting table in docs/architecture.md, in the same order and with
// the same names. The expected lines were typed from that table. Do not derive them from the code.
const covered = new Set<EventType>();
function row<T extends EventType>(name: string, type: T, event: PostingEvents[T], expected: string) {
  covered.add(type);
  test(name, () => {
    const wanted = expected.trim().split('\n').map((line) => line.trim());
    expect(lines(type, event).sort()).toEqual(wanted.sort());
  });
}

row(
  'Sale: revenue, paid in cash and by card with a discount',
  'sale',
  {
    ...SALE,
    payments: [{ accountId: 'cash', amount: '50000' }, { accountId: 'card', amount: '49000' }],
    revenue: '100000',
    discount: '10000',
    tax: '9000',
  },
  `Dr cash 50000
   Dr card 49000
   Dr SALES_DISCOUNT 10000
   Cr SALES 100000
   Cr TAX_OUT 9000`,
);
row(
  'Sale: revenue, partly on credit',
  'sale',
  {
    ...SALE,
    payments: [{ accountId: 'cash', amount: '10000' }],
    receivable: '100000',
    revenue: '100000',
    tax: '10000',
  },
  `Dr cash 10000
   Dr AR 100000
   Cr SALES 100000
   Cr TAX_OUT 10000`,
);
row(
  'Sale: cost',
  'sale',
  { ...SALE, cost: '55000' },
  `Dr COGS 55000
   Cr INVENTORY 55000`,
);
row(
  'Customer pays invoice',
  'customer_receipt',
  { accountId: 'bank', amount: '39600' },
  `Dr bank 39600
   Cr AR 39600`,
);
row(
  'Card or QR settlement',
  'settlement',
  { bankAccountId: 'bank', clearingAccountId: 'card', gross: '100000', fee: '700' },
  `Dr bank 99300
   Dr FEES 700
   Cr card 100000`,
);
row(
  'Sales return, reducing an unpaid invoice first',
  'sales_return',
  {
    ...RETURN,
    refunds: [{ accountId: 'cash', amount: '12000' }],
    receivable: '10000',
    returned: '20000',
    tax: '2000',
  },
  `Dr SALES_RETURN 20000
   Dr TAX_OUT 2000
   Cr AR 10000
   Cr cash 12000`,
);
row(
  'Sales return of a card sale of 20,000 with a 2,000 discount',
  'sales_return',
  { ...RETURN, refunds: [{ accountId: 'card', amount: '19800' }], returned: '18000', tax: '1800' },
  `Dr SALES_RETURN 18000
   Dr TAX_OUT 1800
   Cr card 19800`,
);
row(
  'Returned goods restocked at original cost',
  'sales_return',
  { ...RETURN, restocked: '11000' },
  `Dr INVENTORY 11000
   Cr COGS 11000`,
);
row(
  'Damaged return written off',
  'sales_return',
  { ...RETURN, restocked: '11000', damaged: '11500' },
  `Dr INVENTORY 11000
   Cr COGS 11000
   Dr SHRINKAGE 11500
   Cr INVENTORY 11500`,
);
row(
  'Bad debt write-off',
  'bad_debt',
  { amount: '5000' },
  `Dr BAD_DEBT 5000
   Cr AR 5000`,
);
row(
  'Goods received',
  'goods_receipt',
  { cost: '110000' },
  `Dr INVENTORY 110000
   Cr GRNI 110000`,
);
row(
  'Supplier bill',
  'supplier_bill',
  { ...BILL, received: '100000', tax: '10000', total: '110000' },
  `Dr GRNI 100000
   Dr TAX_IN 10000
   Cr AP 110000`,
);
row(
  'Bill higher than receipt',
  'supplier_bill',
  {
    ...BILL,
    received: '110000',
    onHandDifference: '6000',
    goneDifference: '4000',
    total: '120000',
  },
  `Dr GRNI 110000
   Dr INVENTORY 6000
   Dr PPV 4000
   Cr AP 120000`,
);
row(
  'Bill lower than receipt',
  'supplier_bill',
  {
    ...BILL,
    received: '110000',
    onHandDifference: '-6000',
    goneDifference: '-4000',
    total: '100000',
  },
  `Dr GRNI 110000
   Cr INVENTORY 6000
   Cr PPV 4000
   Cr AP 100000`,
);
row(
  'Direct cash purchase',
  'direct_purchase',
  { ...PURCHASE, payments: [{ accountId: 'cash', amount: '55000' }], stock: '50000', tax: '5000' },
  `Dr INVENTORY 50000
   Dr TAX_IN 5000
   Cr cash 55000`,
);
row(
  'Service or non-stock purchase on credit',
  'supplier_bill',
  { ...BILL, expenses: [{ amount: '30000' }], tax: '3000', total: '33000' },
  `Dr OPEX 30000
   Dr TAX_IN 3000
   Cr AP 33000`,
);
row(
  'Service or non-stock purchase paid from the bank, to chosen accounts',
  'direct_purchase',
  {
    ...PURCHASE,
    payments: [{ accountId: 'bank', amount: '33000' }],
    expenses: [{ accountId: 'rent', amount: '20000' }, { amount: '10000' }],
    tax: '3000',
  },
  `Dr rent 20000
   Dr OPEX 10000
   Dr TAX_IN 3000
   Cr bank 33000`,
);
row(
  'Supplier payment',
  'supplier_payment',
  { accountId: 'bank', amount: '110000' },
  `Dr AP 110000
   Cr bank 110000`,
);
row(
  'Purchase return, average cost above the credit',
  'purchase_return',
  { billed: true, credit: '20000', tax: '2000', cost: '24000' },
  `Dr AP 22000
   Dr PPV 4000
   Cr INVENTORY 24000
   Cr TAX_IN 2000`,
);
row(
  'Purchase return, credit above the average cost',
  'purchase_return',
  { billed: true, credit: '24000', tax: '2400', cost: '20000' },
  `Dr AP 26400
   Cr PPV 4000
   Cr INVENTORY 20000
   Cr TAX_IN 2400`,
);
row(
  'Purchase return of unbilled goods',
  'purchase_return',
  { billed: false, credit: '22000', tax: '0', cost: '22000' },
  `Dr GRNI 22000
   Cr INVENTORY 22000`,
);
row(
  'Purchase return of unbilled goods, average cost above the receipt cost',
  'purchase_return',
  { billed: false, credit: '20000', tax: '0', cost: '24000' },
  `Dr GRNI 20000
   Dr PPV 4000
   Cr INVENTORY 24000`,
);
row(
  'Supplier refunds a credit',
  'supplier_refund',
  { accountId: 'bank', amount: '20000' },
  `Dr bank 20000
   Cr AP 20000`,
);
row(
  'Stock count loss',
  'stock_count',
  { loss: '11000', gain: '0' },
  `Dr SHRINKAGE 11000
   Cr INVENTORY 11000`,
);
row(
  'Stock count gain',
  'stock_count',
  { loss: '0', gain: '12000' },
  `Dr INVENTORY 12000
   Cr SHRINKAGE 12000`,
);
row(
  'Opening stock, cash, bank and tax carried forward',
  'opening_balance',
  {
    ...OPENING,
    stock: '100000',
    money: [{ accountId: 'cash', amount: '20000' }, { accountId: 'bank', amount: '80000' }],
    inputTax: '15000',
  },
  `Dr INVENTORY 100000
   Dr cash 20000
   Dr bank 80000
   Dr TAX_IN 15000
   Cr OPENING 215000`,
);
row(
  'Opening tax owed, more than the assets',
  'opening_balance',
  {
    ...OPENING,
    money: [{ accountId: 'cash', amount: '10000' }],
    outputTax: '30000',
    taxDue: '5000',
  },
  `Dr cash 10000
   Cr TAX_OUT 30000
   Cr TAX_DUE 5000
   Dr OPENING 25000`,
);
row(
  'Opening goods received, not yet billed',
  'opening_receipt',
  { amount: '40000' },
  `Dr OPENING 40000
   Cr GRNI 40000`,
);
row(
  'Opening customer invoice',
  'opening_invoice',
  { amount: '15000' },
  `Dr AR 15000
   Cr OPENING 15000`,
);
row(
  'Opening supplier bill',
  'opening_bill',
  { amount: '25000' },
  `Dr OPENING 25000
   Cr AP 25000`,
);
row(
  'Deposit cash to bank',
  'cash_transfer',
  { fromAccountId: 'cash', toAccountId: 'bank', amount: '500000' },
  `Dr bank 500000
   Cr cash 500000`,
);
row(
  'Withdraw cash from bank',
  'cash_transfer',
  { fromAccountId: 'bank', toAccountId: 'cash', amount: '200000' },
  `Dr cash 200000
   Cr bank 200000`,
);
row(
  'Owner puts money in',
  'capital',
  { accountId: 'bank', amount: '1000000' },
  `Dr bank 1000000
   Cr CAPITAL 1000000`,
);
row(
  'Owner takes money out',
  'drawings',
  { accountId: 'cash', amount: '300000' },
  `Dr DRAWINGS 300000
   Cr cash 300000`,
);
row(
  'Settle tax for a period',
  'tax_settlement',
  { output: '50000', input: '30000' },
  `Dr TAX_OUT 50000
   Cr TAX_IN 30000
   Cr TAX_DUE 20000`,
);
row(
  'Settle tax for a period, input tax above output tax carries forward',
  'tax_settlement',
  { output: '30000', input: '50000' },
  `Dr TAX_OUT 30000
   Cr TAX_IN 30000`,
);
row(
  'Settle tax for a period, after more came back than was bought',
  'tax_settlement',
  { output: '30000', input: '-5000' },
  `Dr TAX_OUT 30000
   Dr TAX_IN 5000
   Cr TAX_DUE 35000`,
);
row(
  'Settle tax for a period, after more came back than was sold',
  'tax_settlement',
  { output: '-3000', input: '50000' },
  `Cr TAX_OUT 3000
   Dr TAX_IN 3000`,
);
row(
  'Close a year with a profit',
  'year_end',
  { accounts: [{ accountId: 'sales', balance: '-1000' }, { accountId: 'rent', balance: '300' }, { accountId: 'drawings', balance: '100' }] },
  `Dr sales 1000
   Cr rent 300
   Cr drawings 100
   Cr RETAINED 600`,
);
row(
  'Close a year with a loss',
  'year_end',
  { accounts: [{ accountId: 'rent', balance: '300' }] },
  `Cr rent 300
   Dr RETAINED 300`,
);
row(
  'Pay the settled tax',
  'tax_payment',
  { bankAccountId: 'bank', amount: '20000' },
  `Dr TAX_DUE 20000
   Cr bank 20000`,
);
row(
  'Expense voucher',
  'expense',
  { accountId: 'cash', amount: '75000' },
  `Dr OPEX 75000
   Cr cash 75000`,
);
row(
  'Cash shift short',
  'shift_difference',
  { accountId: 'cash', difference: '-2000' },
  `Dr CASH_DIFF 2000
   Cr cash 2000`,
);
row(
  'Cash shift over',
  'shift_difference',
  { accountId: 'cash', difference: '1000' },
  `Dr cash 1000
   Cr CASH_DIFF 1000`,
);
// The rounding rows of the table are part of the sale that is rounded: the difference moves
// between Cash and Rounding.
row(
  'Cash rounding down',
  'sale',
  {
    ...SALE,
    payments: [{ accountId: 'cash', amount: '21900' }],
    revenue: '19950',
    tax: '1995',
    rounding: '-45',
  },
  `Dr cash 21900
   Dr ROUNDING 45
   Cr SALES 19950
   Cr TAX_OUT 1995`,
);
row(
  'Cash rounding up',
  'sale',
  {
    ...SALE,
    payments: [{ accountId: 'cash', amount: '22000' }],
    revenue: '19950',
    tax: '1995',
    rounding: '55',
  },
  `Dr cash 22000
   Cr ROUNDING 55
   Cr SALES 19950
   Cr TAX_OUT 1995`,
);
row(
  'Cash rounding down on a refund',
  'sales_return',
  {
    ...RETURN,
    refunds: [{ accountId: 'cash', amount: '21900' }],
    returned: '19950',
    tax: '1995',
    rounding: '-45',
  },
  `Dr SALES_RETURN 19950
   Dr TAX_OUT 1995
   Cr cash 21900
   Cr ROUNDING 45`,
);

// Not a row of the table, but the sentence below it.
row(
  'Other events, such as loans',
  'manual_journal',
  {
    lines: [
      { accountId: 'bank', debit: '1000000', credit: '0' },
      { accountId: 'loan', debit: '0', credit: '1000000' },
    ],
  },
  `Dr bank 1000000
   Cr loan 1000000`,
);

test('every event type has a rule test', () => {
  expect([...covered].sort()).toEqual([...EVENT_TYPES].sort());
});

test('amounts that do not add up are refused', () => {
  expect(() => lines('sale', { ...SALE, receivable: '100', revenue: '99.9999' })).toThrow(
    'do not balance: off by 0.0001',
  );
  expect(() => lines('supplier_bill', { ...BILL, received: '100', total: '110' })).toThrow(
    'do not balance',
  );
});

test('negative and meaningless amounts are refused', () => {
  for (const amount of ['-1', 'NaN', 'Infinity']) {
    expect(() => lines('bad_debt', { amount })).toThrow('must not be negative');
  }
  const settlement = { bankAccountId: 'bank', clearingAccountId: 'card', gross: '100', fee: '101' };
  expect(() => lines('settlement', settlement)).toThrow('must not be negative');
  const unbilled = { billed: false, credit: '10', tax: '1', cost: '10' };
  expect(() => lines('purchase_return', unbilled)).toThrow('no input tax');
  const transfer = { fromAccountId: 'cash', toAccountId: 'cash', amount: '1' };
  expect(() => lines('cash_transfer', transfer)).toThrow('two accounts');
});

test('an event without amounts has no lines', () => {
  expect(lines('sale', SALE)).toEqual([]);
  expect(lines('stock_count', { loss: '0', gain: '-0' })).toEqual([]);
});

test('large amounts with four decimals stay exact', () => {
  expect(
    lines('opening_balance', {
      ...OPENING,
      stock: '999999999999999.9999',
      money: [{ accountId: 'cash', amount: '0.0001' }],
    }),
  ).toContain('Cr OPENING 1000000000000000');
});

test('any sale and any bill whose totals add up post one-sided, balanced lines', async () => {
  const amount = fc.bigInt({ min: 0n, max: 10n ** 18n }).map((n) => new Decimal(n.toString()).div(10_000));
  const change = fc.bigInt({ min: -(10n ** 9n), max: 10n ** 9n }).map((n) => new Decimal(n.toString()).div(10_000));
  const check = (type: 'sale' | 'supplier_bill', built: ReturnType<typeof buildLines>) => {
    let sum = new Decimal(0);
    for (const { debit, credit } of built) {
      expect(debit.isZero(), type).not.toBe(credit.isZero());
      expect(debit.isNegative() || credit.isNegative()).toBe(false);
      sum = sum.plus(debit).minus(credit);
    }
    expect(sum.toString()).toBe('0');
  };
  await fc.assert(
    fc.property(amount, amount, amount, amount, change, change, (a, b, tax, cost, x, y) => {
      const revenue = a.plus(b);
      const total = revenue.minus(b).plus(tax);
      const rounding = Decimal.max(x, total.negated());
      check(
        'sale',
        buildLines('sale', { ...SALE, receivable: total.plus(rounding), revenue, discount: b, tax, rounding, cost }),
      );
      const received = a.plus(x.abs()).plus(y.abs());
      check(
        'supplier_bill',
        buildLines('supplier_bill', {
          ...BILL,
          received,
          onHandDifference: x,
          goneDifference: y,
          expenses: [{ amount: b }],
          tax,
          total: received.plus(x).plus(y).plus(b).plus(tax),
        }),
      );
    }),
  );
});
