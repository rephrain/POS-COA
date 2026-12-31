import { items, units, warehouses, withTenant, type Database } from '@pos/db';
import { stockBalances, stockMovements } from '@pos/db/stock';
import {
  API_PREFIX,
  datedQuerySchema,
  Decimal,
  listResponseSchema,
  pageQuerySchema,
  stockMovementSchema,
  stockSchema,
} from '@pos/shared';
import { and, asc, desc, eq, gt, gte, inArray, lt, lte, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { idParams, requireAuth } from '../../access.ts';
import { AppError } from '../../errors.ts';
import { toPage } from '../../list.ts';
import { registerStockDocuments } from './documents.ts';

export function registerInventory(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();
  registerStockDocuments(root, db);

  // Not for cashiers, because it shows what items cost.
  app.get(
    `${API_PREFIX}/stock`,
    {
      config: { access: 'view_operations' },
      schema: { querystring: pageQuerySchema, response: { 200: listResponseSchema(stockSchema) } },
    },
    async (request) => {
      const { cursor, limit, q } = request.query;
      const sku = sql`lower(${items.sku})`;
      const text = sql`lower(concat_ws(' ', ${items.sku}, ${items.barcode}, ${items.name}))`;
      return withTenant(db, requireAuth(request).tenantId, async (tx) => {
        const rows = await tx
          .select({
            itemId: items.id,
            sku: items.sku,
            name: items.name,
            unit: units.name,
            active: items.active,
          })
          .from(items)
          .leftJoin(units, eq(units.id, items.unitId))
          .where(
            and(
              eq(items.kind, 'stock'),
              cursor ? gt(sku, sql`lower(${cursor})`) : undefined,
              q ? sql`position(lower(${q}) in ${text}) > 0` : undefined,
            ),
          )
          .orderBy(asc(sku))
          .limit(limit + 1);
        const page = toPage(rows, limit, (item) => item.sku);
        const balances = await tx
          .select({
            itemId: stockBalances.itemId,
            id: warehouses.id,
            name: warehouses.name,
            quantity: stockBalances.quantity,
            value: stockBalances.totalValue,
          })
          .from(stockBalances)
          .innerJoin(warehouses, eq(warehouses.id, stockBalances.warehouseId))
          .where(
            and(
              inArray(stockBalances.itemId, page.items.map(({ itemId }) => itemId)),
              gt(stockBalances.quantity, '0'),
            ),
          )
          .orderBy(sql`lower(${warehouses.name})`);
        const byItem = Map.groupBy(balances, ({ itemId }) => itemId);
        return {
          ...page,
          items: page.items.map((item) => {
            const held = byItem.get(item.itemId) ?? [];
            const quantity = Decimal.sum(0, ...held.map((row) => row.quantity));
            const value = Decimal.sum(0, ...held.map((row) => row.value));
            return {
              ...item,
              quantity: quantity.toFixed(4),
              value: value.toFixed(4),
              averageCost: quantity.isZero() ? null : value.div(quantity).toFixed(4),
              warehouses: held,
            };
          }),
        };
      });
    },
  );

  app.get(
    `${API_PREFIX}/stock/:id/movements`,
    {
      config: { access: 'view_operations' },
      schema: {
        params: idParams,
        querystring: datedQuerySchema.omit({ q: true }),
        response: { 200: listResponseSchema(stockMovementSchema) },
      },
    },
    async (request) => {
      const { id } = request.params;
      const { cursor, limit, from, to } = request.query;
      return withTenant(db, requireAuth(request).tenantId, async (tx) => {
        const [item] = await tx
          .select({ id: items.id })
          .from(items)
          .where(and(eq(items.id, id), eq(items.kind, 'stock')));
        if (!item) throw new AppError('not_found', 'Stock item not found');

        // IDs are given while the balance is locked, so they follow the order of the movements.
        const running = sql`OVER (PARTITION BY ${stockMovements.warehouseId} ORDER BY ${stockMovements.id})`;
        // The balances are worked out before the filters, which would leave movements out.
        const card = tx.$with('card').as(
          tx
            .select({
              id: stockMovements.id,
              date: stockMovements.movementDate,
              warehouse: warehouses.name,
              sourceType: stockMovements.sourceType,
              quantity: stockMovements.qty,
              value: stockMovements.value,
              balanceQuantity: sql<string>`sum(${stockMovements.qty}) ${running}`.as('balance_quantity'),
              balanceValue: sql<string>`sum(${stockMovements.value}) ${running}`.as('balance_value'),
            })
            .from(stockMovements)
            .innerJoin(warehouses, eq(warehouses.id, stockMovements.warehouseId))
            .where(eq(stockMovements.itemId, id)),
        );
        const rows = await tx
          .with(card)
          .select()
          .from(card)
          .where(
            and(
              cursor ? lt(card.id, cursor) : undefined,
              from ? gte(card.date, from) : undefined,
              to ? lte(card.date, to) : undefined,
            ),
          )
          .orderBy(desc(card.id))
          .limit(limit + 1);
        return toPage(rows, limit, (movement) => movement.id);
      });
    },
  );
}
