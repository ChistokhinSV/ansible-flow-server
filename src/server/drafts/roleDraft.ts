// AFS-404: a role edited as a flow. Opening `roles/<name>` makes a draft whose text is the role read
// as a flow by the designer (roleAsFlow); the draft keeps how each step maps to its task. Save
// patches the role's own files as they were at the draft's commit (flowToRole), then, where the
// branch changed a file since, merges the two changes line by line; a clash refuses the save.

import { parseFlow } from '@ansible-flow/core/flow/document';
import { createIdFactory } from '@ansible-flow/core/flow/ids';
import { flowText } from '@ansible-flow/core/flow/text';
import { roleFiles } from '@ansible-flow/core/import/expandRole';
import {
  flowToRole,
  type RoleFile,
  type RoleMap,
  roleAsFlow,
} from '@ansible-flow/core/role/roleFlow';
import { isMap, isScalar, parseAllDocuments, visit } from 'yaml';
import { wrappedFlowText } from '../firstCheck/wrap';
import type { Git } from '../projects/git';
import { isDamaged, notUtf8, textOf } from '../projects/utf8';
import { repositoryIO } from './startFrom';

/** A role folder of the repository: `roles/<name>`, at the top or in a folder. */
export const ROLE_DIR = /^(?:[^/]+\/)*roles\/[A-Za-z0-9_.-]+$/;

/** What a role draft keeps besides its text (flow_draft.role_json). */
export interface RoleDraft {
  /** The role folder, a repository path. */
  dir: string;
  map: RoleMap;
  /** The flow as first read: what "changes nothing" is measured against. */
  base: string;
}

export class RoleRefusal extends Error {}

export function roleName(dir: string): string {
  return dir.slice(dir.lastIndexOf('/') + 1);
}

/** The role's files as text; `lossy`: the paths of those that are not UTF-8 (AFS-503). */
export async function readRoleFiles(git: Git, project: string, commit: string, dir: string) {
  const io = repositoryIO(git, project, commit);
  return { files: await roleFiles(io, dir), lossy: io.lossy };
}

/** The role at `commit`, as a flow: its text, what the draft keeps, and the reader's notes. */
export async function openRoleDraft(
  git: Git,
  project: string,
  commit: string,
  dir: string,
): Promise<{ text: string; role: RoleDraft; notes: string[] }> {
  if (!ROLE_DIR.test(dir)) throw new RoleRefusal('Not a role folder (roles/<name>)');
  const { files, lossy } = await readRoleFiles(git, project, commit, dir);
  const read = roleAsFlow(roleName(dir), files, createIdFactory());
  if ('error' in read) throw new RoleRefusal(read.error);
  const text = flowText(read.doc);
  // Said at once, not first at Save: what the draft changes in the other files can be saved.
  const notes = lossy.size ? [`${notUtf8(lossy)}.`, ...read.notes] : read.notes;
  return { text, role: { dir, map: read.map, base: text }, notes };
}

/**
 * AFS-513: the role of a draft an earlier version began, read again as Ansible reads it, with the
 * step IDs the draft has. Undefined when it cannot be made the same flow.
 */
export async function rereadRole(
  git: Git,
  project: string,
  commit: string,
  role: RoleDraft,
): Promise<RoleDraft | undefined> {
  const { files } = await readRoleFiles(git, project, commit, role.dir);
  // The reader makes IDs in their sorted order, so the same role takes the same ones again.
  const ids = [...new Set(role.base.match(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g) ?? [])].sort();
  const fresh = createIdFactory();
  let at = 0;
  const read = roleAsFlow(roleName(role.dir), files, () => ids[at++] ?? fresh());
  if ('error' in read || at !== ids.length) return undefined;
  const steps = (text: string) =>
    JSON.stringify(
      [...text.matchAll(/^\s*(?:- )?(?:id|key|title|ref): .*$/gm)].map((m) => m[0].trim()),
    );
  const base = flowText(read.doc);
  return steps(base) === steps(role.base) ? { dir: role.dir, map: read.map, base } : undefined;
}

/**
 * The faults of a YAML text, and how many there are of each: a key given twice, a task with two
 * loops, a line that does not fit. Each is named by what is written there (AFS-597): a fault the
 * file had before must not hide another of its kind, and a line number moves.
 */
function yamlFaults(text: string): Map<string, number> {
  const faults = new Map<string, number>();
  const add = (...what: string[]) => {
    const fault = JSON.stringify(what);
    faults.set(fault, (faults.get(fault) ?? 0) + 1);
  };
  const written = (node: unknown) => {
    const range = (node as { range?: [number, number, number] } | null)?.range;
    return range ? text.slice(range[0], range[1]).trim() : '';
  };
  for (const doc of parseAllDocuments(text, { uniqueKeys: false })) {
    for (const e of doc.errors) add(e.code, (text.slice(e.pos[0]).split('\n')[0] ?? '').trim());
    visit(doc, {
      Map(_, map) {
        if (!isMap(map)) return;
        const values = new Map<string, string[]>();
        for (const pair of map.items) {
          const key = isScalar(pair.key) ? String(pair.key.value) : written(pair.key);
          values.set(key, [...(values.get(key) ?? []), written(pair.value)]);
        }
        for (const [key, all] of values) if (all.length > 1) add('twice', key, ...all.sort());
        // Ansible takes one loop for a task, and refuses the file for a second.
        const loops = [...values].filter(([key]) => key === 'loop' || key.startsWith('with_'));
        if (loops.length > 1) add('loops', ...loops.map(([key, all]) => `${key}: ${all}`).sort());
      },
    });
  }
  return faults;
}

/**
 * AFS-585: lines that merge can still make a file neither side wrote: `when` added by each at
 * another place of the same task is there twice, and Ansible takes the last without an error. A
 * fault one of the sides has already is not the merge's.
 */
function mergeBroke(merged: string, ours: string, theirs: string): boolean {
  const [a, b] = [yamlFaults(ours), yamlFaults(theirs)];
  return [...yamlFaults(merged)].some(
    ([code, n]) => n > Math.max(a.get(code) ?? 0, b.get(code) ?? 0),
  );
}

/** The names Ansible reads one file of a role under: it takes the first there is. */
const SAME_FILE = ['.yml', '.yaml', '.json', ''];

/**
 * AFS-597: a file the draft would add, while the branch has got the same one under another ending
 * (`defaults/main.yaml` beside `defaults/main.yml`): of the two Ansible reads only one.
 */
async function twinOf(
  git: Git,
  project: string,
  head: string,
  path: string,
): Promise<string | undefined> {
  const stem = path.replace(/\.(ya?ml|json)$/, '');
  for (const ending of SAME_FILE) {
    const twin = `${stem}${ending}`;
    if (twin !== path && (await git.read(project, head, twin))) return twin;
  }
  return undefined;
}

/**
 * The files Save writes for a role draft, onto `head`: each file the draft changes, patched as it
 * was at `base` and merged with the branch's change to it since. Nothing to write: an empty list.
 */
export async function roleWrites(
  git: Git,
  project: string,
  base: string,
  head: string,
  role: RoleDraft,
  text: string,
): Promise<{ path: string; text: string }[]> {
  const doc = parseFlow(text).doc;
  if (!doc) throw new RoleRefusal('The draft cannot be read');
  const { files: was, lossy } = await readRoleFiles(git, project, base, role.dir);
  const saved = flowToRole(doc, role.map, was);
  if (saved.refused.length)
    throw new RoleRefusal(`Role ${roleName(role.dir)} is not saved: ${saved.refused.join('; ')}`);
  const out: { path: string; text: string }[] = [];
  for (const f of saved.files as RoleFile[]) {
    const path = `${role.dir}/${f.path}`;
    const before = was.find((w) => w.path === f.path)?.text;
    let now = before;
    if (head !== base) {
      const bytes = await git.read(project, head, path);
      now = bytes && textOf(bytes, path, lossy);
    }
    if (lossy.has(path)) throw new RoleRefusal(notUtf8([path]));
    // A step copied here from a file that is not UTF-8 brings its lost characters.
    if (isDamaged(f.text, lossy)) throw new RoleRefusal(notUtf8(lossy));
    if (now === undefined && before === undefined && head !== base) {
      const twin = await twinOf(git, project, head, path);
      if (twin)
        throw new RoleRefusal(
          `${twin} was added on the branch since the draft began, and the draft would add ${path} beside it: Ansible reads only one of the two. Discard the draft and open the role again`,
        );
    }
    if (now === before) {
      out.push({ path, text: f.text });
      continue;
    }
    if (now === undefined)
      throw new RoleRefusal(
        `${path} was removed on the branch since the draft began: put it back there and save again, or discard the draft`,
      );
    const merged = await git.mergeText(before ?? '', f.text, now);
    if (merged === undefined || mergeBroke(merged, f.text, now))
      throw new RoleRefusal(
        `${path} was changed on the branch in the same places as the draft: discard the draft and open the role again`,
      );
    out.push({ path, text: merged });
  }
  return out;
}

/**
 * AFS-404: the flow a check run of a role draft runs: one step that runs the role, written beside
 * the role's roles/ folder (where Ansible finds it), in the check's commit only.
 */
export async function roleCheckFlow(dir: string): Promise<{ path: string; text: string }> {
  const name = roleName(dir);
  const parent = dir.slice(0, dir.length - `roles/${name}`.length);
  const key = `check-role-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`.replace(/-+$/, '');
  return {
    path: `${parent}${key}.flow.yaml`,
    text: await wrappedFlowText({ role: name }, `Check role ${name}`, key),
  };
}
