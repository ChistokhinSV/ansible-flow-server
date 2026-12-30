// Operations: a flow of a project with what a run of it needs, saved under a name,
// so launching is one choice instead of a form filled in again each time. A configuration
// names; it holds no secret (those are credentials) and no copy of the flow (that is git's).

import { randomUUID } from 'node:crypto';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { launchFields, parseInput } from '@ansible-flow/core/run/launch';
import type { Kysely, Selectable } from 'kysely';
import { changedSettings, forgetChanges, inputSettings, noteChanges } from '../approvals/shapers';
import { changedKeys } from '../audit/changes';
import { laterThan, Moved, onNewest, refuseChanged, type Was } from '../changedSince';
import type { Schema } from '../db/schema';
import { environmentImage } from '../environments/image';
import { errorsSentence, type FlowError } from '../flowErrors';
import { checkFlow } from '../flows';
import { INVENTORY_FILE, inventoryForLaunch, inventoryFs } from '../inventories/store';
import { namesIndex } from '../inventory/ansibleNames';
import { namesWithoutAccess, unknownNames } from '../notify/recipients';
import type { RunNotify, Untold } from '../notify/types';
import { type Git, refProblem, unlessClosed } from '../projects/git';
import { getProject, getWorkspace, type Project } from '../projects/store';
import { VarIndexes } from '../projects/vars';
import type { LastRun } from '../runs/cursor';
import type { WhereNow } from '../runs/targets';
import {
  CONDITIONS,
  type Condition,
  MAX_FALLBACKS,
  MAX_TAGS,
  MAX_WAIT_MINUTES,
  TAG,
  type TargetSpec,
} from '../runs/targets';
import type { CredentialKind } from '../secrets/credentials';
import { KIND_NAME } from '../secrets/kinds';
import { limitProblem, readHostList, wholeLimit } from './hostNames';
import { ROUNDED, rounded } from './numbers';
import { emptyValue, valueText } from './values';

export type RunMode = 'check' | 'real';

/**
 * AFS-330 (ADR-0041 §2): where a configuration's runs go: a worker (its id, and its name now:
 * absent when it was removed) or a set of tags; a fallback's condition and wait.
 */
export interface ConfigTarget {
  worker?: string;
  workerName?: string;
  tags?: string[];
  when?: Condition[];
  waitMinutes?: number;
}

/** A target as given: a worker by id or name, or tags. */
export interface TargetInput {
  worker?: string;
  tags?: string[];
  when?: Condition[];
  waitMinutes?: number;
}

export interface LaunchConfig {
  id: string;
  project: string;
  name: string;
  description?: string;
  /** The flow's file in the repository. */
  flowFile: string;
  /** Another branch than the project's to take the newest commit of. */
  gitRef?: string;
  /** One commit, always: the configuration is pinned. */
  commit?: string;
  /** The inventory in the repository; absent: what the repository's ansible.cfg names. */
  inventory?: string;
  /** AFS-424: a workspace inventory (its id) the runs get, in place of `inventory`. */
  inventoryId?: string;
  /** AFS-424: that inventory's name, for the pages that show the operation. */
  inventoryName?: string;
  /** The execution environment's image; absent: the server's default. */
  eeImage?: string;
  /** AFS-32: an environment of the workspace: its newest good build's image (before `eeImage`). */
  environment?: string;
  /** What a launch is unless it says otherwise: a skeleton run (`check`) or a real one. */
  mode: RunMode;
  /** Ansible's --limit, when the run is for fewer hosts than the flow targets. */
  limit?: string;
  /** Values the flow's inputs start with. Never a secret-looking input. */
  inputs: Record<string, unknown>;
  /** The credentials a run gets (ids). */
  credentials: string[];
  /** AFS-29: whom its runs tell, and when; absent: nobody. */
  notify?: RunNotify;
  /**
   * AFS-330: its targets, the main one first, then up to four fallbacks; absent: the server's
   * default worker tags.
   */
  targets?: ConfigTarget[];
  /** AFS-330: `none`: its runs only wait, never go to the server's last resort. */
  lastResort?: 'none';
  /**
   * AFS-45 (ADR-0041 §5): a real launch is refused (409) unless the commit's scenarios of the
   * flow passed in Ansible; a flow with no scenarios file does not pass.
   */
  requireScenarios?: true;
  /**
   * AFS-422: its wrapped playbooks may run plays on the controller (localhost); without it a
   * launch whose playbook has such a play is refused.
   */
  controllerPlays?: true;
  createdAt: string;
  updatedAt: string;
  /**
   * Its newest run, among the runs the person asking may see; absent when there is none. Only
   * the list and the configuration read by id say it.
   */
  lastRun?: LastRun;
  /**
   * AFS-147: read by id only: its credentials by name (in order), and its environment by name with
   * the image a launch gets now, or why it gets none.
   */
  credentialNames?: string[];
  /** AFS-572: read by id only: this server has no mail server, so nobody is told by mail. */
  noMail?: true;
  /**
   * AFS-572: read by id only: of `notify.to`, those nobody is told through now, and why. When it is
   * all of them, whose the run is is told, else the flow's operators, else the administrators.
   */
  untold?: Untold[];
  environmentInfo?: { name: string; image?: string; why?: string };
  /** AFS-147: in the list and read by id: the flow is not in the repository any more. */
  flowGone?: string;
  /** AFS-570: with `flowGone`: the commit its pinned form goes on with, which has the flow. */
  formGoesOn?: string;
  /** AFS-338: read by id only: where its runs go now, with its targets' workers as they stand. */
  where?: WhereNow;
}

export class LaunchError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'taken',
    message: string,
    /** The input or setting the message is about, for a form. */
    readonly field?: string,
    /** AFS-164: the errors of a flow that cannot run, with the step each is on. */
    readonly errors?: FlowError[],
  ) {
    super(message);
    this.name = 'LaunchError';
  }
}

export interface LaunchConfigInput {
  name: string;
  description?: string;
  flowFile: string;
  gitRef?: string | null;
  commit?: string | null;
  inventory?: string | null;
  inventoryId?: string | null;
  eeImage?: string | null;
  environment?: string | null;
  mode?: RunMode;
  limit?: string | null;
  inputs?: Record<string, unknown>;
  credentials?: string[];
  /** null: nobody is told. */
  notify?: RunNotify | null;
  /** AFS-330: null: the default worker tags. */
  targets?: TargetInput[] | null;
  /** AFS-330: `none`, or null: the server's last resort. */
  lastResort?: 'none' | null;
  /** AFS-45: real runs need passing scenarios; absent on create: the workspace's default. */
  requireScenarios?: boolean;
  /** AFS-422: its wrapped playbooks may run plays on the controller. */
  controllerPlays?: boolean;
}

/** What a change can set, all of it: `was` is compared by these. */
const SETTINGS = Object.keys({
  name: 1,
  description: 1,
  flowFile: 1,
  gitRef: 1,
  commit: 1,
  inventory: 1,
  inventoryId: 1,
  eeImage: 1,
  environment: 1,
  mode: 1,
  limit: 1,
  inputs: 1,
  credentials: 1,
  notify: 1,
  targets: 1,
  lastResort: 1,
  requireScenarios: 1,
  controllerPlays: 1,
} satisfies Record<keyof LaunchConfigInput, 1>);

type Db = Kysely<Schema>;
type Row = Selectable<Schema['launch_config']>;
const now = () => new Date().toISOString();
/** AFS-572: a change that only turns something off: its flow, broken or gone, has no say in it. */
function onlyOff(change: Partial<LaunchConfigInput>, current: LaunchConfig): boolean {
  const changed = changedKeys(change, current, change);
  return (
    changed.length > 0 &&
    changed.every((k) =>
      k === 'notify'
        ? change.notify === null
        : (k === 'requireScenarios' || k === 'controllerPlays') && change[k] === false,
    )
  );
}
const invalid = (message: string, field?: string, errors?: FlowError[]) =>
  new LaunchError('invalid', message, field, errors);
export const COMMIT = /^[0-9a-f]{40}$/;
/** AFS-140: a commit as people copy it: the 12 digits the pages show, or more, or all 40. */
export const SHORT_COMMIT = /^[0-9a-f]{7,40}$/;

/**
 * AFS-140: a commit typed in full or short, as its full id; or why it is not one of the
 * repository's commits.
 */
export async function fullCommit(
  git: Pick<Git, 'commitOf'>,
  projectId: string,
  typed: string,
): Promise<{ commit: string } | { problem: string }> {
  const asked = typed.trim().toLowerCase();
  if (!SHORT_COMMIT.test(asked))
    return { problem: 'A commit is its id: 7 to 40 hex digits, like c300821e56a6.' };
  const commit = await git.commitOf(projectId, asked).catch(unlessClosed(undefined));
  // A branch named like the digits is not taken for the commit.
  if (!commit || !COMMIT.test(commit) || !commit.startsWith(asked))
    return { problem: `The repository has no commit ${asked.slice(0, 12)}.` };
  return { commit };
}
/** The kinds of credential a run can be given; a git token is for a repository, not a run. */
const RUN_KINDS: CredentialKind[] = ['ssh_key', 'login', 'become', 'vault', 'registry', 'env'];
/**
 * A run signs in to machines one way, becomes another user one way, and has one vault password
 * (AFS-498: whatever its vault id; a second one was refused only as the run began).
 */
const ONE_EACH: CredentialKind[] = ['ssh_key', 'login', 'become', 'vault'];

/** Why a path is not one inside a repository; undefined when it is. */
export function pathProblem(path: string): string | undefined {
  return !path ||
    path.length > 500 ||
    path.startsWith('/') ||
    /[\0\n\r\\]/.test(path) ||
    path.split('/').some((part) => part === '..' || part === '')
    ? 'Not a path inside the repository'
    : undefined;
}

/** AFS-568: the server's own copy of the repository cannot give a commit its database names. */
export const commitGone = (commit: string) =>
  `This server cannot read commit ${commit.slice(0, 12)}, which its database names: the project's repository on the server lacks it, or cannot be read. That is a fault of the server, not of the flow. The project goes on from the newest commit that is there once a file is saved in it, or its source is looked at`;

/** The flow in a file at a commit, when it is one the server can run; else why not. */
export async function flowAt(
  git: Git,
  projectId: string,
  commit: string,
  file: string,
): Promise<
  | { doc: FlowDocument }
  | {
      problem: string;
      errors?: FlowError[];
      /** AFS-187: a flow that reads but has errors: what it says, for checks that need no run. */
      doc?: FlowDocument;
    }
> {
  if (pathProblem(file) || !/\.flow\.ya?ml$/i.test(file))
    return { problem: 'A flow is a file named *.flow.yaml in the repository' };
  const bytes = await git.read(projectId, commit, file).catch(unlessClosed(undefined));
  // AFS-568: nothing is known of the flow then: it must not read as deleted.
  if (!bytes && !(await git.hasCommit(projectId, commit))) return { problem: commitGone(commit) };
  if (!bytes) return { problem: `There is no flow ${file} at commit ${commit.slice(0, 12)}` };
  const { summary, doc, errors } = checkFlow(file, bytes.toString('utf8'));
  if (!summary.ok || !doc) return { problem: summary.problem ?? 'Not a flow file' };
  // AFS-164: which errors and on which steps, so the pages link to each.
  if (summary.errors > 0) return { problem: errorsSentence(summary.errors, errors), errors, doc };
  return { doc };
}

export class LaunchConfigs {
  constructor(
    private readonly db: Db,
    private readonly git: Git,
  ) {}

  private async credentialsOf(ids: string[]): Promise<Map<string, string[]>> {
    const byConfig = new Map<string, string[]>();
    if (!ids.length) return byConfig;
    const rows = await this.db
      .selectFrom('launch_config_credential')
      .selectAll()
      .where('config_id', 'in', ids)
      .orderBy('position')
      .execute();
    for (const row of rows)
      byConfig.set(row.config_id, [...(byConfig.get(row.config_id) ?? []), row.credential_id]);
    return byConfig;
  }

  /** AFS-330: the workers' names by id, for the targets that name one. */
  private async workerNames(rows: Row[]): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    if (rows.some((r) => r.targets_json))
      for (const w of await this.db.selectFrom('worker').select(['id', 'name']).execute())
        names.set(w.id, w.name);
    // AFS-424: the workspace inventories named, in the same map (random UUIDs: they never collide).
    const inventories = [...new Set(rows.flatMap((r) => (r.inventory_id ? [r.inventory_id] : [])))];
    if (inventories.length)
      for (const i of await this.db
        .selectFrom('workspace_inventory')
        .select(['id', 'name'])
        .where('id', 'in', inventories)
        .execute())
        names.set(i.id, i.name);
    return names;
  }

  private of(row: Row, credentials: string[], workers = new Map<string, string>()): LaunchConfig {
    const targets = row.targets_json ? (JSON.parse(row.targets_json) as TargetSpec[]) : undefined;
    return {
      id: row.id,
      project: row.project_id,
      name: row.name,
      ...(row.description ? { description: row.description } : {}),
      flowFile: row.flow_file,
      ...(row.git_ref ? { gitRef: row.git_ref } : {}),
      ...(row.commit_id ? { commit: row.commit_id } : {}),
      ...(row.inventory ? { inventory: row.inventory } : {}),
      ...(row.inventory_id ? { inventoryId: row.inventory_id } : {}),
      ...(row.inventory_id && workers.has(row.inventory_id)
        ? { inventoryName: workers.get(row.inventory_id) as string }
        : {}),
      ...(row.ee_image ? { eeImage: row.ee_image } : {}),
      ...(row.environment_id ? { environment: row.environment_id } : {}),
      mode: row.mode as RunMode,
      ...(row.run_limit ? { limit: row.run_limit } : {}),
      inputs: JSON.parse(row.inputs_json) as Record<string, unknown>,
      credentials,
      ...(row.notify_json ? { notify: JSON.parse(row.notify_json) as RunNotify } : {}),
      ...(targets
        ? {
            targets: targets.map((t) => {
              const name = t.worker ? workers.get(t.worker) : undefined;
              return { ...t, ...(name ? { workerName: name } : {}) };
            }),
          }
        : {}),
      ...(row.last_resort === 'none' ? { lastResort: 'none' as const } : {}),
      ...(row.require_scenarios === 1 ? { requireScenarios: true as const } : {}),
      ...(row.controller_plays === 1 ? { controllerPlays: true as const } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async list(projectId: string): Promise<LaunchConfig[]> {
    const rows = await this.db
      .selectFrom('launch_config')
      .selectAll()
      .where('project_id', '=', projectId)
      .orderBy('name')
      .execute();
    const credentials = await this.credentialsOf(rows.map((r) => r.id));
    const workers = await this.workerNames(rows);
    return rows.map((row) => this.of(row, credentials.get(row.id) ?? [], workers));
  }

  async get(id: string): Promise<LaunchConfig | undefined> {
    const row = await this.db
      .selectFrom('launch_config')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    return row
      ? this.of(row, (await this.credentialsOf([id])).get(id) ?? [], await this.workerNames([row]))
      : undefined;
  }

  /**
   * The commit a configuration, as it would be saved, runs now: its pin, else the newest of its
   * branch, else of the project's. Throws what is wrong with the branch or the pin.
   */
  private async commitFor(
    project: Project,
    gitRef: string | undefined,
    commit: string | undefined,
  ): Promise<string> {
    if (gitRef && commit) throw invalid('Name a branch or pin a commit, not both', 'commit');
    if (commit) {
      const found = await fullCommit(this.git, project.id, commit);
      if ('problem' in found) throw invalid(found.problem, 'commit');
      return found.commit;
    }
    if (gitRef) {
      const problem = refProblem(gitRef);
      if (problem) throw invalid(problem, 'gitRef');
      return this.git.resolve(project.id, gitRef).catch((e) => {
        throw invalid((e as Error).message, 'gitRef');
      });
    }
    if (!project.commit)
      throw invalid('The project has no commit yet: there is nothing to run', 'flowFile');
    return project.commit;
  }

  /** Why a limit with a blank or a colon may be one device or more: the inventory says which. */
  private async limitUnread(
    limit: string,
    project: Project,
    commit: string,
    of: { inventory?: string; inventoryId?: string },
  ): Promise<string | undefined> {
    if (!/[\s:]/.test(limit)) return undefined;
    const kept = of.inventoryId
      ? await inventoryForLaunch(this.db, of.inventoryId, project.workspace)
      : undefined;
    const names = await (kept
      ? namesIndex(inventoryFs(kept.text), { inventory: INVENTORY_FILE })
      : new VarIndexes(this.git).index(project.id, commit, { inventory: of.inventory ?? '' })
    ).catch(() => undefined);
    const whole = wholeLimit(limit, names);
    return 'error' in whole ? whole.error : undefined;
  }

  /**
   * Everything a configuration says, checked against the project as it is now. An environment
   * picked here must have an image, or a build going that will give it one (AFS-170): the launch
   * refuses it until it has one, and the configuration's page says why (AFS-147). `kept` is the
   * environment it had: kept as it is, it is not asked again (a rename is not refused for it).
   */
  private async checked(
    project: Project,
    input: LaunchConfigInput,
    kept?: string,
    current?: LaunchConfig,
  ) {
    const name = input.name.trim();
    if (name.length < 1 || name.length > 100)
      throw invalid('An operation has a name of 1 to 100 characters', 'name');
    const gitRef = input.gitRef?.trim() || undefined;
    const commit = input.commit?.trim() || undefined;
    const at = await this.commitFor(project, gitRef, commit);
    const flowFile = input.flowFile.trim();
    const flow = await flowAt(this.git, project.id, at, flowFile);
    // AFS-187: a flow that cannot run (it has errors, or is gone) refuses a launch, not a change
    // of the configuration's other settings: kept on the same flow, branch and commit, those are
    // saved. Start values are checked against the flow when it reads; when it does not, they can
    // only stay as they were.
    let doc: FlowDocument | undefined;
    if ('problem' in flow) {
      const sameFlow =
        !!current &&
        current.flowFile === flowFile &&
        current.gitRef === gitRef &&
        current.commit === (commit ? at : undefined);
      if (!sameFlow) throw invalid(flow.problem, 'flowFile', flow.errors);
      doc = flow.doc;
      if (!doc && JSON.stringify(input.inputs ?? {}) !== JSON.stringify(current.inputs))
        throw invalid(
          `Start values cannot be checked while the flow cannot be read: ${flow.problem}`,
          'inputs',
        );
    } else doc = flow.doc;

    const inventory = input.inventory?.trim() || undefined;
    const inventoryId = input.inventoryId || undefined;
    if (inventory && inventoryId)
      throw invalid(
        "Pick a file of the repository or one of the workspace's inventories, not both",
        'inventory',
      );
    if (inventoryId) {
      const kept = await this.db
        .selectFrom('workspace_inventory')
        .select('workspace_id')
        .where('id', '=', inventoryId)
        .executeTakeFirst();
      if (kept?.workspace_id !== project.workspace)
        throw invalid('No such inventory in this workspace', 'inventoryId');
    }
    if (inventory) {
      if (pathProblem(inventory)) throw invalid('Not a path inside the repository', 'inventory');
      if (!(await this.git.exists(project.id, at, inventory)))
        throw invalid(
          `The repository has no ${inventory} at commit ${at.slice(0, 12)}`,
          'inventory',
        );
    }
    const eeImage = input.eeImage?.trim() || undefined;
    if (eeImage && !/^[A-Za-z0-9][\w.\-/:@]{0,299}$/.test(eeImage))
      throw invalid('Not the name of a container image', 'eeImage');
    const environment = input.environment || undefined;
    if (environment) {
      const env = await this.db
        .selectFrom('environment')
        .select('workspace_id')
        .where('id', '=', environment)
        .executeTakeFirst();
      if (!env || env.workspace_id !== project.workspace)
        throw invalid('The workspace has no such environment', 'environment');
      if (environment !== kept) {
        const found = await environmentImage(this.db, environment);
        const going = found.image
          ? undefined
          : await this.db
              .selectFrom('environment_build')
              .select('id')
              .where('environment_id', '=', environment)
              .where('state', 'in', ['queued', 'building'])
              .executeTakeFirst();
        if (!found.image && !going)
          throw invalid(
            found.why ?? 'The environment has no image yet: build it first',
            'environment',
          );
      }
    }
    const mode = input.mode ?? 'check';
    if (mode !== 'check' && mode !== 'real') throw invalid('A run is check or real', 'mode');
    const limit = input.limit?.trim() || undefined;
    // As a launch asks. One an earlier version saved stays while nobody changes it: a rename is
    // not refused for it, its launches and schedules are, and its page says why.
    if (limit && limit !== current?.limit) {
      const problem =
        limitProblem(limit) ??
        (await this.limitUnread(limit, project, at, { inventory, inventoryId }));
      if (problem) throw invalid(problem, 'limit');
    }

    // Start values only for inputs the flow has, of the kind the input is, and never a secret.
    const inputs = input.inputs ?? {};
    const fields = new Map(
      (doc ? launchFields(doc, {}, mode === 'check') : []).map((f) => [f.name, f]),
    );
    for (const [key, value] of doc ? Object.entries(inputs) : []) {
      const field = fields.get(key);
      // AFS-571: one kept from before the flow changed does not stop a change of the other
      // settings: its launches are, and its page takes it away or moves it.
      if (
        (!field || field.secret) &&
        flowFile === current?.flowFile &&
        key in current.inputs &&
        JSON.stringify(current.inputs[key]) === JSON.stringify(value)
      )
        continue;
      if (!field) throw invalid(`The flow has no input ${key.slice(0, 60)}`, key);
      if (field.secret)
        throw invalid(
          `${key} is a secret input: it is not kept as a start value. Store it on the launch form (Store this value), use a credential, or give it at launch`,
          key,
        );
      if (rounded(value)) throw invalid(`${key}: ${ROUNDED}`, key);
      const text = valueText(value, field.type);
      // An empty start value is one: its launches are given it empty.
      if (!text.trim() && emptyValue(field.type) !== undefined) continue;
      const read =
        field.type === 'host_list' ? readHostList(text, undefined) : parseInput(field.type, text);
      if ('error' in read) throw invalid(`${key}: ${read.error}`, key);
    }

    const credentials = [...new Set(input.credentials ?? [])];
    if (credentials.length > 20) throw invalid('At most 20 credentials', 'credentials');
    if (credentials.length) {
      const rows = await this.db
        .selectFrom('credential')
        .select(['id', 'kind', 'workspace_id', 'name'])
        .where('id', 'in', credentials)
        .execute();
      const byId = new Map(rows.map((row) => [row.id, row]));
      const seen = new Set<string>();
      for (const id of credentials) {
        const row = byId.get(id);
        if (!row || row.workspace_id !== project.workspace)
          throw invalid('The workspace has no such credential', 'credentials');
        const kind = row.kind as CredentialKind;
        if (!RUN_KINDS.includes(kind))
          throw invalid(`${row.name} (${KIND_NAME[kind]}) is not for a run`, 'credentials');
        if (ONE_EACH.includes(kind) && seen.has(kind))
          throw invalid(`A run takes one ${KIND_NAME[kind]}`, 'credentials');
        seen.add(kind);
      }
    }

    // Whom its runs tell: logins and groups the server has.
    let notify: RunNotify | undefined;
    if (input.notify) {
      const to = [...new Set(input.notify.to.map((n) => n.trim()).filter(Boolean))];
      if (input.notify.when !== 'failed' && input.notify.when !== 'ended')
        throw invalid('Runs tell when they fail, or whenever they end', 'notify');
      if (to.length > 20) throw invalid('At most 20 people or groups are told', 'notify');
      // AFS-572: one it told already and that is gone since does not stop a change of the other
      // settings: the pages say so beside the name, and who is told in their place.
      const kept = new Set(current?.notify?.to.map((n) => n.toLowerCase()));
      const added = to.filter((n) => !kept.has(n.toLowerCase()));
      const unknown = await unknownNames(this.db, added);
      if (unknown.length)
        throw invalid(`No user or group ${unknown.slice(0, 3).join(', ')}`, 'notify');
      // AFS-145: a run's message says what it did: only to who may see the flow's runs.
      const outside = await namesWithoutAccess(
        this.db,
        flowFile === current?.flowFile ? added : to,
        {
          workspace: project.workspace,
          project: project.id,
          flowFile,
        },
      );
      if (outside.length)
        throw invalid(
          `${outside.slice(0, 3).join(', ')}${outside.length > 3 ? ' and others' : ''} ${outside.length === 1 ? 'has' : 'have'} no access to this flow: give a grant first, or leave them out`,
          'notify',
        );
      if (to.length) notify = { when: input.notify.when, to };
    }
    const targets = input.targets?.length
      ? await this.checkedTargets(input.targets, current)
      : undefined;
    if (input.lastResort != null && input.lastResort !== 'none')
      throw invalid('lastResort is none, or null for the server’s last resort', 'lastResort');
    return {
      name,
      description: input.description?.trim() || null,
      flow_file: flowFile,
      git_ref: gitRef ?? null,
      // AFS-140: a short commit is kept as its full id.
      commit_id: commit ? at : null,
      inventory: inventory ?? null,
      inventory_id: inventoryId ?? null,
      ee_image: eeImage ?? null,
      environment_id: environment ?? null,
      mode,
      run_limit: limit ?? null,
      inputs_json: JSON.stringify(inputs),
      notify_json: notify ? JSON.stringify(notify) : null,
      targets_json: targets ? JSON.stringify(targets) : null,
      last_resort: input.lastResort === 'none' ? 'none' : null,
      require_scenarios: input.requireScenarios ? 1 : 0,
      controller_plays: input.controllerPlays ? 1 : 0,
      credentials,
    };
  }

  /**
   * AFS-330: the targets as kept: a main one and up to four fallbacks, each one worker (named by
   * id or name; it must be registered: kept by its id, so a rename changes nothing) or 1 to 16
   * tags (no worker need have them yet: one may be registered later); a fallback's condition
   * (offline by default) and wait (5 minutes by default, 0 to 1440).
   */
  private async checkedTargets(
    given: TargetInput[],
    current?: LaunchConfig,
  ): Promise<TargetSpec[]> {
    // A worker it named already is kept, revoked or removed: such a target counts as offline.
    const kept = new Set((current?.targets ?? []).flatMap((t) => (t.worker ? [t.worker] : [])));
    if (given.length > MAX_FALLBACKS + 1)
      throw invalid(`A main target and at most ${MAX_FALLBACKS} fallbacks`, 'targets');
    const workers = await this.db
      .selectFrom('worker')
      .select(['id', 'name', 'state'])
      .where('state', '!=', 'revoked')
      .execute();
    const out: TargetSpec[] = [];
    for (const [i, t] of given.entries()) {
      const which = i === 0 ? 'The main target' : `Fallback ${i}`;
      const worker = t.worker?.trim();
      const tags = [...new Set((t.tags ?? []).map((x) => x.trim().toLowerCase()))];
      if (!!worker === tags.length > 0)
        throw invalid(`${which} is one worker or a set of tags`, 'targets');
      let place: TargetSpec;
      if (worker) {
        const found =
          workers.find((w) => w.id === worker) ??
          workers.find((w) => w.name === worker.toLowerCase());
        if (!found && !kept.has(worker))
          throw invalid(`${which}: no worker ${worker.slice(0, 64)}`, 'targets');
        place = { worker: found?.id ?? worker };
      } else {
        if (tags.length > MAX_TAGS) throw invalid(`${which}: at most ${MAX_TAGS} tags`, 'targets');
        const bad = tags.find((x) => !TAG.test(x));
        if (bad !== undefined)
          throw invalid(`${which}: "${bad.slice(0, 40)}" is not a tag`, 'targets');
        place = { tags: tags.sort() };
      }
      if (
        out.some((o) =>
          o.worker ? o.worker === place.worker : o.tags?.join() === place.tags?.join(),
        )
      )
        throw invalid(`${which} is already a target before it`, 'targets');
      if (i === 0) {
        out.push(place);
        continue;
      }
      const when = [...new Set(t.when ?? [])];
      if (when.some((w) => !(CONDITIONS as readonly string[]).includes(w)))
        throw invalid(`${which}: a condition is ${CONDITIONS.join(', ')}`, 'targets');
      const wait = t.waitMinutes ?? 5;
      if (!Number.isInteger(wait) || wait < 0 || wait > MAX_WAIT_MINUTES)
        throw invalid(`${which}: a wait is 0 to ${MAX_WAIT_MINUTES} minutes`, 'targets');
      out.push({ ...place, when: when.length ? when : ['offline'], waitMinutes: wait });
    }
    return out;
  }

  private async write(configId: string, credentials: string[], db: Db): Promise<void> {
    await db.deleteFrom('launch_config_credential').where('config_id', '=', configId).execute();
    if (credentials.length)
      await db
        .insertInto('launch_config_credential')
        .values(
          credentials.map((credential_id, position) => ({
            config_id: configId,
            credential_id,
            position,
          })),
        )
        .execute();
  }

  async create(projectId: string, input: LaunchConfigInput): Promise<LaunchConfig> {
    const project = await getProject(this.db, projectId);
    if (!project) throw new LaunchError('not_found', 'No such project');
    // AFS-45: a workspace may make "real runs need passing scenarios" the default.
    const space = await getWorkspace(this.db, project.workspace);
    const { credentials, ...columns } = await this.checked(project, {
      ...input,
      requireScenarios: input.requireScenarios ?? !!space?.requireScenarios,
    });
    const at = now();
    const id = randomUUID();
    await this.db.transaction().execute(async (trx) => {
      const done = await trx
        .insertInto('launch_config')
        .values({ id, project_id: projectId, ...columns, created_at: at, updated_at: at })
        .onConflict((c) => c.columns(['project_id', 'name']).doNothing())
        .executeTakeFirst();
      if (!done.numInsertedOrUpdatedRows)
        throw new LaunchError(
          'taken',
          `The project has an operation "${columns.name}" already`,
          'name',
        );
      await this.write(id, credentials, trx);
    });
    return (await this.get(id)) as LaunchConfig;
  }

  /** Changes a configuration: what is given replaces what was; the whole is checked again. */
  async update(
    id: string,
    change: Partial<LaunchConfigInput>,
    /** AFS-493: who changes it: they do not approve what it then runs unattended. */
    by?: { id: string; login: string },
    /** AFS-575: the settings the change was made on: refused when one is another by now. */
    was?: Was,
  ): Promise<LaunchConfig> {
    return onNewest(() => this.updateNow(id, change, by, was));
  }

  /** The whole row is written, so it must still be the one read: else `Moved`, and once more. */
  private async updateNow(
    id: string,
    change: Partial<LaunchConfigInput>,
    by?: { id: string; login: string },
    seen?: Was,
  ): Promise<LaunchConfig> {
    const current = await this.get(id);
    if (!current) throw new LaunchError('not_found', 'No such operation');
    refuseChanged(
      'The operation',
      seen,
      current,
      SETTINGS,
      (field, value) =>
        field === 'targets' && Array.isArray(value)
          ? value.map((t) => ({ ...t, workerName: undefined }))
          : value,
      // Naming one kind of inventory lets go of the other (below).
      {
        ...change,
        ...(change.inventoryId && change.inventory === undefined ? { inventory: null } : {}),
        ...(change.inventory?.trim() && change.inventoryId === undefined
          ? { inventoryId: null }
          : {}),
      },
    );
    const project = await getProject(this.db, current.project);
    if (!project) throw new LaunchError('not_found', 'No such project');
    const merged: LaunchConfigInput = {
      name: change.name ?? current.name,
      description: change.description ?? current.description,
      flowFile: change.flowFile ?? current.flowFile,
      gitRef: change.gitRef !== undefined ? change.gitRef : current.gitRef,
      commit: change.commit !== undefined ? change.commit : current.commit,
      // AFS-424: naming one kind of inventory lets go of the other.
      inventory:
        change.inventory !== undefined
          ? change.inventory
          : change.inventoryId
            ? null
            : current.inventory,
      inventoryId:
        change.inventoryId !== undefined
          ? change.inventoryId
          : change.inventory?.trim()
            ? null
            : current.inventoryId,
      eeImage: change.eeImage !== undefined ? change.eeImage : current.eeImage,
      environment: change.environment !== undefined ? change.environment : current.environment,
      mode: change.mode ?? current.mode,
      limit: change.limit !== undefined ? change.limit : current.limit,
      inputs: change.inputs ?? current.inputs,
      credentials: change.credentials ?? current.credentials,
      notify: change.notify !== undefined ? change.notify : current.notify,
      targets:
        change.targets !== undefined
          ? change.targets
          : current.targets?.map(({ workerName: _name, ...t }) => t),
      lastResort: change.lastResort !== undefined ? change.lastResort : current.lastResort,
      requireScenarios: change.requireScenarios ?? !!current.requireScenarios,
      controllerPlays: change.controllerPlays ?? !!current.controllerPlays,
    };
    const {
      credentials,
      ...columns
    }: Partial<Awaited<ReturnType<LaunchConfigs['checked']>>> & {
      credentials: string[];
    } = onlyOff(change, current)
      ? {
          credentials: current.credentials,
          ...(change.requireScenarios === false ? { require_scenarios: 0 } : {}),
          ...(change.controllerPlays === false ? { controller_plays: 0 } : {}),
          ...(change.notify === null ? { notify_json: null } : {}),
        }
      : await this.checked(project, merged, current.environment, current);
    try {
      await this.db.transaction().execute(async (trx) => {
        const was = await trx
          .selectFrom('launch_config')
          .selectAll()
          .where('id', '=', id)
          .executeTakeFirst();
        const done = await trx
          .updateTable('launch_config')
          .set({ ...columns, updated_at: laterThan(current.updatedAt) })
          .where('id', '=', id)
          .where('updated_at', '=', current.updatedAt)
          .executeTakeFirst();
        if (was && Number(done.numUpdatedRows) !== 1) throw new Moved();
        await this.write(id, credentials, trx);
        const { name: _name, description: _said, notify_json: _told, ...runs } = columns;
        const { inputs_json, ...rest } = runs;
        if (was && by)
          await noteChanges(
            trx,
            { kind: 'operation', id },
            changedSettings(
              {
                ...Object.fromEntries(Object.keys(rest).map((k) => [k, was[k as keyof Row]])),
                ...(inputs_json === undefined ? {} : inputSettings(was.inputs_json)),
                credentials: current.credentials,
              },
              {
                ...rest,
                ...(inputs_json === undefined ? {} : inputSettings(inputs_json)),
                credentials,
              },
            ),
            by,
          );
      });
    } catch (e) {
      if (/unique|duplicate/i.test(String((e as Error).message)))
        throw new LaunchError(
          'taken',
          `The project has an operation "${columns.name}" already`,
          'name',
        );
      throw e;
    }
    return (await this.get(id)) as LaunchConfig;
  }

  async delete(id: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      await trx.deleteFrom('launch_config_credential').where('config_id', '=', id).execute();
      const schedules = await trx
        .selectFrom('schedule')
        .select('id')
        .where('config_id', '=', id)
        .execute();
      await forgetChanges(
        trx,
        'schedule',
        schedules.map((s) => s.id),
      );
      await forgetChanges(trx, 'operation', [id]);
      // AFS-34: its schedules go with it.
      await trx.deleteFrom('schedule').where('config_id', '=', id).execute();
      // AFS-175: its action and who may run it go with it.
      await trx.deleteFrom('launch_grant').where('config_id', '=', id).execute();
      // AFS-176: and its signed links' tokens.
      await trx.deleteFrom('launch_token').where('config_id', '=', id).execute();
      const done = await trx.deleteFrom('launch_config').where('id', '=', id).executeTakeFirst();
      if (!done.numDeletedRows) throw new LaunchError('not_found', 'No such operation');
    });
  }
}
