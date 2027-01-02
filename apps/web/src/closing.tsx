import {
  customerSchema,
  Decimal,
  listResponseSchema,
  nextSettlementSchema,
  openingDebtSchema,
  supplierSchema,
  taxSettlementSchema,
  yearCloseSchema,
  type NextSettlement,
  type OpeningDebt,
  type TaxSettlement,
} from '@pos/shared';
import { useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { Messages, text } from './accounting-setup.tsx';
import { AMOUNT_PATTERN, AMOUNT_TITLE, isAmount, showAmount, showDate, toAmount, today, trimAmount } from './amounts.ts';
import { api } from './api.ts';
import { useAction } from './form.tsx';
import { noteText, rich, t } from './language.ts';
import { loadAll, loadFirst, useRecords } from './records.ts';
import { DocumentState, Empty, More, Status } from './ui.tsx';

const settlementList = listResponseSchema(taxSettlementSchema);
const closeList = listResponseSchema(yearCloseSchema);
const debtList = listResponseSchema(openingDebtSchema);
const customerList = listResponseSchema(customerSchema);
const supplierList = listResponseSchema(supplierSchema);
const PAGE = 50;

const isSet = (amount: string) => /[1-9]/.test(amount);
const isStanding = ({ status, reversesId }: { status: string; reversesId: string | null }) =>
  status === 'posted' && !reversesId;

/**
 * Sends something with a key that stays the same when the same thing is sent again after a lost
 * answer, so nothing is posted twice. After an answer, the same thing is new: it may be repeated on
 * purpose, such as after a reversal.
 */
function useSendOnce() {
  const last = useRef({ body: '', key: '' });
  return async <T,>(body: object, send: (key: string) => Promise<T>): Promise<T> => {
    const same = JSON.stringify(body);
    if (last.current.body !== same) last.current = { body: same, key: crypto.randomUUID() };
    const answer = await send(last.current.key);
    last.current = { body: '', key: '' };
    return answer;
  };
}

function AmountField(props: { label: string; name: string; value?: string; required?: boolean }) {
  const { label, name, value, required = true } = props;
  return (
    <label>
      {label}
      <input name={name} inputMode="decimal" pattern={AMOUNT_PATTERN} title={AMOUNT_TITLE} defaultValue={value} required={required} />
    </label>
  );
}

// --- Tax settlements

export const loadUnpaidTax = async (): Promise<TaxSettlement[]> =>
  (await loadAll('/tax-settlements', settlementList)).filter(
    (tax) => isStanding(tax) && new Decimal(tax.due).gt(tax.paid),
  );

/** The last day of the month before today. */
function lastMonthEnd(): string {
  const [year = 0, month = 0] = today().split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, 0)).toISOString().slice(0, 10);
}

function SettleForm({ next, busy, onSettle }: { next: NextSettlement; busy: boolean; onSettle: (body: object) => void }) {
  const [claimed, setClaimed] = useState(trimAmount(next.input));
  const input = toAmount(claimed);
  const typed = isAmount(input.replace(/^-/, ''));
  const [output, most] = [new Decimal(next.output), new Decimal(next.input)];
  const fits = typed && most.gte(input) && Decimal.min(most, 0).lte(input);
  const due = typed ? output.minus(Decimal.min(input, output)) : null;
  const carried = typed ? most.minus(output.minus(due ?? 0)) : null;
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (fits) onSettle({ to: next.to, output: next.output, input, note: text(new FormData(event.currentTarget), 'note') });
      }}
    >
      <p>
        {rich`From ${showDate(next.from)} to ${showDate(next.to)}. Output tax: ${<strong>{showAmount(next.output)}</strong>}. Input tax on the books: ${<strong>{showAmount(next.input)}</strong>}.`}
      </p>
      <div className="row">
        <label>
          {t`Input tax you claim`}
          <input value={claimed} inputMode="decimal" title={AMOUNT_TITLE} required onChange={({ target }) => { setClaimed(target.value); }} />
        </label>
        <label>
          {t`Note`}
          <input name="note" maxLength={500} />
        </label>
        <button disabled={busy || !fits}>{t`Settle tax`}</button>
      </div>
      {fits && due && carried
        ? <p>{rich`To pay: ${<strong>{showAmount(due.toFixed())}</strong>}. Input tax left for later: ${showAmount(carried.toFixed())}.`}</p>
        : <p>{t`Enter what the tax return claims, at most what is on the books.`}</p>}
    </form>
  );
}

export function TaxSettlements() {
  const [count, setCount] = useState(PAGE);
  const load = useMemo(() => () => loadFirst('/tax-settlements', settlementList, count), [count]);
  const { busy, error, notice, data, change } = useRecords(load);
  const { busy: looking, error: refused, run } = useAction();
  const [next, setNext] = useState<NextSettlement | null>(null);
  const sendOnce = useSendOnce();

  const reverse = ({ id, number, isOpening }: TaxSettlement) => {
    if (!window.confirm(t`Reverse ${number ?? ''}? Its tax is then not settled any more.`)) return;
    change(async () => {
      const path = isOpening ? 'opening-tax' : 'tax-settlements';
      const { number: reversal } = await api(`/${path}/${id}/reverse`, taxSettlementSchema, {
        method: 'POST',
        idempotencyKey: `reverse-${id}`,
      });
      return t`Posted ${reversal ?? ''}`;
    }, () => { setNext(null); });
  };
  return (
    <>
      <h1>{t`Tax settlements`}</h1>
      <p>
        {t`Settle PPN once a month is over and its bills are entered. What you claim lowers the tax to pay, and the rest stays for a later month. Settle December before you close the year.`}
      </p>
      <form
        className="row"
        onSubmit={(event) => {
          event.preventDefault();
          const to = text(new FormData(event.currentTarget), 'to');
          setNext(null);
          void run(async () => { setNext(await api(`/tax-settlements/next?to=${to}`, nextSettlementSchema)); });
        }}
      >
        <label>
          {t`Settle up to`}
          <input name="to" type="date" defaultValue={lastMonthEnd()} required />
        </label>
        <button disabled={busy || looking}>{t`Work out`}</button>
      </form>
      {refused && <p role="alert">{refused}</p>}
      {next && (
        <SettleForm
          key={`${next.to} ${next.output} ${next.input}`}
          next={next}
          busy={busy}
          onSettle={(body) => {
            change(async () => {
              const { number } = await sendOnce(body, (idempotencyKey) =>
                api('/tax-settlements', taxSettlementSchema, { method: 'POST', body, idempotencyKey }),
              );
              return t`Posted ${number ?? ''}`;
            }, () => { setNext(null); });
          }}
        />
      )}
      <Messages notice={notice} error={error} />
      {data?.items.length === 0 && <Empty>{t`No tax was settled yet.`}</Empty>}
      <ul className="records docs" aria-busy={!data}>
        {data?.items.map((tax) => {
          const { id, number, fromDate, toDate, output, input, due, paid, note, isOpening } = tax;
          const left = new Decimal(due).minus(paid);
          return (
            <li key={id}>
              <span className="grow"><strong>{number}</strong> {isOpening ? t`Opening tax` : ''} {noteText(note)}</span>
              <small>{fromDate === toDate ? '' : `${showDate(fromDate)} – `}{showDate(toDate)}</small>
              {tax.status === 'reversed' && <DocumentState status="reversed" />}
              {isStanding(tax) && isSet(due) && left.isZero() && <Status tone="good">{t`Paid`}</Status>}
              <span className="amount">{t`Output ${showAmount(output)}, input ${showAmount(input)}, to pay ${showAmount(due)}`}</span>
              <span className="actions">
                {isStanding(tax) && isSet(due) && !left.isZero() && (
                  <Link to={`/money-entries?pay-tax=${id}`} aria-label={t`Pay ${number ?? ''}`}>
                    {t`Pay ${showAmount(left.toFixed())}`}
                  </Link>
                )}
                {isStanding(tax) && (
                  <button type="button" className="undo" disabled={busy} aria-label={t`Reverse ${number ?? ''}`} onClick={() => { reverse(tax); }}>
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

// --- Year-end

const loadCloses = () => loadAll('/year-closes', closeList);

export function YearEnd() {
  const { busy, error, notice, data: closes, change } = useRecords(loadCloses);
  const sendOnce = useSendOnce();
  const last = closes?.find(isStanding);
  return (
    <>
      <h1>{t`Year-end`}</h1>
      <p>
        {rich`Closing a year moves its result and what the owner took out into Retained Earnings. Reports of the year still show its results. All its ${<Link to="/periods">{t`months`}</Link>} are closed, so enter everything first: the last bills, the stock count and the tax of December.`}
      </p>
      {closes && (
        <form
          key={closes.length}
          className="row"
          onSubmit={(event) => {
            event.preventDefault();
            const year = Number(text(new FormData(event.currentTarget), 'year'));
            if (!window.confirm(t`Close ${year}? Nothing can be entered in ${year} or before after this.`)) return;
            const body = { year };
            change(async () => {
              const { number } = await sendOnce(body, (idempotencyKey) =>
                api('/year-closes', yearCloseSchema, { method: 'POST', body, idempotencyKey }),
              );
              return t`Closed ${year} with ${number ?? ''}`;
            });
          }}
        >
          <label>
            {t`Year`}
            <input
              name="year" type="number" min={2000} max={9998} required
              defaultValue={last ? last.year + 1 : Number(today().slice(0, 4)) - 1}
            />
          </label>
          <button disabled={busy}>{t`Close year`}</button>
        </form>
      )}
      <Messages notice={notice} error={error} />
      <ul className="records docs" aria-busy={!closes}>
        {closes?.map((close) => {
          const { id, number, year, netProfit, drawings, note } = close;
          return (
            <li key={id}>
              <span className="grow"><strong>{year}</strong> {number} {noteText(note)}</span>
              {close.status === 'reversed' && <DocumentState status="reversed" />}
              <span className="amount">
                {netProfit.startsWith('-') ? t`Loss ${showAmount(netProfit.slice(1))}` : t`Profit ${showAmount(netProfit)}`}
                {isSet(drawings) && t`, taken out ${showAmount(drawings)}`}
              </span>
              <span className="actions">
                {id === last?.id && (
                  <button
                    type="button"
                    className="undo"
                    disabled={busy}
                    aria-label={t`Reverse the close of ${year}`}
                    onClick={() => {
                      const reason = window.prompt(t`Why reverse the close of ${year}? Its months stay closed until you reopen them.`)?.trim();
                      if (!reason) return;
                      change(async () => {
                        await sendOnce({ id, reason }, (idempotencyKey) =>
                          api(`/year-closes/${id}/reverse`, yearCloseSchema, { method: 'POST', body: { reason }, idempotencyKey }),
                        );
                        return t`Reversed the close of ${year}`;
                      });
                    }}
                  >
                    {t`Reverse`}
                  </button>
                )}
              </span>
            </li>
          );
        })}
      </ul>
    </>
  );
}

// --- What was open at go-live

const DEBTS = {
  invoices: {
    title: t`Customer invoices`, partner: t`Customer`, field: 'customerId', path: '/customers', list: customerList,
    about: t`What each customer still owes, with one line for each old invoice. Receive the payments as usual.`,
    none: t`There are no opening invoices yet.`, button: t`Post invoice`,
  },
  bills: {
    title: t`Supplier bills`, partner: t`Supplier`, field: 'supplierId', path: '/suppliers', list: supplierList,
    about: t`What you still owe each supplier. Pay them as usual. Leave out goods that are not billed yet, also from the opening stock, and enter those as a goods receipt.`,
    none: t`There are no opening bills yet.`, button: t`Post bill`,
  },
} as const;

export function OpeningDebts({ kind }: { kind: keyof typeof DEBTS }) {
  const { title, partner, field, path, list, about, none, button } = DEBTS[kind];
  const load = useMemo(() => async () => {
    const [debts, partners] = await Promise.all([loadAll(`/opening-${kind}`, debtList), loadAll(path, list)]);
    return { debts, partners: partners.filter(({ active }) => active) };
  }, [kind, path, list]);
  const { busy, error, notice, data, change } = useRecords(load);
  const [saves, setSaves] = useState(0);
  const sendOnce = useSendOnce();

  const reverse = ({ id, number }: OpeningDebt) => {
    if (!window.confirm(t`Reverse ${number ?? ''}? It is then not owed any more.`)) return;
    change(async () => {
      const { number: reversal } = await api(`/opening-${kind}/${id}/reverse`, openingDebtSchema, {
        method: 'POST', idempotencyKey: `reverse-${id}`,
      });
      return t`Posted ${reversal ?? ''}`;
    });
  };
  return (
    <section aria-label={title}>
      <h2>{title}</h2>
      <p>{about}</p>
      {data && (
        <form
          key={saves}
          className="row"
          onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            const body = {
              [field]: text(form, 'partner'),
              amount: toAmount(text(form, 'amount')),
              dueDate: text(form, 'dueDate'),
              [kind === 'bills' ? 'supplierRef' : 'note']: text(form, 'reference'),
            };
            change(async () => {
              const { number } = await sendOnce(body, (idempotencyKey) =>
                api(`/opening-${kind}`, openingDebtSchema, { method: 'POST', body, idempotencyKey }),
              );
              return t`Posted ${number ?? ''}`;
            }, () => { setSaves(saves + 1); });
          }}
        >
          <label>
            {partner}
            <select name="partner" defaultValue="" required>
              <option value="">{t`Choose`}</option>
              {data.partners.map(({ id, code, name }) => <option key={id} value={id}>{code} {name}</option>)}
            </select>
          </label>
          <AmountField label={t`Still open`} name="amount" />
          <label>
            {t`Due date`}
            <input name="dueDate" type="date" required />
          </label>
          <label>
            {t`Old number`}
            <input name="reference" maxLength={100} />
          </label>
          <button disabled={busy}>{button}</button>
        </form>
      )}
      <Messages notice={notice} error={error} />
      {data?.debts.length === 0 && <Empty>{none}</Empty>}
      <ul className="records docs" aria-busy={!data}>
        {data?.debts.map((debt) => (
          <li key={debt.id}>
            <span className="grow"><strong>{debt.number}</strong> {debt.partnerName} {debt.supplierRef} {noteText(debt.note)}</span>
            <small>{t`due ${showDate(debt.dueDate)}`}</small>
            <DocumentState status={debt.status} />
            <strong>{showAmount(debt.total)}</strong>
            <span className="actions">
              {isStanding(debt) && (
                <button type="button" className="undo" disabled={busy} aria-label={t`Reverse ${debt.number ?? ''}`} onClick={() => { reverse(debt); }}>
                  {t`Reverse`}
                </button>
              )}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function OpeningTax() {
  const { busy, error, run } = useAction();
  const [notice, setNotice] = useState<string | null>(null);
  const sendOnce = useSendOnce();
  return (
    <section aria-label={t`Tax`}>
      <h2>{t`Tax`}</h2>
      <p>
        {rich`Only if the company is registered for PPN. ${<Link to="/tax-settlements">{t`Tax settlements`}</Link>} lists it, where it can be reversed.`}
      </p>
      <form
        className="row"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const fields = new FormData(form);
          const amount = (name: string) => toAmount(text(fields, name)) || '0';
          const body = { output: amount('output'), input: amount('input'), due: amount('due') };
          setNotice(null);
          void run(async () => {
            const { number } = await sendOnce(body, (idempotencyKey) =>
              api('/opening-tax', taxSettlementSchema, { method: 'POST', body, idempotencyKey }),
            );
            form.reset();
            setNotice(t`Posted ${number ?? ''}`);
          });
        }}
      >
        <AmountField label={t`Output tax, not settled yet`} name="output" required={false} />
        <AmountField label={t`Input tax, not claimed yet`} name="input" required={false} />
        <AmountField label={t`Settled tax, not paid yet`} name="due" required={false} />
        <button disabled={busy}>{t`Post tax`}</button>
      </form>
      <Messages notice={notice} error={error} />
    </section>
  );
}
