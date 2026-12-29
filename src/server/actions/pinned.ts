// R6T7-1, R6T7-2: a published operation that is pinned to a commit runs that commit for everyone
// who may not change its flow, whichever way they start it, and what such a run may run again.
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
const publicationIn = (json: string | null | undefined): RunPlan['publication'] => {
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

/**
 * Whether who may run the operation, but not change its flow, may run this run's commit again:
 * the commit the operation or its publication names, or one a pinned publication ran before. One
 * they could not have run then stays with who may change the flow.
 */
export async function mayRepeat(
  db: Kysely<Schema>,
  of: {
    run: { ref?: string; commit: string; schedule?: string };
    config: LaunchConfig;
    /** The branch the operation follows: its own, or the project's. */
    branch: string;
    action: Action | undefined;
    plan: string | null | undefined;
  },
): Promise<{ own: boolean; published: boolean }> {
  const { run, config, branch } = of;
  const pin = pinOf(of.action);
  if (run.commit === pin) return { own: true, published: true };
  const named = config.commit
    ? !run.ref && run.commit.startsWith(config.commit.toLowerCase())
    : run.ref === branch;
  // A schedule follows the branch beside a pin: its failed hosts are the night shift's to repeat.
  if (named && (!pin || run.schedule || publicationIn(of.plan) !== 'other'))
    return { own: true, published: false };
  const published = !!pin && (await ranPublished(db, config.id, run.commit));
  return { own: published, published };
}
