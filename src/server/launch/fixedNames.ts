// AFS-573: the values a name of a file can have before the run: `os/{{ net_os }}.yml` with a `net_os`
// that the inventory, or the code itself, gives as plain text. Every value a device of the run may
// have counts, whichever wins, so each file it can be is read. Undefined: only the run knows.
import { groupHosts, type InventoryNames } from '../actions/store';
import { dataOf, masked, piecesOf } from './jinja';
import type { Assigned } from './ways';

type Defs = NonNullable<InventoryNames['defs']>;

/** What the names of files are worked out from. */
export interface Fixed {
  defs: Defs;
  /** The devices of the run; more than those is no harm. */
  hosts: readonly string[];
  groups: InventoryNames['groups'];
  /** What the code gives a value to. */
  sets?: Assigned;
  /** A `group_by` may put a device into any group: the variables of all of them count then. */
  moves?: boolean;
}

/** Names with values of their own where a file is named: one, or one for each turn of a loop. */
export type Own = Record<string, string | string[]>;

/** A file named by a template, with the names it was read by: asked once more when all is known. */
export interface NamedFile {
  text: string;
  values: string[];
  /** The folders Ansible itself names there, and the turns of its loop. */
  own: Own;
  /** AFS-573: named by what a device is: `values` are all the files of the commit it can be. */
  facts?: true;
  /** What names it, and where, in words. */
  why: string;
}

/** Whether a variable written here is one of this host's. */
export const givenTo = (
  scope: Defs[string][number]['scope'],
  host: string,
  groups: InventoryNames['groups'],
) =>
  scope.kind === 'host'
    ? scope.host === host
    : !scope.group ||
      scope.group === 'all' ||
      (groupHosts(groups, scope.group) ?? []).includes(host);

/** The devices of a static inventory a run is for; undefined: its variables are not all known. */
export function fixedFor(
  names: InventoryNames | undefined,
  defs: Defs,
  hosts: readonly string[] | undefined,
  moves = false,
): Fixed | undefined {
  if (!names || names.dynamic || names.cut) return undefined;
  return { defs, hosts: hosts ?? names.hosts, groups: names.groups, moves };
}

/** The connections Ansible has: one that a play names is written there, as the default is nowhere. */
const KINDS = 'ssh smart paramiko paramiko_ssh local network_cli netconf httpapi winrm psrp docker';
export const CONNECTIONS = KINDS.split(' ').flatMap((k) => [
  k,
  `ansible.builtin.${k}`,
  `ansible.netcommon.${k}`,
]);

const MOST = 60;
const TEXT = /^\s*(?:'([^'\\]*)'|"([^"\\]*)")\s*$/;
const textOf = (code: string) => {
  const m = TEXT.exec(code);
  return m ? (m[1] ?? m[2]) : undefined;
};

/** The parts of an expression between these signs; undefined: some stand in brackets. */
function cut(code: string, sign: RegExp): string[] {
  const mask = masked(code);
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < mask.length; i++) {
    const c = mask[i] as string;
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (!depth && sign.test(c)) {
      out.push(code.slice(from, i));
      from = i + 1;
    }
  }
  out.push(code.slice(from));
  return out;
}

/** A list only on its way through the filters: `split('.') | last`. */
type Value = string | string[];

/** Cuts a text as Python does. */
const split = (value: string, at?: string) =>
  at ? value.split(at) : value.trim() ? value.trim().split(/\s+/) : [];

/** What a filter makes of a value; undefined: not known here. */
function filtered(value: Value, filter: string): Value | undefined {
  const [, name = '', given = ''] =
    /^\s*(?:ansible\.builtin\.)?(\w+)\s*(?:\((.*)\))?\s*$/s.exec(filter) ?? [];
  const args = given.trim() ? cut(given, /,/).map(textOf) : [];
  if (args.some((a) => a === undefined)) return undefined;
  if (Array.isArray(value)) {
    if (name === 'first' && !args.length) return value[0];
    if (name === 'last' && !args.length) return value.at(-1);
    return name === 'join' && args.length < 2 ? value.join(args[0] ?? '') : undefined;
  }
  if (name === 'split' && args.length < 2 && args[0] !== '') return split(value, args[0]);
  if (name === 'lower') return value.toLowerCase();
  if (name === 'upper') return value.toUpperCase();
  if (name === 'trim' && !args.length) return value.trim();
  if (name === 'replace' && args.length === 2 && args[0])
    return value.split(args[0]).join(args[1] as string);
  return undefined;
}

/** Every text this template can come to for a device of the run. */
export function valuesOf(
  text: string,
  fixed: Fixed,
  own: Own = {},
  depth = 0,
): string[] | undefined {
  if (depth > 8 || dataOf(text)) return undefined;
  let out = [''];
  for (const { kind, text: part } of piecesOf(text)) {
    let these: string[] | undefined;
    if (kind === 'text') these = [part];
    if (kind === 'expression')
      these = expression(part.replace(/^[-+]|[-+]$/g, ''), fixed, own, depth);
    if (!these?.length) return undefined;
    out = [...new Set(out.flatMap((a) => (these as string[]).map((b) => a + b)))];
    if (out.length > MOST) return undefined;
  }
  return out;
}

function expression(code: string, fixed: Fixed, own: Own, depth: number): string[] | undefined {
  let out = [''];
  for (const part of cut(code, /~/)) {
    const [head = '', ...filters] = cut(part, /\|/);
    const literal = textOf(head);
    // `ansible_network_os.split('.')[-1]`
    const [, of = head, at, turn] =
      /^\s*(\w+)\s*\.\s*split\(([^()]*)\)\s*(?:\[\s*(-?\d+)\s*\]\s*)?$/.exec(head) ?? [];
    let these: Value[] | undefined =
      literal !== undefined ? [literal] : named(of.trim(), fixed, own, depth);
    if (at !== undefined && these) {
      const made = these.map((v) => filtered(v, `split(${at})`));
      const taken = turn
        ? made.map((v) => (Array.isArray(v) ? v.at(Number(turn)) : undefined))
        : made;
      if (taken.some((v) => v === undefined)) return undefined;
      these = taken as Value[];
    }
    for (const f of filters) {
      const fallback = /^\s*(?:default|d)\s*\((.*)\)\s*$/s.exec(f)?.[1];
      if (fallback !== undefined) {
        const other = textOf(cut(fallback, /,/)[0] ?? '');
        if (other === undefined || !these) return undefined;
        these = [...these, other];
      } else if (these) {
        const made = these.map((v) => filtered(v, f));
        if (made.some((v) => v === undefined)) return undefined;
        these = made as Value[];
      }
    }
    if (!these?.length || these.some(Array.isArray)) return undefined;
    out = [...new Set(out.flatMap((a) => (these as string[]).map((b) => a + b)))];
    if (out.length > MOST) return undefined;
  }
  return out;
}

/** What a variable can be; empty: nothing gives it a value. */
function named(name: string, fixed: Fixed, own: Own, depth: number): string[] | undefined {
  if (!/^[A-Za-z_]\w*$/.test(name)) return undefined;
  if (Object.hasOwn(own, name)) return [own[name] ?? []].flat();
  if (name === 'inventory_hostname') return [...fixed.hosts];
  if (name === 'inventory_hostname_short') return fixed.hosts.map((h) => h.split('.')[0] as string);
  // Any other is a fact, or one that Ansible gives.
  if (
    /^ansible_(?!(connection|network_os)$)|^(role_(path|names?)|playbook_dir|inventory_(dir|file)|group_names|groups|hostvars|vars)$/.test(
      name,
    )
  )
    return undefined;
  const out: string[] = name === 'ansible_connection' ? [...CONNECTIONS] : [];
  const take = (value: string | undefined, template: boolean) => {
    if (value === undefined || dataOf(value)) return false;
    const plain = value.trim().replace(/^(['"])(.*)\1$/s, '$2');
    const got = template ? valuesOf(plain, fixed, own, depth + 1) : [plain];
    // As Python writes what YAML has as true, false and null.
    const python = { true: 'True', false: 'False', null: 'None' }[plain];
    if (got) out.push(...got, ...(python ? [python] : []));
    return !!got;
  };
  for (const { scope, value, template } of Object.hasOwn(fixed.defs, name)
    ? (fixed.defs[name] ?? [])
    : [])
    if (
      (fixed.moves && scope.kind === 'group') ||
      fixed.hosts.some((h) => givenTo(scope, h, fixed.groups))
    )
      if (!take(template ?? value, template !== undefined)) return undefined;
  for (const value of fixed.sets?.get(name) ?? [])
    if (!take(value, /\{[{%#]/.test(value ?? ''))) return undefined;
  return out;
}

/** The files a template names; undefined: only the run knows, or one is outside the repository. */
export function filesNamed(
  text: string,
  fixed: Fixed | undefined,
  own?: Own,
): string[] | undefined {
  const values = fixed && valuesOf(text, fixed, own);
  return values?.every((v) => v.trim() && !/^[/~]|[\\\n]/.test(v.trim())) ? values : undefined;
}
