import { randomUUID } from 'node:crypto';
import {
  auditLog,
  cashShifts,
  items,
  paymentMethods,
  periods,
  registers,
  taxCodes,
  warehouses,
  withTenant,
} from '@pos/db';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import {
  Decimal,
  type Role,
  type Sale,
  type SalesReturn,
  type Settlement,
  type Shift,
  type Unsettled,
} from '@pos/shared';
import { sql } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Auth } from '../src/app.ts';
import { createAccountingSetup } from '../src/modules/accounting/template.ts';
import { moveStock } from '../src/modules/inventory/stock.ts';
import { checkBooks, checkReports, createApp } from './helpers.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof createApp>>;
let auth: Auth;
let shop: string;
let till: string;
/** The open shift of the owner at that register. */
let shift: string;
let cash: string;
let card: string;
/** Tax codes: 10% added, 10% included, PPN on 11/12 added, PPN on 11/12 included, none. */
let codes: Record<'plus10' | 'with10' | 'plusPpn' | 'withPpn' | 'none', string>;

beforeAll(async () => {
  database = await createTestDatabase();
  app = await createApp(database.db);
  // Stands in for the session lookup, which identity.test.ts covers.
  app.addHook('onRequest', (request, _reply, done) => {
    request.auth = auth;
    done();
  });
});
afterAll(async () => {
  await app.close();
  await database.close();
});

const inTenant = <T>(work: Parameters<typeof withTenant<T>>[2]) =>
  withTenant(database.db, auth.tenantId, work);
const query = async <T extends Record<string, unknown>>(statement: string) =>
  (await inTenant((tx) => tx.execute<T>(sql.raw(statement)))).rows;

async function newCompany(): Promise<void> {
  auth = { ...(await createTenant(database.db)), role: 'owner' };
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  [shop, till, cash, card] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  shift = randomUUID();
  codes = {
    plus10: randomUUID(),
    with10: randomUUID(),
    plusPpn: randomUUID(),
    withPpn: randomUUID(),
    none: randomUUID(),
  };
  const ppn = { rate: '12', baseNumerator: 11, baseDenominator: 12 };
  await inTenant(async (tx) => {
    await createAccountingSetup(tx, auth, 'en');
    await tx.insert(periods).values({ ...owned, startsOn: '2000-01-01', endsOn: '2099-12-31' });
    await tx.insert(taxCodes).values([
      { ...owned, id: codes.plus10, name: 'plus10', rate: '10', inclusive: false },
      { ...owned, id: codes.with10, name: 'with10', rate: '10', inclusive: true },
      { ...owned, id: codes.plusPpn, name: 'plusPpn', inclusive: false, ...ppn },
      { ...owned, id: codes.withPpn, name: 'withPpn', inclusive: true, ...ppn },
      { ...owned, id: codes.none, name: 'none', rate: '0', inclusive: false },
    ]);
    await tx.insert(warehouses).values({ ...owned, id: shop, name: 'Toko' });
    await tx.insert(registers).values({ ...owned, id: till, name: 'Kasir 1', warehouseId: shop });
  });
  const accounts = await query<{ role: string; id: string }>(
    'SELECT role, account_id AS id FROM account_roles',
  );
  const account = (role: string) => accounts.find((found) => found.role === role)?.id ?? '';
  await inTenant((tx) =>
    tx.insert(paymentMethods).values([
      { ...owned, id: cash, name: 'Laci', kind: 'cash', accountId: account('CASH') },
      { ...owned, id: card, name: 'QR', kind: 'clearing', accountId: account('CLEARING') },
    ]),
  );
  await query(`UPDATE tenants SET tax_registered_from = '2000-01-01' WHERE id = '${auth.tenantId}'`);
  await inTenant((tx) =>
    tx.insert(cashShifts).values({
      ...owned, id: shift, registerId: till, userId: auth.userId, methodId: cash, openingCash: '0',
    }),
  );
}
beforeEach(newCompany);

const as = async <T>(role: Role, work: () => Promise<T>): Promise<T> => {
  const before = auth;
  auth = { ...auth, role };
  try {
    return await work();
  } finally {
    auth = before;
  }
};
const send = (method: 'GET' | 'POST' | 'PUT', path: string, body?: object, key: string = randomUUID()) =>
  app.inject({
    method,
    url: `/api/v1/${path}`,
    headers: { 'idempotency-key': key },
    ...(body && { body }),
  });
const result = (response: Awaited<ReturnType<typeof send>>) =>
  [response.statusCode, response.json<{ code?: string }>().code] as const;

interface Goods {
  price: string;
  code?: keyof typeof codes;
  kind?: 'stock' | 'service';
  /** Quantity and total value. */
  stock?: [quantity: string, value: string];
}
async function addItem({ price, code = 'plus10', kind = 'stock', stock }: Goods): Promise<string> {
  const id = randomUUID();
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  await inTenant(async (tx) => {
    await tx
      .insert(items)
      .values({ ...owned, id, kind, name: `Item ${price}`, sku: id, price, taxCodeId: codes[code] });
    if (stock) {
      const line = { sourceLineId: randomUUID(), itemId: id, warehouseId: shop };
      await moveStock(tx, auth, 'test', [{ ...line, quantity: stock[0], value: stock[1] }]);
    }
  });
  return id;
}
type Line = [itemId: string, qty: string, price: string, discount?: string];
type Paid = [methodId: string, amount: string];
const body = (lines: Line[], payments: Paid[]) => ({
  shiftId: shift,
  lines: lines.map(([itemId, qty, price, discount = '0']) => ({ itemId, qty, price, discount })),
  payments: payments.map(([methodId, amount]) => ({ methodId, amount })),
});
const trySale = (lines: Line[], payments: Paid[], key?: string) =>
  send('POST', 'sales', body(lines, payments), key);
async function sell(lines: Line[], payments: Paid[]): Promise<Sale> {
  const response = await trySale(lines, payments);
  expect(response.statusCode, response.body).toBe(201);
  return response.json<Sale>();
}
const plain = (amount: string | undefined) => new Decimal(amount ?? 'NaN').toFixed();
const totals = ({ subtotal, discount, tax, rounding, total }: Sale) =>
  [subtotal, discount, tax, rounding, total].map(plain);
const setStep = (step: string) =>
  query(`UPDATE tenants SET cash_rounding_step = ${step} WHERE id = '${auth.tenantId}'`);

/** Balances by role, positive for debit. */
const ledger = async () => {
  const rows = await query<{ role: string; balance: string }>(`
    SELECT r.role, trim_scale(sum(l.debit - l.credit))::text AS balance
    FROM journal_lines l JOIN account_roles r ON r.account_id = l.account_id
    GROUP BY r.role HAVING sum(l.debit - l.credit) <> 0`);
  return Object.fromEntries(rows.map(({ role, balance }) => [role, balance]));
};
const stock = async () =>
  (await query<{ s: string }>(`SELECT trim_scale(coalesce(sum(quantity), 0)) || ' @ '
    || trim_scale(coalesce(sum(total_value), 0)) AS s FROM stock_balances`))[0]?.s;
const count = async (table: string) =>
  Number((await query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`))[0]?.n);

// --- Tax. The expected figures were worked out by hand.

test('golden step 3: tax is added to a price without tax', async () => {
  const kopi = await addItem({ price: '20000', stock: ['20', '220000'] });
  const sale = await sell([[kopi, '5', '20000']], [[cash, '110000']]);
  expect(totals(sale)).toEqual(['100000', '0', '10000', '0', '110000']);
  expect(sale).toMatchObject({ status: 'posted', registerName: 'Kasir 1' });
  expect(sale.number).toMatch(/^INV-\d{4}-0*1$/);
  expect(Math.abs(Date.now() - Date.parse(sale.postedAt ?? ''))).toBeLessThan(60_000);
  expect(await ledger()).toEqual({
    CASH: '110000', SALES: '-100000', TAX_OUT: '-10000', COGS: '55000', INVENTORY: '-55000',
  });
  expect(await stock()).toBe('15 @ 165000');
  const [line] = await query<{ cost: string }>('SELECT trim_scale(unit_cost)::text AS cost FROM sale_lines');
  expect(line?.cost).toBe('11000');
});

test('golden step 5: tax and discount are taken out of a price with tax', async () => {
  const kopi = await addItem({ price: '22000', code: 'with10', stock: ['16', '176000'] });
  const sale = await sell([[kopi, '2', '22000', '4400']], [[cash, '39600']]);
  expect(totals(sale)).toEqual(['40000', '4000', '3600', '0', '39600']);
  expect(await ledger()).toEqual({
    CASH: '39600', SALES_DISCOUNT: '4000', SALES: '-40000', TAX_OUT: '-3600',
    COGS: '22000', INVENTORY: '-22000',
  });
});

test('golden step 11: a cash total is rounded, and the difference is posted', async () => {
  await setStep('100');
  const kopi = await addItem({ price: '19950', stock: ['4', '48000'] });
  const sale = await sell([[kopi, '1', '19950']], [[cash, '21900']]);
  expect(totals(sale)).toEqual(['19950', '0', '1995', '-45', '21900']);
  expect(await ledger()).toEqual({
    CASH: '21900', ROUNDING: '45', SALES: '-19950', TAX_OUT: '-1995',
    COGS: '12000', INVENTORY: '-12000',
  });
  expect(await stock()).toBe('3 @ 36000');
});

test('PPN of 12% on 11/12 of the price, added and included', async () => {
  const added = await addItem({ price: '100000', code: 'plusPpn', kind: 'service' });
  const included = await addItem({ price: '111000', code: 'withPpn', kind: 'service' });
  const sale = await sell([[added, '1', '100000'], [included, '1', '111000']], [[card, '222000']]);
  expect(totals(sale)).toEqual(['200000', '0', '22000', '0', '222000']);
  for (const line of sale.lines) {
    expect([line.netAmount, line.taxBase, line.taxRate, line.taxAmount].map(plain)).toEqual([
      '100000', '91667', '12', '11000',
    ]);
  }
  expect(await ledger()).toEqual({ CLEARING: '222000', SALES: '-200000', TAX_OUT: '-22000' });
});

test('each line has its own tax, rounded on its own', async () => {
  const [a, b] = [await addItem({ price: '105', kind: 'service' }), await addItem({ price: '7', code: 'none', kind: 'service' })];
  // 10.5 rounds up to 11 on each line. Rounding once would give 21.
  const sale = await sell([[a, '1', '105'], [a, '1', '105'], [b, '1', '7']], [[cash, '239']]);
  expect(totals(sale)).toEqual(['217', '0', '22', '0', '239']);
});

test('a company that is not registered for PPN charges no tax', async () => {
  await query(`UPDATE tenants SET tax_registered_from = NULL WHERE id = '${auth.tenantId}'`);
  const [added, included] = [
    await addItem({ price: '100000', kind: 'service' }),
    await addItem({ price: '111000', code: 'withPpn', kind: 'service' }),
  ];
  const sale = await sell([[added, '1', '100000'], [included, '1', '111000', '1000']], [[cash, '210000']]);
  expect(totals(sale)).toEqual(['211000', '1000', '0', '0', '210000']);
  expect(await ledger()).toEqual({ CASH: '210000', SALES_DISCOUNT: '1000', SALES: '-211000' });
});

test('an item with a deactivated tax code is refused', async () => {
  const kopi = await addItem({ price: '1000', kind: 'service' });
  await query(`UPDATE tax_codes SET active = false WHERE id = '${codes.plus10}'`);
  const refused = await trySale([[kopi, '1', '1000']], [[cash, '1100']]);
  expect(result(refused)).toEqual([422, 'tax_code_inactive']);
  expect(refused.json<{ message: string }>().message).toContain('plus10 was deactivated');
});

test('PPN dates cannot change for days with taxed sales', async () => {
  const [taxed, free] = [
    await addItem({ price: '1000', kind: 'service' }),
    await addItem({ price: '1000', code: 'none', kind: 'service' }),
  ];
  const put = async (from: string | null, until: string | null = null) => {
    const { version } = (await send('GET', 'tax-registration')).json<{ version: number }>();
    return result(await send('PUT', 'tax-registration', { from, until, version }));
  };
  await sell([[free, '1', '1000']], [[cash, '1000']]);
  expect(await put(null)).toEqual([200, undefined]);
  // Sold without tax, so it cannot become taxed.
  await sell([[taxed, '1', '1000']], [[cash, '1000']]);
  expect(await put('2000-01-01')).toEqual([422, 'tax_posted']);
  expect(await put('2099-01-01')).toEqual([200, undefined]);

  await newCompany();
  const other = await addItem({ price: '1000', kind: 'service' });
  await sell([[other, '1', '1000']], [[cash, '1100']]);
  expect(await put(null)).toEqual([422, 'tax_posted']);
  expect(await put('2000-01-01', '2000-12-31')).toEqual([422, 'tax_posted']);
  expect(await put('2001-01-01', '2099-12-31')).toEqual([200, undefined]);
});

test('a sale waits for a change of the PPN dates that is being saved', async () => {
  const kopi = await addItem({ price: '1000', kind: 'service' });
  let sale: ReturnType<typeof trySale> | undefined;
  await inTenant(async (tx) => {
    await tx.execute(sql`UPDATE tenants SET tax_registered_from = NULL WHERE id = ${auth.tenantId}`);
    sale = trySale([[kopi, '1', '1000']], [[cash, '1000']]);
    // Starts the request, and gives it time to read the old dates if it does not wait.
    await Promise.race([sale, new Promise((resolve) => setTimeout(resolve, 500))]);
  });
  expect((await sale)?.statusCode).toBe(201);
});

// --- Payments and rounding

test('cash rounds to the nearest step, and other payments stay exact', async () => {
  await setStep('100');
  const item = async (price: string) => addItem({ price, code: 'none', kind: 'service' });
  const [low, half, tiny] = [await item('1049'), await item('1050'), await item('49')];
  expect(totals(await sell([[low, '1', '1049']], [[cash, '1000']]))[3]).toBe('-49');
  expect(totals(await sell([[half, '1', '1050']], [[cash, '1100']]))[3]).toBe('50');
  expect(totals(await sell([[low, '1', '1049']], [[card, '1049']]))[3]).toBe('0');
  // Only what is left for cash is rounded: 549 becomes 500.
  const mixed = await sell([[low, '1', '1049']], [[card, '500'], [cash, '500']]);
  expect(totals(mixed)).toEqual(['1049', '0', '0', '-49', '1000']);
  expect(mixed.payments.map(({ methodName, amount }) => [methodName, plain(amount)])).toEqual([
    ['QR', '500'], ['Laci', '500'],
  ]);
  // Rounded down to nothing: there is no payment, only the difference.
  const free = await sell([[tiny, '1', '49']], [[cash, '0']]);
  expect([totals(free)[4], free.payments]).toEqual(['0', []]);
  expect(result(await trySale([[tiny, '1', '49']], []))).toEqual([422, 'wrong_amount']);
  expect(await ledger()).toEqual({ CASH: '2600', CLEARING: '1549', ROUNDING: '97', SALES: '-4246' });
});

test('payments must match the total', async () => {
  const kopi = await addItem({ price: '1000', kind: 'service' });
  for (const paid of [[], [[cash, '1000']], [[cash, '1101']], [[card, '2000']], [[card, '1200'], [cash, '0']]] as Paid[][]) {
    expect(result(await trySale([[kopi, '1', '1000']], paid))).toEqual([422, 'wrong_amount']);
  }
  expect(await count('sales')).toBe(0);
  expect(await count('journal_entries')).toBe(0);
});

test('amounts that can mean something else are refused', async () => {
  const kopi = await addItem({ price: '1000', kind: 'service' });
  expect((await trySale([[kopi, '1', '1.000']], [[cash, '1100']])).statusCode).toBe(400);
  expect((await trySale([[kopi, '1', '1000', '0.5']], [[cash, '1100']])).statusCode).toBe(400);
  expect((await trySale([[kopi, '1', '1000']], [[cash, '1100.0']])).statusCode).toBe(400);
  expect((await trySale([[kopi, '0', '1000']], [[cash, '0']])).statusCode).toBe(400);
  expect((await trySale([[kopi, '-1', '1000']], [[cash, '0']])).statusCode).toBe(400);
  expect((await trySale([], [])).statusCode).toBe(400);
  expect(result(await trySale([[kopi, '1', '1000', '1001']], []))).toEqual([422, 'discount_too_high']);
});

// --- Prices and roles

test('a cashier sells at the price of the item, and an owner or manager can change it', async () => {
  const kopi = await addItem({ price: '1000', code: 'none', kind: 'service' });
  const tryAs = (role: Role, line: Line, amount: string) =>
    as(role, async () => result(await trySale([line], [[cash, amount]])));
  expect(await tryAs('cashier', [kopi, '1', '1000'], '1000')).toEqual([201, undefined]);
  expect(await tryAs('cashier', [kopi, '1', '900'], '900')).toEqual([409, 'price_changed']);
  expect(await tryAs('cashier', [kopi, '1', '1000', '100'], '900')).toEqual([403, 'no_discount']);
  expect(await tryAs('manager', [kopi, '1', '900', '100'], '800')).toEqual([201, undefined]);
  expect((await tryAs('accountant', [kopi, '1', '1000'], '1000'))[0]).toBe(403);
});

test('a cashier sees only their own sales, and nobody sees costs there', async () => {
  const kopi = await addItem({ price: '1000', code: 'none', stock: ['9', '900'] });
  const { id } = await sell([[kopi, '1', '1000']], [[cash, '1000']]);
  const listed = async () => (await send('GET', 'sales')).json<{ items: Sale[] }>().items;
  expect((await listed()).map((sale) => sale.id)).toEqual([id]);
  expect((await send('GET', `sales/${id}`)).body).not.toMatch(/cost/i);
  // Someone else of the same company.
  const other = await createTenant(database.db);
  auth = { ...auth, userId: other.userId, role: 'cashier' };
  expect(await listed()).toEqual([]);
  expect((await send('GET', `sales/${id}`)).statusCode).toBe(404);
  auth = { ...auth, role: 'accountant' };
  expect(await listed()).toHaveLength(1);
});

test('another company cannot see the sale or use its records', async () => {
  const kopi = await addItem({ price: '1000', code: 'none', kind: 'service' });
  const { id } = await sell([[kopi, '1', '1000']], [[cash, '1000']]);
  const theirs = { kopi, shift, cash };
  await newCompany();
  expect((await send('GET', 'sales')).json<{ items: Sale[] }>().items).toEqual([]);
  expect((await send('GET', `sales/${id}`)).statusCode).toBe(404);
  const own = await addItem({ price: '1000', code: 'none', kind: 'service' });
  expect((await trySale([[theirs.kopi, '1', '1000']], [[cash, '1000']])).statusCode).toBe(422);
  expect((await trySale([[own, '1', '1000']], [[theirs.cash, '1000']])).statusCode).toBe(422);
  const elsewhere = { ...body([[own, '1', '1000']], [[cash, '1000']]), shiftId: theirs.shift };
  expect((await send('POST', 'sales', elsewhere)).statusCode).toBe(422);
});

test('inactive items, registers and payment methods are refused', async () => {
  const kopi = await addItem({ price: '1000', code: 'none', kind: 'service' });
  for (const [table, id] of [['items', kopi], ['registers', till], ['payment_methods', cash]] as const) {
    await query(`UPDATE ${table} SET active = false WHERE id = '${id}'`);
    const refused = await trySale([[kopi, '1', '1000']], [[cash, '1000']]);
    expect(result(refused), table).toEqual([422, 'invalid_reference']);
    await query(`UPDATE ${table} SET active = true WHERE id = '${id}'`);
  }
});

// --- One transaction

test('a sale without enough stock leaves nothing behind', async () => {
  const [kopi, teh] = [
    await addItem({ price: '1000', code: 'none', stock: ['5', '500'] }),
    await addItem({ price: '1000', code: 'none', stock: ['1', '100'] }),
  ];
  const refused = await trySale([[kopi, '1', '1000'], [teh, '2', '1000']], [[cash, '3000']]);
  expect(result(refused)).toEqual([422, 'insufficient_stock']);
  expect(await stock()).toBe('6 @ 600');
  for (const table of ['sales', 'sale_lines', 'sale_payments', 'journal_entries']) {
    expect(await count(table), table).toBe(0);
  }
  // The number was not used up.
  expect((await sell([[kopi, '1', '1000']], [[cash, '1000']])).number).toMatch(/-0*1$/);
});

test('a repeated request sells once, also at the same moment', async () => {
  const kopi = await addItem({ price: '1000', code: 'none', stock: ['5', '500'] });
  const key = randomUUID();
  const sent = await Promise.all([1, 2, 3].map(() => trySale([[kopi, '1', '1000']], [[cash, '1000']], key)));
  const again = await trySale([[kopi, '1', '1000']], [[cash, '1000']], key);
  expect(again.statusCode).toBe(201);
  const ids = [...sent, again].filter((r) => r.statusCode === 201).map((r) => r.json<Sale>().id);
  expect(new Set(ids).size).toBe(1);
  expect(await count('sales')).toBe(1);
  expect(await stock()).toBe('4 @ 400');
  expect(result(await trySale([[kopi, '2', '1000']], [[cash, '2000']], key))[0]).toBe(409);
});

test('registers selling the same items at once never oversell or wait for each other', async () => {
  const [kopi, teh] = [
    await addItem({ price: '1000', code: 'none', stock: ['6', '600'] }),
    await addItem({ price: '1000', code: 'none', stock: ['6', '600'] }),
  ];
  const sent = await Promise.all(
    Array.from({ length: 10 }, (_, index) => {
      const lines: Line[] = [[kopi, '1', '1000'], [teh, '1', '1000']];
      return trySale(index % 2 ? lines : lines.reverse(), [[cash, '2000']]);
    }),
  );
  expect(sent.map(({ statusCode }) => statusCode).sort()).toEqual([
    ...Array.from({ length: 6 }, () => 201), ...Array.from({ length: 4 }, () => 422),
  ]);
  expect(await stock()).toBe('0 @ 0');
  expect(await ledger()).toMatchObject({ CASH: '12000', INVENTORY: '-1200', COGS: '1200' });
});

test('a posted sale cannot change', async () => {
  const kopi = await addItem({ price: '1000', code: 'none', kind: 'service' });
  await sell([[kopi, '1', '1000']], [[cash, '1000']]);
  for (const statement of [
    'UPDATE sales SET total = 1',
    "UPDATE sales SET number = 'X'",
    'DELETE FROM sales',
    'UPDATE sale_lines SET unit_cost = 1',
    'DELETE FROM sale_lines',
    'UPDATE sale_payments SET amount = 1',
    'DELETE FROM sale_payments',
  ]) {
    await expect(query(statement), statement).rejects.toThrow();
  }
  const logged = await inTenant((tx) => tx.select().from(auditLog));
  expect(logged).toMatchObject([{ action: 'post', entity: 'sales' }]);
});

test('random sales: the amounts add up, and the books match the sales and the stock', async () => {
  const names = ['plus10', 'with10', 'plusPpn', 'withPpn', 'none'] as const;
  const line = fc.record({
    code: fc.constantFrom(...names),
    kind: fc.constantFrom('stock' as const, 'service' as const),
    price: fc.integer({ min: 0, max: 200_000 }),
    // In quarters, such as 0.25 kg.
    quarters: fc.integer({ min: 1, max: 40 }),
    percent: fc.integer({ min: 0, max: 100 }),
  });
  const sale = fc.record({
    lines: fc.array(line, { minLength: 1, maxLength: 4 }),
    step: fc.constantFrom('0', '50', '100', '1000'),
    cardPercent: fc.constantFrom(0, 0, 40, 100),
  });
  await fc.assert(
    fc.property(fc.array(sale, { minLength: 1, maxLength: 3 }), async (all) => {
      await newCompany();
      let received = new Decimal(0);
      for (const { lines, step, cardPercent } of all) {
        await setStep(step);
        const sold: Line[] = [];
        let exact = new Decimal(0);
        for (const { code, kind, price, quarters, percent } of lines) {
          const value = 7 * quarters + 3;
          if (kind === 'stock') received = received.plus(value);
          const itemId = await addItem({
            price: String(price), code, kind,
            ...(kind === 'stock' && { stock: ['11', String(value)] as [string, string] }),
          });
          const qty = new Decimal(quarters).div(4);
          const full = qty.times(price).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
          const discount = full.times(percent).div(100).floor();
          sold.push([itemId, qty.toFixed(), String(price), discount.toFixed()]);
          // Worked out here in another way than in the app: the tax on what is left.
          const left = full.minus(discount);
          const base = code.endsWith('Ppn') ? left.times(11).div(12) : left;
          const rate = code.endsWith('Ppn') ? 12 : 10;
          exact = exact.plus(left);
          if (code.startsWith('plus')) {
            const rounded = base.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
            exact = exact.plus(rounded.times(rate).div(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP));
          }
        }
        const byCard = exact.times(cardPercent).div(100).floor();
        const open = exact.minus(byCard);
        const size = new Decimal(step);
        const byCash = step === '0' ? open : open.div(size).plus(0.5).floor().times(size);
        const payments: Paid[] = [];
        if (byCard.gt(0)) payments.push([card, byCard.toFixed()]);
        if (open.gt(0)) payments.push([cash, byCash.toFixed()]);
        const saved = await sell(sold, payments);
        expect(plain(saved.total)).toBe(byCard.plus(open.gt(0) ? byCash : 0).toFixed());
      }
      const [check] = await query<Record<string, string>>(`
        SELECT trim_scale(sum(subtotal))::text AS sales, trim_scale(sum(discount))::text AS discount,
          trim_scale(sum(tax))::text AS tax, trim_scale(-sum(rounding))::text AS rounding,
          trim_scale(sum(total))::text AS total,
          (SELECT trim_scale(sum(net_amount))::text FROM sale_lines) AS net,
          (SELECT trim_scale(sum(tax_amount))::text FROM sale_lines) AS line_tax,
          (SELECT trim_scale(coalesce(sum(total_value), 0))::text FROM stock_balances) AS stock,
          (SELECT trim_scale(coalesce(sum(debit - credit), 0))::text FROM journal_lines) AS books
        FROM sales`);
      if (!check) throw new Error('Nothing was read');
      const books = await ledger();
      const book = (role: string) => new Decimal(books[role] ?? 0);
      expect(check.books).toBe('0');
      expect(book('SALES').negated().toFixed()).toBe(check.sales);
      expect(book('SALES_DISCOUNT').toFixed()).toBe(check.discount);
      expect(book('TAX_OUT').negated().toFixed()).toBe(check.tax);
      expect(book('ROUNDING').toFixed()).toBe(check.rounding);
      expect(book('CASH').plus(book('CLEARING')).toFixed()).toBe(check.total);
      expect(check.line_tax).toBe(check.tax);
      expect(new Decimal(check.sales ?? 0).minus(check.discount ?? 0).toFixed()).toBe(check.net);
      // The stock in these tests came in without a journal entry.
      expect(received.plus(book('INVENTORY')).toFixed()).toBe(check.stock);
      expect(book('COGS').toFixed()).toBe(book('INVENTORY').negated().toFixed());
      await checkReports((path) => send('GET', path), [], ['Inventory']);
      await checkBooks(database.db, auth.tenantId, ['Inventory']);
    }),
    { numRuns: 25 },
  );
}, 60_000);

// --- Company settings

test('the owner sets the cash rounding, and every role can read it', async () => {
  const get = async () => (await send('GET', 'company-settings')).json<object>();
  const put = (cashRoundingStep: string, version: number) =>
    send('PUT', 'company-settings', { cashRoundingStep, version });
  expect(await get()).toMatchObject({ cashRoundingStep: '0.0000', decimals: 0, version: 1 });
  expect((await put('100', 1)).json()).toMatchObject({ cashRoundingStep: '100.0000', version: 2 });
  expect(result(await put('50', 1))).toEqual([409, 'stale_version']);
  for (const step of ['-1', '0.5', '1.000', 'x']) expect((await put(step, 2)).statusCode).toBe(400);
  const [log] = await inTenant((tx) => tx.select().from(auditLog));
  expect(log).toMatchObject({ entity: 'tenants', after: { cashRoundingStep: '100' } });
  for (const role of ['accountant', 'manager', 'cashier'] as const) {
    await as(role, async () => {
      expect(await get()).toMatchObject({ cashRoundingStep: '100.0000' });
      expect((await put('0', 2)).statusCode).toBe(403);
    });
  }
  // Another company is not affected.
  await newCompany();
  expect(await get()).toMatchObject({ cashRoundingStep: '0.0000' });
});

test('the owner sets what is on receipts, and every role can read it', async () => {
  const get = async () => (await send('GET', 'company-settings')).json<object>();
  const put = (change: object, version: number) => send('PUT', 'company-settings', { ...change, version });
  const empty = { address: null, phone: null, taxNumber: null, receiptNote: null };
  const details = {
    address: 'Jl. Merdeka 1\nBandung', phone: '+62 22-1234567', taxNumber: '01.234.567.8-901.000', receiptNote: 'Terima kasih',
  };
  expect(await get()).toMatchObject({ ...empty, version: 1 });
  expect((await put(details, 1)).json()).toMatchObject({ ...details, version: 2 });
  // Other settings stay when one changes.
  expect((await put({ cashRoundingStep: '100' }, 2)).json()).toMatchObject({ ...details, cashRoundingStep: '100.0000' });
  for (const wrong of [
    { address: '' }, { address: 'x'.repeat(301) }, { receiptNote: 'x'.repeat(301) }, { phone: 'telepon' }, { taxNumber: '<b>' },
  ]) {
    expect((await put(wrong, 3)).statusCode).toBe(400);
  }
  for (const role of ['accountant', 'manager', 'cashier'] as const) {
    await as(role, async () => {
      expect(await get()).toMatchObject(details);
      expect((await put(empty, 3)).statusCode).toBe(403);
    });
  }
  expect((await put(empty, 3)).json()).toMatchObject({ ...empty, cashRoundingStep: '100.0000' });
  for (const language of ['id', 'en']) {
    expect((await put({ language }, language === 'id' ? 4 : 5)).json()).toMatchObject({ language });
  }
  expect((await put({ language: 'fr' }, 6)).statusCode).toBe(400);
  // Another company is not affected.
  await put(details, 6);
  await newCompany();
  expect(await get()).toMatchObject(empty);
});

// --- Shifts and voids

const openShift = (openingCash: string, registerId = till, methodId = cash) =>
  send('POST', 'shifts', { registerId, methodId, openingCash });
const closeShift = (id: string, countedCash: string, version = 1, key?: string) =>
  send('POST', `shifts/${id}/close`, { countedCash, version }, key);
const voidSale = ({ id }: { id: string }, key?: string) => send('POST', `sales/${id}/void`, undefined, key);
const listShifts = async (filter = '') =>
  (await send('GET', `shifts${filter}`)).json<{ items: Shift[] }>().items;
/** Someone else who works for the same company. */
async function colleague(role: Role): Promise<Auth> {
  const { userId } = await createTenant(database.db);
  await query(`INSERT INTO memberships (tenant_id, created_by, user_id, role)
    VALUES ('${auth.tenantId}', '${auth.userId}', '${userId}', '${role}')`);
  return { ...auth, userId, role };
}
/** Closes the shift of the setup without a difference, and opens one with this much cash. */
async function restart(openingCash: string): Promise<void> {
  expect(result(await closeShift(shift, '0'))).toEqual([200, undefined]);
  const opened = await openShift(openingCash);
  expect(opened.statusCode, opened.body).toBe(201);
  shift = opened.json<Shift>().id;
}

test.each([
  // 100,000 at the start and 21,900 of cash sales. The card sale and the voided sale do not count.
  ['short', '119900', '-2000', { CASH: '19900', CASH_DIFF: '2000' }],
  ['over', '122900', '1000', { CASH: '22900', CASH_DIFF: '-1000' }],
  ['exact', '121900', '0', { CASH: '21900' }],
])('a shift that is %s', async (_name, counted, difference, money) => {
  await setStep('100');
  await restart('100000');
  const item = await addItem({ price: '19950', kind: 'service' });
  await sell([[item, '1', '19950']], [[cash, '21900']]);
  await sell([[item, '1', '19950']], [[card, '21945']]);
  const mistake = await sell([[item, '1', '19950']], [[cash, '21900']]);
  expect((await voidSale(mistake)).statusCode).toBe(201);

  // The cashier counts without seeing what is expected.
  expect(await listShifts('?open=true')).toMatchObject([
    { id: shift, registerName: 'Kasir 1', openingCash: '100000.0000', expectedCash: null, countedCash: null },
  ]);
  const closed = (await closeShift(shift, counted)).json<Shift>();
  expect([closed.expectedCash, closed.countedCash]).toEqual(['121900.0000', `${counted}.0000`]);
  expect(await ledger()).toEqual({
    ...money, CLEARING: '21945', ROUNDING: '45', SALES: '-39900', TAX_OUT: '-3990',
  });
  const entries = await query<{ memo: string }>(
    "SELECT memo FROM journal_entries WHERE source_type = 'shift_difference'",
  );
  expect(entries).toHaveLength(difference === '0' ? 0 : 1);
  if (entries[0]) expect(entries[0].memo).toMatch(/^Cash count of Kasir 1, .+@/);
  expect(await listShifts('?open=true')).toEqual([]);
});

test('a void puts back the money, the tax and the goods at the cost they left with', async () => {
  await setStep('100');
  const kopi = await addItem({ price: '19950', stock: ['4', '48000'] });
  const before = { stock: await stock(), ledger: await ledger() };
  const sale = await sell([[kopi, '3', '19950', '100']], [[card, '20000'], [cash, '45700']]);
  expect(sale.shiftOpen).toBe(true);
  // New stock changes the average cost, which must not change what comes back.
  await inTenant((tx) =>
    moveStock(tx, auth, 'test', [
      { sourceLineId: randomUUID(), itemId: kopi, warehouseId: shop, quantity: '1', value: '99000' },
    ]),
  );
  const response = await voidSale(sale);
  expect(response.statusCode, response.body).toBe(201);
  expect(response.json()).toMatchObject({
    status: 'posted', reversesId: sale.id, note: `Void of ${sale.number ?? ''}`, total: sale.total, lines: [], payments: [],
  });
  expect(response.json<Sale>().number).toMatch(/^VOID-\d{4}-000001$/);
  expect(before).toEqual({ stock: '4 @ 48000', ledger: {} });
  expect(await ledger()).toEqual({});
  expect(await stock()).toBe('5 @ 147000');
  expect((await send('GET', `sales/${sale.id}`)).json()).toMatchObject({
    status: 'reversed', reversedById: response.json<Sale>().id,
  });
  const logged = await inTenant((tx) => tx.select().from(auditLog));
  expect(logged.at(-1)).toMatchObject({ action: 'void', entity: 'sales', entityId: sale.id });
});

test('a sale is voided once, by a manager, while its shift is open', async () => {
  const kopi = await addItem({ price: '1000', code: 'none', stock: ['5', '500'] });
  const [first, second] = [
    await sell([[kopi, '1', '1000']], [[cash, '1000']]),
    await sell([[kopi, '1', '1000']], [[cash, '1000']]),
  ];
  for (const role of ['cashier', 'accountant'] as const) {
    expect((await as(role, () => voidSale(first))).statusCode).toBe(403);
  }
  const key = randomUUID();
  const sent = await Promise.all([voidSale(first, key), voidSale(first, key), voidSale(first), voidSale(first)]);
  expect(sent.map(({ statusCode }) => statusCode)).toEqual(expect.arrayContaining([201, 422]));
  expect(new Set(sent.filter(({ statusCode }) => statusCode === 201).map((r) => r.json<Sale>().id)).size).toBe(1);
  expect(await count("sales WHERE number LIKE 'VOID%'")).toBe(1);
  expect(await stock()).toBe('4 @ 400');
  const [reversal] = await query<{ id: string }>("SELECT id FROM sales WHERE number LIKE 'VOID%'");
  expect(result(await voidSale({ id: reversal?.id ?? '' }))).toEqual([422, 'not_reversible']);

  // A manager on another device, in the shift of someone else.
  const owner = auth;
  auth = await colleague('manager');
  expect((await voidSale(second)).statusCode).toBe(201);
  auth = owner;
  const third = await sell([[kopi, '1', '1000']], [[cash, '1000']]);
  await closeShift(shift, '1000');
  expect(result(await voidSale(third))).toEqual([422, 'shift_closed']);
  expect((await send('GET', `sales/${third.id}`)).json()).toMatchObject({ status: 'posted', shiftOpen: false });
  expect((await voidSale({ id: randomUUID() })).statusCode).toBe(404);
});

test('selling needs the seller’s own open shift, and its own cash drawer', async () => {
  const item = await addItem({ price: '1000', code: 'none', kind: 'service' });
  const trying = async (method = cash) => result(await trySale([[item, '1', '1000']], [[method, '1000']]));
  const [safe] = await query<{ id: string }>(`
    INSERT INTO payment_methods (tenant_id, created_by, name, kind, account_id)
    SELECT tenant_id, created_by, 'Brankas', 'cash', account_id FROM payment_methods WHERE id = '${cash}'
    RETURNING id`);
  expect(await trying(safe?.id)).toEqual([422, 'other_drawer']);
  const owner = auth;
  auth = await colleague('cashier');
  expect(await trying()).toEqual([422, 'no_shift']);
  auth = owner;
  await closeShift(shift, '0');
  expect(await trying()).toEqual([422, 'shift_closed']);
  shift = randomUUID();
  expect(await trying()).toEqual([422, 'no_shift']);
  expect(await count('sales')).toBe(0);
});

test('one open shift for each person and each register, also at the same moment', async () => {
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  const second = randomUUID();
  await inTenant((tx) =>
    tx.insert(registers).values({ ...owned, id: second, name: 'Kasir 2', warehouseId: shop }),
  );
  const mine = await openShift('0', second);
  expect(result(mine)).toEqual([409, 'shift_open']);
  expect(mine.json<{ message: string }>().message).toContain('at Kasir 1');
  auth = await colleague('cashier');
  const theirs = await openShift('0');
  expect(result(theirs)).toEqual([409, 'shift_open']);
  expect(theirs.json<{ message: string }>().message).toMatch(/^Kasir 1 has an open shift of .+@/);
  const sent = await Promise.all([1, 2, 3].map(() => openShift('0', second)));
  expect(sent.map(({ statusCode }) => statusCode).sort()).toEqual([201, 409, 409]);
  expect(result(await openShift('0', second, card))[0]).toBe(422);
  expect(await as('accountant', async () => (await openShift('0')).statusCode)).toBe(403);
});

test('a cashier closes and sees only their own shift, and a manager any', async () => {
  const owner = auth;
  const cashier = await colleague('cashier');
  auth = cashier;
  expect(await listShifts()).toEqual([]);
  expect((await closeShift(shift, '0')).statusCode).toBe(404);
  auth = await colleague('manager');
  expect(await listShifts()).toMatchObject([{ id: shift, userId: owner.userId }]);
  expect(result(await closeShift(shift, '0', 2))).toEqual([409, 'stale_version']);
  expect((await closeShift(shift, '-1')).statusCode).toBe(400);
  expect((await closeShift(shift, '0.5')).statusCode).toBe(400);
  const key = randomUUID();
  expect((await closeShift(shift, '500', 1, key)).statusCode).toBe(200);
  expect((await closeShift(shift, '500', 1, key)).statusCode).toBe(200);
  expect(result(await closeShift(shift, '500'))).toEqual([422, 'shift_closed']);
  expect(await ledger()).toEqual({ CASH: '500', CASH_DIFF: '-500' });
  auth = cashier;
  expect((await openShift('0')).statusCode).toBe(201);
  expect(await listShifts()).toMatchObject([{ userId: cashier.userId }]);
});

test('what an open shift uses stays as it is', async () => {
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  const store = randomUUID();
  await inTenant((tx) => tx.insert(warehouses).values({ ...owned, id: store, name: 'Gudang' }));
  const register = async (change: object) =>
    result(await app.inject({
      method: 'PATCH', url: `/api/v1/registers/${till}`,
      body: { name: 'Kasir 1', warehouseId: shop, active: true, version: 1, ...change },
    }));
  const method = async (change: object) =>
    result(await app.inject({
      method: 'PATCH', url: `/api/v1/payment-methods/${cash}`,
      body: { name: 'Laci', active: true, version: 1, ...change },
    }));
  expect(await register({ warehouseId: store })).toEqual([422, 'shift_open']);
  expect(await register({ active: false })).toEqual([422, 'shift_open']);
  expect(await method({ active: false })).toEqual([422, 'shift_open']);
  expect(await register({ name: 'Depan' })).toEqual([200, undefined]);
  await closeShift(shift, '0');
  expect(await register({ warehouseId: store, version: 2 })).toEqual([200, undefined]);
  expect(await method({ active: false })).toEqual([200, undefined]);
});

test('another company cannot see, use or close the shift', async () => {
  const theirs = { shift, till, cash };
  await newCompany();
  expect((await listShifts()).map(({ id }) => id)).toEqual([shift]);
  expect((await closeShift(theirs.shift, '0')).statusCode).toBe(404);
  await closeShift(shift, '0');
  expect((await openShift('0', theirs.till)).statusCode).toBe(422);
  expect((await openShift('0', till, theirs.cash)).statusCode).toBe(422);
});

test('a closed shift cannot change, and no shift can be deleted', async () => {
  await expect(query('DELETE FROM cash_shifts')).rejects.toThrow();
  await expect(query('UPDATE cash_shifts SET opening_cash = 5')).rejects.toThrow();
  await closeShift(shift, '0');
  await expect(query('UPDATE cash_shifts SET counted_cash = 5')).rejects.toThrow();
  await expect(
    query('UPDATE cash_shifts SET closed_at = NULL, counted_cash = NULL, expected_cash = NULL'),
  ).rejects.toThrow();
});

test('closing while selling and voiding: the count includes exactly what was saved', async () => {
  const item = await addItem({ price: '1000', code: 'none', stock: ['50', '5000'] });
  for (let round = 0; round < 4; round += 1) {
    const early = await sell([[item, '1', '1000']], [[cash, '1000']]);
    const [closing] = await Promise.all([
      closeShift(shift, '0'),
      ...[1, 2, 3].map(() => trySale([[item, '1', '1000']], [[cash, '1000']])),
      voidSale(early),
    ]);
    const { expectedCash } = closing.json<Shift>();
    const [saved] = await query<{ cash: string }>(`
      SELECT coalesce(sum(total), 0)::numeric(19,4)::text AS cash FROM sales
      WHERE shift_id = '${shift}' AND status = 'posted' AND reverses_id IS NULL`);
    expect(expectedCash).toBe(saved?.cash);
    // Everything in the drawer was counted as missing, so the books have no cash either.
    expect((await ledger()).CASH).toBeUndefined();
    shift = (await openShift('0')).json<Shift>().id;
  }
});

test('random trading days: the cash in the books is what was counted, and voids leave no trace', async () => {
  const step = fc.record({
    kind: fc.constantFrom('sell', 'sell', 'sell', 'void', 'close'),
    price: fc.integer({ min: 1, max: 50_000 }),
    cardShare: fc.constantFrom(0, 0, 50, 100),
    off: fc.integer({ min: -3000, max: 3000 }),
  });
  await fc.assert(
    fc.property(fc.array(step, { minLength: 4, maxLength: 12 }), async (steps) => {
      await newCompany();
      await setStep('100');
      const goods = await addItem({ price: '1', stock: ['100', '123457'] });
      let [opening, drawer, books, open] = [0, 0, 0, [] as Sale[]];
      const closeNow = async (off: number) => {
        const counted = Math.max(drawer + off, 0);
        const closed = (await closeShift(shift, String(counted))).json<Shift>();
        expect(Number(closed.expectedCash)).toBe(drawer);
        books += counted - opening;
        [opening, drawer, open] = [counted, counted, []];
        shift = (await openShift(String(counted))).json<Shift>().id;
      };
      for (const { kind, price, cardShare, off } of steps) {
        if (kind === 'sell') {
          const exact = price + Math.floor((price * 10 + 50) / 100);
          const byCard = Math.floor((exact * cardShare) / 100);
          const rest = exact - byCard;
          const byCash = Math.floor((rest + 50) / 100) * 100;
          const payments: Paid[] = [];
          if (byCard > 0) payments.push([card, String(byCard)]);
          if (rest > 0) payments.push([cash, String(byCash)]);
          open.push(await sell([[goods, '1', String(price)]], payments));
          if (rest > 0) drawer += byCash;
        } else if (kind === 'void') {
          const last = open.pop();
          if (!last) continue;
          expect((await voidSale(last)).statusCode).toBe(201);
          drawer -= Number(last.payments.find(({ methodId }) => methodId === cash)?.amount ?? 0);
        } else await closeNow(off);
      }
      await closeNow(0);
      const [check] = await query<Record<string, string>>(`
        SELECT coalesce(sum(subtotal), 0)::int::text AS sales, coalesce(sum(tax), 0)::int::text AS tax,
          count(*)::text AS sold FROM sales WHERE status = 'posted' AND reverses_id IS NULL`);
      const balances = await ledger();
      const book = (role: string) => Number(balances[role] ?? 0);
      expect(book('CASH')).toBe(books);
      expect(String(0 - book('SALES'))).toBe(check?.sales);
      expect(String(0 - book('TAX_OUT'))).toBe(check?.tax);
      const [left] = await query<{ q: string; v: string }>(
        'SELECT quantity::int::text AS q, total_value::int::text AS v FROM stock_balances');
      expect(left?.q).toBe(String(100 - Number(check?.sold)));
      expect(Number(left?.v)).toBe(123457 + book('INVENTORY'));
    }),
    { numRuns: 15 },
  );
}, 60_000);

// --- Settlements

let bank: string;
const useBank = async () => {
  const [account] = await query<{ id: string }>(
    "SELECT account_id AS id FROM account_roles WHERE role = 'BANK'",
  );
  bank = account?.id ?? '';
  const [day] = await query<{ d: string }>(
    "SELECT (now() AT TIME ZONE timezone)::date::text AS d FROM tenants WHERE id = current_setting('app.tenant_id')::uuid",
  );
  return day?.d ?? '';
};
const unsettled = async (methodId = card) =>
  (await send('GET', `settlements/unsettled?methodId=${methodId}`)).json<{ items: Unsettled[] }>().items;
const settle = (paymentIds: string[], fee: string, date: string, change: object = {}, key?: string) =>
  send('POST', 'settlements', { methodId: card, bankAccountId: bank, date, fee, paymentIds, ...change }, key);

test('a payout clears its payments, and the difference is the fee', async () => {
  const date = await useBank();
  const item = await addItem({ price: '100000', code: 'none', kind: 'service' });
  await sell([[item, '1', '100000']], [[card, '100000']]);
  const mixed = await sell([[item, '1', '100000']], [[card, '30000'], [cash, '70000']]);
  await sell([[item, '1', '100000']], [[card, '100000']]);
  const open = await unsettled();
  expect(open.map(({ amount }) => plain(amount))).toEqual(['100000', '30000', '100000']);
  expect(open[1]).toMatchObject({ saleNumber: mixed.number, docDate: date });

  const ids = open.slice(0, 2).map(({ id }) => id);
  const response = await settle(ids, '910', date);
  expect(response.statusCode, response.body).toBe(201);
  const payout = response.json<Settlement>();
  expect(payout).toMatchObject({
    methodName: 'QR', gross: '130000.0000', fee: '910.0000', net: '129090.0000', status: 'posted',
  });
  expect(payout.number).toMatch(/^STL-\d{4}-000001$/);
  const after = { CASH: '70000', CLEARING: '100000', BANK: '129090', FEES: '910', SALES: '-300000' };
  expect(await ledger()).toEqual(after);
  expect((await unsettled()).map(({ id }) => id)).toEqual([open[2]?.id]);

  // Not a second time, alone or with others, and a settled sale is not voided.
  expect(result(await settle(open.map(({ id }) => id), '0', date))).toEqual([409, 'not_open']);
  expect(result(await voidSale(mixed))).toEqual([422, 'settled']);
  expect(await ledger()).toEqual(after);

  const reversal = await send('POST', `settlements/${payout.id}/reverse`, {});
  expect(reversal.json()).toMatchObject({ reversesId: payout.id, note: `Reversal of ${payout.number ?? ''}` });
  expect(await ledger()).toEqual({ CASH: '70000', CLEARING: '230000', SALES: '-300000' });
  expect(await unsettled()).toEqual(open);
  expect(result(await send('POST', `settlements/${payout.id}/reverse`, {}))).toEqual([422, 'not_reversible']);
  expect((await voidSale(mixed)).statusCode).toBe(201);
  expect((await unsettled()).map(({ id }) => id)).toEqual([open[0]?.id, open[2]?.id]);
  expect(result(await settle([open[1]?.id ?? ''], '0', date))).toEqual([409, 'not_open']);
  // Everything that is left, without a fee: Clearing is empty.
  expect((await settle([open[0]?.id ?? '', open[2]?.id ?? ''], '0', date)).statusCode).toBe(201);
  expect(await ledger()).toEqual({ BANK: '200000', SALES: '-200000' });
});

test('a settlement that does not fit is refused', async () => {
  const date = await useBank();
  const item = await addItem({ price: '1000', code: 'none', kind: 'service' });
  await sell([[item, '2', '1000']], [[card, '1000'], [cash, '1000']]);
  const [open] = await unsettled();
  const ids = [open?.id ?? ''];
  const accounts = await query<{ role: string; id: string }>('SELECT role, account_id AS id FROM account_roles');
  const inHand = accounts.find(({ role }) => role === 'CASH')?.id;
  expect(result(await settle(ids, '1001', date))).toEqual([422, 'wrong_amount']);
  expect(result(await settle(ids, '0', '2020-01-01'))).toEqual([422, 'invalid_date']);
  expect(result(await settle(ids, '0', date, { methodId: cash }))).toEqual([422, 'invalid_reference']);
  expect(result(await settle(ids, '0', date, { bankAccountId: inHand }))).toEqual([422, 'invalid_account']);
  expect(result(await settle([randomUUID()], '0', date))).toEqual([409, 'not_open']);
  const [byCash] = await query<{ id: string }>(`SELECT id FROM sale_payments WHERE method_id = '${cash}'`);
  expect(result(await settle([byCash?.id ?? ''], '0', date))).toEqual([409, 'not_open']);
  for (const [paymentIds, fee] of [[[], '0'], [[...ids, ...ids], '0'], [ids, '-1'], [ids, '0.5']] as const) {
    expect((await settle([...paymentIds], fee, date)).statusCode).toBe(400);
  }
  for (const role of ['manager', 'cashier'] as const) {
    expect((await as(role, () => settle(ids, '0', date))).statusCode).toBe(403);
    expect((await as(role, () => send('GET', 'settlements'))).statusCode).toBe(403);
  }
  // The whole payment can be kept as a fee.
  expect((await as('accountant', () => settle(ids, '1000', date))).statusCode).toBe(201);
  expect(await ledger()).toEqual({ CASH: '1000', FEES: '1000', SALES: '-2000' });

  const settled = (await send('GET', 'settlements')).json<{ items: Settlement[] }>().items;
  expect(settled).toHaveLength(1);
  await newCompany();
  await useBank();
  expect((await send('GET', 'settlements')).json<{ items: Settlement[] }>().items).toEqual([]);
  expect(result(await settle(ids, '0', date))).toEqual([409, 'not_open']);
  expect((await send('POST', `settlements/${settled[0]?.id ?? ''}/reverse`, {})).statusCode).toBe(404);
});

test('settling and voiding at once: each payment ends in one place', async () => {
  const date = await useBank();
  const item = await addItem({ price: '1000', code: 'none', kind: 'service' });
  for (let round = 0; round < 5; round += 1) {
    const sales = [
      await sell([[item, '1', '1000']], [[card, '1000']]),
      await sell([[item, '1', '1000']], [[card, '600'], [card, '400']]),
    ];
    const ids = (await unsettled()).map(({ id }) => id);
    const key = randomUUID();
    const sent = await Promise.all([
      settle(ids, '10', date, {}, key),
      ...sales.map((sale) => voidSale(sale)),
      settle([...ids].reverse(), '10', date),
      settle(ids, '10', date, {}, key),
    ]);
    for (const { statusCode } of sent) expect([201, 409, 422]).toContain(statusCode);
    const waiting = Decimal.sum(0, ...(await unsettled()).map(({ amount }) => amount));
    expect((await ledger()).CLEARING ?? '0').toBe(waiting.toFixed());
    // The rest, so the next round starts empty.
    const rest = (await unsettled()).map(({ id }) => id);
    if (rest.length > 0) expect((await settle(rest, '0', date)).statusCode).toBe(201);
    expect((await ledger()).CLEARING).toBeUndefined();
  }
});

test('a posted payment changes only in what settled it', async () => {
  const date = await useBank();
  const item = await addItem({ price: '1000', code: 'none', kind: 'service' });
  await sell([[item, '1', '1000']], [[card, '1000']]);
  const [open] = await unsettled();
  await settle([open?.id ?? ''], '0', date);
  for (const statement of [
    'UPDATE sale_payments SET amount = 1',
    "UPDATE sale_payments SET settlement_id = NULL, reference = 'x'",
    'DELETE FROM sale_payments',
    'UPDATE settlements SET fee = 1',
    "UPDATE settlements SET number = 'X'",
    'DELETE FROM settlements',
  ]) {
    await expect(query(statement), statement).rejects.toThrow();
  }
});

// --- Returns

/** Drafts a return of lines of a sale, by their position. */
async function draftReturn(sale: Sale, back: [line: number, qty: string, damaged?: true][], change: object = {}) {
  const ids = await query<{ id: string }>(`SELECT id FROM sale_lines WHERE parent_id = '${sale.id}' ORDER BY line_no`);
  return send('POST', 'sales-returns', {
    saleId: sale.id,
    shiftId: shift,
    lines: back.map(([line, qty, damaged]) => ({ saleLineId: ids[line]?.id, qty, restock: !damaged })),
    ...change,
  });
}
const approve = ({ id, version }: SalesReturn, key?: string) =>
  send('POST', `sales-returns/${id}/post`, { version }, key);
async function giveBack(...draft: Parameters<typeof draftReturn>): Promise<SalesReturn> {
  const drafted = await draftReturn(...draft);
  expect(drafted.statusCode, drafted.body).toBe(201);
  const posted = await approve(drafted.json<SalesReturn>());
  expect(posted.statusCode, posted.body).toBe(200);
  return posted.json<SalesReturn>();
}
const undoReturn = ({ id }: SalesReturn, key?: string) => send('POST', `sales-returns/${id}/reverse`, undefined, key);
const refundsOf = ({ refunds }: SalesReturn) => refunds.map(({ methodName, amount }) => [methodName, plain(amount)]);
const restock = (itemId: string, quantity: string, value: string) =>
  inTenant((tx) =>
    moveStock(tx, auth, 'test', [{ sourceLineId: randomUUID(), itemId, warehouseId: shop, quantity, value }]),
  );

test('golden step 4: goods come back at the cost they left with', async () => {
  const kopi = await addItem({ price: '20000', stock: ['20', '220000'] });
  const sale = await sell([[kopi, '5', '20000']], [[cash, '110000']]);
  const back = await giveBack(sale, [[0, '1']]);
  expect(back).toMatchObject({
    status: 'posted', saleNumber: sale.number, registerName: 'Kasir 1', subtotal: '20000.0000', tax: '2000.0000',
    rounding: '0.0000', total: '22000.0000', customerName: null,
  });
  expect(Date.parse(back.postedAt ?? '')).toBeGreaterThan(0);
  expect(back.number).toMatch(/^RET-\d{4}-000001$/);
  expect(refundsOf(back)).toEqual([['Laci', '22000']]);
  expect(await stock()).toBe('16 @ 176000');
  expect(await ledger()).toEqual({
    CASH: '88000', SALES: '-100000', SALES_RETURN: '20000', TAX_OUT: '-8000', COGS: '44000', INVENTORY: '-44000',
  });
});

test('the original cost comes back, also when the average cost has changed', async () => {
  const kopi = await addItem({ price: '1000', code: 'none', stock: ['3', '100'] });
  const sale = await sell([[kopi, '3', '1000']], [[cash, '3000']]);
  await restock(kopi, '1', '9000');
  // 100 for 3 units comes back as 33, 34 and 33.
  for (const expected of ['2 @ 9033', '3 @ 9067', '4 @ 9100']) {
    await giveBack(sale, [[0, '1']]);
    expect(await stock()).toBe(expected);
  }
  expect(await ledger()).toEqual({ SALES: '-3000', SALES_RETURN: '3000' });
});

test('damaged goods are put back and written off to shrinkage', async () => {
  const kopi = await addItem({ price: '20000', code: 'none', stock: ['5', '55000'] });
  const sale = await sell([[kopi, '4', '20000']], [[cash, '80000']]);
  await giveBack(sale, [[0, '2', true]]);
  expect(await stock()).toBe('1 @ 11000');
  expect(await ledger()).toEqual({
    CASH: '40000', SALES: '-80000', SALES_RETURN: '40000', COGS: '22000', SHRINKAGE: '22000', INVENTORY: '-44000',
  });
  // At another average cost: 1 @ 11,000 and 1 @ 1,000 with 1 back at 11,000 is 7,667 each.
  await restock(kopi, '1', '1000');
  const back = await giveBack(sale, [[0, '1', true]]);
  expect(await stock()).toBe('2 @ 15333');
  expect((await ledger()).SHRINKAGE).toBe('29667');
  expect((await undoReturn(back)).statusCode).toBe(201);
  expect(await stock()).toBe('2 @ 12000');
  expect((await ledger()).SHRINKAGE).toBe('22000');
});

test('a discount, tax and cash rounding come back as they were charged, in parts or at once', async () => {
  await setStep('100');
  const kopi = await addItem({ price: '19950', stock: ['9', '99999'] });
  const line: Line = [kopi, '3', '19950', '1000'];
  // 59,850 less 1,000 is 58,850, with 5,885 tax 64,735, which is 64,700 in cash.
  const [first, second] = [await sell([line], [[cash, '64700']]), await sell([line], [[cash, '64700']])];
  const whole = await giveBack(first, [[0, '3']]);
  expect([whole.subtotal, whole.tax, whole.rounding, whole.total].map(plain)).toEqual(['58850', '5885', '-35', '64700']);
  const parts = [];
  for (let n = 0; n < 3; n += 1) parts.push(await giveBack(second, [[0, '1']]));
  // Together 21,579 (rounds to 21,600), then 43,156 (43,200), then 64,735 (64,700).
  expect(parts.map(({ total }) => plain(total))).toEqual(['21600', '21600', '21500']);
  const books = await ledger();
  expect(books).toEqual({ SALES: '-119700', SALES_DISCOUNT: '2000', SALES_RETURN: '117700' });
  expect(await stock()).toBe('9 @ 99999');
});

test('everything that was paid comes back, also after the cash rounding was changed', async () => {
  await setStep('100');
  const item = await addItem({ price: '1049', code: 'none', kind: 'service' });
  const sale = await sell([[item, '2', '1049']], [[cash, '2100']]);
  await setStep('500');
  // 1,049 is now 1,000 in cash. The rest is what is left of the 2,100, not rounded again.
  expect(refundsOf(await giveBack(sale, [[0, '1']]))).toEqual([['Laci', '1000']]);
  expect(refundsOf(await giveBack(sale, [[0, '1']]))).toEqual([['Laci', '1100']]);
  expect(await ledger()).toEqual({ SALES: '-2098', SALES_RETURN: '2098' });
});

test('a refund goes the way the sale was paid, and never more by any of them', async () => {
  const item = await addItem({ price: '25000', code: 'none', kind: 'service' });
  const sale = await sell([[item, '4', '25000']], [[card, '30000'], [cash, '70000']]);
  const byCard = await giveBack(sale, [[0, '1']]);
  expect(refundsOf(byCard)).toEqual([['QR', '25000']]);
  const mixed = await giveBack(sale, [[0, '1']]);
  expect(refundsOf(mixed)).toEqual([['QR', '5000'], ['Laci', '20000']]);
  const byCash = await giveBack(sale, [[0, '2']], { refundMethodId: cash });
  expect(refundsOf(byCash)).toEqual([['Laci', '50000']]);
  expect(await ledger()).toEqual({ SALES: '-100000', SALES_RETURN: '100000' });

  const other = await sell([[item, '1', '25000']], [[card, '10000'], [cash, '15000']]);
  expect(refundsOf(await giveBack(other, [[0, '1']], { refundMethodId: cash }))).toEqual([['Laci', '15000'], ['QR', '10000']]);
  const cardOnly = await sell([[item, '1', '25000']], [[card, '25000']]);
  expect(result(await draftReturn(cardOnly, [[0, '1']], { refundMethodId: cash }))).toEqual([422, 'invalid_reference']);
});

test('something that was free, or rounded down to nothing, comes back without money', async () => {
  await setStep('100');
  const [free, tiny] = [
    await addItem({ price: '0', code: 'none', kind: 'service' }),
    await addItem({ price: '49', code: 'none', stock: ['1', '10'] }),
  ];
  const gift = await sell([[free, '1', '0']], []);
  const back = await giveBack(gift, [[0, '1']]);
  expect([back.refunds, plain(back.total)]).toEqual([[], '0']);
  expect((await undoReturn(back)).statusCode).toBe(201);
  const small = await giveBack(await sell([[tiny, '1', '49']], [[cash, '0']]), [[0, '1']]);
  expect([small.refunds, plain(small.rounding)]).toEqual([[], '-49']);
  expect(await ledger()).toEqual({ SALES: '-49', SALES_RETURN: '49' });
  expect(await stock()).toBe('1 @ 10');
});

test('no more comes back than was sold, also at the same moment', async () => {
  const kopi = await addItem({ price: '1000', code: 'none', stock: ['10', '5000'] });
  const sale = await sell([[kopi, '2', '1000'], [kopi, '1', '1000']], [[cash, '3000']]);
  const over = await draftReturn(sale, [[0, '3']]);
  expect(result(over)).toEqual([422, 'over_returned']);
  expect(over.json<{ message: string }>().message).toBe('Only 2 of Item 1000 can still come back');
  expect((await draftReturn(sale, [[0, '0']])).statusCode).toBe(400);
  expect((await draftReturn(sale, [[0, '1'], [0, '1']])).statusCode).toBe(400);
  expect(result(await draftReturn(sale, [[0, '1']], { saleId: (await sell([[kopi, '1', '1000']], [[cash, '1000']])).id })))
    .toEqual([422, 'invalid_reference']);

  // Drafts hold nothing back. Only one of these can be approved, and only once.
  const drafts = [];
  for (let n = 0; n < 3; n += 1) drafts.push((await draftReturn(sale, [[0, '2']])).json<SalesReturn>());
  const [one, two, three] = drafts as [SalesReturn, SalesReturn, SalesReturn];
  const key = randomUUID();
  const sent = await Promise.all([approve(one, key), approve(one, key), approve(two), approve(three)]);
  for (const { statusCode } of sent) expect([200, 422]).toContain(statusCode);
  const ids = sent.filter(({ statusCode }) => statusCode === 200).map((r) => r.json<SalesReturn>().id);
  expect(new Set(ids).size).toBe(1);
  expect(await stock()).toBe('8 @ 4000');
  expect((await ledger()).SALES_RETURN).toBe('2000');
  const left = (await send('GET', `sales-returns/returnable?saleId=${sale.id}`)).json<{ items: { openQty: string }[] }>();
  expect(left.items.map(({ openQty }) => plain(openQty))).toEqual(['1']);
});

test('a cashier drafts, and only an owner or manager approves', async () => {
  const item = await addItem({ price: '1000', code: 'none', kind: 'service' });
  const owner = auth;
  const [ownerShift, theirSale] = [shift, await sell([[item, '1', '1000']], [[cash, '1000']])];
  auth = await colleague('cashier');
  const cashier = auth;
  await inTenant((tx) =>
    tx.insert(registers).values({ tenantId: auth.tenantId, createdBy: auth.userId, name: 'Kasir 2', warehouseId: shop }),
  );
  const [second] = await query<{ id: string }>("SELECT id FROM registers WHERE name = 'Kasir 2'");
  shift = (await openShift('0', second?.id)).json<Shift>().id;
  const sale = await sell([[item, '2', '1000']], [[cash, '2000']]);

  expect((await draftReturn(theirSale, [[0, '1']])).statusCode).toBe(404);
  expect(result(await draftReturn(sale, [[0, '1']], { shiftId: ownerShift }))).toEqual([422, 'no_shift']);
  const draft = (await draftReturn(sale, [[0, '2']], { note: 'rusak' })).json<SalesReturn>();
  expect(draft).toMatchObject({ status: 'draft', number: null, total: '2000.0000', shiftOpen: true });
  expect((await approve(draft)).statusCode).toBe(403);
  const [line] = draft.lines;
  const patch = (change: object, version = draft.version) =>
    app.inject({
      method: 'PATCH', url: `/api/v1/sales-returns/${draft.id}`,
      body: { shiftId: shift, lines: [{ saleLineId: line?.saleLineId, qty: '1', restock: true }], version, ...change },
    });
  const edited = await patch({});
  expect(edited.json()).toMatchObject({ total: '1000.0000', version: 2, note: null, refunds: [{ amount: '1000.0000' }] });
  expect(result(await patch({}))).toEqual([409, 'stale_version']);
  expect(await ledger()).toEqual({ CASH: '3000', SALES: '-3000' });

  auth = { ...owner, role: 'accountant' };
  expect((await draftReturn(sale, [[0, '1']])).statusCode).toBe(403);
  expect((await send('GET', 'sales-returns')).json<{ items: object[] }>().items).toHaveLength(1);
  auth = await colleague('manager');
  expect(result(await approve(draft))).toEqual([409, 'stale_version']);
  const posted = await approve({ ...draft, version: 2 });
  expect(posted.statusCode, posted.body).toBe(200);
  expect(result(await approve(posted.json<SalesReturn>()))).toEqual([422, 'not_draft']);
  expect(result(await patch({}, 3))).toEqual([422, 'not_draft']);
  // The cash came out of the drawer of the cashier.
  const closed = (await closeShift(shift, '1000')).json<Shift>();
  expect(closed.expectedCash).toBe('1000.0000');
  expect((await closeShift(ownerShift, '1000')).json<Shift>().expectedCash).toBe('1000.0000');

  auth = await colleague('cashier');
  expect((await send('GET', 'sales-returns')).json<{ items: object[] }>().items).toEqual([]);
  auth = cashier;
  expect((await send('GET', 'sales-returns')).json<{ items: object[] }>().items).toHaveLength(1);
});

test('a return needs an open shift, and may be of a sale from an earlier one', async () => {
  const kopi = await addItem({ price: '1000', code: 'none', stock: ['5', '500'] });
  const sale = await sell([[kopi, '3', '1000']], [[cash, '3000']]);
  const draft = (await draftReturn(sale, [[0, '1']])).json<SalesReturn>();
  await closeShift(shift, '3000');
  expect(result(await approve(draft))).toEqual([422, 'shift_closed']);
  expect(result(await draftReturn(sale, [[0, '1']]))).toEqual([422, 'shift_closed']);
  shift = (await openShift('3000')).json<Shift>().id;
  const back = await giveBack(sale, [[0, '1']]);
  expect((await closeShift(shift, '2000')).json<Shift>().expectedCash).toBe('2000.0000');
  // As with a void, this cannot be undone after the cash was counted.
  expect(result(await undoReturn(back))).toEqual([422, 'shift_closed']);
  expect(await ledger()).toMatchObject({ CASH: '2000', SALES_RETURN: '1000' });
});

test('goods come back into the warehouse of the register that takes them', async () => {
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  const [branch, desk] = [randomUUID(), randomUUID()];
  await inTenant(async (tx) => {
    await tx.insert(warehouses).values({ ...owned, id: branch, name: 'Cabang' });
    await tx.insert(registers).values({ ...owned, id: desk, name: 'Kasir Cabang', warehouseId: branch });
  });
  const kopi = await addItem({ price: '1000', code: 'none', stock: ['2', '700'] });
  const sale = await sell([[kopi, '1', '1000']], [[cash, '1000']]);
  await closeShift(shift, '1000');
  shift = (await openShift('1000', desk)).json<Shift>().id;
  await giveBack(sale, [[0, '1']]);
  const rows = await query<{ s: string }>(`SELECT w.name || ' ' || trim_scale(quantity) || ' @ ' || trim_scale(total_value) AS s
    FROM stock_balances b JOIN warehouses w ON w.id = b.warehouse_id ORDER BY 1`);
  expect(rows.map(({ s }) => s)).toEqual(['Cabang 1 @ 350', 'Toko 1 @ 350']);
});

test('reversing a return takes everything back, once', async () => {
  const kopi = await addItem({ price: '19950', stock: ['4', '48001'] });
  const sale = await sell([[kopi, '3', '19950']], [[card, '65835']]);
  const before = { stock: await stock(), ledger: await ledger() };
  const back = await giveBack(sale, [[0, '1']]);
  expect(result(await voidSale(sale))).toEqual([422, 'returned']);
  for (const role of ['cashier', 'accountant'] as const) {
    expect((await as(role, () => undoReturn(back))).statusCode).toBe(403);
  }
  const key = randomUUID();
  const sent = await Promise.all([undoReturn(back, key), undoReturn(back, key), undoReturn(back)]);
  expect(sent.map(({ statusCode }) => statusCode)).toEqual(expect.arrayContaining([201, 422]));
  expect(await count("sales_returns WHERE number LIKE 'RET%'")).toBe(2);
  expect({ stock: await stock(), ledger: await ledger() }).toEqual(before);
  // Any of the three can be first.
  expect(sent.find(({ statusCode }) => statusCode === 201)?.json()).toMatchObject({ reversesId: back.id, note: `Reversal of ${back.number ?? ''}`, lines: [] });
  // Nothing came back, so it can still be returned, or voided.
  await undoReturn(await giveBack(sale, [[0, '3']]));
  expect((await voidSale(sale)).statusCode).toBe(201);
  expect(await ledger()).toEqual({});
  expect(result(await draftReturn(sale, [[0, '1']]))).toEqual([422, 'invalid_reference']);

  // Goods that were sold again are not there to take out.
  const again = await sell([[kopi, '4', '19950']], [[card, '87780']]);
  const returned = await giveBack(again, [[0, '1']]);
  await sell([[kopi, '1', '19950']], [[card, '21945']]);
  expect(result(await undoReturn(returned))).toEqual([422, 'insufficient_stock']);
});

test('a card refund lowers the next payout', async () => {
  const date = await useBank();
  const item = await addItem({ price: '10000', code: 'none', kind: 'service' });
  const first = await sell([[item, '3', '10000']], [[card, '30000']]);
  await settle((await unsettled()).map(({ id }) => id), '0', date);
  // A settled sale is not voided, but its goods can come back.
  const back = await giveBack(first, [[0, '1']]);
  const [refund] = await unsettled();
  expect(refund).toMatchObject({ saleNumber: back.number, amount: '-10000.0000', reference: null });
  expect(result(await settle([refund?.id ?? ''], '0', date))).toEqual([422, 'wrong_amount']);
  // Nor can a payout of nothing be settled.
  const same = await sell([[item, '1', '10000']], [[card, '10000']]);
  expect(result(await settle((await unsettled()).map(({ id }) => id), '0', date))).toEqual([422, 'wrong_amount']);
  expect((await voidSale(same)).statusCode).toBe(201);
  await sell([[item, '4', '10000']], [[card, '40000']]);
  const open = await unsettled();
  expect(open.map(({ amount }) => plain(amount))).toEqual(['40000', '-10000']);
  const payout = (await settle(open.map(({ id }) => id), '300', date)).json<Settlement>();
  expect(payout).toMatchObject({ gross: '30000.0000', net: '29700.0000' });
  expect(await ledger()).toEqual({ BANK: '59700', FEES: '300', SALES: '-70000', SALES_RETURN: '10000' });
  expect(await unsettled()).toEqual([]);
  expect(result(await undoReturn(back))).toEqual([422, 'settled']);
  await send('POST', `settlements/${payout.id}/reverse`, {});
  expect(await unsettled()).toEqual(open);
  expect((await undoReturn(back)).statusCode).toBe(201);
  expect((await unsettled()).map(({ amount }) => plain(amount))).toEqual(['40000']);
});

test('another company cannot see, use or approve the return', async () => {
  const item = await addItem({ price: '1000', code: 'none', kind: 'service' });
  const sale = await sell([[item, '1', '1000']], [[cash, '1000']]);
  const draft = (await draftReturn(sale, [[0, '1']])).json<SalesReturn>();
  const theirs = shift;
  await newCompany();
  expect((await send('GET', 'sales-returns')).json()).toEqual({ items: [], nextCursor: null });
  expect((await send('GET', `sales-returns/returnable?saleId=${sale.id}`)).statusCode).toBe(404);
  expect((await approve(draft)).statusCode).toBe(404);
  const lines = [{ saleLineId: draft.lines[0]?.saleLineId, qty: '1', restock: true }];
  expect((await send('POST', 'sales-returns', { saleId: sale.id, shiftId: shift, lines })).statusCode).toBe(404);
  const own = await sell([[await addItem({ price: '1', code: 'none', kind: 'service' }), '1', '1']], [[cash, '1']]);
  expect(result(await send('POST', 'sales-returns', { saleId: own.id, shiftId: theirs, lines }))).toEqual([422, 'no_shift']);
  expect(result(await send('POST', 'sales-returns', { saleId: own.id, shiftId: shift, lines }))).toEqual([422, 'invalid_reference']);
});

test('an approved return cannot change', async () => {
  const kopi = await addItem({ price: '1000', code: 'none', stock: ['5', '500'] });
  await giveBack(await sell([[kopi, '1', '1000']], [[card, '1000']]), [[0, '1']]);
  for (const statement of [
    'UPDATE sales_returns SET total = 1, subtotal = 1',
    'DELETE FROM sales_returns',
    'UPDATE sales_return_lines SET cost = 1',
    'DELETE FROM sales_return_lines',
    'UPDATE sales_return_refunds SET amount = 1',
    'DELETE FROM sales_return_refunds',
  ]) {
    await expect(query(statement), statement).rejects.toThrow();
  }
});

test('returning, voiding, settling and closing at once keep the books right', async () => {
  const date = await useBank();
  const kopi = await addItem({ price: '1000', code: 'none', stock: ['100', '33333'] });
  for (let round = 0; round < 5; round += 1) {
    const sales = [
      await sell([[kopi, '2', '1000']], [[card, '2000']]),
      await sell([[kopi, '2', '1000']], [[cash, '1500'], [card, '500']]),
    ] as const;
    const drafts = [];
    for (const sale of sales) {
      for (const damaged of [undefined, true] as const) {
        drafts.push((await draftReturn(sale, [damaged ? [0, '1', damaged] : [0, '1']])).json<SalesReturn>());
      }
    }
    const sent = await Promise.all([
      ...drafts.map((draft) => approve(draft)),
      ...sales.map((sale) => voidSale(sale)),
      settle((await unsettled()).map(({ id }) => id), '0', date),
      closeShift(shift, '0'),
    ]);
    for (const { statusCode, body: said } of sent) expect([200, 201, 409, 422], said).toContain(statusCode);
    const waiting = Decimal.sum(0, ...(await unsettled()).map(({ amount }) => amount));
    const books = await ledger();
    expect(books.CLEARING ?? '0').toBe(waiting.toFixed());
    expect(books.CASH).toBeUndefined();
    const [held] = await query<{ v: string }>('SELECT trim_scale(sum(total_value))::text AS v FROM stock_balances');
    expect(new Decimal(held?.v ?? 0).minus(33333).toFixed()).toBe(books.INVENTORY ?? '0');
    shift = (await openShift('0')).json<Shift>().id;
  }
}, 30_000);

test('random returns: everything that came back in parts undoes the sale exactly', async () => {
  await fc.assert(
    fc.property(
      fc.record({
        lines: fc.array(
          fc.record({
            code: fc.constantFrom('plus10', 'with10', 'plusPpn', 'withPpn', 'none'),
            price: fc.integer({ min: 0, max: 60_000 }),
            qty: fc.integer({ min: 1, max: 5 }),
            off: fc.integer({ min: 0, max: 100 }),
            value: fc.integer({ min: 0, max: 99_999 }),
          }),
          { minLength: 1, maxLength: 3 },
        ),
        cardShare: fc.constantFrom(0, 37, 100),
        cashFirst: fc.boolean(),
        step: fc.constantFrom('0', '100', '500'),
        together: fc.boolean(),
      }),
      async ({ lines, cardShare, cashFirst, step, together }) => {
        await newCompany();
        await setStep(step);
        const sold: Line[] = [];
        for (const { code, price, qty, off, value } of lines) {
          const id = await addItem({ price: String(price), code, stock: [String(qty), String(value)] });
          const discount = Math.floor((price * qty * off) / 100);
          sold.push([id, String(qty), String(price), String(discount)]);
        }
        // The refusal names what has to be paid.
        const asked = async (payments: Paid[]) =>
          (await trySale(sold, payments)).json<{ details?: { total: string } }>().details?.total;
        const exact = Number((await asked([[card, '999999999']])) ?? 0);
        const byCard = Math.floor((exact * cardShare) / 100);
        const payments: Paid[] = byCard > 0 ? [[card, String(byCard)]] : [];
        if (exact > byCard) {
          const all = Number((await asked([...payments, [cash, '999999999']])) ?? 0);
          payments.push([cash, String(all - byCard)]);
        }
        const sale = await sell(sold, payments);
        const refundMethodId = cashFirst ? (sale.payments.find(({ methodId }) => methodId === cash)?.methodId ?? null) : null;
        const given = new Map<string, number>();
        for (let unit = 0; unit < (together ? 1 : 5); unit += 1) {
          const back = lines.flatMap(({ qty }, index): [number, string][] =>
            together ? [[index, String(qty)]] : unit < qty ? [[index, '1']] : [],
          );
          if (back.length === 0) continue;
          for (const { methodId, amount } of (await giveBack(sale, back, { refundMethodId })).refunds) {
            given.set(methodId, (given.get(methodId) ?? 0) + Number(amount));
          }
        }
        expect(Object.fromEntries(given)).toEqual(
          Object.fromEntries(sale.payments.map(({ methodId, amount }) => [methodId, Number(amount)])),
        );
        expect((await stock())?.split(' @ ')[1]).toBe(String(lines.reduce((all, { value }) => all + value, 0)));
        const { SALES = '0', SALES_DISCOUNT = '0', SALES_RETURN = '0', ...others } = await ledger();
        expect(Number(SALES) + Number(SALES_DISCOUNT) + Number(SALES_RETURN)).toBe(0);
        expect(others).toEqual({});
        // The stock in these tests came in without a journal entry.
        await checkReports((path) => send('GET', path), [], ['Inventory']);
        await checkBooks(database.db, auth.tenantId, ['Inventory']);
      },
    ),
    { numRuns: 40 },
  );
}, 60_000);
