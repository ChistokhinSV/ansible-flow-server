// AFS-489: what a dynamic inventory's source answered (`ansible-inventory --list --export`), as
// the YAML a run's Ansible reads. Every text is quoted and every number is written as it came, so
// YAML 1.1 (Ansible's) has nothing to guess: `no`, `0600` and `12:30` stay texts, a group `no` and
// a host `on` keep their names. Text the source marked unsafe is written `!unsafe`, Ansible's own
// tag: it is never rendered as a template. A vaulted value is written `!vault`.

/** The first line of an answer kept in this form; one without it was kept by an older server. */
export const ANSWER_FORM = '# ansible-flow-server inventory answer, form 2';

/** An answer an older server kept: its texts may have changed and its unsafe marks are lost. */
export const isOldAnswer = (text: string) => !text.startsWith(`${ANSWER_FORM}\n`);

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

/** What YAML refuses in a text or folds, though JSON writes it as it is. */
const NOT_PLAIN = /[\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/g;

/** A text as a YAML double-quoted scalar, whatever is in it. */
export function quoted(s: string): string {
  // Half a character pair (bytes that were no UTF-8): Ansible's YAML reader refuses the file.
  if (/\p{Surrogate}/u.test(s))
    throw new Error('The answer has a text that is not valid Unicode: correct it at the source');
  return JSON.stringify(s).replace(
    NOT_PLAIN,
    (c) => `\\u${(c.codePointAt(0) as number).toString(16).padStart(4, '0')}`,
  );
}

/** YAML 1.1 reads a float only with a dot and a signed exponent: `1e-05` would be a text. */
const numberText = (source: string) =>
  source.replace(/^(-?\d+)(\.\d+)?[eE]([+-]?)(\d+)$/, (_all, whole, part, sign, exponent) =>
    [whole, part ?? '.0', 'e', sign || '+', exponent].join(''),
  );

/** A name longer than YAML reads as a key of one line. */
const KEY_MAX = 1000;
const keyText = (name: string) => {
  const text = quoted(name);
  if (text.length > KEY_MAX)
    throw new Error(`A name in the answer is too long for Ansible to read: ${name.slice(0, 60)}…`);
  return text;
};

/** A value on one line. `unsafe`: inside a value the source marked unsafe. */
function valueText(value: unknown, unsafe = false): string {
  if (typeof value === 'string') return `${unsafe ? '!unsafe ' : ''}${quoted(value)}`;
  if (value instanceof Raw) return numberText(value.source);
  if (typeof value === 'boolean') return String(value);
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map((v) => valueText(v, unsafe)).join(', ')}]`;
  const map = value as Vars;
  // Ansible's own marks of a value in JSON.
  if (typeof map.__ansible_vault === 'string') return `!vault ${quoted(map.__ansible_vault)}`;
  if (Object.hasOwn(map, '__ansible_unsafe')) return valueText(map.__ansible_unsafe, true);
  return `{${Object.entries(map)
    .map(([k, v]) => `${keyText(k)}: ${valueText(v, unsafe)}`)
    .join(', ')}}`;
}

const sorted = <T>(entries: [string, T][]) =>
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/**
 * Ansible reads a host's name in a YAML inventory as a pattern: `sw:22` is the host `sw` with a
 * port, `sw[1:3]` three hosts. A source's host so named would become another target.
 */
const isPattern = (host: string) => /[[\]]/.test(host) || /^[\w.-]+:\d+$/.test(host);

/**
 * The YAML inventory of an answer: every host with its variables under `all`, the groups as the
 * source nests them, each written in full once, with its hosts, variables and child groups.
 * Sorted, so the same answer is the same text.
 */
export function answerText(json: string): { text: string; hosts: number; groups: number } {
  let listed: Record<string, unknown>;
  try {
    listed = JSON.parse(json, ((_key: string, value: unknown, context?: { source?: string }) =>
      typeof value === 'number' ? new Raw(context?.source ?? String(value)) : value) as (
      key: string,
      value: unknown,
    ) => unknown) as Record<string, unknown>;
  } catch {
    throw new Error('ansible-inventory did not answer with JSON');
  }
  if (!listed || typeof listed !== 'object' || Array.isArray(listed) || listed instanceof Raw)
    throw new Error('ansible-inventory answered nothing');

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

  const lines = [ANSWER_FORM];
  const put = (depth: number, text: string) => lines.push(`${'  '.repeat(depth)}${text}`);
  const putVars = (depth: number, vars: Vars) => {
    for (const [k, v] of sorted(Object.entries(vars))) put(depth, `${keyText(k)}: ${valueText(v)}`);
  };
  const written = new Set<string>();
  const putGroup = (
    name: string,
    depth: number,
    own: { hosts?: boolean; more?: string[] } = {},
  ) => {
    put(depth, `${name === 'all' ? 'all' : keyText(name)}:`);
    if (written.has(name)) return;
    written.add(name);
    const g = groups.get(name) ?? {};
    if (own.hosts && hosts.size) {
      put(depth + 1, 'hosts:');
      for (const [h, vars] of sorted([...hosts])) {
        put(depth + 2, `${keyText(h)}:`);
        putVars(depth + 3, vars);
      }
    } else if (!own.hosts && g.hosts?.length) {
      put(depth + 1, 'hosts:');
      for (const h of [...new Set(g.hosts)].sort()) put(depth + 2, `${keyText(h)}:`);
    }
    if (g.vars && Object.keys(g.vars).length) {
      put(depth + 1, 'vars:');
      putVars(depth + 2, g.vars);
    }
    const children = [...new Set([...(g.children ?? []), ...(own.more ?? [])])]
      // Ansible's own group of the hosts in no other: it fills it itself.
      .filter((c) => c !== 'ungrouped' || Object.keys(groups.get(c)?.vars ?? {}).length)
      .sort();
    if (children.length) {
      put(depth + 1, 'children:');
      for (const c of children) putGroup(c, depth + 2);
    }
  };
  const named = new Set([...groups.values()].flatMap((g) => g.children ?? []));
  const top = [...groups.keys()].filter((g) => g !== 'all' && !named.has(g));
  putGroup('all', 0, { hosts: true, more: top });
  if (lines.length === 2) lines[1] = 'all: {}';
  return {
    text: `${lines.join('\n')}\n`,
    hosts: hosts.size,
    groups: [...groups.keys()].filter((g) => g !== 'all' && g !== 'ungrouped').length,
  };
}
