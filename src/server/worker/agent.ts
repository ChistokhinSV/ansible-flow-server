// AFS-331 (ADR-0041 §1): `afs worker`, a worker on another machine. It registers once with its
// registration token, keeps its worker token in its data folder, heartbeats every 15 s (keeping
// the leases of its jobs, taking a new token at rotation and the server's fingerprints), claims a
// job only when it has a free slot (no local queue), and runs each through the same executor as
// the server, over a RemoteLink.
//
// Out of contact (ADR-0041 §3): its started jobs run to their end, it starts no new one, and what
// they say is spooled (AFS_WORKER_SPOOL_MB) and sent on reconnect. AFS-332: a started job's lease
// token is kept with its spool, so a worker that restarts sends what its jobs left (with an end
// saying the restart cut the run off, when none was spooled) if it fits the spool, and says so
// when it does not. The server takes it as a late report when the run was lost meanwhile.

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readdir, rm, statfs, utimes, writeFile } from 'node:fs/promises';
import { platform, release } from 'node:os';
import { join } from 'node:path';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import type { FailureFilters, PointSpec, StepCommand } from '@ansible-flow/core/run/step';
import type { InventoryAnswer, InventoryQuestion } from '../launch/facts';
import type { Logger } from '../log';
import { serverMeta } from '../meta';
import { type Engine, Executor, type ExecutorOptions } from '../runs/executor';
import { hide } from '../runs/hide';
import { maskInventory } from '../runs/hideRun';
import type { ProbeSecrets, ProbeSource } from '../runs/probes';
import type { Job } from '../runs/queue';
import type { InspectAsk } from '../runs/stepping';
import { certificatesOf } from '../tls/certificates';
import type { WorkerJob } from '../workers/jobs';
import type { HeartbeatAnswer } from '../workers/registry';
import type { WorkerImage } from '../workers/types';
import { CertificateRefused, type Reply, ServerClient, Unreachable } from './client';
import { normalFingerprint, type WorkerConfig } from './config';
import { Outbox, type Route, type Sent, SpoolBudget } from './outbox';
import { partBefore, RemoteLink } from './remoteLink';
import { Reports } from './reports';
import { Snapshots } from './snapshots';
import { checkSpace, readState, type WorkerState, writeState } from './state';

/** The process ends with this when the server refuses the worker's token for good. */
export const EXIT_REFUSED = 3;

/** AFS-338: the images a worker reports, at most (as the server keeps them). */
const MAX_IMAGES = 200;
/** AFS-338: the engine's images are read again at most this often (a heartbeat is every 15 s). */
const IMAGES_EVERY_MS = 60_000;

/**
 * AFS-338 (ADR-0041 §1.7): the images of `<engine> images --format
 * '{{.Repository}}:{{.Tag}}\t{{.Digest}}'`, as the heartbeat reports them: untagged and nameless
 * ones left out, each name once, at most 200.
 */
export function imagesOf(listing: string): WorkerImage[] {
  const out: WorkerImage[] = [];
  const seen = new Set<string>();
  for (const line of listing.split(/\r?\n/)) {
    const [name = '', digest = ''] = line.trim().split('\t');
    if (!name || name.startsWith('<none>') || name.endsWith(':<none>') || seen.has(name)) continue;
    seen.add(name);
    out.push({ name: name.slice(0, 300), ...(/^sha256:/.test(digest) ? { digest } : {}) });
    if (out.length >= MAX_IMAGES) break;
  }
  return out;
}

export interface AgentOptions {
  /** Tests: what runs the flow (the executor's runner). */
  runner?: ExecutorOptions['runner'];
  /** Tests: what runs a scenario check's scenarios (the executor's scenarioRunner). */
  scenarioRunner?: ExecutorOptions['scenarioRunner'];
  /** Tests: how a launch's inventory is read (a container engine's probe otherwise). */
  probe?: (q: InventoryQuestion, source: ProbeSource) => Promise<InventoryAnswer>;
  /** Tests: the images the engine holds (read with `<engine> images` otherwise). */
  images?: () => Promise<WorkerImage[]>;
  /** Tests: how the engine is asked and a run's container followed. */
  engine?: Pick<ExecutorOptions, 'follow' | 'ask' | 'containerId' | 'againMs' | 'leaveMs'>;
  /** Tests: faster loops. */
  heartbeatMs?: number;
  claimWaitSec?: number;
  pauseMs?: number;
  /** AFS-473, tests: how long an answer of the engine stands. */
  engineFreshMs?: number;
  /** AFS-473, tests: the free disk of the data folder, in MB (read from it otherwise). */
  diskFreeMb?: () => Promise<number | undefined>;
  /** AFS-472, tests: how long an unanswered start is asked again. */
  startTryMs?: number;
}

/** AFS-473: with less free disk than this a run could not even write its files. */
const LEAST_DISK_MB = 50;
/** AFS-473: how long the engine's last answer stands before it is asked again. */
const ENGINE_FRESH_MS = 10_000;

interface Going {
  job: WorkerJob;
  link: RemoteLink;
  outbox: Outbox;
}

/** A command of the server, as `commands` gives it. */
interface Command {
  id: string;
  run: string;
  kind: string;
  body?: Record<string, unknown>;
}

export class WorkerAgent {
  readonly client: ServerClient;
  private readonly reports: Reports;
  /** AFS-472: the state (a new token) is not on the disk yet: it is written again. */
  private unsaved = false;
  private state: WorkerState | undefined;
  private readonly pins = new Set<string>();
  private executor: Executor | undefined;
  private engine: Engine | undefined;
  private readonly snapshots: Snapshots;
  private readonly budget: SpoolBudget;
  private readonly going = new Map<string, Going>();
  /**
   * AFS-333: values the server gave this worker's inventory probes (in memory only, as their
   * containers hold them): what a probe answers is masked with them.
   */
  private readonly probeHidden = new Set<string>();
  /** Outboxes of jobs over here that still have something to send. */
  private readonly sending = new Set<Outbox>();
  /** AFS-499: this process: a copy of its data folder on another machine has another. */
  private readonly instance = randomUUID();
  private slots = 1;
  private slotsSaid = false;
  private drain = false;
  private updateNeeded = false;
  /** AFS-473: why it can run nothing now; undefined when it can. */
  private notReady: string | undefined;
  private diskFull: string | undefined;
  /** What the server can take besides the first protocol (`features` of a heartbeat's answer). */
  private features: string[] = [];
  private engineOk = true;
  /** The heartbeat on its way, and whether another is to follow it. */
  private beating: Promise<void> | undefined;
  private beatAgain = false;
  private contact = true;
  private certRefused = false;
  private stopping = false;
  private refusedWhy: string | undefined;
  private heartbeatMs = 15_000;
  /** AFS-338: the first heartbeat of this process says so: its paused runs are gone. */
  private restarted = true;
  /** AFS-338: the engine's images as last read, and when. */
  private images: { at: number; list: WorkerImage[] } | undefined;
  private timers: NodeJS.Timeout[] = [];
  private loops: Promise<void>[] = [];
  private readonly version = serverMeta().version;
  private ended: (code: number) => void = () => undefined;
  /** Resolves with the exit code when the worker stops. */
  readonly done: Promise<number>;

  constructor(
    private readonly config: WorkerConfig,
    private readonly log: Logger,
    private readonly options: AgentOptions = {},
  ) {
    if (config.fingerprint) this.pins.add(config.fingerprint);
    this.client = new ServerClient({
      base: config.serverUrl,
      pins: () => this.pins,
      token: () => this.state?.token,
    });
    this.reports = new Reports(this.client, log);
    this.snapshots = new Snapshots(config.dataDir, config.cacheBytes);
    this.budget = new SpoolBudget(config.spoolBytes);
    this.done = new Promise((resolve) => {
      this.ended = resolve;
    });
  }

  get name(): string | undefined {
    return this.state?.name;
  }

  /** Jobs running here now. */
  get running(): number {
    return this.going.size;
  }

  private get spoolDir(): string {
    return join(this.config.dataDir, 'spool');
  }

  async start(): Promise<void> {
    const { config, log } = this;
    if (config.caFile) {
      const extra = certificatesOf(readFileSync(config.caFile, 'utf8'));
      if (extra.length === 0) throw new Error(`AFS_CA_FILE has no certificate: ${config.caFile}`);
      setDefaultCACertificates([...getCACertificates('default'), ...extra]);
      log.info({ authorities: extra.length }, 'Also trusting the authorities of AFS_CA_FILE');
    }
    this.state = readState(config.dataDir);
    const before = this.state;
    if (this.state && this.state.server !== config.serverUrl.origin) {
      // The token is never sent to another server than the one it came from.
      log.warn(
        { kept: this.state.server, now: config.serverUrl.origin },
        'The worker token in the data folder is for another server: registering again',
      );
      this.state = undefined;
    }
    for (const pin of this.state?.pins ?? []) this.pins.add(pin);

    const self = this;
    const unnamed = `new-${randomUUID()}`;
    const executor = new Executor(
      { log },
      {
        dataDir: config.dataDir,
        engine: this.options.runner ? 'docker' : config.engine,
        image: '',
        ...(config.engineDataDir ? { engineDataDir: config.engineDataDir } : {}),
        // AFS-335: read when used, not here: at the first start the worker has no name yet, and
        // its run containers were labelled `worker:new`, so a restarted worker (and every other
        // new worker on the engine) swept by another label than the one they carried.
        // AFS-473: by its id. A name is one server's: another server's worker on this machine
        // may have the same one, and each would remove the other's running containers.
        get worker() {
          return `worker:${self.state?.id ?? unnamed}`;
        },
        // In older versions every worker's reads of images and inventories were labelled `worker:new`.
        formerWorkers: () => [
          'worker:new',
          ...(before ? [`worker:${before.name}`, `worker:${before.id}`] : []),
        ],
        get slots() {
          return 1;
        },
        timeoutMs: 120 * 60_000,
        ...(this.options.runner ? { runner: this.options.runner } : {}),
        ...(this.options.scenarioRunner ? { scenarioRunner: this.options.scenarioRunner } : {}),
        ...this.options.engine,
        // AFS-333: the launch dialog's inventory, read here with what the server gives.
        probeSource: this.probeSource(),
      },
    );
    this.engine = await executor.start();
    if (!this.engine)
      throw new Error('No container engine answers: a worker needs docker or podman');
    this.executor = executor;
    // AFS-464: a container of the last start may still be changing devices. Nothing is said of its
    // run and no job is taken until it is gone; until then the server has the worker as silent.
    await executor.ready;
    if (this.stopping) return;
    // Whatever a stopped worker left: run folders, half-fetched snapshots (the credential files of
    // its jobs are gone: the executor removes them). Its spool is sent once the worker is known (resumeSpools). AFS-477: only
    // now, when the data folder is this worker's: another one on it may have a run going there.
    await this.snapshots.sweep();
    await rm(join(config.dataDir, 'runs'), { recursive: true, force: true });

    if (!this.state) await this.register();
    log.info(
      { worker: this.state?.name, server: config.serverUrl.origin, engine: this.engine },
      'The worker is running',
    );
    // AFS-338: the first heartbeat before the spools: a paused run is stopped as a restart stops
    // it, before a left spool's end would call it failed.
    await this.heartbeat();
    if (this.refusedWhy) return;
    await this.resumeSpools();
    const tick = setInterval(
      () =>
        void this.heartbeat().catch((e) => this.log.error({ err: e }, 'A heartbeat went wrong')),
      this.options.heartbeatMs ?? this.heartbeatMs,
    );
    // AFS-335: not unref'd: out of contact with no job going, the loops only pause on unref'd
    // timers, and the heartbeat is what keeps the process alive (it ended, and with it the
    // reports it held). stop() clears it.
    this.timers.push(tick);
    this.loops.push(this.claimLoop(), this.commandLoop());
  }

  private async register(): Promise<void> {
    const token = this.config.registrationToken;
    if (!token)
      throw new Error(
        'This worker has no token yet: give it its registration token (AFS_REGISTRATION_TOKEN) from the Workers page',
      );
    // AFS-472: the token can be spent once: not before what it gives can be kept.
    checkSpace(this.config.dataDir);
    const reply = await this.client.call<{
      id: string;
      name: string;
      token: string;
      heartbeatSec: number;
      message?: string;
    }>('POST', '/api/v1/workers/register', {
      body: {
        registration: token,
        version: this.version,
        engine: this.engine ?? '',
        os: `${platform()} ${release()}`.slice(0, 100),
      },
    });
    const got = reply.body;
    if (reply.status !== 200 || !got?.token)
      throw new Error(
        `The server refused the registration token: ${got?.message ?? `status ${reply.status}`}. Make a new one on the worker's page`,
      );
    this.state = {
      server: this.config.serverUrl.origin,
      id: got.id,
      name: got.name,
      token: got.token,
      ...(this.pins.size ? { pins: [...this.pins] } : {}),
    };
    writeState(this.config.dataDir, this.state);
    if (got.heartbeatSec) this.heartbeatMs = got.heartbeatSec * 1000;
    this.log.info(
      { worker: got.name },
      'Registered with the server: the token is kept in the data folder',
    );
  }

  /**
   * `why`: what stood in the way (AFS-499): a certificate that is refused is for a person to set
   * right, unlike an outage that passes. Said again when it changes from one to the other.
   */
  private setContact(ok: boolean, why?: unknown): void {
    const refused = why instanceof CertificateRefused;
    if (ok === this.contact && (ok || !why || refused === this.certRefused)) return;
    this.contact = ok;
    this.certRefused = refused;
    if (ok) {
      this.log.info({ waiting: this.waitingReports() }, 'In contact with the server again');
      for (const o of this.sending) o.retry();
    } else
      this.log.warn(
        { running: this.going.size, ...(why instanceof Error ? { why: why.message } : {}) },
        refused
          ? "The server's certificate did not match: nothing is sent to it. Running jobs go on, no new job is taken, their reports wait"
          : 'The server cannot be reached: running jobs go on, no new job is taken, their reports wait',
      );
  }

  private waitingReports(): number {
    return [...this.sending].reduce((n, o) => n + o.waiting, 0);
  }

  /** The server refused the token (revoked, or unknown): everything stops. */
  private refused(why: string): void {
    if (this.refusedWhy) return;
    this.refusedWhy = why;
    this.log.error(
      { worker: this.state?.name },
      `${why}. The worker stops: register it again on the Workers page`,
    );
    for (const g of this.going.values()) this.executor?.abort(g.job.run.id, 'lost');
    void this.stop().then(() => this.ended(EXIT_REFUSED));
  }

  /**
   * AFS-473: whether a job could run here now: its container engine answers and its disk is not
   * full. The server is told at once when that changes: its runs wait, or go to another worker.
   */
  private async checkReady(
    freshMs = this.options.engineFreshMs ?? ENGINE_FRESH_MS,
  ): Promise<boolean> {
    this.engineOk = (await this.executor?.engineAnswers(freshMs)) ?? true;
    if (this.settle())
      void this.heartbeat(true).catch((e) => this.log.error({ err: e }, 'A heartbeat went wrong'));
    return !this.notReady;
  }

  /** Whether that changed what the server is to be told. */
  private settle(): boolean {
    const why = this.engineOk ? this.diskFull : 'its container engine does not answer';
    if (why === this.notReady) return false;
    // The free megabytes change all the time: that is not news.
    const news = !why !== !this.notReady;
    this.notReady = why;
    if (news && why) this.log.warn({ why }, 'This worker takes no job now');
    else if (news) this.log.info('This worker takes jobs again');
    return news;
  }

  private free(): number {
    return Math.max(0, this.slots - this.going.size);
  }

  /** AFS-338: the engine's images, read once a minute at most; none when they cannot be read. */
  private async imagesNow(): Promise<WorkerImage[] | undefined> {
    if (this.images && Date.now() - this.images.at < IMAGES_EVERY_MS) return this.images.list;
    const engine = this.engine;
    const read = this.options.images
      ? this.options.images()
      : engine && !this.options.runner
        ? new Promise<string>((resolve, reject) =>
            execFile(
              engine,
              ['images', '--format', '{{.Repository}}:{{.Tag}}\t{{.Digest}}'],
              { timeout: 15_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
              (error, stdout) => (error ? reject(error) : resolve(stdout)),
            ),
          ).then(imagesOf)
        : undefined;
    if (!read) return undefined;
    const list = await read.catch((e: Error) => {
      this.log.debug({ why: e.message }, 'The engine did not list its images');
      return undefined;
    });
    if (list) this.images = { at: Date.now(), list };
    return list ?? this.images?.list;
  }

  /** AFS-338: its spool and snapshot cache, for the worker's page. */
  private async healthNow() {
    const mb = (bytes: number) => Math.ceil(bytes / 1048576);
    const cache = await this.snapshots.size();
    return {
      // Runs with something still to send, not entries: the page counts reports by run.
      unsent: [...this.sending].filter((o) => o.waiting > 0).length,
      spoolMb: mb(this.budget.used),
      spoolMaxMb: mb(this.budget.max),
      cacheMb: mb(cache.used),
      cacheMaxMb: mb(cache.max),
    };
  }

  /**
   * One at a time: the server keeps what the last one said. `news`: one more after the one on
   * its way, which left without it.
   */
  heartbeat(news = false): Promise<void> {
    if (this.beating) {
      this.beatAgain ||= news;
      return this.beating;
    }
    const beat = (async () => {
      do {
        this.beatAgain = false;
        await this.beatOnce();
      } while (this.beatAgain && !this.stopping);
    })().finally(() => {
      this.beating = undefined;
    });
    this.beating = beat;
    return beat;
  }

  private async beatOnce(): Promise<void> {
    if (this.stopping || !this.state) return;
    // The container's health check reads when the worker last went round (it is alive).
    await this.touchHealth();
    // Not waited for (an engine that hangs takes 15 s to say nothing): what changed is told in a
    // heartbeat of its own. Asked here too: with every slot taken no claim asks it.
    void this.checkReady().catch((e) => this.log.error({ err: e }, 'The engine check went wrong'));
    const free = this.options.diskFreeMb
      ? await this.options.diskFreeMb()
      : await statfs(this.config.dataDir).then(
          (d) => Math.floor((d.bavail * d.bsize) / 1048576),
          () => undefined,
        );
    this.diskFull =
      free !== undefined && free < LEAST_DISK_MB ? `its disk is full (${free} MB free)` : undefined;
    this.settle();
    const images = await this.imagesNow();
    const health = await this.healthNow();
    const { notReady } = this;
    const named = this.features.includes('instance');
    let reply: Reply<HeartbeatAnswer & { message?: string }>;
    try {
      reply = await this.client.call('POST', '/api/v1/worker/heartbeat', {
        body: {
          free: this.free(),
          jobs: [...this.going.values()].map((g) => ({ id: g.job.run.id, token: g.job.token })),
          version: this.version,
          ...(this.engine ? { engine: this.engine } : {}),
          os: `${platform()} ${release()}`.slice(0, 100),
          ...(free !== undefined ? { diskFreeMb: free } : {}),
          ...(images ? { images } : {}),
          // AFS-473: an older server refuses a heartbeat with a field it does not know.
          health: {
            ...health,
            ...(notReady && this.features.includes('not-ready') ? { notReady } : {}),
            ...(named ? { instance: this.instance } : {}),
          },
          ...(this.restarted ? { restarted: true } : {}),
        },
        timeoutMs: 20_000,
      });
    } catch (e) {
      if (e instanceof Unreachable) {
        this.log.debug({ why: e.message }, 'A heartbeat did not reach the server');
        this.setContact(false, e);
        return;
      }
      throw e;
    }
    if (reply.status === 401) return this.refused('The server refused the worker token');
    const answer = reply.body;
    if (reply.status !== 200 || !answer) {
      // A server put back to an older version may not know what the last one took.
      this.features = [];
      this.log.warn({ status: reply.status }, 'The server did not take the heartbeat');
      return;
    }
    this.setContact(true);
    this.restarted = false;
    let changed = false;
    if (answer.token && answer.token !== this.state.token) {
      // Rotation: from now on the new one. The server lets the old one go once this is used.
      this.state = { ...this.state, token: answer.token };
      changed = true;
      this.log.info('The server gave the worker a new token');
    }
    const pins = (answer.fingerprints ?? [])
      .map((f) => normalFingerprint(f))
      .filter((f): f is string => !!f);
    // The fingerprints the server names now, besides the one this worker was started with: a
    // renewed certificate is taken while both are named.
    if (pins.length) {
      const next = [
        ...new Set([...(this.config.fingerprint ? [this.config.fingerprint] : []), ...pins]),
      ];
      const before = [...this.pins].sort().join();
      if (next.sort().join() !== before) {
        this.pins.clear();
        for (const p of next) this.pins.add(p);
        this.state = { ...this.state, pins };
        changed = true;
      }
    }
    // AFS-473: renamed on its page: its logs and its runs' words say the name of now.
    if (answer.name && answer.name !== this.state.name) {
      this.state = { ...this.state, name: answer.name };
      changed = true;
    }
    if (changed || this.unsaved) this.keepState(this.state);
    const told = this.features.includes('not-ready');
    this.features = answer.features ?? [];
    if (answer.settings?.heartbeatSec) this.heartbeatMs = answer.settings.heartbeatSec * 1000;
    const slots = Math.max(1, Math.min(32, answer.slots ?? this.slots));
    // AFS-499: its slots are set on its page: its log says them as the server does.
    if (slots !== this.slots || !this.slotsSaid)
      this.log.info({ slots }, 'The jobs this worker runs at once');
    this.slots = slots;
    this.slotsSaid = true;
    if (answer.drain !== this.drain)
      this.log.info(answer.drain ? 'Draining: no new job is taken' : 'Taking jobs again');
    this.drain = answer.drain;
    const update = answer.serverVersion !== this.version;
    if (update && !this.updateNeeded)
      this.log.warn(
        { server: answer.serverVersion, worker: this.version },
        'The server is of another version: this worker takes no job until it is updated',
      );
    this.updateNeeded = update;
    for (const j of answer.jobs ?? []) {
      if (!j.ok) this.executor?.abort(j.id, 'lost');
      else if (j.cancel) this.executor?.abort(j.id, 'cancel');
    }
    // The first answer says that it can be told: told now, not at the next heartbeat.
    if (
      (notReady && !told && this.features.includes('not-ready')) ||
      (!named && this.features.includes('instance'))
    )
      await this.beatOnce();
  }

  /** AFS-472: a full disk must not end the worker: it goes on with what it has in memory. */
  private keepState(state: WorkerState): void {
    try {
      writeState(this.config.dataDir, state);
      if (this.unsaved) this.log.info("The worker's token is on its disk now");
      this.unsaved = false;
    } catch (e) {
      if (!this.unsaved)
        this.log.error(
          { why: (e as NodeJS.ErrnoException).code ?? (e as Error).message },
          "The worker's token could not be written to its disk: it is tried again. If the worker stops before there is space, it must be registered again",
        );
      this.unsaved = true;
    }
  }

  private async touchHealth(): Promise<void> {
    const file = join(this.config.dataDir, 'health');
    const now = new Date();
    await utimes(file, now, now).catch(() => writeFile(file, '', { mode: 0o600 }).catch(() => {}));
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      t.unref?.();
    });
  }

  private async claimLoop(): Promise<void> {
    const pauseMs = this.options.pauseMs ?? 2_000;
    while (!this.stopping) {
      if (!this.contact || this.drain || this.updateNeeded || this.free() < 1) {
        await this.pause(pauseMs);
        continue;
      }
      if (!(await this.checkReady())) {
        await this.pause(pauseMs);
        continue;
      }
      const wait = this.options.claimWaitSec ?? 25;
      let reply: Reply<WorkerJob & { message?: string }>;
      try {
        reply = await this.client.call('POST', '/api/v1/worker/claim', {
          body: { free: this.free(), wait },
          timeoutMs: (wait + 30) * 1000,
        });
      } catch (e) {
        if (e instanceof Unreachable) this.setContact(false, e);
        else this.log.error({ err: e }, 'Claiming a job failed');
        await this.pause(pauseMs);
        continue;
      }
      if (this.stopping) return;
      if (reply.status === 401) return this.refused('The server refused the worker token');
      if (reply.status === 200 && reply.body?.run) {
        // AFS-473: the engine may have gone during the long poll. The job is not begun: its lease
        // ends within a minute, and it goes back to the queue.
        if (await this.checkReady(0)) this.launch(reply.body);
        else
          this.log.warn(
            { run: reply.body.run.id },
            'A job was given back: this worker cannot run it now',
          );
      } else if (reply.status !== 204) {
        this.log.warn({ status: reply.status, why: reply.body?.message }, 'A claim was refused');
        await this.pause(pauseMs);
      }
    }
  }

  // AFS-333: also with no job going, since a launch's inventory may be asked of this worker.
  private async commandLoop(): Promise<void> {
    const pauseMs = this.options.pauseMs ?? 2_000;
    while (!this.stopping) {
      if (!this.contact) {
        await this.pause(pauseMs);
        continue;
      }
      const wait = this.options.claimWaitSec ?? 25;
      let reply: Reply<{ commands: Command[] }>;
      try {
        reply = await this.client.call('GET', `/api/v1/worker/commands?wait=${wait}`, {
          timeoutMs: (wait + 30) * 1000,
        });
      } catch (e) {
        if (!(e instanceof Unreachable)) this.log.error({ err: e }, 'Reading commands failed');
        await this.pause(pauseMs);
        continue;
      }
      if (reply.status === 401) return this.refused('The server refused the worker token');
      for (const c of reply.body?.commands ?? []) {
        if (c.kind === 'stop') {
          const going = this.going.get(c.run);
          if (going && typeof c.body?.by === 'string') going.link.stopBy = c.body.by;
          this.executor?.abort(c.run, 'cancel');
        } else void this.carryOut(c).catch((e) => this.log.error({ err: e }, 'A command failed'));
      }
      if (reply.status !== 200) await this.pause(pauseMs);
    }
  }

  /**
   * AFS-333: Step, Continue, Pause, Retry, Stop, new pause points, a question to a paused debug
   * run, or a launch's inventory. A run's answer goes in its next event batch, masked; a
   * command about a run not going here is not answered (the server says the worker did not).
   */
  private async carryOut(c: Command): Promise<void> {
    const executor = this.executor as Executor;
    if (c.kind === 'probe') return this.probe(c);
    const going = this.going.get(c.run);
    if (!going) return;
    const body = c.body ?? {};
    if (c.kind === 'step' || c.kind === 'points') {
      const ask = {
        ...(body.command ? { command: body.command as StepCommand } : {}),
        ...(typeof body.pause === 'string' ? { pause: body.pause } : {}),
        ...(body.points ? { points: body.points as PointSpec[] } : {}),
        ...(body.failures ? { failures: body.failures as FailureFilters } : {}),
      };
      // By name: the run's output says who went on, and who stopped it.
      const by = typeof body.by === 'string' ? body.by : 'the server';
      const driven = await executor.drive(c.run, ask, by);
      going.outbox.answer(
        c.id,
        driven ?? { error: `The run is not at a step on ${this.name ?? 'this worker'} yet` },
      );
    } else if (c.kind === 'inspect') {
      const asked = await executor.inspectHere(c.run, body as unknown as InspectAsk);
      going.outbox.answer(
        c.id,
        asked ?? { answer: { error: `The run is not paused on ${this.name ?? 'this worker'}` } },
      );
    }
  }

  /** Where this worker's probes get the commit's files and the credentials: from the server. */
  private probeSource(): ProbeSource {
    const path = (q: InventoryQuestion, what: string) =>
      `/api/v1/worker/probes/${encodeURIComponent(q.via ?? '')}/${what}`;
    return {
      checkout: (q, id) =>
        this.snapshots.workdir(q.project, q.commit, id, async (file) => {
          const status = await this.client.download(path(q, 'snapshot'), 'probe', file);
          if (status !== 200)
            throw new Error(`The server did not give the repository's files (${status})`);
        }),
      secrets: async (q) => {
        const reply = await this.client.call<ProbeSecrets & { message?: string }>(
          'POST',
          path(q, 'secrets'),
          { body: {} },
        );
        if (reply.status !== 200 || !reply.body?.vars)
          throw new Error(
            reply.body?.message ?? `The server refused the credentials (${reply.status})`,
          );
        const got = reply.body;
        for (const v of [
          ...Object.values(got.vars.processEnv),
          ...(got.signIn ? [got.signIn.password] : []),
        ])
          if (v.length >= 4) this.probeHidden.add(v);
        return got;
      },
    };
  }

  /** A launch's inventory, read here and answered to the server (masked with what it sent). */
  private async probe(c: Command): Promise<void> {
    const asked = (c.body as { question?: InventoryQuestion } | undefined)?.question;
    if (!asked) return;
    const q: InventoryQuestion = { ...asked, via: c.id };
    const read = this.options.probe
      ? await this.options.probe(q, this.probeSource())
      : await (this.executor as Executor).inventory(q);
    // What the credentials gave a probe is masked out of the answer before it leaves.
    const hidden = [...this.probeHidden];
    const answer = hidden.length ? maskInventory(read, (t) => hide(t, hidden)) : read;
    const tell = (said: InventoryAnswer) =>
      this.client
        .call<{ message?: string }>(
          'POST',
          `/api/v1/worker/probes/${encodeURIComponent(c.id)}/answer`,
          { body: { answer: said } },
        )
        .catch((e) => {
          if (e instanceof Unreachable) return undefined;
          throw e;
        });
    let reply = await tell(answer);
    if (reply?.status === 413) {
      // AFS-472: said, not left to time out: the launch dialog names what is in the way.
      const why = `The inventory was read on ${this.name ?? 'the worker'}, but its answer is too large for the server or a proxy before it: ask for a higher limit on the size of a request in the proxy`;
      reply = await tell({
        factsError: why,
        ...(q.groups ? { groups: [], groupHosts: {}, groupsError: why } : {}),
        environment: answer.environment,
      });
    }
    if (reply && reply.status !== 200)
      this.log.warn(
        { status: reply.status, why: reply.body?.message },
        'An inventory answer was refused',
      );
  }

  /**
   * AFS-332: the spools a stopped worker left, sent in the background as any outbox is. A job
   * that never started has nothing to say (the server gives it back); a spool past the spool's
   * size is not sent, and said so.
   */
  private async resumeSpools(): Promise<void> {
    const names = await readdir(this.spoolDir).catch(() => [] as string[]);
    for (const id of names) {
      const dir = join(this.spoolDir, id);
      const size = await Outbox.size(dir);
      const say = this.log.child({ run: id });
      if (this.budget.used + size > this.budget.max) {
        say.warn(
          { mb: Math.ceil(size / 1048576) },
          'A run report left by the last start does not fit the spool (AFS_WORKER_SPOOL_MB): it is not sent, and the server keeps the run as lost',
        );
        await rm(dir, { recursive: true, force: true });
        continue;
      }
      const resumed = await Outbox.resume(
        {
          dir,
          budget: this.budget,
          send: (route, body, job) =>
            this.send({ run: { id }, token: job?.token ?? '' } as WorkerJob, route, body),
          // Kept masked when it was written.
          mask: (text) => text,
          log: say,
          gone: () => undefined,
          contact: (ok) => this.setContact(ok),
        },
        this.config.serverUrl.origin,
      );
      if (!resumed) {
        await rm(dir, { recursive: true, force: true });
        continue;
      }
      say.info(
        { ended: !resumed.added },
        resumed.added
          ? 'Sending what a run said before the worker restarted, with an end saying the restart cut it off'
          : 'Sending a run report left by the last start',
      );
      const { outbox } = resumed;
      this.sending.add(outbox);
      void outbox
        .close()
        .catch((e) => say.error({ err: e }, 'Sending a run report ended badly'))
        .finally(() => this.sending.delete(outbox));
    }
  }

  /** Sends one entry of a job's outbox: how the server took it. */
  private send(job: WorkerJob, route: Route, body: unknown): Promise<Sent> {
    return this.reports.send(job.run.id, job.token, route, body, () =>
      this.refused('The server refused the worker token'),
    );
  }

  private launch(job: WorkerJob): void {
    const executor = this.executor as Executor;
    const say = this.log.child({ run: job.run.id, number: job.run.number });
    const hidden: string[] = [];
    const outbox = new Outbox({
      dir: join(this.spoolDir, job.run.id),
      budget: this.budget,
      send: (route, body) => this.send(job, route, body),
      mask: (text) => hide(text, hidden),
      log: say,
      gone: () => executor.abort(job.run.id, 'lost'),
      contact: (ok) => this.setContact(ok),
      job: {
        run: job.run.id,
        token: job.token,
        server: this.config.serverUrl.origin,
        ...(partBefore(job) ? { later: true as const } : {}),
      },
    });
    const link = new RemoteLink({
      client: this.client,
      job,
      snapshots: this.snapshots,
      outbox,
      log: say,
      hidden,
      outOfContact: () => !this.contact,
      ...(this.options.startTryMs ? { startTryMs: this.options.startTryMs } : {}),
      ...(this.name ? { workerName: this.name } : {}),
    });
    this.going.set(job.run.id, { job, link, outbox });
    this.sending.add(outbox);
    say.info({ flow: job.run.flow.name }, 'Took a job');
    const run: Job = {
      run: job.run,
      token: job.token,
      leaseUntil: job.leaseUntil,
      inputs: job.inputs,
      ...(job.limitHosts ? { limitHosts: job.limitHosts } : {}),
      ...(job.wanted ? { wanted: job.wanted } : {}),
      ...(job.alsoRead ? { alsoRead: job.alsoRead } : {}),
      ...(job.atMost ? { atMost: job.atMost } : {}),
      ...(job.scope ? { scope: job.scope } : {}),
      ...(job.inventoryText !== undefined ? { inventoryText: job.inventoryText } : {}),
      ...(job.inventoryProblem ? { inventoryProblem: job.inventoryProblem } : {}),
    };
    void executor
      .runJob(run, link)
      .catch((e) => say.error({ err: e }, 'A job ended badly'))
      .finally(() => {
        // The slot is free; what the job said is still being sent, also out of contact.
        this.going.delete(job.run.id);
        void outbox
          .close()
          .catch((e) => say.error({ err: e }, 'Sending a run report ended badly'))
          .finally(() => {
            this.sending.delete(outbox);
            hidden.length = 0;
          });
      });
  }

  /** Stops taking jobs, stops those going (as the server does at shutdown), sends what it can. */
  async stop(graceMs = 5_000): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    for (const t of this.timers) clearInterval(t);
    await this.executor?.stop().catch(() => undefined);
    // What is left to send gets a moment; past it, it is lost with the process (its tokens are).
    await Promise.race([Promise.all([...this.sending].map((o) => o.sent())), this.pause(graceMs)]);
    this.client.close();
    this.ended(this.refusedWhy ? EXIT_REFUSED : 0);
  }
}
