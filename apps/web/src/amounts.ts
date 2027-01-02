import { Decimal, LOCALES, type Language } from '@pos/shared';
import { language, t } from './language.ts';

/** How a language writes amounts and dates. */
export function formatsIn(to: Language) {
  const amountFormat = new Intl.NumberFormat(LOCALES[to], { maximumFractionDigits: 4 });
  const dateFormat = new Intl.DateTimeFormat(LOCALES[to], { dateStyle: 'medium', timeZone: 'UTC' });
  /** Exact, because the amount stays a string. */
  const showAmount = (amount: string) => amountFormat.format(amount as Intl.StringNumericLiteral);
  return {
    showAmount,
    /** With the currency in front, for the sums that customers hear: Rp25.000. */
    showMoney: (amount: string, currency: string) =>
      to === 'id' && currency === 'IDR' ? `Rp${showAmount(amount)}` : showAmount(amount),
    showDate: (date: string) => dateFormat.format(new Date(date)),
  };
}
export const { showAmount, showMoney, showDate } = formatsIn(language);
/** 2027-03-10 for today, as date inputs need it. */
export const today = () => new Intl.DateTimeFormat('en-CA').format();

// People write a thousand as 1.000 in Indonesian and as 1,000 in English. Read the wrong way it would
// be one, so each language takes its own separators, and what can mean both is refused.
const WHOLE = language === 'id' ? String.raw`(\d{1,15}|[1-9]\d{0,2}(\.\d{3}){1,4})` : String.raw`(\d{1,15}|[1-9]\d{0,2}(,\d{3}){1,4})`;
const PART = language === 'id' ? String.raw`(,\d{1,4})?` : String.raw`(\.(\d{1,2}|\d{4})|,(\d{1,2}|\d{4}))?`;
export const AMOUNT_PATTERN = String.raw`\s*${WHOLE}${PART}\s*`;
export const SIGNED_PATTERN = String.raw`\s*-?${WHOLE}${PART}\s*`;
export const AMOUNT_TITLE = language === 'id' ? t`Such as 25000 or 25.000, with a comma for decimals` : t`Such as 25000 or 25,000, with a point for decimals`;
const TYPED = new RegExp(`^${SIGNED_PATTERN}$`);

/** What was typed, as the server takes it: 25.000,5 becomes 25000.5. Anything else is no amount. */
export function toAmount(typed: string): string {
  const text = typed.trim();
  if (text === '') return '';
  if (!TYPED.test(text)) return 'invalid';
  const exact = language === 'id'
    ? text.replaceAll('.', '').replace(',', '.')
    : text.replace(/,(?=\d{3}(\D|$))/g, '').replace(',', '.');
  return new Decimal(exact).toFixed();
}
/** A unit price, as 1.1250 for 1.125, which the server refuses because it can also mean 1125. */
export const toPrice = (typed: string) => toAmount(typed).replace(/(\.\d{3})$/, '$10');
/** Whether `toAmount` found an amount that is zero or more. */
export const isAmount = (amount: string) => /^\d+(\.\d+)?$/.test(amount);
/** Shows 1000.5000 as it would be typed, ready to edit: 1000,5 in Indonesian. */
export const trimAmount = (amount: string) => {
  const exact = new Decimal(amount).toFixed();
  return language === 'id' ? exact.replace('.', ',') : exact.replace(/(\.\d{3})$/, '$10');
};
