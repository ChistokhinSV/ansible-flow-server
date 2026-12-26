// AFS-493: who besides its launcher decided what a run does. A schedule and a signed link launch as
// one person while others may change them, or the operation they run: who changed what runs next
// does not decide its approvals either, or they could choose the devices and approve them
// themselves. The last person to change each setting is kept (table setting_change), and a run
// keeps those behind it as it is launched: what is changed later is not in it.
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import type { RunChanger } from './types';

type Db = Kysely<Schema>;
type Person = { id: string; login: string };

/** What a run keeps of how it was launched, besides its launcher (run.shaped_by_json). */
export interface LaunchedThrough {
  changedBy?: RunChanger[];
  /** The signed link's name: who holds it chose the values, and the server cannot know who. */
  signedLink?: string;
}

/** The names of the settings that differ; start values one by one, as `inputs.<name>`. */
export function changedSettings(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string[] {
  const said = (v: unknown) => JSON.stringify(v ?? null);
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (k) => said(before[k]) !== said(after[k]),
  );
}

/** Start values as settings of their own. */
export function inputSettings(json: string | null | undefined): Record<string, unknown> {
  const values = JSON.parse(json || '{}') as Record<string, unknown>;
  return Object.fromEntries(Object.entries(values).map(([k, v]) => [`inputs.${k}`, v]));
}

/** Notes who changed these settings of a schedule or an operation, in place of who did before. */
export async function noteChanges(
  db: Db,
  of: { kind: 'schedule' | 'operation'; id: string },
  settings: string[],
  by: Person,
  at = new Date().toISOString(),
): Promise<void> {
  for (const setting of settings)
    await db
      .insertInto('setting_change')
      .values({ kind: of.kind, object_id: of.id, setting, user_id: by.id, login: by.login, at })
      .onConflict((c) =>
        c
          .columns(['kind', 'object_id', 'setting'])
          .doUpdateSet({ user_id: by.id, login: by.login, at }),
      )
      .execute();
}

/** Forgets the changes of what is deleted. */
export async function forgetChanges(
  db: Db,
  kind: 'schedule' | 'operation',
  ids: string[],
): Promise<void> {
  if (ids.length)
    await db
      .deleteFrom('setting_change')
      .where('kind', '=', kind)
      .where('object_id', 'in', ids)
      .execute();
}

/**
 * Who changed what is about to run, each once: of the schedule, and of the operation since the
 * schedule or the signed link was made (`since`). Whoever made it took the operation as it was
 * then; what others changed afterwards they did not see.
 */
export async function changersOf(
  db: Db,
  launch: { schedule?: string; operation: string; since: string },
  launcher: string,
): Promise<RunChanger[]> {
  const rows = await db
    .selectFrom('setting_change')
    .select(['kind', 'user_id', 'login'])
    .where((eb) =>
      eb.or([
        ...(launch.schedule
          ? [eb.and([eb('kind', '=', 'schedule'), eb('object_id', '=', launch.schedule)])]
          : []),
        eb.and([
          eb('kind', '=', 'operation'),
          eb('object_id', '=', launch.operation),
          eb('at', '>', launch.since),
        ]),
      ]),
    )
    // The schedule's first: it is the nearer reason.
    .orderBy('kind', 'desc')
    .orderBy('login')
    .execute();
  const out = new Map<string, RunChanger>();
  for (const r of rows)
    if (r.user_id !== launcher && !out.has(r.user_id))
      out.set(r.user_id, {
        id: r.user_id,
        login: r.login,
        what: r.kind === 'schedule' ? 'schedule' : 'operation',
      });
  return [...out.values()];
}

/** What a run again keeps of the run it repeats: the people, not the signed link. */
export function changersJson(json: string | null): string | null {
  const { changedBy } = json ? (JSON.parse(json) as LaunchedThrough) : {};
  return changedBy?.length ? JSON.stringify({ changedBy }) : null;
}

/** What a run was launched through; undefined when it was a person's own launch. */
export async function throughOf(db: Db, run: string): Promise<LaunchedThrough | undefined> {
  const row = await db
    .selectFrom('run')
    .select('shaped_by_json')
    .where('id', '=', run)
    .executeTakeFirst();
  return row?.shaped_by_json ? (JSON.parse(row.shaped_by_json) as LaunchedThrough) : undefined;
}
