import { z } from 'zod';
import { Decimal, roundMoney, type Amount } from './money.ts';

const dateSchema = z.iso.date().refine((date) => date >= '2000-01-01', 'Must be 2000 or later');

export const taxRegistrationSchema = z.object({
  /** The first day the company charges tax. Null if it is not registered. */
  from: z.string().nullable(),
  /** The last day, included. Null while it stays registered. */
  until: z.string().nullable(),
  version: z.number().int(),
});
export type TaxRegistration = z.infer<typeof taxRegistrationSchema>;
export const updateTaxRegistrationSchema = z
  .object({ from: dateSchema.nullable(), until: dateSchema.nullable(), version: z.number().int() })
  .refine(
    ({ from, until }) => until === null || (from !== null && from <= until),
    'The last day must not be before the first',
  );

export const isTaxRegistered = (
  { from, until }: Pick<TaxRegistration, 'from' | 'until'>,
  date: string,
): boolean => from !== null && from <= date && (until === null || date <= until);

interface TaxRule {
  /** Percent, so "12" means 12%. */
  rate: string;
  inclusive: boolean;
  baseNumerator: number;
  baseDenominator: number;
}
export interface Tax {
  /** Before tax. */
  net: Decimal;
  /** The part of the net price that the rate applies to. */
  base: Decimal;
  rate: Decimal;
  tax: Decimal;
}

/**
 * Works out the tax on an amount, after discount. The tax is always the rounded base times the
 * rate, as on a tax invoice, and net plus tax is always what is paid. A company that is not
 * registered charges no tax, so the whole amount is its net price.
 */
export function calculateTax(
  amount: Amount,
  rule: TaxRule,
  { registered, decimals }: { registered: boolean; decimals: number },
): Tax {
  const total = new Decimal(amount);
  if (!total.isFinite() || total.isNegative()) throw new Error('The amount must not be negative');
  const zero = new Decimal(0);
  if (!registered) return { net: total, base: zero, rate: zero, tax: zero };

  const rate = new Decimal(rule.rate);
  const share = total.times(rule.baseNumerator);
  // Multiplied out, so that the only division is the last step.
  const exactBase = rule.inclusive
    ? share.times(100).div(rate.times(rule.baseNumerator).plus(100 * rule.baseDenominator))
    : share.div(rule.baseDenominator);
  const base = roundMoney(exactBase, decimals);
  const tax = roundMoney(base.times(rate).div(100), decimals);
  return { net: rule.inclusive ? total.minus(tax) : total, base, rate, tax };
}
