import { expect, test } from 'vitest';
import { decimalString, listQuerySchema, nonNegativeDecimalString } from './index.ts';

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
