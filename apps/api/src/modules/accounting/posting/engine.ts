import { accountRoles, accounts, periods, type Transaction } from '@pos/db';
import { journalEntries, journalLines } from '@pos/db/journal';
import { Decimal, type AccountRole } from '@pos/shared';
import { and, asc, eq, gte, lte } from 'drizzle-orm';
import type { Auth } from '../../../app.ts';
import { AppError, onDuplicate } from '../../../errors.ts';
import { loadTenantSettings } from '../../tenancy/settings.ts';
import {
  buildLines,
  RULE_VERSION,
  type EventType,
  type PostingEvents,
  type Target,
} from './rules.ts';

interface ResolvedLine {
  accountId: string;
  debit: Decimal;
  credit: Decimal;
  customerId?: string | null | undefined;
  supplierId?: string | null | undefined;
}

/** Whose receivable or payable the event changes. */
interface Partner {
  customerId?: string;
  supplierId?: string;
}

interface Entry {
  date: string;
  sourceType: string;
  sourceId: string;
  ruleVersion: number;
  isClosing?: boolean;
  number?: string | undefined;
  memo?: string | undefined;
}

/** Works out the lines of an event. Throws if an account does not fit the rule. */
async function prepare<T extends EventType>(
  tx: Transaction,
  auth: Auth,
  type: T,
  event: PostingEvents[T],
  { customerId, supplierId }: Partner = {},
) {
  const settings = await loadTenantSettings(tx, auth.tenantId);
  const resolve = await accountResolver(tx);
  const lines = buildLines(type, event).map(({ target, debit, credit }): ResolvedLine => {
    // Rounding is the job of the caller, who also stores the amount on the document.
    if (debit.plus(credit).decimalPlaces() > settings.decimals) {
      throw new Error(`Amounts of ${type} must be rounded to ${settings.decimals} decimals`);
    }
    return {
      accountId: resolve(target),
      debit,
      credit,
      ...(target === 'AR' && { customerId }),
      ...(target === 'AP' && { supplierId }),
    };
  });
  return { settings, lines };
}

/** Checks an event as `post` does, but saves nothing. Use it when a draft is saved. */
export async function checkEvent<T extends EventType>(
  tx: Transaction,
  auth: Auth,
  type: T,
  event: PostingEvents[T],
): Promise<void> {
  await prepare(tx, auth, type, event);
}

/**
 * Posts one business event, in the transaction that saves its document and stock movement.
 * The date defaults to today in the tenant's time zone. Returns the entry ID, or null when all
 * amounts are zero and there is nothing to post.
 */
export async function post<T extends EventType>(
  tx: Transaction,
  auth: Auth,
  type: T,
  event: PostingEvents[T],
  source: { id: string; date?: string; memo?: string; number?: string } & Partner,
): Promise<string | null> {
  const { settings, lines } = await prepare(tx, auth, type, event, source);
  if (lines.length === 0) return null;
  return insertEntry(tx, auth, lines, {
    date: source.date ?? settings.today,
    sourceType: type,
    sourceId: source.id,
    ruleVersion: RULE_VERSION,
    isClosing: type === 'year_end',
    memo: source.memo,
    number: source.number,
  });
}

/**
 * Posts the exact opposite of an event's entry. Because a source has one entry of each type, it
 * can be reversed only once. Returns null when the event posted nothing.
 */
export async function reverse(
  tx: Transaction,
  auth: Auth,
  type: EventType,
  sourceId: string,
  options: { date?: string; memo?: string; number?: string } = {},
): Promise<string | null> {
  const [original] = await tx
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.sourceType, type), eq(journalEntries.sourceId, sourceId)));
  if (!original) return null;

  const date = options.date ?? (await loadTenantSettings(tx, auth.tenantId)).today;
  if (date < original.entryDate) {
    throw new AppError('business_rule', 'A reversal cannot be dated before the original', {
      code: 'invalid_date',
    });
  }
  const lines = await tx
    .select()
    .from(journalLines)
    .where(eq(journalLines.entryId, original.id))
    .orderBy(asc(journalLines.lineNo));
  // Accounts are not checked again: a reversal must work even if one was deactivated since.
  return onDuplicate(
    'This was already reversed',
    insertEntry(
      tx,
      auth,
      lines.map(({ accountId, debit, credit, customerId, supplierId }) => ({
        accountId,
        customerId,
        supplierId,
        debit: new Decimal(credit),
        credit: new Decimal(debit),
      })),
      {
        date,
        sourceType: `${type}_reversal`,
        sourceId,
        ruleVersion: original.ruleVersion,
        isClosing: original.isClosing,
        memo: options.memo,
        number: options.number,
      },
    ),
  );
}

type ChosenTarget = Exclude<Target, string>;

/** Loads the chart of accounts and returns a function that finds the account for a target. */
async function accountResolver(tx: Transaction): Promise<(target: Target) => string> {
  const chart = await tx
    .select({
      id: accounts.id,
      name: accounts.name,
      parentId: accounts.parentId,
      type: accounts.type,
      active: accounts.active,
      isControl: accounts.isControl,
      role: accountRoles.role,
    })
    .from(accounts)
    .leftJoin(accountRoles, eq(accountRoles.accountId, accounts.id));
  const byId = new Map(chart.map((account) => [account.id, account]));
  const byRole = new Map(chart.map((account) => [account.role, account.id]));

  /** The role of an account, or of the nearest account above it that has one. */
  const roleOf = (id: string | null): AccountRole | null => {
    const account = id === null ? undefined : byId.get(id);
    return account ? (account.role ?? roleOf(account.parentId)) : null;
  };

  const fits = (account: (typeof chart)[number], allowed: ChosenTarget['allowed']): boolean => {
    if (allowed === 'non_control') return !account.isControl;
    const role = roleOf(account.id);
    if (allowed === 'result') {
      return ['revenue', 'expense'].includes(account.type) || role === 'DRAWINGS';
    }
    return allowed === 'operating_expense'
      ? account.type === 'expense' && (role === null || role === 'OPEX')
      : role !== null && allowed.includes(role);
  };

  return (target) => {
    if (typeof target === 'string') {
      const id = byRole.get(target);
      if (!id) throw new Error(`No account has the role ${target}`);
      return id;
    }
    const account = byId.get(target.accountId);
    // The close also empties an account that was deactivated since.
    const usable = account && (account.active || target.allowed === 'result');
    if (!usable || !fits(account, target.allowed)) {
      throw new AppError(
        'business_rule',
        account ? `${account.name} cannot be used here` : 'The account does not exist',
        { code: 'invalid_account' },
      );
    }
    return account.id;
  };
}

async function insertEntry(
  tx: Transaction,
  auth: Auth,
  lines: ResolvedLine[],
  { date, ...entry }: Entry,
): Promise<string> {
  const { goLiveDate } = await loadTenantSettings(tx, auth.tenantId);
  if (goLiveDate && date < goLiveDate) {
    // The opening balances contain everything before that day already.
    throw new AppError('business_rule', `The books start on ${goLiveDate}, when you went live`, {
      code: 'before_go_live',
    });
  }
  const [period] = await tx
    .select()
    .from(periods)
    .where(and(lte(periods.startsOn, date), gte(periods.endsOn, date)))
    // Held until the entry is saved, so the period cannot close in between.
    .for('share');
  if (period?.status !== 'open') {
    throw new AppError(
      'business_rule',
      `${date} is not in an open accounting period`,
      { code: 'period_closed' },
    );
  }

  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  const [created] = await tx
    .insert(journalEntries)
    .values({ ...owned, ...entry, entryDate: date, periodId: period.id })
    .returning({ id: journalEntries.id });
  if (!created) throw new Error('Journal entry was not created');
  await tx.insert(journalLines).values(
    lines.map(({ accountId, debit, credit, customerId, supplierId }, index) => ({
      ...owned,
      entryId: created.id,
      lineNo: index + 1,
      accountId,
      debit: debit.toFixed(4),
      credit: credit.toFixed(4),
      customerId,
      supplierId,
    })),
  );
  return created.id;
}
