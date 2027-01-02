import {
  can,
  cashDue,
  companySettingsSchema,
  customerChoiceSchema,
  customerChoicesSchema,
  createSaleSchema,
  Decimal,
  isTaxRegistered,
  itemSchema,
  listResponseSchema,
  nonNegativeDecimalString,
  paymentMethodSchema,
  positiveDecimalString,
  priceLine,
  registerSchema,
  roundMoney,
  saleSchema,
  shiftSchema,
  taxCodeSchema,
  taxRegistrationSchema,
  type CustomerChoice,
  type Item,
  type PaymentMethod,
  type PricedLine,
  type Sale,
  type Shift,
} from '@pos/shared';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { z } from 'zod';
import { showAmount, showMoney, toAmount, toPrice, trimAmount } from './amounts.ts';
import { api, ApiRequestError } from './api.ts';
import { Icon } from './icons.tsx';
import { t } from './language.ts';
import { PrintReceipt } from './receipt.tsx';
import { loadAll, useRecords } from './records.ts';
import { useSession } from './session.tsx';
import { CloseShift, closeShift, describeCount, loadMyShift, OpenShift } from './shifts.tsx';
import { Empty, Status } from './ui.tsx';

const itemList = listResponseSchema(itemSchema);
const registerList = listResponseSchema(registerSchema);
const methodList = listResponseSchema(paymentMethodSchema);
const taxCodeList = listResponseSchema(taxCodeSchema);
const MATCHES = 10;

async function loadSetup(email: string) {
  const [shift, registers, methods, taxCodes, settings, registration] = await Promise.all([
    loadMyShift(email),
    loadAll('/registers', registerList),
    loadAll('/payment-methods', methodList),
    loadAll('/tax-codes', taxCodeList),
    api('/company-settings', companySettingsSchema),
    api('/tax-registration', taxRegistrationSchema),
  ]);
  const active = methods.filter((method) => method.active);
  const isCash = ({ kind }: PaymentMethod) => kind === 'cash';
  return {
    shift,
    registers: registers.filter((register) => register.active),
    cashMethods: active.filter(isCash),
    // The drawer of the shift first, because most customers pay cash. No other drawer can be used.
    methods: [
      ...active.filter(({ id }) => id === shift?.methodId),
      ...active.filter((method) => !isCash(method)),
    ],
    taxCodes: new Map(taxCodes.map((code) => [code.id, code])),
    settings,
    registration,
  };
}
type Setup = Awaited<ReturnType<typeof loadSetup>>;

const cartLineSchema = z.object({
  item: itemSchema,
  quantity: z.string(),
  price: z.string(),
  /** For the whole line. Empty for none. */
  discount: z.string(),
});
type CartLine = z.infer<typeof cartLineSchema>;

const paymentSchema = z.object({
  id: z.string(),
  /** Empty for the first method of the company. */
  methodId: z.string(),
  /** Cash received, or the amount of another payment. Empty for exactly what is due. */
  amount: z.string(),
  reference: z.string(),
});
type Payment = z.infer<typeof paymentSchema>;
const newPayment = (methodId = ''): Payment => ({
  id: crypto.randomUUID(),
  methodId,
  amount: '',
  reference: '',
});

const creditSchema = z.object({
  customer: customerChoiceSchema,
  /** Empty for all that is not paid now. */
  amount: z.string(),
});
type Credit = z.infer<typeof creditSchema>;

/** A sale that was sent, with what the screen needs to go on after its answer. */
const sentSchema = z.object({
  key: z.string(),
  body: createSaleSchema,
  lines: z.array(cartLineSchema),
  payments: z.array(paymentSchema),
  credit: creditSchema.nullable().default(null),
  /** Null when nothing was paid in cash. */
  cash: z.object({ received: z.string(), change: z.string() }).nullable(),
});
type Sent = z.infer<typeof sentSchema>;

/**
 * Keeps a sale until its answer is known, also when the page is reloaded meanwhile. Entering it
 * again would sell it twice, while sending it again with the same key does not.
 */
function readSent(place: string): Sent | null {
  try {
    return sentSchema.parse(JSON.parse(sessionStorage.getItem(place) ?? 'null'));
  } catch {
    return null;
  }
}

/** Whether an answer leaves open if the sale was saved. An earlier try may have been. */
function isUndecided(error: unknown, triedBefore: boolean): boolean {
  if (!(error instanceof ApiRequestError) || error.status >= 500) return true;
  return triedBefore && [401, 403, 429].includes(error.status);
}

const amountOf = (typed: string) => {
  const parsed = nonNegativeDecimalString.safeParse(toAmount(typed));
  return parsed.success ? new Decimal(parsed.data) : null;
};

/** Null while something on the line is missing or wrong. */
function priceCartLine({ item, quantity, price, discount }: CartLine, setup: Setup): PricedLine | null {
  const { settings, registration, taxCodes } = setup;
  const code = taxCodes.get(item.taxCodeId);
  const qty = positiveDecimalString.safeParse(toAmount(quantity));
  const each = amountOf(price);
  const off = amountOf(discount || '0');
  if (!code || !qty.success || !each || !off) return null;
  if (roundMoney(each.times(qty.data), settings.decimals).lt(off)) return null;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: settings.timezone }).format();
  return priceLine(
    { qty: qty.data, price: each, discount: off },
    code,
    { registered: isTaxRegistered(registration, today), decimals: settings.decimals },
  );
}

interface Settled {
  total: Decimal;
  rounding: Decimal;
  /** Null when nothing is paid in cash. */
  received: Decimal | null;
  change: Decimal;
  payments: { methodId: string; amount: string; reference: string | null }[];
  /** What each payment comes to, in the order on the screen. */
  due: Decimal[];
  /** Why the sale cannot be completed yet. */
  problem: string | null;
}

/** Works out what each payment must be. Cash comes last, because it takes the rounding. */
function settle(exact: Decimal, step: string, payments: (Payment & { method: PaymentMethod })[]): Settled {
  const none = new Decimal(0);
  const typed = payments.map(({ amount }) => (amount.trim() === '' ? null : amountOf(amount)));
  const isCash = payments.map(({ method }) => method.kind === 'cash');
  let problem = payments.some(({ amount }, index) => amount.trim() !== '' && !typed[index])
    ? t`Check the amounts of the payments.`
    : null;

  const empty = payments.filter((_, index) => !isCash[index] && !typed[index]).length;
  if (empty > 1 || (empty === 1 && isCash.includes(true))) {
    problem ??= t`Enter the amount of each payment that is not cash.`;
  }
  const entered = Decimal.sum(0, ...typed.map((amount, index) => (isCash[index] ? none : amount ?? none)));
  const rest = exact.minus(entered);
  const cash = rest.gt(0) ? cashDue(rest, step) : none;
  if (rest.isNegative()) problem ??= t`The payments are more than the total.`;
  if (rest.gt(0) && empty === 0 && !isCash.includes(true)) problem ??= t`${showAmount(rest.toFixed())} is still to be paid.`;

  const due = payments.map((_, index) =>
    isCash[index] ? cash : typed[index] ?? Decimal.max(rest, 0),
  );
  const received = typed.find((_, index) => isCash[index]) ?? cash;
  if (received.lt(cash)) problem ??= t`${showAmount(cash.minus(received).toFixed())} more cash is needed.`;

  const usesCash = isCash.includes(true) && rest.gt(0);
  return {
    total: usesCash ? entered.plus(cash) : exact,
    rounding: usesCash ? cash.minus(rest) : none,
    received: usesCash ? received : null,
    change: Decimal.max(received.minus(cash), 0),
    due,
    problem,
    payments: payments.flatMap(({ method, reference }, index) => {
      // Cash rounded down to nothing is still sent, because it explains the rounding.
      if (isCash[index] ? !usesCash : due[index]?.isZero()) return [];
      return {
        methodId: method.id,
        amount: (due[index] ?? none).toFixed(),
        reference: isCash[index] ? null : reference.trim() || null,
      };
    }),
  };
}

/**
 * Works out what is left on credit, then what each payment must be. When no credit is typed, the
 * payments are exactly what is typed, and the rest is credit.
 */
function settleWithCredit(
  exact: Decimal,
  step: string,
  payments: (Payment & { method: PaymentMethod })[],
  credit: Credit | null,
): Settled & { credit: Decimal } {
  const none = new Decimal(0);
  if (!credit) return { ...settle(exact, step, payments), credit: none };
  const refuse = (problem: string) => ({ ...settle(exact, step, payments), credit: none, problem });
  if (credit.amount.trim() !== '') {
    const owed = amountOf(credit.amount);
    if (!owed) return refuse(t`Check the amount on credit.`);
    if (owed.isZero()) return refuse(t`Nothing is left on credit. Remove the customer.`);
    if (owed.gt(exact)) return refuse(t`The amount on credit is more than the total.`);
    const settled = settle(exact.minus(owed), step, payments);
    return { ...settled, total: settled.total.plus(owed), credit: owed };
  }
  const paid = payments.map(({ amount }) => (amount.trim() === '' ? null : amountOf(amount)));
  if (paid.includes(null)) return refuse(t`Enter how much is paid now, and by which method.`);
  if (payments.some(({ method }, index) => method.kind === 'cash' && !cashDue(paid[index] ?? none, step).eq(paid[index] ?? none))) {
    return refuse(t`Cash is taken in steps of ${showAmount(step)}.`);
  }
  const now = Decimal.sum(0, ...paid.map((amount) => amount ?? none));
  const owed = exact.minus(now);
  if (owed.isNegative()) return refuse(t`The payments are more than the total.`);
  if (owed.isZero()) return refuse(t`Nothing is left on credit. Remove the customer.`);
  return { ...settle(now, step, payments), total: exact, credit: owed };
}

const findByCode = async (code: string) =>
  (await api(`/items?code=${encodeURIComponent(code)}`, itemList)).items;

const asLine = (item: Item): CartLine => ({
  item,
  quantity: '1',
  price: trimAmount(item.price),
  discount: '',
});

/** Reads the items again after a refusal. Prices that were typed in stay as they are. */
const refresh = (lines: CartLine[]) =>
  Promise.all(
    lines.map(async (line) => {
      const found = (await findByCode(line.item.sku)).find(({ id }) => id === line.item.id);
      if (!found) return line;
      const typed = line.price !== trimAmount(line.item.price);
      return { ...line, item: found, price: typed ? line.price : trimAmount(found.price) };
    }),
  );

export function Sell() {
  const { tenant, email } = useSession();
  const { busy, error, data: setup, change: request } = useRecords(useMemo(() => () => loadSetup(email), [email]));
  const mayChangePrice = can(tenant.role, 'manage_operations');
  const place = `pos-sale ${tenant.id} ${email}`;
  const registerPlace = `pos-register ${tenant.id}`;

  const [sent, setSent] = useState(() => readSent(place));
  const [lines, setLines] = useState<CartLine[]>(sent?.lines ?? []);
  const [payments, setPayments] = useState<Payment[]>(sent?.payments ?? [newPayment()]);
  const [credit, setCredit] = useState<Credit | null>(sent?.credit ?? null);
  /** What was found for a sale on credit. Null while nobody is being looked for. */
  const [buyers, setBuyers] = useState<CustomerChoice[] | null>(null);
  const buyerSearch = useRef<HTMLInputElement>(null);
  const [sold, setSold] = useState<{ sale: Sale; cash: Sent['cash'] } | null>(null);
  const [closing, setClosing] = useState(false);
  const [closed, setClosed] = useState<Shift | null>(null);

  const scanner = useRef<HTMLInputElement>(null);
  const queue = useRef(Promise.resolve());
  const [searching, setSearching] = useState(0);
  const [choices, setChoices] = useState<Item[]>([]);
  const [misses, setMisses] = useState<string[]>([]);

  const locked = busy || sent !== null;
  const ready = setup !== null;
  const shiftId = setup?.shift?.id;
  useEffect(() => {
    if (shiftId && !locked) scanner.current?.focus();
  }, [shiftId, locked]);
  // A tax code that was added after this screen was opened.
  const outdated = ready && lines.some(({ item }) => !setup.taxCodes.has(item.taxCodeId));
  useEffect(() => {
    if (outdated) request(() => Promise.resolve(''));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outdated]);

  const add = (item: Item) => {
    setSold(null);
    setLines((now) => {
      const line = now.find((other) => other.item.id === item.id);
      if (!line) return [...now, asLine(item)];
      const quantity = amountOf(line.quantity)?.plus(1).toFixed() ?? '1';
      return now.map((other) => (other === line ? { ...line, quantity } : other));
    });
  };
  const miss = (message: string) => { setMisses((now) => [...now, message]); };

  const lookUp = async (wanted: string) => {
    const exact = await findByCode(wanted);
    // The barcode of one item can be the SKU of another.
    const item = exact.find(({ barcode }) => barcode === wanted) ?? exact[0];
    if (item) {
      if (item.active) add(item);
      else miss(t`${item.name} is no longer sold.`);
      return;
    }
    // Part of a code or name is never added without asking, because it can be another item.
    const path = `/items?limit=${MATCHES}&q=${encodeURIComponent(wanted)}`;
    const found = (await api(path, itemList)).items.filter(({ active }) => active);
    if (found.length > 0) setChoices(found);
    else miss(t`No item found for ${wanted}.`);
  };
  /** Takes the code at once, so the next scan can start, and looks codes up in order. */
  const scan = () => {
    const input = scanner.current;
    const wanted = input?.value.trim();
    if (!input || !wanted) return;
    input.value = '';
    setChoices([]);
    setSearching((n) => n + 1);
    queue.current = queue.current
      .then(() => lookUp(wanted))
      .catch(() => { miss(t`Could not look up ${wanted}. Try it again.`); })
      .finally(() => { setSearching((n) => n - 1); });
  };

  const findBuyer = () => {
    const wanted = buyerSearch.current?.value.trim();
    if (!wanted) return;
    api(`/customers/choices?q=${encodeURIComponent(wanted)}`, customerChoicesSchema).then(
      ({ items }) => {
        setBuyers(items);
        if (items.length === 0) miss(t`No customer found for ${wanted}.`);
      },
      () => { miss(t`Could not look up ${wanted}. Try it again.`); },
    );
  };
  const chooseBuyer = (customer: CustomerChoice) => {
    setCredit({ customer, amount: '' });
    setBuyers(null);
    // Usually nothing is paid now. A payment that was typed in stays.
    setPayments((now) => now.filter(({ amount }) => amount.trim() !== ''));
    scanner.current?.focus();
  };

  const startOver = () => {
    setLines([]);
    setPayments([newPayment()]);
    setCredit(null);
    setBuyers(null);
    setChoices([]);
    setMisses([]);
  };
  const send = (sale: Sent, triedBefore: boolean) => {
    sessionStorage.setItem(place, JSON.stringify(sale));
    setSent(sale);
    const decided = () => {
      sessionStorage.removeItem(place);
      setSent(null);
    };
    request(async () => {
      try {
        const saved = await api('/sales', saleSchema, {
          method: 'POST',
          body: sale.body,
          idempotencyKey: sale.key,
        });
        decided();
        startOver();
        setSold({ sale: saved, cash: sale.cash });
      } catch (cause) {
        if (!isUndecided(cause, triedBefore)) {
          decided();
          // Shows the current prices. The refusal matters more than a failure to load them.
          await refresh(sale.lines).then(setLines, () => undefined);
        }
        throw cause;
      }
      return '';
    });
  };

  if (!setup) return <><h1>{t`Sell`}</h1>{error && <p role="alert">{error}</p>}</>;
  const top = (
    <>
      {sold && (
        <div className="sold">
          <div role="status">
            {t`Sold ${sold.sale.number} for ${showMoney(sold.sale.total, setup.settings.currency)}.${sold.sale.customerName && t` ${sold.sale.customerName} owes ${showAmount(sold.sale.credit)}.`}`}
            {sold.cash && <strong>{t`Change: ${showMoney(sold.cash.change, setup.settings.currency)}`}</strong>}
          </div>
          <PrintReceipt
            sale={sold.sale}
            settings={setup.settings}
            cash={sold.cash ?? undefined}
            onPrinted={() => { scanner.current?.focus(); }}
          />
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {sent && !busy && (
        <div role="alert" className="row">
          <span>
            {t`It is not known yet whether this sale was saved. Do not enter it again. Sending it again never sells it twice.`}
          </span>
          <button type="button" onClick={() => { send(sent, true); }}>{t`Send again`}</button>
        </div>
      )}
    </>
  );
  const { shift } = setup;
  const [firstMethod] = setup.methods;
  if (!shift || !firstMethod) {
    return (
      <>
        <h1>{t`Sell`}</h1>
        {closed && <p role="status">{t`Shift closed. ${describeCount(closed)}`}</p>}
        {top}
        {/* A sale without an answer comes first, because it may belong to the last shift. */}
        {!sent && (
          <OpenShift
            registers={setup.registers}
            methods={setup.cashMethods}
            usual={localStorage.getItem(registerPlace)}
            busy={busy}
            onOpen={(body) => {
              request(async () => {
                await api('/shifts', shiftSchema, {
                  method: 'POST',
                  body,
                  idempotencyKey: crypto.randomUUID(),
                });
                localStorage.setItem(registerPlace, body.registerId);
                setClosed(null);
                setSold(null);
                return '';
              });
            }}
          />
        )}
      </>
    );
  }

  const priced = lines.map((line) => priceCartLine(line, setup));
  const complete = priced.flatMap((line) => line ?? []);
  const sum = (pick: (line: PricedLine) => Decimal) => Decimal.sum(0, ...complete.map(pick));
  const paying = payments.map((payment) => ({
    ...payment,
    method: setup.methods.find(({ id }) => id === payment.methodId) ?? firstMethod,
  }));
  const settled = settleWithCredit(
    sum(({ due }) => due), setup.settings.cashRoundingStep, paying, credit,
  );
  const problem = complete.length < lines.length ? t`Check the marked items.` : settled.problem;
  const tax = sum((line) => line.tax);

  const edit = (id: string, change: Partial<CartLine>) => {
    setLines((now) => now.map((line) => (line.item.id === id ? { ...line, ...change } : line)));
  };
  /** Goes back to the scanner, so that the Enter of a scan does not press the button again. */
  const step = (id: string, by: 1 | -1) => {
    setLines((now) => now.map((line) => {
      const next = amountOf(line.quantity)?.plus(by);
      return line.item.id === id ? { ...line, quantity: next?.gt(0) ? next.toFixed() : '1' } : line;
    }));
    scanner.current?.focus();
  };
  const editPayment = (id: string, change: Partial<Payment>) => {
    setPayments((now) => now.map((payment) => (payment.id === id ? { ...payment, ...change } : payment)));
  };
  /** Cash is one payment, however it is received. */
  const methodsFor = (id: string) =>
    paying.some((other) => other.id !== id && other.method.kind === 'cash')
      ? setup.methods.filter(({ kind }) => kind !== 'cash')
      : setup.methods;
  const split = methodsFor('').find(({ id }) => !paying.some(({ method }) => method.id === id));

  const sell = () => {
    const body = createSaleSchema.parse({
      shiftId: shift.id,
      lines: lines.map(({ item, quantity, price, discount }) => ({
        itemId: item.id,
        qty: toAmount(quantity),
        price: toPrice(price),
        discount: toAmount(discount || '0'),
      })),
      payments: settled.payments,
      customerId: credit?.customer.id ?? null,
      credit: settled.credit.toFixed(),
    });
    const { received, change } = settled;
    const cash = received && { received: received.toFixed(), change: change.toFixed() };
    send({ key: crypto.randomUUID(), body, lines, payments, credit, cash }, false);
  };
  /** A scan ends with Enter. In another field it goes back to scanning, and never sells. */
  const onEnter = (event: KeyboardEvent) => {
    if (event.key !== 'Enter' || !(event.target instanceof HTMLInputElement)) return;
    event.preventDefault();
    if (event.target === scanner.current) scan();
    else if (event.target === buyerSearch.current) findBuyer();
    else scanner.current?.focus();
  };

  return (
    <>
      <div className="head">
        <h1>{t`Sell`}</h1>
        <div className="drawer">
          <Status tone="good">{shift.registerName}</Status>
          {!closing && (
            <button
              type="button"
              disabled={locked || lines.length > 0 || searching > 0}
              onClick={() => { setClosing(true); }}
            >
              {t`Close shift`}
            </button>
          )}
        </div>
      </div>
      {closing && (
        <CloseShift
          busy={locked}
          onCancel={() => { setClosing(false); }}
          onClose={(countedCash) => {
            request(async () => {
              setClosed(await closeShift(shift, countedCash));
              setClosing(false);
              setSold(null);
              return '';
            });
          }}
        />
      )}
      {top}
      <fieldset className="pos" disabled={locked || closing} onKeyDown={onEnter}>
        <section aria-label={t`Items`}>
          <div className="row keep scan">
            <label className="grow">
              {t`Scan a barcode, or type a SKU or name`}
              <span className="with-icon">
                <Icon name="search" />
                <input ref={scanner} type="search" autoComplete="off" />
              </span>
            </label>
            <button type="button" onClick={() => { scan(); scanner.current?.focus(); }}>{t`Add`}</button>
          </div>
          {misses.length > 0 && (
            <div role="alert" className="row">
              <span>{misses.join(' ')}</span>
              <button
                type="button"
                onClick={() => { setMisses([]); scanner.current?.focus(); }}
              >
                {t`OK`}
              </button>
            </div>
          )}
          {choices.length > 0 && (
            <div className="found" role="group" aria-label={t`Items found`}>
              {choices.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => { add(item); setChoices([]); scanner.current?.focus(); }}
                >
                  <span>{item.sku} {item.name}<span className="unseen">,</span></span>{' '}<span>{showAmount(item.price)}</span>
                </button>
              ))}
              {choices.length === MATCHES && <small>{t`Type more to narrow this down.`}</small>}
            </div>
          )}
          {lines.length === 0 && <Empty>{t`No items yet.`}</Empty>}
          <ul className="records cart">
            {lines.map(({ item, quantity, price, discount }, index) => {
              const due = priced[index]?.due;
              return (
                <li key={item.id}>
                  <span className="grow">
                    <strong>{item.name}</strong>{' '}
                    <small>{item.sku}{!mayChangePrice && t`, ${showAmount(item.price)} each`}</small>
                  </span>
                  <div className="field">
                    {t`Quantity`}
                    <span className="stepper">
                      <button
                        type="button"
                        aria-label={t`One less of ${item.name}`}
                        disabled={!amountOf(quantity)?.gt(1)}
                        onClick={() => { step(item.id, -1); }}
                      >
                        <Icon name="minus" />
                      </button>
                      <input
                        aria-label={t`Quantity of ${item.name}`}
                        inputMode="decimal"
                        value={quantity}
                        onChange={({ target }) => { edit(item.id, { quantity: target.value }); }}
                      />
                      <button type="button" aria-label={t`One more of ${item.name}`} onClick={() => { step(item.id, 1); }}>
                        <Icon name="plus" />
                      </button>
                    </span>
                  </div>
                  {mayChangePrice && (
                    <>
                      <label>
                        {t`Price`}
                        <input
                          aria-label={t`Price of ${item.name}`}
                          inputMode="decimal"
                          value={price}
                          onChange={({ target }) => { edit(item.id, { price: target.value }); }}
                        />
                      </label>
                      <label>
                        {t`Discount`}
                        <input
                          aria-label={t`Discount on ${item.name}, for the whole line`}
                          inputMode="decimal"
                          placeholder="0"
                          value={discount}
                          onChange={({ target }) => { edit(item.id, { discount: target.value }); }}
                        />
                      </label>
                    </>
                  )}
                  <span className="amount">
                    {due ? showAmount(due.toFixed()) : t`Check this item`}
                  </span>
                  <button
                    type="button"
                    className="undo"
                    aria-label={t`Remove ${item.name}`}
                    onClick={() => {
                      setLines((now) => now.filter((line) => line.item.id !== item.id));
                      scanner.current?.focus();
                    }}
                  >
                    {t`Remove`}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
        <section className="pay" aria-label={t`Payment`}>
          <dl className="due">
            {!tax.isZero() && <><dt>{t`Tax in the total`}</dt><dd>{showAmount(tax.toFixed())}</dd></>}
            {!settled.rounding.isZero() && (
              <><dt>{t`Cash rounding`}</dt><dd>{showAmount(settled.rounding.toFixed())}</dd></>
            )}
            <dt className="total">{t`Total`}</dt>
            <dd className="total">{showMoney(settled.total.toFixed(), setup.settings.currency)}</dd>
          </dl>
          {paying.map(({ id, method, amount, reference }, index) => {
            const nth = paying.length > 1 ? ` ${index + 1}` : '';
            const isCash = method.kind === 'cash';
            return (
              <div key={id} className="row">
                <label>
                  {t`Payment method${nth}`}
                  <select
                    value={method.id}
                    onChange={({ target }) => {
                      editPayment(id, { methodId: target.value, amount: '', reference: '' });
                    }}
                  >
                    {methodsFor(id).map((other) => (
                      <option key={other.id} value={other.id}>{other.name}</option>
                    ))}
                  </select>
                </label>
                <label>
                  {isCash ? t`Cash received` : t`Amount`}{nth}
                  <input
                    inputMode="decimal"
                    autoComplete="off"
                    placeholder={showAmount((settled.due[index] ?? new Decimal(0)).toFixed())}
                    value={amount}
                    onChange={({ target }) => { editPayment(id, { amount: target.value }); }}
                  />
                </label>
                {!isCash && (
                  <label>
                    {t`Reference${nth}`}
                    <input
                      autoComplete="off"
                      maxLength={100}
                      value={reference}
                      onChange={({ target }) => { editPayment(id, { reference: target.value }); }}
                    />
                  </label>
                )}
                {paying.length > 1 && (
                  <button
                    type="button"
                    className="undo"
                    aria-label={t`Remove payment${nth}`}
                    onClick={() => { setPayments((now) => now.filter((other) => other.id !== id)); }}
                  >
                    {t`Remove`}
                  </button>
                )}
              </div>
            );
          })}
          {split && (
            <button
              type="button"
              onClick={() => {
                // Fixes the method shown first, so it does not change with the list.
                setPayments((now) => [
                  ...now.map((payment) => ({ ...payment, methodId: payment.methodId || firstMethod.id })),
                  newPayment(split.id),
                ]);
              }}
            >
              {payments.length === 0 ? t`Add a payment` : t`Split the payment`}
            </button>
          )}
          {credit && (
            <div className="row">
              <label>
                {t`On credit to ${credit.customer.name}`}
                <input
                  inputMode="decimal"
                  autoComplete="off"
                  placeholder={showAmount(settled.credit.toFixed())}
                  value={credit.amount}
                  onChange={({ target }) => { setCredit({ ...credit, amount: target.value }); }}
                />
              </label>
              <button
                type="button"
                className="undo"
                aria-label={t`Remove ${credit.customer.name}`}
                onClick={() => {
                  setCredit(null);
                  setPayments((now) => (now.length > 0 ? now : [newPayment()]));
                }}
              >
                {t`Remove`}
              </button>
            </div>
          )}
          {!credit && !buyers && (
            <button type="button" onClick={() => { setBuyers([]); }}>{t`Sell on credit`}</button>
          )}
          {!credit && buyers && (
            <>
              <div className="row">
                <label className="grow">
                  {t`Customer code or name`}
                  <input ref={buyerSearch} type="search" autoComplete="off" />
                </label>
                <button type="button" onClick={findBuyer}>{t`Find`}</button>
                <button type="button" onClick={() => { setBuyers(null); }}>{t`Cancel`}</button>
              </div>
              <div className="row" role="group" aria-label={t`Customers found`}>
                {buyers.map((customer) => (
                  <button key={customer.id} type="button" onClick={() => { chooseBuyer(customer); }}>
                    {customer.code} {customer.name}
                  </button>
                ))}
              </div>
            </>
          )}
          {settled.change.gt(0) && !problem && lines.length > 0 && (
            <p className="change">{t`Change: ${showMoney(settled.change.toFixed(), setup.settings.currency)}`}</p>
          )}
          {lines.length > 0 && problem && <p>{problem}</p>}
          <button
            type="button"
            className="primary"
            disabled={lines.length === 0 || problem !== null || searching > 0}
            onClick={sell}
          >
            {t`Complete sale`}
          </button>
        </section>
      </fieldset>
    </>
  );
}
