// R3T6-1, R3T6-9, R3T6-10: how Ansible reads what looks wrong in an inventory (2.19 to 2.21, compared
// with ansible-inventory). The designer has these rules after 2.0.0-rc.10; until the pin moves the
// server gives it files it reads the same way, and says the rest itself. A designer that knows them
// gets the files as they are.
import {
  type InventoryProblem,
  iniEntries,
  iniHostWords,
  readSource,
} from '@ansible-flow/core/inventory/origins';
import { isScalar, type Pair, parseDocument, visit } from 'yaml';
import { lineFinder } from './lines';

/** `goesOn`: Ansible reads the file all the same, though not as it is written. */
export type Said = InventoryProblem & { goesOn?: true };

const TWICE = 'all:\n  hosts:\n    a: {b: 1}\n    a: {c: 1}\n';
export const READS_TWICE = !readSource('a.yml', TWICE, 'yaml').problems.some((p) =>
  /unique/.test(p.message),
);
const READS_SECTIONS = iniEntries('a', '[a:hosts]\n')[0]?.name === 'a';

/** Of a designer that does not mark them: it leaves a key out, or reads a value as a name. */
const GOES_ON =
  /has a value where its hosts, vars and children belong|a group holds hosts, vars and children only| is a value: write |^Ansible does not read this (file|folder): it uses |not read here \(too large, a link/;
export const marked = (p: InventoryProblem): Said =>
  GOES_ON.test(p.message) ? { ...p, goesOn: true } : p;

/** A text with what Ansible leaves out as blanks, so each line stays where it is. */
interface Readable {
  text: string;
  /** The names written more than once, each with its lines (zero-based), the last one counting. */
  twice: { name: string; lines: number[] }[];
  /** Why the file is not changed here: it is not shown as it is written. */
  noEdit?: string;
  /** It cannot be read here as Ansible reads it. */
  lost?: true;
}

const blank = (text: string) => text.replace(/[^\r\n]/g, ' ');

/** Whether a mapping of the text has a key twice; read with the pairs that count only. */
function lastOnly(text: string): Readable | undefined {
  let doc: ReturnType<typeof parseDocument>;
  try {
    doc = parseDocument(text, { uniqueKeys: false, logLevel: 'error' });
  } catch {
    return undefined;
  }
  if (doc.errors.length) return undefined;
  const twice: Readable['twice'] = [];
  const out: [number, number][] = [];
  const lineAt = lineFinder(text);
  let whole = true;
  visit(doc, {
    Map: (_, map) => {
      const seen = new Map<string, Pair[]>();
      for (const pair of map.items) {
        const { key } = pair;
        if (!isScalar(key) || !key.range) return;
        if (key.value === '<<' && key.source === '<<') continue;
        const id = `${typeof key.value}:${key.value}`;
        const had = seen.get(id);
        if (had) had.push(pair);
        else seen.set(id, [pair]);
      }
      for (const pairs of seen.values()) {
        if (pairs.length < 2) continue;
        const starts = pairs.map((p) => (p.key as { range: number[] }).range[0] as number);
        twice.push({
          name: String((pairs[0] as { key: { value: unknown } }).key.value),
          lines: starts.map(lineAt),
        });
        pairs.slice(0, -1).forEach((pair, i) => {
          const key = pair.key as { range: number[] };
          const colon = text.indexOf(':', key.range[1]) + 1;
          const value = (pair.value as { range?: number[] } | null)?.range?.[1] ?? 0;
          let end = Math.max(colon, value);
          if (map.flow) {
            const comma = /^\s*,/.exec(text.slice(end));
            if (!comma) whole = false;
            end += comma?.[0].length ?? 0;
          }
          out.push([starts[i] as number, end]);
        });
      }
    },
  });
  if (!twice.length) return undefined;
  twice.sort((a, b) => (a.lines.at(-1) as number) - (b.lines.at(-1) as number));
  let read = text;
  for (const [from, to] of out)
    read = read.slice(0, from) + blank(read.slice(from, to)) + read.slice(to);
  const again = parseDocument(read, { uniqueKeys: true, logLevel: 'silent' });
  // An anchor in a part left out may be named elsewhere: such a file is not read here.
  const anchors =
    text.includes('*') && out.some(([from, to]) => text.slice(from, to).includes('&'));
  return !whole || again.errors.length || anchors
    ? { text, twice, lost: true }
    : { text: read, twice };
}

export function readable(path: string, kind: string, text: string): Readable {
  if (kind === 'ini' && !READS_SECTIONS && /^[ \t]*\[[^\]:\s]+:hosts\]/m.test(text))
    return {
      text: text.replace(/^([ \t]*\[[^\]:\s]+):hosts\]/gm, '$1]      '),
      twice: [],
      noEdit: `${path} has a section written [group:hosts]: write [group], or change the file on the Files tab`,
    };
  if (kind !== 'yaml' || READS_TWICE) return { text, twice: [] };
  const read = lastOnly(text);
  if (!read) return { text, twice: [] };
  const [first] = read.twice as [Readable['twice'][number]];
  return {
    ...read,
    noEdit: `${path} writes ${first.name} more than once (lines ${first.lines.map((l) => l + 1).join(', ')}), and Ansible uses only the last: take the others out on the Files tab first`,
  };
}

/** What is said of names written more than once; `strict`: ansible.cfg has them refused. */
export function twiceProblems(file: string, twice: Readable['twice'], strict: boolean): Said[] {
  return twice.map(({ name, lines }) => {
    const before = lines.slice(0, -1).map((l) => l + 1);
    const line = lines.at(-1) as number;
    return strict
      ? {
          file,
          line,
          message: `${name} is written more than once here, and ansible.cfg has Ansible refuse that (duplicate_dict_key = error)`,
        }
      : {
          file,
          line,
          message: `${name} is written more than once here (also on line ${before.join(', ')}): Ansible uses only this last one`,
          goesOn: true as const,
        };
  });
}

/**
 * Groups an INI file only names, in `[group:vars]` or under `:children`: Ansible refuses the file at
 * its end when no section and no source read before it (`known`) has them.
 */
export function undefinedGroups(file: string, text: string, known: ReadonlySet<string>): Said[] {
  if (READS_SECTIONS) return [];
  const groups = new Set(['all', 'ungrouped', ...known]);
  const waiting = new Map<string, Said>();
  let parent = '';
  text.split(/\r?\n/).forEach((raw, line) => {
    const t = raw.trim();
    if (!t || /^[#;]/.test(t)) return;
    const header = /^\[([^:\]\s]+)(?::(\w+))?\]\s*(?:#.*)?$/.exec(t);
    if (header) {
      const [, name = '', what] = header;
      parent = what === 'children' ? name : '';
      if (what !== 'vars') waiting.delete(name);
      else if (!groups.has(name))
        waiting.set(name, {
          file,
          line,
          message: `[${name}:vars]: no group ${name} is written, so Ansible refuses the file. Write [${name}] too`,
        });
      groups.add(name);
      return;
    }
    const child = parent && t.split(/[\s#]/)[0];
    if (child && !groups.has(child) && !waiting.has(child))
      waiting.set(child, {
        file,
        line,
        message: `${child} under [${parent}:children]: no group ${child} is written, so Ansible refuses the file. Write [${child}] too`,
      });
  });
  return [...waiting.values()];
}

/** How a word after a host was likely meant. The value is not repeated: it may be a password. */
function wordHint(words: readonly string[], at: number): string {
  const word = words[at] as string;
  if (word.startsWith(';')) return 'after a host only # starts a comment';
  const before = at > 1 ? (words[at - 1] as string) : '';
  const eq = before.indexOf('=');
  if (eq > 0) return `a value with a blank stands in quotes: ${before.slice(0, eq)}="..."`;
  if (/^(\d+(\.\d+){3}|[0-9a-f]*:[0-9a-f:]+|[\w-]+(\.[\w-]+)+)$/i.test(word))
    return `a host's address is written ansible_host=${word}`;
  return 'a variable is written name=value, each host stands on a line of its own';
}

/** A problem with a hint that fits its line; undefined: Ansible has nothing against that line. */
export function fitting(
  p: InventoryProblem,
  text: string | undefined,
): InventoryProblem | undefined {
  // `h1: ""` gives the host no variables.
  if (/ has the value : a host's variables/.test(p.message)) return undefined;
  const said = /^(\S+: ".*" is not name=value) \(a host's address is written ansible_host=/s.exec(
    p.message,
  )?.[1];
  const words = said && iniHostWords((text ?? '').split(/\r?\n/)[p.line]?.trim() ?? '');
  const at = words ? words.findIndex((w, i) => i > 0 && !w.includes('=')) : -1;
  return words && at > 0 ? { ...p, message: `${said} (${wordHint(words, at)})` } : p;
}
