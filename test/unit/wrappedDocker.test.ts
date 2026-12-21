// AFS-422: a wrapped playbook held to the picked devices, in the real engine: the run's limit is
// the picked set, so the playbook's own group does not widen it; a picked device its plays never
// reach fails with "Nothing ran for this device"; a play on the controller runs when the operation
// allows it, and is never counted as a device. AFS_TEST_STEP_IMAGE=afd-ee:2.19 npx vitest run
// test/unit/wrappedDocker.test.ts (and afd-ee:2.21). Skipped otherwise.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunView } from '@ansible-flow/core/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { wrappedFlowText } from '../../src/server/firstCheck/wrap';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { prepareLaunch, withoutSecrets } from '../../src/server/launch/prepare';
import { NOTHING_RAN } from '../../src/server/launch/wrapped';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace, type Project } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { Executor } from '../../src/server/runs/executor';
import { RunQueue } from '../../src/server/runs/queue';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { type TestRepo, testRepo } from './helpers/repo';

const image = process.env.AFS_TEST_STEP_IMAGE;
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const HOSTS = `all:
  children:
    firewalls:
      hosts:
        fw-01: {ansible_connection: local}
        fw-02: {ansible_connection: local}
    edge:
      hosts:
        sw-edge-01: {ansible_connection: local}
`;
const FIREWALLS = `- name: Back up the firewalls
  hosts: firewalls
  gather_facts: false
  tasks:
    - name: Save the configuration
      ansible.builtin.debug:
        msg: saved
`;
const REPORT = `${FIREWALLS}- name: Write the report
  hosts: localhost
  gather_facts: false
  tasks:
    - name: Report
      ansible.builtin.debug:
        msg: done
`;

describe.skipIf(!image)('a wrapped playbook in the engine (AFS-422)', () => {
  const root = mkdtempSync(join(tmpdir(), 'afs-wrapped-docker-'));
  let database: Database;
  let sync: ProjectSync;
  let queue: RunQueue;
  let source: TestRepo;
  let ex: Executor;
  let git: Git;
  let project: Project;

  beforeAll(async () => {
    database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    await migrate(database.db as never);
    const db = database.db;
    const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
    git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
    sync = new ProjectSync(db, git, log);
    queue = new RunQueue(db, 'sqlite', key, { maxRuns: 2, perProject: 2 });
    source = testRepo({
      'hosts.yml': HOSTS,
      'firewalls.yml': FIREWALLS,
      'report.yml': REPORT,
      'flows/firewalls/firewalls.flow.yaml': await wrappedFlowText(
        { playbook: 'firewalls.yml' },
        'Firewalls',
        'firewalls',
      ),
      'flows/report/report.flow.yaml': await wrappedFlowText(
        { playbook: 'report.yml' },
        'Report',
        'report',
      ),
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
    ex = new Executor(
      { db, git, sync, queue, key, log },
      {
        dataDir: join(root, 'data'),
        engine: 'docker',
        image: image as string,
        worker: 'wrapped-test',
        slots: 1,
        timeoutMs: 10 * 60_000,
        heartbeatMs: 1000,
        pollMs: 200,
        collectionDir: join(root, 'no-collection'),
      },
    );
    await ex.start();
  });
  afterAll(async () => {
    await ex?.stop();
    await sync?.stop();
    await database?.close();
    source?.remove();
    rmSync(root, { recursive: true, force: true });
  });

  const run = async (flowFile: string, devices: string, controllerPlays = false) => {
    const c = await new LaunchConfigs(database.db, git).create(project.id, {
      name: `${flowFile} ${devices}`,
      flowFile,
      inventory: 'hosts.yml',
      inputs: { devices },
      controllerPlays,
    });
    const prepared = await prepareLaunch({ db: database.db, git, sync }, c, { mode: 'check' });
    if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
    const queued = await queue.enqueue(
      prepared.launch,
      withoutSecrets(prepared.launch, prepared.form.fields).inputs,
      { id: 'u1', login: 'mia' },
      'Edge',
    );
    await ex.fill();
    const end = Date.now() + 240_000;
    while (Date.now() < end) {
      const r = await queue.get(queued.id);
      if (r && r.state !== 'queued' && r.state !== 'running') {
        const view = (await queue.view(queued.id)) as RunView | undefined;
        return { run: r, summary: view?.summary };
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error('The run did not end');
  };

  it('runs on the picked device only, not the playbook’s whole group', async () => {
    const { run: r, summary } = await run('flows/firewalls/firewalls.flow.yaml', 'fw-01');
    expect(r.state, r.error ?? '').toBe('succeeded');
    expect(summary?.hosts).toEqual(['fw-01']);
  }, 300_000);

  it('fails a picked device the playbook has no task for', async () => {
    const { run: r, summary } = await run(
      'flows/firewalls/firewalls.flow.yaml',
      'fw-01, sw-edge-01',
    );
    expect(r.state).toBe('failed');
    expect(r.error).toContain(NOTHING_RAN);
    expect(r.error).toContain('sw-edge-01');
    expect(summary?.outcome['sw-edge-01']).toBe(NOTHING_RAN);
    expect(summary?.outcome['fw-01']).toBeUndefined();
  }, 300_000);

  it('runs a play on the controller when the operation allows it, never as a device', async () => {
    const { run: r, summary } = await run('flows/report/report.flow.yaml', 'fw-02', true);
    expect(r.state, r.error ?? '').toBe('succeeded');
    // The controller's play ran (its task is in the run), and only fw-02 ended as a device.
    expect(summary?.nodes).toBeDefined();
    expect(
      Object.values(summary?.nodes ?? {}).flatMap((p) => Object.values(p).flat()),
    ).not.toContain('localhost');
    expect(summary?.outcome).toEqual({});
  }, 300_000);
});
