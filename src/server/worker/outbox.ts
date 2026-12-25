// AFS-331 (ADR-0041 §1.5, §3): what a job tells its server, in order, sent whether or not the
// server can be reached now. Output, views and state are gathered into numbered batches (views at
// most 2 a second); a new segment, the wait at an approval and the end follow them in order. Each
// entry is kept on disk under the data folder until the server took it, so a worker out of contact
// finishes its jobs and sends their reports on reconnect. Kept masked: no secret is written.
//
// The spool of all jobs together is held to AFS_WORKER_SPOOL_MB. Past it, a job's further output
// is not spooled: its last 10 MB are kept in memory and sent before its end, with a count of the
// lines left out; every other item (views, segments, the end) is still kept. AFS-332: the first
// 10 MB of each job's output are spooled even past it, so its report has both ends.
//
// AFS-332: a started job's folder also keeps `job.json` (its run and lease token, 0600), and each
// entry's file names its route, so a worker that restarts sends what a job left (`resume`).
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunView } from '@ansible-flow/core/protocol';
import type { ScenarioResult } from '@ansible-flow/core/scenario/scenarios';
import type { Logger } from '../log';
import type { EventItem } from '../workers/jobs';

export type Route = 'events' | 'segments' | 'wait' | 'finish';

/** How the server took an entry. */
export type Sent =
  /** Kept. */
  | 'ok'
  /** Not reached: tried again later. */
  | 'unreachable'
  /** The job is not this worker's any more (409), or the worker was revoked (401). */
  | 'gone'
  /** Refused for what it is (another 4xx): left out, the rest goes on. */
  | 'refused';

/** The spool of every job of a worker, against its size. */
export class SpoolBudget {
  used = 0;
  constructor(readonly max: number) {}
}

interface Entry {
  route: Route;
  file: string;
  bytes: number;
}

const BATCH_MS = 500;
const MAX_ITEMS = 500;
const MAX_BATCH_BYTES = 4 * 1024 * 1024;
const TAIL_BYTES = 10 * 1024 * 1024;
/** AFS-332: a job's first output kept on disk even past the spool's size. */
export const HEAD_BYTES = 10 * 1024 * 1024;
const JOB_FILE = 'job.json';
const ENTRY = /^(\d{8})\.(events|segments|wait|finish)\.json$/;

/** What a restarted worker needs to send a job's spool: kept with it once the job started. */
export interface SpooledJob {
  run: string;
  token: string;
  /** The server the token is for: never sent to another. */
  server: string;
}

export interface OutboxDeps {
  /** The job's spool folder. */
  dir: string;
  budget: SpoolBudget;
  /** `job`: the spooled job's own, for a spool resumed after a restart. */
  send: (route: Route, body: unknown, job?: SpooledJob) => Promise<Sent>;
  /** Masks a text with the job's secrets (the values the server sent). */
  mask: (text: string) => string;
  log: Logger;
  /** The server said the job is not this worker's: it stops. */
  gone: () => void;
  /** Contact lost or back, as entries are sent. */
  contact?: (ok: boolean) => void;
  /** AFS-332: kept with the spool once the job started, for a restarted worker. */
  job?: SpooledJob;
  /** Tests: the first and last output kept past the spool's size (default 10 MB each). */
  headBytes?: number;
  tailBytes?: number;
}

export class Outbox {
  private readonly entries: Entry[] = [];
  private next = 0;
  private seq = 0;
  private items: EventItem[] = [];
  private itemBytes = 0;
  private lastView: RunView | undefined;
  /** Entries are written one after the other: their order is the order they were said in. */
  private chain: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private pumping: Promise<void> | undefined;
  private closed = false;
  /**
   * Nothing is sent before the job started: the server takes a job's reports only from then.
   * What it said before goes with its end if it never starts (`beforeStart`).
   */
  private held = true;
  private dropped = false;
  private left = false;
  /** Past the spool's size: the job's last output, in memory, and the lines left out. */
  private tail: string[] = [];
  private tailBytes = 0;
  private skipped = 0;
  /** This job's output spooled so far: its first HEAD_BYTES go to disk whatever the budget. */
  private headBytes = 0;
  private wake: (() => void) | undefined;
  private emptied: (() => void)[] = [];

  constructor(private readonly deps: OutboxDeps) {}

  /** Entries waiting to be sent (batches gathered not yet counted). */
  get waiting(): number {
    return this.entries.length;
  }

  output(text: string): void {
    if (this.dropped) return;
    const over =
      this.deps.budget.used + this.itemBytes + text.length > this.deps.budget.max &&
      this.headBytes + text.length > (this.deps.headBytes ?? HEAD_BYTES);
    if (over || this.tail.length) {
      // Past the spool's size: the newest output only, in memory.
      this.tail.push(text);
      this.tailBytes += text.length;
      while (this.tailBytes > (this.deps.tailBytes ?? TAIL_BYTES) && this.tail.length > 1) {
        const gone = this.tail.shift() as string;
        this.tailBytes -= gone.length;
        this.skipped += Math.max(1, gone.split('\n').length - 1);
      }
      return;
    }
    this.headBytes += text.length;
    this.add({ kind: 'output', text, at: new Date().toISOString() });
  }

  view(view: RunView): void {
    if (this.dropped) return;
    // Coalesced: the batch carries the newest view only.
    this.lastView = view;
    this.later();
  }

  state(): void {
    if (this.dropped) return;
    this.add({ kind: 'state', at: new Date().toISOString() });
  }

  /** AFS-464: since when the container engine has not answered (null: it does again). */
  engine(since: string | null): void {
    if (this.dropped) return;
    this.items.push({ kind: 'engine', since, at: new Date().toISOString() });
    void this.gather();
  }

  /**
   * AFS-333: a step-by-step run paused (null: it goes on), with the view so far. Sent at once,
   * after what was said before it: the pages say the pause as soon as it holds.
   */
  paused(title: string | null, after: boolean, view?: RunView): void {
    if (this.dropped) return;
    const masked = view ? (JSON.parse(this.deps.mask(JSON.stringify(view))) as RunView) : undefined;
    this.items.push({
      kind: 'paused',
      title,
      ...(after ? { after } : {}),
      ...(masked ? { view: masked } : {}),
      at: new Date().toISOString(),
    });
    void this.gather();
  }

  /** AFS-45: one scenario's result of a scenario check, masked, sent at once (pages show it). */
  scenario(result: ScenarioResult): void {
    if (this.dropped) return;
    const masked = JSON.parse(this.deps.mask(JSON.stringify(result))) as ScenarioResult;
    this.items.push({ kind: 'scenario', result: masked, at: new Date().toISOString() });
    void this.gather();
  }

  /** AFS-333: the answer to a command of the server, masked, sent at once (someone waits). */
  answer(id: string, body: unknown): void {
    if (this.dropped) return;
    const masked = JSON.parse(this.deps.mask(JSON.stringify(body))) as unknown;
    this.items.push({ kind: 'answer', id, body: masked, at: new Date().toISOString() });
    void this.gather();
  }

  /** The designer's events file of one run folder, whole, as it is now. */
  events(dir: string, text: string): void {
    if (this.dropped) return;
    this.add({ kind: 'events', dir, text: this.deps.mask(text), at: new Date().toISOString() });
  }

  private add(item: EventItem): void {
    this.items.push(item);
    this.itemBytes += 'text' in item ? item.text.length : 64;
    if (this.items.length >= MAX_ITEMS || this.itemBytes >= MAX_BATCH_BYTES) void this.gather();
    else this.later();
  }

  private later(): void {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.gather();
    }, BATCH_MS);
    this.timer.unref?.();
  }

  /** What was gathered becomes the next numbered batch. */
  private async gather(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const items = this.items;
    if (this.lastView) {
      const view = JSON.parse(this.deps.mask(JSON.stringify(this.lastView))) as RunView;
      items.push({ kind: 'view', view, at: new Date().toISOString() });
    }
    this.items = [];
    this.itemBytes = 0;
    this.lastView = undefined;
    if (!items.length) return;
    this.seq += 1;
    await this.keep('events', { seq: this.seq, items });
  }

  /** The output left out, and the last of it, before an end or a wait. */
  private async flushTail(): Promise<void> {
    if (!this.tail.length) return;
    const lines = this.skipped;
    const text = `[${lines} lines of output were not kept: the worker could not reach the server and its spool was full]\n${this.tail.join('')}`;
    this.tail = [];
    this.tailBytes = 0;
    this.skipped = 0;
    this.items.push({ kind: 'output', text, at: new Date().toISOString() });
    this.itemBytes += text.length;
  }

  /** An entry after everything said so far: a segment, the wait, the end. */
  async push(route: Exclude<Route, 'events'>, body: unknown): Promise<void> {
    if (this.dropped) return;
    if (route !== 'segments') await this.flushTail();
    await this.gather();
    await this.keep(route, body);
  }

  private keep(route: Route, body: unknown): Promise<void> {
    const step = this.chain.then(() => this.write(route, body));
    this.chain = step.catch(() => undefined);
    return step;
  }

  private async write(route: Route, body: unknown): Promise<void> {
    if (this.dropped) return;
    const text = JSON.stringify(body);
    const file = join(this.deps.dir, `${String(this.next++).padStart(8, '0')}.${route}.json`);
    await mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
    await writeFile(file, text, { mode: 0o600 });
    const bytes = Buffer.byteLength(text);
    this.deps.budget.used += bytes;
    this.entries.push({ route, file, bytes });
    this.pump();
  }

  /** The job started: what it said goes now. */
  release(): void {
    const { job } = this.deps;
    if (this.held && job)
      this.chain = this.chain.then(async () => {
        await mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
        await writeFile(join(this.deps.dir, JOB_FILE), JSON.stringify(job), { mode: 0o600 });
      });
    this.held = false;
    this.pump();
  }

  /**
   * AFS-332: a job's spool left by a worker that stopped, to be sent now: undefined when there
   * is none to send (the job never started, or its files cannot be read). An end is added when
   * the job left none: the run was cut off by the restart.
   */
  static async resume(
    deps: OutboxDeps,
    server: string,
  ): Promise<{ outbox: Outbox; job: SpooledJob; added: boolean } | undefined> {
    let job: SpooledJob;
    try {
      job = JSON.parse(await readFile(join(deps.dir, JOB_FILE), 'utf8')) as SpooledJob;
    } catch {
      return undefined;
    }
    if (!job.run || !job.token || job.server !== server) return undefined;
    const names = (await readdir(deps.dir).catch(() => [] as string[])).sort();
    const outbox = new Outbox({ ...deps, job });
    let ended = false;
    for (const name of names) {
      const m = ENTRY.exec(name);
      if (!m) continue;
      const file = join(deps.dir, name);
      const text = await readFile(file).catch(() => undefined);
      if (!text) continue;
      const route = m[2] as Route;
      outbox.entries.push({ route, file, bytes: text.length });
      outbox.deps.budget.used += text.length;
      outbox.next = Number(m[1]) + 1;
      if (route === 'finish') ended = true;
    }
    if (!ended)
      await outbox.keep('finish', {
        outcome: 'failed',
        error:
          'The worker restarted while the run was going: what it said until then was sent, the rest of the run is not known. Hosts may be part-way through a step',
        endedAt: new Date().toISOString(),
      });
    outbox.release();
    return { outbox, job, added: !ended };
  }

  /** Bytes a job's spool folder holds on disk. */
  static async size(dir: string): Promise<number> {
    let n = 0;
    for (const name of await readdir(dir).catch(() => [] as string[]))
      if (ENTRY.test(name)) n += (await stat(join(dir, name)).catch(() => ({ size: 0 }))).size;
    return n;
  }

  /** The output said before a start that never came, taken out of the outbox. */
  async beforeStart(): Promise<string> {
    await this.flushTail();
    await this.gather();
    await this.chain;
    let text = '';
    for (const entry of [...this.entries]) {
      try {
        const body = JSON.parse(await readFile(entry.file, 'utf8')) as { items?: EventItem[] };
        for (const item of body.items ?? []) if (item.kind === 'output') text += item.text;
      } catch {}
      await this.remove(entry);
    }
    return text;
  }

  private pump(): void {
    if (this.held) return;
    if (this.pumping) {
      this.wake?.();
      return;
    }
    this.pumping = this.sendAll().finally(() => {
      this.pumping = undefined;
      if (this.entries.length && !this.dropped) this.pump();
      else for (const done of this.emptied.splice(0)) done();
    });
  }

  private async sendAll(): Promise<void> {
    let pause = 1000;
    while (this.entries.length && !this.dropped) {
      const entry = this.entries[0] as Entry;
      let body: unknown;
      try {
        body = JSON.parse(await readFile(entry.file, 'utf8'));
      } catch (e) {
        this.deps.log.error({ err: e }, 'A spooled report could not be read: it is left out');
        await this.remove(entry);
        continue;
      }
      const sent = await this.deps
        .send(entry.route, body, this.deps.job)
        .catch(() => 'unreachable' as const);
      if (sent === 'unreachable') {
        this.deps.contact?.(false);
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, pause);
          t.unref?.();
          this.wake = () => {
            clearTimeout(t);
            resolve();
          };
        });
        this.wake = undefined;
        pause = Math.min(pause * 2, 15_000);
        continue;
      }
      pause = 1000;
      this.deps.contact?.(true);
      if (sent === 'gone') {
        await this.drop();
        this.deps.gone();
        return;
      }
      if (sent === 'refused')
        this.deps.log.warn({ route: entry.route }, 'The server refused a report: it is left out');
      await this.remove(entry);
    }
  }

  /** Tries now (contact is back), not at the end of the pause. */
  retry(): void {
    this.wake?.();
  }

  private async remove(entry: Entry): Promise<void> {
    this.entries.shift();
    this.deps.budget.used -= entry.bytes;
    await rm(entry.file, { force: true });
  }

  /** Nothing more of this job will be sent (it is not this worker's): the spool goes. */
  async drop(): Promise<void> {
    this.dropped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const e of this.entries) this.deps.budget.used -= e.bytes;
    this.entries.length = 0;
    this.items = [];
    this.tail = [];
    await rm(this.deps.dir, { recursive: true, force: true });
  }

  /**
   * AFS-464: the worker stops and does not know how the job ended: its spool stays, and the next
   * start sends it with an end that says so (`resume`), once the job's container is gone.
   */
  leave(): void {
    this.left = true;
  }

  /** The job is over here: what is left is sent, then its spool folder goes. */
  async close(): Promise<void> {
    // Never started and never ended (lost before its start): there is no one to tell.
    if (this.held) {
      await this.drop();
      return;
    }
    if (!this.dropped) {
      await this.flushTail();
      await this.gather();
    }
    this.closed = true;
    await this.sent();
    if (this.left) return;
    await rm(this.deps.dir, { recursive: true, force: true });
  }

  /** Resolves once every entry was sent (or the job was dropped). */
  sent(): Promise<void> {
    if (!this.entries.length && !this.pumping) return Promise.resolve();
    return new Promise((resolve) => this.emptied.push(resolve));
  }
}
