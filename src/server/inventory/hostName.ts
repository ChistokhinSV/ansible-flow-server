// The name Ansible gives a host by what is written for it (2.19 to 2.21 alike). `bare:2222` and
// `[2001:db8::2]:22` are a name with a port, on an INI line and as a YAML key; a word of an INI line
// is read as a shell reads it, so `"sw-01"` is sw-01. The designer's core has the same from the
// version after 2.0.0-rc.10; `ansibleNames.ts` uses this one until then. Pure.
import { ansibleScalar, INT, isPlainScalar } from '@ansible-flow/core/yaml/ansible';

/** Ansible's patterns (parsing/utils/addresses.py), with its host ranges in them. */
const BRACKET_PORT = /^\[(.+)\]:([0-9]+)$/;
const HOST_PORT = /^((?:[^:[\]]|\[[^\]]*\])*):([0-9]+)$/;
const RANGE = String.raw`\[(?:[a-z]:[a-z]|[0-9]+:[0-9]+)(?::[0-9]+)?\]`;
const LABEL = String.raw`(?:[\p{L}\p{N}_]|${RANGE})(?:[\p{L}\p{N}_-]|${RANGE})*(?<![_-])`;
const HOST = new RegExp(String.raw`^${LABEL}(?:\.${LABEL})*$`, 'iu');
const HEX = String.raw`(?:[0-9a-f]{1,4}|\[[0-9a-f]+:[0-9a-f]+(?::[0-9]+)?\])`;
const IPV6 = new RegExp(
  `^(?:${[
    `(?:${HEX}:){7}${HEX}`,
    `(?:${HEX}:){1,6}:`,
    ...[1, 2, 3, 4, 5, 6].map((n) => `(?:${HEX}:){${n}}(?::${HEX}){1,${7 - n}}`),
    `:(?::${HEX}){1,6}`,
    `${HEX}?::`,
    `(?:0:){6}(?:${HEX}\\.){3}${HEX}`,
    `::(?:ffff:)?(?:${HEX}\\.){3}${HEX}`,
    `(?:0:){5}ffff:(?:${HEX}\\.){3}${HEX}`,
  ].join('|')})$`,
  'i',
);

export interface HostWord {
  /** The host's name, or the range the word stands for, without the port. */
  name: string;
  /** The `ansible_port` the word gives. */
  port?: number;
}

/** What Ansible makes of a host's word: a port goes only from a name or an address it knows. */
export function hostWord(word: string): HostWord {
  if (!word.includes(':')) return { name: word };
  let name = word;
  let port: number | undefined;
  for (const pattern of [BRACKET_PORT, HOST_PORT]) {
    const m = pattern.exec(name);
    if (!m) continue;
    name = m[1] as string;
    port = Number(m[2]);
  }
  if (port === undefined || !(HOST.test(name) || IPV6.test(name))) return { name: word };
  return port ? { name, port } : { name };
}

/** The words of an INI host's line, each with where it ends; `open`: Ansible refuses the line. */
export function shellWords(line: string): {
  words: { text: string; end: number }[];
  open: boolean;
} {
  const words: { text: string; end: number }[] = [];
  let word: string | undefined;
  let i = 0;
  const close = () => {
    if (word !== undefined) words.push({ text: word, end: i });
    word = undefined;
  };
  for (; i < line.length; i++) {
    const c = line[i] as string;
    if (c === '#') break;
    if (/[ \t\r\n]/.test(c)) close();
    else if (c === '\\') {
      if (++i >= line.length) return { words, open: true };
      word = (word ?? '') + line[i];
    } else if (c === '"' || c === "'") {
      word ??= '';
      for (i++; line[i] !== c; i++) {
        if (i >= line.length) return { words, open: true };
        // Between double quotes only a quote or a backslash is escaped.
        if (c === '"' && line[i] === '\\' && /["\\]/.test(line[i + 1] ?? '')) i++;
        word += line[i];
      }
    } else word = (word ?? '') + c;
  }
  close();
  return { words, open: false };
}

/** The host of an INI line (trimmed): its name, its word, and that word as it is written there. */
export function iniHost(line: string): HostWord & { word: string; written: string } {
  const { words, open } = shellWords(line);
  const first = open ? undefined : words[0];
  // A line Ansible refuses is shown as it is.
  if (!first?.text) {
    const written = line.split(/\s+/)[0] as string;
    return { name: written, word: written, written };
  }
  return { ...hostWord(first.text), word: first.text, written: line.slice(0, first.end) };
}

/** The word for a host given another name: the port written with the old one stays. */
export function renamedWord(word: string, to: string): string {
  const { port } = hostWord(word);
  if (port === undefined || hostWord(to).port !== undefined) return to;
  return to.includes(':') ? `[${to}]:${port}` : `${to}:${port}`;
}

const DATE = /^\d{4}-(?:\d\d-\d\d$|\d\d?-\d\d?(?:[Tt]|[ \t]+)\d\d?:\d\d:\d\d)/;

/**
 * Why Ansible refuses a YAML inventory for the name of a host or a group: a number, a yes or no or
 * a date is no text there, and none of the file's hosts are read then.
 */
export function nameProblem(key: unknown, of: 'host' | 'group'): string | undefined {
  if (!isPlainScalar(key)) return undefined;
  const text = key.source;
  const value = ansibleScalar(text);
  const read =
    value === null
      ? 'nothing'
      : typeof value === 'boolean'
        ? `the value ${value ? 'yes' : 'no'}`
        : typeof value === 'number' || INT.test(text)
          ? 'a number'
          : DATE.test(text)
            ? 'a date'
            : undefined;
  return read
    ? `The ${of} ${text || '(empty)'}: YAML reads this name as ${read}, and Ansible then reads nothing of the file. Write it in quotes: "${text}"`
    : undefined;
}
