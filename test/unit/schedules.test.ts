// Schedules (AFS-34), on both databases the server supports (PostgreSQL when AFS_TEST_POSTGRES_URL
// is set): who may make one (rw on the flow) and what is refused (a cron that cannot be read or
// fires too often, an unknown time zone, a secret input); the next times; firing: a run queued as
// the owner with the newest commit, the next time moved on, a fire skipped while the last run goes,
// a missed fire skipped or run once, an owner who lost the flow refused, a one-time schedule that
// ends; handing a schedule to a service account (administrators only); gone with its configuration.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createGrant } from '../../src/server/access/grants';
import { buildApp } from '../../src/server/app';
import { listAudit } from '../../src/server/audit/store';
import { createToken } from '../../src/server/auth/tokens';
import { createUser, deleteUser } from '../../src/server/auth/users';
import type { Config } from '../../src/server/config';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { createLogger, type Logger } from '../../src/server/log';
import { Notifier } from '../../src/server/notify/notifier';
import type { NotLaunched } from '../../src/server/notify/notLaunched';
import { listDeliveries } from '../../src/server/notify/store';
import { Git, NotKnown, NotOurs } from '../../src/server/projects/git';
import { createProject, createWorkspace, getProject } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { Schedules } from '../../src/server/schedules/schedules';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { type TestRepo, testRepo } from './helpers/repo';

const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
// The Hello sample with an optional secret-looking input.
const HELLO = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8').replace(
  '      targets: true\n',
  '      targets: true\n    api_password:\n      type: string\n',
);
const root = mkdtempSync(join(tmpdir(), 'afs-schedules-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const postgres = process.env.AFS_TEST_POSTGRES_URL;
const databases: [string, Config['database'] | undefined][] = [
  ['SQLite', { kind: 'sqlite', file: ':memory:' }],
  ['PostgreSQL', postgres ? { kind: 'postgres', url: postgres } : undefined],
];

for (const [name, config] of databases) {
  describe.skipIf(!config)(`schedules on ${name}`, () => {
    let database: Database;
    let app: FastifyInstance;
    let schedules: Schedules;
    let sync: ProjectSync;
    let source: TestRepo;
    let project: string;
    let workspace: string;
    let configId: string;
    let commit: string;
    const tokens: Record<string, string> = {};
    const ids: Record<string, string> = {};
    let log: Logger;
    let git: Git;
    let queue: RunQueue;
    let notifier: Notifier;
    const db = () => database.db;
    const call = (
      who: string,
      method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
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
    const at = (url = '') => `/operations/${configId}/schedules${url}`;
    /** Makes a schedule due as if `minutes` ago. */
    const due = (id: string, minutes = 0) =>
      db()
        .updateTable('schedule')
        .set({ next_at: new Date(Date.now() - minutes * 60_000 - 1000).toISOString() })
        .where('id', '=', id)
        .execute();
    // In run order: PostgreSQL returns rows in no set order (an updated row moves), and the tests
    // read the newest with .at(-1).
    const runsOf = (schedule: string) =>
      db()
        .selectFrom('run')
        .selectAll()
        .where('schedule_id', '=', schedule)
        .orderBy('number')
        .execute();

    beforeAll(async () => {
      if (!config) return;
      database = openDatabase(config);
      await migrate(database.db as never);
      await emptyWorkspaces(db());
      await emptyPeople(db());
      await db().deleteFrom('schedule').execute();
      log = createLogger({ level: 'silent', format: 'json', write: () => undefined });
      git = new Git({ reposDir: join(root, `repos-${name}`), allowLocal: true });
      sync = new ProjectSync(db(), git, log);
      source = testRepo({
        'flows/hello.flow.yaml': HELLO,
        'inventory/hosts.yaml': 'all:\n  hosts:\n    fw-edge-01: {}\n',
      });
      const ws = await createWorkspace(db(), { key: 'net', name: 'Network' });
      workspace = ws.id;
      project = (
        await createProject(
          db(),
          ws.id,
          { key: 'edge', name: 'Edge', gitUrl: source.dir, pollSeconds: 0 },
          true,
        )
      ).id;
      await sync.sync(project);
      commit = (await getProject(db(), project))?.commit as string;
      configId = (
        await new LaunchConfigs(db(), git).create(project, {
          name: 'Hello nightly',
          flowFile: 'flows/hello.flow.yaml',
          inventory: 'inventory/hosts.yaml',
          inputs: { devices: ['fw-edge-01'] },
        })
      ).id;
      // dana administers; rita may change the flow; omar operates it; ci is a service account.
      await createUser(db(), {
        login: 'dana',
        name: 'Dana',
        password: 'x'.repeat(12),
        admin: true,
      });
      for (const login of ['rita', 'omar'])
        await createUser(db(), { login, name: login, password: 'x'.repeat(12) });
      await createUser(db(), { login: 'ci', name: 'CI', service: true });
      await createGrant(db(), ws.id, { user: 'rita', level: 'rw' }, 'test');
      await createGrant(db(), ws.id, { user: 'omar', level: 'operator' }, 'test');
      await createGrant(db(), ws.id, { user: 'ci', level: 'operator' }, 'test');
      for (const u of await db().selectFrom('user_account').select(['id', 'login']).execute()) {
        ids[u.login] = u.id;
        tokens[u.login] = (await createToken(db(), u.id, { name: 't' })).token;
      }
      queue = new RunQueue(db(), database.kind, key, { maxRuns: 4, perProject: 4 });
      // Its messages stay in the outbox: nothing is sent.
      notifier = new Notifier(db(), [], log, {
        publicUrl: 'https://flows.example.com',
        keepDays: 30,
      });
      const notLaunched = (told: NotLaunched) => notifier.notLaunched(told);
      schedules = new Schedules({ db: db(), git, sync, queue, log, notLaunched });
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
      source?.remove();
    });

    it('rw on the flow makes one; what cannot run unattended is refused at its field', async () => {
      expect(
        (await call('omar', 'POST', at(), { name: 'x', kind: 'cron', cron: '0 3 * * *' }))
          .statusCode,
      ).toBe(403);
      const refused = async (body: object) =>
        (await call('rita', 'POST', at(), { name: 'x', kind: 'cron', ...body })).json();
      expect(await refused({ cron: 'every night' })).toMatchObject({ field: 'cron' });
      expect(await refused({ cron: '* * * * * *' })).toMatchObject({ field: 'cron' });
      expect(await refused({ cron: '0 3 * * *', timezone: 'Mars/Olympus' })).toMatchObject({
        field: 'timezone',
      });
      expect(
        await refused({ cron: '0 3 * * *', inputs: { api_password: 'hunter2hunter2' } }),
      ).toMatchObject({
        field: 'inputs.api_password',
      });
      expect(
        await refused({ kind: 'once', onceAt: new Date(Date.now() - 60_000).toISOString() }),
      ).toMatchObject({ field: 'onceAt' });

      const made = await call('rita', 'POST', at(), {
        name: 'Weekdays at three',
        kind: 'cron',
        cron: '0 3 * * 1-5',
        timezone: 'Europe/Berlin',
      });
      expect(made.statusCode).toBe(201);
      const s = made.json();
      expect(s).toMatchObject({
        owner: { login: 'rita' },
        missed: 'once',
        overlap: 'skip',
        enabled: true,
      });
      expect(s.upcoming).toHaveLength(3);
      // Three in Berlin is 01:00 or 02:00 UTC, on a weekday.
      for (const t of s.upcoming as string[]) {
        const d = new Date(t);
        expect([1, 2]).toContain(d.getUTCHours());
        expect([0, 6]).not.toContain(new Date(d.getTime() + 3 * 3_600_000).getUTCDay());
      }
      const listed = (await call('omar', 'GET', at())).json();
      expect(listed).toHaveLength(1);
      // AFS-153: the owner by name too, for the pages.
      expect(listed[0].owner).toMatchObject({ login: 'rita', name: 'rita' });
      const times = (
        await call(
          'omar',
          'GET',
          `/schedule-times?cron=${encodeURIComponent('30 6 * * *')}&timezone=UTC`,
        )
      ).json();
      expect(times.times[0]).toMatch(/T06:30:00\.000Z$/);
    });

    it('fires as its owner with the newest commit, then skips while that run goes', async () => {
      const s = (await call('rita', 'GET', at())).json()[0];
      await due(s.id);
      expect(await schedules.tick()).toBe(1);
      const [run] = await runsOf(s.id);
      expect(run).toMatchObject({
        requested_login: 'rita',
        commit_id: commit,
        state: 'queued',
        mode: 'check',
      });
      const after = (await call('rita', 'GET', at())).json()[0];
      // AFS-139: the run it launched as it stands now, not only the words of the fire.
      expect(after.last).toMatchObject({
        result: 'ok',
        run: run?.id,
        runNumber: run?.number,
        runState: 'queued',
      });
      await db()
        .updateTable('run')
        .set({ state: 'succeeded' })
        .where('id', '=', run?.id as string)
        .execute();
      expect((await call('rita', 'GET', at())).json()[0].last.runState).toBe('succeeded');
      await db()
        .updateTable('run')
        .set({ state: 'queued' })
        .where('id', '=', run?.id as string)
        .execute();
      expect(Date.parse(after.next)).toBeGreaterThan(Date.now());
      expect((await call('rita', 'GET', `/runs/${run?.id}`)).json()).toMatchObject({
        schedule: s.id,
      });

      await due(s.id);
      await schedules.tick();
      expect(await runsOf(s.id)).toHaveLength(1);
      expect((await call('rita', 'GET', at())).json()[0].last).toMatchObject({
        result: 'skipped',
        detail: `Run ${run?.number} has not ended`,
      });
      // The queue lets it go: queue another behind it.
      await call('rita', 'PATCH', at(`/${s.id}`), { overlap: 'queue' });
      await due(s.id);
      await schedules.tick();
      expect(await runsOf(s.id)).toHaveLength(2);
    });

    it('a missed fire is skipped or run once; an owner who lost the flow is refused', async () => {
      const s = (await call('rita', 'GET', at())).json()[0];
      await call('rita', 'PATCH', at(`/${s.id}`), { missed: 'skip' });
      await due(s.id, 30);
      await schedules.tick();
      expect(await runsOf(s.id)).toHaveLength(2);
      expect((await call('rita', 'GET', at())).json()[0].last.result).toBe('skipped');
      await call('rita', 'PATCH', at(`/${s.id}`), { missed: 'once' });
      await due(s.id, 30);
      await schedules.tick();
      expect(await runsOf(s.id)).toHaveLength(3);

      await db()
        .deleteFrom('access_grant')
        .where('principal_type', '=', 'user')
        .where('principal_id', '=', ids.rita as string)
        .execute();
      await due(s.id);
      await schedules.tick();
      expect(await runsOf(s.id)).toHaveLength(3);
      expect((await call('dana', 'GET', at())).json()[0].last).toMatchObject({
        result: 'refused',
        detail: expect.stringMatching(/rita may no longer launch/),
      });
      const audit = (await listAudit(db(), { action: 'schedule.fire' })).entries;
      expect(audit[0]).toMatchObject({ actor: { login: 'rita' }, result: 'refused' });
    });

    it('an administrator hands it to a service account; a one-time schedule fires once', async () => {
      const s = (await call('dana', 'GET', at())).json()[0];
      expect((await call('dana', 'PATCH', at(`/${s.id}`), { owner: ids.omar })).statusCode).toBe(
        400,
      );
      const handed = await call('dana', 'PATCH', at(`/${s.id}`), { owner: ids.ci });
      expect(handed.json().owner).toEqual({ id: ids.ci, login: 'ci', name: 'CI' });
      // AFS-570: the audit log says from whom to whom.
      expect(
        (await listAudit(db(), { action: 'schedule.change', result: 'ok' })).entries[0]?.detail,
      ).toMatchObject({ changed: ['owner'], from: 'rita', to: 'ci' });
      await createGrant(db(), workspace, { user: 'rita', level: 'rw' }, 'test');
      // rita may change the schedule, not hand it on.
      expect((await call('rita', 'PATCH', at(`/${s.id}`), { owner: ids.rita })).statusCode).toBe(
        403,
      );
      await due(s.id);
      await schedules.tick();
      expect((await runsOf(s.id)).at(-1)?.requested_login).toBe('ci');

      const once = (
        await call('rita', 'POST', at(), {
          name: 'Once, soon',
          kind: 'once',
          onceAt: new Date(Date.now() + 3_600_000).toISOString(),
          mode: 'check',
        })
      ).json();
      expect(once.upcoming).toEqual([once.onceAt]);
      await due(once.id);
      await schedules.tick();
      expect(await runsOf(once.id)).toHaveLength(1);
      const ended = (await call('rita', 'GET', at()))
        .json()
        .find((x: { id: string }) => x.id === once.id);
      expect(ended).toMatchObject({ enabled: false, upcoming: [] });
      expect(ended.next).toBeUndefined();
    });

    describe('AFS-478: a server that ends while it fires a schedule', () => {
      const once = async (name: string, more: object = {}) =>
        (
          await call('rita', 'POST', at(), {
            name,
            kind: 'once',
            onceAt: new Date(Date.now() + 3_600_000).toISOString(),
            mode: 'real',
            overlap: 'queue',
            ...more,
          })
        ).json().id as string;
      const row = (id: string) =>
        db().selectFrom('schedule').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
      const last = async (id: string) =>
        (await call('rita', 'GET', at())).json().find((x: { id: string }) => x.id === id).last;
      const later = (seconds: number) => new Date(Date.now() + seconds * 1000);
      /** A server whose project's remote does not answer: a fire gets no further. */
      const slow = () => {
        let asked: () => void = () => undefined;
        let answer: () => void = () => undefined;
        const reached = new Promise<void>((r) => {
          asked = r;
        });
        const wait = new Promise<void>((r) => {
          answer = r;
        });
        const server = new Schedules({
          db: db(),
          git,
          queue,
          log,
          sync: {
            sync: async (id: string) => {
              asked();
              await wait;
              return sync.sync(id);
            },
            level: (id: string) => sync.level(id),
          } as never,
        });
        return { server, reached, answer };
      };

      it('stopped while the remote is slow: the fire is given back and runs once after the start', async () => {
        const id = await once('Slow remote');
        await due(id);
        const { server, reached, answer } = slow();
        const ticking = server.tick();
        await reached;
        // Docker gives a server ten seconds: what must be kept is kept before the remote answers.
        const stopped = server.stop();
        await expect.poll(async () => (await row(id)).enabled).toBe(1);
        expect((await row(id)).next_at).not.toBeNull();
        answer();
        await ticking;
        await stopped;
        expect(await runsOf(id)).toHaveLength(0);
        expect((await row(id)).last_result).toBeNull();
        await schedules.tick();
        await schedules.tick(later(120));
        expect(await runsOf(id)).toHaveLength(1);
      });

      it('AFS-499: fired while the clock was ahead, it goes on by the clock of now, and once', async () => {
        const id = (
          await call('rita', 'POST', at(), {
            name: 'Nightly backup',
            kind: 'cron',
            cron: '0 2 * * *',
            timezone: 'UTC',
            mode: 'check',
            overlap: 'queue',
          })
        ).json().id as string;
        const real = (await row(id)).next_at as string;
        await due(id);
        await schedules.tick(later(5 * 86_400));
        const ran = (await runsOf(id)).length;
        expect(Date.parse((await row(id)).next_at as string)).toBeGreaterThan(
          Date.parse(real) + 3 * 86_400_000,
        );
        await schedules.tick();
        expect((await row(id)).next_at).toBe(real);
        expect(await runsOf(id)).toHaveLength(ran);
        // Set back by a moment just after a fire: that time is not fired again.
        const next = new Date(Date.parse(real) + 86_400_000).toISOString();
        await db().updateTable('schedule').set({ next_at: next }).where('id', '=', id).execute();
        await schedules.tick(new Date(Date.parse(real) - 1000));
        expect((await row(id)).next_at).toBe(next);
        await call('rita', 'DELETE', at(`/${id}`));
      });

      it('made while the clock was a day ahead, it does not pass over the next day (R6T4)', async () => {
        const id = (
          await call('rita', 'POST', at(), {
            name: 'Daily check',
            kind: 'cron',
            cron: '0 2 * * *',
            timezone: 'UTC',
            mode: 'check',
          })
        ).json().id as string;
        const real = (await row(id)).next_at as string;
        const next = new Date(Date.parse(real) + 86_400_000).toISOString();
        const set = (values: object) =>
          db().updateTable('schedule').set(values).where('id', '=', id).execute();
        await set({ next_at: next });
        await schedules.tick();
        expect((await row(id)).next_at).toBe(real);
        // One that fired at that very time, and whose clock was put right by a moment, waits.
        for (const fired of [30_000, -30_000]) {
          await set({
            next_at: next,
            last_at: new Date(Date.parse(real) + fired).toISOString(),
          });
          await schedules.tick(new Date(Date.parse(real) - 45_000));
          expect((await row(id)).next_at).toBe(next);
        }
        await call('rita', 'DELETE', at(`/${id}`));
      });

      it('is made and turned on when the source is back, without waiting for the next look (R6T4)', async () => {
        const body = { name: 'After the outage', kind: 'cron', cron: '0 2 * * *', timezone: 'UTC' };
        const failed = () =>
          db()
            .updateTable('project')
            .set({ sync_state: 'error', sync_error: 'Git did not finish in 120 seconds' })
            .where('id', '=', project)
            .execute();
        await failed();
        const made = await call('rita', 'POST', at(), { ...body, enabled: false });
        expect(made.statusCode, made.body).toBe(201);
        const { id } = made.json();
        await failed();
        expect((await call('rita', 'PATCH', at(`/${id}`), { enabled: true })).statusCode).toBe(200);
        await call('rita', 'DELETE', at(`/${id}`));
      });

      it('a skipped time says why it was missed (AFS-572)', async () => {
        const skipped = async (tick: (server: Schedules, due: number) => Promise<unknown>) => {
          const id = await once('Passed over', { missed: 'skip' });
          const at = Date.now() + 60_000;
          await db()
            .updateTable('schedule')
            .set({ next_at: new Date(at).toISOString() })
            .where('id', '=', id)
            .execute();
          await tick(new Schedules({ db: db(), git, sync, queue, log }), at);
          return (await last(id))?.detail;
        };
        const first = await skipped((s, due) => s.tick(new Date(due + 600_000)));
        expect(first).toMatch(/^Missed at .* while the server was down$/);
        const jumped = await skipped(async (s, due) => {
          s.clock = () => 1_000;
          await s.tick(new Date(due - 1_000));
          await s.tick(new Date(due + 600_000));
        });
        expect(jumped).toMatch(/^Missed at .* as the server's clock went past it/);
        const busy = await skipped(async (s, due) => {
          let steady = 1_000;
          s.clock = () => steady;
          await s.tick(new Date(due - 1_000));
          steady += 601_000;
          await s.tick(new Date(due + 600_000));
        });
        expect(busy).toMatch(/^Missed at .* could not start it in time/);
      });

      it('killed: one catch-up run, or missed when it is to skip those', async () => {
        const killed = async (missed: string) => {
          const id = await once(`Killed, ${missed}`, { missed });
          await due(id);
          const { server, reached } = slow();
          void server.tick();
          await reached;
          return id;
        };
        const catchUp = await killed('once');
        const skip = await killed('skip');
        // Another server on the database, or a quick restart: it may still be at work.
        await schedules.tick();
        expect(await runsOf(catchUp)).toHaveLength(0);
        await schedules.tick(later(300));
        expect(await runsOf(catchUp)).toHaveLength(1);
        expect(await last(catchUp)).toMatchObject({ result: 'ok' });
        expect(await runsOf(skip)).toHaveLength(0);
        expect(await last(skip)).toMatchObject({
          result: 'skipped',
          detail: expect.stringContaining('Missed'),
        });
        await schedules.tick(later(600));
        expect(await runsOf(catchUp)).toHaveLength(1);
        expect((await row(catchUp)).firing_json).toBeNull();
      });

      it('that stalled and comes back does not launch what another one took over', async () => {
        const id = await once('Stalled');
        await due(id);
        const { server, reached, answer } = slow();
        const ticking = server.tick();
        await reached;
        await schedules.tick(later(300));
        answer();
        await ticking;
        expect(await runsOf(id)).toHaveLength(1);
        expect(await last(id)).toMatchObject({ result: 'ok' });
      });

      it.each([
        ['queued', 1],
        ['not queued', 0],
      ])(
        'AFS-567: the database fell silent as the run was %s: it runs once, and that is said',
        async (what, made) => {
          const id = await once(`Fell silent, ${what}`);
          await due(id);
          const { enqueue } = queue;
          queue.enqueue = async (...args) => {
            if (made) await enqueue.apply(queue, args);
            throw new Error('Connection terminated unexpectedly');
          };
          await expect(schedules.tick()).rejects.toThrow('terminated');
          queue.enqueue = enqueue;
          expect(await runsOf(id)).toHaveLength(made);
          expect((await last(id))?.result).not.toBe('failed');
          await schedules.tick(later(60));
          expect(await runsOf(id)).toHaveLength(1);
          expect(await last(id)).toMatchObject({ result: 'ok' });
        },
      );

      it.each([
        ['does not say whose the work is', NotKnown],
        ['gave the work to another server', NotOurs],
      ])(
        'R6T8: the database %s as it fires: not settled as failed, and it runs once',
        async (what, Why) => {
          const id = await once(`Not asked, ${what}`);
          await due(id);
          const level = vi
            .spyOn(sync, 'level')
            .mockRejectedValueOnce(new Why('Nothing was changed'));
          await expect(schedules.tick()).rejects.toThrow('Nothing was changed');
          level.mockRestore();
          expect((await last(id))?.result).not.toBe('failed');
          expect(await runsOf(id)).toHaveLength(0);
          await schedules.tick(later(60));
          expect(await runsOf(id)).toHaveLength(1);
          expect(await last(id)).toMatchObject({ result: 'ok' });
        },
      );

      it('killed after the run was queued: that run is found, no second one is made', async () => {
        const id = await once('Queued already');
        await due(id);
        const before = await row(id);
        await schedules.tick();
        const firing = {
          id: 'x',
          due: before.next_at,
          beat: before.next_at,
          rev: before.updated_at,
        };
        await db()
          .updateTable('schedule')
          .set({ firing_json: JSON.stringify(firing), last_result: null, last_run_id: null })
          .where('id', '=', id)
          .execute();
        await schedules.tick(later(300));
        const runs = await runsOf(id);
        expect(runs).toHaveLength(1);
        expect(await last(id)).toMatchObject({ result: 'ok', run: runs[0]?.id });
      });

      it('changed since, or cut off twice: kept as missed where it is seen, and not run', async () => {
        const changed = await once('Changed since');
        const twice = await once('Twice');
        for (const [id, again] of [
          [changed, {}],
          [twice, { again: true }],
        ] as const) {
          const at = new Date(Date.now() - 60_000).toISOString();
          const { updated_at } = await row(id);
          const rev = id === changed ? '2026-01-01T00:00:00.000Z' : updated_at;
          await db()
            .updateTable('schedule')
            .set({
              enabled: 0,
              next_at: null,
              firing_json: JSON.stringify({ id: 'x', due: at, beat: at, rev, ...again }),
            })
            .where('id', '=', id)
            .execute();
        }
        await schedules.tick();
        expect(await last(changed)).toMatchObject({
          result: 'skipped',
          detail: expect.stringMatching(/^Missed: .*changed since\. Nothing ran$/),
        });
        expect(await last(twice)).toMatchObject({
          result: 'failed',
          detail: expect.stringMatching(/^Missed: .*stopped twice/),
        });
        expect([...(await runsOf(changed)), ...(await runsOf(twice))]).toHaveLength(0);
        const audit = (await listAudit(db(), { action: 'schedule.fire' })).entries;
        expect(
          audit.filter((e) => ['Changed since', 'Twice'].includes(e.object?.name ?? '')),
        ).toHaveLength(2);
      });
    });

    describe('R5T7: a git host that does not answer', () => {
      const add = async (name: string, more: object = {}, config = configId) => {
        const id = (
          await call('rita', 'POST', `/operations/${config}/schedules`, {
            name,
            kind: 'once',
            onceAt: new Date(Date.now() + 3_600_000).toISOString(),
            mode: 'real',
            overlap: 'queue',
            ...more,
          })
        ).json().id as string;
        made.push(id);
        return id;
      };
      const row = (id: string) =>
        db().selectFrom('schedule').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
      const fires = async (id: string) =>
        (await listAudit(db(), { action: 'schedule.fire' })).entries.filter(
          (e) => e.object?.id === id,
        );
      /** A server that waits for the source of one project until `answer`. */
      const silent = () => {
        let asked: () => void = () => undefined;
        let answer: () => void = () => undefined;
        const reached = new Promise<void>((r) => {
          asked = r;
        });
        const wait = new Promise<void>((r) => {
          answer = r;
        });
        const server = new Schedules({
          db: db(),
          git,
          queue,
          log,
          sync: {
            sync: async (id: string) => {
              if (id === project) {
                asked();
                await wait;
              }
              return sync.sync(id);
            },
            level: (id: string) => sync.level(id),
          } as never,
        });
        return { server, reached, answer };
      };
      let other: string;
      beforeAll(async () => {
        const second = await createProject(
          db(),
          workspace,
          { key: 'core', name: 'Core', gitUrl: source.dir, pollSeconds: 0 },
          true,
        );
        await sync.sync(second.id);
        other = (
          await new LaunchConfigs(db(), git).create(second.id, {
            name: 'Hello core',
            flowFile: 'flows/hello.flow.yaml',
            inventory: 'inventory/hosts.yaml',
            inputs: { devices: ['fw-edge-01'] },
          })
        ).id;
      });
      afterAll(async () => {
        vi.useRealTimers();
        await db().deleteFrom('schedule').where('id', 'in', made).execute();
      });
      const made: string[] = [];
      /** As `due`, with the time a one-time schedule was given. */
      const come = async (id: string, minutes = 0) => {
        await due(id, minutes);
        await db()
          .updateTable('schedule')
          .set((eb) => ({ once_at: eb.ref('next_at') }))
          .where('id', '=', id)
          .where('kind', '=', 'once')
          .execute();
      };

      it('delays the schedules of its own project only, again and again (AFS-572)', async () => {
        const mine = await add('Behind a silent host');
        const theirs = await add('Elsewhere', { kind: 'cron', cron: '0 3 * * *' }, other);
        // The silent one first, as the database may give them.
        await come(mine, 1);
        await come(theirs);
        const { server, reached, answer } = silent();
        server.start(50);
        try {
          await reached;
          await expect.poll(async () => (await runsOf(theirs)).length, { timeout: 5000 }).toBe(1);
          await come(theirs);
          await expect.poll(async () => (await runsOf(theirs)).length, { timeout: 5000 }).toBe(2);
          expect(await runsOf(mine)).toHaveLength(0);
        } finally {
          answer();
          await expect.poll(async () => (await runsOf(mine)).length, { timeout: 5000 }).toBe(1);
          await server.stop();
        }
        await call('rita', 'DELETE', `/operations/${other}/schedules/${theirs}`);
      });

      it('is late when it is started late: skipped, or run with the time it is made (AFS-572)', async () => {
        const once = await add('Late, once');
        const skip = await add('Late, skip', { missed: 'skip' });
        const behind = await add('Late, behind it', { missed: 'skip' });
        await come(skip, 0.3);
        await come(once, 0.2);
        await come(behind, 0.1);
        const { server, reached, answer } = silent();
        // It ran before they were due.
        let steady = 0;
        server.clock = () => steady;
        await server.tick(new Date(Date.now() - 60_000));
        steady = 60_000;
        const ticking = server.tick();
        await reached;
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 5 * 60_000 });
        const from = new Date().toISOString();
        answer();
        await ticking;
        vi.useRealTimers();
        for (const id of [skip, behind]) {
          expect(await runsOf(id)).toHaveLength(0);
          expect(await row(id)).toMatchObject({
            last_result: 'skipped',
            last_detail: expect.stringContaining('could not start it in time'),
          });
        }
        const [run] = await runsOf(once);
        expect(String(run?.created_at) >= from).toBe(true);
      });

      it('one due and not started is turned off, deleted or changed (AFS-572)', async () => {
        const off = await add('Turned off');
        const waits = await add('Turned off as it waits');
        const gone = await add('Deleted');
        const moved = await add('Given another time');
        const nightly = await add('Nightly', { kind: 'cron', cron: '0 3 * * *' });
        const tamed = await add('Made a check');
        const ids = [off, gone, moved, nightly, tamed];
        // Each is taken by a server of its own, and waits for the source.
        const servers: ReturnType<typeof silent>[] = [];
        const ticks: Promise<unknown>[] = [];
        for (const id of ids) {
          await come(id);
          const s = silent();
          servers.push(s);
          ticks.push(s.server.tick());
          await s.reached;
        }
        await come(waits);
        const shown = (await call('rita', 'GET', at())).json();
        for (const id of [off, waits])
          expect(shown.find((s: { id: string }) => s.id === id)).toMatchObject({
            enabled: true,
            next: expect.any(String),
          });
        for (const id of [off, waits, nightly]) {
          const r = await call('rita', 'PATCH', at(`/${id}`), { enabled: false });
          expect(r.statusCode, r.body).toBe(200);
          expect(r.json()).toMatchObject({
            enabled: false,
            last: { result: 'skipped', detail: expect.stringMatching(/rita turned it off before/) },
          });
        }
        expect((await call('rita', 'DELETE', at(`/${gone}`))).statusCode).toBe(204);
        const onceAt = new Date(Date.now() + 86_400_000).toISOString();
        expect((await call('rita', 'PATCH', at(`/${moved}`), { onceAt })).statusCode).toBe(200);
        expect((await call('rita', 'PATCH', at(`/${tamed}`), { mode: 'check' })).statusCode).toBe(
          200,
        );
        for (const s of servers) s.answer();
        await Promise.all(ticks);
        await schedules.tick();
        for (const id of [off, waits, gone, moved, nightly])
          expect(await runsOf(id)).toHaveLength(0);
        for (const id of [off, waits, moved, nightly]) expect(await fires(id)).toHaveLength(1);
        expect(await row(moved)).toMatchObject({ enabled: 1, next_at: onceAt, firing_json: null });
        // Saved before it started: it runs as it was saved.
        const runs = await runsOf(tamed);
        expect(runs.map((r) => r.mode)).toEqual(['check']);
        // One whose time has passed is not turned on again without another time.
        expect(
          (await call('rita', 'PATCH', at(`/${off}`), { enabled: true })).json(),
        ).toMatchObject({ field: 'onceAt' });
        for (const id of [moved, nightly]) await call('rita', 'DELETE', at(`/${id}`));
      });

      it('saving one that is due and not taken yet keeps that fire (AFS-572)', async () => {
        const nightly = await add('Backup', { kind: 'cron', cron: '0 3 * * *' });
        const once = await add('Change window');
        const other = await add('Weekly', { kind: 'cron', cron: '0 3 * * 0' });
        for (const id of [nightly, once, other]) await come(id);
        for (const id of [nightly, once]) {
          const r = await call('rita', 'PATCH', at(`/${id}`), {
            name: `Renamed ${id.slice(0, 6)}`,
          });
          expect(r.statusCode, r.body).toBe(200);
        }
        await call('rita', 'PATCH', at(`/${other}`), { cron: '0 4 * * 0' });
        await schedules.tick();
        for (const id of [nightly, once]) expect(await runsOf(id)).toHaveLength(1);
        // Its rule is another one: that time does not run, and this is said.
        expect(await runsOf(other)).toHaveLength(0);
        expect(await row(other)).toMatchObject({
          last_result: 'skipped',
          last_detail: expect.stringContaining('rita gave it another time'),
        });
        expect(await fires(other)).toHaveLength(1);
        for (const id of [nightly, other]) await call('rita', 'DELETE', at(`/${id}`));
      });
    });

    it('fires at its time, not at the next half-minute look (AFS-139)', async () => {
      const soon = (
        await call('rita', 'POST', at(), {
          name: 'Once, in a moment',
          kind: 'once',
          onceAt: new Date(Date.now() + 1500).toISOString(),
          mode: 'check',
          overlap: 'queue',
        })
      ).json();
      // A round of a minute: only the look at the schedule's own time fires it in this test.
      const started = new Schedules({ db: db(), git, sync, queue, log });
      started.start(60_000);
      try {
        const until = Date.now() + 20_000;
        while ((await runsOf(soon.id)).length === 0 && Date.now() < until)
          await new Promise((r) => setTimeout(r, 100));
        const [run] = await runsOf(soon.id);
        expect(run).toBeDefined();
        // Far from the round's minute; how fast a launch is made is this machine's matter.
        expect(Date.parse(run?.created_at as string) - Date.parse(soon.onceAt)).toBeLessThan(
          15_000,
        );
      } finally {
        await started.stop();
      }
    });

    it('AFS-150: the live check says a wrong zone and a wrong cron at once, without refusing', async () => {
      const r = await call(
        'omar',
        'GET',
        `/schedule-times?cron=${encodeURIComponent('61 * * * *')}&timezone=Mars/Base&check=1`,
      );
      expect(r.statusCode).toBe(200);
      const { times, problems } = r.json();
      expect(times).toEqual([]);
      expect(problems.map((p: { field: string }) => p.field)).toEqual(['timezone', 'cron']);
      // Without check=1 a wrong one is still refused.
      expect(
        (await call('omar', 'GET', `/schedule-times?cron=61+*+*+*+*&timezone=UTC`)).statusCode,
      ).toBe(400);
    });

    it('AFS-170: a fire whose flow has errors keeps them, each with its step', async () => {
      const s = (
        await call('rita', 'POST', at(), {
          name: 'Every half hour',
          kind: 'cron',
          cron: '30 * * * *',
          timezone: 'UTC',
          mode: 'check',
        })
      ).json();
      source.commit(
        { 'flows/hello.flow.yaml': HELLO.replace('key: facts', 'key: ping') },
        'Two steps with one key',
      );
      await due(s.id);
      await schedules.tick();
      const after = (await call('rita', 'GET', at()))
        .json()
        .find((x: { id: string }) => x.id === s.id);
      expect(after.last).toMatchObject({ result: 'failed' });
      expect(after.last.detail).toMatch(/^The flow has \d+ errors?/);
      expect(after.last.errors.length).toBeGreaterThan(0);
      expect(after.last.errors[0]).toMatchObject({
        node: expect.any(String),
        step: expect.any(String),
      });
      expect(await runsOf(s.id)).toEqual([]);
      source.commit({ 'flows/hello.flow.yaml': HELLO }, 'One key each again');
      // The next fire runs it, and the errors go.
      await due(s.id);
      await schedules.tick();
      const fixed = (await call('rita', 'GET', at()))
        .json()
        .find((x: { id: string }) => x.id === s.id);
      expect(fixed.last).toMatchObject({ result: 'ok' });
      expect(fixed.last.errors).toBeUndefined();
      expect((await call('rita', 'DELETE', at(`/${s.id}`))).statusCode).toBe(204);
    });

    // AFS-572: nobody looks at a schedule's page when it launches nothing.
    it('a schedule that launches nothing is told once for a reason, until it launches', async () => {
      const mail = (login: string, email: string | null) =>
        db().updateTable('user_account').set({ email }).where('login', '=', login).execute();
      for (const login of ['rita', 'omar', 'dana']) await mail(login, `${login}@example.com`);
      await call('rita', 'PATCH', `/operations/${configId}`, {
        notify: { when: 'failed', to: ['omar'] },
      });
      const s = (
        await call('rita', 'POST', at(), {
          name: 'Nightly check',
          kind: 'cron',
          cron: '30 3 * * *',
          timezone: 'UTC',
          mode: 'check',
        })
      ).json();
      await db().deleteFrom('notification').execute();
      const fire = async () => {
        await due(s.id);
        await schedules.tick();
        await notifier.idle();
      };
      const told = async () =>
        (await db().selectFrom('notification').selectAll().orderBy('created_at').execute()).map(
          (n) => `${n.event} ${n.recipient} ${JSON.parse(n.message_json).subject}`,
        );
      const waits = async (who: string, read = '') =>
        (await call(who, 'GET', `/inbox${read}`))
          .json()
          .items.filter((i: { notLaunched?: { id: string } }) => i.notLaunched?.id === s.id);
      const broken = HELLO.replace('key: facts', 'key: ping');

      source.commit({ 'flows/hello.flow.yaml': broken }, 'Two steps with one key');
      await fire();
      const once = ['omar', 'rita'].map(
        (l) => `schedule.refused ${l} Schedule "Nightly check" did not run`,
      );
      expect((await told()).sort()).toEqual(once);
      // The next fires, also of a newer commit, are refused for the same reason: said once.
      source.commit({ 'flows/hello.flow.yaml': `${broken}\n` }, 'Still two');
      await fire();
      await fire();
      expect((await told()).sort()).toEqual(once);
      for (const who of ['rita', 'omar'])
        expect(await waits(who)).toEqual([
          expect.objectContaining({
            kind: 'not-launched',
            title: expect.stringMatching(/^The schedule Nightly check did not run: The flow has/),
            notLaunched: expect.objectContaining({ by: 'schedule', times: 3 }),
          }),
        ]);
      // dana administers, and is not among those told of a failed run.
      expect(await waits('dana')).toEqual([]);
      // Read by one person, it waits for the other; it says nothing new while the reason stays.
      const [item] = await waits('rita');
      await call('rita', 'POST', '/inbox/read', { items: [{ kind: item.kind, id: item.id }] });
      await fire();
      expect(await waits('rita')).toEqual([]);
      expect(await waits('rita', '?read=1')).toHaveLength(1);
      expect(await waits('omar')).toHaveLength(1);

      // It launches: nothing waits. Refused again later, it is told again.
      source.commit({ 'flows/hello.flow.yaml': HELLO }, 'One key each');
      await fire();
      expect((await runsOf(s.id)).length).toBe(1);
      expect(await waits('omar')).toEqual([]);
      source.commit({ 'flows/hello.flow.yaml': broken }, 'Two again');
      await db().updateTable('run').set({ state: 'succeeded' }).execute();
      await fire();
      expect(await told()).toHaveLength(4);
      expect(await waits('rita')).toHaveLength(1);

      // Skipped as it asks to be: nobody is told, and what stands is not hidden by it.
      await call('rita', 'PATCH', at(`/${s.id}`), { missed: 'skip' });
      await due(s.id, 30);
      await schedules.tick();
      await notifier.idle();
      expect(await told()).toHaveLength(4);
      expect(await waits('omar')).toHaveLength(1);

      // Its owner is gone and nobody is named: the flow's operators, then the administrators.
      await db().deleteFrom('notification').execute();
      await call('rita', 'PATCH', `/operations/${configId}`, { notify: null });
      await db()
        .updateTable('user_account')
        .set({ disabled: 1 })
        .where('login', '=', 'rita')
        .execute();
      await fire();
      expect(await told()).toEqual(['schedule.refused omar Schedule "Nightly check" did not run']);
      expect((await waits('omar'))[0]?.notLaunched.why).toBe('Its owner rita is disabled');
      // AFS-572: the schedule says that it will not run; AFS-572: the message says why he gets it.
      expect((await call('omar', 'GET', at())).json()).toContainEqual(
        expect.objectContaining({
          id: s.id,
          owner: expect.objectContaining({ login: 'rita', gone: 'disabled' }),
        }),
      );
      expect((await listDeliveries(db(), { limit: 1 }))[0]?.why).toBe(
        'You get this because nobody it was for can be told (rita is disabled), and you operate this flow.',
      );
      const leaving = (await call('dana', 'GET', `/users/${ids.rita}/access`)).json().leaving;
      expect(leaving).toEqual({ schedules: ['Nightly check'] });
      expect(await waits('dana')).toHaveLength(1);
      await mail('omar', null);
      await db().deleteFrom('notification').execute();
      await fire();
      expect(await told()).toEqual(['schedule.refused dana Schedule "Nightly check" did not run']);

      await db()
        .updateTable('user_account')
        .set({ disabled: 0 })
        .where('login', '=', 'rita')
        .execute();
      source.commit({ 'flows/hello.flow.yaml': HELLO }, 'One key each again');
      await sync.sync(project);
      expect((await call('rita', 'DELETE', at(`/${s.id}`))).statusCode).toBe(204);
      expect(await waits('dana')).toEqual([]);
    });

    it('one its operation tells who is gone does not stop a change of its other settings (AFS-572)', async () => {
      const operation = `/operations/${configId}`;
      const { id } = await createUser(db(), { login: 'noor', name: 'Noor' });
      await createGrant(db(), workspace, { user: 'noor', level: 'ro' }, 'test');
      const set = (body: object) => call('rita', 'PATCH', operation, body);
      const to = ['noor', 'omar'];
      expect((await set({ notify: { when: 'failed', to } })).statusCode).toBe(200);
      expect((await call('dana', 'GET', `/users/${id}/access`)).json().leaving).toEqual({
        tells: ['Hello nightly'],
      });
      await deleteUser(db(), id);
      const read = (await call('rita', 'GET', operation)).json();
      expect(read.untold).toEqual([
        { name: 'noor', why: 'no longer exists' },
        { name: 'omar', why: 'has no email address or webhook' },
      ]);
      // The form sends the whole back.
      const saved = await set({ description: 'Every night', notify: { when: 'ended', to } });
      expect(saved.json()).toMatchObject({ description: 'Every night', notify: { to } });
      // A name that was not there is still refused, and one taken out does not come back.
      expect((await set({ notify: { when: 'ended', to: [...to, 'nora'] } })).json()).toMatchObject({
        field: 'notify',
        message: expect.stringContaining('nora'),
      });
      expect((await set({ notify: { when: 'ended', to: ['omar'] } })).statusCode).toBe(200);
      expect((await set({ notify: { when: 'ended', to } })).statusCode).toBeGreaterThanOrEqual(400);
      await set({ notify: null, description: null });
    });

    it('AFS-568: a commit this server lacks is a fault of the server: the schedule stays on', async () => {
      const s = (
        await call('rita', 'POST', at(), {
          name: 'Every hour',
          kind: 'cron',
          cron: '0 * * * *',
          timezone: 'UTC',
          mode: 'check',
        })
      ).json();
      // A commit of a server that is not there any more; nothing looks at the source meanwhile.
      const had = (await getProject(db(), project))?.commit as string;
      const fresh = vi.spyOn(sync, 'sync').mockImplementation((id) => getProject(db(), id));
      try {
        await db()
          .updateTable('project')
          .set({ commit_id: 'c'.repeat(40) })
          .where('id', '=', project)
          .execute();
        await due(s.id);
        await schedules.tick();
      } finally {
        fresh.mockRestore();
        await db()
          .updateTable('project')
          .set({ commit_id: had })
          .where('id', '=', project)
          .execute();
      }
      const after = (await call('rita', 'GET', at()))
        .json()
        .find((x: { id: string }) => x.id === s.id);
      expect(after.enabled).toBe(true);
      expect(after.last).toMatchObject({ result: 'failed' });
      expect(after.last.detail).toMatch(/cannot read commit cccccccccccc.*fault of the server/);
      // AFS-573: a limit saved by an earlier version, which no launch takes any more.
      const limited = (run_limit: string | null) =>
        db()
          .updateTable('launch_config')
          .set({ run_limit })
          .where('id', '=', s.operation)
          .execute();
      await limited('@limits.txt');
      try {
        await due(s.id);
        await schedules.tick();
      } finally {
        await limited(null);
      }
      const said = (await call('rita', 'GET', at()))
        .json()
        .find((x: { id: string }) => x.id === s.id);
      expect(said.last).toMatchObject({
        result: 'failed',
        detail: expect.stringMatching(/^A limit cannot take its hosts from a file/),
      });
      expect((await call('rita', 'DELETE', at(`/${s.id}`))).statusCode).toBe(204);
    });

    it('AFS-150: a schedule whose flow is gone is turned off at its fire, saying why', async () => {
      const s = (
        await call('rita', 'POST', at(), {
          name: 'Every hour',
          kind: 'cron',
          cron: '0 * * * *',
          timezone: 'UTC',
          mode: 'check',
        })
      ).json();
      expect(s.enabled).toBe(true);
      source.commit({ 'flows/hello.flow.yaml': null }, 'Delete the flow');
      await due(s.id);
      await schedules.tick();
      const after = (await call('rita', 'GET', at()))
        .json()
        .find((x: { id: string }) => x.id === s.id);
      expect(after).toMatchObject({ enabled: false, upcoming: [] });
      expect(after.last).toMatchObject({ result: 'failed' });
      expect(after.last.detail).toMatch(/There is no flow flows\/hello\.flow\.yaml .*turned off/);
      expect(await runsOf(s.id)).toEqual([]);
    });

    it('one with a value for an input the flow lost is said, and always turned off (AFS-572)', async () => {
      const withSite = (input: string) =>
        HELLO.replace(
          '      targets: true\n',
          `      targets: true\n    ${input}:\n      type: string\n      default: lab\n`,
        );
      source.commit({ 'flows/hello.flow.yaml': withSite('site') }, 'An input');
      await sync.sync(project);
      const made = await call('rita', 'POST', at(), {
        name: 'Every site',
        kind: 'cron',
        cron: '15 * * * *',
        timezone: 'UTC',
        mode: 'check',
        inputs: { site: 'production' },
      });
      expect(made.statusCode, made.body).toBe(201);
      const { id } = made.json();
      const listed = async () =>
        (await call('rita', 'GET', at())).json().find((s: { id: string }) => s.id === id);
      const form = async () => (await call('rita', 'GET', `/operations/${configId}/form`)).json();
      expect(await listed()).not.toHaveProperty('unused');
      expect(await form()).not.toHaveProperty('schedulesUnused');
      source.commit({ 'flows/hello.flow.yaml': withSite('location') }, 'Renamed');
      await sync.sync(project);
      expect(await listed()).toMatchObject({ unused: [{ name: 'site', why: 'gone' }] });
      expect((await form()).schedulesUnused).toEqual([
        { id, name: 'Every site', inputs: ['site'] },
      ]);
      const paused = await call('rita', 'PATCH', at(`/${id}`), { enabled: false });
      expect(paused.statusCode, paused.body).toBe(200);
      expect(paused.json()).toMatchObject({ enabled: false, inputs: { site: 'production' } });
      expect(await form()).not.toHaveProperty('schedulesUnused');
      // On again it would launch nothing; its value moved, it does.
      expect((await call('rita', 'PATCH', at(`/${id}`), { enabled: true })).statusCode).toBe(400);
      const moved = { inputs: { location: 'production' }, enabled: true };
      const on = await call('rita', 'PATCH', at(`/${id}`), moved);
      expect(on.statusCode, on.body).toBe(200);
      expect(await listed()).not.toHaveProperty('unused');

      // One its operation keeps stops the schedule as well.
      const lc0 = `/operations/${configId}`;
      expect(await listed()).not.toHaveProperty('operationUnused');
      const { inputs } = (await call('rita', 'GET', lc0)).json();
      const keeps = (more: object) =>
        db()
          .updateTable('launch_config')
          .set({ inputs_json: JSON.stringify({ ...inputs, ...more }) })
          .where('id', '=', configId)
          .execute();
      await keeps({ site: 'lab' });
      expect(await listed()).toMatchObject({ operationUnused: [{ name: 'site', why: 'gone' }] });
      await keeps({});

      // Nor does the flow keep the operation's own switches on.
      const lc = `/operations/${configId}`;
      expect((await call('rita', 'PATCH', lc, { controllerPlays: true })).statusCode).toBe(200);
      const publication = {
        title: 'Say hello',
        summary: 'Says hello to a site.',
        asked: [{ name: 'location', label: 'Site' }],
        mode: 'check',
      };
      const put = (body: object) => call('dana', 'PUT', `${lc}/publication`, body);
      const published = await put(publication);
      expect(published.statusCode, published.body).toBe(200);
      source.commit({ 'flows/hello.flow.yaml': 'nodes: [' }, 'Broken');
      await sync.sync(project);
      await db()
        .updateTable('launch_config')
        .set({ git_ref: 'a-branch-that-is-gone' })
        .where('id', '=', configId)
        .execute();
      expect((await put({ ...publication, title: 'Other', enabled: false })).statusCode).toBe(400);
      const off = await put({ ...publication, enabled: false });
      expect(off.statusCode, off.body).toBe(200);
      expect(off.json()).toMatchObject({ enabled: false, asked: publication.asked });
      expect((await put({ ...publication, enabled: true })).statusCode).toBe(400);
      expect(
        (await call('rita', 'PATCH', lc, { controllerPlays: true, limit: 'x' })).statusCode,
      ).toBe(400);
      const none = await call('rita', 'PATCH', lc, { controllerPlays: false });
      expect(none.statusCode, none.body).toBe(200);
      expect(none.json().controllerPlays ?? false).toBe(false);

      expect((await call('dana', 'DELETE', `${lc}/publication`)).statusCode).toBe(204);
      expect((await call('rita', 'DELETE', at(`/${id}`))).statusCode).toBe(204);
      await db()
        .updateTable('launch_config')
        .set({ git_ref: null })
        .where('id', '=', configId)
        .execute();
      source.commit({ 'flows/hello.flow.yaml': HELLO }, 'As it was');
      await sync.sync(project);
    });

    it('AFS-187: a flow with errors, or gone, does not stop pausing or changing a schedule', async () => {
      source.commit({ 'flows/hello.flow.yaml': HELLO }, 'The flow back');
      await sync.sync(project);
      const s = (
        await call('rita', 'POST', at(), {
          name: 'Every quarter',
          kind: 'cron',
          cron: '15 * * * *',
          timezone: 'UTC',
          mode: 'check',
        })
      ).json();
      source.commit(
        { 'flows/hello.flow.yaml': HELLO.replace('key: facts', 'key: ping') },
        'Two steps with one key',
      );
      // The fire looks at the source: the server knows the commit with the errors.
      await due(s.id);
      await schedules.tick();
      const paused = await call('rita', 'PATCH', at(`/${s.id}`), { enabled: false });
      expect(paused.statusCode, paused.body).toBe(200);
      expect(paused.json()).toMatchObject({ enabled: false, upcoming: [] });
      const changed = await call('rita', 'PATCH', at(`/${s.id}`), { cron: '0 4 * * *' });
      expect(changed.statusCode, changed.body).toBe(200);
      // Turned on again it would fail at once: refused, saying why, as a new one is.
      const resumed = await call('rita', 'PATCH', at(`/${s.id}`), { enabled: true });
      expect(resumed.statusCode).toBe(400);
      expect(resumed.json().message).toMatch(/^The flow has \d+ errors?/);
      expect(resumed.json().field).toBeUndefined();
      // What the schedule itself says is still checked.
      const wrong = await call('rita', 'PATCH', at(`/${s.id}`), { commit: 'abcdef1' });
      expect(wrong.statusCode).toBe(400);
      expect(wrong.json().field).toBe('commit');
      // A refused change names only the fields it asked to change.
      const refusals = (await listAudit(db(), { action: 'schedule.change' })).entries.filter(
        (e) => e.result === 'refused',
      );
      expect(refusals[0]?.detail?.changed).toEqual(['commit']);

      // The configuration's other settings save; its flow cannot change to one that cannot run.
      const lc = `/operations/${configId}`;
      const described = await call('rita', 'PATCH', lc, { description: 'Nightly hello' });
      expect(described.statusCode, described.body).toBe(200);
      expect(described.json().description).toBe('Nightly hello');
      const moved = await call('rita', 'PATCH', lc, {
        name: 'Hello nightly',
        description: 'Moved',
        flowFile: 'flows/nope.flow.yaml',
      });
      expect(moved.statusCode).toBe(400);
      const lcRefused = (await listAudit(db(), { action: 'operation.change' })).entries.find(
        (e) => e.result === 'refused',
      );
      expect(lcRefused?.detail?.changed).toEqual(['description', 'flowFile']);

      // Its flow gone: still paused, changed and deleted.
      source.commit({ 'flows/hello.flow.yaml': null }, 'Delete the flow');
      await due(s.id);
      await schedules.tick();
      const renamed = await call('rita', 'PATCH', at(`/${s.id}`), { name: 'Every quarter, off' });
      expect(renamed.statusCode, renamed.body).toBe(200);
      const kept = await call('rita', 'PATCH', lc, { description: 'Its flow is gone' });
      expect(kept.statusCode, kept.body).toBe(200);
      expect((await call('rita', 'DELETE', at(`/${s.id}`))).statusCode).toBe(204);
    });

    it('goes with its operation', async () => {
      expect((await call('rita', 'DELETE', `/operations/${configId}`)).statusCode).toBe(204);
      expect(await db().selectFrom('schedule').selectAll().execute()).toEqual([]);
    });
  });
}
