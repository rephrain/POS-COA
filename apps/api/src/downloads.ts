import { mkdtemp, open, rm, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Transaction } from '@pos/db';
import { sql, type SQL } from 'drizzle-orm';
import { CompanyTurns } from './turns.ts';

const BATCH = 1000;

/**
 * Makes a download as a file first, so a slow reader does not keep a database connection. The file
 * has no name any more, so it disappears once it is closed, also if the app stops.
 */
async function writeFile(write: (file: FileHandle) => Promise<void>): Promise<FileHandle> {
  const directory = await mkdtemp(join(tmpdir(), 'download-'));
  let file: FileHandle;
  try {
    file = await open(join(directory, 'data'), 'wx+', 0o600);
  } finally {
    await rm(directory, { recursive: true });
  }
  try {
    await write(file);
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

/** Makes downloads one at a time for each company, and a few at once for all of them. */
export class Downloads {
  readonly #turns = new CompanyTurns({ perCompany: 1, atOnce: 3, waiting: 12 });

  make(tenantId: string, write: (file: FileHandle) => Promise<void>): Promise<FileHandle> {
    return this.#turns.run(tenantId, () => writeFile(write));
  }
}

/** Reads the rows of a query in parts, because there can be more than fit in memory. */
export async function* readInParts(tx: Transaction, query: SQL): AsyncGenerator<Record<string, string | null>[]> {
  await tx.execute(sql`DECLARE download NO SCROLL CURSOR FOR ${query}`);
  for (;;) {
    const { rows } = await tx.execute<Record<string, string | null>>(sql.raw(`FETCH ${BATCH} FROM download`));
    yield rows;
    if (rows.length < BATCH) break;
  }
  await tx.execute(sql`CLOSE download`);
}
