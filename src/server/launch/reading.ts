// What the check of a device scope reads of a commit, where a file that was not read is never taken
// as one that is not there: too large, a link out of it, not text or not YAML, it may hold anything, and an
// address among it. `unread` names it, and the scope is refused.
//
// The variables are read here once more, whole: the designer's index (projects/vars.ts) is made for
// people to look at. It cuts long values, keeps none of a secret, and takes 200 files at most.
import { isUtf8 } from 'node:buffer';
import posix from 'node:path/posix';
import { isVaultFile } from '@ansible-flow/core/inventory/edit';
import { type InventoryFs, readInventory } from '@ansible-flow/core/inventory/files';
import { ignoredInFolder, iniHostWords } from '@ansible-flow/core/inventory/origins';
import { parseDocument } from 'yaml';
import type { InventoryNames } from '../actions/store';
import { INVENTORY_FILE } from '../inventories/store';
import { hostWord, iniHost } from '../inventory/hostName';
import { type Git, MAX_FILE_BYTES, type TreeEntry } from '../projects/git';
import { type Followed, followLinks, LINK } from '../projects/links';
import { gitFs, VARS_MAX_FILE_BYTES } from '../projects/vars';

/** A file of the commit that is there and was not read, and why, in words. */
export interface Unread {
  unread: string;
}

type Defs = NonNullable<InventoryNames['defs']>;

/** What an inventory gives its hosts, for the check of the addresses. */
export interface InventoryReading {
  /** Every variable's definitions, with their whole texts. Never sent to anyone. */
  defs: Defs;
  /** What was not read, each in words that name the file. */
  unread: string[];
  /** Of each group that is in others, those others. */
  parents?: Record<string, string[]>;
}

const YAML_NAME = /\.(ya?ml|json)$/;

type Files = Pick<Followed, 'why'> & { at: ReadonlyMap<string, TreeEntry> };

/** Why a file of the commit is not read; undefined: it is, or nothing is there. */
function whyNot(path: string, { at, why }: Files, most: number) {
  for (let p = path; p && p !== '.'; p = posix.dirname(p))
    if (at.get(p)?.mode === LINK) return `${p} is a link that ${why.get(p) ?? 'cannot be read'}`;
  const size = at.get(path)?.size ?? 0;
  return size > most ? `${path} is too large to be read (over ${most / 1024} KB)` : undefined;
}

/**
 * Reads the files of a commit, those behind its links too; one that is there and cannot be read is
 * said to be so.
 */
export function commitReader(
  { tree, git, why }: Followed,
  project: string,
  commit: string,
  { most = MAX_FILE_BYTES } = {},
): (path: string) => Promise<string | Unread | undefined> {
  const at = new Map(tree.map((e) => [e.path, e]));
  return async (given) => {
    const path = posix.normalize(given);
    const not = whyNot(path, { at, why }, most);
    if (not) return { unread: not };
    if (!at.has(path)) return undefined;
    const bytes = await git.read(project, commit, path).catch(() => undefined);
    if (!bytes) return { unread: `${path} could not be read` };
    return isUtf8(bytes) ? bytes.toString('utf8') : { unread: `${path} is not UTF-8 text` };
  };
}

const template = (v: unknown) => {
  const text = typeof v === 'string' ? v : (JSON.stringify(v) ?? '');
  return /\{\{|\{%/.test(text) ? { template: text } : { value: text };
};
/**
 * A value of an INI or TOML inventory, and as it is with its escapes read: Ansible reads a quoted
 * one as Python does, and a quote may be written with one.
 */
const readings = (text: string) =>
  text.includes('\\')
    ? [
        text,
        text.replace(
          /\\(?:x([\da-f]{2})|u([\da-f]{4})|U([\da-f]{8})|([0-7]{1,3})|(.))/gis,
          (_, x?: string, u?: string, long?: string, octal?: string, c?: string) => {
            const code = x ?? u ?? long;
            if (code || octal) {
              const n = Number.parseInt(code ?? octal ?? '', code ? 16 : 8);
              return n <= 0x10ffff ? String.fromCodePoint(n) : '';
            }
            return c === 'n' || c === 't' || c === 'r' ? ' ' : (c ?? '');
          },
        ),
      ]
    : [text];
const isMap = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/** A YAML file's mapping, as Ansible takes it (of a key written twice, the last); null: nothing in it. */
function mapping(text: string): Record<string, unknown> | null | undefined {
  try {
    const doc = parseDocument(text, { uniqueKeys: false, merge: true, logLevel: 'silent' });
    const data: unknown = doc.errors.length ? undefined : doc.toJS();
    return isMap(data) || data === null ? data : undefined;
  } catch {
    return undefined;
  }
}

type Scope = Defs[string][number]['scope'];
type From = { inventory: string } | { own: string };
type Names = Pick<InventoryNames, 'hosts' | 'groups' | 'dynamic'> | undefined;

/** The readings of the last commits asked for: a commit never changes. */
const kept = new WeakMap<Git, Map<string, Promise<InventoryReading>>>();
const KEPT = 8;

/** `readNow`, kept per commit and inventory; a workspace inventory's is read each time. */
export function readInventoryVars(
  git: Git,
  project: string,
  commit: string,
  tree: TreeEntry[],
  from: From,
  names: Names,
  /** The folders of the playbooks the flow wraps: Ansible reads the variables beside each too. */
  playbooks: readonly string[] = [],
): Promise<InventoryReading> {
  const beside = [...new Set(playbooks.map((d) => (d === '.' ? '' : d)))].sort();
  if ('own' in from) return readNow(git, project, commit, tree, from, names, beside);
  const mine = kept.get(git) ?? new Map<string, Promise<InventoryReading>>();
  kept.set(git, mine);
  const key = JSON.stringify([project, commit, from.inventory, beside]);
  const had = mine.get(key);
  const reading = had ?? readNow(git, project, commit, tree, from, names, beside);
  mine.delete(key);
  mine.set(key, reading);
  if (mine.size > KEPT) mine.delete(mine.keys().next().value as string);
  // What could not be read just now may be read the next time.
  const drop = () => mine.get(key) === reading && mine.delete(key);
  reading.then((r) => r.unread.some((w) => w.endsWith('could not be read')) && drop(), drop);
  return reading;
}

/**
 * The variables of the inventory a run uses: its sources' own, and the group_vars and host_vars
 * beside each, beside the playbooks and at the repository's root, as Ansible picks their files. `own`: a workspace
 * inventory, which no folder of the repository is beside; the root's variables still apply.
 */
async function readNow(
  git: Git,
  project: string,
  commit: string,
  listed: TreeEntry[],
  from: From,
  names: Names,
  beside: readonly string[],
): Promise<InventoryReading> {
  const followed = await followLinks(git, project, listed);
  const { tree } = followed;
  const unread = new Set<string>();
  const defs: Record<string, Defs[string][number][]> = Object.create(null);
  const add = (name: string, value: unknown, scope: Scope) => {
    defs[name] = [...(defs[name] ?? []), { scope, ...template(value) }];
  };
  const links: Files = { at: new Map(tree.map((e) => [e.path, e])), why: followed.why };
  const whole = commitReader(followed, project, commit, { most: VARS_MAX_FILE_BYTES });
  const own = 'own' in from ? from.own : undefined;
  const files = gitFs(followed.git, project, commit, tree);
  const fs: InventoryFs = {
    ...files,
    async read(path) {
      if (own !== undefined && path === INVENTORY_FILE) return own;
      const text = await whole(path);
      if (typeof text === 'object') unread.add(text.unread);
      return typeof text === 'string' ? text : undefined;
    },
    kind: async (path) =>
      own !== undefined && path === INVENTORY_FILE ? 'file' : files.kind(path),
    // The variables' folders are read below, by Ansible's rules.
    list: async (path) => (/(^|\/)(host|group)_vars(\/|$)/.test(path) ? [] : files.list(path)),
  };
  const inv = await readInventory(fs, 'own' in from ? INVENTORY_FILE : from.inventory);
  const parents: Record<string, string[]> = Object.create(null);
  const within = (inner: string, outer: string) => {
    parents[inner] = [...(parents[inner] ?? []), outer];
  };
  const group = (given: unknown, name: string) => {
    if (!isMap(given)) return;
    if (isMap(given.vars))
      for (const [k, v] of Object.entries(given.vars)) add(k, v, { kind: 'group', group: name });
    if (isMap(given.hosts))
      for (const [host, vars] of Object.entries(given.hosts))
        for (const [k, v] of Object.entries(isMap(vars) ? vars : {}))
          add(k, v, { kind: 'host', host: hostWord(host).name });
    if (isMap(given.children))
      for (const [inner, g] of Object.entries(given.children)) {
        within(inner, name);
        group(g, inner);
      }
  };
  for (const s of inv.sources) {
    const text = s.kind === 'outside' || s.kind === 'missing' ? undefined : await fs.read(s.path);
    if (s.kind === 'outside') unread.add(`the inventory ${s.path} is outside the repository`);
    if (s.kind === 'missing') await fs.read(s.path);
    if (text === undefined) continue;
    if (isVaultFile(text)) unread.add(`${s.path} is encrypted`);
    else if (s.kind === 'yaml') {
      const data = mapping(text);
      if (data === undefined) unread.add(`${s.path} is not YAML that can be read`);
      for (const [name, g] of Object.entries(data ?? {})) group(g, name);
    } else if (s.kind === 'ini') iniVars(text, add, within);
    else if (s.kind === 'toml')
      for (const m of text.matchAll(/([\w-]+)["']?\s*=\s*(?=(.*))/g))
        for (const v of readings(m[2] ?? '')) add(m[1] ?? '', v, { kind: 'group' });
    else if (/^\s*use_extra_vars\s*:\s*["']?(true|yes|on|1)\b/im.test(text))
      unread.add(`${s.path} builds its hosts from the inputs of the run (use_extra_vars)`);
  }
  const cfg = await fs.read('ansible.cfg');
  if (
    inv.sources.some((s) => s.kind === 'plugin') &&
    /^\s*use_extra_vars\s*[=:]\s*(true|yes|on|1)\b/im.test(cfg ?? '')
  )
    unread.add('ansible.cfg has inventories built from the inputs of the run (use_extra_vars)');

  // A folder is its files; one that holds more than the designer reads may name more hosts.
  const read = new Set(inv.sources.map((s) => s.path));
  const bases = new Set<string>();
  for (const raw of own !== undefined ? [] : inv.named) {
    const path = raw.replace(/^\.\//, '').replace(/\/+$/, '');
    const dir = (await files.kind(path)) === 'dir';
    bases.add(dir ? path : path.includes('/') ? posix.dirname(path) : '');
    const missed =
      dir &&
      tree.find(
        (e) => e.path.startsWith(`${path}/`) && !ignoredInFolder(e.path) && !read.has(e.path),
      );
    if (missed) unread.add(`${path} has more files than are read (${missed.path})`);
  }
  bases.add('');
  for (const dir of beside) bases.add(dir);
  // Beside the playbook alone, unless the repository says so: a role and a task file have them then.
  if (/^\s*playbook_vars_root\s*[=:]\s*(?!top\b)\w/im.test(cfg ?? ''))
    for (const e of tree) {
      const at = /^(?:(.*)\/)?(?:group|host)_vars(?:\/|$)/.exec(e.path);
      if (at) bases.add(at[1] ?? '');
    }

  const known = (name: string) =>
    !names ||
    !!names.dynamic ||
    names.hosts.includes(name) ||
    Object.hasOwn(names.groups, name) ||
    name === 'all' ||
    name === 'ungrouped';
  const take: { entry: TreeEntry; sure: boolean; scope: Scope }[] = [];
  for (const base of bases)
    for (const of of ['host', 'group'] as const) {
      const dir = base ? `${base}/${of}_vars` : `${of}_vars`;
      const linked = whyNot(dir, links, Number.POSITIVE_INFINITY);
      if (linked) unread.add(linked);
      for (const entry of tree) {
        if (!entry.path.startsWith(`${dir}/`)) continue;
        const [top = '', ...inner] = entry.path.slice(dir.length + 1).split('/');
        const last = inner.at(-1);
        // <name>, <name>.yml, or anything but hidden and backup files in the folder <name>.
        const loaded =
          last === undefined
            ? YAML_NAME.test(top) || !top.includes('.') || known(top)
            : inner.every((p) => !p.startsWith('.') && !p.endsWith('~')) &&
              (YAML_NAME.test(last) || !posix.extname(last) || entry.mode === LINK);
        if (!loaded) continue;
        const name = last === undefined ? top.replace(YAML_NAME, '') : top;
        // Of a host only the run finds, or a README.
        const sure = last !== undefined || YAML_NAME.test(top) || !top.includes('.');
        const why = whyNot(entry.path, links, VARS_MAX_FILE_BYTES);
        if (why) unread.add(why);
        else
          take.push({
            entry,
            sure,
            scope: of === 'host' ? { kind: of, host: name } : { kind: of, group: name },
          });
      }
    }
  for (let i = 0; i < take.length; i += 200) {
    const some = take.slice(i, i + 200);
    const blobs = await git
      .blobs(project, [...new Set(some.map((t) => t.entry.object))])
      .catch(() => new Map<string, Buffer>());
    for (const { entry, sure, scope } of some) {
      const bytes = blobs.get(entry.object);
      if (!bytes) unread.add(`${entry.path} could not be read`);
      else if (!isUtf8(bytes)) unread.add(`${entry.path} is not UTF-8 text`);
      else {
        const text = bytes.toString('utf8');
        // Encrypted with Ansible Vault: common, and only the run has the password (docs/guide).
        if (isVaultFile(text)) continue;
        const data = mapping(text);
        if (data === undefined && sure) unread.add(`${entry.path} is not YAML that can be read`);
        for (const [k, v] of Object.entries(data ?? {})) add(k, v, scope);
      }
    }
  }
  return { defs, unread: [...unread], parents };
}

/** The variables of an INI inventory: every one of a host written more than once. */
function iniVars(
  text: string,
  add: (name: string, value: string, scope: Scope) => void,
  within: (inner: string, outer: string) => void,
): void {
  let section = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^[#;]/.test(line)) continue;
    const header = /^\[([^\]:]+(?::\w+)?)\]\s*(#.*)?$/.exec(line);
    if (header) {
      section = header[1] ?? '';
      continue;
    }
    if (section.endsWith(':vars')) {
      const eq = line.indexOf('=');
      if (eq > 0)
        for (const value of readings(line.slice(eq + 1).trim()))
          add(line.slice(0, eq).trim(), value, {
            kind: 'group',
            group: section.slice(0, -':vars'.length),
          });
      continue;
    }
    if (section.endsWith(':children')) {
      within(line.split(/[\s#]/)[0] ?? '', section.slice(0, -':children'.length));
      continue;
    }
    const [, ...words] = iniHostWords(line) ?? line.split(/\s+/);
    const host = iniHost(line).name;
    for (const word of words) {
      const eq = word.indexOf('=');
      if (eq > 0)
        for (const value of readings(word.slice(eq + 1)))
          add(word.slice(0, eq), value, { kind: 'host', host });
    }
  }
}
