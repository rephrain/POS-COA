import {
  goodsReceipts,
  items,
  poLines,
  purchaseOrders,
  receiptLines,
  suppliers,
  withTenant,
  type Database,
  type Transaction,
} from '@pos/db';
import {
  API_PREFIX,
  createPurchaseOrderSchema,
  datedQuerySchema,
  Decimal,
  idempotencyHeadersSchema,
  listResponseSchema,
  purchaseOrderSchema,
  updatePurchaseOrderSchema,
  versionSchema,
  type OrderStatus,
} from '@pos/shared';
import { and, asc, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { z } from 'zod';
import { idParams, requireAuth } from '../../access.ts';
import { assertUnambiguous } from '../../amounts.ts';
import type { Auth } from '../../app.ts';
import { writeAudit } from '../../audit.ts';
import { AppError, assertVersion } from '../../errors.ts';
import { runOnce } from '../../idempotency.ts';
import { toPage } from '../../list.ts';
import { nextNumber } from '../../numbering.ts';
import { assertUsable } from '../catalog/references.ts';
import { stockItemNames } from '../inventory/stock.ts';
import { loadTenantSettings } from '../tenancy/settings.ts';

type Order = typeof purchaseOrders.$inferSelect;
type Fields = z.infer<typeof createPurchaseOrderSchema>;

/** The lines of orders, with what posted receipts have brought in. */
export async function loadOrderLines(tx: Transaction, orderIds: string[]) {
  const received = tx.$with('received').as(
    tx
      .select({
        poLineId: receiptLines.poLineId,
        qty: sql<string>`sum(${receiptLines.qty})`.as('received_qty'),
      })
      .from(receiptLines)
      .innerJoin(goodsReceipts, eq(goodsReceipts.id, receiptLines.parentId))
      .where(and(inArray(goodsReceipts.poId, orderIds), eq(goodsReceipts.status, 'posted')))
      .groupBy(receiptLines.poLineId),
  );
  return tx
    .with(received)
    .select({
      id: poLines.id,
      parentId: poLines.parentId,
      itemId: poLines.itemId,
      sku: items.sku,
      name: items.name,
      qty: poLines.qty,
      price: poLines.price,
      receivedQty: sql<string>`coalesce(${received.qty}, 0)`,
    })
    .from(poLines)
    .innerJoin(items, eq(items.id, poLines.itemId))
    .leftJoin(received, eq(received.poLineId, poLines.id))
    .where(inArray(poLines.parentId, orderIds))
    .orderBy(asc(poLines.lineNo));
}

/** Holds the order, so its status and receipts cannot change meanwhile. */
export async function lockOrder(tx: Transaction, id: string): Promise<Order> {
  const [order] = await tx
    .select()
    .from(purchaseOrders)
    .where(eq(purchaseOrders.id, id))
    .for('no key update');
  if (!order) throw new AppError('not_found', 'Purchase order not found');
  return order;
}

async function setStatus(
  tx: Transaction,
  auth: Auth,
  order: Order,
  status: OrderStatus,
  approval: { number?: string; docDate?: string } = {},
): Promise<Order> {
  const [after] = await tx
    .update(purchaseOrders)
    .set({ ...approval, status, version: order.version + 1 })
    .where(eq(purchaseOrders.id, order.id))
    .returning();
  if (!after) throw new Error('The purchase order was not updated');
  await writeAudit(tx, auth, {
    action: 'update',
    entity: 'purchase_orders',
    entityId: order.id,
    before: { status: order.status },
    after: { status, ...approval },
  });
  return after;
}

/** Sets the status that follows from the posted receipts. Lock the order first. */
export async function updateReceived(tx: Transaction, auth: Auth, orderId: string): Promise<void> {
  const order = await lockOrder(tx, orderId);
  const lines = await loadOrderLines(tx, [orderId]);
  const complete = lines.every(({ qty, receivedQty }) => new Decimal(receivedQty).gte(qty));
  const some = lines.some(({ receivedQty }) => new Decimal(receivedQty).gt(0));
  const status = complete ? 'closed' : some ? 'partial' : 'approved';
  if (status !== order.status) await setStatus(tx, auth, order, status);
}

/** What a person can do with an order, and in which statuses. */
const ACTIONS = {
  approve: { from: ['draft'], problem: 'Only a draft can be approved' },
  cancel: {
    from: ['draft', 'approved'],
    problem: 'Only an order without receipts can be cancelled. Close it instead',
  },
  // For when the rest will not come.
  close: { from: ['partial'], problem: 'Only an order that was partly received can be closed' },
} as const satisfies Record<string, { from: OrderStatus[]; problem: string }>;

const NEXT = { approve: 'approved', cancel: 'cancelled', close: 'closed' } as const;

async function withDetails(tx: Transaction, orders: Order[]) {
  const lines = await loadOrderLines(tx, orders.map(({ id }) => id));
  const byOrder = Map.groupBy(lines, ({ parentId }) => parentId);
  const names = new Map(
    (
      await tx
        .select({ id: suppliers.id, name: suppliers.name })
        .from(suppliers)
        .where(inArray(suppliers.id, orders.map(({ supplierId }) => supplierId)))
    ).map(({ id, name }) => [id, name]),
  );
  return orders.map((order) => ({
    ...order,
    supplierName: names.get(order.supplierId) ?? '',
    lines: byOrder.get(order.id) ?? [],
  }));
}
async function one(tx: Transaction, order: Order) {
  const [found] = await withDetails(tx, [order]);
  if (!found) throw new Error('The purchase order was not loaded');
  return found;
}

async function assertValid(tx: Transaction, { supplierId, lines }: Fields): Promise<void> {
  await assertUsable(tx, suppliers, supplierId, 'supplier');
  for (const { price } of lines) assertUnambiguous(price);
  await stockItemNames(tx, lines);
  const [inactive] = await tx
    .select({ name: items.name })
    .from(items)
    .where(and(inArray(items.id, lines.map(({ itemId }) => itemId)), eq(items.active, false)))
    .limit(1);
  if (inactive) {
    throw new AppError('business_rule', `${inactive.name} is inactive`, { code: 'invalid_reference' });
  }
}

async function saveLines(tx: Transaction, auth: Auth, parentId: string, lines: Fields['lines']) {
  await tx.delete(poLines).where(eq(poLines.parentId, parentId));
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId, parentId };
  await tx
    .insert(poLines)
    .values(lines.map((line, index) => ({ ...owned, ...line, lineNo: index + 1 })));
}

export function registerPurchaseOrders(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();
  const path = `${API_PREFIX}/purchase-orders`;

  app.get(
    path,
    {
      config: { access: 'view_operations' },
      schema: {
        querystring: datedQuerySchema,
        response: { 200: listResponseSchema(purchaseOrderSchema) },
      },
    },
    async (request) => {
      const { cursor, limit, from, to, q } = request.query;
      const { docDate, id, number, note, supplierId } = purchaseOrders;
      return withTenant(db, requireAuth(request).tenantId, async (tx) => {
        const rows = await tx
          .select()
          .from(purchaseOrders)
          .where(
            and(
              cursor
                ? sql`(${docDate}, ${id}) < (SELECT c.doc_date, c.id FROM purchase_orders c WHERE c.id = ${cursor})`
                : undefined,
              from ? gte(docDate, from) : undefined,
              to ? lte(docDate, to) : undefined,
              q
                ? sql`position(lower(${q}) in lower(concat_ws(' ', ${number}, ${note},
                    (SELECT s.name FROM suppliers s WHERE s.id = ${supplierId})))) > 0`
                : undefined,
            ),
          )
          .orderBy(desc(docDate), desc(id))
          .limit(limit + 1);
        const page = toPage(rows, limit, (order) => order.id);
        return { ...page, items: await withDetails(tx, page.items) };
      });
    },
  );

  app.get(
    `${path}/:id`,
    {
      config: { access: 'view_operations' },
      schema: { params: idParams, response: { 200: purchaseOrderSchema } },
    },
    async (request) =>
      withTenant(db, requireAuth(request).tenantId, async (tx) => {
        const [order] = await tx
          .select()
          .from(purchaseOrders)
          .where(eq(purchaseOrders.id, request.params.id));
        if (!order) throw new AppError('not_found', 'Purchase order not found');
        return one(tx, order);
      }),
  );

  app.post(
    path,
    {
      config: { access: 'manage_operations' },
      schema: { body: createPurchaseOrderSchema, response: { 201: purchaseOrderSchema } },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const input = request.body;
      const created = await withTenant(db, auth.tenantId, async (tx) => {
        await assertValid(tx, input);
        const { supplierId, note, lines } = input;
        const { today } = await loadTenantSettings(tx, auth.tenantId);
        const [order] = await tx
          .insert(purchaseOrders)
          .values({
            supplierId,
            note,
            docDate: today,
            tenantId: auth.tenantId,
            createdBy: auth.userId,
          })
          .returning();
        if (!order) throw new Error('The purchase order was not created');
        await saveLines(tx, auth, order.id, lines);
        await writeAudit(tx, auth, {
          action: 'create',
          entity: 'purchase_orders',
          entityId: order.id,
          after: input,
        });
        return one(tx, order);
      });
      return reply.status(201).send(created);
    },
  );

  app.patch(
    `${path}/:id`,
    {
      config: { access: 'manage_operations' },
      schema: {
        params: idParams,
        body: updatePurchaseOrderSchema,
        response: { 200: purchaseOrderSchema },
      },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { version, ...input } = request.body;
      return withTenant(db, auth.tenantId, async (tx) => {
        const order = await lockOrder(tx, request.params.id);
        if (order.status !== 'draft') {
          throw new AppError('business_rule', 'This order is no longer a draft', {
            code: 'not_draft',
          });
        }
        assertVersion(order, version);
        await assertValid(tx, input);
        const before = await one(tx, order);
        const { supplierId, note, lines } = input;
        const [after] = await tx
          .update(purchaseOrders)
          .set({ supplierId, note, version: version + 1 })
          .where(eq(purchaseOrders.id, order.id))
          .returning();
        if (!after) throw new Error('The purchase order was not updated');
        await saveLines(tx, auth, order.id, lines);
        await writeAudit(tx, auth, {
          action: 'update',
          entity: 'purchase_orders',
          entityId: order.id,
          before: { supplierId: before.supplierId, note: before.note, lines: before.lines },
          after: input,
        });
        return one(tx, after);
      });
    },
  );

  for (const action of ['approve', 'cancel', 'close'] as const) {
    const { problem } = ACTIONS[action];
    const allowed: readonly OrderStatus[] = ACTIONS[action].from;
    app.post(
      `${path}/:id/${action}`,
      {
        config: { access: 'manage_operations' },
        schema: {
          params: idParams,
          headers: idempotencyHeadersSchema,
          body: versionSchema,
          response: { 200: purchaseOrderSchema },
        },
      },
      async (request) => {
        const auth = requireAuth(request);
        const { body } = await runOnce(db, request, async (tx) => {
          const order = await lockOrder(tx, request.params.id);
          if (!allowed.includes(order.status)) {
            throw new AppError('business_rule', problem, { code: 'wrong_status' });
          }
          assertVersion(order, request.body.version);
          let approval = {};
          if (action === 'approve') {
            const { today } = await loadTenantSettings(tx, auth.tenantId);
            const number = await nextNumber(tx, auth, 'PO', Number(today.slice(0, 4)));
            approval = { number, docDate: today };
          }
          const after = await setStatus(tx, auth, order, NEXT[action], approval);
          return { status: 200, body: await one(tx, after) };
        });
        return body;
      },
    );
  }
}
