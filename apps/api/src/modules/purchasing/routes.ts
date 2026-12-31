import type { Database } from '@pos/db';
import type { FastifyInstance } from 'fastify';
import { registerSupplierBills } from './bills.ts';
import { registerPurchaseOrders } from './orders.ts';
import { registerSupplierPayments } from './payments.ts';
import { registerGoodsReceipts } from './receipts.ts';
import { registerPurchaseReturns } from './returns.ts';

export function registerPurchasing(root: FastifyInstance, db: Database): void {
  registerPurchaseOrders(root, db);
  registerGoodsReceipts(root, db);
  registerSupplierBills(root, db);
  registerSupplierPayments(root, db);
  registerPurchaseReturns(root, db);
}
