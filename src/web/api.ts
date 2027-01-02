// The server's API as the pages use it. One place knows about fetch, JSON and what a refusal
// looks like; a page asks for a thing and gets it or an ApiError with words fit to show.

import type { RunView } from '@ansible-flow/core/protocol';
import type { OutputEntry } from '@ansible-flow/core/run/events';
import type {
  FailureFilters,
  InspectAnswer,
  InspectArgs,
  InspectOp,
  PointSpec,
  StepCommand,
} from '@ansible-flow/core/run/step';
import type {
  Grant,
  GrantLevel,
  GroupGrant,
  Level,
  MyAccess,
  ReachedAction,
  UserReach,
} from '../server/access/types';
import type { KeptUnused } from '../server/actions/afterSave';
import type {
  Action,
  ActionCard,
  ActionField,
  ActionForm,
  ActionGrant,
  ActionHosts,
  ActionLink,
  ActionPlaceWords,
  ActionProgress,
  ActionSettings,
  ActionToken,
  LaunchableOperation,
  PublishedStanding,
  WorkspaceAction,
  WorkspaceActionGrant,
} from '../server/actions/types';
import type { Gate, RunChanger, WaitingApproval } from '../server/approvals/types';
import type { AuditRef } from '../server/audit/refs';
import type { AuditEntry, AuditFilter } from '../server/audit/store';
import type { Directory, DirectoryInput, DirectoryTest } from '../server/auth/ldap/types';
import type {
  Provider,
  ProviderInput,
  ProviderTest,
  SignInMethods,
} from '../server/auth/oidc/types';
import type { TokenInfo } from '../server/auth/tokens';
import type { Group, User } from '../server/auth/users';
import type { ServerDefault } from '../server/environments/serverDefault';
import type {
  Environment,
  EnvironmentBuild,
  EnvironmentInput,
  EnvironmentSpec,
  FlowCheck,
} from '../server/environments/types';
import type { FlowError } from '../server/flowErrors';
import type { Inbox, InboxItem, InboxVerb } from '../server/inbox/types';
import type { LaunchConfig, LaunchConfigInput } from '../server/launch/configs';
import type { FactsReply } from '../server/launch/facts';
import type {
  LaunchForm,
  LaunchRequest,
  PreparedLaunch,
  Problem,
  StepRequest,
} from '../server/launch/prepare';
import type { StepDevices } from '../server/launch/stepDevices';
import type {
  Delivery,
  NotifySettings,
  RunNotify,
  SmtpSecurity,
  SmtpSettings,
} from '../server/notify/types';
import type { Branch } from '../server/projects/branches';
import type { FileChange, FileEntry } from '../server/projects/files';
import type { FlowList, FlowSummary } from '../server/projects/flows';
import type { LibraryProject, LibrarySubflow } from '../server/projects/library';
import type { CommitsLost, LostWaits } from '../server/projects/lostTypes';
import type { Project, Push, Workspace } from '../server/projects/store';
import type { LastRun } from '../server/runs/cursor';
import type { DebugPause } from '../server/runs/debugStore';
import type {
  HostAt,
  HostReason,
  HostSets,
  ReasonCode,
  RelaunchBody,
  RelaunchOffer,
} from '../server/runs/hostSets';
import type { Run } from '../server/runs/queue';
import type { ScenarioCheck, Verdict } from '../server/scenarios/checks';
import type { Schedule, ScheduleInput } from '../server/schedules/types';
import type { SearchHit } from '../server/search/types';
import type { Credential } from '../server/secrets/credentials';
import type {
  ProviderChoice,
  SecretProvider,
  SecretProviderInput,
  SecretRef,
} from '../server/secrets/providers/types';
import type { SettingChange, SettingsView } from '../server/settings/types';
import type { Sink, SinkInput, SinkTest } from '../server/stream/types';
import type { CertificateInfo, CertificateState } from '../server/tls/types';
import { answerWords } from './answer';
import { ask } from './confirm';
import { BOM, utf8Text } from './fileText';
import { personFetch, personShown } from './person';
import { START_UNKNOWN, startOnce } from './startOnce';

/** Where a list of runs goes on after a run: what `before` takes for the next page. */
export { runCursor } from '../server/runs/cursor';
export type {
  Action,
  ActionCard,
  ActionField,
  ActionForm,
  ActionGrant,
  ActionHosts,
  ActionLink,
  ActionPlaceWords,
  ActionProgress,
  ActionSettings,
  ActionToken,
  AuditEntry,
  AuditFilter,
  Branch,
  CertificateInfo,
  CertificateState,
  Credential,
  Delivery,
  Environment,
  EnvironmentBuild,
  EnvironmentInput,
  EnvironmentSpec,
  FileChange,
  FileEntry,
  FlowCheck,
  FlowList,
  FlowSummary,
  Gate,
  Grant,
  GrantLevel,
  Group,
  GroupGrant,
  HostAt,
  HostReason,
  HostSets,
  Inbox,
  InboxItem,
  InboxVerb,
  LastRun,
  LaunchableOperation,
  LaunchConfig,
  LaunchConfigInput,
  LaunchForm,
  LaunchRequest,
  Level,
  LibrarySubflow,
  MyAccess,
  NotifySettings,
  PreparedLaunch,
  Problem,
  Project,
  Push,
  ReachedAction,
  ReasonCode,
  RelaunchBody,
  RelaunchOffer,
  Run,
  RunNotify,
  Schedule,
  ScheduleInput,
  SearchHit,
  ServerDefault,
  Sink,
  SinkInput,
  SinkTest,
  SmtpSecurity,
  SmtpSettings,
  TokenInfo,
  User,
  UserReach,
  WaitingApproval,
  Workspace,
  WorkspaceAction,
};

/** What a check of a launch answers: what would run. */
export interface LaunchCheck {
  launch: PreparedLaunch;
  form: LaunchForm;
  /** AFS-436: the facts it would run with, and their fingerprint to launch with. */
  plan: Record<string, unknown> & { stepDevices?: StepDevices[] };
  expect: string;
}

/** AFS-595: what a check of a run again answers: its plan, and the devices it starts on now. */
export interface RelaunchCheck {
  plan: { stepDevices?: StepDevices[] };
  expect: string;
  devices?: string[];
  /** Those of them the run was not for. */
  added?: string[];
}

/** AFS-575: the settings a change was made on, as they were read (null: not set). */
export type OnWas = { was?: Record<string, unknown> };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** The rest of the refusal: the field it is about, the problems of a launch. */
    readonly details: {
      field?: string;
      problems?: Problem[];
      form?: LaunchForm;
      /** AFS-76: a Save the branch's changes stand in the way of. */
      conflicts?: { id: string; label: string; draft?: string | null; branch?: string | null }[];
      /** AFS-78: the files the branch changed since a change set began. */
      files?: string[];
      /** AFS-232: with `files`, the branch's commit when the change set was refused. */
      head?: string;
      /** AFS-164: the errors of a flow that cannot run, with the step each is on. */
      errors?: FlowError[];
      /** AFS-207: the run a refused action run would repeat (the same values a moment ago). */
      run?: { id: string; number: number; progress: string };
      /** AFS-436: the plan as it is now, when the one shown changed (`plan_changed`). */
      plan?: Record<string, unknown>;
      /** AFS-575: what somebody else changed since (`changed_since`), as it is now. */
      now?: Record<string, unknown>;
      /** AFS-568: what a new address has not (`commits_lost`). */
      lost?: (Pick<CommitsLost, 'branch' | 'count' | 'commits' | 'from'> & {
        /** AFS-606: what a yes to this one is sent back as. */
        accept: string;
      })[];
    } = {},
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Called when the server says the session is gone, so the app can show sign-in. */
/** Nothing came back: what was asked may have been done. */
export const NO_ANSWER = 'The server does not answer. Check your connection.';

let onSignedOut: () => void = () => undefined;
export const setSignedOutHandler = (handler: () => void) => {
  onSignedOut = handler;
};

/** The lists of projects being asked for, by workspace, until they are answered. */
const projectsAsked = new Map<string, Promise<Project[]>>();

export async function call<T>(
  method: string,
  path: string,
  body?: unknown,
  extra?: Record<string, string>,
): Promise<T> {
  let reply: Response;
  try {
    reply = await request(method, path, body, extra);
  } catch {
    throw new ApiError(
      0,
      'unreachable',
      // AFS-575: a change may have been made all the same. A POST may only ask: it says its own.
      /^(PATCH|PUT|DELETE)$/.test(method)
        ? 'The server did not answer: it is not known whether this was done. Check your connection, and look before you do it again.'
        : NO_ANSWER,
    );
  }
  if (reply.status === 204) return undefined as T;
  const data = await reply.json().catch(() => undefined);
  if (reply.ok) return data as T;
  throw refusal(reply.status, data, path);
}

/** Makes sent from this page whose answer was lost, by address and name. */
const unansweredMakes = new Set<string>();

/**
 * AFS-575: makes something (a schedule, a credential). With the answer lost it may be there already:
 * the page says that it does not know, and asks before the same is sent a second time.
 */
export async function create<T>(path: string, input: unknown): Promise<T> {
  const of = input as { name?: string; login?: string; key?: string };
  const make = `${personShown() ?? ''} ${path} ${of.name ?? of.login ?? of.key ?? JSON.stringify(input)}`;
  if (
    unansweredMakes.has(make) &&
    !(await ask(
      'The server did not answer the last time, so this may have been added already: look at the list first. Add it again?',
      { yes: 'Add it again', cancelFirst: true },
    ))
  )
    throw new ApiError(0, 'not_sent', 'Not added again.');
  try {
    const made = await call<T>('POST', path, input);
    unansweredMakes.delete(make);
    return made;
  } catch (e) {
    if (!(e instanceof ApiError) || !answerLost(e)) throw e;
    unansweredMakes.add(make);
    throw new ApiError(
      e.status,
      'unreachable',
      'The server did not answer: it is not known whether this was added. Look at the list before you add it again.',
    );
  }
}

/** No answer of the server itself: none at all, or a proxy's for a server it did not reach. */
export const answerLost = (e: unknown): boolean =>
  e instanceof ApiError && (e.code === 'unreachable' || (e.status >= 500 && e.code === 'error'));

/**
 * AFS-575: starts a run (a POST that takes an Idempotency-Key), once: see startOnce.ts. `again`: the
 * body of another run, when the person asks for one.
 */
async function start<T>(
  path: string,
  signal: AbortSignal,
  body?: unknown,
  again?: unknown,
): Promise<T> {
  const answer = await startOnce(
    path,
    body,
    async (given, key, end) => {
      const reply = await request('POST', path, given, { 'idempotency-key': key }, end).catch(
        () => undefined,
      );
      return (
        reply && {
          ok: reply.ok,
          status: reply.status,
          data: await reply.json().catch(() => undefined),
          replayed: reply.headers?.get('idempotent-replayed') === 'true',
        }
      );
    },
    { signal, ...(again === undefined ? {} : { again }) },
  );
  if (!answer) throw new ApiError(0, 'start_unknown', START_UNKNOWN);
  if (answer.ok) return answer.data as T;
  throw refusal(answer.status, answer.data as Refused, path);
}

const request = (
  method: string,
  path: string,
  body?: unknown,
  extra?: Record<string, string>,
  signal?: AbortSignal,
): Promise<Response> =>
  // AFS-454: an address of no API version (/api/meta) goes as it is.
  personFetch(path.startsWith('/api/') ? path : `/api/v2${path}`, {
    method,
    credentials: 'same-origin',
    ...(signal ? { signal } : {}),
    // AFS-58: a file (an archive) goes as it is, typed by its name.
    headers:
      body === undefined
        ? { ...extra }
        : {
            ...extra,
            'content-type':
              body instanceof Blob
                ? /\.zip$/i.test((body as File).name ?? '')
                  ? 'application/zip'
                  : 'application/gzip'
                : 'application/json',
          },
    ...(body === undefined ? {} : { body: body instanceof Blob ? body : JSON.stringify(body) }),
  });

// biome-ignore lint/suspicious/noExplicitAny: a refusal's body, each part looked at before use
type Refused = any;

/** What the server refused, as the pages take it. */
function refusal(status: number, data: Refused, path: string): ApiError {
  // A session that ended while the page was open; not the answer to a wrong password.
  if (status === 401 && path !== '/session') onSignedOut();
  return new ApiError(status, data?.error ?? 'error', data?.message ?? answerWords(status), {
    ...(typeof data?.field === 'string' ? { field: data.field } : {}),
    ...(Array.isArray(data?.problems) ? { problems: data.problems } : {}),
    ...(data?.form ? { form: data.form } : {}),
    ...(Array.isArray(data?.conflicts) ? { conflicts: data.conflicts } : {}),
    ...(Array.isArray(data?.files) ? { files: data.files } : {}),
    ...(typeof data?.head === 'string' ? { head: data.head } : {}),
    ...(Array.isArray(data?.errors) ? { errors: data.errors } : {}),
    ...(typeof data?.run?.id === 'string' ? { run: data.run } : {}),
    ...(data?.plan && typeof data.plan === 'object' ? { plan: data.plan } : {}),
    ...(data?.now && typeof data.now === 'object' ? { now: data.now } : {}),
    ...(Array.isArray(data?.lost) ? { lost: data.lost } : {}),
  });
}

/** The part of a flow the pages read: its nodes, with shared subflows' sources (AFS-79). */
export interface FlowNodeLike {
  id: string;
  key: string;
  title: string;
  type?: string;
  ref?: { from: string; version: number; commit?: string };
  subflow?: { nodes?: FlowNodeLike[] };
}
export interface FlowDocLike {
  nodes?: FlowNodeLike[];
}

export interface Meta {
  name: string;
  version: string;
  designer?: { version: string };
  /** AFS-419: how much HTML summaries may use (the server's AFS_SUMMARY_HTML). */
  summaryHtml?: 'safe' | 'trusted';
}
export type NewToken = TokenInfo & { token: string };

/** A filter as the query of an address. */
const queryOf = (filter: object) =>
  new URLSearchParams(
    Object.entries(filter)
      .filter(([, v]) => v !== undefined && v !== '')
      .map(([k, v]) => [k, String(v)]),
  ).toString();

/** Where the audit log is taken away from, with a filter, as CSV or JSON. */
export const auditExport = (filter: AuditFilter & { format: 'csv' | 'json' }) =>
  `/api/v2/audit/export?${queryOf(filter)}`;

/** AFS-45: a flow's scenarios at a commit (GET /projects/:id/scenarios). */
export interface FlowScenarios {
  flow: string;
  commit: string;
  branch?: string;
  hasScenarios: boolean;
  verdict: Verdict;
  /** "passed 5 of 5", "1 of 5 failed (Rollback on sw-edge-02)", "not checked yet". */
  words: string;
  check?: ScenarioCheck;
  /** The scenarios of a flow not checked at this commit. */
  names?: string[];
  /** Asked with `text`: the scenarios file as written. */
  text?: string;
}

/** AFS-45: one commit of a flow's scenario history, with its verdict. */
export interface ScenarioCommit {
  commit: string;
  /** The branch's newest commit, checked though it changed neither file. */
  head?: true;
  author?: string;
  at?: string;
  subject?: string;
  files?: string[];
  verdict: Verdict;
  state?: ScenarioCheck['state'];
  passed?: number;
  total?: number;
  sameAs?: string;
  /** The first scenario that failed. */
  failed?: string;
}

/** AFS-45: a flow's verdict at a commit, as the History page marks it. */
export interface ScenarioMark {
  flow: string;
  verdict: Verdict;
  state: ScenarioCheck['state'];
  passed: number;
  total: number;
  sameAs?: string;
}

/** What the person asking may do in a project (GET /projects/:id/access). */
/** AFS-409: the page one lands on. */
export type Home = 'inbox' | 'operations';
/** AFS-409: one's own choices, kept on the server. */
export interface Preferences {
  home?: Home;
  favourites: string[];
}

export interface ProjectAccess {
  admin: boolean;
  workspace: Level | null;
  approve: boolean;
  /** AFS-397: may change and delete the project, and the workspace's credentials. */
  manage?: boolean;
  flows: Record<string, Level | null>;
  /**
   * AFS-206: their grants here are on some flows only (no level on the workspace): the pages show
   * those flows and their runs, nothing else of the project.
   */
  flowOnly?: boolean;
  /** AFS-179: operators of the workspace may start debug runs (else rw on the flow). */
  operatorsDebug?: boolean;
}

/** Who can do what in a workspace, as their grants come out. */
export interface WhoCan {
  user: { id: string; login: string; name: string };
  admin: boolean;
  disabled: boolean;
  service: boolean;
  workspace: Level | null;
  approve: boolean;
  /** AFS-397: manages the workspace's projects and credentials. */
  manage?: boolean;
  flows: { project: string; projectId: string; file: string; level: Level | null }[];
  /** AFS-206: the actions an action grant lets them run. */
  published: ReachedAction[];
  through: string[];
}

/** What a list of runs is narrowed to. */
export interface RunsFilter {
  state?: string;
  /** AFS-274: a workspace's key: its runs. */
  workspace?: string;
  project?: string;
  flow?: string;
  /** An operation's id: its runs. */
  operation?: string;
  /** A login: the runs that person asked for. */
  by?: string;
  /** AFS-147: words in the flow's or configuration's name, a login, or a run's number. */
  q?: string;
  /** AFS-356: runs made at or after this time. */
  since?: string;
  limit?: number;
  /** The next page: `runCursor` of the last run shown (a time, a run's `createdAt`, works too). */
  before?: string;
}

/**
 * AFS-289: a workspace made or deleted here: the menu's workspace switcher reads its list again
 * (it read it again only for a workspace it did not know, so a deleted one stayed in it).
 */
export const WORKSPACES_CHANGED = 'afs-workspaces-changed';
const workspacesChanged = <T>(answer: T): T => {
  window.dispatchEvent(new Event(WORKSPACES_CHANGED));
  return answer;
};
/** AFS-299: items were marked read: the menu's count reads the inbox again. */
export const INBOX_CHANGED = 'afs-inbox-changed';
const inboxChanged = <T>(answer: T): T => {
  window.dispatchEvent(new Event(INBOX_CHANGED));
  return answer;
};

export const api = {
  // AFS-454: what a server is and speaks is read at the version-free address (ADR-0044).
  meta: () => call<Meta>('GET', '/api/meta'),
  setupNeeded: () => call<{ needed: boolean }>('GET', '/setup'),
  setup: (input: { code: string; login: string; name: string; password: string }) =>
    call<User>('POST', '/setup', input),
  /**
   * Who is signed in; undefined: nobody. AFS-144: asked as optional, so the server answers 204
   * rather than 401 and a signed-out visit logs no error in the browser's console.
   */
  me: () => call<User | undefined>('GET', '/session', undefined, { 'x-afs-session': 'optional' }),
  signIn: (login: string, password: string) => call<User>('POST', '/session', { login, password }),
  signOut: () => call<void>('DELETE', '/session'),
  /** AFS-104: your own password; your other sessions end. */
  changePassword: (current: string, password: string) =>
    call<void>('PUT', '/session/password', { current, password }),
  changeMe: (input: { name?: string; email?: string | null; webhookUrl?: string | null }) =>
    call<User>('PATCH', '/session', input),

  workspaces: () => call<Workspace[]>('GET', '/workspaces'),
  /** AFS-32: with the caller's own level on it. */
  workspace: (key: string) =>
    call<Workspace & { level?: Level | 'admin' | null; manage?: boolean }>(
      'GET',
      `/workspaces/${encodeURIComponent(key)}`,
    ),
  addWorkspace: (input: { key: string; name: string; description?: string }) =>
    create<Workspace>('/workspaces', input).then(workspacesChanged),
  projects: (workspace: string) => {
    // AFS-195: a page and its breadcrumb ask at the same moment: one request, one answer (and
    // one refusal in the console for a project not shared).
    let asked = projectsAsked.get(workspace);
    if (!asked) {
      asked = call<Project[]>('GET', `/workspaces/${encodeURIComponent(workspace)}/projects`);
      projectsAsked.set(workspace, asked);
      const done = () => projectsAsked.delete(workspace);
      asked.then(done, done);
    }
    return asked;
  },
  /** AFS-171: a repository's address read before a project mirrors it (nothing is kept). */
  checkSource: (workspace: string, input: { gitUrl: string; gitCredential?: string }) =>
    call<{ ok: boolean; message?: string; branches?: string[] }>(
      'POST',
      `/workspaces/${workspace}/projects/check`,
      input,
    ),
  addProject: (
    workspace: string,
    input: {
      key: string;
      name: string;
      gitUrl?: string;
      gitRef?: string;
      gitCredential?: string;
      sample?: string;
    },
  ) => create<Project>(`/workspaces/${encodeURIComponent(workspace)}/projects`, input),
  /** AFS-58: the sample projects a hosted project can start from. */
  samples: () => call<{ key: string; name: string; description: string }[]>('GET', '/samples'),
  /** AFS-58: an empty hosted project's first commit: a sample, or an archive (zip, tar.gz). */
  startProject: (id: string, from: { sample: string } | File) =>
    call<Project>('POST', `/projects/${id}/start`, from),
  /** `gitCredential: null`: the source is read without signing in. */
  changeProject: (
    id: string,
    input: {
      gitCredential?: string | null;
      gitRef?: string;
      gitUrl?: string;
      name?: string;
      description?: string | null;
      /** AFS-568: the new address has not these (their `from`), and that is known. */
      acceptLostCommits?: string[];
    },
  ) => call<Project>('PATCH', `/projects/${id}`, input),
  /** AFS-526: pushes a hosted project's branches to an external repository, its source from then on. */
  moveToSource: (id: string, input: { gitUrl: string; gitCredential?: string }) =>
    call<Project>('POST', `/projects/${id}/move-to-source`, input),
  /** AFS-568: commits the project's source no longer has, the newest first. */
  lostCommits: (id: string) =>
    call<(CommitsLost & { waits?: LostWaits })[]>('GET', `/projects/${id}/lost-commits`),
  lostCommitsSeen: (id: string, lost: string) =>
    call<CommitsLost>('POST', `/projects/${id}/lost-commits/${lost}/seen`).then(inboxChanged),
  syncProject: (id: string) => call<Project>('POST', `/projects/${id}/sync`),
  /** A push hook for the git host: its token (the secret GitHub signs with) is shown once. */
  makeHook: (id: string) =>
    call<{ token: string; url: string; headers: string[]; signature?: string }>(
      'POST',
      `/projects/${id}/hook`,
    ),
  removeHook: (id: string) => call<void>('DELETE', `/projects/${id}/hook`),
  /** AFS-60: the SSH host key trusted for an ssh source. */
  hostKey: (id: string) =>
    call<{ host?: string; keys: string[] }>('GET', `/projects/${id}/host-key`),
  /** AFS-60: forget it (a change that was expected) and look again, trusting the key found. */
  forgetHostKey: (id: string) => call<Project>('POST', `/projects/${id}/host-key/forget`),
  branches: (id: string) =>
    call<{ branches: string[]; details?: Branch[] }>('GET', `/projects/${id}/branches`),
  /** AFS-59: a branch from a branch or a commit. */
  createBranch: (id: string, input: { name: string; from: string }) =>
    create<{ name: string; commit: string }>(`/projects/${id}/branches`, input),
  /** AFS-59: `force` for a branch with commits that are not on the project's branch. */
  deleteBranch: (id: string, name: string, force = false) =>
    call<{ name: string; commit: string }>(
      'DELETE',
      `/projects/${id}/branches?name=${encodeURIComponent(name)}${force ? '&force=true' : ''}`,
    ),
  pushes: (id: string) => call<Push[]>('GET', `/projects/${id}/pushes?limit=20`),
  /** AFS-78: the files of the project's branch, or of `branch`. */
  files: (id: string, branch?: string) =>
    call<{ branch: string; commit?: string; files: FileEntry[]; missingFiles?: string }>(
      'GET',
      `/projects/${id}/files${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`,
    ),
  /** AFS-78: the commits that changed a file or folder, newest first. */
  fileHistory: (id: string, commit: string, path: string) =>
    call<{ commit: string; author: string; at: string; subject: string }[]>(
      'GET',
      `/projects/${id}/files/history?commit=${commit}&path=${encodeURIComponent(path)}&limit=5`,
    ),
  /**
   * AFS-123: a page of the project's commits (of `branch`, or up to `commit`), newest first; `q`
   * keeps those with its words; `path` a flow's commits. `next`: the `skip` of the next page.
   */
  commits: (
    id: string,
    query: {
      branch?: string;
      commit?: string;
      path?: string;
      q?: string;
      skip?: number;
      limit?: number;
    },
  ) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(query))
      if (v !== undefined && v !== '') q.set(k, String(v));
    return call<CommitPage>('GET', `/projects/${id}/commits${q.size ? `?${q}` : ''}`);
  },
  /** AFS-123: one commit with the files it changed. */
  commit: (id: string, commit: string) =>
    call<CommitDetails>('GET', `/projects/${id}/commits/${encodeURIComponent(commit)}`),
  /** AFS-123: what a commit did to a flow, for the flow at that commit. */
  flowAtCommit: (id: string, path: string, commit: string) =>
    call<FlowAtCommit>(
      'GET',
      `/projects/${id}/flows/commit?path=${encodeURIComponent(path)}&commit=${encodeURIComponent(commit)}`,
    ),
  /** AFS-78: one commit with the change set. */
  saveFiles: (
    id: string,
    input: {
      branch: string;
      base?: string;
      message?: string;
      changes: FileChange[];
      /** AFS-210: operations of a moved flow run it from its new file. */
      repoint?: boolean;
    },
  ) =>
    call<{
      branch: string;
      commit: string;
      files: string[];
      unchanged?: boolean;
      repointed?: { id: string; name: string; from: string; to: string }[];
      turnedOff?: { id: string; name: string; why: string }[];
      /** AFS-575: the published operations that go on with an older commit of what changed. */
      stillOn?: { name: string; commit: string }[];
      /** AFS-571: values kept for inputs the flows saved no longer have. */
      unusedValues?: KeptUnused[];
    }>('POST', `/projects/${id}/files`, input),
  flows: (id: string) => call<FlowList>('GET', `/projects/${id}/flows`),
  /** AFS-45: a flow's scenarios at a commit (else the branch's newest). */
  scenarios: (id: string, path: string, at: { commit?: string; text?: boolean } = {}) =>
    call<FlowScenarios>(
      'GET',
      `/projects/${id}/scenarios?path=${encodeURIComponent(path)}${at.commit ? `&commit=${encodeURIComponent(at.commit)}` : ''}${at.text ? '&text=true' : ''}`,
    ),
  /** AFS-45: the commits that changed a flow or its scenarios, each with its verdict. */
  scenarioHistory: (id: string, path: string, skip?: number) =>
    call<{ branch: string; commits: ScenarioCommit[]; next?: number }>(
      'GET',
      `/projects/${id}/scenarios/history?path=${encodeURIComponent(path)}${skip ? `&skip=${skip}` : ''}`,
    ),
  /** AFS-45: the verdicts of the flows checked at these commits (the History page's marks). */
  scenarioVerdicts: (id: string, commits: string[]) =>
    call<{ commits: Record<string, ScenarioMark[]> }>(
      'GET',
      `/projects/${id}/scenarios/verdicts?commits=${commits.join(',')}`,
    ),
  /** AFS-45: checks a flow's scenarios now (operator on the flow). */
  checkScenarios: (id: string, path: string, commit?: string) =>
    call<{ check: ScenarioCheck; words: string; job?: string }>(
      'POST',
      `/projects/${id}/scenarios/checks`,
      { path, ...(commit ? { commit } : {}) },
    ),
  /** AFS-109: a file's text at a commit (a flow to copy). */
  /** The file's text, to make another of it: refused when it is not UTF-8 (AFS-503). */
  fileText: async (id: string, path: string, commit: string): Promise<string> => {
    const reply = await personFetch(
      `/api/v2/projects/${encodeURIComponent(id)}/files/content?commit=${commit}&path=${encodeURIComponent(path)}`,
      { credentials: 'same-origin' },
    );
    if (!reply.ok) throw new Error(`The file could not be read (${reply.status})`);
    const text = utf8Text(new Uint8Array(await reply.arrayBuffer()));
    if (text === undefined)
      throw new ApiError(
        422,
        'refused',
        `${path} is not UTF-8 text: a copy would lose characters. Save it as UTF-8 first`,
      );
    return text.startsWith(BOM) ? text.slice(1) : text;
  },
  /** AFS-76: the project's drafts (flows being edited in the pages). */
  drafts: (id: string) => call<Draft[]>('GET', `/projects/${id}/drafts`),
  /** AFS-76: the flow's draft, started from the project's commit when there is none. */
  openDraft: (id: string, path: string) =>
    call<Draft>('POST', `/projects/${id}/drafts?path=${encodeURIComponent(path)}`),
  /** AFS-404: a role (its folder, roles/<name>) as a flow: the role's draft. */
  openRoleDraft: (id: string, path: string) =>
    call<Draft>('POST', `/projects/${id}/role-drafts?path=${encodeURIComponent(path)}`),
  /**
   * AFS-149: `choices` keeps a side per clashing place; `answerConflicts` has clashes answered
   * (`conflicts`, nothing saved) rather than refused.
   */
  /**
   * AFS-403: the draft kept as a commit for a check run before it is saved: `id` is what a launch
   * names as `dev`. Nothing reaches the branch.
   */
  draftCheck: (id: string, tab?: string) =>
    call<{ id: string; commit: string; base: string; file: string; expiresAt: string }>(
      'POST',
      `/drafts/${encodeURIComponent(id)}/dev-bundle`,
      tab ? { tab } : {},
    ),
  saveDraft: (
    id: string,
    input: {
      message?: string;
      force?: boolean;
      choices?: Record<string, 'draft' | 'branch'>;
      /** AFS-186: the draft's revision the choices were made at. */
      seen?: number;
      tab?: string;
      answerConflicts?: boolean;
      /** AFS-506: the flow is gone from the branch, and the save makes it again. */
      putBack?: boolean;
      /** AFS-513: the values an earlier version may have misread were shown. */
      seenValues?: boolean;
    },
  ) =>
    call<
      | {
          commit: string;
          unchanged?: boolean;
          coAuthors?: string[];
          /** AFS-173: the files a start from a sample added with the flow. */
          added?: string[];
          /** AFD-561: comments that found no place in the flow merged with the branch. */
          leftOut?: string[];
          /** AFS-575: the published operations of the flow that go on with an older commit. */
          stillOn?: { name: string; commit: string }[];
          /** AFS-571: values kept for inputs the flow no longer has. */
          unusedValues?: KeptUnused[];
          conflicts?: undefined;
        }
      | {
          saved: false;
          message: string;
          conflicts: { id: string; label: string; draft: string | null; branch: string | null }[];
          /** AFS-186: the draft's revision the places were read at. */
          revision?: number;
          commit?: undefined;
          unchanged?: undefined;
          coAuthors?: undefined;
          added?: undefined;
          leftOut?: undefined;
          stillOn?: undefined;
          unusedValues?: undefined;
        }
    >('POST', `/drafts/${id}/save`, input),
  /** AFS-186: `tab`: this page, whose typing is not waited for. */
  discardDraft: (id: string, tab?: string) =>
    call<void>('DELETE', `/drafts/${id}${tab ? `?tab=${encodeURIComponent(tab)}` : ''}`),
  /** AFS-186: a draft discarded a moment ago, back (the flow's draft again, a new id). */
  restoreDraft: (project: string, path: string, draft: string) =>
    call<Draft>('POST', `/projects/${project}/drafts/restore?path=${encodeURIComponent(path)}`, {
      draft,
    }),
  /** AFS-186: what the draft changes against its commit, and who changed each place. */
  draftSummary: (id: string) => call<DraftSummary>('GET', `/drafts/${id}/summary`),
  /** AFS-186: Stop editing: a draft that changes nothing, with nobody else in it, is dropped. */
  leaveDraft: (id: string, tab: string) =>
    call<{ dropped: boolean }>('POST', `/drafts/${id}/leave`, { tab }),
  /** AFS-171: this page opened (or closed) Save: the others in the draft are told. */
  draftSaving: (id: string, tab: string, saving: boolean) =>
    call<unknown>('POST', `/drafts/${id}/here`, { tab, saving }),
  /** AFS-186: this page asks whether to discard the draft (or no longer): the others are told. */
  draftDiscarding: (id: string, tab: string, discarding: boolean) =>
    call<unknown>('POST', `/drafts/${id}/here`, { tab, discarding }),
  /** AFS-79: the draft and its flow as the designer shows it. */
  draft: (id: string) =>
    call<{ draft: Draft; snapshot: { doc?: FlowDocLike } }>('GET', `/drafts/${id}`),
  /** AFS-79: one of the designer's commands, applied to the draft. */
  draftCommand: (id: string, command: Record<string, unknown>) =>
    call<{ created?: string }>('POST', `/drafts/${id}/commands`, { command }),
  /** AFS-126: what an empty flow's draft can start from. */
  draftStartFrom: (id: string) =>
    call<{
      samples: { key: string; name: string; description: string }[];
      playbooks: string[];
      awx: { id: string; name: string; url: string }[];
      closed?: ('playbooks' | 'awx')[];
    }>('GET', `/drafts/${id}/start-from`),
  /** AFS-126: the workflow and job templates of an AWX credential's AWX. */
  draftAwxTemplates: (id: string, credential: string) =>
    call<{
      templates: { kind: 'workflow' | 'job'; id: number; name: string; description?: string }[];
    }>('GET', `/drafts/${id}/start-from/awx?credential=${encodeURIComponent(credential)}`),
  /** AFS-126: the draft's (empty) flow made from a sample, a playbook or an AWX template. */
  draftStart: (
    id: string,
    body:
      | { sample: string }
      | { playbook: string }
      | { awx: { credential: string; kind: 'workflow' | 'job'; id: number } },
  ) =>
    call<{ revision: number; steps: number; notes: string[] }>(
      'POST',
      `/drafts/${id}/start-from`,
      body,
    ),
  /** AFS-79: a flow at the project's commit, as the designer shows it. */
  flowView: (id: string, path: string, commit?: string) =>
    call<{ commit: string; snapshot: { doc?: FlowDocLike } }>(
      'GET',
      `/projects/${id}/flows/view?path=${encodeURIComponent(path)}${
        commit ? `&commit=${encodeURIComponent(commit)}` : ''
      }`,
    ),
  /** AFS-79: the subflows of the server's library you may read. */
  /** AFS-289: `projects` is left out by a server before it. */
  library: () =>
    call<{ subflows: LibrarySubflow[]; projects?: LibraryProject[] }>('GET', '/library/subflows'),
  /** AFS-79: one library subflow as it is now, to copy. */
  librarySubflow: (from: string) =>
    call<LibrarySubflow & { node: Record<string, unknown> }>(
      'GET',
      `/library/subflow?from=${encodeURIComponent(from)}`,
    ),
  /** AFS-79: make a project a library, or not (administrators). */
  setLibrary: (id: string, library: boolean) =>
    call<Project>('PATCH', `/projects/${id}`, { library }),
  /** AFS-75: the flows that differ between `from` and the project's commit (or `to`). */
  changes: (id: string, from: string, to?: string) =>
    call<FlowChanges>('GET', `/projects/${id}/changes?from=${from}${to ? `&to=${to}` : ''}`),

  runs: (filter: RunsFilter = {}) =>
    call<Run[]>(
      'GET',
      `/runs?${new URLSearchParams(
        Object.entries(filter).map(([k, v]) => [k, String(v)]),
      ).toString()}`,
    ),
  run: (id: string) => call<Run>('GET', `/runs/${encodeURIComponent(id)}`),
  cancelRun: (id: string) => call<Run>('POST', `/runs/${encodeURIComponent(id)}/cancel`),
  /** AFS-240: the run again; no body is 1.1's Run again (all hosts, as it was). */
  /** AFS-595: what a run again would run now, on which devices; `expect` goes with its start. */
  checkRelaunch: (id: string, body: RelaunchBody = {}) =>
    call<RelaunchCheck>('POST', `/runs/${encodeURIComponent(id)}/relaunch/check`, body),
  relaunchRun: (id: string, body: RelaunchBody | undefined, signal: AbortSignal) =>
    start<Run>(`/runs/${encodeURIComponent(id)}/relaunch`, signal, body),
  /** AFS-332: Give up on a run out of contact: it is lost now, and may be run again elsewhere. */
  giveUpRun: (id: string) => call<Run>('POST', `/runs/${encodeURIComponent(id)}/give-up`),
  /** AFS-214: what Run again offers: the run's host sets, its outcome line, risks, approvals. */
  relaunchOffer: (id: string) =>
    call<RelaunchOffer>('GET', `/runs/${encodeURIComponent(id)}/relaunch`),
  /** AFS-177: Step, Continue, Pause or Stop for a step-by-step run; or new pause points. */
  stepRun: (
    id: string,
    /** `pause`: the pause on screen that Step, Continue and Retry answer; never another. */
    ask: { command?: StepCommand; pause?: string; points?: PointSpec[]; failures?: FailureFilters },
  ) => call<Run>('POST', `/runs/${encodeURIComponent(id)}/step`, ask),
  /** AFS-179: a question to a paused debug run (variables, evaluate, watch), and its answer. */
  inspectRun: (id: string, ask: InspectArgs & { op: InspectOp }) =>
    call<InspectAnswer>('POST', `/runs/${encodeURIComponent(id)}/inspect`, ask),
  /** AFS-179: what a debug run's pauses showed, kept with the run. */
  runDebug: (id: string) =>
    call<{ pauses: DebugPause[] }>('GET', `/runs/${encodeURIComponent(id)}/debug`),
  /** AFS-177: your pause points on a flow, and keeping new ones. */
  pausePoints: (project: string, path: string) =>
    call<{ points: PointSpec[]; failures?: FailureFilters }>(
      'GET',
      `/projects/${encodeURIComponent(project)}/pause-points?path=${encodeURIComponent(path)}`,
    ),
  setPausePoints: (project: string, path: string, points: PointSpec[], failures?: FailureFilters) =>
    call<{ points: PointSpec[]; failures?: FailureFilters }>(
      'PUT',
      `/projects/${encodeURIComponent(project)}/pause-points?path=${encodeURIComponent(path)}`,
      { points, ...(failures ? { failures } : {}) },
    ),
  /** AFS-250: your watch expressions on a flow, kept by the server for you. */
  watches: (project: string, path: string) =>
    call<{ exprs: string[] }>(
      'GET',
      `/projects/${encodeURIComponent(project)}/watches?path=${encodeURIComponent(path)}`,
    ),
  setWatches: (project: string, path: string, exprs: string[]) =>
    call<{ exprs: string[] }>(
      'PUT',
      `/projects/${encodeURIComponent(project)}/watches?path=${encodeURIComponent(path)}`,
      { exprs },
    ),
  /** How the run went, as the canvas shows it (its hosts and where they left each step). */
  runView: (id: string) => call<RunView>('GET', `/runs/${encodeURIComponent(id)}/view`),
  /** AFS-170: what one host did in the run, step by step. */
  runHost: (id: string, host: string) =>
    call<{ steps: { node: string; step: string; entries: OutputEntry[] }[] }>(
      'GET',
      `/runs/${encodeURIComponent(id)}/hosts/${encodeURIComponent(host)}`,
    ),

  audit: (filter: AuditFilter) =>
    call<{
      entries: AuditEntry[];
      next?: string;
      refs?: Record<string, AuditRef>;
      people?: Record<string, string>;
    }>('GET', `/audit?${queryOf(filter)}`),

  credentials: (workspace: string) =>
    call<Credential[]>('GET', `/workspaces/${encodeURIComponent(workspace)}/credentials`),
  /** AFS-97: whom an operation can tell (rw on the workspace). */
  recipients: (workspace: string) =>
    call<{ name: string; kind: 'user' | 'group'; label?: string }[]>(
      'GET',
      `/workspaces/${encodeURIComponent(workspace)}/recipients`,
    ),
  addCredential: (
    workspace: string,
    input: {
      name: string;
      kind: string;
      description?: string;
      fields?: Record<string, string>;
      servers?: string[];
      secret: Record<string, string>;
      /** AFS-241: secret parts taken from a secret provider. */
      refs?: Record<string, SecretRef>;
    },
  ) => create<Credential>(`/workspaces/${encodeURIComponent(workspace)}/credentials`, input),
  /** `secret`, when given, replaces the whole secret part; left out, it stays. */
  changeCredential: (
    id: string,
    input: {
      name?: string;
      description?: string | null;
      fields?: Record<string, string>;
      servers?: string[];
      secret?: Record<string, string>;
      /** AFS-241: replaces the parts taken from secret providers, whole; null: none. */
      refs?: Record<string, SecretRef> | null;
    } & OnWas,
  ) => call<Credential>('PATCH', `/credentials/${encodeURIComponent(id)}`, input),
  /** AFS-520: a value vaulted with a vault password; nothing decrypts it here. */
  encryptValue: (id: string, value: string) =>
    call<{ text: string }>('POST', `/credentials/${encodeURIComponent(id)}/encrypt`, { value }),
  deleteCredential: (id: string) => call<void>('DELETE', `/credentials/${encodeURIComponent(id)}`),
  /** AFS-241: the secret providers a workspace's credentials may read from. */
  workspaceSecretProviders: (workspace: string) =>
    call<ProviderChoice[]>('GET', `/workspaces/${encodeURIComponent(workspace)}/secret-providers`),
  /** AFS-241: whether a reference reads (never the value). */
  testSecretRef: (workspace: string, ref: SecretRef) =>
    call<{ ok: boolean; message: string }>(
      'POST',
      `/workspaces/${encodeURIComponent(workspace)}/secret-refs/test`,
      { ref },
    ),

  launchConfigs: (project: string) =>
    call<LaunchConfig[]>('GET', `/projects/${project}/operations`),
  launchConfig: (id: string) => call<LaunchConfig>('GET', `/operations/${encodeURIComponent(id)}`),
  addLaunchConfig: (project: string, input: LaunchConfigInput) =>
    create<LaunchConfig>(`/projects/${project}/operations`, input),
  /** `storedInputs` (AFS-400): secret inputs to store, write-only; null forgets one. */
  changeLaunchConfig: (
    id: string,
    input: Partial<LaunchConfigInput> & { storedInputs?: Record<string, string | null> } & OnWas,
  ) => call<LaunchConfig>('PATCH', `/operations/${encodeURIComponent(id)}`, input),
  deleteLaunchConfig: (id: string) => call<void>('DELETE', `/operations/${encodeURIComponent(id)}`),
  /** AFS-100: administrators delete a project (refused while its runs go) or an empty workspace. */
  deleteProject: (id: string) => call<void>('DELETE', `/projects/${encodeURIComponent(id)}`),
  deleteWorkspace: (id: string) =>
    call<void>('DELETE', `/workspaces/${encodeURIComponent(id)}`).then(workspacesChanged),
  launchForm: (
    id: string,
    query: { mode?: string; ref?: string; commit?: string; dev?: string } = {},
  ) => call<LaunchForm>('GET', `/operations/${encodeURIComponent(id)}/form?${queryOf(query)}`),
  checkLaunch: (id: string, request: LaunchRequest) =>
    call<LaunchCheck>('POST', `/operations/${encodeURIComponent(id)}/check`, request),
  // AFS-67: the hosts a launch would touch, read from the inventory in its image.
  launchFacts: (id: string, request: LaunchRequest) =>
    call<FactsReply>('POST', `/operations/${encodeURIComponent(id)}/facts`, request),
  // Execution environments (AFS-32).
  environments: (workspace: string) =>
    call<Environment[]>('GET', `/workspaces/${encodeURIComponent(workspace)}/environments`),
  environment: (id: string) => call<Environment>('GET', `/environments/${encodeURIComponent(id)}`),
  addEnvironment: (workspace: string, input: EnvironmentInput) =>
    create<Environment>(`/workspaces/${encodeURIComponent(workspace)}/environments`, input),
  changeEnvironment: (id: string, input: Partial<EnvironmentInput>) =>
    call<Environment>('PATCH', `/environments/${encodeURIComponent(id)}`, input),
  deleteEnvironment: (id: string) =>
    call<void>('DELETE', `/environments/${encodeURIComponent(id)}`),
  environmentBuilds: (id: string) =>
    call<EnvironmentBuild[]>('GET', `/environments/${encodeURIComponent(id)}/builds`),
  buildEnvironment: (id: string) =>
    call<EnvironmentBuild>('POST', `/environments/${encodeURIComponent(id)}/builds`),
  /** A build's log, as text. */
  buildLog: async (id: string, build: string) => {
    const reply = await personFetch(
      `/api/v2/environments/${encodeURIComponent(id)}/builds/${encodeURIComponent(build)}/log`,
      { credentials: 'same-origin' },
    );
    return reply.ok ? reply.text() : '';
  },

  /** AFS-69: what the words name, among what the caller may see. */
  search: (q: string) => call<SearchHit[]>('GET', `/search?${queryOf({ q })}`),

  // What a flow needs from its environment (AFS-33).
  /** AFS-163: the server's default image, and the environment picked for it. */
  defaultEnvironment: () => call<ServerDefault>('GET', '/default-environment'),
  setDefaultEnvironment: (environment: string | null) =>
    call<ServerDefault>('PUT', '/default-environment', { environment }),
  galaxySearch: (q: string) =>
    call<{ name: string; version: string; description?: string; requiresAnsible?: string }[]>(
      'GET',
      `/galaxy/search?${queryOf({ q })}`,
    ),
  environmentCheck: (config: string, environment?: string) =>
    call<FlowCheck>(
      'GET',
      `/operations/${encodeURIComponent(config)}/environment-check${environment ? `?${queryOf({ environment })}` : ''}`,
    ),
  environmentForFlow: (config: string, name: string) =>
    call<Environment>('POST', `/operations/${encodeURIComponent(config)}/environment`, {
      name,
    }),

  // Schedules of an operation (AFS-34).
  schedules: (config: string) =>
    call<Schedule[]>('GET', `/operations/${encodeURIComponent(config)}/schedules`),
  addSchedule: (config: string, input: ScheduleInput) =>
    create<Schedule>(`/operations/${encodeURIComponent(config)}/schedules`, input),
  changeSchedule: (
    config: string,
    id: string,
    input: Partial<ScheduleInput> & { owner?: string } & OnWas,
  ) =>
    call<Schedule>(
      'PATCH',
      `/operations/${encodeURIComponent(config)}/schedules/${encodeURIComponent(id)}`,
      input,
    ),
  deleteSchedule: (config: string, id: string) =>
    call<void>(
      'DELETE',
      `/operations/${encodeURIComponent(config)}/schedules/${encodeURIComponent(id)}`,
    ),
  scheduleTimes: (cron: string, timezone: string) =>
    call<{ times: string[]; problems?: { field?: string; message: string }[] }>(
      'GET',
      `/schedule-times?${queryOf({ cron, timezone, check: '1' })}`,
    ),
  /** `signal`: of the page it is asked for on (useHere), which ends the sending when it is left. */
  launch: (
    id: string,
    request: LaunchRequest & { step?: StepRequest; expect?: string },
    signal: AbortSignal,
  ) => start<Run>(`/operations/${encodeURIComponent(id)}/launch`, signal, request),

  // AFS-175: actions, for whoever may run them.
  actions: () => call<ActionCard[]>('GET', '/operations/published'),
  /** AFS-620: every operation one may launch, published or not, in every workspace. */
  operations: () => call<LaunchableOperation[]>('GET', '/operations'),
  action: (id: string) =>
    call<ActionForm>('GET', `/operations/published/${encodeURIComponent(id)}`),
  actionHosts: (id: string) =>
    call<ActionHosts>('GET', `/operations/published/${encodeURIComponent(id)}/hosts`),
  /** AFS-401: the same names for the host lists of a configuration's Launch tab. */
  /** `at`: the branch, commit or kept draft the launch form is read at; without it, its own. */
  configHosts: (id: string, at: { ref?: string; commit?: string; dev?: string } = {}) => {
    const query = queryOf(at);
    return call<ActionHosts>(
      'GET',
      `/operations/${encodeURIComponent(id)}/hosts${query ? `?${query}` : ''}`,
    );
  },
  runAction: (
    signal: AbortSignal,
    id: string,
    inputs: Record<string, string>,
    from?: { link: true; reply?: string | undefined },
    /** AFS-207: run although the same values ran a moment ago. */
    again?: boolean,
    /** AFS-422: the devices the person confirmed (a flow that wraps a playbook). */
    devices?: string[],
    /** AFS-481: the fingerprint of the form the page showed. */
    seen?: string,
  ) => {
    const body = {
      inputs,
      ...(from ? { link: true, ...(from.reply ? { reply: from.reply } : {}) } : {}),
      ...(again ? { again: true } : {}),
      ...(devices ? { devices } : {}),
      ...(seen ? { seen } : {}),
    };
    return start<{ id: string; number: number; state: string; progress: string }>(
      `/operations/published/${encodeURIComponent(id)}/run`,
      signal,
      body,
      // Asked already: the server need not ask about the run just before.
      { ...body, again: true },
    );
  },
  /** AFS-176: what a link to an action gives (its query as the link has it). Nothing runs. */
  actionLink: (id: string, query: string) =>
    call<ActionLink>(
      'GET',
      `/operations/published/${encodeURIComponent(id)}/link${query.startsWith('?') ? query : query ? `?${query}` : ''}`,
    ),
  actionProgress: (run: string) =>
    call<ActionProgress>('GET', `/operations/published/runs/${encodeURIComponent(run)}`),
  /** AFS-175: a configuration's action (null: none), and who may run it (for who may change it). */
  configAction: (config: string) =>
    call<{
      publication: Action | null;
      grants?: ActionGrant[];
      tokens?: ActionToken[];
      /** AFS-206: whom it may be given to: the workspace's people and groups. */
      people?: {
        users: { id: string; login: string; name: string }[];
        groups: { id: string; name: string }[];
      };
      /** AFS-201: where it is (its workspace, project, configuration), for who may see the flow. */
      place?: ActionPlaceWords;
      /** AFS-413: for who may change it: what it runs, and how many may run it. */
      standing?: PublishedStanding;
      mayManage: boolean;
    }>('GET', `/operations/${encodeURIComponent(config)}/publication`),
  setConfigAction: (config: string, settings: ActionSettings & OnWas) =>
    call<Action>('PUT', `/operations/${encodeURIComponent(config)}/publication`, settings),
  removeConfigAction: (config: string) =>
    call<void>('DELETE', `/operations/${encodeURIComponent(config)}/publication`),
  /** AFS-436: what Update to latest brings a pinned publication; nothing changes. */
  publicationUpdate: (config: string) =>
    call<{
      pinned?: string;
      follows?: boolean;
      branch?: string;
      latest?: string;
      onBranch?: boolean;
      more?: boolean;
      moreFiles?: number;
      /** AFS-575: what its form loses, what the flow takes anew, start values without an input. */
      gone?: { name: string; label: string }[];
      added?: string[];
      unused?: string[];
      unread?: string;
      commits: { commit: string; subject: string; author: string; date: string }[];
      files: { file: string; change: 'added' | 'changed' | 'removed' }[];
    }>('GET', `/operations/${encodeURIComponent(config)}/publication/update`),
  /** AFS-436: the publication runs `to` from now on (the commit the update answered). */
  updatePublication: (config: string, to: string) =>
    call<Action>('POST', `/operations/${encodeURIComponent(config)}/publication/update`, { to }),
  /** AFS-436: publications and schedules with real runs that follow a branch (administrators). */
  upgradeReport: () =>
    call<{
      publications: UpgradeItem[];
      schedules: UpgradeItem[];
      /** AFS-437: publications with no device scope, with their owners (absent: an older server). */
      unscoped?: Unscoped[];
      /** AFS-435: calls to /api/v1 by route and caller (absent: an older server). */
      v1Use?: V1Use[];
      /** AFS-571: values kept for inputs flows no longer have (absent: an older server). */
      unusedValues?: (KeptUnused & { workspaceKey: string; projectKey: string })[];
    }>('GET', '/upgrade-report'),
  grantAction: (config: string, who: { user: string } | { group: string }) =>
    call<ActionGrant>('POST', `/operations/${encodeURIComponent(config)}/publication/grants`, who),
  ungrantAction: (config: string, grant: string) =>
    call<void>(
      'DELETE',
      `/operations/${encodeURIComponent(config)}/publication/grants/${encodeURIComponent(grant)}`,
    ),
  /** AFS-176: a signed link for a system with no person: its token, shown this once. */
  createActionToken: (config: string, name: string) =>
    create<ActionToken & { token: string }>(
      `/operations/${encodeURIComponent(config)}/publication/tokens`,
      { name },
    ),
  revokeActionToken: (config: string, token: string) =>
    call<void>(
      'DELETE',
      `/operations/${encodeURIComponent(config)}/publication/tokens/${encodeURIComponent(token)}`,
    ),
  /** AFS-206: every action of a workspace, with who may run it. */
  workspaceActions: (workspace: string) =>
    call<WorkspaceAction[]>(
      'GET',
      `/workspaces/${encodeURIComponent(workspace)}/published-operations`,
    ),
  workspaceActionGrants: (workspace: string) =>
    call<WorkspaceActionGrant[]>(
      'GET',
      `/workspaces/${encodeURIComponent(workspace)}/operation-grants`,
    ),

  /** AFS-274: `workspace`, a key: of that workspace only (the menu's count asks for all). */
  approvals: (workspace?: string) =>
    call<WaitingApproval[]>(
      'GET',
      `/approvals${workspace ? `?workspace=${encodeURIComponent(workspace)}` : ''}`,
    ),
  /**
   * AFS-212: what needs you now, across the workspaces you may see (or `workspace`, a key), and
   * the numbers of your day since `since` (your midnight).
   */
  inbox: (since: Date, workspace?: string) =>
    call<Inbox>(
      'GET',
      `/inbox?${new URLSearchParams({
        ...(workspace ? { workspace } : {}),
        since: since.toISOString(),
      })}`,
    ),
  /**
   * AFS-299: marks your inbox items read (a failed or lost run, a draft, the certificate notice);
   * the others are left as they are.
   */
  markInboxRead: (items: { kind: InboxItem['kind']; id: string }[]) =>
    call<{ read: number; ignored: number }>('POST', '/inbox/read', { items }).then(inboxChanged),
  /** AFS-305: Undo of Mark read: the items are unread again. */
  markInboxUnread: (items: { kind: InboxItem['kind']; id: string }[]) =>
    call<{ unread: number }>('POST', '/inbox/unread', { items }).then(inboxChanged),
  /** AFS-133: the newest decided approvals this person may see. */
  decidedApprovals: (workspace?: string) =>
    call<WaitingApproval[]>(
      'GET',
      `/approvals?decided=1${workspace ? `&workspace=${encodeURIComponent(workspace)}` : ''}`,
    ),
  runApprovals: (run: string) =>
    call<
      (Gate & {
        mayDecide: boolean;
        why?: string;
        changedBy?: RunChanger[];
        signedLink?: string;
        schedule?: string;
      })[]
    >('GET', `/runs/${encodeURIComponent(run)}/approvals`),
  /** AFS-431: `evidenceVersion`, the evidence shown: refused (409) when it is not the gate's. */
  decide: (
    run: string,
    node: string,
    decision: 'approved' | 'rejected',
    comment?: string,
    evidenceVersion?: string,
  ) =>
    call<Gate>('POST', `/runs/${encodeURIComponent(run)}/approvals/${encodeURIComponent(node)}`, {
      decision,
      ...(comment?.trim() ? { comment: comment.trim() } : {}),
      ...(evidenceVersion ? { evidenceVersion } : {}),
    }),
  setSelfApprove: (workspace: string, selfApprove: boolean) =>
    call<Workspace>('PATCH', `/workspaces/${encodeURIComponent(workspace)}`, { selfApprove }),
  /** AFS-179: operators of the workspace may start debug runs. */
  setOperatorsDebug: (workspace: string, operatorsDebug: boolean) =>
    call<Workspace>('PATCH', `/workspaces/${encodeURIComponent(workspace)}`, { operatorsDebug }),
  /** AFS-45: new operations start with "Real runs need passing scenarios". */
  setRequireScenarios: (workspace: string, requireScenarios: boolean) =>
    call<Workspace>('PATCH', `/workspaces/${encodeURIComponent(workspace)}`, { requireScenarios }),
  projectAccess: (id: string) => call<ProjectAccess>('GET', `/projects/${id}/access`),
  grants: (workspace: string) =>
    call<Grant[]>('GET', `/workspaces/${encodeURIComponent(workspace)}/grants`),
  addGrant: (
    workspace: string,
    input: { user?: string; group?: string; level: GrantLevel; project?: string; flow?: string },
  ) => create<Grant>(`/workspaces/${encodeURIComponent(workspace)}/grants`, input),
  removeGrant: (id: string) => call<void>('DELETE', `/grants/${encodeURIComponent(id)}`),
  /** AFS-273: a grant's level changed in place (approve has none). */
  changeGrant: (id: string, level: Level) =>
    call<Grant>('PATCH', `/grants/${encodeURIComponent(id)}`, { level }),
  whoCan: (workspace: string) =>
    call<WhoCan[]>('GET', `/workspaces/${encodeURIComponent(workspace)}/access`),
  /** AFS-152: one's own access, workspace by workspace, and who gives access. */
  myAccess: () => call<MyAccess>('GET', '/session/access'),
  /** AFS-409: one's home page and starred operations. */
  preferences: () => call<Preferences>('GET', '/session/preferences'),
  setHome: (home: Home | null) => call<Preferences>('PATCH', '/session/preferences', { home }),
  star: (id: string, on: boolean) =>
    call<Preferences>(
      on ? 'PUT' : 'DELETE',
      `/operations/published/${encodeURIComponent(id)}/favourite`,
    ),
  /** What one person reaches, workspace by workspace (administrators). */
  userAccess: (id: string) => call<UserReach>('GET', `/users/${encodeURIComponent(id)}/access`),
  /** The grants that name a group, in every workspace (administrators). */
  groupGrants: (id: string) =>
    call<GroupGrant[]>('GET', `/groups/${encodeURIComponent(id)}/grants`),
  /** AFS-207: the actions a group lets its members run. */
  groupActionGrants: (id: string) =>
    call<WorkspaceActionGrant[]>('GET', `/groups/${encodeURIComponent(id)}/operation-grants`),
  users: () => call<User[]>('GET', '/users'),
  groups: () => call<Group[]>('GET', '/groups'),

  // Sign-in with OIDC providers (AFS-30).
  signInMethods: () => call<SignInMethods>('GET', '/auth/methods'),
  oidcProviders: () => call<Provider[]>('GET', '/admin/oidc-providers'),
  addOidcProvider: (input: ProviderInput) => create<Provider>('/admin/oidc-providers', input),
  changeOidcProvider: (id: string, input: Partial<ProviderInput> & OnWas) =>
    call<Provider>('PATCH', `/admin/oidc-providers/${encodeURIComponent(id)}`, input),
  deleteOidcProvider: (id: string) =>
    call<void>('DELETE', `/admin/oidc-providers/${encodeURIComponent(id)}`),
  testOidcProvider: (id: string) =>
    call<ProviderTest>('POST', `/admin/oidc-providers/${encodeURIComponent(id)}/test`),
  localSignIn: () => call<{ local: 'all' | 'admins' }>('GET', '/admin/sign-in'),
  setLocalSignIn: (local: 'all' | 'admins') =>
    call<{ local: 'all' | 'admins' }>('PUT', '/admin/sign-in', { local }),

  // LDAP and Active Directory directories (AFS-31).
  directories: () => call<Directory[]>('GET', '/admin/ldap-directories'),
  addDirectory: (input: DirectoryInput) => create<Directory>('/admin/ldap-directories', input),
  changeDirectory: (id: string, input: Partial<DirectoryInput> & OnWas) =>
    call<Directory>('PATCH', `/admin/ldap-directories/${encodeURIComponent(id)}`, input),
  deleteDirectory: (id: string) =>
    call<void>('DELETE', `/admin/ldap-directories/${encodeURIComponent(id)}`),
  testDirectory: (id: string, login?: string) =>
    call<DirectoryTest>('POST', `/admin/ldap-directories/${encodeURIComponent(id)}/test`, {
      ...(login ? { login } : {}),
    }),
  syncDirectory: (id: string) =>
    call<{ checked: number; disabled: number; message: string }>(
      'POST',
      `/admin/ldap-directories/${encodeURIComponent(id)}/sync`,
    ),

  // Secret providers (administrators, AFS-241).
  secretProviders: () => call<SecretProvider[]>('GET', '/admin/secret-providers'),
  addSecretProvider: (input: SecretProviderInput) =>
    create<SecretProvider>('/admin/secret-providers', input),
  changeSecretProvider: (id: string, input: Partial<SecretProviderInput> & OnWas) =>
    call<SecretProvider>('PATCH', `/admin/secret-providers/${encodeURIComponent(id)}`, input),
  deleteSecretProvider: (id: string) =>
    call<void>('DELETE', `/admin/secret-providers/${encodeURIComponent(id)}`),
  testSecretProvider: (id: string, ref?: Record<string, string>) =>
    call<{ ok: boolean; message: string }>(
      'POST',
      `/admin/secret-providers/${encodeURIComponent(id)}/test`,
      ref ? { ref } : {},
    ),

  // People and groups (administrators, AFS-56).
  user: (id: string) => call<User>('GET', `/users/${encodeURIComponent(id)}`),
  addUser: (input: {
    login: string;
    name?: string;
    password?: string;
    email?: string;
    admin?: boolean;
    service?: boolean;
  }) => create<User>('/users', input),
  changeUser: (
    id: string,
    input: {
      name?: string;
      email?: string | null;
      webhookUrl?: string | null;
      admin?: boolean;
      disabled?: boolean;
    } & OnWas,
  ) => call<User>('PATCH', `/users/${encodeURIComponent(id)}`, input),
  setUserPassword: (id: string, password: string) =>
    call<void>('PUT', `/users/${encodeURIComponent(id)}/password`, { password }),
  deleteUser: (id: string) => call<void>('DELETE', `/users/${encodeURIComponent(id)}`),
  userTokens: (id: string) => call<TokenInfo[]>('GET', `/users/${encodeURIComponent(id)}/tokens`),
  addUserToken: (
    id: string,
    input: {
      name: string;
      expiresInDays?: number;
      readOnly?: boolean;
      workspace?: string;
      mcpApprovals?: boolean;
      mcpRunControl?: boolean;
    },
  ) => create<NewToken>(`/users/${encodeURIComponent(id)}/tokens`, input),
  revokeUserToken: (id: string, token: string) =>
    call<void>('DELETE', `/users/${encodeURIComponent(id)}/tokens/${encodeURIComponent(token)}`),
  group: (id: string) => call<Group>('GET', `/groups/${encodeURIComponent(id)}`),
  addGroup: (input: { name: string; email?: string; webhookUrl?: string }) =>
    create<Group>('/groups', input),
  changeGroup: (
    id: string,
    input: { name?: string; email?: string | null; webhookUrl?: string | null } & OnWas,
  ) => call<Group>('PATCH', `/groups/${encodeURIComponent(id)}`, input),
  /** `users`: their ids. */
  setMembers: (id: string, users: string[], was?: Record<string, unknown>) =>
    call<Group>('PUT', `/groups/${encodeURIComponent(id)}/members`, {
      users,
      ...(was ? { was } : {}),
    }),
  deleteGroup: (id: string) => call<void>('DELETE', `/groups/${encodeURIComponent(id)}`),

  notifySettings: () => call<NotifySettings>('GET', '/notifications/settings'),
  setSmtp: (input: {
    host: string;
    port?: number;
    security: SmtpSecurity;
    user?: string | null;
    password?: string;
    from: string;
  }) => call<NotifySettings>('PUT', '/notifications/smtp', input),
  clearSmtp: () => call<void>('DELETE', '/notifications/smtp'),
  newWebhookKey: async () =>
    (await call<{ key: string }>('POST', '/notifications/webhook-key')).key,
  testNotification: (channel: 'email' | 'webhook', to?: string) =>
    call<Delivery>('POST', '/notifications/test', { channel, ...(to ? { to } : {}) }),
  deliveries: (filter: { status?: string; run?: string; before?: string } = {}) =>
    call<Delivery[]>('GET', `/notifications?${queryOf(filter)}`),
  retryDelivery: (id: string) =>
    call<void>('POST', `/notifications/${encodeURIComponent(id)}/retry`),

  // Event streaming (administrators, AFS-53).
  streams: () => call<Sink[]>('GET', '/admin/streams'),
  addStream: (input: SinkInput) => create<Sink>('/admin/streams', input),
  changeStream: (id: string, input: Partial<SinkInput>) =>
    call<Sink>('PATCH', `/admin/streams/${encodeURIComponent(id)}`, input),
  removeStream: (id: string) => call<void>('DELETE', `/admin/streams/${encodeURIComponent(id)}`),
  testStream: (id: string) =>
    call<SinkTest>('POST', `/admin/streams/${encodeURIComponent(id)}/test`),

  // AFS-200: the server's settings (administrators).
  settings: () => call<SettingsView>('GET', '/admin/settings'),
  saveSettings: (values: Record<string, SettingChange>) =>
    call<SettingsView>('PATCH', '/admin/settings', { values }),

  // The server certificate (administrators, AFS-54).
  certificate: () => call<CertificateState>('GET', '/admin/certificate'),
  certificateHistory: () =>
    call<
      {
        at: string;
        action: string;
        by: string;
        subject?: string;
        fingerprint?: string;
        notAfter?: string;
      }[]
    >('GET', '/admin/certificate/history'),
  certificateRequest: (names: string[], organization?: string) =>
    call<CertificateState>('POST', '/admin/certificate/request', {
      names,
      ...(organization ? { organization } : {}),
    }),
  installCertificate: (certificate: string, key?: string) =>
    call<CertificateState>('POST', '/admin/certificate/install', {
      certificate,
      ...(key ? { key } : {}),
    }),
  /** A PFX (PKCS#12) file, as base64, with its passphrase. */
  installPfx: (pfx: string, passphrase: string) =>
    call<CertificateState>('POST', '/admin/certificate/install', { pfx, passphrase }),
  selfSignedCertificate: () => call<CertificateState>('POST', '/admin/certificate/self-signed', {}),
  rollbackCertificate: () => call<CertificateState>('POST', '/admin/certificate/rollback'),

  tokens: () => call<TokenInfo[]>('GET', '/tokens'),
  addToken: (input: {
    name: string;
    expiresInDays?: number;
    readOnly?: boolean;
    workspace?: string;
    mcpApprovals?: boolean;
    mcpRunControl?: boolean;
  }) => create<NewToken>('/tokens', input),
  revokeToken: (id: string) => call<void>('DELETE', `/tokens/${id}`),
};

/** AFS-75: what happened to which flows between two commits, and who did it. */
export interface FlowChanges {
  from: string;
  to: string;
  flows: {
    file: string;
    change: 'added' | 'changed' | 'removed';
    /** AFS-506: of a removed flow: the file it was renamed to. */
    movedTo?: string;
    authors: string[];
    at?: string;
    commit?: string;
  }[];
}

/** AFS-76: a flow being edited in the pages: who has edited it, and from which commit. */
/** AFS-186: what a draft changes against its commit (a step, a note, or the flow's fields). */
export interface DraftSummary {
  changed: boolean;
  changes: {
    step?: string;
    note?: string;
    kind: 'added' | 'removed' | 'changed';
    fields: string[];
    /** AFS-310: a step renamed: its name before. */
    was?: string;
    by: string[];
  }[];
  wires: number;
  /** AFS-359: of `wires`, the pairs that are one wire sent elsewhere. */
  rewired?: number;
  /** AFS-369: of `wires`, ports a Disconnect left with no wire (a failure port is left open). */
  opened?: { step: string; port: string; fail: boolean }[];
  /** AFS-359: who changed the wires. */
  wiresBy?: string[];
  /** AFS-209: steps standing elsewhere than at the commit, and who moved them. */
  moves?: { steps: number; by: string[] };
  /** AFS-209: the files Save adds with the flow (a sample's roles). */
  files?: string[];
  /** AFS-513: values of a draft begun before 2.0.0: put back as the file has them, or to look at. */
  oldValues?: { back?: OldValue[]; ask?: OldValue[]; unchecked?: boolean };
}

/** AFS-513: `had`: as the draft had it; `file`: as the file says it, or as it may be meant. */
export interface OldValue {
  at: string;
  step?: string;
  field: string;
  had: string;
  file: string;
}

export interface Draft {
  id: string;
  project: string;
  file: string;
  baseCommit: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  editors: { id: string; login: string; name: string }[];
  /** AFS-209: Bring back merged the discarded edits into the flow's new draft (this one). */
  merged?: boolean;
  /** AFS-209: where both changed the same place, the new draft's value stayed: those places. */
  kept?: string[];
  /** AFS-404: a role edited as a flow: its folder (also `file`). */
  role?: string;
  /** AFS-404: a role just opened: what the reading says. */
  notes?: string[];
}

/** AFS-123: a commit as the History lists show it. */
export interface CommitSummary {
  commit: string;
  parents: string[];
  author: string;
  at: string;
  subject: string;
  /** In a flow's history: which of its files the commit changed. */
  files?: { file: string; change: 'added' | 'changed' | 'removed' }[];
}
export interface CommitPage {
  branch: string;
  /** The commit the walk started from (the branch's, when the page was read). */
  commit?: string;
  commits: CommitSummary[];
  /** The `skip` of the next page, when there is one. */
  next?: number;
}
export interface CommitDetails extends Omit<CommitSummary, 'files'> {
  body: string;
  files: {
    file: string;
    /** AFS-190: `renamed`: moved from `from` (perhaps changed a little too). */
    change: 'added' | 'changed' | 'removed' | 'renamed';
    from?: string;
    flow?: boolean;
    title?: string;
  }[];
  /** How many more files it changed than are listed. */
  more?: number;
}
export interface FlowAtCommit extends CommitSummary {
  body: string;
  path: string;
  change: 'added' | 'changed' | 'removed' | 'unchanged';
  /** The commit to compare with (the parent), when it had the flow. */
  before?: string;
  /** A removal: the last commit that changed the flow. */
  last?: string;
  /** AFS-190: whether the project's branch has the commit; if not, the branches that do. */
  onBranch?: boolean;
  branches?: string[];
}

/** Calls the server's API, for pages that keep their own routes beside `api` (AFS-225, AFS-202). */
export { call as apiCall };

/** AFS-436: one publication or schedule of the upgrade report. */
/** AFS-435: calls to one /api/v1 route by one caller. */
export interface V1Use {
  route: string;
  caller: string;
  count: number;
  lastAt: string;
}

/** AFS-437: a publication with no device scope, and who set it up. */
export interface Unscoped {
  operation: string;
  operationName: string;
  workspaceKey: string;
  projectKey: string;
  title: string;
  owner?: string;
}

export interface UpgradeItem {
  operation: string;
  operationName: string;
  workspaceKey: string;
  projectKey: string;
  branch: string;
  /** The commit it runs now. */
  runs?: string;
  /** A publication: its title, and true when following was chosen. */
  title?: string;
  chosen?: boolean;
  /** A schedule: its id, name and whether it is on. */
  schedule?: string;
  name?: string;
  enabled?: boolean;
}
