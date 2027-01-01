import type { StockDocumentTable, Transaction } from '@pos/db';
import type { datedQuerySchema } from '@pos/shared';
import { and, desc, eq, gte, lte, sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import type { Auth } from '../../app.ts';
import { writeAudit } from '../../audit.ts';
import { AppError } from '../../errors.ts';
import { toPage } from '../../list.ts';
import { nextNumber } from '../../numbering.ts';
import { post, reverse } from './posting/engine.ts';
import type { EventType, PostingEvents } from './posting/rules.ts';

/** Documents that are posted by the request that creates them. */
export interface PostedKind<T extends EventType> {
  /** The real table, typed as the columns that all have. */
  table: StockDocumentTable;
  entity: string;
  label: string;
  prefix: string;
  type: T;
  /** Which rows of the table are of this kind. All, unless given. */
  where?: SQL;
}
type Row = StockDocumentTable['$inferSelect'];
type Columns = { docDate: string; note: string | null } & Record<string, string | number | boolean | null>;

const memo = (number: string, note: string | null) => (note ? `${number}: ${note}` : number);

/** Take every other lock first: this takes the number and then the period. */
export async function createPosted<T extends EventType>(
  tx: Transaction,
  auth: Auth,
  { table, entity, label, prefix, type }: PostedKind<T>,
  columns: Columns,
  event: PostingEvents[T],
  partner: { customerId?: string; supplierId?: string } = {},
): Promise<string> {
  const { docDate, note } = columns;
  const [draft] = await tx
    .insert(table)
    .values({ ...columns, tenantId: auth.tenantId, createdBy: auth.userId })
    .returning();
  if (!draft) throw new Error(`The ${label} was not created`);
  const number = await nextNumber(tx, auth, prefix, Number(docDate.slice(0, 4)));
  await post(tx, auth, type, event, { id: draft.id, date: docDate, memo: memo(number, note), ...partner });
  await tx
    .update(table)
    .set({ status: 'posted', number, postedAt: sql`now()` })
    .where(eq(table.id, draft.id));
  await writeAudit(tx, auth, { action: 'post', entity, entityId: draft.id, after: { ...columns, number } });
  return draft.id;
}

/** Holds a document that can be reversed. */
export async function holdPosted<T extends EventType>(
  tx: Transaction,
  { table, label, where }: PostedKind<T>,
  id: string,
): Promise<Row> {
  const [row] = await tx.select().from(table).where(and(eq(table.id, id), where)).for('no key update');
  if (!row) throw new AppError('not_found', `This ${label} was not found`);
  if (row.status !== 'posted' || row.reversesId) {
    throw new AppError('business_rule', `Only a posted ${label} can be reversed, and only once`, {
      code: 'not_reversible',
    });
  }
  return row;
}

/** Undoes a held document on its own date, as if it had never been there. */
export async function undoPosted<T extends EventType>(
  tx: Transaction,
  auth: Auth,
  { table, entity, label, prefix, type }: PostedKind<T>,
  original: Row,
  reason?: string,
): Promise<string> {
  const { id: reversesId, version, ...copied } = original;
  const { docDate: date } = original;
  const number = await nextNumber(tx, auth, prefix, Number(date.slice(0, 4)));
  const note = [`Reversal of ${original.number ?? ''}`, reason].filter(Boolean).join(': ');
  await reverse(tx, auth, type, reversesId, { date, memo: memo(number, note) });
  const [reversal] = await tx
    .insert(table)
    .values({ ...copied, createdAt: sql`now()`, createdBy: auth.userId, note, number, postedAt: sql`now()`, reversesId })
    .returning();
  if (!reversal) throw new Error(`The reversal of the ${label} was not created`);
  await tx
    .update(table)
    .set({ status: 'reversed', reversedById: reversal.id, version: version + 1 })
    .where(eq(table.id, reversesId));
  await writeAudit(tx, auth, {
    action: 'reverse',
    entity,
    entityId: reversesId,
    after: { reversedBy: number, ...(reason && { reason }) },
  });
  return reversal.id;
}

/** A page of IDs, the newest first. */
export async function listPosted<T extends EventType>(
  tx: Transaction,
  { table, where }: PostedKind<T>,
  { cursor, limit, from, to, q }: z.infer<typeof datedQuerySchema>,
) {
  const { docDate, id, number, note } = table;
  const rows = await tx
    .select({ id })
    .from(table)
    .where(
      and(
        where,
        cursor
          ? sql`(${docDate}, ${id}) < (SELECT c.doc_date, c.id FROM ${table} c WHERE c.id = ${cursor})`
          : undefined,
        from ? gte(docDate, from) : undefined,
        to ? lte(docDate, to) : undefined,
        q ? sql`position(lower(${q}) in lower(concat_ws(' ', ${number}, ${note}))) > 0` : undefined,
      ),
    )
    .orderBy(desc(docDate), desc(id))
    .limit(limit + 1);
  return toPage(rows, limit, (row) => row.id);
}
