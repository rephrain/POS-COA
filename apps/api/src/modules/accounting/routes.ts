import type { Database } from '@pos/db';
import type { FastifyInstance } from 'fastify';
import { registerAccounts } from './accounts.ts';
import { registerJournals } from './journals.ts';
import { registerMoneyEntries } from './money-entries.ts';
import { registerPaymentMethods } from './payment-methods.ts';
import { registerPeriods } from './periods.ts';
import { registerReconciliations } from './reconciliations.ts';
import { registerOpeningDocuments } from './opening-documents.ts';
import { registerTaxCodes } from './tax-codes.ts';
import { registerTaxSettlements } from './tax-settlements.ts';
import { registerYearCloses } from './year-closes.ts';

export function registerAccounting(root: FastifyInstance, db: Database): void {
  registerAccounts(root, db);
  registerTaxCodes(root, db);
  registerPaymentMethods(root, db);
  registerPeriods(root, db);
  registerMoneyEntries(root, db);
  registerJournals(root, db);
  registerReconciliations(root, db);
  registerTaxSettlements(root, db);
  registerYearCloses(root, db);
  registerOpeningDocuments(root, db);
}
