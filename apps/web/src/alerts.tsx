import { alertSchema, listResponseSchema, type Alert } from '@pos/shared';
import { Messages } from './accounting-setup.tsx';
import { locale, serverText, t } from './language.ts';
import { loadAll, loadFirst, useRecords } from './records.ts';

const schema = listResponseSchema(alertSchema);
const load = async () => {
  const [open, resolved] = await Promise.all([
    loadAll('/alerts', schema),
    loadFirst('/alerts?state=resolved', schema, 20),
  ]);
  return { open, resolved: resolved.items };
};
const showTime = (time: string) => new Date(time).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });

const TITLE: Record<Alert['kind'], string> = {
  mismatch: t`The books do not agree`,
  job_failed: t`Nightly work did not finish`,
  reorder: t`Low stock`,
};

export function Alerts() {
  const { error, data } = useRecords(load);
  return (
    <>
      <h1>{t`Alerts`}</h1>
      <p>
        {t`Every night the app compares the ledger with the documents, orders what is low and opens new months. What needs a person is listed here until the cause is gone.`}
      </p>
      <Messages notice={null} error={error} />
      <ul className="records" aria-busy={!data} aria-label={t`Open#alerts`}>
        {data?.open.map(({ id, kind, message, createdAt }) => (
          <li key={id}>
            <span className="grow"><strong>{TITLE[kind]}</strong> {serverText(message)}</span>
            <small>{t`since ${showTime(createdAt)}`}</small>
          </li>
        ))}
      </ul>
      {data?.open.length === 0 && <p>{t`Nothing needs attention.`}</p>}
      {data?.open.some(({ kind }) => kind === 'mismatch') && (
        <p>{t`A difference in the books is a mistake in the app, not in your work. Nothing was corrected. Tell the people who run the app.`}</p>
      )}
      {data && data.resolved.length > 0 && (
        <>
          <h2>{t`Solved`}</h2>
          <ul className="records" aria-label={t`Solved`}>
            {data.resolved.map(({ id, kind, message, resolvedAt }) => (
              <li key={id}>
                <span className="grow">{TITLE[kind]}: {serverText(message)}</span>
                {resolvedAt && <small>{t`solved ${showTime(resolvedAt)}`}</small>}
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}
