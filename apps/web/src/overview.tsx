import {
  balanceSheetSchema,
  can,
  Decimal,
  listResponseSchema,
  profitAndLossSchema,
  purchaseOrderSchema,
  reportTableSchema,
  saleSchema,
  shiftSchema,
  type BalanceSheet,
  type ProfitAndLoss,
  type ReportTable,
} from '@pos/shared';
import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { Link } from 'react-router';
import { ALERT_TITLE, loadOpenAlerts } from './alerts.tsx';
import { showAmount, showDate, today } from './amounts.ts';
import { api } from './api.ts';
import { Icon } from './icons.tsx';
import { locale, serverText, t, term } from './language.ts';
import { loadOpenInvoices } from './receivables.tsx';
import { loadAll, loadFirst, useRecords } from './records.ts';
import { ledgerPath } from './reports.tsx';
import { useSession } from './session.tsx';
import { Empty, Status } from './ui.tsx';

// The start screen. Every figure comes from a report or list that has a screen of its own, and is
// shown only to who may open that screen.

const saleList = listResponseSchema(saleSchema);
const shiftList = listResponseSchema(shiftSchema);
const orderList = listResponseSchema(purchaseOrderSchema);

const addDays = (date: string, days: number) => {
  const moved = new Date(date);
  moved.setUTCDate(moved.getUTCDate() + days);
  return moved.toISOString().slice(0, 10);
};
const monthStart = (date: string) => `${date.slice(0, 7)}-01`;
const inMonth = new Intl.DateTimeFormat(locale, { month: 'long', timeZone: 'UTC' });
const onDay = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' });
const onDate = new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
const short = new Intl.NumberFormat(locale, { notation: 'compact', maximumSignificantDigits: 2 });
const isSet = (amount: string) => /[1-9]/.test(amount);

/** One part of the overview. It loads on its own, so the others do not wait for it. */
function Part<T>(props: {
  title: string;
  /** The screen that shows all of it. */
  more?: ReactNode;
  load: () => Promise<T>;
  className?: string;
  children: (data: T) => ReactNode;
}) {
  const { title, more, load, className = '', children } = props;
  const { error, data } = useRecords(load);
  return (
    <section className={`part ${className}`} aria-label={title} aria-busy={!data && !error}>
      <div className="head"><h2>{title}</h2>{more}</div>
      {error && <p className="unread">{error}</p>}
      {data && children(data)}
    </section>
  );
}

// --- What needs a person

interface Task {
  key: string;
  name: string;
  detail: string;
  to: string;
  urgent: boolean;
}

function NeedsAttention() {
  const { tenant } = useSession();
  const mayApprove = can(tenant.role, 'manage_operations');
  const load = useMemo(() => async (): Promise<Task[]> => {
    const [alerts, invoices, orders] = await Promise.all([
      loadOpenAlerts(),
      loadOpenInvoices(),
      mayApprove ? loadFirst('/purchase-orders', orderList, 50).then(({ items }) => items) : [],
    ]);
    const late = invoices.filter(({ dueDate }) => dueDate < today());
    const drafts = orders.filter(({ status }) => status === 'draft');
    return [
      ...alerts.slice(0, 4).map(({ id, kind, message }) => ({
        key: id, name: ALERT_TITLE[kind], detail: serverText(message), to: '/alerts', urgent: kind !== 'reorder',
      })),
      ...(late.length > 0 ? [{
        key: 'late',
        name: t`Overdue invoices`,
        detail: t`${late.length}, together ${showAmount(Decimal.sum(0, ...late.map(({ openAmount }) => openAmount)).toFixed())}`,
        to: '/invoices',
        urgent: true,
      }] : []),
      ...(drafts.length > 0 ? [{
        key: 'orders',
        name: t`Purchase orders to approve`,
        detail: t`${drafts.length}, for ${[...new Set(drafts.map(({ supplierName }) => supplierName))].join(', ')}`,
        to: '/purchase-orders',
        urgent: false,
      }] : []),
    ];
  }, [mayApprove]);
  return (
    <Part title={t`Needs attention`} load={load} className="tasks">
      {(tasks) => tasks.length === 0 ? <p className="agrees"><Icon name="check" />{t`Nothing needs attention.`}</p> : (
        <ul>
          {tasks.map(({ key, name, detail, to, urgent }) => (
            <li key={key} className={urgent ? 'bad' : 'warn'}>
              <Icon name="attention" /><span><Link to={to}>{name}</Link> {detail}</span>
            </li>
          ))}
        </ul>
      )}
    </Part>
  );
}

// --- The result

const loadResult = async () => {
  const day = today();
  const first = monthStart(day);
  const before = addDays(first, -1);
  const result = (from: string, to: string) =>
    api(`/reports/profit-and-loss?${new URLSearchParams({ from, to }).toString()}`, profitAndLossSchema);
  const [now, last] = await Promise.all([result(first, day), result(monthStart(before), before)]);
  return { now, last, first, before };
};

function Result() {
  return (
    <Part
      title={t`Result of the month`}
      more={<Link to="/reports/profit-and-loss">{t`Profit and loss`}</Link>}
      load={loadResult}
    >
      {({ now, last, first, before }) => {
        const row = (name: string, pick: (report: ProfitAndLoss) => string, kind?: string) => (
          <tr className={kind}><th scope="row">{name}</th><td>{showAmount(pick(now))}</td><td>{showAmount(pick(last))}</td></tr>
        );
        return (
          <table className="lines statement">
            <thead>
              <tr>
                <td />
                <th scope="col">{t`${inMonth.format(new Date(first))} so far`}</th>
                <th scope="col">{t`All of ${inMonth.format(new Date(before))}`}</th>
              </tr>
            </thead>
            <tbody>
              {row(t`Net sales`, ({ netSales }) => netSales.total)}
              {row(t`Cost of sales`, ({ costOfSales }) => costOfSales.total)}
              {row(t`Gross profit`, ({ grossProfit }) => grossProfit, 'sum')}
              {row(t`Other income`, ({ otherIncome }) => otherIncome.total)}
              {row(t`Expenses`, ({ expenses }) => expenses.total)}
              {row(now.netProfit.startsWith('-') ? t`Net loss` : t`Net profit`, ({ netProfit }) => netProfit, 'sum end')}
            </tbody>
          </table>
        );
      }}
    </Part>
  );
}

const DAYS = 7;
const loadDays = () => Promise.all(
  Array.from({ length: DAYS }, async (_, index) => {
    const date = addDays(today(), index - DAYS + 1);
    const { netSales } = await api(`/reports/profit-and-loss?from=${date}&to=${date}`, profitAndLossSchema);
    return { date, amount: netSales.total };
  }),
);

/** Net sales of the last days. Pointing at a day shows its exact amount above the bars. */
function Week() {
  const [at, setAt] = useState<string | null>(null);
  return (
    <Part
      title={t`Net sales of the last ${DAYS} days`}
      more={<Link to="/reports/sales-summary">{t`Sales by item`}</Link>}
      load={loadDays}
    >
      {(days) => {
        const most = Decimal.max(1, ...days.map(({ amount }) => amount));
        const shown = days.find(({ date }) => date === at);
        const total = Decimal.sum(0, ...days.map(({ amount }) => amount)).toFixed();
        return (
          <>
            <p className="reading" aria-hidden="true">
              <strong>{showAmount(shown?.amount ?? total)}</strong>{' '}
              {shown ? onDate.format(new Date(shown.date)) : t`all ${DAYS} days`}
            </p>
            <ol className="bars" onPointerLeave={() => { setAt(null); }}>
              {days.map(({ date, amount }) => (
                <li
                  key={date}
                  className={date === at ? 'at' : undefined}
                  style={{ '--share': Decimal.max(0, amount).div(most).toFixed(4) } as CSSProperties}
                  onPointerEnter={() => { setAt(date); }}
                >
                  <span aria-hidden="true">{isSet(amount) ? short.format(Number(amount)) : '–'}</span>
                  <i />
                  <span aria-hidden="true">{onDay.format(new Date(date))}</span>
                  <span className="unseen">{onDate.format(new Date(date))}: {showAmount(amount)}</span>
                </li>
              ))}
            </ol>
          </>
        );
      }}
    </Part>
  );
}

// --- The balance

const loadBalance = () => api(`/reports/balance-sheet?to=${today()}`, balanceSheetSchema);

/** The balance as an account: what there is on the left, and where it came from on the right. */
function Balance() {
  const day = today();
  const from = `${day.slice(0, 4)}-01-01`;
  return (
    <Part
      title={t`Balance today`}
      more={<Link to="/reports/balance-sheet">{t`Balance sheet`}</Link>}
      load={loadBalance}
      className="wide"
    >
      {(sheet: BalanceSheet) => {
        const result = Decimal.sum(sheet.earlierEarnings, sheet.currentYearEarnings).toFixed();
        const lines = ({ accounts }: BalanceSheet['assets']) => accounts.filter(({ amount }) => isSet(amount)).map(({ id, name, amount }) => (
          <div key={id}><dt><Link to={ledgerPath(id, from, day)}>{name}</Link></dt><dd>{showAmount(amount)}</dd></div>
        ));
        return (
          <div className="account-sides">
            <div>
              <h3>{t`What the business has`}</h3>
              <dl>{lines(sheet.assets)}</dl>
              <p className="total"><span>{t`Total assets`}</span><strong>{showAmount(sheet.assets.total)}</strong></p>
            </div>
            <div>
              <h3>{t`What it owes, and what is the owner’s`}</h3>
              <dl>
                {lines(sheet.liabilities)}
                {lines(sheet.equity)}
                {isSet(result) && <div><dt>{t`Earnings that are not closed yet`}</dt><dd>{showAmount(result)}</dd></div>}
              </dl>
              <p className="total">
                <span>{t`Total liabilities and equity`}</span><strong>{showAmount(sheet.totalLiabilitiesAndEquity)}</strong>
              </p>
            </div>
          </div>
        );
      }}
    </Part>
  );
}

// --- What was sold and bought

const loadSummary = (name: string) => () =>
  api(`/reports/${name}?from=${monthStart(today())}&to=${today()}`, reportTableSchema);
const loadSold = loadSummary('sales-summary');
const loadBought = loadSummary('purchase-summary');

/** The first lines of a report, with the columns that say most. */
function Top({ table, cells }: { table: ReportTable; cells: [name: number, amount: number, detail?: number] }) {
  const [name, amount, detail] = cells;
  const rows = table.rows.filter(({ kind }) => kind === 'line').slice(0, 5);
  if (rows.length === 0) return <Empty>{t`Nothing was posted on these days.`}</Empty>;
  return (
    <ol className="ranked">
      {rows.map(({ cells: row }) => (
        <li key={row[0]}>
          <span>{row[name]}{detail !== undefined && <small>{t`${showAmount(row[detail] ?? '0')} sold`}</small>}</span>
          <strong>{showAmount(row[amount] ?? '0')}</strong>
        </li>
      ))}
    </ol>
  );
}

// --- At the till

const loadLatest = async () => (await loadFirst('/sales', saleList, 6)).items;
const loadOpenShifts = () => loadAll('/shifts?open=true', shiftList);
const atTime = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });

const LatestSales = () => (
  <Part title={t`Latest sales`} more={<Link to="/sales">{t`All sales`}</Link>} load={loadLatest}>
    {(sales) => sales.length === 0 ? <Empty>{t`There are no sales yet.`}</Empty> : (
      <ol className="ranked">
        {sales.map(({ id, number, status, docDate, registerName, total }) => (
          <li key={id}>
            <span>
              <code>{number}</code>
              <small>{showDate(docDate)}, {registerName}</small>
            </span>
            {status === 'reversed' && <Status>{t`voided`}</Status>}
            <strong>{showAmount(total)}</strong>
          </li>
        ))}
      </ol>
    )}
  </Part>
);

const Tills = () => (
  <Part title={t`Open tills`} more={<Link to="/shifts">{t`All shifts`}</Link>} load={loadOpenShifts}>
    {(shifts) => shifts.length === 0 ? <Empty>{t`No shift is open.`}</Empty> : (
      <ul className="ranked">
        {shifts.map(({ id, registerName, userEmail, openedAt }) => (
          <li key={id}>
            <span>{registerName}<small>{userEmail}</small></span>
            <small>{t`since ${atTime.format(new Date(openedAt))}`}</small>
          </li>
        ))}
      </ul>
    )}
  </Part>
);

export function Overview() {
  const { tenant } = useSession();
  const seesReports = can(tenant.role, 'view_reports');
  const seesOperations = can(tenant.role, 'view_operations');
  return (
    <>
      <div className="head">
        <h1>{tenant.name}</h1>
        {can(tenant.role, 'sell') && <Link to="/sell" className="button"><Icon name="sell" />{t`Go to the till`}</Link>}
      </div>
      <p>{t`You are signed in as ${term(tenant.role)}.`}</p>
      <div className="overview">
        {seesOperations && <NeedsAttention />}
        {seesReports && <><Result /><Week /><Balance /></>}
        {seesReports && (
          <Part title={t`Sold most this month`} more={<Link to="/reports/sales-summary">{t`All items`}</Link>} load={loadSold}>
            {(table) => <Top table={table} cells={[1, 4, 2]} />}
          </Part>
        )}
        <LatestSales />
        {seesReports && (
          <Part title={t`Bought this month`} more={<Link to="/reports/purchase-summary">{t`All suppliers`}</Link>} load={loadBought}>
            {(table) => <Top table={table} cells={[1, 5]} />}
          </Part>
        )}
        {seesOperations && <Tills />}
      </div>
    </>
  );
}
