// Which server takes the work of a PostgreSQL database. Runs, schedules and builds are in the
// database, but the repositories and the outputs are in the data folder of one server: a second
// server on the same database, with a data folder of its own, would take runs it cannot prepare.
// So the database's work belongs to one data folder. Its server writes a row again and again; a
// server with another folder serves its pages, takes nothing, and says so.
//
// Nobody is locked out by it. The same folder (a restart, a crash, an upgrade that starts the new
// container beside the old one) has the work at once: which of two on one folder takes it is
// runs/folderHold.ts. A server with another folder takes over once the row has stood still for
// TAKE_AFTER_MS while the database was answering: longer than a restart, so a forgotten second
// server does not take the work in between. The folder the database is of stays its `home`: when
// its server is back it asks for the work, and the other one gives it back at its next look.
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { Kysely } from 'kysely';
import type { Logger } from '../log';
import type { Schema } from './schema';

/** Where the database says whose work it is. */
export const HOLDER = 'server.holder';
const FOLDER_ID = 'server.id';

const BEAT_MS = 10_000;
/** A look without an answer is given up: a database that hangs must not stop the next one. */
const ANSWER_MS = 8_000;
/** Less than the next two: a server cut off from the database lets go before another takes over. */
const HELD_FOR_MS = 40_000;
const HOME_AFTER_MS = 60_000;
const TAKE_AFTER_MS = 120_000;
/** A folder that has had the work this long is the home: the old one is not coming back. */
const HOME_FOR_MS = 24 * 60 * 60 * 1000;

interface Row {
  /** The folder the database is of, and the one whose server has the work. */
  home: string;
  folder: string;
  /** Since when that folder has it. */
  since: string;
  /** The home folder's server is back and asks for the work. */
  wanted?: boolean;
  /** The process that wrote last, and how often: another word each time. */
  by: string;
  beat: number;
  host: string;
  at: string;
}

export interface WorkHoldOptions {
  beatMs?: number;
  /** A clock that never jumps, in ms: the machine's own may be set, and two differ. */
  clock?: () => number;
}

/** The data folder's own id, made at its first start; the folder keeps it. */
async function folderId(dir: string): Promise<string> {
  const file = join(dir, FOLDER_ID);
  await writeFile(file, `${randomUUID()}\n`, { flag: 'wx', mode: 0o600 }).catch((e) => {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  });
  const id = (await readFile(file, 'utf8')).trim();
  if (id) return id;
  // Cut off as it was made (a full disk): made again.
  const next = randomUUID();
  await writeFile(file, `${next}\n`, { mode: 0o600 });
  return next;
}

function rowOf(value: string | undefined): Row | undefined {
  try {
    return value === undefined ? undefined : (JSON.parse(value) as Row);
  } catch {
    return undefined;
  }
}

export class WorkHold {
  private readonly me = randomUUID();
  private readonly clock: () => number;
  private folder = '';
  private beats = 0;
  /** When this server last wrote that the work is its own; undefined: it is not. */
  private held?: number;
  /** The other server's last word, and when it was first seen, by this server's clock. */
  private seen?: { word: string; since: number };
  private timer?: NodeJS.Timeout;
  private going?: Promise<void>;
  private asking?: Promise<void>;
  /** Called each time the work becomes this server's. */
  onHeld?: () => void;

  constructor(
    private readonly db: Kysely<Schema>,
    private readonly dir: string,
    private readonly log: Logger,
    private readonly options: WorkHoldOptions = {},
  ) {
    this.clock = options.clock ?? (() => performance.now());
  }

  /** Whether this server may take work now. */
  get holds(): boolean {
    return this.held !== undefined && this.clock() - this.held < HELD_FOR_MS;
  }

  /** Why no run is taken, for people whose run waits; undefined when it is another reason. */
  get notTaking(): string | undefined {
    if (this.holds) return undefined;
    return this.seen
      ? 'takes no runs: another server works on its database'
      : 'waits for its database, which does not answer';
  }

  /**
   * AFS-568: why this server may not change a repository now, for whoever asked; undefined: it may.
   * The commit would be in this server's folder only, and the database would name it to the server
   * that has the work. The database is asked, not `holds`: a machine that slept or was cut off
   * finds out here, before the change. It counts as this server's look, so another one waits anew.
   * AFS-568: `unknown` is no answer about whose the work is: never taken for "another server's".
   */
  async notChanging(): Promise<string | { unknown: string } | undefined> {
    const unknown = {
      unknown:
        'Nothing was changed: the database of this server does not answer. Try again in a moment.',
    };
    this.asking ??= (async () => {
      // Asked before `start` was through: the pages are served a moment earlier.
      if (!this.folder) this.folder = await folderId(this.dir);
      await this.look();
    })().finally(() => {
      this.asking = undefined;
    });
    try {
      await this.within(this.asking);
    } catch (e) {
      this.log.warn({ err: e }, 'A change was refused: whose work the database has is not known');
      return unknown;
    }
    if (this.holds) return undefined;
    // The row changed under the look, or was not there: no other server has been seen.
    if (!this.seen) return unknown;
    return 'Nothing was changed: another server works on the database of this one, and what is saved here would be missing there. Use that server. If it is gone, this one takes over within some two minutes: then try again.';
  }

  /** Rejects when the database does not answer, as the rest of a start does. */
  async start(): Promise<void> {
    this.folder = await folderId(this.dir);
    await this.look();
    this.timer = setInterval(() => {
      this.going ??= this.within(this.look())
        .catch((e) => {
          // Not seen now: whether the other one went on writing is not known, so wait anew.
          if (this.seen) this.seen.since = this.clock();
          this.log.debug({ err: e }, 'Whose work the database has could not be asked');
        })
        .finally(() => {
          this.going = undefined;
        });
    }, this.options.beatMs ?? BEAT_MS);
    this.timer.unref();
  }

  /** The row stays: the same folder needs no leave, and another one waits as after a crash. */
  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.going;
    this.held = undefined;
  }

  private async within(work: Promise<void>): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, no) => {
      timer = setTimeout(() => no(new Error(`No answer in ${ANSWER_MS} ms`)), ANSWER_MS);
    });
    await Promise.race([work, late]).finally(() => clearTimeout(timer));
  }

  /** Writes this server's row, or looks at the other's. */
  async look(): Promise<void> {
    // From before it is written: another server counts from when it reads it.
    const at = this.clock();
    const had = await this.read();
    const row = rowOf(had);
    if (row && row.folder !== this.folder) {
      if (await this.waits(row, had as string, at)) return;
      this.log.warn(
        { host: row.host, last: row.at },
        'The other server on this database has stopped answering: this one takes its work over',
      );
    } else if (row?.wanted && row.home !== this.folder) {
      // The home folder's server has it from here; what this one has in hand goes on.
      const back = { ...row, folder: row.home, since: new Date().toISOString(), wanted: false };
      if (!(await this.write(had, back))) return;
      this.held = undefined;
      this.seen = { word: `${this.me} ${this.beats}`, since: at };
      this.sayOther(row.host, row.at, false);
      return;
    }
    const time = new Date();
    const since = row?.folder === this.folder ? row.since : time.toISOString();
    const settled = time.getTime() - Date.parse(since) > HOME_FOR_MS;
    const mine = { home: row && !settled ? row.home : this.folder, folder: this.folder, since };
    if (!(await this.write(had, mine))) {
      // Written by another in between: ours too when it is of the same folder.
      const now = rowOf(await this.read());
      if (now?.folder !== this.folder || now.wanted) return;
    }
    const taken = this.held === undefined;
    if (taken && this.seen) this.log.info('This server takes the work of its database now');
    this.seen = undefined;
    this.held = at;
    if (taken) this.onHeld?.();
  }

  /** Whether another folder's server keeps the work; the home folder's asks it for it. */
  private async waits(row: Row, had: string, at: number): Promise<boolean> {
    const home = row.home === this.folder;
    const word = `${row.by} ${row.beat}`;
    this.held = undefined;
    if (this.seen?.word !== word) {
      if (!this.seen) this.sayOther(row.host, row.at, home);
      this.seen = { word, since: at };
    }
    if (at - this.seen.since >= (home ? HOME_AFTER_MS : TAKE_AFTER_MS)) return false;
    if (home && !row.wanted) await this.swap(had, JSON.stringify({ ...row, wanted: true }));
    return true;
  }

  private sayOther(host: string, last: string, home: boolean): void {
    this.log.error(
      { host, last },
      `Another server works on this database with a data folder of its own: this one takes no runs, fires no schedules and builds nothing. Never run two servers on one database: stop one of them, or give one a database of its own. ${
        home
          ? 'The database is of this server: it asks for the work back, which takes up to a minute'
          : `If the other one is gone, this one takes over after ${TAKE_AFTER_MS / 60_000} minutes`
      }`,
    );
  }

  private async read(): Promise<string | undefined> {
    const row = await this.db
      .selectFrom('setting')
      .select('value')
      .where('name', '=', HOLDER)
      .executeTakeFirst();
    return row?.value;
  }

  private write(
    had: string | undefined,
    row: Pick<Row, 'home' | 'folder' | 'since' | 'wanted'>,
  ): Promise<boolean> {
    this.beats += 1;
    const { home, folder, since } = row;
    const at = new Date().toISOString();
    const next: Row = { home, folder, since, by: this.me, beat: this.beats, host: hostname(), at };
    return this.swap(had, JSON.stringify(next));
  }

  /** Only over the row that was read: of two that write at once, one has it. */
  private async swap(had: string | undefined, value: string): Promise<boolean> {
    const updated_at = new Date().toISOString();
    if (had === undefined) {
      const made = await this.db
        .insertInto('setting')
        .values({ name: HOLDER, value, updated_at })
        .onConflict((conflict) => conflict.column('name').doNothing())
        .executeTakeFirst();
      return Number(made.numInsertedOrUpdatedRows ?? 0) > 0;
    }
    const done = await this.db
      .updateTable('setting')
      .set({ value, updated_at })
      .where('name', '=', HOLDER)
      .where('value', '=', had)
      .executeTakeFirst();
    return Number(done.numUpdatedRows) > 0;
  }
}
