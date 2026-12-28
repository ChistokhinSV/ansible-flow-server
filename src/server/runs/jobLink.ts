// AFS-331 (ADR-0041 §1): what a run's worker asks of the server while it runs a job, in one
// place, so the executor's code is the same on the server and on a remote worker. The built-in
// worker `server` talks to the queue and the database in process (LocalLink, here); a remote
// worker talks to the job routes over HTTPS (worker/remoteLink.ts).
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunApproval, RunView } from '@ansible-flow/core/protocol';
import type { ScenarioResult } from '@ansible-flow/core/scenario/scenarios';
import { type Kysely, sql } from 'kysely';
import { approvalsOf, gateEvidence, gatesOf, lastGate, type NewGate } from '../approvals/gates';
import type { Gate } from '../approvals/types';
import { createRunToken, revokeRunTokens } from '../auth/tokens';
import { databaseAway, isOutage, maybeAnother } from '../db/outage';
import type { Schema } from '../db/schema';
import { boundCredentials } from '../inventories/store';
import { credentialsMoved } from '../launch/savedAt';
import type { Logger } from '../log';
import type { MetricsSink } from '../ops/metrics';
import { getProject } from '../projects/store';
import { reveal } from '../secrets/credentials';
import type { MasterKey } from '../secrets/masterKey';
import type { Caller } from '../secrets/providers/clients';
import { SecretResolver } from '../secrets/providers/resolver';
import {
  CredentialProblem,
  type RunCredentials,
  registrySignIn,
  runCredentials,
} from './credentials';
import { leftNoWord } from './cut';
import type { RunHub } from './hub';
import { OutputFile } from './outputFile';
import type { Job, Outcome, RunQueue, StepRecord } from './queue';
import { ranInOf } from './queue';
import type { RegistrySignIn } from './registry';
import type { Workdir, Workdirs } from './workdir';

/** The last approval of a run: where a resumed run goes on from. */
export type LastGate = Pick<
  Gate,
  'status' | 'segment' | 'node' | 'decidedBy' | 'decidedByName' | 'comment'
> & { carried: Record<string, unknown> };

/**
 * An approval the run reached, as the worker says it (the server opens the gate). AFS-431: no
 * evidence: the server works it out as the gate opens, never takes it from a run.
 */
export type GateSpec = Omit<NewGate, 'id' | 'run' | 'deadline' | 'evidence'> & {
  /** By the worker's clock, for a server before R1T3-1; this one counts `timeoutSeconds` itself. */
  deadline?: string;
};

/** Says that the run waits: until when, or no time while only the server will know it. */
export type Announce = (until?: { deadline?: string }) => void;

/** The job's secrets, read once per attempt: never kept past the job. */
export interface JobSecrets {
  signIn?: RegistrySignIn;
  /** Secret inputs a remote job's claim left out (none in process). */
  inputs: Record<string, unknown>;
  /** The credentials as the run's container needs them, in `secretsDir`. */
  credentials(secretsDir: string, owner?: { uid: number; gid: number }): Promise<RunCredentials>;
  /** Values read from secret providers (and each value inside a JSON one). */
  external(): string[];
  /** Ends what reading them opened (Vault tokens are revoked); the values are dropped. */
  close(): Promise<void>;
}

/** How often the view of a going run is kept in its record. */
export const VIEW_KEPT_MS = 3_000;

/**
 * How long the start of a run, or of its next part, waits for a database that is away. Less than
 * the time an approval is good for (GOES_ON_WITHIN_MS): after that somebody may have done the
 * work by hand.
 */
export const PREPARE_WAIT_MS = 10 * 60_000;
/** Another service that does not answer (a secret provider) is no reason to wait that long. */
const OTHERS_TRIES = 3;

export interface JobLink {
  /** In process (the built-in worker): this server's probes read the inventory beside the run. */
  readonly local: boolean;
  /** The run timeout for this job, when the server gives it (a remote worker's). */
  readonly timeoutMs?: number;
  /** Whether the run records its inputs per host, when the server gives it. */
  readonly recordInputs?: boolean;
  /** Keeps the lease, every heartbeat; absent: the worker's own heartbeat keeps it. */
  beat?(): Promise<{ ok: boolean; cancel: boolean }>;
  /** A line of the run's output, already masked and within the size kept. */
  output(text: string): void;
  /** AFS-479: why the output so far could not be kept (a full disk): such a run is not started. */
  unwritable?(): Promise<string | undefined>;
  /** What the run looks like now (the designer's view). */
  view(view: RunView): void;
  /** The run's record changed (it started, a segment began). */
  state(): void;
  /** Aborted when the run is to end: what is asked for it before Ansible starts waits no more. */
  until?(signal: AbortSignal): void;
  stepRecord(): Promise<StepRecord | undefined>;
  /** The repository at the run's commit; undefined when its project is gone. */
  workdir(): Promise<Workdir | undefined>;
  /** The image it runs in: its own, else the server's default now (kept on the run). */
  image(): Promise<{ image: string; serverDefault: boolean }>;
  secrets(): Promise<JobSecrets>;
  /** AFS-116: where a run reaches the server, with a token of the run; none without an address. */
  runServer(): Promise<{ url: string; verifyTls: boolean; token: string } | undefined>;
  /** The run begins to change anything: false when the worker no longer holds it. */
  start(dir: string): Promise<boolean>;
  /**
   * What nobody may read in the events the engine writes into `dir`, before it starts. Absent on a
   * remote worker, whose folders nobody else reads and which masks what it sends.
   */
  guard?(dir: string, hidden: readonly string[]): Promise<void>;
  /** `image`: the ids of the image it runs in, when its registry needs a sign-in. */
  addSegment(segment: { name: string; dir: string; image?: string[] }): Promise<boolean>;
  /** The image the part before this job ran in, as `addSegment` was told. */
  ranIn(): Promise<string[]>;
  /** AFS-177: a step-by-step run's pause (null: going on), with the view so far. */
  paused(title: string | null, after: boolean, view?: RunView): void;
  keepControl(control: StepRecord['control']): Promise<void>;
  /**
   * AFS-338: on a remote worker, whether it is out of contact with the server now (a pause that
   * times out then is said so); absent on the server.
   */
  outOfContact?(): boolean;
  /** AFS-338: the remote worker's name, as its runs' words say it. */
  readonly workerName?: string;
  /** AFS-464: since when the container engine has not answered; null: it does again. */
  engine?(away: { since: string } | null): void;
  /** AFS-464: the worker stops and the run's end is not known: what it said is kept, no end is. */
  leave?(): Promise<void> | void;
  /** Who asked the run to stop, by name; undefined: nobody. */
  stoppedBy(): Promise<string | undefined>;
  /** A person's name by their login. */
  name(login: string): Promise<string>;
  lastGate(): Promise<LastGate | undefined>;
  approvals(): Promise<Record<string, RunApproval>>;
  /** The events of the segments run before this job, oldest first. */
  earlierEvents(): Promise<string[]>;
  /** Taken while its approval still waits: it goes back to waiting. */
  release(): Promise<boolean>;
  /** The run reached an approval: the gate opens and the run waits, holding no worker. */
  wait(
    gate: GateSpec,
    whole: RunView,
    control: StepRecord['control'] | undefined,
    /** Says in the run's output that it waits, once the wait holds (before watchers are let go). */
    announce: Announce,
  ): Promise<{ ok: boolean; view: RunView }>;
  finish(
    outcome: Outcome,
    error: string | undefined,
    ended: Date,
    view?: RunView,
  ): Promise<boolean>;
  /** The job is over here: its run token ends, its output is closed. */
  close(): Promise<void>;
  /** AFS-45: a scenario check's job: one scenario's result, as it ended. */
  scenarioResult?(result: ScenarioResult): Promise<void> | void;
}

export interface LocalLinkDeps {
  db: Kysely<Schema>;
  queue: RunQueue;
  key: MasterKey;
  log: Logger;
  workdirs: Workdirs;
  hub?: RunHub;
  metrics?: MetricsSink;
  approvalWaiting?: (run: string, gate: string) => void;
  secretCaller?: Caller;
  /** The run's output file. */
  outputFile: string;
  /** The server's default image now. */
  defaultImage: () => Promise<string>;
  server?: () => { url: string; verifyTls: boolean } | undefined;
  /** When the run's token ends: past its timeout. */
  tokenUntil: () => Date;
  /** AFS-499: the server is stopping: a database that is away is not waited for any more. */
  stopping?: () => boolean;
  /** AFS-499: how long until a database that is away is tried again. */
  againMs?: number;
  /** Tests: PREPARE_WAIT_MS. */
  prepareWaitMs?: number;
  /** When the worker took the job (the run's time when it has none of its own). */
  handled: number;
  /** AFS-45: where a scenario check's results go as each scenario ends. */
  scenarioResult?: (run: string, result: ScenarioResult) => Promise<void>;
}

/** The built-in worker's link: the queue, the hub and the database, in process. */
export class LocalLink implements JobLink {
  readonly local = true;
  private readonly out: OutputFile;
  /** The newest view not kept yet, when one was kept, and the keeping of it. */
  private last: RunView | undefined;
  /** The folders whose events may hold values the engine does not know as secrets. */
  private readonly guarded: string[] = [];
  private keptAt = 0;
  private later: NodeJS.Timeout | undefined;
  private keeping: Promise<void> = Promise.resolve();
  /** Aborted when the run is to end before it started. */
  private ending: AbortSignal | undefined;
  /** How long this job has waited for the database before Ansible started, in all. */
  private waited = 0;
  private project: Awaited<ReturnType<typeof getProject>> | undefined;

  constructor(
    private readonly job: Job,
    private readonly deps: LocalLinkDeps,
  ) {
    deps.queue.inHand.set(job.run.id, job.token);
    this.out = new OutputFile(deps.outputFile, {
      onFailed: (e) =>
        deps.log.error(
          { err: e, run: job.run.id, file: deps.outputFile },
          "A run's output cannot be written: the run goes on, a part of its output is lost",
        ),
    });
  }

  private get id(): string {
    return this.job.run.id;
  }

  /**
   * AFS-499: asked until the database is there again. The run is over on its devices by then, or
   * goes on there: an outage of the server's own must not make it lost, or failed.
   */
  private async patiently<T>(ask: () => Promise<T>): Promise<T> {
    for (let told = false; ; ) {
      try {
        const answer = await ask();
        if (told) this.deps.log.info({ run: this.id }, 'The database takes the run again');
        return answer;
      } catch (e) {
        if (!isOutage(e) || this.deps.stopping?.()) throw e;
        if (!told)
          this.deps.log.warn(
            { err: e, run: this.id },
            'The database does not take what a run did: it is kept here and tried until it does',
          );
        told = true;
        await new Promise((r) => setTimeout(r, this.deps.againMs ?? 2_000));
      }
    }
  }

  until(signal: AbortSignal): void {
    this.ending = signal;
  }

  /**
   * Asked until the database is there again, as a run or its next part is made ready: nothing of
   * it runs yet, so a short outage need not end it. Each of these may be asked twice.
   */
  private async ready<T>(ask: () => Promise<T>): Promise<T> {
    let from: number | undefined;
    for (let others = 0; ; ) {
      try {
        const answer = await ask();
        if (from !== undefined) this.waited += performance.now() - from;
        return answer;
      } catch (e) {
        const over = () => !!this.deps.stopping?.() || !!this.ending?.aborted;
        if (!isOutage(e) || over()) throw e;
        if (from === undefined)
          this.deps.log.warn(
            { err: e, run: this.id },
            'The database is away: the run waits for it',
          );
        from ??= performance.now();
        const limit = this.deps.prepareWaitMs ?? PREPARE_WAIT_MS;
        if (this.waited + performance.now() - from > limit) throw e;
        await new Promise((r) => setTimeout(r, this.deps.againMs ?? 2_000));
        if (over()) throw e;
        // A database that answers may still take no writes. But a full disk is not waited for long,
        // and another program (a secret store) that is away has the same words.
        if (databaseAway(e) && !maybeAnother(e)) continue;
        const there = await sql`select 1`.execute(this.deps.db).then(
          () => true,
          () => false,
        );
        if (there && ++others > OTHERS_TRIES) throw e;
      }
    }
  }

  beat() {
    return this.deps.queue.heartbeat(this.id, this.job.token).then((b) => ({
      ok: b.ok,
      cancel: b.ok && b.cancel,
    }));
  }

  unwritable() {
    return this.out.problem();
  }

  output(text: string): void {
    this.out.write(text);
    this.deps.hub?.publish(this.id, { kind: 'output', text });
  }

  view(view: RunView): void {
    this.deps.hub?.publish(this.id, { kind: 'view', view });
    this.last = view;
    // AFS-464: kept as a remote worker's is: a server that goes away leaves how far each device got.
    const due = this.keptAt + VIEW_KEPT_MS - Date.now();
    if (due <= 0) this.keepLast();
    // A long step says nothing for a while: what was last known is kept all the same.
    else this.later ??= setTimeout(() => this.keepLast(), due).unref();
  }

  private keepLast(): void {
    clearTimeout(this.later);
    this.later = undefined;
    const view = this.last;
    if (!view) return;
    this.last = undefined;
    this.keptAt = Date.now();
    this.keeping = this.keeping
      .then(() => this.deps.queue.saveView(this.id, view))
      .catch(() => undefined);
  }

  /** The record's own last view comes after every view kept on the way. */
  private async lastKept(): Promise<void> {
    clearTimeout(this.later);
    this.later = undefined;
    this.last = undefined;
    await this.keeping;
  }

  async leave(): Promise<void> {
    // Its container may still write them: they stay as they are, masked for who reads them.
    this.guarded.length = 0;
    this.keepLast();
    await this.keeping;
  }

  state(): void {
    this.deps.hub?.publish(this.id, { kind: 'state' });
  }

  stepRecord() {
    return this.ready(() => this.deps.queue.stepRecord(this.id));
  }

  workdir(): Promise<Workdir | undefined> {
    return this.ready(() => this.readyFolder());
  }

  private async readyFolder(): Promise<Workdir | undefined> {
    const r = this.job.run;
    this.project = await getProject(this.deps.db, r.project);
    if (!this.project) return undefined;
    // AFS-492: the launch refused it already, unless the run was queued before the server could
    // tell. A scenario check plays its steps and needs none of the files.
    const missing =
      r.kind === 'scenarios'
        ? undefined
        : await this.deps.workdirs.missing(this.project.id, r.commit);
    if (missing) throw new Error(missing);
    // The commit's files: the project's own folder for its branch, else one for this run.
    const lasting = r.ref === this.project.gitRef && r.commit === this.project.commit;
    return this.deps.workdirs.checkout(this.project.id, r.commit, lasting, r.id);
  }

  async image() {
    const own = this.job.run.eeImage;
    if (own) return { image: own, serverDefault: false };
    // AFS-163: a run without its own image gets the server's default now, kept on the run.
    return this.ready(async () => {
      const image = await this.deps.defaultImage();
      await this.deps.queue.keepImage(this.id, image);
      return { image, serverDefault: true };
    });
  }

  secrets(): Promise<JobSecrets> {
    return this.ready(() => this.readSecrets());
  }

  private async readSecrets(): Promise<JobSecrets> {
    const { db, key } = this.deps;
    const r = this.job.run;
    // AFS-241: the parts of its credentials taken from secret providers are read now, as the run
    // really starts, once, before any container: a read that fails ends the run here.
    const resolver = new SecretResolver(db, key, {
      log: this.deps.log.child({ run: r.id, number: r.number }),
      run: { id: r.id, number: r.number },
      ...(this.deps.secretCaller ? { caller: this.deps.secretCaller } : {}),
    });
    try {
      for (const id of r.credentials) await reveal(db, key, id, resolver);
      const signIn = await registrySignIn(db, key, r.credentials, resolver);
      // AFS-425: the credentials its workspace inventory names on groups and hosts.
      const text = this.job.inventoryText;
      const bound =
        text === undefined
          ? []
          : await boundCredentials(
              db,
              key,
              this.project?.workspace ?? (await getProject(db, r.project))?.workspace ?? '',
              text,
              resolver,
            );
      const same = async () => {
        const moved = await credentialsMoved(db, r.id);
        if (moved) throw new CredentialProblem(moved);
      };
      await same();
      return {
        ...(signIn ? { signIn } : {}),
        inputs: {},
        credentials: (dir, owner) =>
          this.ready(async () => {
            const made = await runCredentials(
              db,
              key,
              r.credentials,
              dir,
              owner,
              resolver,
              text !== undefined && bound.length ? { text, bound } : undefined,
            );
            // They were read again just now: these are the ones that must be the launch's.
            await same().catch(async (e) => {
              await made.cleanup();
              throw e;
            });
            return made;
          }),
        external: () => resolver.hidden(),
        close: () => resolver.close(),
      };
    } catch (e) {
      await resolver.close().catch(() => undefined);
      throw e;
    }
  }

  async runServer() {
    const server = this.deps.server?.();
    if (!server) return undefined;
    const r = this.job.run;
    return this.ready(async () => {
      const workspace =
        this.project?.workspace ?? (await getProject(this.deps.db, r.project))?.workspace ?? '';
      // AFS-116: a token of this run (as whoever launched it, on this workspace, deciding no
      // approval), so a flow can launch or wait for another flow. Gone when the run stops.
      const token = await createRunToken(
        this.deps.db,
        { id: r.id, number: r.number, by: r.requestedBy.id, workspace },
        this.deps.tokenUntil(),
      );
      return { ...server, token };
    });
  }

  start(dir: string) {
    return this.ready(() => this.deps.queue.start(this.id, this.job.token, new Date(), dir));
  }

  async guard(dir: string, hidden: readonly string[]): Promise<void> {
    await this.deps.queue.guardEvents(this.id, dir, hidden);
    this.guarded.push(dir);
  }

  async ranIn() {
    return ranInOf(await this.ready(() => this.deps.queue.segments(this.id)));
  }

  addSegment(segment: { name: string; dir: string; image?: string[] }) {
    return this.ready(() => this.deps.queue.addSegment(this.id, this.job.token, segment));
  }

  paused(title: string | null, after: boolean, view?: RunView): void {
    // AFS-205: the record changes both ways (paused, and going on after Step or Continue), so the
    // pages stop saying "Paused before" once it goes on.
    void this.deps.queue
      .setPaused(this.id, this.job.token, title, after)
      .catch(() => undefined)
      .then(() => this.deps.hub?.publish(this.id, { kind: 'state' }));
    // What the run did so far is in its record while it waits: a server that goes away leaves
    // the run's page that much.
    if (title && view) void this.deps.queue.saveView(this.id, view).catch(() => undefined);
  }

  engine(away: { since: string } | null): void {
    void this.deps.queue
      .keepEngineAway(this.id, away)
      .catch(() => undefined)
      .then(() => this.deps.hub?.publish(this.id, { kind: 'state' }));
  }

  keepControl(control: StepRecord['control']) {
    return this.deps.queue.keepControl(this.id, control);
  }

  async stoppedBy() {
    const login = (await this.deps.queue.get(this.id).catch(() => undefined))?.cancelledBy;
    // AFS-185: by name, as the page says it, not by login.
    return login ? await this.name(login) : undefined;
  }

  name(login: string) {
    return this.deps.queue.personName(login).catch(() => login);
  }

  lastGate() {
    return this.ready(() => lastGate(this.deps.db, this.id));
  }

  async approvals() {
    return this.patiently(async () => approvalsOf(await gatesOf(this.deps.db, this.id)));
  }

  async earlierEvents(): Promise<string[]> {
    const before = await this.patiently(() => this.deps.queue.segments(this.id));
    return this.deps.queue.events(
      this.id,
      before.map((b) => b.dir),
    );
  }

  release() {
    return this.ready(() => this.deps.queue.wait(this.id, this.job.token));
  }

  async wait(
    gate: GateSpec,
    whole: RunView,
    control: StepRecord['control'] | undefined,
    announce: Announce,
  ) {
    const { db, queue } = this.deps;
    const { deadline: _theirs, ...rest } = gate;
    await this.lastKept();
    // Made here, so that a try whose answer was lost finds the gate it opened, and opens no other.
    const id = randomUUID();
    const waited = await this.patiently(async () => {
      // AFS-431: kept with the gate as it opens, from the view the run has now (not saved yet).
      const evidence = await gateEvidence(
        db,
        this.id,
        (run) => queue.inputsOf(run),
        (whole.summary as { hosts?: unknown } | undefined)?.hosts,
      );
      return queue.waitAt(
        this.job.token,
        { ...rest, id, run: this.id, ...(evidence ? { evidence } : {}) },
        whole,
        control,
      );
    });
    if (!waited) return { ok: false, view: whole };
    const { view: waiting, gate: opened, stopped } = waited;
    if (stopped) {
      this.output(`${stopped}\n`);
      this.deps.hub?.ended(this.id);
      return { ok: true, view: waiting };
    }
    announce(opened.deadline ? { deadline: opened.deadline } : {});
    this.deps.hub?.publish(this.id, { kind: 'view', view: waiting });
    // AFS-147: the run is not going here any more: its view is the record's from now on, so a
    // stop while it waits (which writes the record) is what the canvas shows.
    this.deps.hub?.ended(this.id);
    this.deps.approvalWaiting?.(this.id, opened.id);
    return { ok: true, view: waiting };
  }

  async scenarioResult(result: ScenarioResult): Promise<void> {
    await this.deps.scenarioResult?.(this.id, result);
  }

  async finish(outcome: Outcome, error: string | undefined, ended: Date, view?: RunView) {
    const r = this.job.run;
    await this.lastKept();
    const done = await this.patiently(async () => {
      const seen = leftNoWord(view) ? ((await this.deps.queue.unseen(r, view)) ?? view) : view;
      return this.deps.queue.finish(this.id, this.job.token, outcome, error, ended, seen);
    });
    this.deps.hub?.ended(this.id);
    if (r.kind === 'scenarios') return done;
    // AFS-37: from the run's first start (a run that waited for approval spans several).
    const began = r.startedAt ? Date.parse(r.startedAt) : this.deps.handled;
    this.deps.metrics?.runEnded(r.mode, outcome, (ended.getTime() - began) / 1000);
    return done;
  }

  async close(): Promise<void> {
    if (this.deps.queue.inHand.get(this.id) === this.job.token)
      this.deps.queue.inHand.delete(this.id);
    // AFS-116: the run's token ends with this turn (a run waiting for a person gets a new one).
    await revokeRunTokens(this.deps.db, this.id).catch(() => undefined);
    await this.out.end();
    for (const dir of this.guarded)
      await this.deps.queue
        .settleEvents(this.id, dir)
        .catch((e) =>
          this.deps.log.warn(
            { err: e, run: this.id },
            "A run's events could not be written again without its secrets: they are masked when read",
          ),
        );
  }
}
