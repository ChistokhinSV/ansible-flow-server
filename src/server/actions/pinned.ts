// R6T7-1, R6T7-2: a published operation that is pinned to a commit runs that commit for everyone
// who may not change its flow, whichever way they start it. R7S-2, R7S-3: and who may run what
// again (`againRule`).
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import type { LaunchConfig } from '../launch/configs';
import type { RunPlan } from '../launch/plan';
import type { Action } from './types';

/** The commit a publication holds its runners to; none while it is off or follows its branch. */
export const pinOf = (
  action: Pick<Action, 'enabled' | 'commit'> | undefined,
): string | undefined => (action?.enabled ? action.commit : undefined);

/** The operation as this person launches it: at the published commit for who may not change it. */
export function forLauncher(
  config: LaunchConfig,
  action: Action | undefined,
  mayChange: boolean,
): LaunchConfig {
  const pin = pinOf(action);
  if (!pin || mayChange) return config;
  const { gitRef: _branch, ...rest } = config;
  return { ...rest, commit: pin };
}

/** What a run's kept plan says of the publication's commit then; undefined: nothing was kept. */
export const publicationIn = (json: string | null | undefined): RunPlan['publication'] => {
  try {
    return json ? (JSON.parse(json) as RunPlan).publication : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Whether the operation's publication ran this commit once: a run of its form at it, or a run
 * kept as one of its pinned commit. The runs are the record: no other is kept of older pins.
 */
export async function ranPublished(
  db: Kysely<Schema>,
  operation: string,
  commit: string,
): Promise<boolean> {
  const rows = await db
    .selectFrom('run')
    .select(['action_title', 'relaunch_of_json', 'plan_json'])
    .where('config_id', '=', operation)
    .where('commit_id', '=', commit)
    .where('dev_bundle', 'is', null)
    .where((eb) =>
      eb.or([
        eb('action_title', 'is not', null),
        eb('plan_json', 'like', '%"publication":"pinned"%'),
      ]),
    )
    .orderBy('created_at', 'desc')
    .limit(200)
    .execute();
  return rows.some(
    (r) =>
      // A run again keeps the title, and may have taken the branch's newest commit instead.
      (r.action_title !== null && r.relaunch_of_json === null) ||
      publicationIn(r.plan_json) === 'pinned',
  );
}

/** Who asks: may change the flow, operates it, or was only given the published form. */
export type Asker = 'changes' | 'operates' | 'form';

/**
 * What a run's commit is to its operation today.
 * `now`: what a launch by someone who may not change the flow runs. `branch`: an older commit of
 * the branch the operation follows. `once`: beside a pin or by a schedule, a commit that ran with
 * leave but cannot be launched now. `other`: none of these.
 */
export type Standing = 'now' | 'branch' | 'once' | 'other';

export interface AgainAsked {
  /** The mode the run had, and the one asked for. */
  was: 'check' | 'real';
  mode: 'check' | 'real';
  /** The mode the published form runs in; absent: not published. */
  form?: 'check' | 'real';
  /** Only hosts that did not go well in that run. */
  onlyFailed: boolean;
  /** Another commit: what a launch would take now. */
  newest?: boolean;
  /** Step by step or under the debugger, when the run was not asked so. */
  step?: boolean;
}

/**
 * R7S-2, R7S-3: the one rule of running a run again: never more than this person could start now.
 * The guide has it as a table (runs.md, "Who may run what again"). `held`: its values and devices
 * must be what they could launch now, too; else it is the run's own values on hosts it had.
 */
export function againRule(
  who: Asker,
  standing: Standing,
  asked: AgainAsked,
): { ok: true; held: boolean } | { ok: false; why: string } {
  const no = (why: string) => ({ ok: false as const, why });
  const words = (mode: 'check' | 'real') => (mode === 'real' ? 'for real' : 'as a check');
  if (who === 'changes') return { ok: true, held: false };
  if (who === 'form') {
    if (asked.newest || asked.step || asked.mode !== asked.was)
      return no('another mode, commit or step by step is for operators of the flow');
    if (asked.mode !== asked.form)
      return no(
        `its form runs ${words(asked.form ?? 'check')} now, and that run ran ${words(asked.was)}`,
      );
  }
  if (asked.newest) return { ok: true, held: true };
  if (standing === 'other') return no('its commit is not one you could run');
  // A check of what they may run for real gives nothing more.
  if (
    asked.mode !== asked.was &&
    (standing === 'once' || (standing === 'branch' && asked.mode === 'real'))
  )
    return no(
      `it ran ${words(asked.was)}, and a launch now runs another commit: its commit runs again only ${words(asked.was)}`,
    );
  if (standing === 'once') {
    if (asked.step)
      return no('a launch now runs another commit: its commit runs again only as it ran');
    if (!asked.onlyFailed)
      return no(
        'a launch now runs another commit: of this run, only the hosts that did not go well run again',
      );
  }
  return { ok: true, held: who === 'form' || !asked.onlyFailed || asked.mode !== asked.was };
}

/** What a run's commit is to its operation now (see `Standing`). */
export async function standingOf(
  db: Kysely<Schema>,
  of: {
    run: {
      ref?: string;
      commit: string;
      mode: string;
      schedule?: string;
      relaunchOf?: { id: string };
    };
    config: LaunchConfig;
    /** The branch the operation follows: its own, or the project's. */
    branch: string;
    /** The branch's newest commit. */
    tip: string | undefined;
    action: Action | undefined;
    plan: string | null | undefined;
  },
): Promise<Standing> {
  const { run, config, branch } = of;
  const pin = pinOf(of.action);
  const named = config.commit
    ? !run.ref && run.commit.startsWith(config.commit.toLowerCase())
    : run.ref === branch;
  if (pin) {
    if (run.commit === pin) return 'now';
    // Before it was published, nothing was kept of a publication's commit.
    if (named && publicationIn(of.plan) !== 'other') return 'once';
    if (await ranPublished(db, config.id, run.commit)) return 'once';
  } else {
    if (config.commit ? named : run.commit === of.tip) return 'now';
    if (named) return 'branch';
    // Its publication was pinned then, and follows its branch now.
    if (of.action?.enabled && publicationIn(of.plan) === 'pinned') return 'once';
  }
  return (await madeBySchedule(db, run)) ? 'once' : 'other';
}

/** A schedule made this run, or the run it repeats at the same commit in the same mode. */
async function madeBySchedule(
  db: Kysely<Schema>,
  run: { commit: string; mode: string; schedule?: string; relaunchOf?: { id: string } },
): Promise<boolean> {
  if (run.schedule) return true;
  let parent = run.relaunchOf?.id;
  for (let i = 0; parent && i < 50; i++) {
    const row = await db
      .selectFrom('run')
      .select(['commit_id', 'mode', 'schedule_id', 'relaunch_of_json'])
      .where('id', '=', parent)
      .executeTakeFirst();
    if (!row || row.commit_id !== run.commit || row.mode !== run.mode) return false;
    if (row.schedule_id) return true;
    parent = row.relaunch_of_json
      ? (JSON.parse(row.relaunch_of_json) as { id: string }).id
      : undefined;
  }
  return false;
}
