import { Fragment, createElement, type ReactNode } from 'react';
import { INDONESIAN, SERVER, TERMS } from './indonesian.ts';

const PLACE = 'language';
/** Indonesian, unless someone chose English on this device. Changes only when the page loads again. */
export const language: 'id' | 'en' = localStorage.getItem(PLACE) === 'en' ? 'en' : 'id';
/** For dates and numbers. */
export const locale = language === 'id' ? 'id-ID' : 'en';

export function switchLanguage(): void {
  localStorage.setItem(PLACE, language === 'id' ? 'en' : 'id');
  window.location.reload();
}

type Value = string | number | false | null | undefined;
const upper = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** `Posted ${number}` is found in the dictionary as "Posted {0}". */
export const keyOf = (texts: readonly string[]) =>
  texts.reduce((key, text, index) => `${key}{${index - 1}}${text}`);

/** The parts of a translated text: pieces of text, and the values between them. */
function parts<T>(texts: readonly string[], values: T[]): (string | { value: T | undefined; first: boolean })[] {
  const key = keyOf(texts);
  const text = language === 'id' ? INDONESIAN[key] ?? key : key;
  // After a # comes a hint for the translator, where one English word has two meanings.
  return text.replace(/#\w+$/, '').split(/(\{\d\^?\})/).map((part) => {
    const place = /^\{(\d)(\^?)\}$/.exec(part);
    return place ? { value: values[Number(place[1])], first: place[2] === '^' } : part;
  });
}

/**
 * A text in the language of this device: t`Posted ${number}`. Every text needs a translation in
 * indonesian.ts, which a test checks.
 */
export const t = (texts: TemplateStringsArray, ...values: Value[]): string =>
  parts(texts, values).map((part) => {
    if (typeof part === 'string') return part;
    const shown = part.value === false ? '' : String(part.value ?? '');
    return part.first ? upper(shown) : shown;
  }).join('');

/** As `t`, for a sentence with links or bold words in it. */
export const rich = (texts: TemplateStringsArray, ...values: ReactNode[]): ReactNode =>
  parts(texts, values).map((part, index) =>
    createElement(Fragment, { key: index }, typeof part === 'string' ? part : part.value));

/** A word that is data, such as a role, a status or what posted an entry. */
export function term(word: string): string {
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
  amount: [String.raw`-?\d+(?:\.\d+)?`, (value: string) => new Intl.NumberFormat(locale, { maximumFractionDigits: 4 }).format(value as Intl.StringNumericLiteral)],
  date: [String.raw`\d{4}-\d\d-\d\d`, (value: string) => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(value))],
  term: ['[a-z][a-z -]*', term],
  name: ['.*?', serverText],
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
export function serverText(text: string): string {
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
/** A note that the server wrote, in the language of this device. What people wrote stays as it is. */
export const noteText = (note: string | null | undefined): string => (note && WRITTEN.test(note) ? serverText(note) : note ?? '');
