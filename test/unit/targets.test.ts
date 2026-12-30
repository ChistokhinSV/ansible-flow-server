// Where runs go (AFS-330, ADR-0041 §2): an operation's targets, their conditions and
// waits on a fake clock, the last resort, claims by the reached targets, the queue wait, images
// built on the server only, the 422 at launch, and the queue view and worker targets over HTTP.
// On both databases (PostgreSQL when AFS_TEST_POSTGRES_URL is set). Fictional data only.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { listAudit } from '../../src/server/audit/store';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import type { Config } from '../../src/server/config';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { setSetting } from '../../src/server/db/settings';
import type { PreparedLaunch } from '../../src/server/launch/prepare';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace, type Project } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { type QueueLimits, RunQueue } from '../../src/server/runs/queue';
import {
  DEFAULT_SETTINGS,
  minutesOf,
  resolveTargets,
  type TargetSpec,
} from '../../src/server/runs/targets';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { WorkerRegistry } from '../../src/server/workers/registry';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { grant } from './helpers/grant';
import { type TestRepo, testRepo } from './helpers/repo';

const VERSION = '1.4.0';
const PASSWORD = 'correct horse battery staple';
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const T0 = new Date('2026-12-05T09:00:00.000Z');
const min = (m: number) => new Date(T0.getTime() + m * 60_000);
const DANA = { id: 'u-dana', login: 'dana' };
const WORKERS = [{ id: 'server', name: 'server' }];

it('says a time limit in words', () => {
  expect([60_000, 90 * 60_000].map(minutesOf)).toEqual(['1 minute', '90 minutes']);
});

describe('resolving targets', () => {
  it('a configuration with none: the default tags, then the last resort', () => {
    expect(resolveTargets(null, false, DEFAULT_SETTINGS, WORKERS)).toEqual([
      { tags: ['server'] },
      {
        worker: 'server',
        name: 'server',
        when: ['offline'],
        waitMinutes: 5,
        lastResort: true,
      },
    ]);
  });

  it('fallbacks default to offline for 5 minutes; the last resort is not added twice or when off', () => {
    const specs: TargetSpec[] = [{ worker: 'w-1' }, { tags: ['site-a'] }, { worker: 'server' }];
    const workers = [...WORKERS, { id: 'w-1', name: 'dc-east-1' }];
    const targets = resolveTargets(specs, false, DEFAULT_SETTINGS, workers);
    expect(targets).toEqual([
      { worker: 'w-1', name: 'dc-east-1' },
      { tags: ['site-a'], when: ['offline'], waitMinutes: 5 },
      { worker: 'server', name: 'server', when: ['offline'], waitMinutes: 5 },
    ]);
    expect(resolveTargets(specs.slice(0, 2), true, DEFAULT_SETTINGS, workers)).toHaveLength(2);
    // A last resort of tags, from the settings, with its own condition and wait.
    expect(
      resolveTargets(
        [{ worker: 'w-1' }],
        false,
        {
          ...DEFAULT_SETTINGS,
          lastResort: 'tags:dc-west',
          lastResortWhen: ['busy'],
          lastResortWaitMinutes: 0,
        },
        workers,
      ).at(-1),
    ).toEqual({ tags: ['dc-west'], when: ['busy'], waitMinutes: 0, lastResort: true });
  });
});

const postgres = process.env.AFS_TEST_POSTGRES_URL;
const databases: [string, Config['database'] | undefined][] = [
  ['SQLite', { kind: 'sqlite', file: ':memory:' }],
  ['PostgreSQL', postgres ? { kind: 'postgres', url: postgres } : undefined],
];

for (const [name, config] of databases) {
  describe.skipIf(!config)(`targets and the queue on ${name}`, () => {
    let database: Database;
    let workspace: string;
    let a: string;
    let b: string;
    const db = () => database.db;
    const limits: QueueLimits = { maxRuns: 2, perProject: 5 };
    /** `watched`: a server looked all the time, whatever time a test leaves out. */
    const queue = (wait = 60, watched = true) => {
      const settings = { version: VERSION, queueWaitMinutes: wait };
      const q = new RunQueue(db(), database.kind, key, limits, settings);
      const advance = q.advance.bind(q);
      if (watched)
        q.advance = async (now = new Date()) => {
          await setSetting(db(), 'queue.looked', new Date(now.getTime() - 15_000).toISOString());
          return advance(now);
        };
      return q;
    };

    const addWorker = async (
      id: string,
      tags: string[],
      o: {
        slots?: number;
        seen?: Date;
        state?: string;
        version?: string;
        workspaces?: string[];
      } = {},
    ) => {
      const at = T0.toISOString();
      await db()
        .insertInto('worker')
        .values({
          id,
          name: id,
          built_in: 0,
          tags_json: JSON.stringify(tags),
          workspaces_json: o.workspaces ? JSON.stringify(o.workspaces) : null,
          slots: o.slots ?? 2,
          state: o.state ?? 'active',
          token_hash: null,
          prev_token_hash: null,
          prev_until: null,
          rotated_at: null,
          rotate_due: 0,
          version: o.version ?? VERSION,
          engine: null,
          os: null,
          address: null,
          registered_at: at,
          last_seen_at: (o.seen ?? new Date(0)).toISOString(),
          free_slots: null,
          disk_free_mb: null,
          images_json: null,
          health_json: null,
          offline_told_at: null,
          created_by: null,
          created_at: at,
          updated_at: at,
        })
        .execute();
    };
    /** A heartbeat of a worker at that moment: online for 45 seconds from then. */
    const seen = (id: string, at: Date) =>
      db()
        .updateTable('worker')
        .set({ last_seen_at: at.toISOString() })
        .where('id', '=', id)
        .execute();
    const addConfig = async (
      id: string,
      targets: TargetSpec[] | null,
      lastResort: 'none' | null = null,
      project = a,
    ) => {
      const at = T0.toISOString();
      await db()
        .insertInto('launch_config')
        .values({
          id,
          project_id: project,
          name: id,
          description: null,
          flow_file: 'ping.flow.yaml',
          git_ref: null,
          commit_id: null,
          inventory: null,
          ee_image: null,
          environment_id: null,
          mode: 'check',
          run_limit: null,
          inputs_json: '{}',
          notify_json: null,
          targets_json: targets ? JSON.stringify(targets) : null,
          last_resort: lastResort,
          created_at: at,
          updated_at: at,
        })
        .execute();
    };
    const launchOf = (configId: string, project = a, image?: string): PreparedLaunch => ({
      operation: configId,
      project,
      commit: 'a'.repeat(40),
      flow: { file: 'ping.flow.yaml', key: 'ping', name: 'Ping', version: 1 },
      mode: 'check',
      inputs: {},
      targets: ['fw-01'],
      credentials: [],
      ...(image ? { eeImage: image } : {}),
    });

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
      await db().deleteFrom('run').execute();
      await db().deleteFrom('launch_config').execute();
      await db().deleteFrom('worker').execute();
      await db().deleteFrom('environment_build').execute();
      await db().deleteFrom('environment').execute();
      limits.maxRuns = 2;
      limits.perProject = 5;
      workspace = (await createWorkspace(db(), { key: 'net', name: 'Network' })).id;
      a = (await createProject(db(), workspace, { key: 'edge', name: 'Edge' }, false)).id;
      b = (await createProject(db(), workspace, { key: 'core', name: 'Core' }, false)).id;
    });

    it('a configuration with no targets runs on the built-in worker, as before', async () => {
      const q = queue();
      const run = await q.enqueue(launchOf('none'), {}, DANA, undefined, T0);
      expect(run.workerTargets?.map((t) => t.tags ?? t.worker)).toEqual([['server'], 'server']);
      expect(run.targetReached).toBe(0);
      const job = await q.claim('server:test', T0);
      expect(job?.run).toMatchObject({ id: run.id, ranOn: { id: 'server', name: 'server' } });
      // A run from before targets is the built-in worker's.
      const old = await q.enqueue(launchOf('none'), {}, DANA, undefined, min(1));
      await db()
        .updateTable('run')
        .set({ worker_targets_json: null })
        .where('id', '=', old.id)
        .execute();
      expect((await q.claim('server:test', min(1)))?.run.id).toBe(old.id);
    });

    it('runs queued while the clock was a day ahead do not wait behind later ones (AFS-571)', async () => {
      const q = queue();
      const day = 24 * 60;
      const before = await q.enqueue(launchOf('none'), {}, DANA, undefined, T0);
      const ahead = await q.enqueue(launchOf('none'), {}, DANA, undefined, min(day));
      const ahead2 = await q.enqueue(launchOf('none'), {}, DANA, undefined, min(day + 1));
      // The clock is right again.
      await q.advance(min(3));
      const after = await q.enqueue(launchOf('none'), {}, DANA, undefined, min(4));
      const waits = await q.queueView(undefined, min(5));
      expect(waits.map((w) => w.run.id)).toEqual([before, ahead, ahead2, after].map((r) => r.id));
      expect(waits.map((w) => w.waitingSince)).toEqual(
        [T0, min(2), min(3), min(4)].map((t) => t.toISOString()),
      );
    });

    /** Looks once a minute, as the ticker does (more often), and what came of them. */
    const looks = async (q: RunQueue, from: number, to: number) => {
      const sum = { moved: 0, failed: 0 };
      for (let m = from; m <= to; m++) {
        const n = await q.advance(min(m));
        sum.moved += n.moved;
        sum.failed += n.failed;
      }
      return sum;
    };

    it('moves to the next target once its condition held for its wait, and records the move', async () => {
      await addWorker('dc-east-1', ['site-a']);
      await addConfig('main', [{ worker: 'dc-east-1' }]);
      const q = queue();
      const run = await q.enqueue(launchOf('main'), {}, DANA, undefined, T0);
      // The built-in worker is the last resort: not reached yet, so it does not take the run.
      expect(await q.claim('server:test', T0)).toBeUndefined();
      expect((await q.queueView(undefined, T0))[0]?.reason).toBe(
        'dc-east-1 is offline; moves to server if dc-east-1 is offline for 5 minutes',
      );
      await q.advance(T0);
      expect((await q.queueView(undefined, min(2)))[0]?.reason).toBe(
        'dc-east-1 is offline; moves to server in 3 minutes if it stays offline',
      );
      expect(await q.advance(min(4))).toEqual({ moved: 0, failed: 0 });
      expect(await q.advance(min(5))).toEqual({ moved: 1, failed: 0 });
      const moved = await q.get(run.id);
      expect(moved).toMatchObject({
        targetReached: 1,
        moves: [{ from: 0, to: 1, condition: 'offline', minutes: 5, at: min(5).toISOString() }],
      });
      const audit = (await listAudit(db(), { action: 'run.fallback' })).entries[0];
      expect(audit).toMatchObject({
        object: { type: 'run', id: run.id },
        detail: { from: 'dc-east-1', to: 'server', condition: 'offline', minutes: 5 },
      });
      expect((await q.claim('server:test', min(5)))?.run.id).toBe(run.id);
    });

    it('AFS-473: a worker that can run nothing counts as offline: it is not given the run, which moves on', async () => {
      await addWorker('dc-east-1', ['site-a'], { seen: T0 });
      await addWorker('dc-west-1', ['site-b'], { seen: T0 });
      await db()
        .updateTable('worker')
        .set({
          health_json: JSON.stringify({ notReady: 'its container engine does not answer' }),
        })
        .where('id', '=', 'dc-east-1')
        .execute();
      await addConfig('edge', [
        { worker: 'dc-east-1' },
        { worker: 'dc-west-1', when: ['offline'], waitMinutes: 2 },
      ]);
      const q = queue();
      const run = await q.enqueue(launchOf('edge'), {}, DANA, undefined, T0);
      expect(await q.claim('afs-worker', T0, 'dc-east-1')).toBeUndefined();
      const why = (await q.queueView(undefined, T0)).find((r) => r.run.id === run.id);
      expect(why?.reason).toContain(
        'dc-east-1 can run nothing now (its container engine does not answer)',
      );
      for (const m of [0.5, 1, 2.6]) {
        await seen('dc-east-1', min(m));
        await seen('dc-west-1', min(m));
        await q.advance(min(m));
      }
      expect((await q.claim('afs-worker', min(2.6), 'dc-west-1'))?.run.id).toBe(run.id);
    });

    it('a break in the condition starts its wait again', async () => {
      await addWorker('dc-east-1', ['site-a']);
      await addConfig('main', [{ worker: 'dc-east-1' }]);
      const q = queue();
      const run = await q.enqueue(launchOf('main'), {}, DANA, undefined, T0);
      await q.advance(T0);
      await seen('dc-east-1', min(3));
      await q.advance(min(3));
      // Offline again from 4 minutes: 5 more minutes before it moves.
      await q.advance(min(4));
      await q.advance(min(8));
      expect((await q.get(run.id))?.targetReached).toBe(0);
      await q.advance(min(9));
      expect((await q.get(run.id))?.targetReached).toBe(1);
    });

    it('a busy target makes the run wait by default; a fallback that says busy moves it', async () => {
      await addWorker('dc-east-1', ['site-a'], { slots: 1, seen: T0 });
      await addConfig('waits', [{ worker: 'dc-east-1' }]);
      await addConfig('moves', [
        { worker: 'dc-east-1' },
        { tags: ['server'], when: ['busy'], waitMinutes: 2 },
      ]);
      const q = queue();
      await q.enqueue(launchOf('waits', b), {}, DANA, undefined, T0);
      // dc-east-1 takes the first run and is busy from then.
      expect(await q.claim('afs-worker', T0, 'dc-east-1')).toBeDefined();
      const waits = await q.enqueue(launchOf('waits'), {}, DANA, undefined, min(0.1));
      const moves = await q.enqueue(launchOf('moves'), {}, DANA, undefined, min(0.2));
      for (const m of [0.5, 1, 2.5, 3]) {
        await seen('dc-east-1', min(m));
        await q.advance(min(m));
      }
      expect((await q.get(waits.id))?.targetReached).toBe(0);
      expect(await q.get(moves.id)).toMatchObject({
        targetReached: 1,
        moves: [{ condition: 'busy', minutes: 2 }],
      });
      const why = (await q.queueView(undefined, min(3))).find((r) => r.run.id === waits.id);
      expect(why?.reason).toBe(
        'waiting for a slot: dc-east-1 runs 1 of 1; moves to server if dc-east-1 is offline for 5 minutes',
      );
    });

    it('reached targets stay open: the main worker back first takes the run', async () => {
      await addWorker('dc-east-1', ['site-a']);
      await addWorker('pool-1', ['site-b']);
      await addConfig(
        'pool',
        [{ worker: 'dc-east-1' }, { tags: ['site-b'], when: ['offline'], waitMinutes: 1 }],
        'none',
      );
      const q = queue();
      const run = await q.enqueue(launchOf('pool'), {}, DANA, undefined, T0);
      await q.advance(T0);
      await q.advance(min(1));
      expect((await q.get(run.id))?.targetReached).toBe(1);
      // One move at a time, and never past the last target: no last resort here.
      await q.advance(min(10));
      expect((await q.get(run.id))?.moves).toHaveLength(1);
      expect((await q.queueView(undefined, min(10)))[0]?.reason).toBe(
        'moved to `site-b` after 1 minute: dc-east-1 was offline; no worker tagged `site-b` is online; no target after it, no last resort',
      );
      await seen('dc-east-1', min(11));
      expect((await q.claim('afs-worker', min(11), 'dc-east-1'))?.run).toMatchObject({
        id: run.id,
        ranOn: { id: 'dc-east-1', name: 'dc-east-1' },
      });
    });

    it('a worker takes only what it may: its workspaces, its version, not draining', async () => {
      await addWorker('other-ws', ['site-a'], { seen: T0, workspaces: ['elsewhere'] });
      await addWorker('old', ['site-a'], { seen: T0, version: '1.3.1' });
      await addWorker('leaving', ['site-a'], { seen: T0, state: 'draining' });
      await addWorker('good', ['site-a'], { seen: T0 });
      await addConfig('pool', [{ tags: ['site-a'] }]);
      const q = queue();
      const run = await q.enqueue(launchOf('pool'), {}, DANA, undefined, T0);
      for (const w of ['other-ws', 'old', 'leaving', 'server'])
        expect(await q.claim('afs-worker', T0, w), w).toBeUndefined();
      expect((await q.claim('afs-worker', T0, 'good'))?.run.id).toBe(run.id);
    });

    it('fails a run no target took within the queue wait, naming each target', async () => {
      await addWorker('dc-east-1', ['site-a']);
      await addConfig('main', [{ worker: 'dc-east-1' }], 'none');
      const q = queue(60);
      const ended: string[] = [];
      q.onEnded = (id) => ended.push(id);
      const run = await q.enqueue(launchOf('main'), {}, DANA, undefined, T0);
      expect(await q.advance(min(59))).toEqual({ moved: 0, failed: 0 });
      expect(await q.advance(min(60))).toEqual({ moved: 0, failed: 1 });
      expect(await q.get(run.id)).toMatchObject({
        state: 'failed',
        error: 'No target took it in 60 minutes: dc-east-1 (offline)',
      });
      expect(ended).toEqual([run.id]);
    });

    it("AFS-498: a run behind its schedule's last one is not failed for want of a worker", async () => {
      await addWorker('dc-east-1', ['site-a'], { seen: T0 });
      await addConfig('main', [{ worker: 'dc-east-1' }], 'none');
      const q = queue(60);
      const scheduled = { ...launchOf('main'), schedule: 's-1' };
      const first = await q.enqueue(scheduled, {}, DANA, undefined, T0);
      await q.claim('afs-worker', T0, 'dc-east-1');
      const second = await q.enqueue(scheduled, {}, DANA, undefined, min(1));
      expect(await q.advance(min(90))).toEqual({ moved: 0, failed: 0 });
      // Its own wait for a worker begins as the run before it ends.
      await db()
        .updateTable('run')
        .set({ state: 'cancelled', ended_at: min(90).toISOString() })
        .where('id', '=', first.id)
        .execute();
      expect(await q.advance(min(149))).toEqual({ moved: 0, failed: 0 });
      expect(await q.advance(min(150))).toEqual({ moved: 0, failed: 1 });
      expect((await q.get(second.id))?.error).toMatch(/^No target took it in 60 minutes/);
    });

    it('with no remote worker, runs wait for the built-in worker as long as they must', async () => {
      limits.maxRuns = 1;
      const q = queue(60);
      await q.enqueue(launchOf('none'), {}, DANA, undefined, T0);
      const waiting = await q.enqueue(launchOf('none'), {}, DANA, undefined, min(1));
      expect(await q.claim('server:test', T0)).toBeDefined();
      expect(await q.advance(min(600))).toEqual({ moved: 0, failed: 0 });
      expect((await q.get(waiting.id))?.state).toBe('queued');
    });

    it('AFS-571: time in which no server looked counts for no wait, however often it was off', async () => {
      await addWorker('dc-east-1', ['site-a'], { seen: T0, slots: 1 });
      await addConfig('waits', [{ worker: 'dc-east-1' }], 'none');
      await addConfig('moves', [{ worker: 'dc-east-1' }]);
      const q = queue(60, false);
      await setSetting(db(), 'queue.looked', T0.toISOString());
      await q.enqueue(launchOf('waits', b), {}, DANA, undefined, T0);
      expect(await q.claim('afs-worker', T0, 'dc-east-1')).toBeDefined();
      const waits = await q.enqueue(launchOf('waits'), {}, DANA, undefined, T0);
      const moves = await q.enqueue(launchOf('moves'), {}, DANA, undefined, T0);
      // The worker is not heard of from the start: the move's wait of 5 minutes begins.
      expect(await looks(q, 1, 3)).toEqual({ moved: 0, failed: 0 });
      // Off for 62 minutes, and then for a day; another process each time.
      expect(await queue(60, false).advance(min(65))).toEqual({ moved: 0, failed: 0 });
      expect(await looks(queue(60, false), 66, 66)).toEqual({ moved: 0, failed: 0 });
      const later = 66 + 24 * 60;
      const again = queue(60, false);
      expect(await looks(again, later, later + 1)).toEqual({ moved: 0, failed: 0 });
      // The worker was missed for 5 minutes in all now, and waited for for 60 at the end.
      expect(await looks(again, later + 2, later + 2)).toEqual({ moved: 1, failed: 0 });
      expect((await again.get(moves.id))?.targetReached).toBe(1);
      await again.cancel(moves.id, 'dana', min(later + 2));
      expect(await looks(again, later + 3, later + 55)).toEqual({ moved: 0, failed: 0 });
      expect(await looks(again, later + 56, later + 56)).toEqual({ moved: 0, failed: 1 });
      expect((await again.get(waits.id))?.error).toMatch(/^No target took it in 60 minutes/);
      // A clock set back in between makes nothing fail either.
      const next = await again.enqueue(launchOf('waits'), {}, DANA, undefined, min(later + 60));
      expect(await looks(again, 10, 12)).toEqual({ moved: 0, failed: 0 });
      expect((await again.get(next.id))?.state).toBe('queued');
    });

    /** A run that worker took at that moment. */
    const running = async (q: RunQueue, configId: string, at: Date, worker = 'dc-east-1') => {
      const run = await q.enqueue(launchOf(configId), {}, DANA, undefined, at);
      const job = await q.claim('afs-worker', at, worker);
      expect(job?.run.id).toBe(run.id);
      return { id: run.id, token: job?.token as string };
    };

    it("AFS-571: waiting for the project's place alone is no wait for a worker", async () => {
      limits.perProject = 1;
      await addWorker('dc-east-1', ['site-a'], { seen: T0, slots: 1 });
      await addConfig('main', [{ worker: 'dc-east-1' }], 'none');
      const q = queue(60);
      const first = await running(q, 'main', T0);
      const second = await q.enqueue(launchOf('main'), {}, DANA, undefined, min(1));
      const tick = async (m: number, online = true) => {
        if (online) await seen('dc-east-1', min(m));
        return q.advance(min(m));
      };
      expect(await tick(2)).toEqual({ moved: 0, failed: 0 });
      expect(await tick(180)).toEqual({ moved: 0, failed: 0 });
      expect((await q.get(second.id))?.state).toBe('queued');
      // The worker went away: from here on it waits for one, and the queue wait counts.
      expect(await tick(200, false)).toEqual({ moved: 0, failed: 0 });
      expect((await q.queueView(undefined, min(200)))[0]?.reason).toBe(
        'the project Edge runs 1 of 1 at once (AFS_MAX_RUNS_PER_PROJECT); dc-east-1 is offline',
      );
      expect(await tick(259, false)).toEqual({ moved: 0, failed: 0 });
      expect(await tick(260, false)).toEqual({ moved: 0, failed: 1 });
      expect((await q.get(second.id))?.error).toBe(
        'No target took it in 60 minutes: dc-east-1 (offline)',
      );
      expect((await q.get(first.id))?.state).toBe('running');
    });

    it('AFS-571: a place that comes free, or a worker that let it go, begins the wait anew', async () => {
      limits.perProject = 1;
      await addWorker('dc-east-1', ['site-a'], { seen: T0, slots: 2 });
      await addConfig('main', [{ worker: 'dc-east-1' }], 'none');
      const q = queue(60);
      const first = await running(q, 'main', T0);
      const second = await q.enqueue(launchOf('main'), {}, DANA, undefined, min(1));
      await seen('dc-east-1', min(100));
      await q.advance(min(100));
      await db()
        .updateTable('run')
        .set({ state: 'succeeded', ended_at: min(100.1).toISOString() })
        .where('id', '=', first.id)
        .execute();
      await seen('dc-east-1', min(100.2));
      expect(await q.advance(min(100.2))).toEqual({ moved: 0, failed: 0 });
      // Taken near the end of its wait, and never started: given again, not failed at once.
      await seen('dc-east-1', min(160));
      expect((await q.claim('afs-worker', min(160), 'dc-east-1'))?.run.id).toBe(second.id);
      expect((await q.expire(min(165))).requeued).toBe(1);
      expect(await q.advance(min(166))).toEqual({ moved: 0, failed: 0 });
      expect(await q.advance(min(225))).toEqual({ moved: 0, failed: 1 });
    });

    it('AFS-528: a run asked to stop is not given out again when its worker goes', async () => {
      for (const id of ['dc-east-1', 'dc-east-2']) await addWorker(id, ['site-a'], { seen: T0 });
      await addConfig('main', [{ tags: ['site-a'] }], 'none');
      const q = queue(60);
      const ended: string[] = [];
      q.onEnded = (id) => ended.push(id);
      const taken = async () => {
        const run = await q.enqueue(launchOf('main'), {}, DANA, undefined, T0);
        expect((await q.claim('afs-worker', T0, 'dc-east-1'))?.run.id).toBe(run.id);
        await q.cancel(run.id, 'dana', T0);
        return run.id;
      };
      const revoked = await taken();
      expect(await q.releaseWorker('dc-east-1', 'dc-east-1', T0)).toEqual({
        lost: [],
        requeued: [],
        cancelled: [revoked],
      });
      // A scenario check is given again when its worker went silent; not one that was stopped.
      const silent = await taken();
      await db().updateTable('run').set({ kind: 'scenarios' }).where('id', '=', silent).execute();
      expect(await q.expire(min(5))).toMatchObject({ cancelled: 1, requeued: 0, lost: 0 });
      for (const id of [revoked, silent])
        expect(await q.get(id)).toMatchObject({ state: 'cancelled', cancelledBy: 'dana' });
      expect(ended).toEqual([revoked, silent]);
      await seen('dc-east-2', min(5));
      expect(await q.claim('afs-worker', min(5), 'dc-east-2')).toBeUndefined();
    });

    it('AFS-571: a run approved half-way waits for its place too, and says what ran when it ends', async () => {
      limits.perProject = 1;
      await addWorker('dc-east-1', ['site-a'], { seen: T0 });
      await addConfig('main', [{ worker: 'dc-east-1' }], 'none');
      const q = queue(1);
      const half = await running(q, 'main', T0);
      await q.start(half.id, half.token, T0);
      await q.wait(half.id, half.token, min(0.1));
      await running(q, 'main', min(0.2));
      await q.resume(half.id, min(0.3));
      await q.advance(min(0.4));
      await seen('dc-east-1', min(30));
      expect(await q.advance(min(30))).toEqual({ moved: 0, failed: 0 });
      await q.advance(min(40));
      expect(await q.advance(min(41))).toEqual({ moved: 0, failed: 1 });
      expect((await q.get(half.id))?.error).toBe(
        'No target took it in 1 minute: dc-east-1 (offline). Its steps before the approval had run, none after it did',
      );
    });

    it('AFS-571: a remote worker that never started brings no queue wait to the built-in one', async () => {
      limits.maxRuns = 1;
      await addConfig('there', [{ worker: 'dc-new-1' }], 'none');
      await addWorker('dc-new-1', ['site-a'], { state: 'waiting' });
      await db()
        .updateTable('worker')
        .set({ last_seen_at: null })
        .where('id', '=', 'dc-new-1')
        .execute();
      const q = queue(60);
      await running(q, 'none', T0, 'server');
      const waiting = await q.enqueue(launchOf('none'), {}, DANA, undefined, min(1));
      const nowhere = await q.enqueue(launchOf('there'), {}, DANA, undefined, min(1));
      expect(await q.advance(min(60))).toEqual({ moved: 0, failed: 0 });
      // What names that worker alone still ends.
      expect(await q.advance(min(61))).toEqual({ moved: 0, failed: 1 });
      expect((await q.get(nowhere.id))?.state).toBe('failed');
      expect(await q.advance(min(600))).toEqual({ moved: 0, failed: 0 });
      expect((await q.get(waiting.id))?.state).toBe('queued');
      // Once it is in use, the wait counts from then.
      await seen('dc-new-1', min(601));
      expect(await q.advance(min(601))).toEqual({ moved: 0, failed: 0 });
      expect(await q.advance(min(661))).toEqual({ moved: 0, failed: 1 });
      expect((await q.get(waiting.id))?.error).toMatch(
        /^No target took it in 60 minutes: `server` \(busy\)/,
      );
    });

    it('AFS-571: however many runs wait for a worker, the ones behind them run, move and are shown', async () => {
      await addWorker('dc-east-1', ['site-a']);
      await addConfig('away', [{ worker: 'dc-east-1' }], 'none');
      await addConfig('moves', [{ worker: 'dc-east-1' }], null, b);
      const q = queue(60);
      const model = await q.enqueue(launchOf('away'), {}, DANA, undefined, T0);
      const row = await db()
        .selectFrom('run')
        .selectAll()
        .where('id', '=', model.id)
        .executeTakeFirstOrThrow();
      // Many made in the same millisecond: a page may end in the middle of them.
      const many = Array.from({ length: 1_100 }, (_, i) => ({
        ...row,
        id: `r-${String(i).padStart(5, '0')}`,
        number: i + 2,
        created_at: min(i < 300 ? 0 : 1).toISOString(),
      }));
      for (let i = 0; i < many.length; i += 100)
        await db()
          .insertInto('run')
          .values(many.slice(i, i + 100))
          .execute();
      const free = await q.enqueue(launchOf('none', b), {}, DANA, undefined, min(2));
      const mover = await q.enqueue(launchOf('moves', b), {}, DANA, undefined, min(3));
      const only = { workspaces: [], flows: [[b, 'ping.flow.yaml']] as [string, string][] };
      expect((await q.queueView(only, min(3))).map((r) => r.run.id)).toEqual([free.id, mover.id]);
      expect((await q.queueView(undefined, min(3), mover.id))[0]?.reason).toContain(
        'dc-east-1 is offline',
      );
      expect(await q.queueView(undefined, min(3))).toHaveLength(500);
      expect(await q.queuedCount()).toBe(1_103);
      expect((await q.claim('server:test', min(3)))?.run.id).toBe(free.id);
      expect(await q.claim('server:test', min(3))).toBeUndefined();
      await q.advance(min(3));
      expect(await q.advance(min(8))).toEqual({ moved: 1, failed: 0 });
      expect((await q.claim('server:test', min(8)))?.run.id).toBe(mover.id);
      // They all end when their wait is up, some hundreds at a time.
      let failed = 0;
      for (let i = 0; i < 4; i++) failed += (await q.advance(min(62))).failed;
      expect(failed).toBe(1_101);
    });

    it('a remote worker is never given an image built on the server only; the built-in is', async () => {
      const at = T0.toISOString();
      await db()
        .insertInto('environment')
        .values({
          id: 'env-1',
          workspace_id: workspace,
          name: 'Edge EE',
          description: null,
          kind: 'spec',
          image: null,
          spec_json: '{}',
          keep: 3,
          registry: null,
          registry_credential_id: null,
          created_by: DANA.id,
          created_at: at,
          updated_at: at,
        })
        .execute();
      await db()
        .insertInto('environment_build')
        .values({
          id: 'build-1',
          environment_id: 'env-1',
          number: 1,
          state: 'done',
          image: 'afs-env/edge-ee:1',
          lock_json: null,
          catalog_json: null,
          error: null,
          pruned: 0,
          pushed_image: null,
          pushed_digest: null,
          push_error: null,
          by_id: DANA.id,
          by_login: DANA.login,
          created_at: at,
          started_at: at,
          ended_at: at,
        })
        .execute();
      await addWorker('dc-east-1', ['site-a'], { seen: T0 });
      await addConfig('main', [{ worker: 'dc-east-1' }]);
      const q = queue();
      const run = await q.enqueue(
        launchOf('main', a, 'afs-env/edge-ee:1'),
        {},
        DANA,
        undefined,
        T0,
      );
      expect(await q.claim('afs-worker', T0, 'dc-east-1')).toBeUndefined();
      expect((await q.queueView(undefined, T0))[0]?.reason).toBe(
        'Edge EE is built on the server only: push it to a registry; moves to server if dc-east-1 is offline for 5 minutes',
      );
      // It counts as offline for the job: the run moves to the built-in worker, which has it.
      for (const m of [0, 5]) {
        await seen('dc-east-1', min(m));
        await q.advance(min(m));
      }
      expect((await q.claim('server:test', min(5)))?.run.id).toBe(run.id);
      // Pushed, a remote worker may pull it.
      await db()
        .updateTable('environment_build')
        .set({ pushed_image: 'registry.example.com/net/edge-ee:1' })
        .execute();
      const pushed = await q.enqueue(
        launchOf('main', a, 'registry.example.com/net/edge-ee:1'),
        {},
        DANA,
        undefined,
        min(6),
      );
      await seen('dc-east-1', min(6));
      expect((await q.claim('afs-worker', min(6), 'dc-east-1'))?.run.id).toBe(pushed.id);
    });

    it("the project's limit is not busy: the run waits where it is, and says why", async () => {
      limits.perProject = 1;
      await addWorker('dc-east-1', ['site-a'], { seen: T0 });
      await addConfig('main', [
        { worker: 'dc-east-1' },
        { tags: ['server'], when: ['busy'], waitMinutes: 0 },
      ]);
      const q = queue();
      await q.enqueue(launchOf('main'), {}, DANA, undefined, T0);
      const second = await q.enqueue(launchOf('main'), {}, DANA, undefined, min(0.1));
      expect(await q.claim('afs-worker', T0, 'dc-east-1')).toBeDefined();
      await q.advance(min(0.2));
      expect((await q.get(second.id))?.targetReached).toBe(0);
      expect((await q.queueView(undefined, min(0.2)))[0]?.reason).toBe(
        'the project Edge runs 1 of 1 at once (AFS_MAX_RUNS_PER_PROJECT)',
      );
    });

    it('the segment after an approval starts again at the main target', async () => {
      await addWorker('dc-east-1', ['site-a']);
      await addConfig('main', [{ worker: 'dc-east-1' }]);
      const q = queue();
      const run = await q.enqueue(launchOf('main'), {}, DANA, undefined, T0);
      await q.advance(T0);
      await q.advance(min(5));
      const job = await q.claim('server:test', min(5));
      expect(job && (await q.start(run.id, job.token, min(5)))).toBe(true);
      expect(job && (await q.wait(run.id, job.token, min(5.5)))).toBe(true);
      expect(await q.resume(run.id, min(30))).toBe(true);
      expect(await q.get(run.id)).toMatchObject({
        targetReached: 0,
        targetReachedAt: min(30).toISOString(),
      });
    });

    it('says when no target of a launch has a worker that may run it', async () => {
      await addWorker('dc-east-1', ['site-a'], { workspaces: ['elsewhere'] });
      await addConfig('typo', [{ tags: ['site-b'] }], 'none');
      await addConfig('elsewhere', [{ worker: 'dc-east-1' }], 'none');
      await addConfig('resort', [{ tags: ['site-b'] }]);
      const q = queue();
      expect(await q.targetProblem('typo', workspace)).toBe(
        'No worker can run this: no worker that may run this workspace has the tags `site-b`, and the operation has no last resort',
      );
      expect(await q.targetProblem('elsewhere', workspace)).toBe(
        'No worker can run this: dc-east-1 may not run this workspace, and the operation has no last resort',
      );
      // The last resort, the built-in worker, may run it.
      expect(await q.targetProblem('resort', workspace)).toBeUndefined();
      // AFS-358 (R1E3-3): the launch form's Where says the refusal before Launch, not "waits".
      expect((await q.whereNow('typo', workspace)).refused).toBe(
        await q.targetProblem('typo', workspace),
      );
      expect((await q.whereNow('resort', workspace)).refused).toBeUndefined();
    });

    it('names the last resort to a reader also when it is one of the targets (AFS-362)', async () => {
      await addConfig('with-server', [{ tags: ['site-b'] }, { worker: 'server' }]);
      await addConfig('no-resort', [{ tags: ['site-b'] }], 'none');
      const q = queue();
      const where = await q.whereNow('with-server', workspace);
      // The targets carry no entry of it (it is one already); the answer still names it.
      expect(where.targets.some((t) => t.lastResort)).toBe(false);
      expect(where.lastResort).toMatchObject({ worker: 'server', lastResort: true });
      expect((await q.whereNow('no-resort', workspace)).lastResort).toBeUndefined();
    });

    it("the built-in worker's slots follow AFS_MAX_RUNS as it changes", async () => {
      const registry = new WorkerRegistry(db(), {
        version: VERSION,
        get builtInSlots() {
          return limits.maxRuns;
        },
      });
      limits.maxRuns = 1;
      expect((await registry.list())[0]).toMatchObject({ id: 'server', slots: 1 });
      const q = queue();
      for (const i of [0, 1]) await q.enqueue(launchOf('none', b), {}, DANA, undefined, min(i));
      expect(await q.claim('server:test', min(2))).toBeDefined();
      expect(await q.claim('server:test', min(2))).toBeUndefined();
      limits.maxRuns = 3;
      expect((await registry.list())[0]).toMatchObject({ slots: 3, used: 1 });
      expect(await q.claim('server:test', min(2))).toBeDefined();
    });

    it('AFS_BUILTIN_WORKER=off: the server takes no run, says so, and takes runs again when on', async () => {
      const targeting = { version: VERSION, queueWaitMinutes: 60, builtInWorker: false };
      const q = new RunQueue(db(), database.kind, key, limits, targeting);
      const run = await q.enqueue(launchOf('none'), {}, DANA, undefined, T0);
      expect(await q.claim('server:test', T0)).toBeUndefined();
      expect((await q.queueView(undefined, T0))[0]?.reason).toBe(
        'the only worker tagged `server`, server, is turned off (AFS_BUILTIN_WORKER=off); moves to server if `server` is offline for 5 minutes',
      );
      expect((await q.whereNow('none', workspace, T0)).states[0]).toMatchObject({
        online: 0,
        off: true,
      });
      targeting.builtInWorker = true;
      expect((await q.claim('server:test', T0))?.run.id).toBe(run.id);
    });

    it("AFS_BUILTIN_WORKER_TAGS: runs aimed at the built-in worker's tags run on it", async () => {
      await addConfig('east', [{ tags: ['dc-east'] }], 'none');
      const targeting = { version: VERSION, queueWaitMinutes: 60, builtInTags: ['server'] };
      const q = new RunQueue(db(), database.kind, key, limits, targeting);
      const run = await q.enqueue(launchOf('east'), {}, DANA, undefined, T0);
      expect(await q.claim('server:test', T0)).toBeUndefined();
      targeting.builtInTags = ['server', 'dc-east'];
      expect((await q.claim('server:test', T0))?.run.id).toBe(run.id);
    });

    it('lists runs by worker, the built-in one with runs from before workers', async () => {
      await addWorker('dc-east-1', ['site-a']);
      await seen('dc-east-1', T0);
      await addConfig('main', [{ worker: 'dc-east-1' }], 'none');
      const q = queue();
      const remote = await q.enqueue(launchOf('main'), {}, DANA, undefined, T0);
      const local = await q.enqueue(launchOf('none'), {}, DANA, undefined, T0);
      expect((await q.claim('dc-east-1:x', T0, 'dc-east-1'))?.run.id).toBe(remote.id);
      expect((await q.claim('server:test', T0))?.run.id).toBe(local.id);
      expect((await q.list({ worker: 'dc-east-1' })).map((r) => r.id)).toEqual([remote.id]);
      expect((await q.list({ worker: 'server' })).map((r) => r.id)).toEqual([local.id]);
    });

    it('a worker that restarted stops its paused runs, but not those it still runs', async () => {
      await addWorker('dc-east-1', ['site-a'], { slots: 3 });
      await seen('dc-east-1', T0);
      await addConfig('main', [{ worker: 'dc-east-1' }], 'none');
      const q = queue();
      const told: string[] = [];
      q.onPausedStopped = (id) => told.push(id);
      const ids: string[] = [];
      for (const i of [0, 1, 2]) {
        ids.push((await q.enqueue(launchOf('main'), {}, DANA, undefined, T0)).id);
        expect(await q.claim(`dc-east-1:${i}`, T0, 'dc-east-1')).toBeDefined();
      }
      // Two paused at a step, one running on.
      await db()
        .updateTable('run')
        .set({ step_paused: 'Backup config' })
        .where('id', 'in', ids.slice(0, 2))
        .execute();
      const stopped = await q.stopPausedOf('dc-east-1', 'dc-east-1', [ids[1] as string], min(4));
      expect(stopped).toEqual([ids[0]]);
      expect(told).toEqual([ids[0]]);
      const gone = await q.get(ids[0] as string);
      expect(gone?.state).toBe('cancelled');
      expect(gone?.error).toContain('the worker dc-east-1 restarted');
      expect((await q.get(ids[1] as string))?.state).toBe('running');
      expect((await q.get(ids[2] as string))?.state).toBe('running');
      // Never the built-in worker's: the server's own restart handles those.
      expect(await q.stopPausedOf('server', 'server', [], min(4))).toEqual([]);
    });

    it('names the configurations whose only place is a worker, and segments on two workers', async () => {
      await addWorker('dc-east-1', ['site-a']);
      await addConfig('only-east', [{ worker: 'dc-east-1' }], 'none');
      await addConfig('east-first', [{ worker: 'dc-east-1' }]);
      await addConfig('tags', [{ tags: ['site-a'] }], 'none');
      const named = await queue().configsNaming('dc-east-1');
      expect(named.map((c) => [c.name, c.only])).toEqual([
        ['east-first', false],
        ['only-east', true],
      ]);
      const q = queue();
      const run = await q.enqueue(launchOf('none'), {}, DANA, undefined, T0);
      const segments = (workers: string[]) =>
        db()
          .updateTable('run')
          .set({
            segments_json: JSON.stringify(
              workers.map((worker, i) => ({ name: `part ${i + 1}`, dir: `d${i}`, worker })),
            ),
          })
          .where('id', '=', run.id)
          .execute();
      await segments(['server', 'server']);
      expect((await q.get(run.id))?.segmentWorkers).toBeUndefined();
      await segments(['server', 'dc-east-1']);
      expect((await q.get(run.id))?.segmentWorkers).toEqual([
        { segment: 'part 1', worker: 'server' },
        { segment: 'part 2', worker: 'dc-east-1' },
      ]);
    });
  });
}

// Over HTTP: a configuration's targets saved and read, the 422 at launch, the queue view, and the
// workers a configuration may name.
const root = mkdtempSync(join(tmpdir(), 'afs-targets-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const PING = readFileSync(join(__dirname, '../fixtures', 'hello.flow.yaml'), 'utf8');

describe.skipIf(!databases[0]?.[1])('targets over HTTP', () => {
  let database: Database;
  let app: FastifyInstance;
  let sync: ProjectSync;
  let source: TestRepo;
  let project: Project;
  let admin: string;
  let member: string;
  const db = () => database.db;
  const call = (method: 'GET' | 'POST' | 'PATCH', url: string, cookie: string, payload?: object) =>
    app.inject({
      method,
      url,
      headers: { cookie, 'sec-fetch-site': 'same-origin' },
      ...(payload ? { payload } : {}),
    });

  beforeAll(async () => {
    database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    await migrate(database.db as never);
    await emptyWorkspaces(db());
    await emptyPeople(db());
    source = testRepo({ 'ping.flow.yaml': PING });
    const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
    const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
    sync = new ProjectSync(db(), git, log);
    app = buildApp({
      log,
      database,
      instance: 'test',
      masterKey: key,
      projects: { git, sync, allowLocal: true },
      runs: new RunQueue(
        db(),
        database.kind,
        key,
        { maxRuns: 4, perProject: 1 },
        { version: VERSION },
      ),
    });
    const ws = (await createWorkspace(db(), { key: 'net', name: 'Network' })).id;
    const made = await createProject(
      db(),
      ws,
      { key: 'core', name: 'Core', gitUrl: source.dir, pollSeconds: 0 },
      true,
    );
    project = (await sync.sync(made.id)) as Project;
    const signIn = async (login: string, isAdmin: boolean) => {
      await createUser(db(), { login, name: login, password: PASSWORD, admin: isAdmin });
      const reply = await app.inject({
        method: 'POST',
        url: '/api/v2/session',
        payload: { login, password: PASSWORD },
      });
      return /afs_session=[^;]*/.exec([reply.headers['set-cookie']].flat().join(';'))?.[0] ?? '';
    };
    admin = await signIn('dana', true);
    member = await signIn('omar', false);
    await grant(db(), 'net', 'omar', 'operator');
    const registered = await call('POST', '/api/v2/admin/workers', admin, {
      name: 'dc-east-1',
      tags: ['site-a'],
    });
    expect(registered.statusCode, registered.body).toBe(201);
  });
  afterAll(async () => {
    await sync?.stop();
    await app?.close();
    await database?.close();
    source?.remove();
  });

  it('keeps a configuration’s targets by worker id, and refuses what is not a target', async () => {
    const made = await call('POST', `/api/v2/projects/${project.id}/operations`, admin, {
      name: 'Edge baseline',
      flowFile: 'ping.flow.yaml',
      targets: [
        { worker: 'dc-east-1' },
        { tags: ['Site-A'], when: ['offline', 'busy'], waitMinutes: 10 },
      ],
    });
    expect(made.statusCode, made.body).toBe(201);
    const id = made.json().id as string;
    expect(made.json().targets).toEqual([
      { worker: expect.any(String), workerName: 'dc-east-1' },
      { tags: ['site-a'], when: ['offline', 'busy'], waitMinutes: 10 },
    ]);
    for (const [targets, why] of [
      [[{ tags: ['site a'] }], 'not a tag'],
      [[{ worker: 'dc-east-9' }], 'no worker dc-east-9'],
      [[{ worker: 'dc-east-1', tags: ['site-a'] }], 'one worker or a set of tags'],
      [[{ tags: ['a'] }, { tags: ['a'] }], 'already a target'],
    ] as const) {
      const refused = await call('PATCH', `/api/v2/operations/${id}`, admin, { targets });
      expect(refused.statusCode, JSON.stringify(targets)).toBe(400);
      expect(refused.json().message).toContain(why);
    }
    // Other changes keep the targets; null goes back to the default tags.
    const renamed = await call('PATCH', `/api/v2/operations/${id}`, admin, {
      name: 'Edge baseline (check)',
      lastResort: 'none',
    });
    expect(renamed.json()).toMatchObject({
      targets: [{ workerName: 'dc-east-1' }, {}],
      lastResort: 'none',
    });
    const back = await call('PATCH', `/api/v2/operations/${id}`, admin, {
      targets: null,
      lastResort: null,
    });
    expect(back.json().targets).toBeUndefined();
    expect(back.json().lastResort).toBeUndefined();
  });

  it('refuses a launch no target can run (422), and queues one that can, saying why it waits', async () => {
    const made = await call('POST', `/api/v2/projects/${project.id}/operations`, admin, {
      name: 'Typo',
      flowFile: 'ping.flow.yaml',
      inputs: { devices: ['fw-01'] },
      targets: [{ tags: ['site-b'] }],
      lastResort: 'none',
    });
    expect(made.statusCode, made.body).toBe(201);
    const id = made.json().id as string;
    const refused = await call('POST', `/api/v2/operations/${id}/launch`, member, {});
    expect(refused.statusCode, refused.body).toBe(422);
    expect(refused.json().problems).toContainEqual({
      field: 'targets',
      message:
        'No worker can run this: no worker that may run this workspace has the tags `site-b`, and the operation has no last resort',
    });
    await call('PATCH', `/api/v2/operations/${id}`, admin, { targets: [{ tags: ['site-a'] }] });
    const launched = await call('POST', `/api/v2/operations/${id}/launch`, member, {});
    expect(launched.statusCode, launched.body).toBe(201);
    const queue = await call('GET', '/api/v2/queue', member);
    expect(queue.statusCode, queue.body).toBe(200);
    expect(queue.json().workers).toBeUndefined();
    expect(queue.json().runs[0]).toMatchObject({
      run: { id: launched.json().id },
      reached: 0,
      targets: [{ tags: ['site-a'], reached: true }],
      reason: 'no worker tagged `site-a` is online; no fallback, no last resort',
    });
    expect((await call('GET', '/api/v2/queue', admin)).json().workers[0]).toMatchObject({
      name: 'server',
      builtIn: true,
    });

    // A token made for one workspace: its runs only, and not the server's workers.
    const lab = await createWorkspace(db(), { key: 'lab', name: 'Lab' });
    const boss = await createUser(db(), { login: 'boss', name: 'Boss', admin: true });
    const kim = await createUser(db(), { login: 'kim', name: 'Kim' });
    for (const key of ['net', 'lab']) await grant(db(), key, 'kim', 'ro');
    for (const user of [boss, kim]) {
      const get = async (workspace: string, path: string) => {
        const { token } = await createToken(db(), user.id, { name: workspace, workspace });
        const headers = { authorization: `Bearer ${token}` };
        return (await app.inject({ method: 'GET', url: `/api/v2${path}`, headers })).json();
      };
      const net = await get(project.workspace, '/queue');
      expect(net.runs.map((r: { run: { id: string } }) => r.run.id)).toContain(launched.json().id);
      expect(net.workers).toBeUndefined();
      expect(await get(lab.id, '/queue')).toEqual({ runs: [] });
      if (user === kim)
        expect(
          (await get(lab.id, '/session/access')).workspaces.map(
            (w: { workspace: { key: string } }) => w.workspace.key,
          ),
        ).toEqual(['lab']);
    }
  });

  // AFS-337: Stop is offered on the queue page to who may stop a run; the launch's audit entry
  // says where the run may go.
  it('says who may stop a queued run, and audits a launch with its targets', async () => {
    const made = await call('POST', `/api/v2/projects/${project.id}/operations`, admin, {
      name: 'Audited',
      flowFile: 'ping.flow.yaml',
      inputs: { devices: ['fw-01'] },
      targets: [{ worker: 'dc-east-1' }, { tags: ['site-a'], when: ['busy'], waitMinutes: 10 }],
    });
    expect(made.statusCode, made.body).toBe(201);
    const launched = await call('POST', `/api/v2/operations/${made.json().id}/launch`, admin, {});
    expect(launched.statusCode, launched.body).toBe(201);
    const entry = (await listAudit(db(), { action: 'run.launch' })).entries.find(
      (e) => e.object?.id === launched.json().id,
    );
    expect(entry?.detail).toMatchObject({
      targets:
        'dc-east-1; `site-a` if busy for 10 minutes; server (last resort) if offline for 5 minutes',
    });
    const mine = (who: string) =>
      call('GET', '/api/v2/queue', who).then((r) =>
        r.json().runs.find((q: { run: { id: string } }) => q.run.id === launched.json().id),
      );
    expect(await mine(member)).toMatchObject({ mayStop: true });
    expect(await mine(admin)).toMatchObject({ mayStop: true });
    await createUser(db(), { login: 'kai', name: 'kai', password: PASSWORD, admin: false });
    await grant(db(), 'net', 'kai', 'ro');
    const reader = await app.inject({
      method: 'POST',
      url: '/api/v2/session',
      payload: { login: 'kai', password: PASSWORD },
    });
    const kai =
      /afs_session=[^;]*/.exec([reader.headers['set-cookie']].flat().join(';'))?.[0] ?? '';
    expect(await mine(kai)).toMatchObject({ mayStop: false });
  });

  it('lists the workers and tags a configuration may name, to rw on the workspace', async () => {
    expect((await call('GET', '/api/v2/worker-targets?workspace=net', member)).statusCode).toBe(
      403,
    );
    const got = await call('GET', '/api/v2/worker-targets?workspace=net', admin);
    expect(got.statusCode, got.body).toBe(200);
    expect(got.json()).toMatchObject({
      workers: [
        { name: 'server', builtIn: true, state: 'online' },
        { name: 'dc-east-1', tags: ['site-a'], state: 'offline' },
      ],
      defaultTags: ['server'],
      lastResort: { label: 'server' },
    });
    expect(got.json().tags).toContainEqual({ tag: 'site-a', workers: 1, online: 0 });
    expect((await call('GET', '/api/v2/worker-targets?workspace=nowhere', admin)).statusCode).toBe(
      404,
    );
  });
});
