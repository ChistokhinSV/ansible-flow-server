// Runs and their queue: the rules on both databases the server supports (PostgreSQL when
// AFS_TEST_POSTGRES_URL is set), and launching over HTTP.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/server/app';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import type { Config } from '../../src/server/config';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { LaunchConfigs } from '../../src/server/launch/configs';
import type { PreparedLaunch } from '../../src/server/launch/prepare';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import {
  createProject,
  createWorkspace,
  deleteProject,
  type Project,
} from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { readBefore, runCursor } from '../../src/server/runs/cursor';
import {
  failedView,
  LEASE_MS,
  lastRuns,
  MAX_ATTEMPTS,
  RunQueue,
} from '../../src/server/runs/queue';
import { seenNow } from '../../src/server/runs/targets';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { grant } from './helpers/grant';
import { type TestRepo, testRepo } from './helpers/repo';

const PASSWORD = 'correct horse battery staple';
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const T0 = new Date('2026-11-13T09:00:00.000Z');
const at = (ms: number) => new Date(T0.getTime() + ms);
const DANA = { id: 'u-dana', login: 'dana' };

/** A settled launch as AFS-18 makes one, for a project. */
const launchOf = (project: string, inputs: Record<string, unknown> = {}): PreparedLaunch => ({
  operation: 'c-1',
  project,
  commit: 'a'.repeat(40),
  ref: 'main',
  flow: { file: 'ping.flow.yaml', key: 'ping', name: 'Ping', version: 1 },
  mode: 'check',
  inputs,
  targets: ['fw-edge-01'],
  credentials: [],
});

const postgres = process.env.AFS_TEST_POSTGRES_URL;
const databases: [string, Config['database'] | undefined][] = [
  ['SQLite', { kind: 'sqlite', file: ':memory:' }],
  ['PostgreSQL', postgres ? { kind: 'postgres', url: postgres } : undefined],
];

for (const [name, config] of databases) {
  describe.skipIf(!config)(`the run queue on ${name}`, () => {
    let database: Database;
    let a: string;
    let b: string;
    const db = () => database.db;
    const queue = (limits = { maxRuns: 4, perProject: 1 }) =>
      new RunQueue(db(), database.kind, key, limits);
    /** Queues runs one after another, a millisecond apart, so their order is known. */
    const fill = async (q: RunQueue, projects: string[]) => {
      const runs = [];
      for (const [i, project] of projects.entries())
        runs.push(await q.enqueue(launchOf(project), {}, DANA, 'Nightly', at(i)));
      return runs;
    };

    beforeAll(async () => {
      if (!config) return;
      database = openDatabase(config);
      await migrate(database.db as never);
    });
    afterAll(async () => {
      await database?.close();
    });
    beforeEach(async () => {
      await emptyWorkspaces(db());
      const workspace = (await createWorkspace(db(), { key: 'net', name: 'Network' })).id;
      a = (await createProject(db(), workspace, { key: 'edge', name: 'Edge' }, false)).id;
      b = (await createProject(db(), workspace, { key: 'core', name: 'Core' }, false)).id;
    });

    it('an end the database took but could not say so is told once, and not written twice', async () => {
      const q = queue();
      const told: string[] = [];
      q.onEnded = (id) => void told.push(id);
      const [run] = await fill(q, [a]);
      const job = await q.claim('afs-1', at(10));
      const [id, token] = [run?.id as string, job?.token as string];
      await q.start(id, token, at(11));
      // The commit went through; its answer did not.
      const inner = q as unknown as { locked: (w: unknown) => Promise<unknown> };
      const locked = inner.locked;
      inner.locked = async (work) => {
        await locked.call(q, work);
        throw new Error('Connection terminated unexpectedly');
      };
      await expect(q.finish(id, token, 'succeeded', undefined, at(12))).rejects.toThrow();
      inner.locked = locked;
      expect(told).toEqual([]);
      expect(await q.finish(id, token, 'succeeded', undefined, at(5_000))).toBe(true);
      expect(told).toEqual([id]);
      expect((await q.get(id))?.endedAt).toBe(at(12).toISOString());
      // Said once: another report under that lease is refused, as ever.
      expect(await q.finish(id, token, 'succeeded', undefined, at(6_000))).toBe(false);
      expect(told).toEqual([id]);
    });

    it('a stop over a kept secret names the secrets of the run, never a value (AFD-557)', async () => {
      const q = queue();
      const said =
        'The run stops before the approval: "Upgrade" reads what holds the text of a secret';
      const end = async (inputs: object, shown: object, error: string) => {
        const run = await q.enqueue(
          launchOf(a, inputs as never),
          shown as never,
          DANA,
          'Nightly',
          T0,
        );
        const token = (await q.claim('afs-1', at(10)))?.token as string;
        await q.start(run.id, token, at(11));
        await q.finish(run.id, token, 'failed', error, at(12));
        return (await q.get(run.id))?.error;
      };
      const [inputs, shown] = [
        { vendor: 'Fict-Token-9', vlan: 7 },
        { vendor: '***', vlan: 7 },
      ];
      expect(await end(inputs, shown, said)).toBe(
        `${said}. The secrets this run was given: the input vendor. A vaulted file or the inventory can hold others`,
      );
      expect(await end({}, {}, said)).toContain('look for the secret in vaulted files');
      expect(await end(inputs, shown, 'failed at Upgrade')).toBe('failed at Upgrade');
    });

    it('a server beside another one on its database gives no run out, to any worker', async () => {
      const q = queue();
      await fill(q, [a]);
      q.mayTake = () => false;
      expect(await q.claim('afs-1', at(10))).toBeUndefined();
      expect(await q.claim('dc-east-1', at(10), 'w-east')).toBeUndefined();
      q.mayTake = () => true;
      expect(await q.claim('afs-1', at(10))).toBeDefined();
    });

    it("a scenario check before the first run leaves it #1, and is not a flow's last run (AFS-343)", async () => {
      const q = queue();
      const check = await q.enqueueScenarios(
        {
          project: a,
          commit: 'a'.repeat(40),
          flow: { file: 'ping.flow.yaml', key: 'ping', name: 'Ping', version: 1 },
          image: 'registry.example.com/ee:1',
          by: { id: 'server', login: 'server' },
        },
        T0,
      );
      expect(check.number).toBe(-1);
      expect((await lastRuns(db(), a, 'flow', () => true)).size).toBe(0);
      const first = await q.enqueue(launchOf(a), {}, DANA, 'Nightly', at(1));
      expect(first.number).toBe(1);
      expect((await lastRuns(db(), a, 'flow', () => true)).get('ping.flow.yaml')?.id).toBe(
        first.id,
      );
      expect((await q.relaunch(first.id, DANA, undefined, at(2)))?.number).toBe(2);
    });

    it('a launch is queued with its number; its inputs are sealed, and shown without secrets', async () => {
      const q = queue();
      const run = await q.enqueue(
        launchOf(a, { devices: ['fw-edge-01'], api_password: 'hunter2-sealed' }),
        { devices: ['fw-edge-01'], api_password: '***' },
        DANA,
        'Nightly',
        T0,
      );
      expect(run).toMatchObject({
        number: 1,
        project: a,
        operation: { id: 'c-1', name: 'Nightly' },
        state: 'queued',
        attempts: 0,
        cancelRequested: false,
        requestedBy: DANA,
        inputs: { devices: ['fw-edge-01'], api_password: '***' },
        createdAt: T0.toISOString(),
      });
      expect((await q.enqueue(launchOf(a), {}, DANA, undefined, at(1))).number).toBe(2);
      expect((await q.enqueue(launchOf(b), {}, DANA, undefined, at(2))).number).toBe(1);
      const row = await db()
        .selectFrom('run')
        .selectAll()
        .where('id', '=', run.id)
        .executeTakeFirstOrThrow();
      expect(JSON.stringify(row)).not.toContain('hunter2');
      expect(await q.get(run.id)).toEqual(run);
      expect(await q.get('nothing')).toBeUndefined();
      // The worker gets the inputs in full.
      const job = await q.claim('w1', at(10));
      expect(job?.inputs).toEqual({ devices: ['fw-edge-01'], api_password: 'hunter2-sealed' });
    });

    it('gives out the oldest run that fits the limits, and nothing over them', async () => {
      const q = queue({ maxRuns: 2, perProject: 1 });
      const [a1, a2, b1] = await fill(q, [a, a, b]);
      const first = await q.claim('w1', at(10));
      expect(first?.run).toMatchObject({ id: a1?.id, state: 'running', worker: 'w1', attempts: 1 });
      // The project's next run waits for its turn; the other project's run does not wait for it.
      expect((await q.claim('w2', at(11)))?.run.id).toBe(b1?.id);
      // Two at once on the server: the third waits.
      expect(await q.claim('w3', at(12))).toBeUndefined();
      expect(
        await q.finish(a1?.id as string, first?.token as string, 'succeeded', undefined, at(13)),
      ).toBe(true);
      expect((await q.claim('w3', at(14)))?.run.id).toBe(a2?.id);
      expect(await q.get(a1?.id as string)).toMatchObject({
        state: 'succeeded',
        startedAt: at(13).toISOString(),
        endedAt: at(13).toISOString(),
      });
      expect((await q.get(a1?.id as string))?.worker).toBeUndefined();
    });

    it('AFS-498: a run of a schedule waits for the run of it before, whatever the project may run', async () => {
      const q = queue({ maxRuns: 4, perProject: 4 });
      const scheduled = (n: number, schedule = 's-1') =>
        q.enqueue({ ...launchOf(a), schedule }, {}, DANA, 'Nightly', at(n));
      const first = await scheduled(0);
      const second = await scheduled(1);
      const other = await scheduled(2, 's-2');
      const byHand = await q.enqueue(launchOf(a), {}, DANA, 'Nightly', at(3));
      const job = await q.claim('w1', at(10));
      expect(job?.run.id).toBe(first.id);
      // Another schedule's run and one launched by hand do not wait for it.
      expect((await q.claim('w2', at(11)))?.run.id).toBe(other.id);
      expect((await q.claim('w3', at(12)))?.run.id).toBe(byHand.id);
      expect(await q.claim('w4', at(13))).toBeUndefined();
      expect((await q.queueView(undefined, at(13))).map((r) => [r.run.id, r.reason])).toEqual([
        [second.id, `behind run #${first.number} of the same schedule, which has not ended`],
      ]);
      await q.finish(first.id, job?.token as string, 'failed', undefined, at(14));
      expect((await q.claim('w4', at(15)))?.run.id).toBe(second.id);
    });

    it('AFS-232: says why a run launched by a run of its project waits for the place it holds', async () => {
      const q = queue({ maxRuns: 4, perProject: 1 });
      const [parent] = await fill(q, [a]);
      await q.claim('w1', at(10));
      const [child, other] = await fill(q, [a, b]);
      expect(await q.heldByLauncher(child as never, parent?.id as string)).toBe(
        `It waits for a place: this project runs one run at once (AFS_MAX_RUNS_PER_PROJECT), and run #${parent?.number}, which launched it, holds it until it ends`,
      );
      // Another project's run, or with places to spare: nothing to say.
      expect(await q.heldByLauncher(other as never, parent?.id as string)).toBeUndefined();
      expect(
        await queue({ maxRuns: 4, perProject: 2 }).heldByLauncher(
          child as never,
          parent?.id as string,
        ),
      ).toBeUndefined();
    });

    it('a lease is kept by heartbeats with its token, and only while it lasts', async () => {
      const q = queue();
      const [run] = await fill(q, [a]);
      const job = (await q.claim('w1', T0)) as NonNullable<Awaited<ReturnType<RunQueue['claim']>>>;
      const id = run?.id as string;
      expect(job.leaseUntil).toBe(at(LEASE_MS).toISOString());
      expect(await q.heartbeat(id, 'not-the-token', at(1000))).toEqual({ ok: false });
      expect(await q.heartbeat(id, job.token, at(30_000))).toEqual({
        ok: true,
        cancel: false,
        leaseUntil: at(30_000 + LEASE_MS).toISOString(),
      });
      // Past the lease, the worker's word is not taken any more.
      const late = at(30_000 + LEASE_MS + 1);
      expect(await q.heartbeat(id, job.token, late)).toEqual({ ok: false });
      expect(await q.start(id, job.token, late)).toBe(false);
      expect(await q.finish(id, job.token, 'succeeded', undefined, late)).toBe(false);
      expect(await q.finish('nothing', job.token, 'failed')).toBe(false);
    });

    describe('a clock that jumps', () => {
      const HOUR = 3_600_000;
      /** A queue whose wall clock and steady clock go together until one of them jumps. */
      const clocks = (runTimeoutMinutes = 30) => {
        const q = new RunQueue(
          db(),
          database.kind,
          key,
          { maxRuns: 4, perProject: 4 },
          { runTimeoutMinutes },
        );
        let steady = 1_000;
        q.clock = () => steady;
        const pass = (ms: number, jump = 0) => {
          steady += ms;
          vi.setSystemTime(Date.now() + ms + jump);
        };
        return { q, pass };
      };
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'], now: T0 });
      });
      afterEach(() => {
        vi.useRealTimers();
      });
      /** A run that goes on a worker elsewhere, which the server heard of just now. */
      const elsewhere = async (q: RunQueue) => {
        const [run] = await fill(q, [a]);
        const job = await q.claim('w1');
        const token = job?.token as string;
        await q.start(run?.id as string, token);
        await db()
          .updateTable('run')
          .set({ worker_id: 'w-east', worker_name: 'dc-east-1', events_seq: 0 })
          .where('id', '=', run?.id as string)
          .execute();
        return { id: run?.id as string, token };
      };
      const stateNow = async (q: RunQueue, id: string) => (await q.get(id))?.state;

      it('ahead past the contact limit: a run whose worker is heard goes on (AFS-571)', async () => {
        const { q, pass } = clocks();
        const { id, token } = await elsewhere(q);
        await q.expire();
        pass(15_000, 2 * HOUR);
        expect(await q.expire()).toMatchObject({ lost: 0, outOfContact: 0 });
        pass(15_000);
        await q.heartbeat(id, token);
        for (let i = 0; i < 8; i++) {
          pass(15_000);
          expect(await q.expire()).toMatchObject({ lost: 0, outOfContact: 0 });
          await q.heartbeat(id, token);
        }
      });

      it('ahead: one whose worker is gone is still lost, at its limit by the time that passed (AFS-571)', async () => {
        const { q, pass } = clocks();
        const { id } = await elsewhere(q);
        await q.expire();
        pass(15_000, 2 * HOUR);
        await q.expire();
        pass(60_000);
        expect(await q.expire()).toMatchObject({ lost: 0, outOfContact: 1 });
        pass(43 * 60_000);
        expect(await q.expire()).toMatchObject({ lost: 0 });
        pass(60_000);
        expect(await q.expire()).toMatchObject({ lost: 1 });
        expect(await stateNow(q, id)).toBe('lost');
      });

      it('set back: a run of a server that was killed is lost a lease later, not an hour (AFS-571)', async () => {
        const { q, pass } = clocks();
        const [run] = await fill(q, [a]);
        const job = await q.claim('server');
        await q.start(run?.id as string, job?.token as string);
        pass(1_000, -HOUR);
        const next = clocks();
        await next.q.expire();
        next.pass(LEASE_MS - 1);
        expect(await next.q.expire()).toMatchObject({ lost: 0 });
        next.pass(1);
        expect(await next.q.expire()).toMatchObject({ lost: 1 });
        const lost = await q.get(run?.id as string);
        expect(Date.parse(lost?.lost?.lastContact as string)).toBeLessThanOrEqual(Date.now());
      });

      it('set back: a worker last heard in the future is not in contact (AFS-571)', () => {
        const now = new Date(T0);
        expect(seenNow(T0.getTime() + HOUR, now)).toBe(false);
        expect(seenNow(T0.getTime() - 10_000, now)).toBe(true);
        expect(seenNow(T0.getTime() - HOUR, now)).toBe(false);
      });
    });

    it('a worker that goes away: its run is given out again before it started, lost after', async () => {
      const q = queue({ maxRuns: 4, perProject: 4 });
      const [fresh, started] = await fill(q, [a, a]);
      const j1 = await q.claim('w1', T0);
      const j2 = await q.claim('w1', T0);
      expect(await q.start(started?.id as string, j2?.token as string, at(5))).toBe(true);
      expect(await q.expire(at(LEASE_MS - 1))).toEqual({
        requeued: 0,
        lost: 0,
        cancelled: 0,
        outOfContact: 0,
      });
      expect(await q.expire(at(LEASE_MS))).toEqual({
        requeued: 1,
        lost: 1,
        cancelled: 0,
        outOfContact: 0,
      });
      expect(await q.get(fresh?.id as string)).toMatchObject({ state: 'queued', attempts: 1 });
      expect((await q.get(fresh?.id as string))?.worker).toBeUndefined();
      const lost = await q.get(started?.id as string);
      expect(lost).toMatchObject({ state: 'lost', endedAt: at(LEASE_MS).toISOString() });
      expect(lost?.error).toMatch(/stopped answering while the run was going/);
      // The first worker comes back: it has nothing any more.
      expect(await q.heartbeat(fresh?.id as string, j1?.token as string, at(LEASE_MS + 1))).toEqual(
        { ok: false },
      );

      // Given out MAX_ATTEMPTS times and never started: lost, with the reason.
      let now = LEASE_MS + 10;
      for (let attempt = 2; attempt <= MAX_ATTEMPTS; attempt++) {
        expect((await q.claim('w2', at(now)))?.run.attempts).toBe(attempt);
        now += LEASE_MS;
        await q.expire(at(now));
      }
      expect(await q.get(fresh?.id as string)).toMatchObject({
        state: 'lost',
        attempts: MAX_ATTEMPTS,
      });
      expect((await q.get(fresh?.id as string))?.error).toMatch(/no worker started it/);
    });

    it('cancels at once what no worker has, and asks the worker for what it has', async () => {
      const q = queue({ maxRuns: 4, perProject: 4 });
      const [queued, going, notStarted] = await fill(q, [a, a, a]);
      expect(await q.cancel(queued?.id as string, 'dana', at(5))).toMatchObject({
        state: 'cancelled',
        cancelRequested: true,
        cancelledBy: 'dana',
        endedAt: at(5).toISOString(),
      });
      const job = await q.claim('w1', at(10));
      expect(job?.run.id).toBe(going?.id);
      await q.start(going?.id as string, job?.token as string, at(11));
      expect(await q.cancel(going?.id as string, 'omar', at(12))).toMatchObject({
        state: 'running',
        cancelRequested: true,
        cancelledBy: 'omar',
      });
      expect(await q.heartbeat(going?.id as string, job?.token as string, at(13))).toMatchObject({
        ok: true,
        cancel: true,
      });
      await q.finish(
        going?.id as string,
        job?.token as string,
        'cancelled',
        'Stopped by omar',
        at(14),
      );
      expect(await q.get(going?.id as string)).toMatchObject({
        state: 'cancelled',
        error: 'Stopped by omar',
      });
      // Asking again, or for a run that ended, changes nothing.
      expect((await q.cancel(going?.id as string, 'dana', at(15)))?.cancelledBy).toBe('omar');
      expect(await q.cancel('nothing', 'dana')).toBeUndefined();

      // Asked to stop before it started, and the worker went away: cancelled, not given out again.
      const other = await q.claim('w2', at(20));
      expect(other?.run.id).toBe(notStarted?.id);
      await q.cancel(notStarted?.id as string, 'dana', at(21));
      expect(await q.expire(at(20 + LEASE_MS))).toEqual({
        requeued: 0,
        lost: 0,
        cancelled: 1,
        outOfContact: 0,
      });
      expect((await q.get(notStarted?.id as string))?.state).toBe('cancelled');
    });

    it('tells the worker at once; a run whose steps ended before the stop is recorded as it ended (AFS-185)', async () => {
      const q = queue({ maxRuns: 4, perProject: 4 });
      const told: string[] = [];
      q.onStopAsked = (id) => told.push(id);
      const [going] = await fill(q, [a]);
      const job = await q.claim('w1', at(10));
      await q.start(going?.id as string, job?.token as string, at(11));
      await q.cancel(going?.id as string, 'omar', at(12));
      expect(told).toEqual([going?.id]);
      // Its steps ended (every host at the flow's end) before the worker could stop it: it went
      // well, and says so (AFS-131 called it stopped).
      await q.finish(going?.id as string, job?.token as string, 'succeeded', undefined, at(13));
      const ended = await q.get(going?.id as string);
      expect(ended?.state).toBe('succeeded');
      expect(ended?.error).toBeUndefined();
    });

    it('a run waiting for a decision holds no place, and goes on when resumed', async () => {
      const q = queue({ maxRuns: 4, perProject: 1 });
      const [gate, next] = await fill(q, [a, a]);
      const job = await q.claim('w1', at(10));
      await q.start(gate?.id as string, job?.token as string, at(11));
      expect(await q.wait(gate?.id as string, job?.token as string, at(12))).toBe(true);
      expect(await q.get(gate?.id as string)).toMatchObject({
        state: 'waiting',
        startedAt: at(11).toISOString(),
      });
      // The project's place is free while it waits, and its lease is gone.
      const other = await q.claim('w2', at(13));
      expect(other?.run.id).toBe(next?.id);
      expect(await q.heartbeat(gate?.id as string, job?.token as string, at(14))).toEqual({
        ok: false,
      });
      expect(await q.expire(at(10 * LEASE_MS))).toEqual({
        requeued: 1,
        lost: 0,
        cancelled: 0,
        outOfContact: 0,
      });
      expect((await q.get(gate?.id as string))?.state).toBe('waiting');

      expect(await q.resume(gate?.id as string, at(20))).toBe(true);
      expect(await q.resume(gate?.id as string, at(21))).toBe(false);
      const again = await q.claim('w3', at(22));
      expect(again?.run).toMatchObject({
        id: gate?.id,
        // The part after the decision counts its own (AFS-571).
        attempts: 1,
        startedAt: at(11).toISOString(),
      });
      // Waiting runs can be cancelled at once.
      await q.wait(gate?.id as string, again?.token as string, at(23));
      expect((await q.cancel(gate?.id as string, 'dana', at(24)))?.state).toBe('cancelled');
    });

    it('AFS-571: each part of a run is given to a worker up to three times, whatever ran before', async () => {
      const q = queue();
      const run = await q.enqueue(launchOf(a), {}, DANA, 'Nightly', T0);
      for (let part = 0; part < 2; part++) {
        const job = await q.claim('w1', at(part * 100 + 10));
        await q.start(run.id, job?.token as string, at(part * 100 + 11));
        await q.wait(run.id, job?.token as string, at(part * 100 + 12));
        await q.resume(run.id, at(part * 100 + 13));
      }
      let now = 1_000;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        expect((await q.get(run.id))?.state).toBe('queued');
        await db()
          .updateTable('run')
          // A remote worker's: a part of it that never started is given again.
          .set({ worker_id: 'dc-east-1' })
          .where('id', '=', (await q.claim('w2', at(now)))?.run.id as string)
          .execute();
        now += LEASE_MS;
        await q.expire(at(now));
      }
      expect(await q.get(run.id)).toMatchObject({
        state: 'lost',
        error:
          'Given to a worker 3 times, and no worker started its next part: what the parts before it did stands',
      });
    });

    it('many workers asking at once get no more than the limits allow', async () => {
      const q = queue({ maxRuns: 3, perProject: 2 });
      await fill(q, [a, a, a, a, b, b, b, b]);
      const jobs = (
        await Promise.all(Array.from({ length: 10 }, (_, i) => q.claim(`w${i}`, at(100))))
      ).filter((j) => j !== undefined);
      expect(jobs).toHaveLength(3);
      expect(new Set(jobs.map((j) => j.run.id)).size).toBe(3);
      const byProject = new Map<string, number>();
      for (const j of jobs) byProject.set(j.run.project, (byProject.get(j.run.project) ?? 0) + 1);
      for (const n of byProject.values()) expect(n).toBeLessThanOrEqual(2);
      // Numbers are given out once each, also when launches come at once.
      const launched = await Promise.all(
        Array.from({ length: 6 }, () => q.enqueue(launchOf(b), {}, DANA)),
      );
      expect(new Set(launched.map((r) => r.number)).size).toBe(6);
    });

    it('lists the newest first, by project and state, a page at a time', async () => {
      const q = queue();
      const runs = await fill(q, [a, b, a, b, a]);
      await q.cancel(runs[0]?.id as string, 'dana', at(50));
      expect((await q.list()).map((r) => r.id)).toEqual(runs.map((r) => r.id).reverse());
      expect((await q.list({ project: a })).map((r) => r.number)).toEqual([3, 2, 1]);
      expect((await q.list({ state: 'cancelled' })).map((r) => r.id)).toEqual([runs[0]?.id]);
      const page = await q.list({ limit: 2 });
      expect(page).toHaveLength(2);
      const next = await q.list({ limit: 2, before: page.at(-1)?.createdAt });
      expect(next.map((r) => r.id)).toEqual([runs[2]?.id, runs[1]?.id]);
      expect(await q.activeCount(a)).toBe(2);
    });

    it('filters by operation and by who asked', async () => {
      const q = queue();
      const omar = { id: 'u-omar', login: 'omar' };
      const one = await q.enqueue(launchOf(a), {}, DANA, 'Nightly', at(0));
      const two = await q.enqueue({ ...launchOf(a), operation: 'c-2' }, {}, omar, 'Other', at(1));
      const three = await q.enqueue({ ...launchOf(b), operation: 'c-2' }, {}, DANA, 'Other', at(2));
      const idsOf = async (filter: Parameters<RunQueue['list']>[0]) =>
        (await q.list(filter)).map((r) => r.id);
      expect(await idsOf({ operation: 'c-2' })).toEqual([three.id, two.id]);
      expect(await idsOf({ operation: 'c-2', project: a })).toEqual([two.id]);
      expect(await idsOf({ by: 'dana' })).toEqual([three.id, one.id]);
      expect(await idsOf({ by: 'omar', operation: 'c-1' })).toEqual([]);
      // AFS-147: words: the configuration's name, a login, a number; % is not a wildcard.
      expect(await idsOf({ q: 'nIGHT' })).toEqual([one.id]);
      expect(await idsOf({ q: 'oma' })).toEqual([two.id]);
      expect(await idsOf({ q: `#${three.number}`, project: b })).toEqual([three.id]);
      expect(await idsOf({ q: '%' })).toEqual([]);
      // AFS-575: letters outside ASCII, in any case.
      const north = await q.enqueue(launchOf(a), {}, DANA, 'VLAN Østfold', at(3));
      for (const words of ['Østfold', 'østfold', 'VLAN ØST'])
        expect(await idsOf({ q: words })).toEqual([north.id]);
      expect(await idsOf({ q: 'ostfold' })).toEqual([]);
      // AFS-170: a path is matched as typed: "../" names no run here.
      expect(await idsOf({ q: '../' })).toEqual([]);
      expect(await idsOf({ q: '..' })).toEqual([]);
      // The filters narrow what someone may see, never widen it.
      expect(await idsOf({ by: 'dana', visible: { workspaces: [], flows: [] } })).toEqual([]);
      expect(
        await idsOf({
          operation: 'c-2',
          visible: { workspaces: [], flows: [[a, 'ping.flow.yaml']] },
        }),
      ).toEqual([two.id]);
    });

    it('pages do not skip or repeat runs made in the same millisecond', async () => {
      const q = queue({ maxRuns: 4, perProject: 4 });
      // Seven runs at one time, in two projects, and one older.
      const old = await q.enqueue(launchOf(a), {}, DANA, 'Nightly', at(0));
      const same = [];
      for (const project of [a, b, a, b, a, b, a])
        same.push(await q.enqueue(launchOf(project), {}, DANA, 'Nightly', at(5)));
      const all = (await q.list()).map((r) => r.id);
      expect(all).toHaveLength(8);
      expect(all.at(-1)).toBe(old.id);
      // A project's runs of one moment keep the order of their numbers.
      expect((await q.list({ project: a })).map((r) => r.number)).toEqual([5, 4, 3, 2, 1]);
      const paged: string[] = [];
      let before: string | undefined;
      for (let i = 0; i < 6; i++) {
        const page = await q.list({ limit: 3, ...(before ? { before } : {}) });
        paged.push(...page.map((r) => r.id));
        const last = page.at(-1);
        if (page.length < 3 || !last) break;
        before = runCursor(last);
      }
      expect(paged).toEqual(all);
      // A time alone still works as it did: the runs made before it.
      expect((await q.list({ before: same[0]?.createdAt })).map((r) => r.id)).toEqual([old.id]);
      expect(readBefore('2026-11-13T09:00:00.000Z')).toEqual({
        createdAt: '2026-11-13T09:00:00.000Z',
      });
      expect(readBefore('2026-11-13T09:00:00.000Z,7,abc')).toEqual({
        createdAt: '2026-11-13T09:00:00.000Z',
        run: { number: 7, id: 'abc' },
      });
      expect(readBefore('2026-11-13T09:00:00.000Z,x,abc')).toBeUndefined();
      expect(readBefore('2026-11-13T09:00:00.000Z,7')).toBeUndefined();
    });

    it('says the newest run of each configuration and flow, of the flows asked for', async () => {
      const q = queue();
      const other = { ...launchOf(a), flow: { ...launchOf(a).flow, file: 'other.flow.yaml' } };
      await q.enqueue(launchOf(a), {}, DANA, 'Nightly', at(0));
      const ping = await q.enqueue(launchOf(a), {}, DANA, 'Nightly', at(1));
      const moved = await q.enqueue(other, {}, DANA, 'Nightly', at(2));
      const two = await q.enqueue({ ...other, operation: 'c-2' }, {}, DANA, 'Other', at(3));
      await q.enqueue(launchOf(b), {}, DANA, 'Nightly', at(4));
      const everything = () => true;
      const configs = await lastRuns(db(), a, 'config', everything);
      expect([...configs.keys()].sort()).toEqual(['c-1', 'c-2']);
      expect(configs.get('c-1')).toEqual({
        id: moved.id,
        number: 3,
        state: 'queued',
        createdAt: moved.createdAt,
      });
      expect(configs.get('c-2')?.id).toBe(two.id);
      // Who may not see the other flow is told the newest run of the one they may.
      const pingOnly = (file: string) => file === 'ping.flow.yaml';
      expect([...(await lastRuns(db(), a, 'config', pingOnly))]).toEqual([
        ['c-1', expect.objectContaining({ id: ping.id })],
      ]);
      expect([...(await lastRuns(db(), a, 'config', everything, 'c-2')).keys()]).toEqual(['c-2']);
      const flows = await lastRuns(db(), a, 'flow', everything);
      expect(flows.get('ping.flow.yaml')?.id).toBe(ping.id);
      expect(flows.get('other.flow.yaml')?.id).toBe(two.id);
      expect([...(await lastRuns(db(), a, 'flow', pingOnly)).keys()]).toEqual(['ping.flow.yaml']);
      expect((await lastRuns(db(), a, 'flow', () => false)).size).toBe(0);
    });

    it('a project with a run going is not deleted; its ended runs go with it', async () => {
      const q = queue();
      const [run] = await fill(q, [a]);
      await expect(deleteProject(db(), a)).rejects.toMatchObject({
        code: 'not_empty',
        message: expect.stringMatching(/Run 1 of the project is still going/),
      });
      await q.cancel(run?.id as string, 'dana');
      await deleteProject(db(), a);
      expect(await q.list({ project: a })).toEqual([]);
    });
  });
}

describe('launching over HTTP', () => {
  const root = mkdtempSync(join(tmpdir(), 'afs-queue-'));
  let database: Database;
  let app: FastifyInstance;
  let source: TestRepo;
  let configId: string;
  let admin: string;
  let member: string;
  let readOnly: string;
  let lines: string[];

  beforeAll(async () => {
    lines = [];
    database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    await migrate(database.db as never);
    const db = database.db;
    await emptyPeople(db);
    source = testRepo({
      'ping.flow.yaml': readFileSync(
        join(__dirname, '../fixtures/hello.flow.yaml'),
        'utf8',
      ).replace('    devices:', '    api_password:\n      type: string\n    devices:'),
    });
    const log = createLogger({ level: 'info', format: 'json', write: (l) => lines.push(l) });
    const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
    const sync = new ProjectSync(db, git, log);
    app = buildApp({
      log,
      database,
      instance: 'test',
      masterKey: key,
      runs: new RunQueue(db, 'sqlite', key),
      projects: { git, sync, allowLocal: true },
    });
    const workspace = (await createWorkspace(db, { key: 'net', name: 'Network' })).id;
    const made = await createProject(
      db,
      workspace,
      { key: 'edge', name: 'Edge', gitUrl: source.dir, pollSeconds: 0 },
      true,
    );
    const project = (await sync.sync(made.id)) as Project;
    configId = (
      await new LaunchConfigs(db, git).create(project.id, {
        name: 'Ping the edge',
        flowFile: 'ping.flow.yaml',
        inputs: { devices: ['fw-edge-01'] },
      })
    ).id;
    const signIn = async (login: string, isAdmin: boolean) => {
      const user = await createUser(db, { login, name: login, password: PASSWORD, admin: isAdmin });
      const reply = await app.inject({
        method: 'POST',
        url: '/api/v2/session',
        payload: { login, password: PASSWORD },
      });
      return {
        id: user.id,
        cookie: /afs_session=[^;]*/.exec([reply.headers['set-cookie']].flat().join(';'))?.[0] ?? '',
      };
    };
    const dana = await signIn('dana', true);
    admin = dana.cookie;
    member = (await signIn('omar', false)).cookie;
    await grant(db, 'net', 'omar');
    readOnly = (await createToken(db, dana.id, { name: 'ro', readOnly: true })).token;
  });
  afterAll(async () => {
    await app.close();
    await database.close();
    source.remove();
    rmSync(root, { recursive: true, force: true });
  });
  const call = (
    method: 'GET' | 'POST',
    url: string,
    options: { cookie?: string; auth?: string; body?: unknown } = {},
  ) =>
    app.inject({
      method,
      url,
      headers: {
        ...(options.cookie ? { cookie: options.cookie } : {}),
        ...(options.auth ? { authorization: options.auth } : {}),
        ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(options.body !== undefined ? { payload: JSON.stringify(options.body) } : {}),
    });

  it('administrators launch; the run is queued, its secret inputs are kept and not shown', async () => {
    const url = `/api/v2/operations/${configId}/launch`;
    const body = { inputs: { api_password: 'S3CR3T-at-launch' } };
    expect((await call('POST', url, { body })).statusCode).toBe(401);
    expect((await call('POST', url, { cookie: member, body })).statusCode).toBe(403);
    expect((await call('POST', url, { auth: `Bearer ${readOnly}`, body })).statusCode).toBe(403);
    const notReady = await call('POST', url, { cookie: admin, body: { inputs: { devices: ' ' } } });
    expect(notReady.statusCode).toBe(422);
    expect(notReady.json().problems[0]).toMatchObject({ field: 'devices' });

    const made = await call('POST', url, { cookie: admin, body });
    expect(made.statusCode).toBe(201);
    const run = made.json();
    expect(run).toMatchObject({
      number: 1,
      state: 'queued',
      operation: { id: configId, name: 'Ping the edge' },
      flow: { file: 'ping.flow.yaml', key: 'hello' },
      mode: 'check',
      targets: ['fw-edge-01'],
      requestedBy: { login: 'dana' },
      inputs: { devices: ['fw-edge-01'], api_password: '***' },
    });
    expect(made.body).not.toContain('S3CR3T');
    expect(lines.join('\n')).not.toContain('S3CR3T');
    expect(lines.join('\n')).toContain('Run queued');
    const row = await database.db.selectFrom('run').selectAll().executeTakeFirstOrThrow();
    expect(JSON.stringify(row)).not.toContain('S3CR3T');

    // Everyone signed in sees runs.
    const list = await call('GET', '/api/v2/runs?state=queued', { cookie: member });
    expect(list.json().map((r: { id: string }) => r.id)).toEqual([run.id]);
    const one = (
      await call('GET', `/api/v2/runs/${run.id}`, { auth: `Bearer ${readOnly}` })
    ).json();
    expect(one).toMatchObject({ id: run.id });
    // AFS-358 (R1E3-2): a queued run says it waits, and why, in the queue's words.
    expect(one.waits?.reason).toEqual(expect.any(String));
    expect(one.waits?.since).toEqual(expect.any(String));
    // AFS-356 (R1E1-7): runs made since a time (Home's "Today" links count from one).
    const since = (at: string) =>
      call('GET', `/api/v2/runs?since=${encodeURIComponent(at)}`, { cookie: member });
    expect((await since(new Date(Date.now() - 60_000).toISOString())).json()).toHaveLength(1);
    expect((await since(new Date(Date.now() + 60_000).toISOString())).json()).toEqual([]);
    expect((await since('yesterday')).statusCode).toBe(400);
    // AFS-566: `before` is held to a time as well, whatever its offset.
    const older = (at: string) =>
      call('GET', `/api/v2/runs?before=${encodeURIComponent(at)}`, { cookie: member });
    const offset = (ms: number) =>
      new Date(Date.now() + ms + 2 * 3_600_000).toISOString().replace('Z', '+02:00');
    expect((await older(offset(60_000))).json()).toHaveLength(1);
    expect((await older(offset(-60_000))).json()).toEqual([]);
    for (const no of ['garbage', 'garbage,1,x', '2026-13-40T00:00:00Z'])
      expect((await older(no)).statusCode).toBe(400);
    expect((await call('GET', '/api/v2/runs/nothing', { cookie: member })).statusCode).toBe(404);
    expect((await call('GET', '/api/v2/runs?state=sleeping', { cookie: member })).statusCode).toBe(
      400,
    );
    expect((await call('GET', '/api/v2/runs')).statusCode).toBe(401);

    // Administrators cancel.
    expect(
      (await call('POST', `/api/v2/runs/${run.id}/cancel`, { cookie: member })).statusCode,
    ).toBe(403);
    const cancelled = await call('POST', `/api/v2/runs/${run.id}/cancel`, { cookie: admin });
    expect(cancelled.statusCode).toBe(202);
    expect(cancelled.json()).toMatchObject({ state: 'cancelled', cancelledBy: 'dana' });
    // AFS-251: a run that has ended is not stopped again: refused, not "accepted".
    const again = await call('POST', `/api/v2/runs/${run.id}/cancel`, { cookie: admin });
    expect(again.statusCode).toBe(409);
    expect(again.json().message).toContain('has already ended');
    expect((await call('POST', '/api/v2/runs/nothing/cancel', { cookie: admin })).statusCode).toBe(
      404,
    );
    expect((await call('POST', url, { cookie: admin, body })).json().number).toBe(2);
  });
});

// AFS-185: a run the server called failed never shows as Ansible's success on the canvas.
describe('failedView', () => {
  const done = { id: 'r', mode: 'real', state: 'done', rc: 0, summary: { hosts: [] } };
  it('a failed run whose view reads as success says failed, with the reason', () => {
    expect(failedView(done, 'failed', 'No host ran')).toMatchObject({
      state: 'error',
      error: 'No host ran',
    });
    expect((failedView(done, 'failed', null) as { rc?: number }).rc).toBeUndefined();
  });
  it('leaves every other view as it is', () => {
    expect(failedView(done, 'succeeded', null)).toBe(done);
    const failing = { ...done, rc: 2 };
    expect(failedView(failing, 'failed', 'x')).toBe(failing);
  });
});
