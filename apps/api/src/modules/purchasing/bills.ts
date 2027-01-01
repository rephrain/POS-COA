import {
  billLines,
  goodsReceipts,
  items,
  paymentMethods,
  purchaseReturnLines,
  purchaseReturns,
  receiptLines,
  supplierBills,
  suppliers,
  taxCodes,
  warehouses,
  withTenant,
  type Database,
  type Transaction,
} from '@pos/db';
import {
  API_PREFIX,
  calculateTax,
  can,
  createSupplierBillSchema,
  Decimal,
  isTaxRegistered,
  roundMoney,
  supplierBillSchema,
  unbilledQuerySchema,
  unbilledSchema,
  updateSupplierBillSchema,
  type ItemKind,
} from '@pos/shared';
import { and, asc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { z } from 'zod';
import { requireAuth } from '../../access.ts';
import { assertUnambiguous } from '../../amounts.ts';
import type { Auth } from '../../app.ts';
import { AppError } from '../../errors.ts';
import { checkEvent, post } from '../accounting/posting/engine.ts';
import { assertUsable } from '../catalog/references.ts';
import { moveStock, reverseStock } from '../inventory/stock.ts';
import { holdTenantSettings, loadTenantSettings } from '../tenancy/settings.ts';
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
  const leftOf = ({ qty, cost, clearedValue }: (typeof lines)[number], decimals: number) =>
    roundMoney(new Decimal(qty).times(cost), decimals).minus(clearedValue);
  return lines.map(({ clearedValue, ...line }) => ({
    ...line,
    /** What GRNI still has for this line. */
    left: (decimals: number): Decimal => leftOf({ ...line, clearedValue }, decimals),
    /** The part of GRNI for some of the open units. A share of what is left, so it ends at zero. */
    value: (qty: string, decimals: number): Decimal => {
      return roundMoney(leftOf({ ...line, clearedValue }, decimals).times(qty).div(line.openQty), decimals);
    },
  }));
}
/** The value of everything that was received and not billed, which GRNI must equal. */
export async function unbilledValue(tx: Transaction, decimals: number): Promise<string> {
  return sum((await loadReceived(tx, undefined)).map(({ left }) => left(decimals))).toFixed();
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
  all: { receiptLineId: string | null; qty: string }[],
): Promise<Map<string, Received>> {
  // Services and goods that are paid at once have no receipt.
  const lines = all.flatMap(({ receiptLineId, qty }) => (receiptLineId ? { receiptLineId, qty } : []));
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

/**
 * Finds what is bought without a receipt. Services never touch the stock. Stock items must be
 * paid at once, because goods on a bill that is paid later have a receipt.
 */
async function loadBought(tx: Transaction, { methodId, warehouseId, lines }: Fields) {
  if (methodId) {
    await assertUsable(tx, paymentMethods, methodId, 'payment method');
    if (lines.some(({ receiptLineId }) => receiptLineId)) {
      throw new AppError(
        'business_rule',
        'Goods that were received before are paid with a supplier payment',
        { code: 'not_direct' },
      );
    }
  }
  const ids = lines.flatMap(({ itemId }) => itemId ?? []);
  const rows = await tx.select().from(items).where(inArray(items.id, ids));
  const bought = new Map(rows.map((item) => [item.id, item]));
  for (const id of ids) {
    if (!bought.get(id)?.active) {
      throw new AppError('business_rule', 'Choose an active item', { code: 'invalid_reference' });
    }
  }
  const stock = rows.find(({ kind }) => kind === 'stock');
  if (stock && !methodId) {
    throw new AppError(
      'business_rule',
      `Receive ${stock.name} first, then bill the receipt. Or choose how it was paid at once`,
      { code: 'not_received' },
    );
  }
  if (stock && !warehouseId) {
    throw new AppError('validation', 'Choose the warehouse where the goods arrive', {
      code: 'no_warehouse',
    });
  }
  if (stock && warehouseId) await assertUsable(tx, warehouses, warehouseId, 'warehouse');
  if (lines.some(({ itemId, accountId }) => accountId && bought.get(itemId ?? '')?.kind === 'stock')) {
    throw new AppError('validation', 'Goods that are kept in stock have no expense account', {
      code: 'invalid_account',
    });
  }
  // A warehouse without goods for it would only confuse.
  return { bought, columns: { methodId, warehouseId: stock ? warehouseId : null } };
}

/** What a line costs, with the tax that cannot be claimed back. */
const costOf = (
  { taxCreditable }: Pick<Bill, 'taxCreditable'>,
  line: Pick<BillLine, 'netAmount' | 'taxAmount'>,
) => (taxCreditable ? sum([line.netAmount]) : sum([line.netAmount, line.taxAmount]));

const taxOf = (bill: Pick<Bill, 'taxCreditable'>, lines: Pick<BillLine, 'taxAmount'>[]) =>
  bill.taxCreditable ? sum(lines.map(({ taxAmount }) => taxAmount)) : sum([]);

const expensesOf = (
  bill: Pick<Bill, 'taxCreditable'>,
  lines: Pick<BillLine, 'accountId' | 'netAmount' | 'taxAmount'>[],
) =>
  lines.map((line) => ({
    ...(line.accountId && { accountId: line.accountId }),
    amount: costOf(bill, line),
  }));

async function paymentsOf(tx: Transaction, methodId: string, amount: string) {
  const [method] = await tx
    .select({ accountId: paymentMethods.accountId })
    .from(paymentMethods)
    .where(eq(paymentMethods.id, methodId));
  if (!method) throw new Error('The payment method was not checked');
  return [{ accountId: method.accountId, amount }];
}

/** Works out everything that is stored for a bill. Prices never contain tax. */
async function toRows(tx: Transaction, auth: Auth, input: Fields) {
  const { supplierId, supplierRef, docDate, note } = input;
  await assertUsable(tx, suppliers, supplierId, 'supplier');
  for (const { price } of input.lines) assertUnambiguous(price);
  const received = await matchReceived(tx, input, input.lines);
  const { bought, columns: direct } = await loadBought(tx, input);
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
    const itemId = line.receiptLineId ? received.get(line.receiptLineId)?.itemId : line.itemId;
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

  // Something that is paid at once is due at once.
  const [terms] = await tx
    .select({ dueDate: sql<string>`(${docDate}::date + ${suppliers.paymentTermsDays})::text` })
    .from(suppliers)
    .where(eq(suppliers.id, supplierId));
  const dueDate = input.methodId ? docDate : (input.dueDate ?? terms?.dueDate ?? docDate);
  if (dueDate < docDate) {
    throw new AppError('validation', 'The due date must not be before the date of the bill', {
      code: 'invalid_date',
    });
  }
  const total = sum(lines.flatMap(({ netAmount, taxAmount }) => [netAmount, taxAmount]));
  const taxCreditable = input.taxCreditable && isTaxRegistered(taxRegistration, docDate);
  const columns = {
    ...direct,
    supplierId,
    supplierRef,
    docDate,
    dueDate,
    taxCreditable,
    note,
    total: total.toFixed(4),
  };
  // Catches an account or payment method that does not fit now, instead of when it is posted.
  const isStock = ({ itemId }: { itemId: string }) => bought.get(itemId)?.kind === 'stock';
  const services = lines.filter((line) => !line.receiptLineId && !isStock(line));
  const expenses = expensesOf(columns, services);
  if (direct.methodId) {
    await checkEvent(tx, auth, 'direct_purchase', {
      payments: await paymentsOf(tx, direct.methodId, columns.total),
      stock: sum(lines.filter(isStock).map((line) => costOf(columns, line))),
      expenses,
      tax: taxOf(columns, lines),
    });
  } else {
    // Only the services, because what the goods clear is not known until they are posted.
    const none = { received: '0', onHandDifference: '0', goneDifference: '0', tax: '0' };
    const amount = sum(expenses.map((expense) => expense.amount));
    await checkEvent(tx, auth, 'supplier_bill', { ...none, expenses, total: amount });
  }
  return { columns, lines };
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
      kind: items.kind,
      receiptLineId: billLines.receiptLineId,
      receiptNumber: goodsReceipts.number,
      accountId: billLines.accountId,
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
    .leftJoin(receiptLines, eq(receiptLines.id, billLines.receiptLineId))
    .leftJoin(goodsReceipts, eq(goodsReceipts.id, receiptLines.parentId))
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

type Issue = (date: string) => Promise<string>;
type PostedLine = typeof billLines.$inferSelect & { kind: ItemKind };

/**
 * Clears GRNI at the cost of the receipt. If the bill differs from that, the units still on hand
 * change the value of the stock, and the rest goes to Purchase Price Variance. Services are
 * expenses.
 */
async function postLater(tx: Transaction, auth: Auth, bill: Bill, lines: PostedLine[], issueNumber: Issue) {
  const { decimals, today } = await loadTenantSettings(tx, auth.tenantId);
  await lockReceipts(tx, lines.flatMap(({ receiptLineId }) => receiptLineId ?? []));
  const received = await matchReceived(tx, bill, lines);
  const costs = lines.flatMap((line) => {
    if (!line.receiptLineId) return [];
    const goods = received.get(line.receiptLineId);
    if (!goods) throw new Error('The line was not checked');
    const receivedValue = goods.value(line.qty, decimals);
    const cost = costOf(bill, line);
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
  const number = await issueNumber(bill.docDate);
  await post(
    tx,
    auth,
    'supplier_bill',
    {
      received: sum(costs.map(({ receivedValue }) => receivedValue)),
      onHandDifference: onHand,
      goneDifference: sum(costs.map(({ difference }) => difference)).minus(onHand),
      expenses: expensesOf(bill, lines.filter(({ receiptLineId }) => !receiptLineId)),
      tax: taxOf(bill, lines),
      total: bill.total,
    },
    {
      id: bill.id,
      date: bill.docDate,
      memo: memo(number, bill.note),
      supplierId: bill.supplierId,
    },
  );
  return number;
}

/** Paid at once: the goods arrive in the stock and the money leaves, without a debt in between. */
async function postDirect(
  tx: Transaction,
  auth: Auth,
  bill: Bill & { methodId: string },
  lines: PostedLine[],
  issueNumber: Issue,
) {
  const { today } = await loadTenantSettings(tx, auth.tenantId);
  const goods = lines.filter(({ kind }) => kind === 'stock');
  if (goods.length > 0 && bill.docDate !== today) {
    throw new AppError(
      'business_rule',
      `Goods come into the stock today, so date this purchase ${today}`,
      { code: 'stock_date' },
    );
  }
  const values = await moveStock(
    tx,
    auth,
    'direct_purchase',
    goods.map((line) => ({
      sourceLineId: line.id,
      itemId: line.itemId,
      warehouseId: bill.warehouseId ?? '',
      quantity: line.qty,
      value: costOf(bill, line),
    })),
  );
  const number = await issueNumber(bill.docDate);
  await post(
    tx,
    auth,
    'direct_purchase',
    {
      payments: await paymentsOf(tx, bill.methodId, bill.total),
      stock: sum(values),
      expenses: expensesOf(bill, lines.filter(({ kind }) => kind !== 'stock')),
      tax: taxOf(bill, lines),
    },
    { id: bill.id, date: bill.docDate, memo: memo(number, bill.note) },
  );
  return number;
}

/** Money that leaves at once is a payment to a supplier, which not everyone who buys may make. */
function assertMayPay({ role }: Auth, { methodId }: Bill): void {
  if (methodId && !can(role, 'pay_suppliers')) {
    throw new AppError('forbidden', 'Only someone who may pay suppliers can do this');
  }
}

const typeOf = ({ methodId }: Bill) => (methodId ? 'direct_purchase' : 'supplier_bill');

const SUPPLIER_BILL: PayableKind<Bill, Fields, BillLine> = {
  entity: 'supplier_bills',
  path: 'supplier-bills',
  typeOf,
  label: 'supplier bill',
  prefix: 'BILL',
  access: 'manage_operations',
  table: supplierBills,
  // Those from before go-live are entered with the opening balances.
  where: eq(supplierBills.isOpening, false),
  createSchema: createSupplierBillSchema,
  updateSchema: updateSupplierBillSchema,
  schema: supplierBillSchema,
  search: sql`${supplierBills.supplierRef}`,
  prepare: toRows,
  saveLines,
  withDetails,
  post: async (tx, auth, bill, issueNumber) => {
    assertMayPay(auth, bill);
    const { taxRegistration } = await holdTenantSettings(tx, auth.tenantId);
    if (bill.taxCreditable && !isTaxRegistered(taxRegistration, bill.docDate)) {
      throw new AppError(
        'business_rule',
        'The company is no longer registered for PPN on this date. Save the draft again first',
        { code: 'not_registered' },
      );
    }
    const rows = await tx
      .select({ line: billLines, kind: items.kind })
      .from(billLines)
      .innerJoin(items, eq(items.id, billLines.itemId))
      .where(eq(billLines.parentId, bill.id))
      .orderBy(asc(billLines.lineNo));
    const lines = rows.map(({ line, kind }) => ({ ...line, kind }));
    const { methodId } = bill;
    const number = methodId
      ? await postDirect(tx, auth, { ...bill, methodId }, lines, issueNumber)
      : await postLater(tx, auth, bill, lines, issueNumber);
    return { number };
  },
  undo: async (tx, auth, bill) => {
    const { id, supplierId } = bill;
    assertMayPay(auth, bill);
    await lockSupplier(tx, supplierId);
    await assertUnsettled(tx, id);
    const lines = await tx
      .select({ id: billLines.id })
      .from(billLines)
      .where(eq(billLines.parentId, id));
    return reverseStock(tx, auth, typeOf(bill), lines.map((line) => line.id));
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
