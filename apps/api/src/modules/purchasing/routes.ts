import type { Database } from '@pos/db';
import type { FastifyInstance } from 'fastify';
import { registerPurchaseOrders } from './orders.ts';
import { registerGoodsReceipts } from './receipts.ts';

export function registerPurchasing(root: FastifyInstance, db: Database): void {
  registerPurchaseOrders(root, db);
  registerGoodsReceipts(root, db);
}
