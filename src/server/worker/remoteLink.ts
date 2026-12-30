// AFS-331 (ADR-0041 §1.5): a remote worker's link to the server for one job. The executor runs
// the job as it does on the server; what it asks goes to the job routes. Before the job starts
// (its files, its secrets, the start itself) the server must answer. Once it started, what it says
// goes through the job's outbox, so a worker that loses contact finishes it and reports later.
import { readFile, rm } from 'node:fs/promises';
import { basename } from 'node:path';
import type { RunApproval, RunView } from '@ansible-flow/core/protocol';
import type { ScenarioResult } from '@ansible-flow/core/scenario/scenarios';
import type { Logger } from '../log';
import { credentialsFor, signInOf } from '../runs/credentials';
import { hide } from '../runs/hide';
import { maskView, secretTexts } from '../runs/hideRun';
import type { Announce, GateSpec, JobLink, JobSecrets, LastGate } from '../runs/jobLink';
import type { Outcome, StepRecord } from '../runs/queue';
import { notBegun } from '../runs/words';
import type { Workdir } from '../runs/workdir';
import type { WorkerJob, WorkerSecrets } from '../workers/jobs';
import { type Reply, type ServerClient, Unreachable } from './client';
import type { Outbox } from './outbox';
import { unknownYet } from './reports';
import type { Snapshots } from './snapshots';

/** The server refused a call the job cannot go on without. */
export class JobGone extends Error {}

/** Whether an earlier part of the job's run ran (it goes on after an approval). */
export const partBefore = (job: WorkerJob): boolean => !!job.gate || !!job.run.startedAt;

export interface RemoteLinkDeps {
  client: ServerClient;
  job: WorkerJob;
  snapshots: Snapshots;
  outbox: Outbox;
  log: Logger;
  /** The secret values of this job, to mask what is spooled: filled once the secrets came. */
  hidden: string[];
  /** AFS-338: the worker cannot reach the server now. */
  outOfContact?: () => boolean;
  /** AFS-338: the worker's name. */
  workerName?: string;
  /** AFS-472, tests: how long an unanswered start is asked again (START_TRY_MS). */
  startTryMs?: number;
}

/**
 * AFS-472: how long the server is asked again whether the job may start when its answer did not
 * come: about as long as it takes to say the job is out of contact.
 */
const START_TRY_MS = 120_000;
const START_CALL_MS = 15_000;
/** The part after an approval is waited for longer: a server or database that restarts is no end. */
const LATER_TRY_MS = 10 * 60_000;

/** How often the run folder's events file is sent while the job runs (it is sent whole). */
const EVENTS_MS = 5_000;

export class RemoteLink implements JobLink {
  readonly local = false;
  readonly timeoutMs: number;
  readonly recordInputs: boolean;
  private started = false;
  /** The server could not be reached before the job started: it goes back to the queue. */
  private cutOff = false;
  private readonly dirs: string[] = [];
  private server: WorkerSecrets['server'];
  private eventsTimer: NodeJS.Timeout | undefined;
  private eventsSize = new Map<string, number>();
  /** Who stopped the job, by name, when the server said. */
  stopBy: string | undefined;

  get workerName(): string | undefined {
    return this.deps.workerName;
  }

  outOfContact(): boolean {
    return this.deps.outOfContact?.() ?? false;
  }

  constructor(private readonly deps: RemoteLinkDeps) {
    this.timeoutMs = deps.job.timeoutMinutes * 60_000;
    this.recordInputs = deps.job.recordInputs;
  }

  private get id(): string {
    return this.deps.job.run.id;
  }

  /** An earlier part of the run ran: this job is what follows an approval. */
  private get later(): boolean {
    return partBefore(this.deps.job);
  }

  private path(what: string): string {
    return `/api/v1/worker/jobs/${encodeURIComponent(this.id)}/${what}`;
  }

  /** A call the job waits for; JobGone when the server refuses it. */
  private async now<T>(what: string, body: unknown): Promise<T> {
    const reply = await this.deps.client
      .call<T & { message?: string }>('POST', this.path(what), { body, lease: this.deps.job.token })
      .catch((e) => {
        if (e instanceof Unreachable) this.cutOff = true;
        throw e;
      });
    if (reply.status === 200 && reply.body) return reply.body;
    // The server or its database is away just now: nothing ran, so the job is given back.
    if (unknownYet(reply.status)) this.cutOff = true;
    throw new JobGone(
      reply.body?.message ?? `The server refused the job's ${what} (${reply.status})`,
    );
  }

  output(text: string): void {
    this.deps.outbox.output(text);
  }

  /** AFS-45: a scenario check's result, in order with what the job said, masked. */
  scenarioResult(result: ScenarioResult): void {
    this.deps.outbox.scenario(result);
  }

  view(view: RunView): void {
    this.deps.outbox.view(view);
  }

  state(): void {
    this.deps.outbox.state();
  }

  // AFS-333: a step-by-step or debug run's record comes with the claim; its pauses go to the
  // server in order with what it said, and its driver's last word goes with the wait or the end.
  async stepRecord(): Promise<StepRecord | undefined> {
    return this.deps.job.step;
  }

  paused(title: string | null, after: boolean, view?: RunView): void {
    this.deps.outbox.paused(title, after, view);
  }

  engine(away: { since: string } | null): void {
    this.deps.outbox.engine(away?.since ?? null);
  }

  async leave(): Promise<void> {
    await this.sendEvents(true);
    this.deps.outbox.leave();
  }

  async keepControl(): Promise<void> {}

  async workdir(): Promise<Workdir | undefined> {
    const { run, token } = this.deps.job;
    return this.deps.snapshots.workdir(run.project, run.commit, run.id, async (file) => {
      const status = await this.deps.client
        .download(this.path('snapshot'), token, file)
        .catch((e) => {
          if (e instanceof Unreachable) this.cutOff = true;
          throw e;
        });
      if (status !== 200)
        throw new JobGone(`The server did not give the repository's files (${status})`);
    });
  }

  async image() {
    return { image: this.deps.job.image, serverDefault: this.deps.job.serverDefault };
  }

  /** Once per attempt, in memory only: written nowhere but the run's own secret folder. */
  async secrets(): Promise<JobSecrets> {
    let got: WorkerSecrets | undefined = await this.now<WorkerSecrets>('secrets', {});
    const { credentials, external, inputs } = got;
    const bound = got.bound ?? [];
    this.server = got.server;
    got = undefined;
    const values = [
      ...[...credentials, ...bound].flatMap((c) => Object.values(c.secret)),
      ...external,
      ...secretTexts(inputs),
      ...(this.server ? [this.server.token] : []),
    ].filter((v) => v.length >= 4);
    this.deps.hidden.push(...new Set(values));
    const signIn = signInOf(credentials);
    return {
      ...(signIn ? { signIn } : {}),
      inputs,
      credentials: (dir, owner) => {
        const text = this.deps.job.inventoryText;
        return credentialsFor(
          credentials,
          dir,
          owner,
          external,
          text !== undefined && bound.length ? { text, bound } : undefined,
        );
      },
      external: () => external,
      close: async () => {
        credentials.length = 0;
        external.length = 0;
        bound.length = 0;
      },
    };
  }

  async runServer() {
    return this.server;
  }

  private follow(dir: string): void {
    this.dirs.push(dir);
    if (this.eventsTimer) return;
    // While it runs, the server's copy of the events keeps up (the run page reads it); only when
    // nothing else waits to be sent, so an outage does not fill the spool with whole copies.
    this.eventsTimer = setInterval(() => {
      if (this.deps.outbox.waiting === 0) void this.sendEvents(false);
    }, EVENTS_MS);
    this.eventsTimer.unref?.();
  }

  /** The events file of each run folder, when it changed (`all`: every folder, for the end). */
  private async sendEvents(all: boolean): Promise<void> {
    const dirs = all ? this.dirs : this.dirs.slice(-1);
    for (const dir of dirs) {
      const text = await readFile(`${dir}/events.jsonl`, 'utf8').catch(() => undefined);
      if (text === undefined) continue;
      if (!all && this.eventsSize.get(dir) === text.length) continue;
      this.eventsSize.set(dir, text.length);
      this.deps.outbox.events(basename(dir), text);
    }
  }

  /**
   * AFS-472: asks the server whether the job may start, until it answers. The server may have it
   * as started though its answer was lost: asking again under the same lease is the same start,
   * and a lease that ended meanwhile is refused, so the job never runs twice. Without an answer
   * nothing runs, and the server is told so as soon as it can be.
   */
  private async begin(what: 'start' | 'segments', body: unknown): Promise<boolean> {
    const { outbox, log } = this.deps;
    try {
      await outbox.starting();
    } catch (e) {
      throw new Error(
        notBegun(
          `the worker cannot write to its disk (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`,
          this.later,
          "Free space in the worker's data folder",
        ),
      );
    }
    const tryMs = this.deps.startTryMs ?? (this.later ? LATER_TRY_MS : START_TRY_MS);
    const until = Date.now() + tryMs;
    let unanswered = false;
    for (let pause = 500; ; pause = Math.min(pause * 2, 5_000)) {
      let reply: Reply<{ message?: string }> | undefined;
      let why = '';
      try {
        reply = await this.deps.client.call('POST', this.path(what), {
          body,
          lease: this.deps.job.token,
          timeoutMs: Math.min(START_CALL_MS, tryMs),
        });
      } catch (e) {
        if (!(e instanceof Unreachable)) throw e;
        why = e.message;
      }
      if (reply?.status === 200) {
        // Rejects when the note that nothing ran cannot be taken back: then nothing may run.
        this.started = true;
        await outbox.started().catch((e: Error) => {
          throw new Error(
            notBegun(
              `the worker could not note on its disk that the run begins (${e.message})`,
              this.later,
            ),
          );
        });
        return true;
      }
      why ||= reply?.body?.message ?? `The server answered ${reply?.status}`;
      const refused = !!reply && !unknownYet(reply.status);
      if (refused && !unanswered) {
        log.warn({ why }, 'The job could not start');
        return false;
      }
      unanswered = true;
      if (refused || Date.now() >= until) {
        log.warn({ why }, 'The job was not started: the server did not say that it may');
        // In order after what the job said: a server that never had it started refuses the first
        // of it, and gives the job to a worker again when the lease ends.
        outbox.state();
        await outbox.push('finish', {
          outcome: 'failed',
          error: notBegun(
            "the worker did not get the server's answer that it may begin",
            this.later,
          ),
          endedAt: new Date().toISOString(),
        });
        outbox.release();
        return false;
      }
      await new Promise((r) => setTimeout(r, Math.min(pause, Math.max(1, until - Date.now()))));
    }
  }

  async start(dir: string): Promise<boolean> {
    if (!(await this.begin('start', { dir: basename(dir) }))) return false;
    this.follow(dir);
    return true;
  }

  async ranIn(): Promise<string[]> {
    return this.deps.job.ranIn ?? [];
  }

  async addSegment(segment: { name: string; dir: string; image?: string[] }): Promise<boolean> {
    const body = {
      name: segment.name,
      dir: basename(segment.dir),
      // A server of an earlier release refuses what it does not know.
      ...(segment.image && this.deps.job.ranIn ? { image: segment.image.slice(0, 100) } : {}),
    };
    if (!this.started) {
      // The first segment starts the job: the server must say it is still this worker's.
      if (!(await this.begin('segments', body))) return false;
    } else {
      await this.sendEvents(true);
      await this.deps.outbox.push('segments', body);
    }
    this.follow(segment.dir);
    return true;
  }

  async stoppedBy(): Promise<string | undefined> {
    return this.stopBy;
  }

  async name(login: string): Promise<string> {
    return login;
  }

  async lastGate(): Promise<LastGate | undefined> {
    return this.deps.job.gate;
  }

  async approvals(): Promise<Record<string, RunApproval>> {
    return this.deps.job.approvals ?? {};
  }

  async earlierEvents(): Promise<string[]> {
    return this.deps.job.earlierEvents ?? [];
  }

  /** Taken while its approval still waits: it goes back to waiting. */
  async release(): Promise<boolean> {
    try {
      await this.now('wait', {});
      return true;
    } catch {
      return false;
    }
  }

  async wait(
    gate: GateSpec,
    whole: RunView,
    control: StepRecord['control'] | undefined,
    announce: Announce,
  ): Promise<{ ok: boolean; view: RunView }> {
    // Said before the wait is sent: after it the job is not this worker's to report on.
    announce();
    await this.sendEvents(true);
    await this.deps.outbox.push('wait', {
      gate,
      view: this.masked(whole),
      ...(control ? { control } : {}),
    });
    return { ok: true, view: whole };
  }

  async finish(
    outcome: Outcome,
    error: string | undefined,
    ended: Date,
    view?: RunView,
  ): Promise<boolean> {
    // Not started and the server out of reach: nothing ran, so nothing is reported; its lease
    // ends and the job goes back to the queue for any worker.
    if (!this.started && this.cutOff) {
      this.deps.log.warn(
        'The server could not be reached before the job started: it is given back',
      );
      return false;
    }
    // Ended before it started (a flow with errors, a credential that cannot be read): what it
    // said goes with its end.
    const said = this.started ? '' : await this.deps.outbox.beforeStart();
    await this.sendEvents(true);
    await this.deps.outbox.push('finish', {
      ...(said ? { output: said.slice(-1024 * 1024) } : {}),
      outcome,
      ...(error ? { error: hide(error, this.deps.hidden) } : {}),
      ...(view ? { view: this.masked(view) } : {}),
      endedAt: ended.toISOString(),
    });
    this.deps.outbox.release();
    return true;
  }

  private masked(view: RunView): RunView {
    return maskView(view, (t) => hide(t, this.deps.hidden));
  }

  /** The job is over here: its folders go (what they said is in the outbox). */
  async close(): Promise<void> {
    if (this.eventsTimer) clearInterval(this.eventsTimer);
    this.eventsTimer = undefined;
    for (const dir of this.dirs) await rm(dir, { recursive: true, force: true }).catch(() => {});
    this.server = undefined;
  }
}
