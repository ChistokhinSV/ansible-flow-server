// The worker registry (AFS-328, ADR-0041 §1.3, §1.6, §1.7): registration spent once and out of
// date after an hour, the worker token and its rotation with its overlap, drain, resume, revoke
// and remove, health from heartbeats, the built-in worker, the offline alert once per outage,
// /metrics and the audit log, which never holds a token. On both databases (PostgreSQL when
// AFS_TEST_POSTGRES_URL is set). Fictional data only.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { listAudit } from '../../src/server/audit/store';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import type { Config } from '../../src/server/config';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { createLogger } from '../../src/server/log';
import { Notifier } from '../../src/server/notify/notifier';
import { Metrics } from '../../src/server/ops/metrics';
import { createWorkspace } from '../../src/server/projects/store';
import {
  OFFLINE_ALERT_MS,
  OVERLAP_MS,
  ROTATE_MS,
  WorkerRegistry,
} from '../../src/server/workers/registry';
import type { WorkerInfo } from '../../src/server/workers/types';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';

const PASSWORD = 'correct horse battery staple';
const VERSION = '1.4.0';
const postgres = process.env.AFS_TEST_POSTGRES_URL;
const databases: [string, Config['database'] | undefined][] = [
  ['SQLite', { kind: 'sqlite', file: ':memory:' }],
  ['PostgreSQL', postgres ? { kind: 'postgres', url: postgres } : undefined],
];
const later = (ms: number) => new Date(Date.now() + ms);

for (const [name, config] of databases) {
  describe.skipIf(!config)(`workers on ${name}`, () => {
    let database: Database;
    let app: FastifyInstance;
    let registry: WorkerRegistry;
    let admin: string;
    let member: string;
    let adminToken: string;
    let workspaceId: string;
    const db = () => database.db;
    const call = (
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
      url: string,
      cookie: string,
      payload?: object,
    ) =>
      app.inject({
        method,
        url,
        headers: { cookie, 'sec-fetch-site': 'same-origin' },
        ...(payload ? { payload } : {}),
      });
    const registerAs = (registration: string, version = VERSION) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/workers/register',
        payload: { registration, version, engine: 'docker 27.3', os: 'linux' },
      });
    const heartbeat = (token: string, body: object = { free: 2 }) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/worker/heartbeat',
        headers: { authorization: `Bearer ${token}` },
        payload: body,
      });
    /** Registers a worker over the API and starts it: its id and worker token. */
    const started = async (workerName: string, slots = 2) => {
      const made = await call('POST', '/api/v2/admin/workers', admin, {
        name: workerName,
        tags: ['dc-east'],
        slots,
      });
      expect(made.statusCode, made.body).toBe(201);
      const spent = await registerAs(made.json().registration.token);
      expect(spent.statusCode, spent.body).toBe(200);
      return spent.json() as { id: string; token: string };
    };

    beforeAll(async () => {
      if (!config) return;
      database = openDatabase(config);
      await migrate(database.db as never);
      await emptyWorkspaces(db());
      await emptyPeople(db());
      await db().deleteFrom('worker').where('built_in', '=', 0).execute();
      await db().deleteFrom('worker_registration').execute();
      registry = new WorkerRegistry(db(), { version: VERSION, builtInSlots: 3 });
      app = buildApp({
        log: createLogger({ level: 'error', format: 'json', write: () => undefined }),
        database,
        instance: 'test',
        workers: registry,
        publicUrl: 'https://flows.example.com:8443',
      });
      const signIn = async (login: string, isAdmin: boolean) => {
        await createUser(db(), {
          login,
          name: login,
          password: PASSWORD,
          admin: isAdmin,
          email: `${login}@example.com`,
        });
        const reply = await app.inject({
          method: 'POST',
          url: '/api/v2/session',
          headers: { 'sec-fetch-site': 'same-origin' },
          payload: { login, password: PASSWORD },
        });
        return /afs_session=[^;]*/.exec([reply.headers['set-cookie']].flat().join(';'))?.[0] ?? '';
      };
      admin = await signIn('dana', true);
      member = await signIn('omar', false);
      const dana = await db()
        .selectFrom('user_account')
        .select('id')
        .where('login', '=', 'dana')
        .executeTakeFirstOrThrow();
      adminToken = (await createToken(db(), dana.id, { name: 'ops script' })).token;
      workspaceId = (await createWorkspace(db(), { key: 'edge', name: 'Edge team' })).id;
    });
    afterAll(async () => {
      await app?.close();
      await database?.close();
    });

    it('has the built-in worker from the start, first, online, with AFS_MAX_RUNS slots', async () => {
      const list = await call('GET', '/api/v2/admin/workers', admin);
      expect(list.statusCode).toBe(200);
      const [first] = list.json() as WorkerInfo[];
      expect(first).toMatchObject({
        id: 'server',
        name: 'server',
        builtIn: true,
        state: 'online',
        tags: ['server'],
        allWorkspaces: true,
        slots: 3,
        used: 0,
        version: VERSION,
      });
      // It is the server's own: not changed, drained, revoked or removed here.
      for (const [method, url] of [
        ['PATCH', '/api/v2/admin/workers/server'],
        ['POST', '/api/v2/admin/workers/server/drain'],
        ['POST', '/api/v2/admin/workers/server/revoke'],
        ['DELETE', '/api/v2/admin/workers/server'],
      ] as const) {
        const r = await call(method, url, admin, method === 'PATCH' ? { slots: 8 } : undefined);
        expect(r.statusCode, url).toBe(409);
      }
      // AFS-352: a refusal names the worker, not a project read from the path.
      const refused = (await listAudit(db(), { action: 'worker.drain' })).entries[0];
      expect(refused).toMatchObject({
        result: 'refused',
        object: { type: 'worker', id: 'server', name: 'server' },
      });
      const named = await call('POST', '/api/v2/admin/workers', admin, { name: 'server' });
      expect(named.statusCode).toBe(400);
    });

    it('only administrators see workers; registering needs a session, not a token', async () => {
      expect((await call('GET', '/api/v2/admin/workers', member)).statusCode).toBe(403);
      expect(
        (await call('POST', '/api/v2/admin/workers', member, { name: 'fw-lab' })).statusCode,
      ).toBe(403);
      const byToken = await app.inject({
        method: 'POST',
        url: '/api/v2/admin/workers',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { name: 'fw-lab' },
      });
      expect(byToken.statusCode).toBe(403);
      expect(byToken.json().error).toBe('session_needed');
    });

    it('checks the fields: name, tags, workspaces, slots 1 to 32', async () => {
      for (const body of [
        { name: 'Bad Name!' },
        { name: 'dc-x', slots: 0 },
        { name: 'dc-x', slots: 33 },
        { name: 'dc-x', tags: ['not a tag'] },
        { name: 'dc-x', workspaces: ['nowhere'] },
      ]) {
        const r = await call('POST', '/api/v2/admin/workers', admin, body);
        expect(r.statusCode, JSON.stringify(body)).toBe(400);
      }
      const made = await call('POST', '/api/v2/admin/workers', admin, {
        name: 'dc-west-1',
        tags: ['DC-West', 'linux'],
        workspaces: ['edge'],
        slots: 4,
      });
      expect(made.statusCode).toBe(201);
      const { worker, registration } = made.json();
      expect(worker).toMatchObject({
        state: 'waiting',
        tags: ['dc-west', 'linux'],
        allWorkspaces: false,
        workspaces: [{ id: workspaceId, key: 'edge', name: 'Edge team' }],
        slots: 4,
        createdBy: 'dana',
      });
      expect(registration.token).toMatch(/^afsr_[A-Za-z0-9_-]{43}$/);
      // AFS-348: the command names the server's public address, whatever the page's is.
      expect(made.json().server).toEqual({
        url: 'https://flows.example.com:8443',
        runUrl: 'https://flows.example.com:8443',
      });
      const again = await call('POST', `/api/v2/admin/workers/${worker.id}/registration`, admin);
      expect(again.json().server?.url).toBe('https://flows.example.com:8443');
      const twice = await call('POST', '/api/v2/admin/workers', admin, { name: 'dc-west-1' });
      expect(twice.statusCode).toBe(409);
    });

    it('spends a registration once; a token past its hour or replaced by a new one is refused', async () => {
      const made = await call('POST', '/api/v2/admin/workers', admin, { name: 'dc-east-1' });
      const { worker, registration } = made.json();
      // A new registration ends the one before it.
      const again = await call('POST', `/api/v2/admin/workers/${worker.id}/registration`, admin);
      expect(again.statusCode).toBe(201);
      expect((await registerAs(registration.token)).statusCode).toBe(401);
      const fresh = again.json().registration.token as string;
      // Out of date after an hour.
      expect(
        await registry.spend(
          fresh,
          { version: VERSION, engine: 'docker', os: 'linux', address: '192.0.2.10' },
          later(61 * 60 * 1000),
        ),
      ).toBeUndefined();
      const spent = await registerAs(fresh);
      expect(spent.statusCode).toBe(200);
      expect(spent.json()).toMatchObject({ id: worker.id, name: 'dc-east-1', heartbeatSec: 15 });
      expect(spent.json().token).toMatch(/^afsw_[A-Za-z0-9_-]{43}$/);
      expect((await registerAs(fresh)).statusCode).toBe(401);
      // Started: no registration for it any more.
      const late = await call('POST', `/api/v2/admin/workers/${worker.id}/registration`, admin);
      expect(late.statusCode).toBe(409);
      const one = (await call('GET', `/api/v2/admin/workers/${worker.id}`, admin)).json();
      // AFS-329: the worker's page says where it calls from.
      expect(one).toMatchObject({
        state: 'online',
        version: VERSION,
        engine: 'docker 27.3',
        address: '127.0.0.1',
      });
    });

    it('takes heartbeats with the worker token only, and says its health from them', async () => {
      const { id, token } = await started('dc-north-1', 4);
      expect((await heartbeat('afsw_notarealtokenatallnotarealtokenatallnot')).statusCode).toBe(
        401,
      );
      // A person's token is not a worker's.
      expect((await heartbeat(adminToken)).statusCode).toBe(401);
      const beat = await heartbeat(token, {
        free: 1,
        images: [{ name: 'registry.example.com/ee:2', digest: 'sha256:abc' }],
        diskFreeMb: 5000,
      });
      expect(beat.statusCode, beat.body).toBe(200);
      expect(beat.json()).toMatchObject({
        drain: false,
        jobs: [],
        serverVersion: VERSION,
        settings: { heartbeatSec: 15, leaseSec: 60 },
      });
      expect(beat.json().token).toBeUndefined();
      const one = (await call('GET', `/api/v2/admin/workers/${id}`, admin)).json() as WorkerInfo;
      expect(one).toMatchObject({ state: 'online', used: 3, diskFreeMb: 5000, imageCount: 1 });
      expect(one.images).toEqual([{ name: 'registry.example.com/ee:2', digest: 'sha256:abc' }]);
      // Another version: update needed.
      await heartbeat(token, { free: 4, version: '1.4.1' });
      expect((await registry.get(id))?.state).toBe('update-needed');
      await heartbeat(token, { free: 4, version: VERSION });
      // Silent for more than 45 s: offline.
      expect((await registry.get(id, later(46_000)))?.state).toBe('offline');
    });

    it('keeps the unsent reports and caches a heartbeat says, and lists a worker’s jobs to administrators', async () => {
      const { id, token } = await started('dc-health-1');
      const health = { unsent: 2, spoolMb: 12, spoolMaxMb: 1024, cacheMb: 40, cacheMaxMb: 2048 };
      // The first heartbeat after a start says so; without a queue nothing more is to do.
      expect((await heartbeat(token, { free: 2, health, restarted: true })).statusCode).toBe(200);
      const one = (await call('GET', `/api/v2/admin/workers/${id}`, admin)).json() as WorkerInfo;
      expect(one.health).toEqual(health);
      // Kept until the next heartbeat that says it: one without leaves it.
      await heartbeat(token, { free: 2 });
      expect((await registry.get(id))?.health).toEqual(health);
      const jobs = await call('GET', `/api/v2/admin/workers/${id}/jobs`, admin);
      expect(jobs.statusCode, jobs.body).toBe(200);
      expect(jobs.json()).toEqual({ running: [], recent: [] });
      expect((await call('GET', `/api/v2/admin/workers/${id}/jobs`, member)).statusCode).toBe(403);
      expect((await call('GET', '/api/v2/admin/workers/nobody/jobs', admin)).statusCode).toBe(404);
    });

    it('drains (drained once it holds nothing), resumes, and lowers slots without stopping jobs', async () => {
      const { id, token } = await started('dc-south-1', 2);
      await heartbeat(token, { free: 1 });
      const drained = await call('POST', `/api/v2/admin/workers/${id}/drain`, admin);
      expect(drained.json()).toMatchObject({ state: 'draining', draining: true });
      expect((await heartbeat(token, { free: 2 })).json().drain).toBe(true);
      expect((await registry.get(id))?.state).toBe('drained');
      const resumed = await call('POST', `/api/v2/admin/workers/${id}/resume`, admin);
      expect(resumed.json()).toMatchObject({ state: 'online', draining: false });
      expect((await heartbeat(token, { free: 2 })).json().drain).toBe(false);
      const changed = await call('PATCH', `/api/v2/admin/workers/${id}`, admin, { slots: 1 });
      expect(changed.json()).toMatchObject({ slots: 1 });
      const entry = (await listAudit(db(), { action: 'worker.change' })).entries[0];
      expect(entry?.detail).toMatchObject({
        changed: ['slots'],
        old: { slots: 2 },
        new: { slots: 1 },
      });
    });

    it('rotates the token every 30 days; the old one works until the new one is used, and 10 minutes more', async () => {
      const { id, token } = await started('dc-rot-1');
      const auth = await registry.authenticate(token);
      if (!auth) throw new Error('the new token is not good');
      expect(auth.previous).toBe(false);
      const at = later(ROTATE_MS + 1000);
      const first = await registry.heartbeat(auth, { free: 2 }, '192.0.2.20', at);
      expect(first.rotated).toBe('schedule');
      const second = first.answer.token as string;
      expect(second).toMatch(/^afsw_/);
      // The worker missed that answer and sends the old token, back after three hours (AFS-531): it
      // still works, and gets another.
      const old = await registry.authenticate(token, new Date(at.getTime() + 3 * 3_600_000));
      if (!old) throw new Error('the old token stopped at once');
      expect(old.previous).toBe(true);
      const again = await registry.heartbeat(old, { free: 2 }, '192.0.2.20', at);
      expect(again.rotated).toBe('again');
      const third = again.answer.token as string;
      expect(await registry.authenticate(second, at)).toBeUndefined();
      expect((await registry.authenticate(third, at))?.previous).toBe(false);
      // The new one was used: the old one works 10 minutes more, however often the new one is used.
      const soon = new Date(at.getTime() + OVERLAP_MS - 1000);
      expect((await registry.authenticate(token, soon))?.previous).toBe(true);
      expect((await registry.authenticate(third, soon))?.previous).toBe(false);
      expect(
        await registry.authenticate(token, new Date(at.getTime() + OVERLAP_MS + 1000)),
      ).toBeUndefined();
      // AFS-584: a late heartbeat with the old one, from before the new one was used: the worker
      // goes on with what it has, until it uses the one of its next answer.
      const late = await registry.authenticate(token, soon);
      if (!late) throw new Error('the old token stopped before its 10 minutes');
      await registry.heartbeat(late, { free: 2 }, '192.0.2.20', soon);
      expect(await registry.authenticate(third, soon)).toBeDefined();
      const next = (await heartbeat(third)).json().token as string;
      expect(next).toMatch(/^afsw_/);
      // An administrator's rotate: the next heartbeat carries a new token.
      expect(
        (await call('POST', `/api/v2/admin/workers/${id}/rotate`, admin)).json(),
      ).toMatchObject({ rotationDue: true });
      const asked = await heartbeat(next);
      expect(asked.json().token).toMatch(/^afsw_/);
      expect((await heartbeat(asked.json().token)).json().token).toBeUndefined();
    });

    it('revokes at once (preview changes nothing), then removes; an online worker is not removed', async () => {
      const { id, token } = await started('dc-gone-1');
      await heartbeat(token);
      expect((await call('DELETE', `/api/v2/admin/workers/${id}`, admin)).statusCode).toBe(409);
      const preview = await call('POST', `/api/v2/admin/workers/${id}/revoke?preview=true`, admin);
      expect(preview.json()).toMatchObject({ worker: { state: 'online' }, runs: [] });
      expect((await heartbeat(token)).statusCode).toBe(200);
      const revoked = await call('POST', `/api/v2/admin/workers/${id}/revoke`, admin);
      expect(revoked.json()).toMatchObject({ worker: { state: 'revoked' }, runs: [] });
      expect((await heartbeat(token)).statusCode).toBe(401);
      expect((await call('POST', `/api/v2/admin/workers/${id}/resume`, admin)).statusCode).toBe(
        409,
      );
      expect((await call('DELETE', `/api/v2/admin/workers/${id}`, admin)).statusCode).toBe(204);
      expect((await call('GET', `/api/v2/admin/workers/${id}`, admin)).statusCode).toBe(404);
      const removed = (await listAudit(db(), { action: 'worker.remove' })).entries[0];
      expect(removed?.object).toMatchObject({ type: 'worker', id, name: 'dc-gone-1' });
      const revokes = (await listAudit(db(), { action: 'worker.revoke' })).entries;
      expect(revokes.filter((e) => e.object.id === id && e.result === 'ok')).toHaveLength(1);
    });

    it('tells the administrators of a worker offline for 10 minutes, once per outage', async () => {
      const { id, token } = await started('dc-quiet-1');
      await heartbeat(token);
      const notifier = new Notifier(
        db(),
        [],
        createLogger({ level: 'error', format: 'json', write: () => undefined }),
        { keepDays: 30 },
      );
      const tell = async (at: Date) => {
        for (const w of await registry.offlineDue(at)) notifier.workerOffline(w);
        await notifier.idle();
      };
      const told = () =>
        db()
          .selectFrom('notification')
          .select(['recipient', 'message_json as subject'])
          .where('event', '=', 'worker.offline')
          .execute();
      await tell(later(OFFLINE_ALERT_MS - 60_000));
      expect(await told()).toHaveLength(0);
      await tell(later(OFFLINE_ALERT_MS + 60_000));
      await tell(later(OFFLINE_ALERT_MS + 120_000));
      const once = await told();
      expect(once.filter((n) => n.subject.includes('dc-quiet-1'))).toHaveLength(1);
      expect(once[0]?.recipient).toBe('dana');
      // Back, then silent again: a new outage is told again.
      await heartbeat(token);
      await tell(later(2 * OFFLINE_ALERT_MS + 60_000));
      expect((await told()).filter((n) => n.subject.includes('dc-quiet-1'))).toHaveLength(2);
      await notifier.stop();
      await registry.revoke(id);
    });

    it('counts workers by state and their slots in /metrics', async () => {
      const metrics = new Metrics({
        db: db(),
        version: VERSION,
        designer: '1.4.0',
        workers: () => registry.list(),
      });
      const text = await metrics.registry.metrics();
      expect(text).toMatch(/afs_workers\{state="online"\} [1-9]/);
      expect(text).toMatch(/afs_workers\{state="revoked"\} [1-9]/);
      expect(text).toContain('afs_worker_slots{worker="server",used="false"} 3');
      expect(text).not.toContain('worker="dc-quiet-1"');
    });

    it('records each change in the audit log, and never a token', async () => {
      const actions = new Set(
        (await listAudit(db(), { limit: 1000 })).entries.map((e) => e.action),
      );
      for (const action of [
        'worker.register',
        'worker.registered',
        'worker.change',
        'worker.drain',
        'worker.resume',
        'worker.revoke',
        'worker.token-rotate',
        'worker.remove',
      ])
        expect([...actions], action).toContain(action);
      const registered = (await listAudit(db(), { action: 'worker.registered' })).entries[0];
      expect(registered?.detail).toMatchObject({ version: VERSION, engine: 'docker 27.3' });
      const all = JSON.stringify((await listAudit(db(), { limit: 1000 })).entries);
      expect(all).not.toMatch(/afs[rw]_[A-Za-z0-9_-]{20}/);
      // Nor are tokens kept: only their hashes.
      const rows = JSON.stringify(await db().selectFrom('worker').selectAll().execute());
      expect(rows).not.toMatch(/afs[rw]_/);
    });

    it('AFS-473: a revoked worker started again and again locks nobody out behind its address', async () => {
      const good = await started('dc-shared-1');
      const revoked = await started('dc-shared-2');
      await registry.revoke(revoked.id);
      // It always hears that its token is not valid: that is what stops it.
      for (let i = 0; i < 35; i++)
        expect((await heartbeat(revoked.token)).statusCode, `call ${i}`).toBe(401);
      expect((await heartbeat(good.token)).statusCode).toBe(200);
      // Nor is a new worker kept from registering.
      await started('dc-shared-3');
      // Guessing is still slowed: no token at all, and a wrong registration.
      expect((await heartbeat('guess')).statusCode).toBe(429);
      expect((await registerAs(`afsr_${'x'.repeat(43)}`)).statusCode).toBe(429);
      expect((await heartbeat(good.token)).statusCode).toBe(200);
    });
  });
}
