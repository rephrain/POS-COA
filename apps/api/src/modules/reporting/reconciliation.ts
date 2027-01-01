import type { Transaction } from '@pos/db';
import { Decimal } from '@pos/shared';
import { sql } from 'drizzle-orm';
import { roleBalance } from '../accounting/posting/queries.ts';
import { unpaidTax } from '../accounting/tax-settlements.ts';
import { differingBalances } from '../inventory/stock.ts';
import { unbilledValue } from '../purchasing/bills.ts';
import type { Problem } from './alerts.ts';
import { payablesAging, receivablesAging, stockValuation } from './documents.ts';
import { trialBalance } from './statements.ts';

/** After every entry, because an open period can be ahead of today. */
const END = '9999-12-31';

/**
 * Compares the control accounts with the documents they stand for. Changes nothing: a difference
 * is a mistake in the app, and correcting it here would hide that. Run it in a snapshot, or a
 * sale in between looks like a difference.
 */
export async function findMismatches(tx: Transaction, decimals: number): Promise<Problem[]> {
  const problems: Problem[] = [];
  const compare = (subject: string, left: string, a: string, right: string, b: string) => {
    if (new Decimal(a).eq(b)) return;
    const [x, y] = [a, b].map((amount) => new Decimal(amount).toFixed());
    problems.push({ subject, message: `${subject}: ${left} ${x ?? ''}, but ${right} ${y ?? ''}.` });
  };

  const { debit, credit } = await trialBalance(tx, END);
  compare('Trial balance', 'debits are', debit, 'credits are', credit);
  // Two entries could make up for each other.
  const { rows } = await tx.execute<{ count: string }>(sql`
    SELECT count(*)::text AS count FROM (
      SELECT FROM journal_lines GROUP BY entry_id HAVING sum(debit) <> sum(credit)) e`);
  compare('Journal entries', 'entries that do not balance:', rows[0]?.count ?? '0', 'there should be', '0');

  for (const report of [receivablesAging, payablesAging, stockValuation]) {
    for (const { name, report: documents, ledger } of (await report(tx, END)).checks) {
      compare(name, 'the ledger has', ledger, 'the documents add up to', documents);
    }
  }
  const credited = async (role: 'GRNI' | 'TAX_DUE') => new Decimal(await roleBalance(tx, role, END)).negated().toFixed();
  compare('Goods Received Not Invoiced', 'the ledger has', await credited('GRNI'), 'the documents add up to', await unbilledValue(tx, decimals));
  compare('Tax Payable', 'the ledger has', await credited('TAX_DUE'), 'the documents add up to', await unpaidTax(tx));
  compare('Stock on hand', 'items that differ from their movements:', String(await differingBalances(tx)), 'there should be', '0');
  return problems;
}
