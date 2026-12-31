import type { Database } from '@pos/db';
import type { FastifyInstance } from 'fastify';
import { registerAccounts } from './accounts.ts';
import { registerJournals } from './journals.ts';
import { registerMoneyEntries } from './money-entries.ts';
import { registerPaymentMethods } from './payment-methods.ts';
import { registerPeriods } from './periods.ts';
import { registerReconciliations } from './reconciliations.ts';
import { registerTaxCodes } from './tax-codes.ts';

export function registerAccounting(root: FastifyInstance, db: Database): void {
  registerAccounts(root, db);
  registerTaxCodes(root, db);
  registerPaymentMethods(root, db);
  registerPeriods(root, db);
  registerMoneyEntries(root, db);
  registerJournals(root, db);
  registerReconciliations(root, db);
}
