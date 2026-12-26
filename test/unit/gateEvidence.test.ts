// AFS-431: the evidence an approval is decided on is kept when its gate opens, also for a run on a
// remote worker: from the view the worker sends, masked by the server, and compared by the server.
// What the worker says of itself is never taken. Fictional data only.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunView } from '@ansible-flow/core/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { evidenceOf, gatesOf } from '../../src/server/approvals/gates';
import { type Compared, comparedLines } from '../../src/server/approvals/types';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { answerText } from '../../src/server/inventories/answer';
import { WorkspaceInventories } from '../../src/server/inventories/store';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { prepareLaunch, withoutSecrets } from '../../src/server/launch/prepare';
import { createLogger } from '../../src/server/log';
import { serverMeta } from '../../src/server/meta';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace, type Project } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunHub } from '../../src/server/runs/hub';
import { RunQueue } from '../../src/server/runs/queue';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { WorkerJobs } from '../../src/server/workers/jobs';
import { WorkerRegistry } from '../../src/server/workers/registry';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { type TestRepo, testRepo } from './helpers/repo';

const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const HELLO = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');
const root = mkdtempSync(join(tmpdir(), 'afs-evidence-'));
const quiet = createLogger({ level: 'error', format: 'json', write: () => undefined });

let database: Database;
let git: Git;
let sync: ProjectSync;
let queue: RunQueue;
let registry: WorkerRegistry;
let jobs: WorkerJobs;
let source: TestRepo;
let project: Project;
let config: string;

beforeAll(async () => {
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const db = database.db;
  await emptyWorkspaces(db);
  await emptyPeople(db);
  git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  sync = new ProjectSync(db, git, quiet);
  queue = new RunQueue(
    db,
    'sqlite',
    key,
    { maxRuns: 8, perProject: 8 },
    {
      version: serverMeta().version,
    },
  );
  registry = new WorkerRegistry(db, { version: serverMeta().version, builtInSlots: 0 });
  await registry.ensureBuiltIn();
  source = testRepo({ 'flows/hello.flow.yaml': HELLO, 'README.md': 'x\n' });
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
      inputs: { devices: ['fw-01', 'sw-edge-07'] },
    })
  ).id;
  jobs = new WorkerJobs({
    db,
    queue,
    git,
    key,
    log: quiet,
    dataDir: join(root, 'server'),
    hub: new RunHub(),
    outputFile: (id) => join(root, 'server', 'output', `${id}.log`),
    defaultImage: async () => 'afd-ee:2.19',
    timeoutMinutes: () => 30,
    recordInputs: () => true,
  });
  mkdirSync(join(root, 'server', 'output'), { recursive: true });
});
afterAll(async () => {
  await sync?.stop();
  await database?.close();
  source?.remove();
  rmSync(root, { recursive: true, force: true });
});

/** A run of the configuration for this worker only, launched by nobody in particular. */
async function launch(worker: { id: string; name: string }) {
  const c = (await new LaunchConfigs(database.db, git).get(config)) as NonNullable<
    Awaited<ReturnType<LaunchConfigs['get']>>
  >;
  const prepared = await prepareLaunch({ db: database.db, git, sync }, c, {});
  if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
  const run = await queue.enqueue(
    prepared.launch,
    withoutSecrets(prepared.launch, prepared.form.fields).inputs,
    { id: 'u-dana', login: 'dana' },
    'Hello',
  );
  await database.db
    .updateTable('run')
    .set({
      worker_targets_json: JSON.stringify([{ worker: worker.id, name: worker.name }]),
      target_reached: 0,
    })
    .where('id', '=', run.id)
    .execute();
  return run;
}

/** A registered worker, as if it had just sent its heartbeat. */
async function online(name: string) {
  const made = await registry.register({ name, tags: ['site-a'], slots: 2 });
  await database.db
    .updateTable('worker')
    .set({
      state: 'active',
      last_seen_at: new Date().toISOString(),
      version: serverMeta().version,
    })
    .where('id', '=', made.worker.id)
    .execute();
  return { id: made.worker.id, name };
}

const view = (hosts: string[]) => ({ summary: { hosts } }) as unknown as RunView;

describe('AFS-431: evidence of a gate opened by a remote worker', () => {
  it("is kept from the view the worker sends, compared by the server; the worker's own is ignored", async () => {
    const worker = await online('site-a-01');
    // An earlier check run on fw-01 and sw-edge-07.
    const check = await launch(worker);
    await database.db
      .updateTable('run')
      .set({
        mode: 'check',
        state: 'succeeded',
        ended_at: new Date().toISOString(),
        view_json: JSON.stringify(view(['fw-01', 'sw-edge-07'])),
      })
      .where('id', '=', check.id)
      .execute();
    await new Promise((r) => setTimeout(r, 5));

    const run = await launch(worker);
    const job = await jobs.claim(worker as never);
    expect(job?.run.id).toBe(run.id);
    await jobs.wait(worker as never, run.id, job?.token as string, {
      gate: {
        node: { id: 'n-approve', key: 'approve', title: 'Approve the change' },
        segment: 's1',
        carried: {},
        // A verdict of the worker's own: never taken.
        evidence: { state: 'recorded', checkRun: { id: 'forged' } },
      } as never,
      view: view(['fw-01', 'sw-edge-08']),
    });
    const [gate] = await gatesOf(database.db, run.id);
    expect(gate?.evidence).toMatchObject({
      state: 'recorded',
      checkRun: {
        id: check.id,
        compared: { devices: { is: 'differs', how: '+sw-edge-08 \u2212sw-edge-07' } },
      },
    });
    expect(JSON.stringify(gate?.evidence)).not.toContain('forged');
  });

  it('AFS-498: a name that points at another address since the check is said, and so is what else changed', async () => {
    const worker = await online('site-a-03');
    const db = database.db;
    const inventories = new WorkspaceInventories(db);
    const made = await inventories.create(
      project.workspace,
      { name: 'Branch lab', kind: 'dynamic' },
      'dana',
    );
    // Three reads of the same version: another address, another variable, and the same again.
    const answer = (address: string, site: string) =>
      answerText(
        JSON.stringify({
          _meta: { hostvars: { 'fw-01': { ansible_host: address }, 'sw-edge-07': {} } },
          all: { children: ['edge'] },
          edge: { hosts: ['fw-01', 'sw-edge-07'], vars: { site } },
        }),
      );
    const reads = [
      answer('192.0.2.10', 'north'),
      answer('192.0.2.99', 'north'),
      answer('192.0.2.10', 'south'),
      answer('192.0.2.10', 'north'),
    ];
    const at = new Date().toISOString();
    for (const [i, read] of reads.entries())
      await db
        .insertInto('workspace_inventory_read')
        .values({
          inventory_id: made.id,
          number: i + 1,
          ...read,
          version: 1,
          first_at: at,
          last_at: at,
        })
        .execute();
    const ran = (id: string, read: number) =>
      db
        .updateTable('run')
        .set({
          inventory_id: made.id,
          inventory_name: 'Branch lab',
          inventory_version: 1,
          inventory_read: read,
          view_json: JSON.stringify(view(['fw-01', 'sw-edge-07'])),
        })
        .where('id', '=', id)
        .execute();
    const check = await launch(worker);
    await ran(check.id, 1);
    await db
      .updateTable('run')
      .set({ mode: 'check', state: 'succeeded', ended_at: new Date().toISOString() })
      .where('id', '=', check.id)
      .execute();
    await new Promise((r) => setTimeout(r, 5));
    const run = await launch(worker);
    const compared = async (read: number) => {
      await ran(run.id, read);
      const e = await evidenceOf(db, {
        id: run.id,
        config,
        commit: run.commit,
        createdAt: run.createdAt,
      });
      return comparedLines(e?.checkRun?.compared as Compared)
        .filter((l) => l.key === 'devices' || l.key === 'inventory')
        .map((l) => l.text);
    };
    const same = 'same version: Branch lab, version 1; read 1 then, read';
    expect(await compared(2)).toEqual([
      'Devices: differ: another address for fw-01',
      `Inventory: ${same} 2 now`,
    ]);
    expect(await compared(3)).toEqual([
      'Devices: same (2 devices)',
      `Inventory: differs: ${same} 3 now; other variables for fw-01, sw-edge-07`,
    ]);
    expect(await compared(4)).toEqual(['Devices: same (2 devices)', `Inventory: ${same} 4 now`]);
    // A read no longer kept: not said to be the same.
    expect((await compared(9))[0]).toBe(
      'Devices: not verified: the same names, but their addresses could not be compared',
    );
    await db.deleteFrom('run').where('id', '=', run.id).execute();
  });

  it('a report of hosts the run was not given is not verified, not taken as its devices', async () => {
    const worker = await online('site-a-02');
    const run = await launch(worker);
    // The run was given these hosts (a run again on some hosts).
    await database.db
      .updateTable('run')
      .set({ limit_hosts_json: JSON.stringify(['fw-01', 'sw-edge-07']) })
      .where('id', '=', run.id)
      .execute();
    const job = await jobs.claim(worker as never);
    expect(job?.run.id).toBe(run.id);
    await jobs.wait(worker as never, run.id, job?.token as string, {
      gate: {
        node: { id: 'n-approve', key: 'approve', title: 'Approve the change' },
        segment: 's1',
        carried: {},
      },
      view: view(['fw-01', 'sw-edge-07', 'core-01']),
    });
    const [gate] = await gatesOf(database.db, run.id);
    expect(gate?.evidence?.checkRun?.compared?.devices).toEqual({
      is: 'not verified',
      how: 'the run reported hosts it was not given: core-01',
    });
  });
});
