// The MCP endpoint (AFS-24), with the official MCP client over HTTP, on both databases the server
// supports (PostgreSQL when AFS_TEST_POSTGRES_URL is set): only a token signs in; an agent sees
// and reads the flows its token's owner may; it launches, follows and stops runs as they may, with
// the same refusals as the API; approvals stay with people unless the token allows deciding them;
// what an agent changes is in the audit log as the agent's.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGrant } from '../../src/server/access/grants';
import { buildApp } from '../../src/server/app';
import { openGate } from '../../src/server/approvals/gates';
import { listAudit } from '../../src/server/audit/store';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import type { Config } from '../../src/server/config';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { createLogger } from '../../src/server/log';
import { MCP_CALL, MCP_HEADER } from '../../src/server/mcp/mark';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace, type Project } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { type TestRepo, testRepo } from './helpers/repo';

const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const FLOW = readFileSync(join(__dirname, '../fixtures/approval.flow.yaml'), 'utf8');
const OTHER = FLOW.replace('id: 01JCRBF0000000000000000000', 'id: 01JCRBF0000000000000000009')
  .replace('key: approval-segments', 'key: other-change')
  .replace('name: Engine test · approval segments', 'name: Other change');
const root = mkdtempSync(join(tmpdir(), 'afs-mcp-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const postgres = process.env.AFS_TEST_POSTGRES_URL;
const databases: [string, Config['database'] | undefined][] = [
  ['SQLite', { kind: 'sqlite', file: ':memory:' }],
  ['PostgreSQL', postgres ? { kind: 'postgres', url: postgres } : undefined],
];

type Text = { content: { type: string; text: string }[]; isError?: boolean };

for (const [name, config] of databases) {
  describe.skipIf(!config)(`the MCP endpoint on ${name}`, () => {
    let database: Database;
    let app: FastifyInstance;
    let url: string;
    let source: TestRepo;
    let project: Project;
    let sync: ProjectSync;
    let queue: RunQueue;
    let configId: string;
    const tokens: Record<string, string> = {};
    const ids: Record<string, string> = {};
    const db = () => database.db;
    const clients: Client[] = [];

    /** An agent connected with a token. */
    const agent = async (token: string) => {
      const client = new Client({ name: 'test-agent', version: '1.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }),
      );
      clients.push(client);
      return client;
    };
    const call = async (client: Client, tool: string, args: Record<string, unknown> = {}) => {
      const r = (await client.callTool({ name: tool, arguments: args })) as Text;
      return { text: r.content.map((c) => c.text).join('\n'), isError: !!r.isError };
    };
    const json = async (client: Client, tool: string, args: Record<string, unknown> = {}) => {
      const r = await call(client, tool, args);
      if (r.isError) throw new Error(r.text);
      return JSON.parse(r.text);
    };

    beforeAll(async () => {
      if (!config) return;
      database = openDatabase(config);
      await migrate(database.db as never);
      await emptyWorkspaces(db());
      await emptyPeople(db());
      const log = createLogger({ level: 'silent', format: 'json', write: () => undefined });
      const git = new Git({ reposDir: join(root, `repos-${name}`), allowLocal: true });
      sync = new ProjectSync(db(), git, log);
      queue = new RunQueue(db(), database.kind, key, { maxRuns: 4, perProject: 4 });
      source = testRepo({
        'flows/change.flow.yaml': FLOW,
        'flows/other.flow.yaml': OTHER,
        'inventory/hosts.yaml': 'all:\n  hosts:\n    fw-edge-01: {}\n',
      });
      const net = await createWorkspace(db(), { key: 'net', name: 'Network' });
      const lab = await createWorkspace(db(), { key: 'lab', name: 'Lab' });
      ids.net = net.id;
      project = (await sync.sync(
        (
          await createProject(
            db(),
            net.id,
            { key: 'edge', name: 'Edge', gitUrl: source.dir, pollSeconds: 0 },
            true,
          )
        ).id,
      )) as Project;
      configId = (
        await new LaunchConfigs(db(), git).create(project.id, {
          name: 'Change',
          flowFile: 'flows/change.flow.yaml',
          inventory: 'inventory/hosts.yaml',
          inputs: { devices: ['fw-edge-01'] },
        })
      ).id;
      // dana administers; omar operates and approves the change flow; rita reads net.
      for (const [login, admin] of [
        ['dana', true],
        ['omar', false],
        ['rita', false],
      ] as const)
        ids[login] = (
          await createUser(db(), { login, name: login, password: 'x'.repeat(12), admin })
        ).id;
      const change = { project: project.id, flow: 'flows/change.flow.yaml' };
      await createGrant(db(), net.id, { user: 'omar', level: 'operator', ...change }, 'dana');
      await createGrant(db(), net.id, { user: 'omar', level: 'approve', ...change }, 'dana');
      await createGrant(db(), net.id, { user: 'rita', level: 'ro' }, 'dana');
      const make = async (who: string, extra: object = {}) =>
        (await createToken(db(), ids[who] as string, { name: 't', ...extra })).token;
      tokens.dana = await make('dana');
      tokens.omar = await make('omar');
      tokens.omarDecides = await make('omar', { mcpApprovals: true });
      tokens.omarReads = await make('omar', { readOnly: true });
      tokens.omarDrives = await make('omar', { mcpRunControl: true });
      tokens.rita = await make('rita');
      tokens.ritaLab = await make('rita', { workspace: lab.id });
      app = buildApp({
        log,
        database,
        instance: 'test',
        masterKey: key,
        runs: queue,
        projects: { git, sync, allowLocal: true },
      });
      url = await app.listen({ host: '127.0.0.1', port: 0 });
    });
    afterAll(async () => {
      for (const c of clients) await c.close().catch(() => undefined);
      await app?.close();
      await sync?.stop();
      await database?.close();
      source?.remove();
    });

    it('signs in with an access token only', async () => {
      const none = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(none.status).toBe(401);
      expect(none.headers.get('www-authenticate')).toMatch(/^Bearer/);
      expect(
        (await fetch(`${url}/mcp`, { headers: { authorization: `Bearer ${tokens.dana}` } })).status,
      ).toBe(405);
    });

    it('lists the read-only flow tools and the run tools; deciding approvals only with a token that allows it', async () => {
      const names = (t: { tools: { name: string }[] }) => t.tools.map((x) => x.name);
      const plain = names(await (await agent(tokens.omar as string)).listTools());
      expect(plain).toEqual(
        expect.arrayContaining([
          'flow_list',
          'flow_describe',
          'environment_list',
          'run_launch',
          'run_status',
          'approval_list',
        ]),
      );
      expect(plain).not.toContain('flow_edit');
      expect(plain).not.toContain('approval_decide');
      expect(names(await (await agent(tokens.omarDecides as string)).listTools())).toContain(
        'approval_decide',
      );
    });

    it("reads the flows its owner may: by workspace/project/file, within the token's workspace", async () => {
      const omar = await agent(tokens.omar as string);
      expect((await call(omar, 'flow_list')).text).toContain('net/edge/flows/change.flow.yaml');
      expect((await call(omar, 'flow_list')).text).not.toContain('other.flow.yaml');
      const described = await call(omar, 'flow_describe', {
        path: 'net/edge/flows/change.flow.yaml',
      });
      expect(described.isError).toBe(false);
      expect(described.text).toContain('approval');
      const hidden = await call(omar, 'flow_describe', { path: 'net/edge/flows/other.flow.yaml' });
      expect(hidden).toMatchObject({ isError: true });
      expect(hidden.text).toContain('No flow net/edge/flows/other.flow.yaml');
      const rita = await agent(tokens.rita as string);
      expect((await call(rita, 'flow_list')).text).toContain('other.flow.yaml');
      // A token for the lab workspace reaches nothing in net.
      const ritaLab = await agent(tokens.ritaLab as string);
      expect((await call(ritaLab, 'flow_list')).text).not.toContain('net/edge');
      expect(await json(ritaLab, 'project_list')).toEqual([]);
      expect((await call(omar, 'flow_edit', { path: 'x', ops: [] })).text).toContain(
        'No tool flow_edit',
      );
    });

    it("launches, follows and stops a run as its owner may; refusals are the API's", async () => {
      const omar = await agent(tokens.omar as string);
      expect(await json(omar, 'project_list')).toEqual([
        expect.objectContaining({ project: 'net/edge', branch: 'main' }),
      ]);
      expect(await json(omar, 'operation_list', { project: 'net/edge' })).toEqual([
        expect.objectContaining({ name: 'Change', flow: 'flows/change.flow.yaml' }),
      ]);
      const check = await json(omar, 'run_check', { operation: 'net/edge/Change', mode: 'check' });
      expect(check).toMatchObject({
        flow: { file: 'flows/change.flow.yaml' },
        targets: ['fw-edge-01'],
      });

      // rita reads only: the API refuses, and the agent says so.
      const refused = await call(await agent(tokens.rita as string), 'run_launch', {
        operation: configId,
      });
      expect(refused).toMatchObject({ isError: true });
      expect(refused.text).toMatch(/^Refused \(403\)/);
      // A read-only token launches nothing either.
      expect(
        (await call(await agent(tokens.omarReads as string), 'run_launch', { operation: configId }))
          .isError,
      ).toBe(true);

      // What a tool does not take is refused, never dropped, and nothing starts.
      const runs = async () =>
        (await db().selectFrom('run').select('id').execute()).map((r) => r.id);
      const before = await runs();
      const of = { operation: 'net/edge/Change', mode: 'check' };
      for (const [tool, args, words] of [
        ['run_launch', { ...of, step: 'true' }, 'step must be true or false'],
        ['run_launch', { ...of, step: 1 }, 'step must be true or false'],
        ['run_launch', { ...of, step: 'yes' }, 'step must be true or false'],
        ['run_launch', { ...of, hosts: ['fw-edge-01'] }, 'Unknown argument hosts: it takes'],
        ['run_launch', { ...of, limit: ['fw-edge-01'] }, 'limit must be text'],
        ['run_launch', { ...of, devices: 'fw-edge-01' }, 'devices must be a list of text'],
        ['run_launch', { ...of, inputs: { devices: {} } }, 'inputs.devices must be text'],
        ['run_check', { mode: 'check' }, 'operation is needed: text'],
        ['run_list', { project: {} }, 'project must be text'],
        ['run_list', { mine: 'true' }, 'mine must be true or false'],
        ['run_list', { flow: 'x' }, 'Unknown argument flow'],
        ['inbox', { workspace: 5 }, 'workspace must be text'],
        ['project_list', { workspace: 'net' }, 'Unknown argument workspace: it takes none'],
      ] as const) {
        const r = await call(omar, tool, args);
        expect(r.isError, `${tool} ${JSON.stringify(args)}: ${r.text}`).toBe(true);
        expect(r.text).toContain(words);
      }
      expect(await runs()).toEqual(before);
      const held = await json(omar, 'run_check', { ...of, devices: ['fw-edge-01'] });
      expect(held.plan.devices).toEqual(['fw-edge-01']);
      const typed = await json(omar, 'run_check', { ...of, inputs: { devices: ['fw-edge-01'] } });
      expect(typed.targets).toEqual(['fw-edge-01']);

      const launched = await json(omar, 'run_launch', { operation: 'net/edge/Change' });
      expect(launched).toMatchObject({ state: 'queued', flow: 'Engine test · approval segments' });
      // AFS-338: where it may go, in the queue's words: the default tags, then the last resort.
      expect(launched.where).toBe('`server`; server (last resort) if offline for 5 minutes');
      const status = await json(omar, 'run_status', { run: launched.run });
      expect(status).toMatchObject({ id: launched.run, state: 'queued', approvals: [] });
      // AFS-337: a queued run says why it waits, in the queue's words.
      expect(status.waits).toMatch(/server/);
      const listed = await json(omar, 'run_list', { project: 'net/edge' });
      expect(listed.runs[0]).toMatchObject({ id: launched.run, by: 'omar', operation: 'Change' });
      expect(listed.next).toBeUndefined();
      // The configuration's list says how its last run stands.
      expect(await json(omar, 'operation_list', { project: 'net/edge' })).toEqual([
        expect.objectContaining({
          name: 'Change',
          lastRun: expect.objectContaining({ id: launched.run, state: 'queued' }),
        }),
      ]);

      // By configuration, by who asked, and the caller's own.
      const second = await json(omar, 'run_launch', { operation: configId });
      const idsOf = async (client: Client, args: Record<string, unknown>) =>
        (await json(client, 'run_list', args)).runs.map((r: { id: string }) => r.id);
      const both = [second.run, launched.run];
      expect(await idsOf(omar, { operation: 'net/edge/Change' })).toEqual(both);
      expect(await idsOf(omar, { operation: configId, mine: true })).toEqual(both);
      expect(await idsOf(omar, { by: 'omar' })).toEqual(both);
      expect(await idsOf(omar, { by: 'rita' })).toEqual([]);
      const rita = await agent(tokens.rita as string);
      expect(await idsOf(rita, { mine: true })).toEqual([]);
      expect(await idsOf(rita, { by: 'omar', project: 'net/edge' })).toEqual(both);
      expect((await call(omar, 'run_list', { operation: 'net/edge/Nothing' })).isError).toBe(true);
      // A page at a time: a full page says where the next one starts.
      const first = await json(omar, 'run_list', { project: 'net/edge', limit: 1 });
      expect(first.runs.map((r: { id: string }) => r.id)).toEqual([second.run]);
      expect(first.next).toEqual(expect.any(String));
      expect(await idsOf(omar, { project: 'net/edge', limit: 1, before: first.next })).toEqual([
        launched.run,
      ]);
      // A token for another workspace does not reach the configuration's runs.
      const lab = await call(await agent(tokens.ritaLab as string), 'run_list', {
        operation: configId,
      });
      expect(lab.isError).toBe(true);
      expect(lab.text).toMatch(/^Refused \(403\)/);

      expect((await call(omar, 'run_stop', { run: second.run })).text).toMatch(/is stopped$/);
      expect((await call(omar, 'run_stop', { run: launched.run })).text).toMatch(/is stopped$/);
      const entry = (await listAudit(db(), { action: 'run.launch' })).entries.find(
        (e) => e.object.id === launched.run,
      );
      expect(entry).toMatchObject({ source: 'mcp', actor: { login: 'omar' }, result: 'ok' });
      // AFS-170: the entry says whether the run was real or a check.
      expect(entry?.detail).toMatchObject({ mode: expect.stringMatching(/^(real|check)$/) });
    });

    // AFS-436: an agent runs for real only the plan run_check showed.
    it('a real launch needs the expect of run_check', async () => {
      const omar = await agent(tokens.omar as string);
      const asked = { operation: configId, mode: 'real' };
      const bare = await call(omar, 'run_launch', asked);
      expect(bare).toMatchObject({ isError: true });
      expect(bare.text).toMatch(/show the user the plan first/);
      const check = await json(omar, 'run_check', asked);
      expect(check.plan).toMatchObject({ mode: 'real' });
      expect(check.expect).toMatch(/^sha256:[0-9a-f]{64}$/);
      // A plan other than the one shown runs nothing.
      const other = await call(omar, 'run_launch', {
        ...asked,
        expect: `sha256:${'0'.repeat(64)}`,
      });
      expect(other).toMatchObject({ isError: true });
      expect(other.text).toMatch(/409/);
      const launched = await json(omar, 'run_launch', { ...asked, expect: check.expect });
      expect(launched).toMatchObject({ state: 'queued' });
      const kept = await db()
        .selectFrom('run')
        .select('plan_json')
        .where('id', '=', launched.run)
        .executeTakeFirstOrThrow();
      expect(JSON.parse(String(kept.plan_json))).toMatchObject({ mode: 'real' });
      // Run again (of an ended run): check: true says what it would run; for real, only with its
      // expect.
      await call(omar, 'run_stop', { run: launched.run });
      const again = await json(omar, 'run_relaunch', { run: launched.run, check: true });
      expect(again.plan).toMatchObject({ again: { run: launched.run } });
      expect((await call(omar, 'run_relaunch', { run: launched.run })).text).toMatch(
        /show the user the plan first/,
      );
      const second = await json(omar, 'run_relaunch', { run: launched.run, expect: again.expect });
      expect(second).toMatchObject({ mode: 'real' });
      await call(omar, 'run_stop', { run: second.run });
    });

    it('an argument that is no id reaches no other route (AFS-566)', async () => {
      const omar = await agent(tokens.omar as string);
      const runs = async () => (await db().selectFrom('run').select('id').execute()).length;
      const before = await runs();
      for (const operation of [
        `${configId}/launch?`,
        `${configId}/launch#`,
        `${configId}/launch?x=`,
        `x/../${configId}/launch?`,
        '..',
      ])
        for (const tool of ['run_check', 'run_launch']) {
          const got = await call(omar, tool, { operation, mode: 'real' });
          expect(await runs(), `${tool} ${operation}`).toBe(before);
          expect(got, operation).toMatchObject({
            isError: true,
            text: expect.stringMatching(/^No operation/),
          });
        }
      expect(await call(omar, 'run_status', { run: '..' })).toMatchObject({ isError: true });
      // The route itself starts no real run for an agent without the plan it was shown.
      const past = await app.inject({
        method: 'POST',
        url: `/api/v1/operations/${configId}/launch`,
        headers: { authorization: `Bearer ${tokens.omar}`, [MCP_HEADER]: MCP_CALL },
        payload: { mode: 'real' },
      });
      expect(past.statusCode).toBe(428);
      expect(await runs()).toBe(before);
    });

    it('approvals stay with people unless the token allows deciding them', async () => {
      // dana's run waits at its approval.
      const dana = await agent(tokens.dana as string);
      const { run } = await json(dana, 'run_launch', { operation: configId });
      let job = await queue.claim('w');
      while (job && job.run.id !== run) job = await queue.claim('w');
      await queue.wait(run, job?.token as string);
      await openGate(db(), {
        run,
        node: {
          id: '01JCRBN0000000000000000003',
          key: 'change-approval',
          title: 'Approve the change',
        },
        segment: 'start',
        carried: {},
        approval: { message: 'Check the change ticket first' },
      });
      const omar = await agent(tokens.omar as string);
      expect(await json(omar, 'approval_list')).toEqual([
        expect.objectContaining({ run, node: 'change-approval', mayDecide: true }),
      ]);
      const no = await call(omar, 'approval_decide', {
        run,
        node: 'change-approval',
        decision: 'approved',
      });
      expect(no).toMatchObject({ isError: true });
      expect(no.text).toContain('approvals stay with people');

      const decides = await agent(tokens.omarDecides as string);
      const yes = await call(decides, 'approval_decide', {
        run,
        node: 'change-approval',
        decision: 'approved',
        comment: 'Asked to by the change manager',
      });
      expect(yes).toEqual({ isError: false, text: 'The approval is approved; the run goes on' });
      const status = await json(dana, 'run_status', { run });
      expect(status.approvals[0]).toMatchObject({ status: 'approved', decidedBy: 'omar' });
      const entry = (await listAudit(db(), { action: 'approval.decide' })).entries[0];
      expect(entry).toMatchObject({ source: 'mcp', actor: { login: 'omar' } });
    });

    // AFS-276 (ADR-0040 §6): what needs the token's owner, as GET /api/v2/inbox says it.
    it('inbox: what needs each person, with links and what they may do, within the token’s workspace', async () => {
      const names = (t: { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] }) =>
        t.tools.find((x) => x.name === 'inbox');
      // Listed for every token, a read-only one too, and said to change nothing.
      expect(names(await (await agent(tokens.omarReads as string)).listTools())).toMatchObject({
        annotations: { readOnlyHint: true },
      });
      // dana's run waits at an approval omar may decide.
      const dana = await agent(tokens.dana as string);
      const { run } = await json(dana, 'run_launch', { operation: configId });
      let job = await queue.claim('w');
      while (job && job.run.id !== run) job = await queue.claim('w');
      await queue.wait(run, job?.token as string);
      await openGate(db(), {
        run,
        node: {
          id: '01JCRBN0000000000000000003',
          key: 'change-approval',
          title: 'Approve the change',
        },
        segment: 'start',
        carried: {},
      });
      const omar = await call(await agent(tokens.omarReads as string), 'inbox');
      expect(omar.isError).toBe(false);
      expect(omar.text).toMatch(/^1 item needs you \(1 approval\)\./);
      const line = omar.text.split('\n').find((l) => l.includes(run)) ?? '';
      expect(line).toContain('[net] Approval at step "Approve the change"');
      expect(line).toContain('launched by dana');
      expect(line).toContain(`${url}/runs/${run}`);
      expect(line).toContain('You may: review and decide it');
      // dana launched it: hers waits for someone else, said apart and not counted.
      const hers = (await call(dana, 'inbox')).text;
      expect(hers).toContain('Your runs that wait for someone else:');
      expect(hers).toContain(`[net] Your run Engine test · approval segments #`);

      // rita reads net: her failed run there is hers to open, not to run again.
      const row = await db()
        .selectFrom('run')
        .selectAll()
        .where('id', '=', run)
        .executeTakeFirstOrThrow();
      const at = new Date().toISOString();
      await db()
        .insertInto('run')
        .values({
          ...row,
          id: 'mcp-rita-failed',
          number: 9001,
          config_id: null,
          config_name: null,
          flow_file: 'flows/other.flow.yaml',
          flow_name: 'Other change',
          requested_by: ids.rita as string,
          requested_login: 'rita',
          state: 'failed',
          error: 'fw-edge-01 did not answer',
          created_at: at,
          updated_at: at,
          ended_at: at,
        })
        .execute();
      const rita = await agent(tokens.rita as string);
      const failed = (await call(rita, 'inbox', { workspace: 'net' })).text;
      expect(failed).toContain(
        '[net] Your run Other change #9001 (run mcp-rita-failed, check) failed: fw-edge-01 did not answer.',
      );
      expect(failed).toContain(`${url}/runs/mcp-rita-failed`);
      expect(failed).toMatch(/You may: open it\.$/m);
      // Marked read, it is left out; asked for, it is said as read.
      await fetch(`${url}/api/v2/inbox/read`, {
        method: 'POST',
        headers: { authorization: `Bearer ${tokens.rita}`, 'content-type': 'application/json' },
        body: JSON.stringify({ items: [{ kind: 'failed', id: 'mcp-rita-failed' }] }),
      });
      expect((await call(rita, 'inbox')).text).toBe('Nothing needs you.');
      expect((await call(rita, 'inbox', { read: true })).text).toContain(
        '(read) Your run Other change',
      );

      // A token made for lab: lab only. Another key is out of its scope; an unknown one is not there.
      const ritaLab = await agent(tokens.ritaLab as string);
      expect((await call(ritaLab, 'inbox', { read: true })).text).toBe('Nothing needs you.');
      expect(await call(ritaLab, 'inbox', { workspace: 'net' })).toEqual({
        isError: true,
        text: 'Refused (403): This token is for one workspace: it cannot reach this',
      });
      expect(await call(rita, 'inbox', { workspace: 'nowhere' })).toEqual({
        isError: true,
        text: 'Refused (404): There is no workspace nowhere',
      });
      // The API's rule for since: at most 7 days back.
      const old = await call(rita, 'inbox', { since: '2000-01-01T00:00:00Z' });
      expect(old).toMatchObject({ isError: true });
      expect(old.text).toContain('since is at most 7 days back');
    });

    it('inventory: lists a project it may read, never edits (AFS-225)', async () => {
      const rita = await agent(tokens.rita as string);
      const tool = (await rita.listTools()).tools.find((t) => t.name === 'inventory');
      expect(tool?.annotations?.readOnlyHint).toBe(true);
      expect(JSON.stringify(tool?.inputSchema)).not.toContain('ops');
      const listed = await call(rita, 'inventory', { project: 'net/edge', host: 'fw-edge-01' });
      expect(listed.isError).toBe(false);
      expect(listed.text).toContain('fw-edge-01');
      const ritaLab = await agent(tokens.ritaLab as string);
      expect(await call(ritaLab, 'inventory', { project: project.id })).toMatchObject({
        isError: true,
      });
    });

    it("scenarios: reads a flow's verdict; a check only with a token that allows run control (AFS-45)", async () => {
      const rita = await agent(tokens.rita as string);
      const read = await json(rita, 'scenarios', { flow: 'net/edge/flows/change.flow.yaml' });
      expect(read).toMatchObject({
        flow: 'flows/change.flow.yaml',
        commit: project.commit,
        hasScenarios: false,
        verdict: 'not-checked',
      });
      expect(await call(rita, 'scenarios', { flow: 'net/edge' })).toMatchObject({ isError: true });
      const omar = await agent(tokens.omar as string);
      const asked = await call(omar, 'scenarios', {
        flow: 'net/edge/flows/change.flow.yaml',
        check: true,
      });
      expect(asked).toMatchObject({ isError: true });
      expect(asked.text).toContain('may not check scenarios');
      // Allowed to ask: the API's answer (this flow has no scenarios file).
      const drives = await agent(tokens.omarDrives as string);
      const refused = await call(drives, 'scenarios', {
        flow: 'net/edge/flows/change.flow.yaml',
        check: true,
      });
      expect(refused).toMatchObject({ isError: true });
      expect(refused.text).toContain('has no scenarios');
    });

    it('a request from outside cannot pass for the MCP tools', async () => {
      await fetch(`${url}/api/v2/runs?limit=1`, {
        headers: { authorization: `Bearer ${tokens.dana}`, 'x-afs-mcp': 'guessed' },
      });
      const sources = (await listAudit(db(), {})).entries.map((e) => e.source);
      expect(sources).not.toContain(undefined);
      const r = await app.inject({
        method: 'POST',
        url: `/api/v2/runs/nothing/cancel`,
        headers: { authorization: `Bearer ${tokens.dana}`, 'x-afs-mcp': 'guessed' },
      });
      expect(r.statusCode).toBe(404);
      expect((await listAudit(db(), { action: 'run.stop' })).entries[0]?.source).toBe('api');
    });
  });
}
