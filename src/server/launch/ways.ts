// AFS-573: what a value of the run can turn. The address of a device is one way to another device;
// the connection, the port and what else chooses how it is reached are others: behind a console
// server another port is another device, and a connection of `local` is the controller. A fixed one
// is the inventory's own choice and is nobody's business here; one built from an input, or from a
// name put together only when it runs, is not known before the run.
import type { InventoryNames } from '../actions/store';
import { codes, dataOf, fixedParts, masked, piecesOf, textsIn } from './jinja';
import { canBeFact, inFacts, type OpenNames, opened, writtenFact } from './setters';

/** The variables that choose the way to a device, besides its address (`ADDRESS` in wrapped.ts). */
const WAYS = [
  // Not `ansible_network_os` (AFS-573): it says which driver talks to the device, not which that is.
  'ansible_connection',
  'ansible_(?:\\w+_)?(?:port|proxy)',
  'ansible_control_path(?:_dir)?',
  'ansible_(?:\\w+_)?(?:ssh_config|config_file)',
  // Connections whose "host" is a container, a guest or an instance named by their own variables.
  'ansible_(?:docker|podman|buildah|kubectl|oc|lxc|lxd|incus|jail|zone|chroot|aws_ssm|vmware(?:_tools)?|libvirt_\\w+?)_\\w+',
].join('|');
export const WAY = new RegExp(`^(?:${WAYS})$`);
/** One of them given a value inside a text: `ansible_port=...`, `{'ansible_port': ...}`. */
const SETS_WAY = new RegExp(`(?<![\\w.])(${WAYS})['"]?\\s*(?::|=(?!=))`);
const TEMPLATE = /\{\{|\{%/;

/** The values code gives a name; undefined among them: one that only the run knows. */
export type Assigned = Map<string, (string | undefined)[]>;

/** A variable of `WAYS` that code sets to more than a fixed text. */
export interface WaySet {
  name: string;
  /** Its value, as written. */
  value: string;
  /** Where, as file:line or the step's words. */
  at: string;
}

/** AFS-573: a `group_by`: the groups it puts a device into, whose variables the device gets. */
export interface GroupBy {
  /** Its key and its parents, as written. */
  names: string[];
  at: string;
}

/** The names a `group_by` is given: a map, or a line of `key=... parents=...`. */
export function groupNames(given: unknown): string[] {
  const of = (line: string, name: string) =>
    new RegExp(`(?:^|\\s)${name}=(.*?)(?=\\s+(?:key|parents)=|$)`, 's')
      .exec(line)?.[1]
      ?.trim()
      .replace(/^(['"])(.*)\1$/s, '$2');
  const args =
    typeof given === 'string'
      ? { key: of(given, 'key'), parents: of(given, 'parents') }
      : ((given ?? {}) as { key?: unknown; parents?: unknown });
  const parents = typeof args.parents === 'string' ? args.parents.split(',') : args.parents;
  return [args.key, ...(Array.isArray(parents) ? parents : [parents])]
    .filter((n) => n !== undefined && n !== null)
    .map(textOf);
}

/** The groups a name or template can come to; signs Ansible may write as others count as the same. */
export function groupsNamed(text: string): (group: string) => boolean {
  const plain = (s: string) => s.replace(/\W/g, '_');
  const parts = fixedParts(text.trim());
  const name = new RegExp(
    `^${parts
      .map((p, i) => {
        if (p === undefined) return '.*';
        // A template may take the blanks beside it away.
        const from = i > 0 && parts[i - 1] === undefined ? p.trimStart() : p;
        return plain(i < parts.length - 1 && parts[i + 1] === undefined ? from.trimEnd() : from);
      })
      .join('')}$`,
    's',
  );
  return (group) => name.test(plain(group));
}

export const textOf = (value: unknown) =>
  typeof value === 'string' ? value : (JSON.stringify(value) ?? '');

export function assign(to: Assigned | undefined, name: string, value?: unknown): void {
  if (!to || !name) return;
  const had = to.get(name);
  const text = value === undefined ? undefined : textOf(value);
  if (had) had.push(text);
  else to.set(name, [text]);
}

/** AFS-573: the name a fact kept for later (`cacheable`) is read by in `ansible_facts`. */
const KEPT = 'ansible_facts.';
export const factName = (name: string) => KEPT + name.replace(/^ansible_/, '');

/** Whether what `set_fact` is given keeps its facts: also when only the run knows. */
export const keepsFacts = (given: unknown): boolean => {
  const value =
    typeof given === 'string'
      ? /(?:^|\s)cacheable=("[^"]*"|'[^']*'|\S*)/.exec(given)?.[1]?.replace(/['"]/g, '')
      : (given as { cacheable?: unknown } | null | undefined)?.cacheable;
  return !(value === undefined || value === null || /^(false|no|off|n|f|0|)$/i.test(String(value)));
};

/**
 * AFS-573: what `module_defaults` gives the tasks under it, by the module's short name; undefined:
 * only the run knows.
 */
export function defaultsOf(given: unknown): [string, unknown][] | undefined {
  if (given === undefined || given === null) return [];
  if (Array.isArray(given)) {
    const all = given.map(defaultsOf);
    return all.every((d) => d !== undefined) ? all.flat() : undefined;
  }
  if (typeof given !== 'object') return undefined;
  return Object.entries(given).map(([k, v]) => [k.replace(/^ansible\.(builtin|legacy)\./, ''), v]);
}

/** Keywords of a task that say nothing of what it answers. */
const BESIDE =
  /^(name|register|when|tags|until|changed_when|failed_when|notify|listen|no_log|block|rescue|always)$/;

/**
 * What a task's result can be made of: every text it is given. A template it writes is given as the
 * lookup that reads the same file.
 */
export function resultTexts(task: Record<string, unknown>): string[] {
  const given = Object.fromEntries(Object.entries(task).filter(([k]) => !BESIDE.test(k)));
  const out = textsIn(given);
  for (const [module, args] of Object.entries(given)) {
    if (!/^(ansible\.(builtin|legacy)\.)?template$/.test(module)) continue;
    const src =
      typeof args === 'string'
        ? /(?:^|\s)src=("[^"]*"|'[^']*'|\S+)/.exec(args)?.[1]?.replace(/['"]/g, '')
        : (args as { src?: unknown } | null)?.src;
    if (typeof src === 'string')
      out.push(`{{ lookup('template', '${src.replace(/['\\]/g, '')}') }}`);
    // Its templates begin with other signs than `{{`: which names it reads is not known.
    if (/(variable|block)_start_string/.test(textOf(args))) out.push('{{ vars }}');
  }
  return out;
}

/** The variables Ansible itself gives the tasks of a `rescue` of the task that failed. */
export const FAILED = ['ansible_failed_result', 'ansible_failed_task'];

export function mergeAssigned(to: Assigned, from: Assigned | undefined): void {
  for (const [name, values] of from ?? []) to.set(name, [...(to.get(name) ?? []), ...values]);
}

/** A way a value sets: its own name (`name`), or one inside its text (`whole`: a line of k=v). */
export function wayIn(name: string, value: unknown, whole = false): string | undefined {
  const text = textOf(value);
  if (WAY.test(name)) return TEMPLATE.test(text) ? name : undefined;
  if (!TEMPLATE.test(text)) return undefined;
  const parts = whole ? [text] : codes(text).map((c) => c.code);
  for (const part of parts) {
    const found = SETS_WAY.exec(part)?.[1];
    if (found) return found;
  }
  return undefined;
}

const ANY_NAME = /\b(host)?vars\b/;
/** Names that are no variables: of a test, of a filter, of an argument (`x is version('2.9', strict=y)`). */
const NOT_READ =
  /(?<=\bis\s+(?:not\s+)?)[A-Za-z_][\w.]*|(?<=\|\s*)[A-Za-z_][\w.]*|(?<=[(,]\s*)[A-Za-z_]\w*(?=\s*=(?!=))/g;

/** The names a template reads: an attribute or a text is one only behind `vars` and `hostvars`. */
function variables(template: string): string[] {
  const any = ANY_NAME.test(template);
  const mask = masked(template);
  let text = any ? template : mask;
  for (const m of mask.matchAll(NOT_READ))
    text = text.slice(0, m.index) + ' '.repeat(m[0].length) + text.slice(m.index + m[0].length);
  return [...text.matchAll(any ? /[A-Za-z_]\w*/g : /(?<![\w.])[A-Za-z_]\w*/g)].map(([w]) => w);
}

/** A `{% for %}`: the names it gives, and its code cut where they begin to count. */
function loopOf(code: string): { names: Set<string>; over: string; inside: string } | undefined {
  const mask = masked(code);
  const head = /^[-+]?\s*for\s+([\w\s,()]+?)\s+in\s/.exec(mask);
  if (!head) return undefined;
  const from = head[0].length;
  let depth = 0;
  let cut = mask.length;
  for (let i = from; i < mask.length; i++) {
    if (OPEN.includes(mask[i] as string)) depth++;
    else if (CLOSE.includes(mask[i] as string)) depth--;
    else if (!depth && /^\sif\s/.test(mask.slice(i, i + 4))) {
      cut = i;
      break;
    }
  }
  const names = new Set([...(head[1] ?? '').matchAll(/\w+/g)].map(([w]) => w));
  names.add('loop');
  return { names, over: code.slice(from, cut), inside: code.slice(cut) };
}

/**
 * What the templates of a value read by name. A name a loop of the template itself gives is no
 * variable up to its end (AFS-573); where that is not sure, every name counts.
 */
function namesRead(value: string): string[] {
  const all = codes(value);
  const flat = () => all.flatMap(({ code }) => variables(code));
  if (!all.some((c) => c.statement)) return flat();
  // Of a map or a list each text is a template of its own.
  if (dataOf(value) || piecesOf(value).some((p) => p.kind === 'raw')) return flat();
  const out: string[] = [];
  /** The loops and conditions it is in, with the names of each. */
  const open: { loop: boolean; names: ReadonlySet<string> }[] = [];
  const read = (code: string) => {
    const any = ANY_NAME.test(code);
    for (const w of variables(code)) if (any || !open.some((o) => o.names.has(w))) out.push(w);
  };
  for (const { code, statement } of all) {
    const word = statement ? /^[-+]?\s*(\w+)/.exec(code)?.[1] : undefined;
    if (word === 'for') {
      const loop = loopOf(code);
      if (!loop) return flat();
      read(loop.over);
      open.push({ loop: true, names: loop.names });
      read(loop.inside);
      continue;
    }
    if (word === 'if') open.push({ loop: false, names: new Set() });
    const last = open.at(-1);
    if (word === 'else' && last?.loop) last.names = new Set();
    if (word === 'endfor' || word === 'endif') {
      if (last?.loop !== (word === 'endfor')) return flat();
      open.pop();
    }
    read(code);
  }
  return open.length ? flat() : out;
}

/** The facts a template reads out of `ansible_facts`, each as a pattern of their names. */
export function factsRead(code: string): RegExp[] {
  const out: RegExp[] = [];
  for (const m of code.matchAll(/\bansible_facts\b/g)) {
    const rest = code.slice((m.index ?? 0) + m[0].length).replace(/^['"]\s*\]/, '');
    if (/^\s*is\s+(not\s+)?(un)?defined\b/.test(rest)) continue;
    const name =
      /^\s*\.\s*(?!get\s*\()(\w+)(?!\w*\s*\()/.exec(rest)?.[1] ??
      /^\s*(?:\.\s*get\s*\(|\[)\s*(['"])(\w+)\1\s*[\]),]/.exec(rest)?.[2];
    out.push(name === undefined ? ANY : new RegExp(`^${name}$`));
  }
  return out;
}

/** A fact that a template does not name: it can be any. */
export const ANY = /^/;
const OPEN = '([{';
const CLOSE = ')]}';

/** The end of what the bracket at `from` opens; the code's end when it is not closed. */
function closing(mask: string, from: number): number {
  let depth = 0;
  for (let i = from; i < mask.length; i++) {
    if (OPEN.includes(mask[i] as string)) depth++;
    else if (CLOSE.includes(mask[i] as string) && --depth === 0) return i;
  }
  return mask.length;
}

/** The parts of `code` between the separators that stand in no bracket and no text. */
function parts(code: string, separators: string): string[] {
  const mask = masked(code);
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < mask.length; i++) {
    const c = mask[i] as string;
    if (depth === 0 && separators.includes(c)) {
      out.push(code.slice(from, i));
      from = i + 1;
    } else if (OPEN.includes(c)) depth++;
    else if (CLOSE.includes(c)) depth--;
  }
  out.push(code.slice(from));
  return out;
}

const LITERAL = /^\s*(?:'([^'\\]*)'|"([^"\\]*)")\s*$/;

/** The names an expression can come to, as a pattern; undefined: fixed texts, read as words are. */
function nameOf(expression: string): RegExp | undefined {
  if (LITERAL.test(expression)) return undefined;
  const list = /^\s*\[(.*)\]\s*$/s.exec(expression)?.[1];
  if (list !== undefined && parts(list, ',').every((p) => LITERAL.test(p))) return undefined;
  const pieces = parts(expression, '~+');
  if (pieces.length < 2) return ANY;
  const text = pieces.map((p) => {
    const m = LITERAL.exec(p);
    return m ? (m[1] ?? m[2] ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '.*';
  });
  return new RegExp(`^${text.join('')}$`);
}

/** The variables a template reads by a name it puts together itself, each as a pattern. */
function computed(code: string, statement: boolean): RegExp[] {
  const out: RegExp[] = [];
  const mask = masked(code);
  const add = (expression: string) => {
    const name = nameOf(expression);
    if (name) out.push(name);
  };
  // Another file's template reads what it likes.
  if (statement && /^-?\s*(include|import|from|extends)\b/.test(code)) out.push(ANY);
  for (const m of mask.matchAll(/(?<![\w.])(?:lookup|query|q)\s*\(/g)) {
    const from = (m.index ?? 0) + m[0].length;
    const args = parts(code.slice(from, closing(mask, from - 1)), ',');
    const plugin = LITERAL.exec(args[0] ?? '');
    const kind = (plugin?.[1] ?? plugin?.[2])?.replace(/^ansible\.(builtin|legacy)\./, '');
    if (kind === undefined || kind === 'template') out.push(ANY);
    if (kind !== 'vars') continue;
    for (const arg of args.slice(1)) if (!/^\s*\w+\s*=(?!=)/.test(arg)) add(arg);
  }
  for (const m of mask.matchAll(/(?<![\w.])(host)?vars\b/g)) {
    let at = (m.index ?? 0) + m[0].length;
    /** What stands behind it: `[...]`, `.name` or `.get(...)`, one after the other. */
    const steps: string[] = [];
    while (steps.length < (m[1] ? 2 : 1)) {
      const rest = mask.slice(at);
      const dot = /^\s*\.\s*(\w+)/.exec(rest);
      const open = /^\s*(?:\.\s*get\s*)?([[(])/.exec(rest);
      if (open) {
        const from = at + open[0].length;
        const end = closing(mask, from - 1);
        const inner = code.slice(from, end);
        steps.push(open[1] === '(' ? (parts(inner, ',')[0] ?? '') : inner);
        at = end + 1;
      } else if (dot) {
        // `.items()` and its like give all there is.
        const all = /^\s*\(/.test(rest.slice(dot[0].length));
        steps.push(all ? '' : `'${dot[1]}'`);
        at += dot[0].length;
      } else break;
    }
    const rest = mask.slice(at);
    if (steps.length === (m[1] ? 2 : 1)) {
      add(steps.at(-1) ?? '');
      continue;
    }
    // Whether a host is there at all reads none of its variables.
    if (/^\s*is\s+(not\s+)?(un)?defined\b/.test(rest)) continue;
    if (!steps.length && /\bin\s*$/.test(mask.slice(0, m.index))) continue;
    // `extract(hostvars, 'mgmt_ip')`, `map('extract', hostvars, ['net', 'ip'])`.
    const comma = /^\s*,/.exec(rest);
    if (m[1] && !steps.length && comma) add(parts(code.slice(at + comma[0].length), ',)')[0] ?? '');
    else out.push(ANY);
  }
  return out;
}

/**
 * Lookups that only turn what they are given: the others read files, the controller or the network.
 * AFS-573: and `env`: the server and its credentials give a run its environment, no input is in it and
 * no step changes it.
 */
const INSIDE =
  /^((ansible\.(builtin|legacy|utils)|community\.general)\.)?(env|vars|items|dict|list|flattened|indexed_items|nested|together|sequence|subelements|random_choice|cartesian|index_of|get_path|to_paths)$/;
const FILES = '(?:\\w+\\.)*(?:fileglob|expandvars|expanduser|realpath)';
const TESTS =
  '(?:\\w+\\.)*(?:exists|(?:is_)?(?:file|link|mount|same_file)|directory|is_dir|link_exists|resolvable)';
const OUTSIDE = new RegExp(`\\|\\s*(${FILES})\\b|\\bis\\s+(?:not\\s+)?(${TESTS})\\b`);
/** The same, given by name: `map('realpath')`, `select('exists')`. */
const OUTSIDE_NAMED = new RegExp(
  `\\|\\s*(?:map|select|reject|selectattr|rejectattr)\\s*\\([^)]*(['"])(${FILES}|${TESTS})\\1`,
);

/**
 * AFS-573: what a template reads that is neither the inventory nor the run's own: a step of the run
 * may have written it before.
 */
function outsideOf(code: string, statement: boolean): string | undefined {
  const mask = masked(code);
  if (statement && /^[-+]?\s*(include|import|from|extends)\b/.test(code)) return 'another file';
  for (const m of mask.matchAll(/(?<![\w.])(?:(?:lookup|query)\b|q(?=\s*\())(\s*\()?/g)) {
    const from = (m.index ?? 0) + m[0].length;
    const name = m[1]
      ? LITERAL.exec(parts(code.slice(from, closing(mask, from - 1)), ',')[0] ?? '')
      : undefined;
    const kind = name?.[1] ?? name?.[2];
    if (kind === undefined) return 'a lookup it names when it runs';
    if (!INSIDE.test(kind)) return `the lookup ${kind}`;
  }
  const filter = OUTSIDE.exec(mask);
  const named = filter?.[1] ?? filter?.[2] ?? OUTSIDE_NAMED.exec(code)?.[2];
  return named && `${named}, which looks at the controller`;
}

export interface Turns {
  /** The inventory's variables. */
  defs: NonNullable<InventoryNames['defs']>;
  /** The names of the run's inputs. */
  inputs: ReadonlySet<string>;
  /** What the run's code gives a value to. */
  sets: Assigned;
  /** What it can set besides, without a name in its code. */
  open?: OpenNames;
}

/** The names a template gives a value itself. */
const ownNames = (all: readonly { code: string; statement: boolean }[]) =>
  new Set(
    all.flatMap(({ code, statement }) => {
      const names = statement ? /^[-+]?\s*set\s+([\w\s,]+)/.exec(code)?.[1] : undefined;
      return names?.match(/\w+/g) ?? [];
    }),
  );

/**
 * What the templates of `values` come from that is not known before the run, also through other
 * variables: "the input x", "x, which the run sets". `fixed`: a name the code gives only fixed
 * texts counts as known (the way to a device, never its address).
 */
export function turnedBy(
  values: readonly string[],
  { defs, inputs, sets, open }: Turns,
  {
    fixed = false,
    /** Only an input counts: what a task registers is the device's own, as a fact is. */
    onlyInputs = false,
    /** With `onlyInputs`: what the results are made of, by their names: an input there counts too. */
    results = undefined as Assigned | undefined,
    /** What is read outside the inventory counts too. */
    outside = false,
    /** AFS-573: facts that a step can write on the device count too; `own`: only those surely so. */
    facts = undefined as 'all' | 'own' | undefined,
    seen = new Set<string>(),
  } = {},
): string | undefined {
  const pending = [...values];
  let beyond: string | undefined;
  const fact = (name: string) => {
    // AFS-582: a fact that a module of this run gives stands over the inventory's own.
    const over = facts === 'all' && open?.facts?.has(name.replace(/^ansible_(?!facts)/, ''));
    if (over || (facts && writtenFact(name, facts === 'own', Object.hasOwn(defs, name))))
      beyond ??= `${name}, a fact that a step can write on the device`;
  };
  const known = (name: string) => {
    const given = sets.get(name);
    return !given || onlyInputs || (fixed && given.every((v) => v !== undefined));
  };
  const read = (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    for (const d of Object.hasOwn(defs, name) ? (defs[name] ?? []) : [])
      pending.push(d.template ?? d.value ?? '');
    if (fixed || onlyInputs) for (const v of sets.get(name) ?? []) pending.push(v ?? '');
    for (const v of results?.get(name) ?? []) pending.push(v ?? '');
  };
  /** The facts the run keeps itself; what a device says of itself is none of them. */
  const kept = [...sets.keys()].filter((n) => n.startsWith(KEPT));
  for (let value = pending.pop(); value !== undefined; value = pending.pop()) {
    const all = codes(value);
    const own = ownNames(all);
    for (const word of namesRead(value)) {
      if (inputs.has(word)) return `the input ${word}`;
      if (seen.has(word)) continue;
      if (!known(word)) return `${word}, which the run sets`;
      const set = own.has(word) ? undefined : opened(word, open, sets.has(word));
      if (set) return `${word}, ${set}`;
      if (!own.has(word)) fact(word);
      read(word);
    }
    for (const { code, statement } of all) {
      if (outside) beyond ??= outsideOf(code, statement);
      for (const at of factsRead(code)) {
        for (const name of kept) {
          if (!at.test(name.slice(KEPT.length)) || seen.has(name)) continue;
          if (!known(name)) return `${name}, which the run sets`;
          read(name);
        }
        const given = [...(open?.names ?? [])].find(([n]) => at.test(n.replace(/^ansible_/, '')));
        if (given) return `ansible_facts.${given[0]}, ${given[1]}`;
        if (at !== ANY) fact(inFacts(at.source.slice(1, -1)));
        else if (facts) beyond ??= 'a fact it names when it runs';
      }
      for (const name of computed(code, statement)) {
        const put = 'a name it puts together when it runs, which can be';
        const input = [...inputs].find((n) => name.test(n));
        if (input !== undefined) return `${put} the input ${input}`;
        const set = [...sets.keys()].find((n) => name.test(n) && !kept.includes(n) && !known(n));
        if (set !== undefined) return `${put} ${set}, which the run sets`;
        if (facts && canBeFact(name)) beyond ??= `${put} a fact that a step can write`;
        const there = Object.keys(defs).some((n) => name.test(n));
        const free =
          open?.any ??
          [...(open?.names ?? [])].find(([n]) => name.test(n))?.[1] ??
          (there ? undefined : open?.missing);
        if (free) return `${put} one ${free}`;
        for (const n of [
          ...Object.keys(defs),
          ...(fixed || onlyInputs ? sets.keys() : []),
          ...(results?.keys() ?? []),
        ])
          if (name.test(n)) read(n);
      }
    }
  }
  return beyond;
}
