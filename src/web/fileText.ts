// AFS-503: a file's bytes as text and back, so an edit changes only what the person typed: bytes
// that are not UTF-8 are never edited (each would be saved as a replacement character), and the
// byte order mark and the line ends stay as the file has them.

/** UTF-8 bytes as text, the byte order mark kept; undefined when they are not UTF-8. */
export function utf8Text(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** What the page shows of a file's bytes: `notUtf8` is only read, in the closest one-byte set. */
export function shownText(bytes: Uint8Array): { text: string; notUtf8?: true } {
  const text = utf8Text(bytes);
  return text !== undefined
    ? { text }
    : { text: new TextDecoder('windows-1252').decode(bytes), notUtf8: true };
}

export const BOM = String.fromCharCode(0xfeff);
/** What the editor counts as a line end; it keeps none of them itself. */
const LINE_END = /\r\n?|\n/g;

/** The end of each line but the last, in order. */
export const lineEndsOf = (text: string): string[] => text.match(LINE_END) ?? [];

/** Lines with their ends put back. */
export function joinLines(lines: Iterable<string>, ends: readonly string[]): string {
  const out: string[] = [];
  let i = 0;
  for (const line of lines) {
    if (i > 0) out.push(ends[i - 1] ?? '\n');
    out.push(line);
    i++;
  }
  return out.join('');
}

/**
 * The line ends once a piece of the text is replaced: `at` ends stand before it, `removed` ends
 * were in it and `added` are in the new piece. A new line ends as the line it was made in does.
 */
export function replaceEnds(ends: string[], at: number, removed: number, added: number): void {
  const like = ends[at] ?? ends[at - 1] ?? '\n';
  ends.splice(at, removed, ...Array.from({ length: added }, () => like));
}

/** Whether a plain text box, which makes every line end LF, would change the text. */
export const plainBoxChanges = (text: string): boolean =>
  text.includes('\r') || text.startsWith(BOM);
