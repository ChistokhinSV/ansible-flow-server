// The database layer on both databases the server supports. SQLite always runs; PostgreSQL runs
// when AFS_TEST_POSTGRES_URL names a database the tests may fill and empty.
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { Kysely, SqliteDialect, sql } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../../src/server/config';
import { type Database, openDatabase } from '../../src/server/db/database';
import {
  appliedMigrations,
  migrate,
  migrateTo,
  migrationNames,
} from '../../src/server/db/migrations';
import { isOutage } from '../../src/server/db/outage';
import { getSetting, instanceId, setSetting } from '../../src/server/db/settings';

const postgres = process.env.AFS_TEST_POSTGRES_URL;
const dir = mkdtempSync(join(tmpdir(), 'afs-db-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const databases: [string, Config['database'] | undefined][] = [
  ['SQLite', { kind: 'sqlite', file: join(dir, 'nested', 'afs.db') }],
  ['PostgreSQL', postgres ? { kind: 'postgres', url: postgres } : undefined],
];

for (const [name, config] of databases) {
  describe.skipIf(!config)(`the database layer on ${name}`, () => {
    let database: Database;

    beforeAll(async () => {
      if (!config) return;
      database = openDatabase(config);
      if (database.kind === 'postgres') {
        // A database the tests own: start from nothing. Every table, so one added by a later
        // change (or left by another test) cannot make the first change fail.
        const { rows } = await sql<{
          tablename: string;
        }>`select tablename from pg_tables where schemaname = current_schema()`.execute(
          database.db,
        );
        for (const { tablename } of rows)
          await sql`drop table if exists ${sql.table(tablename)} cascade`.execute(database.db);
      }
    });
    afterAll(async () => {
      await database?.close();
    });

    it('answers a ping', async () => {
      await expect(database.ping()).resolves.toBeUndefined();
    });

    it('is brought up to date once; a second start changes nothing', async () => {
      expect(await migrate(database.db as never)).toEqual(migrationNames());
      expect(await migrate(database.db as never)).toEqual([]);
    });

    it('keeps a setting, and replaces it when it is set again', async () => {
      expect(await getSetting(database.db, 'greeting')).toBeUndefined();
      await setSetting(database.db, 'greeting', 'hello');
      expect(await getSetting(database.db, 'greeting')).toBe('hello');
      await setSetting(database.db, 'greeting', 'good day');
      expect(await getSetting(database.db, 'greeting')).toBe('good day');
      const rows = await database.db.selectFrom('setting').selectAll().execute();
      expect(rows.filter((r) => r.name === 'greeting')).toHaveLength(1);
      expect(rows[0]?.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    });

    it('the installation id is made once and stays', async () => {
      const first = await instanceId(database.db);
      expect(first).toMatch(/^[0-9a-f-]{36}$/);
      expect(await instanceId(database.db)).toBe(first);
      // Asked by several at once, as two servers starting together would.
      const many = await Promise.all([1, 2, 3, 4].map(() => instanceId(database.db)));
      expect(new Set(many)).toEqual(new Set([first]));
    });

    it('a transaction that fails leaves nothing behind', async () => {
      await expect(
        database.db.transaction().execute(async (trx) => {
          await setSetting(trx, 'half', 'done');
          throw new Error('stop');
        }),
      ).rejects.toThrow('stop');
      expect(await getSetting(database.db, 'half')).toBeUndefined();
      await database.db.transaction().execute((trx) => setSetting(trx, 'whole', 'done'));
      expect(await getSetting(database.db, 'whole')).toBe('done');
    });

    it('text survives as it was written: quotes, other alphabets, an empty value', async () => {
      for (const value of ['it\'s "quoted"', 'Привет, мир', '{"a":[1,2]}', '']) {
        await setSetting(database.db, 'text', value);
        expect(await getSetting(database.db, 'text')).toBe(value);
      }
    });
  });
}

describe('the changes on SQLite (AFS-475)', () => {
  /** A database as an older server left it. */
  const old = async (file: string) => {
    const database = openDatabase({ kind: 'sqlite', file });
    const older = migrationNames().filter((n) => n < '0047');
    await migrateTo(database.db as never, older.at(-1) as string);
    await database.close();
    return older;
  };

  it('a server killed in the middle of them leaves none, and the next start makes them all', async () => {
    const file = join(dir, 'killed.db');
    const had = await old(file);
    const upgrading = new DatabaseSync(file);
    const copies: string[] = [];
    let n = 0;
    const db = new Kysely<unknown>({
      dialect: new SqliteDialect({
        database: {
          close: () => upgrading.close(),
          prepare(text) {
            const statement = upgrading.prepare(text);
            const values = (p: readonly unknown[]) => p as SQLInputValue[];
            return {
              reader: statement.columns().length > 0,
              all: (p) => statement.all(...values(p)),
              iterate: (p) => statement.iterate(...values(p)),
              run(p) {
                const done = statement.run(...values(p));
                // The files as they are at this moment are what a killed server leaves.
                if (++n % 5 === 0) {
                  const copy = join(dir, `killed-${n}.db`);
                  cpSync(file, copy);
                  if (existsSync(`${file}-wal`)) cpSync(`${file}-wal`, `${copy}-wal`);
                  copies.push(copy);
                }
                return done;
              },
            };
          },
        },
      }),
    });
    await migrate(db);
    await db.destroy();
    expect(copies.length).toBeGreaterThan(5);
    for (const copy of copies) {
      const left = openDatabase({ kind: 'sqlite', file: copy });
      const has = await appliedMigrations(left.db as never);
      expect([had, migrationNames()]).toContainEqual(has);
      await migrate(left.db as never);
      expect(await appliedMigrations(left.db as never)).toEqual(migrationNames());
      await left.close();
    }
  });

  it('a database of a newer version is said to be one, and is left as it is (AFS-567)', async () => {
    const { db, close } = openDatabase({ kind: 'sqlite', file: join(dir, 'newer.db') });
    await migrate(db as never);
    await sql`insert into kysely_migration (name, timestamp) values ('9999_later', '2027-01-01T00:00:00.000Z')`.execute(
      db,
    );
    await expect(migrate(db as never)).rejects.toThrow(
      /of a newer version of the server: it has the change 9999_later.*restore the backup/,
    );
    await close();
  });

  it('of two servers started at once on an old database one makes them, the other finds them made', async () => {
    const file = join(dir, 'two.db');
    const had = await old(file);
    const servers = [1, 2].map(() => openDatabase({ kind: 'sqlite', file }));
    const made = await Promise.all(servers.map((s) => migrate(s.db as never)));
    expect(made.map((m) => m.length).sort()).toEqual([0, migrationNames().length - had.length]);
    for (const s of servers) await s.close();
  });
});

describe.skipIf(!postgres)('the changes on PostgreSQL (AFS-567)', { timeout: 60_000 }, () => {
  const name = 'afs_test_starts';
  const url = new URL(postgres ?? 'postgres://none');
  url.pathname = `/${name}`;
  const open = () => openDatabase({ kind: 'postgres', url: url.href });
  // As 1.3 left it: the next changes rename and drop tables.
  const older = migrationNames().filter((n) => n < '0046');
  let admin: Database;
  let servers: Database[] = [];
  beforeAll(() => {
    admin = openDatabase({ kind: 'postgres', url: postgres as string });
  });
  beforeEach(async () => {
    await sql`drop database if exists ${sql.id(name)}`.execute(admin.db);
    await sql`create database ${sql.id(name)}`.execute(admin.db);
    servers = [1, 2, 3, 4].map(open);
    await migrateTo(servers[0]?.db as never, older.at(-1) as string);
  });
  afterEach(async () => {
    for (const s of servers) await s.close();
    await sql`drop database if exists ${sql.id(name)}`.execute(admin.db);
  });
  afterAll(() => admin?.close());

  it('a server that starts while another renames a table waits, and does not ask after that table', async () => {
    const [one, two] = servers as [Database, Database];
    let waits = false;
    let second: Promise<string[]> | undefined;
    await one.db.connection().execute(async (upgrading) => {
      // What an upgrade under way holds: Kysely's lock, and a table it renames.
      await sql`select pg_advisory_lock(3853314791062309107)`.execute(upgrading);
      await upgrading.transaction().execute(async (trx) => {
        await sql`alter table launch_action rename to going_action`.execute(trx);
        second = migrate(two.db as never, { waiting: () => (waits = true) });
        second.catch(() => undefined);
        await new Promise((r) => setTimeout(r, 1500));
      });
      await new Promise((r) => setTimeout(r, 500));
      await sql`alter table going_action rename to launch_action`.execute(upgrading);
      await sql`select pg_advisory_unlock(3853314791062309107)`.execute(upgrading);
    });
    expect(await second).toHaveLength(migrationNames().length - older.length);
    expect(waits).toBe(true);
  });

  it('of several started at once on an old database one makes the changes, the others wait', async () => {
    let waited = 0;
    const made = await Promise.all(
      servers.map((s) => migrate(s.db as never, { waiting: () => waited++ })),
    );
    expect(made.map((m) => m.length).sort((x, y) => x - y)).toEqual([
      0,
      0,
      0,
      migrationNames().length - older.length,
    ]);
    expect(waited).toBeGreaterThan(0);
  });
});

describe('opening a database', () => {
  it('a PostgreSQL that is not there fails the ping, with no password in the reason', async () => {
    const database = openDatabase({
      kind: 'postgres',
      url: 'postgres://flows:s3cret@127.0.0.1:1/flows',
    });
    const reason = await database.ping().then(
      () => 'answered',
      (e: Error) => e.message,
    );
    expect(reason).not.toBe('answered');
    expect(reason).not.toContain('s3cret');
    await database.close();
  });

  it('a PostgreSQL that goes away between two queries of a transaction fails it, and not the server', async () => {
    // Enough of PostgreSQL for a transaction to begin: signed in, and every query done.
    const message = (type: string, body: Buffer) => {
      const head = Buffer.alloc(5);
      head.write(type);
      head.writeInt32BE(body.length + 4, 1);
      return Buffer.concat([head, body]);
    };
    const sockets: Socket[] = [];
    const server = createServer((socket) => {
      sockets.push(socket);
      let signedIn = false;
      socket.on('error', () => undefined);
      socket.on('data', () => {
        const said = signedIn
          ? [message('C', Buffer.from('BEGIN\0')), message('Z', Buffer.from('T'))]
          : [message('R', Buffer.alloc(4)), message('Z', Buffer.from('I'))];
        signedIn = true;
        socket.write(Buffer.concat(said));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const { port } = server.address() as AddressInfo;
    const database = openDatabase({
      kind: 'postgres',
      url: `postgres://flows:s3cret@127.0.0.1:${port}/flows`,
    });
    const thrown: unknown[] = [];
    const before = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', (e) => thrown.push(e));
    try {
      const failed = await database.db
        .transaction()
        .execute(async (trx) => {
          for (const s of sockets) s.destroy();
          await new Promise((r) => setTimeout(r, 200));
          await sql`select 1`.execute(trx);
        })
        .then(
          () => undefined,
          (e) => e,
        );
      expect(thrown).toEqual([]);
      expect(isOutage(failed)).toBe(true);
    } finally {
      process.removeAllListeners('uncaughtException');
      for (const l of before) process.on('uncaughtException', l);
      await database.close();
      server.close();
    }
  });
});
