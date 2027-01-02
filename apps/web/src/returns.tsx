import {
  can,
  listResponseSchema,
  purchaseReturnSchema,
  returnableSchema,
  unbilledSchema,
  type PurchaseReturn,
} from '@pos/shared';
import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Messages, text } from './accounting-setup.tsx';
import { AMOUNT_PATTERN, AMOUNT_TITLE, showAmount, showDate, toAmount, toPrice, trimAmount } from './amounts.ts';
import { api } from './api.ts';
import { confirmReversal } from './entries.tsx';
import { useAction } from './form.tsx';
import { noteText, t } from './language.ts';
import { SupplierSelect } from './purchasing.tsx';
import { loadFirst, useRecords } from './records.ts';
import { useSession } from './session.tsx';
import { DocumentState, Empty, More, PageHead } from './ui.tsx';

const returnList = listResponseSchema(purchaseReturnSchema);
const PAGE = 50;

interface Goods {
  receiptLineId: string;
  receiptNumber: string;
  sku: string;
  name: string;
  openQty: string;
  price: string;
}
interface Source {
  supplierId: string;
  title: string;
  items: Goods[];
}
async function loadSource(supplierId: string, billId: string | null): Promise<Source> {
  if (billId) {
    const path = `/purchase-returns/returnable?billId=${encodeURIComponent(billId)}`;
    const { supplierName, billNumber, ...bill } = await api(path, returnableSchema);
    return { ...bill, title: t`Goods of ${billNumber} from ${supplierName}` };
  }
  const path = `/supplier-bills/unbilled?supplierId=${encodeURIComponent(supplierId)}`;
  const { items } = await api(path, unbilledSchema);
  return {
    supplierId,
    title: t`Goods that are not billed yet`,
    items: items.map(({ cost, ...line }) => ({ ...line, price: cost })),
  };
}

function ReturnForm(props: {
  /** The draft to edit, or null for a new return. */
  draft: PurchaseReturn | null;
  /** The bill whose goods go back, or null for goods that are not billed. */
  billId: string | null;
  busy: boolean;
  onSave: (body: object) => void;
  onCancel: () => void;
}) {
  const { draft, billId, busy, onSave, onCancel } = props;
  const [supplierId, setSupplierId] = useState(draft?.supplierId ?? '');
  const [source, setSource] = useState<Source | null>(null);
  const [entered, setEntered] = useState<Record<string, { qty?: string; price?: string }>>(
    Object.fromEntries(
      draft?.lines.map(({ receiptLineId, qty, creditPrice }) => [
        receiptLineId,
        { qty: trimAmount(qty), price: trimAmount(creditPrice) },
      ]) ?? [],
    ),
  );
  const { error, run } = useAction();
  useEffect(() => {
    if (!supplierId && !billId) return;
    void run(async () => { setSource(await loadSource(supplierId, billId)); });
    // `run` only reports progress and errors, so it does not decide when to load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supplierId, billId]);

  const lines = (source?.items ?? [])
    .map(({ receiptLineId, price }) => ({
      receiptLineId,
      qty: toAmount(entered[receiptLineId]?.qty ?? ''),
      creditPrice: billId ? toPrice(entered[receiptLineId]?.price ?? trimAmount(price)) : null,
    }))
    .filter(({ qty }) => /[1-9]/.test(qty));
  const field = (id: string, name: 'qty' | 'price', label: string, initial: string) => (
    <input
      aria-label={label}
      inputMode="decimal"
      pattern={AMOUNT_PATTERN}
      title={AMOUNT_TITLE}
      value={entered[id]?.[name] ?? initial}
      required={name === 'price'}
      onChange={({ target }) => {
        setEntered({ ...entered, [id]: { ...entered[id], [name]: target.value } });
      }}
    />
  );
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const note = text(new FormData(event.currentTarget), 'note');
        onSave({ supplierId: source?.supplierId, billId, note, lines });
      }}
    >
      <div className="row">
        {!billId && (
          <SupplierSelect
            selected={draft?.supplierId}
            onChange={(id) => {
              setSupplierId(id);
              setSource(null);
              setEntered({});
            }}
          />
        )}
        <label>
          {t`Note`}
          <input name="note" maxLength={500} defaultValue={draft?.note ?? ''} />
        </label>
      </div>
      {error && <p role="alert">{error}</p>}
      {source && <p>{source.title}</p>}
      {source?.items.length === 0 && <p>{t`Nothing can go back.`}</p>}
      {source && source.items.length > 0 && (
        <table className="lines">
          <thead>
            <tr>
              <th>{t`Item`}</th>
              <th>{t`Received`}</th>
              <th>{t`Goes back`}</th>
              {billId && <th>{t`Credit per unit`}</th>}
            </tr>
          </thead>
          <tbody>
            {source.items.map(({ receiptLineId, receiptNumber, sku, name, openQty, price }) => (
              <tr key={receiptLineId}>
                <td>{sku} {name} <small>{receiptNumber}</small></td>
                <td>{showAmount(openQty)}</td>
                <td>{field(receiptLineId, 'qty', t`Return of ${name} on ${receiptNumber}`, '')}</td>
                {billId && (
                  <td>
                    {field(receiptLineId, 'price', t`Credit for ${name} on ${receiptNumber}`, trimAmount(price))}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="row">
        <button disabled={busy || lines.length === 0}>{t`Save draft`}</button>
        {(draft ?? billId) && <button type="button" onClick={onCancel}>{t`Cancel`}</button>}
      </div>
    </form>
  );
}

export function PurchaseReturns() {
  const { tenant } = useSession();
  const canEdit = can(tenant.role, 'manage_operations');
  const [params, setParams] = useSearchParams();
  const [count, setCount] = useState(PAGE);
  const load = useMemo(() => () => loadFirst('/purchase-returns', returnList, count), [count]);
  const { busy, error, notice, data, change } = useRecords(load);
  const [draft, setDraft] = useState<PurchaseReturn | null>(null);
  // Changes after each save, which empties the form.
  const [saves, setSaves] = useState(0);
  const billId = draft ? draft.billId : params.get('bill');
  const startOver = () => {
    setDraft(null);
    setSaves((n) => n + 1);
    setParams({}, { replace: true });
  };
  // The key stays the same when the same action is retried, so nothing is posted twice.
  const act = ({ id, version }: PurchaseReturn, action: 'post' | 'reverse') => {
    change(async () => {
      const { number } = await api(`/purchase-returns/${id}/${action}`, purchaseReturnSchema, {
        method: 'POST',
        body: action === 'post' ? { version } : {},
        idempotencyKey: `${action}-${id}-${version}`,
      });
      return t`Posted ${number ?? ''}`;
    }, startOver);
  };
  return (
    <>
      <PageHead title={t`Purchase returns`}><Link to="/supplier-bills">{t`Supplier bills`}</Link></PageHead>
      {canEdit && (
        <>
          <p>
            {t`To return goods that are billed, choose “Return goods” on the bill. The credit lowers that bill. If it is paid already, use the credit for a later bill or a refund. For goods that are not billed yet, choose the supplier here.`}
          </p>
          <h2>{draft ? t`Edit the draft` : t`New return`}</h2>
          <ReturnForm
            key={`${draft?.id ?? 'new'} ${draft?.version ?? 0} ${billId ?? ''} ${saves}`}
            draft={draft}
            billId={billId}
            busy={busy}
            onCancel={startOver}
            onSave={(body) => {
              change(async () => {
                await (draft
                  ? api(`/purchase-returns/${draft.id}`, purchaseReturnSchema, {
                      method: 'PATCH',
                      body: { ...body, version: draft.version },
                    })
                  : api('/purchase-returns', purchaseReturnSchema, { method: 'POST', body }));
                return t`Draft saved. Check it below, then post it`;
              }, startOver);
            }}
          />
        </>
      )}
      <Messages notice={notice} error={error} />
      {data?.items.length === 0 && <Empty>{t`There are no purchase returns yet.`}</Empty>}
      <ul className="records docs" aria-busy={!data}>
        {data?.items.map((document) => {
          const { id, number, status, docDate, supplierName, billNumber, total, note } = document;
          const name = number ?? t`draft for ${supplierName}`;
          return (
            <li key={id}>
              <span className="grow">
                {number && <strong>{number}</strong>}{' '}
                {[supplierName, billNumber ?? t`not billed`, noteText(note)].filter(Boolean).join(', ')}
              </span>
              <small>{showDate(docDate)}</small>
              <DocumentState status={status} />
              <strong>{showAmount(total)}</strong>
              <span className="actions">
                {canEdit && status === 'draft' && (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={t`Edit ${name}`}
                      onClick={() => { setDraft(document); }}
                    >
                      {t`Edit`}
                    </button>
                    <button
                      type="button"
                      className="next"
                      disabled={busy}
                      aria-label={t`Post ${name}`}
                      onClick={() => { act(document, 'post'); }}
                    >
                      {t`Post`}
                    </button>
                  </>
                )}
                {canEdit && status === 'posted' && !document.reversesId && (
                  <button
                    type="button"
                    className="undo"
                    disabled={busy}
                    aria-label={t`Reverse ${name}`}
                    onClick={() => { if (confirmReversal()) act(document, 'reverse'); }}
                  >
                    {t`Reverse`}
                  </button>
                )}
              </span>
              {document.lines.length > 0 && (
                <table className="lines">
                  <thead>
                    <tr><th>{t`Item`}</th><th>{t`Goes back`}</th><th>{t`Credit per unit`}</th></tr>
                  </thead>
                  <tbody>
                    {document.lines.map(({ receiptLineId, receiptNumber, sku, name: item, qty, creditPrice }) => (
                      <tr key={receiptLineId}>
                        <td>{sku} {item} <small>{receiptNumber}</small></td>
                        <td>{showAmount(qty)}</td>
                        <td>{showAmount(creditPrice)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </li>
          );
        })}
      </ul>
      <More show={data?.hasMore} busy={busy} onMore={() => { setCount(count + PAGE); }} />
    </>
  );
}
