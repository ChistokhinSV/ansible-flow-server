// Home's inbox (AFS-212, ADR-0039 §9 and §10), on both databases the server supports
// (PostgreSQL when AFS_TEST_POSTGRES_URL is set): what needs a person comes from every workspace
// they may see, each item names its workspace and offers only what their level there allows; a
// workspace they may not see adds nothing; the filter and a token made for one workspace narrow
// it; their own runs that wait for others are said but not counted.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Access, createGrant } from '../../src/server/access/grants';
import { buildApp } from '../../src/server/app';
import { openGate } from '../../src/server/approvals/gates';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import type { Config } from '../../src/server/config';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import type { Inbox, InboxItem } from '../../src/server/inbox/inbox';
import { inboxFor } from '../../src/server/inbox/inbox';
import { markRead, pruneInboxReads } from '../../src/server/inbox/read';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { prepareLaunch, withoutSecrets } from '../../src/server/launch/prepare';
import { createLogger } from '../../src/server/log';
import { inboxLine, inboxText } from '../../src/server/mcp/routes';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace, type Project } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { type TestRepo, testRepo } from './helpers/repo';

const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const FLOW_FILE = 'flows/change.flow.yaml';
const FLOW = readFileSync(join(__dirname, '../fixtures/approval.flow.yaml'), 'utf8');
const root = mkdtempSync(join(tmpdir(), 'afs-inbox-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const postgres = process.env.AFS_TEST_POSTGRES_URL;
const databases: [string, Config['database'] | undefined][] = [
  ['SQLite', { kind: 'sqlite', file: ':memory:' }],
  ['PostgreSQL', postgres ? { kind: 'postgres', url: postgres } : undefined],
];

const where = (items: InboxItem[]) =>
  items.map((i) => `${i.kind} ${i.workspace?.key ?? 'server'} ${i.verbs.join(',')}`).sort();

for (const [name, config] of databases) {
  describe.skipIf(!config)(`the inbox on ${name}`, () => {
    let database: Database;
    let app: FastifyInstance;
    let source: TestRepo;
    let sync: ProjectSync;
    let git: Git;
    let queue: RunQueue;
    const projects: Record<string, Project> = {};
    const configs: Record<string, string> = {};
    const ids: Record<string, string> = {};
    const tokens: Record<string, string> = {};
    const db = () => database.db;

    const launch = async (where: string, by: string) => {
      const c = (await new LaunchConfigs(db(), git).get(configs[where] as string)) as NonNullable<
        Awaited<ReturnType<LaunchConfigs['get']>>
      >;
      const prepared = await prepareLaunch({ db: db(), git: git, sync }, c, {});
      if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
      return queue.enqueue(
        prepared.launch,
        withoutSecrets(prepared.launch, prepared.form.fields).inputs,
        { id: ids[by] as string, login: by },
        'Change',
      );
    };
    const failed = async (where: string, by: string) => {
      const run = await launch(where, by);
      await db()
        .updateTable('run')
        .set({
          state: 'failed',
          ended_at: new Date().toISOString(),
          error: 'fw-01 did not answer',
        })
        .where('id', '=', run.id)
        .execute();
      return run;
    };
    const waiting = async (where: string, by: string) => {
      const run = await launch(where, by);
      await db().updateTable('run').set({ state: 'waiting' }).where('id', '=', run.id).execute();
      await openGate(db(), {
        run: run.id,
        node: { id: '01JCRBN0000000000000000003', key: 'gate', title: 'Approve the change' },
        segment: 'start',
        carried: {},
      });
      return run;
    };
    const read = async (who: string, items: { kind: string; id: string }[]) => {
      const reply = await app.inject({
        method: 'POST',
        url: '/api/v2/inbox/read',
        headers: { authorization: `Bearer ${tokens[who]}` },
        payload: { items },
      });
      return { status: reply.statusCode, body: reply.json() as { read: number; ignored: number } };
    };
    const inbox = async (who: string, query = '') => {
      const reply = await app.inject({
        method: 'GET',
        url: `/api/v2/inbox${query}`,
        headers: { authorization: `Bearer ${tokens[who]}` },
      });
      return { status: reply.statusCode, body: reply.json() as Inbox & { error?: string } };
    };

    beforeAll(async () => {
      if (!config) return;
      database = openDatabase(config);
      await migrate(database.db as never);
      await emptyWorkspaces(db());
      await emptyPeople(db());
      const log = createLogger({ level: 'silent', format: 'json', write: () => undefined });
      git = new Git({ reposDir: join(root, `repos-${name}`), allowLocal: true });
      sync = new ProjectSync(db(), git, log);
      queue = new RunQueue(db(), database.kind, key, { maxRuns: 4, perProject: 4 });
      source = testRepo({
        [FLOW_FILE]: FLOW,
        'inventory/hosts.yaml': 'all:\n  hosts:\n    fw-01: {}\n    sw-edge-01: {}\n',
      });
      // Three workspaces of one repository: rita reads net, operates lab and has nothing in ops.
      for (const [ws, project] of [
        ['net', 'edge'],
        ['lab', 'core'],
        ['ops', 'vault'],
      ] as const) {
        const workspace = await createWorkspace(db(), { key: ws, name: `The ${ws} team` });
        ids[ws] = workspace.id;
        const made = await createProject(
          db(),
          workspace.id,
          { key: project, name: project, gitUrl: source.dir, pollSeconds: 0 },
          true,
        );
        projects[ws] = (await sync.sync(made.id)) as Project;
        configs[ws] = (
          await new LaunchConfigs(db(), git).create(made.id, {
            name: 'Change',
            flowFile: FLOW_FILE,
            inventory: 'inventory/hosts.yaml',
            inputs: { devices: ['fw-01'] },
          })
        ).id;
      }
      for (const [login, admin] of [
        ['dana', true],
        ['omar', false],
        ['rita', false],
        ['aria', false],
        ['mia', false],
        ['nina', false],
      ] as const)
        ids[login] = (
          await createUser(db(), { login, name: login, password: 'x'.repeat(12), admin })
        ).id;
      const flowIn = (ws: string) => ({ project: projects[ws]?.id as string, flow: FLOW_FILE });
      await createGrant(db(), ids.net as string, { user: 'rita', level: 'ro' }, 'dana');
      await createGrant(db(), ids.lab as string, { user: 'rita', level: 'operator' }, 'dana');
      await createGrant(
        db(),
        ids.net as string,
        { user: 'omar', level: 'approve', ...flowIn('net') },
        'dana',
      );
      await createGrant(db(), ids.lab as string, { user: 'mia', level: 'rw' }, 'dana');
      await createGrant(db(), ids.lab as string, { user: 'nina', level: 'operator' }, 'dana');
      // aria runs the lab's change as an action, and has no other access.
      await db()
        .insertInto('launch_grant')
        .values({
          id: 'g-aria',
          config_id: configs.lab as string,
          principal_type: 'user',
          principal_id: ids.aria as string,
          created_at: new Date().toISOString(),
          created_by: ids.dana as string,
        })
        .execute();
      for (const who of ['dana', 'omar', 'rita', 'aria', 'mia', 'nina'])
        tokens[who] = (await createToken(db(), ids[who] as string, { name: 't' })).token;
      tokens.ritaLab = (
        await createToken(db(), ids.rita as string, { name: 'lab', workspace: ids.lab })
      ).token;
      app = buildApp({
        log,
        database,
        instance: 'test',
        masterKey: key,
        runs: queue,
        projects: { git, sync, allowLocal: true },
      });
      await app.ready();

      // What waits: a paused run of rita's in lab, one of hers at an approval in lab, dana's run at
      // an approval in net, which omar may decide; and rita's failed runs in each workspace.
      const paused = await launch('lab', 'rita');
      await db()
        .updateTable('run')
        .set({
          state: 'running',
          step_json: JSON.stringify({ every: true, points: [], timeoutS: 3600 }),
          step_paused: 'Apply the change',
          view_json: JSON.stringify({
            step: { paused: { since: Math.round(Date.now() / 1000), timeout: 3600 } },
          }),
        })
        .where('id', '=', paused.id)
        .execute();
      await waiting('lab', 'rita');
      await waiting('net', 'dana');
      // Last, as a failed run is done with once its configuration runs again.
      await failed('net', 'rita');
      await failed('lab', 'rita');
      await failed('ops', 'rita');
    });
    afterAll(async () => {
      await app?.close();
      source?.remove();
    });

    it('lists what needs you in every workspace you may see, with what your level there allows', async () => {
      const { status, body } = await inbox('rita');
      expect(status).toBe(200);
      expect(where(body.items)).toEqual([
        // ro in net: open only; operator in lab: run again, step and continue too.
        'failed lab open,runAgain',
        'failed net open',
        'paused lab open,step,continue',
        // Her own run at an approval: said, it is someone else's to decide.
        'request lab open',
      ]);
      // Nothing from ops, where she has no access, though her run failed there too.
      expect(body.items.some((i) => i.workspace?.key === 'ops')).toBe(false);
      // The count covers every workspace, and leaves out what waits for someone else.
      expect(body.count).toBe(3);
      const failedNet = body.items.find((i) => i.kind === 'failed' && i.workspace?.key === 'net');
      expect(failedNet).toMatchObject({
        workspace: { key: 'net', name: 'The net team' },
        project: { key: 'edge' },
        run: { flow: { file: FLOW_FILE }, mode: 'check', operation: 'Change' },
        failure: { error: 'fw-01 did not answer' },
      });
      const paused = body.items.find((i) => i.kind === 'paused');
      expect(paused?.pause?.before).toBe('Apply the change');
      expect(Date.parse(paused?.pause?.stopsAt ?? '') - Date.now()).toBeGreaterThan(3500_000);
      expect(paused?.pause?.after).toBeUndefined();
      expect(paused?.title).toContain('is paused before Apply the change');
      // AFD-559: the pause has its id, for Step and Continue to answer that one; a record that still
      // names the step before does not name it for this pause.
      const view = (paused: object) =>
        db()
          .updateTable('run')
          .set({ view_json: JSON.stringify({ step: { paused } }) })
          .where('id', '=', pausedId)
          .execute();
      const pausedId = paused?.id as string;
      await view({ id: 't-2', play: '[reload] Reload the firewall', kind: 'failure' });
      const moved = (await inbox('rita')).body.items.find((i) => i.kind === 'paused');
      expect(moved?.pause).toEqual({ id: 't-2', before: 'Reload the firewall', after: true });
      expect(moved?.title).toContain('is paused after Reload the firewall');
      await view({ since: Math.round(Date.now() / 1000), timeout: 3600 });
      // AFS-310: a debug run's failure pause waits after the step that failed.
      await db()
        .updateTable('run')
        .set({ step_paused_after: 1 })
        .where('id', '=', paused?.id as string)
        .execute();
      const after = (await inbox('rita')).body.items.find((i) => i.kind === 'paused');
      expect(after?.pause).toMatchObject({ before: 'Apply the change', after: true });
      expect(after?.title).toContain('is paused after Apply the change');
      await db()
        .updateTable('run')
        .set({ step_paused_after: null })
        .where('id', '=', paused?.id as string)
        .execute();
    });

    it('offers an approval to who may decide it, named by its workspace', async () => {
      const { body } = await inbox('omar');
      expect(where(body.items)).toEqual(['approval net review']);
      expect(body.count).toBe(1);
      expect(body.items[0]).toMatchObject({
        title: expect.stringContaining('Approve the change'),
        approval: { step: 'Approve the change', requestedBy: 'dana' },
      });
    });

    it('narrows to one workspace when asked, and to a token’s workspace always', async () => {
      const lab = await inbox('rita', '?workspace=lab');
      expect(where(lab.body.items)).toEqual([
        'failed lab open,runAgain',
        'paused lab open,step,continue',
        'request lab open',
      ]);
      expect(lab.body.count).toBe(2);
      // The day's numbers are of that workspace too: rita's three runs in lab, not dana's in net.
      expect(lab.body.today).toMatchObject({ runs: 3, failed: 1, waiting: 1, paused: 1 });
      expect((await inbox('rita')).body.today).toMatchObject({ runs: 5, failed: 2, waiting: 2 });
      // A workspace she may not see is not said to be there, as one that does not exist.
      expect(await inbox('rita', '?workspace=ops')).toMatchObject({
        status: 404,
        body: { error: 'not_found' },
      });
      expect((await inbox('rita', '?workspace=nowhere')).status).toBe(404);
      const scoped = await inbox('ritaLab');
      expect(where(scoped.body.items)).toEqual(where(lab.body.items));
      expect(await inbox('ritaLab', '?workspace=net')).toMatchObject({
        status: 403,
        body: { error: 'out_of_scope' },
      });
    });

    it('a failed run is done with once its configuration runs again', async () => {
      const before = await inbox('rita', '?workspace=net');
      expect(before.body.items.map((i) => i.kind)).toEqual(['failed']);
      await launch('net', 'dana');
      const after = await inbox('rita', '?workspace=net');
      expect(after.body.items).toEqual([]);
    });

    it('tells an action-only person of their own runs, opened as the action’s progress', async () => {
      const run = await failed('lab', 'aria');
      const { body } = await inbox('aria');
      expect(body.items).toEqual([
        expect.objectContaining({
          kind: 'failed',
          workspace: expect.objectContaining({ key: 'lab' }),
          verbs: ['open'],
          run: expect.objectContaining({ id: run.id, asRunner: true }),
        }),
      ]);
      // It was the newest run of lab's configuration: rita's failed one there is done with.
      expect(where((await inbox('rita', '?workspace=lab')).body.items)).toEqual([
        'paused lab open,step,continue',
        'request lab open',
      ]);
    });

    it('lists a draft you changed and nobody saved, with who else is in it and whether the flow moved on', async () => {
      const project = projects.lab as Project;
      const at = new Date().toISOString();
      await db()
        .insertInto('flow_draft')
        .values({
          id: 'd1',
          project_id: project.id,
          file: FLOW_FILE,
          base_commit: project.commit as string,
          text: FLOW,
          revision: 2,
          created_by: ids.mia as string,
          created_at: at,
          updated_at: at,
        })
        .execute();
      for (const [n, who] of [
        [1, 'mia'],
        [2, 'dana'],
      ] as const)
        await db()
          .insertInto('flow_draft_edit')
          .values({
            id: `e${n}`,
            draft_id: 'd1',
            revision: n,
            user_id: ids[who] as string,
            kind: 'command',
            before_text: FLOW,
            after_text: FLOW,
            files_json: null,
            undone: 0,
            at,
          })
          .execute();
      const draftOf = async (who: string) =>
        (await inbox(who, '?workspace=lab')).body.items.find((i) => i.kind === 'draft');
      expect(await draftOf('mia')).toMatchObject({
        verbs: ['openDraft'],
        draft: {
          id: 'd1',
          file: FLOW_FILE,
          flow: 'Engine test · approval segments',
          others: ['dana'],
          behind: false,
        },
      });
      // rita did not change it (and could not: it needs rw).
      expect(await draftOf('rita')).toBeUndefined();
      // The flow changes on the branch: the draft began before.
      source.commit({ [FLOW_FILE]: `${FLOW}\n` }, 'Tidy the change flow');
      await sync.sync(project.id);
      // Home asks again and again: what the branch changed between two commits is asked of git once.
      const asked = vi.spyOn(git, 'changedFiles');
      expect((await draftOf('mia'))?.draft?.behind).toBe(true);
      expect((await draftOf('mia'))?.draft?.behind).toBe(true);
      expect(asked.mock.calls.length).toBeLessThanOrEqual(1);
      asked.mockRestore();

      // Drafts on flows she may no longer change, newer than hers in lab, do not hide it.
      for (let n = 0; n < 25; n++) {
        const id = `gone-${n}`;
        const later = new Date(Date.now() + (n + 1) * 1000).toISOString();
        await db()
          .insertInto('flow_draft')
          .values({
            id,
            project_id: (projects.net as Project).id,
            file: `flows/other-${n}.flow.yaml`,
            base_commit: (projects.net as Project).commit as string,
            text: FLOW,
            revision: 1,
            created_by: ids.mia as string,
            created_at: later,
            updated_at: later,
          })
          .execute();
        await db()
          .insertInto('flow_draft_edit')
          .values({
            id: `edit-${id}`,
            draft_id: id,
            revision: 1,
            user_id: ids.mia as string,
            kind: 'command',
            before_text: FLOW,
            after_text: FLOW,
            files_json: null,
            undone: 0,
            at: later,
          })
          .execute();
      }
      const all = await inbox('mia');
      expect(all.body.items.filter((i) => i.kind === 'draft').map((i) => i.draft?.id)).toEqual([
        'd1',
      ]);
    });

    it('tells administrators, and only them, that the certificate ends soon', async () => {
      const request = {} as FastifyRequest;
      const certificate = () => ({
        subject: 'flows.example.com',
        issuer: 'Example CA',
        names: ['flows.example.com'],
        notBefore: '2026-01-01T00:00:00.000Z',
        notAfter: new Date(Date.now() + 12 * 86_400_000).toISOString(),
        daysLeft: 12,
        selfSigned: false,
        fingerprint: 'AA:BB',
        chain: 1,
      });
      const deps = { db: db(), queue, approvals: { waiting: async () => [] }, certificate };
      const asker = async (login: string, admin: boolean) => ({
        id: ids[login] as string,
        login,
        admin,
        access: await Access.of(db(), { id: ids[login] as string, admin }),
        granted: new Set<string>(),
        since: new Date(Date.now() - 3_600_000),
      });
      const dana = await inboxFor(deps, request, await asker('dana', true));
      expect(dana.items.find((i) => i.kind === 'certificate')).toMatchObject({
        title: 'The server certificate ends in 12 days',
        verbs: ['replace'],
        certificate: { daysLeft: 12, names: ['flows.example.com'] },
      });
      expect(dana.items.find((i) => i.kind === 'certificate')?.workspace).toBeUndefined();
      const rita = await inboxFor(deps, request, await asker('rita', false));
      expect(rita.items.some((i) => i.kind === 'certificate')).toBe(false);
      // Nor in an inbox of one workspace: it is not any workspace's.
      const one = await inboxFor(deps, request, { ...(await asker('dana', true)), only: ids.lab });
      expect(one.items.some((i) => i.kind === 'certificate')).toBe(false);
    });

    it('asks for a day, never more than a week back', async () => {
      const back = (days: number) =>
        `?since=${encodeURIComponent(new Date(Date.now() - days * 86_400_000).toISOString())}`;
      expect((await inbox('rita', back(6))).status).toBe(200);
      expect(await inbox('rita', back(8))).toMatchObject({
        status: 400,
        body: { error: 'invalid', field: 'since' },
      });
      expect((await inbox('rita', '?since=1970-01-01T00:00:00Z')).status).toBe(400);
    });

    it('many newer failed runs never push out a paused one, and every one of them is counted', async () => {
      // nina's paused run first, then 65 failed runs of flows run without a configuration.
      const run = await launch('lab', 'nina');
      await db()
        .updateTable('run')
        .set({ state: 'running', step_json: '{"every":true,"points":[]}', step_paused: 'Apply' })
        .where('id', '=', run.id)
        .execute();
      const row = await db()
        .selectFrom('run')
        .selectAll()
        .where('id', '=', run.id)
        .executeTakeFirstOrThrow();
      for (let n = 1; n <= 65; n++) {
        const at = new Date(Date.now() + n * 1000).toISOString();
        await db()
          .insertInto('run')
          .values({
            ...row,
            id: `nina-failed-${n}`,
            number: 9000 + n,
            config_id: null,
            config_name: null,
            flow_file: `flows/f${n}.flow.yaml`,
            state: 'failed',
            step_json: null,
            step_paused: null,
            created_at: at,
            updated_at: at,
            ended_at: at,
          })
          .execute();
      }
      const { body } = await inbox('nina');
      expect(body.items.filter((i) => i.kind === 'paused').map((i) => i.run?.id)).toEqual([run.id]);
      // The list shows a few; the count says them all.
      // AFS-575: the newest of them, and how many are left out.
      const numbers = body.items.filter((i) => i.kind === 'failed').map((i) => i.run?.number);
      expect(numbers).toEqual(Array.from({ length: 20 }, (_, i) => 9046 + i));
      expect(body.count).toBe(66);
      expect(body.unlisted).toEqual({ failed: 45 });
      const text = inboxText(body, 'https://afs.example.com');
      expect(text).toContain('Not listed here: 45 failed (older than those listed).');
      // Read ones take no place from the others.
      await read(
        'nina',
        [9064, 9065].map((n) => ({ kind: 'failed', id: `nina-failed-${n - 9000}` })),
      );
      const withRead = (await inbox('nina', '?read=1')).body;
      expect(withRead.items.filter((i) => i.kind === 'failed' && !i.read)).toHaveLength(20);
      expect(withRead.unlisted).toEqual({ failed: 43 });
    });

    it('AFS-575: what waits for somebody is listed far past 20, and said past that', async () => {
      const approvals = async () =>
        (await inbox('omar')).body.items.filter((i) => i.kind === 'approval');
      const had = (await approvals()).length;
      const made: string[] = [];
      const more = async (n: number) => {
        for (let i = 0; i < n; i++) made.push((await waiting('net', 'dana')).id);
      };
      await more(1);
      const row = await db()
        .selectFrom('run')
        .selectAll()
        .where('id', '=', made[0] as string)
        .executeTakeFirstOrThrow();
      const gate = await db()
        .selectFrom('run_gate')
        .selectAll()
        .where('run_id', '=', row.id)
        .executeTakeFirstOrThrow();
      const silent = await db()
        .selectFrom('run')
        .selectAll()
        .where('requested_by', '=', ids.rita as string)
        .where('state', '=', 'waiting')
        .executeTakeFirstOrThrow();
      for (let n = 1; n < 105; n++) {
        const at = new Date(Date.now() + n * 1000).toISOString();
        const id = `omar-waits-${n}`;
        made.push(id);
        await db()
          .insertInto('run')
          .values({ ...row, id, number: 7000 + n, created_at: at, updated_at: at })
          .execute();
        await db()
          .insertInto('run_gate')
          .values({ ...gate, id: `gate-${n}`, run_id: id, created_at: at })
          .execute();
        if (n > 25) continue;
        made.push(`silent-${n}`);
        await db()
          .insertInto('run')
          .values({
            ...silent,
            id: `silent-${n}`,
            number: 8000 + n,
            state: 'running',
            contact_lost_at: at,
            worker_name: 'dc-east-2',
          })
          .execute();
      }
      const { body } = await inbox('omar');
      const listed = body.items.filter((i) => i.kind === 'approval');
      expect(listed).toHaveLength(100);
      expect(body.counts.approval).toBe(had + 105);
      expect(body.unlisted).toEqual({ approval: had + 5 });
      // The newest are the ones left out.
      expect(listed.at(-1)?.run?.number).toBe(7000 + 99 - had);
      expect(inboxText(body, 'https://afs.example.com')).toContain(
        `Not listed here: ${had + 5} approval (newer than those listed).`,
      );
      const ritas = (await inbox('rita')).body;
      expect(ritas.items.filter((i) => i.kind === 'contact')).toHaveLength(25);
      expect(ritas.counts.contact).toBe(25);
      expect(ritas.unlisted).toBeUndefined();
      await db().deleteFrom('run_gate').where('run_id', 'in', made).execute();
      await db().deleteFrom('run').where('id', 'in', made).execute();
    });

    it('counts the runners of the whole server, the runs she may not see too', async () => {
      const count = async (state: string) =>
        (await db().selectFrom('run').select('id').where('state', '=', state).execute()).length;
      const { body } = await inbox('rita');
      // nina's paused run is not rita's to see; it holds a runner all the same.
      expect(body.runners).toEqual({
        busy: await count('running'),
        slots: 4,
        queued: await count('queued'),
      });
      expect(body.runners.busy).toBe(2);
    });

    // AFS-299 (ADR-0040 §8): items marked read.
    it('a failed run marked read leaves the list and the counts; a new failure is a new item', async () => {
      const run = await failed('lab', 'rita');
      const before = await inbox('rita', '?workspace=lab');
      const item = before.body.items.find((i) => i.kind === 'failed');
      expect(item).toMatchObject({ id: run.id, run: { id: run.id } });
      expect(before.body.counts.failed).toBe(1);
      expect(before.body.newest.failed).toBe(item?.since);
      // Opening its page asks this; so does Mark read.
      expect(await read('rita', [{ kind: 'failed', id: run.id }])).toEqual({
        status: 200,
        body: { read: 1, ignored: 0 },
      });
      const after = await inbox('rita', '?workspace=lab');
      expect(after.body.items.some((i) => i.kind === 'failed')).toBe(false);
      expect(after.body.count).toBe(before.body.count - 1);
      expect(after.body.counts.failed).toBeUndefined();
      // Asked for, the read ones are listed too, marked, and never counted.
      const all = await inbox('rita', '?workspace=lab&read=1');
      expect(all.body.items.find((i) => i.kind === 'failed')).toMatchObject({
        id: run.id,
        read: true,
      });
      expect(all.body.count).toBe(after.body.count);
      // The same configuration fails again: that run is a new item.
      const again = await failed('lab', 'rita');
      expect(
        (await inbox('rita', '?workspace=lab')).body.items
          .filter((i) => i.kind === 'failed')
          .map((i) => i.id),
      ).toEqual([again.id]);
    });

    it('marks only your own items, of the token’s workspace, and only those that wait for no one', async () => {
      // Each the newest of its configuration: a later run would take the other's place.
      const mine = await failed('net', 'rita');
      const dana = await failed('lab', 'dana');
      const lab = (await inbox('rita', '?workspace=lab')).body.items;
      const paused = lab.find((i) => i.kind === 'paused');
      const request = lab.find((i) => i.kind === 'request');
      // dana's failed run, rita's own paused run and her run at an approval: none is taken.
      expect(
        await read('rita', [
          { kind: 'failed', id: dana.id },
          { kind: 'paused', id: paused?.id as string },
          { kind: 'request', id: request?.id as string },
          { kind: 'draft', id: 'd1' },
          { kind: 'certificate', id: '2026-01-01T00:00:00.000Z' },
        ]),
      ).toEqual({ status: 200, body: { read: 0, ignored: 5 } });
      expect((await inbox('dana', '?workspace=lab')).body.items.map((i) => i.id)).toContain(
        dana.id,
      );
      expect((await inbox('rita', '?workspace=lab')).body.items.map((i) => i.kind)).toEqual(
        expect.arrayContaining(['paused', 'request']),
      );
      // A token made for lab does not reach her failed run in net.
      expect((await read('ritaLab', [{ kind: 'failed', id: mine.id }])).body).toEqual({
        read: 0,
        ignored: 1,
      });
      expect((await inbox('rita', '?workspace=net')).body.items.map((i) => i.id)).toContain(
        mine.id,
      );
      // Read state is a person's: no one else's inbox changes.
      expect((await read('rita', [{ kind: 'failed', id: mine.id }])).body.read).toBe(1);
      expect((await inbox('dana', '?workspace=lab')).body.items.map((i) => i.id)).toContain(
        dana.id,
      );
      expect((await read('rita', [{ kind: 'nothing', id: 'x' }])).body).toEqual({
        read: 0,
        ignored: 1,
      });
      // AFS-305: Undo: her item is unread again, in her inbox, and only hers.
      const undo = await app.inject({
        method: 'POST',
        url: '/api/v2/inbox/unread',
        headers: { authorization: `Bearer ${tokens.rita}` },
        payload: { items: [{ kind: 'failed', id: mine.id }] },
      });
      expect(undo.json()).toEqual({ unread: 1 });
      expect((await inbox('rita', '?workspace=net')).body.items.map((i) => i.id)).toContain(
        mine.id,
      );
      expect((await read('rita', [{ kind: 'failed', id: mine.id }])).body.read).toBe(1);
      // Signed in, always.
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v2/inbox/read',
            payload: { items: [] },
          })
        ).statusCode,
      ).toBe(401);
    });

    it('a draft read is read for that person until it changes again', async () => {
      const draftOf = async (who: string) =>
        (await inbox(who, '?workspace=lab')).body.items.find((i) => i.kind === 'draft');
      expect(await draftOf('mia')).toBeDefined();
      expect((await read('mia', [{ kind: 'draft', id: 'd1' }])).body.read).toBe(1);
      expect(await draftOf('mia')).toBeUndefined();
      // dana edited it too: hers is still there.
      expect(await draftOf('dana')).toMatchObject({ id: 'd1' });
      // Someone changes it: it is back.
      await db()
        .updateTable('flow_draft')
        .set({ updated_at: new Date(Date.now() + 60_000).toISOString() })
        .where('id', '=', 'd1')
        .execute();
      expect(await draftOf('mia')).toMatchObject({ id: 'd1' });
    });

    it('the certificate notice comes back when fewer days are left than when it was read', async () => {
      const request = {} as FastifyRequest;
      const end = Date.parse('2027-03-01T00:00:00.000Z');
      const day = 86_400_000;
      let left = 30;
      const certificate = () => ({
        subject: 'flows.example.com',
        issuer: 'Example CA',
        names: ['flows.example.com'],
        notBefore: '2026-01-01T00:00:00.000Z',
        notAfter: new Date(end).toISOString(),
        daysLeft: left,
        selfSigned: false,
        fingerprint: 'AA:BB',
        chain: 1,
      });
      const deps = { db: db(), queue, approvals: { waiting: async () => [] }, certificate };
      const dana = async () =>
        (
          await inboxFor(deps, request, {
            id: ids.dana as string,
            login: 'dana',
            admin: true,
            access: await Access.of(db(), { id: ids.dana as string, admin: true }),
            granted: new Set<string>(),
            since: new Date(Date.now() - 3_600_000),
          })
        ).items.some((i) => i.kind === 'certificate');
      expect(await dana()).toBe(true);
      // Read with 30 days left.
      await markRead(
        db(),
        ids.dana as string,
        [{ kind: 'certificate', id: new Date(end).toISOString() }],
        new Date(end - 30 * day),
      );
      expect(await dana()).toBe(false);
      left = 12;
      expect(await dana()).toBe(false);
      left = 7;
      expect(await dana()).toBe(true);
      // Read again at 7: back at 1.
      await markRead(
        db(),
        ids.dana as string,
        [{ kind: 'certificate', id: new Date(end).toISOString() }],
        new Date(end - 7 * day),
      );
      expect(await dana()).toBe(false);
      left = 1;
      expect(await dana()).toBe(true);
    });

    it('keeps a read mark 30 days past when its item would have left', async () => {
      const at = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000);
      await markRead(db(), ids.omar as string, [{ kind: 'failed', id: 'old-run' }], at(40));
      await markRead(db(), ids.omar as string, [{ kind: 'failed', id: 'recent-run' }], at(20));
      await markRead(db(), ids.omar as string, [{ kind: 'draft', id: 'gone-draft' }], at(31));
      await markRead(db(), ids.omar as string, [{ kind: 'draft', id: 'd1' }], at(31));
      await pruneInboxReads(db());
      const left = await db()
        .selectFrom('inbox_read')
        .select('item_id')
        .where('user_id', '=', ids.omar as string)
        .execute();
      expect(left.map((r) => r.item_id).sort()).toEqual(['d1', 'recent-run']);
    });
  });
}

// AFS-321: the MCP inbox said "paused before" a step a debug run paused after (where it failed).
describe('the inbox in MCP words', () => {
  const item = (after: boolean) =>
    ({
      kind: 'paused',
      id: 'r9',
      title: 'Your run Edge outcomes #13 is paused',
      since: '2026-11-30T10:00:00.000Z',
      verbs: ['open'],
      run: {
        id: 'r9',
        number: 13,
        mode: 'check',
        debug: true,
        flow: { name: 'Edge outcomes' },
      },
      pause: { before: 'Apply config', ...(after ? { after: true } : {}) },
    }) as unknown as InboxItem;

  it('says paused after a step when the run paused after it', () => {
    expect(inboxLine(item(true), 'https://afs.example.com')).toContain(
      'is paused after "Apply config" (a debug run)',
    );
    expect(inboxLine(item(false), 'https://afs.example.com')).toContain(
      'is paused before "Apply config"',
    );
  });
});
