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
  type Language,
  type ReportTable,
} from '@pos/shared';
import type { FastifyInstance, RouteShorthandOptions } from 'fastify';
import type { z } from 'zod';
import { requireAuth } from '../../access.ts';
import type { Downloads } from '../../downloads.ts';
import { CompanyTurns } from '../../turns.ts';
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
  wholeJournal,
  wholeStockCard,
} from './documents.ts';
import { ledger, wholeLedger } from './ledger.ts';
import { balanceSheet, profitAndLoss, trialBalance } from './statements.ts';
import { balanceSheetTable, profitAndLossTable, toCsv, toLongCsv, trialBalanceTable, type LongReport } from './table.ts';

interface ReportQuery {
  from?: string;
  to: string;
  format: 'json' | 'csv';
  language: Language;
}

export function registerReporting(root: FastifyInstance, db: Database, downloads: Downloads): void {
  const turns = new CompanyTurns({ perCompany: 2, atOnce: 4, waiting: 40 });
  function report<Q extends z.ZodType<ReportQuery>, R extends z.ZodType>(
    name: string,
    querystring: Q,
    schema: R,
    load: (tx: Transaction, query: z.infer<Q>) => Promise<z.infer<R>>,
    /** How to download it: a short report at once, and one that lists every line in parts. */
    download:
      | { toTable: (data: z.infer<R>) => ReportTable }
      | { whole: (tx: Transaction, query: z.infer<Q>) => Promise<LongReport> },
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
        const loadAll = () => turns.run(tenantId, () => withTenant(db, tenantId, (tx) => load(tx, query)));
        if (query.format === 'json') return loadAll();
        const days = [name, query.from, query.to].filter(Boolean).join('_');
        // Not before it is made, or an error would be saved as a file.
        const asFile = () =>
          reply
            .header('content-type', 'text/csv; charset=utf-8')
            .header('content-disposition', `attachment; filename="${days}.csv"`);
        if ('toTable' in download) {
          const csv = toCsv(query.language, download.toTable(await loadAll()));
          return asFile().send(csv);
        }
        const file = await downloads.make(tenantId, (target) =>
          withTenant(db, tenantId, async (tx) => {
            for await (const part of toLongCsv(query.language, tx, await download.whole(tx, query))) await target.appendFile(part);
          }, { snapshot: true }));
        return asFile().send(file.createReadStream({ start: 0 }));
      },
    );
  }
  registerAlerts(root, db);
  const asIs = { toTable: (data: ReportTable) => data };

  report('trial-balance', balancesQuerySchema, trialBalanceSchema, (tx, { to }) => trialBalance(tx, to), { toTable: trialBalanceTable });
  report('balance-sheet', balancesQuerySchema, balanceSheetSchema, (tx, { to }) => balanceSheet(tx, to), { toTable: balanceSheetTable });
  report('profit-and-loss', spanQuerySchema, profitAndLossSchema, (tx, { from, to }) => profitAndLoss(tx, from, to), { toTable: profitAndLossTable });
  report('ledger', ledgerQuerySchema, ledgerSchema, ledger, { whole: wholeLedger });
  report('journal', journalQuerySchema, reportTableSchema, journal, { whole: wholeJournal });
  report('cash-flow', spanQuerySchema, reportTableSchema, (tx, { from, to }) => cashFlow(tx, from, to), asIs);
  report('receivables-aging', balancesQuerySchema, reportTableSchema, (tx, { to }) => receivablesAging(tx, to), asIs);
  report('payables-aging', balancesQuerySchema, reportTableSchema, (tx, { to }) => payablesAging(tx, to), asIs);
  report('stock-valuation', balancesQuerySchema, reportTableSchema, (tx, { to }) => stockValuation(tx, to), asIs);
  report('stock-card', stockCardQuerySchema, reportTableSchema, stockCard, { whole: wholeStockCard });
  report('sales-summary', spanQuerySchema, reportTableSchema, (tx, { from, to }) => salesSummary(tx, from, to), asIs);
  report('purchase-summary', spanQuerySchema, reportTableSchema, (tx, { from, to }) => purchaseSummary(tx, from, to), asIs);
  report('tax-summary', spanQuerySchema, reportTableSchema, (tx, { from, to }) => taxSummary(tx, from, to), asIs);
}
