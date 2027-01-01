import { API_PREFIX, can, companySettingsSchema } from '@pos/shared';
import { Messages, text } from './accounting-setup.tsx';
import { api } from './api.ts';
import { AMOUNT_PATTERN, AMOUNT_TITLE, showAmount, toAmount, trimAmount } from './entries.tsx';
import { useRecords } from './records.ts';
import { useSession } from './session.tsx';

const load = () => api('/company-settings', companySettingsSchema);

export function CompanySettings() {
  const { tenant } = useSession();
  const { busy, error, notice, data, change } = useRecords(load);
  const step = data && trimAmount(data.cashRoundingStep);
  return (
    <>
      <h1>Company settings</h1>
      {data && <p>{data.name}, {data.currency}, time zone {data.timezone}</p>}
      <h2>Cash rounding</h2>
      {step && (
        <p>
          {step === '0'
            ? 'Cash totals are not rounded.'
            : `Cash totals are rounded to the nearest ${showAmount(step)}.`}{' '}
          Card, bank and QR payments are always exact.
        </p>
      )}
      {data && step && can(tenant.role, 'administer') && (
        <form
          key={data.version}
          className="row"
          onSubmit={(event) => {
            event.preventDefault();
            const body = {
              cashRoundingStep: toAmount(text(new FormData(event.currentTarget), 'step')),
              version: data.version,
            };
            change(async () => {
              await api('/company-settings', companySettingsSchema, { method: 'PUT', body });
              return 'Saved the cash rounding';
            });
          }}
        >
          <label>
            Round cash to the nearest (0 for no rounding)
            <input
              name="step"
              inputMode="decimal"
              pattern={AMOUNT_PATTERN}
              title={AMOUNT_TITLE}
              defaultValue={step}
              required
            />
          </label>
          <button disabled={busy}>Save</button>
        </form>
      )}
      <h2>Closing months</h2>
      {data && (
        <p>
          {data.periodLockDays === null
            ? 'Months stay open until someone closes them.'
            : `A month closes by itself ${data.periodLockDays} days after it ends. Once all months of a year are closed, the year is closed too.`}
        </p>
      )}
      {data && can(tenant.role, 'administer') && (
        <form
          key={`lock ${data.version}`}
          onSubmit={(event) => {
            event.preventDefault();
            const days = text(new FormData(event.currentTarget), 'days').trim();
            const body = { periodLockDays: days ? Number(days) : null, version: data.version };
            change(async () => {
              await api('/company-settings', companySettingsSchema, { method: 'PUT', body });
              return 'Saved when months close';
            });
          }}
        >
          <p>
            Leave enough days to enter the last bills and settle the PPN of the month. A month that was opened again gets
            the same days once more.
          </p>
          <div className="row">
            <label>
              Close a month after this many days (empty for never)
              <input name="days" type="number" min={0} max={366} step={1} defaultValue={data.periodLockDays ?? ''} />
            </label>
            <button disabled={busy}>Save days</button>
          </div>
        </form>
      )}
      {can(tenant.role, 'administer') && (
        <>
          <h2>Your data</h2>
          <p>
            A zip file with every table as CSV, to keep or to take elsewhere. It holds everything about customers,
            suppliers and users too, so store it safely. It can take a while.
          </p>
          <p><a href={`${API_PREFIX}/export`} download>Download all data</a></p>
        </>
      )}
      <Messages notice={notice} error={error} />
    </>
  );
}
