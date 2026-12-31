import { listResponseSchema, stockMovementSchema, stockSchema, type Stock } from '@pos/shared';
import { useMemo, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router';
import { capitalize, Messages, text } from './accounting-setup.tsx';
import { showAmount, showDate } from './entries.tsx';
import { loadFirst, useRecords } from './records.ts';

const stockList = listResponseSchema(stockSchema);
const movementList = listResponseSchema(stockMovementSchema);
const PAGE = 50;

const showQuantity = (quantity: string, unit: string | null) =>
  unit ? `${showAmount(quantity)} ${unit}` : showAmount(quantity);

function summary({ quantity, value, unit, averageCost, active }: Stock): string {
  const parts = averageCost
    ? [showQuantity(quantity, unit), `worth ${showAmount(value)}`, `average cost ${showAmount(averageCost)}`]
    : ['none in stock'];
  return [...parts, ...(active ? [] : ['inactive'])].join(', ');
}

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
      <h1>Stock</h1>
      <p className="row">
        <Link to="/stock-counts">Stock counts</Link>
        <Link to="/transfers">Transfers</Link>
      </p>
      <Messages notice={notice} error={error} />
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
          Find by SKU, barcode or name
          <input name="q" type="search" />
        </label>
        <button>Find</button>
      </form>
      {data?.items.length === 0 && (
        <p>{q ? `Nothing found for “${q}”.` : 'There are no stock items yet.'}</p>
      )}
      <ul className="records" aria-busy={!data}>
        {data?.items.map((item) => (
          <li key={item.itemId}>
            <span className="grow"><strong>{item.sku}</strong> {item.name}</span>
            <small>{summary(item)}</small>
            <Link
              to={`/stock/${item.itemId}`}
              state={{ name: item.name }}
              aria-label={`Stock card of ${item.name}`}
            >
              Stock card
            </Link>
            {item.warehouses.length > 1 && (
              <table className="lines">
                <thead>
                  <tr><th>Warehouse</th><th>Quantity</th><th>Value</th></tr>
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
      {data?.hasMore && (
        <button type="button" disabled={busy} onClick={() => { setCount(count + PAGE); }}>
          Show more
        </button>
      )}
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
      <h1>{state?.name ? `Stock card of ${state.name}` : 'Stock card'}</h1>
      <p><Link to="/stock">Back to stock</Link></p>
      <Messages notice={notice} error={error} />
      {data?.items.length === 0 && <p>This item has not moved yet.</p>}
      {data && data.items.length > 0 && (
        <div className="scroll">
          <table className="lines card">
            <thead>
              <tr>
                <th>Date</th>
                <th>Event</th>
                <th>Warehouse</th>
                <th>Quantity</th>
                <th>Value</th>
                <th>Quantity left</th>
                <th>Value left</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((movement) => (
                <tr key={movement.id}>
                  <td>{showDate(movement.date)}</td>
                  <td>{capitalize(movement.sourceType.replaceAll('_', ' '))}</td>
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
      {data?.hasMore && (
        <button type="button" disabled={busy} onClick={() => { setCount(count + PAGE); }}>
          Show more
        </button>
      )}
    </>
  );
}
