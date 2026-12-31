import {
  billLines,
  goodsReceipts,
  items,
  purchaseReturnLines,
  purchaseReturns,
  receiptLines,
  supplierBills,
  withTenant,
  type Database,
  type Transaction,
} from '@pos/db';
import {
  API_PREFIX,
  createPurchaseReturnSchema,
  Decimal,
  purchaseReturnSchema,
  returnableQuerySchema,
  returnableSchema,
  roundMoney,
  updatePurchaseReturnSchema,
} from '@pos/shared';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { z } from 'zod';
import { requireAuth } from '../../access.ts';
import { assertUnambiguous } from '../../amounts.ts';
import { AppError } from '../../errors.ts';
import { post } from '../accounting/posting/engine.ts';
import { moveStock, reverseStock } from '../inventory/stock.ts';
import { loadTenantSettings } from '../tenancy/settings.ts';
import { loadReceived, lockReceipts } from './bills.ts';
import { memo, registerPayable, supplierNames, type PayableKind } from './documents.ts';
import { assertCredit, loadBills, lockSupplier } from './payables.ts';

type Return = typeof purchaseReturns.$inferSelect;
type Fields = z.infer<typeof createPurchaseReturnSchema>;
interface Line {
  receiptLineId: string;
  itemId: string;
  qty: string;
  creditPrice: string;
  netAmount: string;
  taxAmount: string;
}

/** Received goods that can go back, and what the supplier credits for a quantity of them. */
interface Goods {
  id: string;
  itemId: string;
  sku: string;
  name: string;
  warehouseId: string;
  receiptNumber: string;
  openQty: string;
  price: string;
  credit: (qty: string, creditPrice: string) => { net: Decimal; tax: Decimal };
}

const sum = (values: (Decimal | string)[]) => Decimal.sum(0, ...values);

/** Goods that are not billed clear their part of GRNI, as a bill would. */
async function loadUnbilled(tx: Transaction, ids: string[], supplierId: string, decimals: number) {
  const lines = await loadReceived(
    tx,
    and(eq(goodsReceipts.supplierId, supplierId), inArray(receiptLines.id, ids)),
  );
  return lines.map(
    ({ cost, openQty, value, ...line }): Goods => ({
      ...line,
      openQty,
      price: cost,
      credit: (qty) => ({ net: value(qty, decimals), tax: new Decimal(0) }),
    }),
  );
}

/** The goods of a bill, less what went back before. */
async function loadBilled(tx: Transaction, billId: string, decimals: number): Promise<Goods[]> {
  const returned = tx.$with('returned').as(
    tx
      .select({
        receiptLineId: purchaseReturnLines.receiptLineId,
        qty: sql<string>`sum(${purchaseReturnLines.qty})`.as('returned_qty'),
        net: sql<string>`sum(${purchaseReturnLines.netAmount})`.as('returned_net'),
        tax: sql<string>`sum(${purchaseReturnLines.taxAmount})`.as('returned_tax'),
      })
      .from(purchaseReturnLines)
      .innerJoin(purchaseReturns, eq(purchaseReturns.id, purchaseReturnLines.parentId))
      .where(and(eq(purchaseReturns.billId, billId), eq(purchaseReturns.status, 'posted')))
      .groupBy(purchaseReturnLines.receiptLineId),
  );
  const lines = await tx
    .with(returned)
    .select({
      id: receiptLines.id,
      itemId: billLines.itemId,
      sku: items.sku,
      name: items.name,
      warehouseId: goodsReceipts.warehouseId,
      receiptNumber: sql<string>`${goodsReceipts.number}`,
      qty: billLines.qty,
      price: billLines.price,
      net: billLines.netAmount,
      tax: billLines.taxAmount,
      returnedQty: sql<string>`coalesce(${returned.qty}, 0)`,
      returnedNet: sql<string>`coalesce(${returned.net}, 0)`,
      returnedTax: sql<string>`coalesce(${returned.tax}, 0)`,
    })
    .from(billLines)
    .innerJoin(items, eq(items.id, billLines.itemId))
    .innerJoin(receiptLines, eq(receiptLines.id, billLines.receiptLineId))
    .innerJoin(goodsReceipts, eq(goodsReceipts.id, receiptLines.parentId))
    .leftJoin(returned, eq(returned.receiptLineId, billLines.receiptLineId))
    .where(eq(billLines.parentId, billId))
    .orderBy(asc(billLines.lineNo));
  return lines.map(({ qty, net, tax, returnedQty, returnedNet, returnedTax, ...line }): Goods => {
    /**
     * The part of a billed amount that belongs to the next units. Rounded as a running total, so
     * that returning everything in parts credits exactly what was billed.
     */
    const part = (billed: string, credited: string, units: string, ratio: Decimal) => {
      const upTo = (q: Decimal) => roundMoney(new Decimal(billed).times(q).div(qty), decimals);
      const before = new Decimal(returnedQty);
      const full = upTo(before.plus(units)).minus(upTo(before));
      return Decimal.min(roundMoney(full.times(ratio), decimals), new Decimal(billed).minus(credited));
    };
    return {
      ...line,
      openQty: new Decimal(qty).minus(returnedQty).toFixed(4),
      credit: (units, creditPrice) => {
        const billedPrice = new Decimal(line.price);
        const ratio = billedPrice.isZero() ? new Decimal(0) : new Decimal(creditPrice).div(billedPrice);
        return {
          net: part(net, returnedNet, units, ratio),
          tax: part(tax, returnedTax, units, ratio),
        };
      },
    };
  });
}

async function loadBill(tx: Transaction, id: string) {
  const [bill] = await tx
    .select()
    .from(supplierBills)
    .where(
      and(
        eq(supplierBills.id, id),
        eq(supplierBills.status, 'posted'),
        isNull(supplierBills.reversesId),
      ),
    );
  return bill;
}

/** Works out what the supplier credits for each line, and refuses more than can go back. */
async function toLines(
  tx: Transaction,
  { supplierId, billId }: Pick<Return, 'supplierId' | 'billId'>,
  lines: Fields['lines'],
  decimals: number,
) {
  const bill = billId ? await loadBill(tx, billId) : undefined;
  if (billId && bill?.supplierId !== supplierId) {
    throw new AppError('business_rule', 'The bill is not from this supplier, or was reversed', {
      code: 'invalid_reference',
    });
  }
  const ids = lines.map(({ receiptLineId }) => receiptLineId);
  const found = bill
    ? await loadBilled(tx, bill.id, decimals)
    : await loadUnbilled(tx, ids, supplierId, decimals);
  const byId = new Map(found.map((goods) => [goods.id, goods]));
  return {
    bill,
    lines: lines.map(({ receiptLineId, qty, creditPrice }) => {
      const goods = byId.get(receiptLineId);
      if (!goods) {
        throw new AppError(
          'business_rule',
          bill ? 'Some goods are not on this bill' : 'Some goods were not received from this supplier',
          { code: 'invalid_reference' },
        );
      }
      if (new Decimal(goods.openQty).lt(qty)) {
        throw new AppError(
          'business_rule',
          `Only ${new Decimal(goods.openQty).toFixed()} of ${goods.name} can go back ${
            bill ? `on ${bill.number ?? ''}` : 'as not billed yet. Return billed goods from their bill'
          }`,
          { code: 'over_returned', details: { receiptLineId, open: goods.openQty } },
        );
      }
      const price = bill ? (creditPrice ?? goods.price) : goods.price;
      if (new Decimal(price).gt(goods.price)) {
        throw new AppError(
          'business_rule',
          `The credit for ${goods.name} is more than its price of ${new Decimal(goods.price).toFixed()}`,
          { code: 'over_credited' },
        );
      }
      const { net, tax } = goods.credit(qty, price);
      const { itemId, warehouseId } = goods;
      return { receiptLineId, itemId, warehouseId, qty, creditPrice: price, net, tax };
    }),
  };
}

const PURCHASE_RETURN: PayableKind<Return, Fields, Line> = {
  entity: 'purchase_returns',
  path: 'purchase-returns',
  typeOf: () => 'purchase_return',
  label: 'purchase return',
  prefix: 'RTS',
  access: 'manage_operations',
  table: purchaseReturns,
  createSchema: createPurchaseReturnSchema,
  updateSchema: updatePurchaseReturnSchema,
  schema: purchaseReturnSchema,

  prepare: async (tx, auth, { lines: input, ...fields }) => {
    for (const { creditPrice } of input) if (creditPrice) assertUnambiguous(creditPrice);
    const { decimals } = await loadTenantSettings(tx, auth.tenantId);
    const { lines } = await toLines(tx, fields, input, decimals);
    return {
      columns: { ...fields, total: sum(lines.flatMap(({ net, tax }) => [net, tax])).toFixed(4) },
      lines: lines.map(({ receiptLineId, itemId, qty, creditPrice, net, tax }) => ({
        receiptLineId,
        itemId,
        qty,
        creditPrice,
        netAmount: net.toFixed(4),
        taxAmount: tax.toFixed(4),
      })),
    };
  },
  saveLines: async (tx, auth, parentId, lines) => {
    await tx.delete(purchaseReturnLines).where(eq(purchaseReturnLines.parentId, parentId));
    const owned = { tenantId: auth.tenantId, createdBy: auth.userId, parentId };
    await tx
      .insert(purchaseReturnLines)
      .values(lines.map((line, index) => ({ ...line, ...owned, lineNo: index + 1 })));
  },
  withDetails: async (tx, returns) => {
    const names = await supplierNames(tx, returns.map(({ supplierId }) => supplierId));
    const bills = await tx
      .select({ id: supplierBills.id, number: supplierBills.number })
      .from(supplierBills)
      .where(inArray(supplierBills.id, returns.flatMap(({ billId }) => billId ?? [])));
    const numbers = new Map(bills.map(({ id, number }) => [id, number]));
    const lines = await tx
      .select({
        parentId: purchaseReturnLines.parentId,
        receiptLineId: purchaseReturnLines.receiptLineId,
        receiptNumber: goodsReceipts.number,
        itemId: purchaseReturnLines.itemId,
        sku: items.sku,
        name: items.name,
        qty: purchaseReturnLines.qty,
        creditPrice: purchaseReturnLines.creditPrice,
        netAmount: purchaseReturnLines.netAmount,
        taxAmount: purchaseReturnLines.taxAmount,
      })
      .from(purchaseReturnLines)
      .innerJoin(items, eq(items.id, purchaseReturnLines.itemId))
      .innerJoin(receiptLines, eq(receiptLines.id, purchaseReturnLines.receiptLineId))
      .innerJoin(goodsReceipts, eq(goodsReceipts.id, receiptLines.parentId))
      .where(inArray(purchaseReturnLines.parentId, returns.map(({ id }) => id)))
      .orderBy(asc(purchaseReturnLines.lineNo));
    const byReturn = Map.groupBy(lines, ({ parentId }) => parentId);
    return returns.map((row) => ({
      ...row,
      supplierName: names.get(row.supplierId) ?? '',
      billNumber: (row.billId && numbers.get(row.billId)) ?? null,
      lines: byReturn.get(row.id) ?? [],
    }));
  },

  /**
   * Goods leave at their average cost. What the supplier credits first lowers the bill, and what
   * is more than its open amount becomes supplier credit.
   */
  post: async (tx, auth, row, issueNumber) => {
    const { id, supplierId, billId, note } = row;
    await lockSupplier(tx, supplierId);
    const saved = await tx
      .select()
      .from(purchaseReturnLines)
      .where(eq(purchaseReturnLines.parentId, id))
      .orderBy(asc(purchaseReturnLines.lineNo));
    await lockReceipts(tx, saved.map(({ receiptLineId }) => receiptLineId));
    const { decimals, today: date } = await loadTenantSettings(tx, auth.tenantId);
    const { bill, lines } = await toLines(tx, row, saved, decimals);
    const lineIds = new Map(saved.map((line) => [line.receiptLineId, line.id]));
    // Other returns or bills since the draft can change how the amounts are rounded.
    for (const { receiptLineId, net, tax } of lines) {
      await tx
        .update(purchaseReturnLines)
        .set({ netAmount: net.toFixed(4), taxAmount: tax.toFixed(4) })
        .where(eq(purchaseReturnLines.id, lineIds.get(receiptLineId) ?? ''));
    }

    const values = await moveStock(
      tx,
      auth,
      'purchase_return',
      lines.map(({ receiptLineId, itemId, warehouseId, qty }) => ({
        sourceLineId: lineIds.get(receiptLineId) ?? '',
        itemId,
        warehouseId,
        quantity: new Decimal(qty).negated(),
      })),
    );
    const net = sum(lines.map((line) => line.net));
    const tax = sum(lines.map((line) => line.tax));
    const total = net.plus(tax);
    const open = bill
      ? (await loadBills(tx, supplierId)).find((other) => other.id === bill.id)?.openAmount
      : undefined;
    const number = await issueNumber(date);
    await post(
      tx,
      auth,
      'purchase_return',
      {
        billed: billId !== null,
        // Tax that could not be claimed back went into the cost, so it comes out the same way.
        ...(bill?.taxCreditable ? { credit: net, tax } : { credit: total, tax: '0' }),
        cost: sum(values).negated(),
      },
      { id, date, memo: memo(number, note), supplierId },
    );
    return {
      number,
      docDate: date,
      total: total.toFixed(4),
      appliedAmount: Decimal.min(total, open ?? 0).toFixed(4),
    };
  },
  undo: async (tx, auth, { id, supplierId, billId, total, appliedAmount }) => {
    // The credit may have paid another bill since.
    if (billId) await assertCredit(tx, supplierId, new Decimal(total).minus(appliedAmount));
    const lines = await tx
      .select({ id: purchaseReturnLines.id })
      .from(purchaseReturnLines)
      .where(eq(purchaseReturnLines.parentId, id));
    return reverseStock(tx, auth, 'purchase_return', lines.map((line) => line.id));
  },
};

export function registerPurchaseReturns(root: FastifyInstance, db: Database): void {
  registerPayable(root, db, PURCHASE_RETURN);

  // The goods of a bill that can still go back.
  root.withTypeProvider<ZodTypeProvider>().get(
    `${API_PREFIX}/purchase-returns/returnable`,
    {
      config: { access: 'view_operations' },
      schema: { querystring: returnableQuerySchema, response: { 200: returnableSchema } },
    },
    async (request) => {
      const { tenantId } = requireAuth(request);
      return withTenant(db, tenantId, async (tx) => {
        const bill = await loadBill(tx, request.query.billId);
        if (!bill) throw new AppError('not_found', 'This bill is not posted, or was reversed');
        const { decimals } = await loadTenantSettings(tx, tenantId);
        const goods = await loadBilled(tx, bill.id, decimals);
        return {
          supplierId: bill.supplierId,
          supplierName: (await supplierNames(tx, [bill.supplierId])).get(bill.supplierId) ?? '',
          billNumber: bill.number ?? '',
          items: goods
            .filter(({ openQty }) => new Decimal(openQty).gt(0))
            .map(({ id, ...line }) => ({ ...line, receiptLineId: id })),
        };
      });
    },
  );
}
