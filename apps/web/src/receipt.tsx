import { Decimal, roundMoney, type CompanySettings, type Sale } from '@pos/shared';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { showAmount, showDate } from './amounts.ts';
import { locale, t } from './language.ts';

/** The paper in millimetres. Printers leave a border, so the text is narrower. */
const PAPERS = { 58: 48, 80: 72 } as const;
type Paper = keyof typeof PAPERS;
const PAPER_PLACE = 'receipt-paper';
const MM_PER_PX = 25.4 / 96;

/** What the till knows about the cash. It is not stored, so a reprint does not show it. */
export interface CashGiven {
  received: string;
  change: string;
}
interface Props {
  sale: Sale;
  settings: CompanySettings;
  cash?: CashGiven | undefined;
}

const show = (amount: Decimal) => showAmount(amount.toFixed());
const showTime = (time: string, timeZone: string) =>
  new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(new Date(time));

/** Splits the tax in what was added to the prices and what they contained already. */
function amountsOf({ lines, tax }: Sale, decimals: number) {
  const shown = lines.map((line) => {
    const full = roundMoney(new Decimal(line.qty).times(line.price), decimals);
    const amount = full.minus(line.discount);
    return { ...line, full, amount, added: new Decimal(line.netAmount).plus(line.taxAmount).minus(amount) };
  });
  const added = Decimal.sum(0, ...shown.map((line) => line.added));
  return {
    lines: shown,
    subtotal: Decimal.sum(0, ...shown.map(({ amount }) => amount)),
    added,
    included: new Decimal(tax).minus(added),
  };
}

function Receipt({ sale, settings, cash }: Props) {
  const { lines, subtotal, added, included } = amountsOf(sale, settings.decimals);
  const rounding = new Decimal(sale.rounding);
  return (
    <>
      <h2>{settings.name}</h2>
      <p>
        {sale.number}<br />
        {sale.postedAt && showTime(sale.postedAt, settings.timezone)}<br />
        {sale.registerName}
        {sale.customerName && <><br />{t`Customer: ${sale.customerName}`}</>}
      </p>
      <dl>
        {lines.map(({ name, qty, price, discount, full }, index) => (
          <div key={index} className="item">
            <dt className="name">{name}</dt>
            <dt>{showAmount(qty)} × {showAmount(price)}</dt>
            <dd>{show(full)}</dd>
            {/[1-9]/.test(discount) && <><dt>{t`Discount`}</dt><dd>-{showAmount(discount)}</dd></>}
          </div>
        ))}
      </dl>
      <dl>
        {(!added.isZero() || !rounding.isZero()) && <><dt>{t`Subtotal`}</dt><dd>{show(subtotal)}</dd></>}
        {!added.isZero() && <><dt>{t`Tax`}</dt><dd>{show(added)}</dd></>}
        {!rounding.isZero() && <><dt>{t`Rounding`}</dt><dd>{show(rounding)}</dd></>}
        <dt className="total">{t`Total ${settings.currency}`}</dt>
        <dd className="total">{showAmount(sale.total)}</dd>
      </dl>
      <dl>
        {sale.payments.map(({ methodName, amount, reference }, index) => (
          <div key={index} className="item">
            <dt>{methodName}{reference && ` ${reference}`}</dt><dd>{showAmount(amount)}</dd>
          </div>
        ))}
        {/[1-9]/.test(sale.credit) && sale.dueDate && (
          <><dt>{t`On credit, due ${showDate(sale.dueDate)}`}</dt><dd>{showAmount(sale.credit)}</dd></>
        )}
        {cash && (
          <>
            <dt>{t`Cash received`}</dt><dd>{showAmount(cash.received)}</dd>
            <dt>{t`Change`}</dt><dd>{showAmount(cash.change)}</dd>
          </>
        )}
      </dl>
      {!included.isZero() && <p>{t`Prices include ${show(included)} tax`}</p>}
      <p>{t`Thank you`}</p>
    </>
  );
}

/**
 * Prints a receipt from the browser. The copy to print sits outside the app, so that nothing else
 * is on the paper, and the page is as long as the receipt.
 */
export function PrintReceipt(props: Props & { preview?: boolean; onPrinted?: () => void }) {
  const { preview, onPrinted, ...receipt } = props;
  const [paper, setPaper] = useState<Paper>(() => (localStorage.getItem(PAPER_PLACE) === '58' ? 58 : 80));
  const copy = useRef<HTMLDivElement>(null);
  const page = useRef<HTMLStyleElement | null>(null);
  // Other pages print on normal paper again.
  useEffect(() => () => { page.current?.remove(); }, []);

  const print = () => {
    const height = Math.ceil((copy.current?.getBoundingClientRect().height ?? 0) * MM_PER_PX) + 2;
    page.current ??= document.head.appendChild(document.createElement('style'));
    page.current.textContent = `@page { size: ${paper}mm ${height}mm; margin: 0; }`;
    window.print();
    onPrinted?.();
  };
  const style = { width: `${PAPERS[paper]}mm` };
  return (
    <>
      <div className="row">
        <label>
          {t`Paper`}
          <select
            value={paper}
            onChange={({ target }) => {
              localStorage.setItem(PAPER_PLACE, target.value);
              setPaper(target.value === '58' ? 58 : 80);
            }}
          >
            <option value="58">{t`58 mm`}</option>
            <option value="80">{t`80 mm`}</option>
          </select>
        </label>
        <button type="button" onClick={print}>{t`Print receipt`}</button>
      </div>
      {preview && (
        <div className="receipt" style={style} role="region" aria-label={t`Receipt ${receipt.sale.number ?? ''}`}>
          <Receipt {...receipt} />
        </div>
      )}
      {createPortal(
        <div ref={copy} className="receipt to-print" style={style} aria-hidden="true">
          <Receipt {...receipt} />
        </div>,
        document.body,
      )}
    </>
  );
}
