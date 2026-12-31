import {
  billLines,
  goodsReceipts,
  items,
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
  datedQuerySchema,
  Decimal,
  idempotencyHeadersSchema,
  isTaxRegistered,
  listResponseSchema,
  reverseSchema,
  roundMoney,
  supplierBillSchema,
  unbilledQuerySchema,
  unbilledSchema,
  updateSupplierBillSchema,
  versionSchema,
} from '@pos/shared';
import { and, asc, desc, eq, gte, inArray, lte, sql, type SQL } from 'drizzle-orm';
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
import { post, reverse } from '../accounting/posting/engine.ts';
import { assertUsable } from '../catalog/references.ts';
import { moveStock, reverseStock } from '../inventory/stock.ts';
import { loadTenantSettings } from '../tenancy/settings.ts';

type Bill = typeof supplierBills.$inferSelect;
type Fields = z.infer<typeof createSupplierBillSchema>;

const sum = (values: (Decimal | string)[]) => Decimal.sum(0, ...values);
const memo = (number: string, note: string | null) => (note ? `${number}: ${note}` : number);

// --- What was received, and how much of it is billed

/** Lines of posted receipts, with what posted bills have taken from them. */
async function loadReceived(tx: Transaction, where: SQL | undefined) {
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
  return tx
    .with(billed)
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
      openQty: sql<string>`${receiptLines.qty} - coalesce(${billed.qty}, 0)`.as('open_qty'),
      billedValue: sql<string>`coalesce(${billed.value}, 0)`,
    })
    .from(receiptLines)
    .innerJoin(goodsReceipts, eq(goodsReceipts.id, receiptLines.parentId))
    .innerJoin(items, eq(items.id, receiptLines.itemId))
    .leftJoin(billed, eq(billed.receiptLineId, receiptLines.id))
    .where(and(eq(goodsReceipts.status, 'posted'), where))
    .orderBy(asc(goodsReceipts.docDate), asc(goodsReceipts.id), asc(receiptLines.lineNo));
}
type Received = Awaited<ReturnType<typeof loadReceived>>[number];

/** Refuses to undo a receipt that a bill relies on. Lock the receipt first. */
export async function assertUnbilled(tx: Transaction, receiptId: string): Promise<void> {
  const [bill] = await tx
    .select({ number: supplierBills.number })
    .from(billLines)
    .innerJoin(supplierBills, eq(supplierBills.id, billLines.parentId))
    .innerJoin(receiptLines, eq(receiptLines.id, billLines.receiptLineId))
    .where(and(eq(receiptLines.parentId, receiptId), eq(supplierBills.status, 'posted')))
    .limit(1);
  if (bill) {
    throw new AppError(
      'business_rule',
      `These goods are billed on ${bill.number ?? ''}. Reverse that bill first`,
      { code: 'billed' },
    );
  }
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
    bill: { supplierId, supplierRef, docDate, dueDate, taxCreditable, note, total: total.toFixed(4) },
    lines,
  };
}

async function saveLines(
  tx: Transaction,
  auth: Auth,
  parentId: string,
  lines: Awaited<ReturnType<typeof toRows>>['lines'],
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
  const named = await tx
    .select({ id: suppliers.id, name: suppliers.name })
    .from(suppliers)
    .where(inArray(suppliers.id, bills.map(({ supplierId }) => supplierId)));
  const names = new Map(named.map(({ id, name }) => [id, name]));
  return bills.map((bill) => ({
    ...bill,
    supplierName: names.get(bill.supplierId) ?? '',
    lines: byBill.get(bill.id) ?? [],
  }));
}
async function one(tx: Transaction, bill: Bill) {
  const [found] = await withDetails(tx, [bill]);
  if (!found) throw new Error('The bill was not loaded');
  return found;
}

/** Holds the bill, so two requests cannot post, edit or reverse it together. */
async function lockBill(tx: Transaction, id: string): Promise<Bill> {
  const [bill] = await tx
    .select()
    .from(supplierBills)
    .where(eq(supplierBills.id, id))
    .for('no key update');
  if (!bill) throw new AppError('not_found', 'Supplier bill not found');
  return bill;
}
function assertDraft({ status }: Bill): void {
  if (status !== 'draft') {
    throw new AppError('business_rule', 'This bill is already posted', { code: 'not_draft' });
  }
}

// --- Posting

/**
 * Clears GRNI at the cost of the receipt. If the bill differs from that, the units still on hand
 * change the value of the stock, and the rest goes to Purchase Price Variance. Returns the number.
 */
async function postBill(tx: Transaction, auth: Auth, bill: Bill): Promise<string> {
  const { decimals, today, taxRegistration } = await loadTenantSettings(tx, auth.tenantId);
  const lines = await tx
    .select()
    .from(billLines)
    .where(eq(billLines.parentId, bill.id))
    .orderBy(asc(billLines.lineNo));
  // Held in a fixed order, so no other bill takes the same goods and no receipt is reversed.
  await tx
    .select({ id: goodsReceipts.id })
    .from(goodsReceipts)
    .where(
      inArray(
        goodsReceipts.id,
        tx
          .select({ id: receiptLines.parentId })
          .from(receiptLines)
          .where(inArray(receiptLines.id, lines.map(({ receiptLineId }) => receiptLineId))),
      ),
    )
    .orderBy(goodsReceipts.id)
    .for('no key update');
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
    // A share of what is left, so the last bill clears GRNI to the last cent.
    const left = roundMoney(new Decimal(goods.qty).times(goods.cost), decimals).minus(goods.billedValue);
    const receivedValue = roundMoney(left.times(line.qty).div(goods.openQty), decimals);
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
        receivedQuantity: goods.qty,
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
  const number = await nextNumber(tx, auth, 'BILL', Number(bill.docDate.slice(0, 4)));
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
  return number;
}

export function registerSupplierBills(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();
  const path = `${API_PREFIX}/supplier-bills`;

  app.get(
    path,
    {
      config: { access: 'view_operations' },
      schema: {
        querystring: datedQuerySchema,
        response: { 200: listResponseSchema(supplierBillSchema) },
      },
    },
    async (request) => {
      const { cursor, limit, from, to, q } = request.query;
      const { docDate, id, number, note, supplierId, supplierRef } = supplierBills;
      return withTenant(db, requireAuth(request).tenantId, async (tx) => {
        const rows = await tx
          .select()
          .from(supplierBills)
          .where(
            and(
              cursor
                ? sql`(${docDate}, ${id}) < (SELECT c.doc_date, c.id FROM supplier_bills c WHERE c.id = ${cursor})`
                : undefined,
              from ? gte(docDate, from) : undefined,
              to ? lte(docDate, to) : undefined,
              q
                ? sql`position(lower(${q}) in lower(concat_ws(' ', ${number}, ${supplierRef}, ${note},
                    (SELECT s.name FROM suppliers s WHERE s.id = ${supplierId})))) > 0`
                : undefined,
            ),
          )
          .orderBy(desc(docDate), desc(id))
          .limit(limit + 1);
        const page = toPage(rows, limit, (bill) => bill.id);
        return { ...page, items: await withDetails(tx, page.items) };
      });
    },
  );

  app.get(
    `${path}/unbilled`,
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

  app.post(
    path,
    {
      config: { access: 'manage_operations' },
      schema: { body: createSupplierBillSchema, response: { 201: supplierBillSchema } },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const created = await withTenant(db, auth.tenantId, async (tx) => {
        const { bill, lines } = await toRows(tx, auth, request.body);
        const [row] = await tx
          .insert(supplierBills)
          .values({ ...bill, tenantId: auth.tenantId, createdBy: auth.userId })
          .returning();
        if (!row) throw new Error('The bill was not created');
        await saveLines(tx, auth, row.id, lines);
        await writeAudit(tx, auth, {
          action: 'create',
          entity: 'supplier_bills',
          entityId: row.id,
          after: { ...bill, lines },
        });
        return one(tx, row);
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
        body: updateSupplierBillSchema,
        response: { 200: supplierBillSchema },
      },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { version, ...input } = request.body;
      return withTenant(db, auth.tenantId, async (tx) => {
        const before = await lockBill(tx, request.params.id);
        assertDraft(before);
        assertVersion(before, version);
        const old = await one(tx, before);
        const { bill, lines } = await toRows(tx, auth, input);
        const [after] = await tx
          .update(supplierBills)
          .set({ ...bill, version: version + 1 })
          .where(eq(supplierBills.id, before.id))
          .returning();
        if (!after) throw new Error('The bill was not updated');
        await saveLines(tx, auth, before.id, lines);
        // The same fields as in `bill`, as they were.
        const fields = Object.entries(old).filter(([field]) => field in bill || field === 'lines');
        await writeAudit(tx, auth, {
          action: 'update',
          entity: 'supplier_bills',
          entityId: before.id,
          before: Object.fromEntries(fields),
          after: { ...bill, lines },
        });
        return one(tx, after);
      });
    },
  );

  app.post(
    `${path}/:id/post`,
    {
      config: { access: 'manage_operations' },
      schema: {
        params: idParams,
        headers: idempotencyHeadersSchema,
        body: versionSchema,
        response: { 200: supplierBillSchema },
      },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => {
        const bill = await lockBill(tx, request.params.id);
        assertDraft(bill);
        assertVersion(bill, request.body.version);
        const number = await postBill(tx, auth, bill);
        const [posted] = await tx
          .update(supplierBills)
          .set({ status: 'posted', number, postedAt: sql`now()`, version: bill.version + 1 })
          .where(eq(supplierBills.id, bill.id))
          .returning();
        if (!posted) throw new Error('The bill was not posted');
        await writeAudit(tx, auth, {
          action: 'post',
          entity: 'supplier_bills',
          entityId: bill.id,
          after: { number },
        });
        return { status: 200, body: await one(tx, posted) };
      });
      return body;
    },
  );

  // Returns the reversal, a document of its own that points to the original.
  app.post(
    `${path}/:id/reverse`,
    {
      config: { access: 'manage_operations' },
      schema: {
        params: idParams,
        headers: idempotencyHeadersSchema,
        body: reverseSchema,
        response: { 201: supplierBillSchema },
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => {
        const original = await lockBill(tx, request.params.id);
        if (original.status !== 'posted' || original.reversesId) {
          throw new AppError('business_rule', 'Only a posted bill can be reversed, and only once', {
            code: 'not_reversible',
          });
        }
        const { today } = await loadTenantSettings(tx, auth.tenantId);
        const { docDate } = original;
        const date = request.body.date ?? (today > docDate ? today : docDate);
        const lines = await tx
          .select({ id: billLines.id })
          .from(billLines)
          .where(eq(billLines.parentId, original.id));
        const undone = await reverseStock(tx, auth, 'supplier_bill', lines.map(({ id }) => id));
        if (undone && date !== today) {
          throw new AppError(
            'business_rule',
            `This changes the value of the stock, so the reversal must be dated ${today}`,
            { code: 'stock_date' },
          );
        }
        const number = await nextNumber(tx, auth, 'BILL', Number(date.slice(0, 4)));
        const note = `Reversal of ${original.number ?? ''}`;
        await reverse(tx, auth, 'supplier_bill', original.id, { date, memo: memo(number, note) });
        const { id, version, supplierId, supplierRef, dueDate, taxCreditable, total } = original;
        const [reversal] = await tx
          .insert(supplierBills)
          .values({
            supplierId,
            supplierRef,
            dueDate,
            taxCreditable,
            total,
            tenantId: auth.tenantId,
            createdBy: auth.userId,
            docDate: date,
            note,
            number,
            status: 'posted',
            postedAt: sql`now()`,
            reversesId: id,
          })
          .returning();
        if (!reversal) throw new Error('Reversal was not created');
        await tx
          .update(supplierBills)
          .set({ status: 'reversed', reversedById: reversal.id, version: version + 1 })
          .where(eq(supplierBills.id, id));
        await writeAudit(tx, auth, {
          action: 'reverse',
          entity: 'supplier_bills',
          entityId: id,
          after: { reversedBy: number },
        });
        return { status: 201, body: await one(tx, reversal) };
      });
      return reply.status(201).send(body);
    },
  );
}
