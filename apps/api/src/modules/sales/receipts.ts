import {
  cashShifts,
  customerReceipts,
  customers,
  paymentMethods,
  receiptAllocations,
  sales,
  withTenant,
  type Database,
  type Transaction,
} from '@pos/db';
import {
  API_PREFIX,
  createReceiptSchema,
  customerReceiptSchema,
  datedQuerySchema,
  Decimal,
  idempotencyHeadersSchema,
  invoiceQuerySchema,
  invoiceSchema,
  listResponseSchema,
  reverseReceiptSchema,
} from '@pos/shared';
import { and, asc, desc, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { z } from 'zod';
import { idParams, requireAuth } from '../../access.ts';
import { assertDecimals } from '../../amounts.ts';
import type { Auth } from '../../app.ts';
import { writeAudit } from '../../audit.ts';
import { AppError } from '../../errors.ts';
import { runOnce } from '../../idempotency.ts';
import { toPage } from '../../list.ts';
import { nextNumber } from '../../numbering.ts';
import { post, reverse } from '../accounting/posting/engine.ts';
import { assertUsable } from '../catalog/references.ts';
import { loadTenantSettings } from '../tenancy/settings.ts';
import { assertOpen, holdCustomer, isInvoice, openAmount } from './receivables.ts';
import { holdOpenShift } from './shifts.ts';

type Receipt = typeof customerReceipts.$inferSelect;
const PREFIX = 'RCP';
const memo = (number: string, note: string | null) => (note ? `${number}: ${note}` : number);

/**
 * Cash of a drawer in use goes through its shift, today, so that the count at the end is right.
 * Returns the cash or bank account.
 */
async function holdDrawer(
  tx: Transaction,
  methodId: string,
  shiftId: string | null,
  date: string,
  today: string,
): Promise<string> {
  const [method] = await tx.select().from(paymentMethods).where(eq(paymentMethods.id, methodId));
  if (!method || method.kind === 'clearing') {
    throw new AppError('business_rule', 'Choose a cash or bank payment method', {
      code: 'invalid_reference',
    });
  }
  if (shiftId) {
    const shift = await holdOpenShift(tx, shiftId);
    if (shift.methodId !== methodId) {
      throw new AppError('business_rule', `${method.name} is not the cash drawer of this shift`, {
        code: 'other_drawer',
      });
    }
    if (date !== today) {
      throw new AppError('business_rule', `Cash in an open drawer must be dated ${today}`, {
        code: 'invalid_date',
      });
    }
  } else {
    const [open] = await tx
      .select({ id: cashShifts.id })
      .from(cashShifts)
      .where(and(eq(cashShifts.methodId, methodId), isNull(cashShifts.closedAt)))
      .limit(1);
    if (open) {
      throw new AppError('business_rule', `Choose whose drawer the money of ${method.name} is in`, {
        code: 'choose_shift',
      });
    }
  }
  return method.accountId;
}

async function receive(
  tx: Transaction,
  auth: Auth,
  input: z.infer<typeof createReceiptSchema>,
): Promise<Receipt> {
  const { customerId, methodId, shiftId, docDate, note, allocations } = input;
  const { decimals, today } = await loadTenantSettings(tx, auth.tenantId);
  for (const { amount } of allocations) assertDecimals(amount, decimals);
  const accountId = await holdDrawer(tx, methodId, shiftId, docDate, today);
  await holdCustomer(tx, customerId);
  await assertUsable(tx, paymentMethods, methodId, 'payment method');
  for (const { saleId, amount } of allocations) {
    const invoice = await assertOpen(tx, saleId, amount, docDate);
    if (invoice.customerId !== customerId) {
      throw new AppError('business_rule', 'An invoice is not of this customer', {
        code: 'invalid_reference',
      });
    }
  }
  const amount = Decimal.sum(...allocations.map((line) => line.amount)).toFixed(4);

  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  const [draft] = await tx
    .insert(customerReceipts)
    .values({ ...owned, docDate, customerId, methodId, shiftId, amount, note })
    .returning();
  if (!draft) throw new Error('The receipt was not created');
  await tx
    .insert(receiptAllocations)
    .values(allocations.map((line, index) => ({ ...owned, ...line, parentId: draft.id, lineNo: index + 1 })));
  const number = await nextNumber(tx, auth, PREFIX, Number(docDate.slice(0, 4)));
  await post(
    tx,
    auth,
    'customer_receipt',
    { accountId, amount },
    { id: draft.id, date: docDate, memo: memo(number, note), customerId },
  );
  const [posted] = await tx
    .update(customerReceipts)
    .set({ status: 'posted', number, postedAt: sql`now()` })
    .where(eq(customerReceipts.id, draft.id))
    .returning();
  if (!posted) throw new Error('The receipt was not posted');
  await writeAudit(tx, auth, {
    action: 'post',
    entity: 'customer_receipts',
    entityId: draft.id,
    after: { ...input, number, amount },
  });
  return posted;
}

/** Undoes a receipt. Its invoices are then open again. */
async function undo(
  tx: Transaction,
  auth: Auth,
  id: string,
  { date: wanted, shiftId }: z.infer<typeof reverseReceiptSchema>,
): Promise<Receipt> {
  const target = eq(customerReceipts.id, id);
  const [original] = await tx.select().from(customerReceipts).where(target).for('no key update');
  if (!original) throw new AppError('not_found', 'Receipt not found');
  if (original.status !== 'posted' || original.reversesId) {
    throw new AppError('business_rule', 'Only a posted receipt can be reversed, and only once', {
      code: 'not_reversible',
    });
  }
  const { today } = await loadTenantSettings(tx, auth.tenantId);
  const date = wanted ?? (today > original.docDate ? today : original.docDate);
  await holdDrawer(tx, original.methodId, shiftId, date, today);
  await holdCustomer(tx, original.customerId);
  // The money of a refund came from what was paid, so undo that first.
  const { rows } = await tx.execute<{ number: string }>(sql`
    SELECT b.number FROM sales_returns b JOIN receipt_allocations a ON a.sale_id = b.sale_id
    WHERE a.parent_id = ${id} AND b.status = 'posted' AND b.reverses_id IS NULL
      AND b.total > b.applied_amount LIMIT 1`);
  if (rows[0]) {
    throw new AppError(
      'business_rule',
      `Money of these invoices was refunded with ${rows[0].number}, so this payment has to stay`,
      { code: 'refunded' },
    );
  }
  const number = await nextNumber(tx, auth, PREFIX, Number(date.slice(0, 4)));
  const note = `Reversal of ${original.number ?? ''}`;
  await reverse(tx, auth, 'customer_receipt', id, { date, memo: memo(number, note) });
  const { id: reversesId, version, ...copied } = original;
  const [reversal] = await tx
    .insert(customerReceipts)
    .values({
      ...copied,
      createdAt: sql`now()`,
      createdBy: auth.userId,
      docDate: date,
      shiftId,
      note,
      number,
      postedAt: sql`now()`,
      reversesId,
    })
    .returning();
  if (!reversal) throw new Error('The reversal was not created');
  await tx
    .update(customerReceipts)
    .set({ status: 'reversed', reversedById: reversal.id, version: version + 1 })
    .where(target);
  await writeAudit(tx, auth, {
    action: 'reverse',
    entity: 'customer_receipts',
    entityId: id,
    after: { reversedBy: number },
  });
  return reversal;
}

async function withDetails(tx: Transaction, rows: Receipt[]) {
  const named = await tx
    .select({ id: customers.id, name: customers.name })
    .from(customers)
    .where(inArray(customers.id, rows.map(({ customerId }) => customerId)));
  const methods = await tx
    .select({ id: paymentMethods.id, name: paymentMethods.name })
    .from(paymentMethods)
    .where(inArray(paymentMethods.id, rows.map(({ methodId }) => methodId)));
  const lines = await tx
    .select({
      parentId: receiptAllocations.parentId,
      saleId: receiptAllocations.saleId,
      saleNumber: sales.number,
      amount: receiptAllocations.amount,
    })
    .from(receiptAllocations)
    .innerJoin(sales, eq(sales.id, receiptAllocations.saleId))
    .where(inArray(receiptAllocations.parentId, rows.map(({ id }) => id)))
    .orderBy(asc(receiptAllocations.lineNo));
  const names = new Map([...named, ...methods].map(({ id, name }) => [id, name]));
  const linesOf = Map.groupBy(lines, ({ parentId }) => parentId);
  return rows.map((row) => ({
    ...row,
    customerName: names.get(row.customerId) ?? '',
    methodName: names.get(row.methodId) ?? '',
    allocations: linesOf.get(row.id) ?? [],
  }));
}

export function registerReceipts(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();
  const path = `${API_PREFIX}/customer-receipts`;
  const one = async (tx: Transaction, row: Receipt) => {
    const [found] = await withDetails(tx, [row]);
    if (!found) throw new Error('The receipt was not loaded');
    return found;
  };

  // Sales on credit, with what is still open.
  app.get(
    `${API_PREFIX}/invoices`,
    {
      config: { access: 'view_operations' },
      schema: {
        querystring: invoiceQuerySchema,
        response: { 200: listResponseSchema(invoiceSchema) },
      },
    },
    async (request) => {
      const { cursor, limit, from, to, q, customerId, open } = request.query;
      const { docDate, id, number, note } = sales;
      const rows = await withTenant(db, requireAuth(request).tenantId, (tx) =>
        tx
          .select({
            id,
            number: sql<string>`${number}`,
            note,
            customerId: customers.id,
            customerName: customers.name,
            docDate,
            dueDate: sql<string>`${sales.dueDate}`,
            total: sales.total,
            openAmount: sql<string>`${openAmount}::numeric(19,4)::text`,
          })
          .from(sales)
          .innerJoin(customers, eq(customers.id, sales.customerId))
          .where(
            and(
              isInvoice,
              customerId ? eq(sales.customerId, customerId) : undefined,
              open ? sql`${openAmount} > 0` : undefined,
              cursor
                ? sql`(${docDate}, ${id}) < (SELECT c.doc_date, c.id FROM sales c WHERE c.id = ${cursor})`
                : undefined,
              from ? gte(docDate, from) : undefined,
              to ? lte(docDate, to) : undefined,
              q
                ? sql`position(lower(${q}) in lower(concat_ws(' ', ${number}, ${note}, ${customers.name}, ${customers.code}))) > 0`
                : undefined,
            ),
          )
          .orderBy(desc(docDate), desc(id))
          .limit(limit + 1),
      );
      return toPage(rows, limit, (row) => row.id);
    },
  );

  app.get(
    path,
    {
      config: { access: 'view_operations' },
      schema: {
        querystring: datedQuerySchema,
        response: { 200: listResponseSchema(customerReceiptSchema) },
      },
    },
    async (request) => {
      const { cursor, limit, from, to, q } = request.query;
      const { docDate, id, number, note } = customerReceipts;
      const text = sql`concat_ws(' ', ${number}, ${note},
        (SELECT c.name FROM customers c WHERE c.id = ${customerReceipts}.customer_id))`;
      return withTenant(db, requireAuth(request).tenantId, async (tx) => {
        const rows = await tx
          .select()
          .from(customerReceipts)
          .where(
            and(
              cursor
                ? sql`(${docDate}, ${id}) < (SELECT c.doc_date, c.id FROM customer_receipts c WHERE c.id = ${cursor})`
                : undefined,
              from ? gte(docDate, from) : undefined,
              to ? lte(docDate, to) : undefined,
              q ? sql`position(lower(${q}) in lower(${text})) > 0` : undefined,
            ),
          )
          .orderBy(desc(docDate), desc(id))
          .limit(limit + 1);
        const page = toPage(rows, limit, (row) => row.id);
        return { ...page, items: await withDetails(tx, page.items) };
      });
    },
  );

  // Creates and posts the receipt at once.
  app.post(
    path,
    {
      config: { access: 'receive_payments' },
      schema: {
        headers: idempotencyHeadersSchema,
        body: createReceiptSchema,
        response: { 201: customerReceiptSchema },
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => ({
        status: 201,
        body: await one(tx, await receive(tx, auth, request.body)),
      }));
      return reply.status(201).send(body);
    },
  );

  app.post(
    `${path}/:id/reverse`,
    {
      config: { access: 'receive_payments' },
      schema: {
        params: idParams,
        headers: idempotencyHeadersSchema,
        body: reverseReceiptSchema,
        response: { 201: customerReceiptSchema },
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => ({
        status: 201,
        body: await one(tx, await undo(tx, auth, request.params.id, request.body)),
      }));
      return reply.status(201).send(body);
    },
  );
}
