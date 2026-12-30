// AFS-572: what a program (a schedule, a signed link) was to launch and did not. Every try is in the
// audit log; this reads from it whether the newest one launched and, when not, since when it is
// refused for the same reason. The notification and the inbox item are one per reason, not one per
// try, and both end when it launches again.
import { createHash } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';

type Db = Kysely<Schema>;

/** What was to launch: a schedule at its time, or a signed link's caller. */
export interface Launcher {
  kind: 'schedule' | 'link';
  /** The schedule's, or the link's, id. */
  id: string;
  /** The operation it runs. */
  config: string;
}

export interface Standing {
  why: string;
  /** The first try refused for this reason since the last launch, and how many there were. */
  since: string;
  last: string;
  times: number;
  /** The same for as long as it is refused for this reason; another one after a launch. */
  cause: string;
}

/** Looked at no further back: a schedule fires at most once a minute. */
const TRIES = 300;
/** The audit log keeps so much of a refusal's words. */
const WORDS = 300;

/** A time passed over as its schedule asks (skip after downtime, skip while a run goes). */
export const askedToSkip = (result: string, why: string): boolean =>
  result === 'skipped' && !why.startsWith('Missed: due ');

/** A refusal's words without what differs from try to try: commits, times, how long, run numbers. */
const sameWords = (why: string): string =>
  why
    .slice(0, WORDS)
    .replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z| UTC)?/g, 'TIME')
    .replace(/\b(?=[a-f]*\d)[0-9a-f]{7,40}\b/g, 'COMMIT')
    .replace(/\b\d+(\.\d+)? ?(ms|s|min|h|d|seconds?|minutes?|hours?|days?)\b/g, 'AWHILE')
    .replace(/(#|\brun )\d+/gi, '$1N');

export const causeOf = (why: string, lastLaunch = ''): string =>
  createHash('sha256')
    .update(`${sameWords(why)}\n${lastLaunch}`)
    .digest('hex')
    .slice(0, 16);

/** Undefined: its newest try launched, or it was never tried. */
export async function standingOf(db: Db, of: Launcher): Promise<Standing | undefined> {
  let query = db
    .selectFrom('audit_entry')
    .select(['id', 'at', 'result', 'detail_json'])
    .where('object_type', '=', of.kind === 'schedule' ? 'schedule' : 'published-operation')
    .where('object_id', '=', of.kind === 'schedule' ? of.id : of.config)
    .where('action', '=', of.kind === 'schedule' ? 'schedule.fire' : 'published-operation.run');
  if (of.kind === 'link') query = query.where('token_id', '=', of.id);
  const rows = await query.orderBy('at', 'desc').limit(TRIES).execute();
  const tries: { at: string; why: string }[] = [];
  let launched = '';
  for (const r of rows) {
    const detail = JSON.parse(r.detail_json ?? '{}') as Record<string, unknown>;
    if (r.result === 'ok') {
      launched = r.id;
      break;
    }
    const why = String(detail.why ?? detail.reason ?? detail.error ?? 'It was refused');
    if (of.kind === 'schedule' && askedToSkip(String(detail.outcome), why)) continue;
    tries.push({ at: r.at, why });
  }
  const last = tries[0];
  if (!last) return undefined;
  const same = tries.filter((t) => sameWords(t.why) === sameWords(last.why));
  return {
    why: last.why,
    since: (same.at(-1) ?? last).at,
    last: last.at,
    times: same.length,
    cause: causeOf(last.why, launched),
  };
}
