// Scenario tests on the server (AFS-45, ADR-0041 §5), on both databases the server supports
// (PostgreSQL when AFS_TEST_POSTGRES_URL is set): a check simulated at once and queued as a job of
// kind `scenarios` (a number below zero, not a run of the Runs list); results as each scenario ends; its
// verdict; a commit that changed nothing the scenarios read reuses it; a newer check drops an older
// waiting one; a lost job is given again, then given up; one check per project at a time; a push
// checks the flows that have scenarios; "Real runs need passing scenarios" refuses a real launch
// (409, audited as refused) and a schedule's fire (its owner told); the database change numbered
// 0049, merged after 0051, still reaches a database that has 0051.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ScenarioResult } from '@ansible-flow/core/scenario/scenarios';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createGrant } from '../../src/server/access/grants';
import { buildApp } from '../../src/server/app';
import { listAudit } from '../../src/server/audit/store';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import type { Config } from '../../src/server/config';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { createLogger } from '../../src/server/log';
import type { NotLaunched } from '../../src/server/notify/notLaunched';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace, getProject } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { Executor } from '../../src/server/runs/executor';
import { RunQueue } from '../../src/server/runs/queue';
import { ScenarioChecks } from '../../src/server/scenarios/checks';
import { Schedules } from '../../src/server/schedules/schedules';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { withExpect } from './helpers/expect';
import { type TestRepo, testRepo } from './helpers/repo';

const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const HELLO = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');
const SCENARIOS = `flow: hello
scenarios:
  - name: Every host says hello
    inputs:
      devices: [fw-01, sw-edge-01]
    expect:
      fw-01: done
      sw-edge-01: done
  - name: A host that does not answer stops there
    inputs:
      devices: [fw-01, sw-edge-01]
    force:
      ping:
        failed: [sw-edge-01]
    expect:
      fw-01: done
      sw-edge-01: stopped
`;
const IMAGE = 'registry.example.com/ee/network:1';
const root = mkdtempSync(join(tmpdir(), 'afs-scenarios-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const postgres = process.env.AFS_TEST_POSTGRES_URL;
const databases: [string, Config['database'] | undefined][] = [
  ['SQLite', { kind: 'sqlite', file: ':memory:' }],
  ['PostgreSQL', postgres ? { kind: 'postgres', url: postgres } : undefined],
];

/** What the designer's runner says of a scenario as it ends, as Ansible ran it. */
const ended = (name: string, passed: boolean): ScenarioResult =>
  ({
    name,
    passed,
    engine: 'ansible',
    hosts: [
      { host: 'fw-01', expected: 'done', actual: 'done' },
      { host: 'sw-edge-01', expected: 'done', actual: passed ? 'done' : 'stopped' },
    ],
  }) as unknown as ScenarioResult;

for (const [name, config] of databases) {
  describe.skipIf(!config)(`scenario checks on ${name}`, () => {
    let database: Database;
    let app: FastifyInstance;
    let queue: RunQueue;
    let scenarios: ScenarioChecks;
    let schedules: Schedules;
    let sync: ProjectSync;
    let source: TestRepo;
    let project: string;
    let configId: string;
    let first: string;
    let onPush = true;
    const told: NotLaunched[] = [];
    const tokens: Record<string, string> = {};
    const ids: Record<string, string> = {};
    const db = () => database.db;
    const ask = (who: string, method: 'GET' | 'POST', url: string, body?: object) =>
      app.inject({
        method,
        url: `/api/v2${url}`,
        headers: {
          authorization: `Bearer ${tokens[who]}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { payload: JSON.stringify(body) } : {}),
      });
    const call = async (who: string, method: 'GET' | 'POST', url: string, body?: object) =>
      ask(
        who,
        method,
        url,
        method === 'POST'
          ? await withExpect(
              async (u, p) => {
                const r = await ask(who, 'POST', u, p);
                return { status: r.statusCode, body: r.body ? r.json() : undefined };
              },
              url,
              body,
            )
          : body,
      );
    const FLOW = 'flows/hello.flow.yaml';
    const checks = () => db().selectFrom('scenario_check').selectAll().execute();
    /** The job of a check ends as its worker would end it. */
    const settle = async (job: string, results: ScenarioResult[]) => {
      for (const r of results) await scenarios.result(job, r);
      await db()
        .updateTable('run')
        .set({ state: 'succeeded', ended_at: new Date().toISOString() })
        .where('id', '=', job)
        .execute();
      expect(await scenarios.jobEnded(job)).toBe(true);
    };
    const pushed = async (files: Record<string, string | null>, message: string) => {
      source.commit(files, message);
      await sync.sync(project);
      return (await getProject(db(), project))?.commit as string;
    };

    beforeAll(async () => {
      if (!config) return;
      database = openDatabase(config);
      await migrate(database.db as never);
      await emptyWorkspaces(db());
      await emptyPeople(db());
      await db().deleteFrom('scenario_check').execute();
      const log = createLogger({ level: 'silent', format: 'json', write: () => undefined });
      const git = new Git({ reposDir: join(root, `repos-${name}`), allowLocal: true });
      sync = new ProjectSync(db(), git, log);
      source = testRepo({
        [FLOW]: HELLO,
        'flows/hello.scenarios.yaml': SCENARIOS,
        'flows/other.flow.yaml': HELLO.replace('key: hello', 'key: other'),
        'inventory/hosts.yaml': 'all:\n  hosts:\n    fw-01: {}\n    sw-edge-01: {}\n',
      });
      const ws = await createWorkspace(db(), { key: 'net', name: 'Network' });
      project = (
        await createProject(
          db(),
          ws.id,
          { key: 'edge', name: 'Edge', gitUrl: source.dir, pollSeconds: 0 },
          true,
        )
      ).id;
      queue = new RunQueue(db(), database.kind, key, { maxRuns: 4, perProject: 4 });
      scenarios = new ScenarioChecks({
        db: db(),
        git,
        queue,
        log,
        defaultImage: async () => IMAGE,
        onPush: () => onPush,
      });
      // Not on the first look: the tests ask for the first check themselves.
      await sync.sync(project);
      sync.onNewCommit = (p, c) => scenarios.onNewCommit(p, c);
      first = (await getProject(db(), project))?.commit as string;
      configId = (
        await new LaunchConfigs(db(), git).create(project, {
          name: 'Hello for real',
          flowFile: FLOW,
          inventory: 'inventory/hosts.yaml',
          mode: 'real',
          inputs: { devices: ['fw-01'] },
          requireScenarios: true,
        })
      ).id;
      // dana administers; omar operates the flows; vera reads them.
      await createUser(db(), {
        login: 'dana',
        name: 'Dana Whitfield',
        password: 'x'.repeat(12),
        admin: true,
      });
      for (const login of ['omar', 'vera'])
        await createUser(db(), { login, name: login, password: 'x'.repeat(12) });
      await createGrant(db(), ws.id, { user: 'omar', level: 'rw' }, 'test');
      await createGrant(db(), ws.id, { user: 'vera', level: 'ro' }, 'test');
      for (const u of await db().selectFrom('user_account').select(['id', 'login']).execute()) {
        ids[u.login] = u.id;
        tokens[u.login] = (await createToken(db(), u.id, { name: 't' })).token;
      }
      schedules = new Schedules({
        db: db(),
        git,
        sync,
        queue,
        log,
        scenarios,
        notLaunched: (t) => told.push(t),
      });
      app = buildApp({
        log,
        database,
        instance: 'test',
        masterKey: key,
        runs: queue,
        projects: { git, sync, allowLocal: true },
        schedules,
        scenarios,
      });
    });
    afterAll(async () => {
      await app?.close();
      await database?.close();
      source?.remove();
    });

    it('a check is simulated at once and queued as a job no Runs list shows', async () => {
      // Who may only read the flow sees its verdict, and may not ask for a check.
      expect(
        (await call('vera', 'POST', `/projects/${project}/scenarios/checks`, { path: FLOW }))
          .statusCode,
      ).toBe(403);
      const before = (
        await call('vera', 'GET', `/projects/${project}/scenarios?path=${FLOW}`)
      ).json();
      expect(before).toMatchObject({ commit: first, hasScenarios: true, verdict: 'not-checked' });
      expect(before.names).toHaveLength(2);
      expect(before.text).toBeUndefined();
      // The canvas's Scenarios panel asks for the file as written (it simulates it itself).
      const written = (
        await call('vera', 'GET', `/projects/${project}/scenarios?path=${FLOW}&text=true`)
      ).json();
      expect(written.text).toBe(SCENARIOS);

      const made = await call('omar', 'POST', `/projects/${project}/scenarios/checks`, {
        path: FLOW,
      });
      expect(made.statusCode).toBe(201);
      const answer = made.json();
      expect(answer.simulated).toEqual([
        { name: 'Every host says hello', passed: true },
        { name: 'A host that does not answer stops there', passed: true },
      ]);
      expect(answer.check).toMatchObject({ state: 'queued', verdict: 'simulated', image: IMAGE });
      expect(answer.words).toBe('simulated only: 2 of 2 passed');
      const job = await db()
        .selectFrom('run')
        .selectAll()
        .where('id', '=', answer.job)
        .executeTakeFirstOrThrow();
      expect(job).toMatchObject({
        kind: 'scenarios',
        number: -1,
        mode: 'check',
        ee_image: IMAGE,
        config_id: null,
      });
      expect(await queue.list()).toHaveLength(0);
      const audit = (await listAudit(db(), { action: 'scenarios.check' })).entries;
      expect(audit[0]).toMatchObject({ result: 'ok', actor: { login: 'omar' } });

      // Asked again for the same commit: the waiting check answers; no second job.
      const again = (
        await call('omar', 'POST', `/projects/${project}/scenarios/checks`, { path: FLOW })
      ).json();
      expect(again.job).toBe(answer.job);
      expect(await checks()).toHaveLength(1);
    });

    it("results come as each scenario ends; the verdict is Ansible's", async () => {
      const [row] = await checks();
      const job = row?.job_id as string;
      await scenarios.result(job, ended('Every host says hello', true));
      const halfway = (
        await call('vera', 'GET', `/projects/${project}/scenarios?path=${FLOW}`)
      ).json();
      expect(
        halfway.check.scenarios.map((s: { state: string; engine: string }) => [s.state, s.engine]),
      ).toEqual([
        ['passed', 'ansible'],
        ['queued', 'simulated'],
      ]);
      await settle(job, [ended('A host that does not answer stops there', true)]);
      const done = (
        await call('vera', 'GET', `/projects/${project}/scenarios?path=${FLOW}`)
      ).json();
      expect(done).toMatchObject({ verdict: 'passed', words: 'passed 2 of 2' });
      const verdicts = (
        await call('vera', 'GET', `/projects/${project}/scenarios/verdicts?commits=${first}`)
      ).json();
      expect(verdicts.commits[first]).toEqual([
        { flow: FLOW, verdict: 'passed', state: 'passed', passed: 2, total: 2 },
      ]);
    });

    it("a real launch goes when the commit's scenarios passed", async () => {
      const r = await call('omar', 'POST', `/operations/${configId}/launch`, {});
      expect(r.statusCode).toBe(201);
    });

    it('a verdict of an earlier version of the check opens no real run (AFD-504)', async () => {
      const row = (await checks()).find((c) => c.commit_id === first && c.state === 'passed');
      const key = row?.scenario_key as string;
      const set = (scenario_key: string) =>
        db()
          .updateTable('scenario_check')
          .set({ scenario_key })
          .where('commit_id', '=', first)
          .execute();
      await set('0'.repeat(64));
      const refused = await call('omar', 'POST', `/operations/${configId}/launch`, {});
      expect(refused.statusCode).toBe(409);
      expect(refused.json().message).toMatch(/not checked by this version .*Run scenarios again/);
      // The page says the same, and offers to run them.
      const page = await call(
        'vera',
        'GET',
        `/projects/${project}/scenarios?path=${FLOW}&commit=${first}`,
      );
      expect(page.json()).toMatchObject({ verdict: 'not-checked', hasScenarios: true });
      await set(key);
      expect(
        await scenarios.refusal(project, { file: FLOW, name: 'Hello' }, first),
      ).toBeUndefined();
    });

    it('a push that changed nothing the scenarios read reuses the verdict, with no job', async () => {
      const readme = await pushed({ 'README.md': '# Edge\n' }, 'Say what the project is');
      // The push check runs beside the sync: wait for its row.
      await expect.poll(async () => (await checks()).length).toBe(2);
      const reused = (await checks()).find((c) => c.commit_id === readme);
      expect(reused).toMatchObject({
        state: 'passed',
        same_as: first,
        job_id: null,
        reason: 'push',
      });
      const history = (
        await call('vera', 'GET', `/projects/${project}/scenarios/history?path=${FLOW}`)
      ).json();
      expect(history.commits[0]).toMatchObject({
        commit: readme,
        head: true,
        verdict: 'passed',
        sameAs: first,
      });
    });

    it('changed scenarios are not checked yet: a real launch is refused with 409, a check run goes', async () => {
      onPush = false;
      const changed = await pushed(
        {
          'flows/hello.scenarios.yaml': SCENARIOS.replace(
            'Every host says hello',
            'Each host says hello',
          ),
        },
        'Greet shorter',
      );
      const refused = await call('omar', 'POST', `/operations/${configId}/launch`, {});
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({
        error: 'scenarios_not_passed',
        problems: [{ field: 'scenarios' }],
      });
      expect(refused.json().message).toContain(`at ${changed.slice(0, 7)}: not checked yet`);
      const audit = (await listAudit(db(), { action: 'run.launch' })).entries;
      expect(audit[0]).toMatchObject({
        result: 'refused',
        detail: { error: 'scenarios_not_passed' },
      });
      // The form still says what is in the way; a check run is never held back.
      expect(
        (await call('omar', 'POST', `/operations/${configId}/launch`, { mode: 'check' }))
          .statusCode,
      ).toBe(201);
      onPush = true;
    });

    it('a newer check drops an older waiting one; one check per project runs at a time', async () => {
      const at = await getProject(db(), project);
      const older = await scenarios.check({
        project,
        flow: FLOW,
        commit: at?.commit as string,
        ref: at?.gitRef as string,
        reason: 'demand',
      });
      // AFS-455: a slow database, as CI's PostgreSQL is now and then: the push check's job is
      // queued, and its row written, a while after the older check is dropped.
      const enqueue = queue.enqueueScenarios.bind(queue);
      const slow = vi.spyOn(queue, 'enqueueScenarios').mockImplementation(async (spec) => {
        await new Promise((r) => setTimeout(r, 300));
        return enqueue(spec);
      });
      const newer = await pushed(
        {
          'flows/hello.scenarios.yaml': SCENARIOS.replace(
            'Every host says hello',
            'All hosts say hello',
          ),
        },
        'Greet again',
      );
      await expect
        .poll(async () => (await checks()).find((c) => c.id === older.check.id)?.state)
        .toBe('dropped');
      // AFS-455: the push check drops the older one before it queues its own job and writes its
      // row, so on a slow database the newer row comes a moment after the drop: wait for it too.
      await expect
        .poll(async () =>
          (await checks()).some((c) => c.commit_id === newer && c.state === 'queued'),
        )
        .toBe(true);
      slow.mockRestore();
      const rows = await checks();
      expect(rows.find((c) => c.id === older.check.id)?.state).toBe('dropped');
      const oldJob = await db()
        .selectFrom('run')
        .select('state')
        .where('id', '=', older.job as string)
        .executeTakeFirst();
      expect(oldJob?.state).toBe('cancelled');
      const waiting = rows.find((c) => c.commit_id === newer && c.state === 'queued');
      expect(waiting).toBeDefined();
      // The other flow of the project: its own check waits while the first one runs.
      const other = await scenarios
        .check({
          project,
          flow: 'flows/other.flow.yaml',
          commit: newer,
          reason: 'demand',
        })
        .catch((e: Error) => e);
      // It has no scenarios file: said, not checked.
      expect(other).toBeInstanceOf(Error);
      // The flow runs launched above are out of the way: only scenario jobs wait.
      await db()
        .updateTable('run')
        .set({ state: 'cancelled' })
        .where('kind', '=', 'flow')
        .execute();
      const claimed = await queue.claim('test');
      expect(claimed?.run).toMatchObject({ id: waiting?.job_id, kind: 'scenarios' });
      const second = await queue.enqueueScenarios({
        project,
        commit: newer,
        flow: { file: 'flows/other.flow.yaml', key: 'other', name: 'Other', version: 1 },
        image: IMAGE,
        by: { id: 'server', login: 'server' },
      });
      expect(await queue.claim('test')).toBeUndefined();
      await queue.dropQueued(second.id);
    });

    it('a lost job is given again, then given up after its last attempt', async () => {
      const [row] = (await checks()).filter((c) => c.state === 'queued');
      const job = row?.job_id as string;
      for (let attempt = 1; attempt <= 3; attempt++) {
        await db()
          .updateTable('run')
          .set({ state: 'running', attempts: attempt, lease_until: new Date(0).toISOString() })
          .where('id', '=', job)
          .execute();
        await queue.expire();
        const now = await db()
          .selectFrom('run')
          .select(['state', 'error'])
          .where('id', '=', job)
          .executeTakeFirstOrThrow();
        expect(now.state).toBe(attempt < 3 ? 'queued' : 'failed');
      }
      expect(await scenarios.jobEnded(job)).toBe(true);
      const after = (await checks()).find((c) => c.job_id === job);
      expect(after).toMatchObject({ state: 'error' });
      expect(after?.error).toMatch(/stopped answering 3 times/);
    });

    it("a flow with no scenarios does not pass; a schedule's fire is refused and its owner told", async () => {
      const other = await new LaunchConfigs(
        db(),
        new Git({ reposDir: join(root, `repos-${name}`), allowLocal: true }),
      ).create(project, {
        name: 'Other for real',
        flowFile: 'flows/other.flow.yaml',
        inventory: 'inventory/hosts.yaml',
        mode: 'real',
        inputs: { devices: ['fw-01'] },
        requireScenarios: true,
      });
      const refused = await call('omar', 'POST', `/operations/${other.id}/launch`, {});
      expect(refused.statusCode).toBe(409);
      expect(refused.json().message).toMatch(/has no scenarios at [0-9a-f]{7}/);

      const made = await call('omar', 'POST', `/operations/${other.id}/schedules`, {
        name: 'Nightly',
        kind: 'cron',
        cron: '0 3 * * *',
      });
      expect(made.statusCode).toBe(201);
      await db()
        .updateTable('schedule')
        .set({ next_at: new Date(Date.now() - 60_000).toISOString() })
        .where('id', '=', made.json().id)
        .execute();
      await schedules.tick();
      const s = await db()
        .selectFrom('schedule')
        .selectAll()
        .where('id', '=', made.json().id)
        .executeTakeFirstOrThrow();
      expect(s.last_result).toBe('refused');
      expect(told).toEqual([
        expect.objectContaining({
          schedule: s.id,
          commit: expect.stringMatching(/^[0-9a-f]{40}$/),
        }),
      ]);
      expect(told[0]?.why).toMatch(/has no scenarios/);
    });

    it('the built-in worker runs a check: no inputs, results sent as each scenario ends', async () => {
      await pushed(
        {
          'flows/hello.scenarios.yaml': SCENARIOS.replace(
            'Every host says hello',
            'Hosts say hello',
          ),
        },
        'Rename a scenario',
      );
      await expect
        .poll(async () => (await checks()).filter((c) => c.state === 'queued').length)
        .toBe(1);
      const [row] = (await checks()).filter((c) => c.state === 'queued');
      const job = row?.job_id as string;
      const asked: { names: string[]; image: string; inputs: unknown }[] = [];
      const ex = new Executor(
        {
          db: db(),
          git: new Git({ reposDir: join(root, `repos-${name}`), allowLocal: true }),
          sync,
          queue,
          key,
          log: createLogger({ level: 'silent', format: 'json', write: () => undefined }),
          scenarioResult: (run, result) => scenarios.result(run, result),
        },
        {
          dataDir: join(root, `data-${name}`),
          engine: 'docker',
          image: IMAGE,
          worker: 'test-worker',
          slots: 1,
          timeoutMs: 60_000,
          heartbeatMs: 30,
          pollMs: 20,
          // No flow run here: a check's job never reaches the flow runner.
          runner: async () => {
            throw new Error('A scenario check ran as a flow');
          },
          scenarioRunner: async (o) => {
            asked.push({
              names: o.file.scenarios.map((x) => x.name),
              image: o.env.kind === 'container' ? o.env.image : '',
              inputs: (o as { inputs?: unknown }).inputs,
            });
            const out = o.file.scenarios.map((x) => ended(x.name, true));
            for (const r of out) o.onResult?.(r);
            return out;
          },
        },
      );
      await ex.start();
      await expect
        .poll(async () => (await queue.get(job))?.state, { timeout: 10_000 })
        .toBe('succeeded');
      await ex.stop();
      expect(asked).toEqual([
        {
          names: ['Hosts say hello', 'A host that does not answer stops there'],
          image: IMAGE,
          inputs: undefined,
        },
      ]);
      expect(await scenarios.jobEnded(job)).toBe(true);
      const done = (
        await call('vera', 'GET', `/projects/${project}/scenarios?path=${FLOW}`)
      ).json();
      expect(done).toMatchObject({ verdict: 'passed', words: 'passed 2 of 2' });
    });

    it('results that arrive together are all kept, also when the job ends at once', async () => {
      await pushed(
        {
          'flows/hello.scenarios.yaml': SCENARIOS.replace(
            'Every host says hello',
            'All hosts say hello',
          ),
        },
        'Rename a scenario again',
      );
      await expect
        .poll(async () => (await checks()).filter((c) => c.state === 'queued').length)
        .toBe(1);
      const [row] = (await checks()).filter((c) => c.state === 'queued');
      const job = row?.job_id as string;
      await db()
        .updateTable('run')
        .set({ state: 'succeeded', ended_at: new Date().toISOString() })
        .where('id', '=', job)
        .execute();
      // As the executor sends them: neither result is awaited before the job ends.
      const sent = [
        scenarios.result(job, ended('All hosts say hello', true)),
        scenarios.result(job, ended('A host that does not answer stops there', true)),
      ];
      expect(await scenarios.jobEnded(job)).toBe(true);
      await Promise.all(sent);
      const done = (
        await call('vera', 'GET', `/projects/${project}/scenarios?path=${FLOW}`)
      ).json();
      expect(done).toMatchObject({ verdict: 'passed', words: 'passed 2 of 2' });
    });

    it("reuses a verdict only from the commit's own history, and not past a change (AFS-357)", async () => {
      onPush = false;
      const before = (await getProject(db(), project))?.commit as string;
      const head = await pushed({ 'README.md': '# Edge, once more\n' }, 'Say it again');
      const mine = (await checks()).find((c) => c.commit_id === before && c.state === 'passed');
      expect(mine).toBeDefined();
      const later = (ms: number) => new Date(Date.now() + ms).toISOString();
      // A newer settled check with the same key, of a commit on no branch of this project.
      const elsewhere = 'f'.repeat(40);
      await db()
        .insertInto('scenario_check')
        .values({
          ...(mine as NonNullable<typeof mine>),
          id: randomUUID(),
          commit_id: elsewhere,
          same_as: null,
          created_at: later(1_000),
        })
        .execute();
      const reused = await scenarios.check({ project, flow: FLOW, commit: head, reason: 'demand' });
      expect(reused.reused).toBe(true);
      expect(reused.check.sameAs).not.toBe(elsewhere);
      // The scenarios changed at a commit of this history after that verdict (then were put
      // back): nothing to reuse.
      await db()
        .insertInto('scenario_check')
        .values({
          ...(mine as NonNullable<typeof mine>),
          id: randomUUID(),
          scenario_key: 'changed-in-between',
          created_at: later(2_000),
        })
        .execute();
      const fresh = await scenarios.check({ project, flow: FLOW, commit: head, reason: 'demand' });
      expect(fresh.reused).toBe(false);
      expect(fresh.job).toBeDefined();
      await queue.dropQueued(fresh.job as string);
      onPush = true;
    });

    it("without an operation the checks run in the workspace's only environment, with one in its image (AFS-357, AFS-604)", async () => {
      const at = await getProject(db(), project);
      const env = randomUUID();
      await db()
        .insertInto('environment')
        .values({
          id: env,
          workspace_id: at?.workspace as string,
          name: 'network',
          description: null,
          kind: 'image',
          image: 'registry.example.com/ee/network:3',
          spec_json: null,
          keep: 3,
          registry: null,
          registry_credential_id: null,
          created_by: 'dana',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .execute();
      try {
        expect(await scenarios.imageFor(project, 'flows/none.flow.yaml')).toBe(
          'registry.example.com/ee/network:3',
        );
        // Its operation names no image: its runs get the server's default, and so do its checks.
        expect(await scenarios.imageFor(project, FLOW)).toBe(IMAGE);
      } finally {
        await db().deleteFrom('environment').where('id', '=', env).execute();
      }
    });
  });
}

describe('the database change 0049, merged after 0051', () => {
  it('reaches a database that already has 0051', async () => {
    const database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    try {
      await migrate(database.db as never);
      // As a database made by a server that had 0050 and 0051 but not 0049.
      await database.db.schema.dropTable('scenario_check').execute();
      await database.db.schema
        .alterTable('launch_config')
        .dropColumn('require_scenarios')
        .execute();
      await database.db.schema.alterTable('workspace').dropColumn('require_scenarios').execute();
      await sql`delete from kysely_migration where name = '0049_scenario_check'`.execute(
        database.db,
      );
      expect(await migrate(database.db as never)).toEqual(['0049_scenario_check']);
      const columns = await sql<{ name: string }>`pragma table_info(launch_config)`.execute(
        database.db,
      );
      expect(columns.rows.map((c) => c.name)).toContain('require_scenarios');
    } finally {
      await database.close();
    }
  });
});
