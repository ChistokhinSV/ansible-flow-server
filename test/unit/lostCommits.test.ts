// AFS-568: a project's source that no longer has commits it had (its server put back to an older
// copy, a forced push, another address whose copy is behind): told, kept and brought back; real
// runs that nobody starts by hand wait until somebody has read it; an ordinary rebase or merge of a
// side branch is nobody's loss. On SQLite, and PostgreSQL when AFS_TEST_POSTGRES_URL is set.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGrant } from '../../src/server/access/grants';
import { buildApp } from '../../src/server/app';
import { listAudit } from '../../src/server/audit/store';
import { createToken } from '../../src/server/auth/tokens';
import { createGroup, createUser, setMembers } from '../../src/server/auth/users';
import type { Config } from '../../src/server/config';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { createLogger } from '../../src/server/log';
import { Notifier } from '../../src/server/notify/notifier';
import { Git, NotKnown } from '../../src/server/projects/git';
import type { CommitsLost, LostWaits } from '../../src/server/projects/lostTypes';
import { createProject, createWorkspace, deleteProject } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { Schedules } from '../../src/server/schedules/schedules';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { type TestRepo, testRepo } from './helpers/repo';

// Many calls of git, each slow where a scanner looks at every program that starts.
vi.setConfig({ testTimeout: 120_000 });

const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const HELLO = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');
const root = mkdtempSync(join(tmpdir(), 'afs-lost-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** What a yes to each loss of a refusal is sent back as. */
const acceptsOf = (refused: { json(): { lost: { accept: string }[] } }) =>
  refused.json().lost.map((l) => l.accept);

const postgres = process.env.AFS_TEST_POSTGRES_URL;
const databases: [string, Config['database'] | undefined][] = [
  ['SQLite', { kind: 'sqlite', file: ':memory:' }],
  ['PostgreSQL', postgres ? { kind: 'postgres', url: postgres } : undefined],
];

for (const [name, config] of databases) {
  describe.skipIf(!config)(`commits a source no longer has, on ${name}`, () => {
    let database: Database;
    let app: FastifyInstance;
    let git: Git;
    let sync: ProjectSync;
    let schedules: Schedules;
    let notifier: Notifier;
    let source: TestRepo;
    let project: string;
    let workspace: string;
    let operation: string;
    let count = 0;
    const tokens: Record<string, string> = {};
    const ids: Record<string, string> = {};
    const db = () => database.db;
    const call = (
      who: string,
      method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
      url: string,
      body?: object,
    ) =>
      app.inject({
        method,
        url: `/api/v2${url}`,
        headers: {
          authorization: `Bearer ${tokens[who]}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { payload: JSON.stringify(body) } : {}),
      });
    const at = (dir: string, ...args: string[]) =>
      execFileSync('git', args, {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Dana Whitfield',
          GIT_AUTHOR_EMAIL: 'dana@example.net',
          GIT_COMMITTER_NAME: 'Dana Whitfield',
          GIT_COMMITTER_EMAIL: 'dana@example.net',
        },
      }).trim();
    const inSource = (...args: string[]) => at(source.dir, ...args);
    const head = () => inSource('rev-parse', 'HEAD');
    const vars = (text: string, message: string) =>
      source.commit({ 'group_vars/all.yml': `ntp: ${text}\n` }, message);
    const lost = async (): Promise<(CommitsLost & { waits?: LostWaits })[]> =>
      (await call('rita', 'GET', `/projects/${project}/lost-commits`)).json();
    const branch = async (b = 'main') =>
      (await call('rita', 'GET', `/projects/${project}/branches`))
        .json()
        .details.find((d: { name: string }) => d.name === b)?.commit;
    const inbox = async (who: string) =>
      (await call(who, 'GET', '/inbox'))
        .json()
        .items.filter((i: { kind: string }) => i.kind === 'commits-lost');
    const mails = async () => {
      await notifier.idle();
      return (
        await db()
          .selectFrom('notification')
          .selectAll()
          .where('event', '=', 'project.commits-lost')
          .execute()
      )
        .map((n) => ({
          to: n.recipient,
          ...(JSON.parse(n.message_json) as { subject: string; text: string }),
        }))
        .sort((a, b) => a.to.localeCompare(b.to));
    };
    const saved = (commit: string, by = 'rita', ref = 'main') =>
      db()
        .insertInto('git_push')
        .values({
          id: `p-${commit}`,
          project_id: project,
          user_id: ids[by] as string,
          login: by,
          ref,
          old_commit: null,
          new_commit: commit,
          kind: 'files',
          created_at: new Date().toISOString(),
        })
        .execute();
    /** A schedule of the operation, fired now: how it went. */
    const fired = async (mode: 'check' | 'real') => {
      const made = (
        await call('rita', 'POST', `/operations/${operation}/schedules`, {
          name: `Nightly ${mode} ${++count}`,
          kind: 'cron',
          cron: '0 3 * * *',
          mode,
        })
      ).json();
      const fire = async () => {
        await db()
          .updateTable('schedule')
          .set({ next_at: new Date(Date.now() - 1000).toISOString() })
          .where('id', '=', made.id)
          .execute();
        await schedules.tick();
        return db()
          .selectFrom('schedule')
          .select(['last_result as result', 'last_detail as detail'])
          .where('id', '=', made.id)
          .executeTakeFirstOrThrow();
      };
      return { fire, first: await fire() };
    };

    beforeAll(async () => {
      if (!config) return;
      database = openDatabase(config);
      await migrate(database.db as never);
      await emptyWorkspaces(db());
      await emptyPeople(db());
      await db().deleteFrom('schedule').execute();
      const log = createLogger({ level: 'silent', format: 'json', write: () => undefined });
      git = new Git({ reposDir: join(root, `repos-${name}`), allowLocal: true });
      sync = new ProjectSync(db(), git, log);
      const ws = await createWorkspace(db(), { key: 'net', name: 'Network' });
      workspace = ws.id;
      await createUser(db(), {
        login: 'dana',
        name: 'Dana',
        password: 'x'.repeat(12),
        admin: true,
      });
      for (const login of ['mia', 'rita', 'omar', 'sam', 'fay'])
        await createUser(db(), {
          login,
          name: login,
          password: 'x'.repeat(12),
          email: `${login}@example.net`,
        });
      await createUser(db(), { login: 'ci', name: 'CI', service: true });
      await createGrant(db(), ws.id, { user: 'mia', level: 'manage' }, 'test');
      await createGrant(db(), ws.id, { user: 'rita', level: 'rw' }, 'test');
      await createGrant(db(), ws.id, { user: 'omar', level: 'operator' }, 'test');
      await createGrant(db(), ws.id, { user: 'ci', level: 'operator' }, 'test');
      for (const u of await db().selectFrom('user_account').select(['id', 'login']).execute()) {
        ids[u.login] = u.id;
        tokens[u.login] = (await createToken(db(), u.id, { name: 't' })).token;
      }
      // Mia twice: her own grant and the group's.
      const netops = await createGroup(db(), { name: 'netops' });
      await setMembers(db(), netops.id, [ids.sam as string, ids.mia as string]);
      await createGrant(db(), ws.id, { group: 'netops', level: 'rw' }, 'test');
      const queue = new RunQueue(db(), database.kind, key, { maxRuns: 4, perProject: 4 });
      notifier = new Notifier(db(), [], log, {
        publicUrl: 'https://flows.example.com',
        keepDays: 30,
      });
      sync.lost.onLost = (p, l, w) => notifier.commitsLost(p, l, w);
      schedules = new Schedules({ db: db(), git, sync, queue, log });
      app = buildApp({
        log,
        database,
        instance: 'test',
        masterKey: key,
        runs: queue,
        projects: { git, sync, allowLocal: true },
        schedules,
        notifier,
      });
    });
    afterAll(async () => {
      await app?.close();
      await database?.close();
    });

    // Each its own project, with two commits on its first: what is lost begins there.
    let first: string;
    let fix: string;
    beforeEach(async () => {
      source?.remove();
      source = testRepo({
        'flows/hello.flow.yaml': HELLO,
        'inventory/hosts.yaml': 'all:\n  hosts:\n    fw-01: {}\n',
      });
      await db().deleteFrom('notification').execute();
      await db().deleteFrom('run').execute();
      if (project) await deleteProject(db(), project);
      project = (
        await createProject(
          db(),
          workspace,
          { key: `edge${++count}`, name: 'Edge', gitUrl: source.dir, pollSeconds: 0 },
          true,
        )
      ).id;
      first = vars('192.0.2.1', 'Time servers');
      fix = vars('192.0.2.2', 'Night fix');
      await sync.sync(project);
      operation = (
        await new LaunchConfigs(db(), git).create(project, {
          name: 'Hello nightly',
          flowFile: 'flows/hello.flow.yaml',
          inventory: 'inventory/hosts.yaml',
          inputs: { devices: ['fw-01'] },
        })
      ).id;
    });
    afterAll(() => source?.remove());

    it('AFS-593: is told after a look the database did not answer, of a side branch too', async () => {
      inSource('checkout', '--quiet', '-b', 'side');
      const side = vars('192.0.2.9', 'On the side');
      inSource('checkout', '--quiet', 'main');
      await sync.sync(project);
      await saved(side, 'rita', 'side');
      inSource('branch', '--force', 'side', first);
      const silent = vi.spyOn(git, 'mayChange').mockImplementation(async () => {
        if ((await git.refs(project)).get('side') === first) throw new NotKnown('No answer');
      });
      await sync.sync(project);
      silent.mockRestore();
      expect((await git.refs(project)).get('side')).toBe(first);
      expect(await lost()).toEqual([]);
      await sync.sync(project);
      expect(await lost()).toMatchObject([{ branch: 'side', from: side, to: first, count: 1 }]);
    });

    it('is told where people look, kept, and brought back by a branch', async () => {
      await saved(fix);
      await db()
        .insertInto('access_grant')
        .values({
          id: `g-fay-${count}`,
          workspace_id: workspace,
          principal_type: 'user',
          principal_id: ids.fay as string,
          level: 'rw',
          project_id: project,
          flow_file: 'flows/hello.flow.yaml',
          created_at: new Date().toISOString(),
          created_by: 'test',
        })
        .execute();
      inSource('reset', '--hard', '--quiet', first);
      expect((await call('rita', 'POST', `/projects/${project}/sync`)).json()).toMatchObject({
        commit: first,
        sync: { state: 'ok' },
      });
      const [one, ...more] = await lost();
      expect(more).toEqual([]);
      expect(one).toMatchObject({
        branch: 'main',
        from: fix,
        to: first,
        count: 1,
        commits: [{ commit: fix, subject: 'Night fix', author: 'Dana Whitfield', savedBy: 'rita' }],
        runs: { project: true },
      });
      // AFS-568: who may release it (sam by a group), once each; not an operator, nor who edits one flow.
      expect((await inbox('rita'))[0]).toMatchObject({
        title: 'Edge: 1 commit that main had is gone from the source',
        commitsLost: { id: one?.id },
      });
      expect(await inbox('omar')).toEqual([]);
      const told = await mails();
      expect(told.map((m) => m.to)).toEqual(['mia', 'rita', 'sam']);
      expect(told[0]?.subject).toBe('Edge: 1 commit that main had is gone from the source');
      expect(told[0]?.text).toContain(
        `${fix.slice(0, 8)} Night fix, by Dana Whitfield (saved here by rita)`,
      );
      const [entry] = (await listAudit(db(), { action: 'project.commits-lost' })).entries;
      expect(entry).toMatchObject({
        source: 'server',
        object: { id: project, name: `net/edge${count}` },
        detail: { branch: 'main', was: fix, now: first, commits: 1 },
      });

      // Kept by a ref of its own, which no git client is shown.
      const mirror = git.mirror(project);
      expect(at(mirror, 'for-each-ref', '--format=%(objectname)', 'refs/afs/lost')).toBe(fix);
      expect((await git.advertise(project, 'upload-pack')).toString()).not.toContain('afs/lost');

      // Looked at again, it is not told again.
      await sync.sync(project);
      expect(await lost()).toHaveLength(1);
      expect(await mails()).toHaveLength(3);

      const made = await call('rita', 'POST', `/projects/${project}/branches`, {
        name: 'recovered',
        from: fix,
      });
      expect(made.statusCode).toBe(201);
      expect(inSource('rev-parse', 'recovered')).toBe(fix);
      // Back on its branch, there is nothing left to tell.
      inSource('reset', '--hard', '--quiet', 'recovered');
      await sync.sync(project);
      expect(await lost()).toEqual([]);
      expect(at(mirror, 'for-each-ref', 'refs/afs/lost')).toBe('');
    });

    it('a real run that nobody starts by hand waits until somebody has read it', async () => {
      inSource('reset', '--hard', '--quiet', first);
      const nightly = await fired('real');
      expect(nightly.first).toMatchObject({
        result: 'refused',
        detail: expect.stringContaining('1 commit that main had is gone from the source'),
      });
      expect((await fired('check')).first.result).toBe('ok');
      await db().deleteFrom('run').execute();
      // A service account is a program; a person looks at what they launch, and is told there.
      const launch = (who: string, body: object) =>
        call(who, 'POST', `/operations/${operation}/launch`, body);
      const form = (await call('omar', 'GET', `/operations/${operation}/form`)).json();
      expect(form.commitsLost).toEqual({ branch: 'main', count: 1 });
      const refused = await launch('ci', { mode: 'real' });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toBe('commits_lost');
      const checked = (
        await call('omar', 'POST', `/operations/${operation}/check`, { mode: 'real' })
      ).json();
      expect((await launch('omar', { mode: 'real', expect: checked.expect })).statusCode).toBe(201);
      await db().deleteFrom('run').execute();

      // AFS-568: its published form says so too when it follows the branch, not at a commit of its own.
      const publish = (body: object) =>
        call('rita', 'PUT', `/operations/${operation}/publication`, {
          title: 'Time servers',
          summary: 'Sets the time servers.',
          asked: [],
          mode: 'real',
          ...body,
        });
      const published = async () =>
        (await call('omar', 'GET', `/operations/published/${operation}`)).json();
      expect((await publish({ follow: true })).statusCode).toBe(200);
      expect((await published()).commitsLost).toEqual({ branch: 'main', count: 1 });
      expect((await publish({ follow: false })).statusCode).toBe(200);
      expect(await published()).toMatchObject({ title: 'Time servers' });
      expect(await published()).not.toHaveProperty('commitsLost');
      const [one] = await lost();
      const seen = (who: string) =>
        call(who, 'POST', `/projects/${project}/lost-commits/${one?.id}/seen`);
      expect((await seen('omar')).statusCode).toBe(403);
      expect((await seen('rita')).json()).toMatchObject({ seen: { by: 'rita' } });
      expect(await inbox('mia')).toEqual([]);
      expect((await nightly.fire()).result).toBe('ok');
      // Read, it is still on the page with its way back.
      expect(await lost()).toHaveLength(1);
    });

    it('names the drafts, the runs and the set commits that hang on what is gone', async () => {
      const now = new Date().toISOString();
      await db()
        .insertInto('flow_draft')
        .values({
          id: `d-${count}`,
          project_id: project,
          file: 'flows/hello.flow.yaml',
          base_commit: fix,
          text: HELLO,
          revision: 1,
          created_by: ids.rita as string,
          created_at: now,
          updated_at: now,
          role_json: null,
        })
        .execute();
      const { fire } = await fired('check');
      expect((await fire()).result).toBe('skipped');
      const run = await db().selectFrom('run').selectAll().executeTakeFirstOrThrow();
      expect(run.commit_id).toBe(fix);
      await db().updateTable('run').set({ state: 'waiting' }).where('id', '=', run.id).execute();
      await db()
        .updateTable('launch_config')
        .set({ form_commit: fix })
        .where('id', '=', operation)
        .execute();
      inSource('reset', '--hard', '--quiet', first);
      await sync.sync(project);
      expect((await lost())[0]?.waits).toEqual({
        runs: [{ id: run.id, number: Number(run.number), flow: run.flow_name, waiting: true }],
        drafts: ['flows/hello.flow.yaml'],
        pinned: ['Hello nightly'],
      });
      expect((await mails())[0]?.text).toContain('waits for a decision with one of these commits');
      await db().deleteFrom('flow_draft').execute();
    });

    it('a side branch that is rebased, merged or squashed is nobody’s loss', async () => {
      source.branch('side');
      const early = source.commit({ 'side.txt': 'one\n' }, 'Side one');
      const late = source.commit({ 'side.txt': 'one\ntwo\n' }, 'Side two');
      await sync.sync(project);
      await saved(early, 'rita', 'side');
      await saved(late, 'rita', 'side');
      source.checkout('main');
      vars('192.0.2.3', 'Meanwhile');
      source.checkout('side');
      inSource('rebase', '--quiet', 'main');
      await sync.sync(project);
      expect(await branch('side')).toBe(head());
      expect(await lost()).toEqual([]);
      // Squashed into one commit of main, and deleted.
      source.checkout('main');
      inSource('merge', '--squash', '--quiet', 'side');
      inSource('commit', '--quiet', '-m', 'Side, as one');
      source.deleteBranch('side');
      await sync.sync(project);
      expect(await branch('side')).toBeUndefined();
      expect(await lost()).toEqual([]);

      // One that nothing here uses may even lose something.
      source.branch('mine');
      source.commit({ 'mine.txt': 'one\n' }, 'Mine');
      await sync.sync(project);
      source.checkout('main');
      source.deleteBranch('mine');
      await sync.sync(project);
      expect(await lost()).toEqual([]);
      expect(await mails()).toEqual([]);
    });

    it('a side branch counts when its commits were saved here, or an operation runs it', async () => {
      source.branch('change');
      const mine = source.commit({ 'change.txt': 'one\n' }, 'Saved on the pages');
      source.checkout('main');
      source.branch('stable');
      const stable = source.commit({ 'stable.txt': 'one\n' }, 'Stable');
      source.checkout('main');
      await sync.sync(project);
      await saved(mine, 'rita', 'change');
      await db()
        .updateTable('launch_config')
        .set({ git_ref: 'stable' })
        .where('id', '=', operation)
        .execute();
      source.deleteBranch('change');
      inSource('branch', '--force', '--quiet', 'stable', 'main');
      await sync.sync(project);
      const all = await lost();
      expect(all.map((l) => l.branch).sort()).toEqual(['change', 'stable']);
      const change = all.find((l) => l.branch === 'change');
      expect(change).toMatchObject({ from: mine, count: 1 });
      expect(change?.to).toBeUndefined();
      expect(change?.runs).toBeUndefined();
      expect(all.find((l) => l.branch === 'stable')).toMatchObject({
        from: stable,
        runs: { operations: ['Hello nightly'] },
      });
      expect((await fired('real')).first.result).toBe('refused');
    });

    it('another address is asked about before it is taken, when what it lacks can be seen', async () => {
      const behind = join(root, `behind-${name}-${count}`);
      cpSync(source.dir, behind, { recursive: true });
      at(behind, 'reset', '--hard', '--quiet', first);
      const move = (body: object) => call('mia', 'PATCH', `/projects/${project}`, body);
      const asked = await move({ gitUrl: behind });
      expect(asked.statusCode).toBe(409);
      expect(asked.json()).toMatchObject({
        error: 'commits_lost',
        lost: [{ branch: 'main', count: 1, from: fix, to: first }],
      });
      expect(await branch()).toBe(fix);
      // AFS-592: a yes is for the commits it was asked about, not for what came since.
      const other = await move({ gitUrl: behind, acceptLostCommits: [`main@${first}..`] });
      expect(other.statusCode).toBe(409);
      expect(other.json()).toMatchObject({ lost: [{ from: fix }] });
      expect(await branch()).toBe(fix);
      const moved = await move({ gitUrl: behind, acceptLostCommits: acceptsOf(asked) });
      expect(moved.json()).toMatchObject({ commit: first });
      // Who changed it was told before: runs go on. The others hear of it.
      expect((await lost())[0]).toMatchObject({
        from: fix,
        readdressedBy: 'mia',
        seen: { by: 'mia' },
      });
      expect((await mails())[0]?.text).toContain("mia changed the project's address");
      expect((await fired('real')).first.result).toBe('ok');
      // One that has everything is not asked about.
      expect((await move({ gitUrl: source.dir })).statusCode).toBe(200);
      expect(await lost()).toEqual([]);
      // Taken unseen, it is a notice nobody has read.
      expect((await move({ gitUrl: behind, acceptLostCommits: true })).statusCode).toBe(200);
      expect((await lost())[0]?.seen).toBeUndefined();
    });

    // AFS-606
    it('a yes about one branch is none about another at the same commit', async () => {
      const there = join(root, `fork-${name}-${count}`);
      cpSync(source.dir, there, { recursive: true });
      at(there, 'reset', '--hard', '--quiet', first);
      writeFileSync(join(there, 'theirs.txt'), 'theirs\n');
      at(there, 'add', '.');
      at(there, 'commit', '--quiet', '-m', 'The other team');
      source.branch('stage');
      source.checkout('main');
      await sync.sync(project);
      await saved(fix, 'rita', 'main');
      const move = (body: object) =>
        call('mia', 'PATCH', `/projects/${project}`, { gitUrl: there, ...body });
      // What main is there, this server does not have yet: only the branch that is gone is named.
      const asked = await move({});
      expect(asked.json().lost.map((l: CommitsLost) => l.branch)).toEqual(['stage']);
      // The commit alone says of no branch that it was read of.
      expect((await move({ acceptLostCommits: [fix] })).statusCode).toBe(409);
      expect((await move({ acceptLostCommits: acceptsOf(asked) })).statusCode).toBe(200);
      const all = await lost();
      expect(all.find((l) => l.branch === 'main')?.seen).toBeUndefined();
      expect(all.find((l) => l.branch === 'main')).toMatchObject({ from: fix });
      expect((await fired('real')).first.result).toBe('refused');
    });

    it('a yes is for the loss it named, not for one that grew', async () => {
      const there = join(root, `grew-${name}-${count}`);
      cpSync(source.dir, there, { recursive: true });
      source.commit({ 'more.txt': 'more\n' }, 'More');
      await sync.sync(project);
      const move = (body: object) =>
        call('mia', 'PATCH', `/projects/${project}`, { gitUrl: there, ...body });
      const asked = await move({});
      expect(asked.json()).toMatchObject({ lost: [{ branch: 'main', count: 1, to: fix }] });
      at(there, 'reset', '--hard', '--quiet', first);
      const again = await move({ acceptLostCommits: acceptsOf(asked) });
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({ lost: [{ branch: 'main', count: 2, to: first }] });
    });

    it('another branch taken with the address is asked about as the one runs go on', async () => {
      const there = join(root, `ref-${name}-${count}`);
      source.branch('next');
      const next = source.commit({ 'next.txt': 'one\n' }, 'Next');
      source.checkout('main');
      await sync.sync(project);
      cpSync(source.dir, there, { recursive: true });
      at(there, 'branch', '--force', '--quiet', 'next', 'main');
      const asked = await call('mia', 'PATCH', `/projects/${project}`, {
        gitUrl: there,
        gitRef: 'next',
      });
      expect(asked.statusCode).toBe(409);
      expect(asked.json()).toMatchObject({ lost: [{ branch: 'next', from: next }] });
    });

    it('a look cut off before it was written down is told of by the next one', async () => {
      inSource('reset', '--hard', '--quiet', first);
      await git.fetch(project, source.dir);
      expect(await sync.level(project)).toMatchObject({ commit: first });
      expect(await lost()).toMatchObject([{ from: fix, to: first }]);
    });

    it('keeps a bounded number, and lets go of old ones', async () => {
      const write = (all: CommitsLost[]) =>
        db()
          .updateTable('setting')
          .set({ value: JSON.stringify(all) })
          .where('name', '=', `project.lost-commits.${project}`)
          .execute();
      const refs = () =>
        at(git.mirror(project), 'for-each-ref', '--format=%(refname:lstrip=3)', 'refs/afs/lost')
          .split('\n')
          .filter(Boolean);
      inSource('reset', '--hard', '--quiet', first);
      await sync.sync(project);
      const [one] = await lost();
      const at0 = (i: number) => new Date(Date.now() - (30 - i) * 60_000).toISOString();
      const many = Array.from({ length: 20 }, (_, i) => ({
        ...(one as CommitsLost),
        id: `n${i}`,
        at: at0(i),
        ...(i === 5 ? { seen: { by: 'rita', at: at0(i) } } : {}),
      }));
      await git.dropLost(project, one?.id as string);
      for (const l of many) await git.keepLost(project, l.id, l.from);
      await write(many);
      vars('198.51.100.7', 'Another');
      await sync.sync(project);
      inSource('reset', '--hard', '--quiet', first);
      await sync.sync(project);
      // One that somebody has read goes first.
      const all = await lost();
      expect(all).toHaveLength(20);
      expect(all.map((l) => l.id)).not.toContain('n5');
      expect(all[0]?.commits[0]?.subject).toBe('Another');
      expect(refs()).toHaveLength(20);
      expect(refs()).not.toContain('n5');
      const old = new Date(Date.now() - 91 * 86_400_000).toISOString();
      await write(all.map(({ waits: _w, ...l }) => ({ ...l, at: old })));
      await sync.sync(project);
      expect(await lost()).toEqual([]);
      expect(refs()).toEqual([]);
    });
  });
}
