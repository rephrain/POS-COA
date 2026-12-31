import { useEffect, useState } from 'react';
import type { z } from 'zod';
import { api } from './api.ts';
import { useAction } from './form.tsx';

/** Loads every page of a setup list. These are short enough to show at once. */
export async function loadAll<T>(
  path: string,
  schema: z.ZodType<{ items: T[]; nextCursor: string | null }>,
): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | null = null;
  do {
    const query: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const page: { items: T[]; nextCursor: string | null } = await api(
      `${path}?limit=200${query}`,
      schema,
    );
    all.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return all;
}

/** Shows records and changes them. Pass a `load` function defined outside the component. */
export function useRecords<T>(load: () => Promise<T>) {
  const { busy, error, run } = useAction();
  const [data, setData] = useState<T | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    void run(async () => { setData(await load()); });
    // `run` only reports progress and errors, so it does not decide when to load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  /** Makes a change, then shows the current state, also when the change was refused. */
  const change = (work: () => Promise<string>, onSuccess?: () => void) => {
    setNotice(null);
    void run(async () => {
      try {
        setNotice(await work());
        onSuccess?.();
      } finally {
        setData(await load());
      }
    });
  };
  return { busy, error, notice, data, change };
}
