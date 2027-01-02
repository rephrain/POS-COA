import {
  balanceSheetSchema,
  ledgerSchema,
  profitAndLossSchema,
  reportTableSchema,
  reportTextIn,
  trialBalanceSchema,
  API_PREFIX,
  type Account,
  type Ledger,
  type ReportTable,
  type ReportSection,
} from '@pos/shared';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, Navigate, useParams, useSearchParams } from 'react-router';
import { eventName, loadAccounts, text } from './accounting-setup.tsx';
import { showAmount, showDate, today } from './amounts.ts';
import { api } from './api.ts';
import { Icon } from './icons.tsx';
import { language, noteText, serverText, t } from './language.ts';
import { useRecords } from './records.ts';
import { Empty, More } from './ui.tsx';

const PAGE = 200;
/** Reports that the server gives as a table. The others have a layout of their own. */
const TABLES: Record<string, { title: string; hasFrom: boolean; about: string }> = {
  'cash-flow': { title: t`Cash flow`, hasFrom: true, about: t`Money that went in and out of cash and bank accounts. Card and QR sales count when they are settled.` },
  journal: { title: t`Journal`, hasFrom: true, about: t`Every line that was posted, the oldest first.` },
  'receivables-aging': { title: t`Customers owe`, hasFrom: false, about: t`Unpaid invoices, by how late they were on that day.` },
  'payables-aging': { title: t`Owed to suppliers`, hasFrom: false, about: t`Unpaid bills, by how late they were on that day. Unused credit lowers the total.` },
  'stock-valuation': { title: t`Stock value`, hasFrom: false, about: t`Quantity and value of every item, over all warehouses.` },
  'sales-summary': { title: t`Sales by item`, hasFrom: true, about: t`Sales before tax, less discounts and returns. A voided sale is taken off on the day it was voided.` },
  'purchase-summary': { title: t`Purchases by supplier`, hasFrom: true, about: t`Bills and purchases that were paid at once, less returns.` },
  'tax-summary': { title: t`Tax`, hasFrom: true, about: t`Tax on sales, and tax on purchases that can be credited.` },
  'stock-card': { title: t`Stock card`, hasFrom: true, about: t`Every movement of the item in all warehouses.` },
};
const REPORTS = [
  ['/reports/profit-and-loss', t`Profit and loss`],
  ['/reports/balance-sheet', t`Balance sheet`],
  ['/reports/trial-balance', t`Trial balance`],
  ['/reports/ledger', t`General ledger`],
  ...Object.entries(TABLES)
    // It needs an item, so it is reached from the stock value.
    .filter(([name]) => name !== 'stock-card')
    .map(([name, { title }]) => [`/reports/${name}`, title] as const),
] as const;

/** The days of a report are in the address, so going back shows the same report again. */
function useDays(firstDay: string) {
  const [params, setParams] = useSearchParams();
  const to = params.get('to') ?? today();
  return { from: params.get('from') ?? firstDay, to, params, setParams };
}

function Frame(props: { title: string; children: ReactNode }) {
  const choice = useRef<HTMLElement>(null);
  // On a phone the names go past the edge. Shows the one of this report.
  useEffect(() => {
    const here = choice.current?.querySelector<HTMLElement>('[aria-current]');
    if (here && choice.current) choice.current.scrollLeft = here.offsetLeft - choice.current.offsetLeft - 16;
  }, [props.title]);
  return (
    <div className="reports">
      <nav ref={choice} aria-label={t`Reports`}>
        {REPORTS.map(([path, name]) =>
          name === props.title
            ? <span key={path} aria-current="page">{name}</span>
            : <Link key={path} to={path}>{name}</Link>,
        )}
      </nav>
      <div className="sheet">
        <h1>{props.title}</h1>
        {props.children}
      </div>
    </div>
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
          {t`From`}
          <input name="from" type="date" defaultValue={from} required />
        </label>
      )}
      <label>
        {from === undefined ? t`At the end of` : t`To#date`}
        <input name="to" type="date" defaultValue={to} required />
      </label>
      <button>{t`Show`}</button>
    </form>
  );
}

const Export = ({ path }: { path: string }) => (
  <a className="save" href={`${API_PREFIX}${path}&format=csv&language=${language}`} download><Icon name="download" />{t`Download as CSV`}</a>
);

/** Loads one report. Key it by its path, so an old report never stands under new dates. */
function Report<T>(props: { load: () => Promise<T>; children: (data: T) => ReactNode }) {
  const { error, data } = useRecords(props.load);
  if (error) return <p role="alert">{error}</p>;
  return data ? props.children(data) : <p aria-busy>{t`Loading…`}</p>;
}

export const ledgerPath = (id: string, from: string, to: string) =>
  `/reports/ledger?${new URLSearchParams({ accountId: id, from, to }).toString()}`;

function Section(props: { title: string; section: ReportSection; total: string; from: string; to: string; end?: boolean }) {
  const { title, section, total, from, to, end = false } = props;
  return (
    <>
      <tr><th colSpan={2}>{title}</th></tr>
      {section.accounts.map(({ id, code, name, amount }) => (
        <tr key={id}>
          <td><Link to={ledgerPath(id, from, to)}>{code} {name}</Link></td>
          <td>{showAmount(amount)}</td>
        </tr>
      ))}
      <Total name={total} amount={section.total} end={end} />
    </>
  );
}
/** The result of a whole report stands on a double rule. */
const Total = ({ name, amount, end }: { name: string; amount: string; end?: boolean }) => (
  <tr className={end ? 'sum end' : 'sum'}><th>{name}</th><td>{showAmount(amount)}</td></tr>
);
const isSet = (amount: string) => /[1-9]/.test(amount);

export function ProfitAndLossReport() {
  const { from, to, setParams } = useDays(`${today().slice(0, 7)}-01`);
  const path = `/reports/profit-and-loss?${new URLSearchParams({ from, to }).toString()}`;
  const load = useMemo(() => () => api(path, profitAndLossSchema), [path]);
  return (
    <Frame title={t`Profit and loss`}>
      <div className="period">
        <Days from={from} to={to} onShow={(form) => { setParams({ from: text(form, 'from'), to: text(form, 'to') }); }} />
        <Export path={path} />
      </div>
      <Report key={path} load={load}>
        {({ netSales, costOfSales, grossProfit, otherIncome, expenses, netProfit }) => (
          <table className="lines report">
            <tbody>
              <Section title={t`Sales`} section={netSales} total={t`Net sales`} from={from} to={to} />
              <Section title={t`Cost of sales`} section={costOfSales} total={t`Total cost of sales`} from={from} to={to} />
              <Total name={t`Gross profit`} amount={grossProfit} />
              {otherIncome.accounts.length > 0 && (
                <Section title={t`Other income`} section={otherIncome} total={t`Total other income`} from={from} to={to} />
              )}
              <Section title={t`Expenses`} section={expenses} total={t`Total expenses`} from={from} to={to} />
              <Total name={netProfit.startsWith('-') ? t`Net loss` : t`Net profit`} amount={netProfit} end />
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
    <Frame title={t`Balance sheet`}>
      <div className="period">
        <Days to={to} onShow={(form) => { setParams({ to: text(form, 'to') }); }} />
        <Export path={path} />
      </div>
      <Report key={path} load={load}>
        {(sheet) => (
          <table className="lines report">
            <tbody>
              <Section title={t`Assets`} section={sheet.assets} total={t`Total assets`} from={from} to={to} end />
              <Section title={t`Liabilities`} section={sheet.liabilities} total={t`Total liabilities`} from={from} to={to} />
              <tr><th colSpan={2}>{t`Equity`}</th></tr>
              {sheet.equity.accounts.map(({ id, code, name, amount }) => (
                <tr key={id}>
                  <td><Link to={ledgerPath(id, from, to)}>{code} {name}</Link></td>
                  <td>{showAmount(amount)}</td>
                </tr>
              ))}
              {isSet(sheet.earlierEarnings) && (
                <tr><td>{t`Earnings of earlier years, not closed yet`}</td><td>{showAmount(sheet.earlierEarnings)}</td></tr>
              )}
              <tr>
                <td>
                  <Link to={`/reports/profit-and-loss?${new URLSearchParams({ from, to }).toString()}`}>
                    {t`Earnings of this year`}
                  </Link>
                </td>
                <td>{showAmount(sheet.currentYearEarnings)}</td>
              </tr>
              <Total name={t`Total equity`} amount={sheet.totalEquity} />
              <Total name={t`Total liabilities and equity`} amount={sheet.totalLiabilitiesAndEquity} end />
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
    <Frame title={t`Trial balance`}>
      <div className="period">
        <Days to={to} onShow={(form) => { setParams({ to: text(form, 'to') }); }} />
        <Export path={path} />
      </div>
      <Report key={path} load={load}>
        {({ accounts, debit, credit }) => (
          <div className="scroll">
            <table className="lines report">
              <thead><tr><th>{t`Account`}</th><th>{t`Debit`}</th><th>{t`Credit`}</th></tr></thead>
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
                <tr className="sum end"><th>{t`Total`}</th><td>{showAmount(debit)}</td><td>{showAmount(credit)}</td></tr>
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
  if (!data) return <p aria-busy>{t`Loading…`}</p>;
  return (
    <>
      <div className="scroll">
        <table className="lines ledger">
          <thead><tr><th>{t`Date`}</th><th>{t`Entry`}</th><th>{t`Debit`}</th><th>{t`Credit`}</th><th>{t`Balance`}</th></tr></thead>
          <tbody>
            <tr><td>{showDate(from)}</td><td>{t`Opening balance`}</td><td /><td /><td>{showAmount(data.opening)}</td></tr>
            {data.items.map(({ id, date, sourceType, number, memo, debit, credit, balance }) => (
              <tr key={id}>
                <td>{showDate(date)}</td>
                <td>{eventName(sourceType)} {number} {noteText(memo)}</td>
                <td>{isSet(debit) && showAmount(debit)}</td>
                <td>{isSet(credit) && showAmount(credit)}</td>
                <td>{showAmount(balance)}</td>
              </tr>
            ))}
            <tr className="sum end">
              <th colSpan={2}>{t`Total and closing balance`}</th>
              <td>{showAmount(data.debit)}</td><td>{showAmount(data.credit)}</td><td>{showAmount(data.closing)}</td>
            </tr>
          </tbody>
        </table>
      </div>
      {data.hasMore && (
        <>
          <p>{t`The totals include entries that are not shown yet.`}</p>
          <More show busy={busy} onMore={() => { setCount(count + PAGE); }} />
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
      <div className="period">
        <Days
          from={from}
          to={to}
          onShow={(form) => {
            setParams({ accountId: text(form, 'accountId'), from: text(form, 'from'), to: text(form, 'to') });
          }}
        >
          <label>
            {t`Account`}
            <select key={accountId} name="accountId" defaultValue={accountId}>
              {accounts.map(({ id, code, name }) => <option key={id} value={id}>{code} {name}</option>)}
            </select>
          </label>
        </Days>
        <Export path={path} />
      </div>
      <LedgerTable key={path} path={path} from={from} />
    </>
  );
}
export const LedgerReport = () => (
  <Frame title={t`General ledger`}>
    <Report load={loadAccounts}>{(accounts) => <LedgerChoice accounts={accounts} />}</Report>
  </Frame>
);

// --- Reports as tables

function Check({ name, report, ledger }: ReportTable['checks'][number]) {
  return report === ledger
    ? <p className="agrees"><Icon name="check" />{t`The same as in the ledger: ${serverText(name)} ${showAmount(ledger)}.`}</p>
    : (
      <p role="alert">
        {t`${serverText(name)} is ${showAmount(ledger)} in the ledger, but ${showAmount(report)} here. This is a mistake in the app, not in your books. Please report it.`}
      </p>
    );
}

function TableRows({ table, from, to }: { table: ReportTable; from: string; to: string }) {
  const { columns, rows } = table;
  const show = (cell: string | null, at: number, row: ReportTable['rows'][number]) => {
    const { name, type } = columns[at] ?? {};
    if (!cell) return cell;
    if (type === 'number') return showAmount(cell);
    if (type === 'date') return showDate(cell);
    return reportTextIn(language, name, row, cell);
  };
  return (
    <div className="scroll">
      <table className="lines table">
        <thead>
          <tr>{columns.map(({ name, type }) => <th key={name} className={type}>{serverText(name)}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index} className={row.kind === 'total' ? 'sum' : row.kind === 'heading' ? 'heading' : undefined}>
              {row.cells.map((cell, at) => (
                <td key={at} className={columns[at]?.type}>
                  {row.itemId && at === 0 ? (
                    <Link to={`/reports/stock-card?${new URLSearchParams({ itemId: row.itemId, from, to }).toString()}`}>{cell}</Link>
                  ) : show(cell, at, row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function TableReport({ path, from, to }: { path: string; from: string; to: string }) {
  const [pages, setPages] = useState(1);
  const load = useMemo(() => async () => {
    let table = await api(path, reportTableSchema);
    for (let page = 1; page < pages && table.nextCursor; page += 1) {
      const next: ReportTable = await api(`${path}&cursor=${table.nextCursor}`, reportTableSchema);
      table = { ...next, rows: [...table.rows, ...next.rows] };
    }
    return table;
  }, [path, pages]);
  const { busy, error, data } = useRecords(load);
  if (error) return <p role="alert">{error}</p>;
  if (!data) return <p aria-busy>{t`Loading…`}</p>;
  return (
    <>
      {data.subject && <h2>{data.subject}</h2>}
      {data.rows.length === 0 ? <Empty>{t`Nothing was posted on these days.`}</Empty> : <TableRows table={data} from={from} to={to} />}
      <More show={data.nextCursor !== null} busy={busy} onMore={() => { setPages(pages + 1); }} />
      {data.checks.map((check) => <Check key={check.name} {...check} />)}
    </>
  );
}

export function OtherReport() {
  const { name = '' } = useParams();
  const report = TABLES[name];
  const { from, to, params, setParams } = useDays(`${today().slice(0, 7)}-01`);
  const itemId = params.get('itemId');
  if (!report) return <Navigate to="/reports/profit-and-loss" replace />;
  const { title, hasFrom, about } = report;
  const fixed = itemId ? { itemId } : {};
  const path = `/reports/${name}?${new URLSearchParams({ ...fixed, ...(hasFrom && { from }), to }).toString()}`;
  return (
    <Frame title={title}>
      <p>{about}</p>
      <div className="period">
        <Days
          {...(hasFrom && { from })}
          to={to}
          onShow={(form) => { setParams({ ...fixed, ...(hasFrom && { from: text(form, 'from') }), to: text(form, 'to') }); }}
        />
        <Export path={path} />
      </div>
      <TableReport key={path} path={path} from={hasFrom ? from : `${to.slice(0, 4)}-01-01`} to={to} />
    </Frame>
  );
}
