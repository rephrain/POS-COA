import { AppError } from '../../errors.ts';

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
