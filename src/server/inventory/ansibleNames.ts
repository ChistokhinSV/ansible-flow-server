// The names of an inventory as Ansible has them. A designer up to 2.0.0-rc.10 takes `bare:2222` and
// `"sw-01"` for the names as they stand and says nothing of a name YAML reads as a number: so a
// device was shown, offered and checked against a scope under a name no run knows. The static files
// are given to it with the names Ansible makes of them, each line staying where it is, and a change
// is written back with each word as it was. A designer that reads them itself gets the files as
// they are.
import { inlineVars } from '@ansible-flow/core/inventory/edit';
import {
  type InventoryData,
  type InventoryFs,
  readInventory,
} from '@ansible-flow/core/inventory/files';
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
  pathBefore,
  planInventoryChanges,
} from '@ansible-flow/core/inventory/plan';
import { buildVarIndex, type VarIndex } from '@ansible-flow/core/inventory/varIndex';
import { ansibleScalar, nodeOf, pairsOf, parseAnsible } from '@ansible-flow/core/yaml/ansible';
import { isMap, isScalar } from 'yaml';
import { hostWord, iniHost, nameProblem, renamedWord } from './hostName';
import { takesMore } from './leaving';
import { lineFinder } from './lines';
import { isPaper, paperText, withoutPapers } from './papers';
import { rangeProblems } from './ranges';
import {
  fitting,
  marked,
  READS_TWICE,
  readable,
  type Said,
  twiceProblems,
  undefinedGroups,
} from './reads';
import { cfgText, type RepoFs } from './repoFs';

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
  const lineAt = lineFinder(text);
  const seen = new Set<unknown>();
  const said = new Set<unknown>();
  const taken = new Set<unknown>();
  const named = (key: unknown, of: 'host' | 'group') => {
    const message = said.has(key) ? undefined : nameProblem(key, of);
    said.add(key);
    if (!message) return;
    const start = (key as { range?: number[] }).range?.[0] ?? 0;
    problems.push({ file, line: lineAt(start), message });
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

/** What of an inventory's files Ansible refuses for a name. */
const refusedNames = (path: string, kind: string, text: string): InventoryProblem[] =>
  kind === 'yaml' ? yamlHosts(path, text).problems : [];

/** An inventory with its problems marked: those at which Ansible stops, and those it reads past. */
export type NamedData = Omit<InventoryData, 'problems'> & { problems: Said[] };

/** What `asAnsible` gives, to be shown only: of a variable in two files, with the value a run uses. */
export function asShown(given: InventoryData, strict = false): NamedData {
  const { data, notes } = withoutPapers(given);
  const read = asAnsible(data, strict);
  // A group such a file only names stops Ansible in that file alone.
  const problems = read.problems.filter((p) => !notes.some((n) => n.file === p.file));
  const named = notes.length ? { ...read, problems: [...problems, ...notes] } : read;
  return LAST_WINS ? named : { ...named, texts: named.texts.toReversed() };
}

/**
 * An inventory that was read, with its hosts under the names Ansible gives them, and of a name
 * written twice the last. `strict`: ansible.cfg has such a file refused.
 */
export function asAnsible(data: InventoryData, strict = false): NamedData {
  if (READS_NAMES && SAYS_NUMBERS && READS_TWICE) return data;
  const read = data.texts.map((t) => ({ ...t, read: readable(t.path, t.kind, t.text) }));
  const lost = new Set(read.filter((t) => t.read.lost).map((t) => t.path));
  const vars = data.varFiles.map((f) => ({ f, read: readable(f.path, 'yaml', f.text) }));
  const problems: Said[] = [
    ...(SAYS_NUMBERS ? [] : read.flatMap((t) => refusedNames(t.path, t.kind, t.read.text))),
    ...[...read, ...vars.map(({ f, read }) => ({ path: f.path, read }))].flatMap((t) =>
      twiceProblems(t.path, t.read.twice, strict),
    ),
  ];
  const known = new Set<string>();
  for (const [i, s] of data.sources.entries()) {
    const text = read.find((t) => t.path === s.path);
    // What a dynamic source before it has is not known here.
    if (text?.kind === 'ini' && data.sources.slice(0, i).every((x) => isStaticKind(x.kind)))
      problems.push(...undefinedGroups(text.path, text.read.text, known));
    // Read again only for an INI file after it: a large one takes a second.
    const asked = data.sources.slice(i + 1).some((x) => x.kind === 'ini');
    for (const e of text && asked ? readSource(text.path, text.read.text, text.kind).entries : [])
      if (e.type === 'group') known.add(e.name);
  }
  const texts = data.texts.map((t, i) => {
    const plain = read[i]?.read.text ?? t.text;
    const text = !READS_NAMES && isStaticKind(t.kind) ? withNames(t.path, t.kind, plain) : plain;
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
    varFiles: vars.map(({ f, read }) => (read.text === f.text ? f : { ...f, text: read.text })),
    entries: again.size
      ? data.sources.flatMap(
          (s) => again.get(s.path)?.entries ?? data.entries.filter((e) => e.file === s.path),
        )
      : data.entries,
    problems: [
      ...problems,
      ...[
        ...[...again.values()].flatMap((a) => a.problems),
        ...data.problems.filter((p) => !again.has(p.file) && !lost.has(p.file)),
      ].flatMap((p) => fitting(p, data.texts.find((t) => t.path === p.file)?.text) ?? []),
    ].map(marked),
  };
}

const cleaned = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');

/** `readInventory` with what Ansible makes of the files. */
export async function readNamed(
  fs: InventoryFs,
  inventory: string,
): Promise<{ read: InventoryData; strict: boolean }> {
  const read = await readInventory(fs, inventory);
  const cfg = (await fs.read('ansible.cfg')) ?? '';
  const defaults = cfgText(cfg)
    .split(/^[ \t]*(?=\[)/m)
    .find((section) => section.startsWith('[defaults]'));
  return { read, strict: /^duplicate_dict_key\s*[=:]\s*error\s*$/im.test(defaults ?? '') };
}

/**
 * The sources ansible.cfg names when a comment stands behind them: a designer up to 2.0.0-rc.10 takes
 * the comment for a part of the last name. Undefined: it reads them right.
 */
export function commentedSources(cfg: string): string[] | undefined {
  const right = defaultInventory(cfgText(cfg));
  return right.join('\n') === defaultInventory(cfg).join('\n') ? undefined : right;
}

/**
 * Why a part of the inventory a run reads could not be read here: a run may find other hosts in it.
 * Undefined: all was read, or is a dynamic source, which is said by itself.
 */
export function unreadSource(fs: InventoryFs, read: InventoryData): string | undefined {
  for (const s of read.sources) {
    if (s.kind === 'outside') return `${s.path} is outside the repository`;
    const why = (fs as Partial<RepoFs>).why?.(s.path);
    if (why) return why;
    const text = read.texts.find((t) => t.path === s.path);
    if (text && readable(text.path, text.kind, text.text).lost)
      return `${s.path} writes a name more than once with YAML anchors in it`;
  }
  return undefined;
}

/**
 * The first line at which Ansible stops reading one of the files, leaving out the hosts after it.
 * In a folder a file that is no inventory is no reason (a README, a Makefile, a requirements
 * file), as in the run's own check.
 */
export function stopsAt({ read, strict }: { read: InventoryData; strict: boolean }) {
  const data = asAnsible(read, strict);
  const named = new Set(data.named.map(cleaned));
  const ofHosts = new Set(
    read.texts.filter((t) => named.has(t.path) || !isPaper(t.path, t.text)).map((t) => t.path),
  );
  return [...data.problems, ...rangeProblems(data.texts, data.problems)].find(
    (p: Said) => ofHosts.has(p.file) && !p.goesOn,
  );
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
  let sources: Promise<string[]> | undefined;
  const isSource = async (path: string) => {
    sources ??= (async () =>
      (setting ? [setting] : defaultInventory((await fs.read('ansible.cfg')) ?? '')).map(
        cleaned,
      ))();
    return (await sources).some((s) => path === s || path.startsWith(`${s}/`));
  };
  const inFolder = async (path: string) => !(await sources)?.includes(path);
  return {
    ...fs,
    read: async (given) => {
      const text = await fs.read(given);
      const path = cleaned(given);
      if (text === undefined || path === 'ansible.cfg') return text;
      if (/(^|\/)(host|group)_vars\//.test(path)) return readable(path, 'yaml', text).text;
      if (!(await isSource(path))) return text;
      const kind = sourceKind(path, text);
      if (!isStaticKind(kind)) return text;
      const paper = (await inFolder(path)) ? paperText(path, kind, text) : undefined;
      if (paper) return paper.text;
      const plain = readable(path, kind, text).text;
      for (const p of refusedNames(path, kind, plain)) refused(p);
      return READS_NAMES ? plain : withNames(path, kind, plain);
    },
  };
}

export type NamedIndex = VarIndex & {
  /** Why Ansible reads none of the hosts of one of its files, for the name of one. */
  refused?: string;
  /** The file and line at which Ansible stops reading it, for whatever reason. */
  stops?: string;
  /**
   * Why a part of it could not be read here, though a run reads it: it is `cut` then, so a name it
   * does not list may be one, and nothing is taken for checked.
   */
  unread?: string;
};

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
  const read = await readNamed(
    // Its variables are not looked at: they stop nothing.
    { ...fs, list: async (p) => (/(^|\/)(host|group)_vars$/.test(p) ? [] : fs.list(p)) },
    options.inventory ?? '',
  );
  const unread = unreadSource(fs, read.read);
  const stops = stopsAt(read);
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
    ...(unread ? { unread, cut: 'files' as const } : {}),
    ...(stops ? { stops: `${stops.file}, line ${stops.line + 1}` } : {}),
    ...(first ? { refused: `${first.file} line ${first.line + 1}: ${first.message}` } : {}),
  };
}

const HOST_OPS = new Set(['remove_host', 'rename_host', 'move_host', 'set_var', 'remove_var']);
/** Ops that leave a host's lines in their order and number. */
const IN_PLACE = new Set(['set_var', 'remove_var', 'rename_host', 'rename_group']);

/**
 * `planInventoryChanges` on the names Ansible has. A file that writes a name twice is not changed:
 * with the last one taken out or renamed, the one before would count again.
 */
export function planNamed(
  data: InventoryData,
  ops: readonly InventoryChangeOp[],
): InventoryPlan | InventoryPlanError {
  const held = new Map<string, string>();
  let lost: string | undefined;
  const plain = <T extends { path: string; text: string }>(file: T, kind: string): T => {
    const read = readable(file.path, kind, file.text);
    if (read.noEdit) held.set(file.path, read.noEdit);
    if (read.lost) lost ??= read.noEdit;
    return read.text === file.text ? file : { ...file, text: read.text };
  };
  const texts = data.texts.map((t) => plain(t, t.kind));
  const varFiles = data.varFiles.map((f) => plain(f, 'yaml'));
  if (!held.size) return planWords(data, ops);
  const entries = texts.flatMap((t) => readSource(t.path, t.text, t.kind).entries);
  const plan = planWords({ ...data, texts, varFiles, entries }, ops);
  if ('error' in plan) return lost ? { error: `${lost}. Nothing was changed.` } : plan;
  const hit = plan.writes.map((w) => held.get(pathBefore(w.path, plan.renames))).find((w) => !!w);
  return hit ? { error: `${hit}. Nothing was changed.` } : plan;
}

function planKept(
  data: InventoryData,
  ops: readonly InventoryChangeOp[],
): InventoryPlan | InventoryPlanError {
  const plan = planInventoryChanges(data, ops);
  const more = 'error' in plan ? undefined : takesMore(data.texts, ops, plan);
  return more ? { error: `${more}. Nothing was changed.` } : plan;
}

/**
 * A host that is written with a port or in quotes keeps them: `bare:2222` renamed to core-01 is
 * `core-01:2222`.
 */
function planWords(
  data: InventoryData,
  given: readonly InventoryChangeOp[],
): InventoryPlan | InventoryPlanError {
  if (READS_NAMES) return planKept(data, given);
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
  if (!words.size) return planKept(data, given);
  // A page opened before may still name a host by the word it is written with.
  const ops = given.map((op) => {
    const { host } = op as { host?: string };
    return host !== undefined && HOST_OPS.has(op.op)
      ? ({ ...op, host: hostWord(host).name } as InventoryChangeOp)
      : op;
  });
  const plan = planKept(asAnsible(data), ops);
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
