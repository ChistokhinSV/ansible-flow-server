// AFS-620: the operations a person may launch from their own Launch page (not published, so they
// have no form), in every workspace at once: what the Operations page lists beside the published
// ones. The rule is `mayRun`'s, the one a published operation has, with no grant in it: grants are
// given on published operations only. So who only has grants is told nothing of these.

import type { Kysely } from 'kysely';
import type { Access } from '../access/grants';
import type { Schema } from '../db/schema';
import type { Git } from '../projects/git';
import { runWords } from './progress';
import { mayRun } from './store';
import type { ActionMode, LaunchableOperation } from './types';

const NO_GRANTS: ReadonlySet<string> = new Set();
/** How many repositories are listed at a time. */
const AT_ONCE = 8;

export async function unpublishedOperations(
  deps: { db: Kysely<Schema>; git: Pick<Git, 'files'> },
  who: {
    user: string;
    access: Access /** A token made for one workspace: its id. */;
    only?: string;
  },
): Promise<LaunchableOperation[]> {
  const { db } = deps;
  const rows = (
    await db
      .selectFrom('launch_config')
      .innerJoin('project', 'project.id', 'launch_config.project_id')
      .innerJoin('workspace', 'workspace.id', 'project.workspace_id')
      .select([
        'launch_config.id',
        'launch_config.name',
        'launch_config.description',
        'launch_config.mode',
        'launch_config.flow_file',
        'launch_config.git_ref',
        'launch_config.commit_id',
        'launch_config.inventory',
        'project.id as project_id',
        'project.key as project_key',
        'project.name as project_name',
        'project.commit_id as project_commit',
        'workspace.id as workspace_id',
        'workspace.key as workspace_key',
        'workspace.name as workspace_name',
      ])
      .where('launch_config.form_title', 'is', null)
      .orderBy('launch_config.name')
      .execute()
  ).filter(
    (r) =>
      (!who.only || who.only === r.workspace_id) &&
      mayRun(
        who.access,
        { config: r.id, workspace: r.workspace_id, project: r.project_id, file: r.flow_file },
        NO_GRANTS,
      ),
  );
  if (!rows.length) return [];

  // This person's newest run of each, one query for all. A scenario check is no run (number < 0).
  const mine = await db
    .selectFrom('run')
    .innerJoin(
      (eb) =>
        eb
          .selectFrom('run as r')
          .select((s) => ['r.config_id', s.fn.max('r.number').as('newest')])
          .where('r.requested_by', '=', who.user)
          .where('r.config_id', 'is not', null)
          .where('r.number', '>', 0)
          .groupBy('r.config_id')
          .as('last'),
      (j) =>
        j.onRef('last.config_id', '=', 'run.config_id').onRef('last.newest', '=', 'run.number'),
    )
    .select([
      'run.id',
      'run.config_id',
      'run.number',
      'run.state',
      'run.created_at',
      'run.ended_at',
    ])
    .execute();
  const last = new Map(mine.map((r) => [r.config_id, r]));

  // AFS-147: one whose flow is no longer on the project's branch cannot be launched: it says so,
  // as the project's own list does. A repository is listed once, whatever it holds.
  const branches = [
    ...new Map(
      rows
        .filter((r) => !r.commit_id && !r.git_ref && r.project_commit)
        .map((r) => [r.project_id, r.project_commit as string]),
    ),
  ];
  const files = new Map<string, Set<string>>();
  for (let i = 0; i < branches.length; i += AT_ONCE)
    await Promise.all(
      branches.slice(i, i + AT_ONCE).map(async ([project, commit]) => {
        const all = await deps.git.files(project, commit).catch(() => undefined);
        if (all) files.set(project, new Set(all));
      }),
    );

  return rows.map((r) => {
    const run = last.get(r.id);
    const there = r.commit_id || r.git_ref ? undefined : files.get(r.project_id);
    return {
      id: r.id,
      published: false,
      title: r.name,
      summary: r.description ?? '',
      mode: r.mode as ActionMode,
      workspace: { key: r.workspace_key, name: r.workspace_name },
      project: { key: r.project_key, name: r.project_name },
      ...(r.inventory ? { inventory: r.inventory } : {}),
      ...(run
        ? {
            lastRun: {
              id: run.id,
              number: run.number,
              state: run.state,
              createdAt: run.created_at,
              ...(run.ended_at ? { endedAt: run.ended_at } : {}),
              words: runWords({ state: run.state as Parameters<typeof runWords>[0]['state'] }),
            },
          }
        : {}),
      ...(there && !there.has(r.flow_file)
        ? { flowGone: `There is no flow ${r.flow_file} on the project's branch` }
        : {}),
    };
  });
}
