import {
  can,
  Decimal,
  goodsReceiptSchema,
  listResponseSchema,
  purchaseOrderSchema,
  supplierSchema,
  type GoodsReceipt,
  type OrderStatus,
  type PurchaseOrder,
} from '@pos/shared';
import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Messages, text } from './accounting-setup.tsx';
import { showAmount, showDate, trimAmount } from './amounts.ts';
import { api } from './api.ts';
import { useAction } from './form.tsx';
import { noteText, t, term } from './language.ts';
import { loadAll, loadFirst, useRecords } from './records.ts';
import { useSession } from './session.tsx';
import {
  DocumentForm,
  StockDocuments,
  WarehouseSelect,
  type StockDocumentKind,
} from './stock-documents.tsx';
import { Empty, Find, More, PageHead, Status, type Tone } from './ui.tsx';

const orderList = listResponseSchema(purchaseOrderSchema);
const supplierList = listResponseSchema(supplierSchema);
const loadSuppliers = () => loadAll('/suppliers', supplierList);
const PAGE = 50;

const PRICE_HINT = t`Prices are per unit, without PPN that you claim back.`;
const STATUS: Record<OrderStatus, string> = {
  draft: term('draft'),
  approved: t`nothing received yet`,
  partial: t`partly received`,
  closed: term('closed'),
  cancelled: term('cancelled'),
};
const TONES: Record<OrderStatus, Tone> = { draft: 'warn', approved: 'warn', partial: 'warn', closed: 'good', cancelled: 'quiet' };

export function SupplierSelect(props: {
  selected: string | undefined;
  onChange?: (id: string) => void;
}) {
  const { selected, onChange } = props;
  const { error, data } = useRecords(loadSuppliers);
  const suppliers = data?.filter(({ id, active }) => active || id === selected);
  return (
    <label>
      {t`Supplier`}
      {/* Keyed, because the choice can only be shown once the list is there. */}
      <select
        key={suppliers ? 'ready' : 'loading'}
        name="supplier"
        defaultValue={selected ?? ''}
        required
        onChange={(event) => onChange?.(event.target.value)}
      >
        <option value="">{error ?? t`Choose a supplier`}</option>
        {suppliers?.map(({ id, code, name }) => (
          <option key={id} value={id}>{code} {name}</option>
        ))}
      </select>
    </label>
  );
}

const orderTotal = ({ lines }: PurchaseOrder) =>
  Decimal.sum(0, ...lines.map(({ qty, price }) => new Decimal(qty).times(price))).toFixed();

function OrderLines({ order }: { order: PurchaseOrder }) {
  const showReceived = order.status !== 'draft' && order.status !== 'cancelled';
  return (
    <table className="lines">
      <thead>
        <tr>
          <th>{t`Item`}</th>
          <th>{t`Ordered`}</th>
          <th>{t`Unit price`}</th>
          {showReceived && <th>{t`Received`}</th>}
        </tr>
      </thead>
      <tbody>
        {order.lines.map(({ itemId, sku, name, qty, price, receivedQty }) => (
          <tr key={itemId}>
            <td>{sku} {name}</td>
            <td>{showAmount(qty)}</td>
            <td>{showAmount(price)}</td>
            {showReceived && <td>{showAmount(receivedQty)}</td>}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const ACTIONS = {
  approve: { label: t`Approve`, done: t`Approved`, question: null },
  cancel: { label: t`Cancel order`, done: t`Cancelled`, question: t`Cancel this order?` },
  close: {
    label: t`Close order`,
    done: t`Closed`,
    question: t`Close this order? Do this when the rest will not come.`,
  },
} as const;
type Action = keyof typeof ACTIONS;
const actionsFor = (status: OrderStatus): Action[] => {
  if (status === 'draft') return ['approve', 'cancel'];
  if (status === 'approved') return ['cancel'];
  return status === 'partial' ? ['close'] : [];
};

export function PurchaseOrders() {
  const { tenant } = useSession();
  const canEdit = can(tenant.role, 'manage_operations');
  const [q, setQ] = useState('');
  const [count, setCount] = useState(PAGE);
  const load = useMemo(() => {
    const path = q ? `/purchase-orders?q=${encodeURIComponent(q)}` : '/purchase-orders';
    return () => loadFirst(path, orderList, count);
  }, [q, count]);
  const { busy, error, notice, data, change } = useRecords(load);
  const [draft, setDraft] = useState<PurchaseOrder | null>(null);
  // Changes after each save, which empties the form.
  const [saves, setSaves] = useState(0);
  const startOver = () => {
    setDraft(null);
    setSaves((n) => n + 1);
  };
  const act = ({ id, version, number }: PurchaseOrder, action: Action) => {
    const { done, question } = ACTIONS[action];
    if (question && !window.confirm(question)) return;
    change(async () => {
      const order = await api(`/purchase-orders/${id}/${action}`, purchaseOrderSchema, {
        method: 'POST',
        body: { version },
        // The same when it is retried, so nothing happens twice.
        idempotencyKey: `${action}-${id}-${version}`,
      });
      return `${done} ${order.number ?? number ?? t`the draft`}`;
    }, () => { if (draft?.id === id) startOver(); });
  };

  return (
    <>
      <PageHead title={t`Purchase orders`}><Link to="/goods-receipts">{t`Goods receipts`}</Link></PageHead>
      {canEdit && (
        <>
          <h2>{draft ? t`Edit the draft` : t`New purchase order`}</h2>
          <p>{PRICE_HINT}</p>
          <DocumentForm
            key={`${draft?.id ?? 'new'} ${draft?.version ?? 0} ${saves}`}
            draft={
              draft && {
                note: draft.note,
                lines: draft.lines.map(({ itemId, sku, name, qty, price }) => ({
                  itemId,
                  sku,
                  name,
                  quantity: trimAmount(qty),
                  cost: trimAmount(price),
                })),
              }
            }
            isNew={!draft}
            quantityLabel={t`Quantity`}
            costLabel={t`Unit price`}
            busy={busy}
            onCancel={startOver}
            onSave={(form, lines) => {
              const body = {
                supplierId: text(form, 'supplier'),
                note: text(form, 'note'),
                lines: lines.map(({ itemId, quantity, cost }) => ({
                  itemId,
                  qty: quantity,
                  price: cost,
                })),
              };
              change(async () => {
                await (draft
                  ? api(`/purchase-orders/${draft.id}`, purchaseOrderSchema, {
                      method: 'PATCH',
                      body: { ...body, version: draft.version },
                    })
                  : api('/purchase-orders', purchaseOrderSchema, { method: 'POST', body }));
                return t`Draft saved. Check it below, then approve it`;
              }, startOver);
            }}
          >
            <SupplierSelect selected={draft?.supplierId} />
          </DocumentForm>
        </>
      )}
      <Messages notice={notice} error={error} />
      <Find label={t`Find by number, supplier or note`} onFind={(wanted) => { setCount(PAGE); setQ(wanted); }} />
      {data?.items.length === 0 && <Empty>{q ? t`Nothing found for “${q}”.` : t`There are no purchase orders yet.`}</Empty>}
      <ul className="records docs" aria-busy={!data}>
        {data?.items.map((order) => {
          const { id, number, status, docDate, supplierName, note } = order;
          const name = number ?? t`draft for ${supplierName}`;
          return (
            <li key={id}>
              <span className="grow">
                {number && <strong>{number}</strong>}{' '}
                {[supplierName, noteText(note)].filter(Boolean).join(', ')}
              </span>
              <small>{showDate(docDate)}</small>
              <Status tone={TONES[status]}>{STATUS[status]}</Status>
              <strong>{showAmount(orderTotal(order))}</strong>
              <span className="actions">
                {canEdit && status === 'draft' && (
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={t`Edit ${name}`}
                    onClick={() => { setDraft(order); }}
                  >
                    {t`Edit`}
                  </button>
                )}
                {canEdit && (status === 'approved' || status === 'partial') && (
                  <Link to={`/goods-receipts?order=${id}`} aria-label={t`Receive goods of ${name}`}>
                    {t`Receive goods`}
                  </Link>
                )}
                {canEdit && actionsFor(status).map((action) => (
                  <button
                    key={action}
                    type="button"
                    className={action === 'approve' ? 'next' : 'undo'}
                    disabled={busy}
                    aria-label={`${ACTIONS[action].label}: ${name}`}
                    onClick={() => { act(order, action); }}
                  >
                    {ACTIONS[action].label}
                  </button>
                ))}
              </span>
              <OrderLines order={order} />
            </li>
          );
        })}
      </ul>
      <More show={data?.hasMore} busy={busy} onMore={() => { setCount(count + PAGE); }} />
    </>
  );
}

// --- Goods receipts

const RECEIPTS: StockDocumentKind<GoodsReceipt> = {
  title: t`Goods receipts`,
  intro: t`Enter what arrived. For ordered goods, start from the purchase order. ${PRICE_HINT}`,
  label: t`goods receipt`,
  path: '/goods-receipts',
  schema: goodsReceiptSchema,
  list: listResponseSchema(goodsReceiptSchema),
  quantityLabel: t`Received`,
  costLabel: t`Unit cost`,
  none: t`There are no goods receipts yet.`,
  linesOf: ({ lines }) =>
    lines.map(({ itemId, sku, name, qty, cost }) => ({
      itemId,
      sku,
      name,
      quantity: trimAmount(qty),
      cost: trimAmount(cost),
    })),
  fixedItems: ({ poId }) => poId !== null,
  toBody: (form, lines) => ({
    poId: text(form, 'order') || null,
    supplierId: text(form, 'supplier'),
    warehouseId: text(form, 'warehouse'),
    lines: lines.map(({ itemId, quantity, cost }) => ({ itemId, qty: quantity, cost })),
  }),
  fields: (warehouses, receipt) => (
    <>
      <input type="hidden" name="order" value={receipt?.poId ?? ''} />
      {receipt?.poId ? (
        <>
          <input type="hidden" name="supplier" value={receipt.supplierId} />
          <p>{t`For order ${receipt.poNumber} from ${receipt.supplierName}`}</p>
        </>
      ) : (
        <SupplierSelect selected={receipt?.supplierId} />
      )}
      <WarehouseSelect
        label={t`Warehouse`}
        name="warehouse"
        warehouses={warehouses}
        selected={receipt?.warehouseId || undefined}
      />
    </>
  ),
  describe: ({ supplierName, poNumber, warehouseId }, warehouseName) =>
    [supplierName, poNumber && t`order ${poNumber}`, t`into ${warehouseName(warehouseId)}`]
      .filter(Boolean)
      .join(', '),
  table: ({ lines }) => (
    <table className="lines">
      <thead>
        <tr><th>{t`Item`}</th><th>{t`Received`}</th><th>{t`Unit cost`}</th></tr>
      </thead>
      <tbody>
        {lines.map(({ itemId, sku, name, qty, cost }) => (
          <tr key={itemId}>
            <td>{sku} {name}</td>
            <td>{showAmount(qty)}</td>
            <td>{showAmount(cost)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  ),
};

/** A new receipt of all that is still open on an order. */
function receiptOf(order: PurchaseOrder): GoodsReceipt {
  return {
    id: `order ${order.id}`,
    number: null,
    status: 'draft',
    docDate: order.docDate,
    note: null,
    reversesId: null,
    reversedById: null,
    version: order.version,
    poId: order.id,
    poNumber: order.number,
    supplierId: order.supplierId,
    supplierName: order.supplierName,
    warehouseId: '',
    lines: order.lines.flatMap(({ itemId, sku, name, qty, price, receivedQty }) => {
      const open = new Decimal(qty).minus(receivedQty);
      return open.gt(0) ? [{ itemId, sku, name, qty: open.toFixed(4), cost: price }] : [];
    }),
  };
}

export function GoodsReceipts() {
  const [params, setParams] = useSearchParams();
  const orderId = params.get('order');
  const { error, run } = useAction();
  const [order, setOrder] = useState<PurchaseOrder | null>(null);
  useEffect(() => {
    if (!orderId) return;
    void run(async () => {
      setOrder(await api(`/purchase-orders/${encodeURIComponent(orderId)}`, purchaseOrderSchema));
    });
    // `run` only reports progress and errors, so it does not decide when to load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderId]);
  const start = useMemo(
    () => (orderId && order?.id === orderId ? receiptOf(order) : null),
    [orderId, order],
  );
  return (
    <>
      <PageHead title={RECEIPTS.title}><Link to="/purchase-orders">{t`Purchase orders`}</Link></PageHead>
      {error && <p role="alert">{error}</p>}
      <StockDocuments
        kind={RECEIPTS}
        start={start}
        onSaved={() => { setParams({}, { replace: true }); }}
      />
    </>
  );
}
