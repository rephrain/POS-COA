import { can, companySettingsSchema, Decimal, listResponseSchema, saleSchema, type Sale } from '@pos/shared';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { Messages, text } from './accounting-setup.tsx';
import { showAmount, showDate } from './amounts.ts';
import { api } from './api.ts';
import { noteText, t } from './language.ts';
import { PrintReceipt } from './receipt.tsx';
import { loadFirst, useRecords } from './records.ts';
import { useSession } from './session.tsx';

const saleList = listResponseSchema(saleSchema);
const PAGE = 50;

const paidAtOnce = ({ total, credit }: Sale) => new Decimal(total).minus(credit).toFixed();

/** Past sales, to look up and print again. A cashier gets only their own. */
export function Sales() {
  const { tenant } = useSession();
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
  const { busy, error, notice, data, change } = useRecords(load);
  return (
    <>
      <h1>{t`Sales`}</h1>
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
          {t`Find by number or note`}
          <input name="q" type="search" />
        </label>
        <button>{t`Find`}</button>
      </form>
      <Messages notice={notice} error={error} />
      {data?.items.length === 0 && <p>{q ? t`Nothing found for “${q}”.` : t`There are no sales yet.`}</p>}
      <ul className="records" aria-busy={!data}>
        {data?.items.map((sale) => (
          <li key={sale.id}>
            <span className="grow">
              <strong>{sale.number}</strong> {sale.reversesId ? noteText(sale.note) : sale.lines.map(({ name }) => name).join(', ')}
              {sale.customerName && <small> {t`for ${sale.customerName}`}</small>}
            </span>
            <small>{showDate(sale.docDate)}, {sale.registerName}{sale.status === 'reversed' && t`, voided`}</small>
            <span>{showAmount(sale.total)}</span>
            {sale.status === 'posted' && !sale.reversesId && (
              <button
                type="button"
                aria-expanded={opened === sale.id}
                aria-label={t`Receipt of ${sale.number ?? ''}`}
                onClick={() => { setOpened(opened === sale.id ? null : sale.id); }}
              >
                {opened === sale.id ? t`Close` : t`Receipt`}
              </button>
            )}
            {sale.status === 'posted' && !sale.reversesId && can(tenant.role, 'sell') && (
              <Link to={`/sales-returns?sale=${sale.id}`} aria-label={t`Return of ${sale.number ?? ''}`}>
                {t`Return`}
              </Link>
            )}
            {sale.status === 'posted' && !sale.reversesId && sale.shiftOpen && can(tenant.role, 'approve_reversals') && (
              <button
                type="button"
                disabled={busy}
                aria-label={t`Void ${sale.number ?? ''}`}
                onClick={() => {
                  const question = t`Void ${sale.number ?? ''} and give back ${showAmount(paidAtOnce(sale))}? This cannot be undone.`;
                  if (!window.confirm(question)) return;
                  change(async () => {
                    const { number } = await api(`/sales/${sale.id}/void`, saleSchema, {
                      method: 'POST',
                      idempotencyKey: `void-${sale.id}`,
                    });
                    return t`Voided ${sale.number ?? ''} with ${number ?? ''}`;
                  }, () => { setOpened(null); });
                }}
              >
                {t`Void`}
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
          {t`Show more`}
        </button>
      )}
    </>
  );
}
