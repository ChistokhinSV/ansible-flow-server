// R6T7: an operation published at one commit, a year later: who runs which commit, who may run a
// run again, a start value the flow no longer has, a flow that moved, and what a save leaves behind.
// On both databases (PostgreSQL when AFS_TEST_POSTGRES_URL is set).
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { createUser } from '../../src/server/auth/users';
import type { Config } from '../../src/server/config';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { Schedules } from '../../src/server/schedules/schedules';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { grant } from './helpers/grant';

const root = mkdtempSync(join(tmpdir(), 'afs-pin-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const PASSWORD = 'correct horse battery staple';
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const FLOW = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8')
  .replace('  key: hello', '  key: rules')
  .replace('    devices:', '    site:\n      type: string\n      default: lab\n    devices:');
const FILE = 'flows/rules/rules.flow.yaml';
const ONE = { devices: 'fw-01' };
const PING = '01M6GPM979RJPCDJ0XFF22GBSV';
const DONE = '01M6GPM95RHBYFR7H44Z8GD2HC';
const STOPPED = '01M6GPM9CA039FX7GVNYTH6JEP';
/** fw-02 failed at the first step. */
const VIEW = {
  id: 'r',
  mode: 'real',
  state: 'done',
  rc: 2,
  startedAt: '2026-11-23T10:00:00Z',
  summary: {
    hosts: ['fw-01', 'fw-02'],
    nodes: {
      [PING]: { ok_hosts: ['fw-01'], failed_hosts: ['fw-02'] },
      [DONE]: { in: ['fw-01'] },
      [STOPPED]: { in: ['fw-02'] },
    },
    outcome: { 'fw-02': 'Ended at Stopped' },
    failures: [],
    unreachable: [],
    stoppedEarly: false,
    timings: { [PING]: { start: 1, end: 2 } },
    problems: { [PING]: { 'fw-02': { task: '[ping] Ping', status: 'failed', msg: 'no answer' } } },
  },
};

const postgres = process.env.AFS_TEST_POSTGRES_URL;
const databases: [string, Config['database'] | undefined][] = [
  ['SQLite', { kind: 'sqlite', file: ':memory:' }],
  ['PostgreSQL', postgres ? { kind: 'postgres', url: postgres } : undefined],
];

for (const [name, dbConfig] of databases) {
  describe.skipIf(!dbConfig)(`an operation published at a commit, on ${name}`, () => {
    let database: Database;
    let app: FastifyInstance;
    let queue: RunQueue;
    let schedules: Schedules;
    let project: string;
    let op: string;
    /** The published commit, and the unreviewed one after it. */
    let reviewed: string;
    let newest: string;
    const cookies: Record<string, string> = {};

    /** dana changes everything, olga is operator, mia sees the project and was given the form. */
    const call = async (
      who: string,
      method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
      url: string,
      body?: unknown,
    ) => {
      const r = await app.inject({
        method,
        url: `/api/v2${url}`,
        headers: {
          cookie: cookies[who] ?? '',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
      });
      // biome-ignore lint/suspicious/noExplicitAny: answers of many routes, read by the tests
      return { status: r.statusCode, body: (r.body ? JSON.parse(r.body) : {}) as any };
    };
    const save = async (changes: object[], more: object = {}) => {
      const r = await call('dana', 'POST', `/projects/${project}/files`, { changes, ...more });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body;
    };
    const operation = async (more: object = {}) => {
      const r = await call('dana', 'POST', `/projects/${project}/operations`, {
        name: 'Firewall rules',
        flowFile: FILE,
        mode: 'real',
        inventory: 'inventory/hosts.ini',
        inputs: { devices: ['fw-01'] },
        ...more,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.id as string;
    };
    const publish = async (id: string, more: object = {}) => {
      const r = await call('dana', 'PUT', `/operations/${id}/publication`, {
        title: 'Monthly rules',
        summary: 'Puts the reviewed rules on the firewalls.',
        asked: [{ name: 'devices', label: 'Firewalls' }],
        mode: 'real',
        ...more,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body;
    };
    /** Runs the published form as this person's page does. */
    const runForm = async (who: string, id: string, devices = 'fw-01, fw-02') => {
      const form = await call(who, 'GET', `/operations/published/${id}`);
      const r = await call(who, 'POST', `/operations/published/${id}/run`, {
        inputs: { devices },
        seen: form.body.seen,
        again: true,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.run?.id ?? r.body.id;
    };
    const end = async (id: string) => {
      let job = await queue.claim('w');
      while (job && job.run.id !== id) {
        await queue.finish(job.run.id, job.token, 'failed');
        job = await queue.claim('w');
      }
      await queue.finish(id, job?.token as string, 'failed', 'x', new Date(), VIEW);
      return id;
    };
    const commitOf = async (id: string) => (await queue.get(id))?.commit;

    beforeAll(async () => {
      if (!dbConfig) return;
      database = openDatabase(dbConfig);
      await migrate(database.db as never);
      await emptyWorkspaces(database.db);
      await emptyPeople(database.db);
      const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
      const git = new Git({ reposDir: join(root, `repos-${name}`), allowLocal: true });
      const sync = new ProjectSync(database.db, git, log);
      queue = new RunQueue(database.db, database.kind, key, { maxRuns: 50, perProject: 50 });
      schedules = new Schedules({ db: database.db, git, sync, queue, log });
      app = buildApp({
        log,
        database,
        instance: 'test',
        masterKey: key,
        runs: queue,
        projects: { git, sync, allowLocal: true },
        schedules,
      });
      for (const login of ['dana', 'olga', 'mia']) {
        await createUser(database.db, {
          login,
          name: `${login} Whitfield`,
          password: PASSWORD,
          admin: login === 'dana',
        });
        const reply = await app.inject({
          method: 'POST',
          url: '/api/v2/session',
          payload: { login, password: PASSWORD },
        });
        cookies[login] =
          /afs_session=[^;]*/.exec([reply.headers['set-cookie']].flat().join(';'))?.[0] ?? '';
      }
      await call('dana', 'POST', '/workspaces', { key: 'net', name: 'Network' });
      await grant(database.db, 'net', 'olga', 'operator');
      await grant(database.db, 'net', 'mia', 'ro');
      project = (
        await call('dana', 'POST', '/workspaces/net/projects', {
          key: 'fw',
          name: 'Firewalls',
          sample: 'hello',
        })
      ).body.id;
      await save([
        { op: 'write', path: FILE, text: FLOW },
        { op: 'write', path: 'inventory/hosts.ini', text: '[firewalls]\nfw-01\nfw-02\n' },
      ]);
      op = await operation();
      reviewed = (await publish(op)).publication?.commit;
      reviewed ??= (await call('dana', 'GET', `/operations/${op}/publication`)).body.publication
        .commit;
      await call('dana', 'POST', `/operations/${op}/publication/grants`, { user: 'mia' });
      newest = (await save([{ op: 'write', path: 'NOTES.md', text: 'work in progress\n' }])).commit;
      expect(reviewed).toMatch(/^[0-9a-f]{40}$/);
      expect(newest).not.toBe(reviewed);
    });
    afterAll(async () => {
      await app?.close();
      await database?.close();
    });

    it('its runs are run again, all or the failed hosts, by who may run it (AFS-570)', async () => {
      const first = await end(await runForm('olga', op));
      expect(await commitOf(first)).toBe(reviewed);
      const may = (await call('olga', 'GET', `/runs/${first}/relaunch`)).body.may;
      expect(may).toMatchObject({ again: true, change: true, commit: true });
      const failed = await call('olga', 'POST', `/runs/${first}/relaunch`, { hosts: 'not-ok' });
      expect(failed.status, JSON.stringify(failed.body)).toBe(201);
      expect(await commitOf(failed.body.id)).toBe(reviewed);
      await end(failed.body.id);
      // Who has only the form too, as the form runs it.
      expect((await call('mia', 'GET', `/runs/${first}/relaunch`)).body.may).toMatchObject({
        again: true,
        change: false,
        debug: false,
      });
      const mias = await call('mia', 'POST', `/runs/${first}/relaunch`, { hosts: 'not-ok' });
      expect(mias.status, JSON.stringify(mias.body)).toBe(201);
      await end(mias.body.id);
      for (const more of [{ mode: 'check' }, { commit: 'newest' }, { step: { every: true } }])
        expect((await call('mia', 'POST', `/runs/${first}/relaunch`, more)).status).toBe(403);
    });

    it('a commit it was published at before: its failed hosts run again, one it never was does not (AFS-570)', async () => {
      const id = await operation({ name: 'Older pin' });
      await publish(id);
      const pin = (await call('dana', 'GET', `/operations/${id}/publication`)).body.publication
        .commit;
      const form = await end(await runForm('olga', id));
      const tab = (await call('olga', 'POST', `/operations/${id}/launch`, { inputs: ONE })).body.id;
      await end(tab);
      const next = (await save([{ op: 'write', path: 'NOTES.md', text: 'reviewed too\n' }])).commit;
      const danas = (await call('dana', 'POST', `/operations/${id}/launch`, {})).body.id;
      expect(await commitOf(danas)).toBe(next);
      await end(danas);
      const wip = await call('olga', 'POST', `/runs/${danas}/relaunch`, {});
      expect(wip.status).toBe(403);
      expect(wip.body.message).toContain('never published at');
      expect((await call('olga', 'GET', `/runs/${danas}/relaunch`)).body.may).toMatchObject({
        again: false,
        why: expect.stringContaining(`"Monthly rules" was never published at`),
      });
      const moved = await call('dana', 'POST', `/operations/${id}/publication/update`, {
        to: next,
      });
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      for (const run of [form, tab]) {
        const again = await call('olga', 'POST', `/runs/${run}/relaunch`, { hosts: 'not-ok' });
        expect(again.status, JSON.stringify(again.body)).toBe(201);
        expect(await commitOf(again.body.id)).toBe(pin);
        await end(again.body.id);
        const third = await call('olga', 'POST', `/runs/${again.body.id}/relaunch`, {
          hosts: ['fw-02'],
        });
        expect(third.status, JSON.stringify(third.body)).toBe(201);
        await end(third.body.id);
        // AFS-570: no more than that: not all of it, not a host that went well, no other mode.
        expect((await call('olga', 'GET', `/runs/${run}/relaunch`)).body.may).toMatchObject({
          again: false,
          failed: true,
          debug: false,
          why: expect.stringContaining('only the hosts that did not go well'),
        });
        for (const more of [{}, { hosts: ['fw-01'] }, { hosts: 'not-ok', mode: 'check' }])
          expect((await call('olga', 'POST', `/runs/${run}/relaunch`, more)).status).toBe(403);
      }
      // Nor launched with other values or devices, by the API either.
      for (const commit of [pin, pin.slice(0, 9)])
        expect(
          (await call('olga', 'POST', `/operations/${id}/launch`, { commit, inputs: ONE })).status,
        ).toBe(403);
      expect((await call('olga', 'GET', `/operations/${id}/hosts?commit=${pin}`)).status).toBe(403);
      const wipNow = (await save([{ op: 'write', path: 'NOTES.md', text: 'wip\n' }])).commit;
      const never = await call('olga', 'POST', `/operations/${id}/launch`, { commit: wipNow });
      expect(never.status).toBe(403);
      // The same once it is published no more.
      expect((await call('dana', 'DELETE', `/operations/${id}/publication`)).status).toBeLessThan(
        300,
      );
      expect((await call('olga', 'POST', `/runs/${form}/relaunch`, {})).status).toBe(403);
      const off = await call('olga', 'POST', `/runs/${form}/relaunch`, { hosts: 'not-ok' });
      expect(off.status, JSON.stringify(off.body)).toBe(201);
      expect(await commitOf(off.body.id)).toBe(pin);
      await end(off.body.id);
    });

    it('who may not change the flow launches the published commit, who may takes the newest (AFS-570)', async () => {
      const head = (await call('dana', 'GET', `/operations/${op}/form`)).body;
      expect(head.commit).not.toBe(reviewed);
      expect(head.published).toEqual({ title: 'Monthly rules', commit: reviewed });
      const form = (await call('olga', 'GET', `/operations/${op}/form`)).body;
      expect(form).toMatchObject({ commit: reviewed, published: { commit: reviewed } });
      const check = await call('olga', 'POST', `/operations/${op}/check`, { inputs: ONE });
      expect(check.body.plan.commit).toBe(reviewed);
      const ran = await call('olga', 'POST', `/operations/${op}/launch`, { inputs: ONE });
      expect(ran.status, JSON.stringify(ran.body)).toBe(201);
      expect(await commitOf(ran.body.id)).toBe(reviewed);
      for (const more of [{ ref: 'main' }, { commit: head.commit }])
        expect((await call('olga', 'POST', `/operations/${op}/launch`, more)).status).toBe(403);
      await end(ran.body.id);
      // Run again at the newest commit is the published one to her too.
      const again = await call('olga', 'POST', `/runs/${ran.body.id}/relaunch`, {
        commit: 'newest',
      });
      expect(again.status, JSON.stringify(again.body)).toBe(201);
      expect(await commitOf(again.body.id)).toBe(reviewed);
      await end(again.body.id);
      const danas = await call('dana', 'POST', `/operations/${op}/launch`, {});
      expect(await commitOf(danas.body.id)).toBe(head.commit);
      const pinned = await call('dana', 'POST', `/operations/${op}/launch`, { commit: reviewed });
      expect(await commitOf(pinned.body.id)).toBe(reviewed);
    });

    it("a schedule's run beside a pin: its failed hosts, in its own mode (AFS-570)", async () => {
      const id = await operation({ name: 'Nightly look' });
      await publish(id);
      const next = (await save([{ op: 'write', path: 'NOTES.md', text: 'not reviewed\n' }])).commit;
      const made = await call('dana', 'POST', `/operations/${id}/schedules`, {
        name: 'Look',
        kind: 'once',
        onceAt: new Date(Date.now() + 3_600_000).toISOString(),
        mode: 'check',
        inputs: { devices: ['fw-01', 'fw-02'] },
      });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      await schedules.tick(new Date(Date.now() + 3_700_000));
      const [fired] = (await call('dana', 'GET', `/operations/${id}/schedules`)).body;
      const night = await end(fired.last.run);
      expect(await commitOf(night)).toBe(next);
      const again = (who: string, run: string, body: object) =>
        call(who, 'POST', `/runs/${run}/relaunch`, body);
      const FAILED = { hosts: 'not-ok' };
      for (const body of [{ mode: 'real' }, { ...FAILED, mode: 'real' }, {}, { hosts: ['fw-01'] }])
        expect((await again('olga', night, body)).status, JSON.stringify(body)).toBe(403);
      const failed = await again('olga', night, FAILED);
      expect(failed.status, JSON.stringify(failed.body)).toBe(201);
      expect(await queue.get(failed.body.id)).toMatchObject({ commit: next, mode: 'check' });
      await end(failed.body.id);
      const more = await again('olga', failed.body.id, FAILED);
      expect(more.status, JSON.stringify(more.body)).toBe(201);
      await end(more.body.id);
      // For real is dana's: no schedule made that run, so it is not for olga to repeat.
      const danas = await again('dana', night, { mode: 'real' });
      expect(danas.status, JSON.stringify(danas.body)).toBe(201);
      await end(danas.body.id);
      expect((await again('olga', danas.body.id, FAILED)).status).toBe(403);
      // The newest, to her, is the published commit, and that one she may start for real.
      const newest = await again('olga', night, { commit: 'newest', mode: 'real' });
      expect(newest.status, JSON.stringify(newest.body)).toBe(201);
      expect(await commitOf(newest.body.id)).not.toBe(next);
      await end(newest.body.id);
    });

    describe('a run again is held to the form as it is now (AFS-570)', () => {
      let id: string;
      let run: string;
      const devices = { name: 'devices', label: 'Firewalls' };
      const site = { name: 'site', label: 'Site', choices: ['lab', 'high'] };
      const wide = { asked: [devices, site] };
      const form = async (inputs: object) => {
        const seen = (await call('mia', 'GET', `/operations/published/${id}`)).body.seen;
        const r = await call('mia', 'POST', `/operations/published/${id}/run`, {
          inputs,
          seen,
          again: true,
        });
        expect(r.status, JSON.stringify(r.body)).toBe(201);
        return end(r.body.run?.id ?? r.body.id);
      };
      const again = async (who: string, of: string, body: object = {}) => {
        const r = await call(who, 'POST', `/runs/${of}/relaunch`, body);
        if (r.status === 201) await end(r.body.id);
        return r;
      };
      const FAILED = { hosts: 'not-ok' };
      beforeAll(async () => {
        if (!dbConfig) return;
        const file = 'flows/levels/levels.flow.yaml';
        await save([
          { op: 'write', path: file, text: FLOW.replace('  key: rules', '  key: levels') },
          {
            op: 'write',
            path: 'inventory/groups.ini',
            text: '[edge]\nfw-01\n[core]\nfw-02\n',
          },
        ]);
        id = await operation({
          name: 'Levels',
          flowFile: file,
          inventory: 'inventory/groups.ini',
          inputs: { devices: ['fw-01'], site: 'lab' },
        });
        await publish(id, wide);
        await call('dana', 'POST', `/operations/${id}/publication/grants`, { user: 'mia' });
        run = await form({ devices: 'fw-01, fw-02', site: 'high' });
      });

      it('its choices, groups, number of devices and what it asks', async () => {
        for (const who of ['mia', 'olga'])
          for (const body of [{}, FAILED]) {
            const r = await again(who, run, body);
            expect(r.status, `${who} ${JSON.stringify(r.body)}`).toBe(201);
          }

        const changes: [string, object, string][] = [
          ['choice', { asked: [devices, { ...site, choices: ['lab'] }] }, 'not one of the choices'],
          ['group', { asked: [{ ...devices, group: 'edge' }, site] }, 'not in edge'],
          ['count', { asked: [{ ...devices, max: 1 }, site] }, 'one host'],
          ['not asked', { asked: [devices] }, 'site'],
        ];
        for (const [what, form, words] of changes) {
          await publish(id, form);
          for (const [who, body, status] of [
            ['mia', {}, 403],
            ['mia', FAILED, 403],
            ['olga', {}, 403],
            ['olga', { commit: 'newest' }, 403],
            // Its own failed hosts, as they ran.
            ['olga', FAILED, 201],
            ['dana', {}, 201],
          ] as const) {
            const r = await again(who, run, body);
            expect(r.status, `${what} ${who} ${JSON.stringify([body, r.body])}`).toBe(status);
            if (status === 403) expect(r.body.message).toContain(words);
          }
          expect((await call('mia', 'GET', `/runs/${run}/relaunch`)).body.may).toMatchObject({
            again: false,
            why: expect.stringContaining(words),
          });
        }
      });

      it('its scope and its mode', async () => {
        // The scope holds everyone who may not change the flow, on their failed hosts too.
        await publish(id, { ...wide, scope: { allow: ['edge'], max: 2 } });
        for (const who of ['mia', 'olga'])
          expect((await again(who, run, FAILED)).body.error).toBe('outside_scope');

        // Check only now: nothing of it runs for real by the form.
        await publish(id, { ...wide, scope: null, mode: 'check' });
        for (const body of [{}, FAILED, { mode: 'check' }])
          expect((await again('mia', run, body)).status).toBe(403);
        const look = await form({ devices: 'fw-01, fw-02', site: 'lab' });
        expect((await again('mia', look)).status).toBe(201);
        const may = async (who: string) =>
          (await call(who, 'GET', `/runs/${look}/relaunch`)).body.may;
        expect(await may('mia')).toMatchObject({ again: true, real: false });
        expect(await may('dana')).not.toHaveProperty('real');
        const danas = await call('dana', 'POST', `/runs/${look}/relaunch`, { mode: 'real' });
        expect(danas.status, JSON.stringify(danas.body)).toBe(201);
        await end(danas.body.id);
        for (const body of [{}, FAILED])
          expect((await again('mia', danas.body.id, body)).status).toBe(403);
      });

      it('the inventory and the start values of its operation', async () => {
        // Another inventory, and another start value for what the form does not ask.
        await publish(id, { asked: [devices], scope: null });
        const plain = await form({ devices: 'fw-01, fw-02' });
        expect((await again('olga', plain)).status).toBe(201);
        await call('dana', 'PATCH', `/operations/${id}`, { inventory: 'inventory/hosts.ini' });
        const other = await again('olga', plain);
        expect(other.status).toBe(403);
        expect(other.body.message).toContain('inventory/hosts.ini now');
        expect((await again('olga', plain, FAILED)).status).toBe(201);
        expect((await again('mia', plain, FAILED)).status).toBe(403);
        await call('dana', 'PATCH', `/operations/${id}`, {
          inventory: 'inventory/groups.ini',
          inputs: { devices: ['fw-01'], site: 'dc' },
        });
        expect((await again('mia', plain)).body.message).toContain('site is not asked');
      });
    });

    it('one not published, or that follows its branch, runs the newest for everyone (AFS-570)', async () => {
      const id = await operation({ name: 'Not published' });
      const head = (await call('dana', 'GET', `/operations/${id}/form`)).body.commit;
      expect((await call('olga', 'GET', `/operations/${id}/form`)).body.commit).toBe(head);
      await publish(id, { follow: true });
      const ran = await call('olga', 'POST', `/operations/${id}/launch`, { inputs: ONE });
      expect(ran.status, JSON.stringify(ran.body)).toBe(201);
      expect(await commitOf(ran.body.id)).toBe(head);
    });

    it('a value kept for an input the flow lost stops every start, until it is moved (AFS-571)', async () => {
      const file = 'flows/site/site.flow.yaml';
      const at = (input: string) =>
        FLOW.replace('  key: rules', '  key: site').replace('    site:', `    ${input}:`);
      await save([{ op: 'write', path: file, text: at('site') }]);
      const kept = { devices: ['fw-01'], site: 'production' };
      const id = await operation({ name: 'Site rules', flowFile: file, inputs: kept });
      await publish(id, { follow: true });
      const night = await call('dana', 'POST', `/operations/${id}/schedules`, {
        name: 'Nightly',
        kind: 'once',
        onceAt: new Date(Date.now() + 3_600_000).toISOString(),
        mode: 'real',
      });
      expect(night.status, JSON.stringify(night.body)).toBe(201);
      const pinned = await operation({ name: 'Pinned site', flowFile: file, inputs: kept });
      await publish(pinned);

      const saved = await save([{ op: 'write', path: file, text: at('location') }]);
      const unused = { operationName: 'Site rules', name: 'site', why: 'gone' };
      expect(saved.unusedValues).toEqual([
        expect.objectContaining({ operationName: 'Pinned site', name: 'site' }),
        expect.objectContaining(unused),
      ]);

      const form = (await call('olga', 'GET', `/operations/${id}/form`)).body;
      expect(form.unused).toEqual([{ name: 'site', why: 'gone' }]);
      const launched = await call('olga', 'POST', `/operations/${id}/launch`, { inputs: ONE });
      expect(launched.status, JSON.stringify(launched.body)).toBe(422);
      expect(launched.body.message).toContain(
        'The operation Site rules keeps a start value for site',
      );
      expect((await call('olga', 'GET', `/operations/published/${id}`)).body.blocked).toContain(
        'start value for site',
      );
      const byForm = await call('olga', 'POST', `/operations/published/${id}/run`, { inputs: ONE });
      expect(byForm.status).toBe(422);
      await schedules.tick(new Date(Date.now() + 3_700_000));
      const [fired] = (await call('dana', 'GET', `/operations/${id}/schedules`)).body;
      expect(fired.last).toMatchObject({
        result: 'failed',
        detail: expect.stringContaining('start value for site'),
      });
      const report = (await call('dana', 'GET', '/upgrade-report')).body;
      expect(report.unusedValues).toContainEqual(
        expect.objectContaining({ ...unused, projectKey: 'fw' }),
      );
      // The published commit still has the input: its form runs on.
      expect(await commitOf(await end(await runForm('olga', pinned)))).not.toBe(saved.commit);

      // Another setting is changed all the same; then the value is moved.
      const renamed = await call('dana', 'PATCH', `/operations/${id}`, { description: 'By night' });
      expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
      const moved = await call('dana', 'PATCH', `/operations/${id}`, {
        inputs: { devices: ['fw-01'], location: 'production' },
      });
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      const ran = await call('olga', 'POST', `/operations/${id}/launch`, { inputs: ONE });
      expect(ran.status, JSON.stringify(ran.body)).toBe(201);
      expect(await queue.inputsOf(ran.body.id)).toMatchObject({ location: 'production' });
      await end(ran.body.id);
    });

    it('a flow and an inventory that moved leave the pinned form working (AFS-570)', async () => {
      const file = 'flows/ntp/ntp.flow.yaml';
      const hosts = 'inventories/fw/hosts.ini';
      await save([
        { op: 'write', path: file, text: FLOW.replace('  key: rules', '  key: ntp') },
        { op: 'write', path: hosts, text: '[firewalls]\nfw-01\nfw-02\n' },
      ]);
      const id = await operation({ name: 'Set NTP', flowFile: file, inventory: hosts });
      await publish(id);
      const pin = (await call('dana', 'GET', `/operations/${id}/publication`)).body.publication
        .commit;
      const moved = await save(
        [
          { op: 'move', from: file, to: 'services/ntp/ntp.flow.yaml' },
          { op: 'move', from: 'inventories/fw', to: 'sites/fw' },
        ],
        { repoint: true },
      );
      expect(moved.repointed).toHaveLength(1);
      expect(moved.stillOn).toContainEqual({ name: 'Set NTP', commit: pin });
      const to = await call('dana', 'PATCH', `/operations/${id}`, {
        inventory: 'sites/fw/hosts.ini',
      });
      expect(to.status, JSON.stringify(to.body)).toBe(200);
      // The branch goes on, with other hosts in it.
      await save([
        { op: 'write', path: 'sites/fw/hosts.ini', text: '[routers]\nr-01\nr-02\nr-03\nr-04\n' },
      ]);

      const run = await end(await runForm('olga', id));
      const was = await queue.get(run);
      expect(was).toMatchObject({ commit: pin, flow: { file }, inventory: hosts });
      const again = await call('olga', 'POST', `/runs/${run}/relaunch`, { hosts: 'not-ok' });
      expect(again.status, JSON.stringify(again.body)).toBe(201);
      await end(again.body.id);
      const head = await call('dana', 'POST', `/operations/${id}/launch`, {
        inputs: { devices: 'r-01' },
      });
      expect(head.status, JSON.stringify(head.body)).toBe(201);
      expect((await queue.get(head.body.id))?.flow.file).toBe('services/ntp/ntp.flow.yaml');
      await end(head.body.id);
    });

    it('an inventory of the same name elsewhere is not taken for the moved one (AFS-570)', async () => {
      const id = await operation({ name: 'Other hosts' });
      await publish(id);
      await save([
        { op: 'delete', path: 'inventory/hosts.ini' },
        { op: 'write', path: 'lab/hosts.ini', text: '[firewalls]\nfw-01\nfw-02\nfw-lab-03\n' },
      ]);
      await call('dana', 'PATCH', `/operations/${id}`, { inventory: 'lab/hosts.ini' });
      const run = await call('olga', 'POST', `/operations/published/${id}/run`, { inputs: ONE });
      expect(run.status).toBe(400);
      await save([
        { op: 'delete', path: 'lab/hosts.ini' },
        { op: 'write', path: 'inventory/hosts.ini', text: '[firewalls]\nfw-01\nfw-02\n' },
      ]);
    });

    it('a save names the pinned operations that read what it changed, and no other (AFS-575)', async () => {
      const file = 'flows/base/base.flow.yaml';
      const role = FLOW.replace('  key: rules', '  key: base').replace(
        'kind: module\n    ref: ansible.builtin.ping',
        'kind: role\n    ref: fw_base',
      );
      expect(role).toContain('ref: fw_base');
      await save([
        { op: 'write', path: file, text: role },
        {
          op: 'write',
          path: 'roles/fw_base/tasks/main.yml',
          text: '- ansible.builtin.template:\n    src: rules.j2\n    dest: /etc/rules\n',
        },
        { op: 'write', path: 'roles/fw_base/templates/rules.j2', text: '{{ rules }}\n' },
        { op: 'write', path: 'roles/other/tasks/main.yml', text: '- ansible.builtin.ping:\n' },
        { op: 'write', path: 'inventory/group_vars/firewalls.yml', text: 'rules: []\n' },
        { op: 'write', path: 'lab/hosts.ini', text: '[firewalls]\nfw-lab-01\n' },
      ]);
      const id = await operation({ name: 'Base rules', flowFile: file });
      await publish(id);
      const named = async (path: string, text = `# ${path}\n`) => {
        const { stillOn } = await save([{ op: 'write', path, text }]);
        return ((stillOn ?? []) as { name: string }[]).some((o) => o.name === 'Base rules');
      };
      expect(await named('inventory/group_vars/firewalls.yml', 'rules: [allow]\n')).toBe(true);
      expect(await named('inventory/hosts.ini', '[firewalls]\nfw-01\nfw-02\nfw-03\n')).toBe(true);
      expect(await named('roles/fw_base/templates/rules.j2')).toBe(true);
      expect(await named('roles/fw_base/defaults/main.yml')).toBe(true);
      expect(await named('ansible.cfg', '[defaults]\n')).toBe(true);
      expect(await named('roles/other/tasks/main.yml')).toBe(false);
      expect(await named('lab/hosts.ini')).toBe(false);
      expect(await named('lab/group_vars/all.yml')).toBe(false);
      expect(await named(FILE, FLOW.replace('default: lab', 'default: dc'))).toBe(false);
      expect(await named('README.md')).toBe(false);
      // Back to what the published commit has: nothing is missing from its runs.
      expect(await named('inventory/group_vars/firewalls.yml', 'rules: []\n')).toBe(false);

      const inventory = await call('dana', 'POST', `/projects/${project}/inventory/changes`, {
        inventory: 'inventory/hosts.ini',
        ops: [{ op: 'add_host', host: 'fw-04', group: 'firewalls' }],
      });
      expect(inventory.status, JSON.stringify(inventory.body)).toBe(201);
      expect(inventory.body.stillOn.map((o: { name: string }) => o.name)).toContain('Base rules');
    });
  });
}
