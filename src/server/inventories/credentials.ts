// AFS-425: a group or host of a workspace inventory names a workspace credential with the variable
// `afs_credential` (a name, or a list of names), in the inventory's text, so it is versioned with
// it. A run gets those hosts' connection from that credential; the operation's credentials apply
// to the others. Only the connection kinds: an SSH key without a passphrase, a login, a become.
import { randomUUID } from 'node:crypto';
import { chmod, chown, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { InventoryModel } from '@ansible-flow/core/inventory/model';
import { expandRange } from '@ansible-flow/core/inventory/origins';
import type { InventoryChangeOp } from '@ansible-flow/core/inventory/plan';
import type { Kysely } from 'kysely';
import {
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  type Pair,
  parseDocument,
  type YAMLMap,
} from 'yaml';
import type { Schema } from '../db/schema';
import { planNamed } from '../inventory/ansibleNames';
import { hostWord } from '../inventory/hostName';
import type { Revealed } from '../secrets/credentials';
import { KIND_NAME } from '../secrets/kinds';
import { type AnswerChange, answerToRead, changedAnswer, isAnswer } from './answer';

export const CREDENTIAL_VAR = 'afs_credential';
/** The kinds a group or host may name: they say how to connect, and nothing run-wide. */
export const BOUND_KINDS = ['ssh_key', 'login', 'become'] as const;
/** The variables of the operation's credentials a group's or host's credential replaces. */
export const CONNECTION_VARS = [
  'ansible_user',
  'ansible_password',
  'ansible_become_password',
  'ansible_become_method',
  'ansible_become_user',
];

export type Target = { group: string } | { host: string };
export interface Binding {
  target: Target;
  names: string[];
}

const namesOf = (value: unknown): string[] | undefined => {
  if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
  if (Array.isArray(value) && value.every((v) => typeof v === 'string'))
    return value.map((v) => v.trim()).filter(Boolean);
  return undefined;
};

/** What Ansible reads each part of a connection from, whichever name the inventory uses. */
const PARTS = {
  user: ['ansible_user', 'ansible_ssh_user'],
  key: ['ansible_private_key_file', 'ansible_ssh_private_key_file'],
  password: ['ansible_password', 'ansible_ssh_pass', 'ansible_ssh_password'],
  become: ['ansible_become_password', 'ansible_become_pass'],
  method: ['ansible_become_method'],
  becomeUser: ['ansible_become_user'],
} as const;
type Part = keyof typeof PARTS;
const partOf = (key: string) =>
  (Object.keys(PARTS) as Part[]).find((p) => (PARTS[p] as readonly string[]).includes(key));
/** AFS-494: the parts one credential gives another's host unless they are taken away. */
const TAKEN_PARTS = ['key', 'password', 'become', 'method', 'becomeUser'] as const;
type TakenPart = (typeof TAKEN_PARTS)[number];
/** How to become, and as whom. */
const BECOME_PARTS: readonly Part[] = ['become', 'method', 'becomeUser'];
/**
 * Those set to null, which is to Ansible as if nobody had set them: the step's own `become_user`
 * and `become_method` count, else Ansible's defaults. An empty text would win over the step's.
 */
const NULLED: readonly Part[] = ['method', 'becomeUser'];
const taken = (vars: Record<string, unknown>) =>
  new Set(
    Object.keys(vars)
      .map(partOf)
      .filter((p): p is TakenPart => (TAKEN_PARTS as readonly unknown[]).includes(p)),
  );

/** One `afs_credential` as it is written, with the hosts or the group it is written on. */
interface Place {
  group?: string;
  hosts?: string[];
  names: string[];
  /** In the text: where it begins and ends, and how the next variable is put after it. */
  start: number;
  end: number;
  join: string;
}

/** What the inventory's text says of connections: credentials, own variables, priorities. */
interface Connections {
  places: Place[];
  own: { group: Map<string, Set<Part>>; host: Map<string, Set<Part>> };
  /** The become methods and users written in the inventory itself, by `g <group>` or `h <host>`. */
  become: Map<string, Map<Part, unknown>>;
  priority: Map<string, number>;
}

/**
 * Read from the text in one pass: a range's line is one place for all its hosts, and nothing is
 * left out of a large inventory (the pages' model leaves the hosts' variables out of one).
 */
function connectionsOf(
  written: string,
  each?: (target: { group?: string; hosts?: string[] }, name: string, value: string) => void,
): Connections {
  const text = isAnswer(written) ? answerToRead(written) : written;
  const doc = parseDocument(text, { uniqueKeys: false, logLevel: 'error' });
  const out: Connections = {
    places: [],
    own: { group: new Map(), host: new Map() },
    become: new Map(),
    priority: new Map(),
  };
  const mapAt = (node: unknown) => {
    const n = isAlias(node) ? node.resolve(doc) : node;
    return isMap(n) ? n : undefined;
  };
  const nameOf = (key: unknown) => (isScalar(key) ? String(key.value) : String(key));
  /** A map's pairs, those it merges (`<<`) too. */
  const pairsOf = (node: unknown, seen = new Set<unknown>()): [string, Pair, YAMLMap][] => {
    const map = mapAt(node);
    if (!map || seen.has(map)) return [];
    seen.add(map);
    return map.items.flatMap((pair) => {
      const name = nameOf(pair.key);
      if (name !== '<<') return [[name, pair, map] as [string, Pair, YAMLMap]];
      return (isSeq(pair.value) ? pair.value.items : [pair.value]).flatMap((v) => pairsOf(v, seen));
    });
  };
  const vars = (node: unknown, target: { group?: string; hosts?: string[] }) => {
    const names = target.group !== undefined ? [target.group] : (target.hosts ?? []);
    const own = target.group !== undefined ? out.own.group : out.own.host;
    for (const [name, pair, map] of pairsOf(node)) {
      if (each)
        each(target, name, JSON.stringify(isNode(pair.value) ? pair.value.toJS(doc) : pair.value));
      const part = partOf(name);
      if (part) for (const n of names) own.set(n, (own.get(n) ?? new Set()).add(part));
      if (part && NULLED.includes(part))
        for (const n of names) {
          const at = target.group !== undefined ? `g ${n}` : `h ${n}`;
          const value = isNode(pair.value) ? pair.value.toJS(doc) : pair.value;
          out.become.set(at, (out.become.get(at) ?? new Map()).set(part, value));
        }
      if (name === 'ansible_group_priority' && target.group !== undefined) {
        const n = Number(isScalar(pair.value) ? pair.value.value : Number.NaN);
        if (Number.isInteger(n)) out.priority.set(target.group, n);
      }
      if (name !== CREDENTIAL_VAR) continue;
      const value = isNode(pair.value) ? pair.value.toJS(doc) : pair.value;
      const given = namesOf(value);
      if (!given)
        throw new Error(
          `${CREDENTIAL_VAR} of ${target.group !== undefined ? `group ${target.group}` : names[0]} is a credential's name or a list of names`,
        );
      const start = (isNode(pair.key) && pair.key.range?.[0]) || 0;
      // A list's end can be past its line's end: what follows it stays on a line of its own.
      const after = (isNode(pair.value) && pair.value.range?.[1]) || start;
      const end = start + text.slice(start, after).trimEnd().length;
      const line = text.lastIndexOf('\n', start - 1) + 1;
      out.places.push({
        ...target,
        names: given,
        start,
        end,
        join: map.flow ? ', ' : `\n${' '.repeat(start - line)}`,
      });
    }
  };
  const inside = new Set<unknown>();
  const group = (name: string, node: unknown) => {
    const map = mapAt(node);
    if (!map || inside.has(map)) return;
    inside.add(map);
    for (const [key, pair] of pairsOf(map))
      if (key === 'vars') vars(pair.value, { group: name });
      else if (key === 'hosts')
        for (const [host, at] of pairsOf(pair.value)) {
          const { name, port } = hostWord(host);
          const hosts = expandRange(name) ?? [name];
          // Another port is another address, as if it were written as the variable.
          if (port) each?.({ hosts }, 'ansible_port', String(port));
          vars(at.value, { hosts });
        }
      else if (key === 'children')
        for (const [child, at] of pairsOf(pair.value)) group(child, at.value);
    inside.delete(map);
  };
  for (const [name, pair] of pairsOf(doc.contents)) group(name, pair.value);
  return out;
}

const bindingsIn = (c: Connections): Binding[] => {
  const out = new Map<string, Binding>();
  // Written twice for one group or host: the later one wins, as in Ansible.
  for (const { group, hosts, names } of c.places)
    if (group !== undefined) out.set(`g ${group}`, { target: { group }, names });
    else for (const host of hosts ?? []) out.set(`h ${host}`, { target: { host }, names });
  return [...out.values()];
};

/** Where the inventory names credentials; a value that is not a name or a list of names throws. */
export const bindingsOf = (text: string): Binding[] => bindingsIn(connectionsOf(text));

export const allNames = (bindings: Binding[]) => [...new Set(bindings.flatMap((b) => b.names))];

/**
 * Each host's groups as Ansible merges their variables, the last winning: by depth (`all` the
 * shallowest), then by `ansible_group_priority`, then by name, capital letters first.
 */
function groupsInOrder(model: InventoryModel, priority: Map<string, number>) {
  const groups = new Map(model.groups.map((g) => [g.name, g]));
  const depth = new Map<string, number>();
  const depthOf = (name: string, seen = new Set<string>()): number => {
    if (name === 'all') return 0;
    const known = depth.get(name);
    if (known !== undefined) return known;
    if (seen.has(name)) return 1;
    seen.add(name);
    const parents = groups.get(name)?.parents ?? ['all'];
    const d = 1 + Math.max(0, ...parents.map((p) => depthOf(p, seen)));
    depth.set(name, d);
    return d;
  };
  const ancestors = (name: string, out = new Set<string>()): Set<string> => {
    if (out.has(name)) return out;
    out.add(name);
    for (const p of groups.get(name)?.parents ?? []) ancestors(p, out);
    return out;
  };
  return (host: InventoryModel['hosts'][number]): string[] => {
    const all = new Set<string>(['all']);
    for (const g of host.groups) ancestors(g, all);
    // In no other group: Ansible puts it in `ungrouped`.
    if (all.size === 1) all.add('ungrouped');
    return [...all].sort(
      (a, b) =>
        depthOf(a) - depthOf(b) ||
        (priority.get(a) ?? 1) - (priority.get(b) ?? 1) ||
        (a < b ? -1 : a > b ? 1 : 0),
    );
  };
}

/**
 * The credentials each host gets, as Ansible decides a variable: its own, else those of the last
 * of its groups that names some.
 */
export function hostCredentials(model: InventoryModel, text: string): Map<string, string[]> {
  const read = connectionsOf(text);
  const order = groupsInOrder(model, read.priority);
  const named = new Map<string, string[]>();
  for (const { target, names } of bindingsIn(read))
    named.set('group' in target ? `g ${target.group}` : `h ${target.host}`, names);
  const result = new Map<string, string[]>();
  for (const h of model.hosts) {
    const last = [...order(h).map((g) => `g ${g}`), `h ${h.name}`].findLast((k) => named.has(k));
    if (last) result.set(h.name, named.get(last) as string[]);
  }
  return result;
}

/**
 * The text with an `all` group to put variables on: Ansible has that group whether an inventory
 * writes it or not, and one with no hosts changes nothing.
 */
function withAll(text: string): string {
  const doc = parseDocument(text, { uniqueKeys: false, logLevel: 'error' });
  const top = doc.contents;
  if (!isMap(top) || doc.has('all')) return text;
  if (top.flow) {
    const at = text.indexOf('{', top.range?.[0]) + 1;
    return `${text.slice(0, at)}all: {}, ${text.slice(at)}`;
  }
  // On a line of its own before the first group's, however that one is written.
  const first = top.items[0]?.key;
  const at = text.lastIndexOf('\n', ((isNode(first) && first.range?.[0]) || 0) - 1) + 1;
  const indent = /^ */.exec(text.slice(at))?.[0] ?? '';
  return `${text.slice(0, at)}${indent}all: {}\n${text.slice(at)}`;
}

/** Where a host is reached: another value is another device under the same name. */
const ADDRESS_VARS = ['ansible_host', 'ansible_ssh_host', 'ansible_port', 'ansible_ssh_port'];

/**
 * AFS-498: of these hosts, those another text of an inventory gives another address, and those
 * whose other variables differ; names only, never a value. As Ansible decides a variable: the
 * host's own, else its last group's.
 */
export function changedHosts(
  then: { model: InventoryModel; text: string },
  now: { model: InventoryModel; text: string },
  hosts: readonly string[],
): { address: string[]; other: string[] } {
  const valuesOf = ({ model, text }: { model: InventoryModel; text: string }) => {
    const written = new Map<string, Map<string, string>>();
    const read = connectionsOf(text, ({ group, hosts: names }, name, value) => {
      for (const at of group !== undefined ? [`g ${group}`] : (names ?? []).map((h) => `h ${h}`))
        written.set(at, (written.get(at) ?? new Map()).set(name, value));
    });
    const order = groupsInOrder(model, read.priority);
    const known = new Map(model.hosts.map((h) => [h.name, h]));
    return (name: string) => {
      const host = known.get(name);
      const all = new Map<string, string>();
      for (const at of [...(host ? order(host) : []).map((g) => `g ${g}`), `h ${name}`])
        for (const [k, v] of written.get(at) ?? []) all.set(k, v);
      return all;
    };
  };
  const was = valuesOf(then);
  const is = valuesOf(now);
  const address: string[] = [];
  const other: string[] = [];
  for (const host of hosts) {
    const [a, b] = [was(host), is(host)];
    const differ = [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k));
    if (differ.some((k) => ADDRESS_VARS.includes(k))) address.push(host);
    if (differ.some((k) => !ADDRESS_VARS.includes(k))) other.push(host);
  }
  return { address, other };
}

/**
 * Checks the names against the workspace's credentials: each exists, is of a connection kind, and
 * one target names at most one of each kind. Gives their ids by name.
 */
export async function checkBindings(
  db: Kysely<Schema>,
  workspace: string,
  bindings: Binding[],
): Promise<Map<string, string>> {
  const names = allNames(bindings);
  if (!names.length) return new Map();
  const rows = await db
    .selectFrom('credential')
    .select(['id', 'name', 'kind'])
    .where('workspace_id', '=', workspace)
    .where('name', 'in', names)
    .execute();
  const byName = new Map(rows.map((r) => [r.name, r]));
  for (const b of bindings) {
    const where = 'group' in b.target ? `group ${b.target.group}` : `host ${b.target.host}`;
    const kinds = new Set<string>();
    for (const name of b.names) {
      const c = byName.get(name);
      if (!c) throw new Error(`No credential "${name}" in this workspace (${where})`);
      if (!(BOUND_KINDS as readonly string[]).includes(c.kind))
        throw new Error(
          `"${name}" is ${KIND_NAME[c.kind as keyof typeof KIND_NAME] ?? c.kind}: a group or host names an SSH key, a login or a become password (${where})`,
        );
      // An SSH key and a login both set the user: one of them, as one connection.
      const slot = c.kind === 'become' ? 'become' : 'connect';
      if (kinds.has(slot))
        throw new Error(
          `${where} names two credentials to ${slot === 'become' ? 'become' : 'connect'} with: name one`,
        );
      kinds.add(slot);
    }
  }
  return new Map(rows.map((r) => [r.name, r.id]));
}

/**
 * AFS-498: whether Ansible would take a credential's value for a template. A password is data: one
 * with `{{` in it was rendered, and what it said ran with the run's credentials. Only these texts are
 * marked, because Ansible 2.19 to 2.21 reads an `!unsafe` text again without its quotes (`0600`
 * became 384, see answer.ts): one with a template's sign in it stays a text there too.
 */
const looksLikeTemplate = (value: string) => /\{[{%#]/.test(value);
const yamlValue = (value: Given) =>
  typeof value === 'object'
    ? JSON.stringify(value?.written ?? null)
    : `${looksLikeTemplate(value) ? '!unsafe ' : ''}${JSON.stringify(value)}`;
const answerValue = (value: Given): unknown => {
  const given = typeof value === 'object' ? (value?.written ?? null) : value;
  return typeof given === 'string' && looksLikeTemplate(given)
    ? { __ansible_unsafe: given }
    : given;
};
/** A credential's value; one its author wrote in the inventory, said again; null: as if not set. */
type Given = string | { written: unknown } | null;

/** The variables a credential gives its hosts; an SSH key's file is written into `keysDir`. */
function varsOf(c: Revealed, keyPath: string): Record<string, string> {
  switch (c.kind) {
    case 'ssh_key':
      return {
        // ssh takes the last of the two; the option of network_cli and netconf reads only the first.
        ansible_private_key_file: keyPath,
        ansible_ssh_private_key_file: keyPath,
        ...(c.fields.username ? { ansible_user: c.fields.username } : {}),
      };
    case 'login':
      return {
        ...(c.fields.username ? { ansible_user: c.fields.username } : {}),
        ansible_password: c.secret.password ?? '',
      };
    case 'become':
      return {
        ansible_become_password: c.secret.password ?? '',
        ...(c.fields.method ? { ansible_become_method: c.fields.method } : {}),
        ...(c.fields.username ? { ansible_become_user: c.fields.username } : {}),
      };
    default:
      throw new Error(`${c.name} (${KIND_NAME[c.kind]}) is not for a group or host`);
  }
}

export interface RunInventory {
  /** The inventory with each `afs_credential` replaced by its credential's variables. */
  text: string;
  /** The operation's connection variables, moved into the inventory's `all` group. */
  moved: string[];
  secrets: string[];
  notes: string[];
}

/** What the run's operation connects with, for the hosts whose inventory names no credential. */
export interface OperationConnection {
  vars: Record<string, string>;
  /** Its SSH key: its file, or `agent` when it has a passphrase. */
  key?: { file: string } | 'agent';
}

const PART_NAME: Record<TakenPart, string> = {
  key: 'SSH key',
  password: 'login password',
  become: 'become password',
  method: 'become method',
  becomeUser: 'become user',
};

/**
 * The inventory a run gets: each group's or host's `afs_credential` replaced by the variables of
 * those credentials (an SSH key's file written into `dir`, seen at `seenAs` in the container), and
 * the operation's connection variables put on `all`, where a group's or host's own win over them
 * (as extra variables they would win over every group). Undefined: the inventory names none.
 *
 * AFS-494: a host connects with the credentials named for it and no others, so where an outer
 * group's or the operation's key or password would reach it too, that part is set empty, and
 * another credential's become method and user are taken away as well (NULLED). A place
 * that names only a become password says nothing of how to connect: that stays as it was. What
 * somebody wrote in the inventory itself (`ansible_user`, a key file) is left as it is.
 */
export async function runInventory(
  readData: (text: string) => Promise<{ data: unknown; model: InventoryModel }>,
  text: string,
  bound: Revealed[],
  operation: OperationConnection,
  dir: string,
  seenAs: string,
  owner: { uid: number; gid: number } | undefined,
): Promise<RunInventory | undefined> {
  const read = connectionsOf(text);
  if (!read.places.length) return undefined;
  const { data, model } = await readData(text);
  const byName = new Map(bound.map((c) => [c.name, c]));
  const out: RunInventory = { text, moved: [], secrets: [], notes: [] };
  const keys = new Map<string, string>();
  const keyOf = async (c: Revealed) => {
    const known = keys.get(c.name);
    if (known) return known;
    if (c.secret.passphrase)
      throw new Error(
        `The SSH key "${c.name}" has a passphrase: a group or host names a key without one`,
      );
    const file = `inventory-key-${keys.size + 1}`;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    await writeFile(join(dir, file), `${(c.secret.privateKey ?? '').trimEnd()}\n`, { mode: 0o600 });
    await chmod(join(dir, file), 0o600);
    if (owner) {
      await chown(dir, owner.uid, owner.gid);
      await chown(join(dir, file), owner.uid, owner.gid);
    }
    keys.set(c.name, `${seenAs}/${file}`);
    return `${seenAs}/${file}`;
  };

  const ofOperation: Record<string, string> = {};
  for (const key of CONNECTION_VARS)
    if (operation.vars[key] !== undefined) {
      ofOperation[key] = operation.vars[key];
      out.moved.push(key);
    }
  const operationGives = taken(ofOperation);
  if (operation.key) operationGives.add('key');

  // What each place gives. An empty list is "the operation's own", said again beneath a group.
  const varsAt: Record<string, string>[] = [];
  const givesAt: Set<TakenPart>[] = [];
  for (const place of read.places) {
    const vars: Record<string, string> = {};
    for (const name of place.names) {
      const c = byName.get(name);
      if (!c) throw new Error(`The inventory names the credential "${name}", which is gone`);
      Object.assign(vars, varsOf(c, c.kind === 'ssh_key' ? await keyOf(c) : ''));
      for (const v of Object.values(c.secret)) if (v) out.secrets.push(v);
    }
    if (!place.names.length) {
      Object.assign(vars, ofOperation);
      if (typeof operation.key === 'object')
        for (const key of PARTS.key) vars[key] = operation.key.file;
    }
    varsAt.push(vars);
    givesAt.push(taken(vars));
  }

  // Which parts that a host is not given by its own credentials would come from another's.
  const layers = new Map<string, number[]>();
  read.places.forEach((p, i) => {
    for (const k of p.group !== undefined ? [`g ${p.group}`] : (p.hosts ?? []).map((h) => `h ${h}`))
      layers.set(k, [...(layers.get(k) ?? []), i]);
  });
  const empty = read.places.map(() => new Set<TakenPart>());
  /**
   * For a place that gives no method or no become user: the hosts that would get another
   * credential's, and what each host is to have instead (`all`: also those that get no other's).
   */
  const nulled = read.places.map(
    () => new Map<TakenPart, { of: Map<string, Given>; all: Map<string, Given> }>(),
  );
  const without = new Map<TakenPart, number>();
  let withAgent = 0;
  const connects = (i: number) =>
    !read.places[i]?.names.length || givesAt[i]?.has('key') || givesAt[i]?.has('password');
  const onAll = read.places.findLastIndex((p) => p.group === 'all');
  // Named on `all`, the credentials are every host's: only a user they do not say is left, and
  // how to connect when they are for becoming only.
  const putOnAll = Object.fromEntries(
    Object.entries(ofOperation).filter(
      ([key]) =>
        !(
          onAll >= 0 &&
          (connects(onAll) || key.startsWith('ansible_become')) &&
          (key !== 'ansible_user' ||
            varsAt[onAll]?.ansible_user !== undefined ||
            read.own.group.get('all')?.has('user'))
        ),
    ),
  );
  const partsOnAll = taken(putOnAll);
  const order = groupsInOrder(model, read.priority);
  for (const h of model.hosts) {
    const all = [...order(h).map((g) => `g ${g}`), `h ${h.name}`];
    const naming = all.flatMap((k) => layers.get(k) ?? []);
    const last = naming.at(-1);
    if (last === undefined) continue;
    const connecting = naming.findLast(connects);
    const named = (i: number) => (read.places[i]?.names.length ?? 0) > 0;
    if (connecting !== undefined && named(connecting) && operation.key === 'agent') withAgent++;
    const ownOf = (k: string, part: Part) =>
      (k.startsWith('g ') ? read.own.group : read.own.host).get(k.slice(2))?.has(part) ?? false;
    for (const part of TAKEN_PARTS) {
      const at = BECOME_PARTS.includes(part) ? last : connecting;
      if (at === undefined || givesAt[at]?.has(part)) continue;
      // The operation's variables are put on `all` over what is written there; its key is not.
      const operationOn = (k: string) =>
        k === 'g all' &&
        part !== 'key' &&
        (NULLED.includes(part) ? partsOnAll : operationGives).has(part);
      const source = all.findLast(
        (k) =>
          operationOn(k) ||
          ownOf(k, part) ||
          layers.get(k)?.some((i) => i !== at && givesAt[i]?.has(part)),
      );
      const written = source !== undefined && ownOf(source, part) && !operationOn(source);
      const none = written || (!source && !(part === 'key' && operationGives.has('key')));
      if (NULLED.includes(part)) {
        const seen = nulled[at]?.get(part) ?? { of: new Map(), all: new Map() };
        nulled[at]?.set(part, seen);
        // What the inventory itself says counts, wherever it is written.
        const by = all.findLast((k) => read.become.get(k)?.has(part));
        const value: Given = by ? { written: read.become.get(by)?.get(part) } : null;
        if (!none) seen.of.set(h.name, value);
        // Written nearer than the place, it wins over whatever the place says.
        if (!(written && all.indexOf(source) > all.findIndex((k) => layers.get(k)?.includes(at))))
          seen.all.set(yamlValue(value), value);
      }
      if (none) continue;
      if (!NULLED.includes(part)) empty[at]?.add(part);
      if (named(at) && (part === 'become' || (NULLED.includes(part) && givesAt[at]?.has('become'))))
        without.set(part, (without.get(part) ?? 0) + 1);
    }
  }

  const ops: InventoryChangeOp[] = [];
  const changes: AnswerChange[] = [];
  /** The words put in for a value that needs a mark, which the designer's writer cannot give. */
  const marked = new Map<string, string>();
  // Taken away for all of a place at once, or host by host where they are to have different ones.
  const instead = read.places.map(() => new Map<TakenPart, Given>());
  const alone = new Map<string, string>();
  nulled.forEach((parts, i) => {
    for (const [part, { of, all }] of parts)
      if (of.size && all.size === 1) instead[i]?.set(part, [...all.values()][0] ?? null);
      else
        for (const [host, value] of of) {
          const key = PARTS[part][0];
          const word = `afs-${randomUUID()}`;
          marked.set(word, yamlValue(value));
          ops.push({ op: 'set_var', host, key, value: word, where: 'inventory' });
          changes.push({ host, set: { [key]: answerValue(value) } });
          alone.set(host, PART_NAME[part]);
        }
  });
  for (const [key, value] of Object.entries(putOnAll)) {
    let written = value;
    if (looksLikeTemplate(value)) {
      written = `afs-${randomUUID()}`;
      marked.set(written, yamlValue(value));
    }
    ops.push({
      op: 'set_var',
      group: 'all',
      key,
      value: written,
      where: 'inventory',
    } as InventoryChangeOp);
    changes.push({ group: 'all', set: { [key]: answerValue(value) } });
  }
  let base = text;
  let places = read.places;
  if (ops.length && !isAnswer(text)) {
    const written = withAll(text);
    const plan = planNamed(
      (written === text ? data : (await readData(written)).data) as never,
      ops,
    );
    if ('error' in plan) {
      const [host, what] = [...alone][0] ?? [];
      throw new Error(
        host
          ? `The credentials named for ${host} say no ${what}, and it would get another credential's: give one of them a ${what}, or write ${host} on a line of its own in the inventory (${plan.error})`
          : plan.error,
      );
    }
    base = plan.writes[0]?.text ?? written;
    for (const [word, value] of marked) {
      const parts = base.split(word);
      if (parts.length !== 2)
        throw new Error('The inventory could not be prepared for the run: a credential was lost');
      base = parts.join(value);
    }
    places = connectionsOf(base).places;
    if (places.length !== read.places.length)
      throw new Error('The inventory could not be prepared for the run: its credentials moved');
  }
  /** By where it is written: an anchored block is one text for each group that repeats it. */
  const edits = new Map<number, { place: Place; set: Record<string, Given> }>();
  read.places.forEach((place, i) => {
    const targets = place.group !== undefined ? [place.group] : (place.hosts ?? []);
    const own = place.group !== undefined ? read.own.group : read.own.host;
    const set = Object.fromEntries([
      // What is written there itself wins over the credential, under any of its names.
      ...Object.entries(varsAt[i] ?? {}).filter(([key]) => {
        const part = partOf(key);
        return !part || !targets.every((t) => own.get(t)?.has(part));
      }),
      ...[...(empty[i] ?? [])]
        .flatMap((part) => PARTS[part].slice(0, part === 'key' ? 2 : 1))
        .map((key) => [key, '']),
      ...[...(instead[i] ?? [])].map(([part, value]) => [PARTS[part][0], value]),
    ]) as Record<string, Given>;
    for (const target of targets)
      changes.push({
        ...(place.group !== undefined ? { group: target } : { host: target }),
        remove: CREDENTIAL_VAR,
        set: Object.fromEntries(Object.entries(set).map(([k, v]) => [k, answerValue(v)])),
      });
    const at = places[i] as Place;
    edits.set(at.start, { place: at, set: { ...edits.get(at.start)?.set, ...set } });
  });
  if (isAnswer(text)) {
    // AFS-489: a dynamic inventory's answer stays the exact JSON it is.
    out.text = changedAnswer(text, changes);
  } else {
    out.text = base;
    for (const { place, set } of [...edits.values()].sort(
      (a, b) => b.place.start - a.place.start,
    )) {
      const lines = Object.entries(set).map(([k, v]) => `${k}: ${yamlValue(v)}`);
      // Nothing to put there: the names stay, they are no secret and Ansible does not read them.
      if (lines.length)
        out.text = `${out.text.slice(0, place.start)}${lines.join(place.join)}${out.text.slice(place.end)}`;
    }
  }
  const hosts = (n: number) => `${n} host${n === 1 ? '' : 's'}`;
  for (const [name, n] of countBy(hostCredentials(model, text)))
    out.notes.push(`"${name}" for ${hosts(n)} of the inventory`);
  for (const [part, n] of without)
    out.notes.push(
      `no ${PART_NAME[part]} for ${hosts(n)}: the credentials named for them have none, and another's is not used`,
    );
  if (withAgent)
    out.notes.push(
      `the operation's SSH key has a passphrase and is held by an ssh-agent: ssh may offer it to the ${hosts(withAgent)} that connect with credentials of their own too`,
    );
  return out;
}

const countBy = (map: Map<string, string[]>) => {
  const n = new Map<string, number>();
  for (const names of map.values()) for (const name of names) n.set(name, (n.get(name) ?? 0) + 1);
  return n;
};
