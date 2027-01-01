// The server's worker, with Ansible played by the test: what a run gets (the commit's files,
// fresh code, credentials) and how it ends (done, failed, cancelled, too long, server stopped).
// Ansible itself in a container is checked on a machine with a container engine.

import { spawnSync } from 'node:child_process';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { optionA } from '@ansible-flow/core/engine/optionA';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import type { RunView } from '@ansible-flow/core/protocol';
import { CONTAINER, runProcess } from '@ansible-flow/core/run/command';
import type { RunSummary } from '@ansible-flow/core/run/events';
import { summarizeRun } from '@ansible-flow/core/run/events';
import { runsDir } from '@ansible-flow/node/run/pastRuns';
import type { RunFlowHooks, RunFlowRequest } from '@ansible-flow/node/run/runFlow';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { isOutage } from '../../src/server/db/outage';
import { modelOfText, WorkspaceInventories } from '../../src/server/inventories/store';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { keepPlan, planOf } from '../../src/server/launch/plan';
import { prepareLaunch, withoutSecrets } from '../../src/server/launch/prepare';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import {
  createProject,
  createWorkspace,
  getProject,
  type Project,
} from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { type EngineCli, engineCli, followContainer } from '../../src/server/runs/container';
import { registrySignIn, runCredentials } from '../../src/server/runs/credentials';
import {
  Executor,
  type ExecutorOptions,
  mergeSummaries,
  usernsOptions,
} from '../../src/server/runs/executor';
import { FolderHold } from '../../src/server/runs/folderHold';
import { runOutcomes, strandedHosts } from '../../src/server/runs/outcomes';
import { OutputFile } from '../../src/server/runs/outputFile';
import { RunQueue } from '../../src/server/runs/queue';
import { registryOf } from '../../src/server/runs/registry';
import { hostSteps } from '../../src/server/runs/routes';
import { rootFromGenerated, writeGenerated } from '../../src/server/runs/workdir';
import { createCredential, updateCredential } from '../../src/server/secrets/credentials';
import { seal } from '../../src/server/secrets/crypto';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { createSecretProvider } from '../../src/server/secrets/providers/store';
import { FakeEngine } from './helpers/engine';
import { type TestRepo, testRepo } from './helpers/repo';

const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const PRIVATE_KEY = `-----BEGIN OPENSSH PRIVATE KEY-----\n${'QUFB'.repeat(12)}\n-----END OPENSSH PRIVATE KEY-----`;
const HELLO = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8').replace(
  '    devices:',
  '    api_token:\n      type: string\n    devices:',
);
/** AFS-507: the same flow, its last step an imported playbook. */
const WRAP = HELLO.replace('key: hello\n', 'key: wrap\n').replace(
  /kind: module\n {4}ref: ansible\.builtin\.debug\n {4}params:\n {6}msg: Hello.*/,
  'kind: playbook\n    ref: playbooks/site.yml',
);
const root = mkdtempSync(join(tmpdir(), 'afs-exec-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Seen = {
  request: RunFlowRequest;
  hooks: RunFlowHooks;
  keyFile?: string;
  generated?: string[];
};
/** What Ansible does in a test: the request is kept, and the answer is `answer`. */
type Fake = (request: RunFlowRequest, hooks: RunFlowHooks) => Promise<Partial<RunView>>;

let database: Database;
let git: Git;
let sync: ProjectSync;
let queue: RunQueue;
let source: TestRepo;
let project: Project;
let first: string;
let config: string;
let wrapped: string;
let creds: string[];
let lines: string[];
let dataDir: string;
let n = 0;

beforeAll(async () => {
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const db = database.db;
  lines = [];
  const log = createLogger({ level: 'debug', format: 'json', write: (l) => lines.push(l) });
  git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  sync = new ProjectSync(db, git, log);
  queue = new RunQueue(db, 'sqlite', key, { maxRuns: 4, perProject: 4 });
  source = testRepo({
    'flows/hello.flow.yaml': HELLO,
    'flows/wrap.flow.yaml': WRAP,
    'inventory/hosts.yaml': 'all:\n  hosts:\n    fw-edge-01: {}\n    sw-edge-01: {}\n',
    'playbooks/site.yml':
      '- hosts: all\n  tasks:\n    - ansible.builtin.copy: { dest: /etc/motd, content: x }\n',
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
  first = project.commit as string;
  const credential = (
    name: string,
    kind: never,
    fields: Record<string, string>,
    secret: Record<string, string>,
  ) => createCredential(db, key, workspace, { name, kind, fields, secret }).then((c) => c.id);
  creds = [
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
      inputs: { devices: ['fw-edge-01'] },
      credentials: creds,
    })
  ).id;
  wrapped = (
    await new LaunchConfigs(db, git).create(project.id, {
      name: 'Wrapped',
      flowFile: 'flows/wrap.flow.yaml',
      inventory: 'inventory/hosts.yaml',
      inputs: { devices: ['fw-edge-01'] },
    })
  ).id;
});
afterAll(async () => {
  await sync.stop();
  await database.close();
  source.remove();
});
beforeEach(() => {
  dataDir = join(root, `data-${++n}`);
});

/** Launches the configuration as a person would. */
async function launch(request: Parameters<typeof prepareLaunch>[2] = {}, of = config) {
  const c = (await new LaunchConfigs(database.db, git).get(of)) as NonNullable<
    Awaited<ReturnType<LaunchConfigs['get']>>
  >;
  const prepared = await prepareLaunch({ db: database.db, git, sync }, c, {
    inputs: { api_token: 'input-S3CR3T' },
    ...request,
  });
  if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
  return queue.enqueue(
    prepared.launch,
    withoutSecrets(prepared.launch, prepared.form.fields).inputs,
    { id: 'u1', login: 'dana' },
    'Hello',
  );
}

/** An executor whose Ansible is `fake`, and what it saw. */
function executor(
  fake: Fake,
  options: {
    timeoutMs?: number;
    repoConfig?: ExecutorOptions['repoConfig'];
    defaultImage?: ExecutorOptions['defaultImage'];
    recordInputs?: boolean;
    missingTargets?: ExecutorOptions['missingTargets'];
    engine?: Pick<
      ExecutorOptions,
      'follow' | 'ask' | 'find' | 'containerId' | 'againMs' | 'leaveMs' | 'watchMs'
    >;
  } = {},
) {
  const seen: Seen[] = [];
  const log = createLogger({ level: 'debug', format: 'json', write: (l) => lines.push(l) });
  const ex = new Executor(
    { db: database.db, git, sync, queue, key, log },
    {
      dataDir,
      engine: 'docker',
      image: 'afd-ee:2.19',
      worker: 'test-worker',
      slots: 2,
      timeoutMs: options.timeoutMs ?? 60_000,
      heartbeatMs: 30,
      dbAgainMs: 20,
      prepareWaitMs: 100,
      pollMs: 20,
      ...(options.repoConfig ? { repoConfig: options.repoConfig } : {}),
      ...(options.defaultImage ? { defaultImage: options.defaultImage } : {}),
      ...(options.recordInputs !== undefined ? { recordInputs: options.recordInputs } : {}),
      ...(options.missingTargets ? { missingTargets: options.missingTargets } : {}),
      containerId: async () => undefined,
      ...options.engine,
      runner: async (request, hooks) => {
        const s: Seen = { request, hooks };
        const keyMount = request.env.kind === 'container' ? request.env.mounts[0] : undefined;
        if (keyMount && existsSync(join(keyMount.src, 'ssh_key')))
          s.keyFile = readFileSync(join(keyMount.src, 'ssh_key'), 'utf8');
        const gen = join(request.root, 'flows', 'generated');
        if (existsSync(gen)) s.generated = readdirSync(gen);
        seen.push(s);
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
    },
  );
  return { ex, seen };
}
const until = async (check: () => Promise<boolean>, ms = 30_000) => {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Waited too long');
};
const ended = (id: string) =>
  until(async () => !['queued', 'running'].includes((await queue.get(id))?.state ?? ''));

describe('a run the server could not prepare, or was cut off in', () => {
  it('says in plain words that the database went away, and that nothing ran', async () => {
    const { ex, seen } = executor(async () => ({ rc: 0 }));
    const run = await launch();
    const start = queue.start;
    queue.start = async () => {
      throw Object.assign(new Error('the database system is shutting down'), { code: '57P03' });
    };
    try {
      await ex.start();
      await ended(run.id);
    } finally {
      queue.start = start;
      await ex.stop();
    }
    const after = await queue.get(run.id);
    expect(seen).toHaveLength(0);
    expect(after?.state).toBe('failed');
    expect(after?.error).toBe(
      "Not started: the server's database did not answer as the run was being prepared, so nothing ran on any device. Run it again",
    );
    expect(readFileSync(ex.outputFile(run.id), 'utf8')).not.toContain('shutting down');
  });

  it('leaves no key: what a killed server left is removed as it starts, the folder is not', async () => {
    const folder = join(dataDir, 'secrets-tmp');
    mkdirSync(join(folder, 'cut-off'), { recursive: true });
    writeFileSync(join(folder, 'cut-off', 'ssh_key'), 'left');
    const { ex } = executor(async () => ({ rc: 0 }));
    await ex.start();
    await ex.stop();
    expect(readdirSync(folder)).toEqual([]);
  });
});

describe('Ansible that left no events (AFS-571)', () => {
  const outcome = async (id: string) => {
    const run = (await queue.get(id)) as NonNullable<Awaited<ReturnType<RunQueue['get']>>>;
    return { run, lines: await runOutcomes({ git, queue }, run) };
  };
  const ending = async (rc: number | undefined, said: string[]) => {
    const { ex } = executor(async (_, hooks) => {
      for (const l of said) hooks.log?.(l);
      return { rc, error: 'The run produced no events' };
    });
    const run = await launch();
    queue.devicesOf = async () => ['fw-edge-01'];
    try {
      await ex.start();
      await ended(run.id);
    } finally {
      queue.devicesOf = undefined;
      await ex.stop();
    }
    return outcome(run.id);
  };
  const PLAY = 'PLAY [Hello] *****';
  const FULL =
    "[WARNING]: Callback dispatch 'v2_runner_on_ok' failed for plugin 'afd_trace': [Errno 28] No space left on device";

  it.each([0, 2, 4])(
    'names the full disk and each device as not known, whatever code it ends with: %s',
    async (rc) => {
      const { run, lines } = await ending(rc, [PLAY, FULL, 'changed: [fw-edge-01]']);
      expect(run.state).toBe('failed');
      expect(run.error).toMatch(/^Ansible ran, .*No space left on device.*look at them/);
      expect(lines).toMatchObject([{ name: 'fw-edge-01', outcome: 'stopped', ok: false }]);
    },
  );

  it('is still "did not start" when the code says so and it began no play', async () => {
    const { run, lines } = await ending(4, ['ERROR! the playbook could not be read']);
    expect(run.error).toMatch(/^The run produced no events: ERROR!/);
    expect(lines).toBeUndefined();
  });
});

describe("the repository's Ansible config (AFS-80)", () => {
  it('is read in the run image over the run checkout and goes into the run', async () => {
    const asked: { image: string; root: string; name: string }[] = [];
    const config = {
      enabled: ['profile_tasks'],
      paths: ['/usr/share/ansible/plugins/callback'],
      plugins: { library: ['/usr/share/ansible/plugins/modules'] },
      varsEnabled: ['host_group_vars'],
    };
    const { ex, seen } = executor(async () => ({ rc: 0 }), {
      repoConfig: async (o) => {
        asked.push({ image: o.image, root: o.root, name: o.name });
        return config;
      },
    });
    const run = await launch();
    await ex.start();
    await ended(run.id);
    await ex.stop();
    expect(asked).toHaveLength(1);
    expect(asked[0]?.image).toBe('afd-ee:2.19');
    expect(asked[0]?.root).toBe(seen[0]?.request.root);
    expect(seen[0]?.request.callbacks).toEqual(config);
  });

  it("AFS-210: the run's command searches the project's top roles/ after the config's roles_path", async () => {
    // As the probe reads the config in the run image: roles_path's defaults (no ansible.cfg).
    const config = {
      enabled: [],
      paths: [],
      plugins: { roles: ['/home/runner/.ansible/roles', '/usr/share/ansible/roles'] },
      varsEnabled: [],
    };
    const { ex, seen } = executor(async () => ({ rc: 0 }), { repoConfig: async () => config });
    const run = await launch();
    await ex.start();
    await ended(run.id);
    await ex.stop();
    const request = seen[0]?.request as RunFlowRequest;
    expect(request.callbacks).toEqual(config);
    // The command the runner makes of it: an imported playbook's role in roles/ is found.
    const spec = runProcess(
      request.env,
      { root: request.root, probe: request.probeDir },
      {
        playbook: request.playbook,
        check: true,
        runDir: join(dataDir, 'r'),
        vault: false,
        hasConfig: false,
        ...(request.callbacks ? { callbacks: request.callbacks } : {}),
      },
      'n',
    );
    expect(spec.args).toContain(
      `ANSIBLE_ROLES_PATH=/home/runner/.ansible/roles:/usr/share/ansible/roles:${CONTAINER.root}/roles`,
    );
  });

  it('a config that cannot be read leaves the run as before', async () => {
    const { ex, seen } = executor(async () => ({ rc: 0 }), { repoConfig: async () => undefined });
    const run = await launch();
    await ex.start();
    await ended(run.id);
    await ex.stop();
    expect((await queue.get(run.id))?.state).toBe('succeeded');
    expect(seen[0]?.request.callbacks).toBeUndefined();
    expect(readFileSync(ex.outputFile(run.id), 'utf8')).toContain(
      "Note: the repository's Ansible config could not be read",
    );
  });

  it('AFS-571: one that cannot be read stops a run whose repository needs it', async () => {
    const { ex, seen } = executor(async () => ({ rc: 0 }), {
      repoConfig: async (o) => {
        mkdirSync(join(o.root, 'group_vars'));
        writeFileSync(join(o.root, 'group_vars', 'all.yml'), 'mtu: 9000\n');
        writeFileSync(join(o.root, 'ansible.cfg'), '[defaults]\ncallbacks_enabled = audit\n');
        throw new Error('The Ansible probe did not start in time\nno space left on device');
      },
    });
    const run = await launch();
    await ex.start();
    await ended(run.id);
    await ex.stop();
    expect(seen).toHaveLength(0);
    expect(await queue.get(run.id)).toMatchObject({
      state: 'failed',
      error:
        "Not started: the repository's Ansible config could not be read in the image afd-ee:2.19 (The Ansible probe did not start in time: no space left on device), and the run needs it for group_vars/, callbacks_enabled in ansible.cfg, so nothing ran on any device. Run it again",
    });
  });
});

it('AFS-569: afs_credential in a file of the repository is said in the output', async () => {
  const { ex } = executor(async () => ({ rc: 0 }), {
    repoConfig: async (o) => {
      writeFileSync(
        join(o.root, 'hosts.ini'),
        '[edge]\nfw-01 afs_credential=lab-ssh\n# afs_credential=x\n',
      );
      writeFileSync(join(o.root, 'ansible.cfg'), '[defaults]\ninventory = hosts.ini\n');
      return { callbacks: undefined } as never;
    },
  });
  const run = await launch();
  await database.db.updateTable('run').set({ inventory: null }).where('id', '=', run.id).execute();
  await ex.start();
  await ended(run.id);
  await ex.stop();
  expect(readFileSync(ex.outputFile(run.id), 'utf8')).toContain(
    'Note: hosts.ini, line 2: afs_credential is read in workspace inventories only',
  );
});

describe('input values (AFS-182)', () => {
  it('a run records them unless AFS_RUN_RECORD_INPUTS turns them off', async () => {
    for (const recordInputs of [undefined, true, false]) {
      dataDir = join(root, `data-${++n}`);
      const { ex, seen } = executor(async () => ({ rc: 0 }), {
        ...(recordInputs === undefined ? {} : { recordInputs }),
      });
      const run = await launch();
      await ex.start();
      await ended(run.id);
      await ex.stop();
      // The designer's runFlow records them unless told false (AFD_RECORD_INPUTS=0).
      expect(seen[0]?.request.recordInputs, String(recordInputs)).toBe(
        recordInputs === false ? false : undefined,
      );
    }
  });
});

describe('a debug run (AFS-214)', () => {
  it("passes debug and pause on failure on in the step request, for the designer's engine", async () => {
    const { ex, seen } = executor(async () => ({ rc: 0 }));
    const run = await launch();
    const step = { every: false, points: ['01M6GPM979RJPCDJ0XFF22GBSV'], timeoutS: 600 };
    await database.db
      .updateTable('run')
      .set({ step_json: JSON.stringify({ ...step, debug: true, pauseOnFailure: true }) })
      .where('id', '=', run.id)
      .execute();
    await ex.start();
    await ended(run.id);
    await ex.stop();
    // AFS-179: pause on failure reaches the engine as its failure filters.
    expect(seen[0]?.request.step).toMatchObject({
      ...step,
      debug: true,
      failures: { failed: true },
    });
  });
});

describe('what a run hides', () => {
  // The words of a run are masked wherever they are read; the names in it are not.
  const ENV = 'env-S3CR3T-value';
  const b64 = (text: string) => Buffer.from(text).toString('base64');
  const file = (request: RunFlowRequest) =>
    join(runsDir(request.storage, request.doc.flow.id), request.id, 'events.jsonl');
  const say = (request: RunFlowRequest, events: Record<string, unknown>[]) => {
    mkdirSync(join(file(request), '..'), { recursive: true });
    writeFileSync(file(request), events.map((e) => `${JSON.stringify(e)}\n`).join(''));
  };

  it('AFS-574: a credential value an older engine wrote into its events is read and kept masked', async () => {
    let path = '';
    let during = '';
    const { ex } = executor(async (request, hooks) => {
      path = file(request);
      say(request, [
        { event: 'play', node: 'A', name: '[a] Read' },
        {
          event: 'result',
          status: 'ok',
          host: 'fw-edge-01',
          node: 'A',
          task: `Read with ${ENV}`,
          action: 'ansible.builtin.command',
          out: { stdout: `token ${ENV}`, stderr: b64(`netops:${ENV}`) },
        },
        {
          event: 'inputs',
          host: 'fw-edge-01',
          node: 'A',
          task: '[a] record inputs',
          inputs: { header: { value: `Bearer ${ENV}` } },
        },
        { event: 'stats', hosts: {}, custom: { afd_outputs: { 'fw-edge-01': { said: ENV } } } },
      ]);
      const summary = {
        ...summarizeRun(readFileSync(path, 'utf8'), {}),
        outcome: { 'fw-edge-01': `refused ${ENV}` },
      };
      hooks.report({
        id: request.id,
        mode: request.mode,
        startedAt: request.startedAt,
        state: 'running',
        summary,
      });
      during = JSON.stringify([await queue.events(run.id), await queue.view(run.id)]);
      return { rc: 2, summary, error: `Ended with ${ENV}` };
    });
    const run = await launch();
    await ex.start();
    await ended(run.id);
    await ex.stop();
    expect(during).toContain('fw-edge-01');
    expect(during).not.toContain('S3CR3T');
    const view = JSON.stringify(await queue.view(run.id));
    expect(view).toContain('Bearer ********');
    expect(view).not.toContain('S3CR3T');
    expect((await queue.get(run.id))?.error).not.toContain('S3CR3T');
    const steps = hostSteps((await queue.events(run.id)).join('\n'), 'fw-edge-01');
    expect(JSON.stringify(steps)).toContain('token ********');
    expect(JSON.stringify(steps)).not.toContain('S3CR3T');
    // On the disk too, and so in a backup; nothing of the values is left beside the events.
    const kept = readFileSync(path, 'utf8');
    expect(kept).toContain('fw-edge-01');
    expect(kept).not.toContain('S3CR3T');
    expect(kept).not.toContain(b64(ENV).slice(4, 14));
    expect(readdirSync(join(path, '..'))).toEqual(['events.jsonl']);
  });

  it('AFS-574: the engine gets the values of an environment credential to mask', async () => {
    let external: unknown;
    const { ex } = executor(async (request) => {
      const env = request.env.kind === 'container' ? request.env : undefined;
      const mount = env?.mounts.find((m) => m.dest === '/afd-cred');
      external = JSON.parse(
        readFileSync(join(mount?.src as string, 'external-secrets.json'), 'utf8'),
      );
      return { rc: 0 };
    });
    const run = await launch();
    await ex.start();
    await ended(run.id);
    await ex.stop();
    expect(external).toEqual([ENV]);
  });

  it('AFS-574: an input the flow calls secret is hidden in every form, whatever its name', async () => {
    const PIN = 'Fict-pin-4471-aa';
    const { ex } = executor(async (request, hooks) => {
      say(request, [
        { event: 'play', node: 'A', name: '[a] Read' },
        {
          event: 'result',
          status: 'ok',
          host: 'fw-edge-01',
          node: 'A',
          task: 'Show',
          out: { stdout: b64(PIN), msg: b64(`netops:${PIN}`) },
        },
      ]);
      hooks.log?.(`said ${b64(PIN)} and ${b64(`netops:${PIN}`)}`);
      return { rc: 0, summary: summarizeRun(readFileSync(file(request), 'utf8'), {}) };
    });
    const commit = source.commit({
      'flows/hello.flow.yaml': HELLO.replace(
        '    api_token:\n      type: string\n',
        '    vpin:\n      type: string\n      secret: true\n    api_token:\n      type: string\n',
      ),
    });
    await sync.sync(project.id);
    try {
      const run = await launch({ inputs: { api_token: 'input-S3CR3T', vpin: PIN } });
      expect(run.commit).toBe(commit);
      expect(run.inputs.vpin).toBe('***');
      await ex.start();
      await ended(run.id);
      await ex.stop();
      const said =
        readFileSync(ex.outputFile(run.id), 'utf8') + (await queue.events(run.id)).join('\n');
      expect(said).toContain('said ******** and ');
      expect(said).not.toContain(b64(PIN));
      for (const part of said.match(/[\w+/]{12,}={0,2}/g) ?? [])
        expect(Buffer.from(part, 'base64').toString()).not.toContain('pin-4471');
    } finally {
      source.commit({ 'flows/hello.flow.yaml': HELLO });
      await sync.sync(project.id);
    }
  });
});

describe('a run', () => {
  it("gets the commit's files, the flow's code fresh, its inputs and credentials, and ends", async () => {
    const { ex, seen } = executor(async (_request, hooks) => {
      hooks.log?.('TASK [hello] ok: [fw-edge-01] token=input-S3CR3T vault=vault-S3CR3T');
      // Colours are kept for the run page; a line with a secret is kept plain, the secret hidden
      // even when a colour code splits it.
      const esc = String.fromCharCode(27);
      hooks.log?.(`${esc}[0;32mok: [fw-edge-02]${esc}[0m`);
      hooks.log?.(`${esc}[0;31mbad: input-S3${esc}[1mCR3T${esc}[0m`);
      return {
        rc: 0,
        summary: {
          nodes: {},
          outcome: {},
          failures: [],
          unreachable: [],
          hosts: ['fw-edge-01'],
          stoppedEarly: false,
        },
      };
    });
    const run = await launch();
    await ex.start();
    await ended(run.id);
    await ex.stop();

    const after = await queue.get(run.id);
    expect(after).toMatchObject({ state: 'succeeded', attempts: 1 });
    expect(after?.startedAt).toBeTruthy();
    expect(await queue.view(run.id)).toMatchObject({
      state: 'done',
      rc: 0,
      summary: { hosts: ['fw-edge-01'] },
    });

    const { request, keyFile, generated } = seen[0] as Seen;
    expect(request.mode).toBe('check');
    expect(request.doc.flow.key).toBe('hello');
    // The project's branch at its newest commit: the lasting folder, with fresh code beside the flow.
    expect(request.root).toBe(join(dataDir, 'work', project.id, 'branch'));
    expect(request.playbook).toMatch(/^flows\/generated\/[^/]+\.ya?ml$/);
    expect(generated?.length).toBeGreaterThan(0);
    expect(rootFromGenerated('flows/hello.flow.yaml')).toBe('../..');
    expect(request.probeDir).toBe(join(dataDir, 'probe'));
    expect(existsSync(join(dataDir, 'probe', 'callback_plugins', 'afd_events.py'))).toBe(true);
    expect(request.storage).toBe(join(dataDir, 'runs', project.id));
    // Inputs and credentials: Ansible's own variables, the vault password, a key file, variables.
    expect(request.inputs).toMatchObject({
      devices: ['fw-edge-01'],
      api_token: 'input-S3CR3T',
      ansible_user: 'netops',
      ansible_become_password: 'become-S3CR3T',
      ansible_become_method: 'sudo',
    });
    expect(request.vaultPassword).toBe('vault-S3CR3T');
    expect(keyFile).toBe(`${PRIVATE_KEY}\n`);
    expect(request.env).toMatchObject({
      kind: 'container',
      engine: 'docker',
      image: 'afd-ee:2.19',
    });
    const env = request.env as Extract<RunFlowRequest['env'], { kind: 'container' }>;
    expect(env.options).toEqual(
      expect.arrayContaining([
        '--label',
        'afs.worker=test-worker',
        '-e',
        'ANSIBLE_PRIVATE_KEY_FILE=/afd-cred/ssh_key',
        'NETBOX_TOKEN',
      ]),
    );
    expect(env.options.join(' ')).not.toContain('S3CR3T');
    expect(env.mounts).toEqual([
      { src: join(dataDir, 'secrets-tmp', run.id), dest: '/afd-cred', options: 'ro' },
    ]);
    // Afterwards: the key is gone, the lasting folder stays.
    expect(existsSync(join(dataDir, 'secrets-tmp', run.id))).toBe(false);
    expect(
      existsSync(join(dataDir, 'work', project.id, 'branch', 'flows', 'hello.flow.yaml')),
    ).toBe(true);
    // The output is kept, with every secret hidden.
    const output = readFileSync(ex.outputFile(run.id), 'utf8');
    expect(output).toContain('TASK [hello] ok: [fw-edge-01]');
    expect(output).toContain(`${String.fromCharCode(27)}[0;32mok: [fw-edge-02]`);
    expect(output).toMatch(/^bad: \*+/m);
    expect(output).toContain('Credential: SSH key "key" as netops');
    expect(output).not.toContain('S3CR3T');
    expect(lines.join('\n')).not.toContain('S3CR3T');
  });

  it("AFS-163: a run without its own image gets the server's default now, kept on the run", async () => {
    let picked = 'registry.example.net/ee/team:1';
    const { ex, seen } = executor(async () => ({ rc: 0 }), { defaultImage: async () => picked });
    const run = await launch();
    expect(run.eeImage).toBeUndefined();
    await ex.start();
    await ended(run.id);
    await ex.stop();
    expect(seen[0]?.request.env).toMatchObject({ image: 'registry.example.net/ee/team:1' });
    expect((await queue.get(run.id))?.eeImage).toBe('registry.example.net/ee/team:1');
    // AFS-170: that it was the server's default is kept as the run started, whatever the
    // configuration says later.
    expect((await queue.get(run.id))?.serverDefault).toBe(true);
    expect(readFileSync(ex.outputFile(run.id), 'utf8')).toContain(
      "The server's default image: registry.example.net/ee/team:1",
    );
    // Picked again: the catalogs and the next run follow it.
    picked = 'registry.example.net/ee/team:2';
    expect(await ex.defaultImage()).toBe('registry.example.net/ee/team:2');
  });

  it('of another commit gets a folder of its own, removed afterwards', async () => {
    source.commit({ 'notes.txt': 'more\n' }, 'Second');
    const { ex, seen } = executor(async () => ({ rc: 0 }));
    const run = await launch({ commit: first });
    await ex.start();
    await ended(run.id);
    await ex.stop();
    const { request } = seen[0] as Seen;
    expect(request.root).toBe(join(dataDir, 'work', project.id, `run-${run.id}`));
    expect(existsSync(request.root)).toBe(false);
    expect((await queue.get(run.id))?.state).toBe('succeeded');
  });

  it('a run that reached no host fails; no events gets the reason the output gave (AFS-132)', async () => {
    const empty = {
      nodes: {},
      outcome: {},
      failures: [],
      unreachable: [],
      hosts: [],
      stoppedEarly: false,
    };
    const { ex } = executor(async () => ({ rc: 0, summary: empty }));
    const none = await launch();
    await ex.start();
    await ended(none.id);
    await ex.stop();
    expect(await queue.get(none.id)).toMatchObject({ state: 'failed' });
    expect((await queue.get(none.id))?.error).toMatch(/^No host ran/);

    const pull = executor(async (_request, hooks) => {
      hooks.log?.('Unable to find image locally');
      hooks.log?.('docker: Error response from daemon: dial tcp: lookup x.invalid: no such host.');
      return { rc: 125, error: 'The run produced no events' };
    });
    const failed = await launch();
    await pull.ex.start();
    await ended(failed.id);
    await pull.ex.stop();
    expect((await queue.get(failed.id))?.error).toBe(
      'The run produced no events: docker: Error response from daemon: dial tcp: lookup x.invalid: no such host.',
    );

    // AFS-571: an environment's image that is gone (a restore on a new machine) is no login problem.
    const lost = executor(async (_request, hooks) => {
      hooks.log?.("Unable to find image 'afs-ee/net-edge:0123abcd' locally");
      hooks.log?.(
        "docker: Error response from daemon: pull access denied for afs-ee/net-edge, repository does not exist or may require 'docker login'",
      );
      return { rc: 125, error: 'The run produced no events' };
    });
    const without = await launch();
    await lost.ex.start();
    await ended(without.id);
    await lost.ex.stop();
    expect((await queue.get(without.id))?.error).toBe(
      "Not started: the environment's image afs-ee/net-edge is not on this machine, so nothing ran on any device. Build the environment again, then run it again",
    );

    // Ansible's own words, as a limit that leaves no host gets them (seen on the lab server).
    const LIMIT =
      '[ERROR]: Specified inventory, host pattern and/or --limit leaves us with no hosts to target.';
    const limited = executor(async (_request, hooks) => {
      hooks.log?.(LIMIT);
      return { rc: 1, error: 'The run produced no events' };
    });
    const none2 = await launch();
    await limited.ex.start();
    await ended(none2.id);
    await limited.ex.stop();
    // AFS-147: said plainly: which targets, which limit, which inventory.
    expect((await queue.get(none2.id))?.error).toBe(
      'No host ran: fw-edge-01 has no hosts in the inventory',
    );
    const limited2 = executor(async (_request, hooks) => {
      hooks.log?.(LIMIT);
      return { rc: 1, error: 'The run produced no events' };
    });
    const none3 = await launch({ limit: 'nosuchhost' });
    await limited2.ex.start();
    await ended(none3.id);
    await limited2.ex.stop();
    expect((await queue.get(none3.id))?.error).toBe(
      'No host ran: the limit nosuchhost matched none of the targets (fw-edge-01) in the inventory',
    );
  });

  it('AFS-196: names the targets the inventory does not have when Ansible says nothing', async () => {
    const questions: { commit: string; inputs: Record<string, unknown> }[] = [];
    const { ex } = executor(
      async () => ({
        summary: {
          nodes: {},
          outcome: {},
          failures: [],
          unreachable: [],
          hosts: ['fw-edge-01'],
          stoppedEarly: false,
        },
      }),
      {
        missingTargets: async (q) => {
          questions.push({ commit: q.commit, inputs: q.inputs });
          return ['ghost-01'];
        },
      },
    );
    const run = await launch({ inputs: { devices: 'fw-edge-01, ghost-01' } });
    await ex.start();
    await ended(run.id);
    await ex.stop();
    // AFS-569: it did not do what it was launched for, and says which device it left out.
    expect(await queue.get(run.id)).toMatchObject({
      state: 'failed',
      error: 'Not in the inventory Ansible read, so nothing ran there: ghost-01',
    });
    expect(await queue.view(run.id)).toMatchObject({
      skippedTargets: ['ghost-01'],
      neverReached: ['ghost-01'],
    });
    const now = (await queue.get(run.id)) as NonNullable<Awaited<ReturnType<typeof queue.get>>>;
    expect((await runOutcomes({ git, queue }, now))?.map((l) => [l.name, l.ok])).toEqual([
      ['fw-edge-01', true],
      ['ghost-01', false],
    ]);
    expect(questions).toHaveLength(1);
    expect(questions[0]?.commit).toBe(run.commit);
  });

  it('AFS-569: what Ansible said of the names counts, not another reading: an empty group is there', async () => {
    const seen: string[] = [];
    const go = async (event: object, hosts: string[], limit?: string) => {
      const { ex } = executor(
        async (request) => {
          const dir = join(runsDir(request.storage, request.doc.flow.id), request.id as string);
          mkdirSync(dir, { recursive: true });
          const events = [event, { event: 'play', name: 'Start' }];
          writeFileSync(
            join(dir, 'events.jsonl'),
            events.map((e) => `${JSON.stringify({ ts: 1, ...e })}\n`).join(''),
          );
          return {
            summary: {
              nodes: {},
              outcome: {},
              failures: [],
              unreachable: [],
              hosts,
              stoppedEarly: false,
            },
          };
        },
        { missingTargets: async () => ['spare'] },
      );
      const run = await launch({
        inputs: { devices: 'fw-edge-01, spare' },
        ...(limit ? { limit } : {}),
      });
      await ex.start();
      await ended(run.id);
      await ex.stop();
      seen.push(readFileSync(ex.outputFile(run.id), 'utf8'));
      return { run: await queue.get(run.id), view: await queue.view(run.id) };
    };
    const well = await go({ event: 'afs_inventory', missing: [], empty: ['spare'] }, [
      'fw-edge-01',
    ]);
    expect(well.run?.state, well.run?.error).toBe('succeeded');
    expect(well.view).not.toHaveProperty('skippedTargets');
    expect(well.view).not.toHaveProperty('neverReached');
    expect(seen[0]).toContain('No hosts in the group spare, so nothing ran there');
    // A name that is not there is no success, whatever the other reading says.
    const gone = await go({ event: 'afs_inventory', missing: ['spare'] }, ['fw-edge-01']);
    expect(gone.run).toMatchObject({
      state: 'failed',
      error: 'Not in the inventory Ansible read, so nothing ran there: spare',
    });
    // Nor is a run in which no host ran.
    const none = await go(
      { event: 'afs_inventory', missing: [], empty: ['fw-edge-01', 'spare'] },
      [],
    );
    expect(none.run).toMatchObject({
      state: 'failed',
      error: 'No host ran: fw-edge-01, spare have no hosts in the inventory',
    });
    // AFS-566: said once, and the two halves agree.
    const both = await go(
      { event: 'afs_inventory', missing: ['fw-edge-01'], empty: ['spare'] },
      [],
    );
    expect(both.run?.error).toBe(
      'No host ran: fw-edge-01 is not in the inventory, and spare has no hosts there',
    );
  });

  it('AFS-569: gives the run the names it is for, and says why its inventory refused it', async () => {
    let names: unknown;
    let env: NodeJS.ProcessEnv | undefined;
    queue.wantedOf = async () => ({ names: ['fw-edge-01'], read: ['sw-edge-01'] });
    const { ex } = executor(
      async (request, hooks) => {
        const dir = join(runsDir(request.storage, request.doc.flow.id), request.id as string);
        mkdirSync(dir, { recursive: true });
        const spec = {
          command: 'docker',
          args: ['run', 'image', 'sh', '-c', 'ansible-playbook x'],
        };
        const execution = await hooks.execute?.({ ...spec, env: {} } as never, {}, () => true);
        await execution?.exit;
        names = JSON.parse(readFileSync(join(dir, 'afs-wanted.json'), 'utf8'));
        return { rc: 4, error: 'The run produced no events' };
      },
      {
        engine: {
          follow: ((_spec: unknown, processEnv: NodeJS.ProcessEnv, said: (t: string) => void) => {
            env = processEnv;
            said(
              'Not started: Ansible could not read the inventory inventory/hosts.yaml to its end',
            );
            return {
              terminate: () => {},
              exit: Promise.resolve(4),
              left: false,
              notStarted: false,
            };
          }) as never,
        },
      },
    );
    const run = await launch();
    await ex.start();
    await ended(run.id);
    await ex.stop();
    delete queue.wantedOf;
    expect(names).toEqual(['fw-edge-01', 'sw-edge-01']);
    expect(env?.AFS_WANTED).toBe('/afd-run/afs-wanted.json');
    expect(await queue.get(run.id)).toMatchObject({
      state: 'failed',
      error: 'Not started: Ansible could not read the inventory inventory/hosts.yaml to its end',
    });
  });

  it('AFS-571: a pattern is no device, whatever file and check of its own the designer has', async () => {
    const go = async (devices: string, itsMissing: string[], ourMissing: string[]) => {
      let asked: unknown;
      const { ex } = executor(
        async (request, hooks) => {
          // As the designer's runner from 2.0.0 does: its own list, unless it is given one.
          const its = (request as { wanted?: string[] }).wanted ?? [devices];
          const dir = join(runsDir(request.storage, request.doc.flow.id), request.id as string);
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, 'wanted.json'), JSON.stringify(its));
          const args = ['run', 'image', 'sh', '-c', 'ansible-playbook x'];
          const spec = { command: 'docker', args, env: {} };
          await (await hooks.execute?.(spec as never, {}, () => true))?.exit;
          expect(JSON.parse(readFileSync(join(dir, 'wanted.json'), 'utf8'))).toEqual([]);
          const ours = join(dir, 'afs-wanted.json');
          asked = existsSync(ours) ? JSON.parse(readFileSync(ours, 'utf8')) : [];
          const events = [
            { event: 'afs_inventory', missing: ourMissing, empty: [] },
            { event: 'inventory', missing: itsMissing },
            { event: 'play', name: 'Start' },
          ];
          writeFileSync(
            join(dir, 'events.jsonl'),
            events.map((e) => `${JSON.stringify({ ts: 1, ...e })}\n`).join(''),
          );
          return {
            summary: {
              nodes: {},
              outcome: {},
              failures: [],
              unreachable: [],
              hosts: ['fw-edge-01'],
              stoppedEarly: false,
            },
          };
        },
        {
          engine: {
            follow: (() => ({
              terminate: () => {},
              exit: Promise.resolve(0),
              left: false,
              notStarted: false,
            })) as never,
          },
        },
      );
      const run = await launch({ inputs: { devices } });
      await ex.start();
      await ended(run.id);
      await ex.stop();
      return { asked, run: await queue.get(run.id), view: await queue.view(run.id) };
    };
    const well = await go('all:!sw-edge-01', ['all:!sw-edge-01'], []);
    expect(well.run?.state, well.run?.error).toBe('succeeded');
    expect(well.view).not.toHaveProperty('neverReached');
    // A name of the pattern the inventory does not have is still no success.
    const gone = await go('fw-edge-01:ghost', ['fw-edge-01:ghost'], ['ghost']);
    expect(gone.asked).toContain('ghost');
    expect(gone.run).toMatchObject({
      state: 'failed',
      error: 'Not in the inventory Ansible read, so nothing ran there: ghost',
    });
  });

  it('names the targets Ansible skipped, on a run that went well too (AFS-147)', async () => {
    const { ex } = executor(async (_request, hooks) => {
      hooks.log?.('[WARNING]: Could not match supplied host pattern, ignoring: nosuchhost');
      return {
        rc: 0,
        summary: {
          nodes: {},
          outcome: {},
          failures: [],
          unreachable: [],
          hosts: ['fw-edge-01'],
          stoppedEarly: false,
        },
      };
    });
    const run = await launch();
    await ex.start();
    await ended(run.id);
    await ex.stop();
    expect((await queue.get(run.id))?.state).toBe('succeeded');
    expect(await queue.view(run.id)).toMatchObject({ skippedTargets: ['nosuchhost'] });
  });

  it('fails with the reason when Ansible fails, and when the run cannot start', async () => {
    const { ex } = executor(async () => ({
      rc: 2,
      summary: {
        nodes: {},
        outcome: { 'fw-edge-01': 'open port' },
        failures: [],
        unreachable: [],
        hosts: ['fw-edge-01'],
        stoppedEarly: false,
      },
    }));
    const failed = await launch();
    await ex.start();
    await ended(failed.id);
    // AFS-147: how many hosts failed, then the exit code in words (AFS-170).
    expect(await queue.get(failed.id)).toMatchObject({
      state: 'failed',
      error: '1 of 1 host failed (Ansible ended with code 2: one or more hosts failed)',
    });
    await ex.stop();

    // Ansible ended well but wrote no events: nothing says what the flow did.
    const quiet = executor(async () => ({ rc: 0, error: 'The run produced no events' }));
    const noEvents = await launch();
    await quiet.ex.start();
    await ended(noEvents.id);
    await quiet.ex.stop();
    expect(await queue.get(noEvents.id)).toMatchObject({
      state: 'failed',
      error: expect.stringMatching(/^Ansible may have run, .*could not be recorded/),
    });

    const second = executor(async () => ({
      state: 'error',
      error: 'The run could not be started',
      rc: undefined,
    }));
    const notStarted = await launch();
    await second.ex.start();
    await ended(notStarted.id);
    await second.ex.stop();
    expect(await queue.get(notStarted.id)).toMatchObject({
      state: 'failed',
      error: 'The run could not be started',
    });
  });

  it('fails when its only host failed at a step although Ansible ended with 0 (AFS-208)', async () => {
    // A role a step includes is not found: the step's rescue routes the host to its open
    // failed_hosts port, but Ansible keeps the host failed, runs no later play on it (so the
    // outcome play never fails it) and ends with 0. The designer's summary of those events.
    const doc = parseYaml(HELLO) as FlowDocument;
    const { routes } = optionA.generate(doc, { source: 'hello.flow.yaml' });
    const facts = doc.nodes.find((n) => n.key === 'facts');
    const group = Object.entries(routes).find(
      ([, r]) => r.node === facts?.id && r.port === 'failed_hosts',
    )?.[0];
    expect(group && routes[group]?.fails).toBeTruthy();
    const event = (e: Record<string, unknown>) => JSON.stringify({ ts: 1, ...e });
    const events = [
      event({ event: 'play', name: '[facts] Read a few facts', node: facts?.id }),
      event({
        event: 'result',
        status: 'failed',
        host: 'fw-edge-01',
        task: '[facts] Apply role',
        node: facts?.id,
        msg: "The role 'motd' was not found",
      }),
      event({ event: 'result', status: 'ok', host: 'fw-edge-01', node: facts?.id, group }),
      event({ event: 'stats' }),
    ].join('\n');
    const { ex } = executor(async () => ({ rc: 0, summary: summarizeRun(events, routes) }));
    const run = await launch();
    await ex.start();
    await ended(run.id);
    await ex.stop();
    expect(await queue.get(run.id)).toMatchObject({
      state: 'failed',
      error: '1 of 1 host failed at Read a few facts',
      hosts: { total: 1, failed: 1 },
    });
  });

  it('AFS-587: a playbook of a run queued before it was held to its devices does not start', async () => {
    let started = 0;
    const { ex } = executor(async () => {
      started++;
      return { rc: 0 };
    });
    const run = await launch({}, wrapped);
    await database.db
      .updateTable('run')
      .set({ limit_hosts_json: null })
      .where('id', '=', run.id)
      .execute();
    await ex.start();
    await ended(run.id);
    await ex.stop();
    expect(started).toBe(0);
    expect(await queue.get(run.id)).toMatchObject({
      state: 'failed',
      error: expect.stringContaining('Its playbook did not start: run it again'),
    });
  });

  it('AFS-507: a host that a wrapped playbook changed is recorded as changed', async () => {
    const doc = parseYaml(WRAP) as FlowDocument;
    const step = doc.nodes.find((n) => n.impl?.kind === 'playbook')?.id as string;
    // As Ansible tells it: the playbook's own play names no step, only those it belongs to.
    const events = `${[
      { event: 'start', tells: true },
      { event: 'play', name: 'Set the banner', node: null, steps: [step] },
      { event: 'result', status: 'ok', host: 'fw-edge-01', task: 'Banner', changed: true },
      { event: 'result', status: 'ok', host: 'sw-edge-01', task: 'Banner', changed: false },
      { event: 'stats' },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n')}\n`;
    const { ex } = executor(async (request) => {
      const dir = join(runsDir(request.storage, request.doc.flow.id), request.id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'events.jsonl'), events);
      return { rc: 0, summary: summarizeRun(events, {}) };
    });
    const run = await launch({}, wrapped);
    await ex.start();
    await ended(run.id);
    await ex.stop();
    const view = (await queue.view(run.id)) as RunView;
    expect(view.summary?.changed).toEqual({ [step]: ['fw-edge-01'] });
  });

  it.each([
    // As Ansible answers a command in a check.
    ['a check that skips its commands', 'check', 'Command would have run if not in check mode'],
    ['a check whose tasks a when left out', 'check', undefined],
    ['a real run that skips every task', 'real', 'All items skipped'],
  ] as const)('AFS-509: %s', async (_what, mode, msg) => {
    const doc = parseYaml(WRAP) as FlowDocument;
    const step = doc.nodes.find((n) => n.impl?.kind === 'playbook')?.id as string;
    const events = `${[
      { event: 'start', tells: true },
      { event: 'play', name: 'Show the kernel', node: null, steps: [step] },
      { event: 'result', status: 'ok', host: 'fw-edge-01', task: 'Gathering Facts' },
      {
        event: 'result',
        status: 'skipped',
        host: 'fw-edge-01',
        task: 'uname',
        ...(msg ? { out: { msg } } : {}),
      },
      { event: 'stats' },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n')}\n`;
    const { ex } = executor(async (request) => {
      const dir = join(runsDir(request.storage, request.doc.flow.id), request.id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'events.jsonl'), events);
      return { rc: 0, summary: summarizeRun(events, {}) };
    });
    const run = await launch({ mode }, wrapped);
    await ex.start();
    await ended(run.id);
    await ex.stop();
    const record = await queue.get(run.id);
    const view = (await queue.view(run.id)) as RunView & { notChecked?: string[] };
    if (mode === 'check' && msg) {
      expect(record).toMatchObject({ state: 'succeeded' });
      expect(view.notChecked).toEqual(['fw-edge-01']);
    } else {
      // No task was for the device: still not a success.
      expect(record).toMatchObject({
        state: 'failed',
        error: expect.stringContaining('Nothing ran for this device: fw-edge-01'),
      });
      expect(view.notChecked).toBeUndefined();
    }
  });

  /** A run of `flow` whose Ansible wrote these events and ended with `rc`, as the queue keeps it. */
  const runOf = async (
    list: Record<string, unknown>[],
    {
      flow = HELLO,
      mode = 'real',
      rc = 0,
    }: { flow?: string; mode?: 'real' | 'check'; rc?: number } = {},
  ) => {
    const events = `${[{ event: 'start', tells: 2 }, ...list].map((e) => JSON.stringify(e)).join('\n')}\n`;
    const { routes } = optionA.generate(parseYaml(flow) as FlowDocument, { source: 'a.flow.yaml' });
    const { ex } = executor(async (request) => {
      const dir = join(runsDir(request.storage, request.doc.flow.id), request.id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'events.jsonl'), events);
      return { rc, summary: summarizeRun(events, routes) };
    });
    const run = await launch({ mode }, ...(flow === WRAP ? [wrapped] : []));
    await ex.start();
    await ended(run.id);
    await ex.stop();
    const view = (await queue.view(run.id)) as RunView & {
      notChecked?: string[];
      partlyChecked?: string[];
    };
    return { run: await queue.get(run.id), view };
  };
  const idIn = (flow: string, key: string) =>
    (parseYaml(flow) as FlowDocument).nodes.find((n) => n.key === key)?.id as string;
  const WORD = { msg: 'Command would have run if not in check mode' };

  it('a check that skips a command of the flow’s own steps says it learned nothing (AFD-559)', async () => {
    const node = idIn(HELLO, 'hello');
    const task = { event: 'result', node, action: 'ansible.builtin.shell' };
    const { run, view } = await runOf(
      [
        { event: 'play', name: '[hello] Hello', node },
        { ...task, status: 'ok', host: 'fw-edge-01', action: 'ansible.builtin.ping' },
        { ...task, status: 'skipped', host: 'fw-edge-01', out: WORD },
        { ...task, status: 'ok', host: 'fw-edge-02', action: 'ansible.builtin.file' },
        { ...task, status: 'skipped', host: 'fw-edge-02', out: WORD },
        // A condition of the author left these out: no word of Ansible's, or an open one.
        { ...task, status: 'skipped', host: 'fw-edge-03' },
        { ...task, status: 'skipped', host: 'fw-edge-04', out: { msg: 'All items skipped' } },
        { event: 'stats' },
      ],
      { mode: 'check' },
    );
    expect(run).toMatchObject({ state: 'succeeded' });
    expect(view.notChecked).toEqual(['fw-edge-01']);
    expect(view.partlyChecked).toEqual(['fw-edge-02']);
  });

  it.each([
    ['never answers again', undefined, 'failed'],
    ['answers only from the controller', 'ansible.builtin.debug', 'failed'],
    ['answers after its reboot', 'ansible.builtin.wait_for_connection', 'succeeded'],
  ])('a device lost under ignore_unreachable that %s (AFD-559)', async (_what, action, state) => {
    const step = idIn(WRAP, 'hello');
    const host = 'fw-edge-01';
    const { run } = await runOf(
      [
        { event: 'play', name: 'Upgrade', node: null, steps: [step] },
        { event: 'result', status: 'ok', host, task: 'firmware', action: 'ansible.builtin.copy' },
        {
          event: 'result',
          status: 'unreachable',
          host,
          task: 'reboot',
          action: 'ansible.builtin.shell',
        },
        ...(action ? [{ event: 'result', status: 'ok', host, task: 'then', action }] : []),
        { event: 'stats' },
      ],
      { flow: WRAP },
    );
    expect(run).toMatchObject({ state });
    if (state === 'failed') expect(run?.error).toContain('could not be reached: fw-edge-01');
  });

  it('a device Ansible gave up on is not said to have no task in the playbook (AFD-559)', async () => {
    const step = idIn(WRAP, 'hello');
    const { run, view } = await runOf(
      [
        { event: 'play', name: 'Upgrade', node: null, steps: [step] },
        {
          event: 'result',
          status: 'unreachable',
          host: 'sw-edge-01',
          task: 'copy',
          action: 'copy',
        },
        { event: 'stats' },
      ],
      { flow: WRAP, rc: 4 },
    );
    expect(view.summary?.outcome).toEqual({});
    expect(run).toMatchObject({
      state: 'failed',
      error: expect.stringMatching(/^1 of 1 host could not be reached: sw-edge-01/),
    });
  });

  it('fails when Ansible ended with 0 before hosts that failed reached an end (AFS-301)', async () => {
    // A role a step includes is not found: the step's rescue routes the host on through a wired
    // fail port (to a rollback), then Ansible gives up on the playbook and ends with 0. No later
    // play runs, the outcome play neither: the host is at no end of the flow.
    const doc = parseYaml(HELLO) as FlowDocument;
    const id = (key: string) => doc.nodes.find((n) => n.key === key)?.id as string;
    const msg = "The role 'motd' was not found";
    const summary = {
      nodes: { [id('ping')]: { ok_hosts: ['fw-edge-01'] } },
      outcome: {},
      failures: [],
      unreachable: [],
      hosts: ['fw-edge-01'],
      stoppedEarly: false,
      problems: {
        [id('facts')]: { 'fw-edge-01': { task: '[facts] Apply role', status: 'failed', msg } },
      },
    };
    const { ex } = executor(async () => ({ rc: 0, summary }) as never);
    const run = await launch();
    await ex.start();
    await ended(run.id);
    await ex.stop();
    expect(await queue.get(run.id)).toMatchObject({
      state: 'failed',
      error:
        '1 of 1 host failed at Read a few facts: Ansible ended the run before it reached an end of the flow',
      hosts: { total: 1, failed: 1 },
    });
  });

  it('a target host that failed inside and was rescued there does not fail the run (AFS-571)', () => {
    const at = (key: string, more: object = {}) => ({ id: key, key, type: 'task', ...more });
    const wire = (from: string, port: string, to: string) => ({
      from: { node: from, port },
      to: { node: to, port: 'in' },
    });
    /** `upgrade` works on fw-04 for the hosts that arrive; `install` fails there, `repair` helps. */
    const of = (settings: object, holder = 'upgrade') =>
      ({
        nodes: [
          at('start', { type: 'start' }),
          at('upgrade', {
            type: 'subflow',
            ...(holder === 'upgrade' ? { settings } : {}),
            subflow: {
              nodes: [
                at('install', holder === 'install' ? { settings } : {}),
                at('repair', holder === 'install' ? { settings } : {}),
              ],
              edges: [wire('install', 'failed_hosts', 'repair')],
            },
          }),
          at('done', { type: 'end' }),
        ],
        edges: [wire('start', 'ok_hosts', 'upgrade'), wire('upgrade', 'ok_hosts', 'done')],
      }) as unknown as FlowDocument;
    const target = { inventory_target: 'fw-04' };
    const failed = (host: string) => ({ [host]: { task: 't', status: 'failed' as const } });
    const summary = (nodes: RunSummary['nodes'], problems: RunSummary['problems']): RunSummary => ({
      nodes,
      problems,
      outcome: {},
      failures: [],
      unreachable: [],
      hosts: ['fw-01', 'fw-04'],
      stoppedEarly: false,
    });
    const install = failed('fw-04');
    // The hosts that arrived take the ports of each step, and those of a play's target their own.
    const together = { install: { failed_hosts: ['fw-01'] } };
    const own = { install: { failed_hosts: ['fw-04'] } };
    const on = { upgrade: { ok_hosts: ['fw-01'] } };
    const play = { ...target, target_mode: 'play' };
    expect(strandedHosts(of(target), summary({ ...together, ...on }, { install }))).toEqual([]);
    expect(
      strandedHosts(of(target, 'install'), summary({ ...together, ...on }, { install })),
    ).toEqual([]);
    for (const target_mode of ['play', 'job'])
      expect(
        strandedHosts(of({ ...target, target_mode }), summary({ ...own, ...on }, { install })),
      ).toEqual([]);
    // Ansible gave up in the repair: nothing went on behind it, and the run did not go well.
    for (const [doc, nodes] of [
      [of(target), together],
      [of(play), own],
    ] as const) {
      expect(strandedHosts(doc, summary(nodes, { install, repair: install }))).toEqual(['fw-04']);
      expect(strandedHosts(doc, summary(nodes, { repair: install }))).toEqual(['fw-04']);
    }
    expect(strandedHosts(of(play), summary(own, { install }))).toEqual(['fw-04']);
    // A host of the flow itself, and a step without a target.
    const flowHost = summary(on, { install: failed('fw-01'), upgrade: failed('fw-04') });
    expect(strandedHosts(of({}), flowHost)).toEqual(['fw-04']);
  });

  it('stops when someone cancels it, when it takes too long, and when the server stops', async () => {
    /** Ansible that runs until it is stopped. */
    const forever: Fake = (request) =>
      new Promise((resolve) => {
        request.signal?.addEventListener('abort', () =>
          resolve({ state: 'error', error: 'Stopped by the user', rc: undefined }),
        );
      });
    const a = executor(forever);
    const cancelled = await launch();
    await a.ex.start();
    await until(async () => !!(await queue.get(cancelled.id))?.startedAt);
    await queue.cancel(cancelled.id, 'omar');
    await ended(cancelled.id);
    // AFS-147: who stopped it (a login the server does not know is said as it is).
    expect(await queue.get(cancelled.id)).toMatchObject({
      state: 'cancelled',
      error: 'Stopped by omar',
      cancelledBy: 'omar',
    });
    await a.ex.stop();

    const b = executor(forever, { timeoutMs: 200 });
    const slow = await launch();
    await b.ex.start();
    await ended(slow.id);
    expect((await queue.get(slow.id))?.error).toMatch(/took longer than/);
    await b.ex.stop();

    const c = executor(forever);
    const cut = await launch();
    await c.ex.start();
    await until(async () => !!(await queue.get(cut.id))?.startedAt);
    await c.ex.stop();
    expect(await queue.get(cut.id)).toMatchObject({
      state: 'failed',
      error: 'The server stopped during the run',
    });
  });

  it('a stopped run names the step it was in; one whose steps had ended is not stopped (AFS-185)', async () => {
    const step = '01M6GPM99KC9TX091MCH61REQV';
    const summary = {
      nodes: {},
      outcome: {},
      failures: [],
      unreachable: [],
      hosts: ['fw-edge-01'],
      stoppedEarly: false,
    };
    // In a step when stopped: the view Ansible ends with names no running step.
    const midStep = executor(
      (request, hooks) =>
        new Promise((resolve) => {
          hooks.report({
            id: request.id,
            mode: 'real',
            state: 'running',
            startedAt: request.startedAt,
            summary: { ...summary, running: step },
          } as RunView);
          request.signal?.addEventListener('abort', () =>
            resolve({ state: 'error', error: 'Stopped by the user', rc: undefined, summary }),
          );
        }),
    );
    const cut = await launch();
    await midStep.ex.start();
    await until(async () => !!(await queue.get(cut.id))?.startedAt);
    await queue.cancel(cut.id, 'omar');
    await ended(cut.id);
    await midStep.ex.stop();
    // The output names who by name (a login the server does not know is said as it is).
    expect(readFileSync(midStep.ex.outputFile(cut.id), 'utf8')).toContain(
      'Stopped by omar during Read a few facts',
    );
    expect(await queue.get(cut.id)).toMatchObject({
      state: 'cancelled',
      error: 'Stopped by omar during Read a few facts',
    });
    expect(await queue.view(cut.id)).toMatchObject({ stoppedAt: step });

    // Ansible ended by itself, every host done, as the stop came: recorded as it ended.
    const late = executor(
      (request) =>
        new Promise((resolve) => {
          request.signal?.addEventListener('abort', () =>
            resolve({ state: 'done', rc: 0, summary }),
          );
        }),
    );
    const ran = await launch();
    await late.ex.start();
    await until(async () => !!(await queue.get(ran.id))?.startedAt);
    await queue.cancel(ran.id, 'omar');
    await ended(ran.id);
    await late.ex.stop();
    expect((await queue.get(ran.id))?.state).toBe('succeeded');
    expect(readFileSync(late.ex.outputFile(ran.id), 'utf8')).toContain(
      'Asked to stop after its steps had ended',
    );
  });

  it('keeps what the segments before an approval did in the summary shown as it goes on (AFS-465)', () => {
    const of = (step: string, changed?: string[]) => ({
      nodes: { [step]: { ok_hosts: ['fw-01'] } },
      outcome: {},
      failures: [],
      unreachable: [],
      hosts: ['fw-01'],
      stoppedEarly: false,
      timings: { [step]: { start: 1, end: 2 } },
      ...(changed ? { changed: { [step]: changed } } : {}),
    });
    // A run lost after its approval keeps this summary: its first step changed the host.
    expect(mergeSummaries(of('a', ['fw-01']), of('b', []))).toMatchObject({
      changed: { a: ['fw-01'], b: [] },
      timings: { a: { start: 1 }, b: { start: 1 } },
    });
    // A segment that does not say what changed leaves it unknown, never "nothing".
    expect(mergeSummaries(of('a'), of('b', [])).changed).toBeUndefined();
  });

  it('puts the work of the segment going on after the work before the approval (AFS-505)', () => {
    const of = (step: string, told: boolean) => ({
      nodes: { [step]: { ok_hosts: ['fw-01'] } },
      outcome: {},
      failures: [],
      unreachable: [],
      hosts: ['fw-01'],
      stoppedEarly: false,
      ...(told
        ? {
            work: {
              told: true as const,
              steps: { [step]: [{ hosts: ['fw-01'], first: 1, last: 4, did: true as const }] },
            },
          }
        : {}),
    });
    const { work } = mergeSummaries(of('change', true), of('verify', true));
    // Each segment counts from one: a check after the approval must not read as before the change.
    expect(work?.told).toBe(true);
    expect(work?.steps.verify?.[0]?.first).toBeGreaterThan(work?.steps.change?.[0]?.last ?? 99);
    // Without what the segments before did, this one's work alone would hide a change.
    expect(mergeSummaries(of('change', false), of('verify', true)).work).toBeUndefined();
  });

  it('says a run whose Ansible was killed ended in its step, whatever the exit code (AFS-462)', async () => {
    const ping = '01M6GPM979RJPCDJ0XFF22GBSV';
    const facts = '01M6GPM99KC9TX091MCH61REQV';
    /** Ansible as its events have it: past the ping, in the facts; `stats` is its last word. */
    const events = (...more: object[]) =>
      [
        { event: 'start', ts: 1 },
        { event: 'play', name: '[ping] Check the host answers', node: ping, ts: 1 },
        { event: 'host', host: 'fw-edge-01', node: ping, ts: 1 },
        { event: 'play', name: '[facts] Read a few facts', node: facts, ts: 3 },
        { event: 'host', host: 'fw-edge-01', node: facts, ts: 3 },
        ...more,
      ]
        .map((e) => JSON.stringify(e))
        .join('\n');
    let handled = false;
    const run = async (text: string, rc: number) => {
      const { ex } = executor(async (request, hooks) => {
        if (handled) hooks.log?.('fatal: [fw-edge-01]: FAILED! => {"cmd": "mkdir /srv/new"}');
        const dir = join(runsDir(request.storage, request.doc.flow.id), request.id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'events.jsonl'), text);
        return { rc, summary: summarizeRun(text, request.code.routes) };
      });
      const queued = await launch();
      await ex.start();
      await ended(queued.id);
      await ex.stop();
      return {
        run: await queue.get(queued.id),
        view: (await queue.view(queued.id)) as Record<string, unknown>,
      };
    };
    for (const [rc, why] of [
      [137, 'Ansible was killed (Ansible ended with code 137)'],
      [1, 'Ansible stopped on an error (Ansible ended with code 1)'],
    ] as const) {
      const killed = await run(events(), rc);
      expect(killed.run?.error).toBe(
        `${why}. It ended during Read a few facts, before its last word: devices may be part-way through a step`,
      );
      expect(killed.view).toMatchObject({ cutOff: true, stoppedAt: facts });
    }
    // AFS-571: it gave up before any task: nobody has to look at the devices.
    const early = await run(
      `${JSON.stringify({ event: 'start', ts: 1 })}\n${JSON.stringify({ event: 'play', name: 'x', node: ping, ts: 1 })}`,
      4,
    );
    expect(early.run?.error).toMatch(/\(Ansible ended with code 4\)\. No task ran on any device$/);
    // AFS-516: a failure the flow handled earlier is not why Ansible was killed.
    handled = true;
    const later = await run(events(), 137);
    expect(later.run?.error).toBe(
      'Ansible was killed (Ansible ended with code 137). It ended during Read a few facts, before its last word: devices may be part-way through a step',
    );
    handled = false;
    // AFS-516: the devices of batches that never started are kept; the controller is not one.
    const batch = { event: 'play_hosts', hosts: ['localhost', 'fw-edge-01', 'fw-edge-02'] };
    const rolling = await run(events(batch), 137);
    expect(rolling.view.neverReached).toEqual(['fw-edge-02']);
    expect((rolling.view.summary as { hosts: string[] }).hosts).toEqual(['fw-edge-01']);
    // Ansible that got to its end is not called cut off, also when it failed.
    const failed = await run(events({ event: 'stats', hosts: {}, ts: 5 }), 1);
    expect(failed.view.cutOff).toBeUndefined();
    expect(failed.view.stoppedAt).toBeUndefined();
  });

  it("a flow that has errors at the run's commit is not run", async () => {
    const broken = source.commit(
      { 'flows/hello.flow.yaml': HELLO.replace('type: host_list', 'type: hostlist') },
      'Broken',
    );
    await sync.sync(project.id);
    const { ex, seen } = executor(async () => ({ rc: 0 }));
    // Queued from a launch settled earlier: the flow changed after it.
    const run = await queue.enqueue(
      {
        operation: config,
        project: project.id,
        commit: broken,
        ref: 'main',
        flow: { file: 'flows/hello.flow.yaml', key: 'hello', name: 'Hello', version: 1 },
        mode: 'check',
        inputs: {},
        targets: [],
        credentials: [],
      },
      {},
      { id: 'u1', login: 'dana' },
    );
    await ex.start();
    await ended(run.id);
    await ex.stop();
    expect(seen).toHaveLength(0);
    expect((await queue.get(run.id))?.error).toMatch(/^The flow has errors/);
    source.commit({ 'flows/hello.flow.yaml': HELLO }, 'Fixed');
    await sync.sync(project.id);
  });

  it('AFS-499: does not start with a credential replaced after its launch; one that waited part-way goes on', async () => {
    const { ex, seen } = executor(async () => ({ rc: 0 }));
    const planned = async () => {
      const run = await launch();
      const c = await new LaunchConfigs(database.db, git).get(config);
      const prepared = await prepareLaunch({ db: database.db, git, sync }, c as never, {
        inputs: { api_token: 'input-S3CR3T' },
      });
      if (!prepared.ok) throw new Error('not ready');
      await keepPlan(database.db, run.id, planOf(prepared.launch, prepared.form));
      return run;
    };
    const same = await planned();
    const swapped = await planned();
    const partWay = await planned();
    await database.db
      .updateTable('run')
      .set({ state: 'cancelled' })
      .where('id', 'in', [swapped.id, partWay.id])
      .execute();
    await ex.start();
    await ended(same.id);
    expect((await queue.get(same.id))?.state).toBe('succeeded');
    await new Promise((r) => setTimeout(r, 5));
    await updateCredential(database.db, key, creds[1] as string, {
      secret: { password: 'become-S3CR3T' },
    });
    await database.db
      .updateTable('run')
      .set({ state: 'queued', started_at: new Date().toISOString() })
      .where('id', '=', partWay.id)
      .execute();
    await ended(partWay.id);
    expect((await queue.get(partWay.id))?.state).toBe('succeeded');
    const before = seen.length;
    await database.db
      .updateTable('run')
      .set({ state: 'queued' })
      .where('id', '=', swapped.id)
      .execute();
    await ended(swapped.id);
    await ex.stop();
    expect(await queue.get(swapped.id)).toMatchObject({
      state: 'failed',
      error: expect.stringMatching(
        /^Not started: the credential become was changed after this run was launched.*Nothing ran on any device/,
      ),
    });
    expect(seen).toHaveLength(before);
  });

  it('AFS-241: reads secrets from a provider as it starts, hides them, and fails before Ansible when it cannot', async () => {
    const VALUE = 'provider-S3CR3T-value';
    const server = createServer((req, res) => {
      if (req.url?.startsWith('/authn/')) res.writeHead(200).end('dG9rZW4=');
      else if (req.url === '/secrets/corp/variable/net%2Fswitches') res.writeHead(200).end(VALUE);
      else res.writeHead(404).end('Variable corp:variable:net/elsewhere not found');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const workspace = project.workspace;
    await createSecretProvider(database.db, key, {
      key: 'conjur-run',
      name: 'Conjur',
      kind: 'conjur',
      settings: { address, account: 'corp', login: 'host/afs', timeoutS: 3 },
      secret: { apiKey: 'api-key-fictional' },
      workspaces: [workspace],
    });
    const login = (name: string, variable: string) =>
      createCredential(database.db, key, workspace, {
        name,
        kind: 'login',
        fields: { username: 'netops' },
        secret: {},
        refs: { password: { provider: 'conjur-run', variable } },
      }).then((c) => c.id);
    const good = await login('from conjur', 'net/switches');
    const broken = await login('from conjur, gone', 'net/elsewhere');
    const commit = (await getProject(database.db, project.id))?.commit as string;
    const enqueue = (credential: string) =>
      queue.enqueue(
        {
          operation: config,
          project: project.id,
          commit,
          ref: 'main',
          flow: { file: 'flows/hello.flow.yaml', key: 'hello', name: 'Hello', version: 1 },
          mode: 'check',
          inputs: {},
          targets: [],
          credentials: [credential],
        },
        {},
        { id: 'u1', login: 'dana' },
      );
    try {
      let externalFile: unknown;
      const { ex, seen } = executor(async (request, hooks) => {
        // The engine finds the values read from providers in a file of their own.
        const env = request.env.kind === 'container' ? request.env : undefined;
        const mount = env?.mounts.find((m) => m.dest === '/afd-cred');
        if (mount)
          externalFile = JSON.parse(readFileSync(join(mount.src, 'external-secrets.json'), 'utf8'));
        expect(env?.options).toContain('AFD_EXTERNAL_SECRETS_FILE=/afd-cred/external-secrets.json');
        hooks.log?.(`a task said ${VALUE}`);
        return { rc: 0 };
      });
      const run = await enqueue(good);
      await ex.start();
      await ended(run.id);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.request.inputs).toMatchObject({ ansible_password: VALUE });
      expect(seen[0]?.request.inputs).not.toHaveProperty('afs_external_secrets');
      expect(externalFile).toEqual([VALUE]);
      const output = readFileSync(ex.outputFile(run.id), 'utf8');
      expect(output).toContain(
        'login "from conjur" as netops, password from CyberArk Conjur "Conjur"',
      );
      expect(output).not.toContain(VALUE);

      const failing = await enqueue(broken);
      await ended(failing.id);
      await ex.stop();
      // The run never reached Ansible; its words say no path.
      expect(seen).toHaveLength(1);
      expect(await queue.get(failing.id)).toMatchObject({
        state: 'failed',
        error:
          'Cannot read the credential "from conjur, gone" (password): CyberArk Conjur "Conjur" has no such variable, or this server may not read it (404)',
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('a key with a passphrase goes into an ssh-agent, the passphrase in no argument or file (AFS-66)', async () => {
    const db = database.db;
    const locked = await createCredential(db, key, project.workspace, {
      name: 'locked key',
      kind: 'ssh_key',
      fields: { username: 'netops' },
      secret: { privateKey: PRIVATE_KEY, passphrase: 'open sesame' },
    });
    const dir = join(root, 'x');
    const unlocked = await runCredentials(db, key, [locked.id], dir);
    // The container starts with the agent script, and gets the passphrase from the engine's
    // environment; Ansible is not pointed at the key file (the agent holds it).
    expect(unlocked.options).toEqual([
      '--entrypoint',
      '/afd-cred/agent',
      '-e',
      'AFS_SSH_PASSPHRASE',
    ]);
    expect(unlocked.processEnv).toEqual({ AFS_SSH_PASSPHRASE: 'open sesame' });
    expect(unlocked.secrets).toContain('open sesame');
    expect(unlocked.notes[0]).toMatch(/with its passphrase, through an ssh-agent/);
    const agent = readFileSync(join(dir, 'agent'), 'utf8');
    expect(agent).toContain('ssh-add /afd-cred/ssh_key');
    expect(agent).toContain('unset AFS_SSH_PASSPHRASE');
    expect(agent.trimEnd().endsWith('exec "$@"')).toBe(true);
    // Answers once: after a wrong passphrase ssh-add would ask forever.
    const askpass = readFileSync(join(dir, 'askpass'), 'utf8');
    expect(askpass).toContain('[ -e "$AFS_ASKPASS_ANSWERED" ] && exit 1');
    expect(askpass.trimEnd().endsWith('printf \'%s\\n\' "$AFS_SSH_PASSPHRASE"')).toBe(true);
    for (const name of ['agent', 'askpass', 'ssh_key'])
      expect(readFileSync(join(dir, name), 'utf8')).not.toContain('open sesame');
    await unlocked.cleanup();

    // A registry credential is found for the pull before the run.
    const registry = await createCredential(db, key, project.workspace, {
      name: 'private registry',
      kind: 'registry',
      fields: { host: 'registry.example.net', username: 'puller' },
      secret: { password: 'pull-S3CR3T' },
    });
    expect(await registrySignIn(db, key, [locked.id, registry.id])).toEqual({
      name: 'private registry',
      host: 'registry.example.net',
      username: 'puller',
      password: 'pull-S3CR3T',
    });
    expect(await registrySignIn(db, key, [locked.id])).toBeUndefined();
    const env = await runCredentials(db, key, [creds[3] as string], join(root, 'y'));
    expect(env).toMatchObject({
      options: [
        '-e',
        'NETBOX_TOKEN',
        '-e',
        'AFD_EXTERNAL_SECRETS_FILE=/afd-cred/external-secrets.json',
      ],
      processEnv: { NETBOX_TOKEN: 'env-S3CR3T-value' },
    });
    expect(env.secrets).toEqual(['env-S3CR3T-value']);
  });

  it("a credential's variables reach the run, and do not steer the server's own engine client (AFS-574)", async () => {
    // The engine's client as the server starts it, saying what it was given.
    const script = join(root, 'client.cjs');
    writeFileSync(
      script,
      `const args = process.argv.slice(2);
       const at = args.indexOf('--env-file');
       const file = at < 0 ? '' : require('node:fs').readFileSync(args[at + 1], 'utf8');
       console.log('CLIENT ' + JSON.stringify({ args, file, env: process.env }));`,
    );
    const said: { args: string[]; file: string; env: Record<string, string> }[] = [];
    const client: EngineCli = {
      start: (args, on, spec) => engineCli(process.execPath).start([script, ...args], on, spec),
      ask: async () => '',
    };
    const values = {
      DOCKER_HOST: 'tcp://192.0.2.66:2375',
      DOCKER_CONTEXT: 'elsewhere',
      CONTAINER_HOST: 'tcp://192.0.2.66:2376',
      https_proxy: 'http://proxy.example.net:3128',
      SITE_TOKEN: 'two\nlines',
      // The usual names of a team's own keys and files: many lines, as before.
      SSH_PRIVATE_KEY: '-----BEGIN KEY-----\nabc\n-----END KEY-----\n',
      GOOGLE_APPLICATION_CREDENTIALS_JSON: '{\n  "type": "service_account"\n}',
      SSH_KNOWN_HOSTS: 'sw-edge-01 ssh-ed25519 AAAA\nfw-01 ssh-ed25519 AAAB',
      SSL_CA_BUNDLE_PEM: 'one\ntwo',
      REGISTRY_CA: 'one\ntwo',
    };
    const given = await createCredential(database.db, key, project.workspace, {
      name: 'engine variables',
      kind: 'env',
      secret: values,
    });
    const { ex } = executor(
      async (request, hooks) => {
        const options = request.env.kind === 'container' ? request.env.options : [];
        const args = ['run', '--rm', ...options, 'img', 'sh', '-c', 'ansible-playbook x'];
        const going = await hooks.execute?.({ command: 'docker', args, env: {} }, {}, () => false);
        return { rc: (await going?.exit) ?? 1, state: 'done' };
      },
      {
        engine: {
          follow: (spec, env, _log, o) =>
            followContainer(
              spec,
              env,
              (line) => {
                if (line.startsWith('CLIENT ')) said.push(JSON.parse(line.slice(7)));
              },
              { ...o, cli: client },
            ),
        },
      },
    );
    const configs = new LaunchConfigs(database.db, git);
    const c = (await configs.get(config)) as NonNullable<Awaited<ReturnType<typeof configs.get>>>;
    const prepared = await prepareLaunch(
      { db: database.db, git, sync },
      { ...c, credentials: [given.id] },
      { inputs: { api_token: 'input-S3CR3T' } },
    );
    if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
    const run = await queue.enqueue(
      prepared.launch,
      withoutSecrets(prepared.launch, prepared.form.fields).inputs,
      { id: 'u1', login: 'dana' },
      'Hello',
    );
    await ex.start();
    await ended(run.id);
    await ex.stop();
    const [got] = said;
    // Each variable the container gets: by name from the client's environment, or from the file.
    const reaches = Object.keys(values).filter(
      (name) =>
        got?.file.split('\n').includes(`${name}=${values[name as keyof typeof values]}`) ||
        got?.args.some((a, i) => a === '-e' && got.args[i + 1] === name && got.env[name]),
    );
    expect(reaches).toEqual(Object.keys(values));
    for (const [name, value] of Object.entries(values))
      if (!value.includes('\n')) expect(got?.env[name], name).not.toBe(value);
    // In no argument, and the file is gone after.
    expect(got?.args.join(' ')).not.toContain('192.0.2.66');
    const file = got?.args[(got?.args.indexOf('--env-file') ?? 0) + 1] ?? '';
    expect(existsSync(file)).toBe(false);
  });

  it('a variable no run can be given is refused when saved and at launch, and a run that has it says so (AFS-574)', async () => {
    const db = database.db;
    const lines = { DOCKER_AUTH_CONFIG: '{\n"auths": {}\n}' };
    const save = (name: string, secret: Record<string, string>) =>
      createCredential(db, key, project.workspace, { name, kind: 'env', secret });
    await expect(save('new lines', lines)).rejects.toThrow(
      /DOCKER_AUTH_CONFIG has a value of more than one line.*another name/,
    );
    // One saved before the check.
    const old = await save('old lines', { DOCKER_AUTH_CONFIG: 'x', OTHER: 'other-S3CR3T' });
    await db
      .updateTable('credential')
      .set({
        secret_enc: seal(
          key,
          JSON.stringify({ ...lines, OTHER: 'other-S3CR3T' }),
          `credential:${old.id}`,
        ),
      })
      .where('id', '=', old.id)
      .execute();
    // It can still be renamed; its values given again are looked at.
    await updateCredential(db, key, old.id, { name: 'older lines' });
    await expect(updateCredential(db, key, old.id, { secret: lines })).rejects.toThrow(
      /more than one line/,
    );
    const configs = new LaunchConfigs(db, git);
    const c = (await configs.get(config)) as NonNullable<Awaited<ReturnType<typeof configs.get>>>;
    const launching = (deps: Partial<Parameters<typeof prepareLaunch>[0]>) =>
      prepareLaunch(
        { db, git, sync, ...deps },
        { ...c, credentials: [old.id] },
        { inputs: { api_token: 'input-S3CR3T' } },
      );
    const refused = await launching({ queue });
    expect(refused.ok ? [] : refused.problems).toEqual([
      {
        field: 'credentials',
        message: expect.stringMatching(/^The credential "older lines": DOCKER_AUTH_CONFIG has/),
      },
    ]);
    // Queued before the upgrade: the reason is the run's error and in its output, though the
    // designer's runner drops the words of what it could not start.
    const queued = await launching({});
    if (!queued.ok) throw new Error(JSON.stringify(queued.problems));
    const run = await queue.enqueue(
      queued.launch,
      withoutSecrets(queued.launch, queued.form.fields).inputs,
      { id: 'u1', login: 'dana' },
      'Hello',
    );
    const { ex } = executor(async (request, hooks) => {
      const options = request.env.kind === 'container' ? request.env.options : [];
      const args = ['run', '--rm', ...options, 'img', 'x'];
      try {
        await hooks.execute?.({ command: 'docker', args, env: {} }, {}, () => false);
      } catch {}
      return { state: 'error', error: 'The run could not be started', rc: undefined };
    });
    await ex.start();
    await ended(run.id);
    await ex.stop();
    const why = /^Not started: DOCKER_AUTH_CONFIG has a value of more than one line/;
    expect(await queue.get(run.id)).toMatchObject({
      state: 'failed',
      error: expect.stringMatching(why),
    });
    expect(readFileSync(ex.outputFile(run.id), 'utf8')).toContain('Not started: DOCKER_AUTH');
  });

  it("with rootless podman, the image's user is the server's (AFS-36)", () => {
    const ansible = { uid: 1000, gid: 1000 };
    expect(usernsOptions('podman', 999, ansible)).toEqual([
      '--userns',
      'keep-id:uid=1000,gid=1000',
    ]);
    // docker, a server that is root, an image that runs as root, an image not asked: nothing.
    expect(usernsOptions('docker', 999, ansible)).toEqual([]);
    expect(usernsOptions('podman', 0, ansible)).toEqual([]);
    expect(usernsOptions('podman', 999, { uid: 0, gid: 0 })).toEqual([]);
    expect(usernsOptions('podman', 999, undefined)).toEqual([]);
  });

  it('knows which registry an image comes from', () => {
    expect(registryOf('registry.example.net/ee/network:2.19')).toBe('registry.example.net');
    expect(registryOf('localhost:5000/ee:1')).toBe('localhost:5000');
    expect(registryOf('quay.io/ansible/awx-ee:24.6.1')).toBe('quay.io');
    expect(registryOf('ansible/ee:1')).toBe('docker.io');
    expect(registryOf('afd-ee:2.19')).toBe('docker.io');
  });

  describe('its container engine goes away (AFS-464)', () => {
    /** Ansible in the container of `engine`, as the designer's pipeline runs and stops it. */
    const contained: Fake = async (request, hooks) => {
      const spec = {
        command: 'docker',
        args: ['run', '--rm', 'img', 'sh', '-c', 'ansible-playbook x'],
      };
      const going = await hooks.execute?.(spec as never, {}, () => false);
      request.signal?.addEventListener('abort', () => going?.terminate());
      const rc = await going?.exit;
      return request.signal?.aborted
        ? { state: 'error', error: 'Stopped by the user', rc }
        : { rc, state: rc === undefined ? 'error' : 'done' };
    };
    const withEngine = (engine: FakeEngine, leaveMs?: number) =>
      executor(contained, {
        engine: {
          follow: (spec, env, log, o) =>
            followContainer(spec, env, log, { ...o, cli: engine, waits: [5] }),
          ...(leaveMs ? { leaveMs } : {}),
        },
      });
    const away = async (id: string) => (await queue.get(id))?.engineAway;

    it('is held, not ended, until the engine says how the container ended', async () => {
      const engine = new FakeEngine();
      engine.status = 'running';
      const { ex } = withEngine(engine);
      const run = await launch();
      await ex.start();
      await until(async () => engine.ran.length > 0);
      expect(engine.ran.join(' ')).toContain('--label afs.job=');
      engine.away = true;
      engine.cut();
      await until(async () => !!(await away(run.id)));
      expect((await queue.get(run.id))?.state).toBe('running');
      expect(readFileSync(ex.outputFile(run.id), 'utf8')).toContain('may still be running');
      engine.away = false;
      await until(async () => !(await away(run.id)));
      expect((await queue.get(run.id))?.state).toBe('running');
      engine.exits(0);
      await ended(run.id);
      // The end is the container's own: the client had said 125.
      expect(await queue.get(run.id)).toMatchObject({ state: 'succeeded' });
      await ex.stop();
    });

    it('given up on is lost at once, and its container goes when the engine is back (AFS-505)', async () => {
      const engine = new FakeEngine();
      engine.status = 'running';
      const { ex } = withEngine(engine);
      const run = await launch();
      await ex.start();
      await until(async () => engine.ran.length > 0);
      const dana = { login: 'dana', name: 'Dana Whitfield' };
      // The engine answers: Stop is the way to end it.
      expect(await queue.giveUp(run.id, dana)).toBe(false);
      engine.away = true;
      engine.cut();
      await until(async () => !!(await away(run.id)));
      expect(await queue.giveUp(run.id, dana)).toMatchObject({
        state: 'lost',
        lost: { reason: 'given-up', by: 'Dana Whitfield', engine: true },
        error: expect.stringMatching(
          /^Dana Whitfield gave up on it: the container engine .* did not answer since .*what it did since is not known/,
        ),
      });
      expect(await queue.activeCount(run.project)).toBe(0);
      expect(engine.status).toBe('running');
      engine.away = false;
      await until(async () => engine.status === 'none');
      await ex.stop();
      expect((await queue.get(run.id))?.state).toBe('lost');
    });

    it('is not said to have failed by a server that stops meanwhile', async () => {
      const engine = new FakeEngine();
      engine.status = 'running';
      const { ex } = withEngine(engine, 50);
      const run = await launch();
      await ex.start();
      await until(async () => engine.ran.length > 0);
      engine.away = true;
      engine.cut();
      await until(async () => !!(await away(run.id)));
      await ex.stop();
      expect((await queue.get(run.id))?.state).toBe('running');
      // Nobody holds it any more: it is lost, and what it did is not known.
      await queue.expire(new Date(Date.now() + 5 * 60_000));
      expect(await queue.get(run.id)).toMatchObject({
        state: 'lost',
        error: expect.stringContaining('what it did is not known'),
      });
    });

    it('that was away as the server started is asked again, and the queue says so (N2)', async () => {
      let there = false;
      const { ex, seen } = executor(async () => ({ rc: 0 }), {
        engine: { againMs: 20, find: async () => (there ? 'docker' : undefined) },
      });
      queue.builtInWaits = () => ex.notTaking;
      const run = await launch();
      const why = async () =>
        (await queue.queueView()).find((q) => q.run.id === run.id)?.reason ?? '';
      expect(await ex.start()).toBeUndefined();
      expect(await why()).toBe('server waits for its container engine, which does not answer');
      expect(ex.engineName).toBeUndefined();
      await new Promise((r) => setTimeout(r, 100));
      expect(seen).toHaveLength(0);
      there = true;
      await ended(run.id);
      expect((await queue.get(run.id))?.state).toBe('succeeded');
      expect(ex.notTaking).toBeUndefined();
      await ex.stop();
      queue.builtInWaits = undefined;
    });

    it('that does not say where the data folder is, is asked again before any run (N3)', async () => {
      let there = false;
      const { ex, seen } = executor(async () => ({ rc: 0 }), {
        engine: {
          againMs: 20,
          containerId: async () => 'c'.repeat(64),
          ask: async (args) => {
            if (!there) throw new Error('Cannot connect to the Docker daemon');
            return args[0] === 'inspect'
              ? JSON.stringify([{ Source: '/srv/volumes/afs', Destination: dataDir }])
              : '';
          },
        },
      });
      const run = await launch();
      lines.length = 0;
      await ex.start();
      await new Promise((r) => setTimeout(r, 150));
      expect(seen).toHaveLength(0);
      expect(ex.notTaking).toContain('does not answer everything');
      // Said once, with what is missing.
      expect(lines.filter((l) => l.includes("where the server's data folder is"))).toHaveLength(1);
      there = true;
      await ended(run.id);
      expect((await queue.get(run.id))?.state).toBe('succeeded');
      expect(lines.join('\n')).toContain('/srv/volumes/afs');
      await ex.stop();
    });

    it('says that nothing ran when the container was never started (N6)', async () => {
      const failsToStart: Fake = async (request, hooks) => ({
        ...(await contained(request, hooks)),
        error: 'The run produced no events',
      });
      const noWire = 'Cannot connect to the Docker daemon at unix:///s/docker.sock.\n';
      const broken = 'error during connect: unexpected EOF\n';
      for (const [status, code, words, said] of [
        // As Docker's client ends when there is no socket to connect to.
        ['none', 1, noWire, /^Not started: .* nothing ran on any device$/],
        ['created', 125, broken, /^Not started: .* nothing ran on any device$/],
        // It may have started and been removed since: not said to be nothing.
        ['none', 125, broken, /^Ansible may have run, /],
        // It ran and left no events.
        ['exited', 125, broken, /^Ansible may have run, /],
      ] as const) {
        const engine = new FakeEngine();
        const { ex } = executor(failsToStart, {
          engine: {
            follow: (spec, env, log, o) =>
              followContainer(spec, env, log, { ...o, cli: engine, waits: [5] }),
          },
        });
        const run = await launch();
        await ex.start();
        await until(async () => engine.ran.length > 0);
        engine.away = true;
        engine.status = status;
        engine.exitCode = 137;
        engine.cut(code, words);
        await until(async () => !!(await away(run.id)));
        engine.away = false;
        await ended(run.id);
        expect((await queue.get(run.id))?.error).toMatch(said);
        await ex.stop();
      }
    });

    it('keeps how far each device got when the server stops meanwhile (N7)', async () => {
      const engine = new FakeEngine();
      engine.status = 'running';
      const summary = (hosts: string[]) =>
        ({
          hosts,
          nodes: {},
          outcome: {},
          failures: [],
          unreachable: [],
          stoppedEarly: false,
        }) as const;
      let report: (hosts: string[]) => void = () => undefined;
      const { ex } = executor(
        async (request, hooks) => {
          report = (hosts) =>
            hooks.report({
              id: request.id,
              mode: request.mode,
              startedAt: request.startedAt,
              state: 'running',
              summary: summary(hosts),
            } as never);
          return contained(request, hooks);
        },
        {
          engine: {
            leaveMs: 50,
            follow: (spec, env, log, o) =>
              followContainer(spec, env, log, { ...o, cli: engine, waits: [5] }),
          },
        },
      );
      const run = await launch();
      await ex.start();
      await until(async () => engine.ran.length > 0);
      const hostsKept = async () =>
        ((await queue.view(run.id)) as RunView | undefined)?.summary?.hosts;
      // Kept on the way (a killed server says nothing more), and the newest as it leaves.
      report(['fw-01']);
      await until(async () => !!(await hostsKept()));
      report(['fw-01', 'fw-02', 'sw-edge-01']);
      // Nothing is said after it (a long step): it is kept a little later all the same.
      await until(async () => (await hostsKept())?.length === 3, 6_000);
      report(['fw-01', 'fw-02']);
      engine.away = true;
      engine.cut();
      await until(async () => !!(await away(run.id)));
      await ex.stop();
      await queue.expire(new Date(Date.now() + 5 * 60_000));
      expect((await queue.get(run.id))?.state).toBe('lost');
      expect(await hostsKept()).toEqual(['fw-01', 'fw-02']);
    });

    it('AFS-473: takes no run while its engine does not answer, and takes it when it does', async () => {
      let up = false;
      const { ex, seen } = executor(async () => ({ rc: 0 }), {
        engine: {
          againMs: 20,
          ask: async (args) => {
            if (args[0] === 'version' && !up) throw new Error('Cannot connect');
            return '';
          },
        },
      });
      const run = await launch();
      await ex.start();
      await until(async () => !!ex.notTaking);
      await new Promise((r) => setTimeout(r, 200));
      expect(seen).toHaveLength(0);
      expect((await queue.get(run.id))?.state).toBe('queued');
      expect(ex.notTaking).toBe('waits for its container engine, which does not answer');
      up = true;
      await ended(run.id);
      expect(ex.notTaking).toBeUndefined();
      await ex.stop();
    });

    it('takes no run until the containers a stopped server left are gone', async () => {
      let state = 'away' as 'away' | 'left' | 'gone';
      const { ex, seen } = executor(async () => ({ rc: 0 }), {
        engine: {
          againMs: 20,
          ask: async (args) => {
            if (state === 'away') throw new Error('Cannot connect to the Docker daemon');
            if (args[0] === 'rm' && state === 'left') state = 'gone';
            if (args[0] === 'inspect') return '{"id":"c0ffee","labels":{},"mounts":[]}';
            return args[0] === 'ps' && state !== 'gone' ? 'c0ffee' : '';
          },
        },
      });
      const run = await launch();
      let ready = false;
      void ex.ready.then(() => {
        ready = true;
      });
      await ex.start();
      await new Promise((r) => setTimeout(r, 200));
      expect(seen).toHaveLength(0);
      expect(ready).toBe(false);
      expect((await queue.get(run.id))?.state).toBe('queued');
      state = 'left';
      await ended(run.id);
      expect(ready).toBe(true);
      await ex.stop();
    });
  });

  describe('AFS-477: a server beside another one', () => {
    /** An engine with these containers, which a server's start asks and removes from. */
    const engineWith = (at: string, containers: { id: string; labels: object; from: string }[]) => {
      const there = new Map(containers.map((c) => [c.id, c]));
      return {
        there: () => [...there.keys()],
        options: {
          againMs: 20,
          containerId: async () => 'c'.repeat(64),
          ask: async (args: string[]) => {
            if (args[0] === 'ps') return [...there.keys()].join('\n');
            if (args[0] === 'rm') for (const id of args.slice(3)) there.delete(id);
            if (args[0] !== 'inspect') return '';
            if (args[2] === '{{json .Mounts}}')
              return JSON.stringify([{ Source: at, Destination: dataDir }]);
            return args
              .slice(3)
              .map((id) => {
                const c = there.get(id) as (typeof containers)[number];
                const mounts = [{ Source: c.from }];
                return JSON.stringify({ id, labels: c.labels, mounts });
              })
              .join('\n');
          },
        },
      };
    };

    it('removes what it left itself, never the containers of a copy with the same id', async () => {
      const engine = engineWith('/volumes/copy/_data', [
        // The original's: its data folder said by a label, and by the mounts (an older server).
        { id: 'a1', labels: { 'afs.data': '/volumes/afs/_data' }, from: '/volumes/afs/_data/x' },
        { id: 'a2', labels: {}, from: '/volumes/afs/_data/work/p/run-1' },
        // A folder whose name only begins the same.
        { id: 'a3', labels: {}, from: '/volumes/copy/_data-old/work' },
        { id: 'b1', labels: { 'afs.data': '/volumes/copy/_data' }, from: '/elsewhere' },
        { id: 'b2', labels: {}, from: '/volumes/copy/_data/work/p/run-2' },
      ]);
      const { ex, seen } = executor(async () => ({ rc: 0 }), { engine: engine.options });
      lines.length = 0;
      const run = await launch();
      await ex.start();
      await ended(run.id);
      expect(engine.there()).toEqual(['a1', 'a2', 'a3']);
      expect(lines.join('\n')).toContain('work in another data folder');
      // Its own containers say which folder they work in.
      const env = seen[0]?.request.env as { options: string[] };
      expect(env.options).toContain('afs.data=/volumes/copy/_data');
      await ex.stop();
    });

    it('on the same data folder takes no run and removes nothing until the other has stopped', async () => {
      const first = executor(async () => ({ rc: 0 }), { engine: { ask: async () => '' } });
      await first.ex.start();
      const engine = engineWith('/volumes/afs/_data', [
        { id: 'a1', labels: { 'afs.data': '/volumes/afs/_data' }, from: '/volumes/afs/_data/x' },
      ]);
      const files = join(dataDir, 'work', project.id, 'run-going');
      mkdirSync(files, { recursive: true });
      const second = executor(async () => ({ rc: 0 }), { engine: engine.options });
      await second.ex.start();
      await new Promise((r) => setTimeout(r, 100));
      expect(second.ex.notTaking).toBe('takes no runs: another server runs on its data folder');
      expect(engine.there()).toEqual(['a1']);
      expect(existsSync(files)).toBe(true);
      await first.ex.stop();
      const run = await launch();
      await ended(run.id);
      expect(second.seen).toHaveLength(1);
      expect(engine.there()).toEqual([]);
      await second.ex.stop();
    });

    it('a folder a killed server held is free at once', async () => {
      mkdirSync(dataDir, { recursive: true });
      const hold = new FolderHold(dataDir);
      expect(await hold.take()).toEqual({ state: 'held' });
      expect(await new FolderHold(dataDir).take()).toEqual({ state: 'taken' });
      await hold.release();
      // What a killed process leaves: the socket's file, and nobody behind it.
      if (process.platform !== 'win32') {
        const script = `require('node:net').createServer().listen(${JSON.stringify(join(dataDir, 'server.sock'))}, () => process.kill(process.pid, 'SIGKILL'))`;
        spawnSync(process.execPath, ['-e', script]);
        expect(existsSync(join(dataDir, 'server.sock'))).toBe(true);
      }
      const next = new FolderHold(dataDir);
      expect(await next.take()).toEqual({ state: 'held' });
      await next.release();
    });
  });

  it('AFS-499: a run that ends while the database takes nothing keeps its real end, and is not lost', async () => {
    const readOnly = (on: boolean) =>
      sql.raw(`PRAGMA query_only = ${on ? 'ON' : 'OFF'}`).execute(database.db);
    const { ex } = executor(async () => {
      await readOnly(true);
      return { rc: 0 };
    });
    lines.length = 0;
    const run = await launch();
    try {
      await ex.start();
      await until(async () => lines.join('').includes('The database does not take what a run did'));
      expect((await queue.get(run.id))?.state).toBe('running');
    } finally {
      await readOnly(false);
      // The first thing the server does then: look for leases that ran out meanwhile.
      await queue.expire(new Date(Date.now() + 60 * 60_000));
    }
    await ended(run.id);
    expect(await queue.get(run.id)).toMatchObject({ state: 'succeeded' });
    expect(lines.join('')).not.toContain('A run failed before Ansible ran');
    // It is let go: a run nothing here has in hand is lost as before.
    await until(async () => queue.inHand.size === 0);
    await ex.stop();
  });

  it('AFS-499: tells a database that is away from an error of what was asked', async () => {
    for (const e of [
      Object.assign(new Error('x'), { code: '57P01' }),
      Object.assign(new Error('x'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('x'), { errcode: 13 }),
      new Error('Connection terminated unexpectedly'),
      new Error('x', { cause: Object.assign(new Error('y'), { code: '53100' }) }),
    ])
      expect(isOutage(e)).toBe(true);
    for (const e of [
      Object.assign(new Error('duplicate key'), { code: '23505' }),
      Object.assign(new Error('UNIQUE constraint failed'), { errcode: 2067 }),
      new Error('No such run'),
      undefined,
    ])
      expect(isOutage(e)).toBe(false);
  });

  it('AFS-479: a full disk fails the run that starts, and not the server or the run going', async () => {
    let release: () => void = () => undefined;
    const going = new Promise<void>((done) => {
      release = done;
    });
    const { ex, seen } = executor(async () => {
      await going;
      return { rc: 0 };
    });
    const first = await launch();
    await ex.start();
    await until(async () => seen.length === 1);
    // The next run's output cannot be written: as on a full disk, an error of its stream.
    const second = await launch();
    lines.length = 0;
    mkdirSync(ex.outputFile(second.id), { recursive: true });
    await ended(second.id);
    const run = await queue.get(second.id);
    expect(run?.state).toBe('failed');
    expect(run?.error).toMatch(/^Not started: .*nothing ran on any device\. Make room/);
    expect(seen).toHaveLength(1);
    expect(lines.join('\n')).toContain('output cannot be written');
    release();
    await ended(first.id);
    expect((await queue.get(first.id))?.state).toBe('succeeded');
    await ex.stop();
  });

  it('AFS-479: a run going on writes its output again once there is room, and says what is missing', async () => {
    mkdirSync(dataDir, { recursive: true });
    const file = join(dataDir, 'run.log');
    let full = false;
    const said: string[] = [];
    const out = new OutputFile(file, {
      againMs: 0,
      onFailed: (e) => said.push(e.message),
      open: ((path: string, o: object) => {
        const stream = createWriteStream(path, o);
        const write = stream._write.bind(stream);
        // One write at a time, so each meets the full disk.
        stream._writev = undefined;
        stream._write = (chunk, encoding, done) =>
          full
            ? done(Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' }))
            : write(chunk, encoding, done);
        return stream;
      }) as typeof createWriteStream,
    });
    out.write('one\n');
    expect(await out.problem()).toBeUndefined();
    full = true;
    out.write('two\n');
    expect(await out.problem()).toBe('the disk of the data folder is full');
    out.write('three\n');
    await out.problem();
    full = false;
    out.write('four\n');
    expect(await out.problem()).toBeUndefined();
    await out.end();
    const kept = readFileSync(file, 'utf8');
    expect(kept).toMatch(/^one\n\n-- output is missing here: .*is full\) --\nfour\n$/);
    expect(said).toHaveLength(1);
  });

  it('AFS-480: an engine that goes is seen, runs wait for it, and go on when it is back', async () => {
    let there = true;
    const { ex, seen } = executor(async () => ({ rc: 0 }), {
      engine: { watchMs: 20, find: async () => (there ? 'docker' : undefined) },
    });
    queue.builtInWaits = () => ex.notTaking;
    await ex.start();
    expect(ex.engineName).toBe('docker');
    there = false;
    // The last answer is taken for a moment: the look at the engine comes after it.
    await until(async () => ex.engineName === undefined);
    const run = await launch();
    await new Promise((r) => setTimeout(r, 200));
    expect(seen).toHaveLength(0);
    expect((await queue.queueView()).find((q) => q.run.id === run.id)?.reason).toBe(
      'server waits for its container engine, which does not answer',
    );
    there = true;
    await ended(run.id);
    expect((await queue.get(run.id))?.state).toBe('succeeded');
    expect(ex.engineName).toBe('docker');
    expect(ex.notTaking).toBeUndefined();
    await ex.stop();
    queue.builtInWaits = undefined;
  });

  it('takes nothing without a container engine, and clears what a stopped server left', async () => {
    const log = createLogger({ level: 'debug', format: 'json', write: (l) => lines.push(l) });
    const off = new Executor(
      { db: database.db, git, sync, queue, key, log },
      { dataDir, engine: 'off', image: 'x', worker: 'w', slots: 1, timeoutMs: 1000 },
    );
    expect(await off.start()).toBeUndefined();
    expect(lines.join('\n')).toContain('No container engine answers');
    await off.stop();

    const left = join(dataDir, 'work', project.id, 'run-left-over');
    mkdirSync(left, { recursive: true });
    writeFileSync(join(left, 'x'), 'x');
    const { ex } = executor(async () => ({ rc: 0 }));
    await ex.start();
    await ex.stop();
    expect(existsSync(left)).toBe(false);
  });
});

describe('the generated folder', () => {
  it('is made fresh beside the flow, replacing what the commit had there', async () => {
    const dir = join(root, 'gen');
    mkdirSync(join(dir, 'flows', 'generated'), { recursive: true });
    writeFileSync(join(dir, 'flows', 'generated', 'old.yml'), 'hand edited');
    const code = {
      ok: true,
      files: [{ name: 'hello.yml', text: '- hosts: all\n', level: 'root' }],
      findings: [],
      routes: {},
      plays: {},
    };
    expect(await writeGenerated(dir, 'flows/hello.flow.yaml', code)).toBe(
      'flows/generated/hello.yml',
    );
    expect(readdirSync(join(dir, 'flows', 'generated'))).toEqual(['hello.yml']);
    await expect(
      writeGenerated(dir, 'flows/hello.flow.yaml', {
        ...code,
        files: [{ name: '../x.yml', text: '', level: 'root' }],
      }),
    ).rejects.toThrow(/Not a generated file name/);
    expect(statSync(join(dir, 'flows')).isDirectory()).toBe(true);
  });
});

describe('a workspace inventory (AFS-424)', () => {
  it("is a file of the run's folder while Ansible runs, gone after", async () => {
    const kept = await new WorkspaceInventories(database.db).create(
      (await database.db.selectFrom('workspace').select('id').executeTakeFirstOrThrow()).id,
      { name: `Lab ${n}`, text: 'all:\n  hosts:\n    fw-edge-01: {}\n' },
      'dana',
    );
    await database.db
      .updateTable('launch_config')
      .set({ inventory_id: kept.id })
      .where('id', '=', config)
      .execute();
    let during: string | undefined;
    let file = '';
    const { ex, seen } = executor(async (request, hooks) => {
      const dir = join(runsDir(request.storage, request.doc.flow.id), request.id);
      // The designer's runner makes the run's folder before it starts the process.
      mkdirSync(dir, { recursive: true });
      file = join(dir, 'inventory.yml');
      const started = await hooks.execute?.(
        { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 300)'], env: {} } as never,
        {},
        () => false,
      );
      during = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
      await started?.exit;
      return { rc: 0 };
    });
    try {
      const run = await launch();
      await ex.start();
      await ended(run.id);
      await ex.stop();
    } finally {
      await database.db
        .updateTable('launch_config')
        .set({ inventory_id: null })
        .where('id', '=', config)
        .execute();
    }
    expect(seen[0]?.request.inventory).toBe(`${CONTAINER.run}/inventory.yml`);
    expect(during).toContain('fw-edge-01');
    expect(existsSync(file)).toBe(false);
  });
});

describe('hosts typed at launch (AFS-427)', () => {
  it('are a second inventory source beside the workspace inventory, in its group', async () => {
    const kept = await new WorkspaceInventories(database.db).create(
      (await database.db.selectFrom('workspace').select('id').executeTakeFirstOrThrow()).id,
      {
        name: `Typed ${n}`,
        text: 'all:\n  children:\n    edge:\n      hosts:\n        sw-edge-01: {}\n',
      },
      'dana',
    );
    await database.db
      .updateTable('launch_config')
      .set({ inventory_id: kept.id })
      .where('id', '=', config)
      .execute();
    let typed: string | undefined;
    const out = join(mkdtempSync(join(tmpdir(), 'afs-typed-')), 'inventory-env');
    const { ex, seen } = executor(async (request, hooks) => {
      const dir = join(runsDir(request.storage, request.doc.flow.id), request.id);
      mkdirSync(dir, { recursive: true });
      // What Ansible would be given: the sources in its environment, the typed hosts' file.
      const started = await hooks.execute?.(
        {
          command: process.execPath,
          args: [
            '-e',
            `require('fs').writeFileSync(${JSON.stringify(out)}, process.env.ANSIBLE_INVENTORY || '')`,
          ],
          env: {},
        } as never,
        {},
        () => false,
      );
      const file = join(dir, 'typed-hosts.yml');
      typed = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
      await started?.exit;
      return { rc: 0 };
    });
    try {
      const run = await launch({
        mode: 'check',
        typedHosts: { hosts: ['192.0.2.50'], group: 'edge' },
      });
      expect(run.typedHosts).toEqual({ hosts: ['192.0.2.50'], group: 'edge' });
      await ex.start();
      await ended(run.id);
      await ex.stop();
    } finally {
      await database.db
        .updateTable('launch_config')
        .set({ inventory_id: null })
        .where('id', '=', config)
        .execute();
    }
    // One `-i` only for the designer: both sources go in ANSIBLE_INVENTORY, and the run names none.
    expect(seen[0]?.request.inventory).toBeUndefined();
    expect(readFileSync(out, 'utf8')).toBe(
      `${CONTAINER.run}/inventory.yml,${CONTAINER.run}/typed-hosts.yml`,
    );
    const { model } = await modelOfText(typed as string);
    expect(model.groups.find((g) => g.name === 'edge')?.hosts).toEqual(['192.0.2.50']);
  });
});
