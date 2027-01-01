// AFS-225 (ADR-0040 §1): a project's inventory on the pages. Read from git at a commit, never from
// a checkout, with the designer's own code: `readInventory` reads what ansible.cfg (or the person)
// names, `inventoryModel` makes the tree with values already masked, and `planInventoryChanges`
// applies the `inventory` tool's ops to the files in memory, all or none. The server only feeds
// them the repository, keeps what the page sees free of secrets (the model masks values; the diff
// of a preview is masked here, line by line) and turns a plan into one commit (`saveFiles`).
import { isUtf8 } from 'node:buffer';
import {
  type InventoryData,
  type InventoryFs,
  readInventory,
} from '@ansible-flow/core/inventory/files';
import {
  type InventoryModel,
  inventoryModel,
  type ModelVar,
} from '@ansible-flow/core/inventory/model';
import { newInventoryText } from '@ansible-flow/core/inventory/origins';
import {
  type InventoryChangeOp,
  type InventoryPlan,
  pathBefore,
} from '@ansible-flow/core/inventory/plan';
import { inventoryCandidates } from '@ansible-flow/core/view/inventorySources';
import type { Git, TreeEntry } from '../projects/git';
import { treeReader } from '../projects/treeReader';
import { asShown, readNamed, stopsAt } from './ansibleNames';
import { CFG, cfgNaming, cfgSettings, inventoriesNamed } from './cfg';
import { rootInventories } from './found';
import { brokenLine, type HiddenAt, hasSecretWord, hiddenByAnchor, maskText } from './mask';
import { rangeProblems } from './ranges';
import type { Said } from './reads';
import { LINK, linkReader, type RepoFs, repoFs } from './repoFs';
import {
  NAME_MASK,
  namedSecret,
  secretInLine,
  secretInText,
  secretLooking,
  VALUE_MASK,
  VAULT_MASK,
} from './secretNames';
import { unusedCredentials } from './unusedCredential';
import { planWithVaulted } from './vaulted';

export { maskText } from './mask';

/** Ops in one save (ADR-0040 §1). */
export const INVENTORY_MAX_OPS = 200;
/** A file larger than this is not read, so not changed here. */
export const INVENTORY_MAX_FILE_BYTES = 1024 * 1024;
/** Files read for one inventory, at most (the variable index's limit). */
export const INVENTORY_MAX_FILES = 400;
/** Past this many hosts the answer leaves hosts' variables out; the page asks for one host's. */
export const INVENTORY_HOST_VARS_UP_TO = 2000;
/** Answers kept, the least recently asked for going first. */
const KEPT = 64;

export class InventoryRefused extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'refused',
    message: string,
    /** For an add_group several files could hold: the files to pick from. */
    readonly choose?: string[],
  ) {
    super(message);
    this.name = 'InventoryRefused';
  }
}

/** One file of the repository as the inventory code reads it: in git, or written by a plan. */
interface Held {
  mode: string;
  size: number;
  text?: string;
  /** AFS-569: where the commit has it: a file a plan renames is read from its old place. */
  at: string;
}

/** The repository at a commit, with a plan's renames and writes over it (a preview's "after"). */
export class Overlay {
  private readonly files: Map<string, Held>;
  private reads = 0;
  /** A file of the commit could not be read just now: what is said of it may be another next time. */
  failed = false;
  /** The files read whose bytes are not UTF-8. */
  private readonly lossy = new Set<Held>();
  private readonly read: (path: string) => Promise<Buffer | undefined>;

  constructor(git: Git, project: string, commit: string, tree: TreeEntry[]) {
    this.read = treeReader(git, project, commit, tree);
    this.files = new Map(tree.map((e) => [e.path, { mode: e.mode, size: e.size, at: e.path }]));
  }

  has(path: string): boolean {
    return this.files.has(path);
  }

  paths(): string[] {
    return [...this.files.keys()];
  }

  /** A plan applied: its renames (files or folders), then its writes. */
  apply(plan: Pick<InventoryPlan, 'writes' | 'renames'>): void {
    for (const [from, to] of plan.renames)
      for (const [path, held] of [...this.files])
        if (path === from || path.startsWith(`${from}/`)) {
          this.files.delete(path);
          this.files.set(to + path.slice(from.length), held);
        }
    for (const w of plan.writes)
      this.files.set(w.path, {
        mode: this.files.get(w.path)?.mode ?? '100644',
        size: Buffer.byteLength(w.text),
        text: w.text,
        at: w.path,
      });
  }

  /** Where a path leads in the end when a link is on its way: such a file is changed there. */
  async behind(path: string): Promise<string | undefined> {
    const at = await linkReader(
      (p) => this.files.get(p)?.mode,
      (p) => this.target(p),
    )(path);
    return 'why' in at || at.path !== path ? ('why' in at ? path : at.path) : undefined;
  }

  private async target(link: string): Promise<string | undefined> {
    const bytes = await this.read(this.files.get(link)?.at ?? link).catch(() => undefined);
    if (!bytes) this.failed = true;
    return bytes?.toString('utf8');
  }

  async text(path: string): Promise<string | undefined> {
    const held = this.files.get(path);
    // A link may point anywhere, a big file is not an inventory: neither is read.
    if (!held || held.mode === LINK || held.size > INVENTORY_MAX_FILE_BYTES) return undefined;
    if (held.text !== undefined) return held.text;
    if (++this.reads > INVENTORY_MAX_FILES) return undefined;
    const bytes = await this.read(held.at).catch(() => undefined);
    if (!bytes) this.failed = true;
    held.text = bytes?.toString('utf8');
    if (bytes && !isUtf8(bytes)) this.lossy.add(held);
    return held.text;
  }

  /**
   * AFS-503: the read files a plan writes that are not UTF-8: written back from their text, every
   * other byte in them would be lost.
   */
  notUtf8(plan: Pick<InventoryPlan, 'writes' | 'renames'>): string[] {
    const before = (path: string) => {
      const move = plan.renames.find(([, to]) => path === to || path.startsWith(`${to}/`));
      return move ? move[0] + path.slice(move[1].length) : path;
    };
    return plan.writes
      .flatMap((w) => [w.path, before(w.path)])
      .filter((path, i, all) => {
        const held = this.files.get(path);
        return !!held && this.lossy.has(held) && all.indexOf(path) === i;
      });
  }

  /** The designer's file interface over this overlay. */
  fs(): RepoFs {
    return repoFs(
      this.files,
      (path) => (this.files.get(path)?.mode === LINK ? this.target(path) : this.text(path)),
      INVENTORY_MAX_FILE_BYTES,
    );
  }
}

/**
 * An inventory to choose: what ansible.cfg names, what operations use, then the files
 * that look like inventories.
 */
export interface InventoryChoice {
  path: string;
  /** ansible.cfg names it. */
  named?: boolean;
  /** ansible.cfg names several: this choice is all of them together, as a run without one reads. */
  all?: string[];
  /** AFS-308: the operations of the project that run with it, by name. */
  usedBy?: string[];
}

/** An operation's inventory, by the configuration's name. */
export interface UsedInventory {
  path: string;
  config: string;
}

export interface InventoryView {
  /** The inventory shown, or none (the project has none). */
  inventory?: string;
  inventories: InventoryChoice[];
  /** AFS-601: what ansible.cfg names when none of it is in the repository (/etc/ansible/hosts). */
  namedOutside?: string[];
  model?: InventoryModel;
  /** Hosts' variables were left out (a large inventory): ask with `host` for one host's. */
  hostVarsLeftOut?: boolean;
}

const cleanPath = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');

/** The choice of all that ansible.cfg names: the path of that file, which is no inventory itself. */
export const CFG_CHOICE = 'ansible.cfg';
/** What the designer's code takes for a choice: nothing is what ansible.cfg names. */
export const settingOf = (inventory: string) => (inventory === CFG_CHOICE ? '' : inventory);

const inRepo = (p: string) =>
  !!p && !p.startsWith('/') && !p.startsWith('~') && !p.split('/').includes('..');

/**
 * The choices of a repository: ansible.cfg's first, then those operations use (that
 * the commit has), then the launch form's guesses, then root INI and YAML files that read as an
 * inventory (AFS-308).
 */
export async function inventoryChoices(
  overlay: Overlay,
  used: readonly UsedInventory[] = [],
): Promise<InventoryChoice[]> {
  const cfg = (await overlay.text(CFG)) ?? '';
  const names = inventoriesNamed(cfg).map(cleanPath);
  const named = names.filter(inRepo);
  const out: InventoryChoice[] = named.map((path) => ({ path, named: true }));
  if (named.length && names.length > 1) out.unshift({ path: CFG_CHOICE, named: true, all: names });
  const add = (path: string) => {
    let choice = out.find((c) => c.path === path);
    if (!choice) {
      choice = { path };
      out.push(choice);
    }
    return choice;
  };
  const fs = overlay.fs();
  for (const u of used) {
    const path = cleanPath(u.path);
    if (!inRepo(path) || !(await fs.kind(path))) continue;
    const choice = add(path);
    if (!choice.usedBy?.includes(u.config)) choice.usedBy = [...(choice.usedBy ?? []), u.config];
  }
  for (const path of inventoryCandidates(overlay.paths())) add(path);
  for (const path of await rootInventories(overlay.paths(), (p) => overlay.text(p))) add(path);
  return out;
}

/** The one to start at: ansible.cfg's (all of them together), else one a configuration uses, else the first. */
export const firstChoice = (choices: InventoryChoice[]): string | undefined =>
  (choices.find((c) => c.named) ?? choices.find((c) => c.usedBy) ?? choices[0])?.path;

/** No value of a masked variable reaches a page, whatever the model put beside it. */
function withoutMasked(model: InventoryModel, hiddenAt: HiddenAt): InventoryModel {
  const clean = (v: ModelVar): ModelVar => {
    if (brokenLine(v.key, v.file)) {
      const { value: _v, ...rest } = v;
      return { ...rest, key: VALUE_MASK, text: VALUE_MASK, masked: VALUE_MASK };
    }
    if (v.masked) {
      const { value: _v, ...rest } = v;
      return rest;
    }
    // AFS-225 review: the designer masks a variable by its own name; a mapping or list under
    // another name (`creds: {password: …}`) keeps its secrets inside. Such a value is masked
    // as a whole: shown with its secrets hidden, and not editable in place (Replace or Remove).
    // AFS-488: names the designer does not know (`ansible_ssh_pass`) are masked here.
    const named = secretLooking(v.key) || hiddenAt(v.file, v.line, v.key);
    const deep = named ? { value: NAME_MASK, changed: true } : deepMasked(v.value);
    if (!deep.changed) return v;
    const { value: _v, ...rest } = v;
    const text = typeof deep.value === 'string' ? deep.value : JSON.stringify(deep.value);
    return {
      ...rest,
      text: text.length > 200 ? `${text.slice(0, 199)}…` : text,
      masked: named ? NAME_MASK : VALUE_MASK,
    };
  };
  return {
    ...model,
    groups: model.groups.map((g) => ({ ...g, vars: g.vars.map(clean) })),
    hosts: model.hosts.map((h) => (h.vars ? { ...h, vars: h.vars.map(clean) } : h)),
  };
}

/**
 * AFS-488: Ansible's refusal of a host with a value names the value: not a secret one. AFS-505: nor
 * do the refusals of an INI line quote one that has a secret (`texts`: the files they are of).
 */
export function withoutSecret<T extends { message: string; file?: string; line?: number }>(
  problem: T,
  texts: readonly { path: string; text: string }[] = [],
): T {
  const ini = /: a variable is written name=value$/.test(problem.message)
    ? 'A line without "=": a variable is written name=value'
    : /^(\S+): ".*" is not name=value \(/s.exec(problem.message)?.[1];
  if (ini) {
    const line = texts.find((t) => t.path === problem.file)?.text.split(/\r?\n/)[
      problem.line ?? -1
    ];
    // Not found: the message is all there is to tell by.
    const seen = line ?? problem.message;
    if (!secretInLine(seen) && !hasSecretWord(seen)) return problem;
    return {
      ...problem,
      message: ini.startsWith('A line')
        ? ini
        : `${ini}: a word on its line is not name=value (a host's address is written ansible_host=192.0.2.10)`,
    };
  }
  const said = /^(.+?) has the value (.*?): a host's variables/s.exec(problem.message);
  if (!said || !(secretLooking(said[1] as string) || secretInText(said[2] as string)))
    return problem;
  return {
    ...problem,
    message: `${said[1]} has a value: a host's variables go under it, on the next line, indented`,
  };
}

/** A value with the secrets inside it masked: secret-looking names at any depth, secret text. */
export function deepMasked(value: unknown): { value: unknown; changed: boolean } {
  let changed = false;
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      const mask = secretInText(v);
      if (mask) changed = true;
      return mask ?? v;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const named = namedSecret(v);
      return Object.fromEntries(
        Object.entries(v).map(([k, inner]) => {
          if (!secretLooking(k) && !(named && k === 'value')) return [k, walk(inner)];
          changed = true;
          return [
            k,
            typeof inner === 'string' && inner.includes('$ANSIBLE_VAULT') ? VAULT_MASK : NAME_MASK,
          ];
        }),
      );
    }
    return v;
  };
  const out = walk(value);
  return { value: out, changed };
}

/** The model of an inventory read from an overlay. */
export async function modelOf(
  overlay: Overlay,
  inventory: string,
  host?: string,
): Promise<{ data: InventoryData; model: InventoryModel; hostVarsLeftOut: boolean }> {
  return modelOfFs(overlay.fs(), settingOf(inventory), host, unusedCredentials);
}

/** AFS-424: the same, of any files (a workspace inventory's one file in memory). */
export async function modelOfFs(
  fs: InventoryFs,
  inventory: string,
  host?: string,
  /** What else there is to say of its files. */
  notes?: (files: { path: string; text: string }[]) => Said[],
): Promise<{ data: InventoryData; model: InventoryModel; hostVarsLeftOut: boolean }> {
  const { read, strict } = await readNamed(fs, inventory);
  const named = asShown(read, strict);
  const problems: Said[] = [
    ...named.problems,
    ...rangeProblems(read.texts, named.problems),
    ...(notes?.([...read.texts, ...read.varFiles]) ?? []),
  ];
  const data = { ...named, problems: problems.map((p) => withoutSecret(p, read.texts)) };
  const overview = inventoryModel(data, { hostVars: false });
  const large = overview.hosts.length > INVENTORY_HOST_VARS_UP_TO;
  const model = large
    ? host
      ? inventoryModel(data, { hostVars: [host] })
      : overview
    : inventoryModel(data);
  return {
    // A change is made in the files as they are.
    data: { ...data, texts: read.texts },
    model: await withReasons(
      withoutMasked(model, hiddenByAnchor([...data.texts, ...data.varFiles])),
      fs as Partial<RepoFs>,
    ),
    hostVarsLeftOut: large && !host,
  };
}

/** Why a source was not read, in the words of who tried, not the designer's one guess. */
async function withReasons(model: InventoryModel, fs: Partial<RepoFs>): Promise<InventoryModel> {
  if (!fs.why) return model;
  return {
    ...model,
    sources: model.sources.map((s) => {
      const why = fs.why?.(s.path);
      return why
        ? {
            ...s,
            changeable: false,
            reason: `${why}: it could not be read here. Its hosts are known when a run starts.`,
          }
        : s;
    }),
  };
}

/**
 * AFS-569: why a run with this inventory will not start: the first line at which Ansible
 * stops reading one of its files (2.19 to 2.21), leaving out the hosts and variables after it.
 * Empty `inventory`: what ansible.cfg names.
 */
export async function refusedInventory(
  fs: InventoryFs,
  inventory: string,
): Promise<string | undefined> {
  const read = await readNamed(fs, inventory);
  const first = stopsAt(read);
  if (!first) return undefined;
  return `${first.file}, line ${first.line + 1}: ${withoutSecret(first, read.read.texts).message}`;
}

/** The answer of GET …/inventory, kept per project, commit, inventory and host asked. */
export class Inventories {
  private readonly kept = new Map<string, Promise<InventoryView>>();

  constructor(private readonly git: Git) {}

  async overlay(project: string, commit: string): Promise<Overlay> {
    return new Overlay(this.git, project, commit, await this.git.tree(project, commit));
  }

  view(
    project: string,
    commit: string,
    asked?: string,
    host?: string,
    used: readonly UsedInventory[] = [],
  ): Promise<InventoryView> {
    const key = JSON.stringify([project, commit, asked ?? '', host ?? '', used]);
    const had = this.kept.get(key);
    if (had) {
      this.kept.delete(key);
      this.kept.set(key, had);
      return had;
    }
    const built = (async (): Promise<InventoryView> => {
      const overlay = await this.overlay(project, commit);
      const inventories = await inventoryChoices(overlay, used);
      const inventory = asked ? cleanPath(asked) : firstChoice(inventories);
      const names = inventoriesNamed((await overlay.text(CFG)) ?? '');
      const outside =
        names.length && !inventories.some((c) => c.named) ? { namedOutside: names } : {};
      if (!inventory) return { inventories, ...outside };
      const { model, hostVarsLeftOut } = await modelOf(overlay, inventory, host);
      return {
        inventory,
        inventories,
        ...outside,
        model,
        ...(hostVarsLeftOut ? { hostVarsLeftOut: true } : {}),
      };
    })();
    this.kept.set(key, built);
    built.catch(() => this.kept.delete(key));
    while (this.kept.size > KEPT) this.kept.delete(this.kept.keys().next().value as string);
    return built;
  }
}

const OPS = new Set([
  'add_host',
  'remove_host',
  'rename_host',
  'move_host',
  'add_group',
  'remove_group',
  'rename_group',
  'move_group',
  'set_var',
  'remove_var',
]);
const NAMES = ['host', 'group', 'to', 'from', 'parent', 'file', 'key'] as const;

/** The ops a request sends, checked for shape (the planner checks the rest, with its words). */
export function checkedOps(raw: unknown): InventoryChangeOp[] {
  if (!Array.isArray(raw)) throw new InventoryRefused('invalid', 'ops is a list of changes');
  if (raw.length > INVENTORY_MAX_OPS)
    throw new InventoryRefused('invalid', `More than ${INVENTORY_MAX_OPS} changes in one save`);
  return raw.map((op, i) => {
    if (!op || typeof op !== 'object' || !OPS.has((op as { op?: string }).op ?? ''))
      throw new InventoryRefused('invalid', `Change ${i + 1} is not an inventory op`);
    const o = op as Record<string, unknown>;
    for (const name of NAMES)
      if (
        o[name] !== undefined &&
        (typeof o[name] !== 'string' || (o[name] as string).length > 500)
      )
        throw new InventoryRefused('invalid', `Change ${i + 1}: ${name} is not a name`);
    if (o.where !== undefined && o.where !== 'file' && o.where !== 'inventory')
      throw new InventoryRefused('invalid', `Change ${i + 1}: where is file or inventory`);
    return o as InventoryChangeOp;
  });
}

/** The names an op is about, for the audit: never its value. */
export function opNames(op: InventoryChangeOp): string {
  const o = op as Record<string, unknown>;
  return [
    op.op,
    ...NAMES.filter((n) => typeof o[n] === 'string').map((n) => `${n}=${o[n] as string}`),
  ].join(' ');
}

/** A line of a diff: kept (` `), taken out (`-`) or put in (`+`); `line` one-based, after. */
export interface DiffLine {
  type: ' ' | '-' | '+';
  text: string;
  line?: number;
}

export interface FileDiff {
  path: string;
  /** The file was renamed from here (a host's or group's variables file). */
  from?: string;
  added?: boolean;
  lines: DiffLine[];
}

/** Lines past which a middle part is shown as taken out and put in, without a closer look. */
const LCS_MAX = 2000;
const CONTEXT = 2;

/**
 * The lines that changed between two texts, with a little around them. Compared as written, shown
 * as each whole file masks them (`maskText`), context lines too. `path`: what the file is.
 */
export function lineDiff(before: string, after: string, path = ''): DiffLine[] {
  const a = before === '' ? [] : before.replace(/\n$/, '').split('\n');
  const b = after === '' ? [] : after.replace(/\n$/, '').split('\n');
  const shownA = maskText(before, path);
  const shownB = maskText(after, path);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  /** Each line of the diff by its place in `a` (taken out) or in `b` (kept, put in). */
  type Step = { type: DiffLine['type']; at: number };
  const ops: Step[] = [];
  const n = endA - start;
  const m = endB - start;
  if (n && m && n * m <= LCS_MAX * LCS_MAX) {
    // Longest common subsequence of the middle: small, since only the changed part is here.
    const table: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    const cell = (i: number, j: number) => (table[i] as Uint32Array)[j] as number;
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        (table[i] as Uint32Array)[j] =
          a[start + i] === b[start + j]
            ? cell(i + 1, j + 1) + 1
            : Math.max(cell(i + 1, j), cell(i, j + 1));
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[start + i] === b[start + j]) {
        ops.push({ type: ' ', at: start + j });
        i++;
        j++;
      } else if (cell(i + 1, j) >= cell(i, j + 1)) ops.push({ type: '-', at: start + i++ });
      else ops.push({ type: '+', at: start + j++ });
    }
    while (i < n) ops.push({ type: '-', at: start + i++ });
    while (j < m) ops.push({ type: '+', at: start + j++ });
  } else {
    for (let i = 0; i < n; i++) ops.push({ type: '-', at: start + i });
    for (let j = 0; j < m; j++) ops.push({ type: '+', at: start + j });
  }
  const all: Step[] = [
    ...Array.from({ length: start }, (_, k) => ({ type: ' ' as const, at: k })),
    ...ops,
    ...Array.from({ length: b.length - endB }, (_, k) => ({ type: ' ' as const, at: endB + k })),
  ];
  // Line numbers of the file after, and only the changes with a little around them.
  const out: DiffLine[] = [];
  const near = all.map((l) => l.type !== ' ');
  for (let k = 0; k < all.length; k++) {
    const l = all[k] as Step;
    let shown = l.type !== ' ';
    for (let d = 1; !shown && d <= CONTEXT; d++) shown = !!near[k - d] || !!near[k + d];
    if (shown)
      out.push({
        type: l.type,
        text: (l.type === '-' ? shownA[l.at] : shownB[l.at]) as string,
        ...(l.type !== '-' ? { line: l.at + 1 } : {}),
      });
  }
  return out;
}

/** What a plan does to each file, as the server would write it, masked. */
export async function planDiffs(overlay: Overlay, plan: InventoryPlan): Promise<FileDiff[]> {
  const renamedFrom = new Map<string, string>();
  for (const [from, to] of plan.renames) {
    if (overlay.has(from)) renamedFrom.set(to, from);
    else
      for (const p of overlay.paths())
        if (p.startsWith(`${from}/`)) renamedFrom.set(to + p.slice(from.length), p);
  }
  const out: FileDiff[] = [];
  for (const w of plan.writes) {
    const from = renamedFrom.get(w.path);
    const was = from ? await overlay.text(from) : await overlay.text(w.path);
    out.push({
      path: w.path,
      ...(from ? { from } : {}),
      ...(was === undefined ? { added: true } : {}),
      lines: lineDiff(was ?? '', w.text, w.path),
    });
  }
  // A rename with no write: the file moves as it is.
  for (const [to, from] of renamedFrom)
    if (!plan.writes.some((w) => w.path === to)) out.push({ path: to, from, lines: [] });
  return out;
}

/** A path for a new inventory: inside the repository, a YAML file. */
export function newInventoryPath(raw: string): string {
  const path = cleanPath(String(raw ?? ''));
  if (!path || path.startsWith('/') || /^[A-Za-z]:/.test(path) || path.split('/').includes('..'))
    throw new InventoryRefused('invalid', 'The new inventory is a path inside the project');
  if (path.split('/').some((p) => p.toLowerCase() === '.git'))
    throw new InventoryRefused('invalid', 'The new inventory cannot be in a .git folder');
  if (!/\.ya?ml$/i.test(path))
    throw new InventoryRefused('invalid', 'A new inventory is a YAML file: name it .yml or .yaml');
  return path;
}

export interface PlannedChanges {
  overlay: Overlay;
  plan: InventoryPlan;
  /** A new inventory file the change set starts with. */
  created?: string;
}

/**
 * The ops applied at `commit` to `inventory` (a new one first when `create`), or why not. The
 * overlay holds the files as they would be after. AFS-601: an ansible.cfg that names no inventory
 * names this one after, in the same commit; with `makeDefault` it does whatever it named before.
 */
export async function planAt(
  inventories: Inventories,
  project: string,
  commit: string,
  inventory: string,
  ops: InventoryChangeOp[],
  create = false,
  makeDefault = false,
): Promise<PlannedChanges> {
  const overlay = await inventories.overlay(project, commit);
  let created: string | undefined;
  const before: InventoryPlan = { writes: [], renames: [], lines: [] };
  if (create) {
    created = newInventoryPath(inventory);
    if (overlay.has(created) || (await overlay.fs().kind(created)))
      throw new InventoryRefused('refused', `${created} is there already: choose it instead`);
    before.writes.push({ path: created, text: newInventoryText() });
    before.lines.push(`Made a new inventory, ${created}.`);
  } else if (!ops.length && !makeDefault)
    throw new InventoryRefused('invalid', 'There is nothing to save');
  // The ops work on the inventory as it is with the new file in it.
  const work = await inventories.overlay(project, commit);
  work.apply(before);
  const data = await readInventory(work.fs(), settingOf(cleanPath(inventory)));
  if (!data.texts.length && ops.length)
    throw new InventoryRefused(
      'refused',
      `${cleanPath(inventory)} has no static YAML or INI file to change here`,
    );
  const planned = ops.length ? planWithVaulted(data, ops) : { writes: [], renames: [], lines: [] };
  if ('error' in planned) throw new InventoryRefused('refused', planned.error, planned.choose);
  for (const path of [
    ...planned.writes.map((w) => pathBefore(w.path, planned.renames)),
    ...planned.renames.map(([from]) => from),
  ]) {
    const behind = await work.behind(path);
    if (behind)
      throw new InventoryRefused(
        'refused',
        behind === path
          ? `${path} is behind a link that cannot be followed here: change it on the Files tab. Nothing was changed.`
          : `${path} is a link to ${behind}: choose that inventory, or change the file on the Files tab. Nothing was changed.`,
      );
  }
  const unsafe = await unsafeWrite(work, data, planned);
  if (unsafe) throw new InventoryRefused('refused', `${unsafe}. Nothing was changed.`);
  const lossy = work.notUtf8(planned);
  if (lossy.length)
    throw new InventoryRefused(
      'refused',
      `${lossy.join(', ')} ${lossy.length === 1 ? 'is' : 'are'} not UTF-8 text: a change here would damage other characters. Save it as UTF-8 first`,
    );
  // The new file's text, changed by the ops, is one write.
  const writes = [
    ...before.writes.filter((w) => !planned.writes.some((p) => p.path === w.path)),
    ...planned.writes,
  ];
  const plan: InventoryPlan = {
    writes,
    renames: planned.renames,
    lines: [...before.lines, ...planned.lines],
  };
  work.apply(planned);
  const named = await namedAfter(work, created ?? cleanPath(inventory), makeDefault);
  if (named) {
    plan.writes.push(named);
    plan.lines.push(
      `Named ${created ?? cleanPath(inventory)} in ansible.cfg, for runs that name none.`,
    );
    // Not in the plan otherwise, and it can be what the runs went by until now.
    if (!work.has(CFG))
      plan.lines.push(
        "Runs no longer read an ansible.cfg or hosts file of the image's own /etc/ansible.",
      );
  }
  return { overlay, plan, ...(created ? { created } : {}) };
}

/**
 * AFS-601: the ansible.cfg that names `inventory`, or undefined when it stays as it is. Asked for
 * (`must`), a file that cannot be changed is a refusal; on its own accord it is left alone.
 */
async function namedAfter(
  work: Overlay,
  inventory: string,
  must: boolean,
): Promise<{ path: string; text: string } | undefined> {
  const refuse = (why: string) => {
    if (must) throw new InventoryRefused('refused', `${why}. Nothing was changed.`);
    return undefined;
  };
  if (must && (inventory === CFG || !inRepo(inventory) || !(await work.fs().kind(inventory))))
    return refuse(`There is no inventory ${inventory} in the project`);
  if (must && /\.(md|rst|flow\.ya?ml|scenarios\.ya?ml)$/i.test(inventory))
    return refuse(`${inventory} is not an inventory`);
  const there = work.has(CFG);
  const text = there ? await work.text(CFG) : '';
  if (text === undefined || work.notUtf8({ writes: [{ path: CFG, text: '' }], renames: [] }).length)
    return refuse('ansible.cfg is a link, too large or not UTF-8 text: change it on the Files tab');
  // Named in any way Ansible reads, or a file it refuses: not this save's to change.
  if (!must && (!cfgSettings(text) || inventoriesNamed(text).length)) return undefined;
  const next = cfgNaming(text, inventory);
  if (next === undefined)
    return refuse(`${inventory} cannot be written to ansible.cfg here: change it on the Files tab`);
  return { path: CFG, text: next };
}

/**
 * Why a plan's write is not done: a file that is there and was not read (a link, too large, one of
 * too many) would be replaced by the one variable, and a new variables file beside a file or a
 * folder with the bare name would never be read by Ansible.
 */
async function unsafeWrite(
  work: Overlay,
  data: InventoryData,
  plan: Pick<InventoryPlan, 'writes' | 'renames'>,
): Promise<string | undefined> {
  const read = new Set([...data.texts, ...data.varFiles].map((f) => f.path));
  for (const w of plan.writes) {
    const path = pathBefore(w.path, plan.renames);
    if (read.has(path)) continue;
    const parts = path.split('/');
    const there = parts.map((_, i) => parts.slice(0, i + 1).join('/')).find((p) => work.has(p));
    if (there)
      return `${there} was not read here (a link, too large, or one of too many files), so it is not written over: change it on the Files tab`;
    const bare = path.replace(/\.ya?ml$/, '');
    if (
      /^(host|group)_vars$/.test(parts.at(-2) ?? '') &&
      bare !== path &&
      (await work.fs().kind(bare))
    )
      return `Ansible reads ${bare} and not ${path} beside it: change it on the Files tab`;
  }
  return undefined;
}

/** The commit message when the person wrote none: the change lines, the first as the subject. */
export function inventoryMessage(lines: string[]): string {
  const short = lines.map((l) => l.replace(/\.$/, '').replace(/^./, (c) => c.toLowerCase()));
  if (lines.length === 1) return `Inventory: ${short[0]}`;
  const joined = `Inventory: ${short.join('; ')}`;
  const subject =
    joined.length <= 72 ? joined : `Inventory: ${short[0]} and ${lines.length - 1} more`;
  return `${subject}\n\n${lines.join('\n')}`;
}
