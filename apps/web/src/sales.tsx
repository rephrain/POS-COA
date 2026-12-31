import { companySettingsSchema, listResponseSchema, saleSchema } from '@pos/shared';
import { useMemo, useState } from 'react';
import { Messages, text } from './accounting-setup.tsx';
import { api } from './api.ts';
import { showAmount, showDate } from './entries.tsx';
import { PrintReceipt } from './receipt.tsx';
import { loadFirst, useRecords } from './records.ts';

const saleList = listResponseSchema(saleSchema);
const PAGE = 50;

/** Past sales, to look up and print again. A cashier gets only their own. */
export function Sales() {
  const [q, setQ] = useState('');
  const [count, setCount] = useState(PAGE);
  const [opened, setOpened] = useState<string | null>(null);
  const load = useMemo(
    () => async () => {
      const [sales, settings] = await Promise.all([
        loadFirst(q ? `/sales?q=${encodeURIComponent(q)}` : '/sales', saleList, count),
        api('/company-settings', companySettingsSchema),
      ]);
      return { ...sales, settings };
    },
    [q, count],
  );
  const { busy, error, notice, data } = useRecords(load);
  return (
    <>
      <h1>Sales</h1>
      <form
        className="row"
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          setCount(PAGE);
          setQ(text(new FormData(event.currentTarget), 'q').trim());
        }}
      >
        <label>
          Find by number or note
          <input name="q" type="search" />
        </label>
        <button>Find</button>
      </form>
      <Messages notice={notice} error={error} />
      {data?.items.length === 0 && <p>{q ? `Nothing found for “${q}”.` : 'There are no sales yet.'}</p>}
      <ul className="records" aria-busy={!data}>
        {data?.items.map((sale) => (
          <li key={sale.id}>
            <span className="grow">
              <strong>{sale.number}</strong> {sale.lines.map(({ name }) => name).join(', ')}
            </span>
            <small>{showDate(sale.docDate)}, {sale.registerName}</small>
            <span>{showAmount(sale.total)}</span>
            {sale.status === 'posted' && !sale.reversesId && (
              <button
                type="button"
                aria-expanded={opened === sale.id}
                aria-label={`Receipt of ${sale.number ?? ''}`}
                onClick={() => { setOpened(opened === sale.id ? null : sale.id); }}
              >
                {opened === sale.id ? 'Close' : 'Receipt'}
              </button>
            )}
            {opened === sale.id && (
              <div className="opened">
                <PrintReceipt sale={sale} settings={data.settings} preview />
              </div>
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
