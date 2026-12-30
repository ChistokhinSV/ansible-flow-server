// AFS-573: the code of a value's templates, found the way Jinja finds it: texts in both quotes with
// their escapes, braces inside braces, comments and raw blocks. What only looks for a quote or the
// next `}}` takes code for text behind an escaped quote, and the name of an input in it is lost.

/** A part of a template: its fixed text, or what stands in `{{ }}`, `{% %}` or between raw and endraw. */
export interface Piece {
  kind: 'text' | 'expression' | 'statement' | 'raw';
  text: string;
}

const OPEN = '([{';
const CLOSE = ')]}';
const TEXTS = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/gs;
const RAW = /\{%[-+]?\s*raw\s*[-+]?%\}/y;
const ENDRAW = /\{%[-+]?\s*endraw\s*[-+]?%\}/g;

/** The code with its texts blanked out, each as long as it was. */
export const masked = (code: string): string =>
  code.replace(TEXTS, (s) => '\u0001'.repeat(s.length));

/** The texts of a piece of code, as written between their quotes. */
export const quotedIn = (code: string): string[] =>
  [...code.matchAll(TEXTS)].map(([s]) => s.slice(1, -1));

/** The parts of one text, in order, without its comments. */
export function piecesOf(text: string): Piece[] {
  const out: Piece[] = [];
  let from = 0;
  const cut = (at: number) => {
    if (at > from) out.push({ kind: 'text', text: text.slice(from, at) });
  };
  for (let i = 0; i < text.length - 1; i++) {
    const kind = text[i + 1] as string;
    if (text[i] !== '{' || !'{%#'.includes(kind)) continue;
    if (kind === '#') {
      const end = text.indexOf('#}', i + 2);
      // One that does not end is an error there: here it hides nothing.
      if (end < 0) continue;
      cut(i);
      from = end + 2;
      i = from - 1;
      continue;
    }
    RAW.lastIndex = i;
    const raw = RAW.exec(text);
    if (raw) {
      cut(i);
      ENDRAW.lastIndex = i + raw[0].length;
      const end = ENDRAW.exec(text);
      out.push({ kind: 'raw', text: text.slice(i + raw[0].length, end?.index) });
      from = end ? end.index + end[0].length : text.length;
      i = from - 1;
      continue;
    }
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
    cut(i);
    out.push({
      kind: kind === '{' ? 'expression' : 'statement',
      text: text.slice(i + 2, i + 2 + at),
    });
    from = Math.min(i + 4 + at, text.length);
    i = from - 1;
  }
  cut(text.length);
  return out;
}

/** Every text of a value, its keys too. */
export function textsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap(textsIn);
  return Object.entries(value).flatMap(([k, v]) => [k, ...textsIn(v)]);
}

/** A map or a list that is given as its JSON (`textOf` in ways.ts); undefined: a text of its own. */
export function dataOf(given: string): object | undefined {
  if (!/^[[{]/.test(given)) return undefined;
  try {
    const data: unknown = JSON.parse(given);
    return data && typeof data === 'object' && JSON.stringify(data) === given ? data : undefined;
  } catch {
    return undefined;
  }
}

/** The code of a value's templates; of a map or a list each text is a template of its own. */
export function codes(given: string): { code: string; statement: boolean }[] {
  const data = dataOf(given);
  if (data) {
    const texts = textsIn(data);
    // A text that only looks like one: a template begins in one part of it and ends in another.
    const cut = texts.some((t) => t.lastIndexOf('{{') > t.lastIndexOf('}}'));
    return [...texts.flatMap(codes), ...(cut ? codes(`${given} `) : [])];
  }
  return piecesOf(given).flatMap(({ kind, text }) =>
    // What a raw block writes may be read as a template once more.
    kind === 'raw'
      ? codes(text)
      : kind === 'text'
        ? []
        : [{ code: text, statement: kind === 'statement' }],
  );
}

/**
 * The fixed texts of a template around what only the run writes: undefined stands for that. What is
 * between statements may not be written at all, so it is not fixed.
 */
export function fixedParts(text: string): (string | undefined)[] {
  const all = piecesOf(text);
  const open = (p: Piece) => p.kind === 'statement' || p.kind === 'raw';
  const first = all.findIndex(open);
  const last = all.findLastIndex(open);
  return all.map((p, i) =>
    p.kind === 'text' && (first < 0 || i < first || i > last) ? p.text : undefined,
  );
}
