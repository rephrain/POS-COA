import { suppliers, withTenant, type Database, type StockDocumentTable, type Transaction } from '@pos/db';
import {
  API_PREFIX,
  datedQuerySchema,
  idempotencyHeadersSchema,
  listResponseSchema,
  reverseSchema,
  versionSchema,
  type Permission,
} from '@pos/shared';
import { and, desc, eq, gte, inArray, lte, sql, type SQL } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { z } from 'zod';
import { idParams, requireAuth } from '../../access.ts';
import type { Auth } from '../../app.ts';
import { writeAudit } from '../../audit.ts';
import { AppError, assertVersion } from '../../errors.ts';
import { runOnce } from '../../idempotency.ts';
import { toPage } from '../../list.ts';
import { nextNumber } from '../../numbering.ts';
import { reverse } from '../accounting/posting/engine.ts';
import { loadTenantSettings } from '../tenancy/settings.ts';

type Document = StockDocumentTable['$inferSelect'];
type Columns = Record<string, string | boolean | null>;

/** What differs between supplier bills, payments and returns. */
export interface PayableKind<Row extends Document, Input extends object, Line extends object> {
  entity: string;
  path: string;
  /** The source type of its journal entry. */
  typeOf: (row: Row) => 'supplier_bill' | 'direct_purchase' | 'supplier_payment' | 'purchase_return';
  label: string;
  prefix: string;
  /** Who may draft, post and reverse it. */
  access: Permission;
  /** The real table, typed as the columns that all have. */
  table: StockDocumentTable;
  createSchema: z.ZodType<Input>;
  updateSchema: z.ZodType<Input & { version: number }>;
  schema: z.ZodType;
  /** Which rows of the table are of this kind. All, unless given. */
  where?: SQL;
  /** More text to search in, besides the number, the note and the supplier. */
  search?: SQL;
  /** Checks a draft, and works out everything that is stored for it. */
  prepare: (tx: Transaction, auth: Auth, input: Input) => Promise<{ columns: Columns; lines: Line[] }>;
  /** Replaces the lines of a draft. */
  saveLines: (tx: Transaction, auth: Auth, id: string, lines: Line[]) => Promise<void>;
  /** Adds the lines, and names of other records. */
  withDetails: (tx: Transaction, rows: Row[]) => Promise<object[]>;
  /**
   * Checks everything again and posts it. Returns what changes on the document. Take locks in this
   * order: supplier, receipts, stock, and last the number.
   */
  post: (
    tx: Transaction,
    auth: Auth,
    row: Row,
    issueNumber: (date: string) => Promise<string>,
  ) => Promise<Columns & { number: string }>;
  /** Undoes everything but the journal entry. Returns whether stock changed, which is dated today. */
  undo: (tx: Transaction, auth: Auth, row: Row) => Promise<boolean>;
}

export const memo = (number: string, note: string | null) => (note ? `${number}: ${note}` : number);

export async function supplierNames(tx: Transaction, ids: string[]): Promise<Map<string, string>> {
  const rows = await tx
    .select({ id: suppliers.id, name: suppliers.name })
    .from(suppliers)
    .where(inArray(suppliers.id, ids));
  return new Map(rows.map(({ id, name }) => [id, name]));
}

export function registerPayable<Row extends Document, Input extends object, Line extends object>(
  root: FastifyInstance,
  db: Database,
  kind: PayableKind<Row, Input, Line>,
): void {
  const app = root.withTypeProvider<ZodTypeProvider>();
  const { entity, table, label, prefix, schema, access } = kind;
  const path = `${API_PREFIX}/${kind.path}`;

  const one = async (tx: Transaction, row: Document) => {
    // Drizzle reads the columns of the real table.
    const [found] = await kind.withDetails(tx, [row as Row]);
    if (!found) throw new Error(`The ${label} was not loaded`);
    return found;
  };
  /** Holds the document, so two requests cannot post, edit or reverse it together. */
  const lock = async (tx: Transaction, id: string): Promise<Row> => {
    const [row] = await tx.select().from(table).where(and(eq(table.id, id), kind.where)).for('no key update');
    if (!row) throw new AppError('not_found', `This ${label} was not found`);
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
      const text = sql`concat_ws(' ', ${number}, ${note}, ${kind.search ?? null},
        (SELECT s.name FROM suppliers s WHERE s.id = ${table}.supplier_id))`;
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
              q ? sql`position(lower(${q}) in lower(${text})) > 0` : undefined,
            ),
          )
          .orderBy(desc(docDate), desc(id))
          .limit(limit + 1);
        const page = toPage(rows, limit, (row) => row.id);
        return { ...page, items: await kind.withDetails(tx, page.items as Row[]) };
      });
    },
  );

  app.post(
    path,
    { config: { access }, schema: { body: kind.createSchema, response: { 201: schema } } },
    async (request, reply) => {
      const auth = requireAuth(request);
      const input = request.body as Input;
      const created = await withTenant(db, auth.tenantId, async (tx) => {
        const { today } = await loadTenantSettings(tx, auth.tenantId);
        const { columns, lines } = await kind.prepare(tx, auth, input);
        const [row] = await tx
          .insert(table)
          .values({ docDate: today, ...columns, tenantId: auth.tenantId, createdBy: auth.userId })
          .returning();
        if (!row) throw new Error(`The ${label} was not created`);
        await kind.saveLines(tx, auth, row.id, lines);
        await writeAudit(tx, auth, {
          action: 'create',
          entity,
          entityId: row.id,
          after: { ...columns, lines },
        });
        return one(tx, row);
      });
      return reply.status(201).send(created);
    },
  );

  app.patch(
    `${path}/:id`,
    {
      config: { access },
      schema: { params: idParams, body: kind.updateSchema, response: { 200: schema } },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { version, ...input } = request.body as Input & { version: number };
      return withTenant(db, auth.tenantId, async (tx) => {
        const before = await lock(tx, request.params.id);
        assertDraft(before);
        assertVersion(before, version);
        const old = await one(tx, before);
        const { columns, lines } = await kind.prepare(tx, auth, input as unknown as Input);
        const [after] = await tx
          .update(table)
          .set({ ...columns, version: version + 1 })
          .where(eq(table.id, before.id))
          .returning();
        if (!after) throw new Error(`The ${label} was not updated`);
        await kind.saveLines(tx, auth, before.id, lines);
        // The same fields as in `columns`, as they were.
        const fields = Object.entries(old).filter(
          ([field]) => field in columns || field === 'lines' || field === 'allocations',
        );
        await writeAudit(tx, auth, {
          action: 'update',
          entity,
          entityId: before.id,
          before: Object.fromEntries(fields),
          after: { ...columns, lines },
        });
        return one(tx, after);
      });
    },
  );

  app.post(
    `${path}/:id/post`,
    {
      config: { access },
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
        const changes = await kind.post(tx, auth, draft, (date) =>
          nextNumber(tx, auth, prefix, Number(date.slice(0, 4))),
        );
        const [posted] = await tx
          .update(table)
          .set({ ...changes, status: 'posted', postedAt: sql`now()`, version: draft.version + 1 })
          .where(eq(table.id, draft.id))
          .returning();
        if (!posted) throw new Error(`The ${label} was not posted`);
        await writeAudit(tx, auth, {
          action: 'post',
          entity,
          entityId: draft.id,
          after: { number: changes.number },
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
      config: { access },
      schema: {
        params: idParams,
        headers: idempotencyHeadersSchema,
        body: reverseSchema,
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
        const { today } = await loadTenantSettings(tx, auth.tenantId);
        const { docDate } = original;
        const date = request.body.date ?? (today > docDate ? today : docDate);
        if (date < docDate) {
          throw new AppError('business_rule', 'A reversal cannot be dated before the original', {
            code: 'invalid_date',
          });
        }
        if ((await kind.undo(tx, auth, original)) && date !== today) {
          throw new AppError(
            'business_rule',
            `This changes the stock, so the reversal must be dated ${today}`,
            { code: 'stock_date' },
          );
        }
        const number = await nextNumber(tx, auth, prefix, Number(date.slice(0, 4)));
        const note = `Reversal of ${original.number ?? ''}`;
        await reverse(tx, auth, kind.typeOf(original), original.id, { date, memo: memo(number, note) });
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
