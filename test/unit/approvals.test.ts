// Approval gates (AFS-28), with Ansible played by the test: a run of a flow with an approval
// waits at it holding no worker; only someone allowed decides it (the approve grant, the
// approval's approvers, not who launched it); the run goes on with the segment the decision
// picks, also after a restart; a gate whose time ran out times out; a stopped run asks nobody.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunView } from '@ansible-flow/core/protocol';
import { runsDir } from '@ansible-flow/node/run/pastRuns';
import type { RunFlowHooks, RunFlowRequest } from '@ansible-flow/node/run/runFlow';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createGrant } from '../../src/server/access/grants';
import { buildApp } from '../../src/server/app';
import {
  approvedPath,
  compareRuns,
  gatesOf,
  PATH_STEPS,
  type RunSide,
  rejectedPath,
  resumeDecided,
  timeOutDue,
} from '../../src/server/approvals/gates';
import { notHere } from '../../src/server/approvals/notHere';
import { comparedLines } from '../../src/server/approvals/types';
import { listAudit } from '../../src/server/audit/store';
import { createRunToken, createToken, listTokens } from '../../src/server/auth/tokens';
import { createGroup, createUser, setMembers } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { prepareLaunch, withoutSecrets } from '../../src/server/launch/prepare';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import {
  createProject,
  createWorkspace,
  type Project,
  updateWorkspace,
} from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { cutOf } from '../../src/server/runs/cut';
import { Executor, type ExecutorOptions } from '../../src/server/runs/executor';
import { RunQueue } from '../../src/server/runs/queue';
import { createCredential } from '../../src/server/secrets/credentials';
import { seal } from '../../src/server/secrets/crypto';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { type TestRepo, testRepo } from './helpers/repo';

const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const FLOW = readFileSync(join(__dirname, '../fixtures/approval.flow.yaml'), 'utf8');
const TWO_GATES = readFileSync(join(__dirname, '../fixtures/two-gates.flow.yaml'), 'utf8');
const GATE = '01JCRBN0000000000000000003';
const root = mkdtempSync(join(tmpdir(), 'afs-approvals-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const carried = { afd_hostsets: { flow_gate_waiting: ['fw-edge-01'] }, afd_gate_empty: false };
/** What the start segment ends with, when a test says something else than `carried`. */
let startsWith: Record<string, unknown> | undefined;
const stats = (custom: Record<string, unknown>) =>
  `${JSON.stringify({ event: 'stats', hosts: {}, custom })}\n`;

let database: Database;
let git: Git;
let sync: ProjectSync;
let queue: RunQueue;
let app: FastifyInstance;
let source: TestRepo;
let project: Project;
let config: string;
let twoGates: string;
const token: Record<string, string> = {};
const ids: Record<string, string> = {};
let workspaceId: string;
/** The playbooks Ansible was asked to run, with their inputs. */
const ran: {
  playbook: string;
  inputs: Record<string, unknown>;
  options: string[];
  runTokens: number;
}[] = [];

beforeAll(async () => {
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const db = database.db;
  const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
  git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  sync = new ProjectSync(db, git, log);
  queue = new RunQueue(db, 'sqlite', key, { maxRuns: 4, perProject: 4 });
  source = testRepo({
    'flows/change.flow.yaml': FLOW,
    'flows/two-gates.flow.yaml': TWO_GATES,
    'inventory/hosts.yaml': 'all:\n  hosts:\n    fw-edge-01: {}\n',
  });
  const workspace = await createWorkspace(db, { key: 'net', name: 'Network' });
  workspaceId = workspace.id;
  project = (await sync.sync(
    (
      await createProject(
        db,
        workspace.id,
        { key: 'edge', name: 'Edge', gitUrl: source.dir, pollSeconds: 0 },
        true,
      )
    ).id,
  )) as Project;
  config = (
    await new LaunchConfigs(db, git).create(project.id, {
      name: 'Change',
      flowFile: 'flows/change.flow.yaml',
      inventory: 'inventory/hosts.yaml',
      inputs: { devices: ['fw-edge-01'] },
      // AFS-111: real runs wait for a person; check runs approve by themselves.
      mode: 'real',
    })
  ).id;
  twoGates = (
    await new LaunchConfigs(db, git).create(project.id, {
      name: 'Two gates',
      flowFile: 'flows/two-gates.flow.yaml',
      inventory: 'inventory/hosts.yaml',
      inputs: { devices: ['fw-edge-01'] },
      // AFS-111: real runs wait for a person; check runs approve by themselves.
      mode: 'real',
    })
  ).id;
  // dana launches (an administrator); omar approves for the change board; gary may approve,
  // but is not on the board; rita only reads.
  for (const [login, admin] of [
    ['dana', true],
    ['omar', false],
    ['gary', false],
    ['rita', false],
  ] as const) {
    ids[login] = (await createUser(db, { login, name: login, password: 'x'.repeat(12), admin })).id;
    token[login] = (await createToken(db, ids[login] as string, { name: 't' })).token;
  }
  const board = await createGroup(db, { name: 'change-board' });
  await setMembers(db, board.id, [ids.omar as string]);
  for (const [who, level] of [
    [{ group: 'change-board' }, 'approve'],
    [{ user: 'gary' }, 'approve'],
    [{ user: 'rita' }, 'ro'],
  ] as const)
    await createGrant(db, workspace.id, { ...who, level }, 'dana');
  app = buildApp({ log, database, instance: 'test', runs: queue });
});
afterAll(async () => {
  await app?.close();
  await sync.stop();
  await database.close();
  source.remove();
});

/** Ansible: the start segment carries the hosts waiting at the gate; the others end. */
function executor(
  dataDir: string,
  follow?: ExecutorOptions['follow'],
  options: Partial<ExecutorOptions> = {},
) {
  return new Executor(
    {
      db: database.db,
      git,
      sync,
      queue,
      key,
      log: createLogger({ level: 'error', format: 'json', write: () => undefined }),
    },
    {
      dataDir,
      engine: 'docker',
      image: 'afd-ee:2.19',
      worker: 'test-worker',
      slots: 2,
      timeoutMs: 60_000,
      heartbeatMs: 30,
      pollMs: 20,
      dbAgainMs: 20,
      ...options,
      server: () => ({ url: 'https://afs.example.net', verifyTls: false }),
      ...(follow ? { follow } : {}),
      runner: async (request: RunFlowRequest, hooks: RunFlowHooks) => {
        // AFS-116: what the run's container gets to reach the server, and its token meanwhile.
        const env = request.env as { options?: string[] };
        const tokens = await database.db
          .selectFrom('api_token')
          .select('id')
          .where('run_id', 'is not', null)
          .execute();
        ran.push({
          playbook: request.playbook,
          inputs: request.inputs,
          options: env.options ?? [],
          runTokens: tokens.length,
        });
        const dir = join(runsDir(request.storage, request.doc.flow.id), request.id);
        mkdirSync(dir, { recursive: true });
        if (follow) {
          const spec = {
            command: 'docker',
            args: ['run', 'img', 'sh', '-c', "ansible-playbook 'x'"],
          };
          const going = await hooks.execute?.(spec as never, {}, () => false);
          const rc = await going?.exit;
          return {
            id: request.id,
            mode: request.mode,
            state: 'done',
            rc,
            error: 'The run produced no events',
          } as RunView;
        }
        writeFileSync(
          join(dir, 'events.jsonl'),
          request.playbook.endsWith('seg_start.yml') ? stats(startsWith ?? carried) : stats({}),
        );
        return {
          id: request.id,
          mode: request.mode,
          startedAt: request.startedAt,
          state: 'done',
          rc: 0,
        } as RunView;
      },
    },
  );
}

async function launch(
  which = config,
  by = 'dana',
  request: { limit?: string; mode?: 'check' } = {},
) {
  const c = (await new LaunchConfigs(database.db, git).get(which)) as NonNullable<
    Awaited<ReturnType<LaunchConfigs['get']>>
  >;
  const prepared = await prepareLaunch({ db: database.db, git, sync }, c, request);
  if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
  return queue.enqueue(
    prepared.launch,
    withoutSecrets(prepared.launch, prepared.form.fields).inputs,
    { id: ids[by] as string, login: by },
    'Change',
  );
}
const until = async (check: () => Promise<boolean>, ms = 20_000) => {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Waited too long');
};
const stateIs = (id: string, state: string) =>
  until(async () => (await queue.get(id))?.state === state);
const call = (who: string, method: string, url: string, payload?: object) =>
  app.inject({
    method: method as 'GET',
    url,
    headers: { authorization: `Bearer ${token[who]}` },
    ...(payload ? { payload } : {}),
  });
const segmentOf = (playbook: string) => /seg_([a-z-]+)\.yml$/.exec(playbook)?.[1];

describe("a run's own token (AFS-116)", () => {
  it('reaches the server from the run, ends with each turn, and is in no list of tokens', async () => {
    const ex = executor(join(root, 'data-token'));
    ran.length = 0;
    const run = await launch();
    await ex.start();
    await stateIs(run.id, 'waiting');
    await ex.stop();
    // AFS-417: a run waiting for an approval has not ended: Not ended (going) lists it.
    expect((await queue.list({ state: 'going' })).map((r) => r.id)).toContain(run.id);
    const [first] = ran;
    // The container gets the address, a token and whether to check the certificate, by name.
    for (const name of ['AFS_URL', 'AFS_TOKEN', 'AFS_VALIDATE_CERTS'])
      expect(first?.options.join(' ')).toContain(`-e ${name}`);
    // The token existed while the run ran, and is gone now it waits for a person.
    expect(first?.runTokens).toBe(1);
    expect(
      await database.db.selectFrom('api_token').select('id').where('run_id', '=', run.id).execute(),
    ).toEqual([]);
    expect(await listTokens(database.db, ids.dana as string)).not.toContainEqual(
      expect.objectContaining({ name: `Run ${run.number}` }),
    );
    expect((await call('dana', 'POST', `/api/v2/runs/${run.id}/cancel`)).statusCode).toBe(202);
  });

  it('decides no approval, even for someone who may', async () => {
    const ex = executor(join(root, 'data-token-2'));
    const run = await launch();
    await ex.start();
    await stateIs(run.id, 'waiting');
    await ex.stop();
    // omar may decide; a token of a run he launched may not.
    const token = await createRunToken(
      database.db,
      { id: run.id, number: run.number, by: ids.omar as string, workspace: workspaceId },
      new Date(Date.now() + 60_000),
    );
    const reply = await app.inject({
      method: 'POST',
      url: `/api/v2/runs/${run.id}/approvals/${GATE}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { decision: 'approved', comment: 'from a flow' },
    });
    expect(reply.statusCode).toBe(403);
    expect(reply.json().message).toContain("A run's token does not decide approvals");
    expect((await gatesOf(database.db, run.id))[0]?.status).toBe('waiting');
    expect((await call('dana', 'POST', `/api/v2/runs/${run.id}/cancel`)).statusCode).toBe(202);
  });
});

describe('a run of a flow with an approval', () => {
  it('in check mode approves by itself, as a skeleton run in VS Code does (AFS-111)', async () => {
    const ex = executor(join(root, 'data-check'));
    ran.length = 0;
    const c = (await new LaunchConfigs(database.db, git).get(config)) as NonNullable<
      Awaited<ReturnType<LaunchConfigs['get']>>
    >;
    const prepared = await prepareLaunch({ db: database.db, git, sync }, c, { mode: 'check' });
    if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
    const run = await queue.enqueue(
      prepared.launch,
      withoutSecrets(prepared.launch, prepared.form.fields).inputs,
      { id: ids.dana as string, login: 'dana' },
      'Change',
    );
    await ex.start();
    await stateIs(run.id, 'succeeded');
    await ex.stop();
    // The whole playbook, once: no segment, no gate, nobody asked.
    expect(ran.map((r) => segmentOf(r.playbook))).toEqual([undefined]);
    expect(await gatesOf(database.db, run.id)).toEqual([]);
  });

  it.each([
    ['data-guard', 'fw-01', 'fw-01,localhost', undefined],
    // AFS-571: a limit that leaves a device out keeps localhost in, and Ansible is asked whether it did.
    ['data-guard-not', 'all:!sw-01', "'all,!sw-01,localhost'", 'all,!sw-01,localhost'],
  ])(
    'AFS-466: asks before Ansible starts whether the localhost it adds is a device, and says why it did not start (%s)',
    async (folder, limit, given, keep) => {
      const why =
        'Not started: part of this run works on the controller, and the inventory has localhost as a host this run would reach';
      let command = '';
      let facts: Record<string, unknown> = {};
      const ex = executor(join(root, folder), (spec, _env, log) => {
        command = spec.args.at(-1) ?? '';
        const [dir] = readdirSync(join(root, folder), { recursive: true })
          .map(String)
          .filter((f) => f.endsWith('limit_guard.json'));
        facts = JSON.parse(readFileSync(join(root, folder, dir as string), 'utf8'));
        log(why);
        return {
          exit: Promise.resolve(5),
          terminate() {},
          leave() {},
          left: false,
          notStarted: false,
        };
      });
      const run = await launch(config, 'dana', { limit });
      await ex.start();
      await stateIs(run.id, 'failed');
      await ex.stop();
      expect(command).toMatch(/limit_guard\.py && ansible-playbook 'x' --limit /);
      expect(command.split(' --limit ')[1]).toBe(given);
      // The limit as it was given: what localhost lets in beyond it is what the check looks for.
      expect(facts).toMatchObject({ limit, hosts: expect.arrayContaining(run.targets) });
      expect(facts.keep).toBe(keep);
      expect((await queue.get(run.id))?.error).toBe(why);
    },
  );
  it('AFS-571: is refused at the check with a limit that cannot keep the controller in', async () => {
    const c = (await new LaunchConfigs(database.db, git).get(config)) as NonNullable<
      Awaited<ReturnType<LaunchConfigs['get']>>
    >;
    const check = (request: Parameters<typeof prepareLaunch>[2]) =>
      prepareLaunch({ db: database.db, git, sync }, c, { mode: 'real', ...request });
    const limit = 'all,!localhost';
    expect(await check({ limit })).toMatchObject({
      ok: false,
      problems: [{ field: 'limit', message: expect.stringContaining('all,!localhost leaves out') }],
    });
    // A check asks for no approval, and chosen hosts of a run again take the limit's place.
    for (const request of [
      { limit, mode: 'check' },
      { limit, heldToHosts: true },
      { limit: 'all,!sw-01' },
    ])
      expect((await check(request as never)).ok, JSON.stringify(request)).toBe(true);
  });

  it('says which hosts did not get to it, where they fell out and why (AFS-571)', async () => {
    const ex = executor(join(root, 'data-nothere'));
    const run = await launch();
    await ex.start();
    await stateIs(run.id, 'waiting');
    await ex.stop();
    const CHECK = '01JCRBN0000000000000000002';
    const view = (await queue.view(run.id)) as RunView;
    await database.db
      .updateTable('run')
      .set({
        limit_hosts_json: JSON.stringify(['fw-edge-01', 'fw-edge-02', 'fw-edge-03', 'fw-edge-04']),
        view_json: JSON.stringify({
          ...view,
          summary: {
            outcome: {},
            failures: [{ host: 'fw-edge-03', node: CHECK, msg: 'The window is closed' }],
            unreachable: [],
            hosts: ['fw-edge-01', 'fw-edge-02', 'fw-edge-03'],
            nodes: { [CHECK]: { ok_hosts: ['fw-edge-01'] } },
            problems: {
              [CHECK]: {
                'fw-edge-02': { status: 'unreachable', msg: 'No route to host' },
                'fw-edge-03': { status: 'failed', msg: 'The window is closed' },
              },
            },
          },
        }),
      })
      .where('id', '=', run.id)
      .execute();
    const [gate] = await gatesOf(database.db, run.id);
    const absent = await notHere({ git, queue }, gate as never);
    expect(absent?.map((h) => h.name).sort()).toEqual(['fw-edge-02', 'fw-edge-03', 'fw-edge-04']);
    const of = (name: string) => absent?.find((h) => h.name === name);
    expect(of('fw-edge-02')?.words).toBe('unreachable at Check the change window');
    expect(of('fw-edge-02')?.reason).toContain('No route to host');
    expect(of('fw-edge-03')).toEqual({
      name: 'fw-edge-03',
      words: 'failed at Check the change window',
      reason: 'The window is closed',
    });
    expect(of('fw-edge-04')?.words).toBe('not reached');
    // Reading it leaves the run's counts alone: it has not ended.
    expect((await queue.get(run.id))?.counts).toBeUndefined();
    // Over HTTP too, here on a server that cannot read the flow: named, and that it is not known why.
    const [told] = (await call('omar', 'GET', `/api/v2/runs/${run.id}/approvals`)).json();
    expect(told.notHere).toHaveLength(3);
    expect(told.notHere[0].words).toBe('did not get here, and the run does not say why');
    const [listed] = (await call('omar', 'GET', '/api/v2/approvals')).json();
    expect(listed.gate.notHere).toHaveLength(3);
    expect((await call('dana', 'POST', `/api/v2/runs/${run.id}/cancel`)).statusCode).toBe(202);
  });

  it('waits at it, holding no worker; the right person approves, and it goes on', async () => {
    const ex = executor(join(root, 'data-1'));
    ran.length = 0;
    const run = await launch();
    await ex.start();
    await stateIs(run.id, 'waiting');
    expect(ran.map((r) => segmentOf(r.playbook))).toEqual(['start']);
    const view = (await queue.view(run.id)) as RunView;
    expect(view.approvals?.[GATE]).toMatchObject({ status: 'waiting' });
    const [gate] = await gatesOf(database.db, run.id);
    expect(gate).toMatchObject({
      status: 'waiting',
      approvers: ['change-board'],
      message: 'Check the change ticket first',
    });
    // 30 minutes from now.
    expect(Date.parse(gate?.deadline ?? '') - Date.now()).toBeGreaterThan(29 * 60_000);

    // Who may decide it.
    const mine = async (who: string) =>
      (await call(who, 'GET', `/api/v2/runs/${run.id}/approvals`)).json()[0];
    expect(await mine('omar')).toMatchObject({ mayDecide: true });
    expect(await mine('gary')).toMatchObject({
      mayDecide: false,
      why: 'Only change-board may decide this approval',
    });
    expect(await mine('rita')).toMatchObject({ mayDecide: false });
    expect(await mine('dana')).toMatchObject({
      mayDecide: false,
      why: 'You launched this run, so others decide its approvals (only an administrator can change that)',
    });
    const decide = (who: string, decision: string, comment?: string) =>
      call(who, 'POST', `/api/v2/runs/${run.id}/approvals/${GATE}`, {
        decision,
        ...(comment ? { comment } : {}),
      });
    expect((await decide('rita', 'approved')).statusCode).toBe(403);
    expect((await decide('gary', 'approved')).statusCode).toBe(403);
    expect((await decide('dana', 'approved')).statusCode).toBe(403);
    // The inbox: omar's to decide, gary sees it and why not.
    const inbox = (await call('omar', 'GET', '/api/v2/approvals')).json();
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({
      // AFS-274: it names its workspace.
      run: {
        id: run.id,
        flow: { file: 'flows/change.flow.yaml' },
        workspace: { key: 'net', name: 'Network' },
      },
      requestedBy: 'dana',
      mayDecide: true,
      gate: { node: { key: 'gate' }, hosts: ['fw-edge-01'] },
    });
    expect((await call('gary', 'GET', '/api/v2/approvals')).json()[0]).toMatchObject({
      mayDecide: false,
    });
    // AFS-274: of one workspace when asked; one the person may not see is not there.
    expect((await call('omar', 'GET', '/api/v2/approvals?workspace=net')).json()).toHaveLength(1);
    expect((await call('omar', 'GET', '/api/v2/approvals?workspace=nowhere')).statusCode).toBe(404);

    const decided = await decide('omar', 'approved', 'Window confirmed with the NOC');
    expect(decided.statusCode).toBe(200);
    expect((await decide('omar', 'rejected')).statusCode).toBe(409);
    await stateIs(run.id, 'succeeded');
    await ex.stop();
    expect(ran.map((r) => segmentOf(r.playbook))).toEqual(['start', 'gate-approved']);
    expect(ran[1]?.inputs).toMatchObject({ afd_hostsets: carried.afd_hostsets });
    expect(ran[1]?.inputs.afd_gate_outcome).toBe('approved');
    expect(((await queue.view(run.id)) as RunView).approvals?.[GATE]).toMatchObject({
      status: 'approved',
      by: 'omar',
      comment: 'Window confirmed with the NOC',
    });
    expect((await queue.segments(run.id)).map((s) => s.name)).toEqual(['start', 'gate-approved']);
    const audit = (await listAudit(database.db, { action: 'approval.decide', result: 'ok' }))
      .entries;
    expect(audit[0]).toMatchObject({
      actor: { login: 'omar' },
      // AFS-133: the approval by its title, and the comment it was decided with.
      detail: {
        decision: 'approved',
        approval: inbox[0].gate.node.title,
        comment: 'Window confirmed with the NOC',
      },
    });
    expect((await call('omar', 'GET', '/api/v2/approvals')).json()).toEqual([]);
    // AFS-133: decided ones are listed apart, newest first, with who and why.
    const history = (await call('gary', 'GET', '/api/v2/approvals?decided=1')).json();
    expect(history[0]).toMatchObject({
      run: { id: run.id, workspace: { key: 'net', name: 'Network' } },
      mayDecide: false,
      gate: { status: 'approved', decidedBy: 'omar', comment: 'Window confirmed with the NOC' },
    });
  });

  it('asks nobody when a waiting device has a masked name: nothing runs on made-up devices (AFD-557)', async () => {
    const masked = { ...carried, afd_hostsets: { flow_gate_waiting: ['********-edge-01'] } };
    ran.length = 0;
    const ex = executor(join(root, 'data-masked'));
    await ex.start();
    try {
      startsWith = masked;
      const run = await launch();
      await stateIs(run.id, 'failed');
      expect((await queue.get(run.id))?.error).toContain('before the approval');
      expect(await gatesOf(database.db, run.id)).toEqual([]);
      startsWith = undefined;
      // One that opened with such a name, on a server before this check.
      const old = await launch();
      await stateIs(old.id, 'waiting');
      await database.db
        .updateTable('run_gate')
        .set({ carried_json: JSON.stringify(masked) })
        .where('run_id', '=', old.id)
        .execute();
      await call('omar', 'POST', `/api/v2/runs/${old.id}/approvals/${GATE}`, {
        decision: 'approved',
      });
      await stateIs(old.id, 'failed');
      expect((await queue.get(old.id))?.error).toContain('after the approval');
      expect(ran.map((r) => segmentOf(r.playbook))).toEqual(['start', 'start']);
    } finally {
      startsWith = undefined;
      await ex.stop();
    }
  });

  it('refuses a rejection without a comment, names who may decide and people by name (AFS-146)', async () => {
    await database.db
      .updateTable('user_account')
      .set({ name: 'Omar Haddad' })
      .where('login', '=', 'omar')
      .execute();
    await database.db
      .updateTable('user_account')
      .set({ name: 'Dana Ruiz' })
      .where('login', '=', 'dana')
      .execute();
    try {
      const ex = executor(join(root, 'data-146'));
      const run = await launch();
      await ex.start();
      await stateIs(run.id, 'waiting');
      // Whatever asks (the pages, the canvas, the API): no comment, no rejection.
      for (const comment of [undefined, '   ']) {
        const refused = await call('omar', 'POST', `/api/v2/runs/${run.id}/approvals/${GATE}`, {
          decision: 'rejected',
          ...(comment !== undefined ? { comment } : {}),
        });
        expect(refused.statusCode).toBe(400);
        expect(refused.json()).toMatchObject({ error: 'comment_required' });
      }
      expect((await gatesOf(database.db, run.id))[0]?.status).toBe('waiting');
      // The refused try names the approval by its title in the audit log, not by its key, and
      // the run by its flow and number.
      const refusedEntry = (
        await listAudit(database.db, { action: 'approval.decide', result: 'refused' })
      ).entries.find((e) => e.object.id === run.id);
      expect(refusedEntry?.detail?.approval).toBe('Approve the change');
      // AFS-361: a caller that put an object where the approval goes: no "[object Object]".
      const odd = await call(
        'omar',
        'POST',
        `/api/v2/runs/${run.id}/approvals/${encodeURIComponent(String({}))}`,
        {
          decision: 'approved',
        },
      );
      expect(odd.statusCode).toBe(404);
      const oddEntry = (
        await listAudit(database.db, { action: 'approval.decide', result: 'refused' })
      ).entries.find((e) => e.object.id === run.id && e.detail?.error === 'not_found');
      expect(oddEntry).toBeDefined();
      expect(oddEntry?.detail?.approval).toBeUndefined();
      expect(refusedEntry?.object.name).toBe(`Engine test · approval segments #${run.number}`);

      // Who may decide, by name; what the approver needs; who launched it, by name.
      const [mine] = (await call('dana', 'GET', `/api/v2/runs/${run.id}/approvals`)).json();
      expect(mine.deciders).toEqual(['change-board']);
      const [inbox] = (await call('omar', 'GET', '/api/v2/approvals')).json();
      expect(inbox).toMatchObject({
        requestedBy: 'dana',
        requestedByName: 'Dana Ruiz',
        run: { mode: 'real', projectName: 'Edge', inputs: { devices: ['fw-edge-01'] } },
        gate: { deciders: ['change-board'] },
      });

      const rejected = await call('omar', 'POST', `/api/v2/runs/${run.id}/approvals/${GATE}`, {
        decision: 'rejected',
        comment: 'Window not confirmed',
      });
      expect(rejected.statusCode).toBe(200);
      expect(rejected.json()).toMatchObject({ decidedBy: 'omar', decidedByName: 'Omar Haddad' });
      await stateIs(run.id, 'succeeded');
      await ex.stop();
      expect(((await queue.view(run.id)) as RunView).approvals?.[GATE]).toMatchObject({
        status: 'rejected',
        by: 'Omar Haddad',
      });
      // AFS-193: the host's own output has the approval it waited at and how it was decided.
      const host = (await call('rita', 'GET', `/api/v2/runs/${run.id}/hosts/fw-edge-01`)).json();
      expect(host.steps).toContainEqual({
        node: GATE,
        step: 'Approve the change',
        entries: [{ task: 'by Omar Haddad', status: 'rejected', msg: 'Window not confirmed' }],
      });
      // A run that failed because its approval was rejected is filtered as rejected, not failed.
      await database.db
        .updateTable('run')
        .set({ state: 'failed' })
        .where('id', '=', run.id)
        .execute();
      const listed = async (state: string) =>
        ((await call('dana', 'GET', `/api/v2/runs?state=${state}`)).json() as { id: string }[]).map(
          (r) => r.id,
        );
      expect(await listed('rejected')).toContain(run.id);
      expect(await listed('failed')).not.toContain(run.id);
    } finally {
      await database.db
        .updateTable('user_account')
        .set({ name: 'omar' })
        .where('login', '=', 'omar')
        .execute();
      await database.db
        .updateTable('user_account')
        .set({ name: 'dana' })
        .where('login', '=', 'dana')
        .execute();
    }
  });

  it('waits across a restart; a gate whose time ran out times out, through the timeout port', async () => {
    ran.length = 0;
    // AFD-560: what the first part made, as Python writes it.
    const raw = (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON;
    const facts = { version: raw('17.0'), id: raw('664280945037056789') };
    startsWith = { ...carried, afd_carried: { 'fw-edge-01': facts } };
    const first = executor(join(root, 'data-2'));
    const run = await launch();
    await first.start();
    await stateIs(run.id, 'waiting');
    // The server stops while the run waits: the run keeps waiting.
    await first.stop();
    expect((await queue.get(run.id))?.state).toBe('waiting');

    const second = executor(join(root, 'data-2'));
    await second.start();
    await database.db
      .updateTable('run_gate')
      .set({ deadline: new Date(Date.now() - 1000).toISOString() })
      .where('run_id', '=', run.id)
      .execute();
    expect(await timeOutDue(database.db, queue)).toEqual([run.id]);
    await stateIs(run.id, 'succeeded');
    await second.stop();
    startsWith = undefined;
    expect(ran.map((r) => segmentOf(r.playbook))).toEqual(['start', 'gate-rejected']);
    expect(ran[1]?.inputs.afd_gate_outcome).toBe('timeout');
    expect(JSON.stringify(ran[1]?.inputs)).toContain('{"version":17.0,"id":664280945037056789}');
    expect(((await queue.view(run.id)) as RunView).approvals?.[GATE]).toMatchObject({
      status: 'timed out',
      by: 'the server',
    });
    // AFS-570: as every other decision, in the audit log.
    expect(
      (await listAudit(database.db, { action: 'approval.time-out' })).entries.map((e) => [
        e.object.id,
        e.source,
        e.detail,
      ]),
    ).toEqual([[run.id, 'server', { approval: 'Approve the change', decision: 'timed out' }]]);
  });

  it('AFS-470: a decision after the deadline is not taken: the gate times out', async () => {
    ran.length = 0;
    const ex = executor(join(root, 'data-late'));
    const run = await launch();
    await ex.start();
    await stateIs(run.id, 'waiting');
    // Its time ran out a moment ago; the server's look every 15 s has not come yet.
    await database.db
      .updateTable('run_gate')
      .set({ deadline: new Date(Date.now() - 1000).toISOString() })
      .where('run_id', '=', run.id)
      .execute();
    const [gate] = (await call('omar', 'GET', `/api/v2/runs/${run.id}/approvals`)).json();
    expect(gate).toMatchObject({ mayDecide: false, why: expect.stringContaining('ran out') });
    const late = await call('omar', 'POST', `/api/v2/runs/${run.id}/approvals/${GATE}`, {
      decision: 'approved',
    });
    expect(late.statusCode, late.body).toBe(409);
    expect(late.json()).toMatchObject({
      error: 'decided',
      message: expect.stringMatching(/^Your decision was not taken: .* ran out at /),
    });
    await stateIs(run.id, 'succeeded');
    await ex.stop();
    expect((await gatesOf(database.db, run.id))[0]).toMatchObject({
      status: 'timed out',
      decidedBy: 'the server',
    });
    expect(ran.map((r) => segmentOf(r.playbook))).toEqual(['start', 'gate-rejected']);
  });

  it('AFS-470: a decision and the run going on are one write; a run left behind goes on', async () => {
    ran.length = 0;
    const ex = executor(join(root, 'data-crash'));
    const run = await launch();
    await ex.start();
    await stateIs(run.id, 'waiting');
    await ex.stop();
    const decide = () =>
      call('omar', 'POST', `/api/v2/runs/${run.id}/approvals/${GATE}`, { decision: 'approved' });
    // The server dies as the run goes back to the queue.
    await sql`create trigger dies before update of state on run when new.state = 'queued'
      begin select raise(abort, 'the server died'); end`.execute(database.db);
    const cut = await decide();
    await sql`drop trigger dies`.execute(database.db);
    expect(cut.statusCode).toBe(500);
    expect((await gatesOf(database.db, run.id))[0]?.status).toBe('waiting');
    // One that a server left between the two writes, when they were two.
    await database.db
      .updateTable('run_gate')
      .set({ status: 'approved', decided_by: 'omar', decided_at: new Date().toISOString() })
      .where('run_id', '=', run.id)
      .execute();
    expect(await resumeDecided(database.db, queue)).toEqual({ went: [run.id], ended: [] });
    expect(await resumeDecided(database.db, queue)).toEqual({ went: [], ended: [] });
    const next = executor(join(root, 'data-crash'));
    await next.start();
    await stateIs(run.id, 'succeeded');
    await next.stop();
    expect(ran.map((r) => segmentOf(r.playbook))).toEqual(['start', 'gate-approved']);
  });

  it('AFS-470: a run left behind goes on by itself only for 15 minutes after its decision', async () => {
    ran.length = 0;
    const ex = executor(join(root, 'data-old'));
    const decidedAt = new Date('2026-11-02T09:14:00.000Z');
    const later = (ms: number) => new Date(decidedAt.getTime() + ms);
    const left = async (at: string | null) => {
      const run = await launch();
      await stateIs(run.id, 'waiting');
      await database.db
        .updateTable('run_gate')
        .set({ status: 'approved', decided_by: 'omar', decided_at: at })
        .where('run_id', '=', run.id)
        .execute();
      return run;
    };
    await ex.start();
    const recent = await left(decidedAt.toISOString());
    await ex.stop();
    const limit = 15 * 60_000;
    expect(await resumeDecided(database.db, queue, later(limit))).toEqual({
      went: [recent.id],
      ended: [],
    });
    expect((await queue.get(recent.id))?.state).toBe('queued');
    await queue.cancel(recent.id, 'dana');

    const again = executor(join(root, 'data-old'));
    await again.start();
    const old = await left(decidedAt.toISOString());
    const undated = await left(null);
    await again.stop();
    const told: string[] = [];
    const onEnded = queue.onEnded;
    queue.onEnded = (id) => told.push(id);
    const looked = await resumeDecided(database.db, queue, later(limit + 1000));
    queue.onEnded = onEnded;
    expect(looked.went).toEqual([]);
    // One whose decision has no time is not taken for a recent one.
    expect(looked.ended.map((e) => e.run).sort()).toEqual([old.id, undated.id].sort());
    expect(told.sort()).toEqual([old.id, undated.id].sort());
    const run = await queue.get(old.id);
    expect(run?.state).toBe('failed');
    expect(run?.endedAt).toBe(later(limit + 1000).toISOString());
    expect(run?.error).toMatch(
      /^The approval .+ was approved at 2026-11-02 09:14 UTC by .+, but the server stopped before the run went on\. Nothing after the approval ran\. .*start it again$/,
    );
    // The decision stays, and what the run shows ends at the approval, not as gone past it.
    expect((await gatesOf(database.db, old.id))[0]?.status).toBe('approved');
    const view = (await queue.view(old.id)) as RunView & { stoppedAt?: string };
    expect(view).toMatchObject({ state: 'error', error: run?.error, stoppedAt: GATE });
    expect(view.rc).toBeUndefined();
    expect(view.approvals?.[GATE]?.status).toBe('approved');
    expect(cutOf({ state: 'failed' }, view, [{ id: GATE, type: 'approval' }])).toEqual({
      stoppedAt: GATE,
      approval: true,
      between: true,
    });
    const audit = (await listAudit(database.db, { action: 'run.not-resumed' })).entries;
    expect(audit.map((a) => a.object?.id).sort()).toEqual([old.id, undated.id].sort());
    expect(ran.every((r) => segmentOf(r.playbook) === 'start')).toBe(true);
  });

  it('a run stopped while it waits asks nobody any more', async () => {
    const ex = executor(join(root, 'data-3'));
    const run = await launch();
    await ex.start();
    await stateIs(run.id, 'waiting');
    await ex.stop();
    expect((await call('dana', 'POST', `/api/v2/runs/${run.id}/cancel`)).statusCode).toBe(202);
    expect((await gatesOf(database.db, run.id))[0]?.status).toBe('cancelled');
    // AFS-110: what the canvas shows ends too: no longer waiting, said who stopped it.
    const view = (await queue.view(run.id)) as RunView;
    expect(view.state).toBe('error');
    expect(view.errorCode).toBe('cancelled');
    expect(view.error).toBe('Stopped by dana before it went on');
    // No exit code (an exit 0 read as success), and the gate says who cancelled it.
    expect(view.rc).toBeUndefined();
    const gate = await database.db
      .selectFrom('run_gate')
      .select('decided_by')
      .where('run_id', '=', run.id)
      .executeTakeFirst();
    expect(gate?.decided_by).toBe('dana');
    expect(view.approvals?.[GATE]).toBeUndefined();
    expect((await call('omar', 'GET', '/api/v2/approvals')).json()).toEqual([]);
    const late = await call('omar', 'POST', `/api/v2/runs/${run.id}/approvals/${GATE}`, {
      decision: 'approved',
    });
    expect(late.statusCode).toBe(409);
  });

  it('the workspace may let who launched a run decide it', async () => {
    const ex = executor(join(root, 'data-4'));
    const run = await launch();
    await ex.start();
    await stateIs(run.id, 'waiting');
    // (This app has no workspace routes: the switch is set as PATCH /workspaces/:id sets it.)
    await updateWorkspace(database.db, project.workspace, { selfApprove: true });
    const decided = await call('dana', 'POST', `/api/v2/runs/${run.id}/approvals/gate`, {
      decision: 'rejected',
      comment: 'Not this week',
    });
    expect(decided.statusCode).toBe(200);
    await stateIs(run.id, 'succeeded');
    await ex.stop();
    await updateWorkspace(database.db, project.workspace, { selfApprove: false });
  });

  it('AFS-211: a launcher in the deciding group is told who else decides, by the API too', async () => {
    const board = await database.db
      .selectFrom('user_group')
      .select('id')
      .where('name', '=', 'change-board')
      .executeTakeFirstOrThrow();
    await setMembers(database.db, board.id, [ids.omar as string, ids.gary as string]);
    try {
      const ex = executor(join(root, 'data-211'));
      const run = await launch(config, 'omar');
      await ex.start();
      await stateIs(run.id, 'waiting');
      const [mine] = (await call('omar', 'GET', `/api/v2/runs/${run.id}/approvals`)).json();
      expect(mine).toMatchObject({ mayDecide: false, deciders: ['gary (change-board)'] });
      const refused = await call('omar', 'POST', `/api/v2/runs/${run.id}/approvals/${GATE}`, {
        decision: 'approved',
      });
      expect(refused.statusCode).toBe(403);
      expect(refused.json().message).toBe(
        'You launched this run, so others decide its approvals (only an administrator can change that). gary (change-board) decides it',
      );
      // With nobody in it the group cannot decide: an administrator can, and is what is said.
      await setMembers(database.db, board.id, []);
      const [none] = (await call('dana', 'GET', `/api/v2/runs/${run.id}/approvals`)).json();
      expect(none.deciders).toEqual([]);
      await setMembers(database.db, board.id, [ids.omar as string, ids.gary as string]);
      // The same names for everyone: the launcher does not decide it, whoever reads.
      const [theirs] = (await call('gary', 'GET', `/api/v2/runs/${run.id}/approvals`)).json();
      expect(theirs).toMatchObject({ mayDecide: true, deciders: ['gary (change-board)'] });
      expect(
        (
          await call('gary', 'POST', `/api/v2/runs/${run.id}/approvals/${GATE}`, {
            decision: 'approved',
          })
        ).statusCode,
      ).toBe(200);
      await stateIs(run.id, 'succeeded');
      await ex.stop();
    } finally {
      await setMembers(database.db, board.id, [ids.omar as string]);
    }
  });

  it('AFS-224: who an approval with no approvers asks, for the Approvers field', async () => {
    const asked = await call(
      'rita',
      'GET',
      `/api/v2/projects/${project.id}/approvers?path=flows/change.flow.yaml`,
    );
    expect(asked.statusCode).toBe(200);
    expect(asked.json()).toEqual({ approvers: ['change-board', 'gary'], selfApprove: false });
    expect((await call('rita', 'GET', `/api/v2/projects/${project.id}/approvers`)).statusCode).toBe(
      400,
    );
  });

  it('a flow whose approvals cannot wait for a person does not run: nothing is approved by itself', async () => {
    ran.length = 0;
    const ex = executor(join(root, 'data-5'));
    // AFS-499: said at the launch, so nothing is queued.
    await expect(launch(twoGates)).rejects.toThrow(/approvals cannot wait for a person/);
    // One an earlier version queued.
    const run = await launch(twoGates, 'dana', { mode: 'check' });
    await database.db.updateTable('run').set({ mode: 'real' }).where('id', '=', run.id).execute();
    await ex.start();
    await stateIs(run.id, 'failed');
    await ex.stop();
    expect(ran).toEqual([]);
    expect((await queue.get(run.id))?.error).toMatch(/approvals cannot wait for a person/);
  });

  it('AFS-271: says the steps an approval lets happen, and the last check run of its configuration', async () => {
    // An earlier check run of the same configuration that went well, the newest that had ended
    // when the run below is launched (an earlier test ran one too).
    const pause = () => new Promise((done) => setTimeout(done, 5));
    const earlier = await launch();
    const launchedAt = new Date();
    const endedAt = new Date(launchedAt.getTime() + 1).toISOString();
    await database.db
      .updateTable('run')
      .set({
        mode: 'check',
        state: 'succeeded',
        ended_at: endedAt,
        created_at: launchedAt.toISOString(),
      })
      .where('id', '=', earlier.id)
      .execute();
    await pause();
    // A check run launched after it and before the run below, still going at that launch: it ends
    // later, and what was not known at launch is not evidence.
    const going = await launch();
    await database.db
      .updateTable('run')
      .set({
        mode: 'check',
        state: 'failed',
        created_at: new Date().toISOString(),
        ended_at: '2999-01-01T00:00:00.000Z',
      })
      .where('id', '=', going.id)
      .execute();
    // A later check run of another configuration, which is not evidence for this one.
    const other = await launch(twoGates, 'dana', { mode: 'check' });
    await database.db
      .updateTable('run')
      .set({ mode: 'check', state: 'failed', ended_at: new Date().toISOString() })
      .where('id', '=', other.id)
      .execute();

    await new Promise((done) => setTimeout(done, 5));
    const ex = executor(join(root, 'data-271'));
    const run = await launch();
    await ex.start();
    await stateIs(run.id, 'waiting');
    const [mine] = (await call('omar', 'GET', `/api/v2/runs/${run.id}/approvals`)).json();
    expect(mine.after).toEqual(['Apply the change', 'Done']);
    expect(mine.next).toMatchObject({ approved: 'Apply the change', rejected: 'Notify on-call' });
    expect(mine.evidence).toMatchObject({
      checkRun: {
        id: earlier.id,
        number: earlier.number,
        state: 'succeeded',
        endedAt,
        sameCommit: true,
        // AFS-412: compared line by line; the same operation launched alike.
        compared: {
          commit: { is: 'same' },
          inputs: { is: 'same' },
          selection: { is: 'same' },
          inventory: { is: 'same' },
        },
      },
    });
    // AFS-412: the rejected way, kept as the gate opened.
    expect(mine.rejectedAfter).toEqual(['Notify on-call']);
    // AFS-431: kept when the gate opened, with a version a decision names.
    expect(mine.evidence).toMatchObject({ state: 'recorded', version: expect.any(String) });
    expect(Date.parse(mine.evidence.recordedAt)).not.toBeNaN();
    const kept = mine.evidence;

    // AFS-431: what happens to the check run later does not change what was kept.
    const commitThen = (
      await database.db
        .selectFrom('run')
        .select('commit_id')
        .where('id', '=', earlier.id)
        .executeTakeFirstOrThrow()
    ).commit_id;
    await database.db
      .updateTable('run')
      .set({ commit_id: 'f'.repeat(40), state: 'failed' })
      .where('id', '=', earlier.id)
      .execute();
    expect(
      (await call('omar', 'GET', `/api/v2/runs/${run.id}/approvals`)).json()[0].evidence,
    ).toEqual(kept);
    // A decision naming other evidence than the gate's is refused, with the gate's.
    const stale = await call('omar', 'POST', `/api/v2/runs/${run.id}/approvals/${GATE}`, {
      decision: 'approved',
      evidenceVersion: 'not-this-one',
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: 'evidence_changed', evidence: kept });
    await database.db
      .updateTable('run')
      .set({ commit_id: commitThen, state: 'succeeded' })
      .where('id', '=', earlier.id)
      .execute();

    // AFS-431: a gate that was already waiting when evidence began to be kept (SQL null): its
    // facts are read now, and change as the runs do.
    await database.db
      .updateTable('run_gate')
      .set({ evidence_json: null })
      .where('run_id', '=', run.id)
      .execute();

    // AFS-412: a check on four devices with a secret input, this run on three chosen ones with
    // another value of it. Compared from the sealed values: both copies shown read ***.
    const secret = 'check-only-s3cret';
    const hosts = (names: string[]) => JSON.stringify({ summary: { hosts: names } });
    await database.db
      .updateTable('run')
      .set({
        inputs_enc: seal(key, JSON.stringify({ api_token: secret }), `run:${earlier.id}`),
        inputs_shown_json: JSON.stringify({ api_token: '***' }),
        view_json: hosts(['fw-01', 'fw-02', 'sw-edge-01', 'sw-edge-02']),
      })
      .where('id', '=', earlier.id)
      .execute();
    await database.db
      .updateTable('run')
      .set({
        inputs_enc: seal(key, JSON.stringify({ api_token: 'run-only-s3cret' }), `run:${run.id}`),
        inputs_shown_json: JSON.stringify({ api_token: '***' }),
        view_json: hosts(['fw-01', 'sw-edge-01', 'sw-edge-02']),
        limit_hosts_json: JSON.stringify(['fw-01', 'sw-edge-01', 'sw-edge-02']),
        // AFS-430: the run's workspace inventory and typed hosts are read from the run too.
        inventory_id: 'inv-branch',
        inventory_name: 'Branch lab',
        inventory_version: 2,
        typed_hosts: JSON.stringify({ hosts: ['sw-lab-01'] }),
      })
      .where('id', '=', run.id)
      .execute();
    const compared = await call('omar', 'GET', `/api/v2/runs/${run.id}/approvals`);
    expect(compared.json()[0].evidence.checkRun.compared).toMatchObject({
      inputs: { is: 'differs', how: 'a protected input differs' },
      selection: {
        is: 'differs',
        how: 'none, all hosts of the inventory then, chosen hosts fw-01, sw-edge-01, sw-edge-02 now; typed hosts +sw-lab-01',
      },
      devices: { is: 'differs', how: '\u2212fw-02' },
      inventory: {
        is: 'differs',
        how: expect.stringContaining('Branch lab (workspace inventory) now'),
      },
    });
    // No secret value anywhere, in the page's answer or the inbox's.
    expect(compared.body).not.toContain('s3cret');
    expect((await call('omar', 'GET', '/api/v2/approvals')).body).not.toContain('s3cret');
    // The inbox carries the same, for the same gate.
    const listed = (
      (await call('omar', 'GET', '/api/v2/approvals')).json() as {
        run: { id: string };
        gate: { evidence?: unknown; after?: string[] };
      }[]
    ).find((a) => a.run.id === run.id);
    expect(listed?.gate).toMatchObject({
      after: ['Apply the change', 'Done'],
      evidence: { checkRun: { id: earlier.id, sameCommit: true } },
    });

    // The run goes on after the decision below: it must not look for an inventory that is not there.
    await database.db
      .updateTable('run')
      .set({ inventory_id: null, inventory_name: null, inventory_version: null, typed_hosts: null })
      .where('id', '=', run.id)
      .execute();

    // A check run at another commit is said to be so.
    await database.db
      .updateTable('run')
      .set({ commit_id: '0'.repeat(40) })
      .where('id', '=', earlier.id)
      .execute();
    const [again] = (await call('omar', 'GET', `/api/v2/runs/${run.id}/approvals`)).json();
    expect(again.evidence.checkRun.sameCommit).toBe(false);
    expect(again.evidence).toMatchObject({ state: 'current', version: expect.any(String) });
    expect(Date.parse(again.evidence.readAt)).not.toBeNaN();

    // Such a gate is not decided on facts nobody was shown: the decision names them.
    const unseen = await call('omar', 'POST', `/api/v2/runs/${run.id}/approvals/${GATE}`, {
      decision: 'approved',
      comment: 'Check run went well',
    });
    expect(unseen.statusCode).toBe(409);
    expect(unseen.json()).toMatchObject({
      error: 'evidence_changed',
      evidence: { state: 'current', version: again.evidence.version },
    });
    expect(
      (
        await call('omar', 'POST', `/api/v2/runs/${run.id}/approvals/${GATE}`, {
          decision: 'approved',
          comment: 'Check run went well',
          evidenceVersion: again.evidence.version,
        })
      ).statusCode,
    ).toBe(200);
    await stateIs(run.id, 'succeeded');
    await ex.stop();
    // AFS-445: decided on the facts read now, it keeps those: their version and the check they
    // compare with, never "not recorded".
    const [decided] = (await call('omar', 'GET', `/api/v2/runs/${run.id}/approvals`)).json();
    expect(decided.evidence).toMatchObject({
      state: 'current',
      version: again.evidence.version,
      checkRun: { id: earlier.id, sameCommit: false },
    });
  });

  it('AFS-431: a decided approval keeps the evidence it was decided on', async () => {
    const pause = () => new Promise((done) => setTimeout(done, 5));
    const check = await launch();
    await database.db
      .updateTable('run')
      .set({
        mode: 'check',
        state: 'succeeded',
        ended_at: new Date().toISOString(),
        view_json: JSON.stringify({ summary: { hosts: ['fw-01', 'sw-edge-07'] } }),
      })
      .where('id', '=', check.id)
      .execute();
    await pause();
    const ex = executor(join(root, 'data-431'));
    const run = await launch();
    await ex.start();
    await stateIs(run.id, 'waiting');
    const [shown] = (await call('omar', 'GET', `/api/v2/runs/${run.id}/approvals`)).json();
    expect(shown.evidence).toMatchObject({
      state: 'recorded',
      checkRun: { id: check.id },
    });
    // Nothing of the runs' inputs is kept with the gate, sealed or shown.
    const row = await database.db
      .selectFrom('run_gate')
      .select('evidence_json')
      .where('run_id', '=', run.id)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(row.evidence_json ?? 'null')).toEqual(shown.evidence);
    expect(row.evidence_json).not.toMatch(/s3cret|inputs_enc/);

    const decided = await call('omar', 'POST', `/api/v2/runs/${run.id}/approvals/${GATE}`, {
      decision: 'approved',
      comment: 'Matches the check',
      evidenceVersion: shown.evidence.version,
    });
    expect(decided.statusCode).toBe(200);
    await stateIs(run.id, 'succeeded');
    await ex.stop();
    // A later check run of the same operation does not change what it was decided on.
    const later = await launch();
    await database.db
      .updateTable('run')
      .set({ mode: 'check', state: 'failed', ended_at: new Date().toISOString() })
      .where('id', '=', later.id)
      .execute();
    const history = (await call('omar', 'GET', `/api/v2/runs/${run.id}/approvals`)).json()[0];
    expect(history.status).toBe('approved');
    expect(history.evidence).toEqual(shown.evidence);
    const inbox = (
      (await call('omar', 'GET', '/api/v2/approvals?decided=1')).json() as {
        run: { id: string };
        gate: { evidence?: unknown };
      }[]
    ).find((a) => a.run.id === run.id);
    expect(inbox?.gate.evidence).toEqual(shown.evidence);
  });
});

describe('AFS-275: the decided approvals someone may see', () => {
  it('are not lost behind the newest 200 of workspaces they do not see', async () => {
    const db = database.db;
    // What rita (ro on Network) may see: the gates decided above.
    const before = (await call('rita', 'GET', '/api/v2/approvals?decided=1')).json() as {
      gate: { id: string };
    }[];
    expect(before.length).toBeGreaterThan(0);
    // A busy workspace she has no grant on decides 201 gates after those.
    const lab = await createWorkspace(db, { key: 'lab', name: 'Lab' });
    const labProject = await createProject(
      db,
      lab.id,
      { key: 'lab-edge', name: 'Lab edge', gitUrl: source.dir, pollSeconds: 0 },
      true,
    );
    const gate = await db
      .selectFrom('run_gate')
      .selectAll()
      .where('status', 'in', ['approved', 'rejected', 'timed out'])
      .executeTakeFirstOrThrow();
    const run = await db
      .selectFrom('run')
      .selectAll()
      .where('id', '=', gate.run_id)
      .executeTakeFirstOrThrow();
    const later = Date.now() + 60_000;
    for (let i = 0; i < 201; i++) {
      const at = new Date(later + i * 1000).toISOString();
      await db
        .insertInto('run')
        .values({
          ...run,
          id: `lab-run-${i}`,
          number: 1000 + i,
          project_id: labProject.id,
          created_at: at,
          updated_at: at,
        })
        .execute();
      await db
        .insertInto('run_gate')
        .values({ ...gate, id: `lab-gate-${i}`, run_id: `lab-run-${i}`, created_at: at })
        .execute();
    }
    // Rita still sees hers, and none of Lab's.
    const after = (await call('rita', 'GET', '/api/v2/approvals?decided=1')).json() as {
      gate: { id: string };
      run: { workspace: { key: string } };
    }[];
    expect(after.map((a) => a.gate.id)).toEqual(before.map((a) => a.gate.id));
    expect(after.every((a) => a.run.workspace.key === 'net')).toBe(true);
    // An administrator sees everything: Lab's newest, 50 of them.
    const all = (await call('dana', 'GET', '/api/v2/approvals?decided=1')).json() as {
      run: { workspace: { key: string } };
    }[];
    expect(all).toHaveLength(50);
    expect(all.every((a) => a.run.workspace.key === 'lab')).toBe(true);
  });
});

describe('AFS-271: the steps an approval lets happen', () => {
  const node = (id: string, type = 'task') => ({ id, title: id.toUpperCase(), type });
  const edge = (from: string, port: string, to: string) => ({
    from: { node: from, port },
    to: { node: to },
  });

  it('goes by the ok port of each step to an end', () => {
    const doc = {
      nodes: [
        node('g', 'approval'),
        node('a'),
        node('b', 'subflow'),
        node('done', 'end'),
        node('r'),
      ],
      edges: [
        edge('g', 'approved', 'a'),
        edge('g', 'rejected', 'r'),
        edge('a', 'failed_hosts', 'r'),
        edge('a', 'ok_hosts', 'b'),
        edge('b', 'ok_hosts', 'done'),
      ],
    };
    expect(approvedPath(doc, 'g')).toEqual(['A', 'B', 'DONE']);
  });

  it('stops at a step that branches, at a loop, and after a few steps', () => {
    const branching = {
      nodes: [node('g', 'approval'), node('a'), node('d', 'decision'), node('x')],
      edges: [edge('g', 'approved', 'a'), edge('a', 'ok_hosts', 'd'), edge('d', 'true', 'x')],
    };
    expect(approvedPath(branching, 'g')).toEqual(['A', 'D']);
    const loop = {
      nodes: [node('g', 'approval'), node('a'), node('b')],
      edges: [edge('g', 'approved', 'a'), edge('a', 'ok_hosts', 'b'), edge('b', 'ok_hosts', 'a')],
    };
    expect(approvedPath(loop, 'g')).toEqual(['A', 'B']);
    const ids = Array.from({ length: 20 }, (_, i) => `s${i}`);
    const long = {
      nodes: [node('g', 'approval'), ...ids.map((id) => node(id))],
      edges: [
        edge('g', 'approved', 's0'),
        ...ids.slice(1).map((id, i) => edge(`s${i}`, 'ok_hosts', id)),
      ],
    };
    expect(approvedPath(long, 'g')).toHaveLength(PATH_STEPS);
    expect(approvedPath({ nodes: [node('g', 'approval')], edges: [] }, 'g')).toEqual([]);
  });
});

describe('AFS-412: an earlier check compared with the run an approval is of', () => {
  const side = (over: Partial<RunSide> = {}): RunSide => ({
    commit: 'a'.repeat(40),
    inventory: 'inventory/hosts.yml',
    limit: 'edge',
    chosen: null,
    hosts: ['fw-01', 'sw-edge-01'],
    inputs: { region: 'eu', api_token: 'x1' },
    shown: { region: 'eu', api_token: '***' },
    ...over,
  });

  it('says same, differs (and how) or not verified, line by line', () => {
    expect(comparedLines(compareRuns(side(), side())).map((l) => l.text)).toEqual([
      'Commit: same',
      'Inputs: same',
      'Limit filter: same ("edge")',
      'Devices: same (2 devices)',
      // The same file, not the same content.
      'Inventory: same file: inventory/hosts.yml',
    ]);
    // A dynamic group of the same name with other members: same selection, devices differ.
    const group = compareRuns(side(), side({ hosts: ['fw-01', 'fw-02', 'sw-edge-01'] }));
    expect(group.selection.is).toBe('same');
    expect(group.devices).toEqual({ is: 'differs', how: '+fw-02' });
    // A changed secret is said to differ, never shown; a plain input is named.
    const changed = compareRuns(
      side(),
      side({ inputs: { region: 'us', api_token: 'x2' }, commit: 'b'.repeat(40) }),
    );
    expect(changed.inputs).toEqual({ is: 'differs', how: 'region; a protected input differs' });
    expect(JSON.stringify(changed)).not.toMatch(/x1|x2/);
    expect(changed.commit).toEqual({ is: 'differs', how: 'aaaaaaa then, bbbbbbb now' });
    // A snapshot missing on either side: not verified.
    const missing = compareRuns(side({ hosts: undefined }), side({ inputs: undefined }));
    expect(missing.devices.is).toBe('not verified');
    expect(missing.inputs.is).toBe('not verified');
    // Key order is not a difference.
    expect(
      compareRuns(side({ inputs: { a: { x: 1, y: 2 } } }), side({ inputs: { a: { y: 2, x: 1 } } }))
        .inputs.is,
    ).toBe('same');
  });

  it('a relaunch on chosen hosts has a hosts file and no limit', () => {
    const subset = compareRuns(
      side({ limit: null }),
      side({ limit: null, chosen: ['fw-01'], hosts: ['fw-01'] }),
    );
    expect(subset.selection).toEqual({
      is: 'differs',
      how: 'none, all hosts of the inventory then, chosen hosts fw-01 now',
    });
    expect(subset.devices).toEqual({ is: 'differs', how: '\u2212sw-edge-01' });
  });

  it('AFS-430: compares every chosen host, not the first six it shows', () => {
    const first = ['sw-01', 'sw-02', 'sw-03', 'sw-04', 'sw-05', 'sw-06'];
    const then = side({ limit: null, chosen: [...first, 'sw-07'] });
    const swapped = compareRuns(then, side({ limit: null, chosen: [...first, 'sw-08'] }));
    expect(swapped.selection).toEqual({
      is: 'differs',
      how: 'chosen hosts +sw-08 \u2212sw-07',
    });
    // The same hosts in another order are the same pick.
    const reordered = compareRuns(then, side({ limit: null, chosen: ['sw-07', ...first] }));
    expect(reordered.selection.is).toBe('same');
  });

  it('AFS-430: says the workspace inventory, its version and its read', () => {
    const ws = (version: number, read: number | null, id = 'inv1') => ({
      id,
      name: 'Branch lab',
      version,
      read,
    });
    expect(
      compareRuns(side({ workspace: ws(3, null) }), side({ workspace: ws(3, null) })).inventory,
    ).toEqual({
      is: 'same',
      how: 'same version: Branch lab, version 3',
    });
    expect(
      compareRuns(side({ workspace: ws(3, null) }), side({ workspace: ws(4, null) })).inventory,
    ).toEqual({
      is: 'differs',
      how: 'Branch lab: version 3 then, version 4 now',
    });
    // A new read alone is not a difference: what it gave is compared under Devices.
    const reread = compareRuns(side({ workspace: ws(2, 7) }), side({ workspace: ws(2, 8) }));
    expect(reread.inventory).toEqual({
      is: 'same',
      how: 'same version: Branch lab, version 2; read 7 then, read 8 now',
    });
    expect(compareRuns(side(), side({ workspace: ws(1, null) })).inventory).toEqual({
      is: 'differs',
      how: 'inventory/hosts.yml then, Branch lab (workspace inventory) now',
    });
  });

  it('AFS-430: hosts typed at launch are part of what was asked', () => {
    const typed = compareRuns(side(), side({ typed: ['sw-lab-01'] }));
    expect(typed.selection).toEqual({ is: 'differs', how: 'typed hosts +sw-lab-01' });
    expect(
      compareRuns(side({ typed: ['sw-lab-01'] }), side({ typed: ['sw-lab-01'] })).selection,
    ).toEqual({
      is: 'same',
      how: '"edge"; typed hosts sw-lab-01',
    });
  });

  it('keeps the rejected way: its steps, then whether it ends', () => {
    const doc = {
      nodes: [
        { id: 'g', title: 'Change approval' },
        { id: 'n', title: 'Notify on-call' },
        { id: 'e', title: 'Rejected', type: 'end' },
      ],
      edges: [
        { from: { node: 'g', port: 'rejected' }, to: { node: 'n' } },
        { from: { node: 'n', port: 'ok_hosts' }, to: { node: 'e' } },
      ],
    };
    expect(rejectedPath(doc, 'g')).toEqual({ steps: ['Notify on-call'], ends: true });
    expect(rejectedPath({ nodes: doc.nodes, edges: [] }, 'g')).toEqual({
      steps: [],
      ends: false,
    });
  });
});

/** The database refuses this kind of write, in the words of one that is away, until `back`. */
async function away(on: string, when = '1') {
  await sql
    .raw(
      `create trigger away before ${on} when ${when} begin select raise(abort, 'database is locked'); end`,
    )
    .execute(database.db);
  return async () => {
    await sql`drop trigger if exists away`.execute(database.db);
  };
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('a database that is away around an approval', () => {
  afterEach(async () => void (await sql`drop trigger if exists away`.execute(database.db)));
  const gatesAre = async (run: string) =>
    (await gatesOf(database.db, run)).map((g) => ({ status: g.status, title: g.node.title }));
  const dir = (name: string) => join(root, `away-${name}`);

  it('opens the approval once it is back: the part that ran is neither failed nor run again (AFS-567)', async () => {
    const run = await launch();
    const ex = executor(dir('open'));
    const back = await away('insert on run_gate');
    ran.length = 0;
    await ex.start();
    try {
      await until(async () => ran.length === 1);
      await pause(200);
      expect((await queue.get(run.id))?.state).toBe('running');
      await back();
      await stateIs(run.id, 'waiting');
    } finally {
      await ex.stop();
    }
    expect(ran.map((r) => segmentOf(r.playbook))).toEqual(['start']);
    expect(await gatesAre(run.id)).toHaveLength(1);
    const kept = (await queue.view(run.id)) as RunView;
    expect(Object.values(kept.approvals ?? {}).map((a) => a.status)).toEqual(['waiting']);
  });

  it('opens one approval, and asks its people once, when the answer to it was lost (AFS-567)', async () => {
    const run = await launch();
    const asked: string[] = [];
    const ex = executor(dir('answer'));
    ex['deps'].approvalWaiting = (id) => void asked.push(id);
    const { waitAt } = queue;
    let calls = 0;
    queue.waitAt = async (...args) => {
      const done = await waitAt.apply(queue, args);
      if (++calls === 1) throw new Error('Connection terminated unexpectedly');
      return done;
    };
    await ex.start();
    try {
      await until(async () => asked.length > 0);
    } finally {
      queue.waitAt = waitAt;
      await ex.stop();
    }
    expect(calls).toBe(2);
    expect(asked).toEqual([run.id]);
    expect(await gatesAre(run.id)).toHaveLength(1);
    expect((await queue.get(run.id))?.state).toBe('waiting');
  });

  it('ends as stopped, asking nobody, when a stop came as it was away (AFS-567)', async () => {
    const run = await launch();
    const ex = executor(dir('stop'), undefined, { heartbeatMs: 60_000 });
    const back = await away('insert on run_gate');
    ran.length = 0;
    await ex.start();
    try {
      await until(async () => ran.length === 1);
      await pause(100);
      expect((await call('dana', 'POST', `/api/v2/runs/${run.id}/cancel`)).statusCode).toBe(202);
      await back();
      await stateIs(run.id, 'cancelled');
    } finally {
      await ex.stop();
    }
    expect((await queue.get(run.id))?.error).toMatch(/^Stopped by dana/);
    expect((await gatesAre(run.id)).map((g) => g.status)).not.toContain('waiting');
    expect(ran).toHaveLength(1);
  });

  it('says what ran and what did not when the server stops as it waits for it (AFS-567)', async () => {
    const run = await launch();
    const ex = executor(dir('shutdown'));
    const back = await away('insert on run_gate');
    ran.length = 0;
    await ex.start();
    await until(async () => ran.length === 1);
    await pause(100);
    await ex.stop();
    await back();
    const after = await queue.get(run.id);
    expect(after?.state).toBe('failed');
    expect(after?.error).toMatch(
      /^The server stopped before the approval .* could open: what ran before it stands/,
    );
    expect(await gatesAre(run.id)).toEqual([]);
  });

  const approved = async (name: string, options: Partial<ExecutorOptions> = {}) => {
    const run = await launch();
    const ex = executor(dir(name), undefined, options);
    ran.length = 0;
    await ex.start();
    await stateIs(run.id, 'waiting');
    return { run, ex };
  };
  const approve = async (run: string) => {
    const said = await call('omar', 'POST', `/api/v2/runs/${run}/approvals/${GATE}`, {
      decision: 'approved',
    });
    expect(said.statusCode).toBe(200);
  };

  it('goes on after the approval when it was away for a moment (AFS-567)', async () => {
    const { run, ex } = await approved('goes-on');
    const back = await away('insert on api_token', 'new.run_id is not null');
    try {
      await approve(run.id);
      await until(async () => (await queue.get(run.id))?.state !== 'queued');
      await pause(300);
      expect((await queue.get(run.id))?.state).not.toBe('failed');
      await back();
      await stateIs(run.id, 'succeeded');
    } finally {
      await ex.stop();
    }
    expect(ran).toHaveLength(2);
  });

  it('never says that nothing ran when the part before the approval did (AFS-567)', async () => {
    const { run, ex } = await approved('later', { prepareWaitMs: 60 });
    const back = await away('insert on api_token', 'new.run_id is not null');
    try {
      await approve(run.id);
      await stateIs(run.id, 'failed');
    } finally {
      await back();
      await ex.stop();
    }
    const error = (await queue.get(run.id))?.error;
    expect(error).not.toMatch(/nothing ran on any device/i);
    expect(error).toMatch(/^Stopped before its next part: .*What the parts before it did stands/);
    expect(ran).toHaveLength(1);
  });

  it('gives the part after the approval the image the part before ran in (AFS-571)', async () => {
    const registry = await createCredential(database.db, key, project.workspace, {
      name: 'team registry',
      kind: 'registry',
      fields: { host: 'registry.example.net', username: 'robot' },
      secret: { password: 'pull-word' },
    });
    const before: (readonly string[])[] = [];
    const run = await launch();
    await database.db
      .updateTable('run')
      .set({ credentials_json: JSON.stringify([registry.id]) })
      .where('id', '=', run.id)
      .execute();
    const ex = executor(dir('image'), undefined, {
      pull: async (_e, _i, _s, _d, ranIn = []) => {
        before.push(ranIn);
        if (before.length === 2) throw new Error('Signing in failed: connection refused');
        return { line: 'pulled', ids: ['a1', 'b2'] };
      },
    });
    await ex.start();
    try {
      await stateIs(run.id, 'waiting');
      await approve(run.id);
      await stateIs(run.id, 'failed');
    } finally {
      await ex.stop();
    }
    expect(before).toEqual([[], ['a1', 'b2']]);
    expect((await queue.get(run.id))?.error).toMatch(
      /^Stopped before its next part: Signing in failed.*What the parts before it did stands/,
    );
  });
});
