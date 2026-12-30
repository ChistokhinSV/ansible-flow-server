// AFS-567: the projects' repositories in a backup. A save writes its objects and then moves the
// branch, so a repository copied file by file while somebody saves can hold a branch whose commit
// was not there yet when the objects were read: it opens nowhere. Here the branches are read
// first and the objects after them (nothing the server does takes objects away; projects/pack.ts moves some into a pack), and git goes
// through all that the branches need before the backup says that it went well. What belongs to a
// moment stays out: the checkouts of runs, locks, half-written objects, git's own shortcuts.
//
// Backups of older versions may hold such a branch, so a restore looks too (backup.ts).
import { spawn } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { entries, folderLike, gone, take, takeTree, together } from './staging';

const COMMIT = /^[0-9a-f]{40}$/;
/** What git keeps beside the branches and the objects, and never changes by itself. */
const PLAIN = ['HEAD', 'config', 'description', 'shallow'];

export interface BranchAt {
  name: string;
  commit: string;
}

export class NoGit extends Error {}

/** Calls git on a repository; its answer, or why there is none. */
function git(
  dir: string,
  args: string[],
  input: string,
  /** The output is only made, not kept. */
  drop = false,
): Promise<{ ok: boolean; out: string; why: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'git',
      [
        '-c',
        'safe.directory=*',
        '-c',
        'core.hooksPath=',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.compression=0',
        '-c',
        'pack.compression=0',
        '--git-dir',
        dir,
        ...args,
      ],
      {
        windowsHide: true,
        stdio: ['pipe', drop ? 'ignore' : 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: process.env.HOME,
          GIT_CONFIG_NOSYSTEM: '1',
          // Git knows this name on Windows too.
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
          LC_ALL: 'C',
        } as NodeJS.ProcessEnv,
      },
    );
    let out = '';
    let said = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('latin1');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (said.length < 8000) said += chunk.toString('utf8');
    });
    child.on('error', (e) =>
      reject(new NoGit(`git is needed to look at the repositories: ${e.message}`)),
    );
    child.on('close', (code) => {
      const lines = said
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const why = lines.find((l) => /^(fatal|error):/.test(l)) ?? lines.at(-1) ?? `exit ${code}`;
      resolve({ ok: code === 0, out, why: why.replace(/^(fatal|error): /, '') });
    });
    // A git that ended early says why itself.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });
}

/** Whether a folder is a repository (as `git init --bare` makes one). */
export const isRepo = async (dir: string): Promise<boolean> => {
  const names = (await entries(dir))?.map((e) => e.name) ?? [];
  return names.includes('HEAD') && names.includes('objects');
};

/** The branches (and the server's own refs) in single files, by name. */
async function looseRefs(dir: string, name: string, to: Map<string, string>): Promise<void> {
  for (const e of (await entries(join(dir, name))) ?? []) {
    const ref = `${name}/${e.name}`;
    if (e.isDirectory()) await looseRefs(dir, ref, to);
    // A lock: a branch is being moved, and is still where it was.
    else if (!ref.endsWith('.lock')) {
      const text = await readFile(join(dir, ref), 'utf8').catch((x) => {
        if (gone(x)) return undefined;
        throw x;
      });
      if (text !== undefined) to.set(ref, text.trim());
    }
  }
}

/**
 * Every ref with the commit it names, read from the files: git's own lists leave out a ref whose
 * commit is missing, which is what is looked for.
 */
export async function readRefs(dir: string): Promise<BranchAt[]> {
  if (await entries(join(dir, 'reftable')))
    throw new Error(`${dir} keeps its branches in a form this server does not read (reftable)`);
  const refs = new Map<string, string>();
  // Single files first: one that git packs in between is then in the packed list.
  await looseRefs(dir, 'refs', refs);
  const packed = await readFile(join(dir, 'packed-refs'), 'utf8').catch((e) => {
    if (gone(e)) return '';
    throw e;
  });
  for (const line of packed.split('\n')) {
    const m = /^([0-9a-f]{40}) (\S+)$/.exec(line.trim());
    if (m && !refs.has(m[2] as string)) refs.set(m[2] as string, m[1] as string);
  }
  return [...refs]
    .filter(([, commit]) => !commit.startsWith('ref:'))
    .map(([name, commit]) => ({ name, commit }));
}

/** More single objects than this are put into one pack: a file each takes long to copy and pack. */
const SINGLE = 100;

/**
 * Its objects: single ones, and packs that are complete. False: some went while it was read. Many
 * single ones (each save leaves some, and the server packs them only now and then) become one pack; when
 * git cannot read one of them they are taken as they are, and the check says what it means.
 */
async function takeObjects(from: string, to: string): Promise<boolean> {
  let whole = true;
  const got = async (folder: string, name: string) => {
    if (!(await take(join(from, folder, name), join(to, folder, name)))) whole = false;
  };
  await folderLike(from, to);
  await folderLike(join(from, 'pack'), join(to, 'pack'));
  const single: [string, string[]][] = [];
  for (const e of (await entries(from)) ?? []) {
    if (!/^[0-9a-f]{2}$/.test(e.name)) continue;
    const names = ((await entries(join(from, e.name))) ?? []).map((f) => f.name);
    single.push([e.name, names.filter((n) => /^[0-9a-f]{38}$/.test(n))]);
  }
  const all = single.flatMap(([folder, names]) => names.map((n) => folder + n));
  const packed =
    all.length > SINGLE &&
    (
      await git(
        join(from, '..'),
        [
          '-c',
          'pack.compression=1',
          'pack-objects',
          '--quiet',
          '--window=0',
          join(to, 'pack', 'pack'),
        ],
        `${all.join('\n')}\n`,
      )
    ).ok;
  if (!packed)
    for (const [folder, names] of single) {
      await folderLike(join(from, folder), join(to, folder));
      await together(names, (n) => got(folder, n));
    }
  // After the single ones: one that git packed in between is found here.
  const packs = ((await entries(join(from, 'pack'))) ?? []).map((f) => f.name);
  const there = new Set(packs);
  for (const name of packs) {
    const m = /^(pack-[0-9a-f]+)\.(pack|idx|rev|bitmap|mtimes)$/.exec(name);
    if (m && there.has(`${m[1]}.pack`) && there.has(`${m[1]}.idx`)) await got('pack', name);
  }
  return whole;
}

/** A repository as it is now, whole, into `to`. False: it is not there (any more). */
export async function takeRepo(from: string, to: string): Promise<boolean> {
  for (let i = 0; ; i++) {
    if (!(await isRepo(from))) break;
    await folderLike(from, to);
    const refs = await readRefs(from);
    // Somebody cleaned the repository up by hand meanwhile: the objects are in a new pack now.
    if (!(await takeObjects(join(from, 'objects'), join(to, 'objects'))) && i < 3) {
      await rm(to, { recursive: true, force: true });
      continue;
    }
    for (const name of PLAIN) await take(join(from, name), join(to, name));
    await takeTree(join(from, 'info'), join(to, 'info'));
    await folderLike(join(from, 'refs'), join(to, 'refs'));
    await writeRefs(to, refs);
    // Put aside or removed while it was read: what there is of it here may be half.
    if (!(await isRepo(from))) break;
    return true;
  }
  await rm(to, { recursive: true, force: true });
  return false;
}

/** Writes all refs, in one file (git sorts them itself when the file does not say it is sorted). */
async function writeRefs(dir: string, refs: BranchAt[]): Promise<void> {
  await rm(join(dir, 'refs'), { recursive: true, force: true });
  await folderLike(dir, join(dir, 'refs'));
  await folderLike(dir, join(dir, 'refs', 'heads'));
  await writeFile(join(dir, 'packed-refs'), refs.map((r) => `${r.commit} ${r.name}\n`).join(''));
}

/**
 * What these commits need and the repository lacks, or cannot read, in git's words; undefined: they
 * are whole. Git packs it all, to nowhere. Not
 * `git fsck`, which also finds fault with odd but readable commits of old repositories.
 */
export async function lacks(dir: string, commits: string[]): Promise<string | undefined> {
  if (!commits.length) return undefined;
  const { ok, why } = await git(
    dir,
    ['pack-objects', '--revs', '--stdout', '--quiet', '--window=0'],
    `${[...new Set(commits)].join('\n')}\n`,
    true,
  );
  return ok ? undefined : why;
}

export interface BrokenRef extends BranchAt {
  why: string;
}

/** The refs that lack something they need. */
export async function brokenRefs(dir: string): Promise<BrokenRef[]> {
  const refs = await readRefs(dir);
  const named = refs.filter((r) => COMMIT.test(r.commit));
  const all = named.map((r) => r.commit);
  if (named.length === refs.length && !(await lacks(dir, all))) return [];
  const broken: BrokenRef[] = refs
    .filter((r) => !COMMIT.test(r.commit))
    .map((r) => ({ name: r.name, commit: '', why: 'it names no commit' }));
  for (const r of named) {
    const why = await lacks(dir, [r.commit]);
    if (why) broken.push({ ...r, why });
  }
  return broken;
}

/** Those of the commits the repository does not have. */
export async function lacking(dir: string, commits: Iterable<string>): Promise<string[]> {
  const asked = [...commits];
  if (!asked.length) return [];
  const { out } = await git(
    dir,
    ['cat-file', '--batch-check=%(objecttype) %(objectname)'],
    `${asked.join('\n')}\n`,
  );
  const has = new Set(out.split('\n').flatMap((l) => /^commit ([0-9a-f]+)$/.exec(l)?.[1] ?? []));
  return asked.filter((c) => !has.has(c));
}

/** When a commit was made and its first line, for people. */
export async function describe(dir: string, commit: string): Promise<string> {
  const { ok, out } = await git(dir, ['show', '--no-patch', '--format=%cI', commit], '');
  const at = new Date(out.trim());
  const short = commit.slice(0, 12);
  if (!ok || Number.isNaN(at.getTime())) return short;
  return `${short} of ${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/**
 * Broken branches of a restored repository: git can neither read nor fetch into a repository that
 * has them. The project's own branch goes back to the commit it is known to have been at (`to`);
 * the others go. All objects stay.
 */
export async function mendRefs(dir: string, broken: BrokenRef[], to?: BranchAt): Promise<void> {
  const bad = new Set(broken.map((b) => b.name));
  const refs = (await readRefs(dir)).filter((r) => !bad.has(r.name) && r.name !== to?.name);
  if (to) refs.push(to);
  await writeRefs(dir, refs);
}

/**
 * Takes what belonged to a moment of another server out of a restored repository: a lock nobody
 * will ever take away keeps a branch from moving, and the checkouts are not here.
 */
export async function tidyRepo(dir: string): Promise<void> {
  if (!(await isRepo(dir))) return;
  await rm(join(dir, 'worktrees'), { recursive: true, force: true });
  // Cut off as it was written; a sync sets it to the project's branch (Git.ensure).
  const head = await readFile(join(dir, 'HEAD'), 'utf8');
  if (!/^(ref: refs\/|[0-9a-f]{40})/.test(head))
    await writeFile(join(dir, 'HEAD'), 'ref: refs/heads/main\n');
  const locks = async (folder: string) => {
    for (const e of (await entries(folder)) ?? []) {
      const at = join(folder, e.name);
      if (e.isDirectory()) await locks(at);
      else if (e.name.endsWith('.lock')) await rm(at, { force: true });
    }
  };
  await locks(join(dir, 'refs'));
  for (const e of (await entries(dir)) ?? [])
    if (e.isFile() && e.name.endsWith('.lock')) await rm(join(dir, e.name), { force: true });
  const objects = join(dir, 'objects');
  for (const e of (await entries(objects)) ?? []) {
    const at = join(objects, e.name);
    if (/^(tmp_|incoming-)/.test(e.name)) await rm(at, { recursive: true, force: true });
    else if (e.isDirectory() && /^([0-9a-f]{2}|pack)$/.test(e.name))
      for (const f of (await entries(at)) ?? [])
        if (/^(tmp_|\.tmp-)/.test(f.name) || f.name.endsWith('.lock'))
          await rm(join(at, f.name), { force: true });
  }
}
