import {
  cashShifts,
  customerReceipts,
  paymentMethods,
  registers,
  salePayments,
  sales,
  salesReturnRefunds,
  salesReturns,
  withTenant,
  type Database,
  type Transaction,
} from '@pos/db';
import {
  API_PREFIX,
  can,
  closeShiftSchema,
  Decimal,
  idempotencyHeadersSchema,
  listResponseSchema,
  openShiftSchema,
  shiftQuerySchema,
  shiftSchema,
} from '@pos/shared';
import { and, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { z } from 'zod';
import { idParams, requireAuth } from '../../access.ts';
import { assertDecimals } from '../../amounts.ts';
import type { Auth } from '../../app.ts';
import { writeAudit } from '../../audit.ts';
import { AppError, assertVersion, onDuplicate } from '../../errors.ts';
import { runOnce } from '../../idempotency.ts';
import { toPage } from '../../list.ts';
import { post } from '../accounting/posting/engine.ts';
import { assertUsable } from '../catalog/references.ts';
import { loadEmails } from '../identity/emails.ts';
import { loadTenantSettings } from '../tenancy/settings.ts';

type Shift = typeof cashShifts.$inferSelect;

async function withNames(tx: Transaction, auth: Auth, rows: Shift[]) {
  const names = new Map(
    (
      await tx
        .select({ id: registers.id, name: registers.name })
        .from(registers)
        .where(inArray(registers.id, rows.map(({ registerId }) => registerId)))
    ).map(({ id, name }) => [id, name]),
  );
  const emails = await loadEmails(tx, auth.tenantId, rows.map(({ userId }) => userId));
  return rows.map((shift) => ({
    ...shift,
    registerName: names.get(shift.registerId) ?? '',
    userEmail: emails.get(shift.userId) ?? '',
    openedAt: shift.openedAt.toISOString(),
    closedAt: shift.closedAt?.toISOString() ?? null,
  }));
}

/** Holds an open shift, so it cannot be closed before a sale, void or return in it is saved. */
export async function holdOpenShift(tx: Transaction, id: string): Promise<Shift> {
  const [shift] = await tx.select().from(cashShifts).where(eq(cashShifts.id, id)).for('share');
  if (!shift) throw new AppError('business_rule', 'Open a shift first', { code: 'no_shift' });
  if (shift.closedAt) {
    throw new AppError('business_rule', 'This shift is closed', { code: 'shift_closed' });
  }
  return shift;
}

/** Refuses to change what an open shift uses. Lock the record first. */
export async function assertNoOpenShift(
  tx: Transaction,
  used: { registerId: string } | { methodId: string },
): Promise<void> {
  const uses =
    'registerId' in used
      ? eq(cashShifts.registerId, used.registerId)
      : eq(cashShifts.methodId, used.methodId);
  const [open] = await tx
    .select({ id: cashShifts.id })
    .from(cashShifts)
    .where(and(uses, isNull(cashShifts.closedAt)))
    .limit(1);
  if (open) {
    throw new AppError('business_rule', 'An open shift uses this. Close the shift first', {
      code: 'shift_open',
    });
  }
}

/** What the drawer should contain: the opening cash and the cash of sales and invoices, less refunds. */
async function expectedCash(tx: Transaction, shift: Shift): Promise<Decimal> {
  const [row] = await tx
    .select({ taken: sql<string>`coalesce(sum(${salePayments.amount}), 0)::text` })
    .from(salePayments)
    .innerJoin(sales, eq(sales.id, salePayments.parentId))
    .where(
      and(
        eq(sales.shiftId, shift.id),
        eq(sales.status, 'posted'),
        isNull(sales.reversesId),
        eq(salePayments.methodId, shift.methodId),
      ),
    );
  const [refunded] = await tx
    .select({ given: sql<string>`coalesce(sum(${salesReturnRefunds.amount}), 0)::text` })
    .from(salesReturnRefunds)
    .innerJoin(salesReturns, eq(salesReturns.id, salesReturnRefunds.parentId))
    .where(
      and(
        eq(salesReturns.shiftId, shift.id),
        eq(salesReturns.status, 'posted'),
        isNull(salesReturns.reversesId),
        eq(salesReturnRefunds.methodId, shift.methodId),
      ),
    );
  // A receipt that was reversed did come in. Its reversal took the cash out again, perhaps from the
  // drawer of a later shift.
  const [received] = await tx
    .select({
      net: sql<string>`coalesce(sum(CASE WHEN ${customerReceipts.reversesId} IS NULL
        THEN ${customerReceipts.amount} ELSE -${customerReceipts.amount} END), 0)::text`,
    })
    .from(customerReceipts)
    .where(eq(customerReceipts.shiftId, shift.id));
  return new Decimal(shift.openingCash)
    .plus(row?.taken ?? 0)
    .minus(refunded?.given ?? 0)
    .plus(received?.net ?? 0);
}

async function open(tx: Transaction, auth: Auth, input: z.infer<typeof openShiftSchema>): Promise<Shift> {
  assertDecimals(input.openingCash, (await loadTenantSettings(tx, auth.tenantId)).decimals);
  await assertUsable(tx, registers, input.registerId, 'register');
  await assertUsable(tx, paymentMethods, input.methodId, 'payment method');
  const [method] = await tx.select().from(paymentMethods).where(eq(paymentMethods.id, input.methodId));
  if (method?.kind !== 'cash') {
    throw new AppError('business_rule', 'Choose a cash payment method', { code: 'invalid_reference' });
  }
  const running = await withNames(
    tx,
    auth,
    await tx.select().from(cashShifts).where(isNull(cashShifts.closedAt)),
  );
  const refuse = (message: string) => new AppError('conflict', message, { code: 'shift_open' });
  const mine = running.find(({ userId }) => userId === auth.userId);
  if (mine) throw refuse(`You already have an open shift at ${mine.registerName}. Close it first`);
  const theirs = running.find(({ registerId }) => registerId === input.registerId);
  if (theirs) throw refuse(`${theirs.registerName} has an open shift of ${theirs.userEmail}`);

  const [shift] = await onDuplicate(
    'Another shift was just opened here',
    tx
      .insert(cashShifts)
      .values({ ...input, tenantId: auth.tenantId, createdBy: auth.userId, userId: auth.userId })
      .returning(),
  );
  if (!shift) throw new Error('The shift was not opened');
  await writeAudit(tx, auth, {
    action: 'create',
    entity: 'cash_shifts',
    entityId: shift.id,
    after: input,
  });
  return shift;
}

async function close(
  tx: Transaction,
  auth: Auth,
  id: string,
  { countedCash, version }: z.infer<typeof closeShiftSchema>,
): Promise<Shift> {
  // Waits for sales that are being saved in this shift, and keeps out new ones.
  const [shift] = await tx
    .select()
    .from(cashShifts)
    .where(eq(cashShifts.id, id))
    .for('no key update');
  const isMine = shift?.userId === auth.userId;
  if (!shift || (!isMine && !can(auth.role, 'approve_reversals'))) {
    throw new AppError('not_found', 'Shift not found');
  }
  if (shift.closedAt) {
    throw new AppError('business_rule', 'This shift is already closed', { code: 'shift_closed' });
  }
  assertVersion(shift, version);
  assertDecimals(countedCash, (await loadTenantSettings(tx, auth.tenantId)).decimals);

  const expected = await expectedCash(tx, shift);
  const [method] = await tx.select().from(paymentMethods).where(eq(paymentMethods.id, shift.methodId));
  if (!method) throw new Error('The shift has no cash method');
  const [named] = await withNames(tx, auth, [shift]);
  await post(
    tx,
    auth,
    'shift_difference',
    { accountId: method.accountId, difference: new Decimal(countedCash).minus(expected) },
    { id, memo: `Cash count of ${named?.registerName ?? ''}, ${named?.userEmail ?? ''}` },
  );
  const [closed] = await tx
    .update(cashShifts)
    .set({
      closedAt: sql`now()`,
      countedCash,
      expectedCash: expected.toFixed(4),
      version: version + 1,
    })
    .where(eq(cashShifts.id, id))
    .returning();
  if (!closed) throw new Error('The shift was not closed');
  await writeAudit(tx, auth, {
    action: 'close',
    entity: 'cash_shifts',
    entityId: id,
    after: { countedCash, expectedCash: closed.expectedCash },
  });
  return closed;
}

export function registerShifts(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();
  const path = `${API_PREFIX}/shifts`;
  const one = async (tx: Transaction, auth: Auth, shift: Shift) => {
    const [found] = await withNames(tx, auth, [shift]);
    if (!found) throw new Error('The shift was not loaded');
    return found;
  };

  app.get(
    path,
    {
      config: { access: 'view_items' },
      schema: { querystring: shiftQuerySchema, response: { 200: listResponseSchema(shiftSchema) } },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { cursor, limit, open: onlyOpen } = request.query;
      return withTenant(db, auth.tenantId, async (tx) => {
        const rows = await tx
          .select()
          .from(cashShifts)
          .where(
            and(
              // A cashier sees only their own shifts.
              auth.role === 'cashier' ? eq(cashShifts.userId, auth.userId) : undefined,
              onlyOpen ? isNull(cashShifts.closedAt) : undefined,
              cursor ? lt(cashShifts.id, cursor) : undefined,
            ),
          )
          .orderBy(desc(cashShifts.id))
          .limit(limit + 1);
        const page = toPage(rows, limit, ({ id }) => id);
        return { ...page, items: await withNames(tx, auth, page.items) };
      });
    },
  );

  app.post(
    path,
    {
      config: { access: 'sell' },
      schema: {
        headers: idempotencyHeadersSchema,
        body: openShiftSchema,
        response: { 201: shiftSchema },
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => ({
        status: 201,
        body: await one(tx, auth, await open(tx, auth, request.body)),
      }));
      return reply.status(201).send(body);
    },
  );

  app.post(
    `${path}/:id/close`,
    {
      config: { access: 'sell' },
      schema: {
        params: idParams,
        headers: idempotencyHeadersSchema,
        body: closeShiftSchema,
        response: { 200: shiftSchema },
      },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => ({
        status: 200,
        body: await one(tx, auth, await close(tx, auth, request.params.id, request.body)),
      }));
      return body;
    },
  );
}
