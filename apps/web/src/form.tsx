import { useState, type ReactNode } from 'react';
import { ApiRequestError } from './api.ts';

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
        cause instanceof ApiRequestError ? cause.message : 'Cannot reach the server. Try again.',
      );
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

export function Page({ title, error, children }: { title: string; error: string | null; children: ReactNode }) {
  return (
    <main className="narrow">
      <h1>{title}</h1>
      {children}
      {error && <p role="alert">{error}</p>}
    </main>
  );
}
