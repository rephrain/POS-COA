import { categories, registers, units, warehouses, type Database } from '@pos/db';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { AppError } from '../../errors.ts';
import { assertNoStock } from '../inventory/stock.ts';
import { registerImports } from './imports.ts';
import { registerItems } from './items.ts';
import { registerNamed } from './named.ts';
import { registerPartners } from './partners.ts';
import { registerRegisters } from './registers.ts';

export function registerCatalog(root: FastifyInstance, db: Database): void {
  registerNamed(root, db, { entity: 'units', table: units, label: 'unit' });
  registerNamed(root, db, { entity: 'categories', table: categories, label: 'category' });
  registerNamed(root, db, {
    entity: 'warehouses',
    table: warehouses,
    label: 'warehouse',
    assertUnused: async (tx, id) => {
      const [register] = await tx
        .select({ name: registers.name })
        .from(registers)
        .where(and(eq(registers.warehouseId, id), eq(registers.active, true)))
        .limit(1);
      if (register) {
        throw new AppError('business_rule', `${register.name} sells from this warehouse`, {
          code: 'warehouse_in_use',
        });
      }
      await assertNoStock(tx, id);
    },
  });
  registerRegisters(root, db);
  registerItems(root, db);
  registerPartners(root, db);
  registerImports(root, db);
}
