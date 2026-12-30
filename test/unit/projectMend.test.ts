// AFS-568: what the pages show, what a save answers and what a run executes never stay apart: the
// database goes away between a branch and the row that says where it is, or left them apart long
// ago, and it is mended at a launch, at a save, at the start and on the regular look; by the
// server that has the work only. On PostgreSQL (AFS_TEST_POSTGRES_URL) also with a database that
// is really silent.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUser } from '../../src/server/auth/users';
import type { Config } from '../../src/server/config';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { HOLDER, WorkHold } from '../../src/server/db/workHold';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { prepareLaunch } from '../../src/server/launch/prepare';
import { createLogger } from '../../src/server/log';
import { saveFiles } from '../../src/server/projects/files';
import { Git, GitError } from '../../src/server/projects/git';
import {
  createProject,
  createWorkspace,
  getProject,
  listPushes,
  type Project,
} from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { type TestRepo, testRepo } from './helpers/repo';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });
const FILE = 'flows/hello.flow.yaml';
const HELLO = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');
const OTHERS = 'Nothing was changed: another server works on the database of this one';
const SILENT = { unknown: 'Nothing was changed: the database of this server does not answer.' };
const root = mkdtempSync(join(tmpdir(), 'afs-mend-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const postgres = process.env.AFS_TEST_POSTGRES_URL;
const log = createLogger({ level: 'fatal', format: 'json', write: () => undefined });

for (const [name, config] of [
  ['SQLite', { kind: 'sqlite', file: ':memory:' }],
  ['PostgreSQL', postgres ? { kind: 'postgres', url: postgres } : undefined],
] as [string, Config['database'] | undefined][]) {
  describe.skipIf(!config)(`a branch and the commit that runs, on ${name}`, () => {
    let database: Database;
    let git: Git;
    let sync: ProjectSync;
    let dana: { id: string; login: string; name: string };
    let workspace: string;
    let project: Project;
    let n = 0;
    /** What the server is told when it asks whose the work is. */
    let hold: string | { unknown: string } | undefined;
    let ask: (() => Promise<typeof hold>) | undefined;
    const sources: TestRepo[] = [];

    beforeAll(async () => {
      if (!config) return;
      database = openDatabase(config);
      await migrate(database.db as never);
      await emptyWorkspaces(database.db);
      await emptyPeople(database.db);
      const made = await createUser(database.db, { login: 'dana', name: 'Dana Whitfield' });
      dana = { id: made.id, login: 'dana', name: 'Dana Whitfield' };
      workspace = (await createWorkspace(database.db, { key: 'net', name: 'Network' })).id;
      git = new Git({
        reposDir: join(root, name),
        allowLocal: true,
        notChanging: async () => (ask ? ask() : hold),
      });
    });
    beforeEach(async () => {
      hold = undefined;
      ask = undefined;
      sync = new ProjectSync(database.db, git, log);
      const made = await createProject(database.db, workspace, { key: `p${++n}`, name: 'P' }, true);
      project = (await sync.sync(made.id)) as Project;
      await save('one');
      project = (await now()) as Project;
    });
    afterAll(async () => {
      for (const s of sources) s.remove();
      await database?.close();
    });

    const deps = () => ({ db: database.db, git, sync });
    const now = (id = project.id) => getProject(database.db, id);
    const branch = async (id = project.id) => (await git.refs(id)).get('main');
    const save = (text: string) =>
      saveFiles(
        deps(),
        project,
        {
          message: text,
          changes: [
            { op: 'write', path: FILE, text: HELLO },
            { op: 'write', path: 'note.txt', text },
          ],
        },
        dana,
        { archiveMaxBytes: 1_000_000 },
      );
    /** The row as a server left it that ended between the branch and the row. */
    const row = (commit: string | null, id = project.id) =>
      database.db.updateTable('project').set({ commit_id: commit }).where('id', '=', id).execute();
    /** Lets `then` happen right after a save moved the branch. */
    const afterMove = (then: () => unknown) => {
      const publish = git.publish.bind(git);
      return vi.spyOn(git, 'publish').mockImplementationOnce(async (...args) => {
        await publish(...args);
        await then();
      });
    };
    const operation = async (id = project.id) => {
      const configs = new LaunchConfigs(database.db, git);
      const made = await configs.create(id, { name: 'Hello', flowFile: FILE, mode: 'check' });
      return (await configs.get(made.id)) as NonNullable<Awaited<ReturnType<typeof configs.get>>>;
    };
    const commitOfLaunch = async (op: Awaited<ReturnType<typeof operation>>, look = true) => {
      const prepared = await prepareLaunch(deps(), op, { mode: 'check' }, look);
      return prepared.form?.commit;
    };

    it('a save is not answered as saved while its commit is not written down, and is mended', async () => {
      const op = await operation();
      const old = project.commit;
      afterMove(() => {
        hold = SILENT;
      });
      await expect(save('two')).rejects.toMatchObject({
        statusCode: 503,
        message: expect.stringMatching(/^The change is made, as commit .*Do not make it again/),
      });
      const next = await branch();
      expect(next).not.toBe(old);
      expect((await now())?.commit).toBe(old);
      // Still silent: no launch of the old one, and no save that says "unchanged".
      await expect(commitOfLaunch(op)).rejects.toMatchObject({ statusCode: 503 });
      await expect(save('two')).rejects.toMatchObject({ statusCode: 503 });
      hold = undefined;
      // The next look, 15 seconds later at most, without anybody asking.
      await sync.tick();
      expect((await now())?.commit).toBe(next);
      expect(await commitOfLaunch(op)).toBe(next);
      expect(await save('two')).toMatchObject({ commit: next, unchanged: true });
    });

    it('the database fails outright after the branch moved: the same', async () => {
      const broken = afterMove(() => {
        vi.spyOn(git, 'ensure').mockRejectedValueOnce(new Error('terminating connection'));
      });
      await expect(save('two')).rejects.toMatchObject({ statusCode: 503 });
      broken.mockRestore();
      await sync.tick();
      expect((await now())?.commit).toBe(await branch());
    });

    it('a row left behind long ago is mended by a launch, a save and the start', async () => {
      const op = await operation();
      const old = project.commit as string;
      const next = (await save('two')).commit;
      for (const look of [true, false]) {
        await row(old);
        expect(await commitOfLaunch(op, look)).toBe(next);
        expect((await now())?.commit).toBe(next);
      }
      await row(old);
      expect(await save('two')).toMatchObject({ commit: next, unchanged: true });
      expect((await now())?.commit).toBe(next);
      for (const was of [old, null]) {
        await row(was);
        await new ProjectSync(database.db, git, log).tick();
        expect((await now())?.commit).toBe(next);
      }
      // And one that runs on: all projects are looked at every five minutes.
      await sync.tick();
      await row(old);
      await sync.tick(new Date(Date.now() + 60_000));
      expect((await now())?.commit).toBe(old);
      await sync.tick(new Date(Date.now() + 6 * 60_000));
      expect((await now())?.commit).toBe(next);
    });

    it('a server without the work mends nothing, nor one whose folder lacks the commit', async () => {
      const old = project.commit as string;
      const next = (await save('two')).commit;
      await row(old);
      hold = OTHERS;
      await sync.tick();
      expect((await sync.level(project.id))?.commit).toBe(old);
      expect((await now())?.commit).toBe(old);
      hold = undefined;
      // Saved on another server: never replaced by the older one that is here.
      const elsewhere = 'd'.repeat(40);
      await row(elsewhere);
      await sync.tick();
      expect((await sync.level(project.id))?.commit).toBe(elsewhere);
      expect(await branch()).toBe(next);
    });

    it('AFS-568: the work goes as a save moves the branch: refused, and the branch is put back', async () => {
      const old = project.commit;
      afterMove(() => {
        hold = OTHERS;
      });
      await expect(save('two')).rejects.toMatchObject({ statusCode: 503, message: OTHERS });
      expect([await branch(), (await now())?.commit]).toEqual([old, old]);
      expect(await listPushes(database.db, project.id)).toHaveLength(1);
    });

    it('a source: what the server passed on runs, also while the source is silent', async () => {
      const source = testRepo({ [FILE]: HELLO });
      sources.push(source);
      const made = await createProject(
        database.db,
        workspace,
        { key: `s${n}`, name: 'S', gitUrl: source.dir, pollSeconds: 0 },
        true,
      );
      const old = (await sync.sync(made.id))?.commit as string;
      const op = await operation(made.id);
      const next = source.commit({ 'note.txt': 'two' });
      await sync.sync(made.id);
      await row(old, made.id);
      expect(await commitOfLaunch(op, false)).toBe(next);
      await row(old, made.id);
      vi.spyOn(git, 'fetch').mockRejectedValueOnce(new GitError('No answer'));
      expect(await sync.sync(made.id)).toMatchObject({ commit: next, sync: { state: 'error' } });
      // A new source: the copy here is of the old one, and is not taken for it.
      await row(null, made.id);
      expect((await sync.level(made.id))?.commit).toBeUndefined();
    });

    it.skipIf(name === 'SQLite')('PostgreSQL gives no answer for a while', async () => {
      const old = project.commit;
      await database.db.deleteFrom('setting').where('name', '=', HOLDER).execute();
      const work = new WorkHold(database.db, root, log);
      await work.start();
      ask = () => work.notChanging();
      const other = new pg.Client(postgres);
      await other.connect();
      try {
        afterMove(async () => {
          await other.query('begin');
          await other.query('lock table setting in access exclusive mode');
        });
        await expect(save('two')).rejects.toMatchObject({
          statusCode: 503,
          message: expect.stringMatching(/^The change is made/),
        });
        await other.query('rollback');
        expect((await now())?.commit).toBe(old);
        await sync.tick();
        expect((await now())?.commit).toBe(await branch());
        expect(await branch()).not.toBe(old);
      } finally {
        await other.end();
        await work.stop();
        await database.db.deleteFrom('setting').where('name', '=', HOLDER).execute();
      }
    });
  });
}
