import {
  Decimal,
  journalSchema,
  listResponseSchema,
  MONEY_KIND_ACCOUNTS,
  moneyEntrySchema,
  moneyKindSchema,
  periodSchema,
  type Account,
  type MoneyEntry,
  type MoneyKind,
  type Period,
} from '@pos/shared';
import { useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { accountsUnder, capitalize, eventName, loadAccounts, Messages, text } from './accounting-setup.tsx';
import { AMOUNT_PATTERN, AMOUNT_TITLE, isAmount, showAmount, showDate, toAmount, today, trimAmount } from './amounts.ts';
import { api } from './api.ts';
import { loadUnpaidTax } from './closing.tsx';
import { locale, noteText, rich, t, term } from './language.ts';
import { SupplierSelect } from './purchasing.tsx';
import { loadOpenInvoices } from './receivables.tsx';
import { loadAll, loadFirst, useRecords } from './records.ts';
import { DocumentState, More, Status } from './ui.tsx';

const periodList = listResponseSchema(periodSchema);
const moneyEntryList = listResponseSchema(moneyEntrySchema);
const journalList = listResponseSchema(journalSchema);

const loadPeriods = () => loadAll('/periods', periodList);
/** A list that grows, together with the accounts it refers to. */
async function loadWithAccounts<T>(list: Promise<{ items: T[]; hasMore: boolean }>) {
  const [{ items, hasMore }, accounts] = await Promise.all([list, loadAccounts()]);
  return { items, hasMore, accounts };
}

const PAGE = 50;
const accountLabel = ({ code, name }: Account) => `${code} ${name}`;

function AccountOptions({ accounts }: { accounts: Account[] }) {
  return accounts.map((account) => (
    <option key={account.id} value={account.id}>{accountLabel(account)}</option>
  ));
}

export const confirmReversal = () =>
  window.confirm(t`Reverse this entry? This posts the opposite entry and cannot be undone.`);

// --- Periods

/** The month that is `offset` months after a date, as 2027-01. */
function monthFrom(date: string, offset: number): string {
  const [year = 0, month = 0] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1 + offset, 1)).toISOString().slice(0, 7);
}
const monthFormat = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' });
const showMonth = (date: string) => monthFormat.format(new Date(date));

export function Periods() {
  const { busy, error, notice, data: periods, change } = useRecords(loadPeriods);
  const newest = periods?.[0]?.startsOn;
  const oldest = periods?.at(-1)?.startsOn;

  const add = (month: string) => {
    change(async () => {
      await api('/periods', periodSchema, { method: 'POST', body: { month } });
      return t`Opened ${showMonth(month)}`;
    });
  };
  const setStatus = ({ id, startsOn, version }: Period, status: Period['status']) => {
    const reopening = status === 'open';
    const reason = reopening ? window.prompt(t`Why reopen ${showMonth(startsOn)}?`)?.trim() : '';
    if (reopening && !reason) return;
    change(async () => {
      const body = { status, version, ...(reason && { reason }) };
      await api(`/periods/${id}`, periodSchema, { method: 'PATCH', body });
      return t`${showMonth(startsOn)} is ${term(status)}`;
    });
  };
  return (
    <>
      <h1>{t`Periods`}</h1>
      <p>{rich`Entries can only be dated in an open period. New months open by themselves a week early. Close a month once its books are final. ${<Link to="/year-end">{t`Year-end`}</Link>} closes a whole year.`}</p>
      {newest && oldest && (
        <p className="row">
          {[monthFrom(newest, 1), monthFrom(oldest, -1)].map((month) => (
            <button key={month} type="button" disabled={busy} onClick={() => { add(month); }}>
              {t`Open ${showMonth(month)}`}
            </button>
          ))}
        </p>
      )}
      <Messages notice={notice} error={error} />
      <ul className="records" aria-busy={!periods}>
        {periods?.map((period) => {
          const { id, startsOn, status } = period;
          const next = status === 'open' ? 'closed' : 'open';
          const action = status === 'open' ? t`Close ${showMonth(startsOn)}` : t`Reopen ${showMonth(startsOn)}`;
          return (
            <li key={id}>
              <span className="grow">{showMonth(startsOn)}</span>
              <Status tone={status === 'open' ? 'good' : 'quiet'}>{term(status)}</Status>
              <button type="button" disabled={busy} onClick={() => { setStatus(period, next); }}>
                {action}
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}

// --- Money entries

const KIND: Record<MoneyKind, { label: string; from: string; to: string }> = {
  expense: { label: t`Expense`, from: t`Paid from`, to: t`Expense account` },
  cash_transfer: { label: t`Cash transfer`, from: t`From`, to: t`To` },
  capital: { label: t`Owner puts money in`, from: '', to: t`Paid into` },
  drawings: { label: t`Owner takes money out`, from: t`Paid from`, to: '' },
  opening_balance: { label: t`Opening balance`, from: '', to: t`Balance of` },
  supplier_refund: { label: t`Supplier pays back a credit`, from: '', to: t`Paid into` },
  bad_debt: { label: t`Bad debt, an invoice that will not be paid`, from: '', to: '' },
  tax_payment: { label: t`Payment of settled tax`, from: t`Paid from`, to: '' },
};

/** Expense accounts, except the system ones that only automatic posting uses. */
export function expenseAccounts(accounts: Account[]): Account[] {
  const byId = new Map(accounts.map((account) => [account.id, account]));
  // As in the posting engine, an account counts as the nearest one above it with a role.
  const roleOf = ({ role, parentId }: Account): Account['role'] => {
    const parent = parentId ? byId.get(parentId) : undefined;
    return role ?? (parent ? roleOf(parent) : null);
  };
  return accounts.filter(
    (account) =>
      account.active && account.type === 'expense' && [null, 'OPEX'].includes(roleOf(account)),
  );
}

function InvoiceSelect({ selected }: { selected: string }) {
  const { error, data } = useRecords(loadOpenInvoices);
  return (
    <label>
      {t`Invoice`}
      {/* Keyed, because the choice can only be shown once the list is there. */}
      <select key={data ? 'ready' : 'loading'} name="sale" defaultValue={selected} required>
        <option value="">{error ?? t`Choose an invoice`}</option>
        {data?.map(({ id, number, customerName, openAmount }) => (
          <option key={id} value={id}>{t`${number} ${customerName}, ${showAmount(openAmount)} open`}</option>
        ))}
      </select>
    </label>
  );
}

function TaxSelect({ selected }: { selected: string }) {
  const { error, data } = useRecords(loadUnpaidTax);
  return (
    <label>
      {t`Tax settlement`}
      {/* Keyed, because the choice can only be shown once the list is there. */}
      <select key={data ? 'ready' : 'loading'} name="tax" defaultValue={selected} required>
        <option value="">{error ?? t`Choose a settlement`}</option>
        {data?.map(({ id, number, due, paid }) => (
          <option key={id} value={id}>{t`${number}, ${showAmount(new Decimal(due).minus(paid).toFixed())} to pay`}</option>
        ))}
      </select>
    </label>
  );
}

function MoneyEntryForm(props: {
  accounts: Account[];
  /** The draft to edit, or null for a new entry. */
  draft: MoneyEntry | null;
  /** The settlement whose tax a new entry pays. */
  payTax: string | null;
  busy: boolean;
  onSave: (body: object) => void;
  onCancel: () => void;
}) {
  const { accounts, draft, payTax, busy, onSave, onCancel } = props;
  const [kind, setKind] = useState<MoneyKind>(draft?.kind ?? (payTax ? 'tax_payment' : 'expense'));
  const { from, to } = MONEY_KIND_ACCOUNTS[kind];
  // The server dates it at go-live.
  const isOpening = kind === 'opening_balance';
  // Tax is paid from a bank account.
  const money = accountsUnder(kind === 'tax_payment' ? ['BANK'] : ['CASH', 'BANK'], accounts);
  return (
    <form
      className="row"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        onSave({
          kind,
          docDate: isOpening ? today() : text(form, 'docDate'),
          amount: toAmount(text(form, 'amount')),
          fromAccountId: from ? text(form, 'from') : null,
          toAccountId: to ? text(form, 'to') : null,
          supplierId: kind === 'supplier_refund' ? text(form, 'supplier') : null,
          saleId: kind === 'bad_debt' ? text(form, 'sale') : null,
          ...(kind === 'tax_payment' && { taxSettlementId: text(form, 'tax') }),
          note: text(form, 'note'),
        });
      }}
    >
      <label>
        {t`Kind`}
        <select value={kind} onChange={(event) => { setKind(moneyKindSchema.parse(event.target.value)); }}>
          {moneyKindSchema.options.map((option) => (
            <option key={option} value={option}>{KIND[option].label}</option>
          ))}
        </select>
      </label>
      {!isOpening && (
        <label>
          {t`Date`}
          <input name="docDate" type="date" defaultValue={draft?.docDate ?? today()} required />
        </label>
      )}
      <label>
        {t`Amount`}
        <input
          name="amount"
          inputMode="decimal"
          pattern={AMOUNT_PATTERN}
          title={AMOUNT_TITLE}
          defaultValue={draft ? trimAmount(draft.amount) : ''}
          required
        />
      </label>
      {kind === 'bad_debt' && <InvoiceSelect selected={draft?.saleId ?? ''} />}
      {kind === 'tax_payment' && <TaxSelect selected={draft?.taxSettlementId ?? payTax ?? ''} />}
      {kind === 'supplier_refund' && <SupplierSelect selected={draft?.supplierId ?? undefined} />}
      {from && (
        <label key={`from ${kind === 'tax_payment'}`}>
          {KIND[kind].from}
          <select name="from" defaultValue={draft?.fromAccountId ?? ''} required>
            <option value="">{t`Choose an account`}</option>
            <AccountOptions accounts={money} />
          </select>
        </label>
      )}
      {to && (
        // Keyed by kind, because an expense offers other accounts.
        <label key={kind}>
          {KIND[kind].to}
          <select name="to" defaultValue={draft?.toAccountId ?? ''} required>
            <option value="">{t`Choose an account`}</option>
            <AccountOptions accounts={kind === 'expense' ? expenseAccounts(accounts) : money} />
          </select>
        </label>
      )}
      <label>
        {t`Note`}
        <input name="note" maxLength={500} defaultValue={draft?.note ?? ''} />
      </label>
      <button disabled={busy}>{t`Save draft`}</button>
      {draft && <button type="button" onClick={onCancel}>{t`Cancel editing`}</button>}
      {isOpening && <small>{t`Dated on the go-live date, which is set under Opening balances.`}</small>}
    </form>
  );
}

export function MoneyEntries() {
  const [params] = useSearchParams();
  const [count, setCount] = useState(PAGE);
  const load = useMemo(
    () => () => loadWithAccounts(loadFirst('/money-entries', moneyEntryList, count)),
    [count],
  );
  const { busy, error, notice, data, change } = useRecords(load);
  const [draft, setDraft] = useState<MoneyEntry | null>(null);
  // Changes after each save, which empties the form.
  const [saves, setSaves] = useState(0);
  const labels = new Map(data?.accounts.map((account) => [account.id, accountLabel(account)]));
  const accountName = (id: string | null) => (id && labels.get(id)) ?? '';

  const describe = ({ kind, fromAccountId, toAccountId, saleNumber, taxSettlementNumber, note }: MoneyEntry) =>
    [
      kind === 'bad_debt' ? t`Bad debt` : KIND[kind].label,
      saleNumber,
      taxSettlementNumber,
      [accountName(fromAccountId), accountName(toAccountId)].filter(Boolean).join(' → '),
      noteText(note),
    ]
      .filter(Boolean)
      .join(', ');
  const startOver = () => {
    setDraft(null);
    setSaves((n) => n + 1);
  };
  // The key stays the same when the same action is retried, so nothing is posted twice.
  const act = ({ id, version }: MoneyEntry, action: 'post' | 'reverse') => {
    change(async () => {
      const entry = await api(`/money-entries/${id}/${action}`, moneyEntrySchema, {
        method: 'POST',
        body: action === 'post' ? { version } : {},
        idempotencyKey: `${action}-${id}-${version}`,
      });
      return t`Posted ${entry.number ?? ''}`;
    }, () => { if (draft?.id === id) startOver(); });
  };

  return (
    <>
      <h1>{t`Money entries`}</h1>
      <p>{t`Save a draft, check it, then post it. A posted entry can only be reversed.`}</p>
      <h2>{draft ? t`Edit the draft` : t`New entry`}</h2>
      {data && (
        <MoneyEntryForm
          key={`${draft?.id ?? 'new'} ${draft?.version ?? 0} ${saves}`}
          accounts={data.accounts}
          draft={draft}
          payTax={saves ? null : params.get('pay-tax')}
          busy={busy}
          onCancel={startOver}
          onSave={(body) => {
            change(async () => {
              await (draft
                ? api(`/money-entries/${draft.id}`, moneyEntrySchema, {
                    method: 'PATCH',
                    body: { ...body, version: draft.version },
                  })
                : api('/money-entries', moneyEntrySchema, { method: 'POST', body }));
              return t`Draft saved`;
            }, startOver);
          }}
        />
      )}
      <Messages notice={notice} error={error} />
      <ul className="records docs" aria-busy={!data}>
        {data?.items.map((entry) => {
          const { id, number, status, docDate, amount, reversesId } = entry;
          const name = number ?? t`draft of ${showAmount(amount)}`;
          return (
            <li key={id}>
              <span className="grow">
                {number && <strong>{number}</strong>} {describe(entry)}
              </span>
              <small>{showDate(docDate)}</small>
              <DocumentState status={status} />
              <strong>{showAmount(amount)}</strong>
              <span className="actions">
                {status === 'draft' && (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={t`Edit ${name}`}
                      onClick={() => { setDraft(entry); }}
                    >
                      {t`Edit`}
                    </button>
                    <button
                      type="button"
                      className="next"
                      disabled={busy}
                      aria-label={t`Post ${name}`}
                      onClick={() => { act(entry, 'post'); }}
                    >
                      {t`Post`}
                    </button>
                  </>
                )}
                {status === 'posted' && !reversesId && (
                  <button
                    type="button"
                    className="undo"
                    disabled={busy}
                    aria-label={t`Reverse ${name}`}
                    onClick={() => { if (confirmReversal()) act(entry, 'reverse'); }}
                  >
                    {t`Reverse`}
                  </button>
                )}
              </span>
            </li>
          );
        })}
      </ul>
      <More show={data?.hasMore} busy={busy} onMore={() => { setCount(count + PAGE); }} />
    </>
  );
}

// --- Journals

interface DraftLine {
  key: number;
  accountId: string;
  debit: string;
  credit: string;
}
const emptyLine = (key: number): DraftLine => ({ key, accountId: '', debit: '', credit: '' });

/** Adds up one side. Null while something typed is not an amount yet. */
function sum(lines: DraftLine[], side: 'debit' | 'credit'): Decimal | null {
  let total = new Decimal(0);
  for (const line of lines) {
    const amount = toAmount(line[side]);
    if (amount === '') continue;
    if (!isAmount(amount)) return null;
    total = total.plus(amount);
  }
  return total;
}

function JournalForm(props: {
  accounts: Account[];
  busy: boolean;
  onSave: (body: object, idempotencyKey: string) => void;
}) {
  const { accounts, busy, onSave } = props;
  const [lines, setLines] = useState([emptyLine(0), emptyLine(1)]);
  // One key for as long as this form is shown. A retry after a lost answer cannot post twice.
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const nextKey = useRef(2);
  const usable = accounts.filter(({ active, isControl }) => active && !isControl);
  const [debit, credit] = [sum(lines, 'debit'), sum(lines, 'credit')];
  const balanced = debit && credit && debit.gt(0) && debit.eq(credit);
  const show = (total: Decimal | null) => (total ? showAmount(total.toFixed()) : '?');

  const edit = (key: number, changes: Partial<DraftLine>) => {
    setLines(lines.map((line) => (line.key === key ? { ...line, ...changes } : line)));
  };
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const body = {
          date: text(form, 'date'),
          memo: text(form, 'memo'),
          lines: lines
            .filter((line) => line.accountId || line.debit || line.credit)
            .map((line) => ({
              accountId: line.accountId,
              debit: toAmount(line.debit) || '0',
              credit: toAmount(line.credit) || '0',
            })),
        };
        onSave(body, idempotencyKey);
      }}
    >
      <div className="row">
        <label>
          {t`Date`}
          <input name="date" type="date" defaultValue={today()} required />
        </label>
        <label>
          {t`Memo`}
          <input name="memo" maxLength={500} />
        </label>
      </div>
      <table className="lines">
        <thead>
          <tr><th>{t`Account`}</th><th>{t`Debit`}</th><th>{t`Credit`}</th></tr>
        </thead>
        <tbody>
          {lines.map((line, index) => (
            <tr key={line.key}>
              <td>
                <select
                  aria-label={t`Account of line ${index + 1}`}
                  value={line.accountId}
                  required={index < 2 || line.debit !== '' || line.credit !== ''}
                  onChange={(event) => { edit(line.key, { accountId: event.target.value }); }}
                >
                  <option value="">{t`Choose an account`}</option>
                  <AccountOptions accounts={usable} />
                </select>
              </td>
              {(['debit', 'credit'] as const).map((side) => (
                <td key={side}>
                  <input
                    aria-label={t`${capitalize(term(side))} of line ${index + 1}`}
                    inputMode="decimal"
                    pattern={AMOUNT_PATTERN}
                    title={AMOUNT_TITLE}
                    value={line[side]}
                    // A line has one side, so filling in one empties the other.
                    onChange={(event) => {
                      edit(line.key, { debit: '', credit: '', [side]: event.target.value });
                    }}
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr><th>{t`Total`}</th><td>{show(debit)}</td><td>{show(credit)}</td></tr>
        </tfoot>
      </table>
      <div className="row">
        <button
          type="button"
          onClick={() => { setLines([...lines, emptyLine(nextKey.current++)]); }}
        >
          {t`Add line`}
        </button>
        <button disabled={busy || !balanced}>{t`Post journal`}</button>
        {!balanced && <small>{t`Debits and credits must be equal`}</small>}
      </div>
    </form>
  );
}

export function Journals() {
  const [count, setCount] = useState(PAGE);
  const load = useMemo(
    () => () => loadWithAccounts(loadFirst('/journals', journalList, count)),
    [count],
  );
  const { busy, error, notice, data, change } = useRecords(load);
  const [saves, setSaves] = useState(0);
  const labels = new Map(data?.accounts.map((account) => [account.id, accountLabel(account)]));
  return (
    <>
      <h1>{t`Journals`}</h1>
      <p>
        {t`Every posted event is listed here. Write a manual journal only for events without a screen of their own, such as loans. Control accounts take no manual entries.`}
      </p>
      <h2>{t`New manual journal`}</h2>
      {data && (
        <JournalForm
          key={saves}
          accounts={data.accounts}
          busy={busy}
          onSave={(body, idempotencyKey) => {
            change(async () => {
              await api('/journals', journalSchema, { method: 'POST', body, idempotencyKey });
              return t`Journal posted`;
            }, () => { setSaves(saves + 1); });
          }}
        />
      )}
      <Messages notice={notice} error={error} />
      <ul className="records docs" aria-busy={!data}>
        {data?.items.map(({ id, number, date, sourceType, memo, reversed, lines }) => (
          <li key={id}>
            <span className="grow">
              <strong className="words">{eventName(sourceType)}</strong> {number && <code>{number}</code>} {noteText(memo)}
            </span>
            <small>{showDate(date)}</small>
            {reversed && <DocumentState status="reversed" />}
            <span className="actions">
              {sourceType === 'manual_journal' && !reversed && (
                <button
                  type="button"
                  className="undo"
                  disabled={busy}
                  aria-label={t`Reverse ${number ?? (noteText(memo) || null) ?? t`journal`} of ${showDate(date)}`}
                  onClick={() => {
                    if (!confirmReversal()) return;
                    change(async () => {
                      await api(`/journals/${id}/reverse`, journalSchema, {
                        method: 'POST',
                        body: {},
                        idempotencyKey: `reverse-${id}`,
                      });
                      return t`Journal reversed`;
                    });
                  }}
                >
                  {t`Reverse`}
                </button>
              )}
            </span>
            <table className="lines">
              <thead>
                <tr><th>{t`Account`}</th><th>{t`Debit`}</th><th>{t`Credit`}</th></tr>
              </thead>
              <tbody>
                {lines.map((line, index) => (
                  <tr key={index}>
                    <td>{labels.get(line.accountId)}</td>
                    <td>{/[1-9]/.test(line.debit) && showAmount(line.debit)}</td>
                    <td>{/[1-9]/.test(line.credit) && showAmount(line.credit)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </li>
        ))}
      </ul>
      <More show={data?.hasMore} busy={busy} onMore={() => { setCount(count + PAGE); }} />
    </>
  );
}
