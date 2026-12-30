// AFS-493: who chose what a run does does not decide its approvals, though somebody else is its
// launcher: a schedule and a signed link launch as whoever made them, and other people may change
// them or the operation they run. The run itself is not played: it is put at its approval.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGrant } from '../../src/server/access/grants';
import { createActionToken } from '../../src/server/actions/store';
import { buildApp } from '../../src/server/app';
import { createToken } from '../../src/server/auth/tokens';
import { createGroup, createUser, setMembers } from '../../src/server/auth/users';
import type { Config } from '../../src/server/config';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate, migrateTo } from '../../src/server/db/migrations';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { createLogger } from '../../src/server/log';
import { approverContacts } from '../../src/server/notify/recipients';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { Schedules } from '../../src/server/schedules/schedules';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { type TestRepo, testRepo } from './helpers/repo';

const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const FLOW = readFileSync(join(__dirname, '../fixtures/approval.flow.yaml'), 'utf8');
const GATE = '01JCRBN0000000000000000003';
const root = mkdtempSync(join(tmpdir(), 'afs-self-approval-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const postgres = process.env.AFS_TEST_POSTGRES_URL;
const databases: [string, Config['database'] | undefined][] = [
  ['SQLite', { kind: 'sqlite', file: ':memory:' }],
  ['PostgreSQL', postgres ? { kind: 'postgres', url: postgres } : undefined],
];

for (const [name, config] of databases) {
  describe.skipIf(!config)(`the self-approval ban on ${name}`, () => {
    let database: Database;
    let app: FastifyInstance;
    let schedules: Schedules;
    let source: TestRepo;
    let project: string;
    let workspace: string;
    let operation: string;
    const tokens: Record<string, string> = {};
    const ids: Record<string, string> = {};
    const db = () => database.db;
    const call = (who: string, method: string, url: string, payload?: object) =>
      app.inject({
        method: method as 'GET',
        url: `/api/v2${url}`,
        headers: { authorization: `Bearer ${tokens[who]}` },
        ...(payload ? { payload } : {}),
      });
    const nightly = async (who: string, name: string) => {
      const made = await call(who, 'POST', `/operations/${operation}/schedules`, {
        name,
        kind: 'cron',
        cron: '0 3 * * *',
        mode: 'real',
        inputs: { devices: 'fw-edge-01' },
      });
      expect(made.statusCode, made.body).toBe(201);
      return made.json().id as string;
    };
    /** Puts a run at its approval, as a worker leaves it. */
    const wait = async (run: string) => {
      await db().updateTable('run').set({ state: 'waiting' }).where('id', '=', run).execute();
      await db()
        .insertInto('run_gate')
        .values({
          id: `gate-${run}`,
          run_id: run,
          node_id: GATE,
          node_key: 'gate',
          title: 'Approve the change',
          segment: 'start',
          status: 'waiting',
          carried_json: '{}',
          deadline: null,
          approval_json: JSON.stringify({ approvers: ['change-board'] }),
          decided_by: null,
          decided_at: null,
          comment: null,
          created_at: new Date().toISOString(),
          evidence_json: 'null',
        })
        .execute();
      return run;
    };
    /** Fires a schedule now; resolves with its run, waiting at the approval. */
    const fire = async (schedule: string) => {
      await db()
        .updateTable('schedule')
        .set({ next_at: new Date(Date.now() - 1000).toISOString() })
        .where('id', '=', schedule)
        .execute();
      await schedules.tick();
      const s = await schedules.get(schedule);
      expect(s?.last).toMatchObject({ result: 'ok' });
      return wait(s?.last?.run as string);
    };
    const approve = (who: string, run: string) =>
      call(who, 'POST', `/runs/${run}/approvals/${GATE}`, { decision: 'approved' });
    const end = (run: string) =>
      db().updateTable('run').set({ state: 'succeeded' }).where('id', '=', run).execute();

    beforeAll(async () => {
      if (!config) return;
      database = openDatabase(config);
      await migrate(database.db as never);
      await emptyWorkspaces(db());
      await emptyPeople(db());
      const log = createLogger({ level: 'silent', format: 'json', write: () => undefined });
      const git = new Git({ reposDir: join(root, `repos-${name}`), allowLocal: true });
      const sync = new ProjectSync(db(), git, log);
      source = testRepo({
        'flows/change.flow.yaml': FLOW,
        'inventory/hosts.yaml': 'all:\n  hosts:\n    fw-edge-01: {}\n    fw-edge-02: {}\n',
      });
      workspace = (await createWorkspace(db(), { key: 'net', name: 'Network' })).id;
      project = (
        await createProject(
          db(),
          workspace,
          { key: 'edge', name: 'Edge', gitUrl: source.dir, pollSeconds: 0 },
          true,
        )
      ).id;
      await sync.sync(project);
      operation = (
        await new LaunchConfigs(db(), git).create(project, {
          name: 'Change',
          flowFile: 'flows/change.flow.yaml',
          inventory: 'inventory/hosts.yaml',
          inputs: { devices: ['fw-edge-01'] },
          mode: 'real',
        })
      ).id;
      // dana administers; pat and sam may change operations and are on the change board; ci is a
      // service account.
      for (const login of ['dana', 'pat', 'sam', 'ci']) {
        const service = login === 'ci';
        const user = await createUser(db(), {
          login,
          name: login.toUpperCase(),
          ...(service ? { service } : { password: 'x'.repeat(12), admin: login === 'dana' }),
        });
        ids[login] = user.id;
        tokens[login] = (await createToken(db(), user.id, { name: 't' })).token;
      }
      const board = await createGroup(db(), { name: 'change-board' });
      await setMembers(db(), board.id, [ids.pat as string, ids.sam as string]);
      await createGrant(db(), workspace, { group: 'change-board', level: 'approve' }, 'dana');
      for (const user of ['pat', 'sam', 'ci'])
        await createGrant(db(), workspace, { user, level: 'rw' }, 'dana');
      const queue = new RunQueue(db(), database.kind, key, { maxRuns: 9, perProject: 9 });
      schedules = new Schedules({ db: db(), git, sync, queue, log });
      app = buildApp({
        log,
        database,
        instance: 'test',
        masterKey: key,
        runs: queue,
        projects: { git, sync, allowLocal: true },
        schedules,
      });
    });
    afterAll(async () => {
      await app?.close();
      await database?.close();
      source?.remove();
    });

    it('who changed the devices of an administrator’s schedule does not approve its run', async () => {
      const id = await nightly('dana', 'Nightly');
      const changed = await call('pat', 'PATCH', `/operations/${operation}/schedules/${id}`, {
        inputs: { devices: 'fw-edge-02' },
      });
      expect(changed.statusCode, changed.body).toBe(200);
      const run = await fire(id);
      const no = await approve('pat', run);
      expect(no.statusCode).toBe(403);
      expect(no.json().message).toBe(
        'You changed the schedule this run comes from, so others decide its approvals (only an administrator can change that). SAM (change-board) decides it',
      );
      // Everyone who may decide reads who chose it, and that person is not among those asked.
      const [listed] = (await call('sam', 'GET', '/approvals')).json();
      expect(listed).toMatchObject({
        requestedBy: 'dana',
        changedBy: [{ login: 'pat', name: 'PAT', what: 'schedule' }],
        mayDecide: true,
        gate: { deciders: ['SAM (change-board)'] },
        // AFS-571: that a schedule started it, not dana by hand.
        schedule: 'Nightly',
      });
      expect((await call('sam', 'GET', `/runs/${run}/approvals`)).json()[0].schedule).toBe(
        'Nightly',
      );
      expect((await call('pat', 'GET', '/approvals')).json()[0]).toMatchObject({
        mayDecide: false,
      });
      // Nor the schedule's owner, as before; somebody else may.
      expect((await approve('dana', run)).statusCode).toBe(403);
      expect((await approve('sam', run)).statusCode).toBe(200);
      await end(run);

      // Another person changing something else does not take the devices off pat.
      const other = await call('sam', 'PATCH', `/operations/${operation}/schedules/${id}`, {
        cron: '0 4 * * *',
      });
      expect(other.statusCode).toBe(200);
      const next = await fire(id);
      expect((await approve('pat', next)).statusCode).toBe(403);
      expect((await approve('sam', next)).statusCode).toBe(403);
      await end(next);
      // Its owner setting both again: they are the owner's now.
      for (const inputs of [{ devices: 'fw-edge-01' }, { devices: 'fw-edge-02' }])
        await call('dana', 'PATCH', `/operations/${operation}/schedules/${id}`, {
          inputs,
          cron: inputs.devices === 'fw-edge-01' ? '0 5 * * *' : '0 3 * * *',
        });
      const last = await fire(id);
      expect((await approve('pat', last)).statusCode).toBe(200);
      await end(last);
    });

    it('says when nobody can decide, before the launch and at the approval (AFS-571)', async () => {
      const form = async (who: string) =>
        (await call(who, 'GET', `/operations/${operation}/form?mode=real`)).json().approvals[0];
      expect((await form('dana')).nobodyDecides).toBeUndefined();
      const run = await fire(await nightly('dana', 'Alone'));
      const seen = async (who: string) =>
        (await call(who, 'GET', '/approvals')).json()[0].gate.nobodyDecides;
      expect(await seen('dana')).toBeUndefined();
      const others = (disabled: number) =>
        db()
          .updateTable('user_account')
          .set({ disabled })
          .where('id', 'in', [ids.pat as string, ids.sam as string])
          .execute();
      await others(1);
      try {
        // The only administrator launched it: nobody is left. The way to the setting is hers.
        expect((await form('dana')).nobodyDecides).toEqual({ accessPage: '/w/net/-/access' });
        expect(await seen('dana')).toEqual({ accessPage: '/w/net/-/access' });
        // Somebody else's launch the administrator can decide.
        expect((await form('ci')).nobodyDecides).toBeUndefined();
        // With the setting on she decides her own.
        await db()
          .updateTable('workspace')
          .set({ self_approve: 1 })
          .where('id', '=', workspace)
          .execute();
        expect((await form('dana')).nobodyDecides).toBeUndefined();
        expect(await seen('dana')).toBeUndefined();
      } finally {
        await others(0);
        await db()
          .updateTable('workspace')
          .set({ self_approve: 0 })
          .where('id', '=', workspace)
          .execute();
        await end(run);
      }
    });

    it('a new name, a pause, or a change after the run was launched bans nobody', async () => {
      const id = await nightly('dana', 'Weekly');
      const change = (body: object) =>
        call('pat', 'PATCH', `/operations/${operation}/schedules/${id}`, body);
      await change({ name: 'Every week' });
      await change({ enabled: false });
      expect(
        (await call('dana', 'PATCH', `/operations/${operation}/schedules/${id}`, { enabled: true }))
          .statusCode,
      ).toBe(200);
      const run = await fire(id);
      await change({ inputs: { devices: 'fw-edge-02' } });
      expect((await approve('pat', run)).statusCode).toBe(200);
      await end(run);
    });

    it('whoever made a schedule stays behind it when a service account owns it', async () => {
      const id = await nightly('pat', 'Handed on');
      const handed = await call('dana', 'PATCH', `/operations/${operation}/schedules/${id}`, {
        owner: ids.ci,
      });
      expect(handed.statusCode, handed.body).toBe(200);
      const run = await fire(id);
      expect((await approve('pat', run)).statusCode).toBe(403);
      expect((await approve('sam', run)).statusCode).toBe(200);
      await end(run);
      // Run again by somebody else: still what pat chose.
      const { expect: seen } = (
        await call('dana', 'POST', `/runs/${run}/relaunch/check`, {})
      ).json();
      const again = await call('dana', 'POST', `/runs/${run}/relaunch`, { expect: seen });
      expect(again.statusCode, again.body).toBe(201);
      await wait(again.json().id);
      expect((await approve('pat', again.json().id)).statusCode).toBe(403);
      await end(again.json().id);
    });

    it('who changed the operation after it was scheduled does not approve its run', async () => {
      const id = await nightly('dana', 'By the operation');
      await db().updateTable('schedule').set({ inputs_json: '{}' }).where('id', '=', id).execute();
      const before = await fire(id);
      // Made and set up before the schedule: that is no ban.
      expect((await approve('pat', before)).statusCode).toBe(200);
      await end(before);
      const change = (body: object) => call('pat', 'PATCH', `/operations/${operation}`, body);
      expect((await change({ description: 'Words only' })).statusCode).toBe(200);
      const words = await fire(id);
      expect((await approve('pat', words)).statusCode).toBe(200);
      await end(words);
      expect((await change({ inputs: { devices: ['fw-edge-02'] } })).statusCode).toBe(200);
      const run = await fire(id);
      const no = await approve('pat', run);
      expect(no.statusCode).toBe(403);
      expect(no.json().message).toMatch(/^You changed the operation this run is of/);
      // Nor are they asked to.
      const contacts = await approverContacts(
        db(),
        { workspace, project, flowFile: 'flows/change.flow.yaml' },
        [ids.dana as string, ids.pat as string],
      );
      expect(contacts.map((c) => c.label)).toEqual(['sam']);
      await end(run);
    });

    it('a signed link says so, and who changed the operation since does not approve', async () => {
      const publish = (who: string, devices: string) =>
        call(who, 'PUT', `/operations/${operation}/publication`, {
          title: 'Change the edge',
          summary: 'Applies the change once it is approved',
          asked: [{ name: 'devices', label: 'Devices', start: devices }],
          mode: 'real',
        });
      const made = await publish('dana', 'fw-edge-01');
      expect(made.statusCode, made.body).toBeLessThan(300);
      const { token } = await createActionToken(db(), operation, 'Monitoring', {
        id: ids.dana as string,
        login: 'dana',
      });
      const start = async () => {
        const byLink = (path: string, payload: object) =>
          app.inject({
            method: 'POST',
            url: `/api/v2/operations/published/${operation}/${path}`,
            headers: { authorization: `Bearer ${token}` },
            payload,
          });
        const inputs = { devices: 'fw-edge-01' };
        const checked = await byLink('check', { inputs });
        const r = await byLink('run', { inputs, expect: checked.json().expect });
        expect(r.statusCode, r.body).toBe(201);
        return wait(r.json().id);
      };
      const first = await start();
      const waiting = (await call('sam', 'GET', '/approvals')).json();
      expect(waiting.find((a: { run: { id: string } }) => a.run.id === first)).toMatchObject({
        requestedBy: 'dana',
        signedLink: 'Monitoring',
      });
      expect((await approve('pat', first)).statusCode).toBe(200);
      await end(first);
      const changed = await publish('pat', 'fw-edge-02');
      expect(changed.statusCode, changed.body).toBe(200);
      const second = await start();
      expect((await approve('pat', second)).statusCode).toBe(403);
      expect((await approve('sam', second)).statusCode).toBe(200);
      await end(second);
    });

    it('AFS-533: who removed the published form does not approve what its schedules run', async () => {
      const id = await nightly('dana', 'After the form');
      const before = await fire(id);
      expect((await approve('sam', before)).statusCode).toBe(200);
      await end(before);
      // The device scope went with the form.
      const gone = await call('sam', 'DELETE', `/operations/${operation}/publication`);
      expect(gone.statusCode, gone.body).toBe(204);
      const run = await fire(id);
      const no = await approve('sam', run);
      expect(no.statusCode).toBe(403);
      expect(no.json().message).toMatch(/^You changed the operation this run is of/);
      expect((await approve('pat', run)).statusCode).toBe(200);
      await end(run);
    });
  });
}

describe('schedules changed before the server kept who changed them (0071)', () => {
  it('takes who from the audit log', async () => {
    const database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    const old = database.db as unknown as Kysely<Record<string, Record<string, unknown>>>;
    try {
      await migrateTo(database.db as never, '0067_api_v1_use');
      await createUser(database.db, { login: 'dana', name: 'Dana', password: 'x'.repeat(12) });
      await old
        .insertInto('schedule')
        .values({
          id: 's1',
          config_id: 'c1',
          name: 'Nightly',
          kind: 'cron',
          cron: '0 3 * * *',
          timezone: 'UTC',
          enabled: 1,
          inputs_json: '{"devices":"fw-edge-02"}',
          missed: 'once',
          overlap: 'skip',
          owner_id: 'x',
          owner_login: 'dana',
          created_by: 'dana',
          created_at: '2026-11-01T09:00:00.000Z',
          updated_at: '2026-11-02T09:00:00.000Z',
        })
        .execute();
      const entry = (id: string, detail: object, result = 'ok') => ({
        id,
        at: `2026-11-02T09:00:0${id}.000Z`,
        actor_id: 'pat-id',
        actor_login: 'pat',
        source: 'ui',
        action: 'schedule.change',
        object_type: 'schedule',
        object_id: 's1',
        result,
        detail_json: JSON.stringify(detail),
      });
      await old
        .insertInto('audit_entry')
        .values([
          entry('1', { changed: ['name', 'inputs'] }),
          entry('2', { changed: ['mode'] }, 'refused'),
          entry('3', { changed: ['enabled'], why: 'Its flow was deleted' }),
        ])
        .execute();
      await migrate(database.db as never);
      const kept = await database.db
        .selectFrom('setting_change')
        .select(['kind', 'object_id', 'setting', 'login'])
        .orderBy('setting')
        .execute();
      expect(kept).toEqual([
        { kind: 'schedule', object_id: 's1', setting: 'inputs.devices', login: 'pat' },
        { kind: 'schedule', object_id: 's1', setting: 'made', login: 'dana' },
      ]);
    } finally {
      await database.close();
    }
  });
});
