import {
  can,
  goLiveSchema,
  IMPORT_COLUMNS,
  importErrorsSchema,
  importNameIn,
  importResultSchema,
  listResponseSchema,
  MAX_ROWS,
  namedSchema,
  type ImportErrors,
  type ImportKind,
} from '@pos/shared';
import { useRef, useState } from 'react';
import { Link } from 'react-router';
import { Messages, text } from './accounting-setup.tsx';
import { showDate } from './amounts.ts';
import { api, ApiRequestError } from './api.ts';
import { OpeningDebts, OpeningTax } from './closing.tsx';
import { language, rich, serverText, t } from './language.ts';
import { loadAll, useRecords } from './records.ts';
import { useSession } from './session.tsx';
import { OpeningStockDocuments, WarehouseSelect } from './stock-documents.tsx';

const loadGoLive = () => api('/go-live', goLiveSchema);

function GoLive() {
  const { tenant } = useSession();
  const { busy, error, notice, data, change } = useRecords(loadGoLive);
  return (
    <>
      <h2>{t`Go-live date`}</h2>
      {data && (
        <p>
          {data.date
            ? t`The books start on ${showDate(data.date)}. Opening balances are dated then.`
            : t`Choose the day you start using this app. Opening balances are dated then.`}
        </p>
      )}
      {data && can(tenant.role, 'administer') && (
        <form
          key={data.version}
          className="row"
          onSubmit={(event) => {
            event.preventDefault();
            const body = {
              date: text(new FormData(event.currentTarget), 'date'),
              version: data.version,
            };
            change(async () => {
              await api('/go-live', goLiveSchema, { method: 'PUT', body });
              return t`Saved the go-live date`;
            });
          }}
        >
          <label>
            {t`Go-live date`}
            <input name="date" type="date" defaultValue={data.date ?? ''} required />
          </label>
          <button disabled={busy}>{t`Save date`}</button>
        </form>
      )}
      <Messages notice={notice} error={error} />
    </>
  );
}

export function OpeningBalances() {
  const { tenant } = useSession();
  return (
    <>
      <h1>{t`Opening balances`}</h1>
      <GoLive />
      <h2>{t`Cash and bank`}</h2>
      <p>
        {can(tenant.role, 'manage_accounting') ? (
          <>
            {rich`Add one ${<Link to="/money-entries">{t`money entry`}</Link>} of the kind “Opening balance” for each cash and bank account.`}
          </>
        ) : (
          t`The owner or accountant adds these as money entries.`
        )}
      </p>
      {can(tenant.role, 'manage_accounting') && (
        <>
          <OpeningDebts kind="invoices" />
          <OpeningDebts kind="bills" />
          <OpeningTax />
        </>
      )}
      <h2>{t`Stock`}</h2>
      <OpeningStockDocuments />
    </>
  );
}

// --- Import

const KINDS: Record<ImportKind, { label: string; done: string }> = {
  items: { label: t`Items`, done: t`items` },
  customers: { label: t`Customers`, done: t`customers` },
  suppliers: { label: t`Suppliers`, done: t`suppliers` },
  opening_stock: { label: t`Opening stock`, done: t`lines of opening stock` },
};
const isKind = (value: string): value is ImportKind => value in KINDS;

const HINTS: Partial<Record<ImportKind, string>> = {
  items:
    t`Kind is stock, service or non_stock. Empty means stock. Units, categories, tax codes and suppliers must exist already.`,
  customers: t`An empty credit limit means no limit, and 0 means no credit.`,
  opening_stock: t`The items must exist already. The file becomes a draft that you check and post.`,
};

const warehouseList = listResponseSchema(namedSchema);
const loadWarehouses = () => loadAll('/warehouses', warehouseList);

export function Import() {
  const { busy, error, notice, data, change } = useRecords(loadWarehouses);
  const [kind, setKind] = useState<ImportKind>('items');
  const [problems, setProblems] = useState<ImportErrors | null>(null);
  // One key for each chosen file. A retry after a lost answer does not import it twice.
  const attempt = useRef<{ body: string; key: string } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const inWords = (names: readonly string[]) => names.map((name) => importNameIn(language, name));
  const [required, optional] = [inWords(IMPORT_COLUMNS[kind].required), inWords(IMPORT_COLUMNS[kind].optional)];
  // Excel with Indonesian settings puts only semicolons in columns.
  const header = [...required, ...optional].join(language === 'id' ? ';' : ',');

  return (
    <>
      <h1>{t`Import`}</h1>
      <p>
        {t`Import a CSV file of up to ${MAX_ROWS} rows. If any row has an error, nothing is imported.`}
      </p>
      <form
        className="row"
        onSubmit={(event) => {
          event.preventDefault();
          const { currentTarget } = event;
          const form = new FormData(currentTarget);
          const file = fileInput.current?.files?.[0];
          if (!file) return;
          setProblems(null);
          change(async () => {
            const body = {
              kind,
              csv: await file.text(),
              ...(kind === 'opening_stock' && { warehouseId: text(form, 'warehouse') }),
            };
            const same = JSON.stringify(body);
            if (attempt.current?.body !== same) {
              attempt.current = { body: same, key: crypto.randomUUID() };
            }
            try {
              const { rows } = await api('/imports', importResultSchema, {
                method: 'POST',
                body,
                idempotencyKey: attempt.current.key,
              });
              return t`Imported ${rows} ${KINDS[kind].done}`;
            } catch (cause) {
              if (cause instanceof ApiRequestError) {
                setProblems(importErrorsSchema.safeParse(cause.error.details).data ?? null);
              }
              throw cause;
            }
          }, () => { currentTarget.reset(); });
        }}
      >
        <label>
          {t`What to import`}
          <select
            value={kind}
            onChange={({ target }) => {
              if (isKind(target.value)) setKind(target.value);
              setProblems(null);
            }}
          >
            {Object.entries(KINDS).map(([value, { label }]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
        </label>
        {kind === 'opening_stock' && data && (
          <WarehouseSelect label={t`Warehouse`} name="warehouse" warehouses={data} selected={undefined} />
        )}
        <label>
          {t`CSV file`}
          <input ref={fileInput} type="file" accept=".csv,text/csv" required />
        </label>
        <button disabled={busy}>{t`Import file`}</button>
      </form>
      <Messages notice={notice} error={error} />
      {notice && kind === 'opening_stock' && (
        <p><Link to="/opening-balances">{t`Check and post the draft`}</Link></p>
      )}
      {problems && (
        <>
          <table className="lines errors">
            <thead>
              <tr><th>{t`Line`}</th><th>{t`Column`}</th><th>{t`Problem`}</th></tr>
            </thead>
            <tbody>
              {problems.errors.map(({ line, column, message }) => (
                <tr key={`${line} ${column}`}><td>{line}</td><td>{importNameIn(language, column)}</td><td>{serverText(message)}</td></tr>
              ))}
            </tbody>
          </table>
          {problems.total > problems.errors.length && (
            <p>{t`These are the first ${problems.errors.length} of ${problems.total} errors.`}</p>
          )}
        </>
      )}
      <h2>{t`Columns`}</h2>
      <p>
        {t`The first line names the columns, in any order. Required: ${required.join(', ')}.${optional.length > 0 && t` Optional: ${optional.join(', ')}.`}`}
      </p>
      {HINTS[kind] && <p>{HINTS[kind]}</p>}
      <p>
        <a download={`${kind}.csv`} href={`data:text/csv;charset=utf-8,${encodeURIComponent(`${header}\n`)}`}>
          {t`Download an empty file with these columns`}
        </a>
      </p>
    </>
  );
}
