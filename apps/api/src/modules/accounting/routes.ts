import type { Database } from '@pos/db';
import type { FastifyInstance } from 'fastify';
import { registerAccounts } from './accounts.ts';
import { registerPaymentMethods } from './payment-methods.ts';
import { registerTaxCodes } from './tax-codes.ts';

export function registerAccounting(root: FastifyInstance, db: Database): void {
  registerAccounts(root, db);
  registerTaxCodes(root, db);
  registerPaymentMethods(root, db);
}
