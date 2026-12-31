import type { Database } from '@pos/db';
import type { FastifyInstance } from 'fastify';
import { registerSalesReturns } from './returns.ts';
import { registerSalesDocuments } from './sales.ts';
import { registerSettlements } from './settlements.ts';
import { registerShifts } from './shifts.ts';

export function registerSales(root: FastifyInstance, db: Database): void {
  registerShifts(root, db);
  registerSalesDocuments(root, db);
  registerSalesReturns(root, db);
  registerSettlements(root, db);
}
