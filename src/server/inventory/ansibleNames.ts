// The names of an inventory as Ansible has them. A designer up to 2.0.0-rc.10 takes `bare:2222` and
// `"sw-01"` for the names as they stand and says nothing of a name YAML reads as a number: so a
// device was shown, offered and checked against a scope under a name no run knows. The static files
// are given to it with the names Ansible makes of them, each line staying where it is, and a change
// is written back with each word as it was. A designer that reads them itself gets the files as
// they are.
import { inlineVars } from '@ansible-flow/core/inventory/edit';
import type { InventoryData, InventoryFs } from '@ansible-flow/core/inventory/files';
import {
  defaultInventory,
  type InventoryProblem,
  iniEntries,
  readSource,
  sourceKind,
  yamlProblems,
} from '@ansible-flow/core/inventory/origins';
import {
  type InventoryChangeOp,
  type InventoryPlan,
  type InventoryPlanError,
  planInventoryChanges,
} from '@ansible-flow/core/inventory/plan';
import { buildVarIndex, type VarIndex } from '@ansible-flow/core/inventory/varIndex';
import { ansibleScalar, nodeOf, pairsOf, parseAnsible } from '@ansible-flow/core/yaml/ansible';
import { isMap, isScalar } from 'yaml';
import { hostWord, iniHost, nameProblem, renamedWord } from './hostName';

const READS_NAMES = iniEntries('hosts', 'a:22')[0]?.name === 'a';
/** Of a variable written in two files a run uses the last; such a designer shows the first. */
const LAST_WINS =
  inlineVars(
    ['1', '2'].map((path) => ({ path, kind: 'ini' as const, text: `h v=${path}\n` })),
    { host: 'h' },
  )[0]?.file === '2';
const SAYS_NUMBERS = yamlProblems('hosts.yml', 'all:\n  hosts:\n    10:\n').length > 0;

/** A host where a file writes it. */
interface Written {
  /** As Ansible names it. */
  name: string;
  /** Its word: the name with its port, and that word as it is written, perhaps in quotes. */
  word: string;
  raw: string;
  /** INI: a comment begins right after the word. */
  glued?: boolean;
  start: number;
  end: number;
  /** The designer reads another name there. */
  other: boolean;
}

type Kind = 'ini' | 'yaml';
const isStaticKind = (kind: string): kind is Kind => kind === 'ini' || kind === 'yaml';

function iniHosts(text: string): Written[] {
  const out: Written[] = [];
  let hosts = true;
  let at = 0;
  for (const raw of text.split('\n')) {
    const from = at + raw.length - raw.trimStart().length;
    at += raw.length + 1;
    const line = raw.trim();
    if (!line || /^[#;]/.test(line)) continue;
    // The sections as the designer finds them.
    const header = /^\[([^\]:]+)(?::(vars|children))?\]/.exec(line);
    if (header && !hostWord(line.split(/\s+/)[0] as string).port) {
      hosts = !header[2];
      continue;
    }
    if (!hosts) continue;
    const { name, word, written } = iniHost(line);
    out.push({
      name,
      word,
      raw: written,
      glued: /^#/.test(line.slice(written.length)),
      start: from,
      end: from + written.length,
      // It takes a name to end at a blank, whatever quotes are round it: such a one stays.
      other: line.split(/\s+/)[0] !== name && !/[\s"'\\#]/.test(name),
    });
  }
  return out;
}

/** A name with a port, or a key that is no text: most files have neither, and are read once. */
const WORTH = /:\d+["']?\s*:|^\s*\?|^\s*["']?\d{4}-\d/m;
const KEY = /(?:^|[{,\s])([^\s"'#{},][^\s"'#{},]*?)\s*:(?=\s|$)/gm;
const worthReading = (text: string) =>
  WORTH.test(text) || [...text.matchAll(KEY)].some(([, key = '']) => ansibleScalar(key) !== key);

/** `all`: also of a file where no name is written another way. */
function yamlHosts(
  file: string,
  text: string,
  all = false,
): { hosts: Written[]; problems: InventoryProblem[] } {
  const hosts: Written[] = [];
  const problems: InventoryProblem[] = [];
  const none = { hosts, problems };
  if (!all && !worthReading(text)) return none;
  let top: unknown;
  try {
    const doc = parseAnsible(text);
    if (doc.errors.length) return none;
    top = nodeOf(doc.contents);
  } catch {
    return none;
  }
  const seen = new Set<unknown>();
  const said = new Set<unknown>();
  const taken = new Set<unknown>();
  const named = (key: unknown, of: 'host' | 'group') => {
    const message = said.has(key) ? undefined : nameProblem(key, of);
    said.add(key);
    if (!message) return;
    const start = (key as { range?: number[] }).range?.[0] ?? 0;
    problems.push({ file, line: text.slice(0, start).split('\n').length - 1, message });
  };
  const groups = (map: unknown, depth: number) => {
    if (!isMap(map) || depth > 32 || seen.has(map)) return;
    seen.add(map);
    for (const group of pairsOf(map)) {
      named(group.key, 'group');
      const held = nodeOf(group.value);
      if (!isMap(held)) continue;
      for (const part of pairsOf(held)) {
        const what = isScalar(part.key) ? part.key.value : undefined;
        const under = nodeOf(part.value);
        if (what === 'children') groups(under, depth + 1);
        if (what !== 'hosts' || !isMap(under) || seen.has(under)) continue;
        seen.add(under);
        const keys = pairsOf(under).map((p) => p.key);
        const words = new Set(keys.map((k) => (isScalar(k) ? String(k.value) : '')));
        for (const key of keys) {
          named(key, 'host');
          if (!isScalar(key) || key.value === null || !key.range || taken.has(key)) continue;
          taken.add(key);
          const word = String(key.value);
          const { name } = hostWord(word);
          const [start, end] = key.range;
          // `bare` beside `bare:2222` would be one key written twice: that one stays as it is.
          const other = name !== word && !words.has(name);
          words.add(name);
          hosts.push({ name, word, raw: text.slice(start, end), start, end, other });
        }
      }
    }
  };
  groups(top, 0);
  hosts.sort((a, b) => a.start - b.start);
  return none;
}

const hostsIn = (path: string, kind: Kind, text: string) =>
  kind === 'ini' ? iniHosts(text) : yamlHosts(path, text).hosts;

/** A word as a YAML key: in quotes unless it is plain text without them. */
const yamlKey = (word: string) =>
  /^\w[\w.-]*(?::\d+)?$/.test(word) && ansibleScalar(word) === word ? word : JSON.stringify(word);

function put(text: string, at: readonly { start: number; end: number; as: string }[]): string {
  let out = '';
  let from = 0;
  for (const { start, end, as } of at) {
    out += text.slice(from, start) + as;
    from = end;
  }
  return out + text.slice(from);
}

/** A static file with each host under its name. */
function withNames(path: string, kind: Kind, text: string): string {
  const other = hostsIn(path, kind, text).filter((h) => h.other);
  if (!other.length) return text;
  return put(
    text,
    other.map((h) => ({
      ...h,
      as:
        kind === 'yaml'
          ? yamlKey(h.name)
          : // A comment may begin right after the word.
            h.name + (h.glued ? ' ' : ''),
    })),
  );
}

/** What of an inventory's files Ansible refuses for a name, where the designer does not say it. */
export const refusedNames = (path: string, kind: string, text: string): InventoryProblem[] =>
  SAYS_NUMBERS || kind !== 'yaml' ? [] : yamlHosts(path, text).problems;

/** What `asAnsible` gives, to be shown only: of a variable in two files, with the value a run uses. */
export function asShown(data: InventoryData): InventoryData {
  const named = asAnsible(data);
  return LAST_WINS ? named : { ...named, texts: named.texts.toReversed() };
}

/** An inventory that was read, with its hosts under the names Ansible gives them. */
export function asAnsible(data: InventoryData): InventoryData {
  if (READS_NAMES && SAYS_NUMBERS) return data;
  const problems = data.texts.flatMap((t) => refusedNames(t.path, t.kind, t.text));
  const texts = READS_NAMES
    ? data.texts
    : data.texts.map((t) => {
        const text = isStaticKind(t.kind) ? withNames(t.path, t.kind, t.text) : t.text;
        return text === t.text ? t : { ...t, text };
      });
  const changed = new Map(
    texts.filter((t, i) => t.text !== data.texts[i]?.text).map((t) => [t.path, t]),
  );
  const again = new Map(
    [...changed].map(([path, t]) => [path, readSource(path, t.text, t.kind)] as const),
  );
  return {
    ...data,
    texts,
    entries: again.size
      ? data.sources.flatMap(
          (s) => again.get(s.path)?.entries ?? data.entries.filter((e) => e.file === s.path),
        )
      : data.entries,
    problems: [
      ...problems,
      ...[...again.values()].flatMap((a) => a.problems),
      ...data.problems.filter((p) => !again.has(p.file)),
    ],
  };
}

/**
 * The files for a reader of the designer's that opens the inventory itself. `refused` gets why
 * Ansible reads none of a file's hosts for the name of one.
 */
function namedFs(
  fs: InventoryFs,
  setting: string,
  refused: (problem: InventoryProblem) => void = () => undefined,
): InventoryFs {
  if (READS_NAMES && SAYS_NUMBERS) return fs;
  const clean = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  let sources: Promise<string[]> | undefined;
  const isSource = async (path: string) => {
    sources ??= (async () =>
      (setting ? [setting] : defaultInventory((await fs.read('ansible.cfg')) ?? '')).map(clean))();
    return (await sources).some((s) => path === s || path.startsWith(`${s}/`));
  };
  return {
    ...fs,
    read: async (given) => {
      const text = await fs.read(given);
      const path = clean(given);
      if (text === undefined || path === 'ansible.cfg') return text;
      if (/(^|\/)(host|group)_vars\//.test(path) || !(await isSource(path))) return text;
      const kind = sourceKind(path, text);
      if (!isStaticKind(kind)) return text;
      for (const p of refusedNames(path, kind, text)) refused(p);
      return READS_NAMES ? text : withNames(path, kind, text);
    },
  };
}

/** An index, with why Ansible reads none of the hosts of one of its files. */
export type NamedIndex = VarIndex & { refused?: string };

/** `buildVarIndex` with the hosts under the names a run knows them by. */
export async function namesIndex(
  fs: InventoryFs,
  options: Parameters<typeof buildVarIndex>[1],
): Promise<NamedIndex> {
  let first: InventoryProblem | undefined;
  const index = await buildVarIndex(
    namedFs(fs, options.inventory ?? '', (p) => {
      first ??= p;
    }),
    options,
  );
  // One written both ways in one group is there twice: `bare`, and `bare:2222`, no run's name.
  const all = new Set(index.hosts);
  const twice = (host: string) => {
    const { name } = hostWord(host);
    return name !== host && all.has(name);
  };
  const once = index.hosts.some(twice)
    ? {
        hosts: index.hosts.filter((h) => !twice(h)),
        groups: Object.fromEntries(
          Object.entries(index.groups).map(([name, g]) => [
            name,
            { ...g, hosts: g.hosts.filter((h) => !twice(h)) },
          ]),
        ),
      }
    : {};
  return {
    ...index,
    ...once,
    ...(first ? { refused: `${first.file} line ${first.line + 1}: ${first.message}` } : {}),
  };
}

const HOST_OPS = new Set(['remove_host', 'rename_host', 'move_host', 'set_var', 'remove_var']);
/** Ops that leave a host's lines in their order and number. */
const IN_PLACE = new Set(['set_var', 'remove_var', 'rename_host', 'rename_group']);

/**
 * `planInventoryChanges` on the names Ansible has. A host that is written with a port or in quotes
 * keeps them: `bare:2222` renamed to core-01 is `core-01:2222`.
 */
export function planNamed(
  data: InventoryData,
  given: readonly InventoryChangeOp[],
): InventoryPlan | InventoryPlanError {
  if (READS_NAMES) return planInventoryChanges(data, given);
  type Word = Pick<Written, 'raw' | 'word' | 'glued'> & { renamed?: true };
  const words = new Map<string, Map<string, Word[]>>();
  for (const { path, kind, text } of data.texts) {
    if (!isStaticKind(kind)) continue;
    const hosts = hostsIn(path, kind, text);
    if (!hosts.some((h) => h.other)) continue;
    const mine = new Map<string, Word[]>();
    for (const h of hosts) mine.set(h.name, [...(mine.get(h.name) ?? []), h]);
    words.set(path, mine);
  }
  if (!words.size) return planInventoryChanges(data, given);
  // A page opened before may still name a host by the word it is written with.
  const ops = given.map((op) => {
    const { host } = op as { host?: string };
    return host !== undefined && HOST_OPS.has(op.op)
      ? ({ ...op, host: hostWord(host).name } as InventoryChangeOp)
      : op;
  });
  const plan = planInventoryChanges(asAnsible(data), ops);
  if ('error' in plan) return plan;
  for (const mine of words.values())
    for (const op of ops) {
      if (op.op === 'remove_host' && !(op as { group?: string }).group) mine.delete(op.host);
      if (op.op !== 'rename_host') continue;
      const was = mine.get(op.host);
      if (!was) continue;
      mine.delete(op.host);
      const to = hostWord(op.to).name;
      const renamed = was.map(({ word }) => {
        const next = renamedWord(word, op.to);
        return { raw: next, word: next, renamed: true as const };
      });
      mine.set(to, [...(mine.get(to) ?? []), ...renamed]);
    }
  const inPlace = ops.every((op) => IN_PLACE.has(op.op));
  const writes: InventoryPlan['writes'] = [];
  for (const w of plan.writes) {
    const mine = words.get(w.path);
    if (!mine) {
      writes.push(w);
      continue;
    }
    const kind = data.texts.find((t) => t.path === w.path)?.kind === 'ini' ? 'ini' : 'yaml';
    const now = kind === 'ini' ? iniHosts(w.text) : yamlHosts(w.path, w.text, true).hosts;
    const turn = new Map<string, number>();
    const at: { start: number; end: number; as: string }[] = [];
    for (const h of now) {
      const was = mine.get(h.name);
      if (!was?.some((x) => x.word !== h.name || (kind === 'ini' && x.raw !== h.name))) continue;
      const n = turn.get(h.name) ?? 0;
      turn.set(h.name, n + 1);
      const same = was.every((x) => x.raw === was[0]?.raw);
      if (!same && (!inPlace || now.filter((x) => x.name === h.name).length !== was.length))
        return {
          error: `${h.name} is written in more than one way in ${w.path} (${[...new Set(was.map((x) => x.raw))].join(', ')}): change it on the Files tab. Nothing was changed.`,
        };
      const { raw, renamed, glued } = was[same ? 0 : n] as Word;
      at.push({
        ...h,
        ...(glued && w.text[h.end] === ' ' ? { end: h.end + 1 } : {}),
        as: kind === 'yaml' && renamed ? yamlKey(raw) : raw,
      });
    }
    writes.push({ ...w, text: put(w.text, at) });
  }
  return { ...plan, writes };
}
