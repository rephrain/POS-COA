import { AppError } from '../../errors.ts';

export interface CsvRow {
  /** The line where the row starts, counted from 1. */
  line: number;
  cells: string[];
}

const clean = (text: string) => text.replace(/^\uFEFF/, '');
/**
 * The first comma, semicolon or tab of the header. Excel uses semicolons where the comma marks
 * decimals, as in Indonesia.
 */
export const separatorOf = (text: string): string =>
  /[,;\t]/.exec(clean(text).split(/\r?\n/, 1)[0] ?? '')?.[0] ?? ',';

/** Reads CSV text, with quoted cells as in RFC 4180. Empty lines are left out. */
export function parseCsv(text: string): CsvRow[] {
  const source = clean(text);
  const separator = separatorOf(text);
  const rows: CsvRow[] = [];
  let cells: string[] = [];
  let cell = '';
  let [line, start] = [1, 1];
  let quoted = false;

  const endCell = () => {
    cells.push(cell.trim());
    cell = '';
  };
  const endRow = () => {
    endCell();
    if (cells.some((value) => value !== '')) rows.push({ line: start, cells });
    cells = [];
    start = line;
  };
  for (let i = 0; i < source.length; i++) {
    const char = source.charAt(i);
    if (char === '\n') line += 1;
    if (quoted) {
      if (char !== '"') cell += char;
      else if (source.charAt(i + 1) === '"') {
        cell += '"';
        i += 1;
      } else quoted = false;
    } else if (char === '"' && cell.trim() === '') {
      cell = '';
      quoted = true;
    } else if (char === separator) endCell();
    else if (char === '\n') endRow();
    else if (char !== '\r') cell += char;
  }
  if (quoted) {
    throw new AppError('validation', `The quote opened in the row at line ${start} is never closed`, {
      code: 'invalid_csv',
    });
  }
  endRow();
  return rows;
}
