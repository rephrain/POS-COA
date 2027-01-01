import { periods, type Transaction } from '@pos/db';
import { asc, desc, sql } from 'drizzle-orm';
import type { Auth } from '../../app.ts';
import { writeAudit } from '../../audit.ts';
import type { Settings } from '../tenancy/settings.ts';
import { holdPeriods } from './year-closes.ts';

/** A new month opens this many days early, so a day without the worker does not stop a shop. */
const DAYS_AHEAD = 7;

/** Opens the months up to the coming week, without gaps. */
export async function openMonths(tx: Transaction, auth: Auth, { today }: Pick<Settings, 'today'>): Promise<void> {
  await holdPeriods(tx, auth.tenantId);
  const [last] = await tx.select({ endsOn: periods.endsOn }).from(periods).orderBy(desc(periods.endsOn)).limit(1);
  const opened = await tx
    .insert(periods)
    .select(
      sql`SELECT uuidv7(), ${auth.tenantId}::uuid, now(), ${auth.userId}::uuid, 1, m::date,
            (m + interval '1 month - 1 day')::date, 'open', NULL::date
          FROM generate_series(
            coalesce(${last?.endsOn ?? null}::date + 1, date_trunc('month', ${today}::date)::date)::timestamp,
            ${today}::date + ${DAYS_AHEAD}::int, interval '1 month') m`,
    )
    .returning();
  if (opened.length === 0) return;
  await writeAudit(
    tx,
    auth,
    ...opened.map(({ id, startsOn, endsOn }) => ({
      action: 'create', entity: 'periods', entityId: id, after: { startsOn, endsOn },
    })),
  );
}

/** Closes the months whose days of grace are over, counted from their end or from being reopened. */
export async function lockMonths(
  tx: Transaction,
  auth: Auth,
  { today, periodLockDays }: Pick<Settings, 'today' | 'periodLockDays'>,
): Promise<void> {
  if (periodLockDays === null) return;
  await holdPeriods(tx, auth.tenantId);
  const due = await tx
    .select()
    .from(periods)
    .where(
      sql`${periods.status} = 'open'
        AND greatest(${periods.endsOn}, ${periods.reopenedOn}) + ${periodLockDays}::int < ${today}::date`,
    )
    .orderBy(asc(periods.startsOn))
    // Waits for entries that are being posted into them.
    .for('no key update');
  for (const { id, version } of due) {
    await tx
      .update(periods)
      .set({ status: 'closed', version: version + 1 })
      .where(sql`${periods.id} = ${id}`);
    await writeAudit(tx, auth, {
      action: 'update', entity: 'periods', entityId: id,
      before: { status: 'open' }, after: { status: 'closed', periodLockDays },
    });
  }
}
