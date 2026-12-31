import { useEffect, useState } from 'react';
import type { z } from 'zod';
import { api } from './api.ts';
import { useAction } from './form.tsx';

interface List<T> {
  items: T[];
  nextCursor: string | null;
}
const MAX_PAGE = 200;

/** Loads the first records of a list, up to a multiple of 200. */
export async function loadFirst<T>(
  path: string,
  schema: z.ZodType<List<T>>,
  count: number,
): Promise<{ items: T[]; hasMore: boolean }> {
  const items: T[] = [];
  let cursor: string | null = null;
  do {
    const query: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const limit = Math.min(count, MAX_PAGE);
    const page: List<T> = await api(
      `${path}${path.includes('?') ? '&' : '?'}limit=${limit}${query}`,
      schema,
    );
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor && items.length < count);
  return { items, hasMore: cursor !== null };
}

/** Loads a whole setup list. These are short enough to show at once. */
export const loadAll = async <T>(path: string, schema: z.ZodType<List<T>>): Promise<T[]> =>
  (await loadFirst(path, schema, Infinity)).items;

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
