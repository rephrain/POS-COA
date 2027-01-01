import {
  can,
  customerReceiptSchema,
  Decimal,
  invoiceSchema,
  listResponseSchema,
  paymentMethodSchema,
  shiftSchema,
  type CustomerReceipt,
  type Invoice,
  type PaymentMethod,
  type Shift,
} from '@pos/shared';
import { useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Messages, text } from './accounting-setup.tsx';
import { api } from './api.ts';
import {
  AMOUNT_PATTERN,
  AMOUNT_TITLE,
  showAmount,
  showDate,
  toAmount,
  today,
  trimAmount,
} from './entries.tsx';
import { loadAll, loadFirst, useRecords } from './records.ts';
import { useSession } from './session.tsx';

const invoiceList = listResponseSchema(invoiceSchema);
const receiptList = listResponseSchema(customerReceiptSchema);
const methodList = listResponseSchema(paymentMethodSchema);
const shiftList = listResponseSchema(shiftSchema);
const PAGE = 50;

/** Everything customers still owe, what is due first at the top. */
export const loadOpenInvoices = async (): Promise<Invoice[]> =>
  (await loadAll('/invoices?open=true', invoiceList)).sort((a, b) =>
    a.dueDate === b.dueDate ? a.number.localeCompare(b.number) : a.dueDate < b.dueDate ? -1 : 1,
  );

// --- Invoices

function stateOf({ openAmount, total, dueDate }: Invoice): string {
  const open = new Decimal(openAmount);
  if (open.isZero()) return 'nothing open';
  const partly = open.lt(total) ? ` of ${showAmount(total)}` : '';
  return `${showAmount(openAmount)}${partly} open, ${dueDate < today() ? 'overdue since' : 'due'} ${showDate(dueDate)}`;
}

/** Sales on credit. */
export function Invoices() {
  const { tenant } = useSession();
  const [q, setQ] = useState('');
  const [all, setAll] = useState(false);
  const [count, setCount] = useState(PAGE);
  const load = useMemo(() => {
    const query = new URLSearchParams({ ...(q && { q }), ...(!all && { open: 'true' }) }).toString();
    return () => loadFirst(query ? `/invoices?${query}` : '/invoices', invoiceList, count);
  }, [q, all, count]);
  const { busy, error, data } = useRecords(load);
  return (
    <>
      <h1>Invoices</h1>
      <p>Sales on credit. To sell on credit, choose the customer on the Sell screen.</p>
      <form
        className="row"
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          setCount(PAGE);
          setQ(text(new FormData(event.currentTarget), 'q').trim());
        }}
      >
        <label>
          Find by number, note or customer
          <input name="q" type="search" />
        </label>
        <button>Find</button>
        <label className="check">
          <input type="checkbox" checked={all} onChange={({ target }) => { setAll(target.checked); }} />
          Also show what is not open
        </label>
      </form>
      {error && <p role="alert">{error}</p>}
      {data?.items.length === 0 && <p>{q ? `Nothing found for “${q}”.` : 'No invoices are open.'}</p>}
      <ul className="records" aria-busy={!data}>
        {data?.items.map((invoice) => (
          <li key={invoice.id}>
            <span className="grow"><strong>{invoice.number}</strong> {invoice.customerName} {invoice.note}</span>
            <small>{showDate(invoice.docDate)}</small>
            <span>{stateOf(invoice)}</span>
            {can(tenant.role, 'receive_payments') && /[1-9]/.test(invoice.openAmount) && (
              <Link
                to={`/customer-receipts?customer=${invoice.customerId}`}
                aria-label={`Receive a payment for ${invoice.number}`}
              >
                Receive payment
              </Link>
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

// --- Receipts

/** Adds up what is typed. Null while something is not an amount yet. */
function addUp(typed: string[]): Decimal | null {
  const amounts = typed.map(toAmount).filter(Boolean);
  if (amounts.some((amount) => !new RegExp(`^${AMOUNT_PATTERN}$`).test(amount))) return null;
  return Decimal.sum(0, ...amounts);
}

function ReceiptForm(props: {
  invoices: Invoice[];
  methods: PaymentMethod[];
  shifts: Shift[];
  /** The customer to start with. */
  customer: string;
  busy: boolean;
  onSave: (body: object) => void;
}) {
  const { invoices, methods, shifts, busy, onSave } = props;
  const { email } = useSession();
  const [customerId, setCustomerId] = useState(props.customer);
  const [methodId, setMethodId] = useState(methods[0]?.id ?? '');
  const [paid, setPaid] = useState<Record<string, string>>({});
  const customers = [...new Map(invoices.map((invoice) => [invoice.customerId, invoice.customerName]))].sort(
    (a, b) => a[1].localeCompare(b[1]),
  );
  const theirs = invoices.filter((invoice) => invoice.customerId === customerId);
  const drawers = shifts.filter((shift) => shift.methodId === methodId);
  const total = addUp(Object.values(paid));
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        onSave({
          customerId,
          methodId,
          shiftId: drawers.length > 0 ? text(form, 'shiftId') : null,
          docDate: drawers.length > 0 ? today() : text(form, 'docDate'),
          note: text(form, 'note'),
          allocations: Object.entries(paid)
            .map(([saleId, amount]) => ({ saleId, amount: toAmount(amount) }))
            .filter(({ amount }) => /[1-9]/.test(amount)),
        });
      }}
    >
      <div className="row">
        <label>
          Customer
          <select
            value={customerId}
            required
            onChange={({ target }) => { setCustomerId(target.value); setPaid({}); }}
          >
            <option value="">Choose a customer</option>
            {customers.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        <label>
          Received by
          <select value={methodId} onChange={({ target }) => { setMethodId(target.value); }}>
            {methods.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        {drawers.length > 0 ? (
          <label>
            Into the drawer of
            <select
              key={methodId}
              name="shiftId"
              defaultValue={(drawers.find(({ userEmail }) => userEmail === email) ?? drawers[0])?.id}
            >
              {drawers.map(({ id, registerName, userEmail }) => (
                <option key={id} value={id}>{registerName}, {userEmail}</option>
              ))}
            </select>
          </label>
        ) : (
          <label>
            Date
            <input name="docDate" type="date" defaultValue={today()} required />
          </label>
        )}
        <label>
          Note
          <input name="note" maxLength={500} />
        </label>
      </div>
      {customerId && theirs.length === 0 && <p>This customer owes nothing.</p>}
      {theirs.length > 0 && (
        <div className="scroll">
          <table className="lines">
            <thead>
              <tr><th>Invoice</th><th>Open</th><th>Paid</th><td /></tr>
            </thead>
            <tbody>
              {theirs.map(({ id, number, dueDate, openAmount }) => (
                <tr key={id}>
                  <td>
                    {number} <small>{dueDate < today() ? 'overdue since' : 'due'} {showDate(dueDate)}</small>
                  </td>
                  <td>{showAmount(openAmount)}</td>
                  <td>
                    <input
                      aria-label={`Paid for ${number}`}
                      inputMode="decimal"
                      pattern={AMOUNT_PATTERN}
                      title={AMOUNT_TITLE}
                      value={paid[id] ?? ''}
                      onChange={({ target }) => { setPaid({ ...paid, [id]: target.value }); }}
                    />
                  </td>
                  <td>
                    <button
                      type="button"
                      aria-label={`${number} was paid in full`}
                      onClick={() => { setPaid({ ...paid, [id]: trimAmount(openAmount) }); }}
                    >
                      In full
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th>Received</th>
                <td />
                <td>{total ? showAmount(total.toFixed()) : '?'}</td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      <button disabled={busy || !total?.gt(0)}>Record payment</button>
    </form>
  );
}

export function CustomerReceipts() {
  const { tenant, email } = useSession();
  const canReceive = can(tenant.role, 'receive_payments');
  const [params] = useSearchParams();
  const [count, setCount] = useState(PAGE);
  const load = useMemo(
    () => async () => {
      const [receipts, invoices, methods, shifts] = await Promise.all([
        loadFirst('/customer-receipts', receiptList, count),
        loadOpenInvoices(),
        loadAll('/payment-methods', methodList),
        loadAll('/shifts?open=true', shiftList),
      ]);
      return {
        ...receipts,
        invoices,
        // What a card or QR provider pays out is a settlement.
        methods: methods.filter(({ active, kind }) => active && kind !== 'clearing'),
        shifts,
      };
    },
    [count],
  );
  const { busy, error, notice, data, change } = useRecords(load);
  // Changes after each save, which empties the form.
  const [saves, setSaves] = useState(0);
  // The key stays the same when the same payment is sent again, so it is never recorded twice.
  const sent = useRef({ body: '', key: '' });

  const reverse = ({ id, version, number, methodId, shiftId }: CustomerReceipt) => {
    // Cash goes back out of the drawer it came into, or of an open one with the same method.
    const drawers = (data?.shifts ?? []).filter((shift) => shift.methodId === methodId);
    const drawer =
      drawers.find((shift) => shift.id === shiftId) ??
      drawers.find(({ userEmail }) => userEmail === email) ??
      drawers[0];
    const from = drawer ? ` The money comes out of the drawer of ${drawer.registerName}, ${drawer.userEmail}.` : '';
    if (!window.confirm(`Reverse ${number ?? ''}? Its invoices are then open again.${from}`)) return;
    change(async () => {
      const reversal = await api(`/customer-receipts/${id}/reverse`, customerReceiptSchema, {
        method: 'POST',
        body: { shiftId: drawer?.id ?? null },
        idempotencyKey: `reverse-${id}-${version}-${drawer?.id ?? ''}`,
      });
      return `Posted ${reversal.number ?? ''}`;
    });
  };
  return (
    <>
      <h1>Customer payments</h1>
      {canReceive && data && (
        <>
          <p>
            Record what a customer pays of <Link to="/invoices">invoices</Link>. If something will
            never be paid, write it off under Money entries as a bad debt.
          </p>
          {data.methods.length === 0 && <p>Add a cash or bank payment method first.</p>}
          <ReceiptForm
            key={saves}
            invoices={data.invoices}
            methods={data.methods}
            shifts={data.shifts}
            customer={saves === 0 ? (params.get('customer') ?? '') : ''}
            busy={busy}
            onSave={(body) => {
              const written = JSON.stringify(body);
              if (sent.current.body !== written) sent.current = { body: written, key: crypto.randomUUID() };
              change(async () => {
                const { number } = await api('/customer-receipts', customerReceiptSchema, {
                  method: 'POST',
                  body,
                  idempotencyKey: sent.current.key,
                });
                sent.current = { body: '', key: '' };
                return `Posted ${number ?? ''}`;
              }, () => { setSaves((n) => n + 1); });
            }}
          />
        </>
      )}
      <Messages notice={notice} error={error} />
      {data?.items.length === 0 && <p>There are no customer payments yet.</p>}
      <ul className="records" aria-busy={!data}>
        {data?.items.map((receipt) => (
          <li key={receipt.id}>
            <span className="grow">
              <strong>{receipt.number}</strong>{' '}
              {[receipt.customerName, receipt.methodName, receipt.note].filter(Boolean).join(', ')}
              {receipt.allocations.length > 0 && (
                <small>
                  {' for '}
                  {receipt.allocations
                    .map(({ saleNumber, amount }) => `${saleNumber ?? ''}: ${showAmount(amount)}`)
                    .join(', ')}
                </small>
              )}
            </span>
            <small>{showDate(receipt.docDate)}{receipt.status === 'reversed' && ', reversed'}</small>
            <strong>{showAmount(receipt.amount)}</strong>
            {canReceive && receipt.status === 'posted' && !receipt.reversesId && (
              <button
                type="button"
                disabled={busy}
                aria-label={`Reverse ${receipt.number ?? ''}`}
                onClick={() => { reverse(receipt); }}
              >
                Reverse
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
