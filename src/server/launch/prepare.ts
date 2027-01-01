// From an operation and what a person adds at launch, to exactly what would run: the
// commit, the flow, the inputs read as the flow's types, the hosts it targets. Nothing runs
// here; the answer is what a run is made from, or everything that stands in its way.

import posix from 'node:path/posix';
import { effectiveTargets } from '@ansible-flow/core/engine/targets';
import { modelOf } from '@ansible-flow/core/flow/model';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import {
  type LaunchField,
  launchFields,
  readFields,
  targetsOf,
} from '@ansible-flow/core/run/launch';
import type { FailureFilters, PointSpec } from '@ansible-flow/core/run/step';
import type { Kysely } from 'kysely';
import { hostsOf, type InventoryNames, limitedHosts } from '../actions/store';
import type { ActionField, AtMost } from '../actions/types';
import type { LaunchedThrough } from '../approvals/shapers';
import type { NobodyDecides } from '../approvals/types';
import type { Schema } from '../db/schema';
import { environmentImage } from '../environments/image';
import type { FlowError } from '../flowErrors';
import {
  INVENTORY_FILE,
  type InventoryAtLaunch,
  inventoryForLaunch,
  inventoryFs,
  modelOfText,
} from '../inventories/store';
import { commentedSources, namesIndex } from '../inventory/ansibleNames';
import { type Git, GitError, NO_BRANCH, refProblem, type TreeEntry } from '../projects/git';
import { followLinks } from '../projects/links';
import { heldWords, unseenOn } from '../projects/lost';
import { missingFiles } from '../projects/notHeld';
import { getProject } from '../projects/store';
import type { ProjectSync } from '../projects/sync';
import { VarIndexes } from '../projects/vars';
import { cutsDown, limitWithoutController } from '../runs/limit';
import type { RunQueue } from '../runs/queue';
import type { ScenarioChecks } from '../scenarios/checks';
import { approvalProblem } from './approvalPlaces';
import { type ConfigTarget, flowAt, fullCommit, type LaunchConfig, type RunMode } from './configs';
import { type Fixed, fixedFor, type NamedFile } from './fixedNames';
import { type Happens, happensOf } from './happens';
import { limitProblem, readHostList, wholeLimit } from './hostNames';
import { insideSteps } from './insideSteps';
import { flowPathAt, inventoryPathAt } from './moved';
import { askedDevices, narrowed, notAmong } from './narrowed';
import { readExact, shownNumbers } from './numbers';
import { movesDevices, NAMED_FILE, stepDevicesOf } from './reach';
import { commitReader, readInventoryVars } from './reading';
import { type SavedAt, savedAt } from './savedAt';
import type { ModuleTask } from './setters';
import type { StepDevices } from './stepDevices';
import { type TypedHosts, typedHostsOf } from './typedHosts';
import { type UnusedValue, unusedValues, unusedWords } from './unused';
import { emptyValue, givenValue, runsWhenEmpty, valueText } from './values';
import { type Assigned, type GroupBy, mergeAssigned, type WaySet } from './ways';
import {
  CONTROLLER,
  type DroppedDevice,
  ONLY_THEN,
  type PlaybookReading,
  playbookSteps,
  readPlaybook,
  wrappedDevices,
} from './wrapped';

/** The variables a credential gives a run, over an input of the same name (runs/credentials.ts). */
const SIGN_IN = /^ansible_(user|password|become_(password|method|user))$/;

/**
 * AFS-569: a word that in a limit is a pattern: every host (`all:` of a Makefile, a README's `*`),
 * or an exclusion. No host is called that, and one among the devices would change which others run.
 */
const isPattern = (n: string) =>
  /[*?[\]]|^[!&~]/.test(n) || n.split(/[:,]/).some((p) => p.trim() === 'all');

function onlyHosts(names: InventoryNames): InventoryNames {
  if (!names.hosts.some(isPattern)) return names;
  const rest = (hosts: readonly string[]) => hosts.filter((h) => !isPattern(h));
  return {
    ...names,
    hosts: rest(names.hosts),
    groups: Object.fromEntries(
      Object.entries(names.groups).map(([n, g]) => [n, { ...g, hosts: rest(g.hosts) }]),
    ),
  };
}

/** What a launch may say beyond its configuration. */
export type { TypedHosts } from './typedHosts';

export interface LaunchRequest {
  mode?: RunMode;
  /** Another branch to take the newest commit of. */
  ref?: string;
  /** One commit. */
  commit?: string;
  /** AFS-26: a dev bundle's id: its commit runs, in check mode only. */
  dev?: string;
  /** AFS-504: the values some of the texts were made of (an earlier run's): a text left as it was is its value. */
  values?: Record<string, unknown>;
  /**
   * AFS-504: only what `inputs` has is given: one missing there was not given to the earlier run
   * either, and does not take the operation's start value of today.
   */
  exact?: true;
  /**
   * The inputs as typed: text per input, read as the input's type. An empty one is given empty; an
   * empty number, or yes or no, is not given: its start value, or its default, runs.
   */
  inputs?: Record<string, string>;
  limit?: string;
  /**
   * AFS-437: run outside the publication's scope (the routes check who may, and audit it);
   * the launch itself does not read it.
   */
  engineering?: boolean;
  /**
   * AFS-396: a dev run only: the environment (its id) and the inventory (a path in the commit) it
   * runs in, in place of the configuration's.
   */
  environment?: string;
  inventory?: string;
  /**
   * The devices the run is held to: each one the launch would reach without it, else it is
   * refused. AFS-422: for a flow that wraps a playbook it also confirms a pick that only partly
   * survives the inventory and the limit.
   */
  devices?: string[];
  /** Set by a run again of chosen hosts: its file of them takes the place of the limit. */
  heldToHosts?: boolean;
  /** AFS-422: nobody is there to confirm such a pick (a signed link): it is refused. */
  unattended?: boolean;
  /**
   * AFS-568: nobody starts it by hand (a schedule, a signed link, a service account): a real run of
   * a branch whose source lost commits is held until somebody has read that. Set by the server.
   */
  automatic?: boolean;
  /**
   * AFS-426: read the operation's dynamic workspace inventory again before the run, for a device
   * just added to its source; else the run takes its newest good answer.
   */
  readInventory?: boolean;
  /**
   * AFS-427: hosts no inventory has (names or addresses), added to the operation's inventory for
   * this run in one of its groups (or under all): rw on the workspace (the route checks), check
   * runs only.
   */
  typedHosts?: TypedHosts;
  /**
   * AFS-404: set by the server from a dev bundle that names a flow of its own (a role draft's
   * check): the flow run in place of the operation's. Never taken from a request.
   */
  flowFile?: string;
  /** Unpushed work sent from VS Code (the server's own mark, as `flowFile`). */
  unpushed?: true;
}

export interface Problem {
  /** The input or setting it is about, when it is about one. */
  field?: string;
  message: string;
  /** AFS-164: a flow that cannot run: its errors, with the step each is on. */
  errors?: FlowError[];
}

/** Everything a run needs, settled. */
export interface PreparedLaunch {
  /** AFS-449: the operation's own worker targets and last resort; absent: the server's. */
  route?: { targets?: Omit<ConfigTarget, 'workerName'>[]; lastResort?: 'none' };
  /** AFS-34: launched by this schedule. */
  schedule?: string;
  /** AFS-493: who else decided what it does, and the signed link it came by. */
  through?: LaunchedThrough;
  /** AFS-175: started through a published operation: its title. */
  published?: string;
  operation: string;
  project: string;
  /** The commit that runs, and the branch it was the newest of when that is how it was found. */
  commit: string;
  ref?: string;
  flow: { file: string; key: string; name: string; version: number };
  mode: RunMode;
  inventory?: string;
  /** AFS-424: the workspace inventory it runs with (its newest version at launch). */
  workspaceInventory?: InventoryAtLaunch;
  /** AFS-427: hosts typed at launch, added to its inventory for this check run. */
  typedHosts?: TypedHosts;
  eeImage?: string;
  limit?: string;
  /** AFS-499: when the credentials and the stored secret inputs it takes were last saved. */
  saved?: SavedAt;
  /** The inputs as the flow gets them. A secret-looking one is here in full: never send this on. */
  inputs: Record<string, unknown>;
  /** The hosts and groups the flow starts on. */
  targets: string[];
  credentials: string[];
  /** AFS-26: a dev run: the bundle of unpushed work whose commit it runs. */
  dev?: string;
  /** AFS-177: run step by step (launch pages, API, MCP; never a schedule or an action). */
  step?: StepAsked;
  /**
   * AFS-422: a flow that wraps a playbook, or a launch that named its devices: the devices it runs
   * on, and what its limit file holds (the devices, and localhost when work on the controller
   * belongs to it).
   */
  devices?: string[];
  limitHosts?: string[];
  /** The launch named fewer devices than it would run on. */
  narrowed?: true;
  /** AFS-570: its commit is the one the operation is published at now, or not; absent: at none. */
  publication?: 'pinned' | 'other';
  /** A step runs on the controller: a limit of chosen devices needs localhost beside them. */
  needsController?: true;
  /** A step runs on the controller, which neither the inventory nor the launch names as a device. */
  controllerSteps?: true;
  /** AFS-463: the devices some steps reach besides those the run starts on, before any limit. */
  stepDevices?: StepDevices[];
  /** AFS-463: the hosts the limit names, when it is names and groups: it narrows `stepDevices`. */
  limitedTo?: string[];
  /** AFS-573: the counts of its form that only the run can check. */
  atMost?: AtMost[];
  /** AFS-591: what the device scope it was found inside of allows. */
  scope?: string[];
}

/** AFS-177: what a launch asks for: `{every: true}` pauses before each step, `points` at those. */
export interface StepRequest {
  every?: boolean;
  /** Node ids, or (AFS-179, ADR-0040 §6) points with a condition, a hit count or a log message. */
  points?: PointSpec[];
  /** How long a pause waits, at most the server's setting. */
  timeoutMinutes?: number;
  /** AFS-214 (ADR-0038 §1): a debug run: the debugger may look into its pauses. */
  debug?: boolean;
  /** AFS-214: pause when a host fails, before the run routes it on. */
  pauseOnFailure?: boolean;
  /** AFS-179: which failures pause a debug run (a host failed: as pauseOnFailure says). */
  failures?: FailureFilters;
}

/**
 * AFS-177: what a step-by-step run was asked for: pause before every step (`every`) or only at the
 * pause points (`points`, node ids); `timeoutS` how long a pause waits before the run stops itself.
 */
export interface StepAsked {
  every: boolean;
  points: PointSpec[];
  timeoutS: number;
  /**
   * AFS-205: who set the pause points the run has now, when someone changed them while it went
   * (their login); else they are the launcher's.
   */
  pointsBy?: string;
  /** AFS-326: their display name, where the API adds it (runs/people.ts). */
  pointsByName?: string;
  /** AFS-214: a debug run (the designer's engine reads it, ADR-0040). */
  debug?: boolean;
  /** AFS-214: pauses when a host fails. */
  pauseOnFailure?: boolean;
  /** AFS-179: a debug run's failure filters, as asked (else from pauseOnFailure). */
  failures?: FailureFilters;
}

/** AFS-305: a field, with the flow's own default (what an emptied value runs with). */
export type FormField = LaunchField & {
  flowDefault?: string;
  /** AFS-400: a secret input whose value the configuration has stored: a launch need not give it. */
  stored?: true;
};

export interface LaunchForm {
  /** AFS-570: the publication and the commit it is pinned to: who may not change the flow runs that. */
  published?: { title: string; commit: string };
  /** AFS-571: values the operation keeps that this flow has no input for: a launch is refused. */
  unused?: UnusedValue[];
  /** AFS-572: its schedules that are on and keep a value for an input the flow lost. */
  schedulesUnused?: { id: string; name: string; inputs: string[] }[];
  commit: string;
  ref?: string;
  flow: PreparedLaunch['flow'];
  mode: RunMode;
  /** The flow's inputs as a form shows them, starting with the configuration's values. */
  fields: FormField[];
  /** AFS-568: the branch's source lost commits, and nobody has read that yet: how many. */
  commitsLost?: { branch: string; count: number };
  inventory?: string;
  /** AFS-424: the workspace inventory a run gets. */
  workspaceInventory?: InventoryAtLaunch;
  eeImage?: string;
  limit?: string;
  /**
   * AFS-183: per input, where it goes in one line (the steps that read it, its default, what it
   * wins over). Only on the form route's answer.
   */
  origins?: Record<string, string>;
  /** AFS-272: the steps a run goes through when everything goes well, by title (`stepsOf`). */
  steps?: string[];
  /** AFS-272: the flow's approvals, by title, with the approvers each names (none: the default). */
  approvals?: {
    title: string;
    approvers: string[];
    /** AFS-571: nobody could decide it for a run that this person launches. */
    nobodyDecides?: NobodyDecides;
  }[];
  /** AFS-410: what the flow does to the devices, for the "What will happen" lines. */
  happens?: Happens;
  /**
   * AFS-410: some inventory source finds its hosts when it runs, so the devices are decided then.
   * Only on the form route's answer.
   */
  dynamic?: boolean;
  /**
   * AFS-569: why Ansible will not read its inventory to the end (a host range it refuses): a run
   * then ends before its first step. Only on the form route's answer.
   */
  inventoryProblem?: string;
  /**
   * AFS-401 (ADR-0042 §5): the configuration's launch form, when it has one that is on: the
   * inputs it asks, in its words. `limited`: this person may not change the flow, so only those
   * may differ from the start values. Only on the form route's answer.
   */
  launchForm?: { fields: ActionField[]; limited: boolean };
  /**
   * AFS-422: a flow that wraps a playbook: the devices it runs on, and the picked names that do
   * not run, with why (a person confirms those devices before it runs).
   */
  devices?: { run: string[]; dropped: DroppedDevice[] };
}

export type Prepared =
  | { ok: true; launch: PreparedLaunch; form: LaunchForm }
  | {
      ok: false;
      problems: Problem[];
      form?: LaunchForm;
      /**
       * AFS-45: 409 when the only thing in the way is "Real runs need passing scenarios" (the
       * flow's scenarios at this commit did not pass in Ansible); else the problems are the
       * launch's own (422). AFS-568: 409 too for a held automatic run.
       */
      status?: 409;
      /** AFS-422: the pick only partly survives: the devices are confirmed first. */
      error?: 'confirm_devices' | 'commits_lost';
    };

/** The answer's status for a launch that cannot go: 409 for scenarios, else 422. */
export const refusedStatus = (p: { status?: 409 }): 409 | 422 => p.status ?? 422;

/** The error word of a launch that cannot go. */
export const refusedError = (p: { status?: 409; error?: string }): string =>
  p.error ?? (p.status ? 'scenarios_not_passed' : 'not_ready');

export interface PrepareDeps {
  db: Kysely<Schema>;
  git: Git;
  sync: ProjectSync;
  /**
   * AFS-330: with the queue, a launch no target of whose configuration has a registered worker
   * that may run the workspace is refused (ADR-0041 §2, "No match at launch").
   */
  queue?: Pick<RunQueue, 'targetProblem'> &
    Partial<Pick<RunQueue, 'storedInputs' | 'variablesProblem'>>;
  /**
   * AFS-45: with it, a real run of a configuration that needs passing scenarios is refused
   * unless the flow's scenarios at the commit passed in Ansible (ADR-0041 §5).
   */
  scenarios?: Pick<ScenarioChecks, 'refusal'>;
  /** AFS-422: the inventory's names (a flow that wraps a playbook); else read here. */
  vars?: VarIndexes;
}

/** AFS-422: the inventory reader of callers that bring none, one per repository store. */
const ownVars = new WeakMap<Git, VarIndexes>();

/** The inventory reader of these deps: theirs, else the one of their repository store. */
export function varsFor(deps: Pick<PrepareDeps, 'git' | 'vars'>): VarIndexes {
  let vars = deps.vars ?? ownVars.get(deps.git);
  if (!vars) {
    vars = new VarIndexes(deps.git);
    ownVars.set(deps.git, vars);
  }
  return vars;
}

/** How far `stepsOf` lists: enough to see what a run does, short enough to read beside a form. */
export const STEPS_SHOWN = 12;

/**
 * AFS-272: the steps a run goes through when everything goes well, by title, from the start to an
 * end: each step's ok port, an approval's approved port. A step that branches (a decision, parallel
 * paths) is the last one listed: past it the way depends on the hosts. Top level only: a subflow is
 * one step, as the canvas shows it.
 */
export function stepsOf(doc: Pick<FlowDocument, 'nodes' | 'edges'>): string[] {
  const titles: string[] = [];
  let at = doc.nodes.find((n) => n.type === 'start');
  const seen = new Set<string>();
  while (at && titles.length < STEPS_SHOWN) {
    seen.add(at.id);
    const from: string = at.id;
    const port = at.type === 'approval' ? 'approved' : 'ok_hosts';
    const edge = doc.edges?.find((e) => e.from.node === from && e.from.port === port);
    const next = edge && doc.nodes.find((n) => n.id === edge.to.node);
    if (!next || seen.has(next.id) || next.type === 'end') break;
    // A step with no title is named by its key: an empty name reads as "A ›  › B".
    titles.push(next.title?.trim() || next.key || 'an untitled step');
    at = next;
  }
  return titles;
}

/** AFS-272: the flow's approvals, with the approvers each names: what a real run waits for. */
export const approvalsOf = (
  doc: Pick<FlowDocument, 'nodes'>,
): { title: string; approvers: string[] }[] =>
  doc.nodes.flatMap((n) => {
    if (n.type === 'approval')
      return [{ title: n.title, approvers: [...(n.approval?.approvers ?? [])] }];
    // AFS-499: one inside a subflow is said too, by its way there; a real run is refused for it.
    return approvalsOf({ nodes: n.subflow?.nodes ?? [] }).map((a) => ({
      ...a,
      title: `${n.title} › ${a.title}`,
    }));
  });

const flowOf = (doc: FlowDocument, file: string): PreparedLaunch['flow'] => ({
  file,
  key: doc.flow.key,
  name: doc.flow.name,
  version: doc.flow.version,
});

/** The newest commit of the operation's branch, as this server knows it. */
export async function branchTip(
  deps: Pick<PrepareDeps, 'db' | 'git'>,
  project: { id: string; commit?: string },
  operation: string,
): Promise<string | undefined> {
  const own = await deps.db
    .selectFrom('launch_config')
    .select('git_ref')
    .where('id', '=', operation)
    .executeTakeFirst();
  return own?.git_ref
    ? deps.git.resolve(project.id, own.git_ref).catch(() => undefined)
    : project.commit;
}

/**
 * Settles a launch. With `look`, a project that has a source is brought up to date first, so
 * "the newest commit" is the newest there is, not the newest the server happened to know.
 */
export async function prepareLaunch(
  deps: PrepareDeps,
  given: LaunchConfig,
  request: LaunchRequest = {},
  look = true,
): Promise<Prepared> {
  // AFS-404: a role draft's check runs its own one-step flow with the operation's settings.
  let config = request.flowFile ? { ...given, flowFile: request.flowFile } : given;
  const fail = (message: string, field?: string, errors?: FlowError[]): Prepared => ({
    ok: false,
    problems: [{ message, ...(field ? { field } : {}), ...(errors?.length ? { errors } : {}) }],
  });
  let project = await getProject(deps.db, config.project);
  if (!project) return fail('The project is gone');
  if (look && project.gitUrl) project = (await deps.sync.sync(project.id)) ?? project;
  // AFS-568: never an older commit than the branch the pages show; refused when that cannot be known.
  project = (await deps.sync.level(project.id)) ?? project;

  // Which commit: what the launch says, else what the configuration says, else the project's.
  if (request.ref && request.commit) return fail('Name a branch or a commit, not both', 'commit');
  const pinned = request.commit ?? (request.ref ? undefined : config.commit);
  const ref = request.ref ?? (request.commit ? undefined : config.gitRef);
  // A source that could not be read just now is said, not hidden: the run would be of an older
  // commit than the person thinks, on whichever branch. One that was read and lacks only the
  // project's own branch has the others as they are; one hosted here is its own source.
  const unread =
    project.sync.state === 'error' &&
    !(ref && (!project.gitUrl || project.sync.error?.startsWith(NO_BRANCH)))
      ? `The project's repository cannot be read: ${project.sync.error ?? 'unknown'}`
      : undefined;
  let commit: string;
  if (pinned) {
    const found = await fullCommit(deps.git, project.id, pinned);
    if ('problem' in found) return fail(found.problem, 'commit');
    commit = found.commit;
  } else if (ref) {
    const problem = refProblem(ref);
    if (problem) return fail(problem, 'ref');
    if (unread) return fail(unread);
    try {
      commit = await deps.git.resolve(project.id, ref);
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      return fail(e.message, 'ref');
    }
  } else {
    // The project's own branch.
    if (unread) return fail(unread);
    if (!project.commit) return fail('The project has no commit yet: there is nothing to run');
    commit = project.commit;
  }

  let flow = await flowAt(deps.git, project.id, commit, config.flowFile);
  // AFS-570: a commit of its own has the flow and the inventory where they were then.
  const head = pinned ? () => branchTip(deps, project, config.id) : undefined;
  if (head && 'problem' in flow && !flow.doc && !request.flowFile) {
    const was = await flowPathAt(deps.git, project.id, config.flowFile, commit, await head());
    if (was) {
      config = { ...config, flowFile: was };
      flow = await flowAt(deps.git, project.id, commit, was);
    }
  }
  if ('problem' in flow) return fail(flow.problem, 'flowFile', flow.errors);
  const mode = request.mode ?? config.mode;
  if (mode !== 'check' && mode !== 'real') return fail('A run is check or real', 'mode');
  // AFS-191: a limit given at launch, even an empty one, is the run's: empty runs without one.
  let limit = request.limit !== undefined ? request.limit.trim() || undefined : config.limit;
  const never = limit ? limitProblem(limit) : undefined;
  if (never) return fail(never, 'limit');

  // AFS-32: the environment's image now; the configuration's own image when it names none.
  let eeImage = config.eeImage;
  const environment = request.environment ?? config.environment;
  if (environment) {
    const env = await environmentImage(deps.db, environment);
    // AFS-396: one named at launch is of the project's workspace, as a configuration's must be.
    if (request.environment && env.workspace !== project.workspace)
      return fail('No such environment in this workspace', 'environment');
    if (!env.image) return fail(env.why ?? 'The environment has no image', 'environment');
    eeImage = env.image;
  }
  // AFS-424: the operation's workspace inventory, at its newest version, unless a dev run names
  // a file of the repository.
  const ownFile = request.inventory?.trim();
  const kept =
    !ownFile && config.inventoryId
      ? await inventoryForLaunch(deps.db, config.inventoryId, project.workspace)
      : undefined;
  if (!ownFile && config.inventoryId && !kept)
    return fail("The operation's workspace inventory is gone: pick another", 'inventory');
  // AFS-426: a dynamic one runs with its newest good answer; it has none until a read went well.
  if (kept?.unread) return fail(kept.unread, 'inventory');
  const workspaceInventory = kept
    ? {
        id: kept.id,
        name: kept.name,
        version: kept.version,
        ...(kept.read !== undefined ? { read: kept.read } : {}),
      }
    : undefined;
  let inventory = kept ? undefined : ownFile || config.inventory;
  if (
    inventory &&
    (inventory.length > 500 ||
      /[\n\r\0]/.test(inventory) ||
      /(^|\/)\.\.(\/|$)/.test(inventory) ||
      inventory.startsWith('/'))
  )
    return fail('An inventory is a path inside the repository', 'inventory');
  if (inventory && head && !ownFile)
    inventory =
      (await inventoryPathAt(deps.git, project.id, inventory, commit, await head())) ?? inventory;
  let inventoryNames: Promise<InventoryNames | undefined> | undefined;
  const namesOf = () => {
    inventoryNames ??= (
      kept
        ? namesIndex(inventoryFs(kept.text), { inventory: INVENTORY_FILE })
        : varsFor(deps).index(project.id, commit, { inventory: inventory ?? '' })
    ).then(onlyHosts, () => undefined);
    return inventoryNames;
  };
  const fields: FormField[] = launchFields(flow.doc, config.inputs, mode === 'check', false);
  markTargets(flow.doc, fields);
  for (const field of fields) {
    // The editor's launch dialog has it; here the text and AFS-504's rule say the same.
    delete field.value;
    const given = flow.doc.flow.inputs?.[field.name]?.default;
    if (field.secret) continue;
    if (given !== undefined) field.flowDefault = valueText(given, field.type);
    // AFS-504: the text of its value, from which the same value is read again.
    const start = config.inputs[field.name] ?? given;
    if (start !== undefined) field.text = valueText(start, field.type);
  }
  let limitUnread: string | undefined;
  if (limit) {
    const whole = wholeLimit(limit, /[\s:]/.test(limit) ? await namesOf() : undefined);
    if ('error' in whole) limitUnread = whole.error;
    else limit = whole.limit;
  }
  const steps = stepsOf(flow.doc);
  const approvals = approvalsOf(flow.doc);
  const happens = happensOf(
    flow.doc,
    await insideSteps(deps.git, project.id, commit, config.flowFile, flow.doc),
  );
  const lost = pinned ? undefined : await unseenOn(deps.db, project.id, ref ?? project.gitRef);
  const form: LaunchForm = {
    commit,
    ...(lost ? { commitsLost: { branch: lost.branch, count: lost.count } } : {}),
    ...(pinned ? {} : { ref: ref ?? project.gitRef }),
    flow: flowOf(flow.doc, config.flowFile),
    mode,
    fields,
    ...(inventory ? { inventory } : {}),
    ...(workspaceInventory ? { workspaceInventory } : {}),
    ...(eeImage ? { eeImage } : {}),
    ...(limit ? { limit } : {}),
    ...(steps.length ? { steps } : {}),
    ...(approvals.length ? { approvals } : {}),
    happens,
  };

  const problems: Problem[] = [];
  if (limitUnread) problems.push({ field: 'limit', message: limitUnread });
  // Its hosts are offered as they are written, and Ansible would find none of them.
  const refused = (await namesOf())?.refused;
  if (refused)
    problems.push({ field: 'inventory', message: `Ansible refuses the inventory: ${refused}` });
  // AFS-492: files the commit names and the server has not: a run would not notice.
  const missing = await missingFiles(deps.git, project.id, commit).catch((e) => {
    if (!(e instanceof GitError)) throw e;
    return `The files of commit ${commit.slice(0, 12)} could not be checked: ${e.message}`;
  });
  if (missing) problems.push({ message: missing });
  // AFS-499: known here, so nothing is queued that could only fail as it starts.
  const unasked = mode === 'real' ? approvalProblem(flow.doc, config.flowFile) : undefined;
  if (unasked) problems.push({ message: unasked });
  const known = new Set(fields.map((f) => f.name));
  const stored = (await deps.queue?.storedInputs?.(config.id)) ?? {};
  for (const name of Object.keys(request.inputs ?? {}))
    if (!known.has(name))
      problems.push({ field: name, message: `The flow has no input ${name.slice(0, 60)}` });
  // AFS-571: nor does the operation keep a value the flow would leave out without a word. A run
  // again has its run's inputs; a dev run tries a flow the operation is not told of yet.
  if (!request.exact) {
    const unused = unusedValues(fields, config.inputs, Object.keys(stored));
    if (unused.length) form.unused = unused;
    for (const value of request.unpushed ? [] : unused)
      if (value.why === 'gone' || !request.inputs?.[value.name]?.trim())
        problems.push({
          field: value.name,
          message: unusedWords(value, config.name, pinned ? commit : undefined),
        });
  }
  // AFS-400: a secret input the configuration has stored is the run's, unless the launch gives
  // one of its own. An input that is not secret (any more) never takes a stored value.
  for (const field of fields)
    if (field.secret && stored[field.name] !== undefined) field.stored = true;
  const typed = Object.fromEntries(
    fields.map((field) => [
      field.name,
      (field.stored ? request.inputs?.[field.name] || stored[field.name] : undefined) ??
        (runsWhenEmpty(field, request.inputs?.[field.name])
          ? field.text
          : request.inputs?.[field.name]) ??
        (request.exact && !field.secret ? '' : field.text),
    ]),
  );
  const lists = await readHostLists(fields, typed, namesOf, request.values);
  const texts = lists.texts;
  problems.push(...lists.problems);
  for (const field of fields)
    if (field.required && !texts[field.name]?.trim())
      problems.push({ field: field.name, message: `${field.name} is required` });
  const read = readFields(fields, texts);
  if ('inputs' in read) Object.assign(read.inputs, lists.inputs);
  if ('inputs' in read)
    for (const field of fields)
      if (!field.secret && field.type !== 'host_list' && field.name in read.inputs)
        read.inputs[field.name] = givenValue(
          field.type,
          texts[field.name] ?? '',
          readExact(field.type, texts[field.name] ?? '', read.inputs[field.name]),
          [
            request.values?.[field.name],
            config.inputs[field.name],
            flow.doc.flow.inputs?.[field.name]?.default,
          ],
        );
  // An empty value is a value: left out, an inventory's of the same name took its place.
  if ('inputs' in read)
    for (const field of fields) {
      if (texts[field.name]?.trim()) continue;
      const given = request.inputs?.[field.name] !== undefined;
      const start = field.secret
        ? undefined
        : (config.inputs[field.name] ?? flow.doc.flow.inputs?.[field.name]?.default);
      const empty = emptyValue(field.type);
      if (empty !== undefined && (given || (start !== undefined && !request.exact)))
        read.inputs[field.name] = empty;
      // What nobody gave is no input of the run, whatever the designer's reading makes of it: as an
      // empty one it would stand over the inventory's value.
      else if (!given && !field.stored) delete read.inputs[field.name];
    }
  if ('error' in read && !problems.some((p) => p.field === read.field))
    problems.push({ field: read.field, message: read.error });
  // AFS-427: hosts typed at launch join a named inventory: a workspace one or a file.
  let typedHosts: TypedHosts | undefined;
  if (request.typedHosts) {
    const groups = kept
      ? (await modelOfText(kept.text).catch(() => undefined))?.model.groups.map((g) => g.name)
      : undefined;
    const typed =
      !kept && !inventory
        ? { error: 'Hosts not in the inventory need an inventory the operation names' }
        : typedHostsOf(request.typedHosts, mode, groups);
    if ('error' in typed) problems.push({ field: 'typedHosts', message: typed.error });
    else typedHosts = typed;
  }
  if (inventory && !(await deps.git.exists(project.id, commit, inventory)))
    problems.push({
      field: 'inventory',
      message: `The repository has no ${inventory} at commit ${commit.slice(0, 12)}`,
    });
  if (config.credentials.length) {
    const have = await deps.db
      .selectFrom('credential')
      .select(['id', 'kind'])
      .where('id', 'in', config.credentials)
      .execute();
    if (have.length !== config.credentials.length)
      problems.push({
        field: 'credentials',
        message: 'A credential of this operation is gone',
      });
    // AFS-498: an operation saved before two were refused.
    if (have.filter((c) => c.kind === 'vault').length > 1)
      problems.push({
        field: 'credentials',
        message:
          'This operation has more than one vault password, and a run takes one: take the others out of the operation. Nothing was started.',
      });
    const unfit = await deps.queue?.variablesProblem?.(config.credentials);
    if (unfit) problems.push({ field: 'credentials', message: unfit });
  }
  const nowhere = await deps.queue?.targetProblem(config.id, project.workspace);
  if (nowhere) problems.push({ field: 'targets', message: nowhere });
  const scenarios =
    mode === 'real' && config.requireScenarios && deps.scenarios
      ? await deps.scenarios.refusal(
          project.id,
          { file: config.flowFile, name: form.flow.name },
          commit,
        )
      : undefined;
  if (problems.length || 'error' in read)
    return {
      ok: false,
      problems: scenarios
        ? [...problems, { field: 'scenarios', message: scenarios.message }]
        : problems,
      form,
    };
  if (lost && mode === 'real' && request.automatic)
    return {
      ok: false,
      problems: [{ message: heldWords(lost) }],
      form,
      status: 409,
      error: 'commits_lost',
    };
  if (scenarios)
    return {
      ok: false,
      problems: [{ field: 'scenarios', message: scenarios.message }],
      form,
      status: 409,
    };

  // AFS-422: a wrapped playbook names its own hosts: the run is held to the picked devices.
  const targets = targetsOf(flow.doc, read.inputs);
  const published = await deps.db
    .selectFrom('launch_config')
    .select(['form_scope', 'form_enabled', 'form_commit'])
    .where('id', '=', config.id)
    .executeTakeFirst();
  const scoped = !!published?.form_scope;
  const pin = published?.form_enabled ? published.form_commit : null;
  let tree: Promise<TreeEntry[]> | undefined;
  const treeOf = () => {
    tree ??= deps.git.tree(project.id, commit);
    return tree;
  };
  // Links lead where they do in the run's checkout, which is of the same commit.
  let followed: ReturnType<typeof followLinks> | undefined;
  const followedOf = async () => {
    followed ??= followLinks(deps.git, project.id, await treeOf());
    return followed;
  };
  const files = async () => (await followedOf()).tree.map((e) => e.path);
  let reader: ReturnType<typeof commitReader> | undefined;
  const readText = async (path: string) => {
    const all = await followedOf();
    reader ??= commitReader(all, project.id, commit);
    return reader(path);
  };
  let wrapped: { devices: string[]; limitHosts: string[]; narrowed?: true } | undefined;
  const asked = request.devices && askedDevices(request.devices);
  const refuseDevices = (message: string): Prepared => ({
    ok: false,
    problems: [{ field: 'devices', message }],
    form,
  });
  if (asked && 'problem' in asked) return refuseDevices(asked.problem);
  const sets: Assigned = new Map();
  const ways: WaySet[] = [];
  const stats = new Set<string>();
  const dirs = new Set<string>();
  const groupBys: GroupBy[] = [];
  const loopTexts: Assigned = new Map();
  const results: Assigned = new Map();
  const modules: ModuleTask[] = [];
  const named: NamedFile[] = [];
  const playbooks = playbookSteps(flow.doc);
  /** The inventory's variables, with those beside the playbooks. */
  const readVars = async () => {
    const cfg = kept || inventory ? undefined : await readText('ansible.cfg');
    const said = typeof cfg === 'string' ? commentedSources(cfg) : undefined;
    const got = await readInventoryVars(
      deps.git,
      project.id,
      commit,
      await treeOf(),
      kept
        ? { own: (await inventoryFs(kept.text).read(INVENTORY_FILE)) ?? '' }
        : { inventory: inventory ?? said?.[0] ?? '' },
      await namesOf(),
      [...dirs],
    );
    return said && said.length > 1
      ? {
          ...got,
          unread: [...got.unread, 'ansible.cfg has a comment behind several inventories'],
        }
      : got;
  };
  if (playbooks.length) {
    const refs = [...new Set(playbooks.map((n) => n.impl?.ref ?? ''))];
    for (const ref of refs) dirs.add(posix.dirname(posix.normalize(ref)));
    // AFS-573: a file named by a value of the inventory is read as one with a fixed name.
    let values: Promise<Fixed | undefined> | undefined;
    const fixed = () => {
      values ??= (async () => {
        const names = await namesOf();
        const own = effectiveTargets(modelOf(flow.doc)).size > 0;
        const hosts = names && !own ? hostsOf(targets.join(','), names) : undefined;
        const sure = hosts && !hosts.unknown.length && !hosts.patterns.length;
        const { defs, unread } = await readVars();
        const on = sure ? hosts.hosts : undefined;
        return unread.length ? undefined : fixedFor(names, defs, on, movesDevices(flow.doc));
      })();
      return values;
    };
    const readAll = (listed?: typeof files, more: Partial<Fixed> = {}) =>
      Promise.all(
        refs.map((ref) =>
          readPlaybook(
            readText,
            ref,
            listed,
            async () => {
              const got = await fixed();
              return got && { ...got, ...more, moves: got.moves || !!more.moves };
            },
            files,
          ),
        ),
      );
    const byName = (all: readonly PlaybookReading[]) =>
      all.some((r) => r.named?.length || r.refused.some((why) => why.endsWith(ONLY_THEN)));
    let readings = await readAll(scoped ? files : undefined);
    const beside = dirs.size;
    for (const dir of readings.flatMap((r) => [...(r.dirs ?? [])])) dirs.add(dir);
    if (dirs.size > beside && byName(readings)) {
      values = undefined;
      readings = await readAll(scoped ? files : undefined);
    }
    // Without a scope what the playbook sets is not gathered: a second look says it is only fixed.
    if (!scoped && byName(readings)) {
      const whole = await readAll(files);
      const all: Assigned = new Map();
      for (const r of whole) mergeAssigned(all, r.sets);
      const by = whole.flatMap((r) => r.groupBys ?? []);
      readings = await readAll(undefined, { sets: all, moves: by.length > 0 });
      const seen = await stepDevicesOf({
        doc: flow.doc,
        inputs: read.inputs,
        inventory: namesOf,
        read: readText,
        files,
        sets: all,
        groupBys: by,
        modules: whole.flatMap((r) => r.modules ?? []),
        named: whole.flatMap((r) => r.named ?? []),
        devices: targets,
        reading: readVars,
      });
      for (const { to, unknown } of seen)
        if (to === NAMED_FILE && unknown) readings[0]?.refused.push(unknown);
    }
    for (const r of readings) {
      mergeAssigned(sets, r.sets);
      ways.push(...(r.ways ?? []));
      for (const name of r.stats ?? []) stats.add(name);
      for (const dir of r.dirs ?? []) dirs.add(dir);
      groupBys.push(...(r.groupBys ?? []));
      mergeAssigned(loopTexts, r.loopTexts);
      mergeAssigned(results, r.results);
      modules.push(...(r.modules ?? []));
      named.push(...(r.named ?? []));
    }
    // Ansible gives a prompt nobody answers no value: a template wrote the word "None" on a device.
    // Only an extra variable answers it, and those are the flow's inputs: not a step's own variables.
    const unasked = readings
      .flatMap((r) => r.prompts ?? [])
      .find((p) => (read.inputs[p.name] ?? null) === null);
    if (unasked) {
      const own = known.has(unasked.name);
      return {
        ok: false,
        problems: [
          {
            ...(own ? { field: unasked.name } : {}),
            message: `The playbook asks for ${unasked.name} when it starts (vars_prompt, ${unasked.at}), and nobody can answer it in a run: ${own ? `give a value for ${unasked.name}` : `add an input ${unasked.name} to the flow, or a default to the prompt`}`,
          },
        ],
        form,
      };
    }
    const names = await namesOf();
    const inventoryName = kept?.name ?? inventory;
    const held = wrappedDevices({
      pick: targets,
      ...(limit ? { limit } : {}),
      ...(names ? { inventory: names } : {}),
      ...(inventoryName ? { inventoryName } : {}),
      readings,
      controllerPlays: !!config.controllerPlays,
    });
    if (!held.ok)
      return {
        ok: false,
        problems: [{ message: held.message, ...(held.field ? { field: held.field } : {}) }],
        form,
      };
    form.devices = { run: held.devices, dropped: held.dropped };
    const other = asked?.names.filter((n) => !held.devices.includes(n)) ?? [];
    // AFS-593: whose hosts were chosen by name has confirmed them; the caller holds the run to those.
    const chosen = request.heldToHosts;
    if (held.dropped.length && !chosen && (!asked || other.length || request.unattended)) {
      const not = held.dropped.map((d) => `${d.name} (${d.why})`).join(', ');
      return {
        ok: false,
        problems: [
          {
            field: 'devices',
            message: `Confirm the devices: it runs on ${held.devices.join(', ')}; not on ${not}`,
          },
        ],
        form,
        error: 'confirm_devices',
      };
    }
    if (other.length && !chosen) return refuseDevices(notAmong(other, held.devices));
    const runs = asked ? held.devices.filter((d) => asked.names.includes(d)) : held.devices;
    if (asked) form.devices = { run: runs, dropped: held.dropped };
    wrapped = {
      devices: runs,
      limitHosts: held.limit.filter((h) => runs.includes(h) || CONTROLLER.has(h)),
      ...(asked ? { narrowed: true as const } : {}),
    };
  }

  // AFS-463: the devices steps reach on their own. An operation held to a device scope has the
  // roles and task files of its steps read too: a delegation in one leaves the scope as well.
  const secret = new Set(fields.filter((f) => f.secret).map((f) => f.name));
  // What the run gets: a default stands in `read.inputs` where it applies, and an input that is not
  // there takes whatever the inventory or a role has of that name. A credential's own variables win.
  const unsaid = (n: string) => secret.has(n) || (config.credentials.length > 0 && SIGN_IN.test(n));
  const stepDevices = await stepDevicesOf({
    doc: flow.doc,
    inputs: Object.fromEntries(Object.entries(read.inputs).filter(([n]) => !unsaid(n))),
    hidden: [...Object.keys(read.inputs), ...Object.keys(stored)].filter(unsaid),
    inventory: namesOf,
    ...(scoped
      ? {
          read: readText,
          files,
          sets,
          ways,
          stats,
          groupBys,
          loopTexts,
          results,
          modules,
          devices: targets,
          named,
          reading: readVars,
        }
      : {}),
  });
  const onController = [...effectiveTargets(modelOf(flow.doc)).values()].some((t) =>
    CONTROLLER.has(t.trim()),
  );
  if (asked && !playbooks.length) {
    const names = await namesOf();
    const held = narrowed({
      names: asked.names,
      targets,
      ...(limit ? { limit } : {}),
      ...(names ? { inventory: names } : {}),
      ...(typedHosts ? { typedHosts } : {}),
      stepDevices,
      onController,
    });
    if ('problem' in held) return refuseDevices(held.problem);
    wrapped = { ...held, narrowed: true };
  }
  // AFS-571: with approvals, a limit that leaves the controller out ends the run at the first one,
  // with its first steps done. A run held to a file of hosts does not get this limit.
  if (limit && mode === 'real' && approvals.length && !wrapped && !request.heldToHosts) {
    const message = cutsDown(limit) && limitWithoutController(limit, await namesOf());
    if (message) return { ok: false, problems: [{ field: 'limit', message }], form };
  }
  // AFS-571: whether localhost has to be in a limit of chosen devices, and whether it is one.
  const isController = (h: string) => CONTROLLER.has(h);
  const works = onController || !!wrapped?.limitHosts.some(isController);
  const inv = works ? await namesOf() : undefined;
  const starts = !!inv && hostsOf(targets.join(','), inv).hosts.some(isController);
  const aside =
    works &&
    !!inv &&
    !inv.dynamic &&
    !inv.cut &&
    ![...inv.hosts, ...targets, ...(wrapped?.devices ?? []), ...(typedHosts?.hosts ?? [])].some(
      isController,
    );
  const limitNames = stepDevices.length && limit ? await namesOf() : undefined;
  const limitedTo =
    wrapped?.devices ??
    (limit && limitNames ? limitedHosts(limit, limitNames, typedHosts?.hosts) : undefined);

  const saved = await savedAt(deps.db, {
    operation: config.id,
    workspace: project.workspace,
    credentials: config.credentials,
    ...(kept ? { inventory: kept.text } : {}),
    inputs: fields.filter((f) => f.stored && !request.inputs?.[f.name]).map((f) => f.name),
  });

  return {
    ok: true,
    form,
    launch: {
      operation: config.id,
      project: project.id,
      commit,
      ...(form.ref ? { ref: form.ref } : {}),
      flow: form.flow,
      mode,
      ...(inventory ? { inventory } : {}),
      ...(workspaceInventory ? { workspaceInventory } : {}),
      ...(typedHosts ? { typedHosts } : {}),
      ...(eeImage ? { eeImage } : {}),
      ...(limit ? { limit } : {}),
      inputs: read.inputs,
      targets,
      credentials: config.credentials,
      ...(saved ? { saved } : {}),
      ...(route(config) ?? {}),
      ...(wrapped ?? {}),
      ...(pin ? { publication: pin === commit ? ('pinned' as const) : ('other' as const) } : {}),
      ...(works && !starts ? { needsController: true as const } : {}),
      ...(aside ? { controllerSteps: true as const } : {}),
      ...(stepDevices.length ? { stepDevices, ...(limitedTo ? { limitedTo } : {}) } : {}),
    },
  };
}

/**
 * AFS-449: where the operation sends its runs, as its plan says: its own targets (a worker by
 * id, or tags, with their conditions and waits) and whether the last resort is barred. Names
 * shown beside ids are left out; none of either: the server's defaults, said by leaving it out.
 */
function route(config: LaunchConfig): Pick<PreparedLaunch, 'route'> | undefined {
  const targets = (config.targets ?? []).map(({ workerName: _shown, ...t }) => t);
  if (!targets.length && config.lastResort !== 'none') return undefined;
  return {
    route: {
      ...(targets.length ? { targets } : {}),
      ...(config.lastResort === 'none' ? { lastResort: 'none' as const } : {}),
    },
  };
}

/**
 * The host lists of a launch, read name by name (`inputs`). Read as plain text by the designer's
 * reading, a device "core 01" became the group core: `texts` has a stand-in for them there. The
 * inventory is asked only where a name may be read in two ways.
 */
export async function readHostLists(
  fields: readonly LaunchField[],
  typed: Record<string, string>,
  inventory: () => Promise<InventoryNames | undefined>,
  values: Record<string, unknown> = {},
): Promise<{
  texts: Record<string, string>;
  inputs: Record<string, string[]>;
  problems: Problem[];
}> {
  const texts = { ...typed };
  const inputs: Record<string, string[]> = {};
  const problems: Problem[] = [];
  for (const field of fields) {
    const text = typed[field.name]?.trim() ?? '';
    if (field.type !== 'host_list' || field.secret || !text) continue;
    // A text made of a list (an earlier run's) is that list, whatever its text reads as.
    const own = values[field.name];
    const got = readHostList(
      Array.isArray(own) && valueText(own).trim() === text ? JSON.stringify(own) : text,
      /[\s!&]/.test(text) ? await inventory() : undefined,
    );
    if ('error' in got)
      problems.push({
        field: field.name,
        message: `${field.name}${got.error.startsWith('not ') ? ' is' : ':'} ${got.error}`,
      });
    else inputs[field.name] = got.names;
    texts[field.name] = 'error' in got || got.names.length ? 'names' : '';
  }
  return { texts, inputs, problems };
}

/** A prepared launch as an answer to a request: a secret-looking input's value is not repeated. */
export function withoutSecrets(launch: PreparedLaunch, fields: LaunchField[]): PreparedLaunch {
  const secret = new Set(fields.filter((f) => f.secret).map((f) => f.name));
  // The plan says it (`saved`), to who may see the credentials.
  const { saved: _saved, ...rest } = launch;
  return {
    ...rest,
    inputs: Object.fromEntries(
      Object.entries(launch.inputs).map(([name, value]) => [
        name,
        secret.has(name) ? '***' : shownNumbers(value),
      ]),
    ),
  };
}

/**
 * AFS-170: a flow that marks no input as its targets runs on its first host list (targetsOf):
 * that field is then the targets, and offers the inventory's groups as a marked one does.
 */
export function markTargets(doc: FlowDocument, fields: LaunchField[]): void {
  if (fields.some((f) => f.targets)) return;
  const first = Object.entries(doc.flow.inputs ?? {}).find(([, f]) => f?.type === 'host_list');
  const field = first && fields.find((f) => f.name === first[0]);
  if (field) field.targets = true;
}
