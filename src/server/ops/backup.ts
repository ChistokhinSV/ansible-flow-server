// Backup and restore (AFS-37). A backup is one .tar.gz of what the server keeps:
//   .afs-backup/manifest.json        what it is: server version, database kind, schema, rows
//   .afs-backup/database/<t>.jsonl   every table, a row a line, read in one transaction
//   .afs-backup/master.key           only with --with-key
//   repos/ tls/ output/ runs/ environments/   from the data folder
// The rows are the server's own export (only text and integer columns), so a backup of SQLite
// restores into PostgreSQL and back. It is taken while the server runs: the database first, in
// one read transaction; then the files, which only grow (a repository has at least the commits
// the rows name), put together in a folder of the backup's own (staging.ts) and each repository
// looked through (repos.ts) before the archive is made of it. Folders the server makes again are
// left out: checkouts, the probe, temporary secrets, the database file itself.
//
// Rows and files of runs are not of one moment, and need not be: a run that was going is `lost`
// after a restore (restored.ts), whatever part of its output and events came with it; one that
// was removed meanwhile has its row and no output, and one begun meanwhile the other way round.
import { randomUUID } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { link, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { type Kysely, sql, type Transaction } from 'kysely';
import * as tar from 'tar';
import type { Config } from '../config';
import { type Database, openDatabase, SERVER_NAME } from '../db/database';
import { appliedMigrations, migrate, migrateTo, migrationNames } from '../db/migrations';
import { getSetting, INSTANCE, setSetting } from '../db/settings';
import { serverMeta } from '../meta';
import { FolderHold } from '../runs/folderHold';
import { KEY_FILE, keyId, loadMasterKey, MasterKeyError, parseKey } from '../secrets/masterKey';
import {
  type BrokenRef,
  brokenRefs,
  describe,
  lacking,
  lacks,
  mendRefs,
  NoGit,
  readRefs,
  takeRepo,
  tidyRepo,
} from './repos';
import { markRestored, restoring } from './restored';
import { entries, halfOf, move, openStaging, type Staging, takeTree } from './staging';

/** Folders of the data folder a backup takes. */
export const FOLDERS = ['repos', 'tls', 'output', 'runs', 'environments'] as const;
const META = '.afs-backup';
const MIGRATION_TABLES = /^kysely_migration/;
/** About as much of a table is held in memory at once: a run's row alone can be of megabytes. */
const PAGE_BYTES = 4 * 1024 * 1024;
/**
 * AFS-567: an archive is read this much at a time. By itself tar reads 16 MB and unpacks all of it at
 * once: rows pack so well that this is hundreds of megabytes, and the restore was killed for them.
 */
const READ_BYTES = 128 * 1024;
const PAGE = { first: 20, most: 500 };

export interface Manifest {
  format: 1;
  server: string;
  createdAt: string;
  database: Database['kind'];
  /** The schema the rows are of: the database's changes, in order. */
  migrations: string[];
  /** Tables in an order that keeps their references: a table after those it points to. */
  tables: { name: string; rows: number }[];
  /** Projects whose repository is not whole in it (taken with --allow-broken). */
  broken?: string[];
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
 * PostgreSQL reads on with a cursor; SQLite by its row numbers, which every table here has. A page
 * is as many rows as the last ones were small (AFS-567).
 */
async function* pagesOf(
  trx: Transaction<Record<string, Record<string, unknown>>>,
  kind: Database['kind'],
  table: string,
  see: (row: Record<string, unknown>) => void,
): AsyncGenerator<string[]> {
  let page = PAGE.first;
  let after = Number.MIN_SAFE_INTEGER;
  if (kind === 'postgres')
    await sql`declare afs_backup no scroll cursor for select * from ${sql.ref(table)}`.execute(trx);
  const lineOf = (row: Record<string, unknown>) => {
    see(row);
    return `${JSON.stringify(row)}\n`;
  };
  for (;;) {
    let lines: string[];
    if (kind === 'postgres') {
      const { rows } = await sql<
        Record<string, unknown>
      >`fetch ${sql.lit(page)} from afs_backup`.execute(trx);
      lines = rows.map(lineOf);
    } else {
      const { rows } = await sql<Record<string, unknown> & { afs_row: number }>`
        select rowid as afs_row, * from ${sql.ref(table)}
        where rowid > ${after} order by rowid limit ${sql.lit(page)}`.execute(trx);
      after = rows.at(-1)?.afs_row ?? after;
      lines = rows.map(({ afs_row: _, ...row }) => lineOf(row));
    }
    if (lines.length) yield lines;
    if (lines.length < page) break;
    const each = lines.reduce((n, l) => n + l.length, 0) / lines.length;
    // Not at once from few to many: the rows after small ones may be large.
    page = Math.min(PAGE.most, page * 4, Math.max(1, Math.floor(PAGE_BYTES / each)));
  }
  if (kind === 'postgres') await sql`close afs_backup`.execute(trx);
}

/** The commits the rows name, by project. */
type Named = Map<string, Set<string>>;

function noteCommits(named: Named, table: string, row: Record<string, unknown>): void {
  const project = table === 'project' ? row.id : row.project_id;
  if (typeof project !== 'string') return;
  for (const [column, value] of Object.entries(row)) {
    if (!column.includes('commit') || typeof value !== 'string') continue;
    if (!/^[0-9a-f]{40}$/.test(value)) continue;
    named.set(project, (named.get(project) ?? new Set()).add(value));
  }
}

/** Writes every table's rows, read in one transaction, a row a line. */
async function exportRows(
  database: Database,
  dir: string,
): Promise<{ tables: Manifest['tables']; migrations: string[]; named: Named }> {
  const db = database.db as unknown as AnyDb;
  const migrations = await appliedMigrations(db as never);
  const order = await tablesInOrder(db, database.kind);
  const named: Named = new Map();
  const read = async (trx: Transaction<Record<string, Record<string, unknown>>>) => {
    const tables: Manifest['tables'] = [];
    for (const name of order) {
      let rows = 0;
      const lines = async function* () {
        const see = (row: Record<string, unknown>) => noteCommits(named, name, row);
        for await (const page of pagesOf(trx, database.kind, name, see)) {
          rows += page.length;
          yield page.join('');
        }
      };
      // AFS-479: a full disk ends the backup with its reason, not the process. AFS-567: the next
      // page is read once the file has taken the last one.
      await pipeline(lines, createWriteStream(join(dir, `${name}.jsonl`)));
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
  return { tables, migrations, named };
}

/** What a backup and a restore look at of a project. */
interface ProjectRow {
  id: string;
  key: string;
  name: string;
  git_url: string;
  git_ref: string;
  commit_id: string | null;
}

async function* linesOf(file: string): AsyncGenerator<string> {
  const lines = createInterface({
    input: createReadStream(file),
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  for await (const line of lines) if (line.trim()) yield line;
}

async function projectsIn(dir: string): Promise<ProjectRow[]> {
  const file = join(dir, META, 'database', 'project.jsonl');
  const projects: ProjectRow[] = [];
  if (existsSync(file)) for await (const line of linesOf(file)) projects.push(JSON.parse(line));
  return projects;
}

/** A project whose repository cannot be used as it is. */
interface BrokenRepo {
  project: ProjectRow;
  refs: BrokenRef[];
  /** AFS-568: the commit its rows say it is at is missing; the branch is at `newest`. */
  behind?: { newest?: string };
  /** In words: which project, which branch, what is wrong. */
  text: string;
}

const branchName = (ref: string) => ref.replace(/^refs\/(heads\/)?/, '');

/** The projects whose repository in `dir` (repos/<id>.git) lacks something they need. */
async function brokenRepos(dir: string, projects: ProjectRow[]): Promise<BrokenRepo[]> {
  const found: BrokenRepo[] = [];
  for (const project of projects) {
    const title = `${project.name} (${project.key})`;
    const repo = join(dir, 'repos', `${project.id}.git`);
    if (!existsSync(repo)) {
      // One with a source gets it again from there at its next sync.
      if (project.commit_id && !project.git_url)
        found.push({ project, refs: [], text: `${title}: its repository is not there` });
      continue;
    }
    const refs = await brokenRefs(repo);
    const own = `refs/heads/${project.git_ref}`;
    // AFS-568: the branch may be whole and yet not have what the database says is its newest: every
    // operation of the project would then be refused.
    const at = project.commit_id;
    if (at && !refs.some((r) => r.name === own) && (await lacking(repo, [at])).length) {
      const newest = (await readRefs(repo)).find((r) => r.name === own)?.commit;
      found.push({
        project,
        refs,
        behind: newest ? { newest } : {},
        text: `${title}: ${project.git_ref} should be at ${at.slice(0, 12)}, as the database says, and that commit is not in its repository`,
      });
      continue;
    }
    if (!refs.length) continue;
    const words = refs.slice(0, 5).map((r) => {
      return `${branchName(r.name)}${r.commit ? ` (${r.commit.slice(0, 12)})` : ''}: ${r.why}`;
    });
    if (refs.length > 5) words.push(`and ${refs.length - 5} more`);
    found.push({ project, refs, text: `${title}: ${words.join('; ')}` });
  }
  return found;
}

/**
 * The repositories, each as it was at one moment. One of a project the rows still have, and that
 * was deleted since, was put aside: it is the project's again.
 */
async function takeRepos(from: string, to: string, projects: ProjectRow[]): Promise<void> {
  await takeTree(from, to, { skip: (name, folder) => folder && /\.git$|^deleted$/.test(name) });
  for (const folder of ['', 'deleted']) {
    for (const e of (await entries(join(from, folder))) ?? []) {
      if (!e.isDirectory() || !e.name.endsWith('.git')) continue;
      const at = join(from, folder, e.name);
      await mkdir(join(to, folder), { recursive: true });
      // What is no repository is taken as it is: nobody knows what it was.
      if (!(await takeRepo(at, join(to, folder, e.name))))
        await takeTree(at, join(to, folder, e.name));
    }
  }
  const aside = ((await entries(join(to, 'deleted'))) ?? []).map((e) => e.name).sort();
  for (const p of projects) {
    const kept = aside.filter((n) => n.startsWith(`${p.id}-`)).at(-1);
    if (kept && !p.git_url && !existsSync(join(to, `${p.id}.git`)))
      await move(join(to, 'deleted', kept), join(to, `${p.id}.git`));
  }
}

/** The certificate and its key are changed file by file, in a moment: both before it or after. */
async function takeTls(from: string, to: string): Promise<void> {
  const look = async () => {
    const all = await Promise.all(
      ((await entries(from)) ?? []).map(async (e) => {
        const s = await stat(join(from, e.name)).catch(() => undefined);
        return `${e.name} ${s?.size} ${s?.mtimeMs}`;
      }),
    );
    return all.sort().join('\n');
  };
  for (let i = 0; i < 20; i++) {
    const before = await look();
    await rm(to, { recursive: true, force: true });
    await takeTree(from, to);
    await new Promise((r) => setTimeout(r, 100));
    if ((await look()) === before) return;
  }
}

/** Puts everything a backup has of the data folder together in `dir`. */
async function takeFolders(dataDir: string, dir: string, folders: readonly string[]) {
  for (const f of folders) {
    const from = join(dataDir, f);
    const to = join(dir, f);
    if (f === 'repos') await takeRepos(from, to, await projectsIn(dir));
    else if (f === 'tls') await takeTls(from, to);
    else
      await takeTree(from, to, {
        // A run's secrets that its events are masked with, before the events (eventsFile.ts): taken
        // after them they could be gone, and the events in the backup not masked.
        first: 'hidden.sealed',
        // What a build has while it goes (its registry sign-in too), and a report that arrives in
        // pieces.
        skip: (name, folder) =>
          folder &&
          (f === 'environments' ? ['context', 'registry'].includes(name) : name === 'pieces'),
      });
    // The archive names it: it was there when the backup began.
    await mkdir(to, { recursive: true });
  }
}

/** Why the repositories put together are not what the rows need; none: they are. */
async function checkRepos(config: Config, dir: string, named: Named): Promise<string[]> {
  const projects = await projectsIn(dir);
  const found = await brokenRepos(dir, projects);
  const broken = found.map((b) => b.text);
  for (const p of projects) {
    const repo = join(dir, 'repos', `${p.id}.git`);
    const live = join(config.dataDir, 'repos', `${p.id}.git`);
    if (!existsSync(repo)) continue;
    // A commit the server itself has no more (an old run's) is no fault of the backup. The one the
    // project is at is looked for above.
    const said = found.some((b) => b.behind && b.project.id === p.id) ? p.commit_id : null;
    const missing = (await lacking(repo, named.get(p.id) ?? [])).filter((c) => c !== said);
    const had = missing.length - (await lacking(live, missing)).length;
    if (had) broken.push(`${p.name} (${p.key}): ${had} commits the database names are not in it`);
  }
  return broken;
}

export interface BackupResult {
  file: string;
  manifest: Manifest;
}

/**
 * AFS-567: refuses a database no server has ever used. The command was given other settings than the
 * server then, and "0 rows in 0 tables" would be taken for a backup.
 */
async function serversDatabase({ database: at }: Config): Promise<void> {
  const none = () =>
    new BackupError(
      `No backup was made: ${at.kind === 'sqlite' ? `there is no database of a server in ${at.file}` : 'the PostgreSQL database of AFS_DATABASE_URL has no tables of a server'}. Start this command with the settings the server itself has (AFS_DATA_DIR, AFS_DATABASE_URL)`,
    );
  // Opening it would make it.
  if (at.kind === 'sqlite' && !existsSync(at.file)) throw none();
  const database = openDatabase(at);
  try {
    if (!(await appliedMigrations(database.db as never)).length) throw none();
  } finally {
    await database.close().catch(() => undefined);
  }
}

/** Takes a backup of the server's data into `file` (.tar.gz). The server may be running. */
export async function backup(
  config: Config,
  file: string,
  options: { withKey?: boolean; allowBroken?: boolean } = {},
): Promise<BackupResult> {
  const taken = () => {
    if (existsSync(file)) throw new BackupError(`${file} is there already: name another file`);
  };
  taken();
  if (!existsSync(dirname(file)))
    throw new BackupError(
      `No backup was made: there is no folder ${dirname(file)}. Make it, or name a file in another one`,
    );
  await serversDatabase(config);
  await mkdir(config.dataDir, { recursive: true });
  const staging = await openStaging(config.dataDir);
  const { dir, remove } = staging;
  const meta = join(dir, META);
  // It has its name once it is whole: a backup that is killed leaves nothing that looks like one.
  let part: string | undefined;
  const database = openDatabase(config.database);
  try {
    part = await halfOf(staging, resolve(file)).catch((e) => {
      const { code } = e as NodeJS.ErrnoException;
      if (code === 'ENOSPC') throw e;
      throw new BackupError(
        `No backup was made: ${file} cannot be written${code === 'EROFS' ? ' (the disk there is read-only)' : code === 'EACCES' || code === 'EPERM' ? ' (this account may not write there)' : ` (${code ?? (e as Error).message})`}. Name a file in another folder`,
      );
    });
    await mkdir(join(meta, 'database'), { recursive: true, mode: 0o700 });
    let key: { id: string; text?: string } | undefined;
    try {
      const k = loadMasterKey(config, false);
      key = { id: k.id, ...(options.withKey ? { text: `${k.key.toString('base64')}\n` } : {}) };
    } catch (e) {
      if (!(e instanceof MasterKeyError)) throw e;
      if (options.withKey) throw new BackupError(`There is no master key to take: ${e.message}`);
    }
    const { tables, migrations, named } = await exportRows(database, join(meta, 'database'));
    const folders = FOLDERS.filter((f) => existsSync(join(config.dataDir, f)));
    await takeFolders(config.dataDir, dir, folders);
    const broken = await checkRepos(config, dir, named);
    if (broken.length && !options.allowBroken)
      throw new BackupError(
        `No backup was made: ${broken.length === 1 ? 'a repository is' : `${broken.length} repositories are`} not whole on this server. ${broken.join('. ')}. Put it right (a project with a source gets everything from there again when its folder in ${join(config.dataDir, 'repos')} is moved away and it is synced; one without a source goes on from the newest commit that is there when a file is saved in it), or back up all the same with --allow-broken`,
      );
    const manifest: Manifest = {
      format: 1,
      server: serverMeta().version,
      createdAt: new Date().toISOString(),
      database: database.kind,
      migrations,
      tables,
      ...(broken.length ? { broken } : {}),
      ...(key ? { keyId: key.id } : {}),
      withKey: !!key?.text,
      folders,
    };
    if (key?.text) await writeFile(join(meta, KEY_FILE), key.text, { mode: 0o600 });
    await writeFile(join(meta, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    await tar.create({ gzip: true, file: part, cwd: dir, portable: true, mode: 0o600 }, [
      META,
      ...folders,
    ]);
    // On the disk before it is called written.
    const written = await open(part, 'r+');
    await written.sync().finally(() => written.close());
    // Another backup to the same file may have been quicker: a link is refused when the name is
    // taken, where a rename would put this one in its place.
    await link(part, file).then(
      () => rm(part as string, { force: true }).catch(() => undefined),
      async (e: NodeJS.ErrnoException) => {
        taken();
        // The file system there knows no links (a share, a USB disk).
        if (e.code === 'EEXIST') throw e;
        await rename(part as string, file);
      },
    );
    return { file, manifest };
  } catch (e) {
    // AFS-499: what was written of it is no backup, and would be in the way of the next one.
    if (part) await rm(part, { force: true }).catch(() => undefined);
    if ((e as NodeJS.ErrnoException).code === 'ENOSPC')
      throw new BackupError(
        `No backup was made: the disk is full. A backup needs room for the database's rows in ${config.dataDir} and for ${file}: free some, or name a file on another disk`,
      );
    if (e instanceof NoGit) throw new BackupError(`No backup was made: ${e.message}`);
    throw e;
  } finally {
    await database.close().catch(() => undefined);
    await remove().catch(() => undefined);
  }
}

/** Reads a backup's manifest without unpacking it. */
export async function readManifest(file: string): Promise<Manifest> {
  let text: string | undefined;
  await tar.list({
    file,
    maxReadSize: READ_BYTES,
    filter: (path: string) => path === `${META}/manifest.json`,
    onEntry: async (entry) => {
      text = await entry.text();
    },
  });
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
  /** AFS-567: projects whose repository was not whole in the backup, and what became of each. */
  broken: string[];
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
 * has another one: nothing could be read after the restore.
 */
async function keyFor(
  config: Config,
  file: string,
  manifest: Manifest,
  staging: string,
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
  await tar.extract(
    { file, cwd: staging, strict: true, preservePaths: false, maxReadSize: READ_BYTES },
    [inside],
  );
  const text = await readFile(join(staging, inside), 'utf8').catch(() => {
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
    `A server uses this database now${at ? ` (from ${at})` : ''}: stop it, then restore again. When its machine is gone (switched off, cut off from the network), PostgreSQL lets go of its connections within some two minutes: wait, then restore again. Those of a server before 2.0 it keeps for up to two hours, or until PostgreSQL is started again. Nothing was changed.`,
  );
}

/** What is unpacked beside the server's data, to be looked at before anything is replaced. */
const checkedFirst = (path: string) => /^(\.\/)?(\.afs-backup|repos)(\/|$)/.test(path);

/**
 * AFS-567: unpacks the rows and the repositories, and looks through every project's: a backup of an
 * earlier version, taken while somebody saved, can hold a branch without its newest commit.
 * Refused then, saying which project, unless they are to be restored all the same: its branch then
 * goes back to the commit the rows say the project was at, which such a backup has. What became of
 * each is returned, to be told.
 */
async function unpackRepos(
  config: Config,
  file: string,
  manifest: Manifest,
  staging: string,
  allowBroken = false,
): Promise<{ told: string[]; back: Map<string, string | null> }> {
  try {
    await tar.extract({
      file,
      cwd: staging,
      strict: true,
      preservePaths: false,
      maxReadSize: READ_BYTES,
      filter: checkedFirst,
    });
    const repos = join(staging, 'repos');
    for (const folder of [repos, join(repos, 'deleted')])
      for (const e of (await entries(folder)) ?? [])
        if (e.isDirectory() && e.name.endsWith('.git')) await tidyRepo(join(folder, e.name));

    const told: string[] = [];
    // AFS-568: projects whose rows are to say another commit, one that is there.
    const back = new Map<string, string | null>();
    for (const { project, refs, behind, text } of await brokenRepos(
      staging,
      await projectsIn(staging),
    )) {
      const dir = join(repos, `${project.id}.git`);
      const own = `refs/heads/${project.git_ref}`;
      const whole =
        existsSync(dir) && project.commit_id && !(await lacks(dir, [project.commit_id]));
      let then: string;
      if (!existsSync(dir)) then = 'it starts without files';
      else if (behind)
        then = behind.newest
          ? `it goes on from ${await describe(dir, behind.newest)}, the newest that is there`
          : `it starts without a commit on ${project.git_ref}`;
      else if (!refs.some((r) => r.name === own)) then = 'what is named here is left out';
      else if (!whole)
        then = `${project.git_ref} is left out: no whole commit of it is known. Older commits are still in the repository`;
      else
        then = `${project.git_ref} goes back to ${await describe(dir, project.commit_id as string)}: what was saved after it is not in this backup`;
      told.push(
        `${text}. ${allowBroken ? 'Restored all the same' : 'With --allow-broken'}: ${then}`,
      );
      if (!allowBroken || !existsSync(dir)) continue;
      if (behind) back.set(project.id, behind.newest ?? null);
      const mended = whole && refs.some((r) => r.name === own);
      await mendRefs(
        dir,
        refs,
        mended ? { name: own, commit: project.commit_id as string } : undefined,
      );
    }
    if (told.length && !allowBroken)
      throw new BackupError(
        `This backup is not whole: ${told.length === 1 ? 'the repository of one project is' : `the repositories of ${told.length} projects are`} broken in it.\n${told.map((t) => `  - ${t}`).join('\n')}\nEverything else in it can be used. Nothing was changed. Restore another backup if you have one, or this one with --allow-broken. It was made ${manifest.createdAt} by server ${manifest.server}; the server it was taken from has what is missing, if it is still there.`,
      );
    return { told, back };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOSPC')
      throw new BackupError(
        `The disk is full: a restore unpacks the repositories beside the data in ${config.dataDir} before it replaces anything. Nothing was changed`,
      );
    if (e instanceof NoGit) throw new BackupError(`${e.message}. Nothing was changed`);
    throw e;
  }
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
  options: { force?: boolean; allowBroken?: boolean } = {},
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

  const database = openDatabase(config.database);
  let staged: Staging | undefined;
  try {
    if (database.kind === 'postgres') await noServerOn(database);
    // AFS-476: all that can refuse the backup comes before anything of this server is dropped.
    staged = await openStaging(config.dataDir);
    const staging = staged.dir;
    const key = await keyFor(config, file, manifest, staging);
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
    const { told: broken, back } = await unpackRepos(
      config,
      file,
      manifest,
      staging,
      options.allowBroken,
    );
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
    if (existsSync(join(staging, 'repos')))
      await move(join(staging, 'repos'), join(config.dataDir, 'repos'));
    await tar.extract({
      file,
      cwd: config.dataDir,
      strict: true,
      preservePaths: false,
      maxReadSize: READ_BYTES,
      filter: (path: string) => !checkedFirst(path),
    });

    // The schema of the rows, the rows, then this server's changes.
    const last = manifest.migrations.at(-1);
    if (last) await migrateTo(db as never, last);
    let rows = 0;
    await db.transaction().execute(async (trx) => {
      for (const { name } of manifest.tables) {
        let batch: Record<string, unknown>[] = [];
        let bytes = 0;
        const flush = async () => {
          if (batch.length)
            await trx
              .insertInto(name)
              .values(batch as never)
              .execute();
          rows += batch.length;
          batch = [];
          bytes = 0;
        };
        for await (const line of linesOf(join(staging, META, 'database', `${name}.jsonl`))) {
          batch.push(JSON.parse(line));
          bytes += line.length;
          if (batch.length >= 100 || bytes >= PAGE_BYTES) await flush();
        }
        await flush();
      }
      for (const [id, commit] of back)
        await trx.updateTable('project').set({ commit_id: commit }).where('id', '=', id).execute();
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
      broken,
      ...(key.file ? { keyFile: key.file } : {}),
      ...(held.state === 'unknown' ? { unheld: held.why } : {}),
    };
  } finally {
    await staged?.remove().catch(() => undefined);
    await database.close().catch(() => undefined);
    await hold.release();
  }
}
