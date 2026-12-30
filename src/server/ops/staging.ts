// AFS-567: where a backup puts together what it packs. The server writes while a backup reads, so
// the live folders are not packed themselves: every file is linked (or copied, where the file
// system has no links) into a folder of the backup's own within a moment, and the archive is made
// from there however long it takes. What goes meanwhile is no error: it belongs to a moment.
import { randomBytes } from 'node:crypto';
import { constants, type Dirent, type Stats } from 'node:fs';
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { FolderHold } from '../runs/folderHold';

const PREFIX = '.afs-backup';
/** In the folder of a backup: the path of the archive it writes, until that has its own name. */
const WRITING = '.writing';
const HALF = '.part';
const DAY_MS = 24 * 60 * 60 * 1000;
/** Files looked at together. */
const TOGETHER = 32;
/** A file still written may be cut and written anew in place: a small one of late is copied. */
const COPIED = { bytes: 1024 * 1024, forMs: DAY_MS };

export const codeOf = (e: unknown) => (e as NodeJS.ErrnoException).code;
/** What was asked for is not there (any more). */
export const gone = (e: unknown) => codeOf(e) === 'ENOENT' || codeOf(e) === 'ENOTDIR';

/** Removes what backups and restores that were killed left in the data folder. */
async function sweep(dataDir: string): Promise<void> {
  for (const name of await readdir(dataDir).catch(() => [] as string[])) {
    if (!name.startsWith(PREFIX)) continue;
    const dir = join(dataDir, name);
    const hold = new FolderHold(dir);
    try {
      const { state } = await hold.take();
      // One that goes on beside this one keeps its own.
      if (state === 'taken') continue;
      if (state === 'unknown' && Date.now() - (await lstat(dir)).mtimeMs < DAY_MS) continue;
      // AFS-567: and the half archive it was writing, wherever that is.
      const half = await readFile(join(dir, WRITING), 'utf8').catch(() => '');
      if (half.endsWith(HALF)) await rm(half, { force: true }).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    } catch {
      // Looked at again by the next one.
    } finally {
      await hold.release().catch(() => undefined);
    }
  }
}

export interface Staging {
  dir: string;
  remove(): Promise<void>;
}

/** A folder of its own in the data folder, held as long as this process works in it. */
export async function openStaging(dataDir: string): Promise<Staging> {
  await sweep(dataDir);
  for (let i = 0; ; i++) {
    const dir = join(dataDir, `${PREFIX}-${randomBytes(4).toString('hex')}`);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const hold = new FolderHold(dir);
    const { state } = await hold.take().catch(() => ({ state: 'taken' as const }));
    // Another one's sweep may have come between the two: then it is made again.
    const there = await lstat(dir).catch(() => undefined);
    if ((state === 'taken' || !there) && i < 5) {
      await hold.release();
      continue;
    }
    return {
      dir,
      remove: async () => {
        await hold.release().catch(() => undefined);
        await rm(dir, { recursive: true, force: true });
      },
    };
  }
}

/**
 * AFS-567: where an archive is written until it is whole: a name of its own, so two backups to one
 * file do not write into each other's, made at once, so a place that cannot be written to is known
 * before the work, and noted, so the next backup removes it when this one is killed.
 */
export async function halfOf(staging: Staging, file: string): Promise<string> {
  const half = `${file}.${randomBytes(4).toString('hex')}${HALF}`;
  await writeFile(join(staging.dir, WRITING), half);
  await writeFile(half, '', { mode: 0o600, flag: 'wx' });
  return half;
}

/** One file into the staging folder. False: it is gone by now. */
export async function take(from: string, to: string, stats?: Stats): Promise<boolean> {
  const copied = stats && stats.size <= COPIED.bytes && Date.now() - stats.mtimeMs < COPIED.forMs;
  try {
    if (!copied) {
      try {
        await link(from, to);
        return true;
      } catch (e) {
        if (gone(e)) return false;
        // No links here, another file system, or a file of another account: copied.
      }
    }
    if (stats?.isSymbolicLink()) await symlink(await readlink(from), to);
    else await copyFile(from, to, constants.COPYFILE_FICLONE);
    return true;
  } catch (e) {
    if (gone(e)) return false;
    throw e;
  }
}

/** The names in a folder; undefined when it is gone. */
export async function entries(dir: string): Promise<Dirent[] | undefined> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (gone(e)) return undefined;
    throw e;
  }
}

export async function together<T>(all: readonly T[], one: (t: T) => Promise<unknown>) {
  for (let i = 0; i < all.length; i += TOGETHER)
    await Promise.all(all.slice(i, i + TOGETHER).map(one));
}

/** Makes a folder with the rights of another one; its owner may always write here. */
export async function folderLike(from: string, to: string): Promise<void> {
  const mode = await stat(from).then(
    (s) => (s.mode & 0o777) | 0o700,
    () => 0o700,
  );
  await mkdir(to, { recursive: true });
  await chmod(to, mode);
}

/**
 * A folder with everything in it. `first`: files taken before the others of their folder. `skip`:
 * names (of files or folders) that belong to a moment.
 */
export async function takeTree(
  from: string,
  to: string,
  options: { first?: string; skip?: (name: string, folder: boolean) => boolean } = {},
): Promise<void> {
  const found = await entries(from);
  if (!found) return;
  await folderLike(from, to);
  const wanted = found.filter((e) => !options.skip?.(e.name, e.isDirectory()));
  const one = async (e: Dirent) => {
    const at = join(from, e.name);
    const stats = await lstat(at).catch((x) => {
      if (gone(x)) return undefined;
      throw x;
    });
    // Sockets and the like are no data.
    if (stats?.isFile() || stats?.isSymbolicLink()) await take(at, join(to, e.name), stats);
  };
  const files = wanted.filter((e) => !e.isDirectory());
  for (const e of files.filter((f) => f.name === options.first)) await one(e);
  await together(
    files.filter((f) => f.name !== options.first),
    one,
  );
  for (const e of wanted)
    if (e.isDirectory()) await takeTree(join(from, e.name), join(to, e.name), options);
}

/** Moves a folder, copying it where it cannot be moved. */
export async function move(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (e) {
    if (gone(e)) throw e;
    await takeTree(from, to);
    await rm(from, { recursive: true, force: true });
  }
}
