import {
  can,
  Decimal,
  listResponseSchema,
  supplierBillSchema,
  taxCodeSchema,
  unbilledSchema,
  type SupplierBill,
  type TaxCode,
  type Unbilled,
} from '@pos/shared';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { Messages, text } from './accounting-setup.tsx';
import { api } from './api.ts';
import {
  AMOUNT_PATTERN,
  AMOUNT_TITLE,
  confirmReversal,
  showAmount,
  showDate,
  toAmount,
  today,
  trimAmount,
} from './entries.tsx';
import { useAction } from './form.tsx';
import { SupplierSelect } from './purchasing.tsx';
import { loadAll, loadFirst, useRecords } from './records.ts';
import { useSession } from './session.tsx';
import { showCost } from './stock-documents.tsx';

const billList = listResponseSchema(supplierBillSchema);
const taxCodeList = listResponseSchema(taxCodeSchema);
const PAGE = 50;

interface Line {
  receiptLineId: string;
  receiptNumber: string | null;
  sku: string;
  name: string;
  qty: string;
  price: string;
  taxCodeId: string;
}
const add = (values: string[]) => Decimal.sum(0, ...values).toFixed();

/** Receipts of the supplier with goods that are not billed yet. Adds all of one at once. */
function AddReceipt(props: {
  supplierId: string;
  used: Set<string>;
  onAdd: (lines: Unbilled[]) => void;
}) {
  const { supplierId, used, onAdd } = props;
  const { error, run } = useAction();
  const [goods, setGoods] = useState<Unbilled[] | null>(null);
  useEffect(() => {
    void run(async () => {
      const path = `/supplier-bills/unbilled?supplierId=${encodeURIComponent(supplierId)}`;
      setGoods((await api(path, unbilledSchema)).items);
    });
    // `run` only reports progress and errors, so it does not decide when to load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supplierId]);
  if (error) return <p role="alert">{error}</p>;
  if (!goods) return null;
  const open = goods.filter(({ receiptLineId }) => !used.has(receiptLineId));
  if (goods.length === 0) return <p>Everything received from this supplier is billed.</p>;
  return (
    <div className="row" role="group" aria-label="Received, not billed yet">
      {[...Map.groupBy(open, ({ receiptNumber }) => receiptNumber)].map(([number, lines]) => (
        <button key={number} type="button" onClick={() => { onAdd(lines); }}>
          Add {number} of {showDate(lines[0]?.receivedOn ?? '')}
        </button>
      ))}
    </div>
  );
}

function BillForm(props: {
  taxCodes: TaxCode[];
  /** The draft to edit, or null for a new bill. */
  draft: SupplierBill | null;
  busy: boolean;
  onSave: (body: object) => void;
  onCancel: () => void;
}) {
  const { taxCodes, draft, busy, onSave, onCancel } = props;
  const [supplierId, setSupplierId] = useState(draft?.supplierId ?? '');
  const [lines, setLines] = useState<Line[]>(
    draft?.lines.map((line) => ({
      ...line,
      qty: trimAmount(line.qty),
      price: showCost(line.price),
    })) ?? [],
  );
  const edit = (id: string, changes: Partial<Line>) => {
    setLines(lines.map((line) => (line.receiptLineId === id ? { ...line, ...changes } : line)));
  };
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        onSave({
          supplierId,
          supplierRef: text(form, 'supplierRef'),
          docDate: text(form, 'docDate'),
          dueDate: text(form, 'dueDate') || null,
          taxCreditable: form.get('taxCreditable') === 'on',
          note: text(form, 'note'),
          lines: lines.map(({ receiptLineId, qty, price, taxCodeId }) => ({
            receiptLineId,
            qty: toAmount(qty),
            price: toAmount(price),
            taxCodeId,
          })),
        });
      }}
    >
      <div className="row">
        <SupplierSelect
          selected={draft?.supplierId}
          onChange={(id) => {
            setSupplierId(id);
            setLines([]);
          }}
        />
        <label>
          Number on their bill
          <input name="supplierRef" maxLength={100} defaultValue={draft?.supplierRef ?? ''} />
        </label>
        <label>
          Date
          <input name="docDate" type="date" defaultValue={draft?.docDate ?? today()} required />
        </label>
        <label>
          Due date (empty: usual terms)
          <input name="dueDate" type="date" defaultValue={draft?.dueDate ?? ''} />
        </label>
        <label>
          Note
          <input name="note" maxLength={500} defaultValue={draft?.note ?? ''} />
        </label>
      </div>
      <label className="check">
        <input
          name="taxCreditable"
          type="checkbox"
          defaultChecked={draft?.taxCreditable ?? true}
        />
        We can claim the PPN back (only while registered for PPN; otherwise it is part of the cost)
      </label>
      {supplierId && (
        <AddReceipt
          key={supplierId}
          supplierId={supplierId}
          used={new Set(lines.map(({ receiptLineId }) => receiptLineId))}
          onAdd={(goods) => {
            setLines([
              ...lines,
              ...goods.map(({ openQty, cost, ...line }) => ({
                ...line,
                qty: trimAmount(openQty),
                price: showCost(cost),
              })),
            ]);
          }}
        />
      )}
      {lines.length > 0 && (
        <div className="scroll">
          <table className="lines wide">
            <thead>
              <tr>
                <th>Item</th>
                <th>Quantity</th>
                <th>Unit price before tax</th>
                <th>Tax</th>
                <td />
              </tr>
            </thead>
            <tbody>
              {lines.map(({ receiptLineId, receiptNumber, sku, name, taxCodeId, ...entered }) => {
                const of = `${name} on ${receiptNumber ?? ''}`;
                return (
                  <tr key={receiptLineId}>
                    <td>{sku} {name} <small>{receiptNumber}</small></td>
                    {([['qty', 'Quantity'], ['price', 'Unit price']] as const).map(([field, label]) => (
                      <td key={field}>
                        <input
                          aria-label={`${label} of ${of}`}
                          inputMode="decimal"
                          pattern={AMOUNT_PATTERN}
                          title={AMOUNT_TITLE}
                          value={entered[field]}
                          required
                          onChange={({ target }) => { edit(receiptLineId, { [field]: target.value }); }}
                        />
                      </td>
                    ))}
                    <td>
                      <select
                        aria-label={`Tax of ${of}`}
                        value={taxCodeId}
                        onChange={({ target }) => { edit(receiptLineId, { taxCodeId: target.value }); }}
                      >
                        {taxCodes
                          .filter(({ id, active }) => active || id === taxCodeId)
                          .map(({ id, name: code }) => <option key={id} value={id}>{code}</option>)}
                      </select>
                    </td>
                    <td>
                      <button
                        type="button"
                        aria-label={`Remove ${of}`}
                        onClick={() => {
                          setLines(lines.filter((line) => line.receiptLineId !== receiptLineId));
                        }}
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <div className="row">
        <button disabled={busy || lines.length === 0}>Save draft</button>
        {draft && <button type="button" onClick={onCancel}>Cancel editing</button>}
      </div>
    </form>
  );
}

function BillLines({ bill: { lines, total, taxCreditable } }: { bill: SupplierBill }) {
  const tax = add(lines.map(({ taxAmount }) => taxAmount));
  return (
    <table className="lines">
      <thead>
        <tr><th>Item</th><th>Quantity</th><th>Unit price</th><th>Before tax</th></tr>
      </thead>
      <tbody>
        {lines.map(({ receiptLineId, receiptNumber, sku, name, qty, price, netAmount }) => (
          <tr key={receiptLineId}>
            <td>{sku} {name} <small>{receiptNumber}</small></td>
            <td>{showAmount(qty)}</td>
            <td>{showAmount(price)}</td>
            <td>{showAmount(netAmount)}</td>
          </tr>
        ))}
      </tbody>
      <tfoot>
        {new Decimal(tax).gt(0) && (
          <tr>
            <th colSpan={3}>{taxCreditable ? 'Tax, claimed back' : 'Tax, part of the cost'}</th>
            <td>{showAmount(tax)}</td>
          </tr>
        )}
        <tr><th colSpan={3}>Total</th><td>{showAmount(total)}</td></tr>
      </tfoot>
    </table>
  );
}

function describeOpen({ status, reversesId, dueDate, total, openAmount }: SupplierBill): string {
  if (status === 'reversed') return ', reversed';
  if (reversesId) return '';
  const open = new Decimal(openAmount);
  if (status === 'posted' && open.isZero()) return ', settled';
  const due = `, due ${showDate(dueDate)}`;
  return status === 'posted' && open.lt(total) ? `${due}, ${showAmount(openAmount)} open` : due;
}

export function SupplierBills() {
  const { tenant } = useSession();
  const canEdit = can(tenant.role, 'manage_operations');
  const [q, setQ] = useState('');
  const [count, setCount] = useState(PAGE);
  const load = useMemo(() => {
    const path = q ? `/supplier-bills?q=${encodeURIComponent(q)}` : '/supplier-bills';
    return async () => {
      const [bills, taxCodes] = await Promise.all([
        loadFirst(path, billList, count),
        loadAll('/tax-codes', taxCodeList),
      ]);
      return { ...bills, taxCodes };
    };
  }, [q, count]);
  const { busy, error, notice, data, change } = useRecords(load);
  const [draft, setDraft] = useState<SupplierBill | null>(null);
  // Changes after each save, which empties the form.
  const [saves, setSaves] = useState(0);
  const startOver = () => {
    setDraft(null);
    setSaves((n) => n + 1);
  };
  // The key stays the same when the same action is retried, so nothing is posted twice.
  const act = ({ id, version }: SupplierBill, action: 'post' | 'reverse') => {
    change(async () => {
      const { number } = await api(`/supplier-bills/${id}/${action}`, supplierBillSchema, {
        method: 'POST',
        body: action === 'post' ? { version } : {},
        idempotencyKey: `${action}-${id}-${version}`,
      });
      return `Posted ${number ?? ''}`;
    }, startOver);
  };

  return (
    <>
      <h1>Supplier bills</h1>
      <p><Link to="/purchase-returns">Purchase returns</Link></p>
      {canEdit && data && (
        <>
          <p>
            Choose the supplier, then add the receipts on their bill. If a price differs from the
            receipt, the cost of your stock is corrected.
          </p>
          <h2>{draft ? 'Edit the draft' : 'New supplier bill'}</h2>
          <BillForm
            key={`${draft?.id ?? 'new'} ${draft?.version ?? 0} ${saves}`}
            taxCodes={data.taxCodes}
            draft={draft}
            busy={busy}
            onCancel={startOver}
            onSave={(body) => {
              change(async () => {
                const { total } = await (draft
                  ? api(`/supplier-bills/${draft.id}`, supplierBillSchema, {
                      method: 'PATCH',
                      body: { ...body, version: draft.version },
                    })
                  : api('/supplier-bills', supplierBillSchema, { method: 'POST', body }));
                return `Draft saved. Check that the bill also says ${showAmount(total)}, then post it`;
              }, startOver);
            }}
          />
        </>
      )}
      <Messages notice={notice} error={error} />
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
          Find by number, supplier or note
          <input name="q" type="search" />
        </label>
        <button>Find</button>
      </form>
      {data?.items.length === 0 && (
        <p>{q ? `Nothing found for “${q}”.` : 'There are no supplier bills yet.'}</p>
      )}
      <ul className="records" aria-busy={!data}>
        {data?.items.map((bill) => {
          const { id, number, status, docDate, supplierName, supplierRef, note } = bill;
          const name = number ?? `draft for ${supplierName}`;
          return (
            <li key={id}>
              <span className="grow">
                <strong>{number ?? 'Draft'}</strong>{' '}
                {[supplierName, supplierRef, note].filter(Boolean).join(', ')}
              </span>
              <small>
                {showDate(docDate)}
                {describeOpen(bill)}
              </small>
              <strong>{showAmount(bill.total)}</strong>
              {canEdit && status === 'draft' && (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`Edit ${name}`}
                    onClick={() => { setDraft(bill); }}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`Post ${name}`}
                    onClick={() => { act(bill, 'post'); }}
                  >
                    Post
                  </button>
                </>
              )}
              {canEdit && status === 'posted' && !bill.reversesId && (
                <>
                  <Link to={`/purchase-returns?bill=${id}`} aria-label={`Return goods of ${name}`}>
                    Return goods
                  </Link>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`Reverse ${name}`}
                    onClick={() => { if (confirmReversal()) act(bill, 'reverse'); }}
                  >
                    Reverse
                  </button>
                </>
              )}
              {bill.lines.length > 0 && <BillLines bill={bill} />}
            </li>
          );
        })}
      </ul>
      {data?.hasMore && (
        <button type="button" disabled={busy} onClick={() => { setCount(count + PAGE); }}>
          Show more
        </button>
      )}
    </>
  );
}
