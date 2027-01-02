import { LOCALES, messageIn, termIn, type Language } from '@pos/shared';
import { Fragment, createElement, type ReactNode } from 'react';
import { INDONESIAN } from './indonesian.ts';

const PLACE = 'language';
/** Indonesian, unless someone chose English on this device. Changes only when the page loads again. */
export const language: Language = localStorage.getItem(PLACE) === 'en' ? 'en' : 'id';
/** For dates and numbers. */
export const locale = LOCALES[language];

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
function parts<T>(to: Language, texts: readonly string[], values: T[]): (string | { value: T | undefined; first: boolean })[] {
  const key = keyOf(texts);
  const text = to === 'id' ? INDONESIAN[key] ?? key : key;
  // After a # comes a hint for the translator, where one English word has two meanings.
  return text.replace(/#\w+$/, '').split(/(\{\d\^?\})/).map((part) => {
    const place = /^\{(\d)(\^?)\}$/.exec(part);
    return place ? { value: values[Number(place[1])], first: place[2] === '^' } : part;
  });
}

/** As `t`, in a language that does not depend on the device. */
export const translator = (to: Language) => (texts: TemplateStringsArray, ...values: Value[]): string =>
  parts(to, texts, values).map((part) => {
    if (typeof part === 'string') return part;
    const shown = part.value === false ? '' : String(part.value ?? '');
    return part.first ? upper(shown) : shown;
  }).join('');
/**
 * A text in the language of this device: t`Posted ${number}`. Every text needs a translation in
 * indonesian.ts, which a test checks.
 */
export const t = translator(language);

/** As `t`, for a sentence with links or bold words in it. */
export const rich = (texts: TemplateStringsArray, ...values: ReactNode[]): ReactNode =>
  parts(language, texts, values).map((part, index) =>
    createElement(Fragment, { key: index }, typeof part === 'string' ? part : part.value));

/** A word that is data, such as a role, a status or what posted an entry. */
export const term = (word: string): string => termIn(language, word);
/** A text that the server wrote in English. One without a translation stays as it is. */
export const serverText = (text: string): string => messageIn(language, text);

const WRITTEN = /^(\S+: )?(Reversal|Void|Cash count) of |^Made automatically, |^Imported$/;
/** A note that the server wrote, in the language of this device. What people wrote stays as it is. */
export const noteText = (note: string | null | undefined): string => (note && WRITTEN.test(note) ? serverText(note) : note ?? '');
