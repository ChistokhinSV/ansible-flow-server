// The worker protocol and `afs worker` (AFS-331, ADR-0041 §1, §3): a worker process against a
// server in the test over real HTTP, with Ansible played by the test. Registration, a claim and
// its lease, the secrets sent once and never kept on the worker's disk, events and the end, the
// spool while the server cannot be reached and its resend, a token rotation in the middle of a job,
// and a revoke that stops new claims. Fictional data only.
import { X509Certificate } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { createServer as createHttps } from 'node:https';
import {
  type AddressInfo,
  connect,
  createServer as createTcp,
  type Server,
  type Socket,
} from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunView } from '@ansible-flow/core/protocol';
import type { ScenarioResult } from '@ansible-flow/core/scenario/scenarios';
import type { RunFlowHooks, RunFlowRequest } from '@ansible-flow/node/run/runFlow';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { listAudit } from '../../src/server/audit/store';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { prepareLaunch, withoutSecrets } from '../../src/server/launch/prepare';
import { createLogger } from '../../src/server/log';
import { serverMeta } from '../../src/server/meta';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace, type Project } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { followContainer } from '../../src/server/runs/container';
import { RunHub } from '../../src/server/runs/hub';
import { RunQueue } from '../../src/server/runs/queue';
import { createCredential } from '../../src/server/secrets/credentials';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { selfSignedCertificate } from '../../src/server/tls/certificates';
import { type AgentOptions, imagesOf, WorkerAgent } from '../../src/server/worker/agent';
import { ServerClient, trusted, Unreachable } from '../../src/server/worker/client';
import { loadWorkerConfig, normalFingerprint } from '../../src/server/worker/config';
import { Outbox, SpoolBudget } from '../../src/server/worker/outbox';
import { WorkerJobs } from '../../src/server/workers/jobs';
import { WorkerRegistry } from '../../src/server/workers/registry';
import { FakeEngine } from './helpers/engine';
import { type TestRepo, testRepo } from './helpers/repo';

const VERSION = serverMeta().version;
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const PRIVATE_KEY = `-----BEGIN OPENSSH PRIVATE KEY-----\n${'QUFB'.repeat(12)}\n-----END OPENSSH PRIVATE KEY-----`;
const SECRETS = ['become-S3CR3T', 'vault-S3CR3T', 'env-S3CR3T-value', 'input-S3CR3T', 'QUFBQUFB'];
const HELLO = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8').replace(
  '    devices:',
  '    api_token:\n      type: string\n    devices:',
);
const root = mkdtempSync(join(tmpdir(), 'afs-wp-'));

/** Every file under a folder, with its text. */
function filesOf(dir: string): { path: string; text: string }[] {
  if (!existsSync(dir)) return [];
  const out: { path: string; text: string }[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesOf(path));
    else if (entry.isFile()) out.push({ path, text: readFileSync(path, 'latin1') });
  }
  return out;
}
const until = async (check: () => Promise<boolean> | boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Waited too long');
};

/** A TCP relay in front of the server: cut, the worker cannot reach it; restored, it can. */
class Relay {
  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();
  port = 0;
  constructor(private readonly to: number) {}
  async open(): Promise<void> {
    this.server = createTcp((client) => {
      const upstream = connect(this.to, '127.0.0.1');
      this.sockets.add(client);
      this.sockets.add(upstream);
      client.pipe(upstream).pipe(client);
      const close = () => {
        client.destroy();
        upstream.destroy();
        this.sockets.delete(client);
        this.sockets.delete(upstream);
      };
      client.on('error', close);
      upstream.on('error', close);
      client.on('close', close);
      upstream.on('close', close);
    });
    await new Promise<void>((resolve) =>
      (this.server as Server).listen(this.port, '127.0.0.1', () => resolve()),
    );
    this.port = ((this.server as Server).address() as AddressInfo).port;
  }
  async cut(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    await new Promise<void>((resolve) => (this.server as Server).close(() => resolve()));
  }
}

let database: Database;
let git: Git;
let sync: ProjectSync;
let queue: RunQueue;
let registry: WorkerRegistry;
let app: FastifyInstance;
let source: TestRepo;
let project: Project;
let config: string;
let port: number;
let lines: string[];
let n = 0;
/** AFS-45: what the server was told of scenario checks, as each scenario ended. */
const scenarioResults: { run: string; result: ScenarioResult }[] = [];
const SCENARIOS = `flow: hello
scenarios:
  - name: Every host says hello
    inputs:
      devices: [fw-01]
    expect:
      fw-01: done
`;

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
    'flows/hello.scenarios.yaml': SCENARIOS,
    'README.md': 'x\n',
  });
  const workspace = (await createWorkspace(db, { key: 'net', name: 'Network' })).id;
  const made = await createProject(
    db,
    workspace,
    { key: 'edge', name: 'Edge', gitUrl: source.dir, pollSeconds: 0 },
    true,
  );
  project = (await sync.sync(made.id)) as Project;
  const credential = (
    name: string,
    kind: never,
    fields: Record<string, string>,
    secret: Record<string, string>,
  ) => createCredential(db, key, workspace, { name, kind, fields, secret }).then((c) => c.id);
  const creds = [
    await credential(
      'key',
      'ssh_key' as never,
      { username: 'netops' },
      { privateKey: PRIVATE_KEY },
    ),
    await credential(
      'become',
      'become' as never,
      { method: 'sudo' },
      { password: 'become-S3CR3T' },
    ),
    await credential('vault', 'vault' as never, {}, { password: 'vault-S3CR3T' }),
    await credential('api', 'env' as never, {}, { NETBOX_TOKEN: 'env-S3CR3T-value' }),
  ];
  config = (
    await new LaunchConfigs(db, git).create(project.id, {
      name: 'Hello',
      flowFile: 'flows/hello.flow.yaml',
      inputs: { devices: ['fw-01'] },
      credentials: creds,
    })
  ).id;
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
    scenarioResult: async (run, result) => {
      scenarioResults.push({ run, result });
    },
  });
  registry.options.jobBeats = (w, js) => jobs.beats(w, js);
  app = buildApp({
    log,
    database,
    instance: 'test',
    workers: registry,
    workerJobs: jobs,
    runs: queue,
    hub,
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  port = (app.server.address() as AddressInfo).port;
  mkdirSync(join(root, 'server', 'output'), { recursive: true });
});
afterAll(async () => {
  // The server's long polls see their workers gone within half a second: none may query the
  // database after it is closed.
  await new Promise((r) => setTimeout(r, 1_000));
  await app.close();
  await sync.stop();
  await database.close();
  source.remove();
  rmSync(root, { recursive: true, force: true });
});
beforeEach(async () => {
  await database.db.deleteFrom('run').execute();
});

/** A run of the configuration, for the worker `workerId` only. */
async function launch(workerId: string, workerName: string) {
  const c = (await new LaunchConfigs(database.db, git).get(config)) as NonNullable<
    Awaited<ReturnType<LaunchConfigs['get']>>
  >;
  const prepared = await prepareLaunch({ db: database.db, git, sync }, c, {
    inputs: { api_token: 'input-S3CR3T' },
  });
  if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
  const run = await queue.enqueue(
    prepared.launch,
    withoutSecrets(prepared.launch, prepared.form.fields).inputs,
    { id: 'u1', login: 'dana' },
    'Hello',
  );
  await database.db
    .updateTable('run')
    .set({
      worker_targets_json: JSON.stringify([{ worker: workerId, name: workerName }]),
      target_reached: 0,
    })
    .where('id', '=', run.id)
    .execute();
  return run;
}

/** A worker registered on the server: its registration token and id. */
async function registered(name: string) {
  const made = await registry.register({ name, tags: ['site-a'], slots: 2 });
  return { id: made.worker.id, token: made.registration.token };
}

type Fake = (request: RunFlowRequest, hooks: RunFlowHooks) => Promise<Partial<RunView>>;

/** A worker process (in this one) against the server at `at`, with Ansible played by `fake`. */
function worker(
  registration: string,
  fake: Fake,
  at = port,
  engine: AgentOptions['engine'] = undefined,
  dataDir = join(root, `worker-${++n}`),
) {
  const cfg = loadWorkerConfig({
    AFS_SERVER_URL: `http://127.0.0.1:${at}`,
    AFS_REGISTRATION_TOKEN: registration,
    AFS_WORKER_DATA_DIR: dataDir,
    AFS_WORKER_SPOOL_MB: '10',
  });
  const log = createLogger({ level: 'debug', format: 'json', write: (l) => lines.push(l) });
  const agent = new WorkerAgent(cfg, log, {
    heartbeatMs: 150,
    claimWaitSec: 1,
    pauseMs: 50,
    ...(engine ? { engine } : {}),
    runner: async (request, hooks) => {
      const answer = await fake(request, hooks);
      return {
        id: request.id,
        mode: request.mode,
        startedAt: request.startedAt,
        state: 'done',
        rc: 0,
        ...answer,
      } as RunView;
    },
  });
  return { agent, dataDir };
}

const stateOf = async (id: string) => (await queue.get(id))?.state;
const outputOf = (id: string) => {
  const file = join(root, 'server', 'output', `${id}.log`);
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
};
const headers = (token: string, lease?: string) => ({
  authorization: `Bearer ${token}`,
  ...(lease ? { 'x-afs-lease': lease } : {}),
});

describe('afs worker', () => {
  it('registers, claims a job, runs it with its secrets and reports its output and end', async () => {
    const w = await registered('dc-east-1');
    const seen: { keyFile?: string; inputs?: Record<string, unknown> }[] = [];
    const { agent, dataDir } = worker(w.token, async (request, hooks) => {
      const mount = request.env.kind === 'container' ? request.env.mounts[0] : undefined;
      seen.push({
        ...(mount && existsSync(join(mount.src, 'ssh_key'))
          ? { keyFile: readFileSync(join(mount.src, 'ssh_key'), 'utf8') }
          : {}),
        inputs: request.inputs,
      });
      // A secret said by Ansible is masked before it leaves the worker.
      hooks.log?.('TASK [ping] fw-01 ok, token input-S3CR3T');
      return { rc: 0 };
    });
    await agent.start();
    const run = await launch(w.id, 'dc-east-1');
    await until(async () => (await stateOf(run.id)) === 'succeeded');
    await agent.stop();

    // The job ran with its secrets: the key file in the run's folder, the secret input.
    expect(seen[0]?.keyFile).toContain('OPENSSH PRIVATE KEY');
    expect(seen[0]?.inputs?.api_token).toBe('input-S3CR3T');
    const done = await queue.get(run.id);
    expect(done?.ranOn?.name).toBe('dc-east-1');
    const output = outputOf(run.id);
    expect(output).toContain('TASK [ping] fw-01 ok');
    // What it said before the job started (its first lines) is kept too, sent once it started.
    expect(output).toMatch(/Run \d+ of Hello/);
    expect(output).not.toContain('input-S3CR3T');

    // The worker keeps its token (0600), never the registration token; no secret on its disk.
    const state = JSON.parse(readFileSync(join(dataDir, 'worker.json'), 'utf8'));
    expect(state).toMatchObject({ id: w.id, name: 'dc-east-1' });
    expect(state.token).toMatch(/^afsw_/);
    expect(JSON.stringify(state)).not.toContain(w.token);
    if (process.platform !== 'win32')
      expect(statSync(join(dataDir, 'worker.json')).mode & 0o777).toBe(0o600);
    for (const f of filesOf(dataDir))
      for (const s of SECRETS) expect(f.text.includes(s), `${f.path} holds ${s}`).toBe(false);
    expect(existsSync(join(dataDir, 'secrets-tmp', run.id))).toBe(false);
    await until(() => !existsSync(join(dataDir, 'spool', run.id)));
    // Nor in the logs, the worker's or the server's.
    for (const s of SECRETS) expect(lines.join('\n')).not.toContain(s);

    // Audited by name: which credentials went to which worker, not their values.
    const sent = (await listAudit(database.db, { action: 'run.secrets-sent' })).entries[0];
    expect(sent).toMatchObject({
      object: { type: 'run', id: run.id },
      detail: { worker: 'dc-east-1', credentials: ['key', 'become', 'vault', 'api'] },
    });
    expect(JSON.stringify(sent)).not.toMatch(/S3CR3T|QUFBQUFB/);
  });

  it('a claim holds a lease: the secrets go once, and a lease that ran out gives the job back', async () => {
    const w = await registered('dc-east-2');
    // Registered by hand (no worker process): its token, and a heartbeat to be online.
    const spent = await app.inject({
      method: 'POST',
      url: '/api/v1/workers/register',
      payload: { registration: w.token, version: VERSION, engine: 'docker', os: 'linux' },
    });
    const token = spent.json().token as string;
    await app.inject({
      method: 'POST',
      url: '/api/v1/worker/heartbeat',
      headers: headers(token),
      payload: { free: 2 },
    });
    // No free slot: no job.
    const none = await app.inject({
      method: 'POST',
      url: '/api/v1/worker/claim',
      headers: headers(token),
      payload: { free: 0 },
    });
    expect(none.statusCode).toBe(204);
    const run = await launch(w.id, 'dc-east-2');
    const claimed = await app.inject({
      method: 'POST',
      url: '/api/v1/worker/claim',
      headers: headers(token),
      payload: { free: 1 },
    });
    expect(claimed.statusCode, claimed.body).toBe(200);
    const job = claimed.json();
    expect(job).toMatchObject({ protocol: 1, kind: 'flow', run: { id: run.id } });
    // The claim carries no secret: the secret input is left out.
    expect(JSON.stringify(job)).not.toMatch(/S3CR3T|QUFBQUFB/);
    expect(job.inputs.api_token).toBeUndefined();

    // Without the lease, or with another's, nothing.
    const noLease = await app.inject({
      method: 'POST',
      url: `/api/v1/worker/jobs/${run.id}/secrets`,
      headers: headers(token, 'not-the-lease'),
    });
    expect(noLease.statusCode).toBe(409);
    const secrets = await app.inject({
      method: 'POST',
      url: `/api/v1/worker/jobs/${run.id}/secrets`,
      headers: headers(token, job.token),
    });
    expect(secrets.statusCode).toBe(200);
    expect(secrets.json().inputs).toEqual({ api_token: 'input-S3CR3T' });
    const again = await app.inject({
      method: 'POST',
      url: `/api/v1/worker/jobs/${run.id}/secrets`,
      headers: headers(token, job.token),
    });
    expect(again.statusCode).toBe(409);

    // Its lease runs out before it started: the job goes back to the queue, and the old lease
    // cannot start it.
    const gone = await queue.expire(new Date(Date.now() + 5 * 60_000));
    expect(gone.requeued).toBe(1);
    expect(await stateOf(run.id)).toBe('queued');
    const late = await app.inject({
      method: 'POST',
      url: `/api/v1/worker/jobs/${run.id}/start`,
      headers: headers(token, job.token),
      payload: { dir: 'run-1' },
    });
    expect(late.statusCode).toBe(409);
    // A wrong worker token is refused outright.
    const wrong = await app.inject({
      method: 'POST',
      url: '/api/v1/worker/claim',
      headers: headers('afsw_not-a-token'),
      payload: { free: 1 },
    });
    expect(wrong.statusCode).toBe(401);
  });

  it('out of contact: the job runs to its end, its reports are spooled and sent on reconnect', async () => {
    const w = await registered('dc-east-3');
    const relay = new Relay(port);
    await relay.open();
    let cut: () => void = () => undefined;
    const wasCut = new Promise<void>((resolve) => {
      cut = resolve;
    });
    const { agent, dataDir } = worker(
      w.token,
      async (_request, hooks) => {
        hooks.log?.('before the outage');
        // The server goes out of reach while the job runs.
        await wasCut;
        for (let i = 0; i < 50; i++) hooks.log?.(`during the outage ${i}`);
        await new Promise((r) => setTimeout(r, 700));
        return { rc: 0 };
      },
      relay.port,
    );
    await agent.start();
    const run = await launch(w.id, 'dc-east-3');
    await until(() => outputOf(run.id).includes('before the outage'));
    await relay.cut();
    cut();
    // The run ended on the worker: its end waits on its disk, masked.
    await until(() =>
      filesOf(join(dataDir, 'spool', run.id)).some((f) => f.text.includes('"outcome"')),
    );
    for (const f of filesOf(join(dataDir, 'spool')))
      for (const s of SECRETS) expect(f.text.includes(s)).toBe(false);
    expect(await stateOf(run.id)).toBe('running');
    // On the server its lease ran out: a started job of a remote worker is out of contact, not
    // given away.
    const expired = await queue.expire(new Date(Date.now() + 5 * 60_000));
    expect(expired.outOfContact).toBe(1);
    expect(await stateOf(run.id)).toBe('running');
    expect((await listAudit(database.db, { action: 'run.out-of-contact' })).entries).toHaveLength(
      1,
    );

    // Back in reach: the spool is sent in order and the run ends.
    await relay.open();
    await until(async () => (await stateOf(run.id)) === 'succeeded', 15_000);
    const output = outputOf(run.id);
    expect(output.indexOf('during the outage 0')).toBeGreaterThan(
      output.indexOf('before the outage'),
    );
    expect(output).toContain('during the outage 49');
    expect(
      (await listAudit(database.db, { action: 'run.contact-back' })).entries.length,
    ).toBeGreaterThan(0);
    await until(() => !existsSync(join(dataDir, 'spool', run.id)));
    await agent.stop();
    await relay.cut();
  }, 30_000);

  it('AFS-464: a worker that stops while its engine is away says no end, and sends what it knows after the container is gone', async () => {
    const w = await registered('dc-east-9');
    const engine = new FakeEngine();
    engine.status = 'running';
    const follow: NonNullable<AgentOptions['engine']>['follow'] = (spec, env, log, o) =>
      followContainer(spec, env, log, { ...o, cli: engine, waits: [5] });
    const spec = { command: 'docker', args: ['run', 'img', 'sh', '-c', 'ansible-playbook x'] };
    const first = worker(
      w.token,
      async (request, hooks) => {
        const going = await hooks.execute?.(spec as never, {}, () => false);
        request.signal?.addEventListener('abort', () => going?.terminate());
        return { rc: await going?.exit, state: 'error', error: 'Stopped by the user' };
      },
      port,
      { follow, leaveMs: 50 },
    );
    await first.agent.start();
    const run = await launch(w.id, 'dc-east-9');
    await until(() => engine.ran.length > 0);
    engine.away = true;
    engine.cut();
    await until(async () => !!(await queue.get(run.id))?.engineAway);
    await first.agent.stop();
    expect(await stateOf(run.id)).toBe('running');
    expect(existsSync(join(first.dataDir, 'spool', run.id, 'job.json'))).toBe(true);

    // Started again: nothing is said while the container may still run.
    const ask = async (args: string[]) => await engine.ask(args);
    const again = worker(
      w.token,
      async () => ({ rc: 0 }),
      port,
      { ask, sweepMs: 20 },
      first.dataDir,
    );
    const started = again.agent.start();
    await new Promise((r) => setTimeout(r, 300));
    expect(await stateOf(run.id)).toBe('running');
    engine.away = false;
    await started;
    await until(async () => (await stateOf(run.id)) !== 'running');
    expect(engine.status).toBe('none');
    expect(await queue.get(run.id)).toMatchObject({
      state: 'failed',
      error: expect.stringContaining('the rest of the run is not known'),
    });
    await again.agent.stop();
  }, 30_000);

  it('a token rotated in the middle of a job: the job reports with the new one', async () => {
    const w = await registered('dc-east-4');
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { agent, dataDir } = worker(w.token, async (_request, hooks) => {
      hooks.log?.('before the rotation');
      await held;
      hooks.log?.('after the rotation');
      return { rc: 0 };
    });
    await agent.start();
    const first = JSON.parse(readFileSync(join(dataDir, 'worker.json'), 'utf8')).token;
    const run = await launch(w.id, 'dc-east-4');
    await until(() => outputOf(run.id).includes('before the rotation'));
    await registry.rotate(w.id);
    await until(
      () => JSON.parse(readFileSync(join(dataDir, 'worker.json'), 'utf8')).token !== first,
    );
    // The old token's overlap ends: only the new one works now.
    await database.db
      .updateTable('worker')
      .set({ prev_until: new Date(0).toISOString() })
      .where('id', '=', w.id)
      .execute();
    release();
    await until(async () => (await stateOf(run.id)) === 'succeeded');
    expect(outputOf(run.id)).toContain('after the rotation');
    await agent.stop();
  });

  it('AFS-45: a scenario check runs on a worker with no secret, its results sent as each ends', async () => {
    const w = await registered('dc-east-6');
    const dataDir = join(root, `worker-${++n}`);
    const asked: { names: string[]; image: string }[] = [];
    const agent = new WorkerAgent(
      loadWorkerConfig({
        AFS_SERVER_URL: `http://127.0.0.1:${port}`,
        AFS_REGISTRATION_TOKEN: w.token,
        AFS_WORKER_DATA_DIR: dataDir,
        AFS_WORKER_SPOOL_MB: '10',
      }),
      createLogger({ level: 'debug', format: 'json', write: (l) => lines.push(l) }),
      {
        heartbeatMs: 150,
        claimWaitSec: 1,
        pauseMs: 50,
        runner: async () => {
          throw new Error('A scenario check ran as a flow');
        },
        scenarioRunner: async (o) => {
          asked.push({
            names: o.file.scenarios.map((x) => x.name),
            image: o.env.kind === 'container' ? o.env.image : '',
          });
          const out = o.file.scenarios.map(
            (x) =>
              ({
                name: x.name,
                passed: true,
                engine: 'ansible',
                hosts: [{ host: 'fw-01', expected: 'done', actual: 'done' }],
              }) as unknown as ScenarioResult,
          );
          for (const r of out) o.onResult?.(r);
          return out;
        },
      },
    );
    await agent.start();
    const job = await queue.enqueueScenarios({
      project: project.id,
      commit: project.commit as string,
      flow: { file: 'flows/hello.flow.yaml', key: 'hello', name: 'Hello', version: 1 },
      image: 'registry.example.com/ee/network:1',
      by: { id: 'server', login: 'server' },
    });
    await database.db
      .updateTable('run')
      .set({
        worker_targets_json: JSON.stringify([{ worker: w.id, name: 'dc-east-6' }]),
        target_reached: 0,
      })
      .where('id', '=', job.id)
      .execute();
    await until(async () => (await stateOf(job.id)) === 'succeeded');
    await agent.stop();
    expect(asked).toEqual([
      { names: ['Every host says hello'], image: 'registry.example.com/ee/network:1' },
    ]);
    await until(() => scenarioResults.length > 0);
    expect(scenarioResults).toEqual([
      {
        run: job.id,
        result: expect.objectContaining({ name: 'Every host says hello', passed: true }),
      },
    ]);
    // No credential went to the worker for it.
    const sent = (await listAudit(database.db, { action: 'run.secrets-sent' })).entries;
    expect(sent.some((e) => e.object?.id === job.id)).toBe(false);
    // AFS-343 (R1E5-8): the worker's Recent jobs say it is a scenario check, not a run.
    const recent = (await registry.jobs(w.id))?.recent.find((r) => r.id === job.id);
    expect(recent).toMatchObject({ kind: 'scenarios' });
  });

  it('a revoke loses the started job, stops the worker and it claims nothing more', async () => {
    const w = await registered('dc-east-5');
    const { agent } = worker(w.token, async (request) => {
      await new Promise<void>((resolve) =>
        request.signal?.addEventListener('abort', () => resolve()),
      );
      return { rc: 1, state: 'error' };
    });
    await agent.start();
    const run = await launch(w.id, 'dc-east-5');
    await until(async () => (await queue.get(run.id))?.startedAt !== undefined);
    await registry.revoke(w.id);
    const released = await queue.releaseWorker(w.id, 'dc-east-5');
    expect(released.lost).toEqual([run.id]);
    expect(await stateOf(run.id)).toBe('lost');
    const code = await Promise.race([
      agent.done,
      new Promise<number>((r) => setTimeout(() => r(-1), 5_000)),
    ]);
    expect(code).toBe(3);
    const next = await launch(w.id, 'dc-east-5');
    await new Promise((r) => setTimeout(r, 300));
    expect(await stateOf(next.id)).toBe('queued');
  });
});

describe('what a heartbeat says (AFS-338)', () => {
  it("reads the engine's images: named ones once each, with their digest", () => {
    const listing = [
      'registry.example.com/ee:2\tsha256:abc',
      'registry.example.com/ee:2\tsha256:abc',
      '<none>:<none>\t<none>',
      'registry.example.com/base:<none>\t<none>',
      'localhost/afs-env-edge:7\t<none>',
    ].join('\n');
    expect(imagesOf(listing)).toEqual([
      { name: 'registry.example.com/ee:2', digest: 'sha256:abc' },
      { name: 'localhost/afs-env-edge:7' },
    ]);
  });

  it('sends its images and the size of its spool and caches; the server keeps them', async () => {
    const w = await registered('dc-img-1');
    const cfg = loadWorkerConfig({
      AFS_SERVER_URL: `http://127.0.0.1:${port}`,
      AFS_REGISTRATION_TOKEN: w.token,
      AFS_WORKER_DATA_DIR: join(root, `worker-${++n}`),
      AFS_WORKER_SPOOL_MB: '10',
    });
    const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
    const agent = new WorkerAgent(cfg, log, {
      heartbeatMs: 150,
      claimWaitSec: 1,
      pauseMs: 50,
      images: async () => imagesOf('registry.example.com/ee:2\tsha256:abc'),
    });
    await agent.start();
    try {
      await until(async () => (await registry.get(w.id))?.health !== undefined);
      const info = await registry.get(w.id);
      expect(info?.images).toEqual([{ name: 'registry.example.com/ee:2', digest: 'sha256:abc' }]);
      expect(info?.health).toMatchObject({ unsent: 0, spoolMb: 0, spoolMaxMb: 10, cacheMb: 0 });
    } finally {
      await agent.stop();
    }
  });
});

describe("the worker's TLS (ADR-0041 §1.4)", () => {
  it('reads fingerprints as the page shows them', () => {
    const hex = 'AB'.repeat(32);
    expect(normalFingerprint(`sha256:${hex.match(/../g)?.join(':')}`)).toBe(hex.toLowerCase());
    expect(normalFingerprint('not one')).toBeUndefined();
    expect(() => loadWorkerConfig({ AFS_SERVER_URL: 'http://flows.example.com:8080' })).toThrow(
      /HTTPS/,
    );
    expect(() =>
      loadWorkerConfig({
        AFS_SERVER_URL: 'https://flows.example.com',
        AFS_SERVER_FINGERPRINT: 'abc',
      }),
    ).toThrow(/fingerprint/);
  });

  it('trusts a certificate by its authorities and name, or by a pin, never by nothing', () => {
    const cert = { raw: Buffer.from('x'), fingerprint256: 'AB'.repeat(32).match(/../g)?.join(':') };
    const socket = (authorized: boolean) =>
      ({
        authorized,
        getPeerCertificate: () => ({
          ...cert,
          subject: { CN: 'flows.example.com' },
          subjectaltname: 'DNS:flows.example.com',
        }),
      }) as never;
    const pin = new Set(['ab'.repeat(32)]);
    expect(trusted(socket(true), 'flows.example.com', new Set()).ok).toBe(true);
    expect(trusted(socket(true), 'other.example.com', new Set()).ok).toBe(false);
    expect(trusted(socket(false), 'flows.example.com', new Set()).ok).toBe(false);
    expect(trusted(socket(false), 'flows.example.com', pin).ok).toBe(true);
    expect(trusted(socket(false), 'flows.example.com', new Set(['cd'.repeat(32)])).ok).toBe(false);
  });

  it('a self-signed server: refused without its pin, reached with it, and no token before', async () => {
    const pair = await selfSignedCertificate(['localhost']);
    const asked: (string | undefined)[] = [];
    const server = createHttps({ cert: pair.certificate, key: pair.key }, (req, res) => {
      asked.push(req.headers.authorization);
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const base = new URL(`https://localhost:${(server.address() as AddressInfo).port}`);
    const fp = new X509Certificate(pair.certificate).fingerprint256;
    const without = new ServerClient({ base, pins: () => new Set(), token: () => 'afsw_example' });
    await expect(without.call('GET', '/x')).rejects.toBeInstanceOf(Unreachable);
    expect(asked).toEqual([]);
    const pinned = new ServerClient({
      base,
      pins: () => new Set([normalFingerprint(fp) as string]),
      token: () => 'afsw_example',
    });
    expect((await pinned.call('GET', '/x')).body).toEqual({ ok: true });
    expect(asked).toEqual(['Bearer afsw_example']);
    without.close();
    pinned.close();
    await new Promise<void>((r) => server.close(() => r()));
  });
});

describe('the spool (ADR-0041 §3)', () => {
  it('past its size keeps the last output and counts the lines left out; the rest goes in order', async () => {
    const dir = join(root, 'spool-test');
    const budget = new SpoolBudget(2_000);
    let reachable = false;
    const got: { route: string; body: unknown }[] = [];
    const outbox = new Outbox({
      dir,
      budget,
      send: async (route, body) => {
        if (!reachable) return 'unreachable';
        got.push({ route, body });
        return 'ok';
      },
      mask: (t) => t.split('vault-S3CR3T').join('***'),
      log: createLogger({ level: 'error', format: 'json', write: () => undefined }),
      gone: () => undefined,
    });
    // The job started: its reports may go.
    outbox.release();
    for (let i = 0; i < 400; i++) outbox.output(`line ${i} of the play\n`);
    outbox.events('run-1', 'password vault-S3CR3T\n');
    await outbox.push('finish', { outcome: 'succeeded' });
    // On disk while the server is out of reach: within its size, masked.
    const spooled = filesOf(dir);
    expect(spooled.length).toBeGreaterThan(0);
    expect(spooled.map((f) => f.text).join('')).not.toContain('vault-S3CR3T');
    reachable = true;
    outbox.retry();
    await outbox.close();
    expect(got.at(-1)).toEqual({ route: 'finish', body: { outcome: 'succeeded' } });
    const text = got
      .flatMap((g) =>
        ((g.body as { items?: { text?: string }[] }).items ?? []).map((i) => i.text ?? ''),
      )
      .join('');
    expect(text).toContain('line 0 of the play');
    expect(text).toContain('line 399 of the play');
    expect(text).toMatch(/\[\d+ lines of output were not kept|line 200 of the play/);
    expect(budget.used).toBe(0);
    expect(existsSync(dir)).toBe(false);
  });
});
