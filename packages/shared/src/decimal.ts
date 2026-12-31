import { z } from 'zod';

/** Money or quantity as a string that fits NUMERIC(19,4). Never a JSON number. */
export const decimalString = z
  .string()
  .regex(/^-?(0|[1-9]\d{0,14})(\.\d{1,4})?$/, 'Must be a decimal string with up to 4 decimals');

/** As decimalString, but zero or more. */
export const nonNegativeDecimalString = decimalString.refine(
  (value) => !value.startsWith('-'),
  'Must not be negative',
);

export const positiveDecimalString = nonNegativeDecimalString.refine(
  (value) => /[1-9]/.test(value),
  'Must be more than zero',
);
