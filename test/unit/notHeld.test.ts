// AFS-492: a commit with submodules or Git LFS files names files the server does not have. A run
// of it is refused with their paths, never started without them; a path the repository marks
// export-ignore is no part of a run, and is not in the run's files either.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { prepareLaunch } from '../../src/server/launch/prepare';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { Executor } from '../../src/server/runs/executor';
import { RunQueue } from '../../src/server/runs/queue';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { WorkerJobs } from '../../src/server/workers/jobs';
import { type TestRepo, testRepo } from './helpers/repo';

const root = mkdtempSync(join(tmpdir(), 'afs-notheld-'));
const HELLO = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const pointer = (size: number) =>
  `version https://git-lfs.github.com/spec/v1\noid sha256:${'4d7a'.repeat(16)}\nsize ${size}\n`;

describe('files a commit names and the server has not (AFS-492)', () => {
  let database: Database;
  let git: Git;
  let sync: ProjectSync;
  let source: TestRepo;
  let app: ReturnType<typeof buildApp>;
  let project: string;
  let operation: string;
  const log = createLogger({ level: 'silent', format: 'json', write: () => undefined });

  /** A submodule as a clone without --recurse-submodules has it: a commit in the tree. */
  const submodule = (path: string) => {
    mkdirSync(join(source.dir, path), { recursive: true });
    execFileSync(
      'git',
      ['update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},${path}`],
      { cwd: source.dir },
    );
  };
  const launch = async () => {
    const config = await new LaunchConfigs(database.db, git).get(operation);
    if (!config) throw new Error('no operation');
    return prepareLaunch({ db: database.db, git, sync }, config, {});
  };
  const refusal = async () => {
    const prepared = await launch();
    return prepared.ok ? undefined : prepared.problems[0]?.message;
  };

  beforeAll(async () => {
    database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    await migrate(database.db as never);
    git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
    sync = new ProjectSync(database.db, git, log);
    source = testRepo({
      'hello.flow.yaml': HELLO,
      'hosts.yaml': 'all:\n  hosts:\n    fw-edge-01: {}\n',
      // About LFS, not a pointer: as long as one, and with its first line.
      'notes.md': `A pointer starts like this:\n${pointer(5)}`,
    });
    const ws = await createWorkspace(database.db, { key: 'net', name: 'Network' });
    project = (
      await createProject(
        database.db,
        ws.id,
        { key: 'edge', name: 'Edge', gitUrl: source.dir, pollSeconds: 0 },
        true,
      )
    ).id;
    await sync.sync(project);
    operation = (
      await new LaunchConfigs(database.db, git).create(project, {
        name: 'Hello',
        flowFile: 'hello.flow.yaml',
        inventory: 'hosts.yaml',
        inputs: { devices: ['fw-edge-01'] },
      })
    ).id;
    app = buildApp({
      log,
      database,
      instance: 'test',
      projects: { git, sync, allowLocal: true },
    });
    await createUser(database.db, {
      login: 'dana',
      name: 'Dana Whitfield',
      password: 'correct horse battery staple',
      admin: true,
    });
  });
  afterAll(async () => {
    await sync?.stop();
    await app?.close();
    await database?.close();
    source?.remove();
    rmSync(root, { recursive: true, force: true });
  });

  it('a repository that holds all of its files runs', async () => {
    expect((await launch()).ok).toBe(true);
  });

  it('a submodule is refused by its path, and the project and Files say so', async () => {
    submodule('roles/edge_base');
    source.commit({});
    expect(await refusal()).toContain('the submodule roles/edge_base');

    const signedIn = await app.inject({
      method: 'POST',
      url: '/api/v2/session',
      payload: { login: 'dana', password: 'correct horse battery staple' },
    });
    const cookie = /afs_session=[^;]*/.exec(
      [signedIn.headers['set-cookie']].flat().join(';'),
    )?.[0] as string;
    for (const url of [`/api/v2/projects/${project}`, `/api/v2/projects/${project}/files`])
      expect((await app.inject({ url, headers: { cookie } })).json().missingFiles).toContain(
        'roles/edge_base',
      );
    const list = await app.inject({ url: '/api/v2/workspaces/net/projects', headers: { cookie } });
    expect(list.json()[0]?.missingFiles).toContain('roles/edge_base');
  });

  it('an LFS pointer is refused by its path, beside the submodule', async () => {
    source.commit({ 'firmware/fw 1.bin': pointer(73400320), 'firmware/fw2.bin': pointer(9) });
    const why = await refusal();
    expect(why).toContain('the submodule roles/edge_base');
    expect(why).toContain('the Git LFS files firmware/fw 1.bin, firmware/fw2.bin');
    expect(why).not.toContain('notes.md');
  });

  it('paths marked export-ignore do not stop a run, and are not in its files', async () => {
    source.commit({ '.gitattributes': 'roles/edge_base export-ignore\n' });
    // The other two still do.
    expect(await refusal()).toMatch(/^The server does not have the Git LFS files firmware/);
    const commit = source.commit({
      '.gitattributes': 'roles/edge_base export-ignore\nfirmware export-ignore\n',
    });
    expect((await launch()).ok).toBe(true);
    const dir = join(root, 'checkout');
    // Twice: the project's lasting folder is brought to a commit again and again.
    for (let i = 0; i < 2; i++) {
      await git.checkout(project, commit, dir);
      expect(existsSync(join(dir, 'hello.flow.yaml'))).toBe(true);
      expect(existsSync(join(dir, 'roles/edge_base'))).toBe(false);
      expect(existsSync(join(dir, 'firmware/fw2.bin'))).toBe(false);
    }
  });

  it('a run already in the queue ends as failed, on the built-in worker and on a remote one', async () => {
    const ready = await launch();
    if (!ready.ok) throw new Error('not ready');
    const commit = source.commit({ '.gitattributes': '' });
    await sync.sync(project);
    const queue = new RunQueue(database.db, 'sqlite', key);
    const enqueue = () =>
      queue.enqueue(
        { ...ready.launch, commit },
        ready.launch.inputs,
        { id: 'u1', login: 'dana' },
        'Hello',
      );
    const run = await enqueue();
    let ran = 0;
    const executor = new Executor(
      { db: database.db, git, sync, queue, key, log },
      {
        dataDir: join(root, 'data'),
        engine: 'docker',
        image: 'afd-ee:2.19',
        worker: 'server',
        slots: 1,
        timeoutMs: 60_000,
        pollMs: 20,
        runner: async () => {
          ran++;
          return { state: 'done', rc: 0 } as never;
        },
      },
    );
    await executor.start();
    await expect
      .poll(async () => (await queue.get(run.id))?.state, { timeout: 10_000 })
      .toBe('failed');
    await executor.stop();
    expect(ran).toBe(0);
    expect((await queue.get(run.id))?.error).toContain('the submodule roles/edge_base');

    // A remote worker is not handed the job. (Its claim is the queue's, played here.)
    const next = await enqueue();
    const jobs = new WorkerJobs({
      db: database.db,
      git,
      log,
      outputFile: () => join(root, 'out.txt'),
      defaultImage: async () => 'afd-ee:2.19',
      queue: {
        claim: () => queue.claim('worker:edge-1'),
        finish: queue.finish.bind(queue),
      },
    } as never);
    expect(await jobs.claim({ id: 'w1', name: 'edge-1' } as never)).toBeUndefined();
    const ended = await queue.get(next.id);
    expect(ended?.state).toBe('failed');
    expect(ended?.error).toContain('the submodule roles/edge_base');
  });
});
