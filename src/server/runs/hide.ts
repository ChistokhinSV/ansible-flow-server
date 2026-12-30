// What a run says, with its secret values taken out: as written, as JSON and URLs write them, and in base64
// (AFS-499: a module's result, a basic auth header or a manifest shows a secret that way, and anyone
// can read it back).
import { REDACTED } from '@ansible-flow/core/run/redact';

/** Shorter pieces of base64 stand in ordinary text too: they are left. */
const MIN_BASE64 = 8;
/** The widths `base64` (76) and PEM tools (64) wrap a long value at. */
const WRAPS = [76, 64];

interface Needle {
  text: string;
  /** Inside a longer base64: its last character holds bits of the secret as well, so it goes too. */
  more?: boolean;
}

/**
 * The base64 of a secret: alone, with the line end `echo` adds, and inside a longer text, where it
 * reads one of three ways by the byte it starts at. In the last case the characters it shares with
 * its neighbours are left out, as they change with them.
 */
function inBase64(secret: string): Needle[] {
  const bytes = Buffer.from(secret);
  const out: Needle[] = [];
  for (const whole of [bytes, Buffer.from(`${secret}\n`)]) {
    const text = whole.toString('base64');
    out.push({ text });
    for (const width of WRAPS)
      if (text.length > width)
        for (let i = 0; i < text.length; i += width) out.push({ text: text.slice(i, i + width) });
  }
  for (const before of [0, 1, 2]) {
    const text = Buffer.concat([Buffer.alloc(before), bytes]).toString('base64');
    const from = Math.ceil((before * 8) / 6);
    const to = Math.floor(((before + bytes.length) * 8) / 6);
    out.push({ text: text.slice(from, to), more: true });
  }
  return out
    .filter((n) => n.text.length >= MIN_BASE64)
    .flatMap((n) => {
      const url = n.text.replaceAll('+', '-').replaceAll('/', '_');
      return url === n.text ? [n] : [n, { ...n, text: url }];
    });
}

/** A secret in a URL; Jinja's urlencode leaves its slashes as they are. */
function inUrl(secret: string): Needle[] {
  const text = encodeURIComponent(Buffer.from(secret).toString()).replaceAll(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return [{ text }, { text: text.replaceAll('%2F', '/') }];
}

/** What was worked out for a list: a run hides thousands of lines with the same one. */
const known = new WeakMap<readonly string[], { of: string[]; needles: Needle[] }>();

function needlesOf(secrets: readonly string[]): Needle[] {
  const before = known.get(secrets);
  // A run's list grows as it learns secrets: the same list may hold more than it did.
  if (before?.of.length === secrets.length && before.of.every((s, i) => s === secrets[i]))
    return before.needles;
  const all = new Map<string, Needle>();
  for (const secret of secrets) {
    if (!secret) continue;
    for (const n of [
      { text: secret },
      { text: JSON.stringify(secret).slice(1, -1) },
      ...inUrl(secret),
      ...inBase64(secret),
    ] as Needle[])
      if (!all.get(n.text)?.more) all.set(n.text, n);
  }
  const needles = [...all.values()].sort((a, b) => b.text.length - a.text.length);
  known.set(secrets, { of: [...secrets], needles });
  return needles;
}

/** A line of output with every secret value replaced, in every form above. */
export function hide(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const { text: needle, more } of needlesOf(secrets)) {
    let at = out.indexOf(needle);
    if (at < 0) continue;
    let kept = '';
    let from = 0;
    for (; at >= 0; at = out.indexOf(needle, from)) {
      kept += out.slice(from, at) + REDACTED;
      from = at + needle.length;
      if (more) from += /^[\w+/-]?={0,2}/.exec(out.slice(from, from + 3))?.[0].length ?? 0;
    }
    out = kept + out.slice(from);
  }
  return out;
}
