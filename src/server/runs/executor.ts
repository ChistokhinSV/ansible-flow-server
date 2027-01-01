// The server's own worker: takes runs from the queue and runs them with Ansible in an execution
// environment container, through the designer's own run pipeline (runFlow), so a run here does
// what the same run does from VS Code.
//
// For each run: check out the commit, generate the flow's code fresh, hand over the
// credentials, start the run, keep the lease alive (and stop when someone cancels, the lease is
// lost or the run takes too long), say how it ended, clean up.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, chown, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { engineFor } from '@ansible-flow/core/engine/engines';
import { parseFlow } from '@ansible-flow/core/flow/document';
import { durationSeconds } from '@ansible-flow/core/flow/duration';
import { flowInputSecret } from '@ansible-flow/core/flow/secretInput';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { validateFlow } from '@ansible-flow/core/flow/validate';
import type { RoleInfo, RunView } from '@ansible-flow/core/protocol';
import { stripAnsi } from '@ansible-flow/core/run/ansi';
import type { Environment } from '@ansible-flow/core/run/environment';
import { createSummarizer } from '@ansible-flow/core/run/events';
import type { InspectAnswer, StepCommand } from '@ansible-flow/core/run/step';
import {
  parseScenarios,
  type ScenarioResult,
  scenariosFileName,
} from '@ansible-flow/core/scenario/scenarios';
import { type Execution, startProcess } from '@ansible-flow/node/run/exec';
import { stamp } from '@ansible-flow/node/run/ids';
import { runsDir } from '@ansible-flow/node/run/pastRuns';
import {
  type RunFlowHooks,
  type RunFlowRequest,
  runFlow,
  type StepDriver,
} from '@ansible-flow/node/run/runFlow';
import {
  type GateDecision,
  nextSegment,
  segmentInputs,
  segmentOutcome,
  segmentsSummary,
} from '@ansible-flow/node/run/segments';
import { runScenarios, type ScenarioRunOptions } from '@ansible-flow/node/scenario/runner';
import type { Kysely } from 'kysely';
import { approvedPath, rejectedPath } from '../approvals/gates';

/** AFS-412: the rejected way as a gate keeps it. */
const rejectedWay = (doc: Parameters<typeof rejectedPath>[0], gate: string) => {
  const way = rejectedPath(doc, gate);
  return { rejectedAfter: way.steps, ...(way.ends ? { rejectedEnds: true } : {}) };
};

import { CONTAINER } from '@ansible-flow/core/run/command';
import { databaseAway } from '../db/outage';
import type { Schema } from '../db/schema';
import { schemaIssues } from '../flows';
import { ANSWER_MAX_BYTES, type SourceRead } from '../inventories/reader';
import { readSettings } from '../inventories/source';
import { INVENTORY_FILE, inventoryGone, PROBE_INVENTORY } from '../inventories/store';
import { unusedIn } from '../inventory/unusedCredential';
import { cannotWait, hasApproval } from '../launch/approvalPlaces';
import { forEngine, keepNumbers, shownNumbers } from '../launch/numbers';
import { typedHostsText } from '../launch/typedHosts';
import {
  failUnserved,
  generatedPlayNames,
  NOTHING_RAN,
  playbookSteps,
  servedDevices,
} from '../launch/wrapped';
import type { Logger } from '../log';
import type { MetricsSink } from '../ops/metrics';
import type { Git } from '../projects/git';
import type { ProjectSync } from '../projects/sync';
import type { MasterKey } from '../secrets/masterKey';
import type { Caller } from '../secrets/providers/clients';
import { cameToTheEnd, neverAnswered, uncheckedDevices } from './ansibleFacts';
import { resumedCarry, vetCarried } from './carry';
import { type CatalogState, ModuleCatalogs } from './catalogs';
import { type ApartFromClient, apartFromClient } from './clientEnv';
import { containerOutput, type Following, followContainer } from './container';
import { CONTROLLER_NAMES } from './controller';
import { AGENT_FAILURES } from './credentials';
import { imageGone, NO_EVENTS, neverRan } from './cut';
import { keepInspected } from './debugStore';
import { FolderHold } from './folderHold';
import { hide } from './hide';
import { type Mask, maskAnswer, maskEvents, maskView, secretTexts } from './hideRun';
import { hostPaths, rewriteMounts, sameAs, type ToHost } from './hostPaths';
import type { RunHub } from './hub';
import {
  AT_MOST_FILE,
  addInventoryCheck,
  emptyWords,
  missingSaid,
  missingWords,
  onlyReadWords,
  SCOPE_FILE,
  WANTED_FILE,
  type Wanted,
  wantedNames,
} from './inventoryCheck';
import { type JobLink, type JobSecrets, LocalLink } from './jobLink';
import { addsController, cutsDown, keeperLimit, runLimit, withLimit } from './limit';
import { GUARD_REFUSED, guardHosts, needsKeeper, withGuard, writeGuard } from './limitGuard';
import { failStranded, strandedHosts } from './outcomes';
import { withPlaybookChanges } from './playbookChanges';
import { addPlayHosts, neverReached } from './playHosts';
import {
  type InventoryAnswer,
  InventoryProbes,
  type InventoryQuestion,
  type ProbeSource,
  serverProbeSource,
} from './probes';
import { type Job, type Outcome, pausedGone, type RunQueue, type StepRecord } from './queue';
import { pullForPart, pullMissing } from './registry';
import { needsConfig, type RepoConfigOptions, repositoryConfig } from './repoConfig';
import { wholeNames } from './startPattern';
import {
  type DriveAsk,
  failuresOf,
  type InspectAsk,
  pauseRefusal,
  refusalFor,
  type Stepper,
} from './stepping';
import { recordedSummaries } from './summaries';
import { minutesOf } from './targets';
import {
  beforeAnyTask,
  failedWhy,
  LOST_WIRE,
  NO_HOSTS,
  noHostWhy,
  notBegun,
  PLAY_LINE,
  pathOf,
  plainStepLine,
  saysMissing,
  skippedTarget,
  titleOf,
  UNRECORDED,
} from './words';
import { rootFromGenerated, type Workdir, Workdirs, writeGenerated } from './workdir';

/** How often the worker says it still has a run. */
export const HEARTBEAT_MS = 15_000;
/** What runFlow says when Ansible wrote no event. */
/**
 * An output line that says why a container or Ansible could not start ("[ERROR]: Specified
 * inventory, host pattern and/or --limit leaves us with no hosts to target." is Ansible's own).
 */
const ERROR_LINE =
  /^(\[?error\]?|\[?fatal\]?|docker:|podman:|Error response)|\b(no such host|not found|denied|unauthorized|manifest unknown)\b/i;
/** AFS-427: the hosts typed at launch, an inventory source of the run's folder. */
const TYPED_HOSTS_FILE = 'typed-hosts.yml';

/** A finished view in which no host did anything. */
const noHostRan = (view: RunView) => view.summary !== undefined && view.summary.hosts.length === 0;
/** AFS-208: hosts of the run failed (by the outcome play, or lost without a route). */
const hostsFailed = (view: RunView) =>
  !!view.summary &&
  (Object.keys(view.summary.outcome).length > 0 || view.summary.failures.length > 0);

/** How often it looks for queued runs. */
const POLL_MS = 2_000;
/** AFS-426: a dynamic inventory's read stops after this long. */
const INVENTORY_READ_MS = 5 * 60_000;
/** AFS-464: how often an engine that did not answer at the start is asked again. */
const AGAIN_MS = 5_000;
/** AFS-464: how long a stopping server waits for an engine that does not answer. */
const LEAVE_MS = 10_000;
/** AFS-480: how often an engine that runs use is asked whether it still answers. */
const WATCH_MS = 10_000;
/** AFS-480: an answer this fresh is taken for the next run too. */
const FRESH_MS = 2_000;
/** A run's output is kept up to this size. */
const MAX_OUTPUT = 20 * 1024 * 1024;
/** AFS-196: how long the end of a run waits for the targets the inventory does not have. */
const MISSING_WAIT_MS = 5_000;
/** The image when neither the launch nor the settings name one: what the designer proposes. */
export const DEFAULT_IMAGE = 'ghcr.io/ansible/community-ansible-dev-tools:latest';

export type Engine = 'docker' | 'podman';

/**
 * The designer's name of a run (and of a segment of it): its folder and its container's name. Its
 * start time first, so run folders sort by time; then the run's number and, AFS-120, the start of
 * its id: two projects' runs with the same number starting in the same second had the same
 * container name, and the second one failed ("The container name is already in use").
 */
export function runName(r: { id: string; number: number }, segment?: string, now = new Date()) {
  return `${stamp(now)}-${r.number}-${r.id.slice(0, 8)}${segment ? `-${segment}` : ''}`;
}

/** AFS-118: the version of the collection in `dir` (its galaxy.yml); none without one. */
export function collectionVersion(dir: string): string | undefined {
  try {
    return /^version:\s*['"]?([^'"\s]+)/m.exec(readFileSync(join(dir, 'galaxy.yml'), 'utf8'))?.[1];
  } catch {
    return undefined;
  }
}

/** AFS-116: the collection's folder, under a collections path, and where runs find it. */
const COLLECTION_PATH = ['ansible_collections', 'chistokhinsv', 'ansible_flow'];
const COLLECTION_DEST =
  '/usr/share/ansible/collections/ansible_collections/chistokhinsv/ansible_flow';

export interface ExecutorOptions {
  dataDir: string;
  /** AFS-521: the hold on the data folder the server took as it started, and lets go itself. */
  hold?: FolderHold;
  /** AFS-223: replaces the secret providers' HTTP call (tests: a provider answered by the test). */
  secretCaller?: Caller;
  /** The container engine; `auto` finds docker, else podman; `off` runs nothing. */
  engine: Engine | 'auto' | 'off';
  /** The image a run uses unless it names its own (AFS_EE_IMAGE). */
  image: string;
  /**
   * AFS-163: the server's default image now (an environment an administrator picked, else
   * `image`), asked for each run without its own image.
   */
  defaultImage?: () => Promise<string>;
  /** AFS-35: the data folder as the engine's machine sees it (AFS_ENGINE_DATA_DIR). */
  engineDataDir?: string;
  /** This worker's name in the queue (a server's instance id). */
  worker: string;
  /**
   * AFS-473: what this worker's containers may be labelled with besides (an older version used
   * its name, which a worker of another server on the same machine may have too): of those only
   * the ones that mount this worker's own data folder are its.
   */
  formerWorkers?: () => string[];
  /** Runs at once on this worker. */
  slots: number;
  /** A run that takes longer is stopped. */
  timeoutMs: number;
  /**
   * AFS-182: record the value each step's inputs had per host (default); false: the run records
   * none (AFS_RUN_RECORD_INPUTS).
   */
  recordInputs?: boolean;
  /** Tests: what runs the flow instead of the designer's pipeline. */
  runner?: (request: RunFlowRequest, hooks: RunFlowHooks) => Promise<RunView>;
  /** AFS-45, tests: what runs a scenario check instead of the designer's scenario runner. */
  scenarioRunner?: (o: ScenarioRunOptions) => Promise<ScenarioResult[]>;
  /** Tests: how the repository's Ansible config is read (AFS-80); with a runner, by default not. */
  repoConfig?: (
    o: RepoConfigOptions,
  ) => Promise<Awaited<ReturnType<typeof repositoryConfig>> | undefined>;
  /**
   * AFS-196: the run's targets its inventory does not have (read beside the run by the inventory
   * probe; Ansible does not always warn of them). Tests give their own; with a runner and none,
   * nothing is read.
   */
  missingTargets?: (q: Omit<InventoryQuestion, 'image'> & { image: string }) => Promise<string[]>;
  /** Tests: what signs in to a registry and pulls. */
  pull?: typeof pullForPart;
  /** AFS-333: where a remote worker's inventory probes get the commit and credentials. */
  probeSource?: ProbeSource;
  /** AFS-464, tests: what runs and follows a run's container, and what asks the engine. */
  follow?: typeof followContainer;
  ask?: (args: string[]) => Promise<string>;
  find?: () => Promise<Engine | undefined>;
  containerId?: () => Promise<string | undefined>;
  againMs?: number;
  leaveMs?: number;
  watchMs?: number;
  /** Tests: how often the lease is kept alive. */
  heartbeatMs?: number;
  /** Tests: how long until a database that is away is tried again. */
  dbAgainMs?: number;
  /** Tests: how long the start of a part waits for it (PREPARE_WAIT_MS). */
  prepareWaitMs?: number;
  pollMs?: number;
  /**
   * AFS-116: where runs reach this server, asked for each run (the certificate may change); none:
   * runs get no address and no token.
   */
  server?: () => { url: string; verifyTls: boolean } | undefined;
  /**
   * AFS-116: the Ansible collection chistokhinsv.ansible_flow this server carries (dist/collection);
   * it is mounted into every run. Default: beside the server's bundle; missing: not mounted.
   */
  collectionDir?: string;
}

/** Where a run's output is kept on this server (the executor's and the workers' runs alike). */
export function outputFileOf(dataDir: string, runId: string): string {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(runId)) throw new Error('Not a run id');
  return join(dataDir, 'output', `${runId}.log`);
}

/**
 * What the executor works with. The server gives everything; a remote worker (AFS-331, `afs
 * worker`) has no database, repositories or queue of its own: it gives only `log`, and runs each
 * job through a link to the server (`runJob`).
 */
export interface ExecutorDeps {
  db?: Kysely<Schema>;
  git?: Git;
  sync?: ProjectSync;
  queue?: RunQueue;
  key?: MasterKey;
  log: Logger;
  /** Where what a going run says is heard by those who watch it. */
  hub?: RunHub;
  /** AFS-29: told when a run starts to wait at an approval. */
  approvalWaiting?: (run: string, gate: string) => void;
  /** AFS-37: told how long each run took. */
  metrics?: MetricsSink;
  /** AFS-45: one scenario's result of a scenario check's job, as it ended (the server keeps it). */
  scenarioResult?: (run: string, result: ScenarioResult) => Promise<void>;
}

/** Why a run was stopped from outside. */
export type Stop = 'cancel' | 'lost' | 'timeout' | 'shutdown';

const run = (command: string, args: string[], timeoutMs = 15_000) =>
  new Promise<string>((resolve, reject) =>
    execFile(command, args, { timeout: timeoutMs, windowsHide: true }, (error, stdout) =>
      error ? reject(error) : resolve(stdout.trim()),
    ),
  );

/**
 * AFS-36: the user namespace of a run with rootless podman: the server's own user becomes the
 * image's user (keep-id), so what the run writes into the run folder is the server's to read.
 * Nothing for docker, for a server that is root, or an image that runs as root (then the image's
 * root already is the server's user).
 */
export function usernsOptions(
  engine: Engine,
  serverUid: number,
  imageUser: { uid: number; gid: number } | undefined,
): string[] {
  if (engine !== 'podman' || serverUid === 0 || !imageUser || imageUser.uid === 0) return [];
  return ['--userns', `keep-id:uid=${imageUser.uid},gid=${imageUser.gid}`];
}

/** The container engine that answers, when there is one. */
export async function findEngine(wanted: ExecutorOptions['engine']): Promise<Engine | undefined> {
  if (wanted === 'off') return undefined;
  for (const engine of wanted === 'auto' ? (['docker', 'podman'] as const) : [wanted]) {
    const answered = await run(engine, ['version', '--format', '{{.Server.Version}}']).then(
      (v) => v.length > 0,
      () => false,
    );
    if (answered) return engine;
  }
  return undefined;
}

/** AFS-477: another server runs on the data folder: what is there, and its containers, are its. */
class FolderTaken extends Error {}

/** What the engine says of a container that a start found with this server's label. */
interface Left {
  id: string;
  labels: Record<string, string> | null;
  mounts: { Source?: string }[] | null;
  /** AFS-473: found by the name an older version labelled with: only a mount shows whose it is. */
  former?: boolean;
}
const LEFT_FORMAT =
  '{"id":{{json .Id}},"labels":{{json .Config.Labels}},"mounts":{{json .Mounts}}}';
const slashed = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '');

/** The files the run's container needs from the designer (the probe and the event callback). */
const assetsProbe = () =>
  fileURLToPath(new URL('./probe', import.meta.resolve('@ansible-flow/assets/package.json')));

/**
 * AFS-395: what the approval tells the approvers, from the stats of the segment that ended at it,
 * masked as the run's output is. AFS-421: its message as the run rendered it takes the place of
 * the message as written; a designer that renders none leaves the written one.
 */
export function gateSummary(
  carried: Record<string, unknown>,
  gate: string,
  secrets: readonly string[],
  approval?: Record<string, unknown>,
): { summary?: string; approval?: Record<string, unknown> } {
  const said = recordedSummaries(carried)[gate];
  const asked = recordedSummaries(carried, 'afd_messages')[gate];
  const merged = asked ? { ...approval, message: hide(asked, secrets) } : approval;
  return {
    ...(said ? { summary: hide(said, secrets) } : {}),
    ...(merged ? { approval: merged } : {}),
  };
}

/**
 * Whether a run hides an input's value: the flow says so (`secret`), or its launch did; a name
 * nobody says anything of goes by its looks.
 */
function hiddenInput(name: string, doc: FlowDocument, shown: Record<string, unknown>): boolean {
  if (shown[name] === '***') return true;
  const said = doc.flow.inputs?.[name]?.secret;
  if (typeof said === 'boolean') return said;
  return flowInputSecret(doc, name) || /pass|secret|token|key/i.test(name);
}

/** AFS-205: a step-by-step command as the run's output says who gave it. */
const STEP_WORD: Record<Exclude<StepCommand, 'stop'>, string> = {
  step: 'Step',
  continue: 'Continue',
  pause: 'Pause',
  retry: 'Retry',
};

/** AFS-335: a folder and everything in it given to `owner` (a scenario check's folders, small). */
async function chownTree(dir: string, owner: { uid: number; gid: number }): Promise<void> {
  await chown(dir, owner.uid, owner.gid);
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (e.isDirectory()) await chownTree(path, owner);
    else if (e.isFile()) await chown(path, owner.uid, owner.gid);
  }
}

export class Executor implements Stepper {
  private readonly active = new Map<string, { abort(why: Stop): void; done: Promise<void> }>();
  /**
   * AFS-177: the drivers of the step-by-step runs going here (the designer's StepDriver), and who
   * sent Stop last (the run then says who stopped it).
   */
  private readonly drivers = new Map<
    string,
    {
      driver: StepDriver;
      stopBy?: string;
      /** AFS-205: a line in the run's output (who said Step, Continue, Pause, Stop). */
      say?: (text: string) => void;
      /** Takes the run's secrets out of what a pause shows. */
      mask?: Mask;
    }
  >();
  private timer: NodeJS.Timeout | undefined;
  private filling = false;
  /** AFS-464: the containers of the runs going here, to leave them to an engine that is away. */
  private readonly followed = new Set<Following>();
  /** The engine once it answered; `engine` only when all it must say before a run is known. */
  private found: Engine | undefined;
  private again: NodeJS.Timeout | undefined;
  private saidWhy: string | undefined;
  private isReady = false;
  /** AFS-477: another server runs on this data folder. */
  private folderTaken = false;
  private readonly hold: FolderHold;
  private saidUnheld = false;
  /** AFS-477: the data folder as the engine's machine has it: with the id, whose a container is. */
  private dataAt: string | undefined;
  /** AFS-480: the engine stopped answering since; and when it last did, and the asking of it. */
  private engineAway = false;
  private answeredAt = 0;
  private asking: Promise<boolean> | undefined;
  private watching: NodeJS.Timeout | undefined;
  private settled: () => void = () => undefined;
  /** AFS-464: runs are taken: nothing a stopped server left runs any more (or this one stops). */
  readonly ready = new Promise<void>((resolve) => {
    this.settled = resolve;
  });
  private stopping = false;
  private engine: Engine | undefined;
  /** AFS-76: module catalogs read from images, for editing in the pages. */
  private readonly catalogs: ModuleCatalogs;
  /** The server's checkouts and inventory probes; a remote worker has neither (AFS-331). */
  private readonly workdirs: Workdirs | undefined;
  private readonly probeDir: string;
  private readonly outputDir: string;
  private readonly probes: InventoryProbes | undefined;
  /** AFS-35: a path of the data folder as the engine's machine has it (found at start). */
  private toHost: ToHost = sameAs;
  /** AFS-116: the Ansible collection in the data folder (where run containers can mount it). */
  private collection?: Promise<string | undefined>;
  /** AFS-163: the server's default image as last asked (for what cannot wait to ask). */
  private serverImage: string;
  /** The user each image runs as, found once. */
  private readonly owners = new Map<string, Promise<{ uid: number; gid: number } | undefined>>();

  constructor(
    private readonly deps: ExecutorDeps,
    private readonly options: ExecutorOptions,
  ) {
    this.workdirs =
      deps.git && deps.sync
        ? new Workdirs(join(options.dataDir, 'work'), deps.git, deps.sync)
        : undefined;
    this.serverImage = options.image;
    this.hold = options.hold ?? new FolderHold(options.dataDir);
    // AFS-131: a stop asked on this server stops the run at once, not at the next heartbeat.
    // AFS-177: a paused step-by-step run is stopped where it waits (its stats written), not killed.
    if (deps.queue)
      deps.queue.onStopAsked = (id) => {
        if (!this.stopPaused(id)) this.active.get(id)?.abort('cancel');
      };
    this.probeDir = join(options.dataDir, 'probe');
    this.outputDir = join(options.dataDir, 'output');
    const version = collectionVersion(this.collectionSource());
    this.catalogs = new ModuleCatalogs({
      engine: () => (this.options.runner ? undefined : this.engine),
      toHost: () => this.toHost,
      probeDir: this.probeDir,
      dir: join(options.dataDir, 'catalogs'),
      labels: () => this.labels,
      log: deps.log,
      ...(version
        ? { collection: { version, dir: () => this.collectionMount(), dest: COLLECTION_DEST } }
        : {}),
    });
    // AFS-333: a remote worker reads inventories too, with what the server gives it.
    const source =
      options.probeSource ??
      (this.workdirs && deps.db && deps.key
        ? serverProbeSource(deps.db, deps.key, this.workdirs, deps.log)
        : undefined);
    this.probes = source
      ? new InventoryProbes({
          engine: () => (this.options.runner ? undefined : this.engine),
          toHost: () => this.toHost,
          probeDir: this.probeDir,
          source,
          labels: () => this.labels,
          secretsDir: join(options.dataDir, 'secrets-tmp'),
          log: deps.log,
        })
      : undefined;
  }

  /**
   * AFS-116: the collection this server carries, copied once per start into the data folder: the
   * engine mounts paths of the data folder (a sibling container sees the host's), not the
   * server's own files. Missing (a development build): runs get none.
   */
  private collectionSource(): string {
    return (
      this.options.collectionDir ??
      join(dirname(fileURLToPath(import.meta.url)), 'collection', ...COLLECTION_PATH)
    );
  }

  private collectionMount(): Promise<string | undefined> {
    this.collection ??= (async () => {
      const from = this.collectionSource();
      if (!existsSync(join(from, 'galaxy.yml'))) return undefined;
      const to = join(this.options.dataDir, 'collection', ...COLLECTION_PATH);
      await rm(to, { recursive: true, force: true });
      await cp(from, to, { recursive: true });
      return to;
    })().catch((e) => {
      this.deps.log.warn({ err: e }, 'The Ansible collection could not be readied for runs');
      return undefined;
    });
    return this.collection;
  }

  /** AFS-163: the server's default image now; AFS_EE_IMAGE when it cannot be read. */
  async defaultImage(): Promise<string> {
    if (!this.options.defaultImage) return this.options.image;
    try {
      this.serverImage = await this.options.defaultImage();
    } catch (e) {
      this.deps.log.warn({ err: e }, "The server's default image could not be read");
    }
    return this.serverImage;
  }

  /** AFS-76: the module catalog of an image (the server's default without one). */
  catalog(image?: string): CatalogState {
    return this.catalogs.get(image ?? this.serverImage);
  }

  /** AFS-396: the docs an image's catalog was built from. */
  catalogDocs(image: string): { name: string; version: string; path: string }[] | undefined {
    return this.catalogs.docs(image);
  }

  /** AFS-393: the roles of an image's collections (the server's default image without one). */
  collectionRoles(image?: string): Promise<RoleInfo[]> {
    return this.catalogs.collectionRoles(image ?? this.serverImage);
  }

  /** AFS-76: Rebuild in the designer: a catalog that failed is tried again. */
  retryCatalog(image?: string): void {
    this.catalogs.retry(image ?? this.serverImage);
  }

  /**
   * AFS-67: what a launch would touch, as the inventory has it: read by the designer's probe in
   * the launch's image (else this server's), over the repository at the launch's commit.
   */
  async inventory(
    q: Omit<InventoryQuestion, 'image'> & { image?: string },
  ): Promise<InventoryAnswer> {
    if (!this.probes) throw new Error('This worker reads no inventory here');
    return this.probes.ask({ ...q, image: q.image ?? (await this.defaultImage()) });
  }

  /**
   * The user an image runs as, when the server may give files to it (it runs as root): what the
   * run's key file must belong to. Undefined otherwise.
   */
  private ownerOf(image: string): Promise<{ uid: number; gid: number } | undefined> {
    if (this.options.runner || process.getuid?.() !== 0 || !this.engine)
      return Promise.resolve(undefined);
    return this.imageUser(image);
  }

  /**
   * AFS-36: with rootless podman (the native install), the image's own user is mapped to the
   * server's: it writes the run's events into the run folder, which is the server's.
   */
  private async usernsOf(image: string): Promise<string[]> {
    if (this.options.runner || !this.engine) return [];
    const serverUid = process.getuid?.() ?? 0;
    if (this.engine !== 'podman' || serverUid === 0) return [];
    return usernsOptions(this.engine, serverUid, await this.imageUser(image));
  }

  /** The user an image runs as, found once. */
  private imageUser(image: string): Promise<{ uid: number; gid: number } | undefined> {
    let found = this.owners.get(image);
    if (!found) {
      const engine = this.engine as Engine;
      found = Promise.all([
        run(engine, ['run', '--rm', '--entrypoint', 'id', image, '-u'], 120_000),
        run(engine, ['run', '--rm', '--entrypoint', 'id', image, '-g'], 120_000),
      ]).then(
        ([u, g]) =>
          /^\d+$/.test(u) && /^\d+$/.test(g) ? { uid: Number(u), gid: Number(g) } : undefined,
        () => undefined,
      );
      this.owners.set(image, found);
      // An image that could not be asked (not pulled yet, the engine not ready) is asked again
      // next time: kept, the miss would last as long as the server (found on Rocky 10).
      const asked = found;
      void asked.then((user) => {
        if (!user && this.owners.get(image) === asked) this.owners.delete(image);
      });
    }
    return found;
  }

  /** AFS-37: the engine runs use now; undefined while none answers (/readyz). */
  get engineName(): string | undefined {
    if (this.options.runner && !this.options.find) return 'test';
    return this.engineAway ? undefined : this.engine;
  }

  /**
   * AFS-426: a dynamic workspace inventory read in its image: `ansible-inventory --list --export`
   * over its configuration (or script), mounted read-only, the plugin's variables given by name
   * from the engine's own environment. Its standard output; its error output when it fails.
   */
  async readInventorySource(read: SourceRead): Promise<string> {
    const engine = this.options.runner ? undefined : this.engine;
    if (!engine) throw new Error('No container engine answers on this server');
    const id = randomUUID();
    const dir = join(this.options.dataDir, 'secrets-tmp', `inventory-${id}`);
    const name = `afs-inventory-${id}`;
    let apart: ApartFromClient | undefined;
    await mkdir(dir, { recursive: true, mode: 0o755 });
    try {
      // The image's own user reads it, whoever the server runs as.
      await chmod(dir, 0o755);
      await writeFile(join(dir, read.file), read.text, { mode: read.script ? 0o755 : 0o644 });
      const args = rewriteMounts(
        [
          'run',
          '--rm',
          '--name',
          name,
          ...this.labelOptions,
          '-v',
          `${dir}:/afs-inventory:ro`,
          ...Object.keys(read.env).flatMap((name) => ['-e', name]),
          ...Object.entries(readSettings(read.script)).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
          '--entrypoint',
          'ansible-inventory',
          read.image,
          '-i',
          `/afs-inventory/${read.file}`,
          '--list',
          '--export',
        ],
        this.toHost,
      );
      apart = await apartFromClient(args, read.env, read.env, this.secretsTmp);
      return await containerOutput(engine, apart.args, {
        env: apart.env,
        timeoutMs: INVENTORY_READ_MS,
        maxBytes: ANSWER_MAX_BYTES,
        remove: () => run(engine, ['rm', '-f', '-v', name], 60_000),
      });
    } finally {
      await apart?.done();
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** The folder of what holds secrets for a moment; emptied as the server starts. */
  private get secretsTmp(): string {
    return join(this.options.dataDir, 'secrets-tmp');
  }

  /** Where a run's output is kept. */
  outputFile(runId: string): string {
    return outputFileOf(this.options.dataDir, runId);
  }

  /** The label every container of this worker has, to find what a stopped server left. */
  private get label(): string {
    return `afs.worker=${this.options.worker}`;
  }

  /**
   * AFS-477: and the data folder it works in: the worker's name is in the database, so a copy of it
   * has the same one.
   */
  private get labels(): string[] {
    return [this.label, ...(this.dataAt ? [`afs.data=${this.dataAt}`] : [])];
  }

  private get labelOptions(): string[] {
    return this.labels.flatMap((l) => ['--label', l]);
  }

  /**
   * Finds the engine and the data folder as its machine has it, removes what a stopped server left
   * (containers, folders), puts the designer's files where containers can mount them, and starts
   * taking runs. AFS-464: an engine that does not answer all of it is asked again until it does,
   * and no run is taken before: one started on a guess would not find its files, or would run
   * beside a container that still changes the same devices. Resolves after the first try with the
   * engine found by then; `ready` says when runs are taken.
   */
  async start(): Promise<Engine | undefined> {
    await mkdir(this.outputDir, { recursive: true });
    await this.connect();
    return this.found;
  }

  /** Why no run is taken now, for people whose run waits; undefined when runs are taken. */
  get notTaking(): string | undefined {
    if (this.engineAway) return 'waits for its container engine, which does not answer';
    if (this.isReady) return undefined;
    if (this.folderTaken) return 'takes no runs: another server runs on its data folder';
    if (this.options.engine === 'off') return 'runs nothing (AFS_CONTAINER_ENGINE=off)';
    return this.found
      ? 'waits for its container engine, which does not answer everything it is asked'
      : 'waits for its container engine, which does not answer';
  }

  private async connect(): Promise<void> {
    let why: string;
    try {
      this.found ??= await (
        this.options.find ??
        (async () => (this.options.runner ? 'docker' : await findEngine(this.options.engine)))
      )();
      if (this.found) {
        await this.prepare(this.found);
        return;
      }
      why = 'No container engine answers: runs wait in the queue';
    } catch (e) {
      this.folderTaken = e instanceof FolderTaken;
      why =
        e instanceof FolderTaken
          ? e.message
          : `The container engine did not answer all it was asked, so no run is taken: ${e instanceof Error ? e.message : String(e)}`;
    }
    // Said once, not at every try.
    if (why !== this.saidWhy) this.deps.log.warn({ engine: this.options.engine }, why);
    this.saidWhy = why;
    // A remote worker without an engine ends, and is started again (worker/agent.ts).
    if (this.stopping || this.options.engine === 'off' || (!this.found && !this.deps.queue)) return;
    this.again = setTimeout(() => void this.connect(), this.options.againMs ?? AGAIN_MS);
  }

  /** What must hold before a run is taken; rejects when the engine did not say it. */
  private async prepare(engine: Engine): Promise<void> {
    const ask = this.options.ask ?? ((args: string[]) => run(engine, args));
    const real = !!this.options.ask || !this.options.runner;
    // Containers mount files from the data folder only. AFS-35: when the server itself runs in a
    // container, the engine knows that folder by another path: found once, used for every mount.
    if (real) {
      const held = await this.hold.take();
      if (held.state === 'taken')
        throw new FolderTaken(
          `Another server runs on the data folder ${this.options.dataDir}: this one takes no run until that one has stopped. Give each server a data folder of its own`,
        );
      if (held.state === 'unknown' && !this.saidUnheld) {
        this.saidUnheld = true;
        this.deps.log.info(
          { folder: this.options.dataDir, why: held.why },
          'Whether another server runs on the data folder cannot be told here: never start two on one',
        );
      }
      this.folderTaken = false;
      if (this.stopping) return await this.letGo();
      const found = await hostPaths({
        dataDir: this.options.dataDir,
        ...(this.options.engineDataDir ? { engineDataDir: this.options.engineDataDir } : {}),
        ...(this.options.containerId ? { containerId: this.options.containerId } : {}),
        inspect: (id) => ask(['inspect', '--format', '{{json .Mounts}}', id]),
      });
      this.toHost = found.toHost;
      this.dataAt = slashed(found.toHost(this.options.dataDir));
      const paths = { data: this.options.dataDir, engine: found.toHost(this.options.dataDir) };
      if (found.why)
        this.deps.log.warn(
          { ...paths, why: found.why },
          'The engine is taken to have the data folder at the same path: if runs do not find their files, set AFS_ENGINE_DATA_DIR',
        );
      else if (found.how !== 'none')
        this.deps.log.info(
          { how: found.how, ...paths },
          "The data folder as the engine's machine has it",
        );
      await this.sweep(ask, found.how !== 'none');
    }
    // After the containers: one that still ran would have lost its files half-way.
    const folders = (await this.workdirs?.sweep()) ?? 0;
    if (folders) this.deps.log.info({ folders }, 'Removed run folders a stopped server left');
    // The keys of runs that were cut off. What is in the folder, not the folder: it may be a memory
    // file system mounted there.
    const secretsDir = join(this.options.dataDir, 'secrets-tmp');
    const left = await readdir(secretsDir).catch(() => [] as string[]);
    for (const name of left) await rm(join(secretsDir, name), { recursive: true, force: true });
    if (left.length)
      this.deps.log.info({ folders: left.length }, 'Removed credential files of runs cut off');
    await rm(this.probeDir, { recursive: true, force: true });
    await cp(assetsProbe(), this.probeDir, { recursive: true });
    await addPlayHosts(this.probeDir);
    await addInventoryCheck(this.probeDir);
    if (this.stopping) return;
    // Known to the rest (inventory reads, catalogs) only now: they mount by the same paths.
    this.engine = engine;
    this.isReady = true;
    this.settled();
    this.watching = setInterval(
      () => void this.engineAnswers(),
      this.options.watchMs ?? WATCH_MS,
    ).unref();
    // AFS-331: a remote worker claims over HTTPS (worker/agent.ts) and hands each job to runJob.
    if (this.deps.queue) {
      this.timer = setInterval(() => void this.fill(), this.options.pollMs ?? POLL_MS);
      this.timer.unref();
      void this.fill();
    }
    // Nothing may fail from here on: a second try would sweep the runs taken since.
    const image = await this.defaultImage().catch(() => this.options.image);
    // A remote worker's slots are the server's to say, at its heartbeat (worker/agent.ts).
    const slots = this.deps.queue ? { slots: this.options.slots } : {};
    this.deps.log.info({ engine, image, ...slots }, 'Taking runs');
  }

  /**
   * Removes the containers a stopped server left. AFS-464: done only when the engine shows that
   * none is left: one of them may still be changing the devices the next run is for.
   *
   * AFS-477: a server on a copy of this one's database has the same label, and its containers are
   * not left: each is asked which data folder it works in, and only this one's are removed.
   * `located`: the engine said where that is, so a container of an older server, without the
   * label, is told by its mounts.
   */
  private async sweep(ask: (args: string[]) => Promise<string>, located: boolean): Promise<void> {
    const own = this.dataAt as string;
    const mine = (c: Left) => {
      const data = c.labels?.['afs.data'];
      if (data !== undefined) return data === own;
      const mounts = c.mounts ?? [];
      if (!c.former && (!located || !mounts.length)) return true;
      return mounts.some((m) => `${slashed(m.Source ?? '')}/`.startsWith(`${own}/`));
    };
    const labelled = async (label: string) =>
      (await ask(['ps', '-aq', '--no-trunc', '--filter', `label=${label}`]))
        .split(/\s+/)
        .filter(Boolean);
    const list = async (): Promise<Left[]> => {
      const named = new Set(await labelled(this.label));
      const ids = [...named];
      // AFS-473: the label an older version of this worker used, another worker's name perhaps.
      for (const former of this.options.formerWorkers?.() ?? [])
        for (const id of await labelled(`afs.worker=${former}`))
          if (!ids.includes(id)) ids.push(id);
      if (!ids.length) return [];
      const said = (await ask(['inspect', '--format', LEFT_FORMAT, ...ids]))
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l) as Left);
      if (said.length !== ids.length) throw new Error('it did not say whose its containers are');
      return said.map((c) => ({ ...c, former: !named.has(c.id) }));
    };
    const all = await list();
    const left = all.filter(mine);
    if (all.length > left.length)
      this.deps.log.warn(
        { containers: all.length - left.length, folder: own },
        "Left alone containers that have this one's id or name and work in another data folder: they are another server's or worker's on this machine",
      );
    if (!left.length) return;
    await ask(['rm', '-f', '-v', ...left.map((c) => c.id)]);
    if ((await list()).some(mine))
      throw new Error('containers a stopped server left are still there');
    this.deps.log.warn({ containers: left.length }, 'Removed containers a stopped server left');
  }

  /**
   * AFS-480: whether the engine answers now (asked anew when the last answer is not fresh): it may
   * go and come back while the server runs. A run is not taken without it: it would only fail.
   * What runs already is followed on its own (container.ts).
   */
  async engineAnswers(freshMs = FRESH_MS): Promise<boolean> {
    const engine = this.engine;
    if (!engine || !this.isReady || this.stopping) return false;
    const { ask, find, runner } = this.options;
    if (runner && !find && !ask) return true;
    if (!this.engineAway && Date.now() - this.answeredAt < freshMs) return true;
    this.asking ??= (
      find?.() ??
      ask?.(['version', '--format', '{{.Server.Version}}']).then(() => true) ??
      findEngine(engine)
    )
      .then(Boolean, () => false)
      .then((answers) => {
        if (answers) this.answeredAt = Date.now();
        if (this.stopping || answers !== this.engineAway) return answers;
        this.engineAway = !answers;
        if (answers) this.deps.log.info({ engine }, 'The container engine answers again');
        else
          this.deps.log.warn(
            { engine },
            'The container engine does not answer any more: runs wait in the queue until it does',
          );
        return answers;
      })
      .finally(() => {
        this.asking = undefined;
      });
    return this.asking;
  }

  /** Whether a run waits: the engine is asked for a run only then, not at every look. */
  private async anyQueued(): Promise<boolean> {
    return !!(await this.deps.db
      ?.selectFrom('run')
      .select('id')
      .where('state', '=', 'queued')
      .limit(1)
      .executeTakeFirst());
  }

  /** Takes queued runs while there is room. */
  async fill(): Promise<void> {
    const queue = this.deps.queue;
    if (this.filling || this.stopping || !this.engine || !this.isReady || !queue) return;
    this.filling = true;
    try {
      // AFS-163: kept fresh for the module catalogs, which cannot wait to ask.
      await this.defaultImage();
      while (!this.stopping && this.active.size < this.options.slots) {
        if (!(await this.anyQueued()) || !(await this.engineAnswers()) || this.stopping) break;
        // AFS-331: the built-in worker `server` claims through the queue's one claim, in process.
        const job = await queue.claim(this.options.worker);
        if (!job) break;
        void this.runJob(job, this.localLink(job));
      }
    } catch (e) {
      this.deps.log.error({ err: e }, 'Taking a run from the queue failed');
    } finally {
      this.filling = false;
    }
  }

  /** The built-in worker's link to the server for one job: the queue and the database. */
  private localLink(job: Job): JobLink {
    const { db, queue, key, hub, metrics, approvalWaiting, scenarioResult } = this.deps;
    if (!db || !queue || !key || !this.workdirs) throw new Error('Not a server');
    return new LocalLink(job, {
      ...(scenarioResult ? { scenarioResult } : {}),
      db,
      queue,
      key,
      log: this.deps.log,
      workdirs: this.workdirs,
      ...(hub ? { hub } : {}),
      ...(metrics ? { metrics } : {}),
      ...(approvalWaiting ? { approvalWaiting } : {}),
      ...(this.options.secretCaller ? { secretCaller: this.options.secretCaller } : {}),
      outputFile: this.outputFile(job.run.id),
      defaultImage: () => this.defaultImage(),
      ...(this.options.server ? { server: this.options.server } : {}),
      tokenUntil: () => new Date(Date.now() + this.options.timeoutMs + 15 * 60_000),
      handled: Date.now(),
      stopping: () => this.stopping,
      ...(this.options.dbAgainMs ? { againMs: this.options.dbAgainMs } : {}),
      ...(this.options.prepareWaitMs ? { prepareWaitMs: this.options.prepareWaitMs } : {}),
    });
  }

  /** Jobs going here now. */
  get running(): number {
    return this.active.size;
  }

  /**
   * AFS-331: runs a job through its link to the server (in process, or a remote worker's); the
   * promise settles when the job is over here.
   */
  runJob(job: Job, link: JobLink): Promise<void> {
    let abort: (why: Stop) => void = () => undefined;
    const stopped = new Promise<Stop>((resolve) => {
      abort = resolve;
    });
    const done = this.handle(job, stopped, link).finally(() => this.active.delete(job.run.id));
    this.active.set(job.run.id, { abort, done });
    return done;
  }

  /**
   * AFS-331: stops a job going here from outside (a remote worker's server said stop, or the
   * lease is gone); a paused step-by-step run is stopped where it waits. False: not going here.
   */
  abort(runId: string, why: Stop): boolean {
    const going = this.active.get(runId);
    if (!going) return false;
    if (why === 'cancel' && this.stopPaused(runId)) return true;
    going.abort(why);
    return true;
  }

  /**
   * AFS-177: Step, Continue, Pause or Stop, or new pause points, for a step-by-step run going here;
   * undefined when it is not going here (its process has not started, or another server has it).
   */
  async drive(
    run: string,
    ask: DriveAsk,
    by: string,
  ): Promise<{ error?: string; paused?: boolean; control?: StepRecord['control'] } | undefined> {
    const going = this.drivers.get(run);
    if (!going) return undefined;
    const at = going.driver.paused();
    const paused = !!at;
    const refused =
      pauseRefusal(ask.command, ask.pause, at) ??
      (ask.command ? refusalFor(ask.command, paused) : undefined);
    if (refused) return { error: refused, paused };
    if (ask.points) {
      const failed = await going.driver.setPoints(ask.points);
      if (failed) return { error: failed, paused };
    }
    // AFS-179: a debug run's failure filters, from its next step on.
    if (ask.failures) {
      const failed = await going.driver.setFailures(ask.failures);
      if (failed) return { error: failed, paused };
    }
    // AFS-205: kept with the run (its page says how many and whose), not only sent to it.
    // AFS-333: a remote worker has no queue: the server keeps what the answer carries.
    const control = ask.points || ask.failures ? going.driver.control() : undefined;
    if (control)
      await this.deps.queue
        ?.keepControl(run, control, ask.points ? by : undefined)
        .catch(() => undefined);
    if (ask.command) {
      if (ask.command === 'stop') going.stopBy = by;
      // AFS-205: the run's output says who went on, and how (Stop says it as the run ends): the
      // name is read first, so the line comes before what the step prints.
      const said =
        ask.command !== 'stop' && going.say
          ? `${STEP_WORD[ask.command]} by ${(await this.deps.queue?.personName(by).catch(() => by)) ?? by}`
          : undefined;
      // The driver answers whichever pause is current: the one asked about may have ended while the
      // lines above waited.
      const moved = pauseRefusal(ask.command, at?.id, going.driver.paused());
      if (moved) return { error: moved, paused };
      const failed = await going.driver.send(ask.command);
      if (failed) return { error: failed, paused };
      this.deps.log.info({ run, by, command: ask.command }, 'Step-by-step run driven');
      if (said) going.say?.(said);
    }
    return { paused, ...(control ? { control } : {}) };
  }

  /**
   * AFS-179 (ADR-0038 §1): a question to a debug run paused here, and its answer (masked by the
   * run); undefined when the run is not going here. Scopes and watches are kept with the run.
   */
  async inspect(run: string, ask: InspectAsk): Promise<InspectAnswer | undefined> {
    const asked = await this.inspectHere(run, ask);
    const db = this.deps.db;
    if (db && asked)
      await keepInspected(db, run, ask, asked.pause, asked.answer).catch((e) =>
        this.deps.log.warn({ err: e, run }, 'What a pause showed was not kept'),
      );
    return asked?.answer;
  }

  /**
   * AFS-333: the answer and the pause it is about, kept by whoever holds the database (a remote
   * worker sends both to the server); undefined when the run is not going here.
   */
  async inspectHere(
    run: string,
    ask: InspectAsk,
  ): Promise<
    { answer: InspectAnswer; pause?: { id: string; node: string; play?: string } } | undefined
  > {
    const going = this.drivers.get(run);
    if (!going) return undefined;
    const { op, ...args } = ask;
    const pause = going.driver.paused();
    // The engine masks what it knows as a secret; an older one knows less.
    const said = await going.driver.inspect(op, args);
    const answer = going.mask ? maskAnswer(said, going.mask) : said;
    return {
      answer,
      ...(pause
        ? { pause: { id: pause.id, node: pause.node, ...(pause.play ? { play: pause.play } : {}) } }
        : {}),
    };
  }

  /** AFS-177: Stop for a step-by-step run paused here; false when it is not paused here. */
  private stopPaused(id: string): boolean {
    const going = this.drivers.get(id);
    if (!going?.driver.paused()) return false;
    void going.driver.send('stop');
    return true;
  }

  /** Stops taking runs and stops the ones going: they fail, saying the server stopped. */
  async stop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    clearTimeout(this.again);
    clearInterval(this.watching);
    this.settled();
    for (const going of this.active.values()) going.abort('shutdown');
    // AFS-464: an engine that does not answer is not waited for without end.
    const leave = setTimeout(() => {
      for (const one of this.followed) one.leave();
    }, this.options.leaveMs ?? LEAVE_MS);
    await Promise.allSettled([...this.active.values()].map((g) => g.done));
    clearTimeout(leave);
    await this.probes?.stop();
    await this.letGo();
  }

  /** Lets the data folder go, unless the server holds it: it stops after this. */
  private async letGo(): Promise<void> {
    if (!this.options.hold) await this.hold.release();
  }

  /**
   * AFS-45 (ADR-0041 §5): a scenario check's job: the flow's scenarios run in Ansible, each as the
   * flow's stub build on a local connection (no device, no credential), each result sent as its
   * scenario ends. A worker that goes away has it given again (the queue's `expire`).
   */
  private async handleScenarios(job: Job, stopped: Promise<Stop>, link: JobLink): Promise<void> {
    const r = job.run;
    const say = this.deps.log.child({ run: r.id, scenarios: r.flow.file });
    let why: Stop | undefined;
    const controller = new AbortController();
    void stopped.then((s) => {
      why ??= s;
      controller.abort();
    });
    const beat = link.beat?.bind(link);
    const heartbeat = beat
      ? setInterval(() => {
          void beat().then(
            (answer) => {
              if (!answer.ok || answer.cancel) {
                why ??= answer.ok ? 'cancel' : 'lost';
                controller.abort();
              }
            },
            (e) => say.warn({ err: e }, 'A heartbeat failed'),
          );
        }, this.options.heartbeatMs ?? HEARTBEAT_MS)
      : undefined;
    // ADR-0041 §5: AFS_RUN_TIMEOUT_MINUTES for the whole check.
    const timeoutMs = link.timeoutMs ?? this.options.timeoutMs;
    const timeout = setTimeout(() => {
      why ??= 'timeout';
      controller.abort();
    }, timeoutMs);
    const line = (text: string) => link.output(`${stripAnsi(text)}\n`);
    /** Results still being sent: the job ends only after them, or its verdict misses some. */
    const sending: Promise<unknown>[] = [];
    const finish = async (outcome: Outcome, error?: string) => {
      await Promise.allSettled(sending);
      if (why === 'lost') return say.warn('The scenario check went to another worker');
      if (error) line(error);
      if (!(await link.finish(outcome, error, new Date())))
        say.warn('The lease ran out before the scenario check could be recorded');
      say.info({ outcome }, 'Scenario check ended');
    };
    let workdir: Workdir | undefined;
    const workDir = join(this.options.dataDir, 'scenarios', r.id);
    try {
      workdir = await link.workdir();
      if (!workdir) return await finish('failed', 'The project is gone');
      line(`Scenarios of ${r.flow.name} (${r.flow.file}) at ${r.commit.slice(0, 12)}`);
      const flowPath = join(workdir.dir, ...r.flow.file.split('/'));
      const doc = parseFlow(await readFile(flowPath, 'utf8')).doc;
      if (!doc) return await finish('failed', `${r.flow.file} is not a flow at this commit`);
      const scenariosPath = join(dirname(flowPath), scenariosFileName(doc.flow.key));
      const text = await readFile(scenariosPath, 'utf8').catch(() => undefined);
      const parsed = text === undefined ? undefined : parseScenarios(text);
      if (!parsed?.file)
        return await finish(
          'failed',
          parsed?.error
            ? `The scenarios file cannot be read: ${parsed.error}`
            : 'The flow has no scenarios file at this commit',
        );
      // No credential goes with a scenario check, not even a registry's sign-in: its image is
      // one the worker can pull as it is, or already has.
      const { image } = await link.image();
      if (controller.signal.aborted) return await finish('cancelled', 'Stopped');
      await mkdir(workDir, { recursive: true });
      if (!(await link.start(workDir))) {
        why = 'lost';
        return;
      }
      link.state();
      const engine = this.engine as Engine;
      const env: Environment = {
        kind: 'container',
        engine,
        image,
        options: [
          ...this.labelOptions,
          '--label',
          `afs.run=${r.id}`,
          ...(this.options.scenarioRunner ? [] : await this.usernsOf(image)),
        ],
        mounts: [],
        source: 'afd',
        label: `${image} (${engine})`,
      };
      line(`Environment: ${env.label}`);
      const run = this.options.scenarioRunner ?? runScenarios;
      const owner = this.options.scenarioRunner ? undefined : await this.ownerOf(image);
      const results = await run({
        env,
        root: workdir.dir,
        commit: r.commit,
        probeDir: this.probeDir,
        flowFile: flowPath,
        doc,
        file: parsed.file,
        workDir,
        timeoutMs,
        log: line,
        signal: controller.signal,
        // AFS-335: in a container (a server's or a worker's), the scenario's container is a
        // sibling: its mounts must name the engine's paths, as a run's do. And Ansible in it writes
        // its events into the scenario's folder as the image's own user.
        execute: (spec, env, log) => {
          const started = (async () => {
            if (owner) await chownTree(workDir, owner).catch(() => undefined);
            return startProcess({ ...spec, args: rewriteMounts(spec.args, this.toHost) }, env, log);
          })();
          return {
            exit: started.then((p) => p.exit),
            terminate: () => void started.then((p) => p.terminate()),
          };
        },
        onResult: (result) => {
          sending.push(
            Promise.resolve(link.scenarioResult?.(result)).catch((e) =>
              say.warn({ err: e }, 'A scenario result was not sent'),
            ),
          );
        },
      });
      if (controller.signal.aborted)
        return await finish(
          why === 'timeout' ? 'failed' : 'cancelled',
          why === 'timeout'
            ? `Stopped: the check took longer than ${minutesOf(timeoutMs)}`
            : 'Stopped',
        );
      const failed = results.filter((x) => !x.passed).length;
      line(`${results.length - failed} of ${results.length} scenarios passed`);
      return await finish(
        failed ? 'failed' : 'succeeded',
        failed ? `${failed} of ${results.length} scenarios failed` : undefined,
      );
    } catch (e) {
      const message = e instanceof Error ? e.message : 'The scenario check could not be prepared';
      say.error({ err: e }, 'A scenario check failed');
      await finish('failed', `Error: ${message}`).catch(() => undefined);
    } finally {
      clearInterval(heartbeat);
      clearTimeout(timeout);
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      await workdir?.release().catch(() => undefined);
      await link.close().catch(() => undefined);
    }
  }

  private async handle(job: Job, stopped: Promise<Stop>, link: JobLink): Promise<void> {
    if (job.run.kind === 'scenarios') return this.handleScenarios(job, stopped, link);
    const { log } = this.deps;
    const { run: r } = job;
    const say = log.child({ run: r.id, number: r.number });
    let why: Stop | undefined;
    /**
     * AFS-185: the step the run was last seen in. The view Ansible ends with names no running
     * step, so a run stopped mid-step lost where it was (that step read "not reached").
     */
    let lastRunning: string | undefined;
    /**
     * AFS-462, AFS-465: the step Ansible was in when it ended, from its events (the view as the
     * run goes is a moment behind), and whether it ended without its last word.
     */
    let endedIn: string | undefined;
    let cutOff = false;
    /** AFS-571: Ansible began a play and gave up before a task started on any device. */
    let noTask = false;
    /** AFS-464: this program stopped before the engine said that the container ended. */
    let left = false;
    /** AFS-464: the container of this turn never started, because the engine did not answer. */
    let notStarted = false;
    /** An earlier part of the run did something (it goes on after an approval). */
    // From its record, not from what this turn has read by now: it may end before it reads more.
    let laterPart = !!r.startedAt;
    const runningAtEnd = () =>
      endedIn ?? this.deps.hub?.live(r.id)?.summary?.running ?? lastRunning;
    /** AFS-177: a step-by-step run: what it was asked for, and what its driver said last. */
    // Without it the run would go through steps it was to pause at: it does not start then.
    let unreadStep: { error: unknown } | undefined;
    const controller = new AbortController();
    void stopped.then((s) => {
      why ??= s;
      controller.abort();
    });
    link.until?.(controller.signal);
    const stepRec = r.step
      ? await link.stepRecord().catch((error) => {
          unreadStep = { error };
          return undefined;
        })
      : undefined;
    let control: StepRecord['control'] | undefined = stepRec?.control;
    /** AFS-214: what a debug run (Debug this failure) asked the engine for, as it was asked. */
    // AFS-179: a debug run gets the engine's debugger (AFD_DEBUG) and its failure filters.
    const failures = stepRec ? failuresOf(stepRec) : undefined;
    const stepFlags = {
      ...(stepRec?.debug ? { debug: true } : {}),
      ...(failures ? { failures } : {}),
    };
    /** AFS-177: the step it is paused before now, kept in its record (a restart ends it). */
    let pausedAt: { node: string; title: string; id?: string } | undefined;
    /** AFS-177: who sent Stop to it (the run says who stopped it). */
    let stepStopBy: string | undefined;
    // AFS-331: a remote worker keeps every lease it holds in its own heartbeat (one call).
    const beat = link.beat?.bind(link);
    const heartbeat = beat
      ? setInterval(() => {
          void beat().then(
            (answer) => {
              if (!answer.ok) {
                why ??= 'lost';
                controller.abort();
              } else if (answer.cancel && !this.stopPaused(r.id)) {
                why ??= 'cancel';
                controller.abort();
              }
            },
            (e) => say.warn({ err: e }, 'A heartbeat failed'),
          );
        }, this.options.heartbeatMs ?? HEARTBEAT_MS)
      : undefined;
    const timeoutMs = link.timeoutMs ?? this.options.timeoutMs;
    const timeout = setTimeout(() => {
      why ??= 'timeout';
      controller.abort();
    }, timeoutMs);

    let written = 0;
    let hidden: string[] = [];
    // AFS-132: the last lines that read as an error, for a run that ends before Ansible says why.
    const errorLines: string[] = [];
    /** What Ansible said tells that it ran a play, and that the disk did not take its events. */
    let sawPlay = false;
    let unrecorded: string | undefined;
    // AFS-147: targets Ansible ignored because the inventory does not have them.
    const skipped = new Set<string>();
    /** AFS-569: the names the run is started for, and those of them Ansible's inventory lacked. */
    let wanted: Wanted = { names: [], read: [] };
    let lacking: string[] = [];
    const added = new Set<string>();
    /** AFS-569: devices only the server read in the inventory. */
    let onlyRead: string[] = [];
    /** AFS-569: groups the run was for that have no host. */
    const emptyGroups = new Set<string>();
    const noHosts = () =>
      noHostWhy({
        ...r,
        limitHosts: job.limitHosts?.filter((h) => !CONTROLLER_NAMES.has(h)),
        skipped: [...skipped, ...absent()],
      });
    const absent = () => [
      ...new Set([
        ...lacking,
        ...[...skipped].filter((n) => wanted.names.includes(n) && !added.has(n)),
      ]),
    ];
    /** AFS-196: the targets the inventory does not have, read beside the run; added at its end. */
    let missing: Promise<string[]> | undefined;
    const addMissing = async () => {
      const asked = missing;
      missing = undefined;
      if (!asked) return;
      // The probe is given a few seconds more once the run has ended, never longer.
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<string[]>((resolve) => {
        timer = setTimeout(() => resolve([]), MISSING_WAIT_MS);
      });
      for (const target of await Promise.race([asked, late])) skipped.add(target);
      clearTimeout(timer);
    };
    /** The flow's steps, once it is read: a stopped or failed run names its step. */
    let steps: Parameters<typeof titleOf>[0] = [];
    /** AFS-422: the run's events, read when it ends, to say which devices a wrapped playbook served. */
    let eventsAtEnd: (() => Promise<string[]>) | undefined;
    let flow: FlowDocument | undefined;
    /** AFS-507: the view with what a wrapped playbook changed, which its summary has at no step. */
    const withChanges = async (view: RunView): Promise<RunView> =>
      view.summary && flow && eventsAtEnd && playbookSteps(flow).length
        ? { ...view, summary: withPlaybookChanges(view.summary, flow, await eventsAtEnd()) }
        : view;
    const line = (text: string) => {
      const said = hide(stripAnsi(text), hidden).trim();
      const target = skippedTarget(said);
      if (target) skipped.add(target);
      sawPlay ||= PLAY_LINE.test(said);
      unrecorded ??= UNRECORDED.exec(said)?.[1];
      if (ERROR_LINE.test(said)) {
        errorLines.push(said.slice(0, 300));
        if (errorLines.length > 3) errorLines.shift();
      }
      if (written > MAX_OUTPUT) return;
      // Ansible's colours are kept for the run page's terminal (AFS-96); the text download and
      // agents get plain text. A line with a secret in it is kept plain, so that no colour code
      // splitting the secret can let it through.
      const plain = stripAnsi(text);
      const safe = hide(plain, hidden);
      const shown = `${safe === plain ? text : safe}\n`;
      written += shown.length;
      const kept = written > MAX_OUTPUT ? '… the output is longer than is kept\n' : shown;
      link.output(kept);
    };
    /**
     * `said`: AFS-177: a step-by-step run that stopped at a step boundary says so in its own words
     * (who stopped it, before which step), not "stopped during".
     */
    const finish = async (outcome: Outcome, error?: string, view?: RunView, said?: string) => {
      if (why === 'lost') {
        say.warn('The run was given to another worker or lost: its end is not recorded here');
        return;
      }
      // AFS-464: its container may still be changing devices: no end is made up for it. Its lease
      // runs out and it reads as lost (a remote worker says so as it starts again).
      if (left) {
        say.warn(
          'Stopped while the container engine did not answer: how the run ended is not known',
        );
        await link.leave?.();
        return;
      }
      await addMissing();
      // AFS-569: a device the run was for and that its inventory did not have is no success, and
      // whoever reads how the run ended reads its name.
      const gone = absent();
      if (gone.length && outcome === 'succeeded') {
        outcome = 'failed';
        error = missingWords(gone);
        line(error);
      } else if (
        gone.length &&
        outcome === 'failed' &&
        view?.summary &&
        error &&
        !saysMissing(error, gone)
      )
        // Before "1 of 4 hosts failed at …": pages leave that out where the hosts are counted.
        error = /^\d+ of \d+ hosts? /.test(error)
          ? `${missingWords(gone)}. ${error}`
          : `${error.replace(/[.\s]+$/, '')}. ${missingWords(gone)}`;
      const ended = new Date();
      // AFS-147: the step a stopped run was in (the canvas marks it), and the targets it skipped.
      const at =
        outcome === 'cancelled'
          ? said
            ? (view?.stoppedAt ?? pausedAt?.node)
            : runningAtEnd()
          : outcome === 'failed' && (cutOff || why)
            ? runningAtEnd()
            : undefined;
      if (view) view = await withChanges(view);
      // AFS-516: the devices of batches that never started; a run that went well had none.
      const later =
        view && outcome !== 'succeeded' && eventsAtEnd
          ? neverReached(await eventsAtEnd(), view.summary?.hosts ?? [])
          : [];
      later.push(...gone.filter((name) => !later.includes(name)));
      const notThere = [...new Set([...skipped, ...gone])];
      const kept =
        view && (at || notThere.length || onlyRead.length || cutOff || why || later.length)
          ? {
              ...view,
              ...(at ? { stoppedAt: at } : {}),
              // AFS-462: its results read it as stopped short, whatever the exit code says.
              ...(cutOff || (why && outcome === 'failed') ? { cutOff: true } : {}),
              ...(why && pausedAt ? { endedPaused: true } : {}),
              ...(notThere.length ? { skippedTargets: notThere } : {}),
              ...(gone.length ? { notInInventory: gone } : {}),
              ...(onlyRead.length ? { onlyRead } : {}),
              ...(later.length ? { neverReached: later } : {}),
            }
          : view;
      // AFS-147: a stopped run's output ends saying who stopped it and where, as its page does.
      if (said) line(said);
      // AFS-177: a paused run the server stopped says so, not who asked.
      else if (outcome === 'cancelled' && why === 'shutdown' && error) line(error);
      else if (outcome === 'cancelled') {
        const step = titleOf(steps, at);
        // AFS-185: by name, as the page says it, not by login.
        const by = await link.stoppedBy().catch(() => undefined);
        line(`Stopped${by ? ` by ${by}` : ' on request'}${step ? ` during ${step}` : ''}`);
      }
      const reason = error === undefined ? undefined : hide(error, hidden);
      const done = await link.finish(
        outcome,
        reason,
        ended,
        maskView(kept, (t) => hide(t, hidden)),
      );
      if (!done) say.warn('The lease ran out before the run could be recorded');
      say.info({ outcome, ...(reason ? { why: reason } : {}) }, 'Run ended');
    };
    const stoppedWhy = (): [Outcome, string] => {
      if (why === 'cancel') {
        const step = titleOf(steps, runningAtEnd());
        return ['cancelled', `Stopped on request${step ? ` during ${step}` : ''}`];
      }
      // AFS-177: a paused run waited for a person: it ends as stopped, and cannot go on later.
      // AFS-338: on a remote worker, the worker stopped, not the server.
      if (why === 'shutdown' && pausedAt)
        return [
          'cancelled',
          pausedGone(
            pausedAt.title,
            'stopped',
            link.local ? 'the server' : `the worker ${link.workerName ?? 'it ran on'}`,
          ),
        ];
      if (why === 'timeout')
        return ['failed', `Stopped: the run took longer than ${minutesOf(timeoutMs)}`];
      // AFS-331: a remote worker that stops says so (the server goes on).
      return ['failed', `The ${link.local ? 'server' : 'worker'} stopped during the run`];
    };

    /**
     * AFS-479: a run whose output the disk does not take leaves no events either: what it did
     * would not be known. It is not started then; one that runs already goes on.
     */
    const cannotKeep = async () => {
      const problem = await link.unwritable?.();
      return problem
        ? notBegun(`what the run says cannot be kept (${problem})`, laterPart, 'Make room')
        : undefined;
    };

    let workdir: Workdir | undefined;
    let cleanup: (() => Promise<void>) | undefined;
    /** AFS-241: the run's secrets, read once; closed as the run ends. */
    let secrets: JobSecrets | undefined;
    /** AFS-499: the log says which: nothing ran, or something may have. */
    let ansibleRan = false;
    /** The run while it is put to wait at an approval: Ansible has ended, the next part is not on. */
    let atGate: { title: string; view: RunView } | undefined;
    try {
      if (unreadStep) throw unreadStep.error;
      // The commit's files (AFS-331: on a remote worker, the server's snapshot of the commit).
      workdir = await link.workdir();
      if (!workdir) return await finish('failed', 'The project is gone');
      line(
        `Run ${r.number} of ${r.flow.name} (${r.flow.file}) at ${r.commit.slice(0, 12)}, ${r.mode}`,
      );
      if (controller.signal.aborted) return await finish(...stoppedWhy());

      // The flow's code, generated fresh: the run does what the flow says at this commit.
      const text = await readFile(join(workdir.dir, ...r.flow.file.split('/')), 'utf8');
      const doc = parseFlow(text).doc;
      if (!doc) return await finish('failed', `${r.flow.file} is not a flow at this commit`);
      steps = doc.nodes;
      flow = doc;
      // AFS-587: only its limit file holds a playbook to the devices picked. A run queued before 2.0
      // has none, and would change every device the playbook names.
      if (playbookSteps(doc).length && !job.limitHosts?.length) {
        const why =
          'This run was queued by an earlier version, which did not hold a playbook to the devices picked. Its playbook did not start: run it again to run it on those devices only';
        return await finish('failed', laterPart ? notBegun(why, true) : why);
      }
      // AFS-424: its workspace inventory's version is let go once enough newer ones are saved.
      if (r.workspaceInventory && job.inventoryText === undefined)
        return await finish('failed', job.inventoryProblem ?? inventoryGone(r.workspaceInventory));
      const errors = validateFlow(doc, schemaIssues(doc)).findings.filter(
        (f) => f.severity === 'error',
      );
      if (errors.length)
        return await finish('failed', `The flow has errors: ${errors[0]?.message}`);
      const source = posix.basename(r.flow.file);
      const made = engineFor(doc).generate(doc, { source, root: rootFromGenerated(r.flow.file) });
      const code = { ...made, files: wholeNames(made.files) };
      if (!code.ok) {
        const first = code.findings.find((f) => f.severity === 'error');
        return await finish(
          'failed',
          `The flow's code cannot be generated: ${first?.message ?? 'see its problems'}`,
        );
      }
      const playbook = await writeGenerated(workdir.dir, r.flow.file, code);

      // Credentials: variables, the vault password, a key file, the container's environment.
      // AFS-163: a run without its own image gets the server's default now, kept on the run.
      const { image, serverDefault } = await link.image();
      if (serverDefault) line(`The server's default image: ${image}`);
      // AFS-196: which targets the inventory does not have, asked beside the run (its probe is
      // the launch dialog's, often still up), so What ran names them even when Ansible is silent.
      const readMissing =
        this.options.missingTargets ??
        (this.options.runner || !link.local
          ? undefined
          : (q: Omit<InventoryQuestion, 'image'> & { image: string }) =>
              this.inventory(q).then((a) => a.facts?.unknown ?? []));
      missing = readMissing?.({
        project: r.project,
        commit: r.commit,
        doc,
        inputs: job.inputs,
        ...(r.inventory ? { inventory: r.inventory } : {}),
        ...(job.inventoryText !== undefined
          ? { inventory: PROBE_INVENTORY, inventoryText: job.inventoryText }
          : {}),
        image,
        credentials: r.credentials,
      })
        // AFS-427: hosts typed at launch are in its inventory, as a second source.
        .then((m) => m.filter((h) => !r.typedHosts?.hosts.includes(h)))
        .catch(() => []);
      // AFS-66: a registry credential signs in and pulls the image first; reading the image's
      // user (below) already needs the image.
      // AFS-241: the parts of its credentials taken from secret providers are read now, as the run
      // really starts, once, before any container: a read that fails ends the run here.
      // AFS-331: a remote worker gets them from the server once per attempt, never kept.
      secrets = await link.secrets();
      const signIn = secrets.signIn;
      let ranIn: string[] = [];
      const pull = this.options.pull ?? (this.options.runner ? undefined : pullForPart);
      if (signIn && this.engine && pull) {
        try {
          const pulled = await pull(
            this.engine,
            image,
            signIn,
            join(this.options.dataDir, 'secrets-tmp', `${r.id}-registry`),
            laterPart ? await link.ranIn() : [],
          );
          line(`Credential: ${pulled.line}`);
          ranIn = pulled.ids;
        } catch (e) {
          const said = (e as Error).message;
          return await finish('failed', laterPart ? notBegun(said, true) : said);
        }
      }
      const notPulled =
        this.engine && !this.options.runner
          ? await pullMissing(this.engine, image, controller.signal)
          : undefined;
      if (controller.signal.aborted) return await finish(...stoppedWhy());
      const owner = await this.ownerOf(image);
      const secretsDir = join(this.options.dataDir, 'secrets-tmp', r.id);
      // Also when making them fails half-way, with the key already written.
      cleanup = () => rm(secretsDir, { recursive: true, force: true });
      const creds = await secrets.credentials(secretsDir, owner);
      cleanup = creds.cleanup;
      const inputs = { ...job.inputs, ...secrets.inputs, ...creds.vars };
      // AFS-241: values read from providers, and each value inside a JSON one.
      const external = secrets.external();
      hidden = [
        ...creds.secrets,
        ...external,
        // AFS-331: a remote job's secret inputs, which its claim left out.
        ...secretTexts(secrets.inputs),
        ...secretTexts(
          Object.entries(inputs)
            .filter(([name]) => hiddenInput(name, doc, r.inputs))
            .map(([, v]) => v),
        ),
      ];
      for (const note of creds.notes) line(`Credential: ${note}`);

      // AFS-116: the Ansible collection chistokhinsv.ansible_flow, and this server's address with a
      // token of this run (as whoever launched it, on this workspace, deciding no approval), so a
      // flow can launch or wait for another flow with no settings. Gone when the run stops.
      const collection = this.options.runner ? undefined : await this.collectionMount();
      const server = await link.runServer();
      const serverEnv: Record<string, string> = {};
      if (server) {
        serverEnv.AFS_URL = server.url;
        serverEnv.AFS_TOKEN = server.token;
        serverEnv.AFS_VALIDATE_CERTS = server.verifyTls ? 'true' : 'false';
        hidden.push(server.token);
        line(
          `Server for the Ansible collection: ${server.url}${server.verifyTls ? '' : ' (certificate not checked)'}, with a token of this run`,
        );
      }

      // AFS-427: hosts typed at launch are a second inventory source beside the run's own, so
      // their group takes its variables from it. The designer gives Ansible one `-i`: both go in
      // ANSIBLE_INVENTORY (sources separated by commas) and the run names none.
      const mainInventory =
        creds.inventoryFile ??
        (job.inventoryText !== undefined ? `${CONTAINER.run}/${INVENTORY_FILE}` : r.inventory);
      const typedHosts = r.typedHosts && mainInventory ? r.typedHosts : undefined;
      if (typedHosts) {
        serverEnv.ANSIBLE_INVENTORY = `${mainInventory},${CONTAINER.run}/${TYPED_HOSTS_FILE}`;
        line(
          `Hosts not in the inventory, for this run: ${typedHosts.hosts.join(', ')}${typedHosts.group ? ` (in ${typedHosts.group})` : ''}`,
        );
      }
      wanted =
        (job.wanted && { names: job.wanted, read: job.alsoRead ?? [] }) ??
        (await this.deps.queue?.wantedOf?.(r, job.limitHosts).catch(() => undefined)) ??
        wantedNames(r, job.limitHosts);
      // Beside the run's events: the check in the server's probe reads it there.
      const asksFor = [...wanted.names, ...wanted.read];
      if (asksFor.length) serverEnv.AFS_WANTED = `${CONTAINER.run}/${WANTED_FILE}`;
      if (job.atMost?.length) serverEnv.AFS_AT_MOST = `${CONTAINER.run}/${AT_MOST_FILE}`;
      if (job.scope?.length) serverEnv.AFS_SCOPE = `${CONTAINER.run}/${SCOPE_FILE}`;

      const engine = this.engine as Engine;
      const env: Environment = {
        kind: 'container',
        engine,
        image,
        options: [
          ...this.labelOptions,
          '--label',
          `afs.run=${r.id}`,
          ...creds.options,
          ...Object.keys(serverEnv).flatMap((name) => ['-e', name]),
          ...(await this.usernsOf(image)),
        ],
        mounts: [
          ...creds.mounts,
          ...(collection ? [{ src: collection, dest: COLLECTION_DEST, options: 'ro' }] : []),
        ],
        source: 'afd',
        label: `${image} (${engine})`,
      };
      line(`Environment: ${env.label}`);
      if (controller.signal.aborted) return await finish(...stoppedWhy());
      // AFS-80: the repository's Ansible config as the run's image reads it, so the run keeps its
      // callbacks and adds its library/, module_utils/, plugin folders and root group_vars.
      const readConfig =
        this.options.repoConfig ?? (this.options.runner ? undefined : repositoryConfig);
      let configUnread: string | undefined;
      const repoConfig = !readConfig
        ? undefined
        : await readConfig({
            engine,
            image,
            root: workdir.dir,
            probeDir: this.probeDir,
            options: [...this.labelOptions, '--label', `afs.run=${r.id}`],
            ...(this.toHost ? { toHost: this.toHost } : {}),
            log: this.deps.log,
            name: `afs-config-${r.id.slice(0, 12)}-${Date.now().toString(36)}`,
            signal: controller.signal,
          }).catch((e: Error) => {
            // What happened, and the last the container or the engine said about it.
            const said = e.message.trim().split('\n');
            configUnread = notPulled ?? [...new Set([said[0], said.at(-1)])].join(': ');
            return undefined;
          });
      if (controller.signal.aborted) return await finish(...stoppedWhy());
      if (readConfig && !repoConfig) {
        // AFS-571: with other variables or modules than the repository's, or without a callback it
        // requires, the run would do something else and say that it succeeded.
        const without = await needsConfig(workdir.dir);
        const said = `the repository's Ansible config could not be read in the image ${image}${configUnread ? ` (${configUnread.replace(/\.$/, '')})` : ''}`;
        if (without.length)
          return await finish(
            'failed',
            notBegun(`${said}, and the run needs it for ${without.join(', ')}`, laterPart),
          );
        line(
          `Note: ${said}. The repository has nothing that needs it; callbacks the image itself enables do not run`,
        );
      }
      if (job.inventoryText === undefined)
        for (const note of await unusedIn(workdir.dir, r.inventory ?? '').catch(() => []))
          line(note);
      const runner = this.options.runner ?? runFlow;
      const storage = join(this.options.dataDir, 'runs', r.project);
      const folder = (runId: string) => join(runsDir(storage, doc.flow.id), runId);
      const root = workdir.dir;
      // AFS-424: a workspace inventory is a file of the run's folder, which the container mounts;
      // AFS-425: one that names credentials is in the credential folder, with their values.
      const ownInventory = job.inventoryText !== undefined && !creds.inventoryFile;
      const inventoryArg = typedHosts ? undefined : mainInventory;
      let agentFailure: string | undefined;
      /** What fails before the container starts is the run's error: the designer drops the words. */
      const told =
        <A extends unknown[]>(start: (...args: A) => Promise<Execution>) =>
        async (...args: A): Promise<Execution> => {
          try {
            return await start(...args);
          } catch (e) {
            const reason = hide((e as Error).message, hidden);
            agentFailure = `${laterPart ? 'Stopped before its next part' : 'Not started'}: ${reason}`;
            line(agentFailure);
            say.error({ why: reason }, 'A run could not be started');
            throw new Error(reason);
          }
        };
      /** Runs one playbook of the flow: the whole flow, or one of its segments (AFS-28). */
      /** AFS-177: a step-by-step run's pause, as the run goes: kept in its record and its output. */
      const notePause = (
        pause: { node: string; id?: string; kind?: string } | undefined,
        view: RunView,
      ) => {
        // AFS-179: a new pause at the same step (a debug run's failure pause after its pause
        // point, or after a Retry) is a new pause: its view is kept too.
        if (pause?.node === pausedAt?.node && pause?.id === pausedAt?.id) return;
        const node = pause?.node;
        // AFS-231: a run being stopped reports once more as its process ends, with no pause: the
        // pause it had when the stop came is what its end says ("stopped while paused").
        if (controller.signal.aborted) return;
        // AFS-205: a step inside a subflow by its path ("Pre-checks › Read device status").
        pausedAt = node
          ? { node, title: pathOf(steps, node) ?? node, ...(pause?.id ? { id: pause.id } : {}) }
          : undefined;
        // AFS-205: the record changes both ways (paused, and going on after Step or Continue),
        // and what the run did so far is kept while it waits. The run's own output says it
        // paused (its line once, in order with the step before).
        link.paused(pausedAt?.title ?? null, pause?.kind === 'failure', view);
      };
      const runOnce = async (
        runId: string,
        playbookPath: string,
        runInputs: Record<string, unknown>,
        shown: (v: RunView) => RunView,
        /** AFS-177: the approval step a later segment starts inside (after a decision). */
        inside?: string,
      ) => {
        endedIn = undefined;
        const view = await runner(
          {
            id: runId,
            startedAt: new Date().toISOString(),
            mode: r.mode,
            doc,
            code,
            env,
            environment: env.label,
            root,
            probeDir: this.probeDir,
            playbook: playbookPath,
            ...(repoConfig ? { callbacks: repoConfig } : {}),
            ...(inventoryArg ? { inventory: inventoryArg } : {}),
            storage,
            keepRuns: 1000,
            inputs: forEngine(runInputs),
            ...(creds.vaultPassword !== undefined ? { vaultPassword: creds.vaultPassword } : {}),
            ...((link.recordInputs ?? this.options.recordInputs) === false
              ? { recordInputs: false }
              : {}),
            // AFS-177: step by step; a later segment starts with what the driver said last.
            ...(stepRec
              ? {
                  step: {
                    every: stepRec.every,
                    points: control?.points ?? stepRec.points,
                    timeoutS: stepRec.timeoutS,
                    // AFS-214, AFS-179: a debug run, and which failures pause it (ADR-0040).
                    ...stepFlags,
                    ...(control ? { control: { ...control, reply: null } } : {}),
                    ...(inside ? { inside } : {}),
                  },
                }
              : {}),
            signal: controller.signal,
            // AFS-571: the server's own check asks for the names. A designer that has one too would
            // ask for the targets as they are, patterns among them.
            ...({ wanted: [] } as object),
          },
          {
            report: (v) => {
              if (v.summary?.running) lastRunning = v.summary.running;
              const view = maskView(shown(v), (t) => hide(t, hidden));
              link.view(view);
              if (stepRec) notePause(v.step?.paused, view);
            },
            // AFS-177: the run's driver, kept while its process goes; its last word is kept after.
            started: (_stop, driver) => {
              if (!driver) return undefined;
              const going: {
                driver: StepDriver;
                stopBy?: string;
                say?: (text: string) => void;
                mask: Mask;
              } = { driver, say: line, mask: (t) => hide(t, hidden) };
              this.drivers.set(r.id, going);
              return () => {
                control = driver.control();
                stepStopBy = going.stopBy ?? stepStopBy;
                if (this.drivers.get(r.id) === going) this.drivers.delete(r.id);
              };
            },
            log: line,
            // The engine gets the container's variables in its own environment, not as arguments.
            execute: told(async (spec, processEnv) => {
              ansibleRan = true;
              // Ansible in the image writes its events into the run's folder: as its own user,
              // which is not the server's when the server runs as root (found on the lab VM).
              if (owner) await chown(folder(runId), owner.uid, owner.gid);
              // The key's agent script says why it stopped before Ansible: that is the run's error.
              let heard = false;
              const said = (text: string) => {
                // The client reads the file of values before it says or starts anything.
                if (!heard) void apart.done().catch(() => undefined);
                heard = true;
                const failure =
                  AGENT_FAILURES.find((f) => text.includes(f)) ??
                  // AFS-466: so does the check of the limit.
                  (text.startsWith(GUARD_REFUSED) ? hide(text, hidden).trim() : undefined);
                if (failure) agentFailure = failure;
                // AFS-205: a pause's line in plain words (an older designer's in its own).
                line(stepRec ? plainStepLine(text) : text);
              };
              // AFS-240: a run again of some hosts is limited by a file in the run's folder.
              // AFS-444: a run with approvals carries its host sets in plays on localhost.
              const carries = r.mode !== 'check' && (code.segments?.length ?? 0) > 0;
              const asked = await runLimit(r.limit, job.limitHosts, folder(runId), {
                controller: carries,
              });
              // AFS-466: localhost the server put there must be the controller, never a device of
              // that name: the run asks its inventory before Ansible starts. The limit file of a
              // wrapped playbook, or of a launch that named its devices, has it from the launch,
              // for work on the controller.
              const controllers = ['localhost', '127.0.0.1', '::1'];
              const fromLaunch =
                !!job.limitHosts?.some((h) => controllers.includes(h)) &&
                (!!playbookSteps(doc).length || !r.targets.some((t) => controllers.includes(t)));
              // AFS-571: nor may the limit leave localhost out again: the run would end at its first
              // approval, with its first steps done and nobody asked.
              const keep =
                carries && !job.limitHosts?.length && cutsDown(asked) ? asked : undefined;
              const guarded =
                fromLaunch || !!keep || (carries && addsController(r.limit, job.limitHosts));
              const plays = guardHosts(doc, r.targets, inputs);
              // AFS-612: a role step that loses all its hosts ends a run whose limit has no localhost.
              const keeper =
                r.mode !== 'check' &&
                !guarded &&
                addsController(r.limit, job.limitHosts) &&
                needsKeeper(code.files, plays)
                  ? await keeperLimit(r.limit, job.limitHosts, folder(runId))
                  : undefined;
              const limit = keeper?.limit ?? asked;
              if (keeper)
                await writeGuard(folder(runId), {
                  ...(inventoryArg ? { inventory: inventoryArg } : {}),
                  keeper: keeper.lines,
                  ...plays,
                });
              if (guarded)
                await writeGuard(folder(runId), {
                  ...(inventoryArg ? { inventory: inventoryArg } : {}),
                  ...(!job.limitHosts?.length && r.limit ? { limit: r.limit } : {}),
                  ...(keep ? { keep } : {}),
                  ...plays,
                });
              if (asksFor.length) {
                await mkdir(folder(runId), { recursive: true });
                await writeFile(join(folder(runId), WANTED_FILE), JSON.stringify(asksFor));
              }
              if (job.atMost?.length) {
                await mkdir(folder(runId), { recursive: true });
                await writeFile(join(folder(runId), AT_MOST_FILE), JSON.stringify(job.atMost));
              }
              if (job.scope?.length) {
                await mkdir(folder(runId), { recursive: true });
                await writeFile(join(folder(runId), SCOPE_FILE), JSON.stringify(job.scope));
              }
              const inventoryFile = ownInventory ? join(folder(runId), INVENTORY_FILE) : undefined;
              if (inventoryFile) {
                await writeFile(inventoryFile, job.inventoryText as string, { mode: 0o600 });
                if (owner) await chown(inventoryFile, owner.uid, owner.gid);
              }
              if (typedHosts) {
                const typedFile = join(folder(runId), TYPED_HOSTS_FILE);
                await writeFile(typedFile, typedHostsText(typedHosts), { mode: 0o600 });
                if (owner) await chown(typedFile, owner.uid, owner.gid);
              }
              const apart = await apartFromClient(
                withLimit(
                  rewriteMounts(
                    guarded || keeper ? withGuard(spec.args, !!keeper) : spec.args,
                    this.toHost,
                  ),
                  limit,
                ),
                { ...processEnv, ...creds.processEnv, ...serverEnv },
                creds.processEnv,
                this.secretsTmp,
              );
              // AFS-464: the end of the `docker run` client is not the end of the container.
              const started = (this.options.follow ?? followContainer)(
                { ...spec, args: apart.args },
                apart.env,
                said,
                {
                  label: `afs.job=${runId}`,
                  engine: (away) => {
                    if (away)
                      say.warn(
                        { why: away.why },
                        'The container engine does not answer: the run is held, its end is not known',
                      );
                    else say.info('The container engine answers again');
                    link.engine?.(away ? { since: away.since } : null);
                  },
                },
              );
              this.followed.add(started);
              const exit = started.exit.finally(() => {
                void apart.done().catch(() => undefined);
                this.followed.delete(started);
                left ||= started.left;
                notStarted ||= started.notStarted;
              });
              // It may hold variables of the hosts: not kept in the run's folder after the run.
              return {
                terminate: () => started.terminate(),
                exit: inventoryFile ? exit.finally(() => rm(inventoryFile, { force: true })) : exit,
              } satisfies Execution;
            }),
          },
        );
        const events = await readFile(join(folder(runId), 'events.jsonl'), 'utf8').catch(() => '');
        const said = missingSaid(events);
        const also = new Set(wanted.read);
        lacking = [...new Set([...lacking, ...said.missing.filter((n) => !also.has(n))])];
        const more = said.missing.filter((n) => also.has(n) && !onlyRead.includes(n));
        if (more.length) line(onlyReadWords(more));
        onlyRead = [...onlyRead, ...more];
        for (const name of said.added) added.add(name);
        // AFS-569: Ansible itself said which names its inventory has: no other reading counts beside
        // it, which would be asked for on this machine and not on a remote worker.
        if (said.checked) missing = undefined;
        const idle = said.empty.filter((n) => !emptyGroups.has(n));
        for (const name of idle) emptyGroups.add(name);
        if (idle.length) line(emptyWords(idle));
        const at = unfinishedAt(events, code.routes);
        // AFS-177: a run stopped at a step boundary has its own words for where.
        cutOff = !!at && !view.step?.stopped;
        endedIn = view.stoppedAt ?? at?.step;
        noTask = beforeAnyTask(events, view.rc);
        return view;
      };
      /** How a run that has ended is recorded, from the view of how it went. */
      const ended = async (seen: RunView, whole = false, decided?: string) => {
        let view = seen;
        // AFS-196: a run that reached no host names the targets the inventory does not have.
        await addMissing();
        // AFS-185: Ansible ended by itself, with every host where the flow sent it, before the
        // stop reached it: the run is recorded as it ended, not as stopped.
        if (why === 'cancel' && view.state === 'done' && view.rc === 0 && !view.error) {
          line('Asked to stop after its steps had ended: the run is recorded as it ended');
          why = undefined;
        }
        // Without a word of what it did, Ansible that ran is not one that did nothing.
        const noWord =
          view.error === NO_EVENTS &&
          !notStarted &&
          !agentFailure &&
          !errorLines.some((l) => NO_HOSTS.test(l)) &&
          (sawPlay ||
            (view.rc === undefined ? ansibleRan : !neverRan(view.rc)) ||
            (view.rc === 125 && errorLines.some((l) => LOST_WIRE.test(l))));
        if (noWord) {
          cutOff = true;
          view = { ...view, cutOff: true } as RunView;
        }
        if (why) return await finish(...stoppedWhy(), view);
        // AFS-177: stopped at a step boundary, by its driver or because nobody answered a pause.
        const stepStopped = view.step?.stopped;
        if (stepStopped) {
          const title = titleOf(steps, stepStopped.node) ?? 'its next step';
          // Stop on its page (cancel) of a paused run reaches it as the driver's stop too.
          const by = stepStopBy
            ? await link.name(stepStopBy)
            : await link.stoppedBy().catch(() => undefined);
          // AFS-256: Stop at a failure pause stops after the step its hosts ran, not before it.
          const where = stepStopped.after ? 'after' : 'before';
          // AFS-338: a pause that timed out on a worker cut off from the server: nobody could
          // have gone on, and the run says so rather than that nobody did.
          const cutOff =
            stepStopped.reason === 'timeout' && !link.local && link.outOfContact?.()
              ? `Stopped by the step timeout on ${link.workerName ?? 'its worker'} while out of contact, ${where} ${title}`
              : undefined;
          const words =
            cutOff ??
            (stepStopped.reason === 'timeout'
              ? (view.error ?? `Stopped ${where} ${title}`)
              : `Stopped${by ? ` by ${by}` : ''} ${where} ${title}`);
          return await finish('cancelled', words, view, words);
        }
        // AFS-464: certain: the engine shows that the container was never started.
        if (view.error === NO_EVENTS && notStarted)
          return await finish(
            'failed',
            `${decided ? `${decided}. ` : ''}Not started: the container engine did not answer as Ansible was about to start, so ${laterPart ? 'nothing ran after the approval' : 'nothing ran on any device'}`,
            view,
          );
        // AFS-133: hosts that failed after a rejection (or a timeout) failed because of it: the
        // run says who decided and what they said, not Ansible's exit code.
        if (decided && !(view.state === 'done' && view.rc === 0 && !view.error))
          return await finish('failed', decided, view);
        if (agentFailure)
          return await finish(
            'failed',
            // Devices had their first part already: that this one did not start is not "not started".
            laterPart
              ? agentFailure.replace(GUARD_REFUSED, 'Stopped before its next part: ')
              : agentFailure,
            view,
          );
        if (noWord) {
          const disk = unrecorded ?? (await link.unwritable?.());
          return await finish(
            'failed',
            `Ansible ${sawPlay ? 'ran' : 'may have run'}, and what it did could not be recorded${disk ? `: the disk does not take it (${disk})` : errorLines.length ? ` (it said last: ${errorLines.at(-1)})` : ' (it left no events)'}. Its devices may be changed: look at them and at the output before you run it again`,
            view,
          );
        }
        // AFS-132: no events, and the container said why (an image that cannot be pulled, an
        // engine error): that is the reason, not "no events".
        // AFS-147: no host to target says which targets or limit left none, not Ansible's words.
        if (view.error === NO_EVENTS && errorLines.some((l) => NO_HOSTS.test(l)))
          return await finish('failed', noHosts(), view);
        const lostImage = view.error === NO_EVENTS && neverRan(view.rc) && imageGone(errorLines);
        if (lostImage)
          return await finish(
            'failed',
            notBegun(lostImage, laterPart, 'Build the environment again'),
            view,
          );
        if (view.error === NO_EVENTS && errorLines.length)
          return await finish(
            'failed',
            // The engine's own words for the next part's container (its image is gone, say).
            laterPart && neverRan(view.rc)
              ? notBegun(errorLines.at(-1) as string, true)
              : `${NO_EVENTS}: ${errorLines.at(-1)}`,
            view,
          );
        // AFS-132: a run that reached no host did nothing: not a success.
        if (view.state === 'done' && view.rc === 0 && !view.error && whole && noHostRan(view))
          return await finish('failed', noHosts(), view);
        // A check that skipped a task (a command, a module that cannot check) learned nothing of
        // what it does: the device is not said to be unchanged by it, whatever kind of step it is.
        const unchecked =
          r.mode === 'check' && view.state === 'done' && view.summary && eventsAtEnd
            ? uncheckedDevices(await eventsAtEnd())
            : { nothing: [], part: [] };
        if (unchecked.part.length) view = { ...view, partlyChecked: unchecked.part } as RunView;
        // Events are missing between those that were written: no change seen is not no change.
        if (unrecorded && view.summary?.hosts.length) {
          view = { ...view, partlyChecked: [...view.summary.hosts] } as RunView;
          line(
            `A part of what the steps did was not recorded: the disk does not take it (${unrecorded}). A device with no change here may be changed`,
          );
        }
        const nothingLearned = (hosts: readonly string[]) => {
          view = { ...view, notChecked: [...hosts] } as RunView;
          line(
            `Nothing was learned about ${hosts.join(', ')}: a check run skips every task there is for ${hosts.length === 1 ? 'it' : 'them'}`,
          );
        };
        if (unchecked.nothing.length) nothingLearned(unchecked.nothing);
        // AFS-422: a device counts as done only when a task of the wrapped playbook ran for it.
        const wrappedSteps = playbookSteps(doc);
        const devices = (job.limitHosts ?? []).filter(
          (h) =>
            !['localhost', '127.0.0.1', '::1'].includes(h) &&
            !absent().includes(h) &&
            !onlyRead.includes(h),
        );
        if (
          view.state === 'done' &&
          view.summary &&
          wrappedSteps.length &&
          devices.length &&
          eventsAtEnd
        ) {
          const summary = view.summary;
          const {
            served,
            added,
            skipped: left,
          } = servedDevices(await eventsAtEnd(), generatedPlayNames(code.files));
          if (added.length)
            return await finish(
              'failed',
              `The playbook added ${added.slice(0, 3).join(', ')} while it ran: a run held to the picked devices does not take hosts added then`,
              view,
            );
          const failedAlready = new Set([
            ...Object.keys(summary.outcome),
            ...summary.failures.map((f) => f.host),
            ...summary.unreachable,
          ]);
          const idle = devices.filter((h) => !served.has(h) && !failedAlready.has(h));
          // AFS-509: Ansible skips a command, shell or script task in a check. There is a task for
          // the device, so the check did not fail; it learned nothing of it, and says so.
          const notChecked = idle.filter((h) => r.mode === 'check' && left.has(h));
          if (notChecked.some((h) => !unchecked.nothing.includes(h)))
            nothingLearned([...new Set([...unchecked.nothing, ...notChecked])].sort());
          // When Ansible gave up before the end, that is why nothing ran for the others: not
          // that the playbook has no task for them.
          const gaveUp = view.rc !== 0 && !cameToTheEnd(await eventsAtEnd());
          const nothing = gaveUp ? [] : idle.filter((h) => !notChecked.includes(h));
          if (nothing.length) {
            // Each at the playbook step it reached, else the first one.
            const stepOf = (h: string) =>
              wrappedSteps.find((s) =>
                Object.values(summary.nodes[s.id] ?? {}).some((list) => list.includes(h)),
              ) ?? (wrappedSteps[0] as (typeof wrappedSteps)[number]);
            let marked = summary;
            for (const step of wrappedSteps) {
              const here = nothing.filter((h) => stepOf(h) === step);
              if (here.length) marked = failUnserved(marked, here, doc, step.id, step.title);
            }
            view = { ...view, summary: marked };
            line(`${NOTHING_RAN}: ${nothing.join(', ')}`);
            if (view.rc === 0 && !view.error)
              return await finish(
                'failed',
                `${NOTHING_RAN}: ${nothing.slice(0, 3).join(', ')}${nothing.length > 3 ? ` and ${nothing.length - 3} more` : ''} (the playbook has no task for ${nothing.length === 1 ? 'it' : 'them'})`,
                view,
              );
          }
        }
        // AFS-208: Ansible can end with 0 although a host failed (an include error a rescue routed
        // to an open port keeps the host out of the outcome play): the hosts say how it went.
        // So does one whose playbook ignores that a device is gone (ignore_unreachable): a device
        // that never answered again did not go well.
        const gone =
          view.rc === 0 && view.summary?.unreachable?.length && eventsAtEnd
            ? neverAnswered(await eventsAtEnd(), view.summary.unreachable)
            : [];
        if (
          view.state === 'done' &&
          view.rc === 0 &&
          !view.error &&
          (hostsFailed(view) || gone.length > 0)
        )
          return await finish('failed', failedWhy(view, steps, undefined), view);
        // AFS-301: Ansible ended with 0 after it gave up on the playbook (a role not found): hosts
        // that failed at a step and reached no end did not go well, and the run did not either.
        const stranded =
          view.state === 'done' && view.rc === 0 && !view.error && view.summary
            ? strandedHosts(doc, view.summary)
            : [];
        if (view.summary && stranded.length) {
          const marked: RunView = { ...view, summary: failStranded(view.summary, stranded, doc) };
          const they = stranded.length === 1 ? 'it' : 'they';
          return await finish(
            'failed',
            `${failedWhy(marked, steps, undefined)}: Ansible ended the run before ${they} reached an end of the flow`,
            marked,
          );
        }
        // Without events nothing says what the flow did: that is not a success, whatever the code.
        if (view.state === 'done' && view.rc === 0 && !view.error)
          return await finish('succeeded', undefined, view);
        if (view.state === 'done' && view.error) return await finish('failed', view.error, view);
        // AFS-147: "1 of 4 hosts failed at Pre-checks", then the exit code in words (AFS-170).
        // AFS-462: Ansible that did not get to its end says so, and where it was.
        const during = titleOf(steps, endedIn);
        const partWay = !cutOff
          ? ''
          : noTask && !unrecorded
            ? `. No task ran on any device${laterPart ? ' after the approval' : ''}`
            : `. It ended${during ? ` during ${during}` : ''}, before its last word: devices may be part-way through a step`;
        if (view.state === 'done')
          return await finish(
            'failed',
            `${failedWhy(view, steps, view.rc, errorLines.at(-1))}${partWay}`,
            view,
          );
        return await finish(
          'failed',
          `${view.error ?? 'The run could not be started'}${partWay}`,
          view,
        );
      };

      // AFS-111: a check (skeleton) run changes nothing, so it asks nobody: the whole playbook
      // runs once and its approvals pass by themselves, as a skeleton run in VS Code does.
      const check = r.mode === 'check';
      if (check && hasApproval(doc.nodes))
        line('Check run: approvals pass by themselves; a real run waits for the approvers');
      const segments = check ? [] : (code.segments ?? []);
      // A flow with approvals that cannot be split would run with every approval passed by
      // itself, as a local run does: here a person must decide, so it does not run.
      // The launch says so already (AFS-499); a run queued by an earlier version is caught here.
      const unasked = check ? undefined : cannotWait(doc, code);
      if (unasked) return await finish('failed', unasked);
      if (segments.length === 0) {
        const runId = runName(r);
        const unkept = await cannotKeep();
        if (unkept) return await finish('failed', unkept);
        // The pinned engine does not know every one of these as a secret: whoever reads its events
        // while it writes them masks with them. Before the start: nothing may come between it and Ansible.
        await link.guard?.(folder(runId), hidden);
        if (!(await link.start(folder(runId)))) {
          why ??= 'lost';
          return;
        }
        // AFS-472: a stop that came while the server was asked: nothing of it runs.
        if (controller.signal.aborted) return await finish(...stoppedWhy());
        link.state();
        eventsAtEnd = async () => [
          await readFile(join(folder(runId), 'events.jsonl'), 'utf8').catch(() => ''),
        ];
        return await ended(await runOnce(runId, playbook, inputs, (v) => v), true);
      }

      // AFS-28: a flow with approvals runs segment by segment. Where this run is: at the start,
      // or after the gate decided last (a resumed run).
      const gate = await link.lastGate();
      if (gate?.status === 'waiting') {
        // Taken while it still waits (it should not be): it goes back to waiting.
        await link.release();
        return;
      }
      const decision: GateDecision | undefined = !gate
        ? undefined
        : gate.status === 'approved'
          ? 'approved'
          : gate.status === 'timed out'
            ? 'timeout'
            : 'rejected';
      laterPart ||= !!gate;
      let segment = gate
        ? nextSegment(segments, gate.segment, decision as GateDecision)
        : segments.find((g) => g.name === 'start');
      // An approval that opened before this server looked at what it keeps.
      const vetted = gate && resumedCarry(doc, gate.segment, gate.carried);
      if (vetted?.stop) return await finish('failed', vetted.stop);
      let segInputs = vetted ? segmentInputs(inputs, vetted.carried, decision) : inputs;
      let decidedAgainst: string | undefined;
      // AFS-177: after a decision, a step-by-step run's next segment starts inside the approval.
      let inside = gate ? gate.node.id : undefined;
      if (gate) {
        // AFS-146: people by their names, as the pages name them.
        const by = gate.decidedBy ? ` by ${gate.decidedByName ?? gate.decidedBy}` : '';
        const said = gate.comment ? `: ${gate.comment}` : '';
        line(`Approval ${gate.node.title}: ${gate.status}${by}${said}`);
        if (gate.status === 'rejected')
          decidedAgainst = `Rejected at ${gate.node.title}${by}${said}`;
        else if (gate.status === 'timed out')
          decidedAgainst = `Nobody decided ${gate.node.title} in time`;
      }
      const generated = posix.dirname(playbook);
      const eventsOf = async (dirs: string[]) =>
        Promise.all(dirs.map((d) => readFile(join(d, 'events.jsonl'), 'utf8').catch(() => '')));
      // The events of the segments before this job (AFS-331: they may have run on another
      // worker: the server gives them), then those this job ran.
      const earlierEvents = await link.earlierEvents();
      const mine: string[] = [];
      const allEvents = async () => [...earlierEvents, ...(await eventsOf(mine))];
      eventsAtEnd = allEvents;
      while (segment) {
        const current = segment;
        const runId = runName(r, current.name);
        const unkept = await cannotKeep();
        if (unkept) return await finish('failed', unkept);
        // The pinned engine does not know every one of these as a secret: whoever reads its events
        // while it writes them masks with them. Before the start: nothing may come between it and Ansible.
        await link.guard?.(folder(runId), hidden);
        if (
          !(await link.addSegment({
            name: current.name,
            dir: folder(runId),
            ...(ranIn.length ? { image: ranIn } : {}),
          }))
        ) {
          why ??= 'lost';
          return;
        }
        // AFS-472: as above.
        if (controller.signal.aborted) return await finish(...stoppedWhy());
        link.state();
        line(`Segment ${current.name}`);
        const earlier = segmentsSummary(await allEvents(), code.routes);
        const approvals = await link.approvals();
        const withApprovals = Object.keys(approvals).length ? { approvals } : {};
        // What the canvas shows while a segment runs: the segments before it, and this one.
        // AFS-132: until the segment has a summary of its own, the earlier ones' stays shown.
        const view = await runOnce(
          runId,
          `${generated}/${current.file}`,
          segInputs,
          (v) => ({
            ...v,
            summary: v.summary ? mergeSummaries(earlier, v.summary) : earlier,
            ...withApprovals,
          }),
          inside,
        );
        inside = undefined;
        mine.push(folder(runId));
        const text = (await eventsOf([folder(runId)]))[0] ?? '';
        // The pinned engine knows the short secrets, by themselves, and not all of the long ones.
        const long = hidden.filter((s) => s.length >= 4);
        const outcome = segmentOutcome(
          current,
          // AFD-560: 17.0 and a number of 18 digits must reach the next part as they are.
          maskEvents(keepNumbers(text), (t) => hide(t, long)),
        );
        const vetted = vetCarried(doc, current.name, outcome.carried, outcome.empty);
        const whole: RunView = {
          ...view,
          summary: segmentsSummary(await allEvents(), code.routes),
          ...withApprovals,
        };
        if (why) return await finish(...stoppedWhy(), whole);
        // AFS-177: stopped at a step boundary: it ends here, before any approval.
        if (whole.step?.stopped) return await ended(whole);
        // Before anybody is asked: a value a later step reads cannot be kept while the run waits.
        if (current.gate && (outcome.empty || outcome.waiting) && vetted.stop)
          return await finish('failed', vetted.stop, { ...whole, stoppedAt: current.gate });
        if (current.gate && outcome.empty) {
          line('No host reached the approval: it is skipped');
          laterPart = true;
          segment = nextSegment(segments, current.name, 'empty');
          segInputs = segmentInputs(inputs, vetted.carried);
          continue;
        }
        if (current.gate && outcome.waiting) {
          const node = doc.nodes.find((n) => n.id === current.gate);
          const seconds = durationSeconds(node?.settings?.timeout);
          const title = node?.title ?? 'Approval';
          const deadline = seconds
            ? new Date(Date.now() + seconds * 1000).toISOString()
            : undefined;
          // The gate opens on the server; the run waits there, holding no worker. AFS-177: what
          // the driver said last goes on in the segment after the decision.
          const seen = maskView(await withChanges(whole), (t) => hide(t, hidden));
          atGate = { title, view: seen };
          // Nothing of this turn uses them again, and the wait may be long when the database is away.
          await cleanup?.().catch(() => undefined);
          await secrets?.close().catch(() => undefined);
          const waited = await link.wait(
            {
              node: { id: current.gate, key: node?.key ?? current.gate, title },
              segment: current.name,
              carried: vetted.carried,
              ...(seconds && deadline ? { timeoutSeconds: seconds, deadline } : {}),
              ...gateSummary(
                shownNumbers(outcome.carried),
                current.gate,
                hidden,
                node?.approval as Record<string, unknown> | undefined,
              ),
              ...(node?.intent ? { intent: node.intent } : {}),
              next: nextSteps(doc, current.gate),
              after: approvedPath(doc, current.gate),
              ...rejectedWay(doc, current.gate),
            },
            seen,
            stepRec && control ? control : undefined,
            (until) => {
              const limit = until?.deadline
                ? ` (until ${until.deadline})`
                : seconds && !until
                  ? ` (time limit ${node?.settings?.timeout}, counted from when the server opens it)`
                  : '';
              line(`Waiting for approval: ${title}${limit}`);
            },
          );
          if (!waited.ok) {
            why ??= 'lost';
            return;
          }
          say.info({ gate: node?.key ?? current.gate }, 'Run waits for approval');
          return;
        }
        // AFS-444: its hosts did not get past the approval: they read as stopped there, not as
        // hosts that went well.
        // AFS-462: unless Ansible was killed in a step before it, or left no word of what it did.
        if (current.gate && !cutOff && !agentFailure && view.error !== NO_EVENTS)
          return await finish(
            'failed',
            view.error ?? `The segment ${current.name} ended before its hosts reached the approval`,
            { ...whole, stoppedAt: current.gate },
          );
        return await ended(whole, false, decidedAgainst);
      }
      return await finish('failed', 'The flow has no segment to run next');
    } catch (e) {
      // What the database says as it goes away tells nobody what became of the run, and may name
      // where it is.
      const message =
        this.deps.queue && databaseAway(e)
          ? ansibleRan
            ? "The server's database did not answer while the run was going, so the run ended here: its output says what it did so far"
            : notBegun(
                `the server's database did not answer as ${laterPart ? 'that part' : 'the run'} was being prepared`,
                laterPart,
              )
          : e instanceof Error
            ? e.message
            : 'The run could not be prepared';
      line(`Error: ${message}`);
      say.error(
        { err: e },
        ansibleRan
          ? 'A run ended with an error of the server, after Ansible had started'
          : 'A run failed before Ansible ran',
      );
      const [outcome, error]: [Outcome, string] = why ? stoppedWhy() : ['failed', message];
      await finish(
        outcome,
        atGate && why === 'shutdown'
          ? `The ${link.local ? 'server' : 'worker'} stopped before the approval ${atGate.title} could open: what ran before it stands, and nothing after it ran`
          : error,
        atGate?.view,
      ).catch((f) => say.error({ err: f }, 'Recording the run failed'));
    } finally {
      clearInterval(heartbeat);
      clearTimeout(timeout);
      // The key file and the secret folder go, whatever ended the run.
      await cleanup?.().catch(() => undefined);
      // AFS-241: Vault tokens the run signed in with are revoked; the values are dropped.
      await secrets?.close().catch(() => undefined);
      await workdir?.release().catch(() => undefined);
      // AFS-116: the run's token ends with this turn (a run waiting for a person gets a new one).
      await link.close().catch(() => undefined);
    }
  }
}

/**
 * AFS-462: for a run that ended without Ansible's own last word (`stats`): the step whose play was
 * going. Undefined when Ansible got to its end, or wrote nothing.
 */
function unfinishedAt(
  events: string,
  routes: Parameters<typeof createSummarizer>[0],
): { step?: string } | undefined {
  const lines = events.split('\n').filter((l) => l.trim());
  if (!lines.length) return undefined;
  const last = (l: string) => {
    try {
      return (JSON.parse(l) as { event?: string }).event === 'stats';
    } catch {
      return false;
    }
  };
  if (lines.some(last)) return undefined;
  const live = createSummarizer(routes);
  for (const l of lines) live.push(l);
  const step = live.summary({ partial: true }).running;
  return step ? { step } : {};
}

/** A live segment's summary added to what the segments before it did. */
export function mergeSummaries(
  earlier: NonNullable<RunView['summary']>,
  live: NonNullable<RunView['summary']>,
): NonNullable<RunView['summary']> {
  const nodes: typeof earlier.nodes = structuredClone(earlier.nodes);
  for (const [node, ports] of Object.entries(live.nodes))
    for (const [port, hosts] of Object.entries(ports)) {
      nodes[node] ??= {};
      const into = nodes[node] as Record<string, string[]>;
      into[port] = [...new Set([...(into[port] ?? []), ...hosts])];
    }
  return {
    ...live,
    nodes,
    hosts: [...new Set([...earlier.hosts, ...live.hosts])],
    failures: [...earlier.failures, ...live.failures],
    outcome: { ...earlier.outcome, ...live.outcome },
    unreachable: [...new Set([...earlier.unreachable, ...live.unreachable])],
    // AFS-465: what the steps before did stays known: a lost run keeps this summary, and a change
    // left out of it would read as no change.
    ...withEarlier(earlier, live),
    // AFS-182: the input values the segments before recorded, and this one's so far.
    ...(earlier.inputs || live.inputs ? { inputs: mergeInputs(earlier.inputs, live.inputs) } : {}),
  };
}

type Work = NonNullable<NonNullable<RunView['summary']>['work']>;

/** The work of the segments before, and this one's after it: a later step reads as later. */
function mergeWork(a: Work, b: Work): Work {
  const ends = Object.values(a.steps)
    .flat()
    .map((g) => g.last);
  const after = ends.reduce((x, y) => Math.max(x, y), 0) + 1;
  const steps: Work['steps'] = { ...a.steps };
  for (const [id, groups] of Object.entries(b.steps))
    steps[id] = [
      ...(steps[id] ?? []),
      ...groups.map((g) => ({ ...g, first: g.first + after, last: g.last + after })),
    ];
  return { ...(a.told && b.told ? { told: true as const } : {}), steps };
}

/** The per-step facts of the segments before, beside this one's: a step runs in one segment. */
function withEarlier(
  earlier: NonNullable<RunView['summary']>,
  live: NonNullable<RunView['summary']>,
): Partial<NonNullable<RunView['summary']>> {
  const both = <T>(a: Record<string, T> | undefined, b: Record<string, T> | undefined) => ({
    ...a,
    ...b,
  });
  // Whether anything changed is known only when every segment says.
  const knows = earlier.hosts.length === 0 || (!!earlier.changed && !!live.changed);
  return {
    changed: knows ? both(earlier.changed, live.changed) : undefined,
    // AFS-505: what each step did, in order. Until a segment has said something, or when one never
    // does, there is none: the ports are read instead, which claims less.
    ...(earlier.hosts.length === 0
      ? {}
      : { work: earlier.work && live.work ? mergeWork(earlier.work, live.work) : undefined }),
    ...(earlier.exits ? { exits: both(earlier.exits, live.exits) } : {}),
    ...(earlier.skipped ? { skipped: both(earlier.skipped, live.skipped) } : {}),
    ...(earlier.timings ? { timings: both(earlier.timings, live.timings) } : {}),
    ...(earlier.problems ? { problems: both(earlier.problems, live.problems) } : {}),
  };
}

function mergeInputs(
  a: NonNullable<RunView['summary']>['inputs'],
  b: NonNullable<RunView['summary']>['inputs'],
): NonNullable<RunView['summary']>['inputs'] {
  const out: NonNullable<NonNullable<RunView['summary']>['inputs']> = { ...(a ?? {}) };
  for (const [node, byHost] of Object.entries(b ?? {})) out[node] = { ...out[node], ...byHost };
  return out;
}

/**
 * AFS-146: where each decision of an approval sends its waiting hosts, by the next step's title
 * (approvals are on the top level): what the decider and the mails name.
 */
function nextSteps(
  doc: {
    nodes: { id: string; title: string }[];
    edges?: { from: { node: string; port: string }; to: { node: string } }[];
  },
  gate: string,
): { approved?: string; rejected?: string; timeout?: string } {
  const out: Record<string, string> = {};
  for (const port of ['approved', 'rejected', 'timeout']) {
    const edge = doc.edges?.find((e) => e.from.node === gate && e.from.port === port);
    const title = edge && doc.nodes.find((n) => n.id === edge.to.node)?.title;
    if (title) out[port] = title;
  }
  return out;
}
