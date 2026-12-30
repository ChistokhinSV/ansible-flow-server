// AFS-504: an input's value as the text of a form field and back, without changing it on the way: a
// default nobody edited reached the run as other values (a list of maps cut at its commas, null and
// 1.5 as texts). Pure: the pages use it too.

import { hostText } from './hostNames';
import { isKept, keepNumbers, shownNumbers } from './numbers';

/** Whether a list reads the same as items separated by commas. */
const plain = (items: readonly unknown[]) =>
  items.length > 0 &&
  items.every((v) => typeof v === 'string' && v !== '' && v === v.trim() && !v.includes(',')) &&
  !(items[0] as string).startsWith('[');

/** A value as the text of its field: what `parseInput` reads back as the same value. */
export function valueText(given: unknown, type?: string): string {
  const value = shownNumbers(given);
  if (value === undefined) return '';
  if (Array.isArray(value)) {
    if (!value.length) return '';
    if (type === 'host_list') return hostText(value.map(String));
    return plain(value) ? value.join(', ') : JSON.stringify(value);
  }
  return value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/**
 * What an input given as an empty text or list gives the run; undefined for a kind that has no empty
 * value (a number, a yes or no): it is then not given.
 */
export function emptyValue(type: string | undefined): unknown {
  if (type === 'list' || type === 'host_list') return [];
  if (type === 'dict') return {};
  return type === 'string' || type === 'any' || type === undefined ? '' : undefined;
}

/**
 * The start value (or the flow's default) an emptied number, or yes or no, runs with: neither can be
 * given empty. Left out without it, the inventory's value of that name took its place, or a step
 * failed half-way on a name nobody had set.
 */
export const runsWhenEmpty = (
  field: { type?: string | undefined; required?: boolean; text: string },
  text: string | undefined,
): string | undefined =>
  text !== undefined && !text.trim() && !field.required && emptyValue(field.type) === undefined
    ? field.text.trim() || undefined
    : undefined;

/**
 * Whether the spaces round a one-line text go as it is read: said at the field, since they can be
 * meant (a banner). A text that started with such spaces, or has several lines, keeps them.
 */
export const losesSpaces = (
  field: { type?: string | undefined; text: string },
  text: string,
): boolean =>
  (field.type === undefined || field.type === 'string' || field.type === 'any') &&
  !!text.trim() &&
  text !== text.trim() &&
  text !== field.text &&
  !`${text}${field.text}`.includes('\n') &&
  field.text === field.text.trim();

/**
 * The texts of a form as a launch sends them. A field that started empty and stayed so is not given;
 * one that had a value and was emptied is given empty, so its start value does not come back.
 */
export function givenTexts(
  texts: Record<string, string>,
  fields: readonly { name: string; text: string }[],
): Record<string, string> {
  const start = new Map(fields.map((f) => [f.name, f.text]));
  return Object.fromEntries(
    Object.entries(texts).filter(([name, text]) => text.trim() || start.get(name)?.trim()),
  );
}

/**
 * The value a field's text stands for: one of `known` (the flow's default, the start value, an
 * earlier run's), when the text is that value's own; else what the text was read as, `read`.
 */
export function givenValue(
  type: string | undefined,
  text: string,
  read: unknown,
  known: readonly unknown[],
): unknown {
  const t = text.trim();
  if (type === 'host_list') return read;
  // A value kept as a text ('no', '5', '[1]': saved over the API) is of the input's own type.
  const texts = type === 'string' || type === 'any' || type === undefined;
  const same = known.find(
    (v) => v !== undefined && (texts || typeof v !== 'string') && valueText(v).trim() === t,
  );
  if (same !== undefined) return same;
  // An input of any kind: a number typed over a number is one, as is a list or a map.
  if (type !== 'any' && type !== undefined) return read;
  const like = known.find((v) => v !== undefined);
  if (typeof like !== 'number' && !isKept(like) && (typeof like !== 'object' || like === null))
    return read;
  try {
    const v = JSON.parse(keepNumbers(t));
    const kind = (x: unknown) => (isKept(x) ? 'number' : Array.isArray(x) ? 'list' : typeof x);
    return kind(v) === kind(like) && v !== null ? v : read;
  } catch {
    return read;
  }
}
