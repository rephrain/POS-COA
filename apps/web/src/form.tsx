import type { Language } from '@pos/shared';
import { useEffect, useState, type ReactNode } from 'react';
import { ApiRequestError } from './api.ts';
import { Logo } from './icons.tsx';
import { language, serverText, switchLanguage, t } from './language.ts';

/** Runs one request at a time and keeps its error message. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (cause) {
      setError(
        cause instanceof ApiRequestError ? serverText(cause.message) : t`Cannot reach the server. Try again.`,
      );
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

const LANGUAGES: Record<Language, string> = { id: 'Bahasa Indonesia', en: 'English' };
/** The language of a company, which is not that of the device. */
export const LanguageSelect = ({ value }: { value: Language }) => (
  <label>
    {t`Language`}
    <select name="language" defaultValue={value}>
      {Object.entries(LANGUAGES).map(([code, name]) => <option key={code} value={code}>{name}</option>)}
    </select>
  </label>
);

/** Offers the other language, by its own name so that everyone can find it. */
export function LanguageSwitch() {
  const other = language === 'id' ? 'en' : 'id';
  return <button type="button" className="plain" lang={other} onClick={switchLanguage}>{LANGUAGES[other]}</button>;
}

/** The name of the product, which is the same in every language. */
const BRAND = 'POS-COA';

export function Page({ title, error, children }: { title: string; error: string | null; children: ReactNode }) {
  useEffect(() => { document.title = title; }, [title]);
  return (
    <div className="app">
      <main className="narrow">
        <a href="/" className="mark"><Logo />{BRAND}</a>
        <h1>{title}</h1>
        {children}
        {error && <p role="alert">{error}</p>}
        <LanguageSwitch />
      </main>
    </div>
  );
}
