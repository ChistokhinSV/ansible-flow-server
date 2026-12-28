// AFS-489: what a dynamic inventory's source answered (`ansible-inventory --list --export`), as
// the inventory file a run's Ansible reads: JSON, which Ansible's `yaml` inventory plugin reads
// before it tries YAML. Every value is written as it came, with Ansible's own marks for text that is
// never rendered (`__ansible_unsafe`) and for vaulted text (`__ansible_vault`). YAML cannot carry
// them: Ansible 2.19 to 2.21 resolves an `!unsafe` text again and ignores its quotes, so `no`
// became false, `0600` 384 and a `=` made the whole inventory unreadable.

/**
 * How an answer begins, spaced as nobody writes JSON (a space before the colon, then a new line):
 * the text says by itself that it is an answer, as JSON has no comments to say it in, and a static
 * inventory written as JSON is not taken for one.
 */
export const ANSWER_FORM = '{"all" :\n';

/**
 * Said the same way of a variable that holds a secret of the credentials the source was read with:
 * a run reads the value as any other, and the pages hide it whatever its name is.
 */
const SECRET_COLON = ' : ';
const SECRET_VAR = /^("(?:[^"\\]|\\.)*") : .*?(,?)$/gm;
export const ANSWER_MASK = '(hidden: a secret of a credential the inventory reads with)';

/** In the form this server keeps. */
export const isAnswer = (text: string) => text.startsWith(ANSWER_FORM);
/** An answer an older server kept: its texts may have changed or change in a run. */
export const isOldAnswer = (text: string) => !isAnswer(text);

/** A number as the source wrote it: 1.0 stays a float, a long one keeps its digits. */
class Raw {
  constructor(readonly source: string) {}
}

type Vars = Record<string, unknown>;
interface Group {
  hosts?: string[];
  vars?: Vars;
  children?: string[];
}

/** JSON with its numbers as they are written. Throws on what is no JSON. */
const parseRaw = (json: string): unknown =>
  JSON.parse(json, ((_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === 'number' ? new Raw(context?.source ?? String(value)) : value) as (
    key: string,
    value: unknown,
  ) => unknown);

const isMap = (v: unknown): v is Vars =>
  !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Raw);

function quoted(s: string): string {
  // Half a character pair (bytes that were no UTF-8) cannot be written to a file as it is.
  if (/\p{Surrogate}/u.test(s))
    throw new Error('The answer has a text that is not valid Unicode: correct it at the source');
  return JSON.stringify(s);
}

/** A value on one line, marks and all. */
function valueText(value: unknown): string {
  if (typeof value === 'string') return quoted(value);
  if (value instanceof Raw) return value.source;
  if (typeof value === 'boolean') return String(value);
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map(valueText).join(', ')}]`;
  return `{${Object.entries(value as Vars)
    .map(([k, v]) => `${quoted(k)}: ${valueText(v)}`)
    .join(', ')}}`;
}

/** The same for this server's own reading of it, which is YAML: marks as tags or left out. */
function shownValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(shownValue).join(', ')}]`;
  // JavaScript would round a longer number.
  if (value instanceof Raw)
    return Number.isInteger(Number(value.source)) && !Number.isSafeInteger(Number(value.source))
      ? quoted(value.source)
      : value.source;
  if (!isMap(value)) return valueText(value);
  if (typeof value.__ansible_vault === 'string') return `!vault ${quoted(value.__ansible_vault)}`;
  if (Object.hasOwn(value, '__ansible_unsafe')) return shownValue(value.__ansible_unsafe);
  return `{${Object.entries(value)
    .map(([k, v]) => `${quoted(k)}: ${shownValue(v)}`)
    .join(', ')}}`;
}

const sorted = <T>(entries: [string, T][]) =>
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
/** A map whose names are all its own, `__proto__` too. */
const mapOf = (entries: [string, unknown][]): Vars => Object.fromEntries(entries);

/** A group as an inventory file holds it. */
interface Written {
  hosts?: Record<string, Vars>;
  vars?: Vars;
  children?: Record<string, Written>;
}

/** The file: one variable a line, so a person can read it. */
function layOut(
  all: Written,
  value: (v: unknown) => string,
  secret: (v: unknown) => boolean = () => false,
): string {
  const block = (
    entries: [string, unknown][],
    write: (v: unknown) => string,
    colon: (v: unknown) => string = () => ': ',
  ): string =>
    entries.length
      ? `{\n${entries.map(([k, v]) => `${quoted(k)}${colon(v)}${write(v)}`).join(',\n')}\n}`
      : '{}';
  const vars = (v: unknown) =>
    block(sorted(Object.entries(v as Vars)), value, (x) => (secret(x) ? SECRET_COLON : ': '));
  const group = (g: unknown): string => {
    const { hosts, vars: own, children } = g as Written;
    const parts: string[] = [];
    if (hosts) parts.push(`"hosts": ${block(sorted(Object.entries(hosts)), vars)}`);
    if (own) parts.push(`"vars": ${vars(own)}`);
    if (children) parts.push(`"children": ${block(sorted(Object.entries(children)), group)}`);
    return parts.length ? `{\n${parts.join(',\n')}\n}` : '{}';
  };
  return `${ANSWER_FORM}${group(all)}}\n`;
}

/**
 * Ansible reads a host's name in an inventory file as a pattern: `sw:22` is the host `sw` with a
 * port, `sw[1:3]` three hosts. A source's host so named would become another target.
 */
const isPattern = (host: string) => /[[\]]/.test(host) || /^[\w.-]+:\d+$/.test(host);

/**
 * The inventory file of an answer: every host with its variables under `all`, the groups as the
 * source nests them, each written in full once, with its hosts, variables and child groups.
 * Sorted, so the same answer is the same text.
 */
export function answerText(
  json: string,
  secret?: (value: unknown) => boolean,
): { text: string; hosts: number; groups: number } {
  let listed: unknown;
  try {
    listed = parseRaw(json);
  } catch {
    throw new Error('ansible-inventory did not answer with JSON');
  }
  if (!isMap(listed)) throw new Error('ansible-inventory answered nothing');

  const hosts = new Map<string, Vars>();
  const meta = listed._meta as { hostvars?: Record<string, Vars> } | undefined;
  for (const [h, vars] of Object.entries(meta?.hostvars ?? {})) hosts.set(h, vars ?? {});
  const groups = new Map<string, Group>();
  for (const [name, value] of Object.entries(listed)) {
    if (name === '_meta' || !value || typeof value !== 'object') continue;
    const g = value as Group;
    groups.set(name, g);
    for (const h of g.hosts ?? []) if (!hosts.has(h)) hosts.set(h, {});
    // An empty group has no entry of its own: only its parent names it.
    for (const c of g.children ?? []) if (!groups.has(c)) groups.set(c, {});
  }
  const pattern = [...hosts.keys()].find(isPattern);
  if (pattern !== undefined)
    throw new Error(
      `The host ${pattern} cannot be used: Ansible reads its name as a pattern (a range or a port), so a run would work on other hosts. Rename it at the source, or have the inventory name it another way`,
    );

  const written = new Set<string>();
  const group = (name: string, more: string[] = []): Written => {
    if (written.has(name)) return {};
    written.add(name);
    const g = groups.get(name) ?? {};
    const of =
      name === 'all'
        ? Object.fromEntries(hosts)
        : Object.fromEntries((g.hosts ?? []).map((h) => [h, {}]));
    const children = [...new Set([...(g.children ?? []), ...more])]
      // Ansible's own group of the hosts in no other: it fills it itself.
      .filter((c) => c !== 'ungrouped' || Object.keys(groups.get(c)?.vars ?? {}).length)
      .sort();
    return {
      ...(Object.keys(of).length ? { hosts: of } : {}),
      ...(Object.keys(g.vars ?? {}).length ? { vars: g.vars as Vars } : {}),
      ...(children.length
        ? { children: Object.fromEntries(children.map((c) => [c, group(c)])) }
        : {}),
    };
  };
  const named = new Set([...groups.values()].flatMap((g) => g.children ?? []));
  const top = [...groups.keys()].filter((g) => g !== 'all' && !named.has(g));
  return {
    text: layOut(group('all', top), valueText, secret),
    hosts: hosts.size,
    groups: [...groups.keys()].filter((g) => g !== 'all' && g !== 'ungrouped').length,
  };
}

const read = (text: string): Written => (parseRaw(text) as { all: Written }).all;

/**
 * An answer as this server's pages, forms and checks read it: the texts without their marks, so an
 * address is an address, and vaulted values as `!vault`. Never what a run gets.
 */
export const answerToRead = (text: string): string => layOut(read(text), shownValue);

/** An answer to show people: without the values that are a credential's secrets. */
export const answerToShow = (text: string): string =>
  text.replace(SECRET_VAR, (_, name, comma) => `${name}: ${quoted(ANSWER_MASK)}${comma}`);

/** Variables put on a host or a group of an answer, and one taken off. */
export interface AnswerChange {
  host?: string;
  group?: string;
  remove?: string;
  /** Texts, or a text with Ansible's mark for one that is never rendered. */
  set?: Record<string, unknown>;
}

/** The answer with these changes, all else as it was. */
export function changedAnswer(text: string, changes: AnswerChange[]): string {
  const all = read(text);
  const groups = new Map<string, Written>();
  const walk = (name: string, g: Written) => {
    // Written in full where it is first named with something in it.
    if (!groups.has(name) || Object.keys(g).length) groups.set(name, g);
    for (const [c, child] of Object.entries(g.children ?? {})) walk(c, child);
  };
  walk('all', all);
  for (const { host, group, remove, set = {} } of changes) {
    const kept = (v: Vars = {}) =>
      mapOf([
        ...Object.entries(v).filter(([k]) => k !== remove && !Object.hasOwn(set, k)),
        ...Object.entries(set),
      ]);
    if (host !== undefined) {
      if (!all.hosts || !Object.hasOwn(all.hosts, host))
        throw new Error(`The inventory has no host ${host}`);
      all.hosts[host] = kept(all.hosts[host]);
    } else {
      const g = groups.get(group as string);
      if (!g) throw new Error(`The inventory has no group ${group}`);
      g.vars = kept(g.vars);
    }
  }
  return layOut(all, valueText);
}
