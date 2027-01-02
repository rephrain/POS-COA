import { z } from 'zod';
import { IMPORT_NAMES, SERVER, TERMS } from './indonesian.ts';

export const languageSchema = z.enum(['id', 'en']);
export type Language = z.infer<typeof languageSchema>;
/** For dates and numbers. */
export const LOCALES: Record<Language, string> = { id: 'id-ID', en: 'en' };

const upper = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** A word that is data, such as a role, a status or what posted an entry. */
export function termIn(language: Language, word: string): string {
  const english = word.replaceAll('_', ' ');
  return (language === 'id' && translated(english)) || english;
}
function translated(english: string): string | undefined {
  const reversed = TERMS[english.replace(/ reversal$/, '')];
  return TERMS[english] ?? (reversed && `pembalikan ${reversed}`);
}

// "Only {amount} is open on {1}" finds the values in what the server wrote, to put them in the
// translation. The hints say how to show them.
const escape = (text: string) => text.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
const KINDS = {
  amount: [String.raw`-?\d+(?:\.\d+)?`, (value: string) => new Intl.NumberFormat(LOCALES.id, { maximumFractionDigits: 4 }).format(value as Intl.StringNumericLiteral)],
  date: [String.raw`\d{4}-\d\d-\d\d`, (value: string) => new Intl.DateTimeFormat(LOCALES.id, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(value))],
  term: ['[a-z][a-z -]*', (value: string) => termIn('id', value)],
  name: ['.*?', (value: string) => messageIn('id', value)],
  columns: ['[a-z_, ]+', (value: string) => value.split(', ').map((name) => importNameIn('id', name)).join(', ')],
  text: ['.*?', (value: string) => value],
} as const;
type Kind = keyof typeof KINDS;
const HOLE = /\{(\d)(?::(\w+))?\}/g;
const patterns = SERVER.map(([english, indonesian]) => {
  const kinds: Kind[] = [];
  const source = escape(english).replace(HOLE, (_, place: string, kind: Kind = 'text') => {
    kinds[Number(place)] = kind;
    return `(?<v${place}>${KINDS[kind][0]})`;
  });
  return { pattern: new RegExp(`^${source}$`, 's'), kinds, indonesian };
});

/** A column of an import, or a kind of item in one. The server takes both languages. */
export const importNameIn = (language: Language, name: string): string =>
  (language === 'id' && IMPORT_NAMES[name]) || name;

/** A text that the server wrote in English. One without a translation stays as it is. */
export function messageIn(language: Language, text: string): string {
  if (language === 'en') return text;
  const keepCapital = (said: string) => (/^[A-Z]/.test(text) ? upper(said) : said);
  for (const { pattern, kinds, indonesian } of patterns) {
    const found = pattern.exec(text);
    if (!found) continue;
    return keepCapital(indonesian.replace(HOLE, (_, place: string) =>
      KINDS[kinds[Number(place)] ?? 'text'][1](found.groups?.[`v${place}`] ?? '')));
  }
  const said = translated(text.charAt(0).toLowerCase() + text.slice(1));
  return said === undefined ? text : keepCapital(said);
}

const WRITTEN = /^(\S+: )?(Reversal|Void|Cash count) of |^Made automatically, |^Imported$/;
/** A note that the server wrote. What people wrote stays as it is. */
export const noteIn = (language: Language, note: string): string => (WRITTEN.test(note) ? messageIn(language, note) : note);

/** Columns of reports with words of the server in every row, such as what kind of event it was. */
const WORDS = new Set(['Cash', 'Event']);
/** A cell with text in a report. Names of customers, items and accounts stay as they are. */
export function reportTextIn(
  language: Language,
  column: string | undefined,
  { kind, cells }: { kind: string; cells: (string | null)[] },
  text: string,
): string {
  if (column === 'Memo') return noteIn(language, text);
  // An account without a code is no account but a line of the report, such as the earnings of this year.
  const isWord = kind !== 'line' || WORDS.has(column ?? '') || (column === 'Account' && cells[0] === null);
  return isWord ? messageIn(language, text) : text;
}
