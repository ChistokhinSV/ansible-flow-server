// R3T2-5: what a value of the run can turn. The address of a device is one way to another device;
// the connection, the port and what else chooses how it is reached are others: behind a console
// server another port is another device, and a connection of `local` is the controller. A fixed one
// is the inventory's own choice and is nobody's business here; one built from an input, or from a
// name put together only when it runs, is not known before the run.
import type { InventoryNames } from '../actions/store';

/** The variables that choose the way to a device, besides its address (`ADDRESS` in wrapped.ts). */
const WAYS = [
  'ansible_connection',
  'ansible_network_os',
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

/** R4T2-2: a `group_by`: the groups it puts a device into, whose variables the device gets. */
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
  const parts = text.trim().split(/\{\{.*?\}\}|\{%.*?%\}/s);
  const name = new RegExp(`^${parts.map(plain).join('.*')}$`, 's');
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

/** The code of a text's templates. */
function codes(given: string): { code: string; statement: boolean }[] {
  // Of a map or a list this is its JSON: the quotes of its texts are written with a backslash.
  const text = given.replaceAll('\\"', '"');
  const out: { code: string; statement: boolean }[] = [];
  for (let i = 0; i < text.length - 1; i++) {
    const kind = text[i + 1] as string;
    if (text[i] !== '{' || !'{%'.includes(kind)) continue;
    const end = kind === '{' ? '}}' : '%}';
    const mask = masked(text.slice(i + 2));
    // As Jinja does: the braces of a map inside do not end it.
    let depth = 0;
    let at = 0;
    for (; at < mask.length; at++) {
      if (depth <= 0 && mask.startsWith(end, at)) break;
      if (OPEN.includes(mask[at] as string)) depth++;
      else if (CLOSE.includes(mask[at] as string)) depth--;
    }
    // Quotes or brackets that do not pair: up to the first end, wherever it is.
    if (at >= mask.length) at = Math.max(text.indexOf(end, i + 2) - i - 2, 0) || mask.length;
    out.push({ code: text.slice(i + 2, i + 2 + at), statement: kind === '%' });
    i += 1 + at;
  }
  return out;
}

/** The names a template reads: an attribute or a text is one only behind `vars` and `hostvars`. */
function variables(template: string): string[] {
  const any = /\b(host)?vars\b/.test(template);
  const text = any ? template : template.replace(/'[^']*'|"[^"]*"/g, ' ');
  return [...text.matchAll(any ? /[A-Za-z_]\w*/g : /(?<![\w.])[A-Za-z_]\w*/g)].map(([w]) => w);
}

const ANY = /^/;
const OPEN = '([{';
const CLOSE = ')]}';

/** The code with its texts blanked out, each as long as it was. */
const masked = (code: string) =>
  code.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/gs, (s) => '\u0001'.repeat(s.length));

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

export interface Turns {
  /** The inventory's variables. */
  defs: NonNullable<InventoryNames['defs']>;
  /** The names of the run's inputs. */
  inputs: ReadonlySet<string>;
  /** What the run's code gives a value to. */
  sets: Assigned;
}

/**
 * What the templates of `values` come from that is not known before the run, also through other
 * variables: "the input x", "x, which the run sets". `fixed`: a name the code gives only fixed
 * texts counts as known (the way to a device, never its address).
 */
export function turnedBy(
  values: readonly string[],
  { defs, inputs, sets }: Turns,
  {
    fixed = false,
    /** Only an input counts: what a task registers is the device's own, as a fact is. */
    onlyInputs = false,
    seen = new Set<string>(),
  } = {},
): string | undefined {
  const pending = [...values];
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
  };
  for (let value = pending.pop(); value !== undefined; value = pending.pop())
    for (const { code, statement } of codes(value)) {
      for (const word of variables(code)) {
        if (inputs.has(word)) return `the input ${word}`;
        if (seen.has(word)) continue;
        if (!known(word)) return `${word}, which the run sets`;
        read(word);
      }
      for (const name of computed(code, statement)) {
        const put = 'a name it puts together when it runs, which can be';
        const input = [...inputs].find((n) => name.test(n));
        if (input !== undefined) return `${put} the input ${input}`;
        const set = [...sets.keys()].find((n) => name.test(n) && !known(n));
        if (set !== undefined) return `${put} ${set}, which the run sets`;
        for (const n of [...Object.keys(defs), ...(fixed || onlyInputs ? sets.keys() : [])])
          if (name.test(n)) read(n);
      }
    }
  return undefined;
}
