import { API_PREFIX, Decimal } from '@pos/shared';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { showAmount, showDate } from './amounts.ts';
import { LanguageSwitch } from './form.tsx';
import './landing.css';
import { t } from './language.ts';

// The public page. It shows no data of any company: every figure is from the practice week in
// docs/pilot.md, where the same events were entered in the app and checked by hand.

const BRAND = 'POS-COA';

// --- Parts

type Side = 'debit' | 'credit';
interface EntryLine {
  account: string;
  side: Side;
  amount: string;
  /** The amount in the document that it comes from. */
  from?: string;
}

const Logo = () => (
  <svg className="logo" viewBox="0 0 32 32" aria-hidden="true">
    <rect width="32" height="32" rx="7" />
    <path d="M6 10h20M16 10v15M8.5 15.5H13M19 20.5h4.5" />
  </svg>
);
const Icon = ({ path }: { path: string }) => (
  <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d={path} /></svg>
);
const ARROW = 'M5 12h14M13 6l6 6-6 6';
const CHECK = 'M5 12.5l4.5 4.5L19 7.5';

const GetStarted = () => (
  <Link to="/signup" className="action">{t`Get started`}<Icon path={ARROW} /></Link>
);

/** An entry as the app shows it, with both totals under a double rule. */
function EntryTable({ lines, caption }: { lines: EntryLine[]; caption: string }) {
  const total = (side: Side) =>
    Decimal.sum(0, ...lines.filter((line) => line.side === side).map(({ amount }) => amount)).toFixed();
  const cell = (line: EntryLine, side: Side) => (
    <td>{line.side === side && <span className="figure" data-from={line.from}>{showAmount(line.amount)}</span>}</td>
  );
  return (
    <table className="entry">
      <caption>{caption}</caption>
      <thead>
        <tr><th scope="col">{t`Account`}</th><th scope="col">{t`Debit`}</th><th scope="col">{t`Credit`}</th></tr>
      </thead>
      <tbody>
        {lines.map((line) => (
          <tr key={line.account} className={line.side}>
            <th scope="row">{line.account}</th>
            {cell(line, 'debit')}
            {cell(line, 'credit')}
          </tr>
        ))}
      </tbody>
      <tfoot>
        <tr>
          <th scope="row">{t`Total`}</th>
          <td><span className="double">{showAmount(total('debit'))}</span></td>
          <td><span className="double">{showAmount(total('credit'))}</span></td>
        </tr>
      </tfoot>
    </table>
  );
}

/** A screen of the app, drawn for this page. */
const Screen = ({ name, detail, children }: { name: string; detail?: string; children: ReactNode }) => (
  <figure className="screen">
    <figcaption><strong>{name}</strong>{detail && <span>{detail}</span>}</figcaption>
    {children}
  </figure>
);

// --- What happened, and what is booked for it

interface ShopEvent {
  name: string;
  screen: string;
  number: string;
  who: string;
  lines: { name: string; detail: string; amount: string; id?: string }[];
  sums: { label: string; amount: string; id?: string; strong?: boolean }[];
  stock: { text: string; amount?: string; id?: string };
  entry: EntryLine[];
}

const CASH = t`Cash on Hand`;
const BANK = t`Bank`;
const RECEIVABLE = t`Accounts Receivable`;
const INVENTORY = t`Inventory`;
const INPUT_TAX = t`Input Tax`;
const PAYABLE = t`Accounts Payable`;
const NOT_INVOICED = t`Goods Received Not Invoiced`;
const OUTPUT_TAX = t`Output Tax`;
const REVENUE = t`Sales Revenue`;
const COST = t`Cost of Goods Sold`;
const SHRINKAGE = t`Inventory Shrinkage`;

const EVENTS: [ShopEvent, ...ShopEvent[]] = [
  {
    name: t`Cash sale`,
    screen: t`Sell`,
    number: 'INV-2027-000002',
    who: t`Paid in cash`,
    lines: [
      { name: 'Kopi', detail: `10 × ${showAmount('33300')}`, amount: '333000' },
      { name: 'Teh', detail: `20 × ${showAmount('11100')}`, amount: '222000' },
    ],
    sums: [
      { label: t`Tax in the total`, amount: '55000', id: 'tax' },
      { label: t`Total`, amount: '555000', id: 'total', strong: true },
    ],
    stock: { text: t`10 Kopi and 20 Teh leave the stock, at average cost`, amount: '300000', id: 'cost' },
    entry: [
      { account: CASH, side: 'debit', amount: '555000', from: 'total' },
      { account: COST, side: 'debit', amount: '300000', from: 'cost' },
      { account: REVENUE, side: 'credit', amount: '500000', from: 'total' },
      { account: OUTPUT_TAX, side: 'credit', amount: '55000', from: 'tax' },
      { account: INVENTORY, side: 'credit', amount: '300000', from: 'cost' },
    ],
  },
  {
    name: t`Supplier bill`,
    screen: t`Supplier bills`,
    number: 'BILL-2027-000002',
    who: 'PT Jaya, F-100',
    lines: [{ name: 'Kopi', detail: `35 × ${showAmount('22000')}`, amount: '770000', id: 'goods' }],
    sums: [
      { label: t`Tax that is claimed back`, amount: '84700', id: 'tax' },
      { label: t`Total`, amount: '854700', id: 'total', strong: true },
    ],
    stock: { text: t`The goods came in earlier, with goods receipt GR-2027-000001` },
    entry: [
      { account: NOT_INVOICED, side: 'debit', amount: '770000', from: 'goods' },
      { account: INPUT_TAX, side: 'debit', amount: '84700', from: 'tax' },
      { account: PAYABLE, side: 'credit', amount: '854700', from: 'total' },
    ],
  },
  {
    name: t`Customer payment`,
    screen: t`Customer payments`,
    number: 'RCP-2027-000001',
    who: t`Bu Sari, by bank transfer`,
    lines: [{ name: 'INV-2027-000001', detail: t`Paid in full`, amount: '300000' }],
    sums: [{ label: t`Total`, amount: '300000', id: 'total', strong: true }],
    stock: { text: t`Stock stays as it is` },
    entry: [
      { account: BANK, side: 'debit', amount: '300000', from: 'total' },
      { account: RECEIVABLE, side: 'credit', amount: '300000', from: 'total' },
    ],
  },
  {
    name: t`Stock count`,
    screen: t`Stock counts`,
    number: 'CNT-2027-000001',
    who: t`Main warehouse`,
    lines: [{ name: 'Kopi', detail: t`60 expected, 59 counted`, amount: '-1' }],
    sums: [{ label: t`Value of the difference`, amount: '21000', id: 'cost', strong: true }],
    stock: { text: t`59 Kopi are left, worth`, amount: '1239000' },
    entry: [
      { account: SHRINKAGE, side: 'debit', amount: '21000', from: 'cost' },
      { account: INVENTORY, side: 'credit', amount: '21000', from: 'cost' },
    ],
  },
];

/** Moves each amount of the entry from its place in the document to its side of the ledger. */
function post(sheet: HTMLElement): void {
  // Not in tests, and not for people who asked for less motion.
  if (!('animate' in sheet) || window.matchMedia(`(prefers-reduced-motion: reduce)`).matches) return;
  const figures = [...sheet.querySelectorAll<HTMLElement>('[data-from]')];
  // One that is still on its way would be measured where it is now.
  for (const figure of figures) for (const moving of figure.getAnimations()) moving.cancel();
  figures.forEach((figure, index) => {
    const source = sheet.querySelector(`[data-id="${figure.dataset.from ?? ''}"]`);
    if (!source) return;
    const start = source.getBoundingClientRect();
    const end = figure.getBoundingClientRect();
    figure.animate(
      [
        { transform: `translate(${start.right - end.right}px, ${start.top - end.top}px)`, color: 'var(--cobalt)', opacity: 0 },
        { color: 'var(--cobalt)', opacity: 1, offset: 0.25 },
        { transform: 'none' },
      ],
      { duration: 900, delay: 150 + index * 90, easing: 'cubic-bezier(0.16, 1, 0.3, 1)', fill: 'backwards' },
    );
  });
}

function Demonstration() {
  const [event, setEvent] = useState(EVENTS[0]);
  const sheet = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (sheet.current) post(sheet.current);
  }, [event]);
  return (
    <section className="stage" aria-label={t`From a document to its entry`}>
      <div className="wrap">
        <div className="choices" role="group" aria-label={t`Choose what happens in the shop`}>
          {EVENTS.map((other) => (
            <button key={other.name} type="button" aria-pressed={other === event} onClick={() => { setEvent(other); }}>
              {other.name}
            </button>
          ))}
        </div>
        <div className="sheet" ref={sheet}>
          <h2>{t`What you record`}</h2>
          <div className="document">
            <p className="heading"><strong>{event.screen}</strong><span>{event.number}</span><span>{event.who}</span></p>
            <ul>
              {event.lines.map(({ name, detail, amount, id }) => (
                <li key={name}>
                  <span><strong>{name}</strong> {detail}</span>
                  <span className="figure" data-id={id}>{showAmount(amount)}</span>
                </li>
              ))}
            </ul>
            <dl>
              {event.sums.map(({ label, amount, id, strong }) => (
                <div key={label} className={strong ? 'strong' : undefined}>
                  <dt>{label}</dt>
                  <dd><span className="figure" data-id={id}>{showAmount(amount)}</span></dd>
                </div>
              ))}
            </dl>
            <p className="stock">
              <span>{event.stock.text}</span>
              {event.stock.amount && <span className="figure" data-id={event.stock.id}>{showAmount(event.stock.amount)}</span>}
            </p>
          </div>
          <h2>{t`What ${BRAND} books`}</h2>
          <div className="booked" aria-live="polite">
            <EntryTable lines={event.entry} caption={t`Journal entry for ${event.number}`} />
            <p className="balanced"><Icon path={CHECK} />{t`Debit equals credit`}</p>
          </div>
        </div>
        <p className="note">{t`Illustration of the app with figures of a practice company.`}</p>
      </div>
    </section>
  );
}

// --- One connected picture

const TAccount = ({ debit, credit }: { debit: string[]; credit: string[] }) => (
  <dl className="t-account">
    <div><dt>{t`Debit`}</dt>{debit.map((name) => <dd key={name}>{name}</dd>)}</div>
    <div><dt>{t`Credit`}</dt>{credit.map((name) => <dd key={name}>{name}</dd>)}</div>
  </dl>
);

const Picture = () => (
  <section className="picture">
    <div className="wrap">
      <h2><span>{t`One business operation.`}</span> <span>{t`One connected financial picture.`}</span></h2>
      <div className="relations">
        <article>
          <h3>{t`A sale becomes revenue`}</h3>
          <p>{t`The sale records the revenue, the tax in it, and what the customer paid or still owes.`}</p>
          <TAccount debit={[t`Cash, card payments or receivable`]} credit={[REVENUE, OUTPUT_TAX]} />
        </article>
        <article>
          <h3>{t`A purchase becomes a payable`}</h3>
          <p>{t`Goods count as stock when they arrive. When the bill follows, it becomes what you owe the supplier.`}</p>
          <TAccount debit={[NOT_INVOICED, INPUT_TAX]} credit={[PAYABLE]} />
        </article>
        <article>
          <h3>{t`A movement becomes stock value`}</h3>
          <p>{t`Quantity and value move together, at the average cost of the item. Goods you sell become their cost.`}</p>
          <TAccount debit={[COST]} credit={[INVENTORY]} />
        </article>
        <article>
          <h3>{t`Every posting becomes an entry`}</h3>
          <p>{t`The document, its stock movement and its entry are saved together, or not at all.`}</p>
          <TAccount debit={[t`Always the same total`]} credit={[t`Always the same total`]} />
        </article>
      </div>
    </div>
  </section>
);

// --- Features

const Feature = ({ name, text, points, layout, children }: {
  name: string;
  text: string;
  points: string[];
  layout: 'start' | 'end' | 'wide';
  children: ReactNode;
}) => (
  <article className={`feature ${layout}`}>
    <div className="words">
      <h3>{name}</h3>
      <p>{text}</p>
      <ul>{points.map((point) => <li key={point}><Icon path={CHECK} />{point}</li>)}</ul>
    </div>
    {children}
  </article>
);

const Field = ({ label, value }: { label: string; value: string }) => (
  <div className="field"><dt>{label}</dt><dd>{value}</dd></div>
);

const SellScreen = () => (
  <Screen name={t`Sell`} detail={t`Register 1`}>
    <div className="sell">
      <ul>
        {[['Kopi', '10', '33300', '333000'], ['Teh', '20', '11100', '222000']].map(([name = '', qty = '', price = '', due = '']) => (
          <li key={name}>
            <strong>{name}</strong>
            <dl><Field label={t`Quantity`} value={qty} /><Field label={t`Price`} value={showAmount(price)} /></dl>
            <span className="figure">{showAmount(due)}</span>
          </li>
        ))}
      </ul>
      <dl className="pay">
        <div className="big"><dt>{t`Total`}</dt><dd>{showAmount('555000')}</dd></div>
        <Field label={t`Payment method`} value={t`Cash`} />
        <Field label={t`Cash received`} value={showAmount('600000')} />
        <div className="change"><dt>{t`Change`}</dt><dd>{showAmount('45000')}</dd></div>
      </dl>
    </div>
  </Screen>
);

const SALES: { number: string; date: string; about: string; amount: string; open?: boolean }[] = [
  { number: 'INV-2027-000005', date: '2027-01-30', about: t`Cash`, amount: '333000' },
  { number: 'RET-2027-000001', date: '2027-01-27', about: t`1 Teh came back`, amount: '-11100' },
  { number: 'INV-2027-000004', date: '2027-01-27', about: t`Bu Sari still owes this`, amount: '333000', open: true },
  { number: 'INV-2027-000003', date: '2027-01-25', about: t`Card, e-wallet or QR`, amount: '166500' },
  { number: 'INV-2027-000002', date: '2027-01-25', about: t`Cash`, amount: '555000' },
];
const SalesScreen = () => (
  <Screen name={t`Sales and returns`}>
    <ul className="register">
      {SALES.map(({ number, date, about, amount, open }) => (
        <li key={number} className={open ? 'open' : undefined}>
          <span><strong>{number}</strong><small>{showDate(date)}</small></span>
          <span>{about}</span>
          <span className="figure">{showAmount(amount)}</span>
        </li>
      ))}
    </ul>
  </Screen>
);

const RECEIPT = 'GR-2027-000001';
const STEPS = [
  { name: t`Purchase order`, number: 'PO-2027-000001', text: t`35 Kopi ordered`, amount: '770000', debit: null, credit: null },
  { name: t`Goods receipt`, number: RECEIPT, text: t`35 Kopi arrived`, amount: '770000', debit: INVENTORY, credit: NOT_INVOICED },
  { name: t`Supplier bill`, number: 'BILL-2027-000002', text: t`With tax, due in 30 days`, amount: '854700', debit: `${NOT_INVOICED}, ${INPUT_TAX}`, credit: PAYABLE },
  { name: t`Supplier payment`, number: 'PAY-2027-000002', text: t`By bank transfer`, amount: '854700', debit: PAYABLE, credit: BANK },
];
const PurchasingScreen = () => (
  <ol className="chain">
    {STEPS.map(({ name, number, text, amount, debit, credit }) => (
      <li key={name}>
        <h4>{name}</h4>
        <small>{number}</small>
        <p>{text}</p>
        <span className="figure">{showAmount(amount)}</span>
        {debit && credit
          ? <dl><div><dt>{t`Debit`}</dt><dd>{debit}</dd></div><div><dt>{t`Credit`}</dt><dd>{credit}</dd></div></dl>
          : <p className="none">{t`No entry yet, because nothing changed hands`}</p>}
      </li>
    ))}
  </ol>
);

/** Newest first, as the app shows it. */
const MOVEMENTS: [date: string, event: string, qty: string, value: string, left: string, worth: string][] = [
  ['2027-01-31', t`Stock count`, '-1', '-21000', '59', '1239000'],
  ['2027-01-27', t`Sale`, '-10', '-210000', '60', '1260000'],
  ['2027-01-26', t`Goods receipt`, '35', '770000', '70', '1470000'],
  ['2027-01-25', t`Sale`, '-5', '-100000', '35', '700000'],
  ['2027-01-25', t`Sale`, '-10', '-200000', '40', '800000'],
  ['2027-01-25', t`Opening stock`, '50', '1000000', '50', '1000000'],
];
const StockScreen = () => (
  <Screen name={t`Stock card of ${'Kopi'}`} detail={t`average cost ${showAmount('21000')}`}>
    <div className="wide-table" role="region" tabIndex={0} aria-label={t`Stock card of ${'Kopi'}`}>
      <table>
        <thead>
          <tr>
            <th scope="col">{t`Date`}</th><th scope="col">{t`Event`}</th><th scope="col">{t`Quantity`}</th>
            <th scope="col">{t`Value`}</th><th scope="col">{t`Quantity left`}</th><th scope="col">{t`Value left`}</th>
          </tr>
        </thead>
        <tbody>
          {MOVEMENTS.map(([date, event, qty, value, left, worth]) => (
            <tr key={`${date} ${left}`}>
              <td>{showDate(date)}</td><td>{event}</td><td>{showAmount(qty)}</td><td>{showAmount(value)}</td>
              <td>{showAmount(left)}</td><td>{showAmount(worth)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  </Screen>
);

const RULES: [event: string, debit: string, credit: string][] = [
  [t`Goods are received`, INVENTORY, NOT_INVOICED],
  [t`A customer pays an invoice`, t`Cash or Bank`, RECEIVABLE],
  [t`A card or QR provider pays out`, t`Bank; Payment Fees`, t`Payment Clearing`],
  [t`A supplier is paid`, PAYABLE, t`Cash or Bank`],
  [t`A stock count finds less`, SHRINKAGE, INVENTORY],
  [t`A shift closes short`, t`Cash Over/Short`, CASH],
  [t`An expense is paid`, t`Operating Expenses`, t`Cash or Bank`],
  [t`The owner puts money in`, t`Cash or Bank`, t`Owner Capital`],
];
const Accounting = () => (
  <article className="rules">
    <div className="wrap">
      <div className="words">
        <h3>{t`Automatic Accounting`}</h3>
        <p>{t`Each supported event has a posting rule that knows its accounts. You never pick debit or credit for it, and the database refuses an entry that does not balance.`}</p>
        <p>{t`Your accountant can rename and renumber the accounts, and write manual journals for everything else.`}</p>
      </div>
      <table>
        <caption>{t`Some of the posting rules`}</caption>
        <thead><tr><th scope="col">{t`When`}</th><th scope="col">{t`Debit`}</th><th scope="col">{t`Credit`}</th></tr></thead>
        <tbody>
          {RULES.map(([event, debit, credit]) => (
            <tr key={event}>
              <th scope="row">{event}</th>
              <td data-label={t`Debit`}>{debit}</td>
              <td data-label={t`Credit`}>{credit}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  </article>
);

const PROFIT: [name: string, amount: string, kind?: 'sum' | 'end'][] = [
  [REVENUE, '1250000'],
  [t`Sales Returns`, '-10000'],
  [t`Net sales`, '1240000', 'sum'],
  [COST, '755000'],
  [SHRINKAGE, '21000'],
  [t`Gross profit`, '464000', 'sum'],
  [t`Expenses`, '153500'],
  [t`Net profit`, '310500', 'end'],
];
const ASSETS: [string, number][] = [[BANK, 9965000], [CASH, 2224900], [INVENTORY, 1494000], [t`Owed by customers, and tax to claim`, 417700]];
const SOURCES: [string, number][] = [[t`Equity`, 13110500], [PAYABLE, 854700], [OUTPUT_TAX, 136400]];

/** One side of the balance sheet. Both bars have the same length, because both sides are equal. */
const Bar = ({ name, parts }: { name: string; parts: [string, number][] }) => (
  <div className="bar">
    <h4>{name}<span className="figure">{showAmount('14101600')}</span></h4>
    <div className="segments" aria-hidden="true">
      {parts.map(([part, amount], index) => <span key={part} className={`shade-${index}`} style={{ flexGrow: amount }} />)}
    </div>
    <dl>
      {parts.map(([part, amount], index) => (
        <div key={part}><dt><i className={`shade-${index}`} aria-hidden="true" />{part}</dt><dd>{showAmount(String(amount))}</dd></div>
      ))}
    </dl>
  </div>
);
const Reports = () => (
  <div className="reports">
    <Screen name={t`Profit and loss`} detail={`${showDate('2027-01-25')} – ${showDate('2027-01-31')}`}>
      <table>
        <tbody>
          {PROFIT.map(([name, amount, kind]) => (
            <tr key={name} className={kind}><th scope="row">{name}</th><td><span>{showAmount(amount)}</span></td></tr>
          ))}
        </tbody>
      </table>
    </Screen>
    <Screen name={t`Balance sheet`} detail={showDate('2027-01-31')}>
      <Bar name={t`Assets`} parts={ASSETS} />
      <Bar name={t`Liabilities and equity`} parts={SOURCES} />
    </Screen>
  </div>
);

const Features = () => (
  <section id="features" className="features">
    <div className="wrap">
      <h2>{t`Everything the shop does, in one place`}</h2>
      <Feature
        layout="start"
        name={t`Point of Sale`}
        text={t`Scan a barcode or type a name, take the payment, and go on to the next customer.`}
        points={[
          t`Cash, bank transfer, card, e-wallet or QR, also split over two`,
          t`Every shift opens and closes with counted cash`,
          t`Receipts at 58 or 80 mm, printed from the browser`,
        ]}
      >
        <SellScreen />
      </Feature>
      <Feature
        layout="end"
        name={t`Sales Management`}
        text={t`Every sale, return and unpaid invoice stays on record, with who still has to pay.`}
        points={[
          t`Sell on credit, up to the limit you set for the customer`,
          t`Returns count only after a manager or owner approves them`,
          t`A wrong sale is voided, never deleted`,
        ]}
      >
        <SalesScreen />
      </Feature>
      <Feature
        layout="wide"
        name={t`Purchasing`}
        text={t`From order to payment, each step is a document of its own. None can go beyond what is still open.`}
        points={[t`Partial deliveries, bills and payments`, t`Draft orders overnight for items that run low`, t`Returns to suppliers`]}
      >
        <PurchasingScreen />
      </Feature>
      <Feature
        layout="start"
        name={t`Inventory#feature`}
        text={t`See what is on the shelf and what it is worth, in every warehouse, after every movement.`}
        points={[
          t`Moving average cost, worked out at each receipt`,
          t`Stock counts and transfers between warehouses`,
          t`Nothing can be sold that is not in stock`,
        ]}
      >
        <StockScreen />
      </Feature>
    </div>
    <Accounting />
    <div className="wrap">
      <Feature
        layout="wide"
        name={t`Financial Visibility`}
        text={t`Reports read the same entries, so they are current after every sale, and both sides always meet.`}
        points={[t`Open an account to see what is behind it`, t`Cash flow, tax, and who owes what`, t`Every report as a file for Excel`]}
      >
        <Reports />
      </Feature>
    </div>
  </section>
);

// --- How it works

const HowItWorks = () => (
  <section id="how-it-works" className="how">
    <div className="wrap">
      <h2>{t`From the shop to the books in three steps`}</h2>
      <p className="lead">{t`A delivery of coffee, followed from the door to the ledger.`}</p>
      <ol>
        <li>
          <h3>{t`You record what happened`}</h3>
          <p>{t`35 Kopi arrive from PT Jaya. You enter how many came and what they cost.`}</p>
          <div className="stop">
            <dl>
              <Field label={t`Supplier`} value="PT Jaya" />
              <Field label={t`Item`} value="Kopi" />
              <Field label={t`Quantity`} value="35" />
              <Field label={t`Price`} value={showAmount('22000')} />
            </dl>
            <p className="passes">{showAmount('770000')}</p>
          </div>
        </li>
        <li>
          <h3>{t`${BRAND} works it out`}</h3>
          <p>{t`It checks the document, gives it a number, and brings stock and average cost up to date.`}</p>
          <div className="stop">
            <dl className="changes">
              <div><dt>{t`In stock`}</dt><dd>35<Icon path={ARROW} /><strong>70</strong></dd></div>
              <div><dt>{t`Average cost`}</dt><dd>{showAmount('20000')}<Icon path={ARROW} /><strong>{showAmount('21000')}</strong></dd></div>
              <div><dt>{t`Number`}</dt><dd><strong>{RECEIPT}</strong></dd></div>
            </dl>
            <p className="passes">{showAmount('770000')}</p>
          </div>
        </li>
        <li>
          <h3>{t`The entry is in the books`}</h3>
          <p>{t`The balanced entry is recorded in the same moment, and your reports include it.`}</p>
          <div className="stop">
            <TAccount debit={[INVENTORY, showAmount('770000')]} credit={[NOT_INVOICED, showAmount('770000')]} />
            <p className="passes"><Icon path={CHECK} />{t`Balanced`}</p>
          </div>
        </li>
      </ol>
    </div>
  </section>
);

// --- Why, questions, and the end

const REASONS: [name: string, text: string][] = [
  [t`Less manual bookkeeping`, t`Sales, purchases, payments and stock counts post their own entries. What is left by hand is the unusual, such as loans and depreciation.`],
  [t`Operations and books that belong together`, t`A document and its entry are one record. Neither can exist without the other.`],
  [t`The same event, booked the same way`, t`It does not matter who was at the till. What was posted is never edited: a mistake is reversed, and both stay visible.`],
  [t`A clear view of the business`, t`See what was sold, what is in stock and who still has to pay. An alert tells you when an item runs low or the books do not agree.`],
  [t`Separate companies, one account`, t`Each company has its own people, stock and books, kept apart in the database. Somebody who works for several signs in once and chooses.`],
];
const Why = () => (
  <section id="benefits" className="why">
    <div className="wrap">
      <h2>{t`Why ${BRAND}`}</h2>
      <dl>{REASONS.map(([name, text]) => <div key={name}><dt>{name}</dt><dd>{text}</dd></div>)}</dl>
    </div>
  </section>
);

const QUESTIONS: [question: string, answer: string][] = [
  [t`What is ${BRAND}?`, t`A web app for sales, purchasing and stock that keeps the books at the same time. It is for shops and other small and medium businesses, and for the accountants who check their figures. It needs an internet connection.`],
  [t`How does automatic accounting work?`, t`You record what happened, such as a sale or a delivery. The posting rule of that event picks the accounts and writes the entry, together with the document and its stock movement. If one of them cannot be saved, none of them is.`],
  [t`Does every transaction generate a journal entry?`, t`Every posted event that changes money, debts or the value of stock does. Drafts, purchase orders and transfers between warehouses do not, because they change none of these. For loans, depreciation and the like, your accountant writes a manual journal.`],
  [t`Can multiple companies use the platform?`, t`Yes. Each company has its own items, people, accounts and reports, and cannot see those of others. One person can belong to several companies. Reports always cover one company.`],
  [t`How does inventory connect to accounting?`, t`Stock is kept as quantity and value. A receipt adds both, and a sale takes goods out at their average cost. The entry moves the same value, so the Inventory account equals the stock. A check every night compares them, and an alert appears if they differ.`],
  [t`How do I get started?`, t`Choose “Get started”, enter your email address, and open the link we send you. Name your company and set up the second step for signing in. A chart of accounts, payment methods and a warehouse are ready. Then add your items and opening balances.`],
];
const Questions = () => (
  <section id="faq" className="faq">
    <div className="wrap">
      <h2>{t`Questions and answers`}</h2>
      <div>
        {QUESTIONS.map(([question, answer]) => (
          <details key={question}><summary>{question}</summary><p>{answer}</p></details>
        ))}
      </div>
    </div>
  </section>
);

const SECTIONS: [id: string, name: string][] = [
  ['features', t`Features`], ['how-it-works', t`How it works`], ['benefits', t`Benefits`], ['faq', t`FAQ`],
];

function Header() {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const close = () => { setOpen(false); };
  return (
    <header
      className={open ? 'open' : undefined}
      onKeyDown={({ key }) => {
        if (key !== 'Escape' || !open) return;
        close();
        button.current?.focus();
      }}
    >
      <div className="wrap">
        <a className="identity" href="#top" onClick={close}><Logo />{BRAND}</a>
        <nav id="menu" aria-label={t`Main menu`}>
          {SECTIONS.map(([id, name]) => <a key={id} href={`#${id}`} onClick={close}>{name}</a>)}
          <LanguageSwitch />
          <Link to="/sign-in">{t`Sign in`}</Link>
        </nav>
        <GetStarted />
        <button
          ref={button}
          type="button"
          className="menu"
          aria-expanded={open}
          aria-controls="menu"
          aria-label={t`Main menu`}
          onClick={() => { setOpen(!open); }}
        >
          <Icon path={open ? 'M6 6l12 12M18 6L6 18' : 'M4 8h16M4 16h16'} />
        </button>
      </div>
    </header>
  );
}

const Footer = () => (
  <footer>
    <div className="wrap">
      <div className="about">
        <p className="identity"><Logo />{BRAND}</p>
        <p>{t`POS with automatic accounting`}</p>
      </div>
      <nav aria-label={t`On this page`}>
        <h2>{t`On this page`}</h2>
        {SECTIONS.map(([id, name]) => <a key={id} href={`#${id}`}>{name}</a>)}
      </nav>
      <nav aria-label={t`Your account`}>
        <h2>{t`Your account`}</h2>
        <Link to="/sign-in">{t`Sign in`}</Link>
        <Link to="/signup">{t`Create a company`}</Link>
        <Link to="/forgot-password">{t`Forgot your password?`}</Link>
      </nav>
      <nav aria-label={t`Documentation`}>
        <h2>{t`Documentation`}</h2>
        <a href={`${API_PREFIX}/openapi.json`}>{t`API description (OpenAPI)`}</a>
      </nav>
      <p className="copyright">© {new Date().getFullYear()} {BRAND}</p>
    </div>
  </footer>
);

export function Landing() {
  useEffect(() => {
    document.title = t`${BRAND}: POS with automatic accounting`;
    // The browser looked for this place before the page was there.
    const place = window.location.hash.slice(1);
    if (place) document.getElementById(place)?.scrollIntoView();
  }, []);
  return (
    <div className="landing" id="top">
      <a className="skip" href="#content">{t`Skip to the content`}</a>
      <Header />
      <main id="content">
        <section className="hero">
          <div className="wrap">
            <h1><span>{t`Run your business.`}</span> <span>{t`Let accounting take care of itself.`}</span></h1>
            <p>{t`Manage sales, purchasing, and inventory in one platform. Every transaction automatically becomes a balanced accounting entry, keeping your financial records in sync with your business.`}</p>
            <div className="actions">
              <GetStarted />
              <a className="action second" href="#features">{t`Explore features`}</a>
            </div>
          </div>
        </section>
        <Demonstration />
        <Picture />
        <Features />
        <HowItWorks />
        <Why />
        <Questions />
        <section className="closing">
          <div className="wrap">
            <h2>{t`Your business runs on transactions. Your accounting should too.`}</h2>
            <div>
              <p>{t`Bring your operations and accounting together with ${BRAND}.`}</p>
              <GetStarted />
            </div>
          </div>
        </section>
      </main>
      <Footer />
    </div>
  );
}
