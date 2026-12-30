// The names of a host list, and a pattern as Ansible splits it. A device's name may have a blank or
// a colon in it: Ansible cuts a lone "core 01" into core and 01, and a run meant for one device then
// ran on the group core. Pure: the pages use it too.

/** The names of a host list's text: those of a JSON list, else what stands between commas or lines. */
export function hostNames(text: string): string[] {
  const t = text.trim();
  if (t.startsWith('[')) {
    try {
      const v: unknown = JSON.parse(t);
      if (Array.isArray(v)) return v.map((n) => String(n).trim()).filter(Boolean);
    } catch {
      // A pattern, or a list not typed to its end: as typed.
    }
  }
  return t
    .split(/[,\n]/)
    .map((n) => n.trim())
    .filter(Boolean);
}

/** Names as the text of a host list: a JSON list when a name has a blank, so it stays one name. */
export const hostText = (names: readonly string[]): string =>
  names.some((n) => /\s/.test(n)) ? JSON.stringify(names) : names.join(', ');

/** A pattern as the words Ansible reads in it (its `split_host_pattern`). */
export function patternWords(pattern: string): string[] {
  const text = pattern.trim();
  if (text.includes(','))
    return text
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
  // An IPv6 address is one word.
  if (/^[0-9a-f:.]+$/i.test(text) && (text.match(/:/g)?.length ?? 0) > 1) return [text];
  return text.match(/(?:[^\s:[\]]|\[[^\]]*\])+/g) ?? [];
}

/** What of the inventory says whether a name is one: its hosts and groups. */
interface Names {
  hosts: readonly string[];
  groups: Record<string, unknown>;
  dynamic?: boolean;
  cut?: string;
}

const isName = (n: string, inv: Names) =>
  n === 'all' || inv.hosts.includes(n) || Object.hasOwn(inv.groups, n);
const isPattern = (n: string) => /[*?:!&~[\]]/.test(n);
const quoted = (n: string) => (n.length > 60 ? `${n.slice(0, 57)}...` : n);

/** Two or more words with blanks between them, each a name or pattern a static inventory knows. */
const severalNames = (words: readonly string[], inv: Names | undefined) =>
  !!inv && !inv.dynamic && !inv.cut && words.every((w) => isName(w, inv) || isPattern(w));

/**
 * The names a host list's value gives the run. An item of a JSON list is one name. A text with a
 * blank between its commas is the device of that name when the inventory has it, else its words
 * when the inventory has each of them; else it is refused, never cut into other devices.
 */
export function readHostList(
  text: string,
  inventory: Names | undefined,
): { names: string[] } | { error: string } {
  const t = text.trim();
  let names: string[];
  if (t.startsWith('[')) {
    let value: unknown;
    try {
      value = JSON.parse(t);
    } catch {
      value = undefined;
    }
    names = Array.isArray(value)
      ? value.map((v) =>
          typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '',
        )
      : [];
    if (!Array.isArray(value) || names.some((n) => !n || /[,\n\r]/.test(n)))
      return {
        error:
          'not a JSON list of names: write it as ["web-01", "web-02"], or the names separated by commas',
      };
  } else {
    names = [];
    for (const n of hostNames(t)) {
      if (!/\s/.test(n) || (inventory && isName(n, inventory))) {
        names.push(n);
        continue;
      }
      const words = n.split(/\s+/);
      if (!severalNames(words, inventory))
        return {
          error: `"${quoted(n)}" may be one device or ${words.length} names: separate names by commas, or write one name with a blank in it as ${JSON.stringify([quoted(n)])}`,
        };
      names.push(...words);
    }
  }
  const misread = names.find((n) => /^[!&]/.test(n) && inventory?.hosts.includes(n));
  if (misread !== undefined)
    return {
      error: `the inventory has a device named ${quoted(misread)}, and Ansible reads the ${misread[0]} before a name as a rule about other devices: rename the device to run on it`,
    };
  return { names };
}

/**
 * A limit as `--limit` gets it: the name of one device or group that Ansible would cut goes with a
 * comma after it, which keeps it whole. Other text with blanks is taken as Ansible's own pattern
 * only when the inventory knows each word; everything else stays as written.
 */
export function wholeLimit(
  limit: string,
  inventory: Names | undefined,
): { limit: string } | { error: string } {
  if (limit.startsWith('@') || limit.includes(',')) return { limit };
  const words = patternWords(limit);
  if (words.length === 1 && words[0] === limit) return { limit };
  if (inventory && isName(limit, inventory)) return { limit: `${limit},` };
  if (/\s/.test(limit) && !severalNames(words, inventory))
    return {
      error: `The limit "${quoted(limit)}" may be one device or ${words.length} names: separate names by commas, or put a comma after one name with a blank in it ("${quoted(limit)},")`,
    };
  return { limit };
}

/** Why no launch takes this limit, whatever the inventory: asked as it is saved and at each launch. */
export function limitProblem(limit: string): string | undefined {
  if (limit.length > 500 || /[\n\r\0]/.test(limit))
    return 'A limit is one line of at most 500 characters';
  // Ansible reads each line of the file as a pattern: nobody would know here what it runs on.
  return patternWords(limit).some((w) => w.startsWith('@'))
    ? 'A limit cannot take its hosts from a file (@): name the hosts or groups in the limit'
    : undefined;
}

/** One item of a run's list as a pattern of its own, read as the item it is in the list. */
export const itemPattern = (name: string): string => (/\s/.test(name.trim()) ? `${name},` : name);
