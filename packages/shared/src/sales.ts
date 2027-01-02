import { z } from 'zod';
import { nonNegativeDecimalString, positiveDecimalString } from './decimal.ts';
import { noteSchema } from './entries.ts';
import { documentItem, stockDocumentSchema } from './inventory.ts';
import { languageSchema } from './language.ts';
import { Decimal, roundMoney, type Amount } from './money.ts';
import { phoneSchema, taxNumberSchema } from './partners.ts';
import { calculateTax, type Tax, type TaxRule } from './tax.ts';

/** What every role needs to know about the company to work out a sale. */
export const companySettingsSchema = z.object({
  name: z.string(),
  currency: z.string(),
  timezone: z.string(),
  decimals: z.number().int(),
  /** Cash amounts are rounded to a multiple of this. 0 means they are not rounded. */
  cashRoundingStep: z.string(),
  /** Days after its end that a month is closed by itself. Null means people close it. */
  periodLockDays: z.number().int().nullable(),
  /** Of emails and receipts. */
  language: languageSchema,
  /** These are printed on receipts. Null leaves them out. */
  address: z.string().nullable(),
  phone: z.string().nullable(),
  taxNumber: z.string().nullable(),
  /** The last line of a receipt. Null prints a thank you. */
  receiptNote: z.string().nullable(),
  version: z.number().int(),
});
export type CompanySettings = z.infer<typeof companySettingsSchema>;
/** Can have several lines. */
const receiptText = z.string().trim().min(1).max(300).nullable();
export const updateCompanySettingsSchema = z.object({
  cashRoundingStep: nonNegativeDecimalString.optional(),
  periodLockDays: z.number().int().min(0).max(366).nullable().optional(),
  language: languageSchema.optional(),
  address: receiptText.optional(),
  phone: phoneSchema.nullable().optional(),
  taxNumber: taxNumberSchema.nullable().optional(),
  receiptNote: receiptText.optional(),
  version: z.number().int(),
});

export const createSaleSchema = z
  .object({
    /** The seller's own open shift. It decides the register. */
    shiftId: z.uuid(),
    note: noteSchema.default(null),
    /** Who pays later. Only with credit. */
    customerId: z.uuid().nullable().default(null),
    /** The part of the total that the customer pays later. The payments cover the rest. */
    credit: nonNegativeDecimalString.default('0'),
    lines: z
      .array(
        z.object({
          itemId: z.uuid(),
          qty: positiveDecimalString,
          /** Per unit, as the customer was told. */
          price: nonNegativeDecimalString,
          /** For the whole line, as the customer sees it. */
          discount: nonNegativeDecimalString.default('0'),
        }),
      )
      .min(1, 'Add an item')
      .max(500, 'Sell at most 500 lines at once'),
    payments: z
      .array(
        z.object({
          methodId: z.uuid(),
          /** Without change given back. Cash that is rounded down to nothing is 0. */
          amount: nonNegativeDecimalString,
          /** Such as the approval code of a card payment. */
          reference: z
            .string()
            .trim()
            .max(100)
            .transform((text) => text || null)
            .nullable()
            .default(null),
        }),
      )
      .max(20, 'Use at most 20 payments'),
  })
  .refine(
    ({ customerId, credit }) => (customerId !== null) === /[1-9]/.test(credit),
    'Choose a customer for a sale on credit, and only then',
  );

export const saleSchema = stockDocumentSchema.extend({
  /** The moment of the sale, for the receipt. */
  postedAt: z.string().nullable(),
  registerId: z.uuid(),
  registerName: z.string(),
  /** While its shift is open, a sale can be voided. */
  shiftOpen: z.boolean(),
  /** Null when all was paid at once. */
  customerId: z.uuid().nullable(),
  customerName: z.string().nullable(),
  dueDate: z.string().nullable(),
  /** What was not paid at once. Payments since then do not change it. */
  credit: z.string(),
  /** Before discount and tax. */
  subtotal: z.string(),
  /** Before tax. */
  discount: z.string(),
  tax: z.string(),
  /** Negative when cash rounding lowered the total. */
  rounding: z.string(),
  /** What the customer pays. */
  total: z.string(),
  lines: z.array(
    documentItem.extend({
      qty: z.string(),
      price: z.string(),
      discount: z.string(),
      netAmount: z.string(),
      taxBase: z.string(),
      taxRate: z.string(),
      taxAmount: z.string(),
    }),
  ),
  payments: z.array(
    z.object({
      methodId: z.uuid(),
      methodName: z.string(),
      amount: z.string(),
      reference: z.string().nullable(),
    }),
  ),
});
export type Sale = z.infer<typeof saleSchema>;

export interface PricedLine extends Tax {
  /** What the customer pays for the line. */
  due: Decimal;
  /** Before discount and tax. */
  revenue: Decimal;
  /** Before tax, so revenue less discount is the net price. */
  discount: Decimal;
}

/**
 * Works out one line of a sale. The POS and the server both use this, so they always agree. The
 * discount is taken off what the customer sees, so on a price that contains tax it contains tax
 * too. The books need both without it.
 */
export function priceLine(
  line: { qty: Amount; price: Amount; discount: Amount },
  rule: TaxRule,
  options: { registered: boolean; decimals: number },
): PricedLine {
  const full = roundMoney(new Decimal(line.qty).times(line.price), options.decimals);
  const tax = calculateTax(full.minus(line.discount), rule, options);
  const revenue = calculateTax(full, rule, options).net;
  return { ...tax, due: tax.net.plus(tax.tax), revenue, discount: revenue.minus(tax.net) };
}

/**
 * The cash to take for what other payments leave open, rounded half up to a multiple of the step.
 * Only cash is rounded, because other payments can be exact.
 */
export function cashDue(open: Amount, step: Amount): Decimal {
  const amount = new Decimal(open);
  const size = new Decimal(step);
  return size.isZero() ? amount : amount.div(size).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).times(size);
}
