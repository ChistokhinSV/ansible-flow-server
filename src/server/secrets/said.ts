// What a program or another server said outside a run (an inventory's read, a git fetch, a push, a
// directory's or a destination's test), without the secrets it was given. A run's own output is
// hidden by runs/hide.ts; here an error text is one short piece that people read, and a script, a
// traceback or a server writes a secret in more ways than a task's result does.
import { REDACTED } from '@ansible-flow/core/run/redact';
import { secretLooking } from '../inventory/secretNames';
import { hide } from '../runs/hide';

/** A shorter secret stands in ordinary words: it is left. */
export const SECRET_MIN = 4;
/**
 * One line of a secret of several: shorter ones (`}`, `yes`, `EOF`) are no secret by themselves,
 * and would turn ordinary text into stars.
 */
export const LINE_MIN = 8;

/** Lines that only say what comes: a key file's first and last, and a name with nothing after it. */
const PLAIN_LINE = /^(-{5}(BEGIN|END) [^-]*-{5}|["']?[\w.-]+["']?\s*[:=]\s*[|>{[]?)$/;
/** A line that names its value: `token: abc`, `"password": "abc",`, `export API_KEY=abc`. */
const NAMED = /^(?:export\s+)?["']?([\w.-]+)["']?\s*[:=]\s*["']?(.*?)["']?,?$/;

/** The parts of a secret of several lines that are secrets alone. */
function linesOf(secret: string): string[] {
  const lines = secret
    .split(/\r?\n|\r/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return [];
  return lines.flatMap((line) => {
    if (PLAIN_LINE.test(line)) return [];
    const [, name, value] = NAMED.exec(line) ?? [];
    return [
      ...(line.length >= LINE_MIN ? [line] : []),
      ...(name && value && value.length >= SECRET_MIN && secretLooking(name) ? [value] : []),
    ];
  });
}

const hex = (n: number, width: number) => n.toString(16).padStart(width, '0');
/** Every character outside plain ASCII in another form. */
const plainAscii = (text: string, form: (c: string) => string) =>
  text.replace(/[^\x20-\x7e]/gu, form);
/** Each UTF-16 half as `\uXXXX`. */
const u16 = (c: string) =>
  Array.from({ length: c.length }, (_, i) => `\\u${hex(c.charCodeAt(i), 4)}`).join('');
const upperHex = (text: string) =>
  text.replace(/\\([ux])([0-9a-f]{2,4})/g, (_, k: string, h: string) => `\\${k}${h.toUpperCase()}`);
const SHORT: Record<string, string> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };

/** How programs write a text: JSON, Python, a shell, a URL, a page of HTML. */
function written(text: string): string[] {
  const json = JSON.stringify(text).slice(1, -1);
  const jsonAscii = plainAscii(json, u16);
  const slashed = text.replaceAll('\\', '\\\\');
  /** Python's `repr`, `ascii()` and bytes. */
  const python = plainAscii(slashed, (c) => {
    const n = c.codePointAt(0) as number;
    return SHORT[c] ?? (n < 0x100 ? `\\x${hex(n, 2)}` : n < 0x10000 ? u16(c) : `\\U${hex(n, 8)}`);
  });
  const repr = slashed.replace(/[\n\r\t]/g, (c) => SHORT[c] as string);
  const bytes = (form: (b: number) => string) =>
    plainAscii(slashed, (c) => SHORT[c] ?? [...Buffer.from(c)].map(form).join(''));
  // Half a character pair has no form in a URL.
  const lone = Buffer.from(text).toString();
  const url = encodeURIComponent(lone);
  const urlAll = url.replace(/[!'()*]/g, (c) => `%${hex(c.charCodeAt(0), 2).toUpperCase()}`);
  const html = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const quoted = html.replaceAll('"', '&quot;');
  const forms = [
    text,
    json,
    jsonAscii,
    upperHex(jsonAscii),
    // JSON inside JSON: an error that quotes another.
    JSON.stringify(json).slice(1, -1),
    JSON.stringify(jsonAscii).slice(1, -1),
    repr,
    python,
    bytes((b) => `\\x${hex(b, 2)}`),
    bytes((b) => `\\${b.toString(8)}`),
    ...[repr, python].map((t) => t.replaceAll("'", "\\'")),
    text.replaceAll("'", `'"'"'`),
    text.replaceAll("'", "'\\''"),
    html,
    quoted,
    quoted.replaceAll("'", '&#39;'),
    quoted.replaceAll("'", '&#x27;'),
  ];
  for (const u of [url, urlAll, encodeURI(lone), urlAll.replaceAll('%2F', '/')])
    forms.push(
      u,
      u.replaceAll('%20', '+'),
      u.replace(/%[0-9A-F]{2}/g, (x) => x.toLowerCase()),
    );
  return forms;
}

/** The secrets, and of those of several lines their lines. */
function partsOf(secrets: readonly (string | null | undefined)[]): string[] {
  const parts = new Set<string>();
  for (const s of secrets) {
    if (!s || s.trim().length < SECRET_MIN) continue;
    for (const part of [s, s.trim(), ...linesOf(s)]) parts.add(part);
  }
  return [...parts];
}

const escaped = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');

/** The text with these secrets hidden, however it writes them. Hide before the text is cut. */
export function hideSaid(text: string, secrets: readonly (string | null | undefined)[]): string {
  const parts = partsOf(secrets);
  if (!parts.length || !text) return text;
  const forms = [...new Set(parts.flatMap(written))].filter((f) => f.length >= SECRET_MIN);
  // First whole, also wrapped, indented or put on one line: the same words with other blanks.
  const words = parts
    .map((p) => p.trim().split(/\s+/))
    .filter((w) => w.length > 1)
    .sort((a, b) => b.join(' ').length - a.join(' ').length);
  let out = text;
  for (const w of words) out = out.replace(new RegExp(w.map(escaped).join('\\s+'), 'g'), REDACTED);
  return hide(out, forms);
}

/**
 * Tells whether a value shows one of these secrets: it is one, or holds one of at least eight
 * characters (with `ams1` a secret, `site: ams1` shows it and `rack: ams1-r2` does not).
 */
export function secretShower(secrets: readonly string[]): (value: unknown) => boolean {
  const parts = partsOf(secrets).map((p) => p.trim());
  const exact = new Set(parts);
  const long = parts.filter((p) => p.length >= LINE_MIN);
  // An inventory of thousands of devices says the same few values again and again.
  const known = new Map<string, boolean>();
  const shows = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(shows);
    if (value && typeof value === 'object')
      return Object.entries(value).some(([k, v]) => shows(k) || shows(v));
    if (typeof value !== 'string' && typeof value !== 'number') return false;
    const text = String(value);
    let is = known.get(text);
    if (is === undefined) {
      is = exact.has(text.trim()) || hide(text, long) !== text;
      known.set(text, is);
    }
    return is;
  };
  return parts.length ? shows : () => false;
}
