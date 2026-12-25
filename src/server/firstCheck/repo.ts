// What a page offers when it makes a flow of something (AFS-217's first check, AFS-46's AWX
// import): the repository's playbooks and inventories, the workspace's run credentials and
// environments, a free flow key and file, and one commit of new files on a branch.
import { createIdFactory } from '@ansible-flow/core/flow/ids';
import { newFlowText } from '@ansible-flow/core/flow/template';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import { fromPlaybook, refuseDamaged, repositoryIO } from '../drafts/startFrom';
import { rootInventories } from '../inventory/found';
import { type FilesDeps, saveFiles } from '../projects/files';
import type { Git } from '../projects/git';
import type { Project } from '../projects/store';

/** Credentials a machine is signed in to with (a check run's hosts). */
export const MACHINE_KINDS = ['ssh_key', 'login'] as const;

/**
 * The repository's inventories: what ansible.cfg names (`cfg`), and the files and folders that
 * look like one (inventory.ini, hosts.yml, an inventory/ folder, files under inventories/), at
 * most 50. Variables folders (group_vars, host_vars) are not inventories.
 */
export async function repoInventories(
  git: Git,
  projectId: string,
  commit: string,
  used: readonly string[] = [],
): Promise<{ paths: string[]; cfg?: string }> {
  const files = await git.files(projectId, commit);
  const found = new Set<string>();
  // AFS-308: what the project's operations run with (that this commit has), and root
  // INI or YAML files that read as an inventory, also when they are not named like one.
  for (const raw of used) {
    const path = raw.replace(/^\.\//, '');
    if (files.includes(path)) found.add(path);
    else if (files.some((f) => f.startsWith(`${path.replace(/\/+$/, '')}/`)))
      found.add(path.endsWith('/') ? path : `${path}/`);
  }
  for (const path of await rootInventories(files, async (p) =>
    (await git.read(projectId, commit, p))?.toString('utf8'),
  ))
    found.add(path);
  for (const path of files) {
    if (/(^|\/)(group_vars|host_vars)\//.test(path)) continue;
    if (/^(inventory|hosts)(\.(ini|ya?ml))?$/.test(path)) found.add(path);
    else if (path.startsWith('inventory/')) found.add('inventory/');
    else if (
      /^inventories\/.+\.(ini|ya?ml)$/.test(path) ||
      /^inventories\/[^/]+\/hosts$/.test(path)
    )
      found.add(path);
  }
  let cfg: string | undefined;
  if (files.includes('ansible.cfg')) {
    const text = (
      await git.read(projectId, commit, 'ansible.cfg').catch(() => undefined)
    )?.toString('utf8');
    cfg = text ? cfgInventory(text) : undefined;
  }
  return { paths: [...found].sort().slice(0, 50), ...(cfg ? { cfg } : {}) };
}

/** The inventory `[defaults]` of an ansible.cfg names, if any. */
export function cfgInventory(text: string): string | undefined {
  let section = '';
  for (const raw of text.split('\n')) {
    const line = raw.replace(/[#;].*$/, '').trim();
    const head = /^\[(.+)\]$/.exec(line);
    if (head) {
      section = (head[1] ?? '').trim();
      continue;
    }
    const kv = /^(inventory|hostfile)\s*[=:]\s*(.+)$/.exec(line);
    if (section === 'defaults' && kv) return kv[2]?.trim().split(',')[0]?.trim() || undefined;
  }
  return undefined;
}

/** A flow key from a name: lower-case words joined by dashes, at most 60 characters. */
export function flowKey(name: string): string {
  const words = name
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const cut = words.length > 60 ? words.slice(0, 60).replace(/-[^-]*$/, '') : words;
  return cut || 'flow';
}

/**
 * The key and file of a new flow: `flows/<key>/<key>.flow.yaml`, `-2`, `-3` when the key or its
 * file is taken (by the repository's files, or by keys given out in the same change).
 */
export function freeFlow(
  name: string,
  files: ReadonlySet<string>,
  keys: ReadonlySet<string> = new Set(),
): { key: string; file: string; taken?: string } {
  const base = flowKey(name);
  const usedKey = (k: string) =>
    keys.has(k) ||
    [...files].some((f) => f === `flows/${k}/${k}.flow.yaml` || f === `flows/${k}.flow.yaml`);
  for (let n = 1; ; n++) {
    const key = n === 1 ? base : `${base}-${n}`;
    if (!usedKey(key) && !files.has(`flows/${key}/`))
      return { key, file: `flows/${key}/${key}.flow.yaml`, ...(n > 1 ? { taken: base } : {}) };
  }
}

/** "site.yml" → "Site"; "playbooks/edge-baseline.yaml" → "Edge baseline". */
export function nameOfPlaybook(path: string): string {
  const stem = (path.split('/').pop() ?? path)
    .replace(/\.ya?ml$/i, '')
    .replace(/[-_.]+/g, ' ')
    .trim();
  return stem ? stem[0]?.toUpperCase() + stem.slice(1) : 'Flow';
}

/** A playbook of the repository as a new flow's text, by the start-from code of AFS-126. */
export async function flowOfPlaybook(
  git: Git,
  projectId: string,
  commit: string,
  playbook: string,
  name: string,
  key: string,
  file: string,
): Promise<{ text: string; notes: string[]; steps: number }> {
  const newId = createIdFactory();
  const current = newFlowText(name, key, newId);
  const io = repositoryIO(git, projectId, commit);
  const made = await fromPlaybook(io, playbook, current, file, newId);
  refuseDamaged(made.text, io);
  return made;
}

/** One commit with new files on `branch`, by the person, as the Files tab's Save makes it. */
export function commitNew(
  deps: FilesDeps,
  project: Project,
  branch: string,
  files: { path: string; text: string }[],
  message: string,
  by: { id: string; login: string; name: string },
): Promise<{ branch: string; commit: string; files: string[] }> {
  return saveFiles(
    deps,
    project,
    { branch, message, changes: files.map((f) => ({ op: 'write', path: f.path, text: f.text })) },
    by,
    { archiveMaxBytes: 0 },
  );
}

/** The workspace's credentials of these kinds, by name. */
export async function credentialsOf(
  db: Kysely<Schema>,
  workspace: string,
  kinds?: readonly string[],
): Promise<{ id: string; name: string; kind: string }[]> {
  let q = db
    .selectFrom('credential')
    .select(['id', 'name', 'kind'])
    .where('workspace_id', '=', workspace);
  if (kinds) q = q.where('kind', 'in', [...kinds]);
  return q.orderBy('name').execute();
}

/** The workspace's environments, by name. */
export async function environmentsOf(
  db: Kysely<Schema>,
  workspace: string,
): Promise<{ id: string; name: string; image?: string }[]> {
  const rows = await db
    .selectFrom('environment')
    .select(['id', 'name', 'image'])
    .where('workspace_id', '=', workspace)
    .orderBy('name')
    .execute();
  return rows.map((r) => ({ id: r.id, name: r.name, ...(r.image ? { image: r.image } : {}) }));
}
