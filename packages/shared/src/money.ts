import { Decimal as BaseDecimal } from 'decimal.js';

/** Exact decimals for money and quantity. The precision covers sums and products of NUMERIC(19,4). */
export const Decimal = BaseDecimal.clone({ precision: 60, rounding: BaseDecimal.ROUND_HALF_UP });
export type Decimal = BaseDecimal;

/** An exact amount. Numbers are left out on purpose, because they are floating point. */
export type Amount = string | Decimal;

/** Rounds half up (away from zero) to the decimals of the tenant's currency. */
export const roundMoney = (amount: Amount, decimals: number): Decimal =>
  new Decimal(amount).toDecimalPlaces(decimals, BaseDecimal.ROUND_HALF_UP);
