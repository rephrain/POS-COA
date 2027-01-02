import { Decimal, LOCALES, roundMoney, type CompanySettings, type Sale, type SalesReturn } from '@pos/shared';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { formatsIn } from './amounts.ts';
import { t, translator } from './language.ts';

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
type PaperProps = { preview?: boolean; onPrinted?: () => void };

// A receipt is for the customer, so it is in the language of the company and not of the device.
const WORDS = {
  id: { t: translator('id'), ...formatsIn('id') },
  en: { t: translator('en'), ...formatsIn('en') },
};
const showTime = (time: string, { language, timezone }: CompanySettings) =>
  new Intl.DateTimeFormat(LOCALES[language], { dateStyle: 'medium', timeStyle: 'short', timeZone: timezone }).format(new Date(time));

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

/** The company as it is now, also on a reprint. */
function Head({ name, address, phone, taxNumber, language }: CompanySettings) {
  const { t } = WORDS[language];
  return (
    <>
      <h2>{name}</h2>
      {address && <p className="text">{address}</p>}
      {phone && <p>{t`Phone ${phone}`}</p>}
      {taxNumber && <p>{t`NPWP ${taxNumber}`}</p>}
    </>
  );
}
function Total({ amount, settings: { currency, language } }: { amount: string; settings: CompanySettings }) {
  const { t, showAmount, showMoney } = WORDS[language];
  const shown = showMoney(amount, currency);
  return (
    <>
      {/* Once: Rp is in front of the amount already, or the currency is here. */}
      <dt className="total">{shown === showAmount(amount) ? t`Total ${currency}` : t`Total`}</dt>
      <dd className="total">{shown}</dd>
    </>
  );
}
function Foot({ receiptNote, language }: CompanySettings) {
  const { t } = WORDS[language];
  return <p className="text">{receiptNote ?? t`Thank you`}</p>;
}

function Receipt({ sale, settings, cash }: Props) {
  const { t, showAmount, showDate } = WORDS[settings.language];
  const show = (amount: Decimal) => showAmount(amount.toFixed());
  const { lines, subtotal, added, included } = amountsOf(sale, settings.decimals);
  const rounding = new Decimal(sale.rounding);
  return (
    <>
      <Head {...settings} />
      <p className="facts">
        {sale.number}<br />
        {sale.postedAt && showTime(sale.postedAt, settings)}<br />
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
        <Total amount={sale.total} settings={settings} />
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
      <Foot {...settings} />
    </>
  );
}

/** What came back and what the customer got for it. */
function ReturnReceipt({ document, settings }: { document: SalesReturn; settings: CompanySettings }) {
  const { t, showAmount } = WORDS[settings.language];
  const { number, postedAt, saleNumber, customerName, registerName, lines, rounding, tax, total, appliedAmount, refunds } = document;
  const isSet = (amount: string) => /[1-9]/.test(amount);
  return (
    <>
      <Head {...settings} />
      <p className="facts">
        <strong>{t`Return`}</strong><br />
        {number}<br />
        {t`For sale ${saleNumber}`}<br />
        {postedAt && showTime(postedAt, settings)}<br />
        {registerName}
        {customerName && <><br />{t`Customer: ${customerName}`}</>}
      </p>
      <dl>
        {lines.map(({ saleLineId, name, qty, netAmount, taxAmount }) => (
          <div key={saleLineId} className="item">
            <dt>{showAmount(qty)} × {name}</dt><dd>{showAmount(new Decimal(netAmount).plus(taxAmount).toFixed())}</dd>
          </div>
        ))}
      </dl>
      <dl>
        {isSet(rounding) && <><dt>{t`Rounding`}</dt><dd>{showAmount(rounding)}</dd></>}
        <Total amount={total} settings={settings} />
      </dl>
      <dl>
        {isSet(appliedAmount) && <><dt>{t`Taken off the invoice`}</dt><dd>{showAmount(appliedAmount)}</dd></>}
        {refunds.map(({ methodName, amount }, index) => (
          <div key={index} className="item">
            <dt>{t`Refunded, ${methodName}`}</dt><dd>{showAmount(amount)}</dd>
          </div>
        ))}
      </dl>
      {isSet(tax) && <p>{t`Includes ${showAmount(tax)} tax`}</p>}
      <Foot {...settings} />
    </>
  );
}

/**
 * Prints a receipt from the browser. The copy to print sits outside the app, so that nothing else
 * is on the paper, and the page is as long as the receipt.
 */
function Print({ number, preview, onPrinted, children }: PaperProps & { number: string | null; children: ReactNode }) {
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
        <div className="receipt" style={style} role="region" aria-label={t`Receipt ${number ?? ''}`}>
          {children}
        </div>
      )}
      {createPortal(
        <div ref={copy} className="receipt to-print" style={style} aria-hidden="true">
          {children}
        </div>,
        document.body,
      )}
    </>
  );
}

export const PrintReceipt = ({ preview, onPrinted, ...receipt }: Props & PaperProps) => (
  <Print number={receipt.sale.number} {...(preview && { preview })} {...(onPrinted && { onPrinted })}>
    <Receipt {...receipt} />
  </Print>
);
export const PrintReturn = (props: { document: SalesReturn; settings: CompanySettings }) => (
  <Print number={props.document.number} preview>
    <ReturnReceipt {...props} />
  </Print>
);
