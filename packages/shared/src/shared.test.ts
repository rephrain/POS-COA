import { expect, test } from 'vitest';
import { decimalString, listQuerySchema, nonNegativeDecimalString, roundMoney } from './index.ts';

test.each(['0', '-1', '10000', '0.0001', '999999999999999.9999'])('accepts %s', (value) => {
  expect(decimalString.parse(value)).toBe(value);
});

test.each(['', '01', '1.', '.5', '1.00001', '1e3', '1,000', 'NaN', '1000000000000000', 5])(
  'rejects %s',
  (value) => {
    expect(decimalString.safeParse(value).success).toBe(false);
  },
);

test('non-negative decimals reject a minus sign', () => {
  expect(nonNegativeDecimalString.safeParse('-1').success).toBe(false);
  expect(nonNegativeDecimalString.safeParse('1').success).toBe(true);
});

test('list queries default and cap the limit', () => {
  expect(listQuerySchema.parse({}).limit).toBe(50);
  expect(listQuerySchema.parse({ limit: '20' }).limit).toBe(20);
  expect(listQuerySchema.safeParse({ limit: '201' }).success).toBe(false);
  expect(listQuerySchema.safeParse({ from: '2027-02-30' }).success).toBe(false);
});

test.each([
  ['0.5', 0, '1'],
  ['1.4999', 0, '1'],
  ['-0.5', 0, '-1'],
  ['1.005', 2, '1.01'],
  ['2.675', 2, '2.68'],
  ['999999999999999.99995', 4, '1000000000000000'],
])('rounds %s to %i decimals as %s', (value, decimals, expected) => {
  expect(roundMoney(value, decimals).toString()).toBe(expected);
});
