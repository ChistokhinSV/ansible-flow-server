// AFS-367 (R3E2-6): what an archive picked in Upload a folder holds, read in the browser: its
// files are named in the change list, and one with a path outside the project is refused when it
// is picked, not at Save (where it took every other staged change down with it). Only the names
// are read (a zip's central directory, a tar's headers); the server still checks every file.

/** The server's rule (projects/start.ts): what makes an archive's path leave the project. */
export function outsidePath(raw: string): string | undefined {
  const path = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  const parts = path.split('/').filter((p) => p !== '' && p !== '.');
  if (
    !parts.length ||
    path.startsWith('/') ||
    /^[A-Za-z]:/.test(path) ||
    path.includes('\0') ||
    parts.includes('..')
  )
    return `The archive has a path outside the project: ${JSON.stringify(raw)}. Nothing was added: make the archive again without it.`;
  if (parts.some((p) => p.toLowerCase() === '.git'))
    return 'The archive has a .git folder: send the files, not a repository. Nothing was added.';
  return undefined;
}

/** An archive refused for what it holds; its message is for the page. */
export class ArchiveRefused extends Error {}

const utf8 = new TextDecoder();

/** The names of a zip's entries, from its central directory; undefined when it cannot be read. */
export function zipNames(bytes: Uint8Array): string[] | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The end record is in the last 22 bytes plus a comment of at most 64 KB.
  let end = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 0xffff); at--)
    if (view.getUint32(at, true) === 0x06054b50) {
      end = at;
      break;
    }
  if (end < 0) return undefined;
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const names: string[] = [];
  for (let i = 0; i < count; i++) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) return undefined;
    const nameLength = view.getUint16(at + 28, true);
    const extra = view.getUint16(at + 30, true);
    const comment = view.getUint16(at + 32, true);
    names.push(utf8.decode(bytes.subarray(at + 46, at + 46 + nameLength)));
    at += 46 + nameLength + extra + comment;
  }
  return names;
}

/** The names of a (not gzipped) tar's entries; undefined when it cannot be read. */
export function tarNames(tar: Uint8Array): string[] | undefined {
  const names: string[] = [];
  const text = (from: number, length: number) =>
    utf8.decode(tar.subarray(from, from + length)).replace(/\0.*$/s, '');
  let longName: string | undefined;
  for (let at = 0; at + 512 <= tar.length; ) {
    const name = text(at, 100);
    if (!name) break;
    const size = Number.parseInt(text(at + 124, 12).trim() || '0', 8);
    if (!Number.isFinite(size)) return undefined;
    const type = String.fromCharCode(tar[at + 156] ?? 48);
    const body = at + 512;
    if (type === 'L') longName = text(body, size);
    else if (type === '5') longName = undefined;
    else if (type !== 'x' && type !== 'g') {
      const prefix = text(at + 345, 155);
      names.push(longName ?? (prefix ? `${prefix}/${name}` : name));
      longName = undefined;
    }
    at = body + Math.ceil(size / 512) * 512;
  }
  return names;
}

/**
 * The files an archive holds (folders left out), or undefined when the page cannot read it (the
 * server says what is wrong at Save). Throws ArchiveRefused saying why when a path leaves the
 * project.
 */
export async function archiveNames(bytes: Uint8Array): Promise<string[] | undefined> {
  let names: string[] | undefined;
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    try {
      names = zipNames(bytes);
    } catch {
      names = undefined;
    }
  } else if (bytes[0] === 0x1f && bytes[1] === 0x8b && typeof DecompressionStream === 'function') {
    try {
      const stream = new Blob([bytes.slice()])
        .stream()
        .pipeThrough(new DecompressionStream('gzip'));
      names = tarNames(new Uint8Array(await new Response(stream).arrayBuffer()));
    } catch {
      names = undefined;
    }
  }
  if (!names) return undefined;
  // Folders are implied by the files in them, as the server takes them.
  const files = names.filter((n) => !n.endsWith('/'));
  for (const name of files) {
    const why = outsidePath(name);
    if (why) throw new ArchiveRefused(why);
  }
  return files;
}
