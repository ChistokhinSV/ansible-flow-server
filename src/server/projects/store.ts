// Workspaces and projects, as rows, and the rules about them the database cannot keep.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { Schema, SyncState } from '../db/schema';
import { lostCommitsKey, topNumberKey } from '../db/settings';
import { open, seal } from '../secrets/crypto';
import { elsewhereProblem } from '../secrets/gitBinding';
import type { MasterKey } from '../secrets/masterKey';
import { gitUrlProblem, refProblem } from './git';

export interface Workspace {
  id: string;
  key: string;
  name: string;
  description?: string;
  /** How many projects it has. */
  projects: number;
  /** AFS-28: who launched a run may decide its approvals too. */
  selfApprove: boolean;
  /** AFS-179: operators of a flow may start debug runs of it (else rw). */
  operatorsDebug: boolean;
  /** AFS-45: new operations refuse real runs without passing scenarios. */
  requireScenarios: boolean;
}

export interface Project {
  id: string;
  workspace: string;
  key: string;
  name: string;
  /** The server hosts the repository itself: it has no other source. */
  hosted: boolean;
  /** Where the repository is fetched from; absent for a hosted project. */
  gitUrl?: string;
  /** Where git clients reach the project on this server, after the server's own address. */
  gitPath: string;
  /** The credential the server signs in to the source with (its id); absent: none. */
  gitCredential?: string;
  /** The branch whose commits may run. */
  gitRef: string;
  /** The commit that branch was at when the source last answered. */
  commit?: string;
  sync: { state: SyncState; at?: string; error?: string };
  pollSeconds: number;
  /** A push hook is set up (its token is shown only when it is made). */
  hook: boolean;
  /** AFS-61: the hook can also check GitHub's signature (made since its secret is kept sealed). */
  hookSigned: boolean;
  /** AFS-79: a library: its flows' subflows are offered to every project on the server. */
  library: boolean;
  /** AFS-150: what the project is for, in a line. */
  description?: string;
  /** AFS-492: why runs of `commit` are refused: files the server has not (in the API's answers). */
  missingFiles?: string;
}

export class ProjectError extends Error {
  constructor(
    readonly code: 'taken' | 'not_found' | 'not_empty' | 'invalid',
    message: string,
    /** AFS-140: the field the problem is about, so a page shows it there. */
    readonly field?: string,
  ) {
    super(message);
    this.name = 'ProjectError';
  }

  /** For a route that does not answer it itself: a project deleted while a save waited is no 500. */
  get statusCode(): number {
    return this.code === 'not_found' ? 404 : this.code === 'invalid' ? 400 : 409;
  }
}

/** The default time between two looks at a project's source. */
export const POLL_SECONDS = 300;
/** Not more often than this: a source is someone's server. */
export const POLL_MIN_SECONDS = 30;

type Db = Kysely<Schema>;
const now = () => new Date().toISOString();

/** A short name for addresses: lower-case letters, digits and dashes. */
export function keyProblem(key: string): string | undefined {
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(key)
    ? undefined
    : 'A key is 1 to 63 lower-case letters, digits and dashes, and does not start or end with a dash';
}

const nameProblem = (name: string) =>
  name.trim().length >= 1 && name.length <= 200 ? undefined : 'A name is 1 to 200 characters';

// --- workspaces

export async function listWorkspaces(db: Db): Promise<Workspace[]> {
  const rows = await db.selectFrom('workspace').selectAll().orderBy('key').execute();
  const counts = await db
    .selectFrom('project')
    .select(['workspace_id', (eb) => eb.fn.countAll().as('n')])
    .groupBy('workspace_id')
    .execute();
  const byId = new Map(counts.map((c) => [c.workspace_id, Number(c.n)]));
  return rows.map((row) => ({
    id: row.id,
    key: row.key,
    name: row.name,
    ...(row.description ? { description: row.description } : {}),
    projects: byId.get(row.id) ?? 0,
    selfApprove: row.self_approve === 1,
    operatorsDebug: row.operators_debug === 1,
    requireScenarios: row.require_scenarios === 1,
  }));
}

export async function getWorkspace(db: Db, idOrKey: string): Promise<Workspace | undefined> {
  return (await listWorkspaces(db)).find((w) => w.id === idOrKey || w.key === idOrKey);
}

export async function createWorkspace(
  db: Db,
  input: { key: string; name: string; description?: string },
): Promise<Workspace> {
  const key = input.key.trim().toLowerCase();
  const problem = keyProblem(key) ?? nameProblem(input.name);
  if (problem) throw new ProjectError('invalid', problem);
  const at = now();
  const row = {
    id: randomUUID(),
    key,
    name: input.name.trim(),
    description: input.description?.trim() || null,
    self_approve: 0,
    operators_debug: 0,
    require_scenarios: 0,
    created_at: at,
    updated_at: at,
  };
  const done = await db
    .insertInto('workspace')
    .values(row)
    .onConflict((c) => c.column('key').doNothing())
    .executeTakeFirst();
  if (!done.numInsertedOrUpdatedRows)
    throw new ProjectError('taken', `There is a workspace ${key} already`);
  return {
    id: row.id,
    key,
    name: row.name,
    projects: 0,
    ...(row.description ? { description: row.description } : {}),
    selfApprove: false,
    operatorsDebug: false,
    requireScenarios: false,
  };
}

export async function updateWorkspace(
  db: Db,
  id: string,
  change: {
    name?: string;
    description?: string | null;
    selfApprove?: boolean;
    operatorsDebug?: boolean;
    requireScenarios?: boolean;
  },
): Promise<Workspace> {
  const problem = change.name !== undefined ? nameProblem(change.name) : undefined;
  if (problem) throw new ProjectError('invalid', problem);
  const done = await db
    .updateTable('workspace')
    .set({
      ...(change.name !== undefined ? { name: change.name.trim() } : {}),
      ...(change.description !== undefined
        ? { description: change.description?.trim() || null }
        : {}),
      ...(change.selfApprove !== undefined ? { self_approve: change.selfApprove ? 1 : 0 } : {}),
      ...(change.operatorsDebug !== undefined
        ? { operators_debug: change.operatorsDebug ? 1 : 0 }
        : {}),
      ...(change.requireScenarios !== undefined
        ? { require_scenarios: change.requireScenarios ? 1 : 0 }
        : {}),
      updated_at: now(),
    })
    .where('id', '=', id)
    .executeTakeFirst();
  const after = done.numUpdatedRows ? await getWorkspace(db, id) : undefined;
  if (!after) throw new ProjectError('not_found', 'No such workspace');
  return after;
}

/** Deletes an empty workspace. One with projects is not deleted by accident. */
export async function deleteWorkspace(db: Db, id: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const projects = await trx
      .selectFrom('project')
      .select('id')
      .where('workspace_id', '=', id)
      .limit(1)
      .execute();
    if (projects.length)
      throw new ProjectError('not_empty', 'The workspace still has projects: delete them first');
    // AFS-32: their images are on the engine; deleting an environment removes them.
    const environments = await trx
      .selectFrom('environment')
      .select('id')
      .where('workspace_id', '=', id)
      .limit(1)
      .execute();
    if (environments.length)
      throw new ProjectError(
        'not_empty',
        'The workspace still has execution environments: delete them first',
      );
    // AFS-566: a secret is not deleted by the way: which ones there are is said.
    const credentials = await trx
      .selectFrom('credential')
      .select('name')
      .where('workspace_id', '=', id)
      .orderBy('name')
      .execute();
    if (credentials.length) {
      const names = credentials.slice(0, 5).map((c) => c.name);
      const more = credentials.length - names.length;
      throw new ProjectError(
        'not_empty',
        `The workspace still has credentials: ${names.join(', ')}${more ? ` and ${more} more` : ''}. Delete them first`,
      );
    }
    // AFS-424: its inventories and their versions go with it (no project can use them now).
    const inventories = trx
      .selectFrom('workspace_inventory')
      .select('id')
      .where('workspace_id', '=', id);
    await trx
      .deleteFrom('workspace_inventory_version')
      .where('inventory_id', 'in', inventories)
      .execute();
    await trx.deleteFrom('workspace_inventory').where('workspace_id', '=', id).execute();
    await trx.deleteFrom('access_grant').where('workspace_id', '=', id).execute();
    const done = await trx.deleteFrom('workspace').where('id', '=', id).executeTakeFirst();
    if (!done.numDeletedRows) throw new ProjectError('not_found', 'No such workspace');
  });
}

// --- projects

type ProjectRow = Schema['project'];
const projectOf = (row: ProjectRow, workspaceKey: string): Project => ({
  id: row.id,
  workspace: row.workspace_id,
  key: row.key,
  name: row.name,
  hosted: row.git_url === '',
  ...(row.git_url ? { gitUrl: row.git_url } : {}),
  gitPath: `/git/${workspaceKey}/${row.key}.git`,
  ...(row.git_credential_id ? { gitCredential: row.git_credential_id } : {}),
  gitRef: row.git_ref,
  ...(row.commit_id ? { commit: row.commit_id } : {}),
  sync: {
    state: row.sync_state,
    ...(row.synced_at ? { at: row.synced_at } : {}),
    ...(row.sync_error ? { error: row.sync_error } : {}),
  },
  pollSeconds: row.poll_seconds,
  hook: row.hook_token_hash !== null,
  hookSigned: row.hook_secret_enc !== null,
  library: row.library === 1,
  ...(row.description ? { description: row.description } : {}),
});

const projectRows = (db: Db) =>
  db
    .selectFrom('project')
    .innerJoin('workspace', 'workspace.id', 'project.workspace_id')
    .selectAll('project')
    .select('workspace.key as workspace_key');

export async function listProjects(db: Db, workspaceId?: string): Promise<Project[]> {
  let query = projectRows(db).orderBy('workspace.key').orderBy('project.key');
  if (workspaceId) query = query.where('project.workspace_id', '=', workspaceId);
  return (await query.execute()).map((row) => projectOf(row, row.workspace_key));
}

export async function getProject(db: Db, id: string): Promise<Project | undefined> {
  const row = await projectRows(db).where('project.id', '=', id).executeTakeFirst();
  return row ? projectOf(row, row.workspace_key) : undefined;
}

export function pollProblem(seconds: number): string | undefined {
  return Number.isInteger(seconds) &&
    (seconds === 0 || (seconds >= POLL_MIN_SECONDS && seconds <= 86_400))
    ? undefined
    : `Look at the source every ${POLL_MIN_SECONDS} seconds to once a day, or 0 for never`;
}

export interface NewProject {
  key: string;
  name: string;
  /** The source's address. Left out: the server hosts the repository itself. */
  gitUrl?: string;
  /** The credential to sign in to the source with (its id). */
  gitCredential?: string;
  gitRef?: string;
  pollSeconds?: number;
}

export async function createProject(
  db: Db,
  workspaceId: string,
  input: NewProject,
  allowLocal: boolean,
): Promise<Project> {
  const key = input.key.trim().toLowerCase();
  const gitRef = input.gitRef?.trim() || 'main';
  const gitUrl = input.gitUrl?.trim() ?? '';
  // A hosted project has no source to look at on a timer.
  const pollSeconds = gitUrl ? (input.pollSeconds ?? POLL_SECONDS) : 0;
  // AFS-140: each problem with the field it is about.
  const problems: [string | undefined, string][] = [
    [keyProblem(key), 'key'],
    [nameProblem(input.name), 'name'],
    [gitUrl ? gitUrlProblem(gitUrl, allowLocal) : undefined, 'gitUrl'],
    [refProblem(gitRef), 'gitRef'],
    [pollProblem(pollSeconds), 'pollSeconds'],
  ];
  const [problem, field] = problems.find(([why]) => why) ?? [];
  if (problem) throw new ProjectError('invalid', problem, field);
  const workspace = await db
    .selectFrom('workspace')
    .select('key')
    .where('id', '=', workspaceId)
    .executeTakeFirst();
  if (!workspace) throw new ProjectError('not_found', 'No such workspace');
  if (input.gitCredential)
    await credentialProblem(db, input.gitCredential, workspaceId, gitUrl).then((why) => {
      if (why) throw new ProjectError('invalid', why);
    });
  const at = now();
  const row: ProjectRow = {
    id: randomUUID(),
    workspace_id: workspaceId,
    key,
    name: input.name.trim(),
    git_url: gitUrl,
    git_ref: gitRef,
    commit_id: null,
    sync_state: 'never',
    sync_error: null,
    synced_at: null,
    poll_seconds: pollSeconds,
    git_credential_id: input.gitCredential ?? null,
    hook_token_hash: null,
    hook_secret_enc: null,
    library: 0,
    description: null,
    created_at: at,
    updated_at: at,
  };
  const done = await db
    .insertInto('project')
    .values(row)
    .onConflict((c) => c.columns(['workspace_id', 'key']).doNothing())
    .executeTakeFirst();
  if (!done.numInsertedOrUpdatedRows)
    throw new ProjectError('taken', `The workspace has a project ${key} already`, 'key');
  return projectOf(row, workspace.key);
}

/**
 * Why a credential cannot be what a project signs in to its source with; undefined when it can.
 * It is one of the project's own workspace, of a kind git can use over HTTPS, for a source that
 * is reached over HTTPS.
 */
export async function credentialProblem(
  db: Db,
  credentialId: string,
  workspaceId: string,
  gitUrl: string,
): Promise<string | undefined> {
  if (!gitUrl) return 'The server hosts this project: there is no source to sign in to';
  const ssh = !/^https?:\/\//i.test(gitUrl);
  const credential = await db
    .selectFrom('credential')
    .select(['workspace_id', 'kind'])
    .where('id', '=', credentialId)
    .executeTakeFirst();
  if (!credential || credential.workspace_id !== workspaceId)
    return 'The workspace has no such credential';
  // AFS-60: an ssh source signs in with a key; an https one with a token or a login.
  if (ssh && credential.kind !== 'ssh_key')
    return 'An ssh source is signed in to with an SSH key credential';
  if (!ssh && credential.kind !== 'git_token' && credential.kind !== 'login')
    return 'An https source is signed in to with a git token or a login, not another kind of credential';
  return elsewhereProblem(db, credentialId, gitUrl);
}

export interface ProjectChange {
  name?: string;
  /** AFS-150: empty or null takes it away. */
  description?: string | null;
  gitUrl?: string;
  /** The credential for the source (its id); null takes it away. */
  gitCredential?: string | null;
  gitRef?: string;
  pollSeconds?: number;
  /** AFS-79: offer its flows' subflows to every project (administrators). */
  library?: boolean;
}

/**
 * Changes a project. A new source or branch makes what is known about the old one untrue: the
 * commit is forgotten until the next look at the source.
 */
export async function updateProject(
  db: Db,
  id: string,
  change: ProjectChange,
  allowLocal: boolean,
  /** AFS-498: says why the project cannot take its new branch or address, once all else is in order. */
  branchProblem?: (next: Project) => Promise<string | undefined>,
): Promise<Project> {
  // AFS-150: each problem with the field it is about, for the Settings form to show it there.
  const problems: [string | undefined, string][] = [
    [change.name !== undefined ? nameProblem(change.name) : undefined, 'name'],
    [
      typeof change.description === 'string' && change.description.trim().length > 1000
        ? 'A description is at most 1000 characters'
        : undefined,
      'description',
    ],
    [
      change.gitUrl !== undefined ? gitUrlProblem(change.gitUrl.trim(), allowLocal) : undefined,
      'gitUrl',
    ],
    [change.gitRef !== undefined ? refProblem(change.gitRef.trim()) : undefined, 'gitRef'],
    [change.pollSeconds !== undefined ? pollProblem(change.pollSeconds) : undefined, 'pollSeconds'],
  ];
  const problem = problems.find(([why]) => why);
  if (problem) throw new ProjectError('invalid', problem[0] as string, problem[1]);
  const current = await getProject(db, id);
  if (!current) throw new ProjectError('not_found', 'No such project');
  // The hosted repository is the only copy: pointing the project elsewhere would orphan it.
  if (current.hosted && change.gitUrl !== undefined)
    throw new ProjectError(
      'invalid',
      'The server hosts this project: it has no source to change. Move it to an external repository instead: that pushes its branches there first',
    );
  if (current.hosted && change.pollSeconds)
    throw new ProjectError('invalid', 'The server hosts this project: there is no source to ask');
  if (change.gitCredential) {
    const why = await credentialProblem(
      db,
      change.gitCredential,
      current.workspace,
      change.gitUrl?.trim() ?? current.gitUrl ?? '',
    );
    if (why) throw new ProjectError('invalid', why);
  }
  // A source now reached another way (https or ssh, AFS-60) has no use for the credential it had.
  const https = (url?: string) => /^https?:\/\//i.test(url?.trim() ?? '');
  const dropped =
    change.gitCredential === undefined &&
    change.gitUrl !== undefined &&
    https(change.gitUrl) !== https(current.gitUrl);
  // The credential stays: it goes to the new address only where it was given for that server.
  const stays = change.gitCredential === undefined && !dropped ? current.gitCredential : undefined;
  if (stays && change.gitUrl !== undefined && change.gitUrl.trim() !== current.gitUrl) {
    const why = await elsewhereProblem(db, stays, change.gitUrl.trim());
    if (why) throw new ProjectError('invalid', why, 'gitUrl');
  }
  if ((change.gitRef !== undefined || change.gitUrl !== undefined) && branchProblem) {
    const { gitCredential: before, ...rest } = current;
    const gitCredential = dropped
      ? undefined
      : change.gitCredential === undefined
        ? before
        : (change.gitCredential ?? undefined);
    const why = await branchProblem({
      ...rest,
      gitRef: change.gitRef?.trim() ?? current.gitRef,
      ...(change.gitUrl !== undefined ? { gitUrl: change.gitUrl.trim() } : {}),
      ...(gitCredential ? { gitCredential } : {}),
    });
    if (why) throw new ProjectError('invalid', why, 'gitRef');
  }
  const moved =
    change.gitUrl !== undefined ||
    change.gitRef !== undefined ||
    change.gitCredential !== undefined;
  const done = await db
    .updateTable('project')
    .set({
      ...(change.name !== undefined ? { name: change.name.trim() } : {}),
      ...(change.description !== undefined
        ? { description: change.description?.trim() || null }
        : {}),
      ...(change.gitUrl !== undefined ? { git_url: change.gitUrl.trim() } : {}),
      ...(change.gitRef !== undefined ? { git_ref: change.gitRef.trim() } : {}),
      ...(change.pollSeconds !== undefined ? { poll_seconds: change.pollSeconds } : {}),
      ...(change.library !== undefined ? { library: change.library ? 1 : 0 } : {}),
      ...(change.gitCredential !== undefined ? { git_credential_id: change.gitCredential } : {}),
      ...(dropped ? { git_credential_id: null } : {}),
      ...(moved
        ? { commit_id: null, sync_state: 'never' as const, sync_error: null, synced_at: null }
        : {}),
      updated_at: now(),
    })
    .where('id', '=', id)
    .executeTakeFirst();
  const after = done.numUpdatedRows ? await getProject(db, id) : undefined;
  if (!after) throw new ProjectError('not_found', 'No such project');
  return after;
}

/**
 * AFS-526: gives a hosted project its source, for moveSource.ts alone: the caller holds the project
 * and has read every branch of it there. The commit stays, as the source has it.
 */
export async function recordSource(
  db: Db,
  id: string,
  source: {
    gitUrl: string;
    gitCredential?: string;
    pollSeconds?: number;
    /** The source has the project's branches; false: both are empty. */
    read: boolean;
  },
): Promise<void> {
  const at = now();
  const done = await db
    .updateTable('project')
    .set({
      git_url: source.gitUrl,
      git_credential_id: source.gitCredential ?? null,
      poll_seconds: source.pollSeconds ?? POLL_SECONDS,
      sync_error: null,
      ...(source.read
        ? { sync_state: 'ok' as const, synced_at: at }
        : { sync_state: 'never' as const, synced_at: null }),
      updated_at: at,
    })
    .where('id', '=', id)
    .where('git_url', '=', '')
    .executeTakeFirst();
  if (!done.numUpdatedRows) throw new ProjectError('not_found', 'No such project on this server');
}

export async function deleteProject(db: Db, id: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const going = await trx
      .selectFrom('run')
      .select('number')
      .where('project_id', '=', id)
      .where('state', 'in', ['queued', 'running', 'waiting'])
      // AFS-45: a scenario check's job is not a run to stop: it goes with the project.
      .where('kind', '=', 'flow')
      .executeTakeFirst();
    if (going)
      throw new ProjectError(
        'not_empty',
        `Run ${going.number} of the project is still going: stop it first`,
      );
    await trx
      .deleteFrom('run_gate')
      .where('run_id', 'in', (eb) => eb.selectFrom('run').select('id').where('project_id', '=', id))
      .execute();
    // AFS-179: what debug runs' pauses showed goes with them.
    await trx
      .deleteFrom('run_debug')
      .where('run_id', 'in', (eb) => eb.selectFrom('run').select('id').where('project_id', '=', id))
      .execute();
    await trx.deleteFrom('run').where('project_id', '=', id).execute();
    await trx
      .deleteFrom('setting')
      .where('name', 'in', [topNumberKey(id), lostCommitsKey(id)])
      .execute();
    await trx.deleteFrom('scenario_check').where('project_id', '=', id).execute();
    // AFS-46: its AWX imports (what they made is in git and in its configurations).
    await trx.deleteFrom('awx_import').where('project_id', '=', id).execute();
    // AFS-250: people's watches on its flows go with it.
    await trx.deleteFrom('debug_watch').where('project_id', '=', id).execute();
    await trx.deleteFrom('dev_bundle').where('project_id', '=', id).execute();
    await trx.deleteFrom('git_push').where('project_id', '=', id).execute();
    await trx
      .deleteFrom('launch_config_credential')
      .where('config_id', 'in', (eb) =>
        eb.selectFrom('launch_config').select('id').where('project_id', '=', id),
      )
      .execute();
    await trx
      .deleteFrom('schedule')
      .where('config_id', 'in', (eb) =>
        eb.selectFrom('launch_config').select('id').where('project_id', '=', id),
      )
      .execute();
    for (const table of ['launch_grant', 'launch_token', 'launch_reply'] as const)
      await trx
        .deleteFrom(table)
        .where('config_id', 'in', (eb) =>
          eb.selectFrom('launch_config').select('id').where('project_id', '=', id),
        )
        .execute();
    await trx.deleteFrom('launch_config').where('project_id', '=', id).execute();
    await trx.deleteFrom('access_grant').where('project_id', '=', id).execute();
    const done = await trx.deleteFrom('project').where('id', '=', id).executeTakeFirst();
    if (!done.numDeletedRows) throw new ProjectError('not_found', 'No such project');
  });
}

/** Writes how a look at the source ended. */
export async function recordSync(
  db: Db,
  id: string,
  result: { commit: string } | { error: string },
): Promise<void> {
  await db
    .updateTable('project')
    .set(
      'commit' in result
        ? { commit_id: result.commit, sync_state: 'ok', sync_error: null, synced_at: now() }
        : // The commit stays: what ran before can still be read, the page says it is not fresh.
          { sync_state: 'error', sync_error: result.error.slice(0, 500), synced_at: now() },
    )
    .where('id', '=', id)
    .execute();
}

/**
 * AFS-568: the commit the server's copy of a source is at, without a word on the source: it was not
 * asked. Only while the project still names that source and branch.
 */
export async function recordCommit(db: Db, project: Project, commit: string): Promise<void> {
  await db
    .updateTable('project')
    .set({ commit_id: commit })
    .where('id', '=', project.id)
    .where('git_url', '=', project.gitUrl ?? '')
    .where('git_ref', '=', project.gitRef)
    .where('commit_id', 'is not', null)
    .execute();
}

/** The projects whose source it is time to look at again. */
export async function dueProjects(db: Db, at = new Date()): Promise<Project[]> {
  return (await listProjects(db)).filter(
    (project) =>
      project.pollSeconds > 0 &&
      !project.hosted &&
      (!project.sync.at ||
        at.getTime() - Date.parse(project.sync.at) >= project.pollSeconds * 1000),
  );
}

// --- pushes through the server

/** One branch as a push changed it. */
export interface PushedRef {
  ref: string;
  /** The commit before; absent: the push made the branch. */
  from?: string;
  /** The commit after; absent: the push deleted the branch. */
  to?: string;
}

/**
 * AFS-149: how a push came: a git client (`push`), a draft saved in the pages (`save`), files
 * changed in the pages (`files`), a branch made or deleted there (`branch`), a project started
 * from a sample or an archive (`start`).
 */
export type PushKind = 'push' | 'save' | 'files' | 'branch' | 'start';

export interface Push extends PushedRef {
  id: string;
  /** Who pushed, as the server knew them then. */
  login: string;
  /** AFS-149: their name, while they have an account. */
  name?: string;
  /** AFS-149: how it came; absent for pushes written down before 1.0.1. */
  kind?: PushKind;
  /** AFS-149: the first line of the new commit's message, when the server has it. */
  message?: string;
  at: string;
}

/** Writes down who pushed which branches. The commits keep their own authors. */
export async function recordPushes(
  db: Db,
  projectId: string,
  user: { id: string; login: string },
  refs: PushedRef[],
  kind: PushKind = 'push',
): Promise<void> {
  if (!refs.length) return;
  const at = now();
  await db
    .insertInto('git_push')
    .values(
      refs.map((ref) => ({
        id: randomUUID(),
        project_id: projectId,
        user_id: user.id,
        login: user.login,
        ref: ref.ref,
        old_commit: ref.from ?? null,
        new_commit: ref.to ?? null,
        kind,
        created_at: at,
      })),
    )
    .execute();
}

/** The project's pushes, newest first. */
export async function listPushes(db: Db, projectId: string, limit = 50): Promise<Push[]> {
  const rows = await db
    .selectFrom('git_push')
    .leftJoin('user_account', 'user_account.id', 'git_push.user_id')
    .selectAll('git_push')
    .select('user_account.name as name')
    .where('git_push.project_id', '=', projectId)
    .orderBy('git_push.created_at', 'desc')
    .orderBy('git_push.ref')
    .limit(Math.min(Math.max(limit, 1), 200))
    .execute();
  return rows.map((row) => ({
    id: row.id,
    login: row.login,
    ...(row.name ? { name: row.name } : {}),
    ...(row.kind ? { kind: row.kind as PushKind } : {}),
    ref: row.ref,
    ...(row.old_commit ? { from: row.old_commit } : {}),
    ...(row.new_commit ? { to: row.new_commit } : {}),
    at: row.created_at,
  }));
}

// --- the push hook

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');

/**
 * Makes a new token for the project's push hook and resolves with it. It is shown this once;
 * the database keeps its hash. A token made before stops working.
 */
/** AFS-61: what the hook's sealed secret is sealed for. */
const hookContext = (id: string) => `project-hook:${id}`;

/**
 * A new hook token: kept as a hash (a token sent in a header is checked against it) and, with the
 * master key, sealed too (AFS-61: GitHub signs the body with it, so the server must read it).
 */
export async function newHookToken(db: Db, id: string, key?: MasterKey): Promise<string> {
  const token = randomBytes(24).toString('base64url');
  const done = await db
    .updateTable('project')
    .set({
      hook_token_hash: hashOf(token),
      hook_secret_enc: key ? seal(key, token, hookContext(id)) : null,
      updated_at: now(),
    })
    .where('id', '=', id)
    .executeTakeFirst();
  if (!done.numUpdatedRows) throw new ProjectError('not_found', 'No such project');
  return token;
}

export async function removeHookToken(db: Db, id: string): Promise<void> {
  await db
    .updateTable('project')
    .set({ hook_token_hash: null, hook_secret_enc: null, updated_at: now() })
    .where('id', '=', id)
    .execute();
}

/** True when `token` is the one the project's hook must show. */
export async function hookTokenMatches(db: Db, id: string, token: string): Promise<boolean> {
  const row = await db
    .selectFrom('project')
    .select('hook_token_hash')
    .where('id', '=', id)
    .executeTakeFirst();
  // A project without a hook, and no project at all, compare against nothing anyone knows.
  const expected = Buffer.from(row?.hook_token_hash ?? hashOf(randomBytes(8).toString('hex')));
  return timingSafeEqual(Buffer.from(hashOf(token)), expected) && !!row?.hook_token_hash;
}

/**
 * AFS-61: true when `signature` (GitHub's `X-Hub-Signature-256`, `sha256=<hex>`) is the HMAC of
 * `body` with the project's hook secret. A project without a sealed secret, and no project at
 * all, are checked against a secret nobody knows, so the answer takes the same time.
 */
export async function hookSignatureMatches(
  db: Db,
  key: MasterKey,
  id: string,
  body: Buffer,
  signature: string,
): Promise<boolean> {
  const row = await db
    .selectFrom('project')
    .select('hook_secret_enc')
    .where('id', '=', id)
    .executeTakeFirst();
  let secret = randomBytes(24).toString('base64url');
  let known = false;
  if (row?.hook_secret_enc)
    try {
      secret = open(key, row.hook_secret_enc, hookContext(id));
      known = true;
    } catch {
      // Sealed with another key: no signature matches.
    }
  const expected = Buffer.from(
    `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
    'utf8',
  );
  const given = Buffer.from(signature, 'utf8');
  return given.length === expected.length && timingSafeEqual(given, expected) && known;
}

/** AFS-61: the hook secrets, sealed again with another key (`secrets rotate`). */
export async function resealHookSecrets(
  db: Db,
  again: (sealed: string, context: string) => string,
): Promise<number> {
  const rows = await db
    .selectFrom('project')
    .select(['id', 'hook_secret_enc'])
    .where('hook_secret_enc', 'is not', null)
    .execute();
  for (const r of rows)
    await db
      .updateTable('project')
      .set({ hook_secret_enc: again(r.hook_secret_enc as string, hookContext(r.id)) })
      .where('id', '=', r.id)
      .execute();
  return rows.length;
}
