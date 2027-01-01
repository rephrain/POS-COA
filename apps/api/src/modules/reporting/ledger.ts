import { accounts, type Transaction } from '@pos/db';
import type { Ledger } from '@pos/shared';
import { eq, sql } from 'drizzle-orm';
import { AppError } from '../../errors.ts';
import { toPage } from '../../list.ts';

/** Part of a list of lines, the oldest first. */
export interface Page {
  from: string;
  to: string;
  cursor?: string | undefined;
  limit: number;
}

type Totals = Pick<Ledger, 'opening' | 'debit' | 'credit' | 'closing' | 'items'>;

export async function ledger(
  tx: Transaction,
  { accountId, from, to, cursor, limit }: Page & { accountId: string },
): Promise<Ledger> {
  const [account] = await tx
    .select({ id: accounts.id, code: accounts.code, name: accounts.name, type: accounts.type })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (!account) throw new AppError('not_found', 'Account not found');
  const amount =
    account.type === 'asset' || account.type === 'expense'
      ? sql`l.debit - l.credit`
      : sql`l.credit - l.debit`;
  // One statement, so the lines and the totals agree while others are posting.
  const { rows } = await tx.execute<Totals & Record<string, unknown>>(sql`
    WITH lines AS MATERIALIZED (
      SELECT l.id, e.entry_date, e.id AS entry_id, l.line_no, e.source_type, e.number, e.memo,
        l.debit, l.credit, ${amount} AS amount,
        sum(${amount}) OVER (ORDER BY e.entry_date, e.id, l.line_no) AS balance
      FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
      WHERE l.account_id = ${accountId} AND e.entry_date <= ${to}
    ), page AS (
      SELECT * FROM lines
      WHERE entry_date >= ${from}
        ${cursor ? sql`AND (entry_date, entry_id, line_no) > (SELECT c.entry_date, c.entry_id, c.line_no FROM lines c WHERE c.id = ${cursor})` : sql``}
      ORDER BY entry_date, entry_id, line_no
      LIMIT ${limit + 1}
    )
    SELECT
      coalesce(sum(amount) FILTER (WHERE entry_date < ${from}), 0)::numeric(19,4)::text AS opening,
      coalesce(sum(debit) FILTER (WHERE entry_date >= ${from}), 0)::numeric(19,4)::text AS debit,
      coalesce(sum(credit) FILTER (WHERE entry_date >= ${from}), 0)::numeric(19,4)::text AS credit,
      coalesce(sum(amount), 0)::numeric(19,4)::text AS closing,
      (SELECT coalesce(json_agg(json_build_object(
          'id', id, 'date', entry_date::text, 'sourceType', source_type, 'number', number,
          'memo', memo, 'debit', debit::text, 'credit', credit::text, 'balance', balance::text
        ) ORDER BY entry_date, entry_id, line_no), '[]') FROM page) AS items
    FROM lines`);
  const [totals] = rows;
  if (!totals) throw new Error('The ledger was not added up');
  return { account, ...totals, ...toPage(totals.items, limit, ({ id }) => id) };
}
