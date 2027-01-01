import { withTenant, type Database, type Transaction } from '@pos/db';
import {
  API_PREFIX,
  balancesQuerySchema,
  balanceSheetSchema,
  journalQuerySchema,
  ledgerQuerySchema,
  ledgerSchema,
  profitAndLossSchema,
  reportTableSchema,
  spanQuerySchema,
  stockCardQuerySchema,
  trialBalanceSchema,
  type ReportTable,
} from '@pos/shared';
import type { FastifyInstance, RouteShorthandOptions } from 'fastify';
import type { z } from 'zod';
import { requireAuth } from '../../access.ts';
import { registerAlerts } from './alerts.ts';
import {
  cashFlow,
  journal,
  payablesAging,
  purchaseSummary,
  receivablesAging,
  salesSummary,
  stockCard,
  stockValuation,
  taxSummary,
} from './documents.ts';
import { ledger } from './ledger.ts';
import { balanceSheet, profitAndLoss, trialBalance } from './statements.ts';
import { balanceSheetTable, ledgerTable, profitAndLossTable, toCsv, trialBalanceTable } from './table.ts';

interface ReportQuery {
  from?: string;
  to: string;
  format: 'json' | 'csv';
  limit?: number;
}
/** An export has every line, not a page of them. */
const NO_LIMIT = 10_000_000;

export function registerReporting(root: FastifyInstance, db: Database): void {
  function report<Q extends z.ZodType<ReportQuery>, R extends z.ZodType>(
    name: string,
    querystring: Q,
    schema: R,
    load: (tx: Transaction, query: z.infer<Q>) => Promise<z.infer<R>>,
    toTable: (data: z.infer<R>, query: z.infer<Q>) => ReportTable,
  ): void {
    const options: RouteShorthandOptions = {
      config: { access: 'view_reports' },
      schema: { querystring, response: { 200: schema } },
    };
    root.get(
      `${API_PREFIX}/reports/${name}`,
      options,
      async (request, reply): Promise<unknown> => {
        // Checked against the schema before this runs.
        const query = request.query as z.infer<Q>;
        const { tenantId } = requireAuth(request);
        if (query.format === 'json') return withTenant(db, tenantId, (tx) => load(tx, query));
        const all = { ...query, cursor: undefined, limit: NO_LIMIT };
        const data = await withTenant(db, tenantId, (tx) => load(tx, all));
        const days = [name, query.from, query.to].filter(Boolean).join('_');
        return reply
          .header('content-type', 'text/csv; charset=utf-8')
          .header('content-disposition', `attachment; filename="${days}.csv"`)
          .send(toCsv(toTable(data, query)));
      },
    );
  }
  registerAlerts(root, db);
  const asIs = (data: ReportTable) => data;

  report('trial-balance', balancesQuerySchema, trialBalanceSchema, (tx, { to }) => trialBalance(tx, to), trialBalanceTable);
  report('balance-sheet', balancesQuerySchema, balanceSheetSchema, (tx, { to }) => balanceSheet(tx, to), balanceSheetTable);
  report('profit-and-loss', spanQuerySchema, profitAndLossSchema, (tx, { from, to }) => profitAndLoss(tx, from, to), profitAndLossTable);
  report('ledger', ledgerQuerySchema, ledgerSchema, ledger, (data, { from }) => ledgerTable(data, from));
  report('journal', journalQuerySchema, reportTableSchema, journal, asIs);
  report('cash-flow', spanQuerySchema, reportTableSchema, (tx, { from, to }) => cashFlow(tx, from, to), asIs);
  report('receivables-aging', balancesQuerySchema, reportTableSchema, (tx, { to }) => receivablesAging(tx, to), asIs);
  report('payables-aging', balancesQuerySchema, reportTableSchema, (tx, { to }) => payablesAging(tx, to), asIs);
  report('stock-valuation', balancesQuerySchema, reportTableSchema, (tx, { to }) => stockValuation(tx, to), asIs);
  report('stock-card', stockCardQuerySchema, reportTableSchema, stockCard, asIs);
  report('sales-summary', spanQuerySchema, reportTableSchema, (tx, { from, to }) => salesSummary(tx, from, to), asIs);
  report('purchase-summary', spanQuerySchema, reportTableSchema, (tx, { from, to }) => purchaseSummary(tx, from, to), asIs);
  report('tax-summary', spanQuerySchema, reportTableSchema, (tx, { from, to }) => taxSummary(tx, from, to), asIs);
}
