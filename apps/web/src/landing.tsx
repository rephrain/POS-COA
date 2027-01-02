import { API_PREFIX } from '@pos/shared';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Link } from 'react-router';
import { showAmount, showDate } from './amounts.ts';
import { LanguageSwitch } from './form.tsx';
import { Seal } from './landing-seal.tsx';
import {
  ACCOUNTS, BANK, CASH, COST, INPUT_TAX, INVENTORY, NOT_INVOICED, OUTPUT_TAX, PAYABLE, RECEIVABLE, RETURNS, REVENUE,
  SHRINKAGE, STORIES, WEEK, balanceAfter, showDay, showWeekday, totalOf, type EntryLine, type Side, type WeekEvent,
} from './landing-week.ts';
import './landing.css';
import { t } from './language.ts';

// The public page. It shows no data of any company: every figure is from the practice week, see
// landing-week.ts.

const BRAND = 'POS-COA';

// --- Parts

const Logo = () => (
  <svg className="logo" viewBox="0 0 32 32" aria-hidden="true">
    <path d="M3 7h26M16 7v20" />
    <path className="debit" d="M5 14h6.5M5 20h6.5" />
    <path className="credit" d="M20.5 14H27M20.5 20H27" />
  </svg>
);
const Icon = ({ path }: { path: string }) => (
  <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d={path} /></svg>
);
const ARROW = 'M4 12h16M14 6l6 6-6 6';
const CHECK = 'M5 12.5l4.5 4.5L19 7.5';

const Start = () => (
  <Link to="/signup" className="action">{t`Start your business`}<Icon path={ARROW} /></Link>
);

/** An entry as the app shows it, with both totals under a double rule. */
function EntryTable({ lines, caption, after, lit, onLit }: {
  lines: EntryLine[];
  caption: string;
  /** Also shows what is on each account after this many events of the week. */
  after?: number;
  lit?: string | undefined;
  onLit?: (from: string | undefined) => void;
}) {
  const cell = (line: EntryLine, side: Side) => (
    <td>{line.side === side && <span className="figure" data-from={line.from}>{showAmount(line.amount)}</span>}</td>
  );
  return (
    <table className="entry">
      <caption>{caption}</caption>
      <thead>
        <tr>
          <th scope="col">{t`Account`}</th><th scope="col">{t`Debit`}</th><th scope="col">{t`Credit`}</th>
          {after !== undefined && <th scope="col">{t`Balance after`}</th>}
        </tr>
      </thead>
      <tbody>
        {lines.map((line) => (
          <tr
            key={line.account}
            className={[line.side, lit && line.from === lit && 'lit'].filter(Boolean).join(' ')}
            onPointerEnter={() => onLit?.(line.from)}
            onPointerLeave={() => onLit?.(undefined)}
          >
            <th scope="row">{line.account}</th>
            {cell(line, 'debit')}
            {cell(line, 'credit')}
            {after !== undefined && <td>{showAmount(balanceAfter(line.account, after))}</td>}
          </tr>
        ))}
      </tbody>
      <tfoot>
        <tr>
          <th scope="row">{t`Total`}</th>
          <td><span className="double">{showAmount(totalOf(lines, 'debit'))}</span></td>
          <td><span className="double">{showAmount(totalOf(lines, 'credit'))}</span></td>
          {after !== undefined && <td />}
        </tr>
      </tfoot>
    </table>
  );
}

// --- The opening: one event, from the document to the accounts

const reduced = () => window.matchMedia(`(prefers-reduced-motion: reduce)`).matches;

/** Moves each amount from its place in the document to its side of the entry. */
function post(stage: HTMLElement): void {
  // Not in tests, and not for people who asked for less motion.
  if (!('animate' in stage) || reduced()) return;
  const figures = [...stage.querySelectorAll<HTMLElement>('[data-from]')];
  // One that is still on its way would be measured where it is now.
  for (const figure of figures) for (const moving of figure.getAnimations()) moving.cancel();
  figures.forEach((figure, index) => {
    const source = stage.querySelector(`[data-id="${figure.dataset.from ?? ''}"]`);
    if (!source) return;
    const start = source.getBoundingClientRect();
    const end = figure.getBoundingClientRect();
    figure.animate(
      [
        { transform: `translate(${start.right - end.right}px, ${start.top - end.top}px)`, color: 'var(--blue)', opacity: 0 },
        { color: 'var(--blue)', opacity: 1, offset: 0.2 },
        { transform: 'none' },
      ],
      { duration: 1100, delay: 200 + index * 110, easing: 'cubic-bezier(0.16, 1, 0.3, 1)', fill: 'backwards' },
    );
  });
}

interface Thread {
  from: string;
  side: Side;
  path: string;
}
/** The way of each amount, from the edge of its paper to the top of its column in the entry. */
function threadsIn(stage: HTMLElement): Thread[] {
  const journal = stage.querySelector('.journal');
  if (!journal) return [];
  const origin = stage.getBoundingClientRect();
  const top = journal.getBoundingClientRect().top - origin.top;
  const taken: Record<Side, number> = { debit: 0, credit: 0 };
  const threads = new Map<string, Thread>();
  for (const figure of stage.querySelectorAll<HTMLElement>('[data-from]')) {
    const from = figure.dataset.from ?? '';
    const side: Side = figure.closest('tr')?.classList.contains('debit') ? 'debit' : 'credit';
    const source = stage.querySelector(`[data-id="${from}"]`);
    const paper = source?.closest<HTMLElement>('.paper');
    if (!source || !paper || threads.has(from + side)) continue;
    const edge = paper.getBoundingClientRect();
    // The cell, because the amount may still be on its way.
    const column = (figure.closest('td') ?? figure).getBoundingClientRect();
    const x = Math.round(column.right - origin.left - 6 - 14 * taken[side]++) + 0.5;
    const left = edge.right - origin.left;
    const line = source.getBoundingClientRect();
    // From where the paper will be, because it may still be arriving.
    const y = Math.round(paper.offsetTop + line.top - edge.top + line.height / 2) + 0.5;
    threads.set(from + side, {
      from,
      side,
      path: x > left + 12
        ? `M${left} ${y}H${x - 10}Q${x} ${y} ${x} ${y + 10}V${top}`
        : `M${x} ${edge.bottom - origin.top}V${top}`,
    });
  }
  return [...threads.values()];
}

function Hero() {
  const [story, setStory] = useState(STORIES[0]);
  const [lit, setLit] = useState<string>();
  const [threads, setThreads] = useState<Thread[]>([]);
  const stage = useRef<HTMLDivElement>(null);
  const { event, lines, sums, happened } = story;
  const count = WEEK.indexOf(event) + 1;
  useLayoutEffect(() => {
    const place = stage.current;
    if (!place) return;
    post(place);
    if (!('ResizeObserver' in window)) return;
    const sizes = new ResizeObserver(() => { setThreads(threadsIn(place)); });
    for (const paper of place.querySelectorAll('.paper')) sizes.observe(paper);
    sizes.observe(place);
    return () => { sizes.disconnect(); };
  }, [story]);
  /** An amount in a document. Pointing at it shows where it goes. */
  const source = (amount: string, id?: string) => (
    <span
      className={id && id === lit ? 'figure lit' : 'figure'}
      data-id={id}
      onPointerEnter={() => { setLit(id); }}
      onPointerLeave={() => { setLit(undefined); }}
    >
      {showAmount(amount)}
    </span>
  );
  return (
    <section className="hero">
      <div className="pitch">
        <h1>
          <span>{t`Every transaction has a story.`}</span>{' '}
          <span>{t`Every number has its place.`}</span>
        </h1>
        <p>{t`One connected platform for sales, purchasing, inventory, and accounting. Every supported business event automatically becomes a balanced journal entry.`}</p>
        <div className="actions">
          <Start />
          <a className="onward" href="#platform">{t`Explore the platform`}</a>
        </div>
        <div className="choices" role="group" aria-label={t`Choose what happens in the shop`}>
          {STORIES.map((other) => (
            <button
              key={other.event.number}
              type="button"
              aria-pressed={other === story}
              onClick={() => { setStory(other); setLit(undefined); }}
            >
              <span>{other.event.name}</span>
              <small>{other.event.number}</small>
              <Icon path={ARROW} />
            </button>
          ))}
        </div>
      </div>

      <div className="stage" ref={stage}>
        <div className="plate" data-bleed><Seal entry={event.entry} rings={42} /></div>
        <p className="balance">
          <span>{showAmount(totalOf(event.entry, 'debit'))}</span>
          <span>{t`on both sides`}</span>
        </p>
        <svg className="threads" aria-hidden="true">
          {threads.map(({ from, side, path }) => (
            <path key={event.number + from + side} d={path} pathLength="1" className={from === lit ? `${side} lit` : side} />
          ))}
        </svg>
        <div className="paper slip" key={event.number}>
          <h2>{story.screen}</h2>
          <p className="facts"><span>{event.number}</span><span>{showDate(event.date)}</span><span>{story.who}</span></p>
          <ul>
            {lines.map(({ name, detail, amount, id }) => (
              <li key={name}><strong>{name}</strong><span>{detail}</span>{source(amount, id)}</li>
            ))}
          </ul>
          {sums.length > 0 && (
            <dl>
              {sums.map(({ label, amount, id, strong }) => (
                <div key={label} className={strong ? 'strong' : undefined}><dt>{label}</dt><dd>{source(amount, id)}</dd></div>
              ))}
            </dl>
          )}
        </div>
        <div className="paper happened">
          <h2>{t`What changes in the shop`}</h2>
          <p><span>{happened.text}</span>{happened.amount && source(happened.amount, happened.id)}</p>
        </div>
        <div className="paper journal" aria-live="polite">
          <EntryTable lines={event.entry} caption={t`Journal entry for ${event.number}`} lit={lit} onLit={setLit} />
          <p className="balanced"><Icon path={CHECK} />{t`Debit equals credit`}</p>
        </div>
      </div>

      <div className="accounts">
        <h2>{t`The accounts afterwards`}</h2>
        <dl key={event.number}>
          {event.entry.map(({ account, side }) => (
            <div key={account} className={side}>
              <dt>{account}</dt>
              <dd><s>{showAmount(balanceAfter(account, count - 1))}</s> <strong>{showAmount(balanceAfter(account, count))}</strong></dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}

// --- The week as a score: events across, accounts down

const STEP = 1300;
/** Dots grow with the amount, by its square root so that the small ones can be seen. */
const sizeOf = (amount: string) => `${(0.4 + Math.sqrt(Number(amount) / 900000) * 0.75).toFixed(2)}rem`;
const titleOf = ({ name, date }: WeekEvent) => `${name}, ${showWeekday(date)} ${showDay(date)}`;

function Week() {
  const [at, setAt] = useState(0);
  const [playing, setPlaying] = useState(false);
  const last = WEEK.length - 1;
  const event = WEEK[at] ?? WEEK[0];
  useEffect(() => {
    if (!playing) return;
    const next = setTimeout(() => {
      if (at < last) setAt(at + 1);
      if (at + 1 >= last) setPlaying(false);
    }, STEP);
    return () => { clearTimeout(next); };
  }, [playing, at, last]);
  const go = (to: number) => {
    setPlaying(false);
    setAt(Math.min(last, Math.max(0, to)));
  };
  return (
    <section id="week" className="week">
      <div className="opening">
        <h2><span>{t`One week.`}</span> <span>{t`Fifteen events.`}</span> <span>{t`Every entry wrote itself.`}</span></h2>
        <p>{t`The practice week of a small shop. Each column is something that happened, each row an account. A line joins what was debited with what was credited.`}</p>
        <div className="controls">
          <button
            type="button"
            className="play"
            onClick={() => {
              if (!playing && at === last) setAt(0);
              setPlaying(!playing);
            }}
          >
            <Icon path={playing ? 'M8 5v14M16 5v14' : 'M7 4.5v15L19.5 12z'} />
            {playing ? t`Pause` : t`Play the week`}
          </button>
          <button type="button" aria-label={t`Previous event`} disabled={at === 0} onClick={() => { go(at - 1); }}>
            <Icon path="M20 12H4M10 6l-6 6 6 6" />
          </button>
          <button type="button" aria-label={t`Next event`} disabled={at === last} onClick={() => { go(at + 1); }}>
            <Icon path={ARROW} />
          </button>
        </div>
      </div>
      <div className="detail" aria-live={playing ? 'off' : 'polite'}>
        <div className="title">
          <p className="facts"><span>{showWeekday(event.date)} {showDay(event.date)}</span><span>{event.number}</span></p>
          <h3>{event.name}</h3>
          <p>{event.about}</p>
          <Seal entry={event.entry} rings={26} />
        </div>
        <EntryTable lines={event.entry} caption={t`What was booked for it`} after={at + 1} />
      </div>
      <table className="score" style={{ '--events': WEEK.length } as CSSProperties}>
        <caption>{t`All events of the week, and the accounts they touch`}</caption>
        <thead>
          <tr>
            <th scope="col"><span>{t`Account`}</span></th>
            {WEEK.map((other, index) => {
              const isNewDay = other.date !== WEEK[index - 1]?.date;
              return (
                <th key={other.number} scope="col" className={[isNewDay && 'day', index === at && 'now'].filter(Boolean).join(' ')}>
                  {isNewDay && <small aria-hidden="true">{showWeekday(other.date)}</small>}
                  <button type="button" aria-label={titleOf(other)} aria-pressed={index === at} onClick={() => { go(index); }} />
                </th>
              );
            })}
            <th scope="col">{t`Balance`}</th>
          </tr>
        </thead>
        <tbody>
          {ACCOUNTS.map(({ name }, row) => {
            const balance = balanceAfter(name, at + 1);
            const isTouched = event.entry.some(({ account }) => account === name);
            return (
              <tr key={name} className={isTouched ? 'touched' : undefined}>
                <th scope="row">{name}</th>
                {WEEK.map(({ entry, number, date }, index) => {
                  const line = entry.find(({ account }) => account === name);
                  const rows = entry.map(({ account }) => ACCOUNTS.findIndex((other) => other.name === account));
                  const isJoined = row >= Math.min(...rows) && row <= Math.max(...rows);
                  const kind = [
                    date !== WEEK[index - 1]?.date && 'day',
                    index === at && 'now',
                    index > at && 'later',
                    isJoined && 'joined',
                    row === Math.min(...rows) && 'first',
                    row === Math.max(...rows) && 'final',
                  ];
                  return (
                    <td key={number} className={kind.filter(Boolean).join(' ')}>
                      {line && (
                        <i className={line.side} style={{ '--size': sizeOf(line.amount) } as CSSProperties}>
                          <span>{line.side === 'debit' ? t`Debit` : t`Credit`} {showAmount(line.amount)}</span>
                        </i>
                      )}
                    </td>
                  );
                })}
                <td className={balance === '0' ? 'zero' : undefined}>{showAmount(balance)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="key">
        <span><i className="debit" />{t`Debit`}</span>
        <span><i className="credit" />{t`Credit`}</span>
        <span>{t`A larger mark is a larger amount.`}</span>
      </p>
    </section>
  );
}

// --- The platform, one part at a time

const Words = ({ name, text, points }: { name: string; text: string; points: string[] }) => (
  <div className="words">
    <h3>{name}</h3>
    <p>{text}</p>
    <ul>{points.map((point) => <li key={point}>{point}</li>)}</ul>
  </div>
);

const CART = [
  { name: 'Kopi', qty: '10', price: '33300', due: '333000' },
  { name: 'Teh', qty: '20', price: '11100', due: '222000' },
];
/** The screen of the till and the receipt that comes out of it. */
const Till = () => (
  <article className="till">
    <figure className="app">
      <figcaption><strong>{t`Sell`}</strong><span>{t`Register 1`}</span></figcaption>
      <div className="items">
        <p className="label">{t`Scan a barcode, or type a SKU or name`}</p>
        <p className="input" />
        <ul>
          {CART.map(({ name, qty, price, due }) => (
            <li key={name}>
              <strong>{name}</strong>
              <dl>
                <div><dt>{t`Quantity`}</dt><dd className="input">{qty}</dd></div>
                <div><dt>{t`Price`}</dt><dd className="input">{showAmount(price)}</dd></div>
              </dl>
              <span className="figure">{showAmount(due)}</span>
            </li>
          ))}
        </ul>
      </div>
      <div className="payment">
        <dl>
          <div><dt>{t`Tax in the total`}</dt><dd>{showAmount('55000')}</dd></div>
          <div className="sum"><dt>{t`Total`}</dt><dd>{showAmount('555000')}</dd></div>
        </dl>
        <dl>
          <div><dt>{t`Payment method`}</dt><dd className="input">{t`Cash`}</dd></div>
          <div><dt>{t`Cash received`}</dt><dd className="input">{showAmount('600000')}</dd></div>
        </dl>
      </div>
    </figure>
    <div className="printer">
      <figure className="print">
        <figcaption>{t`Receipt`}</figcaption>
        <p>{WEEK[0].number}<br />{showDate('2027-01-25')}<br />{t`Register 1`}</p>
        <dl>
          {CART.map(({ name, qty, price, due }) => (
            <div key={name}><dt>{name}<br />{qty} × {showAmount(price)}</dt><dd>{showAmount(due)}</dd></div>
          ))}
        </dl>
        <dl>
          <div className="sum"><dt>{t`Total`}</dt><dd>{showAmount('555000')}</dd></div>
          <div><dt>{t`Cash received`}</dt><dd>{showAmount('600000')}</dd></div>
          <div><dt>{t`Change`}</dt><dd>{showAmount('45000')}</dd></div>
        </dl>
        <p>{t`Thank you`}</p>
      </figure>
    </div>
    <Words
      name={t`Point of Sale`}
      text={t`Scan a barcode or type a name, take the payment, and go on to the next customer.`}
      points={[
        t`Cash, bank transfer, card, e-wallet or QR, also split over two`,
        t`Every shift opens and closes with counted cash`,
        t`Receipts at 58 or 80 mm, printed from the browser`,
      ]}
    />
  </article>
);

const SALES: { number: string; date: string; about: string; amount: string; state: string; open?: boolean }[] = [
  { number: 'INV-2027-000005', date: '2027-01-30', about: '30 Teh', amount: '333000', state: t`Paid in cash` },
  { number: 'RET-2027-000001', date: '2027-01-27', about: t`1 Teh came back`, amount: '-11100', state: t`Refunded in cash` },
  { number: 'INV-2027-000004', date: '2027-01-27', about: t`10 Kopi for Bu Sari`, amount: '333000', state: t`Still open`, open: true },
  { number: 'INV-2027-000003', date: '2027-01-25', about: '5 Kopi', amount: '166500', state: t`Paid by QR` },
  { number: 'INV-2027-000002', date: '2027-01-25', about: t`10 Kopi and 20 Teh`, amount: '555000', state: t`Paid in cash` },
];
const Sales = () => (
  <article className="sales">
    <Words
      name={t`Sales Management`}
      text={t`Every sale, return and unpaid invoice stays on record, with who still has to pay.`}
      points={[
        t`Sell on credit, up to the limit you set for the customer`,
        t`Returns count only after a manager or owner approves them`,
        t`A wrong sale is voided, never deleted`,
      ]}
    />
    <ul className="register">
      {SALES.map(({ number, date, about, amount, state, open }) => (
        <li key={number} className={open ? 'open' : undefined}>
          <span className="figure">{showAmount(amount)}</span>
          <span className="about">{about}</span>
          <small>{number}<br />{showDate(date)}</small>
          <span className="state">{state}</span>
        </li>
      ))}
    </ul>
  </article>
);

const STEPS = [
  { name: t`Purchase order`, number: 'PO-2027-000001', text: t`35 Kopi ordered`, amount: '770000', debit: [], credit: [] },
  { name: t`Goods receipt`, number: 'GR-2027-000001', text: t`35 Kopi arrived`, amount: '770000', debit: [INVENTORY], credit: [NOT_INVOICED] },
  { name: t`Supplier bill`, number: 'BILL-2027-000002', text: t`With tax, due in 30 days`, amount: '854700', debit: [NOT_INVOICED, INPUT_TAX], credit: [PAYABLE] },
  { name: t`Supplier payment`, number: 'PAY-2027-000002', text: t`By bank transfer`, amount: '854700', debit: [PAYABLE], credit: [BANK] },
];
const Purchasing = () => (
  <article className="purchasing">
    <Words
      name={t`Purchasing`}
      text={t`From order to payment, each step is a document of its own. None can go beyond what is still open.`}
      points={[t`Partial deliveries, bills and payments`, t`Draft orders overnight for items that run low`, t`Returns to suppliers`]}
    />
    <ol className="stairs">
      {STEPS.map(({ name, number, text, amount, debit, credit }, index) => (
        <li key={name} style={{ '--step': index } as CSSProperties}>
          <h4>{name}</h4>
          <small>{number}</small>
          <p>{text}</p>
          <span className="figure">{showAmount(amount)}</span>
          {debit.length > 0
            ? (
              <dl>
                <div><dt>{t`Debit`}</dt>{debit.map((account) => <dd key={account}>{account}</dd>)}</div>
                <div><dt>{t`Credit`}</dt>{credit.map((account) => <dd key={account}>{account}</dd>)}</div>
              </dl>
            )
            : <p className="none">{t`No entry yet, because nothing changed hands`}</p>}
        </li>
      ))}
    </ol>
  </article>
);

const SHELF: [event: string, date: string, qty: number][] = [
  [t`Opening stock`, '2027-01-25', 50],
  [t`Sale`, '2027-01-25', 40],
  [t`Sale`, '2027-01-25', 35],
  [t`Goods receipt`, '2027-01-26', 70],
  [t`Sale`, '2027-01-27', 60],
  [t`Stock count`, '2027-01-31', 59],
];
const Stock = () => (
  <article className="stock">
    <Words
      name={t`Inventory#feature`}
      text={t`See what is on the shelf and what it is worth, in every warehouse, after every movement.`}
      points={[
        t`Moving average cost, worked out at each receipt`,
        t`Stock counts and transfers between warehouses`,
        t`Nothing can be sold that is not in stock`,
      ]}
    />
    <div className="average">
      <p>{t`Average cost of ${'Kopi'}`}</p>
      <p className="turn"><s>{showAmount('20000')}</s><Icon path={ARROW} /><strong>{showAmount('21000')}</strong></p>
      <p className="sum">(35 × {showAmount('20000')} + 35 × {showAmount('22000')}) ÷ 70</p>
    </div>
    <figure className="shelf">
      <figcaption>{t`${'Kopi'} in stock after each movement`}</figcaption>
      <ol>
        {SHELF.map(([event, date, qty], index) => (
          <li key={qty} className={qty > (SHELF[index - 1]?.[2] ?? 99) ? 'more' : undefined} style={{ '--qty': qty } as CSSProperties}>
            <strong>{qty}</strong>
            <span>{event}<small>{showDay(date)}</small></span>
          </li>
        ))}
      </ol>
    </figure>
  </article>
);

const Platform = () => (
  <section id="platform" className="platform">
    <h2><span>{t`Four places to work.`}</span> <span>{t`One set of books.`}</span></h2>
    <Till />
    <Sales />
    <Purchasing />
    <Stock />
  </section>
);

// --- The posting rules

const MONEY = t`Cash or Bank`;
const RULES: [event: string, debit: string[], credit: string[]][] = [
  [t`Goods are received`, [INVENTORY], [NOT_INVOICED]],
  [t`A customer pays an invoice`, [MONEY], [RECEIVABLE]],
  [t`A card or QR provider pays out`, [BANK, t`Payment Fees`], [t`Payment Clearing`]],
  [t`A supplier is paid`, [PAYABLE], [MONEY]],
  [t`A stock count finds less`, [SHRINKAGE], [INVENTORY]],
  [t`A shift closes short`, [t`Cash Over/Short`], [CASH]],
  [t`An expense is paid`, [t`Operating Expenses`], [MONEY]],
  [t`The owner puts money in`, [MONEY], [t`Owner Capital`]],
];
function Rules() {
  const [chosen, setChosen] = useState(0);
  return (
    <section id="accounting" className="rules">
      <div className="opening">
        <h2><span>{t`You say what happened.`}</span> <span>{t`The rule knows the accounts.`}</span></h2>
        <p>{t`Each supported event has a posting rule that knows its accounts. You never pick debit or credit for it, and the database refuses an entry that does not balance.`}</p>
        <p>{t`Your accountant can rename and renumber the accounts, and write manual journals for everything else.`}</p>
      </div>
      <ul>
        {RULES.map(([event, debit, credit], index) => (
          <li key={event} className={index === chosen ? 'now' : undefined}>
            <button
              type="button"
              aria-expanded={index === chosen}
              aria-controls={`rule-${index}`}
              onClick={() => { setChosen(index); }}
            >
              {event}
            </button>
            <dl id={`rule-${index}`} className="t-account" hidden={index !== chosen}>
              <div><dt>{t`Debit`}</dt>{debit.map((account) => <dd key={account}>{account}</dd>)}</div>
              <div><dt>{t`Credit`}</dt>{credit.map((account) => <dd key={account}>{account}</dd>)}</div>
            </dl>
          </li>
        ))}
      </ul>
    </section>
  );
}

// --- The reports

const PROFIT: [name: string, amount: string, kind?: 'sum' | 'end'][] = [
  [REVENUE, '1250000'],
  [RETURNS, '-10000'],
  [t`Net sales`, '1240000', 'sum'],
  [COST, '755000'],
  [SHRINKAGE, '21000'],
  [t`Gross profit`, '464000', 'sum'],
  [t`Expenses`, '153500'],
  [t`Net profit`, '310500', 'end'],
];
const ASSETS: [string, number][] = [[t`Receivables and input tax`, 417700], [INVENTORY, 1494000], [CASH, 2224900], [BANK, 9965000]];
const SOURCES: [string, number][] = [[OUTPUT_TAX, 136400], [PAYABLE, 854700], [t`Equity`, 13110500]];

/** One side of the balance sheet. Both stacks have the same height, because both sides are equal. */
const Stack = ({ name, parts }: { name: string; parts: [string, number][] }) => (
  <div className="stack">
    <dl>
      {parts.map(([part, amount], index) => (
        <div key={part} className={`shade-${parts.length - index}`} style={{ flexGrow: amount }}>
          <dt>{part}</dt><dd>{showAmount(String(amount))}</dd>
        </div>
      ))}
    </dl>
    <p><span>{name}</span><strong>{showAmount('14101600')}</strong></p>
  </div>
);
const Statements = () => (
  <section className="statements">
    <h2>{t`On Sunday evening, it all adds up.`}</h2>
    <p>{t`Reports read the same entries, so they are current after every sale. Open an account to see what is behind it, or save any report as a file for Excel.`}</p>
    <table>
      <caption>{t`Profit and loss`} <small>{showDay('2027-01-25')} – {showDate('2027-01-31')}</small></caption>
      <tbody>
        {PROFIT.map(([name, amount, kind]) => (
          <tr key={name} className={kind}><th scope="row">{name}</th><td><span>{showAmount(amount)}</span></td></tr>
        ))}
      </tbody>
    </table>
    <figure>
      <figcaption>{t`Balance sheet`} <small>{showDate('2027-01-31')}</small></figcaption>
      <div>
        <Stack name={t`Assets`} parts={ASSETS} />
        <Stack name={t`Liabilities and equity`} parts={SOURCES} />
      </div>
    </figure>
  </section>
);

// --- What the books can be trusted with

const MISTAKE: [account: string, amount: string][] = [[t`Payment Clearing`, '166500'], [REVENUE, '150000'], [OUTPUT_TAX, '16500']];
/** The same lines, once as they were booked and once the other way around. */
const Mirror = ({ name, reversed, children }: { name: string; reversed?: boolean; children?: ReactNode }) => (
  <table className={reversed ? 'reversed' : undefined}>
    <caption>{name}{children}</caption>
    <thead><tr><th scope="col">{t`Account`}</th><th scope="col">{t`Debit`}</th><th scope="col">{t`Credit`}</th></tr></thead>
    <tbody>
      {MISTAKE.map(([account, amount], index) => {
        const isDebit = (index === 0) !== Boolean(reversed);
        return (
          <tr key={account}>
            <th scope="row">{account}</th>
            <td>{isDebit && showAmount(amount)}</td>
            <td>{!isDebit && showAmount(amount)}</td>
          </tr>
        );
      })}
    </tbody>
  </table>
);
const COMPANIES: [name: string, event: number][] = [[t`The café`, 0], [t`The minimarket`, 8], [t`The wholesaler`, 3]];
const Trust = () => (
  <section className="trust">
    <article className="posted">
      <h2>{t`Posted is posted.`}</h2>
      <p>{t`Nobody can edit or delete an entry, not even the owner. A mistake is reversed by a second entry, and both stay visible.`}</p>
      <div className="mirrors">
        <Mirror name={t`A sale by mistake`} />
        <Mirror name={t`The same sale, voided`} reversed />
      </div>
      <p className="aside">{t`The goods go back into stock in the same way.`}</p>
    </article>
    <article className="apart">
      <h2>{t`Every company keeps its own books.`}</h2>
      <p>{t`Each company has its own people, stock and books, kept apart in the database. Somebody who works for several signs in once and chooses.`}</p>
      <ul>
        {COMPANIES.map(([name, event]) => (
          <li key={name}><Seal entry={(WEEK[event] ?? WEEK[0]).entry} rings={22} /><span>{name}</span></li>
        ))}
      </ul>
    </article>
  </section>
);

// --- Questions, and the end

const QUESTIONS: [question: string, answer: string][] = [
  [t`What is ${BRAND}?`, t`A web app for sales, purchasing and stock that keeps the books at the same time. It is for shops and other small and medium businesses, and for the accountants who check their figures. It needs an internet connection.`],
  [t`How does automatic accounting work?`, t`You record what happened, such as a sale or a delivery. The posting rule of that event picks the accounts and writes the entry, together with the document and its stock movement. If one of them cannot be saved, none of them is.`],
  [t`Does every transaction generate a journal entry?`, t`Every posted event that changes money, debts or the value of stock does. Drafts, purchase orders and transfers between warehouses do not, because they change none of these. For loans, depreciation and the like, your accountant writes a manual journal.`],
  [t`Can multiple companies use the platform?`, t`Yes. Each company has its own items, people, accounts and reports, and cannot see those of others. One person can belong to several companies. Reports always cover one company.`],
  [t`How does inventory connect to accounting?`, t`Stock is kept as quantity and value. A receipt adds both, and a sale takes goods out at their average cost. The entry moves the same value, so the Inventory account equals the stock. A check every night compares them, and an alert appears if they differ.`],
  [t`How do I get started?`, t`Choose “Start your business”, enter your email address, and open the link we send you. Name your company and set up the second step for signing in. A chart of accounts, payment methods and a warehouse are ready. Then add your items and opening balances.`],
];
const Questions = () => (
  <section id="faq" className="faq">
    <h2>{t`Questions and answers`}</h2>
    <div>
      {QUESTIONS.map(([question, answer], index) => (
        <details key={question} name="faq" open={index === 0}>
          <summary>{question}<Icon path="M12 5v14M5 12h14" /></summary>
          <p>{answer}</p>
        </details>
      ))}
    </div>
  </section>
);

const Closing = () => (
  <section className="closing">
    <div className="plate" data-bleed><Seal entry={WEEK[0].entry} rings={56} /></div>
    <h2>{t`Where business operations become accounting automatically.`}</h2>
    <div>
      <Start />
      <Link className="onward" to="/sign-in">{t`Sign in`}</Link>
    </div>
  </section>
);

const SECTIONS: [id: string, name: string][] = [
  ['week', t`One week`], ['platform', t`Platform`], ['accounting', t`Accounting`], ['faq', t`Questions`],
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
      <a className="identity" href="#top" onClick={close}><Logo />{BRAND}</a>
      <nav id="menu" aria-label={t`Main menu`}>
        {SECTIONS.map(([id, name]) => <a key={id} href={`#${id}`} onClick={close}>{name}</a>)}
        <LanguageSwitch />
        <Link to="/sign-in">{t`Sign in`}</Link>
      </nav>
      <Start />
      <button
        ref={button}
        type="button"
        className="menu"
        aria-expanded={open}
        aria-controls="menu"
        aria-label={t`Main menu`}
        onClick={() => { setOpen(!open); }}
      >
        <Icon path={open ? 'M6 6l12 12M18 6L6 18' : 'M3 8h18M3 16h18'} />
      </button>
      {/* Debit from the left and credit from the right. They meet at the end of the page. */}
      <span className="progress" aria-hidden="true"><i /><i /></span>
    </header>
  );
}

const Footer = () => (
  <footer>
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
    <p className="source">{t`All figures on this page come from a practice company. The screens are illustrations of the app.`}</p>
    <p className="copyright">© {new Date().getFullYear()} {BRAND}</p>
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
        <Hero />
        <Week />
        <Platform />
        <Rules />
        <Statements />
        <Trust />
        <Questions />
        <Closing />
      </main>
      <Footer />
    </div>
  );
}
