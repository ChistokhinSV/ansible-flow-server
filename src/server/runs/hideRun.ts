// What a run did (its events, its view, a pause's answers) with its secret values taken out of the
// words and values in it, and nothing else. A variable of an environment credential may hold an
// ordinary word or a device's name: replaced everywhere, a step's result, a device or a step of the
// flow would no longer read as what it is, and a failure could read as something else.

import { REDACTED } from '@ansible-flow/core/run/redact';
import { isKept, shownNumbers } from '../launch/numbers';
import { wholeExact, without } from './carry';

/** A text without the run's secrets (`hide` with the run's list). */
export type Mask = (text: string) => string;

/**
 * The texts a secret value shows up as: a list or an object by its parts, since tasks print those.
 * Shorter than four characters they stand in ordinary words, and are left.
 */
export function secretTexts(value: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === 'string' || typeof v === 'number') out.push(String(shownNumbers(v)));
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(value);
  return [...new Set(out)].filter((t) => t.length >= 4);
}

/** Every text and number inside a value, masked. `keys`: how many levels of keys are names. */
function deep(value: unknown, mask: Mask, keys = 0): unknown {
  if (typeof value === 'string' && !isKept(value)) return mask(value);
  // A number that is a secret: replaced in the JSON text, it left no JSON.
  if (typeof value === 'number' || typeof value === 'string')
    return mask(String(shownNumbers(value))) === REDACTED ? REDACTED : value;
  if (Array.isArray(value)) return value.map((v) => deep(v, mask, keys));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [keys > 0 ? k : mask(k), deep(v, mask, keys - 1)]),
    );
  return value;
}

/** Any JSON value with every text in it masked. */
export const maskJson = <T>(value: T, mask: Mask): T => deep(value, mask) as T;

/** An answer about an inventory (launch/facts): the hosts, groups and patterns in it. */
const INVENTORY = new Set([
  ...['hosts', 'unknown', 'prod', 'groups', 'groupHosts', 'limited', 'uses'],
  ...['environment', 'worker'],
]);

/**
 * What an inventory holds, with its words masked. A launch goes on with the names in it: a device
 * whose name holds the text of a secret would not be found by a masked one.
 */
export function maskInventory<T>(answer: T, mask: Mask): T {
  const walk = (v: unknown): unknown => {
    if (!v || typeof v !== 'object') return deep(v, mask);
    if (Array.isArray(v)) return v.map(walk);
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, INVENTORY.has(k) ? x : walk(x)]),
    );
  };
  return walk(answer) as T;
}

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

/**
 * The same, of an engine that left the values with a secret out and says where: those that hold
 * one it was not told of (a variable of an environment credential) are left out as well. Masked,
 * they would read as what a device said.
 */
function leftOut(custom: Record<string, unknown>, mask: Mask): Record<string, unknown> {
  const told = (custom.afd_held ?? {}) as { carried?: unknown[]; stats?: unknown[] };
  const held: string[][] = [];
  const stats: string[] = [];
  const secret = (text: string) => mask(text) !== text;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(custom)) {
    if (k === 'afd_held') continue;
    if (k === 'afd_hostsets' || k === 'afd_gate_empty' || k === 'afd_stopped_all') out[k] = v;
    else if (k === 'afd_outputs') out[k] = deep(v, mask, 2);
    else if (k === 'afd_summaries' || k === 'afd_messages') out[k] = deep(v, mask, 1);
    else if (k === 'afd_carried' && v && typeof v === 'object')
      out[k] = Object.fromEntries(
        Object.entries(v).map(([host, vars]) => {
          const kept: Record<string, unknown> = Object.fromEntries(
            Object.entries((vars ?? {}) as object).flatMap(([name, value]) => {
              const part = without(value, [host, name], held, secret);
              if (part !== undefined) return [[name, part]];
              held.push([host, name]);
              return [];
            }),
          );
          wholeExact(host, kept, (vars ?? {}) as Record<string, unknown>, held);
          return [host, kept];
        }),
      );
    else {
      const inside: string[][] = [];
      const kept = without(v, [], inside, secret);
      if (kept === undefined || inside.length) stats.push(k);
      else out[k] = v;
    }
  }
  out.afd_held = {
    ...told,
    carried: [...(told.carried ?? []), ...held],
    stats: [...(told.stats ?? []), ...stats],
  };
  return out;
}

/** What the engine carries to the next part of a run in its stats: read by name. */
function carried(custom: unknown, mask: Mask): unknown {
  if (!custom || typeof custom !== 'object' || Array.isArray(custom)) return deep(custom, mask);
  if ('afd_held' in custom) return leftOut(custom as Record<string, unknown>, mask);
  return Object.fromEntries(
    Object.entries(custom).map(([k, v]) => [
      k,
      // Groups and the devices in them.
      k === 'afd_hostsets' ? v : deep(v, mask, k === 'afd_outputs' || k === 'afd_carried' ? 2 : 1),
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
