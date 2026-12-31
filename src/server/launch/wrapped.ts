// AFS-422: a flow that wraps a playbook runs on the devices the launch picked, and on no other.
// A wrapped playbook names its own hosts, so the flow's targets do not hold it: the launch works
// out the device set (the pick, within any limit the operation has, against the inventory), runs
// with a limit file of exactly that set, and refuses what it cannot hold to it: plays on the
// controller the operation does not allow, delegation to other hosts, hosts added at run time and
// anything in the playbook it cannot read. After the run, a device counts as done only when a task
// of the playbook's own plays ran for it.
import posix from 'node:path/posix';
import type { FlowDocument, FlowNode } from '@ansible-flow/core/flow/types';
import type { RunSummary } from '@ansible-flow/core/run/events';
import {
  Document,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  LineCounter,
  type Node,
  Pair,
  parseDocument,
  Scalar,
  visit,
  YAMLMap,
  YAMLSeq,
} from 'yaml';
import { hostsOf, type InventoryNames } from '../actions/store';
import { CONNECTIONS, type Fixed, filesNamed, type NamedFile, type Own } from './fixedNames';
import { patternWords } from './hostNames';
import { codes, masked, piecesOf, quotedIn, textsIn } from './jinja';
import { harmless, type ModuleTask, modulesOf, namedIn, namedVariables } from './setters';
import {
  ANY,
  type Assigned,
  assign,
  defaultsOf,
  FAILED,
  factName,
  factsRead,
  type GroupBy,
  groupNames,
  keepsFacts,
  resultTexts,
  textOf,
  WAY,
  type WaySet,
  wayIn,
} from './ways';

/** Names that are the controller, never a device. */
export const CONTROLLER = new Set(['localhost', '127.0.0.1', '::1']);
/** The variable the generated code gives a wrapped playbook: the devices of the step. */
const AFD_HOSTS = /^\s*\{\{\s*afd_hosts\s*\}\}\s*$/;
/** Delegation to the host itself. */
export const OWN_HOST = /^\s*\{\{\s*inventory_hostname\s*\}\}\s*$/;
const TEMPLATED = /\{\{|\{%/;
/** Variables that send every task of a host to another address than the inventory's. */
const REDIRECTS = [
  'inventory_hostname',
  'ansible_(?:\\w+_)?host',
  // What ssh is called with names the host too (-o HostName=, ProxyCommand).
  'ansible_(?:ssh|scp|sftp)_(?:(?:common_|extra_)?args|executable)',
  'ansible_(?:\\w+_)?proxy_command',
].join('|');
export const ADDRESS = new RegExp(`^(?:${REDIRECTS})$`);
/** One of them given a value inside a text: `ansible_host=...`, `{'ansible_host': ...}`. */
const SETS_ADDRESS = new RegExp(`(?<![\\w.])(${REDIRECTS})['"]?\\s*(?::|=(?!=))`);
/** The keywords that name the variable they set. */
const NAMES_VARIABLE = new Set(['loop_var', 'index_var', 'register']);

/** The address a text sets: in its templates, or anywhere in it (`whole`: a one-line `set_fact`). */
export function addressIn(text: string, whole = false): string | undefined {
  const parts = whole ? [text] : codes(text).map((c) => c.code);
  for (const part of parts) {
    const found = SETS_ADDRESS.exec(part)?.[1];
    if (found) return found;
  }
  return undefined;
}

/** The first address variable set anywhere in the keywords or parameters of a step. */
export function addressSet(value: unknown): string | undefined {
  if (typeof value === 'string') return addressIn(value);
  if (Array.isArray(value)) {
    for (const v of value) {
      const found = addressSet(v);
      if (found) return found;
    }
    return undefined;
  }
  if (!value || typeof value !== 'object') return undefined;
  for (const [k, v] of Object.entries(value)) {
    if (ADDRESS.test(k)) return k;
    if (NAMES_VARIABLE.has(k) && typeof v === 'string' && ADDRESS.test(v)) return v;
    const found = addressIn(k) ?? addressSet(v);
    if (found) return found;
  }
  return undefined;
}
/** Files read for one playbook, at most: a chain that goes on longer is not read. */
const MAX_FILES = 200;

/** The end of a refusal of a file named by a template. */
export const ONLY_THEN = 'names its file only when it runs';

/** A wrapped playbook as read from the repository before the run. */
export interface PlaybookReading {
  /** Each play's host pattern, where it is (file:line). */
  plays: { hosts: string; at: string }[];
  /** Work on the controller: plays on localhost, tasks delegated to it. */
  controller: string[];
  /** What restricted execution cannot hold, each with where it is. */
  refused: string[];
  /** Its `vars_prompt` without a default: nobody can answer them in a run. */
  prompts?: { name: string; at: string }[];
  /** AFS-463: every name its code may give a value to (more than it does), with those it writes. */
  sets?: Assigned;
  /** AFS-573: where its code sets the way to a device by a template. */
  ways?: WaySet[];
  /** The names it gives `set_stats`: after an approval they take the place of the run's inputs. */
  stats?: Set<string>;
  /** The folders of the playbooks read: Ansible reads the group_vars and host_vars in each. */
  dirs?: Set<string>;
  /** AFS-573: where it puts devices into groups, and what its loops go over, by their variable. */
  groupBys?: GroupBy[];
  loopTexts?: Assigned;
  /** What the results of its tasks can be made of, by the names they are kept under. */
  results?: Assigned;
  /** AFS-573: its tasks by their modules: one that is not known may set any variable. */
  modules?: ModuleTask[];
  /** AFS-573: the files it names by a template whose values are known, asked once more later. */
  named?: NamedFile[];
}

/** AFS-463: the code a flow's own steps pull in (roles, task files), as read before the run. */
export interface CodeReading {
  /** Work on the controller. */
  controller: string[];
  /** Tasks delegated by a name or a template, as written, each with where it is. */
  delegates: { to: string; at: string }[];
  /** The loop variables of the tasks: a template that reads one has a value per turn. */
  loops: Set<string>;
  /** What cannot be known before the run, each with where it is. */
  refused: string[];
  /** Every name the code may give a value to (more than it does), with the values it writes. */
  sets: Assigned;
  /** AFS-573: where it sets the way to a device by a template. */
  ways: WaySet[];
  /** The names it gives `set_stats`: after an approval they take the place of the run's inputs. */
  stats: Set<string>;
  groupBys: GroupBy[];
  loopTexts: Assigned;
  results: Assigned;
  modules: ModuleTask[];
  named: NamedFile[];
}

/**
 * AFS-463: reads the roles and task files the steps of a flow name, with everything they pull in,
 * for the hosts their tasks are delegated to.
 */
export async function readCode(
  read: Reader,
  code: {
    role?: { names: readonly string[] } & RoleFiles;
    tasks?: readonly string[];
    why: string;
  },
  listed: () => Promise<readonly string[]>,
  fixed?: () => Promise<Fixed | undefined>,
): Promise<CodeReading> {
  const out: CodeReading = {
    controller: [],
    delegates: [],
    loops: new Set(),
    refused: [],
    sets: new Map(),
    ways: [],
    stats: new Set(),
    groupBys: [],
    loopTexts: new Map(),
    results: new Map(),
    modules: [],
    named: [],
  };
  const files = codeReader(read, code.why, { ...out, plays: [] }, out, listed, fixed);
  for (const name of code.role?.names ?? []) await files.role(name, code.why, code.role);
  for (const f of code.tasks ?? []) await files.taskFile(posix.normalize(f), code.why);
  files.end();
  return out;
}

/** A file's text; `unread`: it is there, and why it was not read; undefined: it is not there. */
export type Reader = (path: string) => Promise<string | { unread: string } | undefined>;

/** The files of a role a step or an include names itself (`tasks_from` and its like), else `main`. */
export interface RoleFiles {
  tasks?: string;
  vars?: string;
  defaults?: string;
  handlers?: string;
}
/** Those files as a role is given them; undefined: one is named only when it runs. */
export function roleFiles(get: (name: string) => unknown): RoleFiles | undefined {
  const out: RoleFiles = {};
  for (const kind of ['tasks', 'vars', 'defaults', 'handlers'] as const) {
    const from = get(`${kind}_from`);
    if (from === undefined || from === null) continue;
    if (typeof from !== 'string' || TEMPLATED.test(from)) return undefined;
    out[kind] = from.replace(/\.ya?ml$/, '');
  }
  return out;
}

/** What Ansible finds out of a host: roles pick their variables by it. */
const FACT =
  /^ansible_(facts|os_family|distribution\w*|lsb|system|architecture|machine|kernel\w*|network_os|pkg_mgr|service_mgr|python\w*|version|virtualization_\w+)$/;
const FILTERS =
  /^(item|role_path|role_name|lookup|query|q|errors|wantlist|true|false|True|False|lower|upper|default|replace|join|split|first|regex_replace)$/;

/** A template that reads only the facts of a host and the task's `own` names. */
const ofFacts = (template: string, own: ReadonlySet<string>) =>
  !template.includes('{%') &&
  codes(template).every(
    ({ code }) =>
      [
        ...masked(code)
          // An argument's name (paths=) is no variable.
          .matchAll(/(?<![\w.])[A-Za-z_]\w*(?!\w*\s*=(?!=))/g),
      ].every(([w]) => FACT.test(w) || FILTERS.test(w) || own.has(w)) &&
      // AFS-573: a fact file of the device holds what a step wrote there, also the way to a file.
      factsRead(code).every((f) => f !== ANY && !f.test('ansible_local') && !f.test('env')),
  );

/** The variables the name of a file is worked out from. */
export const factWords = (template: string) =>
  codes(template)
    .flatMap(({ code }) => [...masked(code).matchAll(/(?<![\w.])ansible_\w+/g)].map(([w]) => w))
    .filter((w) => FACT.test(w));

/**
 * AFS-573: the files of the commit that a name made of the facts of a device can be, in these
 * folders: what is fixed in it holds, and a fact is no path. Undefined: it is made of more.
 */
export function filesByFacts(
  name: string,
  all: readonly string[],
  folders: readonly string[],
): string[] | undefined {
  const code = codes(name);
  if (
    !code.length ||
    !ofFacts(name, new Set()) ||
    code.some((c) => /\b(lookup|query|q|item)\b/.test(masked(c.code))) ||
    code.flatMap((c) => quotedIn(c.code)).some((s) => /[/\\]|\.\./.test(s))
  )
    return undefined;
  const parts = piecesOf(name.trim());
  const fixed = parts.map((p) => (p.kind === 'text' ? p.text : '')).join(' ');
  if (/^[/~]|\\|\.\./.test(fixed) || !/\.(ya?ml|json)$/.test(fixed)) return undefined;
  const could = new RegExp(
    `^${parts
      .map((p) => (p.kind === 'text' ? p.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '[^/]*'))
      .join('')}$`,
  );
  const found = all.filter((f) =>
    folders.some((d) => {
      const at = posix.normalize(d).replace(/\/$/, '');
      return at === '.'
        ? could.test(f)
        : f.startsWith(`${at}/`) && could.test(f.slice(at.length + 1));
    }),
  );
  return found.length ? found : undefined;
}

/** The turns of a loop over a written list, by its variable. */
export function writtenLoop(task: Record<string, unknown>): Own {
  const list = task.loop ?? task.with_items ?? task.with_list;
  const given = (task.loop_control as { loop_var?: unknown } | undefined)?.loop_var ?? 'item';
  return Array.isArray(list) &&
    list.length &&
    typeof given === 'string' &&
    list.every((v) => (typeof v === 'string' && !TEMPLATED.test(v)) || Number.isInteger(v))
    ? { [given]: list.map(String) }
    : {};
}

const short = (v: string) => (v.length > 60 ? `${v.slice(0, 57)}...` : v);
const listed = (names: readonly string[]) =>
  names.slice(0, 4).map(short).join(', ') +
  (names.length > 4 ? ` and ${names.length - 4} more` : '');

/**
 * Reads a playbook and everything it pulls in that the repository has: imported playbooks, roles
 * (their tasks, handlers and dependencies) and included or imported task files. `path` is relative
 * to the repository root.
 */
export async function readPlaybook(
  read: Reader,
  path: string,
  /** The files of the commit, for an operation held to a device scope. */
  listed?: () => Promise<readonly string[]>,
  /** The inventory's values, for the files it names by them. */
  fixed?: () => Promise<Fixed | undefined>,
  /** The same files, whatever holds the operation: to find those a fact can name. */
  tree?: () => Promise<readonly string[]>,
): Promise<PlaybookReading> {
  const out: PlaybookReading = {
    plays: [],
    controller: [],
    refused: [],
    prompts: [],
    dirs: new Set(),
    named: [],
    ...(listed
      ? {
          sets: new Map(),
          ways: [],
          stats: new Set<string>(),
          groupBys: [],
          loopTexts: new Map(),
          results: new Map(),
          modules: [],
        }
      : {}),
  };
  const files = codeReader(read, path, out, undefined, listed, fixed, tree);
  await files.playbook(posix.normalize(path), `The playbook ${path}`);
  files.end();
  return out;
}

/** Whether something else in the file may stand for a part of this one. */
function anchored(n: unknown): boolean {
  if (isMap(n)) return !!n.anchor || n.items.some((p) => anchored(p.key) || anchored(p.value));
  if (isSeq(n)) return !!n.anchor || n.items.some(anchored);
  return isScalar(n) && !!n.anchor;
}

/**
 * AFS-573: a file as Ansible reads it: of a key written twice the last one counts (it only warns),
 * and every merge (`<<`) does, the last one first.
 */
function asAnsible(text: string, lineCounter?: LineCounter): Document {
  const of = parseDocument(text, {
    ...(lineCounter ? { lineCounter } : {}),
    uniqueKeys: false,
  });
  visit(of, {
    Map(_, map) {
      const last = new Map<unknown, Pair>();
      for (const p of map.items) if (isScalar(p.key)) last.set(p.key.value, p as Pair);
      const count = map.items.filter((p) => isScalar(p.key)).length;
      if (last.size === count) return undefined;
      const merges = map.items.filter((p) => isScalar(p.key) && p.key.value === '<<');
      const merge = last.get('<<');
      if (merge && merges.length > 1) {
        const all = new YAMLSeq();
        all.items = merges.map((p) => p.value).reverse();
        merge.value = all;
      }
      map.items = map.items.filter((p, i) => {
        if (!isScalar(p.key) || last.get(p.key.value) === p) return true;
        if (p.key.value === '<<' || !anchored(p.value)) return false;
        // Its anchors are read elsewhere: it stays, under a name that nothing reads.
        p.key = new Scalar(`(written again) ${i}`);
        return true;
      });
      return undefined;
    },
  });
  return of;
}

/**
 * Follows playbooks, roles and task files into `out`. With `code` (a step's own role or tasks),
 * a delegation is noted for the caller to work out; without, it is refused.
 */
function codeReader(
  file: Reader,
  path: string,
  out: PlaybookReading,
  code?: CodeReading,
  /** AFS-463: held to a device scope: what sets a host's address is refused too. */
  files?: () => Promise<readonly string[]>,
  fixed?: () => Promise<Fixed | undefined>,
  tree = files,
) {
  const seen = new Set<string>();
  let count = 0;
  /** A file that was not read may hold anything: it is refused, never taken as not there. */
  const read = async (path: string): Promise<string | undefined> => {
    const got = await file(path);
    if (typeof got !== 'object') return got;
    if (!out.refused.includes(got.unread)) out.refused.push(got.unread);
    return undefined;
  };
  /** The document being read, for its anchors. */
  let doc: Document | undefined;
  /** Reads `n`'s document with `doc` set to it: a file it pulls in has its own. */
  const within = async (of: Document, body: () => Promise<void>) => {
    const outer = doc;
    doc = of;
    await body();
    doc = outer;
  };
  /**
   * Where the code being read runs from: the playbook's folder, the role it is in and the folders
   * of the files that included it. Ansible looks for a role or a file in all of them.
   */
  let from: { play: string; role?: string; dirs: string[] } = { play: '.', dirs: [] };
  const inside = async (at: typeof from, body: () => Promise<void>) => {
    const outer = from;
    from = at;
    await body();
    from = outer;
  };
  /** Those of these paths the repository has: which one Ansible takes first does not matter. */
  const present = async (paths: string[]) => {
    const found: string[] = [];
    for (const p of new Set(paths.map((x) => posix.normalize(x))))
      if (!p.startsWith('..') && (await read(p)) !== undefined) found.push(p);
    return found;
  };
  let rolesPath: string[] | undefined;
  /** The folders `ansible.cfg` has roles in, inside the repository. */
  const rolesPaths = async () => {
    if (!rolesPath) {
      const said = /^[ \t]*roles_path[ \t]*[=:][ \t]*(.+)$/m.exec(
        (await read('ansible.cfg')) ?? '',
      )?.[1];
      rolesPath = (said ?? '')
        .split(':')
        .map((p) => p.trim().replace(/^\{\{\s*CWD\s*\}\}\//, ''))
        .filter((p) => p && !/^[~/]/.test(p));
    }
    return rolesPath;
  };

  const load = async (
    file: string,
    why: string,
  ): Promise<{ root: Node; of: Document; at: (n: Node) => string } | undefined> => {
    if (++count > MAX_FILES) {
      if (count === MAX_FILES + 1)
        out.refused.push(`${path} pulls in more than ${MAX_FILES} files`);
      return undefined;
    }
    const text = await read(file);
    if (text === undefined) {
      out.refused.push(`${why}: the repository has no ${file}`);
      return undefined;
    }
    const lines = new LineCounter();
    const of = asAnsible(text, lines);
    if (of.errors.length) {
      out.refused.push(`${file} is not YAML that can be read`);
      return undefined;
    }
    const at = (n: Node) => `${file}:${n.range ? lines.linePos(n.range[0]).line : 1}`;
    return of.contents ? { root: of.contents, of, at } : undefined;
  };

  const text = (n: unknown): string | undefined =>
    isScalar(n) && (typeof n.value === 'string' || typeof n.value === 'number')
      ? String(n.value)
      : undefined;
  /** A map with what its YAML merge keys (`<<`) bring: its own keys win. */
  const merged = (m: YAMLMap): YAMLMap => {
    if (!m.has('<<')) return m;
    const all = new YAMLMap();
    all.range = m.range;
    const take = (from: YAMLMap) => {
      for (const p of from.items)
        if (text(p.key) !== '<<' && !all.has(p.key)) all.items.push(p as Pair);
    };
    take(m);
    const bring = (n: unknown, depth: number): void => {
      const what = isAlias(n) && doc ? n.resolve(doc) : n;
      if (depth > 20) return;
      if (isSeq(what)) for (const i of what.items) bring(i, depth + 1);
      else if (isMap(what)) {
        take(what);
        bring(what.get('<<', true), depth + 1);
      }
    };
    bring(m.get('<<', true), 0);
    return all;
  };
  const words = (line: string) => {
    const map = new YAMLMap();
    for (const [, k, v] of line.matchAll(/(\w+)=("[^"]*"|'[^']*'|\S+)/g))
      map.items.push(
        new Pair(new Scalar(k), new Scalar((v ?? '').replace(/^(['"])(.*)\1$/, '$2'))),
      );
    return map;
  };
  const bare = (module: string) => module.trim().replace(/^ansible\.(builtin|legacy)\./, '');
  /** What a task gives a module or a keyword, however the module is named. */
  const key = (m: YAMLMap, ...names: string[]): Node | undefined => {
    for (const p of m.items) {
      const name = text(p.key);
      if (name === undefined) continue;
      if (names.includes(bare(name))) {
        const v = p.value as Node | null;
        return isMap(v) ? merged(v) : (v ?? new Scalar(null));
      }
      // `action: set_fact a=b`, `action: {module: set_fact, a: b}`: the module as a value.
      if (name !== 'action' && name !== 'local_action') continue;
      const v = isMap(p.value) ? merged(p.value) : p.value;
      const line = isMap(v) ? text(v.get('module', true)) : text(v);
      const [module = '', rest = ''] = (line ?? '').trim().split(/\s+([\s\S]*)/);
      if (names.includes(bare(module))) return isMap(v) && !rest ? v : new Scalar(rest);
    }
    return undefined;
  };
  /** A file path an import or include names, or undefined (said) when it cannot be known now. */
  const fileGiven = (n: Node | undefined) =>
    (isMap(n) ? text(n.get('file', true)) : text(n))?.replace(/^file=/, '');
  /** AFS-573: the files a template names, where the inventory or the code fixes its values. */
  const filesOf = async (given: string, where: string, what: string, turns: Own = {}) => {
    const known = await fixed?.();
    const { sets, groupBys } = code ?? out;
    const own: Own = {
      ...turns,
      playbook_dir: from.play,
      ...(from.role ? { role_path: from.role } : {}),
    };
    const values =
      known &&
      filesNamed(
        given,
        { ...known, ...(sets ? { sets } : {}), moves: known.moves || !!groupBys?.length },
        own,
      );
    if (values)
      (code ?? out).named?.push({
        text: given,
        values,
        own,
        why: `${where}: ${what} names its file`,
      });
    return values;
  };
  /** AFS-573: every file of tasks that a name made of the facts of a device can be. */
  const byFacts = async (given: string, folders: string[], file: string, where: string) => {
    const { play, role } = from;
    const name = given
      .replace(/^\{\{\s*playbook_dir\s*\}\}\//, () => (play === '.' ? '' : `${play}/`))
      .replace(/^\{\{\s*role_path\s*\}\}\//, (all) => (role ? `${role}/` : all));
    const found = tree && filesByFacts(name, await tree(), folders);
    if (!found) return undefined;
    const values: string[] = [];
    for (const f of found) {
      if (f === file) continue;
      const { contents } = asAnsible((await read(f)) ?? '');
      // Beside them lie playbooks and variables: named here, those only fail.
      const other = (i: unknown) => isMap(i) && (i.has('hosts') || i.has('import_playbook'));
      if (!isMap(contents) && !(isSeq(contents) && contents.items.some(other))) values.push(f);
    }
    if (!values.length) return undefined;
    (code ?? out).named?.push({
      text: name,
      values,
      own: {},
      facts: true,
      why: `${where}: include_tasks names its file`,
    });
    return values;
  };
  const fileOf = (n: Node | undefined, where: string, what: string): string | undefined => {
    const value = fileGiven(n);
    if (value === undefined || TEMPLATED.test(value)) {
      out.refused.push(`${where}: ${what} names its file only when it runs`);
      return undefined;
    }
    return value;
  };

  /** AFS-463: what in here sends a host's tasks to another device: an address set as a variable. */
  const addresses = (n: unknown, at: (n: Node) => string) => {
    const sets = (where: Node, name: string) =>
      out.refused.push(`${at(where)}: it sets ${name}, so it may connect to another device`);
    const inText = (s: Node) => {
      const found = addressIn(text(s) ?? '');
      if (found) sets(s, found);
      way('', s, at(s));
    };
    // What an alias stands for is in the same file, and read there.
    if (isSeq(n)) for (const i of n.items) addresses(i, at);
    else if (isScalar(n)) inText(n as Node);
    else if (isMap(n))
      for (const p of n.items) {
        const name = text(p.key) ?? '';
        const value = text(p.value) ?? '';
        // A register names its variable there; a `vars_prompt` and a loop too, below.
        note(name, p.value as Node | null);
        way(name, p.value as Node | null, at(p.key as Node));
        if (name === 'vars_prompt' && isSeq(p.value))
          for (const i of p.value.items) {
            const asked = isMap(i) ? (text(i.get('name', true)) ?? '') : '';
            note(asked);
            if (ADDRESS.test(asked) || WAY.test(asked)) sets(i as Node, asked);
          }
        if (ADDRESS.test(name)) sets(p.key as Node, name);
        else if (isScalar(p.key)) inText(p.key as Node);
        if (NAMES_VARIABLE.has(name)) {
          note(value);
          if (ADDRESS.test(value) || WAY.test(value)) sets(p.key as Node, value);
        }
        addresses(p.value, at);
      }
  };
  /** A name the code may give a value to: an address of the inventory may be built from it. */
  const note = (name: string, value?: Node | null) =>
    assign((code ?? out).sets, name, value === undefined ? undefined : plain(value));
  /** A value as data; undefined: an alias of something this does not have. */
  const plain = (value: Node | null): unknown => {
    const node = isAlias(value) ? doc && value.resolve(doc) : (value ?? new Scalar(''));
    return node ? (node.toJSON() ?? '') : undefined;
  };
  /** The way to a device, set by a template: whether a value of the run turns it is asked later. */
  const way = (name: string, value: Node | null, at: string, whole = false) => {
    const given = plain(value);
    if (given === undefined) {
      if (WAY.test(name)) out.refused.push(`${at}: it sets ${name} by an alias that is not read`);
      return;
    }
    // A map or a list is gone through by itself.
    if (!name && typeof given === 'object') return;
    const found = wayIn(name, given, whole);
    if (found) (code ?? out).ways?.push({ name: found, value: textOf(given), at });
  };
  /** The keywords of a play, a block or a task that choose the way for all in it. */
  const keywordWays = (item: YAMLMap, at: string) => {
    if (!files) return;
    for (const k of ['connection', 'port']) {
      const value = item.get(k, true) as Node | undefined;
      if (value) way(`ansible_${k}`, value, at);
      // One of its own kind, which a file may be named by.
      const kind = k === 'connection' ? text(value) : undefined;
      if (kind !== undefined && !CONNECTIONS.includes(kind)) note('ansible_connection', value);
    }
  };
  const varFile = async (file: string, why: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const f = await load(file, why);
    if (!f) return;
    if (isMap(f.root)) addresses(f.root, f.at);
    else if (!isScalar(f.root) || f.root.value !== null)
      out.refused.push(`${file}: variables that cannot be read (encrypted, or no map)`);
  };
  /** A file beside the playbooks that may be variables, or an inventory or a playbook as well. */
  const looseFile = async (file: string, why: string) => {
    if (seen.has(file) || seen.has(`loose ${file}`)) return;
    seen.add(`loose ${file}`);
    const of = asAnsible((await read(file)) ?? '');
    if (isMap(of.contents))
      for (const p of of.contents.items) {
        const name = text(p.key) ?? '';
        note(name, p.value as Node | null);
        way(name, p.value as Node | null, file);
        if (ADDRESS.test(name))
          out.refused.push(`${why}: ${file} sets ${name}, so it may connect to another device`);
      }
  };
  /** The variable files of a role that Ansible reads as `kind/name`: a file, or a folder of them. */
  const roleVars = async (dir: string, kind: string, name: string, why: string) => {
    if (!files) return;
    const own = `${dir}/${kind}/${name}`;
    for (const f of await files())
      if (f === own || /^(\.(ya?ml|json)$|\/)/.test(f.startsWith(own) ? f.slice(own.length) : ''))
        await varFile(f, why);
  };
  /** The facts of `set_fact` the code does not keep, and whether a `module_defaults` keeps all. */
  const loose: [string, unknown][] = [];
  let keepsAll = false;
  /** AFS-573: a fact that is kept is read as `ansible_facts.<name>` too. */
  const facts = (fact: Node, args: Node | undefined, defaults: boolean) => {
    const given = [plain(fact), args && plain(args)];
    const kept = given.some(keepsFacts);
    if (kept && defaults) keepsAll = true;
    for (const own of given)
      for (const [name, value] of typeof own === 'string'
        ? [...own.matchAll(/(\w+)=/g)].map((m) => [m[1] ?? '', undefined] as const)
        : Object.entries(own ?? {})) {
        if (name === 'cacheable') continue;
        if (kept) assign((code ?? out).sets, factName(name), value);
        else loose.push([name, value]);
      }
  };
  /** The environment and the defaults of a play, a block or a role: for any task under them. */
  const around: string[] = [];
  const surround = (item: YAMLMap) => {
    const given = data(item);
    if (files) around.push(...textsIn([given.environment, given.module_defaults]));
  };
  /** A task as data, with what its aliases stand for; one that cannot be known may be anything. */
  const data = (item: YAMLMap): Record<string, unknown> => {
    try {
      if (doc) return item.toJS(doc) ?? {};
    } catch {}
    return { unread: '{{ vars }}' };
  };
  /** What the result of a task is made of, for the tasks that read it. */
  const answers = (item: YAMLMap) => {
    if (!files) return;
    const { results, modules } = code ?? out;
    const kept = text(item.get('register', true));
    const task = data(item);
    const texts = resultTexts(task);
    const own = modulesOf(task);
    const no = namedIn(task).every(harmless);
    for (const module of own.length ? own : [''])
      modules?.push({ module, texts, ...(no ? { harmless: true } : {}) });
    const named = namedVariables(task);
    for (const given of texts)
      for (const name of [...FAILED, ...(kept ? [kept] : []), ...named])
        assign(results, name, given);
  };
  const end = () => {
    const { results, modules } = code ?? out;
    for (const name of results?.keys() ?? [])
      for (const given of around) assign(results, name, given);
    for (const task of modules ?? []) task.texts.push(...around);
    if (keepsAll)
      for (const [name, value] of loose) assign((code ?? out).sets, factName(name), value);
  };
  /**
   * AFS-573: `module_defaults` of a play, a block, a task or a role: each is what a task under it is
   * given, so it is read as one.
   */
  const defaults = async (item: YAMLMap, file: string, where: string) => {
    const given = files && (item.get('module_defaults', true) as Node | undefined);
    if (!given) return;
    const all = defaultsOf(plain(given));
    if (!all) {
      out.refused.push(`${where}: module_defaults are known only when it runs`);
      return;
    }
    for (const [module, args] of all) {
      const node = new Document(args).contents as Node | null;
      if (!node) continue;
      const task = new YAMLMap();
      task.items.push(new Pair(new Scalar(module), node));
      // Without a file it is no more than how the others are read.
      const named = isMap(node)
        ? ['file', 'dir', '_raw_params'].some((k) => node.has(k))
        : module === 'include_vars';
      if (module !== 'include_vars' || named) await effects(task, file, where, true);
      // AFS-573: the name alone goes to every one under it.
      else note((isMap(node) && text(node.get('name', true))) || '');
    }
  };
  /** AFS-463: what a task of a step's own code changes for the tasks after it. */
  const changes = async (item: YAMLMap, file: string, where: string, at: (n: Node) => string) => {
    if (!files) return;
    addresses(item, at);
    keywordWays(item, where);
    named(item, where);
    await effects(item, file, where);
    await defaults(item, file, where);
    // A loop's variable has a value per turn.
    if (!code) for (const name of loopsOf(item)) note(name);
  };
  /** AFS-573: the variables a parameter of its module names, with what they are made of. */
  const named = (item: YAMLMap, where: string) => {
    for (const name of namedVariables(data(item)))
      if (TEMPLATED.test(name))
        out.refused.push(`${where}: a task names the variable it sets only when it runs`);
      else if (ADDRESS.test(name) || WAY.test(name))
        out.refused.push(`${where}: it sets ${name}, so it may connect to another device`);
      else note(name);
  };
  /** What its module does to the tasks after it. `given`: by a `module_defaults`. */
  const effects = async (item: YAMLMap, file: string, where: string, given = false) => {
    const fact = key(item, 'set_fact');
    if (fact) facts(fact, item.get('args', true) as Node | undefined, given);
    const line = text(fact) ?? '';
    for (const [, name] of line.matchAll(/(\w+)=/g)) note(name ?? '');
    const oneLine = addressIn(line, true);
    if (line && fact) way('', fact, where, true);
    if (oneLine)
      out.refused.push(`${where}: it sets ${oneLine}, so it may connect to another device`);
    const stats = key(item, 'set_stats');
    const data = isMap(stats) ? stats.get('data', true) : undefined;
    if (isMap(data)) for (const p of data.items) (code ?? out).stats?.add(text(p.key) ?? '');
    const args = text(item.get('args', true)) ?? '';
    if (
      (fact !== undefined && (TEMPLATED.test(args) || /^\s*\{[{%]/.test(line))) ||
      (isMap(fact) && fact.items.some((p) => TEMPLATED.test(text(p.key) ?? '')))
    )
      out.refused.push(`${where}: set_fact names its variable only when it runs`);
    const module = text(item.get('action', true)) ?? text(item.get('local_action', true)) ?? '';
    if (/^\s*\S*\{[{%]/.test(module) && !ofFacts(module, new Set()))
      out.refused.push(`${where}: it names its module only when it runs`);
    const grouped = key(item, 'group_by');
    if (grouped !== undefined) {
      const more = item.get('args', true) as Node | undefined;
      const names = [grouped, ...(more ? [more] : [])].flatMap((n) => groupNames(plain(n)));
      // `args: "{{ given }}"`: any group.
      if (TEMPLATED.test(args)) names.push(args);
      if (given && !isMap(grouped)) names.push(text(grouped) ?? '');
      (code ?? out).groupBys?.push({ names, at: where });
    }
    for (const p of item.items)
      if (/^(loop|with_\w+)$/.test(text(p.key) ?? ''))
        for (const name of loopsOf(item))
          assign((code ?? out).loopTexts, name, plain(p.value as Node | null));
    const vars = key(item, 'include_vars');
    if (vars !== undefined) await included(item, vars, file, where);
  };

  /** The variables the loop of a task sets. */
  const loopsOf = (item: YAMLMap): string[] => {
    const control = item.get('loop_control', true);
    return loopVars({
      ...Object.fromEntries(item.items.map((p) => [text(p.key) ?? '', true])),
      loop_control: isMap(control)
        ? {
            loop_var: text(control.get('loop_var', true)),
            index_var: text(control.get('index_var', true)),
          }
        : undefined,
    });
  };

  const isVars = (f: string) => /\.(ya?ml|json)$/.test(f);
  /** AFS-463: the variable files an include_vars may read, each read here for an address. */
  const included = async (item: YAMLMap, vars: Node, file: string, where: string) => {
    if (!files) return;
    const oneLine = text(vars);
    const more = item.get('args', true);
    const under = [vars, more, words(oneLine ?? '')]
      .map((n) => (isMap(n) ? n.get('name', true) : undefined))
      .find((n) => n !== undefined) as Node | undefined;
    const took = await includedFiles(item, vars, file, where, files);
    // AFS-573: `name:` puts them into one variable, which is set as they are.
    if (under === undefined) return;
    const name = text(under) ?? '{{ name }}';
    if (TEMPLATED.test(name))
      out.refused.push(`${where}: include_vars names its variable only when it runs`);
    else if (ADDRESS.test(name) || WAY.test(name))
      out.refused.push(`${where}: it sets ${name}, so it may connect to another device`);
    else if (!took.length) note(name);
    for (const f of took) assign((code ?? out).sets, name, await mapOf(f));
  };
  /** A file of variables as data; undefined: it cannot be read. */
  const mapOf = async (path: string): Promise<unknown> => {
    try {
      const text = await read(path);
      return text === undefined ? undefined : (asAnsible(text).toJS() ?? {});
    } catch {
      return undefined;
    }
  };
  /** Reads them, and says which. */
  const includedFiles = async (
    item: YAMLMap,
    vars: Node,
    file: string,
    where: string,
    files: () => Promise<readonly string[]>,
  ) => {
    const took: string[] = [];
    const oneLine = isMap(vars) ? undefined : text(vars);
    const args = oneLine !== undefined && /^\w+=/.test(oneLine) ? words(oneLine) : vars;
    const dir = isMap(args) ? text(args.get('dir', true)) : undefined;
    const named =
      dir ??
      (isMap(args)
        ? (text(args.get('file', true)) ?? text(args.get('_raw_params', true)))
        : oneLine?.split(/\s+\w+=/)[0]);
    const { role, play } = from;
    // Where Ansible looks, all of them: which one it finds first does not matter here.
    const folders = [
      ...(role ? [`${role}/vars`, role, `${role}/tasks`] : []),
      ...[posix.dirname(file), ...from.dirs, play, '.'].flatMap((d) => [`${d}/vars`, d]),
    ];
    const all = await files();
    const take = async (test: (path: string) => boolean) => {
      const found = all.filter(test);
      for (const f of found) await varFile(f, where);
      took.push(...found);
      return found.length;
    };
    const at = (d: string, name: string) => posix.normalize(posix.join(d, name));
    const names =
      named && TEMPLATED.test(named)
        ? await filesOf(named, where, 'include_vars', writtenLoop(data(item)))
        : named && !named.startsWith('/')
          ? [named]
          : undefined;
    if (names) {
      const found =
        dir === undefined
          ? await take((f) => folders.some((d) => names.some((n) => at(d, n) === f)))
          : await take(
              (f) =>
                isVars(f) &&
                folders.some((d) =>
                  names.some((n) => f.startsWith(`${at(d, n).replace(/\/$/, '')}/`)),
                ),
            );
      if (!found) out.refused.push(`${where}: include_vars reads a file that is not known`);
      return took;
    }
    // Named by the host's facts: every file of the role it could be. Its texts name no other folder.
    const own = new Set<string>();
    const texts: string[] = [];
    const collect = (n: unknown) => {
      if (isSeq(n)) for (const i of n.items) collect(i);
      else if (isMap(n))
        for (const p of n.items) {
          own.add(text(p.key) ?? '');
          collect(p.value);
        }
      else if (isScalar(n)) texts.push(text(n) ?? '');
      else if (n) texts.push('{{ unread }}');
    };
    for (const p of item.items) {
      const name = text(p.key) ?? '';
      if (!['name', 'when', 'tags', 'register', 'notify'].includes(name)) collect(p.value);
    }
    const varsFolder = (s: string) =>
      s.replace(/^\{\{\s*role_path\s*\}\}\//, '').replace(/^(\.\.?\/)?vars(\/|$)/, '');
    const quoted = texts.flatMap((s) => codes(s).flatMap(({ code }) => quotedIn(code)));
    const rests = [...texts, ...quoted].map((s) =>
      piecesOf(varsFolder(s))
        .map((p) => (p.kind === 'text' ? p.text : '*'))
        .join(''),
    );
    if (
      dir !== undefined ||
      // An escape in a text may stand for a slash.
      rests.some((s) => /[/\\]|\.\./.test(s)) ||
      !texts.every((s) => ofFacts(s, own))
    ) {
      out.refused.push(`${where}: include_vars names its file only when it runs`);
      return took;
    }
    if (role)
      await take(
        (f) =>
          isVars(f) &&
          f.startsWith(`${role}/`) &&
          !/^(handlers|templates|files|meta|molecule|tests|tasks)\/(?!vars\/)/.test(
            f.slice(role.length + 1),
          ),
      );
    // Beside the playbook: the files the names given can be; any, when they do not say.
    const said = rests.filter((s) => isVars(s) && !s.startsWith('.'));
    const could = said.map(
      (s) => new RegExp(`^${s.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*')}$`),
    );
    const couldBe = (f: string, d: string) =>
      isVars(f) &&
      posix.dirname(f) === posix.normalize(d) &&
      (!could.length || could.some((c) => c.test(posix.basename(f))));
    await take((f) => [play, '.'].some((d) => couldBe(f, `${d}/vars`)));
    for (const f of all)
      if ([play, '.'].some((d) => couldBe(f, d))) {
        await looseFile(f, where);
        took.push(f);
      }
    return took;
  };
  /** Where a task, a block or an `apply` is delegated to. */
  const delegation = (item: YAMLMap, where: string) => {
    const to = item.get('delegate_to', true) as Node | undefined;
    const delegate = text(to);
    if (to && delegate === undefined)
      out.refused.push(`${where}: a task delegated to a host that cannot be read`);
    if (delegate === undefined) return;
    if (CONTROLLER.has(delegate.trim()))
      out.controller.push(`${where}: a task delegated to ${delegate.trim()}`);
    else if (!OWN_HOST.test(delegate)) {
      if (code) code.delegates.push({ to: delegate, at: where });
      else out.refused.push(`${where}: a task delegated to ${short(delegate)}`);
    }
  };

  const PARTS = /^(tasks|handlers|vars|defaults|meta|templates|files|library)\//;
  const role = async (name: string, where: string, own: RoleFiles = {}) => {
    if (TEMPLATED.test(name)) {
      out.refused.push(`${where}: a role named only when it runs`);
      return;
    }
    const main = (dir: string, kind: string, file = 'main') =>
      present(['.yml', '.yaml', '.json', ''].map((x) => `${dir}/${kind}/${file}${x}`));
    const { play } = from;
    const folders = [
      `${play}/roles`,
      ...from.dirs.map((d) => `${d}/roles`),
      ...(from.role ? [posix.dirname(from.role)] : []),
      ...(await rolesPaths()),
      'roles',
      play,
      '.',
    ];
    let found = false;
    for (const dir of new Set(folders.map((d) => posix.normalize(posix.join(d, name))))) {
      const start = await main(dir, 'tasks', own.tasks);
      // A role may hold only variables, handlers or dependencies.
      const bareRole =
        !own.tasks &&
        !!files &&
        (await files()).some((f) => f.startsWith(`${dir}/`) && PARTS.test(f.slice(dir.length + 1)));
      if (!start.length && !bareRole) continue;
      found = true;
      const once = `role ${dir} ${JSON.stringify(own)}`;
      if (seen.has(once)) continue;
      seen.add(once);
      await roleVars(dir, 'vars', own.vars ?? 'main', where);
      await roleVars(dir, 'defaults', own.defaults ?? 'main', where);
      await inside({ play, role: dir, dirs: [] }, async () => {
        for (const f of [...start, ...(await main(dir, 'handlers', own.handlers))])
          await taskFile(f, where);
        for (const f of await main(dir, 'meta')) {
          const m = await load(f, where);
          const deps = m && isMap(m.root) ? m.root.get('dependencies', true) : undefined;
          if (m && isSeq(deps))
            for (const d of deps.items) {
              const at = m.at(d as Node);
              const n =
                text(d) ??
                (isMap(d) ? (text(d.get('role', true)) ?? text(d.get('name', true))) : undefined);
              if (isMap(d)) {
                if (files) addresses(d, m.at);
                keywordWays(d, at);
                delegation(d, at);
                await defaults(d, f, at);
                surround(d);
              }
              if (n) await role(n, at);
            }
        }
      });
    }
    if (!found) out.refused.push(`${where}: the role ${short(name)} is not in the repository`);
  };

  const tasks = async (list: Node | undefined, file: string, at: (n: Node) => string) => {
    // AFS-463: what an alias brings is not followed: never taken as nothing there.
    if (isAlias(list)) out.refused.push(`${at(list)}: tasks given by a YAML alias`);
    if (!isSeq(list)) return;
    for (const given of list.items) {
      if (isAlias(given)) out.refused.push(`${at(given)}: a task given by a YAML alias`);
      if (!isMap(given)) continue;
      const where = at(given as Node);
      const item = merged(given);
      for (const nested of ['block', 'rescue', 'always']) {
        const inner = item.get(nested, true) as Node | undefined;
        if (inner) await tasks(inner, file, at);
      }
      delegation(item, where);
      await changes(item, file, where, at);
      if (item.has('block')) surround(item);
      else answers(item);
      for (const name of ['include_tasks', 'include_role', 'args']) {
        const n = key(item, name);
        const apply = isMap(n) ? n.get('apply', true) : undefined;
        if (isMap(apply)) {
          delegation(merged(apply), where);
          keywordWays(merged(apply), where);
          await defaults(merged(apply), file, where);
          surround(merged(apply));
        } else if (apply !== undefined) out.refused.push(`${where}: apply that cannot be read`);
      }
      if (code) for (const name of loopsOf(item)) code.loops.add(name);
      if (key(item, 'local_action')) out.controller.push(`${where}: a local_action`);
      if (key(item, 'add_host')) out.refused.push(`${where}: add_host adds hosts while it runs`);
      const meta = text(key(item, 'meta'))
        ?.replace(/^free_form=/, '')
        .trim();
      if (meta === 'refresh_inventory')
        out.refused.push(`${where}: refresh_inventory reads new hosts while it runs`);
      for (const name of ['include_tasks', 'import_tasks', 'include']) {
        const n = key(item, name);
        if (n === undefined) continue;
        const given = fileGiven(n) ?? '';
        // An import is read before any device is known: it has no values of the inventory.
        const near = posix.dirname(file);
        const { role: own, play } = from;
        const folders = [
          near,
          ...from.dirs,
          ...(own ? [`${own}/tasks`, own] : []),
          play,
          `${play}/tasks`,
          '.',
        ];
        const chosen = name === 'include_tasks' && TEMPLATED.test(given);
        const names = chosen
          ? await filesOf(given, where, name, writtenLoop(data(item)))
          : undefined;
        const could = chosen && !names ? await byFacts(given, folders, file, where) : undefined;
        const f = names || could ? given : fileOf(n, where, name);
        if (!f) continue;
        const found =
          could ??
          (await present(folders.flatMap((d) => (names ?? [f]).map((n) => posix.join(d, n)))));
        if (!found.length) await taskFile(posix.join(near, f), where);
        for (const one of found)
          await inside({ ...from, dirs: [near, ...from.dirs] }, () => taskFile(one, where));
      }
      for (const name of ['include_role', 'import_role']) {
        const given = key(item, name);
        if (given === undefined) continue;
        const n = isMap(given) ? given : words(text(given) ?? '');
        const r = text(n.get('name', true)) ?? text(n.get('role', true));
        const own = roleFiles((k) => n.toJSON()?.[k]);
        if (r === undefined) out.refused.push(`${where}: ${name} names no role`);
        else if (!own) out.refused.push(`${where}: ${name} names its tasks only when it runs`);
        else {
          const names =
            name === 'include_role' && TEMPLATED.test(r)
              ? await filesOf(r, where, name, writtenLoop(data(item)))
              : undefined;
          for (const one of names ?? [r]) await role(one, where, own);
        }
      }
    }
  };

  const taskFile = async (file: string, why: string) => {
    // What it includes is found by where it is included from.
    const once = `${from.role ?? ''} ${file}`;
    if (seen.has(once)) return;
    seen.add(once);
    const f = await load(file, why);
    if (f) await within(f.of, () => tasks(f.root, file, f.at));
  };

  const playbook = async (file: string, why: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const f = await load(file, why);
    if (!f) return;
    if (!isSeq(f.root)) {
      out.refused.push(`${file} is not a list of plays`);
      return;
    }
    const { root } = f;
    out.dirs?.add(posix.dirname(file));
    await within(f.of, () =>
      inside({ play: posix.dirname(file), dirs: [] }, () => plays(root.items, file, f.at)),
    );
  };

  const plays = async (items: unknown[], file: string, at: (n: Node) => string) => {
    for (const given of items) {
      if (!isMap(given)) continue;
      const where = at(given as Node);
      const item = merged(given);
      if (files) addresses(item, at);
      keywordWays(item, where);
      await defaults(item, file, where);
      surround(item);
      const imported = key(item, 'import_playbook');
      if (imported !== undefined) {
        const p = fileOf(imported, where, 'import_playbook');
        if (p) await playbook(posix.normalize(posix.join(posix.dirname(file), p)), where);
        continue;
      }
      const hostsNode = item.get('hosts', true);
      const hosts = isSeq(hostsNode)
        ? hostsNode.items.map((h) => text(h) ?? '').join(',')
        : (text(hostsNode) ?? '');
      out.plays.push({ hosts, at: where });
      const asks = item.get('vars_prompt', true);
      for (const given of isSeq(asks) ? asks.items : [asks]) {
        const ask = isAlias(given) && doc ? given.resolve(doc) : given;
        const name = isMap(ask) ? text(ask.get('name', true)) : undefined;
        if (isMap(ask) && name !== undefined && (ask.get('default') ?? null) === null)
          out.prompts?.push({ name, at: at(ask as Node) });
      }
      const names = hosts.split(/[,:]/).map((h) => h.trim());
      if (names.length && names.every((h) => CONTROLLER.has(h)))
        out.controller.push(`${where}: a play on ${hosts.trim()}`);
      if (files) {
        const vars = item.get('vars_files', true);
        const named = isSeq(vars) ? vars.items : vars === undefined ? [] : [vars];
        for (const v of named) {
          const n = text(v);
          const names =
            n !== undefined && TEMPLATED.test(n) ? await filesOf(n, where, 'vars_files') : [n];
          if (n === undefined || !names)
            out.refused.push(`${where}: vars_files names its file only when it runs`);
          else {
            const near = posix.dirname(file);
            const found = await present(
              names.flatMap((v = '') => [posix.join(near, 'vars', v), posix.join(near, v), v]),
            );
            for (const f of found.length ? found : [posix.join(near, n)]) await varFile(f, where);
          }
        }
      }
      for (const section of ['pre_tasks', 'tasks', 'post_tasks', 'handlers'])
        await tasks(item.get(section, true) as Node | undefined, file, at);
      const roles = item.get('roles', true);
      if (isSeq(roles))
        for (const r of roles.items) {
          const n =
            text(r) ??
            (isMap(r) ? (text(r.get('role', true)) ?? text(r.get('name', true))) : undefined);
          if (isMap(r)) {
            delegation(r, at(r as Node));
            keywordWays(r, at(r as Node));
            await defaults(r, file, at(r as Node));
            surround(r);
          }
          if (n) await role(n, at(r as Node));
        }
    }
  };

  return { playbook, role, taskFile, end };
}

/** The variables a task's loop sets, by its keywords. */
export function loopVars(task: Record<string, unknown>): string[] {
  if (!Object.keys(task).some((k) => k === 'loop' || /^with_[a-z_]+$/.test(k))) return [];
  const control = task.loop_control as Record<string, unknown> | undefined;
  return ['loop_var', 'index_var']
    .map((k) => (k === 'loop_var' ? (control?.[k] ?? 'item') : control?.[k]))
    .filter((v): v is string => typeof v === 'string');
}

/** The enabled playbook steps of a flow, at every level. */
export function playbookSteps(doc: Pick<FlowDocument, 'nodes'>): FlowNode[] {
  const out: FlowNode[] = [];
  const walk = (nodes: readonly FlowNode[]) => {
    for (const n of nodes) {
      if (!n.disabled && n.impl?.kind === 'playbook') out.push(n);
      if (n.subflow?.nodes) walk(n.subflow.nodes);
    }
  };
  walk(doc.nodes);
  return out;
}

/** A device the launch's pick names that does not run, and why. */
export interface DroppedDevice {
  name: string;
  why: string;
}

/** What a launch of a flow that wraps a playbook runs on, or why it does not. */
export type WrappedDevices =
  | {
      ok: true;
      /** The devices, in order. */
      devices: string[];
      /** What the run's limit file holds: the devices, and localhost when the controller works. */
      limit: string[];
      /** Picked names that do not run; non-empty: a person confirms the devices first. */
      dropped: DroppedDevice[];
    }
  | { ok: false; message: string; field?: string };

export interface WrappedInput {
  /** The hosts and groups the flow starts on (the pick). */
  pick: readonly string[];
  /** The operation's or the launch's limit. */
  limit?: string;
  inventory?: InventoryNames;
  /** The inventory's path, for the words. */
  inventoryName?: string;
  readings: readonly PlaybookReading[];
  controllerPlays: boolean;
}

/** AFS-422: the devices a launch of a flow that wraps a playbook runs on, or why it is refused. */
export function wrappedDevices(input: WrappedInput): WrappedDevices {
  const refuse = (message: string, field?: string): WrappedDevices => ({
    ok: false,
    message,
    ...(field ? { field } : {}),
  });
  const refused = input.readings.flatMap((r) => r.refused);
  if (refused.length)
    return refuse(
      `The playbook cannot be held to the picked devices: ${refused[0]}${refused.length > 1 ? ` (and ${refused.length - 1} more)` : ''}`,
    );
  const controller = input.readings.flatMap((r) => r.controller);
  if (controller.length && !input.controllerPlays)
    return refuse(
      `The playbook works on the controller (${controller[0]}), and this operation does not allow plays on the controller`,
    );

  const inv = input.inventory;
  const named = (text: string) =>
    text
      .split(/[,\s]+/)
      .map((n) => n.trim())
      .filter(Boolean);
  const pickNames = input.pick.flatMap((n) => n.split(',').map((p) => p.trim())).filter(Boolean);
  if (!pickNames.length) return refuse('Pick the devices it runs on');
  const limitNames = input.limit ? patternWords(input.limit) : undefined;
  // A source that finds its hosts when it runs: only names, which the limit file holds as they are.
  const unknownable = !inv || inv.dynamic || inv.cut;
  let picked: string[];
  let limited: Set<string> | undefined;
  const dropped: DroppedDevice[] = [];
  if (unknownable) {
    const where = input.inventoryName ?? 'the inventory';
    const group = [...pickNames, ...(limitNames ?? [])].find(
      (n) => n === 'all' || /[*?:!&~[\]]/.test(n) || inv?.groups[n] !== undefined,
    );
    if (group !== undefined)
      return refuse(
        `The hosts of ${where} are known only when it runs: name the devices one by one, not ${short(group)}`,
        'targets',
      );
    picked = [...new Set(pickNames)];
    limited = limitNames ? new Set(limitNames) : undefined;
  } else {
    const got = hostsOf(pickNames.join(','), inv);
    if (got.patterns.length)
      return refuse(
        `${short(got.patterns[0] as string)} is a pattern: pick the devices or a group by name`,
        'targets',
      );
    picked = got.hosts;
    for (const n of got.unknown)
      dropped.push({ name: n, why: `not in ${input.inventoryName ?? 'the inventory'}` });
    if (limitNames) {
      const lim = hostsOf(limitNames.join(','), inv);
      if (lim.patterns.length)
        return refuse(
          `The limit ${short(lim.patterns[0] as string)} is a pattern: an operation of a playbook needs a limit of names`,
          'limit',
        );
      limited = new Set(lim.hosts);
    }
  }
  const devices: string[] = [];
  for (const h of picked) {
    if (CONTROLLER.has(h)) dropped.push({ name: h, why: 'the controller is not a device' });
    else if (limited && !limited.has(h))
      dropped.push({ name: h, why: "outside the operation's limit" });
    else devices.push(h);
  }
  if (!devices.length)
    return refuse(
      dropped.length
        ? `None of the picked devices can run: ${dropped
            .map((d) => `${d.name} (${d.why})`)
            .slice(0, 3)
            .join(', ')}`
        : `None of the picked devices can run: ${listed(pickNames)} ${pickNames.length === 1 ? 'has' : 'have'} no hosts in ${input.inventoryName ?? 'the inventory'}`,
      'targets',
    );

  const limit = [...devices];
  if (controller.length) {
    // localhost in the limit lets the controller's plays run, and any other play that matches it.
    if (inv && !unknownable && inv.hosts.includes('localhost')) {
      for (const play of input.readings.flatMap((r) => r.plays)) {
        const names = named(play.hosts.replace(/:/g, ','));
        if (names.every((n) => CONTROLLER.has(n))) continue;
        const reaches = AFD_HOSTS.test(play.hosts)
          ? hostsOf(pickNames.join(','), inv).hosts.some((h) => CONTROLLER.has(h))
          : TEMPLATED.test(play.hosts) ||
            (() => {
              const got = hostsOf(names.join(','), inv);
              return got.patterns.length > 0 || got.hosts.some((h) => CONTROLLER.has(h));
            })();
        if (reaches)
          return refuse(
            `${play.at}: a play on ${short(play.hosts)} would run on localhost too, which ${input.inventoryName ?? 'the inventory'} has: name the devices in that play, or take localhost out of the inventory`,
          );
      }
    }
    limit.push('localhost');
  }
  return { ok: true, devices, limit, dropped };
}

/** The play names the generated code has: every other play is a wrapped playbook's own. */
export function generatedPlayNames(files: readonly { text: string }[]): Set<string> {
  const names = new Set<string>();
  for (const f of files) {
    const doc = parseDocument(f.text);
    const root = doc.contents;
    if (!isSeq(root)) continue;
    for (const item of root.items) {
      if (!isMap(item)) continue;
      const name = item.get('name');
      if (typeof name === 'string') names.add(name);
    }
  }
  return names;
}

/**
 * The devices a task of a wrapped playbook's own plays ran for (ok or failed, never skipped or
 * Gathering Facts), read from the run's events (JSON lines). `added`: hosts a task added at run time.
 * `skipped`: AFS-509: devices a task was there for and skipped with a word of its own, as Ansible
 * skips a command, a shell or a script in a check. A task its `when` left out says nothing.
 */
export function servedDevices(
  events: readonly string[],
  generated: ReadonlySet<string>,
): { served: Set<string>; added: string[]; skipped: Set<string> } {
  const served = new Set<string>();
  const skipped = new Set<string>();
  const added: string[] = [];
  for (const text of events) {
    let own = false;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let e: Record<string, unknown>;
      try {
        e = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (e.event === 'play') own = typeof e.name === 'string' && !generated.has(e.name);
      if (e.event !== 'result') continue;
      const host = e.added as { host?: unknown } | undefined;
      if (own && host && typeof host.host === 'string') added.push(host.host);
      if (!own || typeof e.host !== 'string') continue;
      if (e.task === 'Gathering Facts' || e.status === 'unreachable') continue;
      if (e.status === 'skipped') {
        // `no_log` hides the word: it may be a check's skip, so the task is not said to be missing.
        if ((e.out as { msg?: unknown } | undefined)?.msg || e.censored) skipped.add(e.host);
        continue;
      }
      served.add(e.host);
    }
  }
  return { served, added, skipped };
}

/** The words for a device a wrapped playbook did no work for. */
export const NOTHING_RAN = 'Nothing ran for this device';

/** AFS-509: the words for a device whose tasks a check run all skipped: neither good nor bad. */
export const NOT_CHECKED = 'not checked: a check run skips its tasks';

/**
 * A run's summary with the devices nothing ran for failed at the playbook step: off every port
 * they left by there and after it, on its `failed` port, said in the outcome.
 */
export function failUnserved(
  s: RunSummary,
  hosts: readonly string[],
  doc: Pick<FlowDocument, 'nodes' | 'edges'>,
  step: string,
  title: string,
): RunSummary {
  const off = new Set(hosts);
  const outcome = { ...s.outcome };
  for (const h of hosts) outcome[h] = NOTHING_RAN;
  const after = new Set<string>([step]);
  const walk = (level: Pick<FlowDocument, 'nodes' | 'edges'>): boolean => {
    if (!level.nodes.some((n) => n.id === step)) {
      return level.nodes.some(
        (n) => n.subflow && walk(n.subflow as Pick<FlowDocument, 'nodes' | 'edges'>),
      );
    }
    let grew = true;
    while (grew) {
      grew = false;
      for (const e of level.edges ?? [])
        if (after.has(e.from.node) && !after.has(e.to.node)) {
          after.add(e.to.node);
          grew = true;
        }
    }
    return true;
  };
  walk(doc);
  const nodes: RunSummary['nodes'] = {};
  for (const [id, ports] of Object.entries(s.nodes)) {
    if (!after.has(id)) {
      nodes[id] = ports;
      continue;
    }
    const kept: Record<string, string[]> = {};
    for (const [p, list] of Object.entries(ports)) {
      const rest = list.filter((h) => !off.has(h));
      if (rest.length) kept[p] = rest;
    }
    if (Object.keys(kept).length) nodes[id] = kept;
  }
  nodes[step] = { ...(nodes[step] ?? {}), failed: [...(nodes[step]?.failed ?? []), ...hosts] };
  const failures = [
    ...s.failures.filter((f) => !off.has(f.host)),
    ...hosts.map((host) => ({ host, node: step, task: title, msg: NOTHING_RAN })),
  ];
  return { ...s, outcome, nodes, failures };
}
