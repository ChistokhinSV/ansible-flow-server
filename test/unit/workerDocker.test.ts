// AFS-331: a real run of the Hello sample on a remote worker: `afs worker` against a server in the
// test over HTTP, Ansible in a container of the worker's engine, with a vault password sent as a
// secret. Needs a container engine and an image with ansible-core:
// AFS_TEST_STEP_IMAGE=afd-ee:2.19 npx vitest run test/unit/workerDocker.test.ts. Skipped otherwise.
// AFS-333: then a debug run on the same worker, paused at a point, inspected and continued through
// the server's commands, with the engine's real step driver.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { prepareLaunch, withoutSecrets } from '../../src/server/launch/prepare';
import { createLogger } from '../../src/server/log';
import { serverMeta } from '../../src/server/meta';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace, type Project } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunHub } from '../../src/server/runs/hub';
import { RunQueue } from '../../src/server/runs/queue';
import { createCredential } from '../../src/server/secrets/credentials';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { WorkerAgent } from '../../src/server/worker/agent';
import { loadWorkerConfig } from '../../src/server/worker/config';
import { WorkerJobs } from '../../src/server/workers/jobs';
import { WorkerRegistry } from '../../src/server/workers/registry';
import { type TestRepo, testRepo } from './helpers/repo';

const image = process.env.AFS_TEST_STEP_IMAGE;
const VERSION = serverMeta().version;
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const HELLO = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');

function textsOf(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? textsOf(join(dir, e.name))
      : e.isFile()
        ? [readFileSync(join(dir, e.name), 'latin1')]
        : [],
  );
}

describe.skipIf(!image)('a run on a remote worker, in a container (AFS-331)', () => {
  const root = mkdtempSync(join(tmpdir(), 'afs-worker-docker-'));
  let database: Database;
  let sync: ProjectSync;
  let queue: RunQueue;
  let registry: WorkerRegistry;
  let source: TestRepo;
  let app: FastifyInstance;
  let config: string;
  let git: Git;
  let agent: WorkerAgent | undefined;
  let jobs: WorkerJobs;
  let workerId = '';
  const lines: string[] = [];

  beforeAll(async () => {
    database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    await migrate(database.db as never);
    const db = database.db;
    const log = createLogger({ level: 'info', format: 'json', write: (l) => lines.push(l) });
    git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
    sync = new ProjectSync(db, git, log);
    queue = new RunQueue(db, 'sqlite', key, { maxRuns: 2, perProject: 2 }, { version: VERSION });
    registry = new WorkerRegistry(db, { version: VERSION, builtInSlots: 0 });
    await registry.ensureBuiltIn();
    source = testRepo({
      'flows/hello.flow.yaml': HELLO,
      'inventory/hosts.yaml': 'all:\n  hosts:\n    localhost:\n      ansible_connection: local\n',
    });
    const workspace = (await createWorkspace(db, { key: 'net', name: 'Network' })).id;
    const project = (await sync.sync(
      (
        await createProject(
          db,
          workspace,
          { key: 'edge', name: 'Edge', gitUrl: source.dir, pollSeconds: 0 },
          true,
        )
      ).id,
    )) as Project;
    const vault = await createCredential(db, key, workspace, {
      name: 'vault',
      kind: 'vault' as never,
      fields: {},
      secret: { password: 'vault-S3CR3T-docker' },
    });
    config = (
      await new LaunchConfigs(db, git).create(project.id, {
        name: 'Hello',
        flowFile: 'flows/hello.flow.yaml',
        inventory: 'inventory/hosts.yaml',
        inputs: { devices: ['localhost'] },
        credentials: [vault.id],
      })
    ).id;
    mkdirSync(join(root, 'server', 'output'), { recursive: true });
    jobs = new WorkerJobs({
      db,
      queue,
      git,
      key,
      log,
      dataDir: join(root, 'server'),
      hub: new RunHub(),
      outputFile: (id) => join(root, 'server', 'output', `${id}.log`),
      defaultImage: async () => image as string,
      timeoutMinutes: () => 10,
      recordInputs: () => true,
    });
    registry.options.jobBeats = (w, js) => jobs.beats(w, js);
    app = buildApp({
      log,
      database,
      instance: 'test',
      workers: registry,
      workerJobs: jobs,
      runs: queue,
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
  });
  afterAll(async () => {
    await agent?.stop();
    await new Promise((r) => setTimeout(r, 1_000));
    await app?.close();
    await sync?.stop();
    await database?.close();
    source?.remove();
    rmSync(root, { recursive: true, force: true });
  });

  it('runs the flow in its own engine and the server keeps its record and output', async () => {
    const made = await registry.register({ name: 'dc-east-1', tags: ['site-a'], slots: 1 });
    workerId = made.worker.id;
    const dataDir = join(root, 'worker');
    agent = new WorkerAgent(
      loadWorkerConfig({
        AFS_SERVER_URL: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`,
        AFS_REGISTRATION_TOKEN: made.registration.token,
        AFS_WORKER_DATA_DIR: dataDir,
        AFS_CONTAINER_ENGINE: 'docker',
      }),
      createLogger({ level: 'info', format: 'json', write: (l) => lines.push(l) }),
      { heartbeatMs: 1_000, claimWaitSec: 2 },
    );
    await agent.start();
    const c = await new LaunchConfigs(database.db, git).get(config);
    const prepared = await prepareLaunch({ db: database.db, git, sync }, c as never, {
      mode: 'real',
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
        worker_targets_json: JSON.stringify([{ worker: made.worker.id, name: 'dc-east-1' }]),
        target_reached: 0,
      })
      .where('id', '=', run.id)
      .execute();
    const end = Date.now() + Number(process.env.AFS_TEST_WAIT_MS ?? 300_000);
    while (
      Date.now() < end &&
      ['queued', 'running'].includes((await queue.get(run.id))?.state ?? '')
    )
      await new Promise((r) => setTimeout(r, 500));
    const after = await queue.get(run.id);
    const file = join(root, 'server', 'output', `${run.id}.log`);
    const output = existsSync(file) ? readFileSync(file, 'utf8') : '';
    expect(
      after?.state,
      `${after?.state} ${after?.error}\n${output}\n${lines
        .filter((l) => !/incoming request|request completed/.test(l))
        .slice(-40)
        .join('\n')}`,
    ).toBe('succeeded');
    expect(after?.ranOn?.name).toBe('dc-east-1');
    expect(output).toMatch(/Say hello/);
    // The run page's events are on the server, from the worker.
    const view = (await queue.view(run.id)) as { summary?: { nodes: Record<string, unknown> } };
    expect(Object.keys(view.summary?.nodes ?? {}).length).toBeGreaterThan(0);
    // Nothing of the job is left on the worker, and no secret anywhere on its disk.
    await new Promise((r) => setTimeout(r, 1_000));
    expect(existsSync(join(dataDir, 'secrets-tmp', run.id))).toBe(false);
    for (const t of textsOf(dataDir)) expect(t.includes('vault-S3CR3T-docker')).toBe(false);
    expect(lines.join('\n')).not.toContain('vault-S3CR3T-docker');
  }, 360_000);

  it('AFS-333: a debug run pauses on the worker, answers inspect and goes on when told', async () => {
    const FACTS = '01M6GPM99KC9TX091MCH61REQV';
    const c = await new LaunchConfigs(database.db, git).get(config);
    const prepared = await prepareLaunch({ db: database.db, git, sync }, c as never, {});
    if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
    const run = await queue.enqueue(
      {
        ...prepared.launch,
        step: {
          every: false,
          points: [FACTS],
          timeoutS: 600,
          debug: true,
          failures: { failed: true },
        },
      },
      withoutSecrets(prepared.launch, prepared.form.fields).inputs,
      { id: 'u1', login: 'dana' },
      'Hello',
    );
    await database.db
      .updateTable('run')
      .set({
        worker_targets_json: JSON.stringify([{ worker: workerId, name: 'dc-east-1' }]),
        target_reached: 0,
      })
      .where('id', '=', run.id)
      .execute();
    const wait = Number(process.env.AFS_TEST_WAIT_MS ?? 300_000);
    const until = async (check: () => Promise<boolean>) => {
      const end = Date.now() + wait;
      while (Date.now() < end && !(await check())) await new Promise((r) => setTimeout(r, 500));
    };
    await until(async () => !!(await queue.get(run.id))?.pausedBefore);
    const paused = await queue.get(run.id);
    expect(paused?.pausedBefore, `${paused?.state} ${paused?.error}`).toBe('Read a few facts');
    expect(paused?.ranOn?.name).toBe('dc-east-1');
    // Asked as the run's page would (through the database), answered by the engine on the worker.
    const scopes = await jobs.remote.inspect(run.id, { op: 'scopes', host: 'localhost' });
    expect(scopes?.error, JSON.stringify(scopes)).toBeUndefined();
    expect(scopes?.scopes?.map((x) => x.id)).toContain('host');
    const evaluated = await jobs.remote.inspect(run.id, {
      op: 'eval',
      host: 'localhost',
      expr: 'inventory_hostname',
    });
    expect(JSON.stringify(evaluated)).toContain('localhost');
    expect(await jobs.remote.drive(run.id, { command: 'continue' }, 'dana')).toMatchObject({
      paused: true,
    });
    await until(
      async () => !['queued', 'running'].includes((await queue.get(run.id))?.state ?? ''),
    );
    const after = await queue.get(run.id);
    expect(after?.state, `${after?.state} ${after?.error}`).toBe('succeeded');
    const output = readFileSync(join(root, 'server', 'output', `${run.id}.log`), 'utf8');
    expect(output).toContain('Continue by dana');
    expect(output).not.toContain('vault-S3CR3T-docker');
  }, 360_000);
});
