import {
  categories,
  customers,
  items,
  suppliers,
  taxCodes,
  units,
  type Database,
  type Transaction,
} from '@pos/db';
import {
  API_PREFIX,
  createCustomerSchema,
  createItemSchema,
  createSupplierSchema,
  Decimal,
  idempotencyHeadersSchema,
  IMPORT_COLUMNS,
  importNameIn,
  importResultSchema,
  importSchema,
  itemKindSchema,
  MAX_ROWS,
  nonNegativeDecimalString,
  positiveDecimalString,
  type ImportErrors,
  type ImportKind,
} from '@pos/shared';
import { inArray, sql } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAuth } from '../../access.ts';
import { assertDecimals } from '../../amounts.ts';
import type { Auth } from '../../app.ts';
import { writeAudit } from '../../audit.ts';
import { AppError, onDuplicate } from '../../errors.ts';
import { runOnce } from '../../idempotency.ts';
import { draftOpeningStock } from '../inventory/documents.ts';
import { loadTenantSettings } from '../tenancy/settings.ts';
import { parseCsv, separatorOf } from './csv.ts';

/** Rows saved by one statement, which can have up to 65,535 values. */
const BATCH = 1000;
const MAX_ERRORS = 100;
/** Enough for the most rows, with long names. */
const BODY_LIMIT = 5 * 1024 * 1024;

const invalid = (message: string) => new AppError('validation', message, { code: 'invalid_csv' });

/** One row of the file. Collects what is wrong with it instead of stopping at the first problem. */
interface Row {
  line: number;
  /** The text of a column. Empty if the cell or the column is missing. */
  get: (column: string) => string;
  /** Excel with Indonesian settings wrote the file, so 25.000 is 25000 and a comma marks decimals. */
  isIndonesian: boolean;
  fail: (column: string, message: string) => void;
}

/** Gives each row to `read`, then throws if any row had a problem. Nothing is saved before that. */
class ImportFile {
  readonly rows: Row[];
  private readonly errors: ImportErrors['errors'] = [];

  constructor(kind: ImportKind, csv: string) {
    if (csv.includes('\uFFFD')) {
      throw invalid('Some letters cannot be read. Save the file as CSV UTF-8 and try again');
    }
    const { required, optional }: { required: readonly string[]; optional: readonly string[] } =
      IMPORT_COLUMNS[kind];
    const [header, ...rows] = parseCsv(csv);
    const known = new Map([...required, ...optional].map((name) => [importNameIn('id', name), name]));
    const names = header?.cells.map((cell) => {
      const name = cell.toLowerCase().replaceAll(' ', '_');
      return known.get(name) ?? name;
    }) ?? [];
    const isIndonesian = separatorOf(csv) === ';';
    const missing = required.filter((name) => !names.includes(name));
    if (missing.length > 0) throw invalid(`The first line lacks the column ${missing.join(', ')}`);
    const unknown = names.filter((name) => ![...required, ...optional].includes(name));
    // Ignoring one would hide a misspelled column.
    if (unknown.length > 0) {
      throw invalid(`The file has a column that is not known: ${unknown.join(', ') || 'without a name'}`);
    }
    if (new Set(names).size < names.length) throw invalid('A column appears twice');
    if (rows.length === 0) throw invalid('The file has no rows');
    if (rows.length > MAX_ROWS) throw invalid(`Import at most ${MAX_ROWS} rows at a time`);

    this.rows = rows.map(({ line, cells }) => {
      // One problem per cell, because the first is the cause of the others.
      const failed = new Set<string>();
      const fail = (column: string, message: string) => {
        if (!failed.has(column)) this.errors.push({ line, column, message });
        failed.add(column);
      };
      const get = (column: string) => cells[names.indexOf(column)] ?? '';
      if (cells.length > names.length) fail('', 'This row has more cells than the first line');
      for (const name of required) if (get(name) === '') fail(name, 'Fill this in');
      return { line, get, isIndonesian, fail };
    });
  }

  /** Refuses a value that an earlier row has, or that is in use already. */
  async assertNew(
    tx: Transaction,
    column: string,
    table: PgTable,
    field: PgColumn,
    label: string,
  ): Promise<void> {
    const seen = new Map<string, number>();
    const keys = this.rows.map(({ get }) => get(column).toLowerCase());
    const taken = new Set(
      (
        await tx
          .select({ key: sql<string>`lower(${field})` })
          .from(table)
          .where(inArray(sql`lower(${field})`, [...new Set(keys)]))
      ).map(({ key }) => key),
    );
    this.rows.forEach(({ line, fail }, index) => {
      const key = keys[index];
      if (!key) return;
      const earlier = seen.get(key);
      if (earlier) fail(column, `The same as on line ${earlier}`);
      else seen.set(key, line);
      if (taken.has(key)) fail(column, `Another ${label} has this already`);
    });
  }

  assertValid(): void {
    if (this.errors.length === 0) return;
    const errors = this.errors.sort((a, b) => a.line - b.line);
    const lines = new Set(errors.map(({ line }) => line)).size;
    throw new AppError(
      'business_rule',
      `Nothing was imported, because ${lines === 1 ? 'one row has' : `${lines} rows have`} errors`,
      {
        code: 'invalid_file',
        details: { total: errors.length, errors: errors.slice(0, MAX_ERRORS) } satisfies ImportErrors,
      },
    );
  }
}

/** A number with this mark before its decimals, and the other one between its thousands. */
function readNumber(text: string, mark: ',' | '.'): string | null {
  const [decimals, thousands] = mark === ',' ? [',', String.raw`\.`] : [String.raw`\.`, ','];
  if (!new RegExp(`^-?(\\d+|[1-9]\\d{0,2}(${thousands}\\d{3})+)(${decimals}\\d+)?$`).test(text)) return null;
  return new Decimal(text.replaceAll(mark === ',' ? '.' : ',', '').replace(',', '.')).toFixed();
}

/**
 * A cell as a decimal, or null if it is empty. A file with semicolons has Indonesian numbers. In
 * another file "1.250" and "1,250" can be 1250 as well as 1.25, so they are refused, unless the
 * company has too few decimals for the second. Anything that is no number is left to the schema.
 */
function decimal(row: Row, column: string, decimals = 4): string | null {
  const text = row.get(column);
  if (!text) return null;
  const [withComma, withPoint] = [readNumber(text, ','), readNumber(text, '.')];
  if (row.isIndonesian) {
    if (withComma === null && withPoint !== null) {
      row.fail(column, 'Write decimals with a comma, as in 12,5, because this file uses semicolons');
      return null;
    }
    return withComma ?? text;
  }
  if (withComma !== null && withPoint !== null && withComma !== withPoint) {
    const whole = text.replace(/[.,]/, '');
    if (decimals < 3) return whole;
    row.fail(column, `Write ${whole} or ${text.replace(',', '.')}0, because this can mean both`);
    return null;
  }
  return withComma ?? withPoint ?? text;
}

/** An amount of money, with the decimals of the company. */
function amount(row: Row, column: string, decimals: number): string | null {
  const value = decimal(row, column, decimals);
  try {
    if (value) assertDecimals(value, decimals);
  } catch (error) {
    row.fail(column, (error as Error).message);
    return null;
  }
  return value;
}

/** Excel turns a long number into one like 8,99E+12, which loses its last digits. */
function code(row: Row, column: string): string {
  const value = row.get(column);
  if (/^\d([.,]\d+)?E\+\d+$/i.test(value)) {
    row.fail(column, 'Excel shortened this number. Format the column as text and enter it again');
  }
  return value;
}

/** Checks the fields as the form of one record does. `columns` names the column of each field. */
function check<T extends z.ZodType>(
  row: Row,
  schema: T,
  value: unknown,
  columns: Record<string, string>,
): z.infer<T> | undefined {
  const { success, data, error } = schema.safeParse(value);
  if (success) return data;
  for (const { path, message } of error.issues) {
    const field = String(path[0] ?? '');
    row.fail(columns[field] ?? field, message);
  }
  return undefined;
}

const PARTNER_COLUMNS = {
  taxNumber: 'tax_number',
  paymentTermsDays: 'payment_terms_days',
  creditLimit: 'credit_limit',
};
const ITEM_COLUMNS = {
  unitId: 'unit',
  categoryId: 'category',
  taxCodeId: 'tax_code',
  reorderPoint: 'reorder_point',
  reorderQty: 'reorder_qty',
  preferredSupplierId: 'supplier_code',
};

/** Finds active records by name or code. Holds them, so none is deactivated meanwhile. */
async function finder(tx: Transaction, table: PgTable & { id: PgColumn; active: PgColumn }, key: PgColumn, label: string) {
  const rows = await tx
    .select({ id: sql<string>`${table.id}`, key: sql<string>`lower(${key})` })
    .from(table)
    .where(sql`${table.active}`)
    .for('share');
  const ids = Map.groupBy(rows, (row) => row.key);
  return (row: Row, column: string): string | null => {
    const wanted = row.get(column);
    if (!wanted) return null;
    const found = ids.get(wanted.toLowerCase()) ?? [];
    if (found.length !== 1) {
      row.fail(
        column,
        found.length === 0
          ? `There is no active ${label} “${wanted}”. Add it first`
          : `More than one ${label} is called “${wanted}”`,
      );
    }
    return found[0]?.id ?? null;
  };
}

/** Saves the records with an audit record for each, as when they are added one by one. */
async function save(
  tx: Transaction,
  auth: Auth,
  entity: 'items' | 'customers' | 'suppliers',
  records: object[],
): Promise<void> {
  // The records were checked by the schema of their own table.
  const table = { items, customers, suppliers }[entity] as unknown as typeof suppliers;
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  for (let i = 0; i < records.length; i += BATCH) {
    const batch = records.slice(i, i + BATCH);
    const rows = batch.map((record) => ({ ...record, ...owned })) as (typeof table.$inferInsert)[];
    const created = await onDuplicate(
      'Someone just added one of these. Import the file again to see which',
      tx
        .insert(table)
        .values(rows)
        .returning({ id: table.id }),
    );
    const changes = created.map(({ id }, index) => ({
      action: 'import',
      entity,
      entityId: id,
      after: { ...batch[index] },
    }));
    await writeAudit(tx, auth, ...changes);
  }
}

async function importItems(tx: Transaction, auth: Auth, csv: string): Promise<number> {
  const file = new ImportFile('items', csv);
  const { decimals } = await loadTenantSettings(tx, auth.tenantId);
  const unit = await finder(tx, units, units.name, 'unit');
  const category = await finder(tx, categories, categories.name, 'category');
  const taxCode = await finder(tx, taxCodes, taxCodes.name, 'tax code');
  const supplier = await finder(tx, suppliers, suppliers.code, 'supplier with the code');
  await file.assertNew(tx, 'sku', items, items.sku, 'item');
  await file.assertNew(tx, 'barcode', items, items.barcode, 'item');

  const records = file.rows.map((row) => {
    const said = row.get('kind').toLowerCase().replaceAll(' ', '_') || 'stock';
    const kind = itemKindSchema.options.find((name) => importNameIn('id', name) === said) ?? said;
    const [reorderPoint, reorderQty] = [decimal(row, 'reorder_point'), decimal(row, 'reorder_qty')];
    if (kind !== 'stock') {
      for (const [column, value] of [['reorder_point', reorderPoint], ['reorder_qty', reorderQty]] as const) {
        if (value) row.fail(column, 'Only stock items can be reordered');
      }
    }
    const fields = {
      sku: code(row, 'sku'),
      barcode: code(row, 'barcode') || null,
      name: row.get('name'),
      kind,
      unitId: unit(row, 'unit'),
      categoryId: category(row, 'category'),
      price: amount(row, 'price', decimals) ?? '0',
      // An unknown one is reported already. This keeps it from being reported twice.
      taxCodeId: taxCode(row, 'tax_code') ?? auth.tenantId,
      reorderPoint,
      reorderQty,
      preferredSupplierId: supplier(row, 'supplier_code'),
    };
    return check(row, createItemSchema, fields, ITEM_COLUMNS);
  });
  file.assertValid();
  await save(tx, auth, 'items', records.filter((record) => record !== undefined));
  return records.length;
}

async function importPartners(
  tx: Transaction,
  auth: Auth,
  kind: 'customers' | 'suppliers',
  csv: string,
): Promise<number> {
  const file = new ImportFile(kind, csv);
  const { decimals } = await loadTenantSettings(tx, auth.tenantId);
  const table = { customers, suppliers }[kind];
  await file.assertNew(tx, 'code', table, table.code, kind.slice(0, -1));
  const schema = kind === 'customers' ? createCustomerSchema : createSupplierSchema;

  const records = file.rows.map((row) => {
    const terms = row.get('payment_terms_days');
    if (terms && !/^\d{1,3}$/.test(terms)) row.fail('payment_terms_days', 'Write whole days, up to 365');
    const fields = {
      code: code(row, 'code'),
      name: row.get('name'),
      phone: code(row, 'phone') || null,
      email: row.get('email') || null,
      taxNumber: code(row, 'tax_number') || null,
      paymentTermsDays: /^\d{1,3}$/.test(terms) ? Number(terms) : 0,
      ...(kind === 'customers' && { creditLimit: amount(row, 'credit_limit', decimals) }),
    };
    return check<typeof createSupplierSchema>(row, schema, fields, PARTNER_COLUMNS);
  });
  file.assertValid();
  await save(tx, auth, kind, records.filter((record) => record !== undefined));
  return records.length;
}

const openingLineSchema = z.object({ qty: positiveDecimalString, unitCost: nonNegativeDecimalString });

async function importOpeningStock(
  tx: Transaction,
  auth: Auth,
  csv: string,
  warehouseId: string,
): Promise<number> {
  const file = new ImportFile('opening_stock', csv);
  const skus = [...new Set(file.rows.map(({ get }) => get('sku').toLowerCase()))];
  const found = await tx
    .select({ id: items.id, kind: items.kind, sku: sql<string>`lower(${items.sku})` })
    .from(items)
    .where(inArray(sql`lower(${items.sku})`, skus));
  const bySku = new Map(found.map((item) => [item.sku, item]));
  const seen = new Map<string, number>();

  const lines = file.rows.map((row) => {
    const sku = row.get('sku').toLowerCase();
    const item = bySku.get(sku);
    const earlier = seen.get(sku);
    if (sku && !item) row.fail('sku', 'There is no item with this SKU. Import the items first');
    else if (item && item.kind !== 'stock') row.fail('sku', 'This item is not kept in stock');
    else if (sku && earlier) row.fail('sku', `The same as on line ${earlier}`);
    else seen.set(sku, row.line);
    const fields = { qty: decimal(row, 'quantity') ?? '1', unitCost: decimal(row, 'unit_cost') ?? '0' };
    const line = check(row, openingLineSchema, fields, { qty: 'quantity', unitCost: 'unit_cost' });
    return line && item && { ...line, itemId: item.id };
  });
  file.assertValid();
  await draftOpeningStock(tx, auth, {
    warehouseId,
    note: 'Imported',
    lines: lines.filter((line) => line !== undefined),
  });
  return lines.length;
}

export function registerImports(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();

  // Everything is checked first, and saved in one transaction. A bad row rejects the whole file.
  app.post(
    `${API_PREFIX}/imports`,
    {
      bodyLimit: BODY_LIMIT,
      config: { access: 'manage_operations' },
      schema: {
        headers: idempotencyHeadersSchema,
        body: importSchema,
        response: { 201: importResultSchema },
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const input = request.body;
      const { body } = await runOnce(db, request, async (tx) => {
        let rows: number;
        if (input.kind === 'items') rows = await importItems(tx, auth, input.csv);
        else if (input.kind === 'opening_stock') {
          rows = await importOpeningStock(tx, auth, input.csv, input.warehouseId);
        } else rows = await importPartners(tx, auth, input.kind, input.csv);
        return { status: 201, body: { rows } };
      });
      return reply.status(201).send(body);
    },
  );
}
