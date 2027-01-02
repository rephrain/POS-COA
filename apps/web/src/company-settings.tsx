import { API_PREFIX, can, companySettingsSchema } from '@pos/shared';
import { Messages, text } from './accounting-setup.tsx';
import { AMOUNT_PATTERN, AMOUNT_TITLE, showAmount, toAmount, trimAmount } from './amounts.ts';
import { api } from './api.ts';
import { t } from './language.ts';
import { useRecords } from './records.ts';
import { useSession } from './session.tsx';

const load = () => api('/company-settings', companySettingsSchema);

export function CompanySettings() {
  const { tenant } = useSession();
  const { busy, error, notice, data, change } = useRecords(load);
  const step = data && trimAmount(data.cashRoundingStep);
  return (
    <>
      <h1>{t`Company settings`}</h1>
      {data && <p>{t`${data.name}, ${data.currency}, time zone ${data.timezone}`}</p>}
      <h2>{t`Cash rounding`}</h2>
      {step && (
        <p>
          {t`${step === '0'
            ? t`Cash totals are not rounded.`
            : t`Cash totals are rounded to the nearest ${showAmount(step)}.`} Card, bank and QR payments are always exact.`}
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
              return t`Saved the cash rounding`;
            });
          }}
        >
          <label>
            {t`Round cash to the nearest (0 for no rounding)`}
            <input
              name="step"
              inputMode="decimal"
              pattern={AMOUNT_PATTERN}
              title={AMOUNT_TITLE}
              defaultValue={step}
              required
            />
          </label>
          <button disabled={busy}>{t`Save`}</button>
        </form>
      )}
      <h2>{t`Closing months`}</h2>
      {data && (
        <p>
          {data.periodLockDays === null
            ? t`Months stay open until someone closes them.`
            : t`A month closes by itself ${data.periodLockDays} days after it ends. Once all months of a year are closed, the year is closed too.`}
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
              return t`Saved when months close`;
            });
          }}
        >
          <p>
            {t`Leave enough days to enter the last bills and settle the PPN of the month. A month that was opened again gets the same days once more.`}
          </p>
          <div className="row">
            <label>
              {t`Close a month after this many days (empty for never)`}
              <input name="days" type="number" min={0} max={366} step={1} defaultValue={data.periodLockDays ?? ''} />
            </label>
            <button disabled={busy}>{t`Save days`}</button>
          </div>
        </form>
      )}
      {can(tenant.role, 'administer') && (
        <>
          <h2>{t`Your data`}</h2>
          <p>
            {t`A zip file with every table as CSV, to keep or to take elsewhere. It holds everything about customers, suppliers and users too, so store it safely. It can take a while.`}
          </p>
          <p><a href={`${API_PREFIX}/export`} download>{t`Download all data`}</a></p>
        </>
      )}
      <Messages notice={notice} error={error} />
    </>
  );
}
