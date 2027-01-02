import { z } from 'zod';
import { editSchema, nameSchema } from './accounting.ts';
import { codeWithin } from './catalog.ts';
import { nonNegativeDecimalString } from './decimal.ts';
import { emailSchema } from './identity.ts';

export const phoneSchema = z
  .string()
  .trim()
  .regex(/^\+?[0-9][0-9 ().-]{2,28}$/, 'Use digits, with an optional + in front');
/** Such as an NPWP, with or without dots. */
export const taxNumberSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9 ./-]{0,39}$/, 'Use letters, digits, dots, dashes or slashes');

const partnerFields = {
  code: codeWithin(20),
  name: nameSchema,
  phone: phoneSchema.nullable(),
  email: emailSchema.nullable(),
  taxNumber: taxNumberSchema.nullable(),
  /** Days until an invoice or bill is due. 0 means at once. */
  paymentTermsDays: z.number().int().min(0).max(365),
};
/** Null means no limit, and 0 means no credit. */
const creditLimit = nonNegativeDecimalString.nullable();

export const createSupplierSchema = z.object(partnerFields);
export const updateSupplierSchema = createSupplierSchema.extend(editSchema);
export const createCustomerSchema = createSupplierSchema.extend({ creditLimit });
export const updateCustomerSchema = createCustomerSchema.extend(editSchema);

export const supplierSchema = z.object({
  id: z.uuid(),
  code: z.string(),
  name: z.string(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  taxNumber: z.string().nullable(),
  paymentTermsDays: z.number().int(),
  ...editSchema,
});
export type Supplier = z.infer<typeof supplierSchema>;
export const customerSchema = supplierSchema.extend({ creditLimit: z.string().nullable() });
export type Customer = z.infer<typeof customerSchema>;
