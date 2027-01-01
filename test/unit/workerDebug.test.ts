// Debug runs and inventory probes on remote workers (AFS-333, ADR-0041 §3): a worker process
// against two server nodes over real HTTP, sharing one database, with Ansible played by the test
// (a fake StepDriver). The worker talks to node A only; a person drives and inspects the run on
// node B, so every command and answer passes through `worker_command`. The pause reaches the
// run's record, Step and Stop reach the driver and say who gave them, inspect answers are masked
// and what scopes showed is kept with the run, new pause points reach the driver; the launch
// dialog's inventory is read on the worker of the configuration's targets. Fictional data only.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunView } from '@ansible-flow/core/protocol';
import type { InspectAnswer, PointSpec, StepCommand, StepPause } from '@ansible-flow/core/run/step';
import type { RunFlowHooks, RunFlowRequest, StepDriver } from '@ansible-flow/node/run/runFlow';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { listAudit } from '../../src/server/audit/store';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { LaunchConfigs } from '../../src/server/launch/configs';
import type { InventoryAnswer, InventoryQuestion } from '../../src/server/launch/facts';
import { prepareLaunch, withoutSecrets } from '../../src/server/launch/prepare';
import { createLogger } from '../../src/server/log';
import { serverMeta } from '../../src/server/meta';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace, type Project } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { debugKept } from '../../src/server/runs/debugStore';
import { RunHub } from '../../src/server/runs/hub';
import type { ProbeSource } from '../../src/server/runs/probes';
import { RunQueue } from '../../src/server/runs/queue';
import { stepAsked } from '../../src/server/runs/stepping';
import { createCredential } from '../../src/server/secrets/credentials';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { WorkerAgent } from '../../src/server/worker/agent';
import { loadWorkerConfig } from '../../src/server/worker/config';
import { inventoryReader } from '../../src/server/workers/commands';
import { WorkerJobs } from '../../src/server/workers/jobs';
import { WorkerRegistry } from '../../src/server/workers/registry';
import { type TestRepo, testRepo } from './helpers/repo';

const VERSION = serverMeta().version;
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const HELLO = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');
const PING = '01M6GPM979RJPCDJ0XFF22GBSV';
const FACTS = '01M6GPM99KC9TX091MCH61REQV';
const TOKEN = 'env-S3CR3T-value';
const root = mkdtempSync(join(tmpdir(), 'afs-wd-'));

const until = async (check: () => Promise<boolean> | boolean, ms = 10_000) => {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Waited too long');
};

let database: Database;
let git: Git;
let sync: ProjectSync;
let queue: RunQueue;
let registry: WorkerRegistry;
let source: TestRepo;
let project: Project;
let config: string;
let dana: string;
let lines: string[];
/** Two server nodes over one database: the worker talks to A, people to B. */
const nodes: { app: FastifyInstance; jobs: WorkerJobs; port: number }[] = [];
const local: InventoryQuestion[] = [];

beforeAll(async () => {
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const db = database.db;
  lines = [];
  const log = createLogger({ level: 'debug', format: 'json', write: (l) => lines.push(l) });
  git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  sync = new ProjectSync(db, git, log);
  queue = new RunQueue(db, 'sqlite', key, { maxRuns: 4, perProject: 4 }, { version: VERSION });
  registry = new WorkerRegistry(db, { version: VERSION, builtInSlots: 0 });
  await registry.ensureBuiltIn();
  source = testRepo({
    'flows/hello.flow.yaml': HELLO,
    'inventory/hosts.yaml': 'all:\n  hosts:\n    fw-01: {}\n',
  });
  const workspace = (await createWorkspace(db, { key: 'net', name: 'Network' })).id;
  const made = await createProject(
    db,
    workspace,
    { key: 'edge', name: 'Edge', gitUrl: source.dir, pollSeconds: 0 },
    true,
  );
  project = (await sync.sync(made.id)) as Project;
  const api = await createCredential(db, key, workspace, {
    name: 'netbox',
    kind: 'env' as never,
    fields: {},
    secret: { NETBOX_TOKEN: TOKEN },
  });
  config = (
    await new LaunchConfigs(db, git).create(project.id, {
      name: 'Hello',
      flowFile: 'flows/hello.flow.yaml',
      inventory: 'inventory/hosts.yaml',
      inputs: { devices: ['fw-01'] },
      credentials: [api.id],
    })
  ).id;
  dana = (
    await createUser(db, {
      login: 'dana',
      name: 'Dana Whitfield',
      password: 'x'.repeat(12),
      admin: true,
    })
  ).id;
  const personal = (await createToken(db, dana, { name: 't' })).token;
  headers.authorization = `Bearer ${personal}`;
  mkdirSync(join(root, 'server', 'output'), { recursive: true });
  for (const name of ['a', 'b']) {
    const hub = new RunHub();
    const jobs = new WorkerJobs({
      db,
      queue,
      git,
      key,
      log,
      dataDir: join(root, 'server'),
      hub,
      outputFile: (id) => join(root, 'server', 'output', `${id}.log`),
      defaultImage: async () => 'afd-ee:2.19',
      timeoutMinutes: () => 30,
      recordInputs: () => true,
    });
    if (name === 'a') registry.options.jobBeats = (w, js) => jobs.beats(w, js);
    const app = buildApp({
      log,
      database,
      instance: `test-${name}`,
      masterKey: key,
      workers: registry,
      workerJobs: jobs,
      runs: queue,
      hub,
      projects: { git, sync, allowLocal: true },
      stepTimeoutMinutes: 30,
      // As serve.ts: the built-in worker here drives nothing; a remote run goes through commands.
      stepper: {
        drive: (run, ask, by) => jobs.remote.drive(run, ask, by),
        inspect: (run, ask) => jobs.remote.inspect(run, ask),
      },
      inventory: inventoryReader(
        queue,
        jobs.remote,
        async (q) => {
          local.push(q as InventoryQuestion);
          return { environment: 'the server' };
        },
        async () => 'afd-ee:2.19',
      ),
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    nodes.push({ app, jobs, port: (app.server.address() as AddressInfo).port });
  }
});
afterAll(async () => {
  await new Promise((r) => setTimeout(r, 1_000));
  for (const n of nodes) await n.app.close();
  await sync.stop();
  await database.close();
  source.remove();
  rmSync(root, { recursive: true, force: true });
});

const headers: Record<string, string> = {};
/** A request of Dana's to node B (not the node the worker talks to). */
const onB = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) =>
  (nodes[1] as (typeof nodes)[number]).app.inject({
    method,
    url,
    headers,
    ...(payload ? { payload } : {}),
  });

/** What the fake Ansible on the worker saw and did. */
interface Played {
  sent: StepCommand[];
  asked: string[];
  points: PointSpec[][];
  requests: RunFlowRequest[];
}

/**
 * A worker whose Ansible pauses before `FACTS`, then (after Step) before `PING`; Stop ends it
 * stopped there by its driver, Continue ends it well. Inspect answers name a secret the run was
 * given, so masking is seen.
 */
function worker(registration: string, played: Played, probe?: WorkerAgentProbe) {
  const cfg = loadWorkerConfig({
    AFS_SERVER_URL: `http://127.0.0.1:${(nodes[0] as (typeof nodes)[number]).port}`,
    AFS_REGISTRATION_TOKEN: registration,
    AFS_WORKER_DATA_DIR: join(root, `worker-${Math.random().toString(36).slice(2)}`),
  });
  const log = createLogger({ level: 'debug', format: 'json', write: (l) => lines.push(l) });
  return new WorkerAgent(cfg, log, {
    heartbeatMs: 150,
    claimWaitSec: 1,
    pauseMs: 50,
    ...(probe ? { probe } : {}),
    runner: async (request: RunFlowRequest, hooks: RunFlowHooks): Promise<RunView> => {
      played.requests.push(request);
      const base = { id: request.id, mode: request.mode, startedAt: request.startedAt };
      const pauseAt = (node: string, n: number): StepPause => ({
        id: `p-${n}`,
        node,
        play: `[${node === FACTS ? 'facts' : 'ping'}] step`,
        hosts: ['fw-01'],
        since: Date.now() / 1000,
        timeout: 1800,
        kind: 'point',
        debug: true,
      });
      let paused: StepPause | undefined = pauseAt(FACTS, 1);
      let wake: (c: StepCommand) => void = () => undefined;
      const report = () =>
        hooks.report({
          ...base,
          state: 'running',
          step: { every: false, points: [FACTS], pauses: 1, debug: true, paused },
        } as RunView);
      const driver: StepDriver = {
        send: async (command) => {
          played.sent.push(command);
          wake(command);
          return undefined;
        },
        setPoints: async (points) => {
          played.points.push(points);
          return undefined;
        },
        setFailures: async () => undefined,
        paused: () => paused,
        control: () => ({ v: 1, command: 'step', points: played.points.at(-1) ?? [FACTS] }),
        inspect: async (op, args = {}): Promise<InspectAnswer> => {
          played.asked.push(op);
          if (op === 'eval')
            return { host: args.host ?? '', type: 'str', value: `token is ${TOKEN}` } as never;
          return { host: args.host ?? '', scopes: [{ id: 'host', name: 'Host variables' }] };
        },
      };
      const done = hooks.started?.(async () => undefined, driver);
      const next = () =>
        new Promise<StepCommand | 'abort'>((resolve) => {
          wake = resolve;
          request.signal?.addEventListener('abort', () => resolve('abort'));
        });
      report();
      let command = await next();
      if (command === 'step') {
        paused = pauseAt(PING, 2);
        report();
        command = await next();
      }
      const at = paused?.node ?? FACTS;
      paused = undefined;
      done?.();
      if (command === 'stop')
        return {
          ...base,
          state: 'done',
          rc: 0,
          step: { stopped: { node: at, hosts: ['fw-01'], reason: 'driver' } },
        } as unknown as RunView;
      return { ...base, state: 'done', rc: 0 } as RunView;
    },
  });
}
type WorkerAgentProbe = (q: InventoryQuestion, source: ProbeSource) => Promise<InventoryAnswer>;

async function registered(name: string) {
  const made = await registry.register({ name, tags: ['site-a'], slots: 2 });
  return { id: made.worker.id, token: made.registration.token };
}

/** A debug run of the configuration that only the worker `id` may take, launched by Dana. */
async function debugRun(id: string, name: string) {
  const c = (await new LaunchConfigs(database.db, git).get(config)) as NonNullable<
    Awaited<ReturnType<LaunchConfigs['get']>>
  >;
  const prepared = await prepareLaunch({ db: database.db, git, sync }, c, {});
  if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
  const step = stepAsked({ debug: true, points: [FACTS] }, 30);
  if (!step || 'error' in step) throw new Error('no step');
  const run = await queue.enqueue(
    { ...prepared.launch, step },
    withoutSecrets(prepared.launch, prepared.form.fields).inputs,
    { id: dana, login: 'dana' },
    'Hello',
  );
  await database.db
    .updateTable('run')
    .set({ worker_targets_json: JSON.stringify([{ worker: id, name }]), target_reached: 0 })
    .where('id', '=', run.id)
    .execute();
  return run;
}

const outputOf = (id: string) => {
  const file = join(root, 'server', 'output', `${id}.log`);
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
};

describe('a debug run on a remote worker', () => {
  it('pauses, is inspected, stepped and stopped from another server node', async () => {
    const w = await registered('dc-east-1');
    const played: Played = { sent: [], asked: [], points: [], requests: [] };
    const agent = worker(w.token, played);
    await agent.start();
    const run = await debugRun(w.id, 'dc-east-1');

    // The worker takes it (debug runs are no longer the built-in worker's only), with its step
    // record, and its pause reaches the run's record through the event batches.
    await until(async () => (await queue.get(run.id))?.pausedBefore !== undefined);
    expect((await queue.get(run.id))?.ranOn?.name).toBe('dc-east-1');
    expect(played.requests[0]?.step).toMatchObject({ points: [FACTS], debug: true });

    // Inspect on node B: answered by the worker through the database, waited for in the request.
    const scopes = await onB('POST', `/api/v2/runs/${run.id}/inspect`, {
      op: 'scopes',
      host: 'fw-01',
    });
    expect(scopes.statusCode, scopes.body).toBe(200);
    expect(scopes.json().scopes).toEqual([{ id: 'host', name: 'Host variables' }]);
    // An evaluate that would show a secret the run was given is masked before it leaves.
    const evaluated = await onB('POST', `/api/v2/runs/${run.id}/inspect`, {
      op: 'eval',
      host: 'fw-01',
      expr: '{{ lookup_token }}',
    });
    expect(evaluated.statusCode).toBe(200);
    expect(evaluated.body).toContain('token is');
    expect(evaluated.body).not.toContain(TOKEN);
    expect(played.asked).toEqual(['scopes', 'eval']);
    // What scopes showed is kept with the run (by the server: the worker has no database).
    const kept = await debugKept(database.db, run.id);
    expect(kept[0]?.entries.map((e) => e.op)).toEqual(['scopes']);
    expect(kept[0]?.node).toBe(FACTS);

    // New pause points reach the driver; its control is kept with the run.
    const put = await onB(
      'PUT',
      `/api/v2/projects/${project.id}/pause-points?path=flows/hello.flow.yaml`,
      {
        points: [FACTS, PING],
      },
    );
    expect(put.statusCode, put.body).toBe(200);
    await until(() => played.points.length > 0);
    expect(played.points[0]).toEqual([FACTS, PING]);
    await until(async () => (await queue.stepRecord(run.id))?.control?.points?.length === 2);

    // Step on node B: the worker's driver gets it, the output says who.
    const stepped = await onB('POST', `/api/v2/runs/${run.id}/step`, {
      command: 'step',
      pause: 'p-1',
    });
    expect(stepped.statusCode, stepped.body).toBe(202);
    expect(played.sent).toEqual(['step']);
    await until(async () => (await queue.get(run.id))?.pausedBefore === 'Check the host answers');
    await until(() => outputOf(run.id).includes('Step by Dana Whitfield'));

    // AFD-559: pressed for the pause before: the worker refuses it at this one.
    const late = await onB('POST', `/api/v2/runs/${run.id}/step`, {
      command: 'continue',
      pause: 'p-1',
    });
    expect(late.statusCode).toBe(409);
    expect(late.json().message).toMatch(/^Nothing was sent: the run waits at another pause now/);
    expect(played.sent).toEqual(['step']);

    // A command that does not fit is refused in the worker's words.
    const again = await onB('POST', `/api/v2/runs/${run.id}/step`, { command: 'pause' });
    expect(again.statusCode).toBe(409);
    expect(again.json().message).toContain('paused already');

    // Stop: the run ends stopped by Dana before the step it waited at.
    const stopped = await onB('POST', `/api/v2/runs/${run.id}/step`, { command: 'stop' });
    expect(stopped.statusCode).toBe(202);
    await until(async () => (await queue.get(run.id))?.state === 'cancelled');
    expect((await queue.get(run.id))?.error).toBe(
      'Stopped by Dana Whitfield before Check the host answers',
    );
    // The commands and answers are gone with the job (a pause's values do not stay).
    await until(async () => {
      const left = await database.db
        .selectFrom('worker_command')
        .select('kind')
        .where('run_id', '=', run.id)
        .where('kind', '!=', 'secrets')
        .execute();
      return left.length === 0;
    });
    // An inspect of an ended run is refused as before.
    expect(
      (await onB('POST', `/api/v2/runs/${run.id}/inspect`, { op: 'scopes', host: 'fw-01' }))
        .statusCode,
    ).toBe(410);
    await agent.stop();
    for (const l of lines) expect(l).not.toContain(TOKEN);
  });

  it('a worker that does not answer: the request says so in time, and the step is not kept', async () => {
    const w = await registered('dc-east-2');
    const run = await debugRun(w.id, 'dc-east-2');
    // Held by a worker that went quiet after it started (no process answers its commands).
    await database.db
      .updateTable('run')
      .set({
        state: 'running',
        worker_id: w.id,
        worker_name: 'dc-east-2',
        started_at: new Date().toISOString(),
        step_paused: 'Read a few facts',
      })
      .where('id', '=', run.id)
      .execute();
    // AFD-559: a worker not of the server's version does not check the pause a command names: the
    // server refuses by the view it kept, without asking it.
    await queue.saveView(run.id, {
      state: 'running',
      step: { paused: { id: 'p-2', node: PING, play: '[ping] Check', hosts: ['fw-01'] } },
    });
    const late = await onB('POST', `/api/v2/runs/${run.id}/step`, {
      command: 'continue',
      pause: 'p-1',
    });
    expect(late.json().message).toContain('another pause now, before Check');
    const began = Date.now();
    const stepped = await onB('POST', `/api/v2/runs/${run.id}/step`, {
      command: 'continue',
      pause: 'p-2',
    });
    expect(stepped.statusCode).toBe(409);
    expect(stepped.json().message).toContain('dc-east-2 did not answer within 10 seconds');
    expect(Date.now() - began).toBeLessThan(13_000);
    // The command nobody took is removed: a worker back later does not carry it out.
    const left = await database.db
      .selectFrom('worker_command')
      .select('kind')
      .where('run_id', '=', run.id)
      .execute();
    expect(left).toEqual([]);
    await queue.cancel(run.id, 'dana');
  }, 20_000);
});

describe("the launch dialog's inventory", () => {
  it('is read on the worker of the configuration targets, with its files and credentials', async () => {
    const w = await registered('dc-west-1');
    const seen: { files: string[]; env?: Record<string, string>; inputs?: unknown }[] = [];
    const agent = worker(
      w.token,
      { sent: [], asked: [], points: [], requests: [] },
      async (q, s) => {
        const dir = await s.checkout(q, 'probe-test');
        const secrets = await s.secrets(q);
        // Once per request: the server refuses a second time.
        const twice = await s.secrets(q).then(
          () => 'given',
          (e: Error) => e.message,
        );
        seen.push({
          files: readdirSync(join(dir.dir, 'flows')),
          env: secrets.vars.processEnv,
          inputs: q.inputs,
          twice,
        } as never);
        await dir.release();
        return {
          facts: { hosts: ['fw-01'], count: 1 } as never,
          // A probe that said a credential's value: masked before the dialog gets it.
          groupsError: `source said ${TOKEN}`,
          environment: `${q.image} (docker)`,
        };
      },
    );
    await agent.start();
    // The built-in worker's configuration: read on the server, as before.
    const atServer = await onB('POST', `/api/v2/operations/${config}/facts`, {});
    expect(atServer.statusCode, atServer.body).toBe(200);
    expect(atServer.json().environment).toBe('the server');
    expect(local.length).toBe(1);

    // Its targets name the worker: read there.
    await database.db
      .updateTable('launch_config')
      .set({ targets_json: JSON.stringify([{ worker: w.id }]) })
      .where('id', '=', config)
      .execute();
    await until(async () => (await registry.get(w.id))?.state === 'online');
    const facts = await onB('POST', `/api/v2/operations/${config}/facts`, {});
    expect(facts.statusCode, facts.body).toBe(200);
    expect(facts.json()).toMatchObject({
      worker: 'dc-west-1',
      environment: 'afd-ee:2.19 (docker)',
      facts: { hosts: ['fw-01'] },
    });
    expect(facts.body).not.toContain(TOKEN);
    expect(local.length).toBe(1);
    expect(seen[0]?.files).toContain('hello.flow.yaml');
    expect(seen[0]?.env).toEqual({ NETBOX_TOKEN: TOKEN });
    expect((seen[0] as unknown as { twice: string }).twice).toContain('sent already');
    // Audited by name, never the value.
    const audit = (await listAudit(database.db, { action: 'worker.probe-secrets' })).entries[0];
    expect(audit).toMatchObject({
      object: { type: 'worker', id: w.id },
      detail: { credentials: ['netbox'] },
    });
    expect(JSON.stringify(audit)).not.toContain(TOKEN);

    // The worker gone: the server's last resort reads it; without one, none of the targets is
    // online, said so, and nothing is read anywhere.
    await agent.stop();
    await database.db
      .updateTable('worker')
      .set({ last_seen_at: new Date(Date.now() - 120_000).toISOString() })
      .where('id', '=', w.id)
      .execute();
    // AFS-402: asked to read again: what the worker said a moment ago is kept otherwise.
    const kept = await onB('POST', `/api/v2/operations/${config}/facts`, {});
    expect(kept.json()).toMatchObject({ worker: 'dc-west-1', readAt: expect.any(String) });
    const resort = await onB('POST', `/api/v2/operations/${config}/facts`, { fresh: true });
    expect(resort.json().environment).toBe('the server');
    expect(local.length).toBe(2);
    await database.db
      .updateTable('launch_config')
      .set({ last_resort: 'none' })
      .where('id', '=', config)
      .execute();
    const none = await onB('POST', `/api/v2/operations/${config}/facts`, {});
    expect(none.json().factsError).toContain('No worker of this operation');
    expect(local.length).toBe(2);
    await database.db
      .updateTable('launch_config')
      .set({ targets_json: null, last_resort: null })
      .where('id', '=', config)
      .execute();
  }, 30_000);
});
