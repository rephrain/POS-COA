import {
  goodsReceipts,
  items,
  poLines,
  purchaseOrders,
  receiptLines,
  suppliers,
  type Database,
  type Transaction,
} from '@pos/db';
import {
  createGoodsReceiptSchema,
  Decimal,
  goodsReceiptSchema,
  roundMoney,
  updateGoodsReceiptSchema,
  type GoodsReceipt,
} from '@pos/shared';
import { asc, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';
import { assertUnambiguous } from '../../amounts.ts';
import { AppError } from '../../errors.ts';
import { post } from '../accounting/posting/engine.ts';
import { assertUsable } from '../catalog/references.ts';
import { registerStockDocument, type StockDocumentKind } from '../inventory/documents.ts';
import { assertUntouched } from './bills.ts';
import { loadOrderLines, lockOrder, updateReceived } from './orders.ts';

type Order = typeof purchaseOrders.$inferSelect;

/** Refuses goods that were not ordered, and more than is still to come. */
async function assertReceivable(
  tx: Transaction,
  order: Order,
  supplierId: string,
  lines: { itemId: string; qty: string }[],
): Promise<void> {
  if (order.status !== 'approved' && order.status !== 'partial') {
    throw new AppError('business_rule', 'Nothing can be received on this order', {
      code: 'order_not_open',
    });
  }
  if (order.supplierId !== supplierId) {
    throw new AppError('business_rule', 'The order is from another supplier', {
      code: 'invalid_reference',
    });
  }
  const ordered = new Map(
    (await loadOrderLines(tx, [order.id])).map((line) => [line.itemId, line]),
  );
  for (const { itemId, qty } of lines) {
    const line = ordered.get(itemId);
    if (!line) {
      throw new AppError(
        'business_rule',
        'An item is not on this order. Receive it separately, without an order',
        { code: 'not_ordered', details: { itemId } },
      );
    }
    const open = Decimal.max(0, new Decimal(line.qty).minus(line.receivedQty));
    if (open.lt(qty)) {
      throw new AppError(
        'business_rule',
        `Only ${open.toFixed()} of ${line.name} can still be received on this order`,
        { code: 'over_received', details: { itemId, open: open.toFixed(4) } },
      );
    }
  }
}

const GOODS_RECEIPT: StockDocumentKind<
  typeof goodsReceipts.$inferSelect,
  z.infer<typeof createGoodsReceiptSchema>,
  GoodsReceipt['lines'][number] & { parentId: string }
> = {
  entity: 'goods_receipts',
  path: 'goods-receipts',
  type: 'goods_receipt',
  label: 'goods receipt',
  prefix: 'GR',
  table: goodsReceipts,
  createSchema: createGoodsReceiptSchema,
  updateSchema: updateGoodsReceiptSchema,
  schema: goodsReceiptSchema,
  columnsOf: ({ poId, supplierId, warehouseId }) => ({ poId, supplierId, warehouseId }),
  warehousesOf: ({ warehouseId }) => [warehouseId],

  check: async (tx, { poId, supplierId, lines }) => {
    for (const { cost } of lines) assertUnambiguous(cost);
    if (!poId) {
      await assertUsable(tx, suppliers, supplierId, 'supplier');
      return;
    }
    const [order] = await tx.select().from(purchaseOrders).where(eq(purchaseOrders.id, poId));
    if (!order) throw new AppError('not_found', 'Purchase order not found');
    await assertReceivable(tx, order, supplierId, lines);
  },
  before: async (tx, { id, poId, supplierId }, action, lines) => {
    if (action === 'reverse') await assertUntouched(tx, id);
    if (!poId) return;
    const order = await lockOrder(tx, poId);
    // Another receipt may have been posted since the draft was saved.
    if (action === 'post') await assertReceivable(tx, order, supplierId, lines);
  },
  after: async (tx, auth, { poId }) => {
    if (poId) await updateReceived(tx, auth, poId);
  },

  saveLines: async (tx, auth, parentId, { poId, lines }) => {
    await tx.delete(receiptLines).where(eq(receiptLines.parentId, parentId));
    const ordered = poId
      ? await tx
          .select({ id: poLines.id, itemId: poLines.itemId })
          .from(poLines)
          .where(eq(poLines.parentId, poId))
      : [];
    const poLineIds = new Map(ordered.map(({ id, itemId }) => [itemId, id]));
    await tx.insert(receiptLines).values(
      lines.map((line, index) => ({
        ...line,
        tenantId: auth.tenantId,
        createdBy: auth.userId,
        parentId,
        lineNo: index + 1,
        poLineId: poLineIds.get(line.itemId) ?? null,
      })),
    );
  },
  loadLines: (tx, ids) =>
    tx
      .select({
        id: receiptLines.id,
        parentId: receiptLines.parentId,
        itemId: receiptLines.itemId,
        sku: items.sku,
        name: items.name,
        qty: receiptLines.qty,
        cost: receiptLines.cost,
      })
      .from(receiptLines)
      .innerJoin(items, eq(items.id, receiptLines.itemId))
      .where(inArray(receiptLines.parentId, ids))
      .orderBy(asc(receiptLines.lineNo)),
  extras: async (tx, ids) => {
    const rows = await tx
      .select({
        id: goodsReceipts.id,
        supplierName: suppliers.name,
        poNumber: purchaseOrders.number,
      })
      .from(goodsReceipts)
      .innerJoin(suppliers, eq(suppliers.id, goodsReceipts.supplierId))
      .leftJoin(purchaseOrders, eq(purchaseOrders.id, goodsReceipts.poId))
      .where(inArray(goodsReceipts.id, ids));
    return new Map(rows.map(({ id, ...extras }) => [id, extras]));
  },

  movements: ({ warehouseId }, lines, decimals) =>
    lines.map(({ id, itemId, qty, cost }) => ({
      sourceLineId: id,
      itemId,
      warehouseId,
      quantity: qty,
      value: roundMoney(new Decimal(qty).times(cost), decimals),
    })),
  postJournal: async (tx, auth, id, values, memo, date) => {
    await post(tx, auth, 'goods_receipt', { cost: Decimal.sum(0, ...values) }, { id, date, memo });
  },
};

export function registerGoodsReceipts(root: FastifyInstance, db: Database): void {
  registerStockDocument(root, db, GOODS_RECEIPT);
}
