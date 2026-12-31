import { z } from 'zod';

/** One stock item over all warehouses, and how much each warehouse has. */
export const stockSchema = z.object({
  itemId: z.uuid(),
  sku: z.string(),
  name: z.string(),
  unit: z.string().nullable(),
  active: z.boolean(),
  quantity: z.string(),
  value: z.string(),
  /** Null when there is no stock. */
  averageCost: z.string().nullable(),
  warehouses: z.array(
    z.object({ id: z.uuid(), name: z.string(), quantity: z.string(), value: z.string() }),
  ),
});
export type Stock = z.infer<typeof stockSchema>;

/** A line of the stock card. The balances are those of its warehouse, just after the movement. */
export const stockMovementSchema = z.object({
  id: z.uuid(),
  date: z.string(),
  warehouse: z.string(),
  sourceType: z.string(),
  quantity: z.string(),
  value: z.string(),
  balanceQuantity: z.string(),
  balanceValue: z.string(),
});
export type StockMovement = z.infer<typeof stockMovementSchema>;
