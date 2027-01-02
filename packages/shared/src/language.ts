import { z } from 'zod';
import { SERVER, TERMS } from './indonesian.ts';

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
