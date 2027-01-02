import { listResponseSchema, stockMovementSchema, stockSchema } from '@pos/shared';
import { useMemo, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router';
import { eventName, Messages } from './accounting-setup.tsx';
import { showAmount, showDate } from './amounts.ts';
import { t, term } from './language.ts';
import { loadFirst, useRecords } from './records.ts';
import { Empty, Find, More, PageHead, Status } from './ui.tsx';

const stockList = listResponseSchema(stockSchema);
const movementList = listResponseSchema(stockMovementSchema);
const PAGE = 50;

const showQuantity = (quantity: string, unit: string | null) =>
  unit ? `${showAmount(quantity)} ${unit}` : showAmount(quantity);

export function StockList() {
  const [q, setQ] = useState('');
  const [count, setCount] = useState(PAGE);
  const load = useMemo(() => {
    const path = q ? `/stock?q=${encodeURIComponent(q)}` : '/stock';
    return () => loadFirst(path, stockList, count);
  }, [q, count]);
  const { busy, error, notice, data } = useRecords(load);
  return (
    <>
      <PageHead title={t`Stock`}>
        <Link to="/stock-counts">{t`Stock counts`}</Link>
        <Link to="/transfers">{t`Transfers`}</Link>
      </PageHead>
      <Messages notice={notice} error={error} />
      <Find label={t`Find by SKU, barcode or name`} onFind={(wanted) => { setCount(PAGE); setQ(wanted); }} />
      {data?.items.length === 0 && <Empty>{q ? t`Nothing found for “${q}”.` : t`There are no stock items yet.`}</Empty>}
      <ul className="records docs" aria-busy={!data}>
        {data?.items.map((item) => (
          <li key={item.itemId}>
            <span className="grow"><strong>{item.sku}</strong> {item.name}</span>
            {item.averageCost
              ? <small>{t`worth ${showAmount(item.value)}`}, {t`average cost ${showAmount(item.averageCost)}`}</small>
              : <Status tone="warn">{t`none in stock`}</Status>}
            {!item.active && <Status>{term('inactive')}</Status>}
            <strong>{showQuantity(item.quantity, item.unit)}</strong>
            <span className="actions">
              <Link
                to={`/stock/${item.itemId}`}
                state={{ name: item.name }}
                aria-label={t`Stock card of ${item.name}`}
              >
                {t`Stock card`}
              </Link>
            </span>
            {item.warehouses.length > 1 && (
              <table className="lines">
                <thead>
                  <tr><th>{t`Warehouse`}</th><th>{t`Quantity`}</th><th>{t`Value`}</th></tr>
                </thead>
                <tbody>
                  {item.warehouses.map(({ id, name, quantity, value }) => (
                    <tr key={id}>
                      <td>{name}</td>
                      <td>{showAmount(quantity)}</td>
                      <td>{showAmount(value)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </li>
        ))}
      </ul>
      <More show={data?.hasMore} busy={busy} onMore={() => { setCount(count + PAGE); }} />
    </>
  );
}

export function StockCard() {
  const { id = '' } = useParams();
  // The list passes the name along. After opening the address directly it is not known.
  const state = useLocation().state as { name?: string } | null;
  const [count, setCount] = useState(PAGE);
  const load = useMemo(
    () => () => loadFirst(`/stock/${encodeURIComponent(id)}/movements`, movementList, count),
    [id, count],
  );
  const { busy, error, notice, data } = useRecords(load);
  return (
    <>
      <h1>{state?.name ? t`Stock card of ${state.name}` : t`Stock card`}</h1>
      <p><Link to="/stock">{t`Back to stock`}</Link></p>
      <Messages notice={notice} error={error} />
      {data?.items.length === 0 && <Empty>{t`This item has not moved yet.`}</Empty>}
      {data && data.items.length > 0 && (
        <div className="scroll">
          <table className="lines card">
            <thead>
              <tr>
                <th>{t`Date`}</th>
                <th>{t`Event`}</th>
                <th>{t`Warehouse`}</th>
                <th>{t`Quantity`}</th>
                <th>{t`Value`}</th>
                <th>{t`Quantity left`}</th>
                <th>{t`Value left`}</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((movement) => (
                <tr key={movement.id}>
                  <td>{showDate(movement.date)}</td>
                  <td>{eventName(movement.sourceType)}</td>
                  <td>{movement.warehouse}</td>
                  <td>{showAmount(movement.quantity)}</td>
                  <td>{showAmount(movement.value)}</td>
                  <td>{showAmount(movement.balanceQuantity)}</td>
                  <td>{showAmount(movement.balanceValue)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <More show={data?.hasMore} busy={busy} onMore={() => { setCount(count + PAGE); }} />
    </>
  );
}
