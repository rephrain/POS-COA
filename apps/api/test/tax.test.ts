import * as fc from 'fast-check';
import { expect, test } from 'vitest';
import { calculateTax, Decimal, isTaxRegistered } from '@pos/shared';

const PPN = { rate: '12.0000', baseNumerator: 11, baseDenominator: 12, inclusive: false };
const FULL = { rate: '10', baseNumerator: 1, baseDenominator: 1, inclusive: false };
const RUPIAH = { registered: true, decimals: 0 };
const show = (...args: Parameters<typeof calculateTax>) => {
  const { net, base, rate, tax } = calculateTax(...args);
  return [net, base, rate, tax].map((value) => value.toString());
};

// Worked out by hand. The first is the accountant's own example.
test.each([
  ['ordinary goods', '100000', PPN, ['100000', '91667', '12', '11000']],
  ['ordinary goods, tax included', '111000', { ...PPN, inclusive: true }, ['100000', '91667', '12', '11000']],
  ['luxury goods', '100000', { ...FULL, rate: '12' }, ['100000', '100000', '12', '12000']],
  ['step 5 of the golden scenario', '39600', { ...FULL, inclusive: true }, ['36000', '36000', '10', '3600']],
  ['step 11 of the golden scenario', '19950', FULL, ['19950', '19950', '10', '1995']],
  ['no tax', '5000', { ...FULL, rate: '0' }, ['5000', '5000', '0', '0']],
  ['nothing', '0', PPN, ['0', '0', '12', '0']],
])('%s', (_name, amount, rule, expected) => {
  expect(show(amount, rule, RUPIAH)).toEqual(expected);
});

test('a company that is not registered charges no tax, whether prices include it or not', () => {
  for (const inclusive of [true, false]) {
    const rule = { ...PPN, inclusive };
    expect(show('111000', rule, { ...RUPIAH, registered: false })).toEqual(['111000', '0', '0', '0']);
  }
});

test('the registration includes its first and last day', () => {
  const period = { from: '2027-01-10', until: '2027-01-20' };
  const dates = ['2027-01-09', '2027-01-10', '2027-01-20', '2027-01-21'];
  expect(dates.map((date) => isTaxRegistered(period, date))).toEqual([false, true, true, false]);
  expect(isTaxRegistered({ from: '2027-01-10', until: null }, '2099-01-01')).toBe(true);
  expect(isTaxRegistered({ from: null, until: null }, '2027-01-10')).toBe(false);
});

test('a negative amount is refused', () => {
  expect(() => calculateTax('-1', PPN, RUPIAH)).toThrow('must not be negative');
});

test('any amount: the tax is the base times the rate, and nothing is lost to rounding', async () => {
  await fc.assert(
    fc.property(
      fc.bigInt({ min: 0n, max: 10n ** 15n }),
      fc.integer({ min: 0, max: 1_000_000 }),
      fc.integer({ min: 1, max: 12 }),
      fc.integer({ min: 0, max: 4 }),
      fc.boolean(),
      (units, rate, baseNumerator, decimals, inclusive) => {
        const amount = new Decimal(units.toString()).div(10 ** decimals);
        const rule = { rate: new Decimal(rate).div(10_000).toString(), baseNumerator, baseDenominator: 12, inclusive };
        const { net, base, tax } = calculateTax(amount, rule, { registered: true, decimals });
        const step = new Decimal(1).div(10 ** decimals);
        expect(tax.minus(base.times(rule.rate).div(100)).abs().lte(step.div(2))).toBe(true);
        expect((inclusive ? net.plus(tax) : net).eq(amount)).toBe(true);
        expect(base.minus(net.times(baseNumerator).div(12)).abs().lte(step.times(1.5))).toBe(true);
        for (const value of [net, base, tax]) {
          expect(value.isNegative()).toBe(false);
          expect(value.decimalPlaces()).toBeLessThanOrEqual(decimals);
        }
      },
    ),
  );
});
