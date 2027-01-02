import { registers, warehouses, type Transaction } from '@pos/db';
import type { Language } from '@pos/shared';
import type { Auth } from '../../app.ts';

const NAMES: Record<Language, { warehouse: string; register: string }> = {
  en: { warehouse: 'Main warehouse', register: 'Register 1' },
  id: { warehouse: 'Gudang utama', register: 'Kasir 1' },
};

/** Creates the warehouse and register that a new company starts with. */
export async function createCatalogSetup(tx: Transaction, auth: Auth, language: Language): Promise<void> {
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  const [warehouse] = await tx
    .insert(warehouses)
    .values({ ...owned, name: NAMES[language].warehouse })
    .returning({ id: warehouses.id });
  if (!warehouse) throw new Error('Warehouse was not created');
  await tx.insert(registers).values({ ...owned, name: NAMES[language].register, warehouseId: warehouse.id });
}
