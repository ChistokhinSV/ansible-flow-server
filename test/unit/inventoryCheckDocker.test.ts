// R2T6-1: a run whose inventory Ansible cannot read to its end does not start, and one for a device
// Ansible does not have is no success, in the real engine with the designer's probe as installed.
// AFS_TEST_STEP_IMAGE=afd-ee:2.19 npx vitest run test/unit/inventoryCheckDocker.test.ts (and
// 2.20, 2.21). Skipped otherwise.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunView } from '@ansible-flow/core/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { prepareLaunch, withoutSecrets } from '../../src/server/launch/prepare';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace, type Project } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { VarIndexes } from '../../src/server/projects/vars';
import { Executor } from '../../src/server/runs/executor';
import { RunQueue } from '../../src/server/runs/queue';
import { runWanted } from '../../src/server/runs/runDevices';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { type TestRepo, testRepo } from './helpers/repo';

const image = process.env.AFS_TEST_STEP_IMAGE;
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const LOCAL = '{ansible_connection: local}';
const hosts = (...names: string[]) =>
  `all:\n  children:\n    access:\n      hosts:\n${names.map((n) => `        ${n}: ${LOCAL}\n`).join('')}`;
const HELLO = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');

describe.skipIf(!image)('the inventory of a run in the engine (R2T6-1)', () => {
  const root = mkdtempSync(join(tmpdir(), 'afs-inventory-docker-'));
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
      'typo.yml': hosts('sw-edge-01', 'sw-[01-04]', 'sw-edge-03'),
      // R2T5-11: a comment INI does not have behind a host: the group's variables are after it.
      'half.ini':
        '[web]\nsw-edge-01 ansible_connection=local\nsw-edge-02 ansible_connection=local ; spare\n\n[web:vars]\nchange=safe\n',
      'lab/a.yml': hosts('sw-edge-01', 'sw-[01:02]'),
      'lab/README.md': 'Our lab: the hosts live here\n',
      'lab/requirements.yml': '- name: community.general\n',
      'flows/hello.flow.yaml': HELLO,
    });
    const vars = new VarIndexes(git);
    queue.wantedOf = (r, limitHosts) => runWanted({ db, vars }, r, limitHosts);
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
        worker: 'inventory-test',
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

  const run = async (inventory: string, devices: string, limit?: string) => {
    const c = await new LaunchConfigs(database.db, git).create(project.id, {
      name: `${inventory} ${devices} ${limit ?? ''}`,
      flowFile: 'flows/hello.flow.yaml',
      inventory,
      inputs: { devices },
      ...(limit ? { limit } : {}),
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

  it('does not start when a range stops Ansible half-way, whatever was picked', async () => {
    for (const devices of ['access', 'sw-edge-01']) {
      const { run: r, summary } = await run('typo.yml', devices);
      expect(r.state).toBe('failed');
      expect(r.error).toMatch(
        /^Not started: Ansible could not read the inventory typo\.yml to its/,
      );
      expect(summary?.hosts ?? []).toEqual([]);
    }
  }, 300_000);

  it('does not start on a group whose INI file is read half-way, its variables lost', async () => {
    for (const devices of ['web', 'sw-edge-01']) {
      const { run: r, summary } = await run('half.ini', devices);
      expect(r.state).toBe('failed');
      expect(r.error).toMatch(
        /^Not started: Ansible could not read the inventory half\.ini to its end.*got: ;/,
      );
      expect(summary?.hosts ?? []).toEqual([]);
    }
  }, 300_000);

  it('runs on a folder with a README and a requirements file, and on a limit', async () => {
    const all = await run('lab', 'access');
    expect(all.run.state, all.run.error ?? '').toBe('succeeded');
    expect([...(all.summary?.hosts ?? [])].sort()).toEqual(['sw-01', 'sw-02', 'sw-edge-01']);
    const one = await run('lab', 'access', 'sw-01');
    expect(one.run.state, one.run.error ?? '').toBe('succeeded');
  }, 300_000);

  it('is no success when a device it was for is not there, and names it', async () => {
    const { run: r, summary } = await run('lab', 'sw-01, sw-07');
    expect(summary?.hosts).toEqual(['sw-01']);
    expect(r.state).toBe('failed');
    expect(r.error).toBe('Not in the inventory Ansible read, so nothing ran there: sw-07');
  }, 300_000);
});
