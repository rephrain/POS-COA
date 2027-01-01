import { alertSchema, listResponseSchema, type Alert } from '@pos/shared';
import { Messages } from './accounting-setup.tsx';
import { loadAll, loadFirst, useRecords } from './records.ts';

const schema = listResponseSchema(alertSchema);
const load = async () => {
  const [open, resolved] = await Promise.all([
    loadAll('/alerts', schema),
    loadFirst('/alerts?state=resolved', schema, 20),
  ]);
  return { open, resolved: resolved.items };
};
const showTime = (time: string) => new Date(time).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const TITLE: Record<Alert['kind'], string> = {
  mismatch: 'The books do not agree',
  job_failed: 'Nightly work did not finish',
  reorder: 'Low stock',
};

export function Alerts() {
  const { error, data } = useRecords(load);
  return (
    <>
      <h1>Alerts</h1>
      <p>
        Every night the app compares the ledger with the documents, orders what is low and opens new months. What needs
        a person is listed here until the cause is gone.
      </p>
      <Messages notice={null} error={error} />
      <ul className="records" aria-busy={!data} aria-label="Open">
        {data?.open.map(({ id, kind, message, createdAt }) => (
          <li key={id}>
            <span className="grow"><strong>{TITLE[kind]}</strong> {message}</span>
            <small>since {showTime(createdAt)}</small>
          </li>
        ))}
      </ul>
      {data?.open.length === 0 && <p>Nothing needs attention.</p>}
      {data?.open.some(({ kind }) => kind === 'mismatch') && (
        <p>A difference in the books is a mistake in the app, not in your work. Nothing was corrected. Tell the people who run the app.</p>
      )}
      {data && data.resolved.length > 0 && (
        <>
          <h2>Solved</h2>
          <ul className="records" aria-label="Solved">
            {data.resolved.map(({ id, kind, message, resolvedAt }) => (
              <li key={id}>
                <span className="grow">{TITLE[kind]}: {message}</span>
                {resolvedAt && <small>solved {showTime(resolvedAt)}</small>}
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}
