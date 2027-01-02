import {
  cashShifts,
  customers,
  customerReceipts,
  items,
  paymentMethods,
  receiptAllocations,
  registers,
  saleLines,
  salePayments,
  sales,
  salesReturnLines,
  salesReturnRefunds,
  salesReturns,
  withTenant,
  type Database,
  type Transaction,
} from '@pos/db';
import {
  API_PREFIX,
  can,
  cashDue,
  createSalesReturnSchema,
  datedQuerySchema,
  Decimal,
  idempotencyHeadersSchema,
  listResponseSchema,
  returnableSaleQuerySchema,
  returnableSaleSchema,
  roundMoney,
  salesReturnSchema,
  updateSalesReturnSchema,
  versionSchema,
} from '@pos/shared';
import { and, asc, desc, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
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
import { post, reverse } from '../accounting/posting/engine.ts';
import { moveStock, movedValues, reverseStock, type StockLine } from '../inventory/stock.ts';
import { loadTenantSettings } from '../tenancy/settings.ts';
import { findWriteOff, holdCustomer, holdInvoice } from './receivables.ts';
import { visibleTo } from './sales.ts';
import { holdOpenShift } from './shifts.ts';

type Return = typeof salesReturns.$inferSelect;
type Fields = Omit<z.infer<typeof updateSalesReturnSchema>, 'version'>;
type Settings = Awaited<ReturnType<typeof loadTenantSettings>>;

const TYPE = 'sales_return';
/** The write-off of a damaged line. A line moves stock only once for each type. */
const DAMAGED = 'sales_return_damaged';
const PREFIX = 'RET';

const sum = (values: (Decimal | string)[]) => Decimal.sum(0, ...values);
const memo = (number: string, note: string | null) => (note ? `${number}: ${note}` : number);
/** Returns that count: approved, and not undone. */
const stands = and(eq(salesReturns.status, 'posted'), isNull(salesReturns.reversesId));

// --- Working out a return

async function loadSale(tx: Transaction, auth: Auth, id: string) {
  const [sale] = await tx
    .select()
    .from(sales)
    .where(and(eq(sales.id, id), visibleTo(auth)));
  if (!sale) throw new AppError('not_found', 'Sale not found');
  if (sale.status !== 'posted' || sale.reversesId) {
    throw new AppError('business_rule', 'This sale was voided', { code: 'invalid_reference' });
  }
  return sale;
}
type Sale = Awaited<ReturnType<typeof loadSale>>;

/** The lines of a sale, with what came back of each before. */
async function loadSold(tx: Transaction, saleId: string) {
  const returned = tx.$with('returned').as(
    tx
      .select({
        saleLineId: salesReturnLines.saleLineId,
        qty: sql<string>`sum(${salesReturnLines.qty})`.as('returned_qty'),
        net: sql<string>`sum(${salesReturnLines.netAmount})`.as('returned_net'),
        tax: sql<string>`sum(${salesReturnLines.taxAmount})`.as('returned_tax'),
        cost: sql<string>`sum(${salesReturnLines.cost})`.as('returned_cost'),
      })
      .from(salesReturnLines)
      .innerJoin(salesReturns, eq(salesReturns.id, salesReturnLines.parentId))
      .where(and(eq(salesReturns.saleId, saleId), stands))
      .groupBy(salesReturnLines.saleLineId),
  );
  return tx
    .with(returned)
    .select({
      id: saleLines.id,
      itemId: saleLines.itemId,
      sku: items.sku,
      name: items.name,
      kind: items.kind,
      price: saleLines.price,
      qty: saleLines.qty,
      net: saleLines.netAmount,
      tax: saleLines.taxAmount,
      returnedQty: sql<string>`coalesce(${returned.qty}, 0)`,
      returnedNet: sql<string>`coalesce(${returned.net}, 0)`,
      returnedTax: sql<string>`coalesce(${returned.tax}, 0)`,
      returnedCost: sql<string>`coalesce(${returned.cost}, 0)`,
    })
    .from(saleLines)
    .innerJoin(items, eq(items.id, saleLines.itemId))
    .leftJoin(returned, eq(returned.saleLineId, saleLines.id))
    .where(eq(saleLines.parentId, saleId))
    .orderBy(asc(saleLines.lineNo));
}

/** The price, tax and original cost of each line that comes back. */
async function toLines(tx: Transaction, saleId: string, input: Fields['lines'], decimals: number) {
  const sold = new Map((await loadSold(tx, saleId)).map((line) => [line.id, line]));
  const costs = await movedValues(tx, 'sale', input.map(({ saleLineId }) => saleLineId));
  return input.map(({ saleLineId, qty, restock }) => {
    const line = sold.get(saleLineId);
    if (!line) {
      throw new AppError('business_rule', 'Some goods are not on this sale', {
        code: 'invalid_reference',
      });
    }
    const open = new Decimal(line.qty).minus(line.returnedQty);
    if (open.lt(qty)) {
      throw new AppError(
        'business_rule',
        `Only ${open.toFixed()} of ${line.name} can still come back`,
        { code: 'over_returned', details: { saleLineId, open: open.toFixed(4) } },
      );
    }
    /**
     * The part of an amount that belongs to these units. It is what all returned units make up
     * together, less what came back before, so returning everything in parts gives back exactly
     * the whole amount.
     */
    const part = (whole: Decimal | string, before: string) => {
      const units = new Decimal(line.returnedQty).plus(qty);
      const upTo = roundMoney(new Decimal(whole).times(units).div(line.qty), decimals);
      return Decimal.max(upTo.minus(before), 0);
    };
    const cost = costs.get(saleLineId);
    return {
      saleLineId,
      itemId: line.itemId,
      qty,
      restock,
      net: part(line.net, line.returnedNet),
      tax: part(line.tax, line.returnedTax),
      // Null for a service, which moved no stock.
      cost: cost ? part(cost.negated(), line.returnedCost) : null,
    };
  });
}

/** Every payment for a sale: at once, or later for its invoice. */
async function loadPaid(tx: Transaction, saleId: string) {
  const method = {
    methodId: paymentMethods.id,
    name: paymentMethods.name,
    kind: paymentMethods.kind,
    accountId: paymentMethods.accountId,
  };
  const atOnce = await tx
    .select({ ...method, amount: salePayments.amount })
    .from(salePayments)
    .innerJoin(paymentMethods, eq(paymentMethods.id, salePayments.methodId))
    .where(eq(salePayments.parentId, saleId))
    .orderBy(asc(salePayments.lineNo));
  const later = await tx
    .select({ ...method, amount: receiptAllocations.amount })
    .from(receiptAllocations)
    .innerJoin(customerReceipts, eq(customerReceipts.id, receiptAllocations.parentId))
    .innerJoin(paymentMethods, eq(paymentMethods.id, customerReceipts.methodId))
    .where(and(eq(receiptAllocations.saleId, saleId), eq(customerReceipts.status, 'posted')))
    .orderBy(asc(customerReceipts.id));
  return [...atOnce, ...later];
}

/** What is open on the invoice of a sale. A return lowers that before anything is refunded. */
async function loadOpen(tx: Transaction, sale: Sale): Promise<Decimal> {
  if (!sale.customerId) return new Decimal(0);
  const { openAmount } = await holdInvoice(tx, sale.id);
  const writeOff = await findWriteOff(tx, sale.id);
  if (writeOff) {
    // Otherwise money would go to someone who never paid all of it.
    throw new AppError(
      'business_rule',
      `Part of ${sale.number ?? ''} was written off. Reverse ${writeOff} first`,
      { code: 'written_off' },
    );
  }
  return new Decimal(openAmount);
}

/**
 * Splits a refund over the ways the sale was paid, never more by any of them than was paid with it.
 * Only cash is rounded. As with the lines, that is worked out for all refunds together, so that
 * returning everything gives back exactly the cash that was taken.
 */
async function toRefunds(
  tx: Transaction,
  sale: Sale,
  exact: Decimal,
  preferred: string | null,
  drawerMethodId: string,
  { cashRoundingStep }: Settings,
) {
  const paid = await loadPaid(tx, sale.id);
  if (preferred && !paid.some(({ methodId }) => methodId === preferred)) {
    throw new AppError('business_rule', 'Refund by a payment method of the sale', {
      code: 'invalid_reference',
    });
  }
  const earlier = await tx
    .select({
      methodId: salesReturnRefunds.methodId,
      kind: paymentMethods.kind,
      amount: salesReturnRefunds.amount,
    })
    .from(salesReturnRefunds)
    .innerJoin(salesReturns, eq(salesReturns.id, salesReturnRefunds.parentId))
    .innerJoin(paymentMethods, eq(paymentMethods.id, salesReturnRefunds.methodId))
    .where(and(eq(salesReturns.saleId, sale.id), stands));
  const [rounded] = await tx
    .select({ sum: sql<string>`coalesce(sum(${salesReturns.rounding}), 0)::text` })
    .from(salesReturns)
    .where(and(eq(salesReturns.saleId, sale.id), stands));
  const amountsOf = (rows: { amount: string }[]) => sum(rows.map(({ amount }) => amount));

  // All cash is one way to pay, whichever drawer it went into.
  const ways = [...new Set(paid.map(({ kind, methodId }) => (kind === 'cash' ? 'cash' : methodId)))];
  // Cash that was rounded down to nothing left no payment.
  if (!ways.includes('cash')) ways.push('cash');
  const first = paid.find(({ methodId }) => methodId === preferred);
  const firstWay = first && (first.kind === 'cash' ? 'cash' : first.methodId);
  ways.sort((a, b) => Number(b === firstWay) - Number(a === firstWay));

  let left = exact;
  let rounding = new Decimal(0);
  const refunds: { methodId: string; accountId: string; amount: Decimal }[] = [];
  for (const way of ways) {
    const isCash = way === 'cash';
    const isWay = (row: { kind: string; methodId: string }) =>
      isCash ? row.kind === 'cash' : row.methodId === way;
    const taken = amountsOf(paid.filter(isWay));
    const back = amountsOf(earlier.filter(isWay));
    // Before rounding: what was due in cash, and what of it was refunded.
    const whole = isCash ? taken.minus(sale.rounding) : taken;
    const before = isCash ? back.minus(rounded?.sum ?? 0) : back;
    const part = Decimal.min(left, whole.minus(before));
    left = left.minus(part);
    let amount = part;
    if (isCash) {
      const upTo = before.plus(part);
      const target = upTo.eq(whole) ? taken : cashDue(upTo, cashRoundingStep);
      amount = Decimal.min(Decimal.max(target.minus(back), 0), taken.minus(back));
      rounding = amount.minus(part);
    }
    if (amount.isZero()) continue;
    const accountId = isCash
      ? (await tx.select().from(paymentMethods).where(eq(paymentMethods.id, drawerMethodId)))[0]?.accountId
      : paid.find(isWay)?.accountId;
    if (!accountId) throw new Error('The refund has no account');
    refunds.push({ methodId: isCash ? drawerMethodId : way, accountId, amount });
  }
  if (!left.isZero()) throw new Error('The refund is more than what was paid');
  return { refunds, rounding };
}

/** Checks the shift, and works out everything that is stored. */
async function prepare(tx: Transaction, auth: Auth, saleId: string, input: Fields) {
  const shift = await holdOpenShift(tx, input.shiftId);
  if (shift.userId !== auth.userId && !can(auth.role, 'approve_reversals')) {
    throw new AppError('business_rule', 'This is the shift of someone else. Open your own', {
      code: 'no_shift',
    });
  }
  // After the shift and before the stock, as for a void. One return of a sale at a time.
  await tx.select({ id: sales.id }).from(sales).where(eq(sales.id, saleId)).for('no key update');
  const sale = await loadSale(tx, auth, saleId);
  const settings = await loadTenantSettings(tx, auth.tenantId);
  const lines = await toLines(tx, saleId, input.lines, settings.decimals);
  const subtotal = sum(lines.map(({ net }) => net));
  const tax = sum(lines.map((line) => line.tax));
  const exact = subtotal.plus(tax);
  const applied = Decimal.min(exact, await loadOpen(tx, sale));
  const { refunds, rounding } = await toRefunds(
    tx, sale, exact.minus(applied), input.refundMethodId, shift.methodId, settings,
  );
  return {
    shift,
    sale,
    settings,
    lines,
    refunds,
    amounts: { subtotal, tax, rounding, applied, total: exact.plus(rounding) },
  };
}
type Prepared = Awaited<ReturnType<typeof prepare>>;

const columnsOf = ({ amounts: { subtotal, tax, rounding, applied, total } }: Prepared) => ({
  appliedAmount: applied.toFixed(4),
  subtotal: subtotal.toFixed(4),
  tax: tax.toFixed(4),
  rounding: rounding.toFixed(4),
  total: total.toFixed(4),
});

/** Replaces the lines and refunds of a draft. Returns the ID of each line. */
async function saveLines(tx: Transaction, auth: Auth, parentId: string, { lines, refunds }: Prepared) {
  await tx.delete(salesReturnLines).where(eq(salesReturnLines.parentId, parentId));
  await tx.delete(salesReturnRefunds).where(eq(salesReturnRefunds.parentId, parentId));
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId, parentId };
  const saved = await tx
    .insert(salesReturnLines)
    .values(
      lines.map(({ saleLineId, qty, restock, net, tax }, index) => ({
        ...owned,
        lineNo: index + 1,
        saleLineId,
        qty,
        restock,
        netAmount: net.toFixed(4),
        taxAmount: tax.toFixed(4),
      })),
    )
    .returning({ id: salesReturnLines.id, saleLineId: salesReturnLines.saleLineId });
  if (refunds.length > 0) {
    await tx.insert(salesReturnRefunds).values(
      refunds.map(({ methodId, amount }, index) => ({
        ...owned,
        lineNo: index + 1,
        methodId,
        amount: amount.toFixed(4),
      })),
    );
  }
  return new Map(saved.map(({ id, saleLineId }) => [saleLineId, id]));
}

// --- Drafting

async function create(
  tx: Transaction,
  auth: Auth,
  { saleId, ...input }: z.infer<typeof createSalesReturnSchema>,
): Promise<Return> {
  const prepared = await prepare(tx, auth, saleId, input);
  const { shiftId, refundMethodId, note } = input;
  const [draft] = await tx
    .insert(salesReturns)
    .values({
      tenantId: auth.tenantId,
      createdBy: auth.userId,
      docDate: prepared.settings.today,
      saleId,
      shiftId,
      refundMethodId,
      note,
      ...columnsOf(prepared),
    })
    .returning();
  if (!draft) throw new Error('The return was not created');
  await saveLines(tx, auth, draft.id, prepared);
  await writeAudit(tx, auth, {
    action: 'create',
    entity: 'sales_returns',
    entityId: draft.id,
    after: { saleId, ...input },
  });
  return draft;
}

/** A cashier sees only their own returns. */
const mine = ({ role, userId }: Auth) =>
  role === 'cashier' ? eq(salesReturns.createdBy, userId) : undefined;

/** Holds the return, so two requests cannot edit, approve or reverse it together. */
async function lock(tx: Transaction, auth: Auth, id: string): Promise<Return> {
  const [row] = await tx
    .select()
    .from(salesReturns)
    .where(and(eq(salesReturns.id, id), mine(auth)))
    .for('no key update');
  if (!row) throw new AppError('not_found', 'Return not found');
  return row;
}
async function lockDraft(tx: Transaction, auth: Auth, id: string, version: number): Promise<Return> {
  const draft = await lock(tx, auth, id);
  if (draft.status !== 'draft') {
    throw new AppError('business_rule', 'This return was approved already', { code: 'not_draft' });
  }
  assertVersion(draft, version);
  return draft;
}

async function update(
  tx: Transaction,
  auth: Auth,
  id: string,
  { version, ...input }: z.infer<typeof updateSalesReturnSchema>,
): Promise<Return> {
  const before = await lockDraft(tx, auth, id, version);
  const old = await tx
    .select({
      saleLineId: salesReturnLines.saleLineId,
      qty: salesReturnLines.qty,
      restock: salesReturnLines.restock,
    })
    .from(salesReturnLines)
    .where(eq(salesReturnLines.parentId, id))
    .orderBy(asc(salesReturnLines.lineNo));
  const prepared = await prepare(tx, auth, before.saleId, input);
  const { shiftId, refundMethodId, note } = input;
  const [after] = await tx
    .update(salesReturns)
    .set({ shiftId, refundMethodId, note, ...columnsOf(prepared), version: version + 1 })
    .where(eq(salesReturns.id, id))
    .returning();
  if (!after) throw new Error('The return was not updated');
  await saveLines(tx, auth, id, prepared);
  await writeAudit(tx, auth, {
    action: 'update',
    entity: 'sales_returns',
    entityId: id,
    before: {
      shiftId: before.shiftId,
      refundMethodId: before.refundMethodId,
      note: before.note,
      lines: old,
    },
    after: input,
  });
  return after;
}

// --- Approving

/** Posts a draft: the refund, and the goods at the cost they left with. */
async function approve(tx: Transaction, auth: Auth, id: string, version: number): Promise<Return> {
  const draft = await lockDraft(tx, auth, id, version);
  const input = await tx
    .select()
    .from(salesReturnLines)
    .where(eq(salesReturnLines.parentId, id))
    .orderBy(asc(salesReturnLines.lineNo));
  // Again, because other returns since the draft change what is open and how amounts are rounded.
  const prepared = await prepare(tx, auth, draft.saleId, { ...draft, lines: input });
  const { shift, sale, settings, lines, refunds, amounts } = prepared;
  const lineIds = await saveLines(tx, auth, id, prepared);
  const [register] = await tx.select().from(registers).where(eq(registers.id, shift.registerId));
  if (!register) throw new Error('The shift has no register');

  const moves = lines.flatMap(({ saleLineId, itemId, qty, cost, restock }): StockLine[] => {
    if (!cost) return [];
    const goods = {
      sourceLineId: lineIds.get(saleLineId) ?? '',
      itemId,
      warehouseId: register.warehouseId,
    };
    const comesIn = { ...goods, quantity: qty, value: cost };
    // Damaged goods leave again at the average cost, like everything that leaves.
    const goesOut = { ...goods, quantity: new Decimal(qty).negated(), sourceType: DAMAGED };
    return restock ? [comesIn] : [comesIn, goesOut];
  });
  const values = await moveStock(tx, auth, TYPE, moves);
  for (const { saleLineId, cost } of lines) {
    if (!cost) continue;
    await tx
      .update(salesReturnLines)
      .set({ cost: cost.toFixed(4) })
      .where(eq(salesReturnLines.id, lineIds.get(saleLineId) ?? ''));
  }

  const { today } = settings;
  const number = await nextNumber(tx, auth, PREFIX, Number(today.slice(0, 4)));
  await post(
    tx,
    auth,
    TYPE,
    {
      refunds: refunds.map(({ accountId, amount }) => ({ accountId, amount })),
      receivable: amounts.applied,
      returned: amounts.subtotal,
      tax: amounts.tax,
      rounding: amounts.rounding,
      restocked: sum(lines.map(({ cost }) => cost ?? '0')),
      damaged: sum(values.filter((_, index) => moves[index]?.sourceType === DAMAGED)).negated(),
    },
    {
      id,
      date: today,
      memo: memo(number, draft.note),
      ...(sale.customerId && { customerId: sale.customerId }),
    },
  );
  const [posted] = await tx
    .update(salesReturns)
    .set({
      ...columnsOf(prepared),
      status: 'posted',
      number,
      docDate: today,
      postedAt: sql`now()`,
      version: version + 1,
    })
    .where(eq(salesReturns.id, id))
    .returning();
  if (!posted) throw new Error('The return was not posted');
  await writeAudit(tx, auth, {
    action: 'post',
    entity: 'sales_returns',
    entityId: id,
    after: { number, total: posted.total },
  });
  return posted;
}

/** Undoes a return under the same conditions as a void: in its open shift, before settlement. */
async function undo(tx: Transaction, auth: Auth, id: string): Promise<Return> {
  const original = await lock(tx, auth, id);
  if (original.status !== 'posted' || original.reversesId) {
    throw new AppError('business_rule', 'Only an approved return can be reversed, and only once', {
      code: 'not_reversible',
    });
  }
  await holdOpenShift(tx, original.shiftId);
  const [sale] = await tx
    .select({ customerId: sales.customerId })
    .from(sales)
    .where(eq(sales.id, original.saleId))
    .for('no key update');
  if (sale?.customerId) await holdCustomer(tx, sale.customerId);
  const refunds = await tx
    .select({ settlementId: salesReturnRefunds.settlementId })
    .from(salesReturnRefunds)
    .where(eq(salesReturnRefunds.parentId, id))
    .orderBy(salesReturnRefunds.id)
    .for('no key update');
  if (refunds.some(({ settlementId }) => settlementId !== null)) {
    throw new AppError('business_rule', 'The refund was settled with the bank already', {
      code: 'settled',
    });
  }
  const { today } = await loadTenantSettings(tx, auth.tenantId);
  const lines = await tx
    .select({ id: salesReturnLines.id })
    .from(salesReturnLines)
    .where(eq(salesReturnLines.parentId, id));
  await reverseStock(tx, auth, [TYPE, DAMAGED], lines.map((line) => line.id));
  const number = await nextNumber(tx, auth, PREFIX, Number(today.slice(0, 4)));
  const note = `Reversal of ${original.number ?? ''}`;
  await reverse(tx, auth, TYPE, id, { date: today, memo: memo(number, note) });
  const { id: reversesId, version, ...copied } = original;
  const [reversal] = await tx
    .insert(salesReturns)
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
  if (!reversal) throw new Error('The reversal was not created');
  await tx
    .update(salesReturns)
    .set({ status: 'reversed', reversedById: reversal.id, version: version + 1 })
    .where(eq(salesReturns.id, id));
  await writeAudit(tx, auth, {
    action: 'reverse',
    entity: 'sales_returns',
    entityId: id,
    after: { reversedBy: number },
  });
  return reversal;
}

// --- Reading

async function withDetails(tx: Transaction, rows: Return[]) {
  const ids = rows.map(({ id }) => id);
  const sold = await tx
    .select({ id: sales.id, number: sales.number, customerName: customers.name })
    .from(sales)
    .leftJoin(customers, eq(customers.id, sales.customerId))
    .where(inArray(sales.id, rows.map(({ saleId }) => saleId)));
  const shifts = await tx
    .select({ id: cashShifts.id, closedAt: cashShifts.closedAt, registerName: registers.name })
    .from(cashShifts)
    .innerJoin(registers, eq(registers.id, cashShifts.registerId))
    .where(inArray(cashShifts.id, rows.map(({ shiftId }) => shiftId)));
  const lines = await tx
    .select({
      parentId: salesReturnLines.parentId,
      saleLineId: salesReturnLines.saleLineId,
      itemId: saleLines.itemId,
      sku: items.sku,
      name: items.name,
      qty: salesReturnLines.qty,
      restock: salesReturnLines.restock,
      netAmount: salesReturnLines.netAmount,
      taxAmount: salesReturnLines.taxAmount,
    })
    .from(salesReturnLines)
    .innerJoin(saleLines, eq(saleLines.id, salesReturnLines.saleLineId))
    .innerJoin(items, eq(items.id, saleLines.itemId))
    .where(inArray(salesReturnLines.parentId, ids))
    .orderBy(asc(salesReturnLines.lineNo));
  const refunds = await tx
    .select({
      parentId: salesReturnRefunds.parentId,
      methodId: salesReturnRefunds.methodId,
      methodName: paymentMethods.name,
      amount: salesReturnRefunds.amount,
    })
    .from(salesReturnRefunds)
    .innerJoin(paymentMethods, eq(paymentMethods.id, salesReturnRefunds.methodId))
    .where(inArray(salesReturnRefunds.parentId, ids))
    .orderBy(asc(salesReturnRefunds.lineNo));
  const saleOf = new Map(sold.map((sale) => [sale.id, sale]));
  const shiftOf = new Map(shifts.map((shift) => [shift.id, shift]));
  const linesOf = Map.groupBy(lines, ({ parentId }) => parentId);
  const refundsOf = Map.groupBy(refunds, ({ parentId }) => parentId);
  return rows.map((row) => ({
    ...row,
    postedAt: row.postedAt?.toISOString() ?? null,
    saleNumber: saleOf.get(row.saleId)?.number ?? '',
    customerName: saleOf.get(row.saleId)?.customerName ?? null,
    registerName: shiftOf.get(row.shiftId)?.registerName ?? '',
    shiftOpen: shiftOf.get(row.shiftId)?.closedAt === null,
    lines: linesOf.get(row.id) ?? [],
    refunds: refundsOf.get(row.id) ?? [],
  }));
}

export function registerSalesReturns(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();
  const path = `${API_PREFIX}/sales-returns`;
  const one = async (tx: Transaction, row: Return) => {
    const [found] = await withDetails(tx, [row]);
    if (!found) throw new Error('The return was not loaded');
    return found;
  };

  app.get(
    path,
    {
      config: { access: 'view_items' },
      schema: {
        querystring: datedQuerySchema,
        response: { 200: listResponseSchema(salesReturnSchema) },
      },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { cursor, limit, from, to, q } = request.query;
      const { docDate, id, number, note } = salesReturns;
      const text = sql`concat_ws(' ', ${number}, ${note},
        (SELECT s.number FROM sales s WHERE s.id = ${salesReturns}.sale_id))`;
      return withTenant(db, auth.tenantId, async (tx) => {
        const rows = await tx
          .select()
          .from(salesReturns)
          .where(
            and(
              mine(auth),
              cursor
                ? sql`(${docDate}, ${id}) < (SELECT c.doc_date, c.id FROM sales_returns c WHERE c.id = ${cursor})`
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

  // What can still come back of a sale.
  app.get(
    `${path}/returnable`,
    {
      config: { access: 'sell' },
      schema: { querystring: returnableSaleQuerySchema, response: { 200: returnableSaleSchema } },
    },
    async (request) => {
      const auth = requireAuth(request);
      return withTenant(db, auth.tenantId, async (tx) => {
        const sale = await loadSale(tx, auth, request.query.saleId);
        const methods = new Map((await loadPaid(tx, sale.id)).map(({ methodId, name }) => [methodId, name]));
        const sold = await loadSold(tx, sale.id);
        return {
          saleId: sale.id,
          saleNumber: sale.number ?? '',
          methods: [...methods].map(([id, name]) => ({ id, name })),
          items: sold
            .map(({ id, itemId, sku, name, kind, price, qty, returnedQty }) => ({
              saleLineId: id,
              itemId,
              sku,
              name,
              price,
              openQty: new Decimal(qty).minus(returnedQty).toFixed(4),
              isStock: kind === 'stock',
            }))
            .filter(({ openQty }) => new Decimal(openQty).gt(0)),
        };
      });
    },
  );

  app.post(
    path,
    {
      config: { access: 'sell' },
      schema: { body: createSalesReturnSchema, response: { 201: salesReturnSchema } },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const created = await withTenant(db, auth.tenantId, async (tx) =>
        one(tx, await create(tx, auth, request.body)),
      );
      return reply.status(201).send(created);
    },
  );

  app.patch(
    `${path}/:id`,
    {
      config: { access: 'sell' },
      schema: {
        params: idParams,
        body: updateSalesReturnSchema,
        response: { 200: salesReturnSchema },
      },
    },
    async (request) => {
      const auth = requireAuth(request);
      return withTenant(db, auth.tenantId, async (tx) =>
        one(tx, await update(tx, auth, request.params.id, request.body)),
      );
    },
  );

  app.post(
    `${path}/:id/post`,
    {
      config: { access: 'approve_reversals' },
      schema: {
        params: idParams,
        headers: idempotencyHeadersSchema,
        body: versionSchema,
        response: { 200: salesReturnSchema },
      },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => ({
        status: 200,
        body: await one(tx, await approve(tx, auth, request.params.id, request.body.version)),
      }));
      return body;
    },
  );

  app.post(
    `${path}/:id/reverse`,
    {
      config: { access: 'approve_reversals' },
      schema: {
        params: idParams,
        headers: idempotencyHeadersSchema,
        response: { 201: salesReturnSchema },
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => ({
        status: 201,
        body: await one(tx, await undo(tx, auth, request.params.id)),
      }));
      return reply.status(201).send(body);
    },
  );
}
