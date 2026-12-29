// R3T3-1, R3T3-3: a backup taken while people save and runs go holds every project whole, or says
// that it does not; and an archive of an earlier version that lacks a project's newest commit is
// not restored without a word.
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import * as tar from 'tar';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/server/config';
import { openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { backup, readManifest, restore } from '../../src/server/ops/backup';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace, recordSync } from '../../src/server/projects/store';
import { FolderHold } from '../../src/server/runs/folderHold';

const root = mkdtempSync(join(tmpdir(), 'afs-live-'));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const DANA = { name: 'Dana Whitfield', email: 'dana@example.com' };
const configOf = (dir: string) => loadConfig({ AFS_DATA_DIR: dir });

/** A server's data folder with hosted projects of some files each. */
async function server(dir: string, projects: string[], files = 5) {
  mkdirSync(dir, { recursive: true });
  const config = configOf(dir);
  const database = openDatabase(config.database);
  const db = database.db;
  await migrate(db as never);
  const git = new Git({ reposDir: join(dir, 'repos'), allowLocal: true });
  const ws = await createWorkspace(db, { key: 'net', name: 'Network' });
  const ids: string[] = [];
  for (const key of projects) {
    const { id } = await createProject(db, ws.id, { key, name: `Site ${key}` }, true);
    await git.ensure(id, 'main');
    const first = await git.commitFirst(
      id,
      'main',
      new Map(
        Array.from({ length: files }, (_, i) => [
          `flows/f${i}.txt`,
          { bytes: Buffer.from(`${key} ${i}\n`) },
        ]),
      ),
      { author: DANA, message: 'Start' },
    );
    await recordSync(db, id, { commit: first });
    ids.push(id);
  }
  let n = 0;
  /** As the pages save: a commit, the branch moved to it, the project's row. */
  const save = async (id: string) => {
    const parent = await git.resolve(id, 'main');
    const change = { parent, path: 'flows/f0.txt', text: `change ${++n}\n`, author: DANA };
    const commit = await git.commitFile(id, { ...change, message: `Save ${n}` });
    await git.publish(id, 'main', parent, commit);
    await recordSync(db, id, { commit });
    return commit;
  };
  return { config, database, db, git, ids, save };
}

/** What each project of a data folder is at, once all of it was read and something saved on it. */
async function opened(dir: string) {
  const git = new Git({ reposDir: join(dir, 'repos'), allowLocal: true });
  const database = openDatabase(configOf(dir).database);
  const projects = await database.db.selectFrom('project').selectAll().execute();
  await database.close();
  const at: Record<string, string> = {};
  for (const p of projects) {
    const commit = await git.resolve(p.id, 'main');
    for (const path of await git.files(p.id, commit))
      expect(await git.read(p.id, commit, path)).toBeDefined();
    // The commit the rows name is there, and in the branch.
    expect(await git.isAncestor(p.id, p.commit_id as string, commit)).toBe(true);
    const text = { path: 'flows/new.txt', text: 'x\n', author: DANA, message: 'After it' };
    const next = await git.commitFile(p.id, { parent: commit, ...text });
    await git.publish(p.id, 'main', commit, next);
    at[p.key] = commit;
  }
  return at;
}

/** Changes an archive's files by hand. */
async function rewritten(file: string, change: (dir: string) => void): Promise<string> {
  const dir = mkdtempSync(join(root, 'open-'));
  await tar.extract({ file, cwd: dir });
  change(dir);
  const out = `${file}.changed.tar.gz`;
  await tar.create({ gzip: true, file: out, cwd: dir, portable: true }, readdirSync(dir));
  return out;
}

describe('a backup beside people who save', () => {
  it.each([
    ['of saves', false],
    ['of runs too', true],
  ])(
    'in the middle %s holds every project whole, with the commits its rows name',
    async (_what, withRuns) => {
      const name = withRuns ? 'busy' : 'saved';
      const dir = join(root, name);
      // Enough objects that packing them takes longer than a save.
      const s = await server(dir, ['a', 'b'], 150);
      let on = true;
      const saves = s.ids.map(async (id) => {
        while (on) {
          await s.save(id);
          // Each save makes the repository larger: not as many as the machine can make.
          await sleep(20);
        }
      });
      // Runs: checkouts that come and go, with their folders and outputs.
      const runs = (async () => {
        for (let i = 0; on && withRuns; i++) {
          const id = s.ids[i % s.ids.length] as string;
          const work = join(dir, 'work', `run-${i}`);
          const folder = join(dir, 'runs', id, `r${i}`);
          await mkdir(folder, { recursive: true });
          await mkdir(join(dir, 'output'), { recursive: true });
          writeFileSync(join(folder, 'events.jsonl'), '{}\n');
          writeFileSync(join(dir, 'output', `r${i}.log`), 'line\n');
          await s.git.checkout(id, await s.git.resolve(id, 'main'), work);
          await s.git.removeCheckout(id, work);
          await rm(folder, { recursive: true, force: true });
          await rm(join(dir, 'output', `r${i}.log`), { force: true });
          await sleep(20);
        }
      })();
      const files: string[] = [];
      try {
        for (let i = 0; i < 4; i++) {
          const file = join(root, `${name}-${i}.tar.gz`);
          expect((await backup(s.config, file)).manifest.broken).toBeUndefined();
          files.push(file);
        }
      } finally {
        on = false;
        await Promise.all([...saves, runs]);
        await s.database.close();
      }
      for (const [i, file] of files.entries()) {
        const to = join(root, `${name}-to-${i}`);
        const done = await restore(configOf(to), file);
        expect(Object.keys(await opened(to))).toEqual(['a', 'b']);
        expect(done.broken).toEqual([]);
        // Nothing of a moment came with it.
        for (const id of s.ids) {
          const repo = join(to, 'repos', `${id}.git`);
          expect(existsSync(join(repo, 'worktrees'))).toBe(false);
          const all = readdirSync(repo, { recursive: true }).map(String);
          expect(all.filter((n) => /\.lock$|tmp_/.test(n))).toEqual([]);
        }
      }
    },
    300_000,
  );

  it('a project deleted since its rows were read has its repository all the same', async () => {
    const dir = join(root, 'gone');
    const s = await server(dir, ['a']);
    const id = s.ids[0] as string;
    const commit = await s.save(id);
    await s.git.retire(id);
    await s.database.close();
    const file = join(root, 'gone.tar.gz');
    await backup(s.config, file);
    const to = join(root, 'gone-to');
    await restore(configOf(to), file);
    expect(await opened(to)).toEqual({ a: commit });
  });

  it('a repository that is broken on the server is said, and taken only when asked for', async () => {
    const dir = join(root, 'broken');
    const s = await server(dir, ['a', 'b'], 150);
    const id = s.ids[0] as string;
    const before = await s.save(id);
    const commit = await s.git.commitFile(id, {
      parent: before,
      path: 'flows/f1.txt',
      text: 'lost\n',
      author: DANA,
      message: 'Lost',
    });
    await s.git.publish(id, 'main', before, commit);
    await s.database.close();
    const object = join(dir, 'repos', `${id}.git`, 'objects', commit.slice(0, 2), commit.slice(2));
    // As after a power loss: the file is there and empty.
    rmSync(object, { force: true });
    writeFileSync(object, '');
    const file = join(root, 'broken.tar.gz');
    await expect(backup(s.config, file)).rejects.toThrow(
      /^No backup was made: a repository is not whole on this server\. Site a \(a\): main \([0-9a-f]{12}\).*--allow-broken/,
    );
    expect(existsSync(file)).toBe(false);
    const { manifest } = await backup(s.config, file, { allowBroken: true });
    expect(manifest.broken).toHaveLength(1);
    expect((await readManifest(file)).broken).toEqual(manifest.broken);
  });

  it('an archive that lacks the newest commit is refused, and restored without it when asked', async () => {
    const s = await server(join(root, 'old'), ['a', 'b']);
    const [a, b] = s.ids as [string, string];
    const known = await s.save(a);
    const other = await s.save(b);
    await s.database.close();
    const good = join(root, 'old.tar.gz');
    await backup(s.config, good);
    // As versions before made them: main moved on, its commit not there yet, a lock, a checkout.
    const lost = 'b'.repeat(40);
    const file = await rewritten(good, (dir) => {
      const repo = join(dir, 'repos', `${a}.git`);
      mkdirSync(join(repo, 'refs', 'heads'), { recursive: true });
      writeFileSync(join(repo, 'refs', 'heads', 'main'), `${lost}\n`);
      writeFileSync(join(repo, 'refs', 'heads', 'main.lock'), '');
      mkdirSync(join(repo, 'worktrees', 'run-1'), { recursive: true });
      writeFileSync(join(repo, 'worktrees', 'run-1', 'HEAD'), `${known}\n`);
      writeFileSync(join(repo, 'objects', known.slice(0, 2), 'tmp_obj_x'), 'half');
    });

    // Into a server with data: nothing of it is touched.
    const dir = join(root, 'old-to');
    const mine = await server(dir, ['mine']);
    const kept = await mine.save(mine.ids[0] as string);
    await mine.database.close();
    await expect(restore(configOf(dir), file, { force: true })).rejects.toThrow(
      new RegExp(
        `not whole: the repository of one project is broken in it\\.\\n  - Site a \\(a\\): main \\(${lost.slice(0, 12)}\\).*With --allow-broken: main goes back to ${known.slice(0, 12)} of .* UTC[^]*Nothing was changed`,
      ),
    );
    expect(await opened(dir)).toEqual({ mine: kept });
    expect(readdirSync(dir).filter((n) => n.startsWith('.afs'))).toEqual([]);

    const done = await restore(configOf(dir), file, { force: true, allowBroken: true });
    expect(done.broken).toHaveLength(1);
    expect(done.broken[0]).toContain(`Restored all the same: main goes back to`);
    expect(await opened(dir)).toEqual({ a: known, b: other });
  });

  it('R4T3-1: the commit a project is at is missing on the server: said by the backup and the restore', async () => {
    const s = await server(join(root, 'behind'), ['a', 'b']);
    const [a, b] = s.ids as [string, string];
    const known = await s.save(a);
    const other = await s.save(b);
    // Saved on another server of the same database, which is lost: only the row knows of it.
    const lost = 'c'.repeat(40);
    await recordSync(s.db, a, { commit: lost });
    await s.database.close();
    const file = join(root, 'behind.tar.gz');
    const said = `Site a \\(a\\): main should be at ${lost.slice(0, 12)}`;
    await expect(backup(s.config, file)).rejects.toThrow(
      new RegExp(`No backup was made: a repository is not whole on this server\\. ${said}`),
    );
    const { manifest } = await backup(s.config, file, { allowBroken: true });
    expect(manifest.broken).toHaveLength(1);

    const dir = join(root, 'behind-to');
    await expect(restore(configOf(dir), file)).rejects.toThrow(
      new RegExp(`${said}.*With --allow-broken: it goes on from ${known.slice(0, 12)}`),
    );
    const done = await restore(configOf(dir), file, { allowBroken: true });
    expect(done.broken).toHaveLength(1);
    // Its row names the commit it goes on from (checked by `opened`), so its operations run.
    expect(await opened(dir)).toEqual({ a: known, b: other });
  });

  it('R4T3-2: an archive is unpacked piece by piece, however well it is packed', async () => {
    const dir = join(root, 'large');
    const s = await server(dir, ['a']);
    await s.database.close();
    mkdirSync(join(dir, 'output'), { recursive: true });
    // As rows and outputs are: packs to a tenth, so one read of 16 MB would be 150 MB at once.
    const out = createWriteStream(join(dir, 'output', 'r1.log'));
    for (let i = 0; i < 2400; i++) {
      const piece = randomBytes(8 * 1024);
      if (!out.write(Buffer.concat(Array(10).fill(piece)))) await once(out, 'drain');
    }
    await new Promise((done) => out.end(done));
    const file = join(root, 'large.tar.gz');
    await backup(s.config, file);
    expect(statSync(file).size).toBeGreaterThan(16 * 1024 * 1024);
    let most = 0;
    const real = process.memoryUsage().arrayBuffers;
    const watch = setInterval(() => {
      most = Math.max(most, process.memoryUsage().arrayBuffers - real);
    }, 2);
    try {
      await restore(configOf(join(root, 'large-to')), file);
    } finally {
      clearInterval(watch);
    }
    expect(statSync(join(root, 'large-to', 'output', 'r1.log')).size).toBe(2400 * 80 * 1024);
    expect(most / 1024 / 1024).toBeLessThan(90);
  }, 120_000);

  it('R4T3-4: a place it cannot write to is said in words, before the work', async () => {
    const s = await server(join(root, 'where'), ['a']);
    await s.database.close();
    const none = join(root, 'no-such-folder', 'a.tar.gz');
    await expect(backup(s.config, none)).rejects.toThrow(
      `No backup was made: there is no folder ${join(root, 'no-such-folder')}.`,
    );
    // A file where the folder should be: nothing can be made in it, on any system.
    writeFileSync(join(root, 'a-file'), '');
    await expect(backup(s.config, join(root, 'a-file', 'a.tar.gz'))).rejects.toThrow(
      /^No backup was made: .* cannot be written .*Name a file in another folder$/,
    );
    expect(readdirSync(join(root, 'where')).filter((n) => n.startsWith('.afs'))).toEqual([]);
  });

  it('R4T3-4: of two backups to one file one is made whole and the other says why not', async () => {
    const s = await server(join(root, 'twice'), ['a']);
    await s.database.close();
    const file = join(root, 'twice.tar.gz');
    const both = await Promise.allSettled([backup(s.config, file), backup(s.config, file)]);
    expect(both.map((b) => b.status).sort()).toEqual(['fulfilled', 'rejected']);
    const bad = both.find((b) => b.status === 'rejected') as PromiseRejectedResult;
    expect(String(bad.reason)).toContain('is there already: name another file');
    expect(readdirSync(root).filter((n) => n.startsWith('twice.tar.gz'))).toEqual(['twice.tar.gz']);
    expect((await restore(configOf(join(root, 'twice-to')), file)).broken).toEqual([]);
  });

  it('removes what a killed backup left, and not the folder of one that goes on', async () => {
    const dir = join(root, 'left');
    const s = await server(dir, ['a']);
    await s.database.close();
    for (const name of ['.afs-backup', '.afs-backup-dead', '.afs-backup-live'])
      mkdirSync(join(dir, name, 'database'), { recursive: true });
    // R4T3-4: the half archives they were writing, under names of their own (a date).
    const halves = ['dead', 'live'].map((n) => join(root, `left-${n}.tar.gz.0a1b2c3d.part`));
    for (const half of halves) {
      writeFileSync(half, 'half');
      const of = half.includes('dead') ? '.afs-backup-dead' : '.afs-backup-live';
      writeFileSync(join(dir, of, '.writing'), half);
    }
    const hold = new FolderHold(join(dir, '.afs-backup-live'));
    expect(await hold.take()).toEqual({ state: 'held' });
    await backup(s.config, join(root, 'left.tar.gz'));
    expect(readdirSync(dir).filter((n) => n.startsWith('.afs'))).toEqual(['.afs-backup-live']);
    expect(halves.map((h) => existsSync(h))).toEqual([false, true]);
    await hold.release();
  });
});
