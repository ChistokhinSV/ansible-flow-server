// AFS-426 (ADR-0043 stage 2): dynamic workspace inventories. Their text is an inventory plugin's
// configuration (or a script); this server reads it with `ansible-inventory --list --export` in an
// environment's image, with the variables the credentials it names give, on its schedule, on Read
// now, and before a launch that asks for a fresh answer. The answer is kept as a YAML inventory (answer.ts):
// runs and the launch form read that, as they read a static one, and no container starts for them.
// A failed read keeps the last good answer and says why on the inventory and in the inbox.
import { createHash } from 'node:crypto';
import type { Kysely, UpdateQueryBuilder, UpdateResult } from 'kysely';
import type { Schema, WorkspaceInventoryTable } from '../db/schema';
import { hiddenValues } from '../inventory/mask';
import type { Logger } from '../log';
import { revealAll } from '../runs/credentials';
import type { Revealed } from '../secrets/credentials';
import type { MasterKey } from '../secrets/masterKey';
import { SecretResolver } from '../secrets/providers/resolver';
import { hideSaid, secretShower } from '../secrets/said';
import { ANSWER_FORM, answerText } from './answer';
import { readProblem, sourceFile } from './source';
import { neededByRuns } from './store';

export { answerText } from './answer';
export { READ_KINDS, sourceFile, sourceProblem } from './source';

/** Different answers kept of one inventory, besides those of runs that have not ended. */
export const READS_KEPT = 50;
/** A read is begun again this often when its configuration keeps changing under it. */
const MOVED_TRIES = 5;
/** The configuration changed while it was read: what the read said is of another one. */
class Moved extends Error {}

/** How often the schedule is looked at. */
const TICK_MS = 60_000;
/** Reads of the schedule at once: a source that does not answer holds one place, not the others. */
export const READS_AT_ONCE = 4;
/** An answer is at most this large. */
export const ANSWER_MAX_BYTES = 32 * 1024 * 1024;

/** What reading an inventory needs of the server's container engine. */
export interface SourceRead {
  image: string;
  /** The configuration's file name (a plugin checks it: `nb_inventory.yml`, `aws_ec2.yml`). */
  file: string;
  text: string;
  /** A script: written executable. */
  script: boolean;
  env: Record<string, string>;
}

/** Runs `ansible-inventory --list --export` over the source: its standard output (JSON). */
export type ReadSource = (read: SourceRead) => Promise<string>;

export interface ReaderDeps {
  db: Kysely<Schema>;
  key?: MasterKey;
  log: Logger;
  read: ReadSource;
  /** The image an environment reads with (none: the server's default); why there is none. */
  imageFor(environment: string | null): Promise<{ image?: string; why?: string }>;
  now?: () => Date;
}

export type ReadOutcome =
  | { ok: true; number: number; changed: boolean; hosts: number; groups: number }
  | { ok: false; error: string };

/** The variables a read gives the plugin: an env credential's, a NetBox address and token. */
export function readEnv(credentials: Revealed[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const c of credentials) {
    if (c.kind === 'env') Object.assign(env, c.secret);
    else if (c.kind === 'netbox') {
      // The names netbox.netbox.nb_inventory reads when its configuration does not say them.
      if (c.fields.address) env.NETBOX_API = String(c.fields.address);
      if (c.secret.token) env.NETBOX_TOKEN = c.secret.token;
    }
  }
  return env;
}

/** What a failed read said, on one line: its end, where it is long. */
function shortError(message: string): string {
  const lines = message
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const text = lines.join(' ');
  return text.length > 1000 ? `…${text.slice(-1000)}` : text || 'The read failed';
}

/** The update only while the inventory is set up as `row` was: text, image, credentials, how often. */
function sameConfiguration(
  update: UpdateQueryBuilder<Schema, 'workspace_inventory', 'workspace_inventory', UpdateResult>,
  row: WorkspaceInventoryTable,
) {
  return update
    .where('id', '=', row.id)
    .where('version', '=', row.version)
    .where('every_minutes', row.every_minutes === null ? 'is' : '=', row.every_minutes)
    .where('environment_id', row.environment_id === null ? 'is' : '=', row.environment_id)
    .where('credentials_json', row.credentials_json === null ? 'is' : '=', row.credentials_json);
}

export class InventoryReads {
  private timer: NodeJS.Timeout | undefined;
  private readonly reading = new Map<
    string,
    { now: Promise<ReadOutcome>; next?: Promise<ReadOutcome> }
  >();
  /** Those the schedule reads now or next, and what waits for a place. */
  private readonly taken = new Set<string>();
  private free = READS_AT_ONCE;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly deps: ReaderDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    void this.renewOld().finally(() => this.tick());
  }

  /**
   * AFS-489, AFS-490: an answer an older server kept, or kept for an older configuration, is not
   * run with: such inventories are read now.
   */
  private async renewOld(): Promise<void> {
    try {
      await this.deps.db
        .updateTable('workspace_inventory')
        .set({ next_read_at: this.now().toISOString() })
        .where('kind', '=', 'dynamic')
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom('workspace_inventory_read')
              .select('number')
              .whereRef('inventory_id', '=', 'workspace_inventory.id')
              .whereRef('number', '=', 'workspace_inventory.last_read')
              .where((or) =>
                or.or([
                  or('text', 'not like', `${ANSWER_FORM}%`),
                  or(
                    'workspace_inventory_read.version',
                    '!=',
                    or.ref('workspace_inventory.version'),
                  ),
                ]),
              ),
          ),
        )
        .execute();
    } catch (e) {
      this.deps.log.warn({ err: (e as Error).message }, 'inventory schedule');
    }
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Whether the inventory is being read now. */
  isReading(id: string): boolean {
    return this.reading.has(id);
  }

  /** Reads the inventories whose time came, a few at once; a tick before may still be reading. */
  async tick(): Promise<void> {
    try {
      const due = await this.deps.db
        .selectFrom('workspace_inventory')
        .select(['id', 'failed_at'])
        .where('kind', '=', 'dynamic')
        .where('next_read_at', 'is not', null)
        .where('next_read_at', '<=', this.now().toISOString())
        .orderBy('next_read_at')
        .execute();
      // Those that failed last time come last: many of them would take every place first.
      due.sort((a, b) => Number(a.failed_at !== null) - Number(b.failed_at !== null));
      const more = due.filter(({ id }) => !this.taken.has(id));
      for (const { id } of more) this.taken.add(id);
      await Promise.all(more.map(({ id }) => this.inPlace(id)));
    } catch (e) {
      this.deps.log.warn({ err: (e as Error).message }, 'inventory schedule');
    }
  }

  /** Reads it when one of the schedule's places is free. */
  private async inPlace(id: string): Promise<void> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((r) => this.waiting.push(r));
    try {
      await this.read(id);
    } finally {
      this.taken.delete(id);
      const next = this.waiting.shift();
      if (next) next();
      else this.free++;
    }
  }

  /** Reads it as its schedule does; a read already going on is the one waited for. Never throws. */
  read(id: string): Promise<ReadOutcome> {
    return this.reading.get(id)?.now ?? this.begin(id);
  }

  /**
   * AFS-490: reads it now, for someone who asked: a read that began before does not have what was
   * changed since, so another follows it. Those who ask meanwhile share that one.
   */
  readFresh(id: string): Promise<ReadOutcome> {
    const going = this.reading.get(id);
    if (!going) return this.begin(id);
    going.next ??= going.now.then(() => this.read(id));
    return going.next;
  }

  private begin(id: string): Promise<ReadOutcome> {
    const now = this.readLatest(id).finally(() => this.reading.delete(id));
    this.reading.set(id, { now });
    return now;
  }

  /** Reads with the configuration there is when the answer comes: one changed meanwhile again. */
  private async readLatest(id: string): Promise<ReadOutcome> {
    try {
      for (let tries = 0; tries < MOVED_TRIES; tries++) {
        const outcome = await this.readOnce(id);
        if (outcome) return outcome;
      }
      return {
        ok: false,
        error: 'Its configuration keeps changing while it is read: read it again',
      };
    } catch (e) {
      // The database: nothing was kept, and the next read tries again.
      this.deps.log.warn({ err: (e as Error).message }, 'inventory read');
      return { ok: false, error: 'The read could not be kept: try again' };
    }
  }

  /** Undefined: its configuration changed while it was read, and nothing was kept. */
  private async readOnce(id: string): Promise<ReadOutcome | undefined> {
    const { db } = this.deps;
    const row = await db
      .selectFrom('workspace_inventory')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row || row.kind !== 'dynamic') return { ok: false, error: 'No such dynamic inventory' };
    const started = this.now();
    const every = row.every_minutes ?? 0;
    const next = every > 0 ? new Date(started.getTime() + every * 60_000).toISOString() : null;
    let secrets: string[] = [];
    let given: string[] = [];
    try {
      const { image, why } = await this.deps.imageFor(row.environment_id);
      if (!image) throw new Error(why ?? 'No image to read it in');
      const ids = JSON.parse(row.credentials_json ?? '[]') as string[];
      let credentials: Revealed[] = [];
      if (ids.length) {
        if (!this.deps.key)
          throw new Error('This server keeps no credentials (no master key is set)');
        const resolver = new SecretResolver(db, this.deps.key, {
          log: this.deps.log,
          purpose: `reading the inventory ${row.name}`,
        });
        try {
          credentials = await revealAll(db, this.deps.key, ids, resolver);
          given = resolver.hidden();
          secrets = [...given];
        } finally {
          await resolver.close();
        }
        if (credentials.length < ids.length)
          throw new Error('A credential it reads with is gone: pick them again');
      }
      const env = readEnv(credentials);
      secrets.push(...Object.values(env), ...credentials.flatMap((c) => Object.values(c.secret)));
      const { file, script } = sourceFile(row.text);
      const out = await this.deps.read({ image, file, text: row.text, script, env });
      if (Buffer.byteLength(out) > ANSWER_MAX_BYTES)
        throw new Error('The answer is larger than 32 MiB');
      // The values the credentials keep secret, not an address: a source may give one back as a
      // variable whose name does not say so. A run gets it; the pages do not show it.
      const answer = answerText(
        out,
        secretShower([...given, ...credentials.flatMap((c) => Object.values(c.secret))]),
      );
      const kept = await this.keep(row, answer, next, started);
      return { ok: true, ...kept, hosts: answer.hosts, groups: answer.groups };
    } catch (e) {
      if (e instanceof Moved) return undefined;
      // Hidden before it is cut: half a secret is one too. AFS-488: those of its text as well.
      const error = shortError(
        readProblem(
          hideSaid((e as Error).message, [...secrets, ...hiddenValues(row.text)]),
          row.text,
        ),
      );
      const done = await sameConfiguration(
        db
          .updateTable('workspace_inventory')
          .set({ failed_at: started.toISOString(), read_error: error, next_read_at: next }),
        row,
      ).executeTakeFirst();
      if (Number(done.numUpdatedRows) !== 1) return undefined;
      this.deps.log.warn({ inventory: row.name, error }, 'inventory read failed');
      return { ok: false, error };
    }
  }

  /** Keeps an answer: the same as the newest moves its time, another is a new read. */
  private async keep(
    row: WorkspaceInventoryTable,
    answer: { text: string; hosts: number; groups: number },
    next: string | null,
    at: Date,
  ): Promise<{ number: number; changed: boolean }> {
    const now = at.toISOString();
    const { id, version } = row;
    return this.deps.db.transaction().execute(async (trx) => {
      // First, so a change of the configuration comes before this or after it, never within.
      const held = await sameConfiguration(
        trx
          .updateTable('workspace_inventory')
          .set({ failed_at: null, read_error: null, next_read_at: next }),
        row,
      ).executeTakeFirst();
      if (Number(held.numUpdatedRows) !== 1) throw new Moved();
      const newest = await trx
        .selectFrom('workspace_inventory_read')
        .select(['number', 'text'])
        .where('inventory_id', '=', id)
        .orderBy('number', 'desc')
        .executeTakeFirst();
      const hash = (t: string) => createHash('sha256').update(t).digest('hex');
      let number: number;
      let changed = false;
      if (newest && hash(newest.text) === hash(answer.text)) {
        number = newest.number;
        await trx
          .updateTable('workspace_inventory_read')
          .set({ last_at: now, version })
          .where('inventory_id', '=', id)
          .where('number', '=', number)
          .execute();
      } else {
        number = (newest?.number ?? 0) + 1;
        changed = true;
        await trx
          .insertInto('workspace_inventory_read')
          .values({
            inventory_id: id,
            number,
            text: answer.text,
            hosts: answer.hosts,
            groups: answer.groups,
            version,
            first_at: now,
            last_at: now,
          })
          .execute();
        await trx
          .deleteFrom('workspace_inventory_read')
          .where('inventory_id', '=', id)
          .where('number', '<=', number - READS_KEPT)
          .where('number', 'not in', neededByRuns(trx, id, 'inventory_read'))
          .execute();
      }
      await trx
        .updateTable('workspace_inventory')
        .set({ last_read: number })
        .where('id', '=', id)
        .execute();
      return { number, changed };
    });
  }
}
