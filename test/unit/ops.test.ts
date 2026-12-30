// Operations (AFS-37): a backup taken while the server could run, restored into a new data folder
// on SQLite and on PostgreSQL (when AFS_TEST_POSTGRES_URL is set); /metrics behind its token;
// /readyz check by check.
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/server/app';
import { createUser } from '../../src/server/auth/users';
import { type Config, loadConfig } from '../../src/server/config';
import { openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { instanceId } from '../../src/server/db/settings';
import { createLogger } from '../../src/server/log';
import { backup, readManifest, restore } from '../../src/server/ops/backup';
import { readiness } from '../../src/server/ops/health';
import { Metrics } from '../../src/server/ops/metrics';
import { createProject, createWorkspace } from '../../src/server/projects/store';
import { RunQueue } from '../../src/server/runs/queue';
import { createCredential, reveal } from '../../src/server/secrets/credentials';
import { loadMasterKey } from '../../src/server/secrets/masterKey';
import { startServer } from '../../src/server/serve';

/** AFS-499: the disk is full once part of the archive is written. */
const full = vi.hoisted(() => ({ on: false }));
vi.mock('tar', async (original) => {
  const tar = await original<typeof import('tar')>();
  const create = async (o: { file: string }, files: string[]) => {
    if (!full.on) return tar.create(o, files);
    writeFileSync(o.file, 'part of it');
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  };
  return { ...tar, create };
});

/** AFS-524: the disk takes a file's name and not its text. */
const noText = vi.hoisted(() => ({ on: false }));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  const writeFile = async (...args: Parameters<typeof fs.writeFile>) => {
    if (!noText.on) return fs.writeFile(...args);
    await fs.writeFile(args[0], '');
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  };
  return { ...fs, writeFile };
});

const root = mkdtempSync(join(tmpdir(), 'afs-ops-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
const configOf = (dir: string, database?: string): Config =>
  loadConfig({ AFS_DATA_DIR: dir, ...(database ? { AFS_DATABASE_URL: database } : {}) });

/** A data folder with a person, a workspace, a sealed credential, a repository and a certificate. */
async function server(dir: string) {
  const config = configOf(dir);
  mkdirSync(dir, { recursive: true });
  const key = loadMasterKey(config);
  const database = openDatabase(config.database);
  await migrate(database.db as never);
  await createUser(database.db, {
    login: 'dana',
    name: 'Dana Whitfield',
    password: 'correct horse battery staple',
    admin: true,
  });
  const ws = await createWorkspace(database.db, { key: 'net', name: 'Network' });
  const cred = await createCredential(database.db, key, ws.id, {
    name: 'edge login',
    kind: 'login',
    fields: { username: 'netops' },
    secret: { password: 'S3cr3t-edge' },
  });
  await database.close();
  mkdirSync(join(dir, 'repos', 'p1.git', 'refs'), { recursive: true });
  writeFileSync(join(dir, 'repos', 'p1.git', 'HEAD'), 'ref: refs/heads/main\n');
  mkdirSync(join(dir, 'tls'), { recursive: true });
  writeFileSync(join(dir, 'tls', 'server.crt'), 'certificate\n');
  // Made again by the server: not in a backup.
  mkdirSync(join(dir, 'work', 'p1', 'branch'), { recursive: true });
  writeFileSync(join(dir, 'work', 'p1', 'branch', 'x'), 'checkout\n');
  return { config, key, credential: cred.id };
}

const postgres = process.env.AFS_TEST_POSTGRES_URL;

describe('backup and restore', () => {
  it('a backup restores into a new data folder; the key is its own matter', async () => {
    const from = join(root, 'from');
    const { config, key, credential } = await server(from);
    const file = join(root, 'b1.tar.gz');
    const { manifest } = await backup(config, file);
    expect(manifest).toMatchObject({
      format: 1,
      database: 'sqlite',
      keyId: key.id,
      withKey: false,
    });
    expect(manifest.folders.sort()).toEqual(['repos', 'tls']);
    // References first: a credential after its workspace, a member after its group.
    const order = manifest.tables.map((t) => t.name);
    expect(order.indexOf('workspace')).toBeLessThan(order.indexOf('credential'));
    expect(manifest.tables.find((t) => t.name === 'user_account')?.rows).toBe(1);
    expect((await readManifest(file)).createdAt).toBe(manifest.createdAt);
    // The staging folder is gone, and the backup holds no key.
    expect(existsSync(join(from, '.afs-backup'))).toBe(false);
    await expect(backup(config, file)).rejects.toThrow(/is there already/);

    // A new data folder without the key: refused, saying which key.
    const to = join(root, 'to');
    mkdirSync(to, { recursive: true });
    await expect(restore(configOf(to), file)).rejects.toThrow(
      new RegExp(`sealed with the master key ${key.id}`),
    );

    // With the key in place: everything back, the credential opens.
    cpSync(join(from, 'master.key'), join(to, 'master.key'));
    const done = await restore(configOf(to), file);
    expect(done.rows).toBe(manifest.tables.reduce((n, t) => n + t.rows, 0));
    expect(readFileSync(join(to, 'repos', 'p1.git', 'HEAD'), 'utf8')).toContain('main');
    expect(existsSync(join(to, 'tls', 'server.crt'))).toBe(true);
    expect(existsSync(join(to, 'work'))).toBe(false);
    expect(existsSync(join(to, '.afs-backup'))).toBe(false);
    const database = openDatabase(configOf(to).database);
    const opened = await reveal(database.db, loadMasterKey(configOf(to), false), credential);
    expect(opened?.secret.password).toBe('S3cr3t-edge');
    await database.close();

    // Again: the data is there now.
    await expect(restore(configOf(to), file)).rejects.toThrow(/database has data/);
    await expect(restore(configOf(to), file, { force: false })).rejects.toThrow();
    const again = await restore(configOf(to), file, { force: true });
    expect(again.rows).toBe(done.rows);
  });

  it('takes every row once of a table longer than one page, with rows gone in between', async () => {
    const from = join(root, 'long');
    const { config } = await server(from);
    const database = openDatabase(config.database);
    const row = (n: number) => ({
      id: `e-${String((n * 7919) % 2600).padStart(5, '0')}`,
      at: '2026-11-13T12:00:00.000Z',
      actor_id: null,
      actor_login: 'dana',
      token_id: null,
      source: 'ui',
      action: 'run.launch',
      object_type: 'run',
      object_id: null,
      object_name: null,
      result: 'ok',
      status: 201,
      ip: null,
      request_id: null,
      detail_json: null,
    });
    const audit = () => database.db.selectFrom('audit_entry').select('id').orderBy('id').execute();
    for (let i = 0; i < 2600; i += 100)
      await database.db
        .insertInto('audit_entry')
        .values(Array.from({ length: 100 }, (_, n) => row(i + n)))
        .execute();
    await database.db.deleteFrom('audit_entry').where('id', 'like', '%7').execute();
    const had = await audit();
    await database.close();
    const file = join(root, 'long.tar.gz');
    const { manifest } = await backup(config, file);
    expect(manifest.tables.find((t) => t.name === 'audit_entry')?.rows).toBe(had.length);
    for (const url of [undefined, ...(postgres ? [postgres] : [])]) {
      const to = join(root, `long-to${url ? '-pg' : ''}`);
      mkdirSync(to, { recursive: true });
      cpSync(join(from, 'master.key'), join(to, 'master.key'));
      const target = configOf(to, url);
      await restore(target, file, { force: true });
      // And out of that database again: PostgreSQL reads its rows in its own way.
      const second = `${file}-${url ? 'pg' : 'lite'}.tar.gz`;
      const again = await backup(target, second);
      expect(again.manifest.tables).toEqual(
        expect.arrayContaining(manifest.tables.filter((t) => t.name === 'audit_entry')),
      );
      const opened = openDatabase(target.database);
      const got = await opened.db.selectFrom('audit_entry').select('id').orderBy('id').execute();
      expect(got).toEqual(had);
      await opened.close();
    }
  });

  it('--with-key: the key comes with it, and a different one in place is refused', async () => {
    const from = join(root, 'from2');
    const { config, key } = await server(from);
    const file = join(root, 'b2.tar.gz');
    const { manifest } = await backup(config, file, { withKey: true });
    expect(manifest.withKey).toBe(true);
    const to = join(root, 'to2');
    const done = await restore(configOf(to), file);
    expect(done.keyFile).toBe(join(to, 'master.key'));
    expect(loadMasterKey(configOf(to), false).id).toBe(key.id);

    const other = join(root, 'to3');
    mkdirSync(other, { recursive: true });
    loadMasterKey(configOf(other)); // a key of its own
    await expect(restore(configOf(other), file)).rejects.toThrow(/another key than the backup/);
  });

  it('AFS-499: restores into a server that has only started once, not into one that was used', async () => {
    const from = await server(join(root, 'from-started'));
    const file = join(root, 'started.tar.gz');
    await backup(from.config, file);
    const to = join(root, 'started-once');
    mkdirSync(to, { recursive: true });
    cpSync(join(from.config.dataDir, 'master.key'), join(to, 'master.key'));
    const config = {
      ...configOf(to),
      host: '127.0.0.1',
      port: 0,
      containerEngine: 'off' as const,
    };
    // Its first start: a database, a built-in worker, a certificate of its own, empty folders.
    const running = await startServer(config, log);
    await running.stop('test');
    expect(existsSync(join(to, 'tls', 'state.json'))).toBe(true);
    expect(existsSync(join(to, 'repos'))).toBe(true);
    // A certificate someone installed is not the server's to replace.
    const state = readFileSync(join(to, 'tls', 'state.json'), 'utf8');
    writeFileSync(join(to, 'tls', 'state.json'), state.replace('self-signed', 'installed'));
    await expect(restore(config, file)).rejects.toThrow(/has tls\/ already/);
    writeFileSync(join(to, 'tls', 'state.json'), state);

    await restore(config, file);
    expect(readFileSync(join(to, 'tls', 'server.crt'), 'utf8')).toBe('certificate\n');
    expect(readFileSync(join(to, 'repos', 'p1.git', 'HEAD'), 'utf8')).toContain('main');
    // Now it has data.
    await expect(restore(config, file)).rejects.toThrow(/database has data/);
  }, 60_000);

  it('AFS-499: a backup that fails for a full disk says so and leaves nothing behind', async () => {
    const { config } = await server(join(root, 'full'));
    const file = join(root, 'full.tar.gz');
    full.on = true;
    try {
      await expect(backup(config, file)).rejects.toThrow(/^No backup was made: the disk is full/);
    } finally {
      full.on = false;
    }
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(config.dataDir, '.afs-backup'))).toBe(false);
    // Room again: the same command works.
    await backup(config, file);
    expect(existsSync(file)).toBe(true);
  });

  it('AFS-567: refuses a database no server has used, and does not make one', async () => {
    const dir = join(root, 'never');
    const file = join(root, 'never.tar.gz');
    const none = /^No backup was made: there is no database of a server/;
    await expect(backup(configOf(dir), file)).rejects.toThrow(none);
    expect(existsSync(dir)).toBe(false);
    mkdirSync(dir);
    writeFileSync(join(dir, 'afs.db'), '');
    await expect(backup(configOf(dir), file)).rejects.toThrow(none);
    expect(existsSync(file)).toBe(false);
  });

  it('AFS-476: --force with a key of another server is refused before anything is dropped', async () => {
    const theirs = await server(join(root, 'theirs'));
    const file = join(root, 'b-theirs.tar.gz');
    await backup(theirs.config, file, { withKey: true });
    const dir = join(root, 'mine');
    const mine = await server(dir);
    writeFileSync(join(dir, 'repos', 'p1.git', 'mine'), 'x\n');
    // The key in its file, and in the settings.
    const text = readFileSync(join(dir, 'master.key'), 'utf8').trim();
    for (const config of [mine.config, { ...mine.config, masterKey: text }]) {
      await expect(restore(config, file, { force: true })).rejects.toThrow(
        /another key than the backup.*Nothing was changed/,
      );
      const database = openDatabase(config.database);
      const opened = await reveal(database.db, mine.key, mine.credential);
      expect(opened?.secret.password).toBe('S3cr3t-edge');
      await database.close();
      expect(existsSync(join(dir, 'repos', 'p1.git', 'mine'))).toBe(true);
      expect(existsSync(join(dir, '.afs-backup'))).toBe(false);
    }
    // A folder that would be replaced refuses it as early.
    const started = join(root, 'started');
    mkdirSync(join(started, 'repos', 'p9.git'), { recursive: true });
    const fresh = openDatabase(configOf(started).database);
    await migrate(fresh.db as never);
    const id = await instanceId(fresh.db);
    await fresh.close();
    await expect(restore(configOf(started), file)).rejects.toThrow(/has repos\/ already/);
    expect(existsSync(join(started, 'master.key'))).toBe(false);
    const same = openDatabase(configOf(started).database);
    expect(await instanceId(same.db)).toBe(id);
    await same.close();
  });

  it.each([
    ['SQLite', undefined],
    ...(postgres ? [['PostgreSQL', postgres] as [string, string]] : []),
  ])(
    'AFS-521: a restore under a running server is refused, and changes nothing (%s)',
    async (kind, url) => {
      const { config } = await server(join(root, `live-from-${kind}`));
      const file = join(root, `b-live-${kind}.tar.gz`);
      await backup(config, file, { withKey: true });
      // It runs no containers: it is a server all the same.
      const env = { AFS_TLS: 'off', AFS_CONTAINER_ENGINE: 'off' };
      const dir = join(root, `live-${kind}`);
      const to: Config = {
        ...loadConfig({
          ...env,
          AFS_DATA_DIR: dir,
          ...(url ? { AFS_DATABASE_URL: url } : {}),
        }),
        port: 0,
      };
      // Its rows and its key are the backup's: the shared test database has other files' rows.
      await restore(to, file, { force: true });
      const running = await startServer(to, log);
      try {
        for (const force of [false, true])
          await expect(restore(to, file, { force })).rejects.toThrow(
            /A server runs on the data folder .*stop it.*Nothing was changed/,
          );
        if (url)
          await expect(
            restore({ ...to, dataDir: join(root, 'live-other') }, file, { force: true }),
          ).rejects.toThrow(
            /A server uses this database now \(from [\d.:a-f]+\): .*Nothing was changed/,
          );
        expect((await fetch(`${running.url}/readyz`)).status).toBe(200);
      } finally {
        await running.stop('test');
      }
      // Stopped, the same restore goes through.
      expect((await restore(to, file, { force: true })).rows).toBeGreaterThan(0);
    },
  );

  it('AFS-523: a full SQLite database says so, and not that there is nothing to roll back', async () => {
    const database = openDatabase(configOf(join(root, 'small')).database);
    await migrate(database.db as never);
    await sql`pragma max_page_count = 1`.execute(database.db);
    const write = database.db.transaction().execute((trx) =>
      trx
        .insertInto('setting')
        .values({ name: 'big', value: 'x'.repeat(2_000_000), updated_at: '' })
        .execute(),
    );
    await expect(write).rejects.toThrow(/database or disk is full/);
    await database.close();
  });

  it('AFS-524: a full disk leaves no file of the readiness check behind', async () => {
    const dir = join(root, 'probe');
    mkdirSync(dir, { recursive: true });
    noText.on = true;
    try {
      const r = await readiness({
        database: { ping: async () => undefined } as never,
        dataDir: dir,
      });
      expect(r.checks.data?.state).toBe('fail');
    } finally {
      noText.on = false;
    }
    expect(readdirSync(dir)).toEqual([]);
  });

  it('AFS-477: a restored server has an id of its own, and keeps it when it is restored again', async () => {
    const { config } = await server(join(root, 'original'));
    const idOf = async (c: Config) => {
      const database = openDatabase(c.database);
      const id = await instanceId(database.db);
      await database.close();
      return id;
    };
    const original = await idOf(config);
    const file = join(root, 'b-original.tar.gz');
    await backup(config, file, { withKey: true });
    const copy = configOf(join(root, 'copy'));
    await restore(copy, file);
    const id = await idOf(copy);
    expect(id).not.toBe(original);
    await restore(copy, file, { force: true });
    expect(await idOf(copy)).toBe(id);
    // The original put back in place is still itself: it clears what it left on the engine.
    await restore(config, file, { force: true });
    expect(await idOf(config)).toBe(original);
  });

  it.skipIf(!postgres)('a SQLite backup restores into PostgreSQL', async () => {
    const from = join(root, 'from-pg');
    const { config, credential } = await server(from);
    const file = join(root, 'b-pg.tar.gz');
    await backup(config, file);
    const to = join(root, 'to-pg');
    mkdirSync(to, { recursive: true });
    cpSync(join(from, 'master.key'), join(to, 'master.key'));
    const target = configOf(to, postgres);
    // The shared test database has other files' rows: dropped with --force.
    const done = await restore(target, file, { force: true });
    expect(done.rows).toBeGreaterThan(0);
    const database = openDatabase(target.database);
    const opened = await reveal(database.db, loadMasterKey(target, false), credential);
    expect(opened?.secret.password).toBe('S3cr3t-edge');
    await database.close();
  });
});

describe('metrics and readiness', () => {
  it('/metrics answers its token only, with runs, queue and requests; /readyz says each check', async () => {
    const dir = join(root, 'metrics');
    mkdirSync(dir, { recursive: true });
    const database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    await migrate(database.db as never);
    const metrics = new Metrics({ db: database.db, version: '0.1.0', designer: '0.85.0' });
    const token = 'metrics-token-for-tests-only';
    const app = buildApp({
      log,
      database,
      instance: 'test',
      metrics,
      metricsToken: token,
      readiness: { dataDir: dir, engine: () => undefined, minFreeBytes: 1 },
    });
    // A run that waits, and the job of a scenario check beside it: the check is no run.
    const key = loadMasterKey(configOf(dir));
    const place = await createWorkspace(database.db, { key: 'net', name: 'Network' });
    const { id: project } = await createProject(
      database.db,
      place.id,
      {
        key: 'fw',
        name: 'Firewalls',
        gitUrl: 'https://git.example.net/net/fw.git',
      },
      false,
    );
    const queue = new RunQueue(database.db, 'sqlite', key);
    const flow = { file: 'flows/a.flow.yaml', key: 'a', name: 'A', version: 1 };
    const by = { id: 'u', login: 'dana' };
    const commit = 'a'.repeat(40);
    await queue.enqueueScenarios({ project, commit, flow, image: 'ee:1', by } as never);
    metrics.runEnded('check', 'succeeded', 42);
    metrics.buildEnded('done', 300);
    expect((await app.inject({ url: '/healthz' })).statusCode).toBe(200);
    expect((await app.inject({ url: '/metrics' })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          url: '/metrics',
          headers: { authorization: 'Bearer wrong-token-of-same-size' },
        })
      ).statusCode,
    ).toBe(401);
    const got = await app.inject({
      url: '/metrics',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(got.statusCode).toBe(200);
    expect(got.body).toContain('afs_runs{state="queued"} 0');
    expect(got.body).toContain('afs_queue_depth 0');
    expect(got.body).toContain('afs_approvals_waiting 0');
    expect(got.body).toContain('afs_info{version="0.1.0",designer="0.85.0"} 1');
    expect(got.body).toMatch(
      /afs_run_duration_seconds_count\{mode="check",outcome="succeeded"\} 1/,
    );
    expect(got.body).toMatch(
      /afs_http_request_duration_seconds_count\{method="GET",route="\/healthz",status="2xx"\} 1/,
    );
    // Its own scrapes are not counted.
    expect(got.body).not.toContain('route="/metrics"');

    const ready = await app.inject({ url: '/readyz' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toMatchObject({
      status: 'degraded',
      database: 'sqlite',
      checks: {
        database: { state: 'ok' },
        data: { state: 'ok' },
        engine: { state: 'warn', engine: 'none' },
      },
    });
    // A data folder that cannot be written: unavailable.
    const broken = buildApp({
      log,
      database,
      instance: 'test',
      readiness: { dataDir: join(dir, 'no', 'such', 'folder') },
    });
    const down = await broken.inject({ url: '/readyz' });
    expect(down.statusCode).toBe(503);
    expect(down.json().checks.data.state).toBe('fail');
    // Without a token set there are no metrics.
    expect((await broken.inject({ url: '/metrics' })).statusCode).toBe(404);
    await app.close();
    await broken.close();
    await database.close();
  });
});
