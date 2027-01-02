import {
  can,
  companySettingsSchema,
  listResponseSchema,
  returnableSaleSchema,
  salesReturnSchema,
  shiftSchema,
  type SalesReturn,
} from '@pos/shared';
import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Messages, text } from './accounting-setup.tsx';
import { AMOUNT_PATTERN, AMOUNT_TITLE, showAmount, showDate, toAmount, trimAmount } from './amounts.ts';
import { api } from './api.ts';
import { confirmReversal } from './entries.tsx';
import { useAction } from './form.tsx';
import { noteText, rich, t } from './language.ts';
import { PrintReturn } from './receipt.tsx';
import { loadAll, loadFirst, useRecords } from './records.ts';
import { useSession } from './session.tsx';
import { DocumentState, Empty, More } from './ui.tsx';

const returnList = listResponseSchema(salesReturnSchema);
const shiftList = listResponseSchema(shiftSchema);
const PAGE = 50;

async function loadSource(saleId: string) {
  const [sale, shifts] = await Promise.all([
    api(`/sales-returns/returnable?saleId=${encodeURIComponent(saleId)}`, returnableSaleSchema),
    loadAll('/shifts?open=true', shiftList),
  ]);
  return { sale, shifts };
}
type Source = Awaited<ReturnType<typeof loadSource>>;

interface Body {
  shiftId: string;
  refundMethodId: string | null;
  note: string;
  lines: { saleLineId: string; qty: string; restock: boolean }[];
}

function ReturnForm(props: {
  /** The draft to edit, or null for a new return. */
  draft: SalesReturn | null;
  saleId: string;
  busy: boolean;
  onSave: (body: Body) => void;
  onCancel: () => void;
}) {
  const { draft, saleId, busy, onSave, onCancel } = props;
  const { email } = useSession();
  const [source, setSource] = useState<Source | null>(null);
  const [entered, setEntered] = useState<Record<string, { qty?: string; damaged?: boolean }>>(
    Object.fromEntries(
      draft?.lines.map(({ saleLineId, qty, restock }) => [
        saleLineId,
        { qty: trimAmount(qty), damaged: !restock },
      ]) ?? [],
    ),
  );
  const { error, run } = useAction();
  useEffect(() => {
    void run(async () => { setSource(await loadSource(saleId)); });
    // `run` only reports progress and errors, so it does not decide when to load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saleId]);
  if (!source) return error ? <p role="alert">{error}</p> : <p>{t`Loading…`}</p>;

  const { sale, shifts } = source;
  const lines = sale.items
    .map(({ saleLineId, isStock }) => ({
      saleLineId,
      qty: toAmount(entered[saleLineId]?.qty ?? ''),
      restock: !(isStock && entered[saleLineId]?.damaged),
    }))
    .filter(({ qty }) => /[1-9]/.test(qty));
  const enter = (id: string, change: { qty?: string; damaged?: boolean }) => {
    setEntered({ ...entered, [id]: { ...entered[id], ...change } });
  };
  const shift =
    shifts.find(({ id }) => id === draft?.shiftId) ??
    shifts.find(({ userEmail }) => userEmail === email) ??
    shifts[0];
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        onSave({
          shiftId: text(form, 'shiftId'),
          // Not asked when there is only one way.
          refundMethodId: sale.methods.length > 1 ? text(form, 'refundMethodId') : null,
          note: text(form, 'note'),
          lines,
        });
      }}
    >
      {sale.items.length > 0 && <p>{rich`What comes back of ${<strong>{sale.saleNumber}</strong>}?`}</p>}
      {sale.items.length === 0 && <p>{t`Everything of ${sale.saleNumber} came back already.`}</p>}
      {!shift && <p>{t`Open a shift first. The goods and the cash go through its register.`}</p>}
      {sale.items.length > 0 && shift && (
        <>
          <div className="scroll">
            <table className="lines">
              <thead>
                <tr><th>{t`Item`}</th><th>{t`Price`}</th><th>{t`Can come back`}</th><th>{t`Comes back`}</th><th>{t`Damaged`}</th></tr>
              </thead>
              <tbody>
                {sale.items.map(({ saleLineId, sku, name, price, openQty, isStock }) => (
                  <tr key={saleLineId}>
                    <td>{sku} {name}</td>
                    <td>{showAmount(price)}</td>
                    <td>{showAmount(openQty)}</td>
                    <td>
                      <input
                        aria-label={t`Return of ${name}`}
                        inputMode="decimal"
                        pattern={AMOUNT_PATTERN}
                        title={AMOUNT_TITLE}
                        value={entered[saleLineId]?.qty ?? ''}
                        onChange={({ target }) => { enter(saleLineId, { qty: target.value }); }}
                      />
                    </td>
                    <td>
                      {isStock && (
                        <input
                          type="checkbox"
                          aria-label={t`${name} is damaged`}
                          checked={entered[saleLineId]?.damaged ?? false}
                          onChange={({ target }) => { enter(saleLineId, { damaged: target.checked }); }}
                        />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="row">
            <label>
              {t`Register`}
              <select name="shiftId" defaultValue={shift.id}>
                {shifts.map(({ id, registerName, userEmail }) => (
                  <option key={id} value={id}>{registerName}, {userEmail}</option>
                ))}
              </select>
            </label>
            {sale.methods.length > 1 && (
              <label>
                {t`Refund first by`}
                <select name="refundMethodId" defaultValue={draft?.refundMethodId ?? ''}>
                  {sale.methods.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                </select>
              </label>
            )}
            <label>
              {t`Note`}
              <input name="note" maxLength={500} defaultValue={draft?.note ?? ''} />
            </label>
          </div>
        </>
      )}
      <div className="row">
        {sale.items.length > 0 && shift && (
          <button disabled={busy || lines.length === 0}>{t`Save draft`}</button>
        )}
        <button type="button" onClick={onCancel}>{t`Cancel`}</button>
      </div>
    </form>
  );
}
const refundText = ({ refunds, appliedAmount }: SalesReturn) => {
  const applied = /[1-9]/.test(appliedAmount) && t`lower the invoice by ${showAmount(appliedAmount)}`;
  const parts = refunds.map(({ methodName, amount }) => t`${showAmount(amount)} by ${methodName}`);
  const money = parts.length > 0 && t`refund ${parts.join(t` and `)}`;
  return [applied, money].filter(Boolean).join(t` and `) || t`nothing to refund`;
};

export function SalesReturns() {
  const { tenant } = useSession();
  const canDraft = can(tenant.role, 'sell');
  const canApprove = can(tenant.role, 'approve_reversals');
  const [params, setParams] = useSearchParams();
  const [count, setCount] = useState(PAGE);
  const load = useMemo(
    () => async () => {
      const [returns, settings] = await Promise.all([
        loadFirst('/sales-returns', returnList, count),
        api('/company-settings', companySettingsSchema),
      ]);
      return { ...returns, settings };
    },
    [count],
  );
  const { busy, error, notice, data, change } = useRecords(load);
  const [draft, setDraft] = useState<SalesReturn | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const saleId = draft?.saleId ?? params.get('sale');
  const startOver = () => {
    setDraft(null);
    setParams({}, { replace: true });
  };
  // The key stays the same when the same action is retried, so nothing is refunded twice.
  const act = ({ id, version }: SalesReturn, action: 'post' | 'reverse') => {
    change(async () => {
      const { number } = await api(`/sales-returns/${id}/${action}`, salesReturnSchema, {
        method: 'POST',
        ...(action === 'post' && { body: { version } }),
        idempotencyKey: `${action}-${id}-${version}`,
      });
      return t`Posted ${number ?? ''}`;
    }, startOver);
  };
  const save = (body: Body) => {
    change(async () => {
      await (draft
        ? api(`/sales-returns/${draft.id}`, salesReturnSchema, {
            method: 'PATCH',
            body: { ...body, version: draft.version },
          })
        : api('/sales-returns', salesReturnSchema, { method: 'POST', body: { ...body, saleId } }));
      return canApprove
        ? t`Draft saved. Check it below, then approve it`
        : t`Draft saved. An owner or manager has to approve it before you refund`;
    }, startOver);
  };
  return (
    <>
      <h1>{t`Sales returns`}</h1>
      {canDraft && !saleId && (
        <p>{rich`To take something back, choose “Return” at the sale in ${<Link to="/sales">{t`Sales`}</Link>}.`}</p>
      )}
      {canDraft && saleId && (
        <>
          <h2>{draft ? t`Edit the draft for ${draft.saleNumber}` : t`New return`}</h2>
          <ReturnForm
            key={`${saleId} ${draft?.id ?? ''} ${draft?.version ?? 0}`}
            draft={draft}
            saleId={saleId}
            busy={busy}
            onCancel={startOver}
            onSave={save}
          />
        </>
      )}
      <Messages notice={notice} error={error} />
      {data?.items.length === 0 && <Empty>{t`There are no sales returns yet.`}</Empty>}
      <ul className="records docs" aria-busy={!data}>
        {data?.items.map((document) => {
          const { id, number, status, docDate, saleNumber, registerName, shiftOpen, note } = document;
          const name = number ?? t`draft for ${saleNumber}`;
          return (
            <li key={id}>
              <span className="grow">
                {number && <strong>{number}</strong>} {[t`of ${saleNumber}`, noteText(note)].filter(Boolean).join(', ')}
              </span>
              <small>{showDate(docDate)}, {registerName}</small>
              <DocumentState status={status} />
              <strong>{showAmount(document.total)}</strong>
              <span className="actions">
                {canDraft && status === 'draft' && (
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={t`Edit ${name}`}
                    onClick={() => { setDraft(document); }}
                  >
                    {t`Edit`}
                  </button>
                )}
                {canApprove && status === 'draft' && shiftOpen && (
                  <button
                    type="button"
                    className="next"
                    disabled={busy}
                    aria-label={t`Approve ${name}`}
                    onClick={() => {
                      const question = t`Approve this return of ${saleNumber}, ${refundText(document)}?`;
                      if (window.confirm(question)) act(document, 'post');
                    }}
                  >
                    {t`Approve`}
                  </button>
                )}
                {status === 'posted' && !document.reversesId && (
                  <button
                    type="button"
                    aria-expanded={opened === id}
                    aria-label={t`Receipt of ${name}`}
                    onClick={() => { setOpened(opened === id ? null : id); }}
                  >
                    {opened === id ? t`Close` : t`Receipt`}
                  </button>
                )}
                {canApprove && status === 'posted' && !document.reversesId && shiftOpen && (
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
              {status === 'draft' && !shiftOpen && (
                <small className="about">{t`Its shift is closed. Edit it to choose an open one`}</small>
              )}
              {document.lines.length > 0 && (
                <div className="opened">
                  {document.lines.map(({ saleLineId, qty, name: item, restock }) => (
                    <p key={saleLineId}>{showAmount(qty)} × {item}{!restock && t`, damaged`}</p>
                  ))}
                  <p>{status === 'draft' ? t`To approve: ` : t`Done: `}{refundText(document)}</p>
                </div>
              )}
              {opened === id && status === 'posted' && (
                <div className="opened">
                  <PrintReturn document={document} settings={data.settings} />
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <More show={data?.hasMore} busy={busy} onMore={() => { setCount(count + PAGE); }} />
    </>
  );
}
