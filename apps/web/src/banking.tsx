import {
  Decimal,
  decimalString,
  listResponseSchema,
  nonNegativeDecimalString,
  paymentMethodSchema,
  reconciliationSchema,
  settlementSchema,
  unreconciledSchema,
  unsettledListSchema,
  type Account,
  type PaymentMethod,
  type Reconciliation,
} from '@pos/shared';
import { useEffect, useMemo, useState } from 'react';
import type { z } from 'zod';
import { accountsUnder, capitalize, loadAccounts, Messages, text } from './accounting-setup.tsx';
import { api } from './api.ts';
import {
  AMOUNT_PATTERN,
  AMOUNT_TITLE,
  confirmReversal,
  showAmount,
  showDate,
  toAmount,
  today,
} from './entries.tsx';
import { useAction } from './form.tsx';
import { loadAll, loadFirst, useRecords } from './records.ts';

const settlementList = listResponseSchema(settlementSchema);
const methodList = listResponseSchema(paymentMethodSchema);
const reconciliationList = listResponseSchema(reconciliationSchema);
const PAGE = 50;

const show = (amount: Decimal) => showAmount(amount.toFixed());
/** Null while what is typed is not an amount. */
const amountOf = (typed: string, schema: z.ZodType<string>) => {
  const parsed = schema.safeParse(toAmount(typed));
  return parsed.success ? new Decimal(parsed.data) : null;
};

/** Loads what a form lists when a choice in it changes. An empty path loads nothing. */
function useLoaded<T extends z.ZodType>(path: string, schema: T) {
  const { busy, error, run } = useAction();
  const [loaded, setLoaded] = useState<{ path: string; data: z.infer<T> } | null>(null);
  useEffect(() => {
    if (!path) return;
    let current = true;
    void run(async () => {
      const data = await api(path, schema);
      // Another choice was made meanwhile.
      if (current) setLoaded({ path, data });
    });
    return () => { current = false; };
    // `run` only reports progress and errors, so it does not decide when to load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, schema]);
  return { busy, error, data: loaded?.path === path ? loaded.data : null };
}

interface Choice {
  id: string;
  label: string;
  date: string;
  amount: string;
}
function ChoiceTable(props: {
  what: string;
  choices: Choice[];
  chosen: Set<string>;
  onChange: (chosen: Set<string>) => void;
}) {
  const { what, choices, chosen, onChange } = props;
  const all = choices.every(({ id }) => chosen.has(id));
  return (
    <div className="scroll">
      <table className="lines choices">
        <thead>
          <tr>
            <th>
              <label className="check">
                <input
                  type="checkbox"
                  checked={all}
                  onChange={() => { onChange(new Set(all ? [] : choices.map(({ id }) => id))); }}
                />
                All {what}
              </label>
            </th>
            <th>Date</th>
            <th>Amount</th>
          </tr>
        </thead>
        <tbody>
          {choices.map(({ id, label, date, amount }) => (
            <tr key={id}>
              <td>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={chosen.has(id)}
                    onChange={({ target }) => {
                      const next = new Set(chosen);
                      if (target.checked) next.add(id);
                      else next.delete(id);
                      onChange(next);
                    }}
                  />
                  {label}
                </label>
              </td>
              <td>{showDate(date)}</td>
              <td>{showAmount(amount)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
const addUp = (choices: Choice[], chosen: Set<string>) =>
  Decimal.sum(0, ...choices.filter(({ id }) => chosen.has(id)).map(({ amount }) => amount));

function BankSelect(props: { accounts: Account[]; value: string; onChange: (id: string) => void }) {
  const { accounts, value, onChange } = props;
  return (
    <label>
      Bank account
      <select value={value} onChange={({ target }) => { onChange(target.value); }}>
        {accounts.map(({ id, code, name }) => <option key={id} value={id}>{code} {name}</option>)}
      </select>
    </label>
  );
}

// --- Settlements

function SettlementForm(props: {
  methods: PaymentMethod[];
  banks: Account[];
  busy: boolean;
  onSave: (body: object) => void;
}) {
  const { methods, banks, busy, onSave } = props;
  const [methodId, setMethodId] = useState(methods[0]?.id ?? '');
  const [bankAccountId, setBank] = useState(banks[0]?.id ?? '');
  const [date, setDate] = useState(today());
  const [chosen, setChosen] = useState(new Set<string>());
  const [arrived, setArrived] = useState('');
  const { error, data } = useLoaded(`/settlements/unsettled?methodId=${methodId}`, unsettledListSchema);

  const choices = (data?.items ?? [])
    .filter(({ docDate }) => docDate <= date)
    .map(({ id, saleNumber, docDate, amount, reference }) => ({
      id,
      label: [saleNumber, reference].filter(Boolean).join(', '),
      date: docDate,
      amount,
    }));
  const gross = addUp(choices, chosen);
  const net = amountOf(arrived, nonNegativeDecimalString);
  const fee = net && gross.minus(net);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (!fee) return;
        onSave({
          methodId,
          bankAccountId,
          date,
          fee: fee.toFixed(),
          paymentIds: choices.filter(({ id }) => chosen.has(id)).map(({ id }) => id),
          note: text(new FormData(event.currentTarget), 'note'),
        });
      }}
    >
      <div className="row">
        <label>
          Payment method
          <select
            value={methodId}
            onChange={({ target }) => { setMethodId(target.value); setChosen(new Set()); }}
          >
            {methods.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        <BankSelect accounts={banks} value={bankAccountId} onChange={setBank} />
        <label>
          Arrived on
          <input
            type="date"
            value={date}
            required
            onChange={({ target }) => { setDate(target.value); }}
          />
        </label>
        <label>
          Note
          <input name="note" maxLength={500} />
        </label>
      </div>
      {error && <p role="alert">{error}</p>}
      {data && choices.length === 0 && (
        <p>
          No payments by {methods.find(({ id }) => id === methodId)?.name} up to this date are waiting
          for a payout.
        </p>
      )}
      {data?.hasMore && <p>Only the oldest {data.items.length} payments are listed. Settle these first.</p>}
      {choices.length > 0 && (
        <>
          <ChoiceTable what="payments" choices={choices} chosen={chosen} onChange={setChosen} />
          <div className="row">
            <p>Chosen: <strong>{show(gross)}</strong></p>
            <label>
              Amount that arrived
              <input
                inputMode="decimal"
                autoComplete="off"
                pattern={AMOUNT_PATTERN}
                title={AMOUNT_TITLE}
                value={arrived}
                required
                onChange={({ target }) => { setArrived(target.value); }}
              />
            </label>
            {fee && chosen.size > 0 && (
              <p>{fee.isNegative() ? `${show(fee.negated())} more than the payments` : `Fee: ${show(fee)}`}</p>
            )}
          </div>
          <button disabled={busy || gross.isZero() || !fee || fee.isNegative()}>Post settlement</button>
        </>
      )}
    </form>
  );
}

export function Settlements() {
  const [count, setCount] = useState(PAGE);
  const load = useMemo(
    () => async () => {
      const [settlements, methods, accounts] = await Promise.all([
        loadFirst('/settlements', settlementList, count),
        loadAll('/payment-methods', methodList),
        loadAccounts(),
      ]);
      return {
        ...settlements,
        // Also a deactivated one, because its last payments still arrive.
        methods: methods.filter(({ kind }) => kind === 'clearing'),
        banks: accountsUnder(['BANK'], accounts),
        accounts: new Map(accounts.map(({ id, code, name }) => [id, `${code} ${name}`])),
      };
    },
    [count],
  );
  const { busy, error, notice, data, change } = useRecords(load);
  // Changes after each save, which empties the form and loads what is left.
  const [saves, setSaves] = useState(0);
  const done = () => { setSaves((n) => n + 1); };
  return (
    <>
      <h1>Settlements</h1>
      <p>
        When a card, e-wallet or QR provider pays out, choose the payments it covers and enter what
        arrived at the bank. The difference is posted as a fee.
      </p>
      {data?.methods.length === 0 && <p>Add a card, e-wallet or QR payment method first.</p>}
      {data && data.methods.length > 0 && (
        <>
          <h2>New settlement</h2>
          <SettlementForm
            key={saves}
            methods={data.methods}
            banks={data.banks}
            busy={busy}
            onSave={(body) => {
              change(async () => {
                const { number } = await api('/settlements', settlementSchema, {
                  method: 'POST',
                  body,
                  idempotencyKey: crypto.randomUUID(),
                });
                return `Posted ${number ?? ''}`;
              }, done);
            }}
          />
        </>
      )}
      <Messages notice={notice} error={error} />
      <ul className="records" aria-busy={!data}>
        {data?.items.map((settlement) => {
          const { id, number, status, docDate, methodName, bankAccountId, gross, fee, net, note } = settlement;
          return (
            <li key={id}>
              <span className="grow">
                <strong>{number}</strong>{' '}
                {[methodName, `to ${data.accounts.get(bankAccountId) ?? ''}`, note].filter(Boolean).join(', ')}
              </span>
              <small>{showDate(docDate)}{status === 'reversed' && ', reversed'}</small>
              <span>{showAmount(gross)} less {showAmount(fee)} fee: <strong>{showAmount(net)}</strong></span>
              {status === 'posted' && !settlement.reversesId && (
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`Reverse ${number ?? ''}`}
                  onClick={() => {
                    if (!confirmReversal()) return;
                    change(async () => {
                      const reversal = await api(`/settlements/${id}/reverse`, settlementSchema, {
                        method: 'POST',
                        body: {},
                        idempotencyKey: `reverse-${id}`,
                      });
                      return `Posted ${reversal.number ?? ''}`;
                    }, done);
                  }}
                >
                  Reverse
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {data?.hasMore && (
        <button type="button" disabled={busy} onClick={() => { setCount(count + PAGE); }}>
          Show more
        </button>
      )}
    </>
  );
}

// --- Bank reconciliation

const SIGNED_PATTERN = String.raw`\s*-?\d{1,15}([.,]\d{1,4})?\s*`;

function ReconciliationForm(props: {
  banks: Account[];
  accountId: string;
  onAccount: (id: string) => void;
  busy: boolean;
  onSave: (body: object) => void;
}) {
  const { banks, accountId, onAccount, busy, onSave } = props;
  const [date, setDate] = useState(today());
  const [typed, setTyped] = useState('');
  const [chosen, setChosen] = useState(new Set<string>());
  const path = date && `/bank-reconciliations/unreconciled?accountId=${accountId}&to=${date}`;
  const { error, data } = useLoaded(path, unreconciledSchema);

  const choices = (data?.items ?? []).map(({ id, sourceType, number, memo, date: day, amount }) => ({
    id,
    label: [capitalize(sourceType.replaceAll('_', ' ')), number, memo].filter(Boolean).join(' '),
    date: day,
    amount,
  }));
  const ticked = addUp(choices, chosen);
  const balance = amountOf(typed, decimalString);
  const difference = data && balance?.minus(data.reconciled).minus(ticked);
  const lineIds = choices.filter(({ id }) => chosen.has(id)).map(({ id }) => id);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSave({ accountId, statementDate: date, statementBalance: toAmount(typed), lineIds });
      }}
    >
      <div className="row">
        <BankSelect
          accounts={banks}
          value={accountId}
          onChange={(id) => { onAccount(id); setChosen(new Set()); }}
        />
        <label>
          Statement date
          <input
            type="date"
            value={date}
            required
            onChange={({ target }) => { setDate(target.value); }}
          />
        </label>
        <label>
          Balance on the statement
          <input
            autoComplete="off"
            pattern={SIGNED_PATTERN}
            title={`${AMOUNT_TITLE}. Start with - if the account is overdrawn`}
            value={typed}
            required
            onChange={({ target }) => { setTyped(target.value); }}
          />
        </label>
      </div>
      {error && <p role="alert">{error}</p>}
      {data && choices.length === 0 && <p>All entries up to this date were on an earlier statement.</p>}
      {data?.hasMore && (
        <p>Only the oldest {data.items.length} entries are listed. Start with an earlier statement.</p>
      )}
      {data && choices.length > 0 && (
        <>
          <ChoiceTable what="entries" choices={choices} chosen={chosen} onChange={setChosen} />
          <dl className="sums">
            <dt>On earlier statements{data.lastDate && `, up to ${showDate(data.lastDate)}`}</dt>
            <dd>{showAmount(data.reconciled)}</dd>
            <dt>Ticked now</dt><dd>{show(ticked)}</dd>
            <dt><strong>Still different from the statement</strong></dt>
            <dd><strong>{difference ? show(difference) : '?'}</strong></dd>
          </dl>
          <button disabled={busy || lineIds.length === 0 || !difference?.isZero()}>Save reconciliation</button>
        </>
      )}
    </form>
  );
}

export function BankReconciliation() {
  const [chosenAccount, setAccount] = useState('');
  const [count, setCount] = useState(PAGE);
  const load = useMemo(
    () => async () => {
      const banks = accountsUnder(['BANK'], await loadAccounts());
      const accountId = chosenAccount || (banks[0]?.id ?? '');
      const path = `/bank-reconciliations?accountId=${accountId}`;
      return { ...(await loadFirst(path, reconciliationList, count)), banks, accountId };
    },
    [chosenAccount, count],
  );
  const { busy, error, notice, data, change } = useRecords(load);
  const [saves, setSaves] = useState(0);
  const done = () => { setSaves((n) => n + 1); };
  // Only the last one can be undone, because later ones build on it.
  const last = data?.items
    .filter(({ undoneAt }) => undoneAt === null)
    .reduce<Reconciliation | null>((a, b) => (a && a.statementDate >= b.statementDate ? a : b), null);
  return (
    <>
      <h1>Bank reconciliation</h1>
      <p>
        Tick every entry that is on the bank statement, until nothing is different. If the statement
        has something that is not listed, such as a bank fee, enter it first as a money entry or
        journal. This changes no balances.
      </p>
      {data && data.banks.length > 0 && (
        <ReconciliationForm
          key={saves}
          banks={data.banks}
          accountId={chosenAccount || data.accountId}
          onAccount={setAccount}
          busy={busy}
          onSave={(body) => {
            change(async () => {
              await api('/bank-reconciliations', reconciliationSchema, {
                method: 'POST',
                body,
                idempotencyKey: crypto.randomUUID(),
              });
              return 'Saved. The entries match the statement';
            }, done);
          }}
        />
      )}
      <Messages notice={notice} error={error} />
      <h2>Statements</h2>
      {data?.items.length === 0 && <p>No statement of this account was reconciled yet.</p>}
      <ul className="records" aria-busy={!data}>
        {data?.items.map(({ id, statementDate, statementBalance, undoneAt, lineCount }) => (
          <li key={id}>
            <span className="grow">
              <strong>{showDate(statementDate)}</strong> {lineCount} {lineCount === 1 ? 'entry' : 'entries'}
              {undoneAt && ', undone'}
            </span>
            <strong>{showAmount(statementBalance)}</strong>
            {id === last?.id && (
              <button
                type="button"
                disabled={busy}
                aria-label={`Undo ${showDate(statementDate)}`}
                onClick={() => {
                  if (!window.confirm('Undo this reconciliation? Its entries can then be ticked again.')) return;
                  change(async () => {
                    await api(`/bank-reconciliations/${id}/undo`, reconciliationSchema, {
                      method: 'POST',
                      idempotencyKey: `undo-${id}`,
                    });
                    return 'The reconciliation was undone';
                  }, done);
                }}
              >
                Undo
              </button>
            )}
          </li>
        ))}
      </ul>
      {data?.hasMore && (
        <button type="button" disabled={busy} onClick={() => { setCount(count + PAGE); }}>
          Show more
        </button>
      )}
    </>
  );
}
