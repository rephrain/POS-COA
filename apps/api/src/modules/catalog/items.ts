import {
  categories,
  items,
  suppliers,
  taxCodes,
  units,
  withTenant,
  type Database,
  type Transaction,
} from '@pos/db';
import {
  API_PREFIX,
  createItemSchema,
  itemQuerySchema,
  itemSchema,
  listResponseSchema,
  updateItemSchema,
  type ItemKind,
} from '@pos/shared';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { z } from 'zod';
import { idParams, requireAuth } from '../../access.ts';
import { assertDecimals } from '../../amounts.ts';
import type { Auth } from '../../app.ts';
import { writeAudit } from '../../audit.ts';
import { AppError, assertVersion, onDuplicate } from '../../errors.ts';
import { toPage } from '../../list.ts';
import { loadTenantSettings } from '../tenancy/settings.ts';
import { assertUsable } from './references.ts';

const DUPLICATE = 'Another item has this SKU or barcode';

type Item = typeof items.$inferSelect;
type Fields = Omit<z.infer<typeof createItemSchema>, 'kind'>;

const fieldsOf = (item: Item) => ({
  sku: item.sku,
  barcode: item.barcode,
  name: item.name,
  unitId: item.unitId,
  categoryId: item.categoryId,
  price: item.price,
  taxCodeId: item.taxCodeId,
  reorderPoint: item.reorderPoint,
  reorderQty: item.reorderQty,
  preferredSupplierId: item.preferredSupplierId,
  active: item.active,
});

/** An item may keep a unit or other record that was deactivated, but not take one. */
async function assertValid(
  tx: Transaction,
  auth: Auth,
  kind: ItemKind,
  item: Fields,
  before?: Item,
): Promise<void> {
  assertDecimals(item.price, (await loadTenantSettings(tx, auth.tenantId)).decimals);
  if (kind !== 'stock' && (item.reorderPoint !== null || item.reorderQty !== null)) {
    throw new AppError('business_rule', 'Only stock items can be reordered', {
      code: 'not_stock',
    });
  }
  if (item.unitId && item.unitId !== before?.unitId) {
    await assertUsable(tx, units, item.unitId, 'unit');
  }
  if (item.categoryId && item.categoryId !== before?.categoryId) {
    await assertUsable(tx, categories, item.categoryId, 'category');
  }
  if (item.taxCodeId !== before?.taxCodeId) {
    await assertUsable(tx, taxCodes, item.taxCodeId, 'tax code');
  }
  if (item.preferredSupplierId && item.preferredSupplierId !== before?.preferredSupplierId) {
    await assertUsable(tx, suppliers, item.preferredSupplierId, 'supplier');
  }
}

export function registerItems(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();

  app.get(
    `${API_PREFIX}/items`,
    {
      config: { access: 'view_items' },
      schema: { querystring: itemQuerySchema, response: { 200: listResponseSchema(itemSchema) } },
    },
    async (request) => {
      const { cursor, limit, q, code } = request.query;
      const sku = sql`lower(${items.sku})`;
      const text = sql`lower(concat_ws(' ', ${items.sku}, ${items.barcode}, ${items.name}))`;
      const rows = await withTenant(db, requireAuth(request).tenantId, (tx) =>
        tx
          .select()
          .from(items)
          .where(
            and(
              cursor ? gt(sku, sql`lower(${cursor})`) : undefined,
              q ? sql`position(lower(${q}) in ${text}) > 0` : undefined,
              // Barcodes keep their case, SKUs do not.
              code ? sql`(${items.barcode} = ${code} OR ${sku} = lower(${code}))` : undefined,
            ),
          )
          .orderBy(asc(sku))
          .limit(limit + 1),
      );
      return toPage(rows, limit, (item) => item.sku);
    },
  );

  app.post(
    `${API_PREFIX}/items`,
    {
      config: { access: 'manage_operations' },
      schema: { body: createItemSchema, response: { 201: itemSchema } },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const input = request.body;
      const created = await withTenant(db, auth.tenantId, async (tx) => {
        await assertValid(tx, auth, input.kind, input);
        const [row] = await onDuplicate(
          DUPLICATE,
          tx
            .insert(items)
            .values({ ...input, tenantId: auth.tenantId, createdBy: auth.userId })
            .returning(),
        );
        if (!row) throw new Error('Item was not created');
        await writeAudit(tx, auth, {
          action: 'create',
          entity: 'items',
          entityId: row.id,
          after: input,
        });
        return row;
      });
      return reply.status(201).send(created);
    },
  );

  app.patch(
    `${API_PREFIX}/items/:id`,
    {
      config: { access: 'manage_operations' },
      schema: { params: idParams, body: updateItemSchema, response: { 200: itemSchema } },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { version, ...input } = request.body;
      return withTenant(db, auth.tenantId, async (tx) => {
        const target = eq(items.id, request.params.id);
        const [before] = await tx.select().from(items).where(target).for('no key update');
        if (!before) throw new AppError('not_found', 'Item not found');
        assertVersion(before, version);
        await assertValid(tx, auth, before.kind, input, before);
        const [after] = await onDuplicate(
          DUPLICATE,
          tx
            .update(items)
            .set({ ...input, version: version + 1 })
            .where(target)
            .returning(),
        );
        if (!after) throw new Error('Item was not updated');
        await writeAudit(tx, auth, {
          action: 'update',
          entity: 'items',
          entityId: before.id,
          before: fieldsOf(before),
          after: input,
        });
        return after;
      });
    },
  );
}
