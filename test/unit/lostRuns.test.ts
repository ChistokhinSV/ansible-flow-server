// Out of contact, lost runs and late reports (AFS-332, ADR-0041 §3): worker processes against a
// server in the test over real HTTP, with Ansible played by the test. A worker that stops
// answering in the middle of a run: out of contact, lost at its contact limit, its late report
// kept beside the lost run and not as its result; Run again on another worker with the hosts that
// did not finish; hosts changed by both runs said on both. Give up on a run out of contact. The
// spool's first and last output past its size, and a spool sent again after a restart.
// Fictional data only.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunView } from '@ansible-flow/core/protocol';
import { runsDir } from '@ansible-flow/node/run/pastRuns';
import type { RunFlowHooks, RunFlowRequest } from '@ansible-flow/node/run/runFlow';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { createGrant } from '../../src/server/access/grants';
import { buildApp } from '../../src/server/app';
import { listAudit } from '../../src/server/audit/store';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { prepareLaunch, withoutSecrets } from '../../src/server/launch/prepare';
import { createLogger } from '../../src/server/log';
import { serverMeta } from '../../src/server/meta';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace, type Project } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import {
  asFarAsKnown,
  changesIn,
  type HostPlace,
  hostPlaces,
  notFinished,
  partWayHosts,
  placeWords,
  titlesOf,
} from '../../src/server/runs/contact';
import { eventsOf, lostReportOf } from '../../src/server/runs/contactRoutes';
import { hostSets } from '../../src/server/runs/hostSets';
import { RunHub } from '../../src/server/runs/hub';
import { type Run, RunQueue } from '../../src/server/runs/queue';
import { runDevices } from '../../src/server/runs/runDevices';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { WorkerAgent } from '../../src/server/worker/agent';
import { loadWorkerConfig } from '../../src/server/worker/config';
import { Outbox, type Route, SpoolBudget } from '../../src/server/worker/outbox';
import { WorkerJobs } from '../../src/server/workers/jobs';
import { WorkerRegistry } from '../../src/server/workers/registry';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { type TestRepo, testRepo } from './helpers/repo';

const VERSION = serverMeta().version;
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const HELLO = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');
/** The same flow, its last step one that changes its hosts. */
const MOTD = HELLO.replace('key: hello\n', 'key: motd\n').replace(
  /ref: ansible\.builtin\.debug\n {4}params:\n {6}msg: .*/,
  'ref: ansible.builtin.copy\n    params:\n      dest: /etc/motd\n      content: hello',
);
const PING = '01M6GPM979RJPCDJ0XFF22GBSV';
const FACTS = '01M6GPM99KC9TX091MCH61REQV';
const HELLO_STEP = '01M6GPM9B1D563X8PKD5041JHV';
const HOSTS = ['fw-01', 'sw-edge-01', 'sw-edge-02'];
const EVENTS = `${[
  { event: 'play', node: PING, name: '[ping] Check the host answers' },
  { event: 'play', node: FACTS, name: '[facts] Read a few facts' },
]
  .map((e) => JSON.stringify(e))
  .join('\n')}\n`;
/** The parts of a run's summary these tests do not use. */
const NOTHING = { outcome: {}, failures: [], unreachable: [], stoppedEarly: false };
/** fw-01 went through every step; the switches are in Read a few facts when contact is lost. */
const AT_LOSS = {
  ...NOTHING,
  hosts: HOSTS,
  nodes: {
    [PING]: { ok_hosts: HOSTS },
    [FACTS]: { ok_hosts: ['fw-01'] },
    [HELLO_STEP]: { ok_hosts: ['fw-01'] },
  },
  changed: { [PING]: ['fw-01'] },
  timings: {
    [PING]: { start: 1_800_000_000, end: 1_800_000_060 },
    [FACTS]: { start: 1_800_000_061, end: 0 },
  },
  running: FACTS,
};
const root = mkdtempSync(join(tmpdir(), 'afs-lost-'));
const quiet = createLogger({ level: 'error', format: 'json', write: () => undefined });

const until = async (check: () => Promise<boolean> | boolean, ms = 15_000) => {
  // Not the wall clock: a busy VM sets it forward (AFS-599).
  const end = performance.now() + ms;
  while (performance.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Waited too long');
};

/** A TCP relay in front of the server: cut, the worker cannot reach it; opened, it can. */
class Relay {
  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();
  port = 0;
  constructor(private readonly to: number) {}
  async open(): Promise<void> {
    this.server = createServer((client) => {
      const upstream = connect(this.to, '127.0.0.1');
      for (const s of [client, upstream]) this.sockets.add(s);
      client.pipe(upstream).pipe(client);
      const close = () => {
        for (const s of [client, upstream]) {
          s.destroy();
          this.sockets.delete(s);
        }
      };
      for (const s of [client, upstream]) {
        s.on('error', close);
        s.on('close', close);
      }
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
    // What got through before is still taken: a heartbeat in it would count as heard afterwards.
    await new Promise((resolve) => setTimeout(resolve, 300));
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
let changing: string;
let port: number;
let n = 0;
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};

beforeAll(async () => {
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const db = database.db;
  await emptyWorkspaces(db);
  await emptyPeople(db);
  git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  sync = new ProjectSync(db, git, quiet);
  queue = new RunQueue(db, 'sqlite', key, { maxRuns: 8, perProject: 8 }, { version: VERSION });
  registry = new WorkerRegistry(db, { version: VERSION, builtInSlots: 0 });
  await registry.ensureBuiltIn();
  source = testRepo({
    'flows/hello.flow.yaml': HELLO,
    'flows/motd.flow.yaml': MOTD,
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
  config = (
    await new LaunchConfigs(db, git).create(project.id, {
      name: 'Hello',
      flowFile: 'flows/hello.flow.yaml',
      inputs: { devices: HOSTS },
    })
  ).id;
  changing = (
    await new LaunchConfigs(db, git).create(project.id, {
      name: 'Motd',
      flowFile: 'flows/motd.flow.yaml',
      mode: 'real',
      inputs: { devices: HOSTS },
    })
  ).id;
  for (const [login, name, admin] of [
    ['dana', 'Dana Whitfield', true],
    ['omar', 'Omar Haddad', false],
    ['rita', 'Rita Okafor', false],
  ] as const) {
    ids[login] = (await createUser(db, { login, name, password: 'x'.repeat(12), admin })).id;
    tokens[login] = (await createToken(db, ids[login] as string, { name: 't' })).token;
  }
  const flow = { project: project.id, flow: 'flows/hello.flow.yaml' };
  await createGrant(db, workspace, { user: 'omar', level: 'operator', ...flow }, 'dana');
  await createGrant(db, workspace, { user: 'rita', level: 'ro', ...flow }, 'dana');
  const hub = new RunHub();
  jobs = new WorkerJobs({
    db,
    queue,
    git,
    key,
    log: quiet,
    dataDir: join(root, 'server'),
    hub,
    outputFile: (id) => join(root, 'server', 'output', `${id}.log`),
    defaultImage: async () => 'afd-ee:2.19',
    timeoutMinutes: () => 30,
    recordInputs: () => true,
  });
  registry.options.jobBeats = (w, js) => jobs.beats(w, js);
  app = buildApp({
    log: quiet,
    database,
    instance: 'test',
    masterKey: key,
    workers: registry,
    workerJobs: jobs,
    runs: queue,
    hub,
    projects: { git, sync, allowLocal: true },
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  port = (app.server.address() as AddressInfo).port;
  mkdirSync(join(root, 'server', 'output'), { recursive: true });
});
afterAll(async () => {
  await new Promise((r) => setTimeout(r, 1_000));
  await app?.close();
  await sync?.stop();
  await database?.close();
  source?.remove();
  rmSync(root, { recursive: true, force: true });
});

/** A run of the configuration launched by Dana, for these workers only. */
async function launch(workers: { id: string; name: string }[], of = config) {
  const c = (await new LaunchConfigs(database.db, git).get(of)) as NonNullable<
    Awaited<ReturnType<LaunchConfigs['get']>>
  >;
  const prepared = await prepareLaunch({ db: database.db, git, sync }, c, {});
  if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
  const run = await queue.enqueue(
    prepared.launch,
    withoutSecrets(prepared.launch, prepared.form.fields).inputs,
    { id: ids.dana as string, login: 'dana' },
    'Hello',
  );
  await targets(run.id, workers);
  return run;
}
const targets = (id: string, workers: { id: string; name: string }[], reached = 0) =>
  database.db
    .updateTable('run')
    .set({
      worker_targets_json: JSON.stringify(workers.map((w) => ({ worker: w.id, name: w.name }))),
      target_reached: reached,
    })
    .where('id', '=', id)
    .execute();

async function registered(name: string) {
  const made = await registry.register({ name, tags: ['site-a'], slots: 2 });
  return { id: made.worker.id, name, token: made.registration.token };
}

/** One that takes jobs, played by the test itself. */
async function taking(name: string) {
  const made = await registered(name);
  await database.db
    .updateTable('worker')
    .set({ state: 'active', last_seen_at: new Date().toISOString(), version: VERSION })
    .where('id', '=', made.id)
    .execute();
  return made;
}

type Fake = (request: RunFlowRequest, hooks: RunFlowHooks) => Promise<Partial<RunView>>;

/** A worker process (in this one) against the server at `at`, with Ansible played by `fake`. */
function worker(registration: string, fake: Fake, at = port) {
  const cfg = loadWorkerConfig({
    AFS_SERVER_URL: `http://127.0.0.1:${at}`,
    AFS_REGISTRATION_TOKEN: registration,
    AFS_WORKER_DATA_DIR: join(root, `worker-${++n}`),
    AFS_WORKER_SPOOL_MB: '10',
  });
  return new WorkerAgent(cfg, quiet, {
    heartbeatMs: 150,
    claimWaitSec: 1,
    pauseMs: 50,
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
}

/** The play events a run's folder holds: the steps' titles come from them. */
function playEvents(request: RunFlowRequest) {
  const dir = join(runsDir(request.storage, request.doc.flow.id), request.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'events.jsonl'), EVENTS);
}
const viewOf = (request: RunFlowRequest, summary: object, state = 'running') =>
  ({
    id: request.id,
    mode: request.mode,
    startedAt: request.startedAt,
    state,
    summary,
  }) as unknown as RunView;

const api = async (method: string, url: string, login = 'dana', body?: unknown) => {
  const r = await app.inject({
    method: method as 'GET',
    url,
    headers: { authorization: `Bearer ${tokens[login]}` },
    ...(body === undefined ? {} : { payload: body as object }),
  });
  return { status: r.statusCode, json: r.json() as Run & Record<string, unknown> };
};
/** A run's hosts as its page lists them: name, outcome, effect. */
const hostsOf = async (id: string) => {
  const { hosts } = (await api('GET', `/api/v2/runs/${id}/hosts`)).json as unknown as {
    hosts: { name: string; outcome: string; effect: string }[];
  };
  return hosts.map((h) => [h.name, h.outcome, h.effect]).sort();
};
const runOf = async (id: string) => (await api('GET', `/api/v2/runs/${id}`)).json;
const outputOf = (id: string) => {
  const file = join(root, 'server', 'output', `${id}.log`);
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
};
const aborted = (request: RunFlowRequest) =>
  new Promise<void>((resolve) => {
    if (request.signal?.aborted) resolve();
    request.signal?.addEventListener('abort', () => resolve());
  });

describe('a worker that stops answering mid-run (ADR-0041 §3)', () => {
  it('is lost at its contact limit, reports late, and its run again on another worker is told it changed a host twice', async () => {
    const east = await registered('dc-east-2');
    const west = await registered('dc-west-1');
    const relay = new Relay(port);
    await relay.open();
    let cut: () => void = () => undefined;
    const wasCut = new Promise<void>((resolve) => {
      cut = resolve;
    });
    const east1 = worker(
      east.token,
      async (request, hooks) => {
        playEvents(request);
        hooks.report(viewOf(request, AT_LOSS));
        hooks.log?.('before the outage');
        await wasCut;
        // Out of reach, it goes on: the switches get through Read a few facts, both changed.
        await aborted(request);
        const end = {
          ...AT_LOSS,
          nodes: { ...AT_LOSS.nodes, [FACTS]: { ok_hosts: HOSTS } },
          changed: { [PING]: ['fw-01'], [FACTS]: ['sw-edge-01', 'sw-edge-02'] },
          timings: { ...AT_LOSS.timings, [FACTS]: { start: 1_800_000_061, end: 1_800_000_200 } },
          running: undefined,
        };
        return { rc: 0, state: 'done', summary: end } as unknown as Partial<RunView>;
      },
      relay.port,
    );
    await east1.start();
    // AFS-335: out of contact with no job going, only the heartbeat's timer keeps a worker's
    // process alive (its loops pause on unref'd timers): unref'd, the process ended with the
    // reports it held (found by workerContainersDocker.test.ts).
    expect(
      (east1 as unknown as { timers: NodeJS.Timeout[] }).timers.map((t) => t.hasRef()),
    ).toEqual([true]);
    const run = await launch([east]);
    await until(() => outputOf(run.id).includes('before the outage'));
    await until(async () => !!((await queue.view(run.id)) as { summary?: object })?.summary);
    // The steps' titles come with the events file the worker sends every few seconds.
    await until(async () => (await eventsOf(queue, run.id)).includes('Read a few facts'));
    await relay.cut();
    cut();

    // Its lease runs out: out of contact, still running, said on the run.
    expect((await queue.expire(new Date(Date.now() + 5 * 60_000))).outOfContact).toBe(1);
    const out = await runOf(run.id);
    expect(out.state).toBe('running');
    expect(out.contact).toMatchObject({ worker: 'dc-east-2' });
    expect(
      (out.lostReport?.hosts ?? []).filter((h) => h.place === 'in').map((h) => h.host),
    ).toEqual(['sw-edge-01', 'sw-edge-02']);
    const listed = await api('GET', '/api/v2/runs?state=out-of-contact');
    expect((listed.json as unknown as Run[]).map((r) => r.id)).toEqual([run.id]);

    // Past its contact limit: lost, with how far each host got.
    const limit = Date.parse(out.contact?.limit as string);
    await queue.expire(new Date(limit + 1_000));
    const lost = await runOf(run.id);
    expect(lost.state).toBe('lost');
    expect(lost.lost).toMatchObject({ reason: 'limit', worker: 'dc-east-2' });
    expect(lost.lostReport?.step).toBe('Read a few facts');
    expect(lost.lostReport?.hosts.map((h) => [h.host, h.place])).toEqual([
      ['sw-edge-01', 'in'],
      ['sw-edge-02', 'in'],
      ['fw-01', 'changed'],
    ]);
    expect((await listAudit(database.db, { action: 'run.lost' })).entries[0]).toMatchObject({
      object: { id: run.id },
      detail: { worker: 'dc-east-2', why: 'limit' },
    });

    // Run again on another worker: the hosts not finished, never on dc-east-2.
    const made = await api('POST', `/api/v2/runs/${run.id}/relaunch`, 'omar', {
      hosts: 'not-finished',
      avoidWorker: true,
    });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    const again = made.json;
    expect(again.relaunchOf).toMatchObject({ id: run.id, hosts: 'not-finished', count: 2 });
    expect(again.hostLimit?.hosts).toEqual(['sw-edge-01', 'sw-edge-02']);
    // Both reached: the queue offers it to either, and dc-east-2 must still not take it.
    await targets(again.id, [east, west], 1);

    // dc-east-2 is back: told to stop, it sends its report late; the run stays lost.
    await relay.open();
    await until(async () => !!(await runOf(run.id)).lateReport?.endedAt);
    const reported = await runOf(run.id);
    expect(reported.state).toBe('lost');
    expect(reported.lateReport).toMatchObject({
      worker: 'dc-east-2',
      afterRunAgain: { id: again.id, number: again.number },
      counts: { total: 3, changed: 3 },
    });
    expect(outputOf(run.id)).toContain(`after #${again.number} was started`);
    expect((await listAudit(database.db, { action: 'run.late-report' })).entries).toHaveLength(1);
    // dc-east-2 is online with a free slot, and does not take the run again.
    await new Promise((r) => setTimeout(r, 600));
    expect((await queue.get(again.id))?.state).toBe('queued');

    // dc-west-1 takes it, and changes sw-edge-01 there too.
    const west1 = worker(west.token, async (request, hooks) => {
      playEvents(request);
      const summary = {
        ...NOTHING,
        hosts: ['sw-edge-01', 'sw-edge-02'],
        nodes: {
          [PING]: { ok_hosts: ['sw-edge-01', 'sw-edge-02'] },
          [FACTS]: { ok_hosts: ['sw-edge-01', 'sw-edge-02'] },
        },
        changed: { [FACTS]: ['sw-edge-01'] },
        timings: { [FACTS]: { start: 1_800_000_300, end: 1_800_000_360 } },
      };
      hooks.report(viewOf(request, summary));
      return { rc: 0, summary } as unknown as Partial<RunView>;
    });
    await west1.start();
    await until(async () => (await queue.get(again.id))?.state === 'succeeded');
    expect((await queue.get(again.id))?.ranOn?.name).toBe('dc-west-1');

    // Hosts changed by both runs: said on both, in the audit and in the inbox.
    await until(async () => !!(await runOf(again.id)).changedTwice?.length);
    expect((await runOf(again.id)).changedTwice?.[0]).toMatchObject({
      run: { id: run.id },
      hosts: [{ host: 'sw-edge-01' }],
      late: 'there',
    });
    expect((await runOf(run.id)).changedTwice?.[0]).toMatchObject({
      run: { id: again.id },
      hosts: [{ host: 'sw-edge-01' }],
      late: 'here',
    });
    expect(
      (await listAudit(database.db, { action: 'run.changed-twice' })).entries[0],
    ).toMatchObject({ detail: { hosts: ['sw-edge-01'] } });
    const inbox = (await api('GET', '/api/v2/inbox?read=1')).json as unknown as {
      items: { kind: string; id: string; failure?: { partWay?: string[]; later?: true } }[];
    };
    expect(
      inbox.items
        .filter((i) => i.kind === 'twice')
        .map((i) => i.id)
        .sort(),
    ).toEqual([run.id, again.id].sort());
    // The lost run stays, a later run made or not, with the hosts that were part-way.
    expect(inbox.items.find((i) => i.kind === 'failed' && i.id === run.id)?.failure).toMatchObject({
      partWay: ['sw-edge-01', 'sw-edge-02'],
      later: true,
    });
    // Read, it leaves.
    expect(
      (await api('POST', '/api/v2/inbox/read', 'dana', { items: [{ kind: 'twice', id: run.id }] }))
        .json,
    ).toMatchObject({ read: 1 });

    await east1.stop();
    await west1.stop();
    await relay.cut();
  }, 60_000);

  it('AFS-469: a run lost with the server lists its hosts, and those not finished run again', async () => {
    const run = await launch([{ id: 'server', name: 'server' }]);
    const job = await queue.claim('afs-1');
    expect(job?.run.id).toBe(run.id);
    const dir = join(root, 'built-in', run.id);
    mkdirSync(dir, { recursive: true });
    await queue.start(run.id, job?.token as string, new Date(), dir);
    // The view kept last knows of two hosts at the first step; the events went further.
    await queue.saveView(run.id, {
      id: run.id,
      state: 'running',
      summary: {
        ...NOTHING,
        hosts: ['fw-01', 'sw-edge-01'],
        nodes: { [PING]: { ok_hosts: ['fw-01', 'sw-edge-01'] } },
        changed: { [PING]: ['fw-01'] },
        timings: { [PING]: { start: 1_800_000_000, end: 1_800_000_060 } },
      },
    });
    const event = (e: object) => `${JSON.stringify(e)}\n`;
    writeFileSync(
      join(dir, 'events.jsonl'),
      `${EVENTS}${event({ event: 'host', host: 'sw-edge-01', node: FACTS })}${event({
        event: 'result',
        status: 'ok',
        host: 'sw-edge-02',
        node: FACTS,
        changed: true,
      })}${event({ event: 'host', host: 'localhost', node: FACTS })}`,
    );
    expect((await queue.expire(new Date(Date.now() + 5 * 60_000))).lost).toBe(1);
    const lost = await runOf(run.id);
    expect(lost.lost).toMatchObject({ reason: 'stopped', worker: 'server' });
    expect(lost.lostReport).toMatchObject({
      step: 'Read a few facts',
      hosts: [
        { host: 'sw-edge-01', place: 'in', finished: false },
        { host: 'sw-edge-02', place: 'in', finished: false },
        // AFS-515: changed on its way, and not at an end of the flow.
        { host: 'fw-01', place: 'changed', finished: false },
      ],
    });
    // The server is back: a run kept from it could wait for ever.
    const away = await api('POST', `/api/v2/runs/${run.id}/relaunch`, 'omar', {
      hosts: 'not-finished',
      avoidWorker: true,
    });
    expect(away.status).toBe(422);
    const again = await api('POST', `/api/v2/runs/${run.id}/relaunch`, 'omar', {
      hosts: 'not-finished',
    });
    expect(again.status, JSON.stringify(again.json)).toBe(201);
    expect(again.json.hostLimit?.hosts).toEqual(['sw-edge-01', 'sw-edge-02', 'fw-01']);
    await queue.cancel(again.json.id, 'dana');
  });

  it('AFS-469: one lost before its first view was kept lists the hosts its events name', async () => {
    const run = await launch([{ id: 'server', name: 'server' }]);
    const job = await queue.claim('afs-1');
    const dir = join(root, 'built-in', run.id);
    mkdirSync(dir, { recursive: true });
    await queue.start(run.id, job?.token as string, new Date(), dir);
    const event = (e: object) => `${JSON.stringify(e)}\n`;
    writeFileSync(
      join(dir, 'events.jsonl'),
      `${event({ event: 'play_hosts', hosts: HOSTS })}${EVENTS}${event({ event: 'result', status: 'ok', host: 'fw-01', node: FACTS, changed: true })}`,
    );
    await queue.expire(new Date(Date.now() + 5 * 60_000));
    const { hosts } = (await api('GET', `/api/v2/runs/${run.id}/hosts`)).json as unknown as {
      hosts: { name: string; outcome: string }[];
    };
    expect(hosts.map((h) => [h.name, h.outcome]).sort()).toEqual(HOSTS.map((h) => [h, 'stopped']));
    // AFS-516: Run again takes them too; it said that every host went well.
    const offer = (await api('GET', `/api/v2/runs/${run.id}/relaunch`)).json as unknown as {
      sets: { notOk: string[]; total: number };
      line: string;
    };
    expect(offer.sets).toMatchObject({ total: HOSTS.length });
    expect([...offer.sets.notOk].sort()).toEqual([...HOSTS].sort());
    expect(offer.line).toContain('stopped');
    for (const set of ['not-ok', 'stopped']) {
      const again = await api('POST', `/api/v2/runs/${run.id}/relaunch`, 'omar', { hosts: set });
      expect(again.status, JSON.stringify(again.json)).toBe(201);
      expect([...(again.json.hostLimit?.hosts ?? [])].sort()).toEqual([...HOSTS].sort());
      await queue.cancel(again.json.id, 'dana');
    }
  });

  it('AFS-469: a run cut off before a word of its hosts names those it was for, as not known', async () => {
    const cutOff = async () => {
      const run = await launch([{ id: 'server', name: 'server' }], changing);
      const job = await queue.claim('afs-1');
      await queue.start(run.id, job?.token as string);
      await queue.expire(new Date(Date.now() + 5 * 60_000));
      return run;
    };
    const run = await cutOff();
    expect(await hostsOf(run.id)).toEqual(HOSTS.map((h) => [h, 'stopped', 'unknown']));
    const again = await api('POST', `/api/v2/runs/${run.id}/relaunch`, 'dana', {
      hosts: 'not-ok',
      mode: 'check',
    });
    expect(again.status, JSON.stringify(again.json)).toBe(201);
    await queue.cancel(again.json.id, 'dana');
    // Which they are cannot be told: that is said, not that it reached none.
    const devicesOf = queue.devicesOf;
    queue.devicesOf = async () => [];
    try {
      const other = await cutOff();
      for (const hosts of ['not-finished', 'not-ok']) {
        const no = await api('POST', `/api/v2/runs/${other.id}/relaunch`, 'dana', { hosts });
        expect(no.status).toBe(422);
        expect(no.json.message).toContain('which ones it reached is not known');
      }
      // All of its hosts still go.
      const all = await api('POST', `/api/v2/runs/${other.id}/relaunch`, 'dana', { mode: 'check' });
      expect(all.status).toBe(201);
      await queue.cancel(all.json.id, 'dana');
    } finally {
      queue.devicesOf = devicesOf;
    }
  });

  it('a run whose worker was killed before its first word names its hosts as stopped, what they did not known', async () => {
    const east = await taking('dc-east-10');
    const cut = async (before?: object) => {
      const run = await launch([east], changing);
      const job = await queue.claim(east.name, new Date(), east.id);
      const lease = job?.token as string;
      await queue.start(run.id, lease);
      if (before) await queue.saveView(run.id, before);
      await jobs.finish({ id: east.id, name: east.name } as never, run.id, lease, {
        outcome: 'failed',
        error:
          'The worker restarted while the run was going: what it said until then was sent, the rest of the run is not known. Hosts may be part-way through a step',
      });
      return run;
    };
    const first = await cut();
    expect(await hostsOf(first.id)).toEqual(HOSTS.map((h) => [h, 'stopped', 'unknown']));
    // Run again names them, and so the risk.
    const may = await api('GET', `/api/v2/runs/${first.id}/relaunch`, 'dana');
    expect(JSON.stringify(may.json)).toContain('sw-edge-02');
    // Killed in the part after an approval: the part before went well, the run did not.
    const nodes = Object.fromEntries([PING, FACTS].map((id) => [id, { ok_hosts: HOSTS }]));
    const later = await cut({ state: 'waiting', summary: { ...NOTHING, hosts: HOSTS, nodes } });
    for (const [, outcome] of await hostsOf(later.id)) expect(outcome).toBe('stopped');
  });

  it("a run's devices are read as its launch named them: groups, patterns, the limit", async () => {
    const vars = {
      index: async () => ({
        hosts: ['fw-01', 'sw-edge-01', 'sw-edge-02'],
        groups: { edge: { parents: [], hosts: ['sw-edge-01', 'sw-edge-02'] } },
      }),
    };
    const of = (run: object) =>
      runDevices(
        { db: database.db, vars } as never,
        { project: 'p', commit: 'c', ...run } as never,
      );
    expect(await of({ targets: ['edge'] })).toEqual(['sw-edge-01', 'sw-edge-02']);
    expect(await of({ targets: ['all'], limit: 'fw-*' })).toEqual(['fw-01']);
    expect(await of({ targets: ['sw-edge-0?', 'core-9'] })).toEqual([
      'core-9',
      'sw-edge-01',
      'sw-edge-02',
    ]);
    // A limit only Ansible can read leaves none out.
    expect(await of({ targets: ['edge'], limit: 'all:!sw-edge-01' })).toHaveLength(2);
  });

  it('AFS-469: a job ended by a restarted worker keeps the newest view it had sent', async () => {
    const east = await taking('dc-east-9');
    const run = await launch([east]);
    const job = await queue.claim(east.name, new Date(), east.id);
    const lease = job?.token as string;
    await queue.start(run.id, lease);
    const at = (hosts: string[]) =>
      ({ id: run.id, state: 'running', summary: { ...NOTHING, hosts, nodes: {} } }) as never;
    const by = { id: east.id, name: east.name } as never;
    // The first is kept at once, the second is due in a few seconds.
    await jobs.events(by, run.id, lease, 1, [{ kind: 'view', view: at(['fw-01']) }]);
    await jobs.events(by, run.id, lease, 2, [{ kind: 'view', view: at(HOSTS) }]);
    await jobs.finish(by, run.id, lease, {
      outcome: 'failed',
      error: 'The worker restarted while the run was going: what it did is not known',
    });
    const rows = (await api('GET', `/api/v2/runs/${run.id}/hosts`)).json as unknown as {
      hosts: { name: string }[];
    };
    expect(rows.hosts.map((h) => h.name).sort()).toEqual(HOSTS);
  });

  it('Give up: only a run out of contact, by an operator; its worker is told to stop and its report is kept late', async () => {
    const east = await registered('dc-east-3');
    const relay = new Relay(port);
    await relay.open();
    const east1 = worker(
      east.token,
      async (request, hooks) => {
        playEvents(request);
        hooks.report(viewOf(request, AT_LOSS));
        hooks.log?.('before the outage');
        await aborted(request);
        return { rc: 1, state: 'error', summary: AT_LOSS } as unknown as Partial<RunView>;
      },
      relay.port,
    );
    await east1.start();
    const run = await launch([east]);
    await until(() => outputOf(run.id).includes('before the outage'));
    await until(async () => !!((await queue.view(run.id)) as { summary?: object })?.summary);
    // The steps' titles come with the events file the worker sends every few seconds.
    await until(async () => (await eventsOf(queue, run.id)).includes('Read a few facts'));
    // In contact: nothing to give up on.
    expect((await api('POST', `/api/v2/runs/${run.id}/give-up`, 'omar')).status).toBe(409);
    await relay.cut();
    await queue.expire(new Date(Date.now() + 5 * 60_000));
    expect((await queue.get(run.id))?.contact).toBeDefined();
    // A debug run paused before a step when its worker fell silent (AFS-333): given up on, it
    // is lost and no longer paused, and says where it waited.
    await database.db
      .updateTable('run')
      .set({ step_paused: 'Read a few facts' })
      .where('id', '=', run.id)
      .execute();
    // Reading the flow is not enough.
    expect((await api('POST', `/api/v2/runs/${run.id}/give-up`, 'rita')).status).toBe(403);
    const given = await api('POST', `/api/v2/runs/${run.id}/give-up`, 'omar');
    expect(given.status).toBe(200);
    expect(given.json.state).toBe('lost');
    expect(given.json.lost).toMatchObject({ reason: 'given-up', by: 'Omar Haddad' });
    expect(given.json.error).toContain('Omar Haddad gave up on it');
    expect(given.json.lost?.paused).toEqual({ step: 'Read a few facts' });
    expect(given.json.pausedBefore).toBeUndefined();
    expect((await api('POST', `/api/v2/runs/${run.id}/give-up`, 'omar')).status).toBe(409);
    const audited = (await listAudit(database.db, { action: 'run.give-up' })).entries;
    expect(audited.find((e) => e.result === 'ok')).toMatchObject({
      object: { id: run.id },
      detail: { worker: 'dc-east-3' },
    });
    // The report as it was given up on stays the lost report, also once a late one came.
    await relay.open();
    await until(async () => !!(await runOf(run.id)).lateReport?.endedAt);
    const after = await runOf(run.id);
    expect(after.state).toBe('lost');
    expect(after.lostReport?.hosts.filter((h) => h.place === 'in')).toHaveLength(2);
    expect(outputOf(run.id)).toContain('after the run was given up on');
    await east1.stop();
    await relay.cut();
  }, 40_000);
});

describe('a run whose container engine is silent (AFS-505)', () => {
  it('can be given up on by an operator, with how far it got', async () => {
    const run = await launch([]);
    await targets(run.id, [{ id: 'server', name: 'server' }]);
    await database.db
      .updateTable('run')
      .set({
        state: 'running',
        worker_id: 'server',
        worker_name: 'server',
        lease_token: 'held',
        lease_until: new Date(Date.now() + 60_000).toISOString(),
        started_at: new Date().toISOString(),
        view_json: JSON.stringify({ state: 'running', summary: AT_LOSS }),
      })
      .where('id', '=', run.id)
      .execute();
    const url = `/api/v2/runs/${run.id}/give-up`;
    expect((await api('POST', url, 'omar')).status).toBe(409);
    await queue.keepEngineAway(run.id, { since: '2026-12-01T10:00:00.000Z' });
    expect((await runOf(run.id)).lostReport?.hosts).toHaveLength(3);
    expect((await api('POST', url, 'rita')).status).toBe(403);
    const given = await api('POST', url, 'omar');
    expect(given.status, JSON.stringify(given.json)).toBe(200);
    expect(given.json).toMatchObject({ state: 'lost', lost: { engine: true, by: 'Omar Haddad' } });
    expect((await runOf(run.id)).lostReport?.hosts).toHaveLength(3);
  });
});

describe('a late report of a run stopped short (AFS-362)', () => {
  it('a host on its way into the next step is not finished, also when that step has no timing', async () => {
    const east = await registered('dc-east-4');
    const relay = new Relay(port);
    await relay.open();
    const east1 = worker(
      east.token,
      async (request, hooks) => {
        playEvents(request);
        hooks.report(viewOf(request, AT_LOSS));
        hooks.log?.('before the outage');
        await aborted(request);
        // Stopped early: every host went through Check the host answers and was cut in the first
        // task of Read a few facts, which the summary does not time.
        const cutShort = {
          ...NOTHING,
          hosts: HOSTS,
          nodes: { [PING]: { ok_hosts: HOSTS } },
          timings: { [PING]: { start: 1_800_000_000, end: 1_800_000_060 } },
          stoppedEarly: true,
        };
        return { rc: 1, state: 'error', summary: cutShort } as unknown as Partial<RunView>;
      },
      relay.port,
    );
    await east1.start();
    const run = await launch([east]);
    await until(() => outputOf(run.id).includes('before the outage'));
    await until(async () => (await eventsOf(queue, run.id)).includes('Read a few facts'));
    await relay.cut();
    await queue.expire(new Date(Date.now() + 5 * 60_000));
    expect((await api('POST', `/api/v2/runs/${run.id}/give-up`, 'omar')).status).toBe(200);
    await relay.open();
    await until(async () => !!(await runOf(run.id)).lateReport?.endedAt);
    const late = (await runOf(run.id)).lateReport as { hosts?: HostPlace[] };
    // Not "through Check the host answers, no change reported": in the step each one stopped at.
    expect(late.hosts?.map((h) => [h.host, h.place, h.step, h.finished])).toEqual(
      HOSTS.map((h) => [h, 'in', 'Read a few facts', false]),
    );
    expect(notFinished({ hosts: late.hosts ?? [] })).toEqual(HOSTS);
    await east1.stop();
    await relay.cut();
  }, 40_000);
});

describe('a run lost before its next step was heard of (AFS-515)', () => {
  it('its hosts are not finished, and a change the view does not know of is read from its events', async () => {
    const east = await registered('dc-east-5');
    const relay = new Relay(port);
    await relay.open();
    const result = (host: string, changed: boolean) =>
      JSON.stringify({ event: 'result', node: PING, host, status: 'ok', changed });
    const east1 = worker(
      east.token,
      async (request, hooks) => {
        const dir = join(runsDir(request.storage, request.doc.flow.id), request.id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, 'events.jsonl'),
          `${EVENTS.split('\n')[0]}\n${JSON.stringify({ event: 'play_hosts', hosts: [...HOSTS, 'localhost'] })}\n${result('fw-01', true)}\n${result('sw-edge-01', false)}\n`,
        );
        // As a view kept just after an approval is: what changed is not known yet.
        const summary = {
          ...NOTHING,
          hosts: HOSTS.slice(0, 2),
          nodes: { [PING]: { ok_hosts: HOSTS.slice(0, 2) } },
          timings: { [PING]: { start: 1_800_000_000, end: 1_800_000_060 } },
        };
        hooks.report(viewOf(request, summary));
        hooks.log?.('before the outage');
        await aborted(request);
        return { rc: 1, state: 'error', summary } as unknown as Partial<RunView>;
      },
      relay.port,
    );
    await east1.start();
    const run = await launch([east]);
    await until(() => outputOf(run.id).includes('before the outage'));
    await until(async () => !!((await queue.view(run.id)) as { summary?: object })?.summary);
    await until(async () => (await eventsOf(queue, run.id)).includes('"result"'));
    await relay.cut();
    await queue.expire(new Date(Date.now() + 5 * 60_000));
    expect((await api('POST', `/api/v2/runs/${run.id}/give-up`, 'omar')).status).toBe(200);
    const lost = await runOf(run.id);
    expect(lost.lostReport?.step).toBe('Read a few facts');
    expect(lost.lostReport?.hosts.map((h) => [h.host, placeWords(h), h.finished])).toEqual([
      ['sw-edge-01', 'in Read a few facts when contact was lost', false],
      // AFS-516: its batch had not started when it was last heard of. It may have since.
      ['sw-edge-02', 'nothing was heard of it: whether it changed is not known', false],
      ['fw-01', 'changed at Check the host answers; what it did after that is not known', false],
    ]);
    const { hosts } = (await api('GET', `/api/v2/runs/${run.id}/hosts`)).json as unknown as {
      hosts: { name: string; outcome: string }[];
    };
    expect(hosts.map((h) => [h.name, h.outcome]).sort()).toEqual(HOSTS.map((h) => [h, 'stopped']));
    // Run again files them all under "Not finished when contact was lost", and takes them.
    const offer = (await api('GET', `/api/v2/runs/${run.id}/relaunch`, 'omar')).json as unknown as {
      reasons: { code: string; hosts: { host: string }[] }[];
    };
    expect(offer.reasons.map((r) => [r.code, r.hosts.map((h) => h.host).sort()])).toEqual([
      ['not-reached', HOSTS],
    ]);
    const again = await api('POST', `/api/v2/runs/${run.id}/relaunch`, 'omar', {
      hosts: 'not-finished',
      check: true,
    });
    expect(JSON.stringify(again.json)).not.toContain('finished before contact was lost');
    const inbox = (await api('GET', '/api/v2/inbox?read=1')).json as unknown as {
      items: { kind: string; id: string; failure?: { partWay?: string[] } }[];
    };
    const item = inbox.items.find((i) => i.kind === 'failed' && i.id === run.id);
    expect([...(item?.failure?.partWay ?? [])].sort()).toEqual(HOSTS);
    await relay.open();
    await until(async () => !!(await runOf(run.id)).lateReport?.endedAt);
    await east1.stop();
    await relay.cut();
  }, 40_000);

  it('says a change nobody told of is not known, never that nothing changed', () => {
    const titles = titlesOf(EVENTS);
    const summary = { hosts: ['fw-01'], nodes: { [PING]: { ok_hosts: ['fw-01'] } } };
    const ran = hostPlaces(summary, titles, [], true);
    expect(placeWords(ran.hosts[0] as HostPlace)).toBe(
      'through Check the host answers, whether it changed is not known',
    );
    // Without the flow no next step is known: still not finished.
    const known = asFarAsKnown(ran, [{ host: 'fw-01' }]);
    expect(notFinished(known)).toEqual(['fw-01']);
    expect(partWayHosts(known)).toEqual(['fw-01']);
    expect(changesIn(EVENTS)).toBeUndefined();
  });

  it('a host past a decided approval was on its way to the step after it', () => {
    const doc = parseYaml(readFileSync(join(__dirname, '../fixtures/approval.flow.yaml'), 'utf8'));
    const id = (key: string) => doc.nodes.find((x: { key: string }) => x.key === key).id;
    const at = (status: string, stoppedAt?: string) =>
      hostSets(
        {
          summary: { hosts: ['fw-01'], nodes: { [id('check')]: { ok_hosts: ['fw-01'] } } },
          approvals: { [id('gate')]: { status } },
          ...(stoppedAt ? { stoppedAt } : {}),
        },
        doc.nodes,
        true,
        doc.edges,
      ).stopped.map((h) => h.title);
    expect(at('approved')).toEqual(['Apply the change']);
    expect(at('rejected')).toEqual(['Notify on-call']);
    expect(at('waiting')).toEqual(['Approve the change']);
    expect(at('approved', id('gate'))).toEqual(['Approve the change']);
  });
});

describe('how far each host got (pure)', () => {
  it('a run lost just after its approval was not at the approval: the change before it is named', async () => {
    const doc = parseYaml(readFileSync(join(__dirname, '../fixtures/approval.flow.yaml'), 'utf8'));
    const id = (key: string) => doc.nodes.find((x: { key: string }) => x.key === key).id;
    const dir = join(root, 'after-approval');
    mkdirSync(dir, { recursive: true });
    const play = (key: string, name: string) =>
      JSON.stringify({ event: 'play', node: id(key), name: `[${key}] ${name}` });
    writeFileSync(
      join(dir, 'events.jsonl'),
      `${play('check', 'Check first')}\n${play('gate', 'Approve the change')}\n${JSON.stringify({ event: 'host', host: 'fw-01', node: id('gate') })}\n`,
    );
    const report = await lostReportOf(
      {
        contactRecord: async () => ({}),
        view: async () => ({
          summary: {
            hosts: ['fw-01'],
            running: id('gate'),
            nodes: { [id('check')]: { ok_hosts: ['fw-01'] } },
            changed: { [id('check')]: ['fw-01'] },
            timings: { [id('check')]: { start: 1, end: 2 }, [id('gate')]: { start: 3 } },
          },
          approvals: { [id('gate')]: { status: 'approved' } },
        }),
        segments: async () => [],
        events: async () => [readFileSync(join(dir, 'events.jsonl'), 'utf8')],
        flowOf: async () => doc,
      } as unknown as RunQueue,
      { id: 'r1', state: 'lost' } as never,
    );
    expect(report?.hosts).toMatchObject([
      { host: 'fw-01', place: 'changed', step: 'Check first', finished: false },
    ]);
  });

  it('puts the hosts part-way first, then those not reached, then the rest', () => {
    const titles = titlesOf(EVENTS);
    const report = hostPlaces(AT_LOSS, titles, ['fw-02']);
    expect(report.step).toBe('Read a few facts');
    expect(report.hosts.map((h) => [h.host, h.place, h.step])).toEqual([
      ['sw-edge-01', 'in', 'Read a few facts'],
      ['sw-edge-02', 'in', 'Read a few facts'],
      ['fw-02', 'not-reached', undefined],
      ['fw-01', 'changed', 'Check the host answers'],
    ]);
    expect(notFinished(report)).toEqual(['sw-edge-01', 'sw-edge-02', 'fw-02']);
    // A host that failed is finished: running it again is the usual Run again.
    const failed = hostPlaces(
      { ...AT_LOSS, failures: [{ host: 'sw-edge-02', node: FACTS }] },
      titles,
    );
    expect(failed.hosts.find((h) => h.host === 'sw-edge-02')).toMatchObject({
      place: 'failed',
      finished: true,
    });
  });

  it('a stopped run whose last view names no running step: its hosts there are part-way (AFS-349)', () => {
    const titles = titlesOf(EVENTS);
    // The worker stopped the lost run: its last view has no running step, and the switches
    // never left Read a few facts.
    const { running: _, ...stopped } = AT_LOSS;
    const report = hostPlaces(stopped, titles, [], true);
    expect(report.step).toBe('Read a few facts');
    expect(notFinished(report)).toEqual(['sw-edge-01', 'sw-edge-02']);
    expect(report.hosts.find((h) => h.host === 'fw-01')).toMatchObject({ finished: true });
    // A run that went to its end: as before, every host is where it ended.
    expect(notFinished(hostPlaces(stopped, titles))).toEqual([]);
  });
});

describe('the spool past its size, and after a restart (ADR-0041 §3)', () => {
  const sink = () => {
    const got: { route: Route; body: unknown }[] = [];
    let reachable = false;
    return {
      got,
      open: () => {
        reachable = true;
      },
      send: async (route: Route, body: unknown) => {
        if (!reachable) return 'unreachable' as const;
        got.push({ route, body });
        return 'ok' as const;
      },
    };
  };
  const textOf = (got: { body: unknown }[]) =>
    got
      .flatMap((g) =>
        ((g.body as { items?: { text?: string }[] }).items ?? []).map((i) => i.text ?? ''),
      )
      .join('');

  it('keeps the first and the last output of a job, and counts the lines between', async () => {
    const dir = join(root, 'spool-ends');
    const s = sink();
    const outbox = new Outbox({
      dir,
      // Another job filled the spool already.
      budget: Object.assign(new SpoolBudget(1_000), { used: 1_000 }),
      send: s.send,
      mask: (t) => t,
      log: quiet,
      gone: () => undefined,
      headBytes: 200,
      tailBytes: 200,
    });
    outbox.release();
    for (let i = 0; i < 100; i++) outbox.output(`line ${String(i).padStart(3, '0')}\n`);
    await outbox.push('finish', { outcome: 'succeeded' });
    s.open();
    outbox.retry();
    await outbox.close();
    const text = textOf(s.got);
    expect(text).toContain('line 000');
    expect(text).toContain('line 015');
    expect(text).toContain('line 099');
    expect(text).not.toContain('line 050');
    expect(text).toMatch(/\[\d+ lines of output were not kept/);
    expect(s.got.at(-1)?.route).toBe('finish');
  });

  it('sends what a job left after a restart, with an end when it had none, to its own server only', async () => {
    const dir = join(root, 'spool-restart');
    const job = { run: 'run-1', token: 'lease-1', server: 'https://flows.example.com' };
    const before = new Outbox({
      dir,
      budget: new SpoolBudget(1_000_000),
      // It never hears back: the restart comes first.
      send: () => new Promise(() => undefined),
      mask: (t) => t,
      log: quiet,
      gone: () => undefined,
      job,
    });
    before.release();
    before.output('TASK [facts] sw-edge-01 ok\n');
    await before.push('segments', { dir: 'run-1' });
    // The worker stops here: nothing more of it runs.
    expect(await Outbox.size(dir)).toBeGreaterThan(0);

    // Another server's spool is not sent to this one.
    const other = await Outbox.resume(
      {
        dir,
        budget: new SpoolBudget(1_000_000),
        send: async () => 'ok',
        mask: (t) => t,
        log: quiet,
        gone: () => undefined,
      },
      'https://other.example.com',
    );
    expect(other).toBeUndefined();

    const s = sink();
    s.open();
    const leases: (string | undefined)[] = [];
    const budget = new SpoolBudget(1_000_000);
    const resumed = await Outbox.resume(
      {
        dir,
        budget,
        send: (route, body, spooled) => {
          leases.push(spooled?.token);
          return s.send(route, body);
        },
        mask: (t) => t,
        log: quiet,
        gone: () => undefined,
      },
      job.server,
    );
    expect(resumed?.added).toBe(true);
    await resumed?.outbox.close();
    expect(s.got.map((g) => g.route)).toEqual(['events', 'segments', 'finish']);
    expect(textOf(s.got)).toContain('TASK [facts] sw-edge-01 ok');
    expect(s.got.at(-1)?.body).toMatchObject({
      outcome: 'failed',
      error: expect.stringContaining('The worker restarted'),
    });
    expect(new Set(leases)).toEqual(new Set(['lease-1']));
    expect(budget.used).toBe(0);
    expect(existsSync(dir)).toBe(false);
  });
});
