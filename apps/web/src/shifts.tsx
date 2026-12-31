import {
  can,
  Decimal,
  listResponseSchema,
  shiftSchema,
  type PaymentMethod,
  type Register,
  type Shift,
} from '@pos/shared';
import { useMemo, useState } from 'react';
import { Messages, text } from './accounting-setup.tsx';
import { api } from './api.ts';
import { AMOUNT_PATTERN, AMOUNT_TITLE, showAmount, toAmount } from './entries.tsx';
import { loadFirst, useRecords } from './records.ts';
import { useSession } from './session.tsx';

const shiftList = listResponseSchema(shiftSchema);
const PAGE = 50;

/** The open shift of this user. A manager also gets those of others, so it is found by name. */
export const loadMyShift = async (email: string): Promise<Shift | null> => {
  const { items } = await loadFirst('/shifts?open=true', shiftList, Infinity);
  return items.find(({ userEmail }) => userEmail === email) ?? null;
};

export function OpenShift(props: {
  registers: Register[];
  /** Cash methods only. */
  methods: PaymentMethod[];
  /** The register used last on this device. */
  usual: string | null;
  busy: boolean;
  onOpen: (body: { registerId: string; methodId: string; openingCash: string }) => void;
}) {
  const { registers, methods, usual, busy, onOpen } = props;
  if (registers.length === 0 || methods.length === 0) {
    return <p role="alert">A shift needs an active register and an active cash payment method.</p>;
  }
  return (
    <>
      <h2>Open a shift</h2>
      <form
        className="row"
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          onOpen({
            registerId: text(form, 'registerId'),
            methodId: text(form, 'methodId'),
            openingCash: toAmount(text(form, 'openingCash')),
          });
        }}
      >
        <label>
          Register
          <select name="registerId" defaultValue={registers.find(({ id }) => id === usual)?.id}>
            {registers.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        {methods.length > 1 ? (
          <label>
            Cash drawer
            <select name="methodId">
              {methods.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
        ) : <input type="hidden" name="methodId" value={methods[0]?.id} />}
        <label>
          Cash in the drawer now
          <input
            name="openingCash"
            inputMode="decimal"
            autoComplete="off"
            pattern={AMOUNT_PATTERN}
            title={AMOUNT_TITLE}
            required
          />
        </label>
        <button disabled={busy}>Open shift</button>
      </form>
    </>
  );
}

export const closeShift = ({ id, version }: Shift, countedCash: string) =>
  api(`/shifts/${id}/close`, shiftSchema, {
    method: 'POST',
    body: { countedCash, version },
    // Another count is another request, but the same one sent twice closes once.
    idempotencyKey: `close-${id}-${version}-${countedCash}`,
  });

export function CloseShift(props: {
  busy: boolean;
  onClose: (countedCash: string) => void;
  onCancel: () => void;
}) {
  const { busy, onClose, onCancel } = props;
  return (
    <form
      className="row"
      onSubmit={(event) => {
        event.preventDefault();
        onClose(toAmount(text(new FormData(event.currentTarget), 'countedCash')));
      }}
    >
      <label>
        Cash counted in the drawer
        <input
          name="countedCash"
          inputMode="decimal"
          autoComplete="off"
          pattern={AMOUNT_PATTERN}
          title={AMOUNT_TITLE}
          required
        />
      </label>
      <button disabled={busy}>Close this shift</button>
      <button type="button" disabled={busy} onClick={onCancel}>Keep it open</button>
    </form>
  );
}

/** Such as “Counted 98,000, expected 100,000: 2,000 short”. Empty while the shift is open. */
export function describeCount({ countedCash, expectedCash }: Shift): string {
  if (countedCash === null || expectedCash === null) return '';
  const difference = new Decimal(countedCash).minus(expectedCash);
  const amount = showAmount(difference.abs().toFixed());
  const result = difference.isZero() ? 'no difference' : `${amount} ${difference.gt(0) ? 'over' : 'short'}`;
  return `Counted ${showAmount(countedCash)}, expected ${showAmount(expectedCash)}: ${result}`;
}

const timeFormat = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' });

/** All shifts, where a manager also closes one that a cashier left open. */
export function Shifts() {
  const { tenant } = useSession();
  const [count, setCount] = useState(PAGE);
  const [closing, setClosing] = useState<string | null>(null);
  const load = useMemo(() => () => loadFirst('/shifts', shiftList, count), [count]);
  const { busy, error, notice, data, change } = useRecords(load);
  return (
    <>
      <h1>Shifts</h1>
      <Messages notice={notice} error={error} />
      {data?.items.length === 0 && <p>There are no shifts yet. A shift is opened on the Sell screen.</p>}
      <ul className="records" aria-busy={!data}>
        {data?.items.map((shift) => (
          <li key={shift.id}>
            <span className="grow">
              <strong>{shift.registerName}</strong> {shift.userEmail}
            </span>
            <small>
              {timeFormat.format(new Date(shift.openedAt))}
              {shift.closedAt && ` to ${timeFormat.format(new Date(shift.closedAt))}`}
            </small>
            <span>{shift.closedAt ? describeCount(shift) : `Open, started with ${showAmount(shift.openingCash)}`}</span>
            {!shift.closedAt && can(tenant.role, 'approve_reversals') && closing !== shift.id && (
              <button
                type="button"
                aria-label={`Close the shift of ${shift.userEmail}`}
                onClick={() => { setClosing(shift.id); }}
              >
                Close
              </button>
            )}
            {closing === shift.id && !shift.closedAt && (
              <CloseShift
                busy={busy}
                onCancel={() => { setClosing(null); }}
                onClose={(countedCash) => {
                  change(async () => `Shift closed. ${describeCount(await closeShift(shift, countedCash))}`,
                    () => { setClosing(null); });
                }}
              />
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
