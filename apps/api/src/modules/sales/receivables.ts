import { customers, sales, type Transaction } from '@pos/db';
import { Decimal, type Amount } from '@pos/shared';
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { AppError } from '../../errors.ts';

/**
 * What customers owe. Accounts Receivable always equals the open amounts of all invoices. An
 * invoice is a sale that was not fully paid at once. It is open for its total, less:
 * - what was paid with the sale, and with receipts since
 * - the part of returns that lowered it
 * - what was written off
 *
 * Reversals are posted documents too, so they are left out by `reverses_id`.
 */
export const openAmount = sql<string>`(sales.total
  - coalesce((SELECT sum(p.amount) FROM sale_payments p WHERE p.parent_id = sales.id), 0)
  - coalesce((SELECT sum(a.amount) FROM receipt_allocations a
      JOIN customer_receipts r ON r.id = a.parent_id
      WHERE a.sale_id = sales.id AND r.status = 'posted'), 0)
  - coalesce((SELECT sum(b.applied_amount) FROM sales_returns b
      WHERE b.sale_id = sales.id AND b.status = 'posted' AND b.reverses_id IS NULL), 0)
  - coalesce((SELECT sum(m.amount) FROM money_entries m
      WHERE m.sale_id = sales.id AND m.status = 'posted' AND m.reverses_id IS NULL), 0))`;

export const isInvoice = and(
  isNotNull(sales.customerId),
  eq(sales.status, 'posted'),
  isNull(sales.reversesId),
);

/**
 * Every change of what a customer owes holds the customer, so nothing is paid twice and the credit
 * limit holds. Take it after the shift and the sale, and before items and stock.
 */
export async function holdCustomer(tx: Transaction, id: string) {
  const [customer] = await tx.select().from(customers).where(eq(customers.id, id)).for('no key update');
  if (!customer) {
    throw new AppError('business_rule', 'The customer does not exist', { code: 'invalid_reference' });
  }
  return customer;
}
type Customer = Awaited<ReturnType<typeof holdCustomer>>;

/** Hold the customer first. */
export async function assertWithinLimit(
  tx: Transaction,
  { id, name, creditLimit }: Customer,
  credit: Amount,
): Promise<void> {
  if (creditLimit === null) return;
  const [owed] = await tx
    .select({ amount: sql<string>`coalesce(sum(${openAmount}), 0)::text` })
    .from(sales)
    .where(and(eq(sales.customerId, id), isInvoice));
  const left = Decimal.max(new Decimal(creditLimit).minus(owed?.amount ?? 0), 0);
  if (left.lt(credit)) {
    throw new AppError(
      'business_rule',
      left.isZero() ? `${name} has no credit left` : `${name} has only ${left.toFixed()} credit left`,
      { code: 'credit_limit', details: { available: left.toFixed(4) } },
    );
  }
}

/** Holds the customer of an invoice, then reads what is open on it. */
export async function holdInvoice(tx: Transaction, saleId: string) {
  const [sale] = await tx
    .select({ customerId: sales.customerId })
    .from(sales)
    .where(and(eq(sales.id, saleId), isInvoice));
  if (sale?.customerId) {
    await holdCustomer(tx, sale.customerId);
    const [invoice] = await tx
      .select({
        customerId: sql<string>`${sales.customerId}`,
        number: sql<string>`${sales.number}`,
        docDate: sales.docDate,
        openAmount,
      })
      .from(sales)
      .where(and(eq(sales.id, saleId), isInvoice));
    if (invoice) return invoice;
  }
  throw new AppError('business_rule', 'The invoice does not exist, or was voided', {
    code: 'invalid_reference',
  });
}

/** Holds the invoice, and refuses to take off more than is open, or before it was made. */
export async function assertOpen(
  tx: Transaction,
  saleId: string,
  amount: Amount,
  date: string,
): Promise<{ customerId: string; number: string }> {
  const invoice = await holdInvoice(tx, saleId);
  const open = new Decimal(invoice.openAmount);
  if (open.lt(amount)) {
    throw new AppError('business_rule', `Only ${open.toFixed()} is open on ${invoice.number}`, {
      code: 'over_paid',
      details: { saleId, open: open.toFixed(4) },
    });
  }
  if (date < invoice.docDate) {
    throw new AppError(
      'business_rule',
      `The date cannot be before ${invoice.number} of ${invoice.docDate}`,
      { code: 'invalid_date' },
    );
  }
  return invoice;
}

/** The write-off of an invoice, if it stands. Hold the customer first. */
export async function findWriteOff(tx: Transaction, saleId: string): Promise<string | undefined> {
  const { rows } = await tx.execute<{ number: string }>(sql`
    SELECT number FROM money_entries
    WHERE sale_id = ${saleId} AND status = 'posted' AND reverses_id IS NULL LIMIT 1`);
  return rows[0]?.number;
}

/** Refuses to void a sale that was paid or written off since. Hold the customer first. */
export async function assertNotCollected(tx: Transaction, saleId: string): Promise<void> {
  const { rows } = await tx.execute<{ number: string }>(sql`
    SELECT r.number FROM receipt_allocations a JOIN customer_receipts r ON r.id = a.parent_id
    WHERE a.sale_id = ${saleId} AND r.status = 'posted' LIMIT 1`);
  const number = rows[0]?.number ?? (await findWriteOff(tx, saleId));
  if (number) {
    throw new AppError('business_rule', `Reverse ${number} first, which settles this sale`, {
      code: 'collected',
    });
  }
}
