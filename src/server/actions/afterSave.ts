// What a save to a branch leaves behind: the published operations that go on with an older commit
// of what it changed (R3T6-14, R6T7-6), and the values kept for inputs its flows no longer have
// (R6T7-4). Told by the save, as nothing says it later until a run is made.
import { posix } from 'node:path';
import { defaultInventory } from '@ansible-flow/core/inventory/origins';
import { launchFields } from '@ansible-flow/core/run/launch';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import { checkFlow } from '../flows';
import { cfgText } from '../inventory/repoFs';
import { fixedParts } from '../launch/jinja';
import { type UnusedValue, unusedValues } from '../launch/unused';
import type { Git, TreeEntry } from '../projects/git';

export interface AfterSave {
  stillOn?: { name: string; commit: string }[];
  unusedValues?: KeptUnused[];
}

/** A value kept for an input the flow has not: whose it is, and of which operation. */
export interface KeptUnused extends UnusedValue {
  operation: string;
  operationName: string;
  /** The schedule that gives it; else the operation itself, or its form. */
  schedule?: string;
  form?: true;
}

const MAX_TEXT = 256 * 1024;
const MAX_TEXTS = 24 * 1024 * 1024;
const FLOW = /\.flow\.ya?ml$/i;

/** The texts of these files, read in one go; links and big files are left out. */
async function textsOf(git: Git, project: string, entries: readonly TreeEntry[]) {
  let room = MAX_TEXTS;
  const read = entries.filter((e) => {
    if (e.mode === '120000' || e.size > MAX_TEXT || e.size > room) return false;
    room -= e.size;
    return true;
  });
  const bytes = await git.blobs(project, [...new Set(read.map((e) => e.object))]);
  return new Map(
    read.flatMap((e) => {
      const got = bytes.get(e.object);
      return got ? [[e.path, got.toString('utf8')] as [string, string]] : [];
    }),
  );
}

const under = (path: string, dir: string) => dir === '' || path.startsWith(`${dir}/`);
const dirOf = (path: string) => (path.includes('/') ? posix.dirname(path) : '');
const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A text, and what the names it puts together as it runs (`"templates/{{ site }}.j2"`) may be. */
interface Said {
  text: string;
  made: RegExp[];
}

const said = (text: string): Said => ({
  text,
  made: text.split('\n').flatMap((line) => {
    if (!line.includes('{{')) return [];
    const value = line
      .replace(/^[\s-]*[\w.]+\s*[:=]\s*/, '')
      .trim()
      .replace(/^["']|["']$/g, '');
    const parts = fixedParts(value);
    const fixed = parts.map((p) => p ?? '').join('');
    // Nothing of it is fixed but a sign or two: it could be any text at all.
    if (!/\w{2}/.test(fixed) || /\s/.test(fixed)) return [];
    const pattern = parts.map((p) => (p === undefined ? '[^/]*' : literal(p))).join('');
    return [new RegExp(`(^|/)${pattern}$`)];
  }),
});

/** Whether a text names this file, wherever it says the file stands. */
function namesFile({ text, made }: Said, path: string): boolean {
  const base = posix.basename(path);
  return (
    (text.includes(base) && new RegExp(`(^|[^\\w.-])${literal(base)}($|[^\\w-])`).test(text)) ||
    made.some((m) => m.test(path))
  );
}

/** Whether a text names this role: `role: ntp`, a step's `ref: ntp`, `- ntp`, `[base, ntp]`. */
function namesRole({ text, made }: Said, role: string): boolean {
  if (made.some((m) => m.test(role))) return true;
  if (!text.includes(role)) return false;
  const name = `["']?${literal(role)}["']?`;
  return new RegExp(
    `(\\b(ref|role|name|src)\\s*[:=]\\s*|^\\s*-\\s*|\\broles:\\s*\\[(.*,)?\\s*)${name}\\s*($|[,}\\]#])`,
    'm',
  ).test(text);
}

/** Read by every run of the repository, whatever its flow names. */
const FOR_ALL =
  /^(ansible\.cfg|(collections\/)?requirements\.ya?ml$|collections\/|library\/|module_utils\/|\w+_plugins\/)/;
/** Never read by a run. */
const FOR_NONE = /(^|\/)\.git|^\.|\.scenarios\.ya?ml$|(^|\/)(readme|changelog|license)[^/]*$/i;

/** Which of `files` a run of this flow with this inventory reads, by what the texts name. */
export function readsAny(
  files: readonly string[],
  of: { flow: string; inventory: readonly string[] },
  texts: ReadonlyMap<string, string>,
): boolean {
  const flowDir = dirOf(of.flow);
  const varDirs = new Set([
    flowDir,
    '',
    ...of.inventory.map((i) => dirOf(i)),
    ...of.inventory.map((i) => i.replace(/\/+$/, '')),
  ]);
  // The flow and what it reaches: a role it names, then what that role's tasks name.
  const reached = new Set<string>([of.flow]);
  const queue = [of.flow];
  const waiting = new Set([...texts.keys()].filter((p) => !FLOW.test(p) && p !== of.flow));
  const roleOf = (path: string) => {
    const m = /^(.*?\/)?roles\/([^/]+)\//.exec(path);
    // Roles stand at the repository's top or beside the flow.
    return m && ((m[1] ?? '') === '' || (m[1] ?? '').replace(/\/$/, '') === flowDir)
      ? m[2]
      : undefined;
  };
  const roles = new Set<string>();
  const all = new Set([...waiting].flatMap((p) => roleOf(p) ?? []));
  const read: Said[] = [];
  for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
    const text = texts.get(at);
    if (text === undefined) continue;
    const words = said(text);
    read.push(words);
    for (const role of all) if (!roles.has(role) && namesRole(words, role)) roles.add(role);
    for (const path of waiting) {
      const role = roleOf(path);
      if (role ? !roles.has(role) : path.startsWith('roles/') || !namesFile(words, path)) continue;
      waiting.delete(path);
      reached.add(path);
      queue.push(path);
    }
  }
  return files.some((file) => {
    if (reached.has(file)) return true;
    if (FOR_NONE.test(file) || FLOW.test(file)) return false;
    if (FOR_ALL.test(file)) return true;
    if (of.inventory.some((i) => file === i || under(file, i.replace(/\/+$/, '')))) return true;
    const vars = /^(.*?\/)?(group_vars|host_vars)\//.exec(file);
    if (vars) return varDirs.has((vars[1] ?? '').replace(/\/$/, ''));
    const role = roleOf(file);
    if (role) return roles.has(role);
    return read.some((words) => namesFile(words, file));
  });
}

const inputsOf = (json: string): Record<string, unknown> => {
  try {
    return (JSON.parse(json) as Record<string, unknown>) ?? {};
  } catch {
    return {};
  }
};

/** The values operations, their schedules and their forms keep that these flows have no input for. */
export async function keptUnused(
  db: Kysely<Schema>,
  operations: readonly {
    id: string;
    name: string;
    inputs_json: string;
    form_asked_json: string | null;
  }[],
  /** The flow's text where the operation runs it; undefined: not known, nothing is said. */
  textOf: (operation: string) => string | undefined,
): Promise<KeptUnused[]> {
  if (!operations.length) return [];
  const ids = operations.map((o) => o.id);
  const stored = await db
    .selectFrom('launch_config_input')
    .select(['config_id', 'name'])
    .where('config_id', 'in', ids)
    .execute();
  const schedules = await db
    .selectFrom('schedule')
    .select(['config_id', 'name', 'inputs_json'])
    .where('config_id', 'in', ids)
    // One of a commit of its own has that commit's inputs.
    .where('commit_id', 'is', null)
    .orderBy('name')
    .execute();
  const fields = new Map<string, ReturnType<typeof launchFields> | undefined>();
  const fieldsOf = (text: string) => {
    if (!fields.has(text)) {
      const { doc } = checkFlow('a.flow.yaml', text);
      fields.set(text, doc && launchFields(doc, {}, true));
    }
    return fields.get(text);
  };
  return operations.flatMap((o): KeptUnused[] => {
    const text = textOf(o.id);
    const has = text === undefined ? undefined : fieldsOf(text);
    if (!has) return [];
    const of = { operation: o.id, operationName: o.name };
    const known = new Set(has.map((f) => f.name));
    return [
      ...unusedValues(
        has,
        inputsOf(o.inputs_json),
        stored.filter((s) => s.config_id === o.id).map((s) => s.name),
      ).map((u) => ({ ...of, ...u })),
      ...schedules
        .filter((s) => s.config_id === o.id)
        .flatMap((s) =>
          Object.keys(inputsOf(s.inputs_json))
            .filter((name) => !known.has(name))
            .map((name) => ({ ...of, name, why: 'gone' as const, schedule: s.name })),
        ),
      ...startsGone(o.form_asked_json ? JSON.parse(o.form_asked_json) : [], known).map((name) => ({
        ...of,
        name,
        why: 'gone' as const,
        form: true as const,
      })),
    ];
  });
}

/** The asked inputs with a start value of the form's own that the flow does not have. */
export const startsGone = (
  asked: readonly { name: string; start?: string }[],
  known: ReadonlySet<string>,
): string[] => asked.filter((a) => a.start?.trim() && !known.has(a.name)).map((a) => a.name);

/** What the save of these files, now on the branch at `commit`, leaves behind. */
export async function afterSave(
  db: Kysely<Schema>,
  git: Git,
  project: { id: string; gitRef: string },
  saved: { branch: string; commit: string; files: readonly string[] },
): Promise<AfterSave> {
  if (!saved.files.length) return {};
  const all = (
    await db
      .selectFrom('launch_config')
      .select([
        'id',
        'name',
        'flow_file',
        'git_ref',
        'commit_id',
        'inventory',
        'inventory_id',
        'inputs_json',
        'form_title',
        'form_enabled',
        'form_commit',
        'form_asked_json',
      ])
      .where('project_id', '=', project.id)
      .orderBy('name')
      .execute()
  ).filter((r) => (r.git_ref ?? project.gitRef) === saved.branch);
  const pinned = all.flatMap((r) => {
    const commit = r.form_title !== null && r.form_enabled ? (r.form_commit ?? r.commit_id) : null;
    return commit && commit !== saved.commit ? [{ ...r, commit }] : [];
  });
  const follows = all.filter((r) => !r.commit_id && saved.files.includes(r.flow_file));
  if (!pinned.length && !follows.length) return {};

  const tree = await git.tree(project.id, saved.commit);
  const now = new Map(tree.map((e) => [e.path, e]));
  const flows = new Set([...pinned, ...follows].map((r) => r.flow_file));
  // What a flow may reach by name: tasks, playbooks, templates; never a file per device.
  const texts = await textsOf(
    git,
    project.id,
    tree.filter(
      (e) =>
        flows.has(e.path) ||
        e.path === 'ansible.cfg' ||
        (pinned.length > 0 &&
          !FLOW.test(e.path) &&
          !/(^|\/)(group_vars|host_vars)\//.test(e.path) &&
          !FOR_NONE.test(e.path) &&
          /\.(ya?ml|j2|jinja2?)$/i.test(e.path)),
    ),
  );
  const ownCfg = defaultInventory(cfgText(texts.get('ansible.cfg') ?? ''));

  const trees = new Map<string, Map<string, string> | undefined>();
  const stillOn: { name: string; commit: string }[] = [];
  for (const r of pinned) {
    if (!trees.has(r.commit))
      trees.set(
        r.commit,
        await git.tree(project.id, r.commit).then(
          (t) => new Map(t.map((e) => [e.path, e.object])),
          () => undefined,
        ),
      );
    const then = trees.get(r.commit);
    // A file that is again what the published commit has changes nothing for it.
    const changed = then
      ? saved.files.filter((f) => then.get(f) !== now.get(f)?.object)
      : saved.files;
    const inventory = r.inventory_id ? [] : r.inventory ? [r.inventory] : ownCfg;
    if (changed.length && readsAny(changed, { flow: r.flow_file, inventory }, texts))
      stillOn.push({ name: r.name, commit: r.commit });
  }
  const unused = await keptUnused(db, follows, (id) =>
    texts.get(follows.find((r) => r.id === id)?.flow_file ?? ''),
  );
  return {
    ...(stillOn.length ? { stillOn } : {}),
    ...(unused.length ? { unusedValues: unused } : {}),
  };
}

/** R6T7-4: every value kept for an input its flow no longer has, for the Upgrade report. */
export async function everyUnused(
  db: Kysely<Schema>,
  git: Git,
  head: (project: string, branch: string) => Promise<string | undefined>,
): Promise<(KeptUnused & { workspaceKey: string; projectKey: string })[]> {
  const rows = await db
    .selectFrom('launch_config')
    .innerJoin('project', 'project.id', 'launch_config.project_id')
    .innerJoin('workspace', 'workspace.id', 'project.workspace_id')
    .select([
      'launch_config.id as id',
      'launch_config.name as name',
      'launch_config.flow_file as flow_file',
      'launch_config.git_ref as git_ref',
      'launch_config.commit_id as commit_id',
      'launch_config.inputs_json as inputs_json',
      'launch_config.form_asked_json as form_asked_json',
      'project.id as project',
      'project.key as projectKey',
      'project.git_ref as project_ref',
      'workspace.key as workspaceKey',
    ])
    .orderBy('launch_config.name')
    .execute();
  // A repository is read once a commit, however many operations it has.
  const at = new Map<string, { project: string; commit: string; rows: typeof rows }>();
  for (const r of rows) {
    const commit = r.commit_id ?? (await head(r.project, r.git_ref ?? r.project_ref));
    if (!commit) continue;
    const key = `${r.project} ${commit}`;
    const group = at.get(key) ?? { project: r.project, commit, rows: [] };
    group.rows.push(r);
    at.set(key, group);
  }
  const out: (KeptUnused & { workspaceKey: string; projectKey: string })[] = [];
  for (const { project, commit, rows: here } of at.values()) {
    const files = new Map(here.map((r) => [r.id, r.flow_file]));
    const wanted = new Set(files.values());
    const texts = await git
      .tree(project, commit)
      .then((tree) =>
        textsOf(
          git,
          project,
          tree.filter((e) => wanted.has(e.path)),
        ),
      )
      .catch(() => undefined);
    // A repository that cannot be read says nothing of its flows.
    if (!texts) continue;
    const { workspaceKey, projectKey } = here[0] as (typeof here)[number];
    for (const u of await keptUnused(db, here, (id) => texts.get(files.get(id) ?? '')))
      out.push({ ...u, workspaceKey, projectKey });
  }
  return out;
}
