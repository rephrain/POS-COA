import { z } from 'zod';

export const accountTypeSchema = z.enum(['asset', 'liability', 'equity', 'revenue', 'expense']);
export type AccountType = z.infer<typeof accountTypeSchema>;

/** Posting rules refer to accounts by these roles, never by code. */
export const accountRoleSchema = z.enum([
  'CASH',
  'BANK',
  'CLEARING',
  'AR',
  'INVENTORY',
  'TAX_IN',
  'AP',
  'GRNI',
  'TAX_OUT',
  'TAX_DUE',
  'CAPITAL',
  'DRAWINGS',
  'RETAINED',
  'OPENING',
  'SALES',
  'SALES_RETURN',
  'SALES_DISCOUNT',
  'OTHER_INCOME',
  'COGS',
  'PPV',
  'SHRINKAGE',
  'OPEX',
  'BAD_DEBT',
  'FEES',
  'CASH_DIFF',
  'ROUNDING',
]);
export type AccountRole = z.infer<typeof accountRoleSchema>;

export const nameSchema = z.string().trim().min(1).max(100);
const codeSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,19}$/, 'Use up to 20 letters, digits, dots or dashes');
export const editSchema = { active: z.boolean(), version: z.number().int() };

export const accountSchema = z.object({
  id: z.uuid(),
  code: z.string(),
  name: z.string(),
  type: accountTypeSchema,
  parentId: z.uuid().nullable(),
  role: accountRoleSchema.nullable(),
  /** Used by automatic posting, so it cannot be deactivated or deleted. */
  isSystem: z.boolean(),
  /** Always matches its detail records, so it takes no manual entries or sub-accounts. */
  isControl: z.boolean(),
  ...editSchema,
});
export type Account = z.infer<typeof accountSchema>;
export const createAccountSchema = z.object({
  code: codeSchema,
  name: nameSchema,
  type: accountTypeSchema,
  parentId: z.uuid().nullable(),
});
export const updateAccountSchema = z.object({ code: codeSchema, name: nameSchema, ...editSchema });

/** A percentage from 0 to 100 as a string, so "10" means 10%. */
export const percentString = z
  .string()
  .regex(/^(100(\.0{1,4})?|\d{1,2}(\.\d{1,4})?)$/, 'Must be from 0 to 100 with up to 4 decimals');

export const taxCodeSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  rate: z.string(),
  /** True when prices already contain the tax. */
  inclusive: z.boolean(),
  /** The rate applies to this fraction of the net price, such as 11/12. */
  baseNumerator: z.number().int(),
  baseDenominator: z.number().int(),
  ...editSchema,
});
export type TaxCode = z.infer<typeof taxCodeSchema>;
export const createTaxCodeSchema = z
  .object({
    name: nameSchema,
    rate: percentString,
    inclusive: z.boolean(),
    baseNumerator: z.number().int().min(1).max(1000).default(1),
    baseDenominator: z.number().int().min(1).max(1000).default(1),
  })
  .refine(
    ({ baseNumerator, baseDenominator }) => baseNumerator <= baseDenominator,
    'The taxable base must not be more than the price',
  );

export const paymentKindSchema = z.enum(['cash', 'bank', 'clearing']);
export type PaymentKind = z.infer<typeof paymentKindSchema>;
/** Each kind posts to the account with this role, or to one of its sub-accounts. */
export const PAYMENT_KIND_ROLE = {
  cash: 'CASH',
  bank: 'BANK',
  clearing: 'CLEARING',
} as const satisfies Record<PaymentKind, AccountRole>;

export const paymentMethodSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  kind: paymentKindSchema,
  accountId: z.uuid(),
  ...editSchema,
});
export type PaymentMethod = z.infer<typeof paymentMethodSchema>;
export const createPaymentMethodSchema = z.object({
  name: nameSchema,
  kind: paymentKindSchema,
  accountId: z.uuid(),
});

/** Edits a tax code or payment method. Their other fields are fixed once created. */
export const renameSchema = z.object({ name: nameSchema, ...editSchema });
