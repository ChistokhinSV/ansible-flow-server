// AFS-569: what a text edit of an inventory changes, in words: every host, group, place and value,
// by name. A value is said only where the page would show it.
import type { InventoryModel, ModelVar } from '@ansible-flow/core/inventory/model';
import { parseDocument } from 'yaml';

type Values = Map<string, string>;
interface Written {
  hosts: Set<string>;
  groups: Set<string>;
  /** `fw-01` to the groups it is written in, a group to the ones above it. */
  hostIn: Map<string, Set<string>>;
  groupIn: Map<string, Set<string>>;
  /** Of `host fw-01` and `group edge`: each name's value, to compare. */
  vars: Map<string, Values>;
}
interface Change {
  /** What it is about: the same thing changed between two other texts has the same key. */
  key: string;
  line: string;
  /** Something that was there is changed or gone. */
  takes: boolean;
}

/** More lines than this are counted, not said: the changed lines of the text show them all. */
const LINES_UP_TO = 200;

const isMap = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date);
const asText = (v: unknown) =>
  JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `${x}n` : x)) ?? '';

/** The text as Ansible reads it (YAML 1.1); undefined where it is no inventory in YAML. */
function written(text: string): Written | undefined {
  const doc = parseDocument(text, {
    version: '1.1',
    merge: true,
    uniqueKeys: false,
    intAsBigInt: true,
    logLevel: 'silent',
  });
  if (doc.errors.length) return undefined;
  const root: unknown = doc.toJS({ maxAliasCount: -1 });
  if (root !== null && !isMap(root)) return undefined;
  const out: Written = {
    hosts: new Set(),
    groups: new Set(),
    hostIn: new Map(),
    groupIn: new Map(),
    vars: new Map(),
  };
  const put = (of: Map<string, Set<string>>, name: string, group: string) => {
    // Everything is in `all`.
    if (group !== 'all') of.set(name, (of.get(name) ?? new Set()).add(group));
  };
  const values = (owner: string, vars: unknown) => {
    if (!isMap(vars)) return;
    const now = out.vars.get(owner) ?? new Map();
    for (const [k, v] of Object.entries(vars)) now.set(k, asText(v));
    out.vars.set(owner, now);
  };
  const group = (name: string, body: unknown, above?: string) => {
    if (name !== 'all') out.groups.add(name);
    if (above) put(out.groupIn, name, above);
    if (!isMap(body)) return;
    values(`group ${name}`, body.vars);
    if (isMap(body.hosts))
      for (const [host, vars] of Object.entries(body.hosts)) {
        out.hosts.add(host);
        put(out.hostIn, host, name);
        values(`host ${host}`, vars);
      }
    if (isMap(body.children))
      for (const [child, its] of Object.entries(body.children)) group(child, its, name);
  };
  for (const [name, body] of Object.entries(root ?? {})) group(name, body);
  return out;
}

/** Each value as a page shows it, by whose it is and its name. */
function shownIn(model: InventoryModel) {
  const all = new Map<string, ModelVar>();
  const put = (owner: string, vars: ModelVar[] | undefined) => {
    for (const v of vars ?? []) all.set(`${owner} ${v.key}`, v);
  };
  for (const g of model.groups) put(`group ${g.name}`, g.vars);
  for (const h of model.hosts) {
    put(`host ${h.name}`, h.vars);
    // The line of a range is said as it is written.
    if (h.range) put(`host ${h.range}`, h.vars);
  }
  return (owner: string, key: string) => {
    const v = all.get(`${owner} ${key}`);
    return v && !v.masked ? v.text : undefined;
  };
}

const NONE = new Set<string>();
const less = (a: Set<string>, b: Set<string>) => [...a].filter((x) => !b.has(x));

function changes(
  was: Written,
  now: Written,
  shownWas: ReturnType<typeof shownIn>,
  shownNow: ReturnType<typeof shownIn>,
): Change[] {
  const out: Change[] = [];
  const say = (key: string, takes: boolean, line: string) => out.push({ key, takes, line });
  const named = (owner: string) => (owner.startsWith('host ') ? owner.slice(5) : owner);
  for (const kind of ['host', 'group'] as const) {
    const [a, b] = kind === 'host' ? [was.hosts, now.hosts] : [was.groups, now.groups];
    const [inA, inB] = kind === 'host' ? [was.hostIn, now.hostIn] : [was.groupIn, now.groupIn];
    for (const x of less(a, b)) say(`${kind} ${x}`, true, `Remove ${kind} ${x}.`);
    for (const x of less(b, a)) say(`${kind} ${x}`, false, `Add ${kind} ${x}.`);
    for (const x of b) {
      // A host that comes is said once; one that stays is also said where it goes.
      if (!a.has(x)) continue;
      const [p, q] = [inA.get(x) ?? NONE, inB.get(x) ?? NONE];
      for (const g of less(p, q)) say(`${kind} ${x} in ${g}`, true, `Take ${x} out of ${g}.`);
      for (const g of less(q, p)) say(`${kind} ${x} in ${g}`, false, `Put ${x} in ${g}.`);
    }
  }
  const there = (w: Written, owner: string) =>
    owner.startsWith('host ')
      ? w.hosts.has(owner.slice(5))
      : owner === 'group all' || w.groups.has(owner.slice(6));
  for (const owner of new Set([...was.vars.keys(), ...now.vars.keys()])) {
    // Gone with its host or group.
    if (!there(now, owner)) continue;
    const [p, q] = [was.vars.get(owner), now.vars.get(owner)];
    for (const key of new Set([...(p?.keys() ?? []), ...(q?.keys() ?? [])])) {
      if (p?.get(key) === q?.get(key)) continue;
      const [from, to] = [shownWas(owner, key), shownNow(owner, key)];
      const id = `${owner} has ${key}`;
      const of = `${key} of ${named(owner)}`;
      if (!q?.has(key))
        say(id, true, `Remove ${of}${from === undefined ? '' : ` (it is ${from})`}.`);
      else if (!p?.has(key)) say(id, false, `Set ${of}${to === undefined ? '' : ` to ${to}`}.`);
      else if (from === undefined || to === undefined || from === to)
        say(id, true, `Change ${of}.`);
      else say(id, true, `Change ${of} from ${from} to ${to}.`);
    }
  }
  return out;
}

export interface Said {
  text: string;
  model: InventoryModel;
}

/**
 * What saving `next` over `was` changes. `begun`: the text it was typed from, when others have
 * saved since: what it undoes of theirs stands first and is said to.
 */
export function textLines(was: Said, next: Said, begun?: Said & { version: number }): string[] {
  const [a, b] = [written(was.text), written(next.text)];
  if (!a || !b) return ['Edit the text.'];
  const [shownA, shownB] = [shownIn(was.model), shownIn(next.model)];
  const all = changes(a, b, shownA, shownB);
  const from = begun && written(begun.text);
  const theirs = new Set(
    begun && from ? changes(from, a, shownIn(begun.model), shownA).map((c) => c.key) : [],
  );
  const undone = all.filter((c) => theirs.has(c.key));
  const rest = all.filter((c) => !theirs.has(c.key));
  const lines = [
    ...undone.map(
      (c) => `${c.line.slice(0, -1)}: this undoes what was saved after version ${begun?.version}.`,
    ),
    // What is lost before what comes.
    ...rest.filter((c) => c.takes).map((c) => c.line),
    ...rest.filter((c) => !c.takes).map((c) => c.line),
  ];
  if (!lines.length) return ['Edit the text: comments, tags or layout.'];
  const more = lines.length - LINES_UP_TO;
  return more > 0 ? [...lines.slice(0, LINES_UP_TO), `And ${more} more changes.`] : lines;
}
