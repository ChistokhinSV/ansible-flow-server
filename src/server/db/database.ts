// Opens the server's database: SQLite (a file in the data folder, the default) or PostgreSQL. The
// rest of the server gets one query builder and does not ask which it is.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CompiledQuery,
  Kysely,
  PostgresDialect,
  type SqliteDatabase,
  SqliteDialect,
  sql,
} from 'kysely';
import pg from 'pg';
import type { Config } from '../config';
import { QueryWatch, type WatchOptions } from './queryWatch';
import type { Schema } from './schema';

export interface Database {
  kind: 'sqlite' | 'postgres';
  db: Kysely<Schema>;
  /** Answers when the database does; rejects when it does not. */
  ping(): Promise<void>;
  close(): Promise<void>;
}

/** AFS-521: how the server names its connections to PostgreSQL, so `restore` sees that it runs. */
export const SERVER_NAME = 'ansible-flow-server';

/**
 * AFS-567: the address without a name of its own, which would win over the server's: by its name a
 * restore sees that a server runs, and the server asks PostgreSQL after its own queries.
 */
export const unnamed = (url: string): string =>
  url.replace(/([?&])application_name=[^&]*(&|$)/g, '$1').replace(/[?&]$/, '');

/**
 * AFS-567: PostgreSQL asks after a connection it hears nothing of only after two hours (Linux'
 * own time), and keeps it, with its locks, until then: a server whose machine died still "uses the
 * database". Asked for on each connection, it is gone after some 90 seconds. Not in the address
 * (`options`): poolers refuse that. Nothing to a PostgreSQL that cannot do it.
 */
const NOTICE_THE_DEAD = CompiledQuery.raw(
  `select set_config('tcp_keepalives_idle', '30', false),
   set_config('tcp_keepalives_interval', '10', false),
   set_config('tcp_keepalives_count', '6', false),
   set_config('tcp_user_timeout', '90000', false)`,
);

const NOTHING: ReturnType<SqliteDatabase['prepare']> = {
  reader: false,
  all: () => [],
  run: () => ({ changes: 0, lastInsertRowid: 0 }),
  iterate: () => [][Symbol.iterator](),
};

/**
 * Node's own SQLite as the database Kysely's SQLite dialect drives (it is written for
 * better-sqlite3, whose statements say whether they return rows; Node's say which columns).
 */
function sqliteFor(file: string): SqliteDatabase {
  const database = new DatabaseSync(file);
  // Readers do not wait for the writer; a writer waits for another instead of failing at once.
  database.exec('PRAGMA journal_mode = WAL');
  database.exec('PRAGMA busy_timeout = 5000');
  database.exec('PRAGMA foreign_keys = ON');
  // SQLite's own knows only A to Z: a name with an Ø was found by no search, as the text looked for
  // is lowered here.
  database.function('lower', { deterministic: true }, (text) =>
    text === null ? null : String(text).toLowerCase(),
  );
  return {
    close: () => {
      if (database.isOpen) database.close();
    },
    prepare(text) {
      // AFS-523: a full disk ends the transaction by itself; rolling back what is not there would
      // fail, and hide what went wrong.
      if (text === 'rollback' && !database.isTransaction) return NOTHING;
      const statement = database.prepare(text);
      type Params = Parameters<typeof statement.all>;
      return {
        reader: statement.columns().length > 0,
        all: (parameters) => statement.all(...(parameters as Params)),
        run: (parameters) => statement.run(...(parameters as Params)),
        iterate: (parameters) =>
          statement.iterate(...(parameters as Params)) as IterableIterator<unknown>,
      };
    },
  };
}

/**
 * `name`: what PostgreSQL shows for its connections (a command's by default). `watch`: queries
 * that get no answer are given up (a server's; a command's are waited for: a person sees it).
 */
export function openDatabase(
  config: Config['database'],
  name = 'ansible-flow-server command',
  watch?: WatchOptions,
): Database {
  if (config.kind === 'sqlite') {
    if (config.file !== ':memory:') mkdirSync(dirname(config.file), { recursive: true });
    const file = sqliteFor(config.file);
    const db = new Kysely<Schema>({ dialect: new SqliteDialect({ database: file }) });
    return {
      kind: 'sqlite',
      db,
      ping: async () => void (await sql`select 1`.execute(db)),
      close: async () => {
        await db.destroy();
        // Kysely leaves a database it never asked anything open (a restore refused at once).
        file.close();
      },
    };
  }
  const url = unnamed(config.url);
  const pool = new pg.Pool({
    connectionString: url,
    application_name: name,
    max: 10,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    // A dead connection is found in some 20 seconds while nothing is on its way.
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  });
  // A connection that breaks while idle must not end the process; the next query gets another.
  pool.on('error', () => undefined);
  // The pool listens only while a connection is idle in it. One that breaks between two queries of
  // a transaction would end the process with nobody listening: the next query on it says it.
  const watcher = watch && new QueryWatch(url, name, watch);
  pool.on('connect', (client) => {
    client.on('error', () => undefined);
    watcher?.watch(client);
  });
  const db = new Kysely<Schema>({
    dialect: new PostgresDialect({
      pool,
      onCreateConnection: async (connection) => {
        // One that broke here fails the query it was made for, as any other does.
        await connection.executeQuery(NOTICE_THE_DEAD).catch(() => undefined);
      },
    }),
  });
  return {
    kind: 'postgres',
    db,
    ping: async () => void (await sql`select 1`.execute(db)),
    close: async () => {
      await db.destroy();
      watcher?.stop();
    },
  };
}
