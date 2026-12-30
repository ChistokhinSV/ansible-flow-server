// AFS-567: a start that is refused leaves the database of the version before as it was, so that
// version still starts on it. PostgreSQL when AFS_TEST_POSTGRES_URL names a database whose server
// the tests may make another one on.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Config, loadConfig } from '../../src/server/config';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrateTo, migrationNames } from '../../src/server/db/migrations';
import { createLogger } from '../../src/server/log';
import { checkKey } from '../../src/server/secrets/credentials';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { startServer } from '../../src/server/serve';
import { selfSignedCertificate } from '../../src/server/tls/certificates';

const postgres = process.env.AFS_TEST_POSTGRES_URL;
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const RIGHT = bytes.toString('base64');
const NAME = 'afs_test_before';

describe.each([
  ['SQLite', true],
  ['PostgreSQL', !!postgres],
] as const)('a start refused on an older database, on %s', (kind, on) => {
  const root = mkdtempSync(join(tmpdir(), 'afs-before-'));
  let admin: Database | undefined;
  let busy: Server;
  let taken = 0;
  let count = 0;
  let dataDir = '';
  let where: Config['database'];

  beforeAll(async () => {
    if (!on) return;
    if (kind === 'PostgreSQL') admin = openDatabase({ kind: 'postgres', url: postgres as string });
    busy = createServer();
    await new Promise<void>((r) => busy.listen(0, '127.0.0.1', r));
    taken = (busy.address() as AddressInfo).port;
  });
  afterAll(async () => {
    busy?.close();
    await admin?.close();
    rmSync(root, { recursive: true, force: true });
  });
  const drop = () => sql`drop database if exists ${sql.id(NAME)}`.execute((admin as Database).db);

  const older = (before: string) => migrationNames().filter((n) => n < before);
  const has = async () => {
    const database = openDatabase(where);
    const { rows } = await sql<{
      name: string;
    }>`select name from kysely_migration order by name`.execute(database.db);
    await database.close();
    return rows.map((r) => r.name);
  };
  /** A database as an earlier version left it, with what this server's start would say of it. */
  const old = async (before: string) => {
    const database = openDatabase(where);
    await migrateTo(database.db as never, older(before).at(-1) as string);
    await checkKey(database.db, key);
    if (before > '0046')
      await sql`insert into server_setting (name, value_json) values ('AFS_PORT', ${JSON.stringify(String(taken))})`.execute(
        database.db,
      );
    await database.close();
  };
  beforeEach(async () => {
    if (!on) return;
    dataDir = join(root, String(++count));
    mkdirSync(dataDir);
    where = { kind: 'sqlite', file: join(dataDir, 'afs.db') };
    if (!admin) return;
    await drop();
    await sql`create database ${sql.id(NAME)}`.execute(admin.db);
    const url = new URL(postgres as string);
    url.pathname = `/${NAME}`;
    where = { kind: 'postgres', url: url.href };
  });
  afterEach(async () => {
    if (admin) await drop();
  });

  const start = (env: Record<string, string> = {}) => {
    const given = {
      AFS_MASTER_KEY: RIGHT,
      AFS_TLS: 'off',
      AFS_HOST: '127.0.0.1',
      AFS_CONTAINER_ENGINE: 'off',
      ...env,
      AFS_DATA_DIR: dataDir,
    };
    const config = { ...loadConfig(given), database: where };
    if (!('AFS_PORT' in env)) config.port = 0;
    const log = createLogger({ level: 'info', format: 'text', write: () => undefined });
    return startServer(config, log, { env: given });
  };
  const refused = async (env: Record<string, string>, why: RegExp, before = '0046') => {
    await expect(start(env)).rejects.toThrow(why);
    expect(await has()).toEqual(older(before));
  };

  it.skipIf(!on)('another master key, or none, and then the right one', async () => {
    await old('0046');
    await refused({ AFS_MASTER_KEY: newKey().toString('base64') }, /master key is not the one/);
    await refused({ AFS_MASTER_KEY: '' }, /the server has none/);
    // Nor is a key made that would stand in the way of the right one.
    expect(existsSync(join(dataDir, 'master.key'))).toBe(false);
    await (await start()).stop('test');
    expect(await has()).toEqual(migrationNames());
  });

  it.skipIf(!on)('a port in use, given or saved in the pages', async () => {
    await old('0046');
    await refused({ AFS_PORT: String(taken) }, /port \d+ is in use \(AFS_PORT\)/);
    await refused({ AFS_TLS: 'on', AFS_HTTP_PORT: String(taken) }, /in use \(AFS_HTTP_PORT\)/);
    await old('0050');
    await refused({}, /port \d+ is in use \(AFS_PORT\)/, '0050');
  });

  it.skipIf(!on || process.getuid?.() === 0)('a data folder it may not write', async () => {
    await old('0046');
    const hooks = join(dataDir, 'repos', 'hooks');
    mkdirSync(hooks, { recursive: true });
    const hook = join(hooks, 'pre-receive');
    mkdirSync(join(dataDir, '.can-write'));
    await refused({}, /cannot write .*AFS_DATA_DIR/);
    rmSync(join(dataDir, '.can-write'), { recursive: true });
    writeFileSync(hook, '');
    chmodSync(hook, 0o444);
    await refused({}, /cannot write .*pre-receive/);
    chmodSync(hook, 0o644);
  });

  it.skipIf(!on)('a certificate that is not of its key', async () => {
    await old('0046');
    const [one, two] = await Promise.all([1, 2].map(() => selfSignedCertificate(['127.0.0.1'])));
    mkdirSync(join(dataDir, 'tls'));
    writeFileSync(join(dataDir, 'tls', 'certificate.pem'), one?.certificate ?? '');
    writeFileSync(join(dataDir, 'tls', 'key.pem'), two?.key ?? '');
    await refused({ AFS_TLS: 'on' }, /certificate cannot be used/);
  });
});
