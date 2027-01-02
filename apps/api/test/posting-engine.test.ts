import { randomUUID } from 'node:crypto';
import { accounts, periods, withTenant, type Transaction } from '@pos/db';
import { tenants } from '@pos/db/platform';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import type { AccountRole } from '@pos/shared';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Auth } from '../src/app.ts';
import { post, reverse } from '../src/modules/accounting/posting/engine.ts';
import {
  EVENT_TYPES,
  type EventType,
  type PostingEvents,
} from '../src/modules/accounting/posting/rules.ts';
import { createAccountingSetup } from '../src/modules/accounting/template.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let auth: Auth;
let cash: string;
let bank: string;
let clearing: string;

beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(() => database.close());
beforeEach(async () => {
  auth = { ...(await createTenant(database.db)), role: 'owner' };
  await inTenant(async (tx) => {
    await createAccountingSetup(tx, auth, 'en');
    await tx.insert(periods).values({
      tenantId: auth.tenantId,
      createdBy: auth.userId,
      startsOn: '2000-01-01',
      endsOn: '2099-12-31',
    });
  });
  [cash, bank, clearing] = [await idOf('CASH'), await idOf('BANK'), await idOf('CLEARING')];
});

const inTenant = <T>(work: (tx: Transaction) => Promise<T>) =>
  withTenant(database.db, auth.tenantId, work);
async function idOf(role: AccountRole): Promise<string> {
  const { rows } = await inTenant((tx) =>
    tx.execute<{ id: string }>(sql`SELECT account_id AS id FROM account_roles WHERE role = ${role}`),
  );
  return rows[0]?.id ?? '';
}
const record = <T extends EventType>(
  type: T,
  event: PostingEvents[T],
  source: { id?: string; date?: string } = {},
) => inTenant((tx) => post(tx, auth, type, event, { id: randomUUID(), ...source }));

/** Balances by role, positive for debit, without accounts at zero. */
async function trialBalance(): Promise<Record<string, string>> {
  const { rows } = await inTenant((tx) =>
    tx.execute<{ role: string; balance: string }>(sql`
      SELECT r.role, trim_scale(sum(l.debit - l.credit))::text AS balance
      FROM journal_lines l JOIN account_roles r ON r.account_id = l.account_id
      GROUP BY r.role HAVING sum(l.debit - l.credit) <> 0`),
  );
  return Object.fromEntries(rows.map(({ role, balance }) => [role, balance]));
}
const addAccount = async (code: string, type: 'asset' | 'expense', parentId: string | null) => {
  const [row] = await inTenant((tx) =>
    tx
      .insert(accounts)
      .values({ tenantId: auth.tenantId, createdBy: auth.userId, code, name: code, type, parentId })
      .returning({ id: accounts.id }),
  );
  return row?.id ?? '';
};

// The amounts were worked out by hand from the golden scenario in docs/plan.md. T30 runs the same
// scenario again through the real documents, which must work them out themselves.
test('the golden scenario gives the expected trial balance', async () => {
  const sale = { payments: [], receivable: '0', discount: '0', rounding: '0' };
  const bill = { onHandDifference: '0', goneDifference: '0', expenses: [], tax: '0' };
  const paid = (amount: string) => [{ accountId: cash, amount }];

  await record('goods_receipt', { cost: '100000' }); // 1
  await record('supplier_bill', { ...bill, received: '100000', total: '100000' });
  await record('goods_receipt', { cost: '120000' }); // 2
  await record('supplier_bill', { ...bill, received: '120000', total: '120000' });
  // 3: 5 at 20,000 plus 10% tax
  await record('sale', { ...sale, payments: paid('110000'), revenue: '100000', tax: '10000', cost: '55000' });
  await record('sales_return', { // 4
    refunds: paid('22000'),
    receivable: '0',
    returned: '20000',
    tax: '2000',
    rounding: '0',
    restocked: '11000',
    damaged: '0',
  });
  // 5: 44,000 including tax is 40,000 before it; 10% discount leaves 36,000 plus 3,600 tax
  await record('sale', {
    ...sale,
    receivable: '39600',
    revenue: '40000',
    discount: '4000',
    tax: '3600',
    cost: '22000',
  });
  await record('customer_receipt', { accountId: cash, amount: '39600' }); // 6
  await record('goods_receipt', { cost: '110000' }); // 7
  // 8: 18 at 20,000 plus tax
  await record('sale', { ...sale, payments: paid('396000'), revenue: '360000', tax: '36000', cost: '198000' });
  // 9: 1,000 more per unit; 6 of 10 are still on hand
  await record('supplier_bill', {
    ...bill,
    received: '110000',
    onHandDifference: '6000',
    goneDifference: '4000',
    total: '120000',
  });
  await record('purchase_return', { billed: true, credit: '20000', tax: '0', cost: '24000' }); // 10
  // 11: 21,945 rounds to 21,900
  await record('sale', {
    ...sale,
    payments: paid('21900'),
    revenue: '19950',
    tax: '1995',
    rounding: '-45',
    cost: '12000',
  });

  expect(await trialBalance()).toEqual({
    CASH: '545500',
    INVENTORY: '36000',
    COGS: '276000',
    SALES_DISCOUNT: '4000',
    SALES_RETURN: '20000',
    PPV: '8000',
    ROUNDING: '45',
    AP: '-320000',
    SALES: '-519950',
    TAX_OUT: '-49595',
  });
});

// Worked out by hand, as the accountant asked: opening balances, input tax and a month-end at the
// real PPN burden of 11%. T33 runs it again through the real documents.
test('a month with opening balances and tax gives the expected trial balance', async () => {
  const sale = { receivable: '0', discount: '0', rounding: '0' };
  await record('opening_balance', {
    stock: '500000',
    money: [{ accountId: cash, amount: '200000' }, { accountId: bank, amount: '1000000' }],
    inputTax: '22000',
    outputTax: '0',
    taxDue: '0',
  });
  await record('goods_receipt', { cost: '1000000' });
  await record('supplier_bill', {
    received: '1000000',
    onHandDifference: '0',
    goneDifference: '0',
    expenses: [],
    tax: '110000',
    total: '1110000',
  });
  await record('supplier_payment', { accountId: bank, amount: '600000' });
  await record('sale', {
    ...sale,
    payments: [{ accountId: cash, amount: '1665000' }],
    revenue: '1500000',
    tax: '165000',
    cost: '900000',
  });
  await record('sale', {
    ...sale,
    payments: [{ accountId: clearing, amount: '555000' }],
    revenue: '500000',
    tax: '55000',
    cost: '300000',
  });
  const payout = { clearingAccountId: clearing, bankAccountId: bank };
  await record('settlement', { ...payout, gross: '555000', fee: '3885' });
  // Rent of 200,000 whose tax of 22,000 cannot be credited.
  await record('expense', { accountId: bank, amount: '222000' });
  await record('stock_count', { loss: '0', gain: '10000' });
  await record('tax_settlement', { output: '220000', input: '132000' });
  expect(await trialBalance()).toMatchObject({ TAX_DUE: '-88000' });
  await record('tax_payment', { bankAccountId: bank, amount: '88000' });

  expect(await trialBalance()).toEqual({
    CASH: '1865000',
    BANK: '641115',
    INVENTORY: '310000',
    AP: '-510000',
    OPENING: '-1722000',
    SALES: '-2000000',
    COGS: '1200000',
    SHRINKAGE: '-10000',
    OPEX: '222000',
    FEES: '3885',
  });
});

test('reversing an event of any type brings every account back to where it was', async () => {
  const money = { accountId: cash, amount: '100' };
  const samples: { [T in EventType]: PostingEvents[T] } = {
    sale: {
      payments: [money],
      receivable: '9',
      revenue: '110',
      discount: '10',
      tax: '10',
      rounding: '-1',
      cost: '50',
    },
    sales_return: {
      refunds: [money],
      receivable: '11',
      returned: '100',
      tax: '10',
      rounding: '1',
      restocked: '50',
      damaged: '20',
    },
    customer_receipt: money,
    settlement: { bankAccountId: bank, clearingAccountId: clearing, gross: '100', fee: '1' },
    bad_debt: { amount: '100' },
    goods_receipt: { cost: '100' },
    supplier_bill: {
      received: '100',
      onHandDifference: '5',
      goneDifference: '-3',
      expenses: [{ amount: '20' }],
      tax: '10',
      total: '132',
    },
    direct_purchase: { payments: [money], stock: '60', expenses: [{ amount: '30' }], tax: '10' },
    supplier_payment: money,
    purchase_return: { billed: true, credit: '100', tax: '10', cost: '90' },
    supplier_refund: money,
    stock_count: { loss: '10', gain: '5' },
    opening_balance: {
      stock: '100',
      money: [money],
      inputTax: '10',
      outputTax: '20',
      taxDue: '5',
    },
    opening_receipt: { amount: '100' },
    opening_invoice: { amount: '100' },
    opening_bill: { amount: '100' },
    cash_transfer: { fromAccountId: cash, toAccountId: bank, amount: '100' },
    capital: money,
    drawings: money,
    tax_settlement: { output: '100', input: '60' },
    tax_payment: { bankAccountId: bank, amount: '40' },
    expense: money,
    shift_difference: { accountId: cash, difference: '-5' },
    year_end: { accounts: [{ accountId: await idOf('OPEX'), balance: '100' }] },
    manual_journal: {
      lines: [
        { accountId: cash, debit: '100', credit: '0' },
        { accountId: bank, debit: '0', credit: '100' },
      ],
    },
  };
  for (const type of EVENT_TYPES) {
    const id = randomUUID();
    expect(await record(type, samples[type], { id }), type).not.toBeNull();
    expect(await trialBalance(), type).not.toEqual({});
    expect(await inTenant((tx) => reverse(tx, auth, type, id)), type).not.toBeNull();
    expect(await trialBalance(), type).toEqual({});
  }
});

test('an event can be reversed only once, and posted only once', async () => {
  const id = randomUUID();
  await record('bad_debt', { amount: '5' }, { id });
  await expect(record('bad_debt', { amount: '5' }, { id })).rejects.toThrow();
  const reversal = () => inTenant((tx) => reverse(tx, auth, 'bad_debt', id));
  await reversal();
  await expect(reversal()).rejects.toThrow();
  expect(await trialBalance()).toEqual({});
});

test('a reversal works after an account was deactivated, but not before the original date', async () => {
  const wallet = await addAccount('1121', 'asset', clearing);
  const id = randomUUID();
  const sale = { receivable: '0', discount: '0', tax: '0', rounding: '0', cost: '0' };
  const event = { ...sale, payments: [{ accountId: wallet, amount: '7' }], revenue: '7' };
  await record('sale', event, { id, date: '2027-03-10' });
  await inTenant((tx) => tx.update(accounts).set({ active: false }).where(eq(accounts.id, wallet)));
  await expect(record('sale', event)).rejects.toMatchObject({ code: 'invalid_account' });

  const early = inTenant((tx) => reverse(tx, auth, 'sale', id, { date: '2027-03-09' }));
  await expect(early).rejects.toMatchObject({ code: 'invalid_date' });
  await inTenant((tx) => reverse(tx, auth, 'sale', id, { date: '2027-03-10' }));
  expect(await trialBalance()).toEqual({});
});

test('an event without amounts posts nothing and has nothing to reverse', async () => {
  const id = randomUUID();
  expect(await record('stock_count', { loss: '0', gain: '0' }, { id })).toBeNull();
  expect(await inTenant((tx) => reverse(tx, auth, 'stock_count', id))).toBeNull();
});

test('chosen accounts must fit the rule', async () => {
  const till = await addAccount('1101', 'asset', cash);
  const rent = await addAccount('6300', 'expense', null);
  const wages = await addAccount('6110', 'expense', await idOf('OPEX'));
  const loan = await addAccount('1900', 'asset', null);
  for (const expenseAccountId of [rent, wages]) {
    expect(await record('expense', { accountId: till, expenseAccountId, amount: '1' })).toBeTruthy();
  }
  const refused = async (work: Promise<unknown>) => {
    await expect(work).rejects.toMatchObject({ status: 422, code: 'invalid_account' });
  };
  await refused(record('expense', { accountId: cash, expenseAccountId: await idOf('COGS'), amount: '1' }));
  await refused(record('expense', { accountId: cash, expenseAccountId: loan, amount: '1' }));
  await refused(record('capital', { accountId: loan, amount: '1' }));
  await refused(record('capital', { accountId: await idOf('SALES'), amount: '1' }));
  await refused(record('capital', { accountId: randomUUID(), amount: '1' }));
  await refused(record('customer_receipt', { accountId: clearing, amount: '1' }));
  await refused(
    record('settlement', { bankAccountId: cash, clearingAccountId: clearing, gross: '1', fee: '0' }),
  );
  await refused(record('shift_difference', { accountId: bank, difference: '1' }));
});

test('an account of another company cannot be used', async () => {
  const theirCash = cash;
  auth = { ...(await createTenant(database.db)), role: 'owner' };
  await inTenant((tx) => createAccountingSetup(tx, auth, 'en'));
  await expect(record('capital', { accountId: theirCash, amount: '1' })).rejects.toMatchObject({
    code: 'invalid_account',
  });
});

test('dates outside an open period are refused with a clear message', async () => {
  await expect(record('bad_debt', { amount: '1' }, { date: '1999-12-31' })).rejects.toMatchObject({
    code: 'period_closed',
  });
  await inTenant((tx) => tx.update(periods).set({ status: 'closed' }));
  await expect(record('bad_debt', { amount: '1' })).rejects.toMatchObject({
    status: 422,
    code: 'period_closed',
  });
});

test('the default date is today in the time zone of the company', async () => {
  const dates: string[] = [];
  for (const timezone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
    await database.db.update(tenants).set({ timezone }).where(eq(tenants.id, auth.tenantId));
    const id = await record('bad_debt', { amount: '1' });
    const { rows } = await inTenant((tx) =>
      tx.execute<{ date: string }>(
        sql`SELECT entry_date::text AS date FROM journal_entries WHERE id = ${id}`,
      ),
    );
    dates.push(rows[0]?.date ?? '');
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(new Date());
    expect(dates.at(-1)).toBe(today);
  }
  // These time zones are 25 hours apart, so their dates always differ.
  expect(dates[0]).not.toBe(dates[1]);
});

test('amounts finer than the currency are refused', async () => {
  await expect(record('bad_debt', { amount: '1.5' })).rejects.toThrow('rounded to 0 decimals');
  await database.db.update(tenants).set({ decimals: 2 }).where(eq(tenants.id, auth.tenantId));
  await record('bad_debt', { amount: '1.55' });
  await expect(record('bad_debt', { amount: '1.555' })).rejects.toThrow('rounded to 2 decimals');
});
