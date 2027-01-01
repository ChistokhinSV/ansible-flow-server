// AFS-331 (ADR-0041 §1.5): a worker's copies of the repositories it runs. The server sends the
// files of a commit (`git archive`, tar.gz); the worker keeps each commit's archive, newest used
// last out, up to AFS_WORKER_CACHE_MB, and unpacks it into a folder of the run's own, removed
// when the job is over (the flow's code is generated into it).
import { chmod, lstat, mkdir, readdir, rename, rm, stat, symlink, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import * as tar from 'tar';
import type { Workdir } from '../runs/workdir';

const SAFE = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Unpacks a commit's archive into `dir`. Paths are kept inside it (no absolute paths, no `..`), as
 * for a backup.
 *
 * AFS-529: a repository may hold links that point outside it (`hosts -> /etc/ansible/hosts`), and a
 * checkout makes them as they are; tar takes such a link for an attack and fails the run. So links
 * are made here, as a checkout makes them, and last: no file is ever written through one.
 */
async function unpack(archive: string, dir: string): Promise<void> {
  const links: { path: string; to: string }[] = [];
  await tar.extract({
    file: archive,
    cwd: dir,
    strict: true,
    preservePaths: false,
    filter: (path, entry) => {
      if (!('type' in entry) || entry.type !== 'SymbolicLink') return true;
      links.push({ path, to: entry.linkpath ?? '' });
      return false;
    },
  });
  for (const { path, to } of links) {
    const parts = path.split('/').filter((p) => p && p !== '.');
    const name = parts.pop();
    if (!name || path.startsWith('/') || name === '..' || parts.includes('..'))
      throw new Error(`The link ${path} of the repository is outside it`);
    let at = dir;
    for (const part of parts) {
      at = join(at, part);
      const info = await lstat(at).catch(() => undefined);
      if (!info) await mkdir(at, { mode: 0o755 });
      else if (!info.isDirectory())
        throw new Error(
          `${part} in the path of the link ${path} is not a folder of the repository`,
        );
    }
    await symlink(to, join(at, name));
  }
}

export class Snapshots {
  private readonly cacheDir: string;
  private readonly workDir: string;
  /** Archives being fetched now: two jobs of one commit fetch it once. */
  private readonly fetching = new Map<string, Promise<string>>();
  /** Archives a job is unpacking now: never removed under it. */
  private readonly inUse = new Map<string, number>();

  constructor(
    dataDir: string,
    private readonly maxBytes: number,
  ) {
    this.cacheDir = join(dataDir, 'snapshots');
    this.workDir = join(dataDir, 'work');
  }

  /** Removes the run folders a stopped worker left, and archives half fetched. */
  async sweep(): Promise<void> {
    await rm(this.workDir, { recursive: true, force: true });
    await mkdir(this.workDir, { recursive: true, mode: 0o700 });
    await mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
    for (const name of await readdir(this.cacheDir).catch(() => []))
      if (name.endsWith('.part')) await rm(join(this.cacheDir, name), { force: true });
  }

  /**
   * The commit's files in a folder of the run's own. `fetch` writes the archive into the file it
   * is given (the server's snapshot route); it is called only when the cache has no copy.
   */
  async workdir(
    project: string,
    commit: string,
    runId: string,
    fetch: (file: string) => Promise<void>,
  ): Promise<Workdir> {
    const key = `${project}-${commit}`;
    if (!SAFE.test(key) || !SAFE.test(runId)) throw new Error('Not a project, commit or run id');
    const archive = await this.archive(key, fetch);
    this.inUse.set(key, (this.inUse.get(key) ?? 0) + 1);
    const dir = join(this.workDir, `run-${runId}`);
    try {
      await rm(dir, { recursive: true, force: true });
      // AFS-335: the run's container mounts this folder as /work and runs as the image's own
      // user, not as the worker (root in its container): it must be able to enter and read it, as
      // it can a server's checkout. The work folder above stays the worker's alone.
      await mkdir(dir, { recursive: true, mode: 0o755 });
      await chmod(dir, 0o755);
      await unpack(archive, dir);
    } catch (e) {
      await rm(dir, { recursive: true, force: true });
      throw e;
    } finally {
      const n = (this.inUse.get(key) ?? 1) - 1;
      if (n > 0) this.inUse.set(key, n);
      else this.inUse.delete(key);
    }
    return { dir, release: () => rm(dir, { recursive: true, force: true }) };
  }

  private async archive(key: string, fetch: (file: string) => Promise<void>): Promise<string> {
    const file = join(this.cacheDir, `${key}.tar.gz`);
    const kept = await stat(file).catch(() => undefined);
    if (kept) {
      // Used now: the last to go.
      const now = new Date();
      await utimes(file, now, now).catch(() => undefined);
      return file;
    }
    const going = this.fetching.get(key);
    if (going) return going;
    const work = (async () => {
      const part = `${file}.${process.pid}.${Date.now()}.part`;
      try {
        await mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
        await fetch(part);
        await rename(part, file);
      } finally {
        await rm(part, { force: true });
      }
      await this.trim(key);
      return file;
    })();
    this.fetching.set(key, work);
    try {
      return await work;
    } finally {
      this.fetching.delete(key);
    }
  }

  /** AFS-338: the cache's size now and its most, in bytes (the worker's page says it). */
  async size(): Promise<{ used: number; max: number }> {
    const names = (await readdir(this.cacheDir).catch(() => [])).filter((n) =>
      n.endsWith('.tar.gz'),
    );
    const sizes = await Promise.all(
      names.map(
        async (n) => (await stat(join(this.cacheDir, n)).catch(() => undefined))?.size ?? 0,
      ),
    );
    return { used: sizes.reduce((a, b) => a + b, 0), max: this.maxBytes };
  }

  /** Oldest used out, until the cache is within its size (the one just fetched stays). */
  private async trim(keep: string): Promise<void> {
    const names = (await readdir(this.cacheDir).catch(() => [])).filter((n) =>
      n.endsWith('.tar.gz'),
    );
    const files = (
      await Promise.all(
        names.map(async (name) => {
          const s = await stat(join(this.cacheDir, name)).catch(() => undefined);
          return s ? { name, size: s.size, used: s.mtimeMs } : undefined;
        }),
      )
    )
      .filter((f) => f !== undefined)
      .sort((a, b) => a.used - b.used);
    let total = files.reduce((n, f) => n + f.size, 0);
    for (const f of files) {
      if (total <= this.maxBytes) break;
      const key = f.name.slice(0, -'.tar.gz'.length);
      if (key === keep || this.inUse.has(key)) continue;
      await rm(join(this.cacheDir, f.name), { force: true });
      total -= f.size;
    }
  }
}
