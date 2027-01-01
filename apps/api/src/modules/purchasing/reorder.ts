import type { Transaction } from '@pos/db';
import { Decimal, MAX_ROWS } from '@pos/shared';
import { sql } from 'drizzle-orm';
import type { Auth } from '../../app.ts';
import type { Problem } from '../reporting/alerts.ts';
import { createDraft } from './orders.ts';

interface LowItem extends Record<string, unknown> {
  id: string;
  name: string;
  point: string;
  qty: string | null;
  supplierId: string | null;
  supplierActive: boolean | null;
  /** On hand in all warehouses, and ordered but not received. */
  available: string;
  /** What it cost last, from the same supplier if possible. */
  price: string | null;
}

/** Stock items at or below their reorder point, also counting what is on order. */
async function findLow(tx: Transaction): Promise<LowItem[]> {
  const { rows } = await tx.execute<LowItem>(sql`
    WITH on_hand AS (
      SELECT item_id, sum(quantity) AS qty FROM stock_balances GROUP BY item_id
    ), received AS (
      SELECT l.po_line_id, sum(l.qty) AS qty
      FROM receipt_lines l JOIN goods_receipts r ON r.id = l.parent_id
      WHERE r.status = 'posted' AND l.po_line_id IS NOT NULL GROUP BY l.po_line_id
    ), on_order AS (
      SELECT l.item_id, sum(greatest(l.qty - coalesce(received.qty, 0), 0)) AS qty
      FROM po_lines l JOIN purchase_orders o ON o.id = l.parent_id
      LEFT JOIN received ON received.po_line_id = l.id
      WHERE o.status IN ('draft', 'approved', 'partial') GROUP BY l.item_id
    ), low AS (
      SELECT i.*, coalesce(on_hand.qty, 0) + coalesce(on_order.qty, 0) AS available
      FROM items i LEFT JOIN on_hand ON on_hand.item_id = i.id LEFT JOIN on_order ON on_order.item_id = i.id
      WHERE i.active AND i.kind = 'stock'
        AND coalesce(on_hand.qty, 0) + coalesce(on_order.qty, 0) <= i.reorder_point
    )
    SELECT low.id, low.name, low.reorder_point::text AS point, low.reorder_qty::text AS qty,
      low.preferred_supplier_id AS "supplierId", s.active AS "supplierActive", low.available::text AS available,
      coalesce(
        (SELECT l.cost FROM receipt_lines l JOIN goods_receipts r ON r.id = l.parent_id
         WHERE l.item_id = low.id AND r.status = 'posted'
         ORDER BY (r.supplier_id = low.preferred_supplier_id) DESC, r.posted_at DESC LIMIT 1),
        -- Bought and paid at once, so without a goods receipt.
        (SELECT round(l.net_amount / l.qty, 4) FROM bill_lines l JOIN supplier_bills b ON b.id = l.parent_id
         WHERE l.item_id = low.id AND b.status = 'posted'
         ORDER BY (b.supplier_id = low.preferred_supplier_id) DESC, b.posted_at DESC LIMIT 1)
      )::text AS price
    FROM low LEFT JOIN suppliers s ON s.id = low.preferred_supplier_id
    ORDER BY low.name, low.id`);
  return rows;
}

/** Whole lots of the reorder quantity, until there is more than the reorder point again. */
const lots = (point: string, available: string, qty: string) =>
  new Decimal(point).minus(available).div(qty).floor().plus(1).times(qty);

/**
 * Drafts one order per supplier for what is low. People check and approve it. Returns the items
 * that cannot be ordered like this.
 */
export async function reorder(tx: Transaction, auth: Auth): Promise<Problem[]> {
  const problems: Problem[] = [];
  const orders = new Map<string, { itemId: string; qty: string; price: string }[]>();
  for (const { id, name, point, qty, supplierId, supplierActive, available, price } of await findLow(tx)) {
    const missing = !qty ? 'has no reorder quantity' : !supplierId ? 'has no preferred supplier' : !supplierActive ? 'has an inactive supplier' : null;
    if (missing || !qty || !supplierId) {
      problems.push({
        subject: id,
        message: `${name} is low, with ${new Decimal(available).toFixed()} left or on order, but it ${missing ?? ''}. Change the item, or order it yourself.`,
      });
      continue;
    }
    const lines = orders.get(supplierId) ?? [];
    orders.set(supplierId, lines);
    lines.push({ itemId: id, qty: lots(point, available, qty).toFixed(4), price: price ?? '0' });
  }
  for (const [supplierId, lines] of orders) {
    for (let start = 0; start < lines.length; start += MAX_ROWS) {
      await createDraft(tx, auth, {
        supplierId,
        note: 'Made automatically, because stock is low. Check the quantities and prices',
        lines: lines.slice(start, start + MAX_ROWS),
      });
    }
  }
  return problems;
}
