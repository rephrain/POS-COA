import { listResponseSchema, platformTenantSchema, type PlatformTenant } from '@pos/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { z } from 'zod';
import { Messages, text } from './accounting-setup.tsx';
import { api } from './api.ts';
import { LanguageSwitch } from './form.tsx';
import { Logo } from './icons.tsx';
import { locale, t } from './language.ts';
import { loadAll, useRecords } from './records.ts';

const load = () => loadAll('/platform/tenants', listResponseSchema(platformTenantSchema));
const day = (time: string) => new Date(time).toLocaleDateString(locale);

function describe({ createdAt, suspendedAt, exportedAt, askedAt, deletableFrom }: PlatformTenant): string {
  return [
    suspendedAt ? t`Suspended on ${day(suspendedAt)}` : t`Active since ${day(createdAt)}`,
    askedAt && t`owners asked to download on ${day(askedAt)}`,
    exportedAt ? t`last downloaded on ${day(exportedAt)}` : suspendedAt && t`data never downloaded`,
    deletableFrom && t`can be deleted from ${day(deletableFrom)}`,
  ].filter(Boolean).join(', ');
}

interface Props {
  email: string;
  platformAdmin: boolean;
  signOut: () => Promise<void>;
}

/** For platform administrators. Separate from the screens of a company, and without its data. */
export function Platform({ email, platformAdmin, signOut }: Props) {
  const [failed, setFailed] = useState(false);
  return (
    <div className="app">
      <header className="platform">
        <Link to="/platform" className="brand"><Logo />{t`Platform`}</Link>
        <Link to="/">{t`My company`}</Link>
        <span>{email}</span>
        <LanguageSwitch />
        <button type="button" onClick={() => { signOut().catch(() => { setFailed(true); }); }}>
          {t`Sign out`}
        </button>
      </header>
      {failed && <p role="alert">{t`Could not sign out. Try again.`}</p>}
      <main>
        <h1>{t`Companies`}</h1>
        {platformAdmin ? <Companies /> : <p>{t`Only platform administrators can manage companies.`}</p>}
      </main>
    </div>
  );
}

function Companies() {
  const { busy, error, notice, data, change } = useRecords(load);
  const [filter, setFilter] = useState('');
  const [deleting, setDeleting] = useState<string | null>(null);

  const act = ({ id, name }: PlatformTenant, action: 'suspend' | 'resume', question: string, done: string) => {
    const reason = window.prompt(question)?.trim();
    if (!reason) return;
    change(async () => {
      await api(`/platform/tenants/${id}/${action}`, platformTenantSchema, { method: 'POST', body: { reason } });
      return `${done} ${name}`;
    });
  };
  const ask = ({ id, name, owners }: PlatformTenant) => {
    if (!window.confirm(t`Send an email to ${owners.join(', ') || t`nobody, because it has no owner`}?`)) return;
    change(async () => {
      await api(`/platform/tenants/${id}/export`, platformTenantSchema, { method: 'POST' });
      return t`Asked the owners of ${name} to download their data`;
    });
  };
  const remove = ({ id, name }: PlatformTenant, form: FormData) => {
    const body = { name: text(form, 'name'), reason: text(form, 'reason') };
    change(
      async () => {
        await api(`/platform/tenants/${id}/delete`, z.undefined(), { method: 'POST', body });
        return t`Deleted ${name}`;
      },
      () => { setDeleting(null); },
    );
  };

  const wanted = filter.trim().toLowerCase();
  const shown = data?.filter(({ name, owners }) =>
    [name, ...owners].some((value) => value.toLowerCase().includes(wanted)),
  );
  return (
    <>
      <p>
        {t`A suspended company can be read but not changed. It can be deleted 30 days later, once its owners were asked to download their data.`}
      </p>
      <label>
        {t`Find by name or owner`}
        <input type="search" value={filter} onChange={(event) => { setFilter(event.target.value); }} />
      </label>
      <Messages notice={notice} error={error} />
      <ul className="records" aria-busy={!data}>
        {shown?.map((company) => {
          const { id, name, owners, suspendedAt, deletableFrom } = company;
          const deletable = deletableFrom !== null && new Date(deletableFrom) <= new Date();
          return (
            <li key={id}>
              <span className="grow">
                <strong>{name}</strong> ({owners.join(', ') || t`no owner`})
                <br />
                {describe(company)}
              </span>
              {suspendedAt ? (
                <button
                  type="button"
                  disabled={busy}
                  aria-label={t`Resume ${name}`}
                  onClick={() => { act(company, 'resume', t`Why can ${name} be used again?`, t`Resumed`); }}
                >
                  {t`Resume`}
                </button>
              ) : (
                <button
                  type="button"
                  className="undo"
                  disabled={busy}
                  aria-label={t`Suspend ${name}`}
                  onClick={() => {
                    act(company, 'suspend', t`Why suspend ${name}? Nobody can change anything in it then.`, t`Suspended`);
                  }}
                >
                  {t`Suspend`}
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                aria-label={t`Ask the owners of ${name} to download their data`}
                onClick={() => { ask(company); }}
              >
                {t`Ask to download data`}
              </button>
              {deletable && deleting !== id && (
                <button
                  type="button"
                  className="undo"
                  disabled={busy}
                  aria-label={t`Delete ${name}`}
                  onClick={() => { setDeleting(id); }}
                >
                  {t`Delete`}
                </button>
              )}
              {deletable && deleting === id && (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    remove(company, new FormData(event.currentTarget));
                  }}
                >
                  <p className="full-row">{t`This deletes ${name} and everything in it for good. It cannot be undone.`}</p>
                  <label>
                    {t`Type the name of the company`}
                    <input name="name" autoComplete="off" required />
                  </label>
                  <label>
                    {t`Reason`}
                    <input name="reason" autoComplete="off" maxLength={500} required />
                  </label>
                  <div className="row">
                    <button disabled={busy}>{t`Delete for good`}</button>
                    <button type="button" onClick={() => { setDeleting(null); }}>{t`Keep it`}</button>
                  </div>
                </form>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}
