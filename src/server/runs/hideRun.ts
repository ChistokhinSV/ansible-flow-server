// What a run did (its events, its view, a pause's answers) with its secret values taken out of the
// words and values in it, and nothing else. A variable of an environment credential may hold an
// ordinary word or a device's name: replaced everywhere, a step's result, a device or a step of the
// flow would no longer read as what it is, and a failure could read as something else.

import { REDACTED } from '@ansible-flow/core/run/redact';

/** A text without the run's secrets (`hide` with the run's list). */
export type Mask = (text: string) => string;

/**
 * The texts a secret value shows up as: a list or an object by its parts, since tasks print those.
 * Shorter than four characters they stand in ordinary words, and are left.
 */
export function secretTexts(value: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === 'string' || typeof v === 'number') out.push(String(v));
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(value);
  return [...new Set(out)].filter((t) => t.length >= 4);
}

/** Every text and number inside a value, masked. `keys`: how many levels of keys are names. */
function deep(value: unknown, mask: Mask, keys = 0): unknown {
  if (typeof value === 'string') return mask(value);
  // A number that is a secret: replaced in the JSON text, it left no JSON.
  if (typeof value === 'number') return mask(String(value)) === REDACTED ? REDACTED : value;
  if (Array.isArray(value)) return value.map((v) => deep(v, mask, keys));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [keys > 0 ? k : mask(k), deep(v, mask, keys - 1)]),
    );
  return value;
}

/** Any JSON value with every text in it masked. */
export const maskJson = <T>(value: T, mask: Mask): T => deep(value, mask) as T;

/** Where a run's events and view hold words and values of the run, and the levels of names there. */
const WORDS: Record<string, number> = {
  msg: 0,
  message: 0,
  error: 0,
  why: 0,
  refused: 0,
  retryRefused: 0,
  task: 0,
  // stdout, stderr and msg of a task.
  out: 1,
  // An input's value.
  value: 0,
  // Device, then the output's name.
  outputs: 2,
  // Device: why it failed.
  outcome: 1,
  // Step: its rendered text.
  summaries: 1,
  messages: 1,
};

/** What the engine carries to the next part of a run in its stats: read by name. */
function carried(custom: unknown, mask: Mask): unknown {
  if (!custom || typeof custom !== 'object' || Array.isArray(custom)) return deep(custom, mask);
  return Object.fromEntries(
    Object.entries(custom).map(([k, v]) => [
      k,
      // Groups and the devices in them.
      k === 'afd_hostsets' ? v : deep(v, mask, k === 'afd_outputs' ? 2 : 1),
    ]),
  );
}

function words(value: unknown, mask: Mask): unknown {
  if (Array.isArray(value)) return value.map((v) => words(v, mask));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => {
      const names = Object.hasOwn(WORDS, k) ? WORDS[k] : undefined;
      return [k, names === undefined ? words(v, mask) : deep(v, mask, names)];
    }),
  );
}

/** A run's view (or a part of it) with its words and values masked. */
export const maskView = <V>(view: V, mask: Mask): V => words(view, mask) as V;

/** Tasks that only route devices: the engine reads the port in their names. */
const ROUTES = /(^|\.)(group_by|add_host)$/;

/** One event as the engine wrote it. */
function event(e: Record<string, unknown>, mask: Mask): Record<string, unknown> {
  const { custom, name, ...rest } = e;
  const out = words(rest, mask) as Record<string, unknown>;
  if (typeof e.action === 'string' && ROUTES.test(e.action) && e.task !== undefined)
    out.task = e.task;
  return {
    ...out,
    // The play's name; the outcome play is known by its own.
    ...(name === undefined
      ? {}
      : {
          name: typeof name === 'string' && !name.endsWith('] Outcome') ? mask(name) : name,
        }),
    ...(custom === undefined ? {} : { custom: carried(custom, mask) }),
  };
}

/** An events file with its words and values masked; a line cut short is masked as text. */
export function maskEvents(text: string, mask: Mask): string {
  return text
    .split('\n')
    .map((line) => {
      if (!line.trim()) return line;
      try {
        const e = JSON.parse(line) as unknown;
        if (e && typeof e === 'object' && !Array.isArray(e))
          return JSON.stringify(event(e as Record<string, unknown>, mask));
      } catch {
        // The engine is writing it, or was cut off as it did.
      }
      return mask(line);
    })
    .join('\n');
}

/** What an answer of a pause is about, not what it says. */
const ABOUT = new Set([
  'command',
  'host',
  'id',
  'kind',
  'masked',
  'name',
  'node',
  'op',
  'pause',
  'path',
  'play',
  'reply',
  'scope',
  'type',
]);

/** What a pause showed (variables, an expression's result), its values masked. */
export function maskAnswer<T>(value: T, mask: Mask): T {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return deep(v, mask);
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [
        k,
        ABOUT.has(k) && (typeof x !== 'object' || x === null)
          ? x
          : typeof x === 'number' && k !== 'value'
            ? x
            : walk(x),
      ]),
    );
  };
  return walk(value) as T;
}
