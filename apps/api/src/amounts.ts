import { AppError } from './errors.ts';

/**
 * Refuses an amount written with more decimals than the company uses, even if they are zeros.
 * In a company without decimals, "1.000" is a thousand typed with a separator, not one.
 */
export function assertDecimals(amount: string, decimals: number): void {
  if ((amount.split('.')[1]?.length ?? 0) > decimals) {
    throw new AppError(
      'validation',
      decimals === 0
        ? 'Write amounts as whole numbers, without separators'
        : `Write amounts with up to ${decimals} decimals, without other separators`,
      { code: 'invalid_amount' },
    );
  }
}

/**
 * Refuses a unit price such as "1.250", which can also mean 1250. Unit prices may have more
 * decimals than the company uses, so `assertDecimals` cannot catch it.
 */
export function assertUnambiguous(price: string): void {
  if (/^[1-9]\d{0,2}\.\d{3}$/.test(price)) {
    throw new AppError(
      'validation',
      `Write ${price.replace('.', '')} or ${price}0, because ${price} can mean both`,
      { code: 'invalid_amount' },
    );
  }
}
