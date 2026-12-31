import { customers, suppliers, withTenant, type Database } from '@pos/db';
import {
  API_PREFIX,
  createCustomerSchema,
  createSupplierSchema,
  customerChoiceQuerySchema,
  customerChoicesSchema,
  customerSchema,
  listResponseSchema,
  pageQuerySchema,
  supplierSchema,
  updateCustomerSchema,
  updateSupplierSchema,
  type Supplier,
} from '@pos/shared';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { z } from 'zod';
import { idParams, requireAuth } from '../../access.ts';
import { assertDecimals } from '../../amounts.ts';
import { writeAudit } from '../../audit.ts';
import { AppError, assertVersion, onDuplicate } from '../../errors.ts';
import { toPage } from '../../list.ts';
import { loadTenantSettings } from '../tenancy/settings.ts';

type Fields = z.infer<typeof createSupplierSchema> & { creditLimit?: string | null };

/** Customers and suppliers differ only in the credit limit, which the schemas let through. */
interface Options {
  entity: 'customers' | 'suppliers';
  table: typeof suppliers;
  label: string;
  createSchema: z.ZodType<Fields>;
  updateSchema: z.ZodType<Fields & { active: boolean; version: number }>;
  schema: z.ZodType<Supplier>;
}

function registerPartner(
  root: FastifyInstance,
  db: Database,
  { entity, table, label, createSchema, updateSchema, schema }: Options,
): void {
  const app = root.withTypeProvider<ZodTypeProvider>();
  const path = `${API_PREFIX}/${entity}`;
  const duplicate = `Another ${label} has this code`;

  // Not for cashiers: these are contact details of people and companies.
  app.get(
    path,
    {
      config: { access: 'view_operations' },
      schema: { querystring: pageQuerySchema, response: { 200: listResponseSchema(schema) } },
    },
    async (request) => {
      const { cursor, limit, q } = request.query;
      const code = sql`lower(${table.code})`;
      const text = sql`lower(concat_ws(' ', ${table.code}, ${table.name}, ${table.phone}, ${table.email}))`;
      const rows = await withTenant(db, requireAuth(request).tenantId, (tx) =>
        tx
          .select()
          .from(table)
          .where(
            and(
              cursor ? gt(code, sql`lower(${cursor})`) : undefined,
              q ? sql`position(lower(${q}) in ${text}) > 0` : undefined,
            ),
          )
          .orderBy(asc(code))
          .limit(limit + 1),
      );
      return toPage(rows, limit, (partner) => partner.code);
    },
  );

  app.post(
    path,
    {
      config: { access: 'manage_operations' },
      schema: { body: createSchema, response: { 201: schema } },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const input = request.body;
      const created = await withTenant(db, auth.tenantId, async (tx) => {
        if (input.creditLimit) {
          assertDecimals(input.creditLimit, (await loadTenantSettings(tx, auth.tenantId)).decimals);
        }
        const [row] = await onDuplicate(
          duplicate,
          tx
            .insert(table)
            .values({ ...input, tenantId: auth.tenantId, createdBy: auth.userId })
            .returning(),
        );
        if (!row) throw new Error(`The ${label} was not created`);
        await writeAudit(tx, auth, { action: 'create', entity, entityId: row.id, after: input });
        return row;
      });
      return reply.status(201).send(created);
    },
  );

  app.patch(
    `${path}/:id`,
    {
      config: { access: 'manage_operations' },
      schema: { params: idParams, body: updateSchema, response: { 200: schema } },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { version, ...input } = request.body;
      return withTenant(db, auth.tenantId, async (tx) => {
        const target = eq(table.id, request.params.id);
        const [before] = await tx.select().from(table).where(target).for('no key update');
        if (!before) throw new AppError('not_found', `This ${label} was not found`);
        assertVersion(before, version);
        if (input.creditLimit) {
          assertDecimals(input.creditLimit, (await loadTenantSettings(tx, auth.tenantId)).decimals);
        }
        const [after] = await onDuplicate(
          duplicate,
          tx
            .update(table)
            .set({ ...input, version: version + 1 })
            .where(target)
            .returning(),
        );
        if (!after) throw new Error(`The ${label} was not updated`);
        // The same fields as in `input`, as they were.
        const old = Object.entries(before).filter(([field]) => field in input);
        await writeAudit(tx, auth, {
          action: 'update',
          entity,
          entityId: before.id,
          before: Object.fromEntries(old),
          after: input,
        });
        return after;
      });
    },
  );
}

const MAX_CHOICES = 10;

export function registerPartners(root: FastifyInstance, db: Database): void {
  // For a sale on credit. Cashiers see no more than the code and the name.
  root.withTypeProvider<ZodTypeProvider>().get(
    `${API_PREFIX}/customers/choices`,
    {
      config: { access: 'sell' },
      schema: {
        querystring: customerChoiceQuerySchema,
        response: { 200: customerChoicesSchema },
      },
    },
    async (request) => {
      const { id, code, name, active } = customers;
      const items = await withTenant(db, requireAuth(request).tenantId, (tx) =>
        tx
          .select({ id, code, name })
          .from(customers)
          .where(
            and(
              active,
              sql`position(lower(${request.query.q}) in lower(concat_ws(' ', ${code}, ${name}))) > 0`,
            ),
          )
          .orderBy(asc(name), asc(id))
          .limit(MAX_CHOICES),
      );
      return { items };
    },
  );
  registerPartner(root, db, {
    entity: 'customers',
    // It has every column of suppliers, and Drizzle reads and writes the extra one as well.
    table: customers as unknown as typeof suppliers,
    label: 'customer',
    createSchema: createCustomerSchema,
    updateSchema: updateCustomerSchema,
    schema: customerSchema,
  });
  registerPartner(root, db, {
    entity: 'suppliers',
    table: suppliers,
    label: 'supplier',
    createSchema: createSupplierSchema,
    updateSchema: updateSupplierSchema,
    schema: supplierSchema,
  });
}
