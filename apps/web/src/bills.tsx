import {
  can,
  Decimal,
  itemSchema,
  listResponseSchema,
  namedSchema,
  paymentMethodSchema,
  supplierBillSchema,
  taxCodeSchema,
  unbilledSchema,
  type Account,
  type ItemKind,
  type Named,
  type PaymentMethod,
  type SupplierBill,
  type TaxCode,
  type Unbilled,
} from '@pos/shared';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { loadAccounts, Messages, text } from './accounting-setup.tsx';
import { api } from './api.ts';
import {
  AMOUNT_PATTERN,
  AMOUNT_TITLE,
  confirmReversal,
  expenseAccounts,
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
import { AddItem, showCost, WarehouseSelect } from './stock-documents.tsx';

const billList = listResponseSchema(supplierBillSchema);
const taxCodeList = listResponseSchema(taxCodeSchema);
const methodList = listResponseSchema(paymentMethodSchema);
const warehouseList = listResponseSchema(namedSchema);
const itemList = listResponseSchema(itemSchema);
const PAGE = 50;
const MATCHES = 10;

interface Line {
  key: string;
  itemId: string;
  kind: ItemKind;
  /** Null for a service, or goods that are paid at once. */
  receiptLineId: string | null;
  receiptNumber: string | null;
  accountId: string | null;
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

/** Services for a bill that is paid later, and any item for a purchase that is paid at once. */
async function findItems(wanted: string, withStock: boolean) {
  // Stock items can fill the first matches, so look at more of them when they do not fit.
  const { items } = await loadFirst(`/items?q=${encodeURIComponent(wanted)}`, itemList, 200);
  return items
    .filter(({ active, kind }) => active && (withStock || kind !== 'stock'))
    .slice(0, MATCHES)
    .map(({ id, ...item }) => ({ ...item, itemId: id }));
}

function BillForm(props: {
  taxCodes: TaxCode[];
  methods: PaymentMethod[];
  warehouses: Named[];
  /** Empty for someone who may not see the accounts. */
  accounts: Account[];
  /** The draft to edit, or null for a new bill. */
  draft: SupplierBill | null;
  busy: boolean;
  onSave: (body: object) => void;
  onCancel: () => void;
}) {
  const { taxCodes, methods, warehouses, accounts, draft, busy, onSave, onCancel } = props;
  const [supplierId, setSupplierId] = useState(draft?.supplierId ?? '');
  const [lines, setLines] = useState<Line[]>(
    draft?.lines.map((line, index) => ({
      ...line,
      key: String(index),
      qty: trimAmount(line.qty),
      price: showCost(line.price),
    })) ?? [],
  );
  const [methodId, setMethodId] = useState(draft?.methodId ?? '');
  const edit = (key: string, changes: Partial<Line>) => {
    setLines(lines.map((line) => (line.key === key ? { ...line, ...changes } : line)));
  };
  const hasStock = methodId !== '' && lines.some(({ kind }) => kind === 'stock');
  const hasServices = lines.some(({ kind }) => kind !== 'stock');
  const showAccounts = hasServices && accounts.length > 0;
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        onSave({
          supplierId,
          supplierRef: text(form, 'supplierRef'),
          docDate: text(form, 'docDate'),
          dueDate: methodId ? null : text(form, 'dueDate') || null,
          taxCreditable: form.get('taxCreditable') === 'on',
          methodId: methodId || null,
          warehouseId: hasStock ? text(form, 'warehouse') : null,
          note: text(form, 'note'),
          lines: lines.map(({ receiptLineId, itemId, accountId, qty, price, taxCodeId }) => ({
            receiptLineId,
            itemId: receiptLineId ? null : itemId,
            accountId,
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
            // The receipts were from the other supplier.
            setLines(lines.filter(({ receiptLineId }) => !receiptLineId));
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
          Payment
          <select
            value={methodId}
            onChange={(event) => {
              const next = event.target.value;
              // What fits a bill to pay later does not fit a purchase paid at once, and back.
              if (!next !== !methodId) setLines(lines.filter(({ kind }) => kind !== 'stock'));
              setMethodId(next);
            }}
          >
            <option value="">Pay later</option>
            {methods
              .filter(({ id, active, kind }) => kind !== 'clearing' && (active || id === methodId))
              .map(({ id, name }) => <option key={id} value={id}>Paid now: {name}</option>)}
          </select>
        </label>
        {!methodId && (
          <label>
            Due date (empty: usual terms)
            <input name="dueDate" type="date" defaultValue={draft?.dueDate ?? ''} />
          </label>
        )}
        {hasStock && (
          <WarehouseSelect
            label="Goods arrive in"
            name="warehouse"
            warehouses={warehouses}
            selected={draft?.warehouseId ?? undefined}
          />
        )}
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
      {supplierId && !methodId && (
        <AddReceipt
          key={supplierId}
          supplierId={supplierId}
          used={new Set(lines.flatMap(({ receiptLineId }) => receiptLineId ?? []))}
          onAdd={(goods) => {
            setLines([
              ...lines,
              ...goods.map(({ openQty, cost, ...line }): Line => ({
                ...line,
                key: line.receiptLineId,
                kind: 'stock',
                accountId: null,
                qty: trimAmount(openQty),
                price: showCost(cost),
              })),
            ]);
          }}
        />
      )}
      <AddItem
        key={methodId ? 'any' : 'services'}
        find={(wanted) => findItems(wanted, methodId !== '')}
        onAdd={({ itemId, kind, sku, name, taxCodeId }) => {
          setLines([
            ...lines,
            {
              key: crypto.randomUUID(),
              itemId,
              kind,
              receiptLineId: null,
              receiptNumber: null,
              accountId: null,
              sku,
              name,
              taxCodeId,
              qty: '1',
              price: '',
            },
          ]);
        }}
      />
      {!methodId && (
        <small>
          Search here for services and other things you do not keep in stock. Goods for your stock
          come from a receipt, unless you pay now.
        </small>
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
                {showAccounts && <th>Expense account</th>}
                <td />
              </tr>
            </thead>
            <tbody>
              {lines.map(({ key, kind, receiptNumber, accountId, sku, name, taxCodeId, ...entered }) => {
                const of = receiptNumber ? `${name} on ${receiptNumber}` : name;
                return (
                  <tr key={key}>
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
                          onChange={({ target }) => { edit(key, { [field]: target.value }); }}
                        />
                      </td>
                    ))}
                    <td>
                      <select
                        aria-label={`Tax of ${of}`}
                        value={taxCodeId}
                        onChange={({ target }) => { edit(key, { taxCodeId: target.value }); }}
                      >
                        {taxCodes
                          .filter(({ id, active }) => active || id === taxCodeId)
                          .map(({ id, name: code }) => <option key={id} value={id}>{code}</option>)}
                      </select>
                    </td>
                    {showAccounts && (
                      <td>
                        {kind !== 'stock' && (
                          <select
                            aria-label={`Expense account of ${of}`}
                            value={accountId ?? ''}
                            onChange={({ target }) => { edit(key, { accountId: target.value || null }); }}
                          >
                            <option value="">Operating Expenses</option>
                            {accounts
                              .filter(({ role }) => role !== 'OPEX')
                              .map((account) => (
                                <option key={account.id} value={account.id}>
                                  {account.code} {account.name}
                                </option>
                              ))}
                          </select>
                        )}
                      </td>
                    )}
                    <td>
                      <button
                        type="button"
                        aria-label={`Remove ${of}`}
                        onClick={() => {
                          setLines(lines.filter((line) => line.key !== key));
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
        {lines.map(({ receiptNumber, sku, name, qty, price, netAmount }, index) => (
          <tr key={index}>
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

function describeOpen(bill: SupplierBill): string {
  const { status, reversesId, methodId, dueDate, total, openAmount } = bill;
  if (status === 'reversed') return ', reversed';
  if (reversesId) return '';
  if (methodId) return status === 'posted' ? ', paid' : ', paid when posted';
  const open = new Decimal(openAmount);
  if (status === 'posted' && open.isZero()) return ', settled';
  const due = `, due ${showDate(dueDate)}`;
  return status === 'posted' && open.lt(total) ? `${due}, ${showAmount(openAmount)} open` : due;
}

export function SupplierBills() {
  const { tenant } = useSession();
  const canEdit = can(tenant.role, 'manage_operations');
  const canPay = can(tenant.role, 'pay_suppliers');
  const seesAccounts = can(tenant.role, 'manage_accounting');
  const [q, setQ] = useState('');
  const [count, setCount] = useState(PAGE);
  const load = useMemo(() => {
    const path = q ? `/supplier-bills?q=${encodeURIComponent(q)}` : '/supplier-bills';
    return async () => {
      const [bills, taxCodes, methods, warehouses, accounts] = await Promise.all([
        loadFirst(path, billList, count),
        loadAll('/tax-codes', taxCodeList),
        loadAll('/payment-methods', methodList),
        loadAll('/warehouses', warehouseList),
        seesAccounts ? loadAccounts() : [],
      ]);
      return { ...bills, taxCodes, methods, warehouses, accounts: expenseAccounts(accounts) };
    };
  }, [q, count, seesAccounts]);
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
            receipt, the cost of your stock is corrected. For something you paid at once, such as at
            the market, choose how under Payment; no receipt is needed.
          </p>
          <h2>{draft ? 'Edit the draft' : 'New supplier bill'}</h2>
          <BillForm
            key={`${draft?.id ?? 'new'} ${draft?.version ?? 0} ${saves}`}
            taxCodes={data.taxCodes}
            methods={data.methods}
            warehouses={data.warehouses}
            accounts={data.accounts}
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
          const mayAct = canPay || !bill.methodId;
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
                    disabled={busy || !mayAct}
                    aria-label={`Post ${name}`}
                    title={mayAct ? undefined : 'Someone who may pay suppliers has to post this'}
                    onClick={() => { act(bill, 'post'); }}
                  >
                    Post
                  </button>
                </>
              )}
              {canEdit && status === 'posted' && !bill.reversesId && (
                <>
                  {bill.lines.some(({ receiptLineId }) => receiptLineId) && (
                    <Link to={`/purchase-returns?bill=${id}`} aria-label={`Return goods of ${name}`}>
                      Return goods
                    </Link>
                  )}
                  <button
                    type="button"
                    disabled={busy || !mayAct}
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
