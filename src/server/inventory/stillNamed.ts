// AFS-569: what still uses the name of a group or host that a change of an inventory takes away: the
// limits and start values of operations, their forms and scopes, and their schedules. Said, not
// refused: names and what uses them are changed one after the other, in either order.
import type { Kysely } from 'kysely';
import { scopeOfText } from '../actions/types';
import type { Schema } from '../db/schema';
import { flowAt } from '../launch/configs';
import { hostNames, patternWords } from '../launch/hostNames';
import type { Git } from '../projects/git';
import type { Project } from '../projects/store';
import type { Gone } from './goneNames';
import type { NamedBy, StillNamed } from './stillNamedTypes';

const MOST = 50;

const values = (json: string | null): Record<string, unknown> => {
  try {
    const v: unknown = JSON.parse(json ?? '{}');
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};
/** The names in a host list's value: each item, and the words of one written as a pattern. */
const namesIn = (value: unknown): string[] =>
  (Array.isArray(value) ? value.map(String) : hostNames(String(value ?? ''))).flatMap((n) => [
    n,
    ...patternWords(n).map((w) => w.replace(/^[!&]/, '')),
  ]);

const under = (a: string, b: string) => a === b || a.startsWith(`${b}/`);
const clean = (p: string) => p.replace(/^\.\//, '').replace(/\/+$/, '');

export type Place =
  /** A file or folder of the project's branch; `named`: ansible.cfg names it. */
  | { project: Project; path: string; named: boolean }
  /** An inventory the workspace keeps. */
  | { inventory: string };

export async function stillNamed(
  deps: { db: Kysely<Schema>; git: Git },
  place: Place,
  gone: readonly Gone[],
): Promise<StillNamed[]> {
  if (!gone.length) return [];
  const { db, git } = deps;
  const rows = (
    await db
      .selectFrom('launch_config')
      .innerJoin('project', 'project.id', 'launch_config.project_id')
      .innerJoin('workspace', 'workspace.id', 'project.workspace_id')
      .selectAll('launch_config')
      .select([
        'project.key as project_key',
        'project.git_ref as project_ref',
        'project.commit_id as project_commit',
        'workspace.key as workspace_key',
      ])
      .where((e) =>
        'inventory' in place
          ? e('launch_config.inventory_id', '=', place.inventory)
          : e.and([
              e('launch_config.project_id', '=', place.project.id),
              e('launch_config.inventory_id', 'is', null),
            ]),
      )
      .orderBy('launch_config.name')
      .execute()
  ).filter((r) => {
    if ('inventory' in place) return true;
    // Another branch has its own copy of the file.
    if (r.git_ref && r.git_ref !== place.project.gitRef) return false;
    if (!r.inventory) return place.named;
    const at = clean(r.inventory);
    return under(at, clean(place.path)) || under(clean(place.path), at);
  });
  if (!rows.length) return [];
  const schedules = await db
    .selectFrom('schedule')
    .select(['id', 'name', 'config_id', 'inputs_json', 'commit_id'])
    .where(
      'config_id',
      'in',
      rows.map((r) => r.id),
    )
    .orderBy('name')
    .execute();

  // Which inputs are host lists, and what each starts with, is in the flow.
  const flows = new Map<string, Promise<Map<string, unknown>>>();
  const hostLists = (r: (typeof rows)[number], commit: string | null) => {
    const at = commit ?? r.commit_id;
    const key = `${r.project_id} ${at ?? r.git_ref ?? ''} ${r.flow_file}`;
    let found = flows.get(key);
    if (!found) {
      found = (async () => {
        const c =
          at ??
          (r.git_ref && r.git_ref !== r.project_ref
            ? await git.resolve(r.project_id, r.git_ref)
            : r.project_commit);
        const read = c ? await flowAt(git, r.project_id, c, r.flow_file) : undefined;
        const inputs = Object.entries((read && 'doc' in read && read.doc?.flow.inputs) || {});
        return new Map(
          inputs.filter(([, f]) => f?.type === 'host_list').map(([name, f]) => [name, f?.default]),
        );
      })().catch(() => new Map<string, unknown>());
      flows.set(key, found);
    }
    return found;
  };

  const out = gone.map((g) => ({ ...g, by: [] as NamedBy[] }));
  const say = (names: string[], { pinned, ...by }: NamedBy) => {
    // A pinned commit has its own copy of the project's file, and none of the workspace's.
    const old = pinned && !('inventory' in place) ? { pinned } : {};
    for (const g of out)
      if (names.includes(g.name) && g.by.length < MOST) g.by.push({ ...by, ...old });
  };
  for (const r of rows) {
    const lists = await hostLists(r, null);
    const at = { id: r.id, name: r.name, project: r.project_key, workspace: r.workspace_key };
    const pinned = !!r.commit_id;
    const op = (where: string) => ({ operation: at, where, ...(pinned ? { pinned } : {}) });
    // AFS-569: its published form runs an older commit with these too: changed now, they would name
    // what that commit's inventory does not have.
    const kept = (where: string) => ({
      ...op(where),
      ...(r.form_title && r.form_enabled && r.form_commit ? { pinned: true } : {}),
    });
    if (r.run_limit) say(namesIn(r.run_limit), kept('its limit'));
    const own = values(r.inputs_json);
    for (const [name, start] of lists)
      if (name in own) say(namesIn(own[name]), kept(`its start value of ${name}`));
      else say(namesIn(start), op(`the start value of ${name} in its flow`));
    if (r.form_title) {
      const form = (where: string) => ({
        ...op(where),
        form: true,
        ...(r.form_commit ? { pinned: true } : {}),
      });
      const asked = JSON.parse(r.form_asked_json ?? '[]') as {
        name: string;
        label: string;
        choices?: string[];
        group?: string;
        start?: string;
      }[];
      for (const a of asked) {
        if (a.group) say([a.group], form(`its form offers the hosts of it for ${a.label}`));
        if (!lists.has(a.name)) continue;
        if (a.choices) say(a.choices, form(`a choice of ${a.label} in its form`));
        if (a.start) say(namesIn(a.start), form(`what ${a.label} starts with in its form`));
      }
    }
    const scope = scopeOfText(r.form_scope);
    if (scope) say(scope.allow, kept('the devices its runs may touch'));
    for (const s of schedules.filter((x) => x.config_id === r.id)) {
      const mine = s.commit_id ? await hostLists(r, s.commit_id) : lists;
      for (const [name, value] of Object.entries(values(s.inputs_json)))
        if (mine.has(name))
          say(namesIn(value), {
            ...op(`its value of ${name}`),
            schedule: { id: s.id, name: s.name },
            ...(s.commit_id ? { pinned: true } : {}),
          });
    }
  }
  return out.filter((g) => g.by.length);
}
