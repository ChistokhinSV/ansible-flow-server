// AFD-351: the repository's own roles at a commit, as the designer asks for them (`roles`): each
// role under roles/ with its task files and the entry points of meta/argument_specs.yml. Binding
// then lists a role's options and their required ones, and About opens; before, the server
// answered no roles, and the designer said "No argument_specs" and "Reading…" for ever.
// Read from git, never from a checkout; a commit never changes, so the answer is kept per commit.
import type { CatalogOption } from '@ansible-flow/core/catalog/types';
import type { RoleInfo } from '@ansible-flow/core/protocol';
import { parse } from 'yaml';
import type { Git, TreeEntry } from './git';
import { treeReader } from './treeReader';
import { VARS_MAX_FILE_BYTES } from './vars';

/** Answers kept, the least recently asked for going first. */
export const ROLES_KEPT = 32;

const SPEC_FILES = ['meta/argument_specs.yml', 'meta/argument_specs.yaml'];
const YAML = /\.ya?ml$/;

type Raw = Record<string, unknown>;
const isMap = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);
/** A description as Ansible allows it: a string or a list of lines. */
const words = (v: unknown): string =>
  Array.isArray(v) ? v.map(String).join('\n') : typeof v === 'string' ? v : '';

function option(raw: unknown): CatalogOption {
  const o = isMap(raw) ? raw : {};
  const out: CatalogOption = {
    type: typeof o.type === 'string' ? o.type : 'str',
    description: words(o.description),
  };
  if (o.required === true) out.required = true;
  if (o.default !== undefined) out.default = o.default;
  if (Array.isArray(o.choices)) out.choices = o.choices;
  if (typeof o.elements === 'string') out.elements = o.elements;
  if (Array.isArray(o.aliases)) out.aliases = o.aliases.map(String);
  if (o.no_log === true) out.no_log = true;
  if (isMap(o.options)) out.suboptions = options(o.options);
  return out;
}

function options(raw: unknown): Record<string, CatalogOption> {
  const out: Record<string, CatalogOption> = {};
  if (isMap(raw)) for (const [name, o] of Object.entries(raw)) out[name] = option(o);
  return out;
}

/** The entry points of an argument_specs file; none when it does not parse. */
export function entryPoints(text: string): RoleInfo['entry_points'] {
  let doc: unknown;
  try {
    // A warning would quote the file into the server's log.
    doc = parse(text, { logLevel: 'error' });
  } catch {
    return {};
  }
  const specs = isMap(doc) ? doc.argument_specs : undefined;
  const out: RoleInfo['entry_points'] = {};
  if (isMap(specs))
    for (const [name, spec] of Object.entries(specs)) {
      const s = isMap(spec) ? spec : {};
      out[name] = {
        short_description: words(s.short_description),
        description: words(s.description),
        options: options(s.options),
      };
    }
  return out;
}

/** A collection kept in the repository, as Ansible finds one beside a playbook (AFS-393). */
const REPO_COLLECTION =
  /^collections\/ansible_collections\/([a-z_][a-z0-9_]*)\/([a-z_][a-z0-9_]*)\/$/i;

/** One role folder: its task files and the entry points of its argument_specs; none if neither. */
async function roleAt(
  name: string,
  path: string,
  files: readonly TreeEntry[],
  read: (path: string) => Promise<string | undefined>,
): Promise<RoleInfo | undefined> {
  const tasks = files
    .map((f) => f.path.slice(path.length + 1))
    .filter((f) => f.startsWith('tasks/') && !f.slice(6).includes('/') && YAML.test(f))
    .map((f) => f.slice(6).replace(YAML, ''))
    .sort();
  const spec = files.find(
    (f) =>
      SPEC_FILES.includes(f.path.slice(path.length + 1)) &&
      f.mode !== '120000' &&
      f.size <= VARS_MAX_FILE_BYTES,
  );
  const text = spec ? await read(spec.path) : undefined;
  const entry_points = text ? entryPoints(text) : {};
  if (tasks.length === 0 && Object.keys(entry_points).length === 0) return undefined;
  return { name, path, entry_points, tasks };
}

/** The version of a collection kept in the repository: MANIFEST.json, else galaxy.yml. */
async function collectionVersion(
  dir: string,
  tree: readonly TreeEntry[],
  read: (path: string) => Promise<string | undefined>,
): Promise<string | undefined> {
  const small = (p: string) => tree.some((e) => e.path === p && e.size <= VARS_MAX_FILE_BYTES);
  try {
    if (small(`${dir}MANIFEST.json`)) {
      const v = JSON.parse((await read(`${dir}MANIFEST.json`)) ?? '{}')?.collection_info?.version;
      if (v) return String(v);
    }
    if (small(`${dir}galaxy.yml`)) {
      const doc: unknown = parse((await read(`${dir}galaxy.yml`)) ?? '', {
        logLevel: 'error',
      });
      if (isMap(doc) && doc.version != null) return String(doc.version);
    }
  } catch {
    // A file that does not parse gives no version; the roles are listed all the same.
  }
  return undefined;
}

/**
 * The roles of a repository tree: roles/<name>/ with a tasks/ folder or argument_specs; with
 * `flowDir`, also the roles/ beside the flow (AFS-151 counts them as there too); and (AFS-393) the
 * roles of collections kept in the repository, by full name. A name found twice keeps the first:
 * the top roles/, then the flow's, as the missing-role check looks.
 */
export async function rolesOf(
  tree: readonly TreeEntry[],
  read: (path: string) => Promise<string | undefined>,
  flowDir = '',
): Promise<RoleInfo[]> {
  const places = ['roles/', ...(flowDir ? [`${flowDir}/roles/`] : [])];
  // By folder first: the tree is sorted by path, so a flow's roles/ can come before the top one.
  const byFolder = new Map<string, TreeEntry[]>();
  const kept = new Map<string, { path: string; files: TreeEntry[]; collection: string }>();
  for (const e of tree) {
    const top = places.find((p) => e.path.startsWith(p));
    if (top) {
      const name = /^([^/]+)\/./.exec(e.path.slice(top.length))?.[1];
      if (!name) continue;
      const path = `${top}${name}`;
      const list = byFolder.get(path) ?? [];
      list.push(e);
      byFolder.set(path, list);
      continue;
    }
    const c = /^(collections\/ansible_collections\/[^/]+\/[^/]+\/)roles\/([^/]+)\/.+$/.exec(e.path);
    const coll = c?.[1] ? REPO_COLLECTION.exec(c[1]) : null;
    if (!c || !coll) continue;
    const collection = `${coll[1]}.${coll[2]}`;
    const name = `${collection}.${c[2]}`;
    const entry = kept.get(name) ?? { path: `${c[1]}roles/${c[2]}`, files: [], collection };
    entry.files.push(e);
    kept.set(name, entry);
  }
  const plain = new Map<string, RoleInfo>();
  for (const top of places)
    for (const [path, files] of byFolder) {
      const name = path.slice(top.length);
      if (!path.startsWith(top) || name.includes('/') || plain.has(name)) continue;
      const role = await roleAt(name, path, files, read);
      if (role) plain.set(name, role);
    }
  const out: RoleInfo[] = [...plain.values()].sort((a, b) => a.name.localeCompare(b.name));
  const versions = new Map<string, Promise<string | undefined>>();
  for (const [name, { path, files, collection }] of [...kept].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const role = await roleAt(name, path, files, read);
    if (!role) continue;
    const dir = path.slice(0, path.lastIndexOf('roles/'));
    let version = versions.get(dir);
    if (!version) {
      version = collectionVersion(dir, tree, read);
      versions.set(dir, version);
    }
    const v = await version;
    out.push({ ...role, collection, ...(v ? { version: v } : {}) });
  }
  return out;
}

/** A project's roles at a commit, read once per commit. */
export class RepoRoles {
  private readonly kept = new Map<string, Promise<RoleInfo[]>>();

  constructor(private readonly git: Git) {}

  roles(project: string, commit: string, flowDir = ''): Promise<RoleInfo[]> {
    const key = `${project}@${commit}:${flowDir}`;
    const had = this.kept.get(key);
    if (had) {
      this.kept.delete(key);
      this.kept.set(key, had);
      return had;
    }
    const built = (async () => {
      const tree = await this.git.tree(project, commit);
      const read = treeReader(this.git, project, commit, tree);
      return rolesOf(
        tree,
        async (p) => (await read(p).catch(() => undefined))?.toString('utf8'),
        flowDir,
      );
    })();
    this.kept.set(key, built);
    // A failure is not kept: the next ask tries again.
    built.catch(() => this.kept.delete(key));
    while (this.kept.size > ROLES_KEPT) this.kept.delete(this.kept.keys().next().value as string);
    return built;
  }
}
