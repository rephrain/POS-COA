import type { Transaction } from '@pos/db';
import { journalEntries, journalLines } from '@pos/db/journal';
import type { BankLine, datedQuerySchema, Journal } from '@pos/shared';
import { and, asc, desc, eq, gte, inArray, lte, min, not, notInArray, sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';

async function select(tx: Transaction, where: SQL | undefined, limit: number): Promise<Journal[]> {
  const entries = await tx
    .select({
      id: journalEntries.id,
      number: journalEntries.number,
      date: journalEntries.entryDate,
      sourceType: journalEntries.sourceType,
      memo: journalEntries.memo,
      // Written out, because Drizzle leaves out the table name and would compare r with itself.
      reversed: sql<boolean>`EXISTS (
        SELECT FROM journal_entries r WHERE r.source_id = journal_entries.source_id
          AND r.source_type = journal_entries.source_type || '_reversal')`,
    })
    .from(journalEntries)
    .where(where)
    .orderBy(desc(journalEntries.entryDate), desc(journalEntries.id))
    .limit(limit);
  if (entries.length === 0) return [];

  const lines = await tx
    .select({
      entryId: journalLines.entryId,
      accountId: journalLines.accountId,
      debit: journalLines.debit,
      credit: journalLines.credit,
    })
    .from(journalLines)
    .where(inArray(journalLines.entryId, entries.map(({ id }) => id)))
    .orderBy(asc(journalLines.lineNo));
  const byEntry = Map.groupBy(lines, ({ entryId }) => entryId);
  return entries.map((entry) => ({ ...entry, lines: byEntry.get(entry.id) ?? [] }));
}

/** Journal entries of every source, newest first, with one extra to detect another page. */
export function listJournals(
  tx: Transaction,
  { cursor, limit, from, to, q }: z.infer<typeof datedQuerySchema>,
): Promise<Journal[]> {
  const { entryDate, id, memo, number } = journalEntries;
  return select(
    tx,
    and(
      cursor
        ? sql`(${entryDate}, ${id}) < (SELECT c.entry_date, c.id FROM journal_entries c WHERE c.id = ${cursor})`
        : undefined,
      from ? gte(entryDate, from) : undefined,
      to ? lte(entryDate, to) : undefined,
      q ? sql`position(lower(${q}) in lower(concat_ws(' ', ${number}, ${memo}))) > 0` : undefined,
    ),
    limit + 1,
  );
}

export async function getJournal(tx: Transaction, id: string): Promise<Journal | undefined> {
  return (await select(tx, eq(journalEntries.id, id), 1))[0];
}

export async function getJournalSource(tx: Transaction, id: string) {
  const [entry] = await tx
    .select({
      type: journalEntries.sourceType,
      number: journalEntries.number,
      id: journalEntries.sourceId,
      date: journalEntries.entryDate,
    })
    .from(journalEntries)
    .where(eq(journalEntries.id, id));
  return entry;
}

/** The date of the first entry that is not an opening balance or the reversal of one. */
export async function firstEntryDate(tx: Transaction): Promise<string | null> {
  const [first] = await tx
    .select({ date: min(journalEntries.entryDate) })
    .from(journalEntries)
    .where(notInArray(journalEntries.sourceType, ['opening_balance', 'opening_balance_reversal']));
  return first?.date ?? null;
}

const signed = sql<string>`${journalLines.debit} - ${journalLines.credit}`;
/** Whether an earlier statement has this line. Written out, as in `select`. */
const isReconciled = sql`EXISTS (
  SELECT FROM reconciliation_lines r WHERE r.journal_line_id = journal_lines.id AND NOT r.undone)`;

/** Lines of an account that were on no statement yet, the oldest first. */
export function listUnreconciled(
  tx: Transaction,
  accountId: string,
  to: string,
  chosen: { ids: string[] } | { limit: number },
): Promise<BankLine[]> {
  const query = tx
    .select({
      id: journalLines.id,
      date: journalEntries.entryDate,
      sourceType: journalEntries.sourceType,
      number: journalEntries.number,
      memo: journalEntries.memo,
      amount: sql<string>`(${signed})::text`,
    })
    .from(journalLines)
    .innerJoin(journalEntries, eq(journalEntries.id, journalLines.entryId))
    .where(
      and(
        eq(journalLines.accountId, accountId),
        lte(journalEntries.entryDate, to),
        not(isReconciled),
        'ids' in chosen ? inArray(journalLines.id, chosen.ids) : undefined,
      ),
    )
    .orderBy(asc(journalEntries.entryDate), asc(journalLines.id));
  return 'ids' in chosen ? query : query.limit(chosen.limit);
}

/** The sum of all lines of an account that were on a statement. */
export async function reconciledBalance(tx: Transaction, accountId: string): Promise<string> {
  const [row] = await tx
    .select({ sum: sql<string>`coalesce(sum(${signed}), 0)::numeric(19,4)::text` })
    .from(journalLines)
    .where(and(eq(journalLines.accountId, accountId), isReconciled));
  return row?.sum ?? '0';
}
