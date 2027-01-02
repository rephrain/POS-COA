import {
  can,
  Decimal,
  listResponseSchema,
  payableSchema,
  paymentMethodSchema,
  supplierPaymentSchema,
  type Payable,
  type PaymentMethod,
  type SupplierPayment,
} from '@pos/shared';
import { useEffect, useMemo, useState } from 'react';
import { Messages, text } from './accounting-setup.tsx';
import { AMOUNT_PATTERN, AMOUNT_TITLE, isAmount, showAmount, showDate, toAmount, today, trimAmount } from './amounts.ts';
import { api } from './api.ts';
import { confirmReversal } from './entries.tsx';
import { useAction } from './form.tsx';
import { noteText, t } from './language.ts';
import { SupplierSelect } from './purchasing.tsx';
import { loadAll, loadFirst, useRecords } from './records.ts';
import { useSession } from './session.tsx';
import { DocumentState, Empty, More } from './ui.tsx';

const paymentList = listResponseSchema(supplierPaymentSchema);
const methodList = listResponseSchema(paymentMethodSchema);
const PAGE = 50;

/** Adds up what is typed. Null while something is not an amount yet. */
function addUp(typed: string[]): Decimal | null {
  const amounts = typed.map(toAmount).filter(Boolean);
  if (amounts.some((amount) => !isAmount(amount))) return null;
  return Decimal.sum(0, ...amounts);
}

const creditUsed = ({ allocations, amount }: SupplierPayment) =>
  Decimal.sum(0, ...allocations.map((line) => line.amount)).minus(amount);

function AmountInput(props: { label: string; value: string; onChange: (value: string) => void }) {
  const { label, value, onChange } = props;
  return (
    <input
      aria-label={label}
      inputMode="decimal"
      pattern={AMOUNT_PATTERN}
      title={AMOUNT_TITLE}
      value={value}
      onChange={(event) => { onChange(event.target.value); }}
    />
  );
}

function PaymentForm(props: {
  methods: PaymentMethod[];
  /** The draft to edit, or null for a new payment. */
  draft: SupplierPayment | null;
  busy: boolean;
  onSave: (body: object) => void;
  onCancel: () => void;
}) {
  const { methods, draft, busy, onSave, onCancel } = props;
  const [supplierId, setSupplierId] = useState(draft?.supplierId ?? '');
  const [paid, setPaid] = useState<Record<string, string>>(
    Object.fromEntries(draft?.allocations.map((a) => [a.billId, trimAmount(a.amount)]) ?? []),
  );
  const [credit, setCredit] = useState(draft ? creditUsed(draft).toFixed() : '');
  const [payable, setPayable] = useState<Payable | null>(null);
  const { error, run } = useAction();
  useEffect(() => {
    if (!supplierId) return;
    void run(async () => {
      const path = `/supplier-payments/open?supplierId=${encodeURIComponent(supplierId)}`;
      setPayable(await api(path, payableSchema));
    });
    // `run` only reports progress and errors, so it does not decide when to load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supplierId]);

  const total = addUp(Object.values(paid));
  const used = addUp([credit]);
  const money = total && used && total.minus(used);
  const hasCredit = new Decimal(payable?.credit ?? 0).gt(0);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (!money) return;
        const form = new FormData(event.currentTarget);
        onSave({
          supplierId,
          docDate: text(form, 'docDate'),
          methodId: money.isZero() ? null : text(form, 'method'),
          amount: money.toFixed(),
          note: text(form, 'note'),
          allocations: Object.entries(paid)
            .map(([billId, amount]) => ({ billId, amount: toAmount(amount) }))
            .filter(({ amount }) => /[1-9]/.test(amount)),
        });
      }}
    >
      <div className="row">
        <SupplierSelect
          selected={draft?.supplierId}
          onChange={(id) => {
            setSupplierId(id);
            setPayable(null);
            setPaid({});
            setCredit('');
          }}
        />
        <label>
          {t`Date`}
          <input name="docDate" type="date" defaultValue={draft?.docDate ?? today()} required />
        </label>
        {!(total?.gt(0) && money?.isZero()) && (
          <label>
            {t`Paid from`}
            <select name="method" defaultValue={draft?.methodId ?? ''} required>
              <option value="">{t`Choose a payment method`}</option>
              {methods
                .filter(({ id, active, kind }) =>
                  kind !== 'clearing' && (active || id === draft?.methodId))
                .map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
        )}
        <label>
          {t`Note`}
          <input name="note" maxLength={500} defaultValue={draft?.note ?? ''} />
        </label>
      </div>
      {error && <p role="alert">{error}</p>}
      {payable?.bills.length === 0 && <p>{t`Nothing is open at this supplier.`}</p>}
      {payable && payable.bills.length > 0 && (
        <table className="lines">
          <thead>
            <tr><th>{t`Bill`}</th><th>{t`Open`}</th><th>{t`Pay`}</th><td /></tr>
          </thead>
          <tbody>
            {payable.bills.map(({ id, number, supplierRef, dueDate, openAmount }) => (
              <tr key={id}>
                <td>
                  {number} {supplierRef} <small>{t`due ${showDate(dueDate)}`}</small>
                </td>
                <td>{showAmount(openAmount)}</td>
                <td>
                  <AmountInput
                    label={t`Pay for ${number}`}
                    value={paid[id] ?? ''}
                    onChange={(value) => { setPaid({ ...paid, [id]: value }); }}
                  />
                </td>
                <td>
                  <button
                    type="button"
                    aria-label={t`Pay ${number} in full`}
                    onClick={() => { setPaid({ ...paid, [id]: trimAmount(openAmount) }); }}
                  >
                    {t`In full`}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            {(hasCredit || credit) && (
              <tr>
                <th>{t`Less supplier credit`}</th>
                <td>{showAmount(payable.credit)}</td>
                <td><AmountInput label={t`Supplier credit used`} value={credit} onChange={setCredit} /></td>
                <td />
              </tr>
            )}
            <tr>
              <th>{t`To pay`}</th>
              <td />
              <td>{money ? showAmount(money.toFixed()) : '?'}</td>
              <td />
            </tr>
          </tfoot>
        </table>
      )}
      <div className="row">
        <button disabled={busy || !total?.gt(0) || !money || money.isNegative()}>{t`Save draft`}</button>
        {draft && <button type="button" onClick={onCancel}>{t`Cancel editing`}</button>}
      </div>
    </form>
  );
}

export function SupplierPayments() {
  const { tenant } = useSession();
  const canPay = can(tenant.role, 'pay_suppliers');
  const [count, setCount] = useState(PAGE);
  const load = useMemo(
    () => async () => {
      const [payments, methods] = await Promise.all([
        loadFirst('/supplier-payments', paymentList, count),
        loadAll('/payment-methods', methodList),
      ]);
      return { ...payments, methods };
    },
    [count],
  );
  const { busy, error, notice, data, change } = useRecords(load);
  const [draft, setDraft] = useState<SupplierPayment | null>(null);
  // Changes after each save, which empties the form.
  const [saves, setSaves] = useState(0);
  const names = new Map(data?.methods.map(({ id, name }) => [id, name]));
  const startOver = () => {
    setDraft(null);
    setSaves((n) => n + 1);
  };
  // The key stays the same when the same action is retried, so nothing is paid twice.
  const act = ({ id, version }: SupplierPayment, action: 'post' | 'reverse') => {
    change(async () => {
      const { number } = await api(`/supplier-payments/${id}/${action}`, supplierPaymentSchema, {
        method: 'POST',
        body: action === 'post' ? { version } : {},
        idempotencyKey: `${action}-${id}-${version}`,
      });
      return t`Posted ${number ?? ''}`;
    }, startOver);
  };
  return (
    <>
      <h1>{t`Supplier payments`}</h1>
      {canPay && data && (
        <>
          <p>
            {t`Choose the supplier and what you pay of each bill. This records the payment; it does not move money at your bank. If a supplier pays you back, enter it under Money entries.`}
          </p>
          <h2>{draft ? t`Edit the draft` : t`New payment`}</h2>
          <PaymentForm
            key={`${draft?.id ?? 'new'} ${draft?.version ?? 0} ${saves}`}
            methods={data.methods}
            draft={draft}
            busy={busy}
            onCancel={startOver}
            onSave={(body) => {
              change(async () => {
                await (draft
                  ? api(`/supplier-payments/${draft.id}`, supplierPaymentSchema, {
                      method: 'PATCH',
                      body: { ...body, version: draft.version },
                    })
                  : api('/supplier-payments', supplierPaymentSchema, { method: 'POST', body }));
                return t`Draft saved. Check it below, then post it`;
              }, startOver);
            }}
          />
        </>
      )}
      <Messages notice={notice} error={error} />
      {data?.items.length === 0 && <Empty>{t`There are no supplier payments yet.`}</Empty>}
      <ul className="records docs" aria-busy={!data}>
        {data?.items.map((payment) => {
          const { id, number, status, docDate, supplierName, methodId, amount, note } = payment;
          const name = number ?? t`draft for ${supplierName}`;
          const credit = creditUsed(payment);
          return (
            <li key={id}>
              <span className="grow">
                {number && <strong>{number}</strong>}{' '}
                {[supplierName, methodId && names.get(methodId), noteText(note)].filter(Boolean).join(', ')}
              </span>
              <small>{showDate(docDate)}</small>
              <DocumentState status={status} />
              <strong>{showAmount(amount)}</strong>
              <span className="actions">
                {canPay && status === 'draft' && (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={t`Edit ${name}`}
                      onClick={() => { setDraft(payment); }}
                    >
                      {t`Edit`}
                    </button>
                    <button
                      type="button"
                      className="next"
                      disabled={busy}
                      aria-label={t`Post ${name}`}
                      onClick={() => { act(payment, 'post'); }}
                    >
                      {t`Post`}
                    </button>
                  </>
                )}
                {canPay && status === 'posted' && !payment.reversesId && (
                  <button
                    type="button"
                    className="undo"
                    disabled={busy}
                    aria-label={t`Reverse ${name}`}
                    onClick={() => { if (confirmReversal()) act(payment, 'reverse'); }}
                  >
                    {t`Reverse`}
                  </button>
                )}
              </span>
              {payment.allocations.length > 0 && (
                <table className="lines">
                  <tbody>
                    {payment.allocations.map(({ billId, billNumber, supplierRef, amount: part }) => (
                      <tr key={billId}>
                        <td>{billNumber} {supplierRef}</td>
                        <td>{showAmount(part)}</td>
                      </tr>
                    ))}
                    {credit.gt(0) && (
                      <tr>
                        <td>{t`Supplier credit used`}</td>
                        <td>-{showAmount(credit.toFixed())}</td>
                      </tr>
                    )}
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
