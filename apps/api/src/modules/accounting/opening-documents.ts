import {
  customers,
  sales,
  supplierBills,
  suppliers,
  taxSettlements,
  withTenant,
  type Database,
  type Transaction,
} from '@pos/db';
import {
  API_PREFIX,
  createOpeningBillSchema,
  createOpeningInvoiceSchema,
  createOpeningTaxSchema,
  datedQuerySchema,
  idempotencyHeadersSchema,
  listResponseSchema,
  openingDebtSchema,
  taxSettlementSchema,
} from '@pos/shared';
import { desc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import type { FastifyInstance, RouteShorthandOptions } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { z } from 'zod';
import { idParams, requireAuth } from '../../access.ts';
import { assertDecimals } from '../../amounts.ts';
import type { Auth } from '../../app.ts';
import { AppError } from '../../errors.ts';
import { runOnce } from '../../idempotency.ts';
import { assertUnsettled, lockSupplier } from '../purchasing/payables.ts';
import { assertNotCollected, holdCustomer } from '../sales/receivables.ts';
import { loadTenantSettings, openingDate } from '../tenancy/settings.ts';
import { createPosted, holdPosted, listPosted, undoPosted, type PostedKind } from './posted-documents.ts';
import type { EventType } from './posting/rules.ts';
import { assertUnpaid, holdTax, lastSettlement } from './tax-settlements.ts';

// What was open when the company started using the app. All of it is dated at go-live.

const INVOICE: PostedKind<'opening_invoice'> = {
  table: sales,
  entity: 'sales',
  label: 'opening invoice',
  prefix: 'OPI',
  type: 'opening_invoice',
  where: eq(sales.isOpening, true),
};
const BILL: PostedKind<'opening_bill'> = {
  table: supplierBills,
  entity: 'supplier_bills',
  label: 'opening bill',
  prefix: 'OPB',
  type: 'opening_bill',
  where: eq(supplierBills.isOpening, true),
};
const TAX: PostedKind<'opening_balance'> = {
  table: taxSettlements,
  entity: 'tax_settlements',
  label: 'opening tax',
  prefix: 'OPT',
  type: 'opening_balance',
  where: eq(taxSettlements.isOpening, true),
};

/** Checks the amounts, and holds the go-live date, which these documents take. */
async function start(tx: Transaction, auth: Auth, ...amounts: string[]): Promise<string> {
  const { decimals } = await loadTenantSettings(tx, auth.tenantId);
  for (const amount of amounts) assertDecimals(amount, decimals);
  return openingDate(tx, auth.tenantId);
}

async function addInvoice(
  tx: Transaction,
  auth: Auth,
  { customerId, amount, dueDate, note }: z.infer<typeof createOpeningInvoiceSchema>,
): Promise<string> {
  const docDate = await start(tx, auth, amount);
  // It was owed already, so the credit limit does not stop it. It does count for later sales.
  await holdCustomer(tx, customerId);
  const zero = { discount: '0', tax: '0', rounding: '0' };
  return createPosted(
    tx,
    auth,
    INVOICE,
    { docDate, note, customerId, dueDate, isOpening: true, registerId: null, ...zero, subtotal: amount, total: amount },
    { amount },
    { customerId },
  );
}

async function addBill(
  tx: Transaction,
  auth: Auth,
  { supplierId, supplierRef, amount, dueDate, note }: z.infer<typeof createOpeningBillSchema>,
): Promise<string> {
  const docDate = await start(tx, auth, amount);
  await lockSupplier(tx, supplierId);
  return createPosted(
    tx,
    auth,
    BILL,
    // Its input tax, if not claimed yet, is part of the opening tax.
    { docDate, note, supplierId, supplierRef, dueDate, isOpening: true, taxCreditable: false, total: amount },
    { amount },
    { supplierId },
  );
}

/** The opening tax changes what each settlement finds, so it comes before all of them. */
async function assertNothingSettled(tx: Transaction): Promise<void> {
  const last = await lastSettlement(tx);
  if (last) {
    throw new AppError('business_rule', `Reverse ${last.number ?? ''} first, which came later`, {
      code: 'not_last',
    });
  }
}

async function addTax(
  tx: Transaction,
  auth: Auth,
  { output, input, due, note }: z.infer<typeof createOpeningTaxSchema>,
): Promise<string> {
  const docDate = await start(tx, auth, output, input, due);
  await holdTax(tx, auth.tenantId);
  await assertNothingSettled(tx);
  const [standing] = await tx
    .select({ number: taxSettlements.number })
    .from(taxSettlements)
    .where(sql`is_opening AND status = 'posted' AND reverses_id IS NULL`);
  if (standing) {
    throw new AppError('business_rule', `Reverse ${standing.number ?? ''} first, the opening tax so far`, {
      code: 'duplicate',
    });
  }
  return createPosted(
    tx,
    auth,
    TAX,
    { docDate, note, fromDate: docDate, toDate: docDate, output, input, due, isOpening: true },
    { stock: '0', money: [], inputTax: input, outputTax: output, taxDue: due },
  );
}

const invoices = (tx: Transaction, ids: string[]) =>
  tx
    .select({
      ...getTableColumns(sales),
      partnerId: customers.id,
      partnerName: customers.name,
      supplierRef: sql<null>`NULL`,
      dueDate: sql<string>`${sales.dueDate}`,
    })
    .from(sales)
    .innerJoin(customers, eq(customers.id, sales.customerId))
    .where(inArray(sales.id, ids))
    .orderBy(desc(sales.docDate), desc(sales.id));
const bills = (tx: Transaction, ids: string[]) =>
  tx
    .select({ ...getTableColumns(supplierBills), partnerId: suppliers.id, partnerName: suppliers.name })
    .from(supplierBills)
    .innerJoin(suppliers, eq(suppliers.id, supplierBills.supplierId))
    .where(inArray(supplierBills.id, ids))
    .orderBy(desc(supplierBills.docDate), desc(supplierBills.id));
/** It has no payments yet when it is created, and none when it can be undone. */
const taxes = (tx: Transaction, ids: string[]) =>
  tx
    .select({ ...getTableColumns(taxSettlements), paid: sql<string>`'0.0000'` })
    .from(taxSettlements)
    .where(inArray(taxSettlements.id, ids));

export function registerOpeningDocuments(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();
  const access = 'manage_accounting';

  function register<T extends EventType, Input, Item extends object>(
    path: string,
    kind: PostedKind<T>,
    createSchema: z.ZodType<Input>,
    itemSchema: z.ZodType<Item>,
    load: (tx: Transaction, ids: string[]) => PromiseLike<Item[]>,
    create: (tx: Transaction, auth: Auth, input: Input) => Promise<string>,
    /** Holds what the document belongs to, and refuses when something depends on it. */
    assertFree: (tx: Transaction, auth: Auth, id: string) => Promise<void>,
  ): void {
    const one = async (tx: Transaction, id: string) => {
      const [found] = await load(tx, [id]);
      if (!found) throw new Error(`The ${kind.label} was not loaded`);
      return found;
    };
    // Typed here, because Fastify cannot read the types of schemas that are not known yet.
    const headers = idempotencyHeadersSchema;
    const post: RouteShorthandOptions = { config: { access }, schema: { headers, body: createSchema, response: { 201: itemSchema } } };
    root.post(`${API_PREFIX}/${path}`, post, async (request, reply): Promise<unknown> => {
      const auth = requireAuth(request);
      const input = request.body as Input;
      const { body } = await runOnce(db, request, async (tx) => ({
        status: 201,
        body: await one(tx, await create(tx, auth, input)),
      }));
      return reply.status(201).send(body);
    });
    const undo: RouteShorthandOptions = { config: { access }, schema: { params: idParams, headers, response: { 201: itemSchema } } };
    root.post(`${API_PREFIX}/${path}/:id/reverse`, undo, async (request, reply): Promise<unknown> => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => {
        const original = await holdPosted(tx, kind, (request.params as z.infer<typeof idParams>).id);
        await assertFree(tx, auth, original.id);
        return { status: 201, body: await one(tx, await undoPosted(tx, auth, kind, original)) };
      });
      return reply.status(201).send(body);
    });
  }

  register('opening-invoices', INVOICE, createOpeningInvoiceSchema, openingDebtSchema, invoices, addInvoice, async (tx, _auth, id) => {
    const [invoice] = await invoices(tx, [id]);
    if (invoice) await holdCustomer(tx, invoice.partnerId);
    await assertNotCollected(tx, id);
  });
  register('opening-bills', BILL, createOpeningBillSchema, openingDebtSchema, bills, addBill, async (tx, _auth, id) => {
    const [bill] = await bills(tx, [id]);
    if (bill) await lockSupplier(tx, bill.partnerId);
    await assertUnsettled(tx, id);
  });
  register('opening-tax', TAX, createOpeningTaxSchema, taxSettlementSchema, taxes, addTax, async (tx, auth, id) => {
    await holdTax(tx, auth.tenantId);
    await assertNothingSettled(tx);
    await assertUnpaid(tx, id);
  });

  // The opening tax is in the list of tax settlements.
  for (const [path, kind, load] of [['opening-invoices', INVOICE, invoices], ['opening-bills', BILL, bills]] as const) {
    app.get(
      `${API_PREFIX}/${path}`,
      {
        config: { access },
        schema: { querystring: datedQuerySchema, response: { 200: listResponseSchema(openingDebtSchema) } },
      },
      async (request) =>
        withTenant(db, requireAuth(request).tenantId, async (tx) => {
          const page = await listPosted<EventType>(tx, kind, request.query);
          return { ...page, items: await load(tx, page.items.map(({ id }) => id)) };
        }),
    );
  }
}
