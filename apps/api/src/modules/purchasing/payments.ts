import {
  paymentAllocations,
  paymentMethods,
  supplierBills,
  supplierPayments,
  withTenant,
  type Database,
  type Transaction,
} from '@pos/db';
import {
  API_PREFIX,
  createSupplierPaymentSchema,
  Decimal,
  payableSchema,
  supplierPaymentSchema,
  unbilledQuerySchema,
  updateSupplierPaymentSchema,
} from '@pos/shared';
import { asc, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { z } from 'zod';
import { requireAuth } from '../../access.ts';
import { assertDecimals } from '../../amounts.ts';
import type { Auth } from '../../app.ts';
import { AppError } from '../../errors.ts';
import { checkEvent, post } from '../accounting/posting/engine.ts';
import { assertUsable } from '../catalog/references.ts';
import { loadTenantSettings } from '../tenancy/settings.ts';
import { memo, registerPayable, supplierNames, type PayableKind } from './documents.ts';
import { assertCredit, loadBills, loadCredit, lockSupplier } from './payables.ts';

type Payment = typeof supplierPayments.$inferSelect;
type Fields = z.infer<typeof createSupplierPaymentSchema>;
type Allocation = Fields['allocations'][number];

/** Checks the bills can take these amounts, and that supplier credit covers what is not paid. */
async function assertPayable(
  tx: Transaction,
  payment: Pick<Payment, 'supplierId' | 'docDate' | 'amount'>,
  allocations: Allocation[],
): Promise<void> {
  await lockSupplier(tx, payment.supplierId);
  const bills = new Map((await loadBills(tx, payment.supplierId)).map((bill) => [bill.id, bill]));
  for (const { billId, amount } of allocations) {
    const bill = bills.get(billId);
    if (!bill) {
      throw new AppError('business_rule', 'A bill is not from this supplier, or was reversed', {
        code: 'invalid_reference',
      });
    }
    if (new Decimal(bill.openAmount).lt(amount)) {
      const open = new Decimal(bill.openAmount);
      throw new AppError('business_rule', `Only ${open.toFixed()} is open on ${bill.number}`, {
        code: 'over_paid',
        details: { billId, open: bill.openAmount },
      });
    }
    if (payment.docDate < bill.docDate) {
      throw new AppError(
        'business_rule',
        `The payment cannot be dated before ${bill.number} of ${bill.docDate}`,
        { code: 'invalid_date' },
      );
    }
  }
  const credit = Decimal.sum(...allocations.map(({ amount }) => amount)).minus(payment.amount);
  if (credit.isNegative()) {
    throw new AppError('business_rule', 'The payment is more than the bills it pays', {
      code: 'not_allocated',
    });
  }
  if (credit.gt(0)) await assertCredit(tx, payment.supplierId, credit);
}

/** The money that moves, or null when supplier credit covers everything. */
async function toEvent(tx: Transaction, methodId: string | null, amount: string) {
  if (!methodId) return null;
  const [method] = await tx
    .select({ accountId: paymentMethods.accountId })
    .from(paymentMethods)
    .where(eq(paymentMethods.id, methodId));
  if (!method) throw new Error('The payment method was not checked');
  return { accountId: method.accountId, amount };
}

const SUPPLIER_PAYMENT: PayableKind<Payment, Fields, Allocation> = {
  entity: 'supplier_payments',
  path: 'supplier-payments',
  typeOf: () => 'supplier_payment',
  label: 'supplier payment',
  prefix: 'PAY',
  access: 'pay_suppliers',
  table: supplierPayments,
  createSchema: createSupplierPaymentSchema,
  updateSchema: updateSupplierPaymentSchema,
  schema: supplierPaymentSchema,

  prepare: async (tx: Transaction, auth: Auth, { allocations, ...columns }) => {
    const { decimals } = await loadTenantSettings(tx, auth.tenantId);
    for (const { amount } of [columns, ...allocations]) assertDecimals(amount, decimals);
    if ((columns.methodId === null) !== new Decimal(columns.amount).isZero()) {
      throw new AppError('validation', 'Choose how it was paid, or pay with supplier credit only', {
        code: 'invalid_method',
      });
    }
    await assertPayable(tx, columns, allocations);
    if (columns.methodId) await assertUsable(tx, paymentMethods, columns.methodId, 'payment method');
    const event = await toEvent(tx, columns.methodId, columns.amount);
    if (event) await checkEvent(tx, auth, 'supplier_payment', event);
    return { columns, lines: allocations };
  },
  saveLines: async (tx, auth, parentId, allocations) => {
    await tx.delete(paymentAllocations).where(eq(paymentAllocations.parentId, parentId));
    const owned = { tenantId: auth.tenantId, createdBy: auth.userId, parentId };
    await tx
      .insert(paymentAllocations)
      .values(allocations.map((line, index) => ({ ...line, ...owned, lineNo: index + 1 })));
  },
  withDetails: async (tx, payments) => {
    const names = await supplierNames(tx, payments.map(({ supplierId }) => supplierId));
    const lines = await tx
      .select({
        parentId: paymentAllocations.parentId,
        billId: paymentAllocations.billId,
        billNumber: supplierBills.number,
        supplierRef: supplierBills.supplierRef,
        amount: paymentAllocations.amount,
      })
      .from(paymentAllocations)
      .innerJoin(supplierBills, eq(supplierBills.id, paymentAllocations.billId))
      .where(inArray(paymentAllocations.parentId, payments.map(({ id }) => id)))
      .orderBy(asc(paymentAllocations.lineNo));
    const byPayment = Map.groupBy(lines, ({ parentId }) => parentId);
    return payments.map((payment) => ({
      ...payment,
      supplierName: names.get(payment.supplierId) ?? '',
      allocations: byPayment.get(payment.id) ?? [],
    }));
  },

  post: async (tx, auth, payment, issueNumber) => {
    const { id, supplierId, docDate: date, methodId, amount, note } = payment;
    const allocations = await tx
      .select()
      .from(paymentAllocations)
      .where(eq(paymentAllocations.parentId, id));
    await assertPayable(tx, payment, allocations);
    const number = await issueNumber(date);
    const event = await toEvent(tx, methodId, amount);
    // Credit that pays a bill is in Accounts Payable already, so it posts nothing.
    if (event) {
      const source = { id, date, memo: memo(number, note), supplierId };
      await post(tx, auth, 'supplier_payment', event, source);
    }
    return { number };
  },
  undo: async (tx, _auth, { supplierId }) => {
    await lockSupplier(tx, supplierId);
    return false;
  },
};

export function registerSupplierPayments(root: FastifyInstance, db: Database): void {
  registerPayable(root, db, SUPPLIER_PAYMENT);

  // What can be paid, and the credit that can pay for it.
  root.withTypeProvider<ZodTypeProvider>().get(
    `${API_PREFIX}/supplier-payments/open`,
    {
      config: { access: 'view_operations' },
      schema: { querystring: unbilledQuerySchema, response: { 200: payableSchema } },
    },
    async (request) => {
      const { supplierId } = request.query;
      return withTenant(db, requireAuth(request).tenantId, async (tx) => ({
        credit: (await loadCredit(tx, supplierId)).toFixed(4),
        bills: (await loadBills(tx, supplierId)).filter((bill) =>
          new Decimal(bill.openAmount).gt(0),
        ),
      }));
    },
  );
}
