// AFS-335 (ADR-0041, test plan "Docker"): remote workers as containers of the server's own image
// (`afs worker`), on a Docker network of their own, against a server in this process over HTTPS
// with a pinned self-signed certificate. Their runs go in sibling containers through the engine's
// socket, with real Ansible. Covered here, besides what workerDocker.test.ts runs in-process:
//   - a network cut mid-run (`docker network disconnect`): out of contact, lost at the contact
//     limit, Run again on another worker, then the late report after reconnect (run.late-report,
//     the host changed by both runs said on both);
//   - a cut that ends before the limit: back in contact, the run's own end comes in;
//   - a scenario check's job taken by a remote worker, each scenario's result as it ends;
//   - a worker restarted while a debug run is paused there: the run is stopped (AFS-338) and the
//     run's container is removed by the new process.
// The server is in this process so the contact limit (the run timeout plus 15 minutes) is reached
// by calling the queue's expiry with a later clock, not by waiting.
//
// Needs Docker, an image with ansible-core and the server's image built from this checkout:
//   docker build -t ansible-flow-server:dev .
//   AFS_TEST_STEP_IMAGE=afd-ee:2.19 AFS_TEST_WORKER_IMAGE=ansible-flow-server:dev \
//     npx vitest run test/unit/workerContainersDocker.test.ts
// Skipped otherwise. Fictional data only.
import { spawnSync } from 'node:child_process';
import { randomBytes, X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
import { RunHub } from '../../src/server/runs/hub';
import { type Run, RunQueue } from '../../src/server/runs/queue';
import { ScenarioChecks } from '../../src/server/scenarios/checks';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { selfSignedCertificate } from '../../src/server/tls/certificates';
import { WorkerJobs } from '../../src/server/workers/jobs';
import { WorkerRegistry } from '../../src/server/workers/registry';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { type TestRepo, testRepo } from './helpers/repo';

const image = process.env.AFS_TEST_STEP_IMAGE;
const workerImage = process.env.AFS_TEST_WORKER_IMAGE;
const VERSION = serverMeta().version;
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const HELLO = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');
const FACTS = '01M6GPM99KC9TX091MCH61REQV';
const WAIT_MS = Number(process.env.AFS_TEST_WAIT_MS ?? 300_000);

/** Pings, then a command that takes a while and always changes the host (in a real run). */
const SLOW = `schema_version: 2
flow:
  id: 01M6Q0S7W0000000000000000A
  key: slow-change
  name: Slow change
  version: 1
  goal: A change that takes a while, for network cuts in the middle of it.
  inputs:
    devices:
      type: host_list
      required: true
      targets: true
nodes:
- id: 01M6Q0S7W0000000000000000B
  key: start
  type: start
  title: Start
- id: 01M6Q0S7W0000000000000000C
  key: done
  type: end
  title: Done
  outcome: success
- id: 01M6Q0S7W0000000000000000D
  key: ping
  type: task
  title: Check the host answers
  status: implemented
  impl:
    kind: module
    ref: ansible.builtin.ping
- id: 01M6Q0S7W0000000000000000E
  key: change
  type: task
  title: Apply the change
  status: implemented
  intent: Takes about half a minute and reports the host changed.
  impl:
    kind: module
    ref: ansible.builtin.command
    params:
      cmd: sleep 30
- id: 01M6Q0S7W0000000000000000F
  key: stopped
  type: end
  title: Stopped
  outcome: failed
edges:
- id: 01M6Q0S7W0000000000000000G
  from: { node: 01M6Q0S7W0000000000000000B, port: ok_hosts }
  to: { node: 01M6Q0S7W0000000000000000D, port: in }
- id: 01M6Q0S7W0000000000000000H
  from: { node: 01M6Q0S7W0000000000000000D, port: ok_hosts }
  to: { node: 01M6Q0S7W0000000000000000E, port: in }
- id: 01M6Q0S7W0000000000000000J
  from: { node: 01M6Q0S7W0000000000000000E, port: ok_hosts }
  to: { node: 01M6Q0S7W0000000000000000C, port: in }
- id: 01M6Q0S7W0000000000000000K
  from: { node: 01M6Q0S7W0000000000000000D, port: failed_hosts }
  to: { node: 01M6Q0S7W0000000000000000F, port: in }
- id: 01M6Q0S7W0000000000000000M
  from: { node: 01M6Q0S7W0000000000000000E, port: failed_hosts }
  to: { node: 01M6Q0S7W0000000000000000F, port: in }
`;

const SCENARIOS = `flow: hello
scenarios:
  - name: Every host says hello
    inputs:
      devices: [fw-01, sw-edge-01]
    expect:
      fw-01: done
      sw-edge-01: done
  - name: A host that does not answer stops there
    inputs:
      devices: [fw-01, sw-edge-01]
    force:
      ping:
        failed: [sw-edge-01]
    expect:
      fw-01: done
      sw-edge-01: stopped
`;

/** The engine's CLI; throws with what it said when it fails. */
function docker(...args: string[]): string {
  const r = spawnSync('docker', args, { encoding: 'utf8', timeout: 120_000, windowsHide: true });
  if (r.status !== 0)
    throw new Error(`docker ${args.slice(0, 3).join(' ')} failed: ${r.stderr || r.error}`);
  return r.stdout.trim();
}
/** For cleaning up: whatever it says. */
const dockerQuiet = (...args: string[]) =>
  spawnSync('docker', args, { encoding: 'utf8', timeout: 120_000, windowsHide: true });

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => Promise<boolean> | boolean, ms = WAIT_MS): Promise<boolean> {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    if (await check()) return true;
    await pause(1_000);
  }
  return false;
}

describe.skipIf(!image || !workerImage)(
  'workers as containers on a Docker network (AFS-335)',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'afs-worker-net-'));
    // One name per test run: containers, volumes and the network are its own.
    const tag = `afs335-${randomBytes(3).toString('hex')}`;
    const net = `${tag}-net`;
    const containers = new Set<string>();
    let database: Database;
    let git: Git;
    let sync: ProjectSync;
    let queue: RunQueue;
    let registry: WorkerRegistry;
    let scenarios: ScenarioChecks;
    let source: TestRepo;
    let project: Project;
    let app: FastifyInstance;
    let serverUrl = '';
    let fingerprint = '';
    let token = '';
    const configs: Record<string, string> = {};
    const workers: Record<string, { id: string; name: string; container: string }> = {};
    const lines: string[] = [];

    /** Starts `afs worker` in a container on the test's network, registered as `name`. */
    async function startWorker(name: string, tags: string[]) {
      const made = await registry.register({ name, tags, slots: 1 });
      const container = `${tag}-${name}`;
      docker(
        'run',
        '-d',
        '--name',
        container,
        '--network',
        net,
        // Docker Desktop names the host so by itself; a Linux engine needs it said.
        '--add-host',
        'host.docker.internal:host-gateway',
        '-v',
        '/var/run/docker.sock:/var/run/docker.sock',
        '-v',
        `${container}-data:/data`,
        '-e',
        `AFS_SERVER_URL=${serverUrl}`,
        '-e',
        `AFS_REGISTRATION_TOKEN=${made.registration.token}`,
        '-e',
        `AFS_SERVER_FINGERPRINT=${fingerprint}`,
        '-e',
        'AFS_CONTAINER_ENGINE=docker',
        workerImage as string,
        'worker',
      );
      containers.add(container);
      workers[name] = { id: made.worker.id, name, container };
      const online = await until(async () => {
        const w = await database.db
          .selectFrom('worker')
          .select(['last_seen_at'])
          .where('id', '=', made.worker.id)
          .executeTakeFirst();
        return !!w?.last_seen_at;
      }, 90_000);
      expect(online, logsOf(container)).toBe(true);
      return workers[name];
    }

    const logsOf = (container: string) => {
      const r = dockerQuiet('logs', '--tail', '40', container);
      return `${r.stdout}${r.stderr}`;
    };
    const serverLog = () =>
      lines
        .filter((l) => !/incoming request|request completed/.test(l))
        .slice(-30)
        .join('\n');

    /** A run of a configuration, for these workers only. */
    async function launch(config: string, on: { id: string; name: string }[], step?: object) {
      const c = await new LaunchConfigs(database.db, git).get(configs[config] as string);
      const prepared = await prepareLaunch({ db: database.db, git, sync }, c as never, {
        mode: 'real',
      });
      if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
      const run = await queue.enqueue(
        step ? { ...prepared.launch, step: step as never } : prepared.launch,
        withoutSecrets(prepared.launch, prepared.form.fields).inputs,
        { id: 'u1', login: 'dana' },
        config,
      );
      await targets(run.id, on);
      return run;
    }
    const targets = (id: string, on: { id: string; name: string }[]) =>
      database.db
        .updateTable('run')
        .set({
          worker_targets_json: JSON.stringify(on.map((w) => ({ worker: w.id, name: w.name }))),
          target_reached: 0,
        })
        .where('id', '=', id)
        .execute();

    const api = async (method: string, url: string, body?: unknown) => {
      const r = await app.inject({
        method: method as 'GET',
        url,
        headers: { authorization: `Bearer ${token}` },
        ...(body === undefined ? {} : { payload: body as object }),
      });
      return { status: r.statusCode, json: r.json() as Run & Record<string, unknown> };
    };
    const runOf = async (id: string) => (await api('GET', `/api/v2/runs/${id}`)).json;
    const outputOf = (id: string) => {
      const file = join(root, 'server', 'output', `${id}.log`);
      return existsSync(file) ? readFileSync(file, 'utf8') : '';
    };
    const ended = async (id: string) =>
      !['queued', 'running'].includes((await queue.get(id))?.state ?? '');
    const why = async (id: string, container?: string) => {
      const r = await queue.get(id);
      return `${r?.state} ${r?.error ?? ''}\n${outputOf(id).slice(-2000)}\n${serverLog()}\n${container ? logsOf(container) : ''}`;
    };

    beforeAll(async () => {
      database = openDatabase({ kind: 'sqlite', file: ':memory:' });
      await migrate(database.db as never);
      const db = database.db;
      await emptyWorkspaces(db);
      await emptyPeople(db);
      const log = createLogger({ level: 'info', format: 'json', write: (l) => lines.push(l) });
      git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
      sync = new ProjectSync(db, git, log);
      // Only the remote workers take runs: no built-in worker, no last resort.
      queue = new RunQueue(
        db,
        'sqlite',
        key,
        { maxRuns: 4, perProject: 4 },
        { version: VERSION, builtInWorker: false, lastResort: 'none', scenarioTags: ['site-b'] },
      );
      registry = new WorkerRegistry(db, { version: VERSION, builtInSlots: 0 });
      await registry.ensureBuiltIn();
      source = testRepo({
        'flows/hello.flow.yaml': HELLO,
        'flows/hello.scenarios.yaml': SCENARIOS,
        'flows/slow-change.flow.yaml': SLOW,
        'inventory/hosts.yaml': 'all:\n  hosts:\n    localhost:\n      ansible_connection: local\n',
      });
      const workspace = (await createWorkspace(db, { key: 'net', name: 'Network' })).id;
      project = (await sync.sync(
        (
          await createProject(
            db,
            workspace,
            { key: 'edge', name: 'Edge', gitUrl: source.dir, pollSeconds: 0 },
            true,
          )
        ).id,
      )) as Project;
      const launchConfigs = new LaunchConfigs(db, git);
      for (const [name, flowFile] of [
        ['Hello', 'flows/hello.flow.yaml'],
        ['Slow change', 'flows/slow-change.flow.yaml'],
      ] as const)
        configs[name] = (
          await launchConfigs.create(project.id, {
            name,
            flowFile,
            inventory: 'inventory/hosts.yaml',
            inputs: { devices: ['localhost'] },
          })
        ).id;
      const dana = await createUser(db, {
        login: 'dana',
        name: 'Dana Whitfield',
        password: 'x'.repeat(12),
        admin: true,
      });
      token = (await createToken(db, dana.id, { name: 't' })).token;
      scenarios = new ScenarioChecks({
        db,
        git,
        queue,
        log,
        defaultImage: async () => image as string,
        onPush: () => false,
      });
      queue.onEnded = (id) => void scenarios.jobEnded(id).catch(() => false);
      mkdirSync(join(root, 'server', 'output'), { recursive: true });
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
        defaultImage: async () => image as string,
        timeoutMinutes: () => 30,
        recordInputs: () => true,
        scenarioResult: (run, result) => scenarios.result(run, result),
      });
      const pair = await selfSignedCertificate(['host.docker.internal']);
      fingerprint = new X509Certificate(pair.certificate).fingerprint256;
      registry.options.jobBeats = (w, js) => jobs.beats(w, js);
      registry.options.fingerprints = () => [fingerprint];
      app = buildApp({
        log,
        database,
        instance: 'test',
        masterKey: key,
        workers: registry,
        workerJobs: jobs,
        runs: queue,
        hub,
        projects: { git, sync, allowLocal: true },
        https: { cert: pair.certificate, key: pair.key },
      });
      // Docker Desktop reaches the host's loopback as host.docker.internal; a Linux engine reaches
      // its bridge's gateway, so there the server answers on every interface.
      await app.listen({ host: process.platform === 'linux' ? '0.0.0.0' : '127.0.0.1', port: 0 });
      serverUrl = `https://host.docker.internal:${(app.server.address() as AddressInfo).port}`;
      docker('network', 'create', net);
    }, 120_000);

    afterAll(async () => {
      for (const c of containers) {
        dockerQuiet('rm', '-f', c);
        dockerQuiet('volume', 'rm', '-f', `${c}-data`);
      }
      // Run containers the workers left, if a test failed half-way.
      for (const w of Object.values(workers)) {
        const left = dockerQuiet('ps', '-aq', '--filter', `label=afs.worker=worker:${w.id}`);
        const ids = left.stdout.split(/\s+/).filter(Boolean);
        if (ids.length) dockerQuiet('rm', '-f', ...ids);
      }
      dockerQuiet('network', 'rm', net);
      await app?.close();
      await sync?.stop();
      await database?.close();
      source?.remove();
      rmSync(root, { recursive: true, force: true });
    }, 120_000);

    it('registers two workers and runs a flow on one, its container labelled with the worker', async () => {
      const east = await startWorker('dc-east-1', ['site-a']);
      await startWorker('dc-west-1', ['site-a']);
      const run = await launch('Slow change', [east]);
      // While it runs, its Ansible container carries the worker's id: what a restart of this
      // worker sweeps by.
      const labelled = await until(
        () =>
          docker('ps', '--filter', `label=afs.run=${run.id}`, '--format', '{{.Labels}}')
            .split(',')
            .includes(`afs.worker=worker:${east.id}`) || false,
        120_000,
      );
      expect(labelled, await why(run.id, east.container)).toBe(true);
      await until(() => ended(run.id));
      const after = await queue.get(run.id);
      expect(after?.state, await why(run.id, east.container)).toBe('succeeded');
      expect(after?.ranOn?.name).toBe('dc-east-1');
      expect(outputOf(run.id)).toMatch(/Apply the change/);
    }, 400_000);

    it('a cut past the lease: out of contact, lost at the limit, run again elsewhere, then the late report with the host changed twice', async () => {
      const east = workers['dc-east-1'] as (typeof workers)[string];
      const west = workers['dc-west-1'] as (typeof workers)[string];
      const run = await launch('Slow change', [east]);
      // In the long step on the worker: cut its network.
      expect(
        await until(() => outputOf(run.id).includes('Apply the change')),
        await why(run.id, east.container),
      ).toBe(true);
      const cutAt = Date.now();
      docker('network', 'disconnect', net, east.container);

      // Its lease runs out (60 s after its last heartbeat): out of contact, still running.
      expect(
        await until(async () => {
          await queue.expire();
          return !!(await runOf(run.id)).contact;
        }, 180_000),
        await why(run.id),
      ).toBe(true);
      const out = await runOf(run.id);
      expect(out.state).toBe('running');
      expect(out.contact).toMatchObject({ worker: 'dc-east-1' });
      // Out of contact the worker has finished the run by now (30 s of sleep, the lease 60 s), and
      // keeps its report.

      // Past its contact limit: lost.
      await queue.expire(new Date(Date.parse(out.contact?.limit as string) + 1_000));
      const lost = await runOf(run.id);
      expect(lost.state).toBe('lost');
      expect(lost.lost).toMatchObject({ reason: 'limit', worker: 'dc-east-1' });

      // Run again on the other worker, before the lost run's report comes.
      const check = await api('POST', `/api/v2/runs/${run.id}/relaunch/check`, {
        avoidWorker: true,
      });
      const made = await api('POST', `/api/v2/runs/${run.id}/relaunch`, {
        avoidWorker: true,
        expect: check.json.expect,
      });
      expect(made.status, JSON.stringify(made.json)).toBe(201);
      const again = made.json;
      await targets(again.id, [west]);
      await until(() => ended(again.id));
      expect((await queue.get(again.id))?.state, await why(again.id, west.container)).toBe(
        'succeeded',
      );
      expect((await queue.get(again.id))?.ranOn?.name).toBe('dc-west-1');

      // The network is back: the report comes late, beside the lost run, which stays lost.
      docker('network', 'connect', net, east.container);
      expect(
        await until(async () => !!(await runOf(run.id)).lateReport?.endedAt),
        `${await why(run.id)}\n${logsOf(east.container)}`,
      ).toBe(true);
      const reported = await runOf(run.id);
      expect(reported.state).toBe('lost');
      expect(reported.lateReport).toMatchObject({
        worker: 'dc-east-1',
        afterRunAgain: { id: again.id, number: again.number },
      });
      expect(outputOf(run.id)).toContain(`after #${again.number} was started`);
      expect(
        (await listAudit(database.db, { action: 'run.late-report' })).entries.map(
          (e) => e.object.id,
        ),
      ).toContain(run.id);
      // Both runs changed localhost: said on both, and audited.
      expect(await until(async () => !!(await runOf(run.id)).changedTwice?.length, 30_000)).toBe(
        true,
      );
      expect((await runOf(run.id)).changedTwice?.[0]).toMatchObject({
        run: { id: again.id },
        hosts: [{ host: 'localhost' }],
        late: 'here',
      });
      expect((await runOf(again.id)).changedTwice?.[0]).toMatchObject({
        run: { id: run.id },
        hosts: [{ host: 'localhost' }],
        late: 'there',
      });
      expect(
        (await listAudit(database.db, { action: 'run.changed-twice' })).entries[0],
      ).toMatchObject({ object: { id: run.id }, detail: { hosts: ['localhost'] } });
      console.info(`cut and late report: ${Math.round((Date.now() - cutAt) / 1000)} s`);
    }, 600_000);

    it('a cut that ends before the limit: back in contact, and the run ends as it did', async () => {
      const east = workers['dc-east-1'] as (typeof workers)[string];
      const run = await launch('Slow change', [east]);
      expect(
        await until(() => outputOf(run.id).includes('Apply the change')),
        await why(run.id, east.container),
      ).toBe(true);
      docker('network', 'disconnect', net, east.container);
      expect(
        await until(async () => {
          await queue.expire();
          return !!(await runOf(run.id)).contact;
        }, 180_000),
        await why(run.id),
      ).toBe(true);
      docker('network', 'connect', net, east.container);
      await until(() => ended(run.id));
      const after = await runOf(run.id);
      expect(after.state, await why(run.id, east.container)).toBe('succeeded');
      expect(after.contact).toBeUndefined();
      expect(after.lateReport).toBeUndefined();
      expect(outputOf(run.id)).toMatch(
        /-- Reported at \d\d:\d\d UTC by dc-east-1 \(\d+ minutes? late\) --/,
      );
      expect(
        (await listAudit(database.db, { action: 'run.contact-back' })).entries.map(
          (e) => e.object.id,
        ),
      ).toContain(run.id);
    }, 600_000);

    it('a scenario check is run by a remote worker, its results coming in as each scenario ends', async () => {
      const north = await startWorker('dc-north-1', ['site-b']);
      const made = await scenarios.check({
        project: project.id,
        flow: 'flows/hello.flow.yaml',
        commit: project.commit as string,
        reason: 'demand',
      });
      const job = made.job as string;
      // Seen while the job still runs: some scenarios settled in Ansible, not all.
      let partWay = false;
      await until(async () => {
        const check = await scenarios.get(made.check.id);
        const settled = check?.scenarios.filter((s) => s.engine === 'ansible').length ?? 0;
        if ((await queue.get(job))?.state === 'running' && settled > 0 && settled < 2)
          partWay = true;
        return ended(job);
      });
      expect((await queue.get(job))?.state, await why(job, north.container)).toBe('succeeded');
      expect((await queue.get(job))?.ranOn?.name).toBe('dc-north-1');
      expect(partWay).toBe(true);
      await until(async () => (await scenarios.get(made.check.id))?.state !== 'running', 30_000);
      const check = await scenarios.get(made.check.id);
      expect(check).toMatchObject({ verdict: 'passed', passed: 2, total: 2 });
      expect(check?.scenarios.map((s) => [s.name, s.state, s.engine])).toEqual([
        ['Every host says hello', 'passed', 'ansible'],
        ['A host that does not answer stops there', 'passed', 'ansible'],
      ]);
    }, 600_000);

    it('a worker restarted while a debug run is paused there: the run is stopped and its container removed (AFS-338)', async () => {
      const east = workers['dc-east-1'] as (typeof workers)[string];
      const run = await launch('Hello', [east], {
        every: false,
        points: [FACTS],
        timeoutS: 600,
        debug: true,
        failures: { failed: true },
      });
      expect(
        await until(async () => !!(await queue.get(run.id))?.pausedBefore),
        await why(run.id, east.container),
      ).toBe(true);
      expect(docker('ps', '-q', '--filter', `label=afs.run=${run.id}`)).not.toBe('');
      // Killed and started again, as a crash or a host reboot would.
      docker('restart', '-t', '0', east.container);
      expect(await until(() => ended(run.id), 120_000), await why(run.id, east.container)).toBe(
        true,
      );
      const after = await queue.get(run.id);
      expect(after?.state).toBe('cancelled');
      expect(after?.error).toMatch(/the worker dc-east-1 restarted while the run was paused/);
      // The new process removes the paused run's container the old one left.
      expect(
        await until(
          () => docker('ps', '-aq', '--filter', `label=afs.run=${run.id}`) === '',
          60_000,
        ),
        logsOf(east.container),
      ).toBe(true);
    }, 400_000);
  },
);
