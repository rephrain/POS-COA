import {
  cashShifts,
  customers,
  items,
  paymentMethods,
  registers,
  saleLines,
  salePayments,
  sales,
  salesReturns,
  taxCodes,
  withTenant,
  type Database,
  type Transaction,
} from '@pos/db';
import {
  API_PREFIX,
  can,
  cashDue,
  createSaleSchema,
  datedQuerySchema,
  Decimal,
  idempotencyHeadersSchema,
  isTaxRegistered,
  listResponseSchema,
  priceLine,
  roundMoney,
  saleSchema,
} from '@pos/shared';
import { and, asc, desc, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { z } from 'zod';
import { idParams, requireAuth } from '../../access.ts';
import { assertDecimals, assertUnambiguous } from '../../amounts.ts';
import type { Auth } from '../../app.ts';
import { writeAudit } from '../../audit.ts';
import { AppError } from '../../errors.ts';
import { runOnce } from '../../idempotency.ts';
import { toPage } from '../../list.ts';
import { nextNumber } from '../../numbering.ts';
import { post, reverse } from '../accounting/posting/engine.ts';
import { assertUsable } from '../catalog/references.ts';
import { moveStock, reverseStock } from '../inventory/stock.ts';
import { holdTenantSettings, loadTenantSettings } from '../tenancy/settings.ts';
import { assertNotCollected, assertWithinLimit, holdCustomer } from './receivables.ts';
import { assertNotSettled } from './settlements.ts';
import { holdOpenShift } from './shifts.ts';

type Sale = typeof sales.$inferSelect;
type Fields = z.infer<typeof createSaleSchema>;
type Settings = Awaited<ReturnType<typeof holdTenantSettings>>;

const sum = (values: Decimal[]) => Decimal.sum(0, ...values);

// --- Reading

async function withDetails(tx: Transaction, rows: Sale[]) {
  const ids = rows.map(({ id }) => id);
  const lines = await tx
    .select({
      parentId: saleLines.parentId,
      itemId: saleLines.itemId,
      sku: items.sku,
      name: items.name,
      qty: saleLines.qty,
      price: saleLines.price,
      discount: saleLines.discount,
      netAmount: saleLines.netAmount,
      taxBase: saleLines.taxBase,
      taxRate: saleLines.taxRate,
      taxAmount: saleLines.taxAmount,
    })
    .from(saleLines)
    .innerJoin(items, eq(items.id, saleLines.itemId))
    .where(inArray(saleLines.parentId, ids))
    .orderBy(asc(saleLines.lineNo));
  const payments = await tx
    .select({
      parentId: salePayments.parentId,
      methodId: salePayments.methodId,
      methodName: paymentMethods.name,
      amount: salePayments.amount,
      reference: salePayments.reference,
    })
    .from(salePayments)
    .innerJoin(paymentMethods, eq(paymentMethods.id, salePayments.methodId))
    .where(inArray(salePayments.parentId, ids))
    .orderBy(asc(salePayments.lineNo));
  const used = await tx
    .select({ id: registers.id, name: registers.name })
    .from(registers)
    .where(inArray(registers.id, rows.flatMap(({ registerId }) => registerId ?? [])));
  const names = new Map(used.map(({ id, name }) => [id, name]));
  const open = await tx
    .select({ id: cashShifts.id })
    .from(cashShifts)
    .where(
      and(
        inArray(cashShifts.id, rows.flatMap(({ shiftId }) => shiftId ?? [])),
        isNull(cashShifts.closedAt),
      ),
    );
  const buyers = await tx
    .select({ id: customers.id, name: customers.name })
    .from(customers)
    .where(inArray(customers.id, rows.flatMap(({ customerId }) => customerId ?? [])));
  const buyerNames = new Map(buyers.map(({ id, name }) => [id, name]));
  const openShifts = new Set<string | null>(open.map(({ id }) => id));
  const linesOf = Map.groupBy(lines, ({ parentId }) => parentId);
  const paymentsOf = Map.groupBy(payments, ({ parentId }) => parentId);
  return rows.map((sale) => ({
    ...sale,
    registerId: sale.registerId ?? '',
    postedAt: sale.postedAt?.toISOString() ?? null,
    registerName: names.get(sale.registerId ?? '') ?? '',
    shiftOpen: openShifts.has(sale.shiftId),
    customerName: (sale.customerId && buyerNames.get(sale.customerId)) ?? null,
    credit: creditOf(sale, paymentsOf.get(sale.id) ?? []),
    lines: linesOf.get(sale.id) ?? [],
    payments: paymentsOf.get(sale.id) ?? [],
  }));
}

/** What was not paid at once. A void has no payments of its own, so it does not say. */
const creditOf = (sale: Sale, payments: { amount: string }[]) =>
  sale.customerId && !sale.reversesId
    ? new Decimal(sale.total).minus(sum(payments.map(({ amount }) => new Decimal(amount)))).toFixed(4)
    : '0';

/** Not the invoices from before go-live. A cashier sees only their own sales. */
export const visibleTo = ({ role, userId }: Auth) =>
  and(eq(sales.isOpening, false), role === 'cashier' ? eq(sales.createdBy, userId) : undefined);

// --- Selling

/** Works out each line from the item, its tax code and what the customer was told. */
async function priceLines(tx: Transaction, auth: Auth, input: Fields['lines'], settings: Settings) {
  const { decimals, today, taxRegistration } = settings;
  const ids = [...new Set(input.map(({ itemId }) => itemId))].sort();
  const rows = await tx
    .select({ item: items, code: taxCodes })
    .from(items)
    .innerJoin(taxCodes, eq(taxCodes.id, items.taxCodeId))
    .where(inArray(items.id, ids))
    .orderBy(items.id)
    // Held, so the price and the tax cannot change before the sale is saved.
    .for('share');
  const byId = new Map(rows.map((row) => [row.item.id, row]));
  const registered = isTaxRegistered(taxRegistration, today);
  const mayChangePrice = can(auth.role, 'manage_operations');

  return input.map((line) => {
    const { item, code } = byId.get(line.itemId) ?? {};
    if (!item?.active || !code) {
      throw new AppError(
        'business_rule',
        item ? `${item.name} is no longer sold` : 'An item does not exist',
        { code: 'invalid_reference', details: { itemId: line.itemId } },
      );
    }
    if (!code.active) {
      throw new AppError(
        'business_rule',
        `${item.name} cannot be sold, because its tax code ${code.name} was deactivated. Give the item another one`,
        { code: 'tax_code_inactive', details: { itemId: item.id } },
      );
    }
    assertUnambiguous(line.price);
    assertDecimals(line.discount, decimals);
    const samePrice = new Decimal(line.price).eq(item.price);
    if (!mayChangePrice && !samePrice) {
      throw new AppError(
        'conflict',
        `The price of ${item.name} is now ${new Decimal(item.price).toFixed()}`,
        { code: 'price_changed', details: { itemId: item.id, price: item.price } },
      );
    }
    if (!mayChangePrice && !new Decimal(line.discount).isZero()) {
      throw new AppError('forbidden', 'Only an owner or manager can give a discount', {
        code: 'no_discount',
      });
    }
    if (roundMoney(new Decimal(line.qty).times(line.price), decimals).lt(line.discount)) {
      throw new AppError('business_rule', `The discount on ${item.name} is more than its price`, {
        code: 'discount_too_high',
      });
    }
    return { line, item, code, priced: priceLine(line, code, { registered, decimals }) };
  });
}

/**
 * Checks the payments and the credit cover the sale exactly, and works out the cash rounding. Cash goes into the
 * drawer of the shift, so that its count can be checked.
 */
async function settle(
  tx: Transaction,
  exact: Decimal,
  { payments, credit }: Fields,
  { decimals, cashRoundingStep }: Settings,
  drawerMethodId: string,
) {
  assertDecimals(credit, decimals);
  const ids = [...new Set(payments.map(({ methodId }) => methodId))].sort();
  for (const id of ids) await assertUsable(tx, paymentMethods, id, 'payment method');
  const methods = new Map(
    (await tx.select().from(paymentMethods).where(inArray(paymentMethods.id, ids))).map(
      (method) => [method.id, method],
    ),
  );
  const paid = payments.map((payment) => {
    assertDecimals(payment.amount, decimals);
    const method = methods.get(payment.methodId);
    if (!method) throw new Error('The payment method was not checked');
    if (method.kind === 'cash' && method.id !== drawerMethodId) {
      throw new AppError('business_rule', `${method.name} is not the cash drawer of this shift`, {
        code: 'other_drawer',
      });
    }
    return { ...payment, method, amount: new Decimal(payment.amount) };
  });
  const cash = paid.filter(({ method }) => method.kind === 'cash');
  const other = sum(paid.filter(({ method }) => method.kind !== 'cash').map(({ amount }) => amount));
  const open = exact.minus(credit).minus(other);
  const due = cash.length > 0 && open.gt(0) ? cashDue(open, cashRoundingStep) : open;
  if (!sum(cash.map(({ amount }) => amount)).eq(due)) {
    const total = other.plus(due).plus(credit);
    throw new AppError(
      'business_rule',
      due.isNegative()
        ? `The payments are more than the total of ${exact.toFixed()}`
        : `The payments must add up to ${total.toFixed()}`,
      { code: 'wrong_amount', details: { total: total.toFixed(4) } },
    );
  }
  return {
    rounding: due.minus(open),
    total: other.plus(due).plus(credit),
    paid: paid.filter(({ amount }) => amount.gt(0)),
  };
}

async function sell(tx: Transaction, auth: Auth, input: Fields): Promise<Sale> {
  const settings = await holdTenantSettings(tx, auth.tenantId);
  const { today } = settings;
  const shift = await holdOpenShift(tx, input.shiftId);
  if (shift.userId !== auth.userId) {
    throw new AppError('business_rule', 'This is the shift of someone else. Open your own', {
      code: 'no_shift',
    });
  }
  await assertUsable(tx, registers, shift.registerId, 'register');
  const [register] = await tx.select().from(registers).where(eq(registers.id, shift.registerId));
  if (!register) throw new Error('The register was not checked');

  const customer = input.customerId ? await holdCustomer(tx, input.customerId) : null;
  if (customer && !customer.active) {
    throw new AppError('business_rule', `${customer.name} is not an active customer`, {
      code: 'invalid_reference',
    });
  }
  const lines = await priceLines(tx, auth, input.lines, settings);
  const subtotal = sum(lines.map(({ priced }) => priced.revenue));
  const discount = sum(lines.map(({ priced }) => priced.discount));
  const tax = sum(lines.map(({ priced }) => priced.tax));
  const exact = sum(lines.map(({ priced }) => priced.due));
  const { rounding, total, paid } = await settle(tx, exact, input, settings, shift.methodId);
  if (customer) await assertWithinLimit(tx, customer, input.credit);

  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  const [draft] = await tx
    .insert(sales)
    .values({
      ...owned,
      docDate: today,
      registerId: register.id,
      shiftId: shift.id,
      customerId: input.customerId,
      dueDate: customer && sql`${today}::date + ${customer.paymentTermsDays}::integer`,
      note: input.note,
      subtotal: subtotal.toFixed(4),
      discount: discount.toFixed(4),
      tax: tax.toFixed(4),
      rounding: rounding.toFixed(4),
      total: total.toFixed(4),
    })
    .returning();
  if (!draft) throw new Error('The sale was not created');
  const parentId = draft.id;
  const saved = await tx
    .insert(saleLines)
    .values(
      lines.map(({ line, code, priced }, index) => ({
        ...owned,
        ...line,
        parentId,
        lineNo: index + 1,
        taxCodeId: code.id,
        netAmount: priced.net.toFixed(4),
        taxBase: priced.base.toFixed(4),
        taxRate: priced.rate.toFixed(4),
        taxAmount: priced.tax.toFixed(4),
      })),
    )
    .returning({ id: saleLines.id, lineNo: saleLines.lineNo });
  const lineIds = new Map(saved.map(({ id, lineNo }) => [lineNo, id]));
  if (paid.length > 0) {
    await tx.insert(salePayments).values(
      paid.map(({ methodId, amount, reference }, index) => ({
        ...owned,
        parentId,
        lineNo: index + 1,
        methodId,
        amount: amount.toFixed(4),
        reference,
      })),
    );
  }

  // Services have no stock and no cost of goods sold.
  const goods = lines.flatMap(({ line, item }, index) =>
    item.kind === 'stock' ? [{ ...line, id: lineIds.get(index + 1) ?? '' }] : [],
  );
  const values = await moveStock(
    tx,
    auth,
    'sale',
    goods.map(({ id, itemId, qty }) => ({
      sourceLineId: id,
      itemId,
      warehouseId: register.warehouseId,
      quantity: new Decimal(qty).negated(),
    })),
  );
  for (const [index, { id, qty }] of goods.entries()) {
    const cost = values[index]?.negated() ?? new Decimal(0);
    await tx
      .update(saleLines)
      .set({ unitCost: cost.div(qty).toFixed(4) })
      .where(eq(saleLines.id, id));
  }

  // After the stock, as everywhere, so that no two documents wait for each other.
  const number = await nextNumber(tx, auth, 'INV', Number(today.slice(0, 4)));
  await post(
    tx,
    auth,
    'sale',
    {
      payments: paid.map(({ method, amount }) => ({ accountId: method.accountId, amount })),
      receivable: input.credit,
      revenue: subtotal,
      discount,
      tax,
      rounding,
      cost: sum(values).negated(),
    },
    {
      id: parentId,
      date: today,
      memo: input.note ? `${number}: ${input.note}` : number,
      ...(input.customerId && { customerId: input.customerId }),
    },
  );
  const [posted] = await tx
    .update(sales)
    .set({ status: 'posted', number, postedAt: sql`now()` })
    .where(eq(sales.id, parentId))
    .returning();
  if (!posted) throw new Error('The sale was not posted');
  await writeAudit(tx, auth, {
    action: 'post',
    entity: 'sales',
    entityId: parentId,
    after: { ...input, number, total: posted.total },
  });
  return posted;
}

/** Undoes a sale while its shift is open. Returns the void, a sale without lines of its own. */
async function voidSale(tx: Transaction, auth: Auth, id: string): Promise<Sale> {
  const target = eq(sales.id, id);
  const [found] = await tx.select({ shiftId: sales.shiftId }).from(sales).where(target);
  if (!found) throw new AppError('not_found', 'Sale not found');
  if (!found.shiftId) {
    throw new AppError('business_rule', 'This sale was not made in a shift', { code: 'no_shift' });
  }
  // The shift before the sale, so its cash cannot be counted meanwhile.
  await holdOpenShift(tx, found.shiftId);
  const [original] = await tx.select().from(sales).where(target).for('no key update');
  if (original?.status !== 'posted' || original.reversesId) {
    throw new AppError('business_rule', 'This sale was already voided', { code: 'not_reversible' });
  }
  await assertNotSettled(tx, id);
  if (original.customerId) {
    await holdCustomer(tx, original.customerId);
    await assertNotCollected(tx, id);
  }
  const [returned] = await tx
    .select({ number: salesReturns.number })
    .from(salesReturns)
    .where(
      and(
        eq(salesReturns.saleId, id),
        eq(salesReturns.status, 'posted'),
        isNull(salesReturns.reversesId),
      ),
    )
    .limit(1);
  if (returned) {
    throw new AppError(
      'business_rule',
      `Goods of this sale came back with ${returned.number ?? ''}. Return the rest instead`,
      { code: 'returned' },
    );
  }
  const { today } = await loadTenantSettings(tx, auth.tenantId);
  const lines = await tx.select({ id: saleLines.id }).from(saleLines).where(eq(saleLines.parentId, id));
  await reverseStock(tx, auth, 'sale', lines.map((line) => line.id));
  const number = await nextNumber(tx, auth, 'VOID', Number(today.slice(0, 4)));
  const note = `Void of ${original.number ?? ''}`;
  await reverse(tx, auth, 'sale', id, { date: today, memo: `${number}: ${note}` });
  const { id: reversesId, version, ...copied } = original;
  const [reversal] = await tx
    .insert(sales)
    .values({
      ...copied,
      createdAt: sql`now()`,
      createdBy: auth.userId,
      docDate: today,
      note,
      number,
      postedAt: sql`now()`,
      reversesId,
    })
    .returning();
  if (!reversal) throw new Error('The void was not created');
  await tx
    .update(sales)
    .set({ status: 'reversed', reversedById: reversal.id, version: version + 1 })
    .where(target);
  await writeAudit(tx, auth, {
    action: 'void',
    entity: 'sales',
    entityId: id,
    after: { reversedBy: number },
  });
  return reversal;
}

export function registerSalesDocuments(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();
  const path = `${API_PREFIX}/sales`;

  const one = async (tx: Transaction, sale: Sale) => {
    const [found] = await withDetails(tx, [sale]);
    if (!found) throw new Error('The sale was not loaded');
    return found;
  };

  app.get(
    path,
    {
      config: { access: 'view_items' },
      schema: { querystring: datedQuerySchema, response: { 200: listResponseSchema(saleSchema) } },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { cursor, limit, from, to, q } = request.query;
      const { docDate, id, number, note } = sales;
      return withTenant(db, auth.tenantId, async (tx) => {
        const rows = await tx
          .select()
          .from(sales)
          .where(
            and(
              visibleTo(auth),
              cursor
                ? sql`(${docDate}, ${id}) < (SELECT c.doc_date, c.id FROM sales c WHERE c.id = ${cursor})`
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
        const page = toPage(rows, limit, (sale) => sale.id);
        return { ...page, items: await withDetails(tx, page.items) };
      });
    },
  );

  app.get(
    `${path}/:id`,
    {
      config: { access: 'view_items' },
      schema: { params: idParams, response: { 200: saleSchema } },
    },
    async (request) => {
      const auth = requireAuth(request);
      return withTenant(db, auth.tenantId, async (tx) => {
        const [sale] = await tx
          .select()
          .from(sales)
          .where(and(eq(sales.id, request.params.id), visibleTo(auth)));
        if (!sale) throw new AppError('not_found', 'Sale not found');
        return one(tx, sale);
      });
    },
  );

  // Creates and posts the sale at once. The key keeps a double click from selling twice.
  app.post(
    path,
    {
      config: { access: 'sell' },
      schema: {
        headers: idempotencyHeadersSchema,
        body: createSaleSchema,
        response: { 201: saleSchema },
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => ({
        status: 201,
        body: await one(tx, await sell(tx, auth, request.body)),
      }));
      return reply.status(201).send(body);
    },
  );
  app.post(
    `${path}/:id/void`,
    {
      config: { access: 'approve_reversals' },
      schema: {
        params: idParams,
        headers: idempotencyHeadersSchema,
        response: { 201: saleSchema },
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => ({
        status: 201,
        body: await one(tx, await voidSale(tx, auth, request.params.id)),
      }));
      return reply.status(201).send(body);
    },
  );
}
