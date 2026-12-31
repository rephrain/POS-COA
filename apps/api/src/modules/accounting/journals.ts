import { randomUUID } from 'node:crypto';
import { withTenant, type Database, type Transaction } from '@pos/db';
import {
  API_PREFIX,
  createJournalSchema,
  datedQuerySchema,
  Decimal,
  idempotencyHeadersSchema,
  journalSchema,
  listResponseSchema,
  reverseSchema,
} from '@pos/shared';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { idParams, requireAuth } from '../../access.ts';
import { assertDecimals } from '../../amounts.ts';
import type { Auth } from '../../app.ts';
import { writeAudit } from '../../audit.ts';
import { AppError } from '../../errors.ts';
import { runOnce } from '../../idempotency.ts';
import { toPage } from '../../list.ts';
import { nextNumber } from '../../numbering.ts';
import { loadTenantSettings } from '../tenancy/settings.ts';
import { post, reverse } from './posting/engine.ts';
import { getJournal, getJournalSource, listJournals } from './posting/queries.ts';

const newNumber = (tx: Transaction, auth: Auth, date: string) =>
  nextNumber(tx, auth, 'JV', Number(date.slice(0, 4)));

/** Records the action and returns the entry as the caller sees it. */
async function finish(tx: Transaction, auth: Auth, action: string, id: string | null) {
  const journal = id === null ? undefined : await getJournal(tx, id);
  if (!journal) throw new Error('Nothing was posted');
  await writeAudit(tx, auth, {
    action,
    entity: 'journal_entries',
    entityId: journal.id,
    after: { number: journal.number, date: journal.date, memo: journal.memo },
  });
  return { status: 201, body: journal };
}

export function registerJournals(root: FastifyInstance, db: Database): void {
  const app = root.withTypeProvider<ZodTypeProvider>();

  app.get(
    `${API_PREFIX}/journals`,
    {
      config: { access: 'manage_accounting' },
      schema: {
        querystring: datedQuerySchema,
        response: { 200: listResponseSchema(journalSchema) },
      },
    },
    async (request) => {
      const { query } = request;
      const rows = await withTenant(db, requireAuth(request).tenantId, (tx) =>
        listJournals(tx, query),
      );
      return toPage(rows, query.limit, (journal) => journal.id);
    },
  );

  // A manual journal is posted at once. It is stored only as a journal entry, which has no drafts.
  app.post(
    `${API_PREFIX}/journals`,
    {
      config: { access: 'manage_accounting' },
      schema: {
        headers: idempotencyHeadersSchema,
        body: createJournalSchema,
        response: { 201: journalSchema },
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const { date, memo, lines } = request.body;
      const { body } = await runOnce(db, request, async (tx) => {
        const { decimals } = await loadTenantSettings(tx, auth.tenantId);
        let difference = new Decimal(0);
        for (const { debit, credit } of lines) {
          assertDecimals(debit, decimals);
          assertDecimals(credit, decimals);
          difference = difference.plus(debit).minus(credit);
        }
        if (!difference.isZero()) {
          throw new AppError('business_rule', 'Debits and credits must be equal', {
            code: 'unbalanced',
          });
        }
        const number = await newNumber(tx, auth, date);
        const source = { id: randomUUID(), date, number, ...(memo && { memo }) };
        return finish(tx, auth, 'post', await post(tx, auth, 'manual_journal', { lines }, source));
      });
      return reply.status(201).send(body);
    },
  );

  app.post(
    `${API_PREFIX}/journals/:id/reverse`,
    {
      config: { access: 'manage_accounting' },
      schema: {
        params: idParams,
        headers: idempotencyHeadersSchema,
        body: reverseSchema,
        response: { 201: journalSchema },
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request);
      const { body } = await runOnce(db, request, async (tx) => {
        const source = await getJournalSource(tx, request.params.id);
        if (!source) throw new AppError('not_found', 'Journal entry not found');
        // Reversing only the journal of a document would leave the document wrong.
        if (source.type !== 'manual_journal') {
          throw new AppError('business_rule', 'Reverse the document that posted this entry', {
            code: 'not_reversible',
          });
        }
        const { today } = await loadTenantSettings(tx, auth.tenantId);
        const date = request.body.date ?? (today > source.date ? today : source.date);
        // Entries from before manual journals had numbers are named by their date.
        const memo = `Reversal of ${source.number ?? `the manual journal of ${source.date}`}`;
        const number = await newNumber(tx, auth, date);
        const id = await reverse(tx, auth, 'manual_journal', source.id, { date, memo, number });
        return finish(tx, auth, 'reverse', id);
      });
      return reply.status(201).send(body);
    },
  );
}
