import { z } from 'zod';
import { editSchema, nameSchema } from './accounting.ts';
import { pageQuerySchema } from './api.ts';
import { nonNegativeDecimalString, positiveDecimalString } from './decimal.ts';

/** A unit, category or warehouse. */
export const namedSchema = z.object({ id: z.uuid(), name: z.string(), ...editSchema });
export type Named = z.infer<typeof namedSchema>;
export const createNamedSchema = z.object({ name: nameSchema });

export const registerSchema = namedSchema.extend({
  /** Sales at this register take stock from here. */
  warehouseId: z.uuid(),
});
export type Register = z.infer<typeof registerSchema>;
export const createRegisterSchema = z.object({ name: nameSchema, warehouseId: z.uuid() });
export const updateRegisterSchema = createRegisterSchema.extend(editSchema);

/**
 * - `stock`: counted in stock, with a cost of goods sold
 * - `service`: work, never in stock
 * - `non_stock`: goods that are bought and sold without counting them
 */
export const itemKindSchema = z.enum(['stock', 'service', 'non_stock']);
export type ItemKind = z.infer<typeof itemKindSchema>;

/** A short code without spaces, such as a SKU. */
export const codeWithin = (max: number) =>
  z
    .string()
    .trim()
    .regex(new RegExp(`^[!-~]{1,${max}}$`), `Use up to ${max} letters, digits or signs, without spaces`);

const itemFields = {
  sku: codeWithin(40),
  barcode: codeWithin(64).nullable(),
  name: nameSchema,
  unitId: z.uuid().nullable(),
  categoryId: z.uuid().nullable(),
  /** Includes tax if the tax code is inclusive. */
  price: nonNegativeDecimalString,
  taxCodeId: z.uuid(),
  /** Stock items only: at or below this quantity, order `reorderQty` more. */
  reorderPoint: nonNegativeDecimalString.nullable(),
  reorderQty: positiveDecimalString.nullable(),
  preferredSupplierId: z.uuid().nullable(),
};
/** `code` finds the item with exactly this barcode or SKU, as a scan needs. */
export const itemQuerySchema = pageQuerySchema.extend({
  code: z.string().trim().min(1).max(100).optional(),
});
export const createItemSchema = z.object({ ...itemFields, kind: itemKindSchema });
/** The kind is fixed once created. */
export const updateItemSchema = z.object({ ...itemFields, ...editSchema });
export const itemSchema = z.object({
  id: z.uuid(),
  sku: z.string(),
  barcode: z.string().nullable(),
  name: z.string(),
  kind: itemKindSchema,
  unitId: z.uuid().nullable(),
  categoryId: z.uuid().nullable(),
  price: z.string(),
  taxCodeId: z.uuid(),
  reorderPoint: z.string().nullable(),
  reorderQty: z.string().nullable(),
  preferredSupplierId: z.uuid().nullable(),
  ...editSchema,
});
export type Item = z.infer<typeof itemSchema>;
