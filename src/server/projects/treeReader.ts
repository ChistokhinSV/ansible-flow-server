// AFS-569: the files of a commit, read many in one git process. A repository with a host_vars file per
// device had one process per device, seconds for each check of a launch. The first file asked for
// brings the others that are read with it: all variables of hosts and groups, else its own folder.
// A blob is kept by its object, which never changes: after a commit only what the commit changed is
// read. Only for its own project, and only so many bytes. Who may read the project is asked before.
import type { Git, TreeEntry } from './git';

/** A larger one is not kept, and is read when it is asked for. */
const KEEP_MAX_BYTES = 1024 * 1024;
/** A larger one is not read along with another: text files are small. */
const ALONG_MAX_BYTES = 256 * 1024;
/** One git process brings at most this many files and bytes. */
const BATCH_FILES = 5000;
const BATCH_BYTES = 8 * 1024 * 1024;
/** What is kept of all projects together. An entry costs more than its bytes. */
export const KEPT_BYTES = 64 * 1024 * 1024;
const ENTRY_BYTES = 256;

type Reads = Pick<Git, 'read' | 'blobs'>;

class Blobs {
  private readonly kept = new Map<string, Buffer>();
  private readonly coming = new Map<string, Promise<void>>();
  bytes = 0;

  get(key: string): Buffer | undefined {
    const had = this.kept.get(key);
    if (had) {
      this.kept.delete(key);
      this.kept.set(key, had);
    }
    return had;
  }

  has = (key: string) => this.kept.has(key) || this.coming.has(key);
  wait = (key: string) => this.coming.get(key);

  /** Reads the objects in one process. Those asked for meanwhile wait for it. */
  bring(git: Reads, project: string, objects: string[]): Promise<void> {
    const keys = objects.map((o) => `${project} ${o}`);
    const reading = (async () => {
      try {
        // Copied: a piece of the answer would keep all of it in memory.
        for (const [object, bytes] of await git.blobs(project, objects))
          this.put(`${project} ${object}`, Buffer.from(bytes));
      } finally {
        for (const key of keys) this.coming.delete(key);
      }
    })();
    for (const key of keys) this.coming.set(key, reading);
    return reading;
  }

  private put(key: string, bytes: Buffer): void {
    if (this.kept.has(key)) return;
    this.kept.set(key, bytes);
    this.bytes += bytes.length + ENTRY_BYTES;
    for (const [oldest, had] of this.kept) {
      if (this.bytes <= KEPT_BYTES) break;
      this.kept.delete(oldest);
      this.bytes -= had.length + ENTRY_BYTES;
    }
  }
}

const blobsOf = new WeakMap<object, Blobs>();

/** Files that are read together: every host's and group's variables, or those of one folder. */
const VARS = /(^|\/)(host|group)_vars\//;
const familyOf = (path: string) =>
  VARS.test(path) ? '*vars' : path.slice(0, path.lastIndexOf('/') + 1);

/**
 * Reads files of a commit whose `tree` is given, as `git.read` does. One reader per question: it
 * holds the commit's list of files, and the bytes are kept between readers.
 */
export function treeReader(
  git: Reads,
  project: string,
  commit: string,
  tree: readonly TreeEntry[],
): (path: string) => Promise<Buffer | undefined> {
  const blobs = blobsOf.get(git) ?? new Blobs();
  blobsOf.set(git, blobs);
  let at: Map<string, TreeEntry> | undefined;
  let families: Map<string, TreeEntry[]> | undefined;
  /** The file, and those read with it that are not here, from it on: they are asked for in turn. */
  const batch = (first: TreeEntry): string[] => {
    if (!families) {
      families = new Map();
      for (const e of tree) {
        const family = familyOf(e.path);
        const had = families.get(family);
        if (had) had.push(e);
        else families.set(family, [e]);
      }
    }
    const all = families.get(familyOf(first.path)) ?? [];
    const start = all.indexOf(first);
    const objects = new Set<string>();
    let bytes = 0;
    for (let i = 0; i < all.length && objects.size < BATCH_FILES; i++) {
      const e = all[(start + i) % all.length] as TreeEntry;
      if (objects.has(e.object)) continue;
      if (i && (e.size > ALONG_MAX_BYTES || bytes + e.size > BATCH_BYTES)) continue;
      if (i && blobs.has(`${project} ${e.object}`)) continue;
      objects.add(e.object);
      bytes += e.size;
    }
    return [...objects];
  };
  return async (path) => {
    at ??= new Map(tree.map((e) => [e.path, e]));
    const e = at.get(path);
    if (!e || e.size > KEEP_MAX_BYTES) return git.read(project, commit, path);
    const key = `${project} ${e.object}`;
    const had = blobs.get(key);
    if (had) return had;
    try {
      await (blobs.wait(key) ?? blobs.bring(git, project, batch(e)));
    } catch {
      // One file that cannot be read fails all of its batch: this one is asked for alone.
    }
    return blobs.get(key) ?? git.read(project, commit, path);
  };
}
