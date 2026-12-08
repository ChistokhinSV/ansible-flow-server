// AFS-45 (ADR-0041 §5): a scenario check's job run by the server's own worker with real Ansible in
// a container (the designer's runScenarios): each scenario's result reaches the check as it ends,
// and the check's verdict is Ansible's. A scenario whose expectation is wrong fails in Ansible.
// AFS_TEST_STEP_IMAGE=afd-ee:2.19 npx vitest run test/unit/scenariosDocker.test.ts. Skipped
// otherwise.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace, type Project } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { Executor } from '../../src/server/runs/executor';
import { RunQueue } from '../../src/server/runs/queue';
import { ScenarioChecks } from '../../src/server/scenarios/checks';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { type TestRepo, testRepo } from './helpers/repo';

const image = process.env.AFS_TEST_STEP_IMAGE;
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const HELLO = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');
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
  - name: Wrong on purpose
    inputs:
      devices: [fw-01]
    force:
      ping:
        failed: [fw-01]
    expect:
      fw-01: done
`;

describe.skipIf(!image)('a scenario check in Ansible (AFS-45)', () => {
  const root = mkdtempSync(join(tmpdir(), 'afs-scen-docker-'));
  let database: Database;
  let sync: ProjectSync;
  let queue: RunQueue;
  let source: TestRepo;
  let ex: Executor;
  let scenarios: ScenarioChecks;
  let project: Project;

  beforeAll(async () => {
    database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    await migrate(database.db as never);
    const db = database.db;
    const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
    const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
    sync = new ProjectSync(db, git, log);
    queue = new RunQueue(db, 'sqlite', key, { maxRuns: 1, perProject: 1 });
    source = testRepo({
      'flows/hello.flow.yaml': HELLO,
      'flows/hello.scenarios.yaml': SCENARIOS,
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
    scenarios = new ScenarioChecks({
      db,
      git,
      queue,
      log,
      defaultImage: async () => image as string,
      onPush: () => false,
    });
    ex = new Executor(
      {
        db,
        git,
        sync,
        queue,
        key,
        log,
        scenarioResult: (run, result) => scenarios.result(run, result),
      },
      {
        dataDir: join(root, 'data'),
        engine: 'docker',
        image: image as string,
        worker: 'scenarios-test',
        slots: 1,
        timeoutMs: 10 * 60_000,
        heartbeatMs: 1000,
        pollMs: 200,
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

  it('runs each scenario through Ansible; the check fails on the wrong one', async () => {
    const made = await scenarios.check({
      project: project.id,
      flow: 'flows/hello.flow.yaml',
      commit: project.commit as string,
      reason: 'demand',
    });
    // The simulation says at once which scenario is wrong.
    expect(made.check.scenarios.map((s) => s.simulated)).toEqual([true, true, false]);
    const job = made.job as string;
    const end = Date.now() + 8 * 60_000;
    while (Date.now() < end && ['queued', 'running'].includes((await queue.get(job))?.state ?? ''))
      await new Promise((r) => setTimeout(r, 500));
    expect((await queue.get(job))?.state).toBe('failed');
    expect(await scenarios.jobEnded(job)).toBe(true);
    const check = await scenarios.get(made.check.id);
    expect(check).toMatchObject({ verdict: 'failed', passed: 2, total: 3 });
    expect(check?.scenarios.map((s) => [s.name, s.state, s.engine])).toEqual([
      ['Every host says hello', 'passed', 'ansible'],
      ['A host that does not answer stops there', 'passed', 'ansible'],
      ['Wrong on purpose', 'failed', 'ansible'],
    ]);
  }, 600_000);
});
