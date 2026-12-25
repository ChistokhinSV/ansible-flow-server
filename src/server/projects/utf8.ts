// AFS-503: bytes that are not UTF-8 decode as replacement characters. Text read that way must
// never be written back, nor into another file: every such byte would be lost without a word.
import { isUtf8 } from 'node:buffer';

/** Why a change is refused: the files, and what to do. */
export const notUtf8 = (files: Iterable<string>): string => {
  const list = [...files];
  return `${list.join(', ')} ${list.length === 1 ? 'is' : 'are'} not UTF-8 text: a change here would damage other characters. Save ${list.length === 1 ? 'it' : 'them'} as UTF-8 first`;
};

/** A file's text; a file that is not UTF-8 is added to `lossy`: its text is only for reading. */
export function textOf(bytes: Buffer, file: string, lossy: Set<string>): string {
  if (!isUtf8(bytes)) lossy.add(file);
  return bytes.toString('utf8');
}

const REPLACED = String.fromCharCode(0xfffd);

/**
 * Whether text made of files read with `lossy` has a character lost in it. A file that lost one
 * only where nothing was taken from it (a comment) damages nothing.
 */
export const isDamaged = (made: string, lossy: ReadonlySet<string>): boolean =>
  lossy.size > 0 && made.includes(REPLACED);
