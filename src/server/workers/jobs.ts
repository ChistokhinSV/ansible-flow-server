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
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { durationSeconds } from '@ansible-flow/core/flow/duration';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import type { RunApproval, RunView } from '@ansible-flow/core/protocol';
import { stripAnsi } from '@ansible-flow/core/run/ansi';
import type { ScenarioResult } from '@ansible-flow/core/scenario/scenarios';
import type { Kysely } from 'kysely';
import { approvalsOf, gateEvidence, gatesOf, lastGate } from '../approvals/gates';
import { recordAudit } from '../audit/store';
import { createRunToken, revokeRunTokens } from '../auth/tokens';
import { isOutage } from '../db/outage';
import type { Schema } from '../db/schema';
import { boundCredentials, inventoryTextAt } from '../inventories/store';
import { flowAt } from '../launch/configs';
import { credentialsMoved } from '../launch/savedAt';
import type { Logger } from '../log';
import type { MetricsSink } from '../ops/metrics';
import type { Git } from '../projects/git';
import { missingFiles } from '../projects/notHeld';
import { getProject } from '../projects/store';
import { resumedCarry, vetCarried } from '../runs/carry';
import {
  type ContactRecord,
  hostPlaces,
  type LateReport,
  type SummaryOfPlaces,
  stoppedShort,
  titlesOf,
} from '../runs/contact';
import { eventsOf, lostReportOf } from '../runs/contactRoutes';
import { revealAll } from '../runs/credentials';
import { endedShort, leftNoWord, type ViewOfEnd, WORKER_RESTARTED } from '../runs/cut';
import { hide } from '../runs/hide';
import { type Mask, maskEvents, maskJson, maskView, secretTexts } from '../runs/hideRun';
import {
  endedHosts,
  type FlowEdge,
  type FlowStep,
  hostSets,
  type ViewOfHosts,
} from '../runs/hostSets';
import type { RunHub } from '../runs/hub';
import { type GateSpec, type LastGate, VIEW_KEPT_MS } from '../runs/jobLink';
import type { Job, Outcome, Run, RunQueue, StepRecord } from '../runs/queue';
import { ranInOf } from '../runs/queue';
import type { Revealed } from '../secrets/credentials';
import type { MasterKey } from '../secrets/masterKey';
import type { Caller } from '../secrets/providers/clients';
import { SecretResolver } from '../secrets/providers/resolver';
import { alone, BatchOutput, besideOutput } from './batch';
import { WorkerCommands } from './commands';

/** The job protocol's number: a later rule may let other numbers in (ADR-0041 §1.1). */
export const PROTOCOL = 1;
/** Long polls (claim, commands) wait at most this long. */
export const MAX_WAIT_SEC = 25;
/** A folder name a worker gives for a run's events (the designer's run name). */
const DIR_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
/** What an event batch may carry. */
export const MAX_ITEMS = 500;

/** AFS-472: what a worker reports of a job; each may also come in pieces. */
export type Report = 'segments' | 'events' | 'wait' | 'finish';
/** The largest of each, whole or put together (none: the server's own limit on a body). */
export const REPORT_BYTES: Record<Report, number | undefined> = {
  segments: undefined,
  events: 64 * 1024 * 1024,
  wait: 16 * 1024 * 1024,
  finish: 16 * 1024 * 1024,
};
/** One report in at most this many pieces. */
export const MAX_PIECES = 4096;
/** AFS-472: a piece of a report: base64 of its JSON's bytes. */
export interface ReportPiece {
  entry: Report;
  /** Names this sending of the report: one begun again has another. */
  upload: string;
  index: number;
  of: number;
  data: string;
}

/** A job as a remote worker gets it from `claim`: the run, its lease, and what it needs. */
export interface WorkerJob {
  protocol: number;
  kind: 'flow' | 'scenarios';
  run: Run;
  token: string;
  leaseUntil: string;
  image: string;
  /** The image is the server's default now (the run named none): kept on the run. */
  serverDefault: boolean;
  /** The inputs, the secret ones left out (they come with the secrets, once). */
  inputs: Record<string, unknown>;
  limitHosts?: string[];
  /** AFS-569: the names it is started for. An older worker does not look for them. */
  wanted?: string[];
  alsoRead?: string[];
  /** AFS-573: the counts it holds its inputs to. */
  atMost?: Job['atMost'];
  /** AFS-591: its device scope. An older worker does not hold it to one. */
  scope?: string[];
  /** AFS-424: its workspace inventory's text, at the version it was launched with. */
  inventoryText?: string;
  /** AFS-489: why it has none though the run names one. An older worker says it in its own words. */
  inventoryProblem?: string;
  timeoutMinutes: number;
  recordInputs: boolean;
  /** A resumed run: the approval it goes on from, and the approvals so far. */
  gate?: LastGate;
  approvals?: Record<string, RunApproval>;
  /** The events of the segments run before (possibly on another worker), oldest first. */
  earlierEvents?: string[];
  /**
   * The ids of the image the part before ran in. There also when none are known: a worker sends the
   * ids of its own only to a server that takes them.
   */
  ranIn?: string[];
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
  /** AFS-425: the credentials its workspace inventory names on groups and hosts. */
  bound?: Revealed[];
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
  | { kind: 'answer'; id: string; body: unknown; at?: string }
  /** AFS-464: its container engine has not answered since then; null: it does again. */
  | { kind: 'engine'; since: string | null; at?: string }
  /** AFS-45: a scenario check's job: one scenario's result, as it ended. */
  | { kind: 'scenario'; result: ScenarioResult; at?: string };

/** A refusal, with its status. */
export class JobRefused extends Error {
  constructor(
    readonly status: 404 | 409 | 413 | 422 | 503,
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
  /** AFS-45: where a scenario check's results go as each scenario ends. */
  scenarioResult?: (run: string, result: ScenarioResult) => Promise<void>;
}

type Worker = { id: string; name: string };
const attemptOf = (token: string) => createHash('sha256').update(token).digest('hex');
/** The id of the gate a job opens at the end of a part: the same when the worker sends it again. */
const gateIdOf = (token: string, segment: string) =>
  createHash('sha256').update(`gate\n${segment}\n${token}`).digest('hex').slice(0, 32);
const LOST =
  'This job is not yours any more: its lease ended before it started, or it was given away';

export class WorkerJobs {
  /** The secret values sent per run, to mask what its worker sends (in memory only). */
  private readonly hidden = new Map<string, string[]>();
  /** The gates opened here for jobs: a report sent again does not ask its people twice. */
  private readonly opened = new Set<string>();
  /** The output kept per run, to stop at the size the executor keeps. */
  private readonly written = new Map<string, number>();
  /**
   * R6T8: what of a run's reports the disk refuses (`<run> <kind>`): since when, and in which
   * batch that was said.
   */
  private readonly refused = new Map<string, { since: number; said?: number }>();
  /** How long a batch waits for a disk that refuses a part of it, before it goes on without. */
  giveUpMs = 10 * 60_000;
  /** AFS-333: step, inspect and probe requests to workers, and their answers. */
  readonly remote: WorkerCommands;

  constructor(private readonly deps: WorkerJobsDeps) {
    this.remote = new WorkerCommands({ ...deps, mask: (run) => this.masks(run) });
  }

  /** A worker's claim: the oldest job it may take, with its lease; undefined when none. */
  async claim(worker: Worker): Promise<WorkerJob | undefined> {
    const { queue } = this.deps;
    const job = await queue.claim(`worker:${worker.name}`, new Date(), worker.id);
    if (!job) return undefined;
    const r = job.run;
    try {
      // AFS-492: as the built-in worker does (runs/jobLink.ts): not run without its files.
      const missing =
        r.kind === 'scenarios' ? undefined : await missingFiles(this.deps.git, r.project, r.commit);
      if (missing) {
        await queue.finish(r.id, job.token, 'failed', missing);
        await appendFile(this.deps.outputFile(r.id), `Error: ${missing}\n`, { mode: 0o600 }).catch(
          () => undefined,
        );
        this.deps.hub?.ended(r.id);
        return undefined;
      }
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
      // An approval that opened before this server looked at what it keeps.
      const vetted =
        gate &&
        resumedCarry(
          'afd_held' in gate.carried ? undefined : await this.flowOf(r),
          gate.segment,
          gate.carried,
        );
      if (vetted?.stop) {
        await queue.finish(r.id, job.token, 'failed', vetted.stop);
        await appendFile(this.deps.outputFile(r.id), `Error: ${vetted.stop}\n`, {
          mode: 0o600,
        }).catch(() => undefined);
        this.deps.hub?.ended(r.id);
        return undefined;
      }
      const wanted = await queue.wantedOf?.(r, job.limitHosts).catch(() => undefined);
      const earlierEvents = segments.length
        ? await queue.events(
            r.id,
            segments.map((s) => s.dir),
          )
        : undefined;
      return {
        protocol: PROTOCOL,
        kind: r.kind ?? 'flow',
        run: r,
        token: job.token,
        leaseUntil: job.leaseUntil,
        image,
        serverDefault: !r.eeImage,
        inputs,
        ...(job.limitHosts ? { limitHosts: job.limitHosts } : {}),
        ...(wanted ? { wanted: wanted.names, alsoRead: wanted.read } : {}),
        ...(job.atMost ? { atMost: job.atMost } : {}),
        ...(job.scope ? { scope: job.scope } : {}),
        ...(job.inventoryText !== undefined ? { inventoryText: job.inventoryText } : {}),
        ...(job.inventoryProblem ? { inventoryProblem: job.inventoryProblem } : {}),
        timeoutMinutes: this.deps.timeoutMinutes(),
        recordInputs: this.deps.recordInputs(),
        ...(gate
          ? {
              gate: {
                status: gate.status,
                segment: gate.segment,
                node: gate.node,
                carried: vetted?.carried ?? gate.carried,
                ...(gate.decidedBy ? { decidedBy: gate.decidedBy } : {}),
                ...(gate.decidedByName ? { decidedByName: gate.decidedByName } : {}),
                ...(gate.comment ? { comment: gate.comment } : {}),
              },
              approvals: approvalsOf(await gatesOf(this.deps.db, r.id)),
            }
          : {}),
        ...(earlierEvents ? { earlierEvents } : {}),
        ranIn: ranInOf(segments),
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
    // AFS-332: the output says where the report that follows came from, and how late.
    const text = `-- Reported at ${new Date().toISOString().slice(11, 16)} UTC by ${worker.name} (${late} ${late === 1 ? 'minute' : 'minutes'} late) --\n`;
    await appendFile(this.deps.outputFile(run.id), text, { mode: 0o600 }).catch(() => undefined);
    this.deps.hub?.publish(run.id, { kind: 'output', text });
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
      // AFS-332: a run lost while its worker was out of contact (given up on, or past its limit)
      // is stopped there now, and its report is still taken (a late report).
      if (!beat.ok && (await this.deps.queue.lateAttempt(j.id, j.token, worker.id))) {
        out.push({ id: j.id, ok: true, cancel: true });
        continue;
      }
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
    let bound: Revealed[] = [];
    try {
      credentials = await revealAll(db, key, r.credentials, resolver);
      const kept = r.workspaceInventory;
      if (kept)
        bound = await boundCredentials(
          db,
          key,
          (await getProject(db, held.projectId))?.workspace ?? '',
          await inventoryTextAt(db, kept.id, kept.version, kept.read),
          resolver,
        );
      external = resolver.hidden();
      // AFS-499: asked after they are read, so what is sent is what the launch was settled with.
      const moved = await credentialsMoved(db, id);
      if (moved) throw new JobRefused(422, 'credentials_changed', moved);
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
      ...[...credentials, ...bound].flatMap((c) => Object.values(c.secret)),
      ...external,
      ...secretTexts(inputs),
      ...(server ? [server.token] : []),
    ].filter((v) => v.length >= 4);
    this.hidden.set(id, [...new Set(values)]);
    await recordAudit(db, {
      actor: null,
      source: 'server',
      action: 'run.secrets-sent',
      object: { type: 'run', id: r.id, name: `${r.flow.name} #${r.number}` },
      result: 'ok',
      detail: {
        worker: worker.name,
        credentials: credentials.map((c) => c.name),
        ...(bound.length ? { inventoryCredentials: bound.map((c) => c.name) } : {}),
      },
    }).catch(() => undefined);
    return {
      credentials,
      external,
      inputs,
      ...(server ? { server } : {}),
      ...(bound.length ? { bound } : {}),
    };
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
  async segment(
    worker: Worker,
    id: string,
    token: string,
    { name, dir, image }: { name: string; dir: string; image?: string[] },
  ) {
    // AFS-332: a lost run's later segment, reported late: its events come in its events.
    if (await this.deps.queue.lateAttempt(id, token, worker.id)) return;
    const held = await this.held(worker, id, token);
    const folder = this.folder(held.projectId, id, dir);
    await mkdir(folder, { recursive: true });
    if (
      !(await this.deps.queue.addSegment(id, token, {
        name,
        dir: folder,
        ...(image ? { image } : {}),
      }))
    )
      throw new JobRefused(409, 'not_held', LOST);
    this.deps.hub?.publish(id, { kind: 'state' });
  }

  /**
   * AFS-472: a piece of a report too large for a proxy before this server. The last one gives the
   * whole report, to be taken as if it had come at once; undefined: more is to come. Kept on the
   * disk, not in memory: another server on the same data folder may get the next one.
   */
  async piece(
    worker: Worker,
    id: string,
    token: string,
    p: ReportPiece,
  ): Promise<string | undefined> {
    const at =
      (await this.deps.queue.lateAttempt(id, token, worker.id)) ??
      (await this.held(worker, id, token));
    const max = REPORT_BYTES[p.entry] ?? 1024 * 1024;
    const data = Buffer.from(p.data, 'base64');
    // Every piece but the last is of one size: a report past its limit is refused at its first.
    if (p.index >= p.of || (p.index < p.of - 1 && data.length * (p.of - 1) > max))
      throw new JobRefused(413, 'too_large', 'The report is larger than the server takes');
    const dir = join(this.folder(at.projectId, id, 'pieces'), p.upload);
    const name = (index: number) => join(dir, String(index));
    if (p.index === 0) {
      // What an upload broken off before left.
      await rm(dirname(dir), { recursive: true, force: true });
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }
    const lost = () =>
      new JobRefused(409, 'pieces', 'The server misses pieces of this report: send it again');
    await writeFile(name(p.index), data, { mode: 0o600 }).catch((e: NodeJS.ErrnoException) => {
      throw e.code === 'ENOENT' ? lost() : e;
    });
    if (p.index < p.of - 1) return undefined;
    const parts: Buffer[] = [];
    let bytes = 0;
    for (let i = 0; i < p.of; i++) {
      const part = await readFile(name(i)).catch(() => undefined);
      if (!part) throw lost();
      bytes += part.length;
      if (bytes > max)
        throw new JobRefused(413, 'too_large', 'The report is larger than the server takes');
      parts.push(part);
    }
    await rm(dirname(dir), { recursive: true, force: true }).catch(() => undefined);
    return Buffer.concat(parts).toString('utf8');
  }

  private masks(id: string): Mask {
    return (text) => this.mask(id, text);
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
    if (!held) {
      const late = await queue.lateAttempt(id, token, worker.id);
      if (late) return this.lateEvents(worker, late, token, seq, items);
    }
    if (!held || held.worker.id !== worker.id) throw new JobRefused(409, 'not_held', LOST);
    if (!held.started)
      throw new JobRefused(409, 'not_started', 'The job has not started: it has nothing to say');
    const kept = held.seq ?? 0;
    if (held.contactBack) await this.contactBack(held.run, worker, held.contactBack, items.length);
    if (seq <= kept) return { kept };
    if (seq !== kept + 1)
      throw new JobRefused(409, 'out_of_order', `Send the batch after ${kept} first`);
    return this.keepBatch(
      id,
      token,
      seq,
      items,
      async () => {
        const now = await queue.attempt(id, token);
        return now ? (now.seq ?? 0) : undefined;
      },
      async (out) => {
        let lastView: unknown;
        for (const item of items)
          await this.eachItem(id, seq, item.kind, out, async () => {
            if (item.kind === 'output') {
              await this.keepOutput(id, out, item.text);
            } else if (item.kind === 'view') {
              const view = maskView(item.view, this.masks(id));
              hub?.publish(id, { kind: 'view', view });
              lastView = view;
            } else if (item.kind === 'state') hub?.publish(id, { kind: 'state' });
            else if (item.kind === 'engine') {
              const since = item.since && Date.parse(item.since);
              await queue.keepEngineAway(
                id,
                since ? { since: new Date(since).toISOString() } : null,
              );
              hub?.publish(id, { kind: 'state' });
            } else if (item.kind === 'paused') {
              // AFS-333: as the built-in worker's link does: the record says the pause both ways, and
              // what the run did so far is kept while it waits.
              await queue.setPaused(id, token, item.title, !!item.after);
              if (item.title && item.view)
                await queue.saveView(id, maskView(item.view, this.masks(id)));
              hub?.publish(id, { kind: 'state' });
            } else if (item.kind === 'answer')
              await this.remote.answer(worker, id, item.id, item.body);
            else if (item.kind === 'scenario')
              await this.deps.scenarioResult?.(id, maskJson(item.result, this.masks(id)));
            else if (item.kind === 'events') await this.keepEvents(held.projectId, id, item);
          });
        // AFS-332: the last view a remote run sent is kept (every few seconds): if its worker falls
        // silent, how far it got per host is read from it.
        if (lastView !== undefined) await this.keepView(id, lastView);
      },
    );
  }

  /**
   * AFS-571: keeps a batch, then says that it is kept. The other way round a batch the disk did not
   * take, or a server killed in it, was lost: the worker was told that the server has it.
   */
  private async keepBatch(
    id: string,
    token: string,
    seq: number,
    items: EventItem[],
    keptNow: () => Promise<number | undefined>,
    keep: (out: BatchOutput) => Promise<void>,
    head?: () => Promise<string | undefined>,
  ): Promise<{ kept: number }> {
    // Before anything is kept: a refused batch comes again as another one.
    for (const item of items) if (item.kind === 'events') this.folder('', id, item.dir);
    const output = this.deps.outputFile(id);
    // Also when the run was lost meanwhile: the batch comes again, and is a late one then.
    const busy = () =>
      new JobRefused(503, 'busy', 'This report is being kept just now: ask again in a moment');
    const done = await alone(output, async () => {
      // The one before may have been kept while this one waited to be read.
      const kept = await keptNow();
      if (kept === undefined) throw busy();
      if (seq <= kept) return { kept };
      await keep(await BatchOutput.begin(output, attemptOf(token), seq, head));
      if (await this.deps.queue.keepSeq(id, token, seq)) return { kept: seq };
      const after = await keptNow();
      if (after === undefined) throw busy();
      if (after >= seq) return { kept: after };
      throw new JobRefused(409, 'out_of_order', `Send the batch after ${after} first`);
    });
    if (!done) throw busy();
    return done;
  }

  /**
   * One item of a batch. What the disk or the database does not take ends the batch, which comes
   * again; an item that can never be kept must not, or nothing after it would ever come, not even
   * the run's end. R6T8: a disk that refuses it (no right to the folder) may do so for good, which
   * a full one or a silent database does not: the batch waits `giveUpMs`, then goes on without it.
   */
  private async eachItem(
    run: string,
    seq: number,
    kind: EventItem['kind'],
    out: BatchOutput,
    keep: () => Promise<void>,
  ): Promise<void> {
    const key = `${run} ${kind}`;
    try {
      await keep();
      this.refused.delete(key);
    } catch (e) {
      if (isOutage(e)) throw e;
      const { syscall, code } = e as NodeJS.ErrnoException;
      const had = this.refused.get(key) ?? { since: Date.now() };
      if (syscall) {
        this.refused.set(key, had);
        if (Date.now() - had.since < this.giveUpMs) throw e;
      }
      this.deps.log.error({ err: e, run }, 'A part of what a worker reported could not be kept');
      // Once per run; again only where the batch that says it comes again.
      if (!syscall || (had.said !== undefined && had.said !== seq)) return;
      had.said = seq;
      const what =
        kind === 'events'
          ? 'the record of its steps'
          : kind === 'output'
            ? 'a part of its output'
            : 'a part of what its worker reported';
      const text = `\n[The server could not keep ${what} (${code ?? 'disk error'}): it is missing here. An administrator finds more in the server's log]\n`;
      const written = await out.write(text).catch((failed) => {
        if (isOutage(failed)) throw failed;
        return false;
      });
      if (written) this.deps.hub?.publish(run, { kind: 'output', text });
    }
  }

  private async keepOutput(id: string, out: BatchOutput, said: string): Promise<void> {
    const text = this.mask(id, said);
    // The executor's limit, kept here too: a worker cannot fill the server's disk.
    const n = (this.written.get(id) ?? 0) + text.length;
    if (n > 20 * 1024 * 1024 + 4096) {
      this.written.set(id, n);
      return;
    }
    // Not there yet, or a part of it only: whoever watches has not seen it.
    if (!(await out.write(text))) return;
    this.written.set(id, n);
    this.deps.hub?.publish(id, { kind: 'output', text });
  }

  private async keepEvents(
    projectId: string,
    id: string,
    item: Extract<EventItem, { kind: 'events' }>,
  ): Promise<void> {
    const folder = this.folder(projectId, id, item.dir);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'events.jsonl'), maskEvents(item.text, this.masks(id)), {
      mode: 0o600,
    });
  }

  /** When each remote run's view was last kept. */
  private readonly viewKept = new Map<string, number>();
  /** When the newest view of a remote run is kept, if it is not yet. */
  private readonly viewLater = new Map<string, { timer: NodeJS.Timeout; view: unknown }>();

  private async keepView(id: string, view: unknown): Promise<void> {
    const due = (this.viewKept.get(id) ?? 0) + VIEW_KEPT_MS - Date.now();
    this.dropLater(id);
    if (due > 0) {
      // AFS-464: a long step says nothing for a while: what was last known is kept all the same.
      const timer = setTimeout(() => void this.keepView(id, view), due).unref();
      this.viewLater.set(id, { timer, view });
      return;
    }
    this.viewKept.set(id, Date.now());
    await this.deps.queue.saveView(id, view).catch(() => undefined);
  }

  private dropLater(id: string): void {
    clearTimeout(this.viewLater.get(id)?.timer);
    this.viewLater.delete(id);
  }

  /** AFS-332: "-- Received from dc-east-2 at 06:40, after the run was lost --". */
  private lateHeader(worker: Worker, record: ContactRecord, again?: LateReport['afterRunAgain']) {
    const at = new Date().toISOString().slice(11, 16);
    const after = again
      ? `after #${again.number} was started${again.worker ? ` on ${again.worker}` : ''} at ${again.at.slice(11, 16)}`
      : record.lost?.reason === 'given-up'
        ? 'after the run was given up on'
        : 'after the run was lost';
    return `-- Received from ${worker.name} at ${at} UTC, ${after} --\n`;
  }

  /** The run again of a lost run started before its report came, if one was. */
  private async runAgainOf(id: string): Promise<LateReport['afterRunAgain']> {
    const again = await this.deps.db
      .selectFrom('run')
      .select(['id', 'number', 'created_at', 'started_at', 'worker_name'])
      .where('relaunch_of_json', 'like', `%"id":"${id}"%`)
      .orderBy('created_at')
      .executeTakeFirst();
    return again
      ? {
          id: again.id,
          number: again.number,
          at: again.started_at ?? again.created_at,
          ...(again.worker_name ? { worker: again.worker_name } : {}),
        }
      : undefined;
  }

  /**
   * AFS-332 (ADR-0041 §3, late reports): what the worker of a lost run says after the run was lost:
   * its output under a line that says when it came, in order (`seq`). The run stays lost.
   */
  private async lateEvents(
    worker: Worker,
    late: NonNullable<Awaited<ReturnType<RunQueue['lateAttempt']>>>,
    token: string,
    seq: number,
    items: EventItem[],
  ): Promise<{ kept: number }> {
    const { queue, hub } = this.deps;
    const id = late.run.id;
    if (seq <= late.seq) return { kept: late.seq };
    if (seq !== late.seq + 1)
      throw new JobRefused(409, 'out_of_order', `Send the batch after ${late.seq} first`);
    return this.keepBatch(
      id,
      token,
      seq,
      items,
      async () => (await queue.lateAttempt(id, token, worker.id))?.seq,
      async (out) => {
        // Its line first, also when it comes again: then the record has the late report already.
        if (out.head) {
          await this.lateBegins(worker, id, late.record, await this.runAgainOf(id));
          if (await out.write(out.head)) hub?.publish(id, { kind: 'output', text: out.head });
        }
        for (const item of items)
          await this.eachItem(id, seq, item.kind, out, async () => {
            if (item.kind === 'output') await this.keepOutput(id, out, item.text);
            else if (item.kind === 'events') await this.keepEvents(late.projectId, id, item);
            // Views are kept with the end: until then the page shows how far it got when lost.
          });
        if (!out.head)
          await queue.keepContact(id, (r) =>
            r.late ? { ...r, late: { ...r.late, events: r.late.events + 1 } } : r,
          );
      },
      async () =>
        late.record.late
          ? undefined
          : this.lateHeader(worker, late.record, await this.runAgainOf(id)),
    );
  }

  /**
   * The first of a late report: how far the run got as contact was lost is kept first (the
   * report's view replaces the run's), then the late report begins.
   */
  private async lateBegins(
    worker: Worker,
    id: string,
    record: ContactRecord,
    again: LateReport['afterRunAgain'],
  ) {
    const { queue } = this.deps;
    const report = record.lost?.report ?? (await this.lostNow(id));
    await queue.keepContact(id, (r) => ({
      ...r,
      ...(r.lost
        ? { lost: { ...r.lost, ...(r.lost.report ? {} : report ? { report } : {}) } }
        : {}),
      late: r.late ?? {
        worker: worker.name,
        receivedAt: new Date().toISOString(),
        events: 1,
        ...(again ? { afterRunAgain: again } : {}),
      },
    }));
  }

  /** How far a run got by the view the server kept: hosts and their steps. */
  private async lostNow(id: string) {
    const { queue } = this.deps;
    const run = await queue.get(id);
    return run && lostReportOf(queue, run);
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
    // AFS-332: a lost run that reached an approval while out of contact: nobody is asked now.
    if (await queue.lateAttempt(id, token, worker.id)) {
      const text = `-- It reached the approval ${body.gate?.node.title ?? ''} after the run was lost: nobody is asked --\n`;
      await appendFile(this.deps.outputFile(id), text, { mode: 0o600 });
      hub?.publish(id, { kind: 'output', text });
      return;
    }
    const gateId = body.gate && gateIdOf(token, body.gate.segment);
    // Sent again as the answer got lost, after the gate had opened: nothing is left to do.
    if (gateId && this.opened.has(gateId)) return;
    const before = gateId && (await gatesOf(db, id)).find((g) => g.id === gateId);
    if (before) {
      if (before.status === 'waiting') this.deps.approvalWaiting?.(id, before.id);
      this.opened.add(before.id);
      this.forget(id);
      return;
    }
    await this.held(worker, id, token);
    if (!body.gate || !gateId) {
      if (!(await queue.wait(id, token))) throw new JobRefused(409, 'not_held', LOST);
      this.forget(id);
      return;
    }
    // A worker of an earlier version keeps masked text and names in what its next part starts with.
    if (!('afd_held' in body.gate.carried)) {
      const run = await queue.get(id);
      const vetted = vetCarried(
        run && (await this.flowOf(run)),
        body.gate.segment,
        // The secrets this server gave it, too.
        JSON.parse(
          maskEvents(JSON.stringify({ event: 'stats', custom: body.gate.carried }), this.masks(id)),
        ).custom,
      );
      if (vetted.stop)
        return this.finish(worker, id, token, {
          outcome: 'failed',
          error: vetted.stop,
          ...(body.view ? { view: body.view } : {}),
        });
      body.gate.carried = vetted.carried;
    }
    const { deadline, timeoutSeconds, ...rest } = body.gate;
    const seconds =
      typeof timeoutSeconds === 'number' ? timeoutSeconds : await this.gateSeconds(id, body.gate);
    const masked = body.view ? maskView(body.view, this.masks(id)) : undefined;
    // AFS-431: kept with the gate as it opens, from the server-masked view the worker sends; a
    // verdict of the worker's own is never taken, the server compares.
    const { evidence: _ignored, ...spec } = rest as typeof rest & { evidence?: unknown };
    const evidence = await gateEvidence(
      db,
      id,
      (run) => queue.inputsOf(run),
      (masked?.summary as { hosts?: unknown } | undefined)?.hosts,
    );
    this.dropLater(id);
    const waited = await queue.waitAt(
      token,
      {
        ...spec,
        id: gateId,
        run: id,
        ...(seconds ? { timeoutSeconds: seconds } : {}),
        ...(evidence ? { evidence } : {}),
      },
      (masked ?? {}) as RunView,
      body.control,
    );
    if (!waited) throw new JobRefused(409, 'not_held', LOST);
    const { view: waiting, gate: opened, stopped } = waited;
    this.opened.add(gateId);
    const said = stopped ?? body.said;
    if (said) {
      const text = `${this.mask(id, stripAnsi(said)).trim()}\n`;
      // The gate is open: a full disk must not keep its people from being asked.
      await appendFile(this.deps.outputFile(id), text, { mode: 0o600 }).catch((e) =>
        this.deps.log.error({ err: e, run: id }, "A run's output could not be written"),
      );
      hub?.publish(id, { kind: 'output', text });
    }
    hub?.publish(id, { kind: 'view', view: waiting });
    hub?.ended(id);
    if (!stopped) this.deps.approvalWaiting?.(id, opened.id);
    this.forget(id);
  }

  /**
   * AFS-571: a worker of an earlier version sends only the deadline by its own clock, which may have
   * passed before the gate opens here. The approval's time is read from the flow instead. When it
   * cannot be (a run of files that are in no commit), the gate waits until someone decides: its
   * timed out path must not run when nobody was asked.
   */
  private async gateSeconds(id: string, gate: GateSpec): Promise<number | undefined> {
    if (!gate.deadline) return undefined;
    const run = await this.deps.queue.get(id);
    const doc = run && (await this.flowOf(run));
    const seconds = durationSeconds(
      doc?.nodes.find((n) => n.id === gate.node.id)?.settings?.timeout,
    );
    if (!seconds)
      this.deps.log.warn(
        { run: id, gate: gate.node.key },
        "An approval's time limit could not be read: it waits until someone decides",
      );
    return seconds;
  }

  /** The flow a run runs; undefined when it cannot be read (files that are in no commit). */
  private async flowOf(run: Run): Promise<FlowDocument | undefined> {
    if (run.dev) return undefined;
    return flowAt(this.deps.git, run.project, run.commit, run.flow.file).then(
      (f) => f.doc,
      () => undefined,
    );
  }

  /** How the job ended: the server writes the record and tells the hub. */
  async finish(
    worker: Worker,
    id: string,
    token: string,
    body: { outcome: Outcome; error?: string; view?: RunView; endedAt?: string; output?: string },
  ): Promise<void> {
    const { queue, hub } = this.deps;
    const late = await queue.lateAttempt(id, token, worker.id);
    if (late) return this.lateFinish(worker, late, token, body);
    // Its first report was written, but the database went away before it said so.
    if (await queue.endedBefore(id, token, body.outcome)) {
      hub?.ended(id);
      return this.forget(id);
    }
    const held = await this.held(worker, id, token);
    // The worker's time, when it is not in the future (a late report ended earlier).
    const said = body.endedAt ? Date.parse(body.endedAt) : Number.NaN;
    const ended = new Date(Number.isNaN(said) ? Date.now() : Math.min(said, Date.now()));
    let view = body.view ? maskView(body.view, this.masks(id)) : undefined;
    if (leftNoWord(view)) view = (await queue.unseen(held.run, view)) ?? view;
    const error = body.error ? this.mask(id, body.error) : undefined;
    // A job that ended before it started sends what it said with its end (no events before).
    if (body.output && !held.started) {
      const text = this.mask(id, body.output);
      await appendFile(this.deps.outputFile(id), text, { mode: 0o600 });
      hub?.publish(id, { kind: 'output', text });
    }
    // AFS-469: a worker that restarted ends its job without a view: the newest it had sent is how
    // far the run got, also when it was still to be kept.
    const last =
      view ?? this.viewLater.get(id)?.view ?? (await this.unseen(held, body.outcome, error));
    this.dropLater(id);
    if (!(await queue.finish(id, token, body.outcome, error, ended, last)))
      throw new JobRefused(409, 'not_held', LOST);
    hub?.ended(id);
    const r = held.run;
    const began = r.startedAt ? Date.parse(r.startedAt) : ended.getTime();
    this.deps.metrics?.runEnded(r.mode, body.outcome, (ended.getTime() - began) / 1000);
    this.forget(id);
  }

  /**
   * The view of a run whose worker was killed before it said a word of this part of it. Its
   * containers went on alone and may have changed any of its devices: they are named, as stopped
   * where nobody saw, and a part that ended well before does not read as the end.
   */
  private async unseen(
    held: { run: Run; started: boolean },
    outcome: Outcome,
    error?: string,
  ): Promise<RunView | undefined> {
    if (outcome !== 'failed' || !held.started || !error?.startsWith(WORKER_RESTARTED))
      return undefined;
    const { run } = held;
    const before = (await this.deps.queue.view(run.id)) as RunView | undefined;
    if (before?.summary?.hosts?.length)
      return before.state === 'running' ? undefined : { ...before, state: 'running' };
    const all = await this.deps.queue.unseen(run, before);
    return all && { ...all, state: 'running' };
  }

  /**
   * AFS-332: the end of a lost run, reported late. The run stays lost; its record keeps the report
   * (outcome, hosts), its view is the report's (the host lines filled in), and the audit says it
   * (`run.late-report`), with the run again and the hosts both runs changed.
   */
  private async lateFinish(
    worker: Worker,
    late: NonNullable<Awaited<ReturnType<RunQueue['lateAttempt']>>>,
    token: string,
    body: { outcome: Outcome; error?: string; view?: RunView; endedAt?: string },
  ): Promise<void> {
    const { queue, hub } = this.deps;
    const id = late.run.id;
    let record = await queue.contactRecord(id);
    const again = record.late?.afterRunAgain ?? (await this.runAgainOf(id));
    if (!record.late) {
      await this.lateBegins(worker, id, record, again);
      const header = this.lateHeader(worker, record, again);
      await appendFile(this.deps.outputFile(id), header, { mode: 0o600 });
      hub?.publish(id, { kind: 'output', text: header });
      record = await queue.contactRecord(id);
    }
    const said = body.endedAt ? Date.parse(body.endedAt) : Number.NaN;
    const ended = new Date(Number.isNaN(said) ? Date.now() : Math.min(said, Date.now()));
    const view = body.view ? maskView(body.view, this.masks(id)) : undefined;
    const titles = titlesOf(await eventsOf(queue, id));
    // AFS-349: a report of a run the worker stopped (told to, as the run was lost) or that ended
    // early: its hosts in the last step are part-way, not finished.
    const summary = view?.summary as (SummaryOfPlaces & { stoppedEarly?: boolean }) | undefined;
    // AFS-462: so are those of a run whose Ansible was killed.
    const cut =
      body.outcome === 'cancelled' ||
      !!summary?.stoppedEarly ||
      (body.outcome === 'failed' && endedShort(view as ViewOfEnd | undefined));
    const later = (view as { neverReached?: string[] } | undefined)?.neverReached ?? [];
    // AFS-362 (R1E3-1): hosts that reached no end of the flow are where its host list says.
    const doc =
      view && cut
        ? await flowAt(this.deps.git, late.projectId, late.run.commit, late.run.flow.file)
            .then((f) => f.doc)
            .catch(() => undefined)
        : undefined;
    const nodes = (doc?.nodes ?? []) as unknown as FlowStep[];
    const edges = (doc?.edges ?? []) as unknown as FlowEdge[];
    const seen = view as unknown as ViewOfHosts | undefined;
    const places = view
      ? hostPlaces(summary, titles, later, cut, doc ? endedHosts(seen, nodes, edges) : undefined)
      : undefined;
    const hosts =
      places && doc
        ? stoppedShort(places.hosts, hostSets(seen, nodes, true, edges).stopped)
        : (places?.hosts ?? []);
    const report: LateReport = {
      ...(record.late as LateReport),
      endedAt: ended.toISOString(),
      outcome: body.outcome,
      ...(body.error ? { error: this.mask(id, body.error).slice(0, 2000) } : {}),
      ...(places ? { hosts } : {}),
      ...(view?.summary
        ? {
            counts: {
              total: hosts.length,
              changed: hosts.filter((h) => h.place === 'changed').length,
              failed: hosts.filter((h) => h.place === 'failed').length,
            },
          }
        : {}),
      ...(again ? { afterRunAgain: again } : {}),
    };
    const kept = await queue.lateEnd(id, token, report, view, record.lost?.report);
    if (!kept) throw new JobRefused(409, 'not_held', LOST);
    const twice = kept.changedTwice ?? [];
    await recordAudit(this.deps.db, {
      actor: null,
      source: 'server',
      action: 'run.late-report',
      object: { type: 'run', id, name: `${late.run.flow.name} #${late.run.number}` },
      result: 'ok',
      detail: {
        worker: worker.name,
        outcome: body.outcome,
        events: String(report.events),
        ...(report.counts
          ? {
              hosts: String(report.counts.total),
              changed: String(report.counts.changed),
              failed: String(report.counts.failed),
            }
          : {}),
        ...(again ? { runAgain: `#${again.number}`, runAgainId: again.id } : {}),
        ...(twice.length
          ? { changedTwice: twice.flatMap((t) => t.hosts.map((h) => h.host)).slice(0, 100) }
          : {}),
      },
    }).catch(() => undefined);
    this.deps.log.info(
      { run: id, worker: worker.name, outcome: body.outcome },
      'A lost run reported late',
    );
    this.lateReported?.(id);
    hub?.ended(id);
    this.forget(id);
  }

  /** AFS-332: told of a lost run's late report (the inbox and the notifications look again). */
  lateReported?: (id: string) => void;

  /** The run's token and the values kept to mask it go when the job leaves its worker. */
  private forget(id: string): void {
    this.hidden.delete(id);
    this.written.delete(id);
    for (const key of this.refused.keys()) if (key.startsWith(`${id} `)) this.refused.delete(key);
    for (const file of besideOutput(this.deps.outputFile(id)))
      void rm(file, { force: true }).catch(() => undefined);
    void this.remote.forget(id);
    this.viewKept.delete(id);
    this.dropLater(id);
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
