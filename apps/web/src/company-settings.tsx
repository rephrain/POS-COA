import { can, companySettingsSchema } from '@pos/shared';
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
      <Messages notice={notice} error={error} />
    </>
  );
}
