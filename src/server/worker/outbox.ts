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
//
// AFS-472: a report the server or a proxy does not take is never just left out: what was missed is
// said in its place, under the same number, so what follows still arrives. A disk that takes
// nothing more is no reason to lose a report either: it waits in memory.
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunView } from '@ansible-flow/core/protocol';
import type { ScenarioResult } from '@ansible-flow/core/scenario/scenarios';
import type { Logger } from '../log';
import { WORKER_RESTARTED } from '../runs/cut';
import { maskAnswer, maskEvents, maskJson, maskView } from '../runs/hideRun';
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
  /** Refused for what it is (another 4xx). */
  | 'refused'
  /** Too large for the server or a proxy before it, also in pieces. */
  | 'too-large'
  /** AFS-472: the server kept the batches up to this one, and misses those before this entry. */
  | { after: number };

/** The spool of every job of a worker, against its size. */
export class SpoolBudget {
  used = 0;
  constructor(readonly max: number) {}
}

interface Entry {
  route: Route;
  file: string;
  bytes: number;
  /** AFS-472: the disk did not take it: what it says, kept in memory. */
  text?: string;
}

type Batch = { seq: number; items: EventItem[] };

const BATCH_MS = 500;
const MAX_ITEMS = 500;
const MAX_BATCH_BYTES = 4 * 1024 * 1024;
const TAIL_BYTES = 10 * 1024 * 1024;
/** AFS-332: a job's first output kept on disk even past the spool's size. */
export const HEAD_BYTES = 10 * 1024 * 1024;
const JOB_FILE = 'job.json';
/**
 * AFS-472: beside job.json while the server's answer to the job's start is awaited: with it,
 * nothing of the job ran. Taking it away needs no space on the disk.
 */
const STARTING_FILE = 'starting';
/** AFS-472: a gap in the batches the server has is filled in up to this many. */
const MAX_GAP = 2_000;
/** AFS-472: a batch that is too large is cut down to no less than this. */
const LEAST_BYTES = 8 * 1024;
/** What the server takes as an error at most (its route's limit). */
const MAX_ERROR = 4_000;

/** Why a run did not begin though the server may have it as started. */
export const NOT_STARTED =
  "Not started: the worker did not get the server's answer that it may begin, so nothing ran on any device. Run it again";
const NOT_STARTED_RESTART =
  "Not started: the worker restarted before it had the server's answer that it may begin, so nothing ran on any device. Run it again";

const note = (text: string): EventItem => ({
  kind: 'output',
  text: `\n[${text}]\n`,
  at: new Date().toISOString(),
});
const linesIn = (text: string) => text.split('\n').length - (text.endsWith('\n') ? 1 : 0);

/** AFS-472: a batch cut to about `max` bytes: its first output, no copies of what is kept elsewhere. */
export function cutBatch(items: EventItem[], max: number): EventItem[] {
  let room = max / 2;
  let missing = 0;
  let record = false;
  const out: EventItem[] = [];
  for (const item of items) {
    if (item.kind === 'output') {
      if (item.text.length <= room) {
        room -= item.text.length;
        out.push(item);
      } else {
        room = 0;
        missing += linesIn(item.text);
      }
    } else if (item.kind === 'events' || item.kind === 'view') record ||= item.kind === 'events';
    else if (item.kind === 'paused') {
      const { view: _view, ...rest } = item;
      out.push(rest);
    } else if (item.kind === 'answer' && JSON.stringify(item.body).length > LEAST_BYTES / 8)
      out.push({
        ...item,
        body: {
          error: 'The answer was too large to send to the server',
          answer: { error: 'The answer was too large to send to the server' },
        },
      });
    else if (item.kind === 'scenario' && JSON.stringify(item).length > max / 4) record = true;
    else out.push(item);
  }
  if (missing)
    out.push(
      note(
        `${missing} lines of output are missing here: they were too large to send to the server. Ask for a higher limit on the size of a request in the proxy before the server`,
      ),
    );
  if (record)
    out.push(
      note(
        'A copy of the record of the steps was too large to send to the server: it may miss some',
      ),
    );
  return out;
}

/** What is sent in place of an entry; `max`: the size it was cut to (0: nothing less is left). */
interface Lesser {
  body: unknown;
  max: number;
}

/** AFS-472: what can still be said of an entry the server did not take; undefined: nothing. */
function lesser(
  route: Route,
  whole: unknown,
  why: 'refused' | 'too-large',
  max: number | undefined,
): Lesser | undefined {
  if (max === 0 || whole === undefined || route === 'segments') return undefined;
  if (route !== 'events') return { body: lesserEnd(route, whole), max: 0 };
  const { seq, items } = whole as Batch;
  const next = why === 'too-large' ? Math.floor((max ?? JSON.stringify(whole).length) / 2) : 1;
  if (next >= LEAST_BYTES) return { body: { seq, items: cutBatch(items, next) }, max: next };
  const lines = items.reduce((n, i) => n + (i.kind === 'output' ? linesIn(i.text) : 0), 0);
  const said = note(
    `The server did not take a part of what the run said here: ${lines} lines of output are missing`,
  );
  // Once with the pause and the engine's state (a person waits for them), then without.
  const kept =
    max === 1
      ? []
      : items.flatMap((i): EventItem[] => {
          if (i.kind === 'engine') return [i];
          if (i.kind !== 'paused') return [];
          const { view: _view, ...rest } = i;
          return [rest];
        });
  return { body: { seq, items: [said, ...kept] }, max: kept.length ? 1 : 0 };
}

/** AFS-472: an end or a wait the server does not take, as an end it can take. */
function lesserEnd(route: Route, body: unknown): Record<string, unknown> {
  const endedAt = new Date().toISOString();
  if (route === 'wait')
    return {
      outcome: 'failed',
      error:
        'The run reached an approval, but the server did not take its report of it, so nobody can be asked: the run ended there. The steps before the approval did run',
      endedAt,
    };
  const b = body as { outcome: string; error?: string; endedAt?: string };
  const lost =
    'the server did not take its results: see its output, and check the devices it was for';
  return {
    // Its results are not known here: not shown as a run that went well.
    outcome: b.outcome === 'succeeded' ? 'failed' : b.outcome,
    error: (b.outcome === 'succeeded'
      ? `The run ended as succeeded on the worker, but ${lost}`
      : `${b.error ?? `The run ended as ${b.outcome}`} (${lost})`
    ).slice(0, MAX_ERROR),
    endedAt: b.endedAt ?? endedAt,
  };
}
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
  /** AFS-472: bytes of the entries the disk did not take, and whether it was said. */
  private memory = 0;
  private saidDisk = false;
  /** job.json is there. */
  private noted = false;

  constructor(private readonly deps: OutboxDeps) {}

  /** Entries waiting to be sent (batches gathered not yet counted). */
  get waiting(): number {
    return this.entries.length;
  }

  output(text: string): void {
    if (this.dropped) return;
    const kept = this.deps.tailBytes ?? TAIL_BYTES;
    const over =
      // AFS-472: what waits in memory for want of a disk is held to a size as well.
      this.memory + this.itemBytes > kept ||
      (this.deps.budget.used + this.itemBytes + text.length > this.deps.budget.max &&
        this.headBytes + text.length > (this.deps.headBytes ?? HEAD_BYTES));
    if (over || this.tail.length) {
      // Past the spool's size: the newest output only, in memory.
      this.tail.push(text);
      this.tailBytes += text.length;
      while (this.tailBytes > kept && this.tail.length > 1) {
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
    const masked = view ? maskView(view, this.deps.mask) : undefined;
    this.items.push({
      kind: 'paused',
      // What the server takes of a title: a longer one refused the whole batch.
      title: title?.slice(0, 300) ?? null,
      ...(after ? { after } : {}),
      ...(masked ? { view: masked } : {}),
      at: new Date().toISOString(),
    });
    void this.gather();
  }

  /** AFS-45: one scenario's result of a scenario check, masked, sent at once (pages show it). */
  scenario(result: ScenarioResult): void {
    if (this.dropped) return;
    const masked = maskJson(result, this.deps.mask);
    this.items.push({ kind: 'scenario', result: masked, at: new Date().toISOString() });
    void this.gather();
  }

  /** AFS-333: the answer to a command of the server, masked, sent at once (someone waits). */
  answer(id: string, body: unknown): void {
    if (this.dropped) return;
    const masked = maskAnswer(body, this.deps.mask);
    this.items.push({ kind: 'answer', id, body: masked, at: new Date().toISOString() });
    void this.gather();
  }

  /** The designer's events file of one run folder, whole, as it is now. */
  events(dir: string, text: string): void {
    if (this.dropped) return;
    this.add({
      kind: 'events',
      dir,
      text: maskEvents(text, this.deps.mask),
      at: new Date().toISOString(),
    });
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
    // Views are the first to go when only memory is left: the next one says it again.
    if (this.lastView && this.memory < 1024 * 1024) {
      const view = maskView(this.lastView, this.deps.mask);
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
    const text = `[${lines} lines of output were not kept: the worker could not reach the server and its spool or its disk was full]\n${this.tail.join('')}`;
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
    // What a full disk made it say goes before the end too.
    if (this.items.length) await this.gather();
    const b = body as { error?: string };
    await this.keep(
      route,
      b.error && b.error.length > MAX_ERROR ? { ...b, error: b.error.slice(0, MAX_ERROR) } : body,
    );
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
    const bytes = Buffer.byteLength(text);
    const entry: Entry = { route, file, bytes };
    try {
      await this.put(file, text);
      this.deps.budget.used += bytes;
    } catch (e) {
      // AFS-472: a full disk loses no report: it waits in memory until it is sent.
      entry.text = text;
      this.memory += bytes;
      this.sayDisk(e as NodeJS.ErrnoException, route === 'events');
    }
    if (this.dropped) return;
    this.entries.push(entry);
    this.pump();
  }

  /** Whole or not at all: a full disk must not leave half a report for the next start. */
  private async put(file: string, text: string): Promise<void> {
    const part = `${file}.part`;
    try {
      await mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
      await writeFile(part, text, { mode: 0o600 });
      await rename(part, file);
    } catch (e) {
      await rm(part, { force: true }).catch(() => undefined);
      throw e;
    }
  }

  /** `item`: also in the run's output (not after its end). */
  private sayDisk(e: NodeJS.ErrnoException, item: boolean): void {
    if (this.saidDisk) return;
    this.saidDisk = true;
    this.deps.log.error(
      { why: e.code ?? e.message },
      'The worker could not write a report to its disk: it is kept in memory until it is sent, and lost if the worker stops before. Free space in its data folder',
    );
    if (!item || this.closed) return;
    this.items.push(
      note(
        `The worker could not write to its disk (${e.code ?? 'error'}): what the run says is kept in memory until it is sent. The run goes on`,
      ),
    );
    this.later();
  }

  /** What an entry says; undefined when it cannot be read. */
  private async bodyOf(entry: Entry): Promise<unknown> {
    try {
      return JSON.parse(entry.text ?? (await readFile(entry.file, 'utf8')));
    } catch (e) {
      this.deps.log.error({ err: e }, 'A spooled report could not be read: it is left out');
      return undefined;
    }
  }

  private async noteJob(): Promise<void> {
    const { job } = this.deps;
    if (!job || this.noted) return;
    await this.put(join(this.deps.dir, JOB_FILE), JSON.stringify(job));
    this.noted = true;
  }

  /**
   * AFS-472: the server is about to be asked whether the job may start. Kept on the disk first,
   * so that a worker that restarts before the answer can still say that nothing ran. Rejects when
   * the disk does not take it: then nothing may start.
   */
  async starting(): Promise<void> {
    const step = this.chain.then(async () => {
      await mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
      await writeFile(join(this.deps.dir, STARTING_FILE), '', { mode: 0o600 });
      await this.noteJob();
    });
    this.chain = step.catch(() => undefined);
    await step;
  }

  /** The server said yes: from here a restart cuts the run off, before it, nothing ran. */
  async started(): Promise<void> {
    await rm(join(this.deps.dir, STARTING_FILE), { force: true });
    this.release();
  }

  /** The job started: what it said goes now. */
  release(): void {
    if (this.held)
      this.chain = this.chain.then(() =>
        this.noteJob().catch((e) => this.sayDisk(e as NodeJS.ErrnoException, true)),
      );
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
    outbox.noted = true;
    let ended = false;
    for (const name of names) {
      const m = ENTRY.exec(name);
      if (!m) continue;
      const file = join(deps.dir, name);
      const text = await readFile(file).catch(() => undefined);
      if (!text?.length) continue;
      const route = m[2] as Route;
      outbox.entries.push({ route, file, bytes: text.length });
      outbox.deps.budget.used += text.length;
      outbox.next = Number(m[1]) + 1;
      if (route === 'finish') ended = true;
    }
    if (!ended)
      await outbox.keep('finish', {
        outcome: 'failed',
        error: names.includes(STARTING_FILE)
          ? NOT_STARTED_RESTART
          : `${WORKER_RESTARTED}: what it said until then was sent, the rest of the run is not known. Hosts may be part-way through a step`,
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
      const body = (await this.bodyOf(entry)) as { items?: EventItem[] } | undefined;
      for (const item of body?.items ?? []) if (item.kind === 'output') text += item.text;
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
    /** What is sent in place of the first entry, once it was refused as it is. */
    let less: Lesser | undefined;
    let filled: Entry | undefined;
    while (this.entries.length && !this.dropped) {
      const entry = this.entries[0] as Entry;
      const said = less?.body ?? (await this.bodyOf(entry));
      if (said === undefined) {
        // The batches after it say its number is missing: it is filled in then.
        await this.remove(entry);
        continue;
      }
      const body = said;
      const route = less && entry.route === 'wait' ? 'finish' : entry.route;
      const sent = await this.deps
        .send(route, body, this.deps.job)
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
      if (sent === 'ok') {
        less = undefined;
        await this.remove(entry);
        continue;
      }
      if (typeof sent === 'object') {
        const { seq } = body as Batch;
        // Asked once per entry: a server that still misses some is not asked for ever.
        if (filled !== entry && sent.after < seq - 1 && seq - sent.after <= MAX_GAP) {
          filled = entry;
          const done = await this.fill(sent.after + 1, seq - 1);
          if (done === 'ok') continue;
          if (done === 'unreachable') {
            filled = undefined;
            await new Promise((r) => setTimeout(r, pause));
            continue;
          }
        }
        this.deps.log.error(
          { seq, after: sent.after },
          'The server misses reports before this one and does not take it: it is left out',
        );
        less = undefined;
        await this.remove(entry);
        continue;
      }
      // Refused, or too large: what can still be said is said in its place.
      const smaller = lesser(entry.route, await this.bodyOf(entry), sent, less?.max);
      this.deps.log.warn(
        { route: entry.route, why: sent },
        smaller
          ? 'The server did not take a report: a shorter one is sent in its place'
          : 'The server refused a report: it is left out',
      );
      less = smaller;
      if (!smaller) await this.remove(entry);
    }
  }

  /** AFS-472: batches that never came to the server, said as missing. */
  private async fill(from: number, to: number): Promise<'ok' | 'unreachable' | 'refused'> {
    for (let seq = from; seq <= to; seq++) {
      const items =
        seq === from
          ? [note('A part of the output is missing here: the server did not get it')]
          : [{ kind: 'state' as const }];
      const sent = await this.deps
        .send('events', { seq, items }, this.deps.job)
        .catch(() => 'unreachable' as const);
      if (sent !== 'ok') return sent === 'unreachable' ? sent : 'refused';
    }
    return 'ok';
  }

  /** Tries now (contact is back), not at the end of the pause. */
  retry(): void {
    this.wake?.();
  }

  private async remove(entry: Entry): Promise<void> {
    // Dropped while it was being sent: it is counted off already.
    if (this.entries[0] !== entry) return;
    this.entries.shift();
    this.off(entry);
    // One that stays is sent again by the next start; the server keeps it once.
    if (entry.text === undefined)
      await rm(entry.file, { force: true }).catch((e) =>
        this.deps.log.warn({ err: e }, 'A sent report could not be removed from the disk'),
      );
  }

  private off(entry: Entry): void {
    if (entry.text === undefined) this.deps.budget.used -= entry.bytes;
    else this.memory -= entry.bytes;
  }

  private async clear(): Promise<void> {
    await rm(this.deps.dir, { recursive: true, force: true }).catch((e) =>
      this.deps.log.warn({ err: e }, "A run's spool folder could not be removed"),
    );
  }

  /** Nothing more of this job will be sent (it is not this worker's): the spool goes. */
  async drop(): Promise<void> {
    this.dropped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const e of this.entries) this.off(e);
    this.entries.length = 0;
    this.items = [];
    this.tail = [];
    await this.clear();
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
      if (this.items.length) await this.gather();
    }
    this.closed = true;
    await this.sent();
    if (this.left) return;
    await this.clear();
  }

  /** Resolves once every entry was sent (or the job was dropped). */
  sent(): Promise<void> {
    if (!this.entries.length && !this.pumping) return Promise.resolve();
    return new Promise((resolve) => this.emptied.push(resolve));
  }
}
