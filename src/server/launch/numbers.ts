// AFD-560: numbers as Ansible has them. JavaScript has no 17.0 and no whole number of 18 digits, so a
// version or a serial number read and written again was another one, and a device got it. Such a
// number is kept as its own text behind a mark: a plain text, that a database, a worker and a copy
// leave alone. The designer keeps them the same way, so what either has kept the other reads.
// Pure: the pages use it too (by values.ts).

const MARK = '\u0000';
const NUMBER = '-?(?:\\d+(?:\\.\\d+)?(?:[eE][-+]?\\d+)?|Infinity)|NaN';
const KEPT = new RegExp(`^${MARK}(?:${NUMBER})$`);
const TOKENS = new RegExp(`"[^"\\\\]*(?:\\\\.[^"\\\\]*)*"|${NUMBER}`, 'g');
const WHOLE = /^-?\d+$/;

/** A number JavaScript would change, kept as its text. */
export const isKept = (value: unknown): boolean => typeof value === 'string' && KEPT.test(value);

/** The number a text writes: a JavaScript number where that is the same one, else its kept text. */
export function exactNumber(text: string): number | string {
  const n = Number(text);
  const js = String(n);
  if (WHOLE.test(text)) {
    const whole = BigInt(text).toString();
    return whole === js ? n : MARK + whole;
  }
  return Number.isFinite(n) && !WHOLE.test(js) ? n : MARK + text;
}

/** JSON (one value, or a line each) with the numbers JavaScript would change as their kept texts. */
export const keepNumbers = (json: string): string =>
  json.replace(TOKENS, (token) => {
    if (token[0] === '"') return token;
    const n = exactNumber(token);
    return typeof n === 'number' ? token : JSON.stringify(n);
  });

function each(value: unknown, kept: (text: string) => unknown): unknown {
  if (typeof value === 'string') return isKept(value) ? kept(value.slice(1)) : value;
  if (Array.isArray(value)) return value.map((v) => each(v, kept));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, each(v, kept)]));
  return value;
}

/** A value to show, or to look for in a text: its kept numbers as the digits they are. */
export const shownNumbers = <T>(value: T): T => each(value, (text) => text) as T;

/**
 * Values for the designer's engine, which writes them for Ansible: each kept number an object that
 * JSON writes as the number. The engine that is pinned knows no kept texts.
 */
export const forEngine = <T>(value: T): T =>
  each(value, (text) => {
    if (!/\d/.test(text)) return Number(text);
    const raw = (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON(text);
    return { toJSON: () => raw };
  }) as T;

/** What a typed number, list or map says, where the engine's reading of it changed a number. */
export function readExact(type: string | undefined, text: string, read: unknown): unknown {
  const t = text.trim();
  if (type === 'integer') return typeof read === 'number' ? exactNumber(t) : read;
  if (type !== 'list' && type !== 'dict') return read;
  try {
    const exact = JSON.parse(keepNumbers(t)) as unknown;
    return exact && typeof exact === 'object' && Array.isArray(exact) === Array.isArray(read)
      ? exact
      : read;
  } catch {
    // Written as YAML, or as names between commas.
    return read;
  }
}

/** Whether a value has a whole number JavaScript has rounded already: the caller sent another one. */
export const rounded = (value: unknown): boolean =>
  typeof value === 'number'
    ? Number.isInteger(value) && !Number.isSafeInteger(value)
    : !!value && typeof value === 'object' && Object.values(value).some(rounded);

export const ROUNDED =
  'a number this long is not kept exactly when it is sent as a number: send it as a text, in quotes';
