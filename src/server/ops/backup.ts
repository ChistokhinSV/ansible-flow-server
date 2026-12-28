// Backup and restore (AFS-37). A backup is one .tar.gz of what the server keeps:
//   .afs-backup/manifest.json        what it is: server version, database kind, schema, rows
//   .afs-backup/database/<t>.jsonl   every table, a row a line, read in one transaction
//   .afs-backup/master.key           only with --with-key
//   repos/ tls/ output/ runs/ environments/   from the data folder
// The rows are the server's own export (only text and integer columns), so a backup of SQLite
// restores into PostgreSQL and back. It is taken while the server runs: the database first, in
// one read transaction; then the files, which only grow (a repository has at least the commits
// the rows name). Folders the server makes again are left out: checkouts, the probe, temporary
// secrets, the database file itself.
import { randomUUID } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { type Kysely, sql, type Transaction } from 'kysely';
import * as tar from 'tar';
import type { Config } from '../config';
import { type Database, openDatabase, SERVER_NAME } from '../db/database';
import { appliedMigrations, migrate, migrateTo, migrationNames } from '../db/migrations';
import { getSetting, INSTANCE, setSetting } from '../db/settings';
import { serverMeta } from '../meta';
import { FolderHold } from '../runs/folderHold';
import { KEY_FILE, keyId, loadMasterKey, MasterKeyError, parseKey } from '../secrets/masterKey';
import { markRestored, restoring } from './restored';

/** Folders of the data folder a backup takes. */
export const FOLDERS = ['repos', 'tls', 'output', 'runs', 'environments'] as const;
const META = '.afs-backup';
const MIGRATION_TABLES = /^kysely_migration/;
const PAGE = 1000;

export interface Manifest {
  format: 1;
  server: string;
  createdAt: string;
  database: Database['kind'];
  /** The schema the rows are of: the database's changes, in order. */
  migrations: string[];
  /** Tables in an order that keeps their references: a table after those it points to. */
  tables: { name: string; rows: number }[];
  /** The master key's fingerprint the credentials are sealed with. */
  keyId?: string;
  withKey: boolean;
  folders: string[];
}

export class BackupError extends Error {}

type AnyDb = Kysely<Record<string, Record<string, unknown>>>;

/** The tables of the database, without the migrator's own, a table after those it points to. */
async function tablesInOrder(db: AnyDb, kind: Database['kind']): Promise<string[]> {
  const tables = (await db.introspection.getTables())
    .map((t) => t.name)
    .filter((n) => !MIGRATION_TABLES.test(n))
    .sort();
  const parents = new Map<string, Set<string>>(tables.map((t) => [t, new Set()]));
  if (kind === 'sqlite') {
    for (const t of tables) {
      const { rows } = await sql<{
        table: string;
      }>`select "table" from pragma_foreign_key_list(${t})`.execute(db);
      for (const r of rows) if (r.table !== t) parents.get(t)?.add(r.table);
    }
  } else {
    const { rows } = await sql<{ child: string; parent: string }>`
      select tc.table_name as child, ccu.table_name as parent
      from information_schema.table_constraints tc
      join information_schema.constraint_column_usage ccu
        on tc.constraint_name = ccu.constraint_name and tc.table_schema = ccu.table_schema
      where tc.constraint_type = 'FOREIGN KEY' and tc.table_schema = current_schema()`.execute(db);
    for (const r of rows) if (r.child !== r.parent) parents.get(r.child)?.add(r.parent);
  }
  const ordered: string[] = [];
  const placed = new Set<string>();
  const place = (t: string, seen: Set<string>) => {
    if (placed.has(t) || seen.has(t)) return;
    seen.add(t);
    for (const p of parents.get(t) ?? []) if (parents.has(p)) place(p, seen);
    placed.add(t);
    ordered.push(t);
  };
  for (const t of tables) place(t, new Set());
  return ordered;
}

/**
 * A table's rows, a page at a time, each page going on where the last one ended: skipping the pages
 * before it (OFFSET, over a sort of every column) made the time grow with the square of the rows.
 * PostgreSQL reads on with a cursor; SQLite by its row numbers, which every table here has.
 */
async function* pagesOf(
  trx: Transaction<Record<string, Record<string, unknown>>>,
  kind: Database['kind'],
  table: string,
): AsyncGenerator<Record<string, unknown>[]> {
  if (kind === 'postgres') {
    await sql`declare afs_backup no scroll cursor for select * from ${sql.ref(table)}`.execute(trx);
    for (;;) {
      const { rows } = await sql<
        Record<string, unknown>
      >`fetch ${sql.lit(PAGE)} from afs_backup`.execute(trx);
      if (rows.length) yield rows;
      if (rows.length < PAGE) break;
    }
    await sql`close afs_backup`.execute(trx);
    return;
  }
  let after = Number.MIN_SAFE_INTEGER;
  for (;;) {
    const { rows } = await sql<Record<string, unknown> & { afs_row: number }>`
      select rowid as afs_row, * from ${sql.ref(table)}
      where rowid > ${after} order by rowid limit ${sql.lit(PAGE)}`.execute(trx);
    after = rows.at(-1)?.afs_row ?? after;
    if (rows.length) yield rows.map(({ afs_row: _, ...row }) => row);
    if (rows.length < PAGE) return;
  }
}

/** Writes every table's rows, read in one transaction, a row a line. */
async function exportRows(
  database: Database,
  dir: string,
): Promise<{ tables: Manifest['tables']; migrations: string[] }> {
  const db = database.db as unknown as AnyDb;
  const migrations = await appliedMigrations(db as never);
  const order = await tablesInOrder(db, database.kind);
  const read = async (trx: Transaction<Record<string, Record<string, unknown>>>) => {
    const tables: Manifest['tables'] = [];
    for (const name of order) {
      const out = createWriteStream(join(dir, `${name}.jsonl`));
      // AFS-479: a full disk ends the backup with its reason, not the process: end() says it.
      let failed: Error | undefined;
      out.on('error', (e) => {
        failed = e;
      });
      let rows = 0;
      for await (const page of pagesOf(trx, database.kind, name)) {
        for (const row of page) out.write(`${JSON.stringify(row)}\n`);
        if (failed) throw failed;
        rows += page.length;
      }
      await new Promise<void>((resolve, reject) =>
        out.end((e?: Error | null) => (failed || e ? reject(failed ?? e) : resolve())),
      );
      tables.push({ name, rows });
    }
    return tables;
  };
  // One snapshot: PostgreSQL's repeatable read; SQLite's read transaction (WAL) is one already.
  const trx =
    database.kind === 'postgres'
      ? db.transaction().setIsolationLevel('repeatable read')
      : db.transaction();
  const tables = await trx.execute(read);
  return { tables, migrations };
}

export interface BackupResult {
  file: string;
  manifest: Manifest;
}

/** Takes a backup of the server's data into `file` (.tar.gz). The server may be running. */
export async function backup(
  config: Config,
  file: string,
  options: { withKey?: boolean } = {},
): Promise<BackupResult> {
  if (existsSync(file)) throw new BackupError(`${file} is there already: name another file`);
  const staging = join(config.dataDir, META);
  await rm(staging, { recursive: true, force: true });
  await mkdir(join(staging, 'database'), { recursive: true, mode: 0o700 });
  const database = openDatabase(config.database);
  try {
    let key: { id: string; text?: string } | undefined;
    try {
      const k = loadMasterKey(config, false);
      key = { id: k.id, ...(options.withKey ? { text: `${k.key.toString('base64')}\n` } : {}) };
    } catch (e) {
      if (!(e instanceof MasterKeyError)) throw e;
      if (options.withKey) throw new BackupError(`There is no master key to take: ${e.message}`);
    }
    const { tables, migrations } = await exportRows(database, join(staging, 'database'));
    const folders = FOLDERS.filter((f) => existsSync(join(config.dataDir, f)));
    const manifest: Manifest = {
      format: 1,
      server: serverMeta().version,
      createdAt: new Date().toISOString(),
      database: database.kind,
      migrations,
      tables,
      ...(key ? { keyId: key.id } : {}),
      withKey: !!key?.text,
      folders,
    };
    if (key?.text) await writeFile(join(staging, KEY_FILE), key.text, { mode: 0o600 });
    await writeFile(join(staging, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    await tar.create(
      { gzip: true, file, cwd: config.dataDir, portable: true, mode: 0o600 } as never,
      [META, ...folders],
    );
    return { file, manifest };
  } catch (e) {
    // AFS-499: what was written of it is no backup, and would be in the way of the next one.
    await rm(file, { force: true }).catch(() => undefined);
    if ((e as NodeJS.ErrnoException).code === 'ENOSPC')
      throw new BackupError(
        `No backup was made: the disk is full. A backup needs room for the database's rows in ${config.dataDir} and for ${file}: free some, or name a file on another disk`,
      );
    throw e;
  } finally {
    await database.close().catch(() => undefined);
    await rm(staging, { recursive: true, force: true });
  }
}

/** Reads a backup's manifest without unpacking it. */
export async function readManifest(file: string): Promise<Manifest> {
  let text: string | undefined;
  await tar.list({
    file,
    filter: (path: string) => path === `${META}/manifest.json`,
    onReadEntry: (entry: { on(e: 'data', f: (b: Buffer) => void): void }) => {
      const parts: Buffer[] = [];
      entry.on('data', (b) => parts.push(b));
      (entry as unknown as { on(e: 'end', f: () => void): void }).on('end', () => {
        text = Buffer.concat(parts).toString('utf8');
      });
    },
  } as never);
  if (!text) throw new BackupError(`${file} is not a backup of Ansible Flow Server`);
  const manifest = JSON.parse(text) as Manifest;
  if (manifest.format !== 1)
    throw new BackupError(`${file} is a backup of a format this server does not read`);
  return manifest;
}

export interface RestoreResult {
  manifest: Manifest;
  rows: number;
  /** Changes the database got after the rows were in (a backup of an older server). */
  migrated: string[];
  keyFile?: string;
  /** Why it could not be told whether a server runs on the data folder. */
  unheld?: string;
}

/** What git keeps beside the repositories (projects/git.ts), made at every start. */
const GIT_OWN = ['gitconfig', 'known_hosts', 'ca-bundle.pem', 'hooks'];

/**
 * AFS-499: a folder as a server's first start makes it: empty, the certificate it signed itself, or
 * git's own settings with no repository yet.
 */
function asStarted(dataDir: string, folder: string): boolean {
  const dir = join(dataDir, folder);
  try {
    if (folder !== 'tls')
      return readdirSync(dir).every((n) => folder === 'repos' && GIT_OWN.includes(n));
    const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as { source?: string };
    return state.source === 'self-signed';
  } catch {
    return false;
  }
}

/** Refuses folders of the backup that this server has already, unless they are to be replaced. */
function foldersFree(config: Config, manifest: Manifest, force = false, started = false): void {
  const there = manifest.folders.find(
    (f) => existsSync(join(config.dataDir, f)) && !(started && asStarted(config.dataDir, f)),
  );
  if (there && !force)
    throw new BackupError(
      `The data folder has ${there}/ already: restore into a new one, or with --force to replace it`,
    );
}

/**
 * The master key the backup's credentials are sealed with: this server's, or the one that comes
 * with the backup, and then where it goes (`write`: no key is there yet). Refused when this server
 * has another one: nothing could be read after the restore. Needs the staging folder to be free.
 */
async function keyFor(
  config: Config,
  file: string,
  manifest: Manifest,
): Promise<{ file?: string; write?: string; text: string }> {
  if (!manifest.withKey) {
    if (!manifest.keyId) return { text: '' };
    let have: string | undefined;
    try {
      have = loadMasterKey(config, false).id;
    } catch (e) {
      if (!(e instanceof MasterKeyError)) throw e;
    }
    if (have !== manifest.keyId)
      throw new BackupError(
        `The backup's credentials are sealed with the master key ${manifest.keyId}${have ? `, and this server has ${have}` : ', and this server has none'}: put that key in place (${KEY_FILE} in the data folder, AFS_MASTER_KEY or AFS_MASTER_KEY_FILE) and restore again.`,
      );
    return { text: '' };
  }
  const inside = `${META}/${KEY_FILE}`;
  await tar.extract({ file, cwd: config.dataDir, strict: true, preservePaths: false }, [inside]);
  const text = await readFile(join(config.dataDir, inside), 'utf8').catch(() => {
    throw new BackupError(`${file} says it holds the master key, and it is not in it`);
  });
  const key = parseKey(text, 'The backup');
  if (manifest.keyId && keyId(key) !== manifest.keyId)
    throw new BackupError(
      `The master key in ${file} is not the one its credentials are sealed with (${manifest.keyId})`,
    );
  if (config.masterKey) {
    if (keyId(parseKey(config.masterKey, 'AFS_MASTER_KEY')) !== keyId(key))
      throw new BackupError(
        "AFS_MASTER_KEY is another key than the backup's: unset it to use the key the backup has, or set it to that key. Nothing was changed",
      );
    return { text };
  }
  const place = config.masterKeyFile ?? join(config.dataDir, KEY_FILE);
  if (!existsSync(place)) return { file: place, write: place, text };
  if (keyId(parseKey(await readFile(place, 'utf8'), place)) !== keyId(key))
    throw new BackupError(
      `${place} is another key than the backup's: move it away and restore again. Nothing was changed`,
    );
  return { file: place, text };
}

/** AFS-521: a server with another data folder may use the same PostgreSQL database. */
async function noServerOn(database: Database): Promise<void> {
  const { rows } = await sql<{ at: string | null }>`
    select host(client_addr) as at from pg_stat_activity
    where datname = current_database() and application_name = ${SERVER_NAME}`.execute(database.db);
  if (!rows.length) return;
  const at = [...new Set(rows.map((r) => r.at).filter(Boolean))].join(' and ');
  throw new BackupError(
    `A server uses this database now${at ? ` (from ${at})` : ''}: stop it, then restore again. Nothing was changed.`,
  );
}

/**
 * Restores a backup into this server's data folder and database. The server must be stopped.
 * The database must have no data, or `force` drops its tables first; the data folder's
 * folders a backup holds must not be there, or `force` replaces them. The first start after it
 * holds the work the backup had under way (restored.ts).
 */
export async function restore(
  config: Config,
  file: string,
  options: { force?: boolean } = {},
): Promise<RestoreResult> {
  const manifest = await readManifest(file);
  const known = new Set(migrationNames());
  const unknown = manifest.migrations.filter((m) => !known.has(m));
  if (unknown.length)
    throw new BackupError(
      `The backup was made by a newer server (${manifest.server}): its database has ${unknown[0]}, which this server does not know. Restore it with that version or later.`,
    );

  // AFS-521: a server that runs would take the backup's queued runs at once: what holds them back
  // acts at a server's start only. Held until the end, so that none starts meanwhile.
  await mkdir(config.dataDir, { recursive: true });
  const hold = new FolderHold(config.dataDir);
  const held = await hold.take();
  if (held.state === 'taken')
    throw new BackupError(
      `A server runs on the data folder ${config.dataDir}: stop it, then restore again. Nothing was changed.`,
    );

  const staging = join(config.dataDir, META);
  const database = openDatabase(config.database);
  try {
    if (database.kind === 'postgres') await noServerOn(database);
    // AFS-476: all that can refuse the backup comes before anything of this server is dropped.
    await rm(staging, { recursive: true, force: true });
    const key = await keyFor(config, file, manifest);
    const db = database.db as unknown as AnyDb;
    const existing = (await db.introspection.getTables()).map((t) => t.name);
    const order = existing.length ? await tablesInOrder(db, database.kind) : [];
    // Set when this server has started before (below).
    let instance: string | undefined;
    if (existing.length) {
      // A server that only started once has its settings (instance id, setup code), its built-in
      // worker and nothing else: that is an empty database too.
      let rows = 0;
      for (const t of order.filter((n) => n !== 'setting')) {
        let query = db.selectFrom(t).select(db.fn.countAll<number>().as('n'));
        if (t === 'worker') query = query.where('built_in', '=', 0);
        const r = await query.executeTakeFirst();
        rows += Number(r?.n ?? 0);
      }
      if (rows > 0 && !options.force)
        throw new BackupError(
          'The database has data: restore into an empty one, or with --force to drop its tables first',
        );
      if (existing.includes('setting')) instance = await getSetting(db as never, INSTANCE);
    }
    // Its database is empty here, or `force` is given: what the first start made may go.
    foldersFree(config, manifest, options.force, existing.length > 0);
    // Before the drop too: a place it cannot be written to leaves this server as it was.
    if (key.write) await writeFile(key.write, key.text, { mode: 0o600, flag: 'wx' });
    const finished = await restoring(config.dataDir, file);

    if (existing.length) {
      // Children before parents, then the migrator's own tables.
      for (const t of [...order].reverse())
        await sql`drop table if exists ${sql.ref(t)}${database.kind === 'postgres' ? sql` cascade` : sql``}`.execute(
          db,
        );
      // By name: introspection does not list them, and left behind they would say every change
      // is made, and none would be made again (found by a test).
      for (const t of ['kysely_migration', 'kysely_migration_lock'])
        await sql`drop table if exists ${sql.ref(t)}`.execute(db);
    }

    for (const f of manifest.folders)
      await rm(join(config.dataDir, f), { recursive: true, force: true });
    await rm(staging, { recursive: true, force: true });
    await tar.extract({ file, cwd: config.dataDir, strict: true, preservePaths: false } as never);

    // The schema of the rows, the rows, then this server's changes.
    const last = manifest.migrations.at(-1);
    if (last) await migrateTo(db as never, last);
    let rows = 0;
    await db.transaction().execute(async (trx) => {
      for (const { name } of manifest.tables) {
        const lines = createInterface({
          input: createReadStream(join(staging, 'database', `${name}.jsonl`)),
          crlfDelay: Number.POSITIVE_INFINITY,
        });
        let batch: Record<string, unknown>[] = [];
        const flush = async () => {
          if (batch.length)
            await trx
              .insertInto(name)
              .values(batch as never)
              .execute();
          rows += batch.length;
          batch = [];
        };
        for await (const line of lines) {
          if (!line.trim()) continue;
          batch.push(JSON.parse(line));
          if (batch.length >= 100) await flush();
        }
        await flush();
      }
      // AFS-474: with the rows or not at all: whatever fails after this, a server that starts on
      // them knows they are a backup's and does not go on with their work.
      await markRestored(trx as never, manifest.createdAt);
      // AFS-477: this server's own id, not the one of the server the backup is of, which may still
      // run on the same engine: each finds its containers by it.
      await setSetting(trx as never, INSTANCE, instance ?? randomUUID());
    });
    const migrated = await migrate(db as never);
    await finished();
    return {
      manifest,
      rows,
      migrated,
      ...(key.file ? { keyFile: key.file } : {}),
      ...(held.state === 'unknown' ? { unheld: held.why } : {}),
    };
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    await database.close().catch(() => undefined);
    await hold.release();
  }
}
