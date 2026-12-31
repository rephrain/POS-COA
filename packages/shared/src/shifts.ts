import { z } from 'zod';
import { datedQuerySchema } from './api.ts';
import { nonNegativeDecimalString } from './decimal.ts';

/** One cashier with one cash drawer at one register, until the cash is counted. */
export const shiftSchema = z.object({
  id: z.uuid(),
  registerId: z.uuid(),
  registerName: z.string(),
  userId: z.uuid(),
  userEmail: z.string(),
  /** The cash payment method of the drawer. */
  methodId: z.uuid(),
  openedAt: z.iso.datetime(),
  closedAt: z.iso.datetime().nullable(),
  openingCash: z.string(),
  /** Both are null until the shift is closed, so the cashier counts without knowing the answer. */
  countedCash: z.string().nullable(),
  expectedCash: z.string().nullable(),
  version: z.number().int(),
});
export type Shift = z.infer<typeof shiftSchema>;

export const shiftQuerySchema = datedQuerySchema
  .omit({ from: true, to: true, q: true })
  .extend({ open: z.literal('true').optional() });
export const openShiftSchema = z.object({
  registerId: z.uuid(),
  methodId: z.uuid(),
  openingCash: nonNegativeDecimalString,
});
export const closeShiftSchema = z.object({
  countedCash: nonNegativeDecimalString,
  version: z.number().int(),
});
