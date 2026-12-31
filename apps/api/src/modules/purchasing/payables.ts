import { supplierBills, suppliers, type Transaction } from '@pos/db';
import { Decimal, type Amount } from '@pos/shared';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { AppError } from '../../errors.ts';

/**
 * What a supplier is owed. Accounts Payable always equals the open bills less the supplier credit:
 * - a bill is open for its total, less payments and the part of returns that lowered it. A bill
 *   that was paid at once was never owed
 * - a return of goods that were paid already leaves a credit, for a later bill or a refund
 *
 * Reversals are posted documents too, so they are left out by `reverses_id`.
 */
export const openAmount = sql<string>`(CASE WHEN supplier_bills.method_id IS NULL THEN supplier_bills.total ELSE 0 END
  - coalesce((SELECT sum(a.amount) FROM payment_allocations a
      JOIN supplier_payments p ON p.id = a.parent_id
      WHERE a.bill_id = supplier_bills.id AND p.status = 'posted'), 0)
  - coalesce((SELECT sum(r.applied_amount) FROM purchase_returns r
      WHERE r.bill_id = supplier_bills.id AND r.status = 'posted' AND r.reverses_id IS NULL), 0))`;

/** Every change of what a supplier is owed holds the supplier, so nothing is paid or used twice. */
export async function lockSupplier(tx: Transaction, id: string): Promise<{ name: string }> {
  const [supplier] = await tx
    .select({ name: suppliers.name })
    .from(suppliers)
    .where(eq(suppliers.id, id))
    .for('no key update');
  if (!supplier) {
    throw new AppError('business_rule', 'The supplier does not exist', { code: 'invalid_reference' });
  }
  return supplier;
}

/** The posted bills of a supplier, those due first at the top. */
export async function loadBills(tx: Transaction, supplierId: string) {
  return tx
    .select({
      id: supplierBills.id,
      number: sql<string>`${supplierBills.number}`,
      supplierRef: supplierBills.supplierRef,
      docDate: supplierBills.docDate,
      dueDate: supplierBills.dueDate,
      total: supplierBills.total,
      openAmount,
    })
    .from(supplierBills)
    .where(
      and(
        eq(supplierBills.supplierId, supplierId),
        eq(supplierBills.status, 'posted'),
        isNull(supplierBills.methodId),
        isNull(supplierBills.reversesId),
      ),
    )
    .orderBy(asc(supplierBills.dueDate), asc(supplierBills.id));
}

/** What the supplier owes back and was not used or refunded yet. */
export async function loadCredit(tx: Transaction, supplierId: string): Promise<Decimal> {
  const { rows } = await tx.execute<{ credit: string }>(sql`
    SELECT ((SELECT coalesce(sum(r.total - r.applied_amount), 0) FROM purchase_returns r
        WHERE r.supplier_id = ${supplierId} AND r.bill_id IS NOT NULL
          AND r.status = 'posted' AND r.reverses_id IS NULL)
      + (SELECT coalesce(sum(p.amount), 0) FROM supplier_payments p
        WHERE p.supplier_id = ${supplierId} AND p.status = 'posted' AND p.reverses_id IS NULL)
      - (SELECT coalesce(sum(a.amount), 0) FROM payment_allocations a
        JOIN supplier_payments p ON p.id = a.parent_id
        WHERE p.supplier_id = ${supplierId} AND p.status = 'posted')
      - (SELECT coalesce(sum(m.amount), 0) FROM money_entries m
        WHERE m.supplier_id = ${supplierId} AND m.status = 'posted' AND m.reverses_id IS NULL)
    )::text AS credit`);
  return new Decimal(rows[0]?.credit ?? 0);
}

/** Holds the supplier, and refuses to use more credit than there is. */
export async function assertCredit(tx: Transaction, supplierId: string, used: Amount): Promise<void> {
  const { name } = await lockSupplier(tx, supplierId);
  const credit = await loadCredit(tx, supplierId);
  if (credit.lt(used)) {
    throw new AppError('business_rule', `The credit at ${name} is only ${credit.toFixed()}`, {
      code: 'no_credit',
      details: { credit: credit.toFixed(4) },
    });
  }
}

/** Refuses to undo a bill that was paid, or whose goods went back. Lock the supplier first. */
export async function assertUnsettled(tx: Transaction, billId: string): Promise<void> {
  const { rows } = await tx.execute<{ number: string }>(sql`
    SELECT p.number FROM payment_allocations a JOIN supplier_payments p ON p.id = a.parent_id
    WHERE a.bill_id = ${billId} AND p.status = 'posted'
    UNION ALL
    SELECT r.number FROM purchase_returns r
    WHERE r.bill_id = ${billId} AND r.status = 'posted' AND r.reverses_id IS NULL
    LIMIT 1`);
  if (rows[0]) {
    throw new AppError('business_rule', `Reverse ${rows[0].number} first, which settles this bill`, {
      code: 'settled',
    });
  }
}
