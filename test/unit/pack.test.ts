// AFS-568: a repository of many saves is packed while people save, read and back it up: every commit
// stays, also those no branch names (a draft, a dev run, a save of this moment).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { createLogger } from '../../src/server/log';
import { brokenRefs, takeRepo } from '../../src/server/ops/repos';
import { Git } from '../../src/server/projects/git';
import { Packer } from '../../src/server/projects/pack';
import { ProjectSync } from '../../src/server/projects/sync';
import { testRepo } from './helpers/repo';

const root = mkdtempSync(join(tmpdir(), 'afs-pack-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const DANA = { name: 'Dana Whitfield', email: 'dana@example.com' };

it('packs a repository beside saves and a backup, and loses no commit', async () => {
  const source = testRepo({ 'notes.md': '0\n' });
  const log = createLogger({ level: 'silent', format: 'json', write: () => undefined });
  const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  const sync = new ProjectSync(undefined as never, git, log);
  await git.ensure('p', 'main');
  await git.fetch('p', source.dir);
  let tip = await git.resolve('p', 'main');
  const made = [tip];
  const save = async (text: string) => {
    const change = { parent: tip, path: 'notes.md', text, author: DANA, message: text };
    const commit = await git.commitFile('p', change);
    await git.publish('p', 'main', tip, commit);
    tip = commit;
    made.push(commit);
  };
  for (let i = 1; i <= 12; i++) await save(`${i}\n`);
  const loose = await git.commitFile('p', {
    parent: tip,
    path: 'draft.md',
    text: 'on no branch\n',
    author: DANA,
    message: 'A draft',
  });
  const before = await git.looseObjects('p');
  const packer = new Packer(git, sync, log, 20);
  const projects = [{ id: 'p', key: 'edge' }];
  const copy = join(root, 'copy.git');
  const [packed] = await Promise.all([
    packer.tidy(projects),
    (async () => {
      for (let i = 0; i < 6; i++) await save(`during ${i}\n`);
    })(),
    takeRepo(git.mirror('p'), copy),
  ]);
  expect(packed).toBe(1);
  expect(await git.looseObjects('p')).toBeLessThan(before);
  expect(await git.resolve('p', 'main')).toBe(tip);
  for (const commit of [...made, loose]) expect(await git.hasCommit('p', commit)).toBe(true);
  expect((await git.read('p', loose, 'draft.md'))?.toString()).toBe('on no branch\n');
  expect(await brokenRefs(git.mirror('p'))).toEqual([]);
  expect(await brokenRefs(copy)).toEqual([]);
  // Not again before it has as many more.
  expect(await packer.tidy(projects)).toBe(0);
  source.remove();
});
