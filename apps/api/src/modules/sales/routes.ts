import type { Database } from '@pos/db';
import type { FastifyInstance } from 'fastify';
import { registerSalesDocuments } from './sales.ts';

export function registerSales(root: FastifyInstance, db: Database): void {
  registerSalesDocuments(root, db);
}
