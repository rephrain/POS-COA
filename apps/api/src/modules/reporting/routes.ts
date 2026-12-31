import { withTenant, type Database } from '@pos/db';
import {
  API_PREFIX,
  balancesQuerySchema,
  balanceSheetSchema,
  ledgerQuerySchema,
  ledgerSchema,
  profitAndLossSchema,
  spanQuerySchema,
  trialBalanceSchema,
} from '@pos/shared';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { requireAuth } from '../../access.ts';
import { ledger } from './ledger.ts';
import { balanceSheet, profitAndLoss, trialBalance } from './statements.ts';

export function registerReporting(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();
  const config = { access: 'view_reports' } as const;

  app.get(
    `${API_PREFIX}/reports/trial-balance`,
    { config, schema: { querystring: balancesQuerySchema, response: { 200: trialBalanceSchema } } },
    (request) =>
      withTenant(db, requireAuth(request).tenantId, (tx) => trialBalance(tx, request.query.to)),
  );

  app.get(
    `${API_PREFIX}/reports/profit-and-loss`,
    { config, schema: { querystring: spanQuerySchema, response: { 200: profitAndLossSchema } } },
    (request) =>
      withTenant(db, requireAuth(request).tenantId, (tx) =>
        profitAndLoss(tx, request.query.from, request.query.to),
      ),
  );

  app.get(
    `${API_PREFIX}/reports/balance-sheet`,
    { config, schema: { querystring: balancesQuerySchema, response: { 200: balanceSheetSchema } } },
    (request) =>
      withTenant(db, requireAuth(request).tenantId, (tx) => balanceSheet(tx, request.query.to)),
  );

  app.get(
    `${API_PREFIX}/reports/ledger`,
    { config, schema: { querystring: ledgerQuerySchema, response: { 200: ledgerSchema } } },
    (request) => withTenant(db, requireAuth(request).tenantId, (tx) => ledger(tx, request.query)),
  );
}
