import { items, warehouses, type Transaction } from '@pos/db';
import { stockBalances, stockMovements } from '@pos/db/stock';
import { Decimal, roundMoney, type Amount } from '@pos/shared';
import { and, desc, eq, gt, inArray, ne, notInArray, sql } from 'drizzle-orm';
import type { Auth } from '../../app.ts';
import { AppError, onDuplicate } from '../../errors.ts';
import { assertUsable } from '../catalog/references.ts';
import { loadTenantSettings } from '../tenancy/settings.ts';

export interface StockLine {
  /** The document line that causes the movement. */
  sourceLineId: string;
  /** If it differs from that of the call, for a line that moves stock twice in one warehouse. */
  sourceType?: string;
  itemId: string;
  warehouseId: string;
  /** Positive for stock coming in, negative for stock going out, and zero to change only the value. */
  quantity: Amount;
  /**
   * The value coming in, or going out as a negative amount, rounded to the company's decimals.
   * Leave it out for stock going out at the current average cost.
   */
  value?: Amount;
  /**
   * How to value stock coming in without a value of its own:
   * - `found`: at the current average cost, or the last known one if none is left
   * - `transferred`: at what the line before it took out of another warehouse
   */
  costing?: 'found' | 'transferred';
  /**
   * For a price difference, with quantity 0: how much was received at the old price. Only the
   * share of the value that belongs to units still on hand is taken. The caller posts the rest.
   */
  receivedQuantity?: Amount;
}

interface Balance {
  id: string;
  quantity: Decimal;
  value: Decimal;
}

const keyOf = ({ itemId, warehouseId }: { itemId: string; warehouseId: string }) =>
  `${itemId} ${warehouseId}`;

/**
 * Moves stock, dated today, in the transaction that saves the document and its journal entry.
 * Returns the value of each line, negative for stock going out, to post in that entry. A line
 * that changes nothing leaves no movement.
 *
 * Call it once per transaction with every line. It locks the balances in a fixed order, and a
 * second call could lock them in another order than someone else and end in a deadlock.
 *
 * Opening stock is dated at go-live, so it is refused once the item has moved in any other way.
 */
export async function moveStock(
  tx: Transaction,
  auth: Auth,
  sourceType: string,
  lines: StockLine[],
  { openingDate }: { openingDate?: string | undefined } = {},
): Promise<Decimal[]> {
  if (lines.length === 0) return [];
  const { decimals, today } = await loadTenantSettings(tx, auth.tenantId);
  // A price difference may concern a warehouse that was emptied and closed since.
  const moving = lines.filter(({ receivedQuantity }) => receivedQuantity === undefined);
  for (const id of [...new Set(moving.map(({ warehouseId }) => warehouseId))].sort()) {
    await assertUsable(tx, warehouses, id, 'warehouse');
  }
  const names = await stockItemNames(tx, lines);
  const balances = await lockBalances(tx, auth, lines);
  if (openingDate) await assertOnlyOpening(tx, lines, balances, names);

  const values: Decimal[] = [];
  for (const [index, line] of lines.entries()) {
    const balance = balances.get(keyOf(line));
    if (!balance) throw new Error('The stock balance was not locked');
    const quantity = new Decimal(line.quantity);
    if (quantity.decimalPlaces() > 4) throw new Error('Stock quantities have up to 4 decimals');
    const name = names.get(line.itemId) ?? '';
    let value: Decimal;
    if (line.costing === 'transferred') {
      value = transferredValue(line, lines[index - 1], values[index - 1]);
    } else if (line.costing === 'found') {
      if (quantity.lte(0)) throw new Error('Only stock coming in can be found');
      const cost = balance.quantity.isZero()
        ? await lastCost(tx, line.itemId, name)
        : balance.value.div(balance.quantity);
      value = roundMoney(cost.times(quantity), decimals);
    } else if (line.receivedQuantity !== undefined) {
      if (!quantity.isZero()) throw new Error('A price difference moves no stock');
      value = shareOnHand(line.value ?? '0', line.receivedQuantity, balance, decimals);
    } else {
      value = valueOf(line.value, quantity, balance, decimals);
    }
    const left = { quantity: balance.quantity.plus(quantity), value: balance.value.plus(value) };
    if (left.quantity.isNegative()) {
      throw new AppError(
        'business_rule',
        `Not enough stock of ${name}: ${balance.quantity.toFixed()} left`,
        {
          code: 'insufficient_stock',
          details: {
            itemId: line.itemId,
            warehouseId: line.warehouseId,
            available: balance.quantity.toFixed(4),
          },
        },
      );
    }
    // Only a given value can do this, such as undoing a receipt that was partly sold since.
    if (left.value.isNegative() || (left.quantity.isZero() && !left.value.isZero())) {
      throw new AppError(
        'business_rule',
        `The stock of ${name} changed too much since to take out this value`,
        { code: 'stock_value' },
      );
    }
    Object.assign(balance, left);
    values.push(value);
  }

  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  const movements = lines.flatMap(({ sourceLineId, itemId, warehouseId, ...line }, index) => {
    const quantity = new Decimal(line.quantity);
    const value = values[index] ?? new Decimal(0);
    if (line.receivedQuantity !== undefined && value.isZero()) return [];
    return {
      ...owned,
      movementDate: openingDate ?? today,
      itemId,
      warehouseId,
      qty: quantity.toFixed(4),
      value: value.toFixed(4),
      sourceType: line.sourceType ?? sourceType,
      sourceLineId,
    };
  });
  if (movements.length === 0) return values;
  await onDuplicate(
    'The stock of this document was already moved',
    tx.insert(stockMovements).values(movements),
  );
  for (const { id, quantity, value } of balances.values()) {
    await tx
      .update(stockBalances)
      .set({ quantity: quantity.toFixed(4), totalValue: value.toFixed(4) })
      .where(eq(stockBalances.id, id));
  }
  return values;
}

/**
 * The part of a price difference that belongs to units still on hand. A lower price never takes
 * out more than the stock is worth, which cheaper units in the average could otherwise cause.
 */
function shareOnHand(
  difference: Amount,
  received: Amount,
  { quantity, value }: Balance,
  decimals: number,
): Decimal {
  const onHand = Decimal.min(quantity, received);
  const share = roundMoney(new Decimal(difference).times(onHand).div(received), decimals);
  return Decimal.max(share, value.negated());
}

/** Checks one line, and works out its value at the average cost if none is given. */
function valueOf(
  given: Amount | undefined,
  quantity: Decimal,
  balance: Balance,
  decimals: number,
): Decimal {
  // These are mistakes of the calling code. The user's input was checked before.
  if (given !== undefined) {
    const value = new Decimal(given);
    if (value.decimalPlaces() > decimals) {
      throw new Error(`Stock values must be rounded to ${decimals} decimals`);
    }
    if (quantity.times(value).lt(0)) {
      throw new Error('Quantity and value must go the same way');
    }
    return value;
  }
  if (quantity.gte(0)) {
    throw new Error('Only stock going out is valued at the average cost');
  }
  const out = quantity.negated();
  // The last units take all that is left, so no rounding difference stays behind. Taking too many
  // is refused by the caller.
  if (out.gte(balance.quantity)) return balance.value.negated();
  return roundMoney(balance.value.times(out).div(balance.quantity), decimals).negated();
}

function transferredValue(line: StockLine, out?: StockLine, value?: Decimal): Decimal {
  const matches = out?.itemId === line.itemId && new Decimal(out.quantity).plus(line.quantity).isZero();
  if (!matches || !value || value.gt(0)) {
    throw new Error('Transferred stock must follow the line that takes it out');
  }
  return value.negated();
}

/** The unit cost of the last movement of an item that has no stock to take an average of. */
async function lastCost(tx: Transaction, itemId: string, name: string): Promise<Decimal> {
  const [last] = await tx
    .select({ qty: stockMovements.qty, value: stockMovements.value })
    .from(stockMovements)
    .where(and(eq(stockMovements.itemId, itemId), ne(stockMovements.qty, '0')))
    .orderBy(desc(stockMovements.id))
    .limit(1);
  if (!last) {
    throw new AppError(
      'business_rule',
      `${name} has no cost yet, because it was never received. Receive it first`,
      { code: 'no_cost' },
    );
  }
  return new Decimal(last.value).div(last.qty);
}

/**
 * Undoes every movement of the given document lines, at the value each had. Its source type gets
 * the suffix `_reversal`, as in the journal. Call it once per transaction, like `moveStock`.
 * Returns whether there was anything to undo.
 */
export async function reverseStock(
  tx: Transaction,
  auth: Auth,
  sourceTypes: string | string[],
  sourceLineIds: string[],
  options: { openingDate?: string | undefined } = {},
): Promise<boolean> {
  const movements = await tx
    .select()
    .from(stockMovements)
    .where(
      and(
        inArray(stockMovements.sourceType, [sourceTypes].flat()),
        inArray(stockMovements.sourceLineId, sourceLineIds),
      ),
    )
    .orderBy(desc(stockMovements.id));
  await moveStock(
    tx,
    auth,
    'reversal',
    movements.map(({ sourceType, sourceLineId, itemId, warehouseId, qty, value }) => ({
      sourceType: `${sourceType}_reversal`,
      sourceLineId,
      itemId,
      warehouseId,
      quantity: new Decimal(qty).negated(),
      value: new Decimal(value).negated(),
    })),
    options,
  );
  return movements.length > 0;
}

/** The value that each document line moved, negative for stock that went out. */
export async function movedValues(
  tx: Transaction,
  sourceType: string,
  sourceLineIds: string[],
): Promise<Map<string, Decimal>> {
  const rows = await tx
    .select({ id: stockMovements.sourceLineId, value: stockMovements.value })
    .from(stockMovements)
    .where(
      and(
        eq(stockMovements.sourceType, sourceType),
        inArray(stockMovements.sourceLineId, sourceLineIds),
      ),
    );
  return new Map(rows.map(({ id, value }) => [id, new Decimal(value)]));
}

/** How much a warehouse has of each item. Items without stock are left out. */
export async function stockOf(
  tx: Transaction,
  warehouseId: string,
  itemIds: string[],
): Promise<Map<string, string>> {
  const rows = await tx
    .select({ itemId: stockBalances.itemId, quantity: stockBalances.quantity })
    .from(stockBalances)
    .where(and(eq(stockBalances.warehouseId, warehouseId), inArray(stockBalances.itemId, itemIds)));
  return new Map(rows.map(({ itemId, quantity }) => [itemId, quantity]));
}

/** How many balances differ from the movements that made them. */
export async function differingBalances(tx: Transaction): Promise<number> {
  const { rows } = await tx.execute<{ count: number }>(sql`
    SELECT count(*)::int AS count FROM stock_balances b
    FULL JOIN (SELECT item_id, warehouse_id, sum(qty) AS qty, sum(value) AS value
               FROM stock_movements GROUP BY item_id, warehouse_id) m USING (item_id, warehouse_id)
    WHERE coalesce(b.quantity, 0) <> coalesce(m.qty, 0) OR coalesce(b.total_value, 0) <> coalesce(m.value, 0)`);
  return rows[0]?.count ?? 0;
}

/** The names of the items, for messages. Throws unless all of them are kept in stock. */
export async function stockItemNames(
  tx: Transaction,
  lines: { itemId: string }[],
): Promise<Map<string, string>> {
  const ids = [...new Set(lines.map(({ itemId }) => itemId))];
  const found = await tx
    .select({ id: items.id, name: items.name, kind: items.kind })
    .from(items)
    .where(inArray(items.id, ids));
  const other = found.find(({ kind }) => kind !== 'stock');
  if (other || found.length < ids.length) {
    throw new AppError(
      'business_rule',
      other ? `${other.name} is not kept in stock` : 'The item does not exist',
      { code: 'not_stock' },
    );
  }
  return new Map(found.map(({ id, name }) => [id, name]));
}

async function assertOnlyOpening(
  tx: Transaction,
  lines: StockLine[],
  balances: Map<string, Balance>,
  names: Map<string, string>,
): Promise<void> {
  const refuse = (itemId: string, problem: string) => {
    throw new AppError('business_rule', `${names.get(itemId) ?? ''} ${problem}`, {
      code: 'already_moved',
      details: { itemId },
    });
  };
  const moved = await tx
    .selectDistinct({
      itemId: stockMovements.itemId,
      warehouseId: stockMovements.warehouseId,
    })
    .from(stockMovements)
    .where(
      and(
        inArray(stockMovements.itemId, lines.map(({ itemId }) => itemId)),
        notInArray(stockMovements.sourceType, ['opening_balance', 'opening_balance_reversal']),
      ),
    );
  const others = new Set(moved.map(keyOf));
  for (const line of lines) {
    if (others.has(keyOf(line))) {
      refuse(line.itemId, 'has moved here already. Correct it with a stock count');
    }
    const comesIn = new Decimal(line.quantity).gt(0);
    if (comesIn && !balances.get(keyOf(line))?.quantity.isZero()) {
      refuse(line.itemId, 'already has opening stock here');
    }
  }
}

/** Creates the balances that do not exist yet, then locks all of them, always in the same order. */
async function lockBalances(
  tx: Transaction,
  auth: Auth,
  lines: StockLine[],
): Promise<Map<string, Balance>> {
  const wanted = new Map(
    lines.map(({ itemId, warehouseId }) => [keyOf({ itemId, warehouseId }), { itemId, warehouseId }]),
  );
  const keys = [...wanted.keys()].sort().flatMap((key) => wanted.get(key) ?? []);
  await tx
    .insert(stockBalances)
    .values(keys.map((key) => ({ ...key, tenantId: auth.tenantId, createdBy: auth.userId })))
    .onConflictDoNothing();
  const pairs = keys.map(({ itemId, warehouseId }) => sql`(${itemId}::uuid, ${warehouseId}::uuid)`);
  const rows = await tx
    .select()
    .from(stockBalances)
    .where(
      sql`(${stockBalances.itemId}, ${stockBalances.warehouseId}) IN (${sql.join(pairs, sql`, `)})`,
    )
    .orderBy(stockBalances.itemId, stockBalances.warehouseId)
    .for('update');
  return new Map(
    rows.map((row) => [
      keyOf(row),
      { id: row.id, quantity: new Decimal(row.quantity), value: new Decimal(row.totalValue) },
    ]),
  );
}

/** Lock the warehouse first, so no stock can come in meanwhile. */
export async function assertNoStock(tx: Transaction, warehouseId: string): Promise<void> {
  const [left] = await tx
    .select({ id: stockBalances.id })
    .from(stockBalances)
    .where(and(eq(stockBalances.warehouseId, warehouseId), gt(stockBalances.quantity, '0')))
    .limit(1);
  if (left) {
    throw new AppError('business_rule', 'This warehouse still has stock', {
      code: 'warehouse_in_use',
    });
  }
}
