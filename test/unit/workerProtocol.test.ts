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
  writeFileSync,
} from 'node:fs';
import { createServer as createHttp, request as httpRequest } from 'node:http';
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
import { runsDir } from '@ansible-flow/node/run/pastRuns';
import type { RunFlowHooks, RunFlowRequest } from '@ansible-flow/node/run/runFlow';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { gatesOf } from '../../src/server/approvals/gates';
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
import { copiedWords, heardFrom } from '../../src/server/workers/instances';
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
/** The runs whose approvers were told that an approval waits. */
const askedFor: string[] = [];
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
  const end = performance.now() + ms;
  while (performance.now() < end) {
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

/**
 * AFS-472: a reverse proxy in front of the server: it refuses bodies over its size with its own
 * page (413), loses the server's answers it is told to, and may not know a route.
 */
class Gateway {
  port = 0;
  limit = Number.POSITIVE_INFINITY;
  unknown: RegExp | undefined;
  /** Answers the server gave that never reach the worker: true loses this one. */
  lose: (path: string) => boolean = () => false;
  readonly asked: string[] = [];
  /** AFS-473: a server of 2.0.0-rc.6: it names no features, and refuses fields it does not know. */
  older = false;
  readonly beats: { health?: { notReady?: string } }[] = [];
  private readonly server = createHttp((req, res) => {
    const path = req.url ?? '';
    this.asked.push(path);
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const page = (code: number, text: string) =>
        res.writeHead(code, { 'content-type': 'text/html' }).end(`<html>${text}</html>`);
      if (body.length > this.limit) return page(413, 'Request Entity Too Large');
      if (this.unknown?.test(path)) return page(404, 'Not Found');
      const beat = path === '/api/v1/worker/heartbeat';
      if (beat) this.beats.push(JSON.parse(body.toString()));
      if (beat && this.older && this.beats.at(-1)?.health?.notReady !== undefined)
        return page(400, 'body/health must NOT have additional properties');
      const up = httpRequest(
        { host: '127.0.0.1', port: this.to, path, method: req.method, headers: req.headers },
        (answer) => {
          if (this.lose(path)) {
            answer.resume();
            answer.on('end', () => req.socket.destroy());
            return;
          }
          if (beat && this.older) {
            const parts: Buffer[] = [];
            answer.on('data', (c) => parts.push(c));
            answer.on('end', () => {
              const { features: _, name: __, ...rest } = JSON.parse(String(Buffer.concat(parts)));
              res
                .writeHead(answer.statusCode ?? 500, { 'content-type': 'application/json' })
                .end(JSON.stringify(rest));
            });
            return;
          }
          res.writeHead(answer.statusCode ?? 500, answer.headers);
          answer.pipe(res);
        },
      );
      up.on('error', () => req.socket.destroy());
      res.on('close', () => up.destroy());
      up.end(body);
    });
  });
  constructor(private readonly to: number) {}
  async open(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', () => r()));
    this.port = (this.server.address() as AddressInfo).port;
  }
  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

let database: Database;
let git: Git;
let sync: ProjectSync;
let queue: RunQueue;
let registry: WorkerRegistry;
let jobs: WorkerJobs;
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
    'flows/approval.flow.yaml': readFileSync(
      join(__dirname, '../fixtures/approval.flow.yaml'),
      'utf8',
    ),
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
  jobs = new WorkerJobs({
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
    approvalWaiting: (run) => void askedFor.push(run),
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
  more: Partial<AgentOptions> = {},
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
    // Not asked where it runs: in a container the fake engine would be asked about that one.
    ...(engine ? { engine: { containerId: async () => undefined, ...engine } } : {}),
    ...more,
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
      { ask, againMs: 20 },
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

  it('AFS-499: a remote worker is not sent credentials changed after the launch, and says why nothing ran', async () => {
    const w = await registered('dc-east-11');
    let ran = false;
    const { agent } = worker(w.token, async () => {
      ran = true;
      return { rc: 0 };
    });
    const run = await launch(w.id, 'dc-east-11');
    await database.db
      .updateTable('run')
      .set({ plan_json: JSON.stringify({ saved: { credentials: { gone: '2026-12-01' } } }) })
      .where('id', '=', run.id)
      .execute();
    await agent.start();
    await until(async () => (await stateOf(run.id)) === 'failed');
    expect((await queue.get(run.id))?.error).toMatch(/^Not started: a credential of the run was/);
    expect(ran).toBe(false);
    await agent.stop();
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

describe('AFS-473: a worker that cannot run, and two with one name', () => {
  /** An engine that answers until it is away; `ps` and `inspect` as the test says. */
  const engineOf = (
    o: { left?: Record<string, string[]>; mounts?: Record<string, string> } = {},
  ) => {
    const state = { away: false, asked: [] as string[] };
    const gone = new Set<string>();
    const ask = async (args: string[]) => {
      state.asked.push(args.join(' '));
      if (state.away) throw new Error('Cannot connect to the Docker daemon');
      if (args[0] === 'version') return '27.3';
      if (args[0] === 'ps') {
        const label = String(args.at(-1)).replace('label=afs.worker=', '');
        return (o.left?.[label] ?? []).filter((id) => !gone.has(id)).join('\n');
      }
      if (args[0] === 'inspect')
        return args
          .slice(3)
          .map((id) =>
            JSON.stringify({
              id,
              labels: {},
              mounts: [{ Source: o.mounts?.[id] ?? '/elsewhere' }],
            }),
          )
          .join('\n');
      if (args[0] === 'rm') for (const id of args.slice(3)) gone.add(id);
      return '';
    };
    return { state, gone, engine: { ask, againMs: 20 } };
  };
  const notRun: Fake = async () => {
    throw new Error('Must not run');
  };

  it('its engine gone: it says so, takes no job, and takes the run when the engine is back', async () => {
    const w = await registered('dc-engine-1');
    const { state, engine } = engineOf();
    let ran = 0;
    const { agent } = worker(
      w.token,
      async () => {
        ran += 1;
        return {};
      },
      port,
      engine,
      undefined,
      { engineFreshMs: 100 },
    );
    await agent.start();
    try {
      state.away = true;
      await until(async () => !!(await registry.get(w.id))?.health?.notReady);
      expect((await registry.get(w.id))?.health?.notReady).toBe(
        'its container engine does not answer',
      );
      // A claim that waited since before finds nothing to take either.
      await new Promise((r) => setTimeout(r, 1_200));
      const run = await launch(w.id, 'dc-engine-1');
      await new Promise((r) => setTimeout(r, 500));
      expect(await stateOf(run.id)).toBe('queued');
      const why = (await queue.queueView(undefined)).find((r) => r.run.id === run.id);
      expect(why?.reason).toContain(
        'dc-engine-1 can run nothing now (its container engine does not answer)',
      );
      expect(ran).toBe(0);
      state.away = false;
      await until(async () => (await stateOf(run.id)) === 'succeeded');
      expect(ran).toBe(1);
      expect((await registry.get(w.id))?.health?.notReady).toBeUndefined();
    } finally {
      await agent.stop();
    }
  });

  it('a job that comes as the engine goes is not begun and goes back to the queue', async () => {
    const w = await registered('dc-engine-2');
    const { state, engine } = engineOf();
    const { agent } = worker(w.token, notRun, port, engine, undefined, {
      heartbeatMs: 60_000,
      engineFreshMs: 60_000,
    });
    await agent.start();
    try {
      await new Promise((r) => setTimeout(r, 200));
      state.away = true;
      const run = await launch(w.id, 'dc-engine-2');
      await until(async () => lines.some((l) => l.includes('A job was given back')));
      expect(await stateOf(run.id)).not.toBe('failed');
      await queue.expire(new Date(Date.now() + 5 * 60_000));
      expect(await stateOf(run.id)).toBe('queued');
    } finally {
      await agent.stop();
    }
  });

  it('AFS-499: a copy of a worker beside it is seen, recorded, and neither gets a job; a restart is not one', async () => {
    const w = await registered('dc-copied-1');
    let ran = 0;
    const play: Fake = async () => {
      ran += 1;
      return {};
    };
    const first = worker(w.token, play);
    await first.agent.start();
    await until(async () => (await registry.get(w.id))?.state === 'online');
    await new Promise((r) => setTimeout(r, 400));
    await first.agent.stop();
    const again = worker(w.token, play, port, undefined, first.dataDir);
    await again.agent.start();
    await new Promise((r) => setTimeout(r, 600));
    const notReady = async () => (await registry.get(w.id))?.health?.notReady;
    expect(await notReady()).toBeUndefined();

    const copyDir = join(root, 'worker-copy');
    mkdirSync(copyDir, { recursive: true });
    writeFileSync(
      join(copyDir, 'worker.json'),
      readFileSync(join(first.dataDir, 'worker.json'), 'utf8'),
    );
    const copy = worker(w.token, play, port, undefined, copyDir);
    await copy.agent.start();
    try {
      await until(async () => !!(await notReady()));
      expect(await notReady()).toMatch(/^two processes use its identity .* revoke the worker/);
      const before = ran;
      const run = await launch(w.id, 'dc-copied-1');
      await new Promise((r) => setTimeout(r, 1_500));
      expect(await stateOf(run.id)).toBe('queued');
      expect(ran).toBe(before);
      const audit = (await listAudit(database.db, { action: 'worker.copied' })).entries;
      expect(audit).toHaveLength(1);
      expect(audit[0]?.object).toMatchObject({ name: 'dc-copied-1' });
      await queue.cancel(run.id, 'dana');
    } finally {
      await copy.agent.stop();
      await again.agent.stop();
    }
  }, 20_000);

  it('AFS-499: two processes heard in turn are a copy until one is silent for two minutes', () => {
    const t = (s: number) => new Date(Date.parse('2026-01-05T10:00:00Z') + s * 1000);
    const a = { id: 'a', address: '192.0.2.7' };
    const b = { id: 'b', address: '192.0.2.8' };
    let i = heardFrom({}, a, t(0));
    i = heardFrom(i, undefined, t(10));
    i = heardFrom(i, b, t(15));
    expect(copiedWords(i)).toBeUndefined();
    i = heardFrom(i, a, t(20));
    expect(copiedWords(i)).toContain('192.0.2.7 and 192.0.2.8');
    i = heardFrom(i, a, t(100));
    expect(copiedWords(i)).toBeDefined();
    i = heardFrom(i, a, t(150));
    expect(copiedWords(i)).toBeUndefined();
  });

  it("AFS-499: a worker's clock that is behind does not end its run before it started", async () => {
    const w = await registered('dc-skew-1');
    const run = await launch(w.id, 'dc-skew-1');
    const startedAt = new Date().toISOString();
    await database.db
      .updateTable('run')
      .set({
        state: 'running',
        started_at: startedAt,
        lease_token: 'lt',
        lease_until: new Date(Date.now() + 60_000).toISOString(),
      })
      .where('id', '=', run.id)
      .execute();
    // The end by a clock five hours behind.
    const behind = new Date(Date.now() - 5 * 3_600_000);
    expect(await queue.finish(run.id, 'lt', 'succeeded', undefined, behind)).toBe(true);
    expect(await queue.get(run.id)).toMatchObject({ startedAt, endedAt: startedAt });
  });

  it('a full disk: it says so and takes no job', async () => {
    const w = await registered('dc-disk-1');
    let free = 3;
    const { agent } = worker(w.token, async () => ({}), port, engineOf().engine, undefined, {
      diskFreeMb: async () => free,
    });
    await agent.start();
    try {
      await until(async () => !!(await registry.get(w.id))?.health?.notReady);
      expect((await registry.get(w.id))?.health?.notReady).toBe('its disk is full (3 MB free)');
      const run = await launch(w.id, 'dc-disk-1');
      await new Promise((r) => setTimeout(r, 500));
      expect(await stateOf(run.id)).toBe('queued');
      free = 900;
      await until(async () => (await stateOf(run.id)) === 'succeeded');
    } finally {
      await agent.stop();
    }
  });

  it('a server of an older version is not sent what it does not know', async () => {
    const w = await registered('dc-older-1');
    const gateway = new Gateway(port);
    gateway.older = true;
    await gateway.open();
    const { state, engine } = engineOf();
    const { agent } = worker(w.token, notRun, gateway.port, engine, undefined, {
      engineFreshMs: 50,
    });
    await agent.start();
    try {
      state.away = true;
      const from = gateway.beats.length;
      await until(() => gateway.beats.length > from + 5);
      expect(gateway.beats.filter((b) => b.health?.notReady !== undefined)).toEqual([]);
      expect((await registry.get(w.id))?.state).toBe('online');
    } finally {
      await agent.stop();
      await gateway.close();
    }
  });

  it('a restart removes its own containers only, not those of a worker with the same name', async () => {
    const w = await registered('dc-twin-1');
    const first = worker(w.token, async () => ({}), port, engineOf().engine);
    await first.agent.start();
    await first.agent.stop();
    const dataDir = first.dataDir;
    const { state, gone, engine } = engineOf({
      left: {
        [`worker:${w.id}`]: ['mine'],
        // Left by an older version, which labelled them with the name.
        'worker:dc-twin-1': ['mine-before', 'twin'],
      },
      mounts: {
        mine: join(dataDir, 'runs', 'r2'),
        'mine-before': join(dataDir, 'runs', 'r1'),
        twin: `${dataDir}-2/runs/r2`,
      },
    });
    const again = worker('', async () => ({}), port, engine, dataDir);
    await again.agent.start();
    await again.agent.stop();
    expect(state.asked.some((a) => a.startsWith('rm '))).toBe(true);
    expect([...gone].sort()).toEqual(['mine', 'mine-before']);
    expect(lines.join('\n')).toContain('work in another data folder');
  });

  it('AFS-477: a second worker on a data folder in use leaves its files alone', async () => {
    const w = await registered('dc-twofold-1');
    const first = worker(w.token, async () => ({}), port, engineOf().engine);
    await first.agent.start();
    const going = ['runs', 'secrets-tmp', 'work'].map((d) => join(first.dataDir, d, 'going'));
    for (const d of going) mkdirSync(d, { recursive: true });
    const second = worker('', async () => ({}), port, engineOf().engine, first.dataDir);
    const started = second.agent.start();
    try {
      await until(() => lines.join('\n').includes('Another server runs on the data folder'));
      expect(going.map((d) => existsSync(d))).toEqual([true, true, true]);
    } finally {
      await second.agent.stop();
      await first.agent.stop();
    }
    await Promise.race([started, new Promise((r) => setTimeout(r, 1_000))]);
  });

  it('a worker renamed on its page learns its name', async () => {
    const w = await registered('dc-name-1');
    const { agent, dataDir } = worker(w.token, async () => ({}), port, engineOf().engine);
    await agent.start();
    try {
      await registry.change(w.id, { name: 'dc-name-2' });
      const kept = () => filesOf(dataDir).some((f) => f.text.includes('dc-name-2'));
      await until(kept);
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
    const pinnedDir = join(root, 'worker-pinned');
    mkdirSync(pinnedDir, { recursive: true });
    writeFileSync(
      join(pinnedDir, 'worker.json'),
      JSON.stringify({ server: base.origin, id: 'w1', name: 'dc-pin-1', token: 'afsw_example' }),
    );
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

    // AFS-499: a worker pinned to the certificate before says so in its log, also after a restart.
    lines.length = 0;
    const agent = new WorkerAgent(
      loadWorkerConfig({
        AFS_SERVER_URL: base.href,
        AFS_REGISTRATION_TOKEN: `afsr_${'a'.repeat(43)}`,
        AFS_WORKER_DATA_DIR: pinnedDir,
        AFS_SERVER_FINGERPRINT: 'ab'.repeat(32),
      }),
      createLogger({ level: 'info', format: 'json', write: (l) => lines.push(l) }),
      { heartbeatMs: 100, claimWaitSec: 1, pauseMs: 50, runner: async () => ({}) as RunView },
    );
    void agent.start().catch(() => undefined);
    await until(() => lines.join('').includes('certificate did not match'));
    expect(lines.join('')).toContain(normalFingerprint(fp) as string);
    await agent.stop();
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

describe('AFS-472: a refused report, a lost answer, a full disk', () => {
  const quiet = createLogger({ level: 'error', format: 'json', write: () => undefined });
  const spool = (dir: string, more: Partial<ConstructorParameters<typeof Outbox>[0]>) =>
    new Outbox({
      dir,
      budget: new SpoolBudget(10_000_000),
      send: async () => 'ok',
      mask: (t) => t,
      log: quiet,
      gone: () => undefined,
      ...more,
    });
  const textOf = (bodies: unknown[]) =>
    bodies
      .flatMap((b) => (b as { items?: { text?: string }[] }).items ?? [])
      .map((i) => i.text ?? '')
      .join('');
  const chatty = async (_: RunFlowRequest, hooks: RunFlowHooks) => {
    for (let i = 0; i < 100; i++) hooks.log?.(`line ${i} ${'x'.repeat(4_000)}`);
    await new Promise((r) => setTimeout(r, 700));
    hooks.log?.('after the large part');
    return { rc: 0 };
  };

  it('a proxy that takes only small bodies: the report arrives whole, in pieces', async () => {
    const w = await registered('dc-east-20');
    const proxy = new Gateway(port);
    await proxy.open();
    proxy.limit = 100_000;
    const { agent } = worker(w.token, chatty, proxy.port);
    await agent.start();
    const run = await launch(w.id, 'dc-east-20');
    await until(async () => (await stateOf(run.id)) === 'succeeded', 15_000);
    const output = outputOf(run.id);
    for (const i of [0, 50, 99]) expect(output).toContain(`line ${i} x`);
    expect(output).toContain('after the large part');
    expect(output).not.toMatch(/missing/);
    expect(proxy.asked.some((path) => path.endsWith('/pieces'))).toBe(true);
    // The pieces do not stay on the server.
    expect(filesOf(join(root, 'server', 'runs')).some((f) => f.path.includes('pieces'))).toBe(
      false,
    );
    await agent.stop();
    await proxy.close();
  }, 30_000);

  it('a server without pieces: the report is shortened, says so, and the end arrives', async () => {
    const w = await registered('dc-east-21');
    const proxy = new Gateway(port);
    await proxy.open();
    proxy.limit = 100_000;
    proxy.unknown = /\/pieces$/;
    const { agent } = worker(w.token, chatty, proxy.port);
    await agent.start();
    const run = await launch(w.id, 'dc-east-21');
    await until(async () => (await stateOf(run.id)) === 'succeeded', 15_000);
    const output = outputOf(run.id);
    expect(output).toContain('line 0 x');
    expect(output).toMatch(/\d+ lines of output are missing here/);
    expect(output).toContain('after the large part');
    await agent.stop();
    await proxy.close();
  }, 30_000);

  it('a lost answer to "start" is asked again: the run goes, once', async () => {
    const w = await registered('dc-east-22');
    const proxy = new Gateway(port);
    await proxy.open();
    let lost = 0;
    proxy.lose = (path) => path.endsWith('/start') && lost++ < 1;
    let ran = 0;
    const { agent } = worker(
      w.token,
      async () => {
        ran += 1;
        return { rc: 0 };
      },
      proxy.port,
    );
    await agent.start();
    const run = await launch(w.id, 'dc-east-22');
    await until(async () => (await stateOf(run.id)) === 'succeeded', 15_000);
    expect(ran).toBe(1);
    expect(lost).toBeGreaterThan(1);
    await agent.stop();
    await proxy.close();
  }, 30_000);

  it('no answer to "start" at all: nothing runs, and the server is told so', async () => {
    const w = await registered('dc-east-23');
    const proxy = new Gateway(port);
    await proxy.open();
    proxy.lose = (path) => path.endsWith('/start');
    let ran = 0;
    const { agent } = worker(
      w.token,
      async () => {
        ran += 1;
        return { rc: 0 };
      },
      proxy.port,
      undefined,
      undefined,
      { startTryMs: 300 },
    );
    await agent.start();
    const run = await launch(w.id, 'dc-east-23');
    await until(async () => (await stateOf(run.id)) === 'failed', 15_000);
    expect(ran).toBe(0);
    expect((await queue.get(run.id))?.error).toMatch(/^Not started: .*nothing ran on any device/);
    await agent.stop();
    await proxy.close();
  }, 30_000);

  it('a run stopped while its start is not answered does not run', async () => {
    const w = await registered('dc-east-24');
    const proxy = new Gateway(port);
    await proxy.open();
    let losing = true;
    let lost = 0;
    proxy.lose = (path) => {
      if (!path.endsWith('/start') || !losing) return false;
      lost += 1;
      return true;
    };
    let ran = 0;
    const { agent } = worker(
      w.token,
      async () => {
        ran += 1;
        return { rc: 0 };
      },
      proxy.port,
    );
    await agent.start();
    const run = await launch(w.id, 'dc-east-24');
    await until(() => lost > 0);
    await queue.cancel(run.id, 'dana');
    await new Promise((r) => setTimeout(r, 500));
    losing = false;
    await until(async () => (await stateOf(run.id)) === 'cancelled', 15_000);
    expect(ran).toBe(0);
    await agent.stop();
    await proxy.close();
  }, 30_000);

  it.each([
    ['a run', {}, /^Not started: .*nothing ran on any device/],
    [
      'the part after an approval (AFS-567)',
      { later: true as const },
      /^Stopped before its next part: .*stands, and nothing after them ran/,
    ],
  ])(
    'a worker that restarts before the start of %s was answered says what ran',
    async (_, part, said) => {
      const dir = join(root, `spool-starting-${Object.keys(part).length}`);
      const job = { run: 'r1', token: 't1', server: 'https://flows.example.com', ...part };
      const first = spool(dir, { job });
      first.output('Run 7 of Hello\n');
      await first.starting();
      await until(
        () => existsSync(dir) && readdirSync(dir).some((name) => name.endsWith('.events.json')),
      );
      const got: { route: string; body: unknown }[] = [];
      const again = await Outbox.resume(
        {
          dir,
          budget: new SpoolBudget(10_000_000),
          send: async (route, body) => {
            got.push({ route, body });
            return 'ok';
          },
          mask: (t) => t,
          log: quiet,
          gone: () => undefined,
        },
        job.server,
      );
      await again?.outbox.close();
      expect(got.at(-1)).toMatchObject({
        route: 'finish',
        body: { outcome: 'failed', error: expect.stringMatching(said) },
      });
    },
  );

  it('a full disk: the report is kept in memory and sent in order, and nothing is thrown', async () => {
    // A file where the spool folder must be: every write fails, as on a full disk.
    const blocked = join(root, 'spool-blocked');
    writeFileSync(blocked, 'x');
    const got: { route: string; body: unknown }[] = [];
    const outbox = spool(join(blocked, 'r1'), {
      send: async (route, body) => {
        got.push({ route, body });
        return 'ok';
      },
      job: { run: 'r1', token: 't1', server: 'https://flows.example.com' },
    });
    outbox.release();
    outbox.output('PLAY [Upgrade]\n');
    await outbox.push('segments', { name: 'start', dir: 'd' });
    outbox.output('PLAY RECAP\n');
    await outbox.push('finish', { outcome: 'succeeded' });
    await outbox.close();
    expect(got.map((g) => g.route)).toContain('segments');
    expect(got.at(-1)).toEqual({ route: 'finish', body: { outcome: 'succeeded' } });
    const text = textOf(got.map((g) => g.body));
    expect(text).toContain('PLAY [Upgrade]');
    expect(text).toContain('PLAY RECAP');
    expect(text).toMatch(/could not write to its disk/);
  });

  it('a refused batch is said in its place; batches the server misses are filled in', async () => {
    const got: { route: string; body: { seq?: number } }[] = [];
    let kept = 0;
    let forgot = false;
    const outbox = spool(join(root, 'spool-refused'), {
      send: async (route, body) => {
        const b = body as { seq?: number };
        if (JSON.stringify(body).includes('not taken')) return 'refused';
        if (route === 'events') {
          if (b.seq !== kept + 1) return { after: kept };
          kept += 1;
          // The server lost its place once (a batch that never came to it).
          if (kept === 2 && !forgot) {
            forgot = true;
            kept = 1;
          }
        }
        got.push({ route, body: b });
        return 'ok';
      },
    });
    outbox.release();
    outbox.output('not taken\n');
    await outbox.push('segments', { name: 'a', dir: 'a' });
    outbox.output('second\n');
    await outbox.push('segments', { name: 'b', dir: 'b' });
    outbox.output('third\n');
    await outbox.push('finish', { outcome: 'succeeded' });
    await outbox.close();
    const text = textOf(got.map((g) => g.body));
    expect(text).toMatch(/did not take/);
    expect(text).toContain('third');
    expect(got.at(-1)?.route).toBe('finish');
  });

  it('an end that is refused with its results is sent without them, as not known', async () => {
    const got: { route: string; body: unknown }[] = [];
    const outbox = spool(join(root, 'spool-end'), {
      send: async (route, body) => {
        if ((body as { view?: unknown }).view) return 'too-large';
        got.push({ route, body });
        return 'ok';
      },
    });
    outbox.release();
    await outbox.push('finish', { outcome: 'succeeded', view: { id: 'r' } });
    await outbox.close();
    expect(got.at(-1)).toMatchObject({
      route: 'finish',
      body: { outcome: 'failed', error: expect.stringMatching(/ended as succeeded.*results/) },
    });
  });

  it('a segment sent again after a lost answer is kept once', async () => {
    const w = await registered('dc-east-25');
    const spent = await app.inject({
      method: 'POST',
      url: '/api/v1/workers/register',
      payload: { registration: w.token, version: VERSION, engine: 'docker', os: 'linux' },
    });
    const token = spent.json().token as string;
    const post = (url: string, payload: object, lease?: string) =>
      app.inject({ method: 'POST', url, headers: headers(token, lease), payload });
    await post('/api/v1/worker/heartbeat', { free: 2 });
    const run = await launch(w.id, 'dc-east-25');
    const job = (await post('/api/v1/worker/claim', { free: 1 })).json();
    const url = `/api/v1/worker/jobs/${run.id}/segments`;
    for (let i = 0; i < 2; i++)
      expect(
        (await post(url, { name: 'start', dir: 'seg-1', image: ['a1'] }, job.token)).statusCode,
      ).toBe(200);
    // AFS-571: with the image it runs in, which the part after an approval may need to know.
    expect(job.ranIn).toEqual([]);
    expect(await queue.segments(run.id)).toMatchObject([{ name: 'start', image: ['a1'] }]);
  });

  it("a remote worker's run knows the names asked for from those only read here (AFS-569)", async () => {
    const w = await registered('dc-east-31');
    queue.wantedOf = async () => ({ names: ['fw-01'], read: ['README', 'sw-edge-01'] });
    const spec = { command: 'docker', args: ['run', 'img', 'sh', '-c', 'ansible-playbook x'] };
    const follow = (() => ({
      terminate: () => {},
      exit: Promise.resolve(4),
      left: false,
      notStarted: false,
    })) as never;
    const { agent } = worker(
      w.token,
      async (request, hooks) => {
        const dir = join(runsDir(request.storage, request.doc.flow.id), request.id as string);
        mkdirSync(dir, { recursive: true });
        await (await hooks.execute?.({ ...spec, env: {} } as never, {}, () => true))?.exit;
        const asked = JSON.parse(readFileSync(join(dir, 'afs-wanted.json'), 'utf8'));
        expect(asked).toEqual(['fw-01', 'README', 'sw-edge-01']);
        const said = { event: 'afs_inventory', missing: ['README'] };
        writeFileSync(join(dir, 'events.jsonl'), `${JSON.stringify(said)}\n`);
        return { rc: 0 };
      },
      port,
      { follow },
    );
    await agent.start();
    const run = await launch(w.id, 'dc-east-31');
    await until(async () => /succeeded|failed/.test(String(await stateOf(run.id))), 15_000);
    await agent.stop();
    delete queue.wantedOf;
    expect(await queue.get(run.id)).toMatchObject({ state: 'succeeded' });
    expect(outputOf(run.id)).toContain('README');
  }, 30_000);

  it('a run that left no record of what it did names its devices as unknown (AFS-571)', async () => {
    const w = await registered('dc-east-29');
    const spent = await app.inject({
      method: 'POST',
      url: '/api/v1/workers/register',
      payload: { registration: w.token, version: VERSION, engine: 'docker', os: 'linux' },
    });
    const token = spent.json().token as string;
    const post = (url: string, payload: object, lease?: string) =>
      app.inject({ method: 'POST', url, headers: headers(token, lease), payload });
    await post('/api/v1/worker/heartbeat', { free: 2 });
    const run = await launch(w.id, 'dc-east-29');
    const job = (await post('/api/v1/worker/claim', { free: 1 })).json();
    await post(`/api/v1/worker/jobs/${run.id}/start`, { dir: 'r-1' }, job.token);
    const before = queue.devicesOf;
    queue.devicesOf = async () => ['sw-edge-01', 'sw-edge-02'];
    const error = 'The run produced no events';
    const view = { id: 'r-1', mode: 'real', state: 'error', rc: 0, cutOff: true, error };
    const end = { outcome: 'failed', error, view };
    const done = await post(`/api/v1/worker/jobs/${run.id}/finish`, end, job.token);
    queue.devicesOf = before;
    expect(done.statusCode, done.body).toBe(200);
    expect(((await queue.view(run.id)) as RunView).summary?.hosts).toEqual([
      'sw-edge-01',
      'sw-edge-02',
    ]);
  });

  it("AFS-571: an approval's time counts from when it opens here, whatever the worker's clock says", async () => {
    const w = await registered('dc-east-26');
    const spent = await app.inject({
      method: 'POST',
      url: '/api/v1/workers/register',
      payload: { registration: w.token, version: VERSION, engine: 'docker', os: 'linux' },
    });
    const token = spent.json().token as string;
    const post = (url: string, payload: object, lease?: string) =>
      app.inject({ method: 'POST', url, headers: headers(token, lease), payload });
    await post('/api/v1/worker/heartbeat', { free: 2 });
    /** A run of the flow with a 30 minute approval, reported as reached with this `gate`. */
    const reach = async (gate: object, change: object = {}) => {
      const run = await launch(w.id, 'dc-east-26');
      await database.db
        .updateTable('run')
        .set({ flow_file: 'flows/approval.flow.yaml', ...change })
        .where('id', '=', run.id)
        .execute();
      const job = (await post('/api/v1/worker/claim', { free: 1 })).json();
      await post(`/api/v1/worker/jobs/${run.id}/start`, { dir: 'r-1' }, job.token);
      const body = {
        gate: {
          node: { id: '01JCRBN0000000000000000003', key: 'gate', title: 'Approve the change' },
          segment: 'start',
          carried: {},
          ...gate,
        },
      };
      const answer = await post(`/api/v1/worker/jobs/${run.id}/wait`, body, job.token);
      expect(answer.statusCode, answer.body).toBe(200);
      expect(await stateOf(run.id)).toBe('waiting');
      return (await gatesOf(database.db, run.id))[0]?.deadline;
    };
    const minutes = (deadline?: string) => (Date.parse(deadline ?? '') - Date.now()) / 60_000;
    const past = new Date(Date.now() - 60 * 60_000).toISOString();
    const ahead = new Date(Date.now() + 90 * 60_000).toISOString();
    expect(minutes(await reach({ deadline: past, timeoutSeconds: 120 }))).toBeCloseTo(2, 0);
    // A worker of an earlier version says the deadline alone: the time is the flow's.
    expect(minutes(await reach({ deadline: past }))).toBeCloseTo(30, 0);
    expect(minutes(await reach({ deadline: ahead }))).toBeCloseTo(30, 0);
    // No commit has the flow of a debug run: nobody's clock is trusted, it waits for a person.
    expect(await reach({ deadline: past }, { dev_bundle: 'b-1' })).toBeUndefined();
    expect(await reach({})).toBeUndefined();
  });

  it('AFS-567: an approval the database did not take at once opens once, and asks its people once', async () => {
    const w = await registered('dc-east-28');
    const spent = await app.inject({
      method: 'POST',
      url: '/api/v1/workers/register',
      payload: { registration: w.token, version: VERSION, engine: 'docker', os: 'linux' },
    });
    const token = spent.json().token as string;
    const post = (url: string, payload: object, lease?: string) =>
      app.inject({ method: 'POST', url, headers: headers(token, lease), payload });
    await post('/api/v1/worker/heartbeat', { free: 2 });
    const run = await launch(w.id, 'dc-east-28');
    await database.db
      .updateTable('run')
      .set({ flow_file: 'flows/approval.flow.yaml' })
      .where('id', '=', run.id)
      .execute();
    const job = (await post('/api/v1/worker/claim', { free: 1 })).json();
    await post(`/api/v1/worker/jobs/${run.id}/start`, { dir: 'r-1' }, job.token);
    const gate = {
      node: { id: '01JCRBN0000000000000000003', key: 'gate', title: 'Approve the change' },
      segment: 'start',
      carried: {},
    };
    const reached = () => post(`/api/v1/worker/jobs/${run.id}/wait`, { gate }, job.token);
    // The gate goes in, the run's own record does not: nothing of it may stay.
    await sql`create trigger away before update on run when new.state = 'waiting'
      begin select raise(abort, 'database is locked'); end`.execute(database.db);
    expect((await reached()).statusCode).toBeGreaterThanOrEqual(500);
    await sql`drop trigger away`.execute(database.db);
    expect(await gatesOf(database.db, run.id)).toEqual([]);
    expect(await stateOf(run.id)).toBe('running');
    // It is taken, but the answer does not reach the worker: it says it again.
    expect((await reached()).statusCode).toBe(200);
    expect((await reached()).statusCode).toBe(200);
    expect((await gatesOf(database.db, run.id)).map((g) => g.status)).toEqual(['waiting']);
    expect(await stateOf(run.id)).toBe('waiting');
    expect(askedFor.filter((id) => id === run.id)).toHaveLength(1);
  });

  /** A job begun by hand, and what its worker may say of it. */
  const begun = async (name: string) => {
    const w = await registered(name);
    const spent = await app.inject({
      method: 'POST',
      url: '/api/v1/workers/register',
      payload: { registration: w.token, version: VERSION, engine: 'docker', os: 'linux' },
    });
    const token = spent.json().token as string;
    const post = (url: string, payload: object, lease?: string, to = app) =>
      to.inject({ method: 'POST', url, headers: headers(token, lease), payload });
    await post('/api/v1/worker/heartbeat', { free: 2 });
    const run = await launch(w.id, name);
    const job = (await post('/api/v1/worker/claim', { free: 1 })).json();
    await post(`/api/v1/worker/jobs/${run.id}/start`, { dir: 'r-1' }, job.token);
    const say = (seq: number, items: object[], to = app) =>
      post(`/api/v1/worker/jobs/${run.id}/events`, { seq, items }, job.token, to);
    const seq = async () =>
      (
        await database.db
          .selectFrom('run')
          .select('events_seq')
          .where('id', '=', run.id)
          .executeTakeFirstOrThrow()
      ).events_seq;
    return { run, say, seq, folder: join(root, 'server', 'runs', project.id, 'workers', run.id) };
  };
  /** The database does not take the number of a batch while this goes on. */
  const numberRefused = async (work: () => Promise<void>) => {
    await sql`create trigger away before update of events_seq on run
      begin select raise(abort, 'database is locked'); end`.execute(database.db);
    try {
      await work();
    } finally {
      await sql`drop trigger away`.execute(database.db);
    }
  };

  it('AFS-571: a batch the disk did not take is not said to be kept, and comes again once', async () => {
    const { run, say, seq, folder } = await begun('dc-crops-1');
    const batch = [
      { kind: 'output', text: 'TASK [one] ü\n' },
      { kind: 'events', dir: 'r-1', text: '{"event":"play"}\n' },
      { kind: 'output', text: 'TASK [two]\n' },
    ];
    // The events file cannot be written.
    mkdirSync(join(folder, 'r-1', 'events.jsonl'), { recursive: true });
    expect((await say(1, batch)).statusCode).toBeGreaterThanOrEqual(500);
    expect(await seq()).toBe(0);
    rmSync(join(folder, 'r-1', 'events.jsonl'), { recursive: true });
    // A line of the server's own comes in between.
    const file = join(root, 'server', 'output', `${run.id}.log`);
    writeFileSync(file, '-- out of contact --\n', { flag: 'a' });
    expect((await say(1, batch)).json()).toEqual({ kept: 1 });
    expect(outputOf(run.id)).toBe('TASK [one] ü\n-- out of contact --\nTASK [two]\n');
    expect(readFileSync(join(folder, 'r-1', 'events.jsonl'), 'utf8')).toContain('play');
    expect((await say(1, batch)).json()).toEqual({ kept: 1 });
    // Kept whole, and its number did not get in: nothing is there twice.
    const next = [{ kind: 'output', text: 'TASK [three]\n' }];
    await numberRefused(async () => {
      expect((await say(2, next)).statusCode).toBeGreaterThanOrEqual(500);
    });
    // Sent again while the first is still being kept: one of them does it.
    const both = await Promise.all([say(2, next), say(2, next)]);
    expect(both.some((r) => r.statusCode === 200)).toBe(true);
    expect(both.every((r) => [200, 503].includes(r.statusCode))).toBe(true);
    expect((await say(2, next)).json()).toEqual({ kept: 2 });
    expect(outputOf(run.id).match(/TASK \[\w+\]/g)).toEqual([
      'TASK [one]',
      'TASK [two]',
      'TASK [three]',
    ]);
  });

  it('R6T8: a part the disk never takes holds the rest of the report up for a while only', async () => {
    const { run, say, seq, folder } = await begun('dc-crops-4');
    const file = join(folder, 'r-1', 'events.jsonl');
    const steps = { kind: 'events', dir: 'r-1', text: '{"event":"play"}\n' };
    const batch = (text: string) => [steps, { kind: 'output', text }];
    // Nobody may write it, and that stays so.
    mkdirSync(file, { recursive: true });
    expect((await say(1, batch('TASK [one]\n'))).statusCode).toBeGreaterThanOrEqual(500);
    jobs.giveUpMs = 50;
    await new Promise((done) => setTimeout(done, 100));
    try {
      expect((await say(1, batch('TASK [one]\n'))).json()).toEqual({ kept: 1 });
      expect((await say(2, [{ kind: 'output', text: 'TASK [two]\n' }])).json()).toEqual({
        kept: 2,
      });
      // Kept, but for its number: it comes again, and is there once all the same.
      await numberRefused(async () => {
        expect((await say(3, batch('TASK [three]\n'))).statusCode).toBeGreaterThanOrEqual(500);
      });
      expect((await say(3, batch('TASK [three]\n'))).json()).toEqual({ kept: 3 });
      // The wait is not begun anew with every batch.
      expect((await say(4, batch('TASK [four]\n'))).json()).toEqual({ kept: 4 });
    } finally {
      jobs.giveUpMs = 600_000;
    }
    expect(await seq()).toBe(4);
    const output = outputOf(run.id);
    expect(output.match(/TASK \[\w+\]/g)).toEqual([
      'TASK [one]',
      'TASK [two]',
      'TASK [three]',
      'TASK [four]',
    ]);
    // Said where people look, once, without the server's own paths.
    expect(output.match(/could not keep the record of its steps/g)).toHaveLength(1);
    expect(output).not.toContain('events.jsonl');
    // It can be written again: the newest record is whole.
    rmSync(file, { recursive: true });
    expect((await say(5, [steps])).json()).toEqual({ kept: 5 });
    expect(readFileSync(file, 'utf8')).toContain('play');
  });

  it('AFS-571: the first batch of a late report that comes again is under one line of its own', async () => {
    const { run, say } = await begun('dc-crops-2');
    await database.db
      .updateTable('run')
      .set({ state: 'lost', lost_reason: 'limit', ended_at: new Date().toISOString() })
      .where('id', '=', run.id)
      .execute();
    const batch = [{ kind: 'output', text: 'TASK [late]\n' }];
    await numberRefused(async () => {
      expect((await say(1, batch)).statusCode).toBeGreaterThanOrEqual(500);
    });
    expect((await say(1, batch)).json()).toEqual({ kept: 1 });
    expect((await say(2, [{ kind: 'output', text: 'PLAY RECAP\n' }])).json()).toEqual({ kept: 2 });
    expect(outputOf(run.id)).toMatch(
      /^-- Received from dc-crops-2 [^\n]* --\nTASK \[late\]\nPLAY RECAP\n$/,
    );
    expect((await queue.contactRecord(run.id)).late?.events).toBe(2);
  });

  it('AFS-571: a server without the work of its database takes no report', async () => {
    const { run, say, seq } = await begun('dc-crops-3');
    let works = false;
    const second = buildApp({
      log: createLogger({ level: 'error', format: 'json', write: () => undefined }),
      database,
      instance: 'second',
      workers: registry,
      workerJobs: new WorkerJobs({
        db: database.db,
        queue,
        git,
        key,
        log: createLogger({ level: 'error', format: 'json', write: () => undefined }),
        dataDir: join(root, 'second'),
        outputFile: (id) => join(root, 'second', 'output', `${id}.log`),
        defaultImage: async () => 'afd-ee:2.19',
        timeoutMinutes: () => 30,
        recordInputs: () => true,
      }),
      runs: queue,
      readiness: { dataDir: join(root, 'second'), engine: () => 'docker', works: () => works },
    });
    try {
      const batch = [{ kind: 'output', text: 'TASK [one]\n' }];
      const refused = await say(1, batch, second);
      expect(refused.statusCode).toBe(503);
      expect(refused.json()).toMatchObject({ error: 'other_server' });
      expect(await seq()).toBe(0);
      expect((await say(1, batch)).json()).toEqual({ kept: 1 });
      expect(outputOf(run.id)).toBe('TASK [one]\n');
      works = true;
      expect((await say(2, batch, second)).json()).toEqual({ kept: 2 });
    } finally {
      await second.close();
    }
  });

  it('AFD-557: masked names from a worker of an earlier version open no approval: the run ends', async () => {
    const w = await registered('dc-east-27');
    const spent = await app.inject({
      method: 'POST',
      url: '/api/v1/workers/register',
      payload: { registration: w.token, version: VERSION, engine: 'docker', os: 'linux' },
    });
    const token = spent.json().token as string;
    const post = (url: string, payload: object, lease?: string) =>
      app.inject({ method: 'POST', url, headers: headers(token, lease), payload });
    await post('/api/v1/worker/heartbeat', { free: 2 });
    const run = await launch(w.id, 'dc-east-27');
    await database.db
      .updateTable('run')
      .set({ flow_file: 'flows/approval.flow.yaml' })
      .where('id', '=', run.id)
      .execute();
    const job = (await post('/api/v1/worker/claim', { free: 1 })).json();
    await post(`/api/v1/worker/jobs/${run.id}/start`, { dir: 'r-1' }, job.token);
    const gate = {
      node: { id: '01JCRBN0000000000000000003', key: 'gate', title: 'Approve the change' },
      segment: 'start',
      carried: { afd_hostsets: { flow_gate_waiting: ['********-sw1'] } },
    };
    const answer = await post(`/api/v1/worker/jobs/${run.id}/wait`, { gate }, job.token);
    expect(answer.statusCode, answer.body).toBe(200);
    expect(await stateOf(run.id)).toBe('failed');
    expect((await queue.get(run.id))?.error).toContain('********-sw1');
    expect(await gatesOf(database.db, run.id)).toEqual([]);
  });
});
