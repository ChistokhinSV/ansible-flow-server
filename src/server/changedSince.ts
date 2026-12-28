// R1T6-2: two people with one form open. Every settings form sends all its fields, so the second
// save put back whatever the first had changed: a device scope, a limit, Off. A change may now
// carry `was`: the settings as they were read. When one of them is another by now, nothing is
// saved, and the refusal says what it is now. Compared by value and not by a time: a worker's
// heartbeat or a project's sync touches the row and changes no setting.
import { sameSetting } from './audit/changes';

/** In a change's body: what was read, by setting. Left out: the change is made on what is there. */
export const WAS = {
  type: 'object',
  maxProperties: 100,
  additionalProperties: true,
  description:
    'The settings as you read them (null: not set). When one is another by now, nothing is saved: 409 `changed_since`, with those settings as they are in `now`',
} as const;

export type Was = Record<string, unknown>;

export class ChangedSince extends Error {
  readonly statusCode = 409;
  constructor(
    what: string,
    /** What was changed, as it is now (null: not set). */
    readonly now: Record<string, unknown>,
  ) {
    super(`${what} was changed by someone else after you opened it, so nothing was saved`);
    this.name = 'ChangedSince';
  }
}

/** Off, or nothing in it: the settings leave it out when it is not set. */
const orUnset = (v: unknown) =>
  v === false || (v && typeof v === 'object' && !Object.keys(v).length) ? null : v;

/**
 * Refuses a change made on settings that are not these any more. `bare`: a setting without what is
 * only shown with it (a worker's name beside its id): that may change with no save of these.
 */
export function refuseChanged(
  what: string,
  was: Was | undefined,
  current: object | undefined,
  bare: (field: string, value: unknown) => unknown = (_field, value) => value,
) {
  if (!was) return;
  const is = (current ?? {}) as Record<string, unknown>;
  const moved = Object.keys(was).filter(
    (k) => !sameSetting(orUnset(bare(k, was[k])), orUnset(bare(k, is[k]))),
  );
  if (moved.length)
    throw new ChangedSince(what, Object.fromEntries(moved.map((k) => [k, is[k] ?? null])));
}

/** The row was saved by someone else between its reading and this write: read it again. */
export class Moved extends Error {
  readonly statusCode = 409;
  constructor() {
    super('Someone else is changing it at this moment: try again');
    this.name = 'Moved';
  }
}

/** Makes a change that reads, checks and writes, again from its reading when it was overtaken. */
export async function onNewest<T>(change: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++)
    try {
      return await change();
    } catch (e) {
      if (!(e instanceof Moved) || tries >= 8) throw e;
    }
}

/** Now, and later than `before` even within one millisecond: a row's time names one save. */
export const laterThan = (before: string | null | undefined): string =>
  new Date(Math.max(Date.now(), before ? Date.parse(before) + 1 : 0)).toISOString();
