import {
  items,
  stockCountLines,
  stockCounts,
  transferLines,
  transfers,
  warehouses,
  withTenant,
  type Database,
  type StockDocumentTable,
  type Transaction,
} from '@pos/db';
import {
  API_PREFIX,
  createOpeningStockSchema,
  createStockCountSchema,
  createTransferSchema,
  datedQuerySchema,
  Decimal,
  idempotencyHeadersSchema,
  listResponseSchema,
  openingStockSchema,
  roundMoney,
  stockCountSchema,
  transferSchema,
  updateOpeningStockSchema,
  updateStockCountSchema,
  updateTransferSchema,
  versionSchema,
  type OpeningStock,
  type StockCount,
  type Transfer,
} from '@pos/shared';
import { and, asc, desc, eq, gte, inArray, lte, sql, type SQL } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { idParams, requireAuth } from '../../access.ts';
import type { Auth } from '../../app.ts';
import { writeAudit } from '../../audit.ts';
import { AppError, assertVersion } from '../../errors.ts';
import { runOnce } from '../../idempotency.ts';
import { toPage } from '../../list.ts';
import { nextNumber } from '../../numbering.ts';
import { post, reverse } from '../accounting/posting/engine.ts';
import { assertUsable } from '../catalog/references.ts';
import { loadTenantSettings, openingDate, requireGoLive } from '../tenancy/settings.ts';
import { moveStock, reverseStock, stockItemNames, stockOf, type StockLine } from './stock.ts';

type Document = StockDocumentTable['$inferSelect'];
interface Fields {
  note: string | null;
  lines: { itemId: string }[];
}

/** What differs between the documents that are drafted, and move stock when posted. */
export interface StockDocumentKind<Row extends Document, Input extends Fields, Line extends { parentId: string }> {
  entity: string;
  path: string;
  /** Also the source type of its movements, and of its journal entry if it has one. */
  type: 'stock_count' | 'transfer' | 'opening_balance' | 'goods_receipt';
  label: string;
  prefix: string;
  /** The real table, typed as the columns that all have. */
  table: StockDocumentTable;
  /** Tells apart kinds that share a table: which rows are of this kind, and how to make one. */
  where?: SQL;
  fixed?: { isOpening: boolean };
  createSchema: z.ZodType<Input>;
  updateSchema: z.ZodType<Input & { version: number }>;
  schema: z.ZodType;
  /** The columns of the document itself, apart from the note. */
  columnsOf: (input: Input) => Record<string, string | null>;
  warehousesOf: (input: Input) => string[];
  /** Further checks of a draft, before it is saved. */
  check?: (tx: Transaction, input: Input) => Promise<void>;
  /** Replaces the lines of a draft. `before` is the draft before this edit. */
  saveLines: (tx: Transaction, auth: Auth, id: string, input: Input, before?: Row) => Promise<void>;
  loadLines: (tx: Transaction, ids: string[]) => Promise<(Line & { id: string })[]>;
  movements: (row: Row, lines: (Line & { id: string })[], decimals: number) => StockLine[];
  /** Fields to show that belong to other records, by document ID. */
  extras?: (tx: Transaction, ids: string[]) => Promise<Map<string, object>>;
  /** Runs before stock moves. Locks what the document belongs to, always before the stock. */
  before?: (tx: Transaction, row: Row, action: 'post' | 'reverse', lines: Line[]) => Promise<void>;
  /** Runs after the document was posted or reversed. */
  after?: (tx: Transaction, auth: Auth, row: Row) => Promise<void>;
  /** Posts the journal entry for the values that were moved. */
  postJournal?: (
    tx: Transaction,
    auth: Auth,
    id: string,
    values: Decimal[],
    memo: string,
    date: string,
  ) => Promise<void>;
}

const total = (values: Decimal[]) => Decimal.sum(0, ...values);
const memo = (number: string, note: string | null) => (note ? `${number}: ${note}` : number);

async function withLines<R extends Document, I extends Fields, L extends { parentId: string }>(
  kind: StockDocumentKind<R, I, L>,
  tx: Transaction,
  rows: Document[],
) {
  const lines = await kind.loadLines(tx, rows.map(({ id }) => id));
  const byDocument = Map.groupBy(lines, ({ parentId }) => parentId);
  const extras = await kind.extras?.(tx, rows.map(({ id }) => id));
  return rows.map((row) => ({
    ...row,
    ...extras?.get(row.id),
    lines: byDocument.get(row.id) ?? [],
  }));
}

async function assertValid<R extends Document, I extends Fields, L extends { parentId: string }>(
  kind: StockDocumentKind<R, I, L>,
  tx: Transaction,
  input: I,
): Promise<void> {
  for (const id of kind.warehousesOf(input).sort()) {
    await assertUsable(tx, warehouses, id, 'warehouse');
  }
  await stockItemNames(tx, input.lines);
  await kind.check?.(tx, input);
}

async function createDraft<R extends Document, I extends Fields, L extends { parentId: string }>(
  kind: StockDocumentKind<R, I, L>,
  tx: Transaction,
  auth: Auth,
  input: I,
): Promise<Document> {
  await assertValid(kind, tx, input);
  const docDate =
    kind.type === 'opening_balance'
      ? await requireGoLive(tx, auth.tenantId)
      : (await loadTenantSettings(tx, auth.tenantId)).today;
  const [row] = await tx
    .insert(kind.table)
    .values({
      ...kind.fixed,
      ...kind.columnsOf(input),
      note: input.note,
      docDate,
      tenantId: auth.tenantId,
      createdBy: auth.userId,
    })
    .returning();
  if (!row) throw new Error(`The ${kind.label} was not created`);
  await kind.saveLines(tx, auth, row.id, input);
  await writeAudit(tx, auth, {
    action: 'create',
    entity: kind.entity,
    entityId: row.id,
    after: { ...kind.columnsOf(input), note: input.note, lines: input.lines },
  });
  return row;
}

export function registerStockDocument<
  Row extends Document,
  Input extends Fields,
  Line extends { parentId: string },
>(root: FastifyInstance, db: Database, kind: StockDocumentKind<Row, Input, Line>): void {
  const app = root.withTypeProvider<ZodTypeProvider>();
  const { entity, table, type, label, prefix, schema } = kind;
  const path = `${API_PREFIX}/${kind.path}`;

  const isOpening = type === 'opening_balance';
  const one = async (tx: Transaction, row: Document) => (await withLines(kind, tx, [row]))[0];

  /** Holds the document, so two requests cannot post, edit or reverse it together. */
  const lock = async (tx: Transaction, id: string): Promise<Row> => {
    const [row] = await tx.select().from(table).where(and(kind.where, eq(table.id, id))).for('no key update');
    if (!row) throw new AppError('not_found', `This ${label} was not found`);
    // Drizzle reads the columns of the real table.
    return row as Row;
  };
  const assertDraft = ({ status }: Document) => {
    if (status !== 'draft') {
      throw new AppError('business_rule', `This ${label} is already posted`, { code: 'not_draft' });
    }
  };

  app.get(
    path,
    {
      config: { access: 'view_operations' },
      schema: { querystring: datedQuerySchema, response: { 200: listResponseSchema(schema) } },
    },
    async (request) => {
      const { cursor, limit, from, to, q } = request.query;
      const { docDate, id, number, note } = table;
      return withTenant(db, requireAuth(request).tenantId, async (tx) => {
        const rows = await tx
          .select()
          .from(table)
          .where(
            and(
              kind.where,
              cursor
                ? sql`(${docDate}, ${id}) < (SELECT c.doc_date, c.id FROM ${table} c WHERE c.id = ${cursor})`
                : undefined,
              from ? gte(docDate, from) : undefined,
              to ? lte(docDate, to) : undefined,
              q
                ? sql`position(lower(${q}) in lower(concat_ws(' ', ${number}, ${note}))) > 0`
                : undefined,
            ),
          )
          .orderBy(desc(docDate), desc(id))
          .limit(limit + 1);
        const page = toPage(rows, limit, (row) => row.id);
        return { ...page, items: await withLines(kind, tx, page.items) };
      });
    },
  );

  app.post(
    path,
    {
      config: { access: 'manage_operations' },
      schema: { body: kind.createSchema, response: { 201: schema } },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const input = request.body as Input;
      const created = await withTenant(db, auth.tenantId, async (tx) =>
        one(tx, await createDraft(kind, tx, auth, input)),
      );
      return reply.status(201).send(created);
    },
  );

  app.patch(
    `${path}/:id`,
    {
      config: { access: 'manage_operations' },
      schema: { params: idParams, body: kind.updateSchema, response: { 200: schema } },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { version, ...input } = request.body as Input & { version: number };
      const edited = input as unknown as Input;
      return withTenant(db, auth.tenantId, async (tx) => {
        const before = await lock(tx, request.params.id);
        assertDraft(before);
        assertVersion(before, version);
        await assertValid(kind, tx, edited);
        const old = await one(tx, before);
        const [after] = await tx
          .update(table)
          .set({ ...kind.columnsOf(edited), note: edited.note, version: version + 1 })
          .where(eq(table.id, before.id))
          .returning();
        if (!after) throw new Error(`The ${label} was not updated`);
        await kind.saveLines(tx, auth, before.id, edited, before);
        // The same fields as in `edited`, as they were.
        const fields = Object.entries(old ?? {}).filter(([field]) => field in edited);
        await writeAudit(tx, auth, {
          action: 'update',
          entity,
          entityId: before.id,
          before: Object.fromEntries(fields),
          after: { ...kind.columnsOf(edited), note: edited.note, lines: edited.lines },
        });
        return one(tx, after);
      });
    },
  );

  app.post(
    `${path}/:id/post`,
    {
      config: { access: 'manage_operations' },
      schema: {
        params: idParams,
        headers: idempotencyHeadersSchema,
        body: versionSchema,
        response: { 200: schema },
      },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => {
        const draft = await lock(tx, request.params.id);
        assertDraft(draft);
        assertVersion(draft, request.body.version);
        const lines = await kind.loadLines(tx, [draft.id]);
        await kind.before?.(tx, draft, 'post', lines);
        const { today, decimals } = await loadTenantSettings(tx, auth.tenantId);
        const opening = isOpening ? await openingDate(tx, auth.tenantId) : undefined;
        const date = opening ?? today;
        const values = await moveStock(tx, auth, type, kind.movements(draft, lines, decimals), {
          openingDate: opening,
        });
        const number = await nextNumber(tx, auth, prefix, Number(date.slice(0, 4)));
        await kind.postJournal?.(tx, auth, draft.id, values, memo(number, draft.note), date);
        const [posted] = await tx
          .update(table)
          .set({
            status: 'posted',
            number,
            // The date of the stock movements, which may be later than that of the draft.
            docDate: date,
            postedAt: sql`now()`,
            version: draft.version + 1,
          })
          .where(eq(table.id, draft.id))
          .returning();
        if (!posted) throw new Error(`The ${label} was not posted`);
        await kind.after?.(tx, auth, draft);
        await writeAudit(tx, auth, {
          action: 'post',
          entity,
          entityId: draft.id,
          after: { number },
        });
        return { status: 200, body: await one(tx, posted) };
      });
      return body;
    },
  );

  // Returns the reversal, a document of its own that points to the original.
  app.post(
    `${path}/:id/reverse`,
    {
      config: { access: 'manage_operations' },
      schema: {
        params: idParams,
        headers: idempotencyHeadersSchema,
        body: z.object({}),
        response: { 201: schema },
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => {
        const original = await lock(tx, request.params.id);
        if (original.status !== 'posted' || original.reversesId) {
          throw new AppError(
            'business_rule',
            `Only a posted ${label} can be reversed, and only once`,
            { code: 'not_reversible' },
          );
        }
        const lines = await kind.loadLines(tx, [original.id]);
        await kind.before?.(tx, original, 'reverse', lines);
        // Opening stock is undone on its own date, as if it had never been there.
        const opening = isOpening ? original.docDate : undefined;
        const date = opening ?? (await loadTenantSettings(tx, auth.tenantId)).today;
        await reverseStock(tx, auth, type, lines.map(({ id }) => id), { openingDate: opening });
        const number = await nextNumber(tx, auth, prefix, Number(date.slice(0, 4)));
        const note = `Reversal of ${original.number ?? ''}`;
        if (type !== 'transfer') {
          await reverse(tx, auth, type, original.id, { date, memo: memo(number, note) });
        }
        const { id, version, ...copied } = original;
        const [reversal] = await tx
          .insert(table)
          .values({
            ...copied,
            createdAt: sql`now()`,
            createdBy: auth.userId,
            docDate: date,
            note,
            number,
            postedAt: sql`now()`,
            reversesId: id,
          })
          .returning();
        if (!reversal) throw new Error('Reversal was not created');
        await tx
          .update(table)
          .set({ status: 'reversed', reversedById: reversal.id, version: version + 1 })
          .where(eq(table.id, id));
        await kind.after?.(tx, auth, original);
        await writeAudit(tx, auth, {
          action: 'reverse',
          entity,
          entityId: id,
          after: { reversedBy: number },
        });
        return { status: 201, body: await one(tx, reversal) };
      });
      return reply.status(201).send(body);
    },
  );
}

/**
 * A changed or new number was counted now, so it is compared with the stock now. Other lines keep
 * the stock they were counted against.
 */
async function saveCountLines(
  tx: Transaction,
  auth: Auth,
  parentId: string,
  { warehouseId, lines }: z.infer<typeof createStockCountSchema>,
  before?: typeof stockCounts.$inferSelect,
): Promise<void> {
  const old = await tx
    .delete(stockCountLines)
    .where(eq(stockCountLines.parentId, parentId))
    .returning();
  const counted = new Map(
    before?.warehouseId === warehouseId ? old.map((line) => [line.itemId, line]) : [],
  );
  const stock = await stockOf(tx, warehouseId, lines.map(({ itemId }) => itemId));
  await tx.insert(stockCountLines).values(
    lines.map(({ itemId, countedQty }, index) => {
      const same = counted.get(itemId);
      return {
        tenantId: auth.tenantId,
        createdBy: auth.userId,
        parentId,
        lineNo: index + 1,
        itemId,
        countedQty,
        expectedQty:
          same && new Decimal(same.countedQty).eq(countedQty)
            ? same.expectedQty
            : (stock.get(itemId) ?? '0'),
      };
    }),
  );
}

const OPENING_STOCK: StockDocumentKind<
  typeof stockCounts.$inferSelect,
  z.infer<typeof createOpeningStockSchema>,
  OpeningStock['lines'][number] & { parentId: string }
> = {
  entity: 'stock_counts',
  path: 'opening-stock',
  type: 'opening_balance',
  label: 'opening stock',
  prefix: 'OPS',
  table: stockCounts,
  where: eq(stockCounts.isOpening, true),
  fixed: { isOpening: true },
  createSchema: createOpeningStockSchema,
  updateSchema: updateOpeningStockSchema,
  schema: openingStockSchema,
  columnsOf: ({ warehouseId }) => ({ warehouseId }),
  warehousesOf: ({ warehouseId }) => [warehouseId],
  saveLines: async (tx, auth, parentId, { lines }) => {
    await tx.delete(stockCountLines).where(eq(stockCountLines.parentId, parentId));
    await tx.insert(stockCountLines).values(
      lines.map(({ itemId, qty, unitCost }, index) => ({
        tenantId: auth.tenantId,
        createdBy: auth.userId,
        parentId,
        lineNo: index + 1,
        itemId,
        expectedQty: '0',
        countedQty: qty,
        unitCost,
      })),
    );
  },
  loadLines: (tx, ids) =>
    tx
      .select({
        id: stockCountLines.id,
        parentId: stockCountLines.parentId,
        itemId: stockCountLines.itemId,
        sku: items.sku,
        name: items.name,
        qty: stockCountLines.countedQty,
        unitCost: sql<string>`coalesce(${stockCountLines.unitCost}, 0)`,
      })
      .from(stockCountLines)
      .innerJoin(items, eq(items.id, stockCountLines.itemId))
      .where(inArray(stockCountLines.parentId, ids))
      .orderBy(asc(stockCountLines.lineNo)),
  movements: ({ warehouseId }, lines, decimals) =>
    lines.map(({ id, itemId, qty, unitCost }) => ({
      sourceLineId: id,
      itemId,
      warehouseId,
      quantity: qty,
      value: roundMoney(new Decimal(qty).times(unitCost), decimals),
    })),
  postJournal: async (tx, auth, id, values, text, date) => {
    const none = { money: [], inputTax: '0', outputTax: '0', taxDue: '0' };
    await post(
      tx,
      auth,
      'opening_balance',
      { ...none, stock: total(values) },
      { id, date, memo: text },
    );
  },
};

/** For imports. The draft is checked and posted on its screen. */
export const draftOpeningStock = (
  tx: Transaction,
  auth: Auth,
  input: z.infer<typeof createOpeningStockSchema>,
) => createDraft(OPENING_STOCK, tx, auth, input);

export function registerStockDocuments(root: FastifyInstance, db: Database): void {
  // Also how stock is adjusted: count only the items that are wrong, and say why in the note.
  registerStockDocument<
    typeof stockCounts.$inferSelect,
    z.infer<typeof createStockCountSchema>,
    StockCount['lines'][number] & { parentId: string }
  >(root, db, {
    entity: 'stock_counts',
    path: 'stock-counts',
    type: 'stock_count',
    label: 'stock count',
    prefix: 'CNT',
    table: stockCounts,
    where: eq(stockCounts.isOpening, false),
    createSchema: createStockCountSchema,
    updateSchema: updateStockCountSchema,
    schema: stockCountSchema,
    columnsOf: ({ warehouseId }) => ({ warehouseId }),
    warehousesOf: ({ warehouseId }) => [warehouseId],
    saveLines: saveCountLines,
    loadLines: (tx, ids) =>
      tx
        .select({
          id: stockCountLines.id,
          parentId: stockCountLines.parentId,
          itemId: stockCountLines.itemId,
          sku: items.sku,
          name: items.name,
          expectedQty: stockCountLines.expectedQty,
          countedQty: stockCountLines.countedQty,
        })
        .from(stockCountLines)
        .innerJoin(items, eq(items.id, stockCountLines.itemId))
        .where(inArray(stockCountLines.parentId, ids))
        .orderBy(asc(stockCountLines.lineNo)),
    movements: ({ warehouseId }, lines) =>
      lines.flatMap(({ id, itemId, expectedQty, countedQty }) => {
        const quantity = new Decimal(countedQty).minus(expectedQty);
        if (quantity.isZero()) return [];
        const line = { sourceLineId: id, itemId, warehouseId, quantity };
        return quantity.gt(0) ? { ...line, costing: 'found' as const } : line;
      }),
    postJournal: async (tx, auth, id, values, text, date) => {
      const loss = total(values.filter((value) => value.lt(0))).abs();
      const gain = total(values.filter((value) => value.gt(0)));
      await post(
        tx,
        auth,
        'stock_count',
        { loss, gain },
        { id, date, memo: text },
      );
    },
  });

  registerStockDocument(root, db, OPENING_STOCK);

  // Posts no journal entry, because the value stays in the same Inventory account.
  registerStockDocument<
    typeof transfers.$inferSelect,
    z.infer<typeof createTransferSchema>,
    Transfer['lines'][number] & { parentId: string }
  >(root, db, {
    entity: 'transfers',
    path: 'transfers',
    type: 'transfer',
    label: 'transfer',
    // TRF is taken by cash transfers.
    prefix: 'STF',
    table: transfers,
    createSchema: createTransferSchema,
    updateSchema: updateTransferSchema,
    schema: transferSchema,
    columnsOf: ({ fromWarehouseId, toWarehouseId }) => ({ fromWarehouseId, toWarehouseId }),
    warehousesOf: ({ fromWarehouseId, toWarehouseId }) => [fromWarehouseId, toWarehouseId],
    saveLines: async (tx, auth, parentId, { lines }) => {
      await tx.delete(transferLines).where(eq(transferLines.parentId, parentId));
      const owned = { tenantId: auth.tenantId, createdBy: auth.userId, parentId };
      await tx
        .insert(transferLines)
        .values(lines.map((line, index) => ({ ...owned, ...line, lineNo: index + 1 })));
    },
    loadLines: (tx, ids) =>
      tx
        .select({
          id: transferLines.id,
          parentId: transferLines.parentId,
          itemId: transferLines.itemId,
          sku: items.sku,
          name: items.name,
          qty: transferLines.qty,
        })
        .from(transferLines)
        .innerJoin(items, eq(items.id, transferLines.itemId))
        .where(inArray(transferLines.parentId, ids))
        .orderBy(asc(transferLines.lineNo)),
    movements: ({ fromWarehouseId, toWarehouseId }, lines) =>
      lines.flatMap(({ id, itemId, qty }): StockLine[] => [
        {
          sourceLineId: id,
          itemId,
          warehouseId: fromWarehouseId,
          quantity: new Decimal(qty).negated(),
        },
        { sourceLineId: id, itemId, warehouseId: toWarehouseId, quantity: qty, costing: 'transferred' },
      ]),
  });
}
