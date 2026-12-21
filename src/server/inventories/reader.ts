// AFS-426 (ADR-0043 stage 2): dynamic workspace inventories. Their text is an inventory plugin's
// configuration (or a script); this server reads it with `ansible-inventory --list --export` in an
// environment's image, with the variables the credentials it names give, on its schedule, on Read
// now, and before a launch that asks for a fresh answer. The answer is kept as a YAML inventory:
// runs and the launch form read that, as they read a static one, and no container starts for them.
// A failed read keeps the last good answer and says why on the inventory and in the inbox.
import { createHash } from 'node:crypto';
import type { Kysely } from 'kysely';
import { stringify } from 'yaml';
import type { Schema } from '../db/schema';
import type { Logger } from '../log';
import { revealAll } from '../runs/credentials';
import type { Revealed } from '../secrets/credentials';
import type { MasterKey } from '../secrets/masterKey';
import { SecretResolver } from '../secrets/providers/resolver';
import { sourceFile } from './source';

export { READ_KINDS, sourceFile, sourceProblem } from './source';

/** Different answers kept of one inventory; a run of an older one is told to launch again. */
export const READS_KEPT = 50;
/** How often the schedule is looked at. */
const TICK_MS = 60_000;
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

interface Listed {
  _meta?: { hostvars?: Record<string, Record<string, unknown>> };
  [group: string]: unknown;
}

const sortedObject = <T>(o: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));

/**
 * The YAML inventory of an `ansible-inventory --list --export` answer: every host with its
 * variables under `all`, every group with its hosts, variables and child groups under it. Sorted,
 * so the same answer is the same text.
 */
export function answerText(json: string): { text: string; hosts: number; groups: number } {
  let listed: Listed;
  try {
    listed = JSON.parse(json) as Listed;
  } catch {
    throw new Error('ansible-inventory did not answer with JSON');
  }
  if (!listed || typeof listed !== 'object') throw new Error('ansible-inventory answered nothing');
  const hostvars = listed._meta?.hostvars ?? {};
  const hosts = new Map<string, Record<string, unknown>>();
  for (const [h, vars] of Object.entries(hostvars)) hosts.set(h, vars ?? {});
  const groups: Record<string, Record<string, unknown>> = {};
  let allVars: Record<string, unknown> | undefined;
  for (const [name, value] of Object.entries(listed)) {
    if (name === '_meta' || !value || typeof value !== 'object') continue;
    const g = value as { hosts?: string[]; vars?: Record<string, unknown>; children?: string[] };
    for (const h of g.hosts ?? []) if (!hosts.has(h)) hosts.set(h, {});
    if (name === 'all') {
      if (g.vars && Object.keys(g.vars).length) allVars = sortedObject(g.vars);
      continue;
    }
    if (name === 'ungrouped') continue;
    const entry: Record<string, unknown> = {};
    if (g.hosts?.length)
      entry.hosts = Object.fromEntries([...g.hosts].sort().map((h) => [h, null]));
    if (g.vars && Object.keys(g.vars).length) entry.vars = sortedObject(g.vars);
    const children = (g.children ?? []).filter((c) => c !== 'ungrouped');
    if (children.length)
      entry.children = Object.fromEntries([...children].sort().map((c) => [c, null]));
    groups[name] = entry;
  }
  const all: Record<string, unknown> = {};
  if (hosts.size)
    all.hosts = Object.fromEntries(
      [...hosts]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([h, vars]) => [h, Object.keys(vars).length ? sortedObject(vars) : null]),
    );
  if (allVars) all.vars = allVars;
  if (Object.keys(groups).length) all.children = sortedObject(groups);
  return {
    text: stringify({ all }, { lineWidth: 0, nullStr: '' }),
    hosts: hosts.size,
    groups: Object.keys(groups).length,
  };
}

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

/** Hides the secret values a read was given in what it said. */
function hide(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets.filter((v) => v.length >= 4).sort((a, b) => b.length - a.length))
    out = out.split(s).join('********');
  return out;
}

/** The end of what a failed read said: the plugin's own error is at the end. */
function shortError(message: string): string {
  const lines = message
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const text = lines.slice(-6).join(' ');
  return text.length > 1000 ? `…${text.slice(-1000)}` : text || 'The read failed';
}

export class InventoryReads {
  private timer: NodeJS.Timeout | undefined;
  private readonly reading = new Map<string, Promise<ReadOutcome>>();
  private ticking = false;

  constructor(private readonly deps: ReaderDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Whether the inventory is being read now. */
  isReading(id: string): boolean {
    return this.reading.has(id);
  }

  /** Reads the inventories whose time came, one after another. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const due = await this.deps.db
        .selectFrom('workspace_inventory')
        .select('id')
        .where('kind', '=', 'dynamic')
        .where('next_read_at', 'is not', null)
        .where('next_read_at', '<=', this.now().toISOString())
        .orderBy('next_read_at')
        .execute();
      for (const { id } of due) await this.read(id);
    } catch (e) {
      this.deps.log.warn({ err: (e as Error).message }, 'inventory schedule');
    } finally {
      this.ticking = false;
    }
  }

  /** Reads it now; a read already going on is the one waited for. Never throws. */
  read(id: string): Promise<ReadOutcome> {
    let going = this.reading.get(id);
    if (!going) {
      going = this.readOnce(id).finally(() => this.reading.delete(id));
      this.reading.set(id, going);
    }
    return going;
  }

  private async readOnce(id: string): Promise<ReadOutcome> {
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
          secrets = resolver.hidden();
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
      const answer = answerText(out);
      const kept = await this.keep(row.id, row.version, answer, next, started);
      return { ok: true, ...kept, hosts: answer.hosts, groups: answer.groups };
    } catch (e) {
      const error = hide(shortError((e as Error).message), secrets);
      await db
        .updateTable('workspace_inventory')
        .set({ failed_at: started.toISOString(), read_error: error, next_read_at: next })
        .where('id', '=', id)
        .execute();
      this.deps.log.warn({ inventory: row.name, error }, 'inventory read failed');
      return { ok: false, error };
    }
  }

  /** Keeps an answer: the same as the newest moves its time, another is a new read. */
  private async keep(
    id: string,
    version: number,
    answer: { text: string; hosts: number; groups: number },
    next: string | null,
    at: Date,
  ): Promise<{ number: number; changed: boolean }> {
    const now = at.toISOString();
    return this.deps.db.transaction().execute(async (trx) => {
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
          .execute();
      }
      await trx
        .updateTable('workspace_inventory')
        .set({ last_read: number, failed_at: null, read_error: null, next_read_at: next })
        .where('id', '=', id)
        .execute();
      return { number, changed };
    });
  }
}
