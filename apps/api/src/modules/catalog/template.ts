import { registers, warehouses, type Transaction } from '@pos/db';
import type { Auth } from '../../app.ts';

/** Creates the warehouse and register that a new company starts with. */
export async function createCatalogSetup(tx: Transaction, auth: Auth): Promise<void> {
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  const [warehouse] = await tx
    .insert(warehouses)
    .values({ ...owned, name: 'Main warehouse' })
    .returning({ id: warehouses.id });
  if (!warehouse) throw new Error('Warehouse was not created');
  await tx.insert(registers).values({ ...owned, name: 'Register 1', warehouseId: warehouse.id });
}
