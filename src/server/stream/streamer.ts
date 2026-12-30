// Event streaming's sender (AFS-243, AFS-244): every couple of seconds, or as soon as something
// is written, each enabled destination takes its due rows from the outbox (store.ts), makes the
// messages from the audit entries and runs they name, and sends them.
//   syslog: no acknowledgement, so rows written on a socket stay `inflight` until the connection
//           stayed up for the window (3 s) with its buffer drained; when it is lost first, they
//           are written again on the next one. Receivers remove the repeats by audit id.
//   OTLP:   one POST per batch; 2xx sent. A batch refused in a way that may be about what is in it
//           (400, 413, 422, 500) is sent in parts until the rows refused stand alone; a row is
//           dropped only while the collector takes others. Anything else is the destination's
//           fault (an expired token, a wrong path, down): every row waits.
// Retries never give up while the backlog is within its bounds; past them the oldest rows go,
// counted. A destination failing for 15 minutes is told to the administrators (stream.failing).
// AFS-248: a destination that cannot take anything waits as a whole (5 s doubling to a minute),
// its rows stay due: when it works again, or an administrator changes it or a test reaches it,
// what waits goes at once, oldest first, in batches of 500.
// AFS-571: each destination has a lane of its own: one that hangs holds back no other.
import { hostname } from 'node:os';
import type { Kysely } from 'kysely';
import { auditEntries, recordAudit } from '../audit/store';
import type { Schema } from '../db/schema';
import type { Logger } from '../log';
import type { MasterKey } from '../secrets/masterKey';
import {
  auditRecord,
  logsPayload,
  post,
  type RunTrace,
  resourceOf,
  runSpans,
  type StepName,
  testRecord,
  tracesPayload,
} from './otlp';
import {
  claimDroppedNotice,
  claimFailingNotice,
  countDropped,
  type DeliveryKind,
  enforceBounds,
  enqueueDeliveries,
  markDropped,
  markInflight,
  markRetry,
  markSent,
  pruneStreamDeliveries,
  retrySinkNow,
  reviveInflight,
  type SinkForSending,
  sinkFailed,
  sinkForSending,
  sinkSucceeded,
  sinksForSending,
  type Taken,
  takeDue,
} from './store';
import {
  dial,
  formatAudit,
  formatOf,
  formatRun,
  formatTest,
  frame,
  type RunFacts,
  type SyslogFormat,
  SyslogLink,
  sendUdp,
  type Wire,
} from './syslog';
import type { SinkTest, SyslogSettings } from './types';
import { problemOf } from './words';

type Db = Kysely<Schema>;
type Key = { kind: DeliveryKind; ref: string };

const AUDIT_BATCH = 500;
const RUN_BATCH = 20;
/** Batches a destination may send in one round before the others get their turn. */
const BATCHES_PER_ROUND = 10;
/** A failing destination is told after this long without a success. */
export const FAILING_AFTER_MS = 15 * 60_000;
/**
 * Rows a server wrote and never settled (it stopped without giving them back) are sent again
 * after this long: past the longest window (60 s), with room for a busy server.
 */
const STALE_INFLIGHT_MS = 2 * 60_000;
const BOUNDS_EVERY_MS = 60_000;
/** The most requests one batch may take, while the rows refused are looked for. */
const MOST_PARTS = 200;
/**
 * A row answered with 500 on its own, while others were taken, is tried again after these times,
 * then dropped: a 500 may also be a moment of the collector's.
 */
const ALONE_AGAIN_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
/** Rows named in the audit entry about rows dropped. */
const NAMED_DROPPED = 20;

export interface StreamerOptions {
  db: Db;
  key: MasterKey;
  log: Logger;
  version: string;
  /** The steps of a run's flow by node id (key, kind, title), for span names. */
  steps?: (run: {
    project: string;
    commit: string;
    file: string;
  }) => Promise<Record<string, StepName>>;
  /** Told when a destination has failed for 15 minutes (the notifier's stream.failing). */
  failing?: (sink: { id: string; name: string; since: string; error?: string }) => void;
  everyMs?: number;
  /** Opens a syslog connection (a test gives its own); `signal` aborts it. */
  dial?: (s: SyslogSettings, signal?: AbortSignal) => Promise<Wire>;
  hostname?: string;
  /** How long a syslog receiver may take nothing (tests: shorter). */
  takesNothingMs?: number;
}

/** A destination's passes: the one going on, and the one asked for meanwhile. */
interface Lane {
  now: Promise<void>;
  next?: Promise<void>;
}

/** How long a stop waits for what is being sent before it cuts it off. */
const STOP_MS = 5_000;

interface Batch {
  keys: Key[];
  generation: number;
  at: number;
}

/** What the streamer keeps of a syslog destination between rounds. */
interface SyslogState {
  link: SyslogLink;
  /** The settings the link was opened with: changed settings open a new one. */
  settings: string;
  inflight: Batch[];
  /** Rows of a lost connection being given back: awaited before more are taken, to keep order. */
  givingBack: Promise<void>;
}

export class Streamer {
  private timer: NodeJS.Timeout | undefined;
  private soon: NodeJS.Timeout | undefined;
  private going: Promise<unknown> = Promise.resolve();
  private readonly lanes = new Map<string, Lane>();
  private stopped = false;
  private readonly links = new Map<string, SyslogState>();
  private readonly boundsAt = new Map<string, number>();
  /** AFS-262: what each destination is sending now, stopped when an administrator changes it. */
  private readonly sending = new Map<string, AbortController>();
  /** When each destination was last changed: a round that read it before skips it. */
  private readonly changedAt = new Map<string, number>();
  /**
   * Rows refused on their own, by destination: how often while others were taken, and when last.
   * In memory: after a restart they get their tries again.
   */
  private readonly refusedAlone = new Map<string, Map<string, { times: number; at: number }>>();
  private readonly host: string;

  constructor(private readonly o: StreamerOptions) {
    this.host = o.hostname ?? hostname();
  }

  start(): void {
    this.timer = setInterval(() => void this.round(), this.o.everyMs ?? 2_000);
    this.timer.unref();
    void this.round();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    clearTimeout(this.soon);
    await this.going;
    const sent = Promise.all([...this.lanes.values()].map((l) => l.next ?? l.now));
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), STOP_MS);
    });
    // A receiver that takes nothing must not hold the server's end: its rows wait, due.
    if (await Promise.race([sent.then(() => false), late])) {
      for (const a of this.sending.values()) a.abort();
      for (const { link } of this.links.values()) {
        link.onLost = undefined;
        link.close();
      }
      await sent;
    }
    clearTimeout(timer);
    // AFS-248: rows written and not yet counted sent are given back, to go first after a restart
    // (a receiver may get them twice and removes the repeats by audit id), not minutes later.
    for (const [id, state] of this.links) {
      state.link.onLost = undefined;
      await state.givingBack;
      const keys = state.inflight.flatMap((b) => b.keys);
      state.inflight = [];
      state.link.close();
      if (keys.length)
        await markRetry(this.o.db, id, keys, undefined, 0).catch((e) =>
          this.o.log.error({ err: e, sink: id }, 'Rows were not given back'),
        );
    }
    this.links.clear();
  }

  /** Something was written: a round soon (once, however many entries come in that time). */
  wake(): void {
    if (this.stopped || this.soon) return;
    this.soon = setTimeout(() => {
      this.soon = undefined;
      void this.round();
    }, 100);
    this.soon.unref();
  }

  /**
   * AFS-262: a destination was changed or removed. What it is doing now stops (a connection to an
   * address that does not answer waited out its 10 s, then the destination waited its next try),
   * rows written and not yet counted sent are given back, and what waits goes at once.
   */
  changed(id: string): void {
    this.changedAt.set(id, Date.now());
    this.refusedAlone.delete(id);
    this.sending.get(id)?.abort();
    const state = this.links.get(id);
    if (state) {
      this.links.delete(id);
      state.link.onLost = undefined;
      state.link.close();
      const keys = state.inflight.flatMap((b) => b.keys);
      state.inflight = [];
      if (keys.length)
        state.givingBack = state.givingBack
          .then(() => markRetry(this.o.db, id, keys, undefined, 0))
          .then(() => this.wake())
          .catch((e) => this.o.log.error({ err: e, sink: id }, 'Rows were not given back'));
    }
    this.wake();
  }

  /** A run started: its line goes to the syslog destinations. */
  runStarted(id: string): void {
    void enqueueDeliveries(this.o.db, 'run-start', id).then(
      () => this.wake(),
      (e) => this.o.log.error({ err: e, run: id }, 'A run was not given to the event streams'),
    );
  }

  /** A run ended: its line, and its trace. */
  runEnded(id: string): void {
    void enqueueDeliveries(this.o.db, 'run-end', id).then(
      () => this.wake(),
      (e) => this.o.log.error({ err: e, run: id }, 'A run was not given to the event streams'),
    );
  }

  /**
   * One pass of each destination, after the one going on there now (for tests: resolves when all
   * are done). Asked for again while it waits, it is the same pass.
   */
  async round(): Promise<void> {
    const started = this.going.then(() => this.startAll());
    this.going = started.catch(() => undefined);
    await started.then(
      (passes) => Promise.all(passes),
      (e) => this.o.log.error({ err: e }, 'Event streaming failed'),
    );
  }

  /** Starts a destination's pass, or asks for one more after the one going on. */
  private pass(sink: SinkForSending, read: number): Promise<void> {
    const lane = this.lanes.get(sink.id);
    if (lane) {
      // What was read of it is old by then: how the pass before it ended is in it.
      const once = async () => {
        const at = Date.now();
        const again = this.stopped
          ? undefined
          : (await sinksForSending(this.o.db, this.o.key)).find((s) => s.id === sink.id);
        if (again) await this.sendOne(again, at);
      };
      lane.next ??= lane.now.then(once).catch(this.couldNot(sink.id));
      return lane.next;
    }
    return this.follow(sink.id, this.sendOne(sink, read));
  }

  private couldNot(sink: string) {
    return (e: unknown) => this.o.log.error({ err: e, sink }, 'An event stream could not send');
  }

  /** Keeps a pass as the destination's lane until it and the one asked for meanwhile ended. */
  private follow(id: string, pass: Promise<void>): Promise<void> {
    const now = pass.catch(this.couldNot(id));
    const lane: Lane = { now };
    this.lanes.set(id, lane);
    void now.then(() => {
      if (lane.next) this.follow(id, lane.next);
      else this.lanes.delete(id);
    });
    return now;
  }

  /** Removes rows sent or dropped more than a day ago. */
  prune(): Promise<number> {
    return pruneStreamDeliveries(this.o.db, 1);
  }

  /** Starts a pass of every destination; the passes are not waited for. */
  private async startAll(): Promise<Promise<void>[]> {
    if (this.stopped) return [];
    const read = Date.now();
    const sinks = await sinksForSending(this.o.db, this.o.key);
    // Destinations removed or turned off: their connections close.
    for (const [id, state] of this.links)
      if (!sinks.some((s) => s.id === id && s.type === 'syslog')) {
        state.link.close();
        this.links.delete(id);
      }
    return sinks.map((sink) => this.pass(sink, read));
  }

  private async sendOne(sink: SinkForSending, read: number): Promise<void> {
    // Changed since it was read: the next round has its new settings.
    if (this.stopped || (this.changedAt.get(sink.id) ?? 0) >= read) return;
    let more = false;
    const aborting = new AbortController();
    this.sending.set(sink.id, aborting);
    try {
      await this.bounds(sink);
      // A failing destination waits as a whole until its next try.
      const waiting = !!sink.status.nextTryAt && Date.parse(sink.status.nextTryAt) > Date.now();
      if (!waiting) {
        const signal = aborting.signal;
        if (sink.syslog) more = (await this.sendSyslog(sink, sink.syslog, signal)) || more;
        else if (sink.otlp) more = (await this.sendOtlp(sink, signal)) || more;
      }
      if (aborting.signal.aborted) return;
      const since = await claimFailingNotice(this.o.db, sink.id, FAILING_AFTER_MS);
      if (since) {
        const row = await this.o.db
          .selectFrom('stream_sink')
          .select('last_error')
          .where('id', '=', sink.id)
          .executeTakeFirst();
        this.o.log.warn({ sink: sink.id, since }, 'An event stream has failed for 15 minutes');
        this.o.failing?.({
          id: sink.id,
          name: sink.name,
          since,
          ...(row?.last_error ? { error: row.last_error } : {}),
        });
      }
    } catch (e) {
      this.couldNot(sink.id)(e);
    } finally {
      if (this.sending.get(sink.id) === aborting) this.sending.delete(sink.id);
    }
    // A backlog bigger than a round: the next round now, not in 2 s.
    if (more) this.wake();
  }

  /** Over the backlog's bounds: the oldest rows go, counted, and the audit log says so hourly. */
  private async bounds(sink: SinkForSending): Promise<void> {
    const now = Date.now();
    if (now - (this.boundsAt.get(sink.id) ?? 0) < BOUNDS_EVERY_MS) return;
    this.boundsAt.set(sink.id, now);
    const dropped = await enforceBounds(this.o.db, sink);
    if (!dropped) return;
    this.o.log.warn({ sink: sink.id, dropped }, 'An event stream dropped rows over its bounds');
    if (await claimDroppedNotice(this.o.db, sink.id))
      await recordAudit(this.o.db, {
        actor: null,
        source: 'server',
        action: 'stream.dropped',
        object: { type: 'stream', id: sink.id, name: sink.name },
        result: 'failed',
        detail: { dropped, maxBacklog: sink.maxBacklog, maxAgeDays: sink.maxAgeDays },
      });
  }

  // --- syslog

  private format(s: SyslogSettings): SyslogFormat {
    return formatOf(s, { hostname: this.host, version: this.o.version });
  }

  private stateOf(sink: SinkForSending, s: SyslogSettings): SyslogState {
    const settings = JSON.stringify(s);
    const had = this.links.get(sink.id);
    if (had && had.settings === settings) return had;
    had?.link.close();
    const link = new SyslogLink(
      (signal) => (this.o.dial ? this.o.dial(s, signal) : dial(s, undefined, signal)),
      this.o.takesNothingMs,
    );
    const state: SyslogState = { link, settings, inflight: [], givingBack: Promise.resolve() };
    link.onLost = (generation, error) => {
      // What was written on the lost socket and not yet counted sent goes again, first: the next
      // round waits for it to be given back before it takes more.
      const lost = state.inflight.filter((b) => b.generation === generation);
      state.inflight = state.inflight.filter((b) => b.generation !== generation);
      const keys = lost.flatMap((b) => b.keys);
      if (!keys.length) return;
      const why = `The connection was lost${error ? `: ${problemOf(error)}` : ''}`;
      state.givingBack = state.givingBack
        .then(() => markRetry(this.o.db, sink.id, keys, why, 0))
        // Tried again at once: a receiver that restarted takes them; one that is down fails the
        // next connection, and the destination waits then.
        .then(() => sinkFailed(this.o.db, sink.id, why, new Date(), false))
        .then(() => this.wake())
        .catch((e) => this.o.log.error({ err: e, sink: sink.id }, 'Rows were not given back'));
    };
    this.links.set(sink.id, state);
    return state;
  }

  /** Batches written long enough ago on a socket that is still up and drained: sent. */
  private async settle(sink: string, state: SyslogState, windowMs: number): Promise<void> {
    const now = Date.now();
    const keep: Batch[] = [];
    const sent: Key[] = [];
    state.link.closeIfStuck();
    for (const b of state.inflight) {
      if (now - b.at >= windowMs && state.link.settled(b.generation)) sent.push(...b.keys);
      else keep.push(b);
    }
    state.inflight = keep;
    if (!sent.length) return;
    await markSent(this.o.db, sink, sent);
    await sinkSucceeded(this.o.db, sink);
  }

  /** Sends what is due; resolves true when more is due than a round sends. */
  private async sendSyslog(
    sink: SinkForSending,
    s: SyslogSettings,
    signal: AbortSignal,
  ): Promise<boolean> {
    const db = this.o.db;
    await reviveInflight(db, sink.id, STALE_INFLIGHT_MS);
    const kinds: DeliveryKind[] = ['audit', 'run-start', 'run-end'];
    const f = this.format(s);
    const where = `${s.host}:${s.port}`;
    if (s.transport === 'udp') {
      for (let i = 0; i < BATCHES_PER_ROUND; i++) {
        const taken = await takeDue(db, sink.id, kinds, AUDIT_BATCH);
        if (!taken.length) return false;
        const { messages, keys } = await this.syslogMessages(sink.id, taken, f);
        try {
          await sendUdp(s, messages);
          await markSent(db, sink.id, keys);
          await sinkSucceeded(db, sink.id);
        } catch (e) {
          await this.failed(sink.id, keys, problemOf(e, where), signal);
          return false;
        }
        if (taken.length < AUDIT_BATCH) return false;
      }
      return true;
    }
    if (signal.aborted) return false;
    const state = this.stateOf(sink, s);
    await state.givingBack;
    await this.settle(sink.id, state, s.windowSeconds * 1000);
    let more = false;
    for (let i = 0; i < BATCHES_PER_ROUND; i++) {
      const taken = await takeDue(db, sink.id, kinds, AUDIT_BATCH);
      if (!taken.length) break;
      const { messages, keys } = await this.syslogMessages(sink.id, taken, f);
      let generation: number;
      try {
        generation = await state.link.write(messages.map((m) => frame(m, s.framing)));
      } catch (e) {
        await this.failed(sink.id, keys, problemOf(e, where), signal);
        return false;
      }
      if (signal.aborted) {
        // Changed while writing: they go again, on the new settings.
        await markRetry(db, sink.id, keys, undefined, 0);
        return false;
      }
      await markInflight(db, sink.id, keys);
      state.inflight.push({ keys, generation, at: Date.now() });
      if (taken.length < AUDIT_BATCH) break;
      more = i === BATCHES_PER_ROUND - 1;
    }
    // A window of 0: what drained is sent now.
    if (!s.windowSeconds) await this.settle(sink.id, state, 0);
    return more;
  }

  /** The messages of taken rows; rows whose entry or run is gone are dropped. */
  private async syslogMessages(
    sink: string,
    taken: Taken[],
    f: SyslogFormat,
  ): Promise<{ messages: string[]; keys: Key[] }> {
    const audit = new Map(
      (
        await auditEntries(
          this.o.db,
          taken.filter((t) => t.kind === 'audit').map((t) => t.ref),
        )
      ).map((e) => [e.id, e]),
    );
    const runIds = [...new Set(taken.filter((t) => t.kind !== 'audit').map((t) => t.ref))];
    const runs = new Map((await this.runFacts(runIds)).map((r) => [r.id, r]));
    const messages: string[] = [];
    const keys: Key[] = [];
    const gone: Key[] = [];
    for (const t of taken) {
      const key = { kind: t.kind, ref: t.ref };
      const entry = t.kind === 'audit' ? audit.get(t.ref) : undefined;
      const run = t.kind !== 'audit' ? runs.get(t.ref) : undefined;
      if (entry) messages.push(formatAudit(entry, f));
      else if (run)
        messages.push(
          t.kind === 'run-start'
            ? // AFS-262: the time the run started (its row was written then), not the run's start
              // time read when the line is sent: a destination that was down got the worker's
              // later start, and every destination must say the same time for one event.
              formatRun({ ...run, startedAt: t.createdAt }, 'start', f)
            : formatRun(run, 'end', f),
        );
      else {
        gone.push(key);
        continue;
      }
      keys.push(key);
    }
    if (gone.length) await markDropped(this.o.db, sink, gone, 'What it was about is gone');
    return { messages, keys };
  }

  /**
   * The destination took nothing: the rows wait, due, and the destination waits its turn. When it
   * was changed meanwhile, the failure was the old settings': the rows are due now, nothing more.
   */
  private async failed(
    sink: string,
    keys: Key[],
    error: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) {
      await markRetry(this.o.db, sink, keys, undefined, 0);
      return;
    }
    await markRetry(this.o.db, sink, keys, error, 0);
    await sinkFailed(this.o.db, sink, error);
  }

  // --- runs

  private async runRows(ids: string[]) {
    if (!ids.length) return [];
    return this.o.db
      .selectFrom('run')
      .innerJoin('project', 'project.id', 'run.project_id')
      .select([
        'run.id',
        'run.number',
        'run.project_id',
        'project.name as project_name',
        'run.commit_id',
        'run.flow_file',
        'run.flow_key',
        'run.flow_name',
        'run.flow_version',
        'run.mode',
        'run.state',
        'run.requested_login',
        'run.created_at',
        'run.started_at',
        'run.claimed_at',
        'run.ended_at',
        'run.host_count',
        'run.failed_count',
        'run.error',
        'run.ee_image',
        'run.view_json',
      ])
      .where('run.id', 'in', ids)
      .execute();
  }

  /** What a run line says. Never its inputs. */
  private async runFacts(ids: string[]): Promise<RunTrace[]> {
    return (await this.runRows(ids)).map((r) => {
      let summary: RunTrace['summary'];
      try {
        summary = r.view_json ? JSON.parse(r.view_json).summary : undefined;
      } catch {}
      const facts: RunFacts = {
        id: r.id,
        number: Number(r.number),
        project: { id: r.project_id, name: r.project_name },
        flow: {
          key: r.flow_key,
          name: r.flow_name,
          version: Number(r.flow_version),
          file: r.flow_file,
        },
        mode: r.mode,
        state: r.state,
        requestedLogin: r.requested_login,
        createdAt: r.created_at,
        startedAt: r.started_at ?? r.claimed_at,
        endedAt: r.ended_at,
        hosts: r.host_count,
        failed: r.failed_count,
        error: r.error,
      };
      return {
        ...facts,
        commit: r.commit_id,
        eeImage: r.ee_image,
        ...(summary ? { summary } : {}),
      };
    });
  }

  // --- OpenTelemetry

  /** Sends what is due; resolves true when more is due than a round sends. */
  private async sendOtlp(sink: SinkForSending, signal: AbortSignal): Promise<boolean> {
    const o = sink.otlp;
    if (!o) return false;
    const db = this.o.db;
    const options = {
      ...(o.ca ? { ca: o.ca } : {}),
      gzip: o.gzip,
      timeoutMs: o.timeoutSeconds * 1000,
      headers: sink.headerValues,
      agent: `ansible-flow-server/${this.o.version}`,
      signal,
    };
    const resource = resourceOf({
      version: this.o.version,
      hostname: this.host,
      ...(o.environment ? { environment: o.environment } : {}),
    });
    for (let i = 0; i < BATCHES_PER_ROUND; i++) {
      const logs = await takeDue(db, sink.id, ['audit'], AUDIT_BATCH);
      const traces = await takeDue(db, sink.id, ['run-end'], RUN_BATCH);
      if (!logs.length && !traces.length) return false;
      if (logs.length) {
        const entries = await auditEntries(
          db,
          logs.map((t) => t.ref),
        );
        const found = new Set(entries.map((e) => e.id));
        const gone = logs.filter((t) => !found.has(t.ref));
        if (gone.length) await markDropped(db, sink.id, gone, 'What it was about is gone');
        const keys = logs.filter((t) => found.has(t.ref));
        const byId = new Map(entries.map((e) => [e.id, e]));
        const send = (part: Taken[]) =>
          post(
            o.endpoint,
            '/v1/logs',
            logsPayload(
              part.flatMap((t) => {
                const entry = byId.get(t.ref);
                return entry ? [auditRecord(entry)] : [];
              }),
              resource,
            ),
            options,
          );
        // An entry about dropped rows that is dropped itself makes no other: that would not end.
        const quiet = (t: Taken) => byId.get(t.ref)?.action === 'stream.dropped';
        if (keys.length && !(await this.sendRows(sink, keys, send, signal, quiet))) {
          // The traces taken with them wait too, due.
          await markRetry(db, sink.id, traces, undefined, 0);
          return false;
        }
      }
      if (traces.length) {
        const runs = await this.runFacts(traces.map((t) => t.ref));
        const found = new Set(runs.map((r) => r.id));
        const gone = traces.filter((t) => !found.has(t.ref));
        if (gone.length) await markDropped(db, sink.id, gone, 'What it was about is gone');
        const spans = new Map<string, unknown[]>();
        for (const run of runs)
          spans.set(
            run.id,
            runSpans(run, await this.steps(run), {
              hostNames: o.hostNames,
              maxHostEvents: o.maxHostEvents,
            }),
          );
        const send = (part: Taken[]) =>
          post(
            o.endpoint,
            '/v1/traces',
            tracesPayload(
              part.flatMap((t) => spans.get(t.ref) ?? []),
              resource,
            ),
            options,
          );
        const keys = traces.filter((t) => found.has(t.ref));
        if (keys.length && !(await this.sendRows(sink, keys, send, signal))) return false;
      }
      if (logs.length < AUDIT_BATCH && traces.length < RUN_BATCH) return false;
    }
    return true;
  }

  private async steps(run: RunTrace): Promise<Record<string, StepName>> {
    if (!this.o.steps || !run.commit || !run.summary?.timings) return {};
    return this.o
      .steps({ project: run.project.id, commit: run.commit, file: run.flow.file })
      .catch(() => ({}));
  }

  /**
   * Sends rows in one request; refused in a way that may be about one of them, in halves, until
   * the rows refused stand alone. False when the destination takes nothing now: its rows wait.
   *
   * A refusal alone does not say whose fault it is (a proxy may answer 400 or 500 to all), so a
   * row is held against only when the collector took another one since. Until then it waits like
   * the rest; the next entry that comes settles it, so a bad one cannot hold the queue for ever.
   */
  private async sendRows(
    sink: SinkForSending,
    rows: Taken[],
    send: (part: Taken[]) => ReturnType<typeof post>,
    signal: AbortSignal,
    quiet: (t: Taken) => boolean = () => false,
  ): Promise<boolean> {
    const db = this.o.db;
    const alone =
      this.refusedAlone.get(sink.id) ?? new Map<string, { times: number; at: number }>();
    const keyOf = (t: Taken) => `${t.kind}:${t.ref}`;
    const refused: { row: Taken; error: string; status?: number }[] = [];
    // What is still to be sent, the oldest last.
    const parts: Taken[][] = [rows];
    let took = false;
    let requests = 0;
    const one = async (part: Taken[]) => {
      requests++;
      const sent = await send(part);
      if (!sent.ok) return sent;
      took = true;
      for (const t of part) alone.delete(keyOf(t));
      await markSent(db, sink.id, part);
      await sinkSucceeded(db, sink.id);
      if (sent.rejected) await this.partlyRefused(sink, sent.rejected, sent.rejectedCount ?? 1);
      return sent;
    };
    /** The destination takes nothing: these rows and all others wait. */
    const wait = async (error: string) => {
      const left = [...refused.map((r) => r.row), ...parts.flat()];
      await this.failed(sink.id, left, error, signal);
      return false;
    };
    while (parts.length && requests < MOST_PARTS) {
      const part = parts.pop() as Taken[];
      const sent = await one(part);
      if (sent.ok) continue;
      const error = sent.error ?? 'Not sent';
      if (sent.retry || signal.aborted) {
        parts.push(part);
        return wait(error);
      }
      if (part.length > 1) {
        const half = Math.ceil(part.length / 2);
        parts.push(part.slice(half), part.slice(0, half));
        continue;
      }
      refused.push({
        row: part[0] as Taken,
        error,
        ...(sent.status ? { status: sent.status } : {}),
      });
      const newest = parts[0]?.at(-1);
      if (took || !newest) continue;
      // Nothing was taken yet: does it take anything? The newest row says, in one request.
      const probe = await one([newest]);
      if (!probe.ok) return wait(probe.error ?? error);
      parts[0] = (parts[0] as Taken[]).slice(0, -1);
      if (!parts[0].length) parts.shift();
    }
    // Too many requests for one batch: the rest goes next time.
    if (parts.length) await markRetry(db, sink.id, parts.flat(), undefined, 0);

    const drop: typeof refused = [];
    let waits: string | undefined;
    for (const r of refused) {
      const key = keyOf(r.row);
      const before = alone.get(key);
      const tookSince =
        took || (!!before && Date.parse(sink.status.lastSuccessAt ?? '') > before.at);
      const times = (before?.times ?? 0) + (tookSince ? 1 : 0);
      alone.set(key, { times, at: Date.now() });
      if (!tookSince) {
        await markRetry(db, sink.id, [r.row], r.error, 0);
        waits = r.error;
      } else if (r.status !== 500 || times > ALONE_AGAIN_MS.length) {
        alone.delete(key);
        drop.push(r);
      } else await markRetry(db, sink.id, [r.row], r.error, ALONE_AGAIN_MS[times - 1] as number);
    }
    if (alone.size) this.refusedAlone.set(sink.id, alone);
    else this.refusedAlone.delete(sink.id);
    if (drop.length) await this.refusedRows(sink, drop, quiet);
    if (waits) {
      await sinkFailed(db, sink.id, waits);
      return false;
    }
    // Its last error, but no failing spell: it takes the others.
    const last = refused.at(-1);
    if (last) await sinkFailed(db, sink.id, last.error, new Date(), false, false);
    return true;
  }

  /** Rows the collector refuses while it takes others: dropped, counted, and in the audit log. */
  private async refusedRows(
    sink: SinkForSending,
    rows: { row: Taken; error: string; status?: number }[],
    quiet: (t: Taken) => boolean,
  ): Promise<void> {
    for (const { row, error } of rows) {
      this.o.log.error(
        { sink: sink.id, kind: row.kind, ref: row.ref, why: error },
        'A collector refused a row: it is dropped',
      );
      await markDropped(this.o.db, sink.id, [row], error);
    }
    const told = rows.filter((r) => !quiet(r.row));
    if (!told.length) return;
    const refs = (audit: boolean) =>
      told.filter((r) => (r.row.kind === 'audit') === audit).map((r) => r.row.ref);
    const [entries, runs] = [refs(true), refs(false)];
    await recordAudit(this.o.db, {
      actor: null,
      source: 'server',
      action: 'stream.dropped',
      object: { type: 'stream', id: sink.id, name: sink.name },
      result: 'failed',
      detail: {
        dropped: told.length,
        why: told.at(-1)?.error ?? '',
        ...(entries.length ? { entries: entries.slice(0, NAMED_DROPPED) } : {}),
        ...(runs.length ? { runs: runs.slice(0, NAMED_DROPPED) } : {}),
      },
    });
  }

  /** It took the request and refused some of it, without saying which: counted, and said hourly. */
  private async partlyRefused(sink: SinkForSending, why: string, dropped: number): Promise<void> {
    this.o.log.warn({ sink: sink.id, rejected: why }, 'A collector refused part of a batch');
    await countDropped(this.o.db, sink.id, dropped);
    if (await claimDroppedNotice(this.o.db, sink.id))
      await recordAudit(this.o.db, {
        actor: null,
        source: 'server',
        action: 'stream.dropped',
        object: { type: 'stream', id: sink.id, name: sink.name },
        result: 'failed',
        detail: { dropped, why },
      });
  }

  // --- a test from the page

  /** Sends one test message to a destination now, on its own connection; says how it went. */
  async test(id: string, by: string): Promise<SinkTest | undefined> {
    const sink = await sinkForSending(this.o.db, this.o.key, id);
    if (!sink) return undefined;
    const result = await this.sendTest(sink, by);
    // AFS-289: a test that did not reach it says so where the page looks (Status, Last error), as
    // a failed send would; no retry is planned by it, since a test leaves nothing waiting.
    // AFS-305: a destination that is off is not failing (it read "off since" the test's time):
    // the test is its last error only.
    if (!result.ok)
      await sinkFailed(
        this.o.db,
        sink.id,
        `Test: ${result.message.replace(/^Not sent: /, '')}`,
        new Date(),
        false,
        sink.enabled,
      );
    // AFS-248: it reached the destination: what waits for it goes now, not at its next try.
    if (result.ok && sink.status.nextTryAt) {
      await retrySinkNow(this.o.db, sink.id);
      this.wake();
    }
    // A test that reaches it ends a failing spell, one a failed test began too: otherwise the
    // page kept saying failing and stream.failing was sent 15 minutes after the receiver was fixed.
    if (result.ok && sink.status.failingSince) await sinkSucceeded(this.o.db, sink.id);
    return result;
  }

  private async sendTest(sink: SinkForSending, by: string): Promise<SinkTest> {
    try {
      if (sink.syslog) {
        const s = sink.syslog;
        const text = formatTest(by, this.format(s));
        if (s.transport === 'udp') {
          await sendUdp(s, [text]);
          return {
            ok: true,
            message: `Sent by UDP to ${s.host}:${s.port}: nothing says whether it arrived`,
          };
        }
        const wire = await (this.o.dial ?? dial)(s);
        try {
          await new Promise<void>((resolve, reject) => {
            wire.once('close', () => reject(new Error('the receiver closed the connection')));
            wire.write(frame(text, s.framing));
            // No acknowledgement: a receiver that stays connected a moment took it.
            setTimeout(resolve, 500);
          });
        } finally {
          wire.end();
          wire.destroy();
        }
        return {
          ok: true,
          message: `Sent to ${s.host}:${s.port} over ${s.transport.toUpperCase()}`,
        };
      }
      if (sink.otlp) {
        const o = sink.otlp;
        const sent = await post(
          o.endpoint,
          '/v1/logs',
          logsPayload(
            [testRecord(by)],
            resourceOf({
              version: this.o.version,
              hostname: this.host,
              ...(o.environment ? { environment: o.environment } : {}),
            }),
          ),
          {
            ...(o.ca ? { ca: o.ca } : {}),
            gzip: o.gzip,
            timeoutMs: o.timeoutSeconds * 1000,
            headers: sink.headerValues,
            agent: `ansible-flow-server/${this.o.version}`,
          },
        );
        return sent.ok
          ? { ok: true, message: `The collector took it (HTTP ${sent.status})` }
          : { ok: false, message: `Not sent: ${sent.error ?? 'no answer'}` };
      }
      return { ok: false, message: 'This destination has no settings' };
    } catch (e) {
      const where = sink.syslog ? `${sink.syslog.host}:${sink.syslog.port}` : undefined;
      return { ok: false, message: `Not sent: ${problemOf(e, where)}` };
    }
  }
}
