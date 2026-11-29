// AFS-225 (ADR-0040 §1): a project's inventory on the pages. Read from git at a commit, never from
// a checkout, with the designer's own code: `readInventory` reads what ansible.cfg (or the person)
// names, `inventoryModel` makes the tree with values already masked, and `planInventoryChanges`
// applies the `inventory` tool's ops to the files in memory, all or none. The server only feeds
// them the repository, keeps what the page sees free of secrets (the model masks values; the diff
// of a preview is masked here, line by line) and turns a plan into one commit (`saveFiles`).
import { maskedValue, secretName } from '@ansible-flow/core/inventory/edit';
import {
  type InventoryData,
  type InventoryFs,
  readInventory,
} from '@ansible-flow/core/inventory/files';
import { type InventoryModel, inventoryModel } from '@ansible-flow/core/inventory/model';
import { defaultInventory, newInventoryText } from '@ansible-flow/core/inventory/origins';
import {
  type InventoryChangeOp,
  type InventoryPlan,
  planInventoryChanges,
} from '@ansible-flow/core/inventory/plan';
import { inventoryCandidates } from '@ansible-flow/core/view/inventorySources';
import type { Git, TreeEntry } from '../projects/git';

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
}

/** The repository at a commit, with a plan's renames and writes over it (a preview's "after"). */
export class Overlay {
  private readonly files: Map<string, Held>;
  private reads = 0;

  constructor(
    private readonly git: Git,
    private readonly project: string,
    private readonly commit: string,
    tree: TreeEntry[],
  ) {
    this.files = new Map(tree.map((e) => [e.path, { mode: e.mode, size: e.size }]));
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
      });
  }

  async text(path: string): Promise<string | undefined> {
    const held = this.files.get(path);
    // A link may point anywhere, a big file is not an inventory: neither is read.
    if (!held || held.mode === '120000' || held.size > INVENTORY_MAX_FILE_BYTES) return undefined;
    if (held.text !== undefined) return held.text;
    if (++this.reads > INVENTORY_MAX_FILES) return undefined;
    const bytes = await this.git.read(this.project, this.commit, path).catch(() => undefined);
    held.text = bytes?.toString('utf8');
    return held.text;
  }

  /** The designer's file interface over this overlay. */
  fs(): InventoryFs {
    const clean = (p: string) => p.replace(/^\.\//, '').replace(/\/+$/, '');
    const isDir = (p: string) =>
      p === '' || [...this.files.keys()].some((f) => f.startsWith(`${p}/`));
    return {
      read: (path) => this.text(clean(path)),
      kind: async (path) => {
        const p = clean(path);
        return this.files.has(p) ? 'file' : isDir(p) ? 'dir' : undefined;
      },
      list: async (path) => {
        const p = clean(path);
        if (!isDir(p)) return undefined;
        const pre = p ? `${p}/` : '';
        const names = new Map<string, boolean>();
        for (const f of this.files.keys())
          if (f.startsWith(pre)) {
            const rest = f.slice(pre.length);
            const name = rest.split('/')[0] as string;
            names.set(name, (names.get(name) ?? false) || rest.includes('/'));
          }
        return [...names]
          .map(([name, dir]) => ({ name, dir }))
          .sort((a, b) => a.name.localeCompare(b.name));
      },
    };
  }
}

/** An inventory to choose: what ansible.cfg names, then the files that look like inventories. */
export interface InventoryChoice {
  path: string;
  /** ansible.cfg names it. */
  named?: boolean;
}

export interface InventoryView {
  /** The inventory shown, or none (the project has none). */
  inventory?: string;
  inventories: InventoryChoice[];
  model?: InventoryModel;
  /** Hosts' variables were left out (a large inventory): ask with `host` for one host's. */
  hostVarsLeftOut?: boolean;
}

const cleanPath = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');

/** The choices of a repository: ansible.cfg's first, then the launch form's guesses. */
export async function inventoryChoices(overlay: Overlay): Promise<InventoryChoice[]> {
  const cfg = (await overlay.text('ansible.cfg')) ?? '';
  const named = defaultInventory(cfg)
    .map(cleanPath)
    .filter((p) => p && !p.startsWith('/') && !p.startsWith('~') && !p.split('/').includes('..'));
  const out: InventoryChoice[] = named.map((path) => ({ path, named: true }));
  for (const path of inventoryCandidates(overlay.paths()))
    if (!out.some((c) => c.path === path)) out.push({ path });
  return out;
}

/** The one to start at: ansible.cfg's, else the only one, else the first. */
export const firstChoice = (choices: InventoryChoice[]): string | undefined =>
  (choices.find((c) => c.named) ?? choices[0])?.path;

/** No value of a masked variable reaches a page, whatever the model put beside it. */
function withoutMasked(model: InventoryModel): InventoryModel {
  const clean = <T extends { masked?: string; value?: unknown }>(v: T): T => {
    if (!v.masked) return v;
    const { value: _v, ...rest } = v;
    return rest as T;
  };
  return {
    ...model,
    groups: model.groups.map((g) => ({ ...g, vars: g.vars.map(clean) })),
    hosts: model.hosts.map((h) => (h.vars ? { ...h, vars: h.vars.map(clean) } : h)),
  };
}

/** The model of an inventory read from an overlay. */
export async function modelOf(
  overlay: Overlay,
  inventory: string,
  host?: string,
): Promise<{ data: InventoryData; model: InventoryModel; hostVarsLeftOut: boolean }> {
  const data = await readInventory(overlay.fs(), inventory);
  const overview = inventoryModel(data, { hostVars: false });
  const large = overview.hosts.length > INVENTORY_HOST_VARS_UP_TO;
  const model = large
    ? host
      ? inventoryModel(data, { hostVars: [host] })
      : overview
    : inventoryModel(data);
  return { data, model: withoutMasked(model), hostVarsLeftOut: large && !host };
}

/** The answer of GET …/inventory, kept per project, commit, inventory and host asked. */
export class Inventories {
  private readonly kept = new Map<string, Promise<InventoryView>>();

  constructor(private readonly git: Git) {}

  async overlay(project: string, commit: string): Promise<Overlay> {
    return new Overlay(this.git, project, commit, await this.git.tree(project, commit));
  }

  view(project: string, commit: string, asked?: string, host?: string): Promise<InventoryView> {
    const key = JSON.stringify([project, commit, asked ?? '', host ?? '']);
    const had = this.kept.get(key);
    if (had) {
      this.kept.delete(key);
      this.kept.set(key, had);
      return had;
    }
    const built = (async (): Promise<InventoryView> => {
      const overlay = await this.overlay(project, commit);
      const inventories = await inventoryChoices(overlay);
      const inventory = asked ? cleanPath(asked) : firstChoice(inventories);
      if (!inventory) return { inventories };
      const { model, hostVarsLeftOut } = await modelOf(overlay, inventory, host);
      return {
        inventory,
        inventories,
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

/** A line of a file, with any secret on it masked (a preview's diff reaches the page). */
export function maskLine(line: string): string {
  if (/\$ANSIBLE_VAULT/.test(line) || /^\s*[0-9a-f]{20,}\s*$/i.test(line))
    return line.replace(/\S.*$/, '(vaulted)');
  // YAML `key: value`, a list item's `- key: value` too.
  const yaml = /^(\s*(?:-\s+)?)(["']?)([^\s:"'#=]+)\2(\s*:\s+)(.+)$/.exec(line);
  if (yaml) {
    const [, lead, q, key, sep, value] = yaml as unknown as string[];
    const mask = maskedValue({
      key: key as string,
      ...(/^!vault\b/.test((value as string).trim()) ? { vaulted: true as const } : {}),
    });
    if (mask) return `${lead}${q}${key}${q}${sep}${mask}`;
    return line;
  }
  // INI `name=value`, one or several on a host's line.
  return line.replace(/([^\s=]+)=("[^"]*"|'[^']*'|\S+)/g, (all, key: string) =>
    secretName(key) ? `${key}=${maskedValue({ key }) ?? '(hidden)'}` : all,
  );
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

/** The lines that changed between two texts, with a little around them, masked. */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before === '' ? [] : before.replace(/\n$/, '').split('\n');
  const b = after === '' ? [] : after.replace(/\n$/, '').split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const ops: { type: DiffLine['type']; text: string }[] = [];
  if (midA.length * midB.length <= LCS_MAX * LCS_MAX && midA.length && midB.length) {
    // Longest common subsequence of the middle: small, since only the changed part is here.
    const n = midA.length;
    const m = midB.length;
    const table: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        (table[i] as Uint32Array)[j] =
          midA[i] === midB[j]
            ? ((table[i + 1] as Uint32Array)[j + 1] as number) + 1
            : Math.max(
                (table[i + 1] as Uint32Array)[j] as number,
                (table[i] as Uint32Array)[j + 1] as number,
              );
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        ops.push({ type: ' ', text: midA[i] as string });
        i++;
        j++;
      } else if (
        ((table[i + 1] as Uint32Array)[j] as number) >= ((table[i] as Uint32Array)[j + 1] as number)
      )
        ops.push({ type: '-', text: midA[i++] as string });
      else ops.push({ type: '+', text: midB[j++] as string });
    }
    while (i < n) ops.push({ type: '-', text: midA[i++] as string });
    while (j < m) ops.push({ type: '+', text: midB[j++] as string });
  } else {
    for (const text of midA) ops.push({ type: '-', text });
    for (const text of midB) ops.push({ type: '+', text });
  }
  const all: { type: DiffLine['type']; text: string }[] = [
    ...a.slice(0, start).map((text) => ({ type: ' ' as const, text })),
    ...ops,
    ...a.slice(endA).map((text) => ({ type: ' ' as const, text })),
  ];
  // Line numbers of the file after, and only the changes with a little around them.
  const out: DiffLine[] = [];
  let after_ = 0;
  const near = all.map((l) => l.type !== ' ');
  for (let k = 0; k < all.length; k++) {
    const l = all[k] as { type: DiffLine['type']; text: string };
    if (l.type !== '-') after_++;
    let shown = l.type !== ' ';
    for (let d = 1; !shown && d <= CONTEXT; d++) shown = !!near[k - d] || !!near[k + d];
    if (shown)
      out.push({
        type: l.type,
        text: maskLine(l.text),
        ...(l.type !== '-' ? { line: after_ } : {}),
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
      lines: lineDiff(was ?? '', w.text),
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
 * overlay holds the files as they would be after.
 */
export async function planAt(
  inventories: Inventories,
  project: string,
  commit: string,
  inventory: string,
  ops: InventoryChangeOp[],
  create = false,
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
  } else if (!ops.length) throw new InventoryRefused('invalid', 'There is nothing to save');
  // The ops work on the inventory as it is with the new file in it.
  const work = await inventories.overlay(project, commit);
  work.apply(before);
  const data = await readInventory(work.fs(), cleanPath(inventory));
  if (!data.texts.length && ops.length)
    throw new InventoryRefused(
      'refused',
      `${cleanPath(inventory)} has no static YAML or INI file to change here`,
    );
  const planned = ops.length
    ? planInventoryChanges(data, ops)
    : { writes: [], renames: [], lines: [] };
  if ('error' in planned) throw new InventoryRefused('refused', planned.error, planned.choose);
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
  return { overlay, plan, ...(created ? { created } : {}) };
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
