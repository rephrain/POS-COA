import {
  balanceSheetSchema,
  ledgerSchema,
  profitAndLossSchema,
  trialBalanceSchema,
  type Account,
  type Ledger,
  type ReportSection,
} from '@pos/shared';
import { useMemo, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { capitalize, loadAccounts, text } from './accounting-setup.tsx';
import { api } from './api.ts';
import { showAmount, showDate, today } from './entries.tsx';
import { useRecords } from './records.ts';

const PAGE = 200;
const REPORTS = [
  ['/reports/profit-and-loss', 'Profit and loss'],
  ['/reports/balance-sheet', 'Balance sheet'],
  ['/reports/trial-balance', 'Trial balance'],
  ['/reports/ledger', 'General ledger'],
] as const;

/** The days of a report are in the address, so going back shows the same report again. */
function useDays(firstDay: string) {
  const [params, setParams] = useSearchParams();
  const to = params.get('to') ?? today();
  return { from: params.get('from') ?? firstDay, to, params, setParams };
}

function Frame(props: { title: string; children: ReactNode }) {
  return (
    <>
      <nav className="row" aria-label="Reports">
        {REPORTS.map(([path, name]) =>
          name === props.title
            ? <span key={path} aria-current="page">{name}</span>
            : <Link key={path} to={path}>{name}</Link>,
        )}
      </nav>
      <h1>{props.title}</h1>
      {props.children}
    </>
  );
}

function Days(props: { from?: string; to: string; onShow: (form: FormData) => void; children?: ReactNode }) {
  const { from, to, onShow, children } = props;
  return (
    <form
      className="row"
      // Keyed, because the address can change without this form.
      key={`${from ?? ''} ${to}`}
      onSubmit={(event) => {
        event.preventDefault();
        onShow(new FormData(event.currentTarget));
      }}
    >
      {children}
      {from !== undefined && (
        <label>
          From
          <input name="from" type="date" defaultValue={from} required />
        </label>
      )}
      <label>
        {from === undefined ? 'At the end of' : 'To'}
        <input name="to" type="date" defaultValue={to} required />
      </label>
      <button>Show</button>
    </form>
  );
}

/** Loads one report. Key it by its path, so an old report never stands under new dates. */
function Report<T>(props: { load: () => Promise<T>; children: (data: T) => ReactNode }) {
  const { error, data } = useRecords(props.load);
  if (error) return <p role="alert">{error}</p>;
  return data ? props.children(data) : <p aria-busy>Loading…</p>;
}

const ledgerPath = (id: string, from: string, to: string) =>
  `/reports/ledger?${new URLSearchParams({ accountId: id, from, to }).toString()}`;

function Section(props: { title: string; section: ReportSection; total: string; from: string; to: string }) {
  const { title, section, total, from, to } = props;
  return (
    <>
      <tr><th colSpan={2}>{title}</th></tr>
      {section.accounts.map(({ id, code, name, amount }) => (
        <tr key={id}>
          <td><Link to={ledgerPath(id, from, to)}>{code} {name}</Link></td>
          <td>{showAmount(amount)}</td>
        </tr>
      ))}
      <Total name={total} amount={section.total} />
    </>
  );
}
const Total = ({ name, amount }: { name: string; amount: string }) => (
  <tr className="sum"><th>{name}</th><td>{showAmount(amount)}</td></tr>
);
const isSet = (amount: string) => /[1-9]/.test(amount);

export function ProfitAndLossReport() {
  const { from, to, setParams } = useDays(`${today().slice(0, 7)}-01`);
  const path = `/reports/profit-and-loss?${new URLSearchParams({ from, to }).toString()}`;
  const load = useMemo(() => () => api(path, profitAndLossSchema), [path]);
  return (
    <Frame title="Profit and loss">
      <Days from={from} to={to} onShow={(form) => { setParams({ from: text(form, 'from'), to: text(form, 'to') }); }} />
      <Report key={path} load={load}>
        {({ netSales, costOfSales, grossProfit, otherIncome, expenses, netProfit }) => (
          <table className="lines report">
            <tbody>
              <Section title="Sales" section={netSales} total="Net sales" from={from} to={to} />
              <Section title="Cost of sales" section={costOfSales} total="Total cost of sales" from={from} to={to} />
              <Total name="Gross profit" amount={grossProfit} />
              {otherIncome.accounts.length > 0 && (
                <Section title="Other income" section={otherIncome} total="Total other income" from={from} to={to} />
              )}
              <Section title="Expenses" section={expenses} total="Total expenses" from={from} to={to} />
              <Total name={netProfit.startsWith('-') ? 'Net loss' : 'Net profit'} amount={netProfit} />
            </tbody>
          </table>
        )}
      </Report>
    </Frame>
  );
}

export function BalanceSheetReport() {
  const { to, setParams } = useDays('');
  const path = `/reports/balance-sheet?to=${to}`;
  const load = useMemo(() => () => api(path, balanceSheetSchema), [path]);
  const from = `${to.slice(0, 4)}-01-01`;
  return (
    <Frame title="Balance sheet">
      <Days to={to} onShow={(form) => { setParams({ to: text(form, 'to') }); }} />
      <Report key={path} load={load}>
        {(sheet) => (
          <table className="lines report">
            <tbody>
              <Section title="Assets" section={sheet.assets} total="Total assets" from={from} to={to} />
              <Section title="Liabilities" section={sheet.liabilities} total="Total liabilities" from={from} to={to} />
              <tr><th colSpan={2}>Equity</th></tr>
              {sheet.equity.accounts.map(({ id, code, name, amount }) => (
                <tr key={id}>
                  <td><Link to={ledgerPath(id, from, to)}>{code} {name}</Link></td>
                  <td>{showAmount(amount)}</td>
                </tr>
              ))}
              {isSet(sheet.earlierEarnings) && (
                <tr><td>Earnings of earlier years, not closed yet</td><td>{showAmount(sheet.earlierEarnings)}</td></tr>
              )}
              <tr>
                <td>
                  <Link to={`/reports/profit-and-loss?${new URLSearchParams({ from, to }).toString()}`}>
                    Earnings of this year
                  </Link>
                </td>
                <td>{showAmount(sheet.currentYearEarnings)}</td>
              </tr>
              <Total name="Total equity" amount={sheet.totalEquity} />
              <Total name="Total liabilities and equity" amount={sheet.totalLiabilitiesAndEquity} />
            </tbody>
          </table>
        )}
      </Report>
    </Frame>
  );
}

export function TrialBalanceReport() {
  const { to, setParams } = useDays('');
  const path = `/reports/trial-balance?to=${to}`;
  const load = useMemo(() => () => api(path, trialBalanceSchema), [path]);
  return (
    <Frame title="Trial balance">
      <Days to={to} onShow={(form) => { setParams({ to: text(form, 'to') }); }} />
      <Report key={path} load={load}>
        {({ accounts, debit, credit }) => (
          <div className="scroll">
            <table className="lines report">
              <thead><tr><th>Account</th><th>Debit</th><th>Credit</th></tr></thead>
              <tbody>
                {accounts.map((account) => (
                  <tr key={account.id}>
                    <td>
                      <Link to={ledgerPath(account.id, `${to.slice(0, 4)}-01-01`, to)}>{account.code} {account.name}</Link>
                    </td>
                    <td>{isSet(account.debit) && showAmount(account.debit)}</td>
                    <td>{isSet(account.credit) && showAmount(account.credit)}</td>
                  </tr>
                ))}
                <tr className="sum"><th>Total</th><td>{showAmount(debit)}</td><td>{showAmount(credit)}</td></tr>
              </tbody>
            </table>
          </div>
        )}
      </Report>
    </Frame>
  );
}

function LedgerTable({ path, from }: { path: string; from: string }) {
  const [count, setCount] = useState(PAGE);
  const load = useMemo(() => async () => {
    const first = await api(`${path}&limit=${PAGE}`, ledgerSchema);
    let last: Ledger = first;
    const items = [...first.items];
    while (last.nextCursor && items.length < count) {
      last = await api(`${path}&limit=${PAGE}&cursor=${last.nextCursor}`, ledgerSchema);
      items.push(...last.items);
    }
    return { ...first, items, hasMore: last.nextCursor !== null };
  }, [path, count]);
  const { busy, error, data } = useRecords(load);
  if (error) return <p role="alert">{error}</p>;
  if (!data) return <p aria-busy>Loading…</p>;
  return (
    <>
      <div className="scroll">
        <table className="lines ledger">
          <thead><tr><th>Date</th><th>Entry</th><th>Debit</th><th>Credit</th><th>Balance</th></tr></thead>
          <tbody>
            <tr><td>{showDate(from)}</td><td>Opening balance</td><td /><td /><td>{showAmount(data.opening)}</td></tr>
            {data.items.map(({ id, date, sourceType, number, memo, debit, credit, balance }) => (
              <tr key={id}>
                <td>{showDate(date)}</td>
                <td>{capitalize(sourceType.replaceAll('_', ' '))} {number} {memo}</td>
                <td>{isSet(debit) && showAmount(debit)}</td>
                <td>{isSet(credit) && showAmount(credit)}</td>
                <td>{showAmount(balance)}</td>
              </tr>
            ))}
            <tr className="sum">
              <th colSpan={2}>Total and closing balance</th>
              <td>{showAmount(data.debit)}</td><td>{showAmount(data.credit)}</td><td>{showAmount(data.closing)}</td>
            </tr>
          </tbody>
        </table>
      </div>
      {data.hasMore && (
        <>
          <p>The totals include entries that are not shown yet.</p>
          <button type="button" disabled={busy} onClick={() => { setCount(count + PAGE); }}>Show more</button>
        </>
      )}
    </>
  );
}

function LedgerChoice({ accounts }: { accounts: Account[] }) {
  const { from, to, params, setParams } = useDays(`${today().slice(0, 7)}-01`);
  const accountId = params.get('accountId') ?? accounts.find(({ role }) => role === 'CASH')?.id ?? '';
  const path = `/reports/ledger?${new URLSearchParams({ accountId, from, to }).toString()}`;
  return (
    <>
      <Days
        from={from}
        to={to}
        onShow={(form) => {
          setParams({ accountId: text(form, 'accountId'), from: text(form, 'from'), to: text(form, 'to') });
        }}
      >
        <label>
          Account
          <select key={accountId} name="accountId" defaultValue={accountId}>
            {accounts.map(({ id, code, name }) => <option key={id} value={id}>{code} {name}</option>)}
          </select>
        </label>
      </Days>
      <LedgerTable key={path} path={path} from={from} />
    </>
  );
}
export const LedgerReport = () => (
  <Frame title="General ledger">
    <Report load={loadAccounts}>{(accounts) => <LedgerChoice accounts={accounts} />}</Report>
  </Frame>
);
