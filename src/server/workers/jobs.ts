// The server's half of the job protocol (AFS-331, ADR-0041 §1.5, §3): what a remote worker may
// ask about the jobs the queue gave it. Every call about a job carries the job's lease token
// (fencing): a worker whose lease was given away cannot report on, finish or fetch for a run it
// no longer holds; the token of an attempt that started stays good for that run's report after
// contact was lost, until the run leaves `running`.
//
// Secrets are resolved here (vault and external providers included) and sent once per attempt;
// the server keeps only the fact that it sent them (a `worker_command` row of kind `secrets`).
// Nothing a worker sends is trusted to be masked: the server masks it again with the values it
// sent, while it remembers them (in memory, for the attempt).
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunApproval, RunView } from '@ansible-flow/core/protocol';
import { stripAnsi } from '@ansible-flow/core/run/ansi';
import type { Kysely } from 'kysely';
import { approvalsOf, gatesOf, lastGate, openGate } from '../approvals/gates';
import { recordAudit } from '../audit/store';
import { createRunToken, revokeRunTokens } from '../auth/tokens';
import type { Schema } from '../db/schema';
import type { Logger } from '../log';
import type { MetricsSink } from '../ops/metrics';
import type { Git } from '../projects/git';
import { getProject } from '../projects/store';
import { revealAll } from '../runs/credentials';
import { hide } from '../runs/executor';
import type { RunHub } from '../runs/hub';
import type { GateSpec, LastGate } from '../runs/jobLink';
import type { Outcome, Run, RunQueue, StepRecord } from '../runs/queue';
import type { Revealed } from '../secrets/credentials';
import type { MasterKey } from '../secrets/masterKey';
import type { Caller } from '../secrets/providers/clients';
import { SecretResolver } from '../secrets/providers/resolver';
import { WorkerCommands } from './commands';

/** The job protocol's number: a later rule may let other numbers in (ADR-0041 §1.1). */
export const PROTOCOL = 1;
/** Long polls (claim, commands) wait at most this long. */
export const MAX_WAIT_SEC = 25;
/** A folder name a worker gives for a run's events (the designer's run name). */
const DIR_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
/** What an event batch may carry. */
export const MAX_ITEMS = 500;

/** A job as a remote worker gets it from `claim`: the run, its lease, and what it needs. */
export interface WorkerJob {
  protocol: number;
  kind: 'flow';
  run: Run;
  token: string;
  leaseUntil: string;
  image: string;
  /** The image is the server's default now (the run named none): kept on the run. */
  serverDefault: boolean;
  /** The inputs, the secret ones left out (they come with the secrets, once). */
  inputs: Record<string, unknown>;
  limitHosts?: string[];
  timeoutMinutes: number;
  recordInputs: boolean;
  /** A resumed run: the approval it goes on from, and the approvals so far. */
  gate?: LastGate;
  approvals?: Record<string, RunApproval>;
  /** The events of the segments run before (possibly on another worker), oldest first. */
  earlierEvents?: string[];
  /** AFS-333: a step-by-step or debug run: what it was asked for, and its driver's last word. */
  step?: StepRecord;
}

/** A job's secrets, once per attempt. Never logged, never kept. */
export interface WorkerSecrets {
  credentials: Revealed[];
  /** Values read from secret providers (each value inside a JSON one too). */
  external: string[];
  /** The secret inputs the claim left out. */
  inputs: Record<string, unknown>;
  /** AFS-116: where the run reaches the server, with a token of the run. */
  server?: { url: string; verifyTls: boolean; token: string };
}

/** One item of what a job says, in order. */
export type EventItem =
  | { kind: 'output'; text: string; at?: string }
  | { kind: 'view'; view: RunView; at?: string }
  | { kind: 'state'; at?: string }
  /** The designer's events file of one run folder (a segment), whole, as it is now. */
  | { kind: 'events'; dir: string; text: string; at?: string }
  /** AFS-333: a step-by-step run paused before (`after`: at a failure, after) a step; null: going on. */
  | { kind: 'paused'; title: string | null; after?: boolean; view?: RunView; at?: string }
  /** AFS-333: the answer to a command (`step`, `points`, `inspect`) about this run. */
  | { kind: 'answer'; id: string; body: unknown; at?: string };

/** A refusal, with its status. */
export class JobRefused extends Error {
  constructor(
    readonly status: 404 | 409 | 422,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface WorkerJobsDeps {
  db: Kysely<Schema>;
  queue: RunQueue;
  git: Git;
  key: MasterKey;
  log: Logger;
  dataDir: string;
  hub?: RunHub;
  metrics?: MetricsSink;
  approvalWaiting?: (run: string, gate: string) => void;
  secretCaller?: Caller;
  /** The run's output file (the executor's). */
  outputFile: (runId: string) => string;
  /** The server's default image now. */
  defaultImage: () => Promise<string>;
  /** AFS-116: where runs reach this server; none: runs get no address. */
  server?: () => { url: string; verifyTls: boolean } | undefined;
  timeoutMinutes: () => number;
  recordInputs: () => boolean;
}

type Worker = { id: string; name: string };
const attemptOf = (token: string) => createHash('sha256').update(token).digest('hex');
const LOST =
  'This job is not yours any more: its lease ended before it started, or it was given away';

export class WorkerJobs {
  /** The secret values sent per run, to mask what its worker sends (in memory only). */
  private readonly hidden = new Map<string, string[]>();
  /** The output kept per run, to stop at the size the executor keeps. */
  private readonly written = new Map<string, number>();
  /** AFS-333: step, inspect and probe requests to workers, and their answers. */
  readonly remote: WorkerCommands;

  constructor(private readonly deps: WorkerJobsDeps) {
    this.remote = new WorkerCommands({ ...deps, mask: (run, text) => this.mask(run, text) });
  }

  /** A worker's claim: the oldest job it may take, with its lease; undefined when none. */
  async claim(worker: Worker): Promise<WorkerJob | undefined> {
    const { queue } = this.deps;
    const job = await queue.claim(`worker:${worker.name}`, new Date(), worker.id);
    if (!job) return undefined;
    const r = job.run;
    try {
      // AFS-163: a run without its own image gets the server's default now, kept on the run.
      const image = r.eeImage ?? (await this.deps.defaultImage());
      if (!r.eeImage) await queue.keepImage(r.id, image);
      // Secret inputs (shown as *** to people) come with the secrets, once, not in the claim.
      const inputs = Object.fromEntries(
        Object.entries(job.inputs).filter(([name]) => r.inputs[name] !== '***'),
      );
      const segments = await queue.segments(r.id);
      // AFS-333: a step-by-step or debug run is driven on the worker, through commands.
      const step = r.step ? await queue.stepRecord(r.id) : undefined;
      const gate = segments.length ? await lastGate(this.deps.db, r.id) : undefined;
      const earlierEvents = segments.length
        ? await Promise.all(
            segments.map((s) => readFile(join(s.dir, 'events.jsonl'), 'utf8').catch(() => '')),
          )
        : undefined;
      return {
        protocol: PROTOCOL,
        kind: 'flow',
        run: r,
        token: job.token,
        leaseUntil: job.leaseUntil,
        image,
        serverDefault: !r.eeImage,
        inputs,
        ...(job.limitHosts ? { limitHosts: job.limitHosts } : {}),
        timeoutMinutes: this.deps.timeoutMinutes(),
        recordInputs: this.deps.recordInputs(),
        ...(gate
          ? {
              gate: {
                status: gate.status,
                segment: gate.segment,
                node: gate.node,
                carried: gate.carried,
                ...(gate.decidedBy ? { decidedBy: gate.decidedBy } : {}),
                ...(gate.decidedByName ? { decidedByName: gate.decidedByName } : {}),
                ...(gate.comment ? { comment: gate.comment } : {}),
              },
              approvals: approvalsOf(await gatesOf(this.deps.db, r.id)),
            }
          : {}),
        ...(earlierEvents ? { earlierEvents } : {}),
        ...(step ? { step } : {}),
      };
    } catch (e) {
      // The lease runs out and the run goes back to the queue: nothing started.
      this.deps.log.error({ err: e, run: r.id }, 'A claimed job could not be handed over');
      throw e;
    }
  }

  /** The run a worker's call is about, when the worker holds it under this lease token. */
  private async held(worker: Worker, id: string, token: string) {
    const held = await this.deps.queue.attempt(id, token);
    if (!held || held.worker.id !== worker.id) throw new JobRefused(409, 'not_held', LOST);
    if (held.contactBack) await this.contactBack(held.run, worker, held.contactBack, 0);
    return held;
  }

  /** AFS-331: a run out of contact is heard from again: audited (`run.contact-back`). */
  private async contactBack(run: Run, worker: Worker, lostAt: string, events: number) {
    const late = Math.max(0, Math.round((Date.now() - Date.parse(lostAt)) / 60_000));
    this.deps.log.info({ run: run.id, worker: worker.name, late }, 'A run is back in contact');
    await recordAudit(this.deps.db, {
      actor: null,
      source: 'server',
      action: 'run.contact-back',
      object: { type: 'run', id: run.id, name: `${run.flow.name} #${run.number}` },
      result: 'ok',
      detail: { worker: worker.name, lateMinutes: late, events },
    }).catch(() => undefined);
    this.deps.hub?.publish(run.id, { kind: 'state' });
  }

  /** What a heartbeat answers per job it names: whether its lease holds, and whether to stop. */
  async beats(
    worker: Worker,
    jobs: { id: string; token: string }[],
  ): Promise<{ id: string; ok: boolean; cancel: boolean }[]> {
    const out: { id: string; ok: boolean; cancel: boolean }[] = [];
    for (const j of jobs) {
      const run = await this.deps.queue.get(j.id).catch(() => undefined);
      if (!run || run.ranOn?.id !== worker.id) {
        out.push({ id: j.id, ok: false, cancel: false });
        continue;
      }
      const beat = await this.deps.queue.heartbeat(j.id, j.token);
      if (beat.ok && beat.contactBack) await this.contactBack(run, worker, beat.contactBack, 0);
      out.push({ id: j.id, ok: beat.ok, cancel: beat.ok && beat.cancel });
    }
    return out;
  }

  /**
   * The repository at the job's commit, as a tar.gz (`git archive`): only while the worker holds
   * the job and before its run ended.
   */
  async snapshot(worker: Worker, id: string, token: string): Promise<NodeJS.ReadableStream> {
    const held = await this.held(worker, id, token);
    return this.deps.git.archive(held.projectId, held.run.commit);
  }

  /**
   * The job's secrets, resolved now: once per attempt (a second call is 409), only while the
   * worker holds the job and before it started. Audited as `run.secrets-sent`, by name.
   */
  async secrets(worker: Worker, id: string, token: string): Promise<WorkerSecrets> {
    const { db, key } = this.deps;
    const held = await this.held(worker, id, token);
    if (held.started)
      throw new JobRefused(409, 'started', 'The job has started: its secrets were sent already');
    const attempt = attemptOf(token);
    const sent = await db
      .selectFrom('worker_command')
      .select('id')
      .where('run_id', '=', id)
      .where('kind', '=', 'secrets')
      .where('body_json', '=', JSON.stringify({ attempt }))
      .executeTakeFirst();
    if (sent)
      throw new JobRefused(409, 'sent', 'The secrets of this attempt were sent already: once only');
    // Marked before they are read: two calls at once cannot both get them.
    await db
      .insertInto('worker_command')
      .values({
        id: randomUUID(),
        worker_id: worker.id,
        run_id: id,
        kind: 'secrets',
        body_json: JSON.stringify({ attempt }),
        at: new Date().toISOString(),
        answered_at: new Date().toISOString(),
      })
      .execute();
    const r = held.run;
    const resolver = new SecretResolver(db, key, {
      log: this.deps.log.child({ run: r.id, number: r.number }),
      run: { id: r.id, number: r.number },
      ...(this.deps.secretCaller ? { caller: this.deps.secretCaller } : {}),
    });
    let credentials: Revealed[];
    let external: string[];
    try {
      credentials = await revealAll(db, key, r.credentials, resolver);
      external = resolver.hidden();
    } finally {
      // The values are read: the provider's sign-in (a Vault token) ends now, not with the run.
      await resolver.close().catch(() => undefined);
    }
    const all = await this.deps.queue.inputsOf(id);
    const inputs = Object.fromEntries(
      Object.entries(all ?? {}).filter(([name]) => r.inputs[name] === '***'),
    );
    const address = this.deps.server?.();
    let server: WorkerSecrets['server'];
    if (address) {
      const workspace = (await getProject(db, held.projectId))?.workspace ?? '';
      const runToken = await createRunToken(
        db,
        { id: r.id, number: r.number, by: r.requestedBy.id, workspace },
        new Date(Date.now() + this.deps.timeoutMinutes() * 60_000 + 15 * 60_000),
      );
      server = { ...address, token: runToken };
    }
    const values = [
      ...credentials.flatMap((c) => Object.values(c.secret)),
      ...external,
      ...Object.values(inputs).map((v) => String(v)),
      ...(server ? [server.token] : []),
    ].filter((v) => v.length >= 4);
    this.hidden.set(id, [...new Set(values)]);
    await recordAudit(db, {
      actor: null,
      source: 'server',
      action: 'run.secrets-sent',
      object: { type: 'run', id: r.id, name: `${r.flow.name} #${r.number}` },
      result: 'ok',
      detail: { worker: worker.name, credentials: credentials.map((c) => c.name) },
    }).catch(() => undefined);
    return { credentials, external, inputs, ...(server ? { server } : {}) };
  }

  /** Where the server keeps a remote run's events: its own folder, not the worker's path. */
  private folder(projectId: string, runId: string, dir: string): string {
    if (!DIR_NAME.test(dir)) throw new JobRefused(422, 'invalid', 'Not a run folder name');
    return join(this.deps.dataDir, 'runs', projectId, 'workers', runId, dir);
  }

  /** The run begins to change anything: false (409) when the worker no longer holds it. */
  async start(worker: Worker, id: string, token: string, dir: string): Promise<void> {
    const held = await this.held(worker, id, token);
    const folder = this.folder(held.projectId, id, dir);
    await mkdir(folder, { recursive: true });
    if (!(await this.deps.queue.start(id, token, new Date(), folder)))
      throw new JobRefused(409, 'not_held', LOST);
    this.deps.hub?.publish(id, { kind: 'state' });
  }

  /** A segment of a flow with approvals begins (AFS-28). */
  async segment(worker: Worker, id: string, token: string, name: string, dir: string) {
    const held = await this.held(worker, id, token);
    const folder = this.folder(held.projectId, id, dir);
    await mkdir(folder, { recursive: true });
    if (!(await this.deps.queue.addSegment(id, token, { name, dir: folder })))
      throw new JobRefused(409, 'not_held', LOST);
    this.deps.hub?.publish(id, { kind: 'state' });
  }

  /** Masks what a worker sends with the values the server sent it. */
  private mask(id: string, text: string): string {
    const values = this.hidden.get(id);
    return values?.length ? hide(text, values) : text;
  }

  /**
   * What a job says, in order. `seq` makes a resend harmless: a batch kept already is not kept
   * twice; the answer is the last batch kept. Only for a job that started.
   */
  async events(
    worker: Worker,
    id: string,
    token: string,
    seq: number,
    items: EventItem[],
  ): Promise<{ kept: number }> {
    const { queue, hub } = this.deps;
    const held = await queue.attempt(id, token);
    if (!held || held.worker.id !== worker.id) throw new JobRefused(409, 'not_held', LOST);
    if (!held.started)
      throw new JobRefused(409, 'not_started', 'The job has not started: it has nothing to say');
    const kept = held.seq ?? 0;
    if (held.contactBack) await this.contactBack(held.run, worker, held.contactBack, items.length);
    if (seq <= kept) return { kept };
    if (seq !== kept + 1 || !(await queue.keepSeq(id, token, seq)))
      throw new JobRefused(409, 'out_of_order', `Send the batch after ${kept} first`);
    const output = this.deps.outputFile(id);
    for (const item of items) {
      if (item.kind === 'output') {
        const text = this.mask(id, item.text);
        // The executor's limit, kept here too: a worker cannot fill the server's disk.
        const n = (this.written.get(id) ?? 0) + text.length;
        this.written.set(id, n);
        if (n > 20 * 1024 * 1024 + 4096) continue;
        await appendFile(output, text, { mode: 0o600 });
        hub?.publish(id, { kind: 'output', text });
      } else if (item.kind === 'view') {
        hub?.publish(id, {
          kind: 'view',
          view: JSON.parse(this.mask(id, JSON.stringify(item.view))),
        });
      } else if (item.kind === 'state') hub?.publish(id, { kind: 'state' });
      else if (item.kind === 'paused') {
        // AFS-333: as the built-in worker's link does: the record says the pause both ways, and
        // what the run did so far is kept while it waits.
        await queue.setPaused(id, token, item.title, !!item.after).catch(() => undefined);
        if (item.title && item.view)
          await queue
            .saveView(id, JSON.parse(this.mask(id, JSON.stringify(item.view))))
            .catch(() => undefined);
        hub?.publish(id, { kind: 'state' });
      } else if (item.kind === 'answer') await this.remote.answer(worker, id, item.id, item.body);
      else if (item.kind === 'events') {
        const folder = this.folder(held.projectId, id, item.dir);
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, 'events.jsonl'), this.mask(id, item.text), { mode: 0o600 });
      }
    }
    return { kept: seq };
  }

  /**
   * The run reached an approval (`gate`): the gate opens here and the run waits, holding no
   * worker. Without a gate: a resumed run taken while its approval still waits goes back to
   * waiting.
   */
  async wait(
    worker: Worker,
    id: string,
    token: string,
    body: { gate?: GateSpec; view?: RunView; control?: StepRecord['control']; said?: string },
  ): Promise<void> {
    const { db, queue, hub } = this.deps;
    await this.held(worker, id, token);
    if (!body.gate) {
      if (!(await queue.wait(id, token))) throw new JobRefused(409, 'not_held', LOST);
      this.forget(id);
      return;
    }
    const { deadline, ...rest } = body.gate;
    const opened = await openGate(db, {
      ...rest,
      run: id,
      ...(deadline ? { deadline: new Date(deadline) } : {}),
    });
    const waiting: RunView = {
      ...(body.view ? JSON.parse(this.mask(id, JSON.stringify(body.view))) : {}),
      state: 'running',
      approvals: approvalsOf(await gatesOf(db, id)),
    } as RunView;
    await queue.saveView(id, waiting);
    if (body.control) await queue.keepControl(id, body.control);
    if (!(await queue.wait(id, token))) throw new JobRefused(409, 'not_held', LOST);
    if (body.said) {
      const text = `${this.mask(id, stripAnsi(body.said)).trim()}\n`;
      await appendFile(this.deps.outputFile(id), text, { mode: 0o600 });
      hub?.publish(id, { kind: 'output', text });
    }
    hub?.publish(id, { kind: 'view', view: waiting });
    hub?.ended(id);
    this.deps.approvalWaiting?.(id, opened.id);
    this.forget(id);
  }

  /** How the job ended: the server writes the record and tells the hub. */
  async finish(
    worker: Worker,
    id: string,
    token: string,
    body: { outcome: Outcome; error?: string; view?: RunView; endedAt?: string; output?: string },
  ): Promise<void> {
    const { queue, hub } = this.deps;
    const held = await this.held(worker, id, token);
    // The worker's time, when it is not in the future (a late report ended earlier).
    const said = body.endedAt ? Date.parse(body.endedAt) : Number.NaN;
    const ended = new Date(Number.isNaN(said) ? Date.now() : Math.min(said, Date.now()));
    const view = body.view ? JSON.parse(this.mask(id, JSON.stringify(body.view))) : undefined;
    const error = body.error ? this.mask(id, body.error) : undefined;
    // A job that ended before it started sends what it said with its end (no events before).
    if (body.output && !held.started) {
      const text = this.mask(id, body.output);
      await appendFile(this.deps.outputFile(id), text, { mode: 0o600 });
      hub?.publish(id, { kind: 'output', text });
    }
    if (!(await queue.finish(id, token, body.outcome, error, ended, view)))
      throw new JobRefused(409, 'not_held', LOST);
    hub?.ended(id);
    const r = held.run;
    const began = r.startedAt ? Date.parse(r.startedAt) : ended.getTime();
    this.deps.metrics?.runEnded(r.mode, body.outcome, (ended.getTime() - began) / 1000);
    this.forget(id);
  }

  /** The run's token and the values kept to mask it go when the job leaves its worker. */
  private forget(id: string): void {
    this.hidden.delete(id);
    this.written.delete(id);
    void this.remote.forget(id);
    void revokeRunTokens(this.deps.db, id).catch(() => undefined);
  }

  /**
   * What the server asks of the worker's jobs (stop, step, points, inspect, probe), each given
   * once. Waits up to `waitSec` for one (long poll): a command asked on this node wakes it at
   * once, one asked on another node is found within half a second.
   */
  async commands(
    worker: Worker,
    waitSec: number,
    gone: () => boolean,
  ): Promise<{ id: string; run: string; kind: string; body?: unknown }[]> {
    const until = Date.now() + Math.min(MAX_WAIT_SEC, Math.max(0, waitSec)) * 1000;
    for (;;) {
      const rows = await this.deps.db
        .selectFrom('worker_command')
        .selectAll()
        .where('worker_id', '=', worker.id)
        .where('answered_at', 'is', null)
        .orderBy('at')
        .limit(100)
        .execute();
      if (rows.length) {
        await this.deps.db
          .updateTable('worker_command')
          .set({ answered_at: new Date().toISOString() })
          .where(
            'id',
            'in',
            rows.map((r) => r.id),
          )
          .execute();
        return rows.map((r) => ({
          id: r.id,
          run: r.run_id ?? '',
          kind: r.kind,
          ...(r.body_json ? { body: JSON.parse(r.body_json) } : {}),
        }));
      }
      if (Date.now() >= until || gone()) return [];
      await this.remote.waitFor(worker.id, Math.max(1, Math.min(500, until - Date.now())));
    }
  }
}
