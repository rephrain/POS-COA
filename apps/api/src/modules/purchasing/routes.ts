import type { Database } from '@pos/db';
import type { FastifyInstance } from 'fastify';
import { registerSupplierBills } from './bills.ts';
import { registerPurchaseOrders } from './orders.ts';
import { registerGoodsReceipts } from './receipts.ts';

export function registerPurchasing(root: FastifyInstance, db: Database): void {
  registerPurchaseOrders(root, db);
  registerGoodsReceipts(root, db);
  registerSupplierBills(root, db);
}
