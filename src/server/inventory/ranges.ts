// AFS-569: host ranges Ansible refuses (sw[01-04] for sw[01:04]). It stops reading the file there and
// leaves out every host written after it, so the pages say so before a run is started. The rules are
// Ansible's own (`expand_hostname_range`), the same on 2.19 to 2.21.
//
// The designer has them from 2.0.0 (`rangeProblem`); a line it names already is not named twice.
import { isAlias, isMap, isScalar, type Pair, parseDocument, type YAMLMap } from 'yaml';
import { hostWord } from './hostName';
import { lineFinder } from './lines';

const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
/** An IPv6 address with a port: its brackets are no range. */
const ADDRESS_PORT = /^\[[0-9a-f.]*:[0-9a-f.]*:[0-9a-f:.]*\]:\d+$/i;
const WHOLE = /^\s*[+-]?\d+\s*$/;

/** Why Ansible does not take the first range of a name; the name with it filled in; or neither. */
function firstRange(name: string): { why: string } | { next: string } | undefined {
  const open = name.indexOf('[');
  if (open < 0 || ADDRESS_PORT.test(name)) return undefined;
  const close = name.indexOf(']');
  if (close < open || name.includes('|')) return { why: 'its brackets do not close' };
  const bounds = name.slice(open + 1, close).split(':');
  if (bounds.length !== 2 && bounds.length !== 3)
    return { why: 'a range is [first:last] or [first:last:step]' };
  const from = bounds[0] || '0';
  const [, to = '', by = '1'] = bounds;
  if (!to) return { why: 'it has no last value' };
  const width = from.length > 1 && from.startsWith('0') ? from.length : 0;
  if (width && width !== to.length) return { why: `${from} and ${to} have different lengths` };
  if (!WHOLE.test(by) || Number(by) === 0) return { why: `its step ${by} is not a number above 0` };
  const next = { next: `${name.slice(0, open)}${from}${name.slice(close + 1)}` };
  const [a, z] = [LETTERS.indexOf(from), LETTERS.indexOf(to)];
  if (a >= 0 && z >= 0) return a > z ? { why: `${from} comes after ${to}` } : next;
  if (!WHOLE.test(from) || !WHOLE.test(to))
    return { why: `${from} and ${to} are not two numbers or letters` };
  return next;
}

export function rangeProblem(name: string): string | undefined {
  if (name.endsWith(':'))
    return `${name} ends with a colon, which Ansible keeps for a port, so it stops there, without the hosts after it. Write ${name.replace(/:+$/, '')}`;
  // The brackets of `[192.0.2.7]:22` are no range.
  let left = hostWord(name).name;
  for (let n = 0; n < 20; n++) {
    const range = firstRange(left);
    if (!range) return undefined;
    if ('why' in range)
      return `${name}: Ansible does not read this range (${range.why}) and stops there, without the hosts after it. Write it like sw[01:04]`;
    left = range.next;
  }
  return undefined;
}

interface Text {
  path: string;
  /** What reads it, when that is known: ini or yaml. */
  kind?: string;
  text: string;
}
interface Found {
  file: string;
  line: number;
  message: string;
}

/**
 * A mapping's pairs as Ansible has them: of a name written twice, the last. The parser's own check
 * for such names compares each with every other: minutes for a large inventory.
 */
function lastPairs(map: YAMLMap): Pair[] {
  const by = new Map<unknown, Pair>();
  for (const pair of map.items) by.set(isScalar(pair.key) ? pair.key.value : pair, pair);
  return [...by.values()];
}

/** The host names written in an inventory's file, each with the character or line it is at. */
function namesIn({ path, text, kind }: Text): { name: string; line: number }[] {
  if (!text.includes('[') && !/^\s*\S*:(\s|$)/m.test(text)) return [];
  const yaml =
    kind === 'yaml' ||
    (kind !== 'ini' &&
      (/\.(ya?ml|json)$/i.test(path) ||
        (!/\.ini$/i.test(path) && /^(---|[\w-]+:\s*$)/m.test(text))));
  if (!yaml) {
    let vars = false;
    return text.split(/\r?\n/).flatMap((raw, line) => {
      const said = raw.trim();
      const section = /^\[([^\]]+)\]\s*(#.*)?$/.exec(said);
      if (section) vars = /:(vars|children)$/.test(section[1] as string);
      if (section || vars || !said || /^[#;]/.test(said)) return [];
      return [{ name: said.split(/\s/)[0] as string, line }];
    });
  }
  const out: { name: string; line: number }[] = [];
  const doc = parseDocument(text, { uniqueKeys: false, logLevel: 'silent' });
  if (doc.errors.length) return [];
  const lineAt = lineFinder(text);
  const groups = (node: unknown, depth: number) => {
    const map = isAlias(node) ? node.resolve(doc) : node;
    if (!isMap(map) || depth > 30) return;
    for (const pair of lastPairs(map)) {
      const group = isAlias(pair.value) ? pair.value.resolve(doc) : pair.value;
      if (!isMap(group)) continue;
      const parts = lastPairs(group);
      const part = (name: string) =>
        parts.find((p) => isScalar(p.key) && p.key.value === name)?.value;
      const hosts = part('hosts');
      if (isMap(hosts))
        for (const host of lastPairs(hosts))
          if (isScalar(host.key) && typeof host.key.value === 'string')
            out.push({ name: host.key.value, line: lineAt(host.key.range?.[0] ?? 0) });
      groups(part('children'), depth + 1);
    }
  };
  groups(doc.contents, 0);
  return out;
}

/** The ranges of these files that Ansible refuses, but for the lines `known` names already. */
export function rangeProblems(texts: readonly Text[], known: readonly Found[] = []): Found[] {
  const had = new Set(known.map((p) => `${p.file}:${p.line}`));
  const out: Found[] = [];
  for (const file of texts)
    for (const { name, line } of namesIn(file)) {
      const message = rangeProblem(name);
      const at = `${file.path}:${line}`;
      if (!message || had.has(at)) continue;
      had.add(at);
      out.push({ file: file.path, line, message });
    }
  return out;
}
