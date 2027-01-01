import { alerts, withTenant, type Database, type Transaction } from '@pos/db';
import {
  ALERT_ACCESS,
  alertKindSchema,
  alertSchema,
  alertsQuerySchema,
  API_PREFIX,
  can,
  listResponseSchema,
  type AlertKind,
} from '@pos/shared';
import { and, desc, eq, inArray, isNotNull, isNull, lt, notInArray, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { requireAuth } from '../../access.ts';
import type { Auth } from '../../app.ts';
import { toPage } from '../../list.ts';

export interface Problem {
  /** What it is about, such as the name of a check. One alert is open for each at a time. */
  subject: string;
  message: string;
}

const isOpen = (kind: AlertKind) => and(eq(alerts.kind, kind), isNull(alerts.resolvedAt));

/** Opens alerts, or updates those that are open already. Returns the new ones. */
export async function openAlerts(tx: Transaction, auth: Auth, kind: AlertKind, problems: Problem[]): Promise<string[]> {
  const open = await tx
    .select({ id: alerts.id, subject: alerts.subject, message: alerts.message })
    .from(alerts)
    .where(isOpen(kind));
  const known = new Map(open.map((alert) => [alert.subject, alert]));
  const added: string[] = [];
  for (const { subject, message } of problems) {
    const alert = known.get(subject);
    if (!alert) {
      const [created] = await tx
        .insert(alerts)
        .values({ tenantId: auth.tenantId, createdBy: auth.userId, kind, subject, message })
        .returning({ id: alerts.id });
      if (created) added.push(created.id);
    } else if (alert.message !== message) {
      await tx.update(alerts).set({ message }).where(eq(alerts.id, alert.id));
    }
  }
  return added;
}

/** Resolves the alerts of a kind: only of one subject, or of all subjects that are no problem now. */
export async function resolveAlerts(
  tx: Transaction,
  kind: AlertKind,
  which: { subject: string } | { except: Problem[] },
): Promise<void> {
  await tx
    .update(alerts)
    .set({ resolvedAt: sql`now()` })
    .where(
      and(
        isOpen(kind),
        'subject' in which
          ? eq(alerts.subject, which.subject)
          : notInArray(alerts.subject, which.except.map(({ subject }) => subject)),
      ),
    );
}

/** The messages of those alerts that are still open. */
export async function openMessages(tx: Transaction, ids: string[]): Promise<string[]> {
  const rows = await tx
    .select({ message: alerts.message })
    .from(alerts)
    .where(and(inArray(alerts.id, ids), isNull(alerts.resolvedAt)))
    .orderBy(alerts.id);
  return rows.map(({ message }) => message);
}

export function registerAlerts(root: FastifyInstance, db: Database): void {
  root.withTypeProvider<ZodTypeProvider>().get(
    `${API_PREFIX}/alerts`,
    {
      // Each role sees only the kinds that concern it.
      config: { access: 'view_operations' },
      schema: { querystring: alertsQuerySchema, response: { 200: listResponseSchema(alertSchema) } },
    },
    async (request) => {
      const { tenantId, role } = requireAuth(request);
      const { cursor, limit, state } = request.query;
      const kinds = alertKindSchema.options.filter((kind) => can(role, ALERT_ACCESS[kind]));
      const rows = await withTenant(db, tenantId, (tx) =>
        tx
          .select()
          .from(alerts)
          .where(
            and(
              inArray(alerts.kind, kinds),
              state === 'open' ? isNull(alerts.resolvedAt) : isNotNull(alerts.resolvedAt),
              cursor ? lt(alerts.id, cursor) : undefined,
            ),
          )
          .orderBy(desc(alerts.id))
          .limit(limit + 1),
      );
      const list = rows.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
        resolvedAt: row.resolvedAt?.toISOString() ?? null,
      }));
      return toPage(list, limit, ({ id }) => id);
    },
  );
}
