// AFS-488, AFS-486: the secrets in an inventory's text, hidden and put back. What is hidden is
// decided on the YAML as it reads (a name's value wherever it goes: one line, a flow map, a list, a
// block, an anchor used under a secret name), and a text that does not read is not shown at all.
// Putting back goes by host or group and name, never by order: a mask that cannot be matched for
// certain is refused.
import {
  type Document,
  isAlias,
  isMap,
  isPair,
  isScalar,
  isSeq,
  Lexer,
  type Node,
  type Pair,
  parseDocument,
  type YAMLMap,
  type YAMLSeq,
} from 'yaml';
import {
  NAME_MASK,
  namedSecret,
  secretInLine,
  secretInText,
  secretLooking,
  VALUE_MASK,
  VAULT_MASK,
} from './secretNames';

/** Every line of a text that does not read: what it holds cannot be known. */
export const UNREADABLE_MASK = '(hidden: the text does not read as YAML)';
const MASKS = [NAME_MASK, VAULT_MASK, VALUE_MASK];
const MASK_IN_TEXT =
  /\(vaulted\)|\(hidden: the name looks like a secret\)|\(hidden: a value in it looks like a secret\)/g;
const commentMask = (n: number) => `(hidden: comment ${n})`;
const COMMENT_MASK = /\(hidden: comment (\d+)\)/;
const lineMask = (n: number) => `(hidden: line ${n})`;
const LINE_MASK = /^\s*\(hidden: line (\d+)\)\s*$/;
const ANY_MASK = /\(vaulted\)|\(hidden: [^)]*\)/;

/** A text whose secrets cannot be told from the rest. */
class Unreadable extends Error {}

/** A hidden value that cannot be put back for certain. */
export class NotRestored extends Error {}

type Key = string | number;
/** A value in the text: where it is written, and whose it is. */
interface Place {
  node: Node;
  /** From here to `end` is the value: with its tag, its anchor and the lines it goes on over. */
  start: number;
  end: number;
  /** It begins right behind the colon: its first line has only the name. */
  glued: boolean;
  /** Where its name is, or its list item's dash; and that column. */
  at: number;
  column: number;
  /** `host fw-01`, `group edge`; empty in a file of variables. */
  owner: string;
  /** Under its owner: names, and places in lists. */
  path: Key[];
  /** From the top of the file. */
  full: string;
}
interface Read {
  text: string;
  doc: Document;
  places: Place[];
  byNode: Map<unknown, Place>;
}

interface Token {
  type: string;
  offset: number;
  source: string;
}

const keyText = (key: unknown): string => {
  if (!isScalar(key)) throw new Unreadable();
  return typeof key.value === 'string' ? key.value : (key.source ?? String(key.value));
};

const HAS = ['hosts', 'vars', 'children'];
/** An inventory (groups of hosts, vars and children), not a file of variables. */
const isInventory = (root: unknown): root is YAMLMap =>
  isMap(root) &&
  root.items.length > 0 &&
  root.items.some((g) => isMap(g.value) && g.value.items.length > 0) &&
  root.items.every(
    (g) =>
      g.value === null ||
      (isScalar(g.value) && g.value.value === null) ||
      (isMap(g.value) &&
        g.value.items.every((p) => isScalar(p.key) && HAS.includes(String(p.key.value)))),
  );

/** Every value of the text with its place. Throws when it does not read. */
function readPlaces(text: string, variables = false): Read {
  const doc = parseDocument(text, { keepSourceTokens: true, uniqueKeys: false, logLevel: 'error' });
  if (doc.errors.length) throw new Unreadable();
  const places: Place[] = [];
  const byNode = new Map<unknown, Place>();
  const columnOf = (offset: number) => offset - (text.lastIndexOf('\n', offset - 1) + 1);

  /** The value after an indicator (`:`, `-`, `,`), whose tokens before the value are `lead`. */
  const add = (
    node: Node,
    lead: Token[],
    indicator: string[],
    at: number,
    where: Pick<Place, 'owner' | 'path' | 'full'>,
  ) => {
    const range = node.range;
    if (!range) throw new Unreadable();
    const last = lead.findLastIndex((t) => indicator.includes(t.type));
    const own = lead.slice(last + 1);
    const sign = lead[last];
    const behind = sign ? sign.offset + sign.source.length : (own[0]?.offset ?? range[0]);
    const first = own.find((t) => t.type !== 'space' && t.type !== 'newline');
    const content = Math.min(first?.offset ?? range[0], range[0]);
    const glued = indicator[0] === 'map-value-ind' && text.slice(behind, range[0]).includes('\n');
    // A block's text ends with the line break before what follows: that one stays shown.
    let end = range[1];
    if (end > range[0] && text[end - 1] === '\n') end--;
    const place: Place = {
      node,
      start: glued ? behind : content,
      end,
      glued,
      at,
      column: columnOf(at),
      ...where,
    };
    if (place.end < place.start) place.end = place.start;
    places.push(place);
    byNode.set(node, place);
  };

  const pairs = (map: YAMLMap) =>
    map.items.map((pair) => {
      if (!isPair(pair)) throw new Unreadable();
      const name = keyText(pair.key);
      if (secretInText(name)) throw new Unreadable();
      return { pair, name };
    });
  const place = (pair: Pair, where: Pick<Place, 'owner' | 'path' | 'full'>) => {
    const node = pair.value as Node | null;
    if (!node) return;
    const token = (pair as Pair & { srcToken?: { sep?: Token[] } }).srcToken;
    const at = (pair.key as Node).range?.[0];
    if (!token?.sep || at === undefined) throw new Unreadable();
    add(node, token.sep, ['map-value-ind'], at, where);
  };
  const values = (node: unknown, owner: string, path: Key[], full: Key[]) => {
    if (isMap(node)) {
      const own = pairs(node);
      // `{name: password, value: …}`: known by both, so another name does not bring the value back.
      const said = Object.fromEntries(
        own.map(({ pair, name }) => [name, isScalar(pair.value) ? pair.value.value : undefined]),
      );
      const secret = path.length ? namedSecret(said) : undefined;
      const named = secret ? `value (${secret})` : 'value';
      for (const { pair, name } of own) {
        const known = name === 'value' ? named : name;
        const under = { owner, path: [...path, known], full: JSON.stringify([...full, name]) };
        place(pair, under);
        values(pair.value, owner, under.path, [...full, name]);
      }
    } else if (isSeq(node)) {
      const items = (node as YAMLSeq & { srcToken?: { items?: { start: Token[] }[] } }).srcToken
        ?.items;
      node.items.forEach((item, i) => {
        if (item === null) return;
        const lead = items?.[i]?.start;
        const range = (item as Node).range;
        if (!lead || !range) throw new Unreadable();
        const dash = lead.find((t) => t.type === 'seq-item-ind');
        const all = [...full, i];
        add(item as Node, lead, ['seq-item-ind', 'comma'], dash?.offset ?? range[0], {
          owner,
          path: [...path, i],
          full: JSON.stringify(all),
        });
        values(item, owner, [...path, i], all);
      });
    }
  };
  const group = (name: string, node: unknown, full: Key[]) => {
    if (!isMap(node)) return;
    for (const { pair, name: part } of pairs(node)) {
      const at = [...full, part];
      if (part === 'children' && isMap(pair.value))
        for (const c of pairs(pair.value)) group(c.name, c.pair.value, [...at, c.name]);
      else if (part === 'hosts' && isMap(pair.value))
        for (const h of pairs(pair.value)) {
          const own = [...at, h.name];
          // A variable written one level too high is no host: it is hidden by its name.
          if (isMap(h.pair.value)) values(h.pair.value, `host ${h.name}`, [], own);
          else place(h.pair, { owner: `group ${name}`, path: [h.name], full: JSON.stringify(own) });
        }
      else if (part === 'vars' && isMap(pair.value)) values(pair.value, `group ${name}`, [], at);
      else {
        place(pair, { owner: `group ${name}`, path: [part], full: JSON.stringify(at) });
        values(pair.value, `group ${name}`, [part], at);
      }
    }
  };
  const root = doc.contents;
  if (!variables && isInventory(root))
    for (const g of pairs(root)) group(g.name, g.pair.value, [g.name]);
  else values(root, '', [], []);
  return { text, doc, places, byNode };
}

interface Hidden extends Place {
  mask: string;
}
interface Comment {
  start: number;
  end: number;
}
interface Secrets extends Read {
  /** Outermost ones only, in the order of the text. */
  hidden: Hidden[];
  comments: Comment[];
}

/** The comments of a YAML text, by the lexer: a `#` in a value is none. */
function commentsOf(text: string): Comment[] {
  const out: Comment[] = [];
  let at = 0;
  let scalar = false;
  for (const lexeme of new Lexer().lex(text)) {
    // The lexer's own marks: a document, the end of a flow, a scalar next.
    if (lexeme === '\x02' || lexeme === '\x18') continue;
    if (lexeme === '\x1f') {
      scalar = true;
      continue;
    }
    if (!scalar && lexeme.startsWith('#')) out.push({ start: at, end: at + lexeme.length });
    scalar = false;
    at += lexeme.length;
  }
  if (at !== text.length) throw new Unreadable();
  return out;
}

/** Those with a secret: a commented-out variable, with the comment lines it goes on over. */
function secretComments(text: string): Comment[] {
  const out: Comment[] = [];
  let block: { indent: number; end: number } | undefined;
  for (const c of commentsOf(text)) {
    const words = text.slice(c.start, c.end).replace(/^#+/, '');
    const indent = words.length - words.trimStart().length;
    const next = block && /^\r?\n[ \t]*$/.test(text.slice(block.end, c.start));
    if (block && next && (indent > block.indent || /^\s*-\s/.test(words))) {
      out.push(c);
      block.end = c.end;
      continue;
    }
    block = undefined;
    const opens = /^\s*(?:-\s+)?["']?([\w.-]+)["']?\s*:/.exec(words);
    if (secretInLine(words) || (opens && secretLooking(opens[1] as string))) {
      out.push(c);
      block = { indent, end: c.end };
    }
  }
  return out;
}

const tagged = (node: Node) => (node as Node & { tag?: string }).tag ?? '';

function secretsOf(text: string, variables = false): Secrets {
  const read = readPlaces(text, variables);
  const root = read.doc.contents;
  const hidden = new Map<unknown, Hidden>();
  /** Anchors whose value is used where it is hidden. */
  const aliased: string[] = [];
  const aliases = (node: unknown): void => {
    if (isAlias(node)) aliased.push(node.source);
    else if (isMap(node))
      for (const p of node.items) {
        aliases(p.key);
        aliases(p.value);
      }
    else if (isSeq(node)) for (const i of node.items) aliases(i);
  };
  const hide = (place: Place, mask: string) => {
    if (hidden.has(place.node)) return;
    hidden.set(place.node, { ...place, mask });
    aliases(place.node);
  };
  for (const place of read.places) {
    const { node } = place;
    const key = place.path.at(-1);
    // A name without a value hides nothing; one is typed there.
    if (place.end === place.start) continue;
    if (tagged(node) === '!vault') hide(place, VAULT_MASK);
    else if (typeof key === 'string' && secretLooking(key)) hide(place, NAME_MASK);
    else if (isScalar(node) && typeof node.value === 'string') {
      const mask = secretInText(node.value);
      if (mask) hide(place, mask);
    }
  }
  for (let i = 0; i < aliased.length; i++) {
    let found = false;
    for (const place of read.places)
      if (!isAlias(place.node) && place.node.anchor === aliased[i]) {
        found = true;
        hide(place, NAME_MASK);
      }
    // An anchor on a name, a host or a group: what it says is shown there.
    if (!found) throw new Unreadable();
  }
  if (isScalar(root) && typeof root.value === 'string' && secretInText(root.value))
    throw new Unreadable();
  const outer: Hidden[] = [];
  for (const h of [...hidden.values()].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const last = outer.at(-1);
    if (!last || h.start >= last.end) outer.push(h);
  }
  const comments = secretComments(text).filter(
    (c) => !outer.some((h) => c.start >= h.start && c.end <= h.end),
  );
  return { ...read, hidden: outer, comments };
}

const linesOf = (text: string) => (text === '' ? [] : text.replace(/\n$/, '').split('\n'));
const unix = (text: string) => text.replace(/\r\n?/g, '\n');
/** A line's words replaced, its indentation kept. */
const hideLine = (line: string, mask: string) => line.replace(/\S.*$/, () => mask);

/** The text with each hidden value replaced; `lines`: on as many lines as it has. */
function render(s: Secrets, lines: boolean): string {
  const parts = [
    ...s.hidden.map((h) => {
      const own = s.text.slice(h.start, h.end);
      if (!lines) return { ...h, shown: `${h.glued ? ' ' : ''}${h.mask}` };
      const [first = '', ...rest] = own.split('\n');
      return {
        ...h,
        shown: [hideLine(first, h.mask), ...rest.map((l) => hideLine(l, h.mask))].join('\n'),
      };
    }),
    ...s.comments.map((c, i) => ({ ...c, shown: `# ${commentMask(i + 1)}` })),
  ].sort((a, b) => a.start - b.start);
  let out = '';
  let at = 0;
  for (const p of parts) {
    out += s.text.slice(at, p.start) + p.shown;
    at = p.end;
  }
  return out + s.text.slice(at);
}

/** Whether a variable is hidden for what the text around it says. `line`: zero-based. */
export type HiddenAt = (file: string, line: number, key: string) => boolean;

/**
 * The variables whose own name and value say nothing, but whose anchor is used under a secret name
 * (`lab: &pw …`, `ansible_password: *pw`), for those who show variables and not the text.
 */
export function hiddenByAnchor(files: Iterable<{ path: string; text: string }>): HiddenAt {
  const at = new Map<string, Set<string> | 'all'>();
  for (const { path, text } of files) {
    if (!/&\S/.test(text) || !/\*\S/.test(text)) continue;
    try {
      const s = secretsOf(unix(text), VARS_PATH.test(path));
      const lineOf = (offset: number) => s.text.slice(0, offset).split('\n').length - 1;
      const own = new Set<string>();
      for (const p of s.places)
        if (p.path.length === 1 && s.hidden.some((h) => h.start < p.end && h.end > p.start))
          own.add(`${lineOf(p.at)}:${p.path[0]}`);
      at.set(path, own);
    } catch (e) {
      if (!(e instanceof Unreadable)) throw e;
      // An INI file has no anchors.
      if (YAML_PATH.test(path) || !looksIni(linesOf(text))) at.set(path, 'all');
    }
  }
  return (file, line, key) => {
    const own = at.get(file);
    return own === 'all' || !!own?.has(`${line}:${key}`);
  };
}

const isScript = (text: string) => text.startsWith('#!');

/** A script's lines with a secret, by number: a line is all that can be told of a script. */
function scriptSecrets(lines: string[]): Set<number> {
  const out = new Set<number>();
  let until: string | undefined;
  lines.forEach((line, i) => {
    if (until !== undefined) {
      out.add(i);
      if (line.includes(until)) until = undefined;
      return;
    }
    if (i === 0 || !secretInLine(line)) return;
    out.add(i);
    if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY/.test(line) && !line.includes('-----END'))
      until = '-----END';
    for (const q of ['"""', "'''"]) if (line.split(q).length % 2 === 0) until = q;
  });
  return out;
}

/** An INI inventory's lines. */
function iniLines(lines: string[]): string[] {
  let vars = false;
  return lines.map((line) => {
    if (/^\s*[#;]/.test(line)) return secretInLine(line) ? '# (hidden: comment)' : line;
    const section = /^\s*\[([^\]]*)\]\s*([#;].*)?$/.exec(line);
    if (section) {
      vars = /:vars$/.test(section[1] as string);
      return section[2] && secretInLine(section[2]) ? `[${section[1]}]` : line;
    }
    if (/^\s*$/.test(line)) return line;
    if (secretInText(line) === VAULT_MASK) return hideLine(line, VAULT_MASK);
    if (vars) {
      const pair = /^(\s*([^\s=:]+)\s*[=:]\s*)(.*)$/.exec(line);
      if (!pair) return secretInLine(line) ? hideLine(line, VALUE_MASK) : line;
      const [, head = '', name = '', value = ''] = pair;
      if (secretLooking(name)) return `${head}${NAME_MASK}`;
      return secretInText(value) ? `${head}${VALUE_MASK}` : line;
    }
    // A host and its name=value words.
    const word = /(\s+)([^\s=]+)=((?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s"'])*)(?=\s|$)/g;
    const first = /^\s*\S+/.exec(line)?.[0] ?? '';
    const rest = line.slice(first.length);
    const left = rest.replace(word, '');
    // Something that is not a name=value word: only the host is sure.
    if (!/^\s*([#;].*)?$/.test(left) || /["'=]/.test(first)) {
      if (!secretInLine(line) && !hasSecretWord(line)) return line;
      return /["'=]/.test(first) ? hideLine(line, VALUE_MASK) : `${first} ${VALUE_MASK}`;
    }
    const shown = rest.replace(word, (all, space: string, name: string, value: string) =>
      secretLooking(name)
        ? `${space}${name}=${NAME_MASK}`
        : secretInText(value)
          ? `${space}${name}=${VALUE_MASK}`
          : all,
    );
    return first + (secretInLine(left) ? shown.replace(/\s[#;].*$/, '') : shown);
  });
}
export const hasSecretWord = (line: string) =>
  line.split(/[\s=:"',{}]+/).some((w) => w && secretLooking(w));

/**
 * AFS-505: a line of an INI `[group:vars]` section without `=` is read as one name with all of it
 * (`passphrase: …`), so the name itself holds what a secret-looking word is given.
 */
export const brokenLine = (key: string, file: string): boolean =>
  !YAML_PATH.test(file) && /[\s:]/.test(key) && (secretInLine(key) || hasSecretWord(key));

const YAML_PATH = /\.(ya?ml|json)$|(^|\/)(host|group)_vars\//i;
const VARS_PATH = /(^|\/)(host|group)_vars\//i;

/**
 * A file's text line by line, the secrets in it hidden (a diff's lines keep their numbers). `path`
 * says what the file is, where it is known.
 */
export function maskText(text: string, path = ''): string[] {
  const lines = linesOf(text);
  if (text.startsWith('$ANSIBLE_VAULT')) return lines.map((l) => hideLine(l, VAULT_MASK));
  if (isScript(text)) {
    const hidden = scriptSecrets(lines);
    return lines.map((l, i) => (hidden.has(i) ? hideLine(l, lineMask(i + 1)) : l));
  }
  const plain = unix(text);
  try {
    const s = secretsOf(plain, VARS_PATH.test(path));
    const root = s.doc.contents;
    // An INI line reads as one YAML text.
    if (root === null || isMap(root) || isSeq(root)) return linesOf(render(s, true));
  } catch (e) {
    if (!(e instanceof Unreadable)) throw e;
    if (!YAML_PATH.test(path) && looksIni(lines)) return iniLines(lines);
    return lines.map((l) => hideLine(l, UNREADABLE_MASK));
  }
  if (!YAML_PATH.test(path)) return iniLines(lines);
  return lines.some((l) => secretInLine(l) || hasSecretWord(l))
    ? lines.map((l) => hideLine(l, UNREADABLE_MASK))
    : lines;
}

/** Whether a text that is no YAML may be INI: it has a section or a host with name=value. */
const looksIni = (lines: string[]) =>
  lines.some(
    (l) => /^\s*\[[^\]]+\]\s*([#;].*)?$/.test(l) || /^\s*[^\s=:]+(\s+[^\s=]+=.*)?$/.test(l),
  ) && !lines.some((l) => /^\s*(-\s+)?[^\s=]+:(\s|$)/.test(l));

/** The text as a page shows it: valid to send back, each hidden value one mask. */
export function shownText(text: string): string {
  if (text === '') return '';
  let shown: string;
  if (isScript(text) || text.startsWith('$ANSIBLE_VAULT')) shown = maskText(unix(text)).join('\n');
  else
    try {
      shown = render(secretsOf(unix(text)), false).replace(/\n$/, '');
    } catch (e) {
      if (!(e instanceof Unreadable)) throw e;
      shown = linesOf(unix(text))
        .map((l) => hideLine(l, UNREADABLE_MASK))
        .join('\n');
    }
  return `${shown}\n`;
}

/** The hidden values of a text themselves, to take out of what is said about it (an error). */
export function hiddenValues(text: string): string[] {
  const plain = unix(text);
  const out: string[] = [];
  if (isScript(plain)) {
    const lines = linesOf(plain);
    for (const i of scriptSecrets(lines))
      for (const [, a, b] of (lines[i] as string).matchAll(/"([^"]+)"|'([^']+)'/g))
        out.push((a ?? b) as string);
    return out;
  }
  const walk = (node: unknown): void => {
    if (isMap(node)) for (const p of node.items) walk(p.value);
    else if (isSeq(node)) node.items.forEach(walk);
    else if (isScalar(node) && node.value !== null) out.push(String(node.value));
  };
  try {
    for (const h of secretsOf(plain).hidden) walk(h.node);
  } catch (e) {
    if (!(e instanceof Unreadable)) throw e;
  }
  // `port: 1` under a secret name would take out every 1.
  return out.filter((v) => v.length > 3 && v !== 'true' && v !== 'false');
}

/** A node as a comparable text: what it says, not how it is laid out. */
function canon(node: unknown, hidden?: (n: unknown) => string | undefined): string {
  const mask = hidden?.(node);
  if (mask) return `<${mask}>`;
  if (isAlias(node)) return `*${node.source}`;
  if (isMap(node))
    return `${tagged(node)}{${node.items
      .map((p) => `${canon(p.key, hidden)}:${canon(p.value, hidden)}`)
      .join(',')}}`;
  if (isSeq(node)) return `${tagged(node)}[${node.items.map((i) => canon(i, hidden)).join(',')}]`;
  if (isScalar(node)) return `${tagged(node)}${JSON.stringify(node.value) ?? String(node.value)}`;
  return 'null';
}

const same = (a: Place, b: Place) =>
  a.owner === b.owner && JSON.stringify(a.path) === JSON.stringify(b.path);

const maskOf = (node: unknown) =>
  isScalar(node) && typeof node.value === 'string' && MASKS.includes(node.value)
    ? node.value
    : undefined;

/** Where a mask is, for the person: the name, its host or group, the line. */
function where(p: Place, text: string): string {
  const names = p.path.filter((k) => typeof k === 'string').join('.') || 'an item';
  const line = text.slice(0, p.start).split('\n').length;
  return `${names}${p.owner ? ` of ${p.owner}` : ''} (line ${line})`;
}

/**
 * A text shown by `shownText` and sent back, changed or not: each hidden value is the one of the
 * same host or group and name in `old`. Throws `NotRestored` where that is not certain.
 */
export function restoreHidden(next: string, old: string): string {
  const sent = unix(next);
  if (sent.replace(/\n$/, '') === shownText(old).replace(/\n$/, '')) return old;
  if (!ANY_MASK.test(sent)) return sent;
  if (isScript(old) || isScript(sent)) return restoreLines(sent, unix(old));
  // The masks as texts YAML reads: written bare, `(hidden: …` is a name and a value.
  const quoted = sent.replace(MASK_IN_TEXT, (mask, at: number) => {
    const [a, b] = [sent[at - 1], sent[at + mask.length]];
    return (a === '"' || a === "'") && a === b ? mask : `"${mask}"`;
  });
  const hint = 'type the value again, or put it back as it was shown';
  let now: Read;
  try {
    now = readPlaces(quoted);
  } catch (e) {
    if (!(e instanceof Unreadable)) throw e;
    const error = parseDocument(quoted, { uniqueKeys: false, prettyErrors: false }).errors[0];
    const line = error ? quoted.slice(0, error.pos[0]).split('\n').length : 1;
    throw new NotRestored(
      `The text does not read as YAML at line ${line}, so its hidden values cannot be put back`,
    );
  }
  let was: Secrets;
  try {
    was = secretsOf(unix(old));
  } catch (e) {
    if (!(e instanceof Unreadable)) throw e;
    throw new NotRestored('The saved text does not read as YAML: write the whole text again');
  }
  const wasHidden = new Map<unknown, string>(was.hidden.map((h) => [h.node, h.mask]));
  const refuse = (p: Place, why: string): never => {
    throw new NotRestored(`The hidden value of ${where(p, quoted)} ${why}: ${hint}`);
  };
  /** The place of `old` this one of the text is, or a refusal. */
  const placeIn = (p: Place): Place => {
    const list = p.path.findIndex((k) => typeof k === 'number');
    if (list < 0) return one(p, p);
    // In a list: by what the item is, unless the whole list is as it was.
    const depth = p.path.length - list;
    const at = JSON.parse(p.full) as Key[];
    const listFull = JSON.stringify(at.slice(0, at.length - depth));
    const mine = now.places.find((x) => x.full === listFull && isSeq(x.node));
    if (!mine) return refuse(p, 'is in a list that cannot be matched');
    const theirs = one(p, mine);
    if (!isSeq(theirs.node) || !isSeq(mine.node))
      return refuse(p, 'is in a list that was not one before');
    const items = theirs.node.items.map((i) => canon(i, (n) => wasHidden.get(n)));
    const own = mine.node.items.map((i) => canon(i, maskOf));
    let index = p.path[list] as number;
    if (JSON.stringify(items) !== JSON.stringify(own)) {
      const item = own[index] as string;
      if (
        items.filter((i) => i === item).length !== 1 ||
        own.filter((i) => i === item).length !== 1
      )
        return refuse(p, 'is in a list item that was changed or is there twice');
      index = items.indexOf(item);
    }
    const full = JSON.stringify([
      ...(JSON.parse(theirs.full) as Key[]),
      index,
      ...p.path.slice(list + 1),
    ]);
    return (
      was.places.find((x) => x.full === full) ?? refuse(p, 'was not there in the saved version')
    );
  };
  /** The one of the same owner and name; of several with different values, only in place. */
  const one = (p: Place, target: Place): Place => {
    const all = was.places.filter((x) => same(x, target));
    const first = all[0];
    if (!first) return refuse(p, 'is not one that was hidden there');
    if (all.every((x) => canon(x.node) === canon(first.node)))
      return all.find((x) => x.full === target.full) ?? first;
    const fulls = (places: Place[]) =>
      places
        .filter((x) => same(x, target))
        .map((x) => x.full)
        .sort();
    const exact = all.filter((x) => x.full === target.full);
    if (exact.length !== 1 || fulls(now.places).join() !== fulls(was.places).join())
      return refuse(p, 'is one of several with different values');
    return exact[0] as Place;
  };

  const puts: { start: number; end: number; text: string; full?: string; is?: string }[] = [];
  for (const p of now.places) {
    if (!maskOf(p.node)) continue;
    const from = placeIn(p);
    const mask = wasHidden.get(from.node);
    if (!mask || mask !== maskOf(p.node)) return refuse(p, 'is not one that was hidden there');
    const [head = '', ...rest] = was.text.slice(from.start, from.end).split('\n');
    const by = p.column - from.column;
    const moved = rest.map((l) =>
      !l.trim() ? l : by >= 0 ? ' '.repeat(by) + l : l.replace(new RegExp(`^ {0,${-by}}`), ''),
    );
    let { start } = p;
    if (from.glued) while (quoted[start - 1] === ' ') start--;
    puts.push({
      start,
      end: p.end,
      text: [head, ...moved].join('\n'),
      full: p.full,
      is: canon(from.node),
    });
  }
  for (const c of commentsOf(quoted)) {
    const n = COMMENT_MASK.exec(quoted.slice(c.start, c.end))?.[1];
    const comment = n ? was.comments[Number(n) - 1] : undefined;
    if (comment) puts.push({ ...c, text: was.text.slice(comment.start, comment.end) });
  }
  let out = '';
  let at = 0;
  for (const p of puts.sort((a, b) => a.start - b.start)) {
    const kept = quoted.slice(at, p.start);
    refuseLeft(kept, out);
    out += kept + p.text;
    at = p.end;
  }
  refuseLeft(quoted.slice(at), out);
  out += quoted.slice(at);
  // Read again: every value is what it was, whatever it was put into.
  let result: Read | undefined;
  try {
    result = readPlaces(out);
  } catch (e) {
    if (!(e instanceof Unreadable)) throw e;
  }
  for (const p of puts)
    if (p.full && !result?.places.some((x) => x.full === p.full && canon(x.node) === p.is)) {
      const place = now.places.find((x) => x.full === p.full) as Place;
      refuse(place, 'cannot be put back in its new place');
    }
  return out;
}

/** A mask still there would be saved as the value. */
function refuseLeft(part: string, before: string): void {
  const at = ANY_MASK.exec(part);
  if (!at) return;
  const line = (before + part.slice(0, at.index)).split('\n').length;
  throw new NotRestored(
    `Line ${line} keeps a hidden value whose line changed: type the value again, or put the line back as it was`,
  );
}

/** A script's hidden lines, by the number each says. */
function restoreLines(sent: string, old: string): string {
  const was = linesOf(old);
  const hidden = scriptSecrets(was);
  const out = sent.split('\n').map((line) => {
    const n = LINE_MASK.exec(line)?.[1];
    return n && hidden.has(Number(n) - 1) ? (was[Number(n) - 1] as string) : line;
  });
  const left = out.findIndex((l) => ANY_MASK.test(l) && !was.includes(l));
  if (left >= 0)
    throw new NotRestored(
      `Line ${left + 1} keeps a hidden value: type the value again, or put the line back as it was`,
    );
  return out.join('\n');
}
