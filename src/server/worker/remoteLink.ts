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
import { hide } from '../runs/executor';
import type { GateSpec, JobLink, JobSecrets, LastGate } from '../runs/jobLink';
import type { Outcome, StepRecord } from '../runs/queue';
import type { Workdir } from '../runs/workdir';
import type { WorkerJob, WorkerSecrets } from '../workers/jobs';
import { type ServerClient, Unreachable } from './client';
import type { Outbox } from './outbox';
import type { Snapshots } from './snapshots';

/** The server refused a call the job cannot go on without. */
export class JobGone extends Error {}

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
}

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
      ...Object.values(inputs).map((v) => String(v)),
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

  async start(dir: string): Promise<boolean> {
    try {
      await this.now('start', { dir: basename(dir) });
    } catch (e) {
      if (e instanceof JobGone || e instanceof Unreachable) {
        this.deps.log.warn({ why: (e as Error).message }, 'The job could not start');
        return false;
      }
      throw e;
    }
    this.started = true;
    this.deps.outbox.release();
    this.follow(dir);
    return true;
  }

  async addSegment(segment: { name: string; dir: string }): Promise<boolean> {
    const body = { name: segment.name, dir: basename(segment.dir) };
    if (!this.started) {
      // The first segment starts the job: the server must say it is still this worker's.
      try {
        await this.now('segments', body);
      } catch (e) {
        if (e instanceof JobGone || e instanceof Unreachable) {
          this.deps.log.warn({ why: (e as Error).message }, 'The job could not start');
          return false;
        }
        throw e;
      }
      this.started = true;
      this.deps.outbox.release();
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
    announce: () => void,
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
    return JSON.parse(hide(JSON.stringify(view), this.deps.hidden)) as RunView;
  }

  /** The job is over here: its folders go (what they said is in the outbox). */
  async close(): Promise<void> {
    if (this.eventsTimer) clearInterval(this.eventsTimer);
    this.eventsTimer = undefined;
    for (const dir of this.dirs) await rm(dir, { recursive: true, force: true }).catch(() => {});
    this.server = undefined;
  }
}
