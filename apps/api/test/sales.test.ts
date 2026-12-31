import { randomUUID } from 'node:crypto';
import {
  auditLog,
  items,
  paymentMethods,
  periods,
  registers,
  taxCodes,
  warehouses,
  withTenant,
} from '@pos/db';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import { Decimal, type Role, type Sale } from '@pos/shared';
import { sql } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Auth } from '../src/app.ts';
import { createAccountingSetup } from '../src/modules/accounting/template.ts';
import { moveStock } from '../src/modules/inventory/stock.ts';
import { createApp } from './helpers.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof createApp>>;
let auth: Auth;
let shop: string;
let till: string;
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
  codes = {
    plus10: randomUUID(),
    with10: randomUUID(),
    plusPpn: randomUUID(),
    withPpn: randomUUID(),
    none: randomUUID(),
  };
  const ppn = { rate: '12', baseNumerator: 11, baseDenominator: 12 };
  await inTenant(async (tx) => {
    await createAccountingSetup(tx, auth);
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
  registerId: till,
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
  const theirs = { kopi, till, cash };
  await newCompany();
  expect((await send('GET', 'sales')).json<{ items: Sale[] }>().items).toEqual([]);
  expect((await send('GET', `sales/${id}`)).statusCode).toBe(404);
  const own = await addItem({ price: '1000', code: 'none', kind: 'service' });
  expect((await trySale([[theirs.kopi, '1', '1000']], [[cash, '1000']])).statusCode).toBe(422);
  expect((await trySale([[own, '1', '1000']], [[theirs.cash, '1000']])).statusCode).toBe(422);
  const elsewhere = { ...body([[own, '1', '1000']], [[cash, '1000']]), registerId: theirs.till };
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
