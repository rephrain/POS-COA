import {
  billLines,
  goodsReceipts,
  items,
  purchaseReturnLines,
  purchaseReturns,
  receiptLines,
  supplierBills,
  suppliers,
  taxCodes,
  withTenant,
  type Database,
  type Transaction,
} from '@pos/db';
import {
  API_PREFIX,
  calculateTax,
  createSupplierBillSchema,
  Decimal,
  isTaxRegistered,
  roundMoney,
  supplierBillSchema,
  unbilledQuerySchema,
  unbilledSchema,
  updateSupplierBillSchema,
} from '@pos/shared';
import { and, asc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { z } from 'zod';
import { requireAuth } from '../../access.ts';
import { assertUnambiguous } from '../../amounts.ts';
import type { Auth } from '../../app.ts';
import { AppError } from '../../errors.ts';
import { post } from '../accounting/posting/engine.ts';
import { assertUsable } from '../catalog/references.ts';
import { moveStock, reverseStock } from '../inventory/stock.ts';
import { loadTenantSettings } from '../tenancy/settings.ts';
import { memo, registerPayable, supplierNames, type PayableKind } from './documents.ts';
import { assertUnsettled, lockSupplier, openAmount } from './payables.ts';

type Bill = typeof supplierBills.$inferSelect;
type Fields = z.infer<typeof createSupplierBillSchema>;

const sum = (values: (Decimal | string)[]) => Decimal.sum(0, ...values);

// --- What was received, and how much of it is billed

/** Lines of posted receipts, less what posted bills and returns of unbilled goods took from them. */
export async function loadReceived(tx: Transaction, where: SQL | undefined) {
  const billed = tx.$with('billed').as(
    tx
      .select({
        receiptLineId: billLines.receiptLineId,
        qty: sql<string>`sum(${billLines.qty})`.as('billed_qty'),
        value: sql<string>`sum(${billLines.receivedValue})`.as('billed_value'),
      })
      .from(billLines)
      .innerJoin(supplierBills, eq(supplierBills.id, billLines.parentId))
      .where(eq(supplierBills.status, 'posted'))
      .groupBy(billLines.receiptLineId),
  );
  const isUnbilled = sql`FILTER (WHERE ${purchaseReturns.billId} IS NULL)`;
  const returned = tx.$with('returned').as(
    tx
      .select({
        receiptLineId: purchaseReturnLines.receiptLineId,
        qty: sql<string>`sum(${purchaseReturnLines.qty})`.as('returned_qty'),
        unbilledQty: sql<string>`sum(${purchaseReturnLines.qty}) ${isUnbilled}`.as('unbilled_qty'),
        value: sql<string>`sum(${purchaseReturnLines.netAmount}) ${isUnbilled}`.as('unbilled_value'),
      })
      .from(purchaseReturnLines)
      .innerJoin(purchaseReturns, eq(purchaseReturns.id, purchaseReturnLines.parentId))
      .where(eq(purchaseReturns.status, 'posted'))
      .groupBy(purchaseReturnLines.receiptLineId),
  );
  const lines = await tx
    .with(billed, returned)
    .select({
      id: receiptLines.id,
      itemId: receiptLines.itemId,
      sku: items.sku,
      name: items.name,
      taxCodeId: items.taxCodeId,
      qty: receiptLines.qty,
      cost: receiptLines.cost,
      supplierId: goodsReceipts.supplierId,
      warehouseId: goodsReceipts.warehouseId,
      receiptNumber: sql<string>`${goodsReceipts.number}`,
      receivedOn: goodsReceipts.docDate,
      openQty: sql<string>`${receiptLines.qty} - coalesce(${billed.qty}, 0) - coalesce(${returned.unbilledQty}, 0)`.as('open_qty'),
      /** Not sent back, billed or not. */
      keptQty: sql<string>`${receiptLines.qty} - coalesce(${returned.qty}, 0)`.as('kept_qty'),
      clearedValue: sql<string>`coalesce(${billed.value}, 0) + coalesce(${returned.value}, 0)`,
    })
    .from(receiptLines)
    .innerJoin(goodsReceipts, eq(goodsReceipts.id, receiptLines.parentId))
    .innerJoin(items, eq(items.id, receiptLines.itemId))
    .leftJoin(billed, eq(billed.receiptLineId, receiptLines.id))
    .leftJoin(returned, eq(returned.receiptLineId, receiptLines.id))
    .where(and(eq(goodsReceipts.status, 'posted'), where))
    .orderBy(asc(goodsReceipts.docDate), asc(goodsReceipts.id), asc(receiptLines.lineNo));
  return lines.map(({ clearedValue, ...line }) => ({
    ...line,
    /** The part of GRNI for some of the open units. A share of what is left, so it ends at zero. */
    value: (qty: string, decimals: number): Decimal => {
      const left = roundMoney(new Decimal(line.qty).times(line.cost), decimals).minus(clearedValue);
      return roundMoney(left.times(qty).div(line.openQty), decimals);
    },
  }));
}
type Received = Awaited<ReturnType<typeof loadReceived>>[number];

/** Refuses to undo a receipt whose goods were billed or sent back. Lock the receipt first. */
export async function assertUntouched(tx: Transaction, receiptId: string): Promise<void> {
  const { rows } = await tx.execute<{ number: string }>(sql`
    SELECT d.number FROM receipt_lines r JOIN bill_lines l ON l.receipt_line_id = r.id
      JOIN supplier_bills d ON d.id = l.parent_id
    WHERE r.parent_id = ${receiptId} AND d.status = 'posted'
    UNION ALL
    SELECT d.number FROM receipt_lines r JOIN purchase_return_lines l ON l.receipt_line_id = r.id
      JOIN purchase_returns d ON d.id = l.parent_id
    WHERE r.parent_id = ${receiptId} AND d.status = 'posted'
    LIMIT 1`);
  if (rows[0]) {
    throw new AppError(
      'business_rule',
      `Reverse ${rows[0].number} first, which bills or returns these goods`,
      { code: 'billed' },
    );
  }
}

/** Holds the receipts of these lines in a fixed order, so no one else bills or returns the goods. */
export async function lockReceipts(tx: Transaction, receiptLineIds: string[]): Promise<void> {
  await tx
    .select({ id: goodsReceipts.id })
    .from(goodsReceipts)
    .where(
      inArray(
        goodsReceipts.id,
        tx
          .select({ id: receiptLines.parentId })
          .from(receiptLines)
          .where(inArray(receiptLines.id, receiptLineIds)),
      ),
    )
    .orderBy(goodsReceipts.id)
    .for('no key update');
}

/** Finds the received goods of a bill, and refuses more than is still open. */
async function matchReceived(
  tx: Transaction,
  { supplierId, docDate }: { supplierId: string; docDate: string },
  lines: { receiptLineId: string; qty: string }[],
): Promise<Map<string, Received>> {
  const ids = lines.map(({ receiptLineId }) => receiptLineId);
  const received = new Map(
    (await loadReceived(tx, inArray(receiptLines.id, ids))).map((line) => [line.id, line]),
  );
  for (const { receiptLineId, qty } of lines) {
    const line = received.get(receiptLineId);
    if (line?.supplierId !== supplierId) {
      throw new AppError(
        'business_rule',
        'Some goods were not received from this supplier, or their receipt was reversed',
        { code: 'invalid_reference' },
      );
    }
    if (new Decimal(line.openQty).lt(qty)) {
      const open = new Decimal(line.openQty).toFixed();
      throw new AppError(
        'business_rule',
        `Only ${open} of ${line.name} on ${line.receiptNumber} can still be billed`,
        { code: 'over_billed', details: { receiptLineId, open: line.openQty } },
      );
    }
    if (docDate < line.receivedOn) {
      throw new AppError(
        'business_rule',
        `The bill cannot be dated before ${line.receivedOn}, when ${line.receiptNumber} was received`,
        { code: 'invalid_date' },
      );
    }
  }
  return received;
}

// --- Drafts

/** Works out everything that is stored for a bill. Prices never contain tax. */
async function toRows(tx: Transaction, auth: Auth, input: Fields) {
  const { supplierId, supplierRef, docDate, note } = input;
  await assertUsable(tx, suppliers, supplierId, 'supplier');
  for (const { price } of input.lines) assertUnambiguous(price);
  const received = await matchReceived(tx, input, input.lines);
  const codeIds = [...new Set(input.lines.map(({ taxCodeId }) => taxCodeId))].sort();
  for (const id of codeIds) await assertUsable(tx, taxCodes, id, 'tax code');
  const codes = new Map(
    (await tx.select().from(taxCodes).where(inArray(taxCodes.id, codeIds))).map((code) => [
      code.id,
      code,
    ]),
  );
  const { decimals, taxRegistration } = await loadTenantSettings(tx, auth.tenantId);

  const lines = input.lines.map((line) => {
    const code = codes.get(line.taxCodeId);
    const itemId = received.get(line.receiptLineId)?.itemId;
    if (!code || !itemId) throw new Error('The line was not checked');
    // The supplier charges tax whether or not this company is registered.
    const { net, base, rate, tax } = calculateTax(
      roundMoney(new Decimal(line.qty).times(line.price), decimals),
      { ...code, inclusive: false },
      { registered: true, decimals },
    );
    return {
      ...line,
      itemId,
      netAmount: net.toFixed(4),
      taxBase: base.toFixed(4),
      taxRate: rate.toFixed(4),
      taxAmount: tax.toFixed(4),
    };
  });

  const [terms] = await tx
    .select({ dueDate: sql<string>`(${docDate}::date + ${suppliers.paymentTermsDays})::text` })
    .from(suppliers)
    .where(eq(suppliers.id, supplierId));
  const dueDate = input.dueDate ?? terms?.dueDate ?? docDate;
  if (dueDate < docDate) {
    throw new AppError('validation', 'The due date must not be before the date of the bill', {
      code: 'invalid_date',
    });
  }
  const total = sum(lines.flatMap(({ netAmount, taxAmount }) => [netAmount, taxAmount]));
  const taxCreditable = input.taxCreditable && isTaxRegistered(taxRegistration, docDate);
  return {
    columns: { supplierId, supplierRef, docDate, dueDate, taxCreditable, note, total: total.toFixed(4) },
    lines,
  };
}

type BillLine = Awaited<ReturnType<typeof toRows>>['lines'][number];

async function saveLines(
  tx: Transaction,
  auth: Auth,
  parentId: string,
  lines: BillLine[],
): Promise<void> {
  await tx.delete(billLines).where(eq(billLines.parentId, parentId));
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId, parentId };
  await tx
    .insert(billLines)
    .values(lines.map((line, index) => ({ ...line, ...owned, lineNo: index + 1 })));
}

// --- Reading

async function withDetails(tx: Transaction, bills: Bill[]) {
  const lines = await tx
    .select({
      parentId: billLines.parentId,
      receiptLineId: billLines.receiptLineId,
      receiptNumber: goodsReceipts.number,
      itemId: billLines.itemId,
      sku: items.sku,
      name: items.name,
      qty: billLines.qty,
      price: billLines.price,
      taxCodeId: billLines.taxCodeId,
      netAmount: billLines.netAmount,
      taxBase: billLines.taxBase,
      taxRate: billLines.taxRate,
      taxAmount: billLines.taxAmount,
    })
    .from(billLines)
    .innerJoin(items, eq(items.id, billLines.itemId))
    .innerJoin(receiptLines, eq(receiptLines.id, billLines.receiptLineId))
    .innerJoin(goodsReceipts, eq(goodsReceipts.id, receiptLines.parentId))
    .where(inArray(billLines.parentId, bills.map(({ id }) => id)))
    .orderBy(asc(billLines.lineNo));
  const byBill = Map.groupBy(lines, ({ parentId }) => parentId);
  const names = await supplierNames(tx, bills.map(({ supplierId }) => supplierId));
  const open = await tx
    .select({ id: supplierBills.id, openAmount })
    .from(supplierBills)
    .where(
      and(
        inArray(supplierBills.id, bills.map(({ id }) => id)),
        eq(supplierBills.status, 'posted'),
        isNull(supplierBills.reversesId),
      ),
    );
  const openAmounts = new Map(open.map((bill) => [bill.id, bill.openAmount]));
  return bills.map((bill) => ({
    ...bill,
    supplierName: names.get(bill.supplierId) ?? '',
    openAmount: openAmounts.get(bill.id) ?? '0',
    lines: byBill.get(bill.id) ?? [],
  }));
}

// --- Posting

/**
 * Clears GRNI at the cost of the receipt. If the bill differs from that, the units still on hand
 * change the value of the stock, and the rest goes to Purchase Price Variance. Returns the number.
 */
async function postBill(
  tx: Transaction,
  auth: Auth,
  bill: Bill,
  issueNumber: (date: string) => Promise<string>,
) {
  const { decimals, today, taxRegistration } = await loadTenantSettings(tx, auth.tenantId);
  const lines = await tx
    .select()
    .from(billLines)
    .where(eq(billLines.parentId, bill.id))
    .orderBy(asc(billLines.lineNo));
  await lockReceipts(tx, lines.map(({ receiptLineId }) => receiptLineId));
  const received = await matchReceived(tx, bill, lines);
  if (bill.taxCreditable && !isTaxRegistered(taxRegistration, bill.docDate)) {
    throw new AppError(
      'business_rule',
      'The company is no longer registered for PPN on this date. Save the draft again first',
      { code: 'not_registered' },
    );
  }

  const costs = lines.map((line) => {
    const goods = received.get(line.receiptLineId);
    if (!goods) throw new Error('The line was not checked');
    const receivedValue = goods.value(line.qty, decimals);
    const cost = bill.taxCreditable ? sum([line.netAmount]) : sum([line.netAmount, line.taxAmount]);
    return { line, goods, receivedValue, difference: cost.minus(receivedValue) };
  });
  for (const { line, receivedValue } of costs) {
    await tx
      .update(billLines)
      .set({ receivedValue: receivedValue.toFixed(4) })
      .where(eq(billLines.id, line.id));
  }

  const stockChanges = await moveStock(
    tx,
    auth,
    'supplier_bill',
    costs
      .filter(({ difference }) => !difference.isZero())
      .map(({ line, goods, difference }) => ({
        sourceLineId: line.id,
        itemId: line.itemId,
        warehouseId: goods.warehouseId,
        quantity: '0',
        value: difference,
        receivedQuantity: goods.keptQty,
      })),
  );
  const onHand = sum(stockChanges);
  if (stockChanges.some((value) => !value.isZero()) && bill.docDate !== today) {
    throw new AppError(
      'business_rule',
      `The price differs from the receipt, which changes the value of the stock today. Date this bill ${today}`,
      { code: 'stock_date' },
    );
  }
  // After the stock, as everywhere, so that no two documents wait for each other.
  const number = await issueNumber(bill.docDate);
  await post(
    tx,
    auth,
    'supplier_bill',
    {
      received: sum(costs.map(({ receivedValue }) => receivedValue)),
      onHandDifference: onHand,
      goneDifference: sum(costs.map(({ difference }) => difference)).minus(onHand),
      expenses: [],
      tax: bill.taxCreditable ? sum(lines.map(({ taxAmount }) => taxAmount)) : '0',
      total: bill.total,
    },
    {
      id: bill.id,
      date: bill.docDate,
      memo: memo(number, bill.note),
      supplierId: bill.supplierId,
    },
  );
  return { number };
}

const SUPPLIER_BILL: PayableKind<Bill, Fields, BillLine> = {
  entity: 'supplier_bills',
  path: 'supplier-bills',
  type: 'supplier_bill',
  label: 'supplier bill',
  prefix: 'BILL',
  access: 'manage_operations',
  table: supplierBills,
  createSchema: createSupplierBillSchema,
  updateSchema: updateSupplierBillSchema,
  schema: supplierBillSchema,
  search: sql`${supplierBills.supplierRef}`,
  prepare: toRows,
  saveLines,
  withDetails,
  post: postBill,
  undo: async (tx, auth, { id, supplierId }) => {
    await lockSupplier(tx, supplierId);
    await assertUnsettled(tx, id);
    const lines = await tx
      .select({ id: billLines.id })
      .from(billLines)
      .where(eq(billLines.parentId, id));
    return reverseStock(tx, auth, 'supplier_bill', lines.map((line) => line.id));
  },
};

export function registerSupplierBills(root: FastifyInstance, db: Database): void {
  registerPayable(root, db, SUPPLIER_BILL);

  root.withTypeProvider<ZodTypeProvider>().get(
    `${API_PREFIX}/supplier-bills/unbilled`,
    {
      config: { access: 'view_operations' },
      schema: { querystring: unbilledQuerySchema, response: { 200: unbilledSchema } },
    },
    async (request) => {
      const { supplierId } = request.query;
      const lines = await withTenant(db, requireAuth(request).tenantId, (tx) =>
        loadReceived(tx, eq(goodsReceipts.supplierId, supplierId)),
      );
      return {
        items: lines
          .filter(({ openQty }) => new Decimal(openQty).gt(0))
          .map(({ id, ...line }) => ({ ...line, receiptLineId: id })),
      };
    },
  );
}
