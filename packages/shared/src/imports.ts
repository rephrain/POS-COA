import { z } from 'zod';
import { entryDateSchema } from './entries.ts';

/** The most rows of an imported file, and lines of a stock document. */
export const MAX_ROWS = 5000;

/** The columns of each file. A blank required cell is an error. */
export const IMPORT_COLUMNS = {
  items: {
    required: ['sku', 'name', 'price', 'tax_code'],
    optional: [
      'barcode',
      'kind',
      'unit',
      'category',
      'reorder_point',
      'reorder_qty',
      'supplier_code',
    ],
  },
  customers: {
    required: ['code', 'name'],
    optional: ['phone', 'email', 'tax_number', 'payment_terms_days', 'credit_limit'],
  },
  suppliers: {
    required: ['code', 'name'],
    optional: ['phone', 'email', 'tax_number', 'payment_terms_days'],
  },
  opening_stock: { required: ['sku', 'quantity', 'unit_cost'], optional: [] },
} as const satisfies Record<string, { required: string[]; optional: string[] }>;
export type ImportKind = keyof typeof IMPORT_COLUMNS;

const csv = z.string().min(1);
export const importSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.enum(['items', 'customers', 'suppliers']), csv }),
  /** Becomes a draft, to check before it is posted. */
  z.object({ kind: z.literal('opening_stock'), csv, warehouseId: z.uuid() }),
]);
export const importResultSchema = z.object({ rows: z.number().int() });

/** The details of the error `invalid_file`. Only the first errors are listed. */
export const importErrorsSchema = z.object({
  total: z.number().int(),
  errors: z.array(
    /** The line in the file, counted from 1, which is the header. */
    z.object({ line: z.number().int(), column: z.string(), message: z.string() }),
  ),
});
export type ImportErrors = z.infer<typeof importErrorsSchema>;

/** When the company starts using the app. Opening balances are dated then. */
export const goLiveSchema = z.object({ date: z.string().nullable(), version: z.number().int() });
export const updateGoLiveSchema = z.object({ date: entryDateSchema, version: z.number().int() });
