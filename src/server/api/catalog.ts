// Every address of the server's API, described once: what it does, who may call it, and which
// workspace it reaches. From this list come the OpenAPI document (/api/v1/openapi.json) and the
// check that keeps a token made for one workspace inside it. A route under /api/ or /git/ that
// is not in the list stops the server from being built, so none goes undescribed or unchecked. So
// does one elsewhere (/mcp, /healthz) that does not say itself who may call it (`config.open`).
import type { FastifyInstance, FastifyRequest, RouteOptions } from 'fastify';
import type { Kysely } from 'kysely';
import { accessOf, atLeast, type Level } from '../access/grants';
import { READS } from '../audit/routes';
import { SIGN_IN } from '../auth/guards';
import type { Schema } from '../db/schema';
import { type McpToolDoc, mcpTools } from '../mcp/routes';
import { serverMeta } from '../meta';
import { ANSWERS, type Answer, EMPTY, EVENTS, json, list, one, SCHEMAS } from './schemas';
import { watchStream } from './streams';
import { type ApiVersion, versionOf } from './versions';

/** Who may call a route. */
export type Who =
  | 'anyone'
  | 'signed in'
  | 'session'
  | 'administrators'
  | 'administrator session'
  | 'push hook token'
  // Access levels (AFS-27), on what the route reaches: the flow when it reaches one, else the
  // workspace; "can see" is any grant in the workspace (or on a flow of the project).
  | 'can see'
  | 'ro'
  | 'operator'
  | 'rw'
  | 'ro on the workspace'
  | 'rw on the workspace'
  // AFS-397: the workspace's managers (a Manage grant on it) and administrators.
  | 'manage on the workspace'
  // AFS-175: an action's grant, operator on its flow, or an administrator; the route checks it
  // (ADR-0036: the access levels do not know action grants).
  | 'may run the published operation'
  // AFS-328 (ADR-0041 §0): a worker's own token (`afsw_`), which reaches only the worker routes;
  // and a registration token (`afsr_`) in the body, spent once.
  | 'worker'
  | 'worker registration token';

/**
 * Which workspace a route reaches, for a token made for one workspace: one named by a route
 * parameter (directly, or through a project, operation, run or credential), by the
 * project in the query, or none: then such a token may not call it. `self`: only the caller's
 * own session and tokens; `anyone`: needs no sign-in.
 */
/** AFS-135: what a route says of something that does not exist, for what it reaches. */
export function missingOf(reach: Reach): string {
  if (typeof reach !== 'object') return 'Nothing here';
  if ('workspace' in reach || 'gitWorkspace' in reach) return 'No such workspace';
  if ('project' in reach || 'projectQuery' in reach) return 'No such project';
  if ('config' in reach) return 'No such operation';
  if ('run' in reach) return 'No such run';
  if ('credential' in reach) return 'No such credential';
  if ('environment' in reach) return 'No such environment';
  if ('inventory' in reach) return 'No such inventory';
  if ('grant' in reach) return 'No such grant';
  if ('draft' in reach) return 'No such draft';
  if ('awxImport' in reach) return 'No such AWX import';
  return 'Nothing here';
}

export type Reach =
  | 'self'
  | 'anyone'
  | 'server'
  | { workspace: string }
  | { project: string }
  | { config: string }
  | { run: string }
  | { credential: string }
  | { environment: string }
  /** AFS-424: a workspace inventory, which reaches its workspace. */
  | { inventory: string }
  | { grant: string }
  | { gitWorkspace: string }
  /**
   * A list narrowed by its query: to a project, else to an operation (its project's),
   * else (AFS-274) to a workspace by its key. `narrows` (AFS-499): with none of them, the route
   * itself keeps a token made for one workspace to that workspace.
   */
  | { projectQuery: string; operationQuery?: string; workspaceQuery?: string; narrows?: true }
  /** AFS-76: a flow's draft, which reaches its project and flow. */
  | { draft: string }
  /** AFS-46: an AWX import or preview, which reaches its project. */
  | { awxImport: string };

export interface RouteDoc {
  summary: string;
  tag: string;
  who: Who;
  reach: Reach;
  /**
   * AFS-245: what it answers (api/schemas.ts): in the OpenAPI document, and checked against real
   * answers in the route tests. Absent: not described yet.
   */
  returns?: Answer;
}

const S = (tag: string, who: Who, reach: Reach) => (summary: string, returns?: Answer) => ({
  summary,
  tag,
  who,
  reach,
  ...(returns ? { returns } : {}),
});
const W = { workspace: 'id' } as const;
const P = { project: 'id' } as const;
const C = { config: 'id' } as const;
const R = { run: 'id' } as const;
const D = { draft: 'id' } as const;
const A = { awxImport: 'id' } as const;
const K = { credential: 'id' } as const;
const E = { environment: 'id' } as const;
const I = { inventory: 'id' } as const;

/**
 * AFS-255: an operation's heading from its summary: the words before the first "; ", ": " or
 * " (" (when that leaves a few words), without backticks, at most about 90 characters.
 */
export function headingOf(summary: string): string {
  const plain = summary.replace(/`/g, '');
  const cut = plain.search(/; |: | \(/);
  const head = cut >= 12 ? plain.slice(0, cut) : plain;
  if (head.length <= 90) return head;
  const at = head.lastIndexOf(' ', 88);
  return `${head.slice(0, at > 40 ? at : 88)}…`;
}

export const ROUTES: Record<string, RouteDoc> = {
  'GET /api/meta': S(
    'Server',
    'anyone',
    'anyone',
  )(
    'AFS-435: the API versions this server serves (`apis`: v2 and v1, each with its features), its version and the designer it carries. A client made for v2 reads it before its first write and does not write when v2 is missing. Every route here is also served at /api/v2',
    one('ApiMeta'),
  ),
  'GET /api/v1/meta': S(
    'Server',
    'anyone',
    'anyone',
  )('What the server is: name, version, API', one('Meta')),
  'GET /api/v1/openapi.json': S(
    'Server',
    'anyone',
    'anyone',
  )('This API as an OpenAPI document', json(ANSWERS.openApi)),
  'GET /api/v1/setup': S(
    'Server',
    'anyone',
    'anyone',
  )('Whether the first administrator is needed', json(ANSWERS.setupNeeded)),
  'POST /api/v1/setup': S(
    'Server',
    'anyone',
    'anyone',
  )('Make the first administrator with the setup code from the log', one('User', 201)),

  'POST /api/v1/session': S(
    'Session',
    'anyone',
    'anyone',
  )('Sign in with a login and password', one('User')),
  'GET /api/v1/session': S(
    'Session',
    'signed in',
    'self',
  )('Who is signed in (with the header X-AFS-Session: optional, 204 when nobody is)', {
    ...one('User'),
    also: 204,
  }),
  'DELETE /api/v1/session': S('Session', 'anyone', 'self')('Sign out', EMPTY),
  'PATCH /api/v1/session': S(
    'Session',
    'session',
    'self',
  )('Change your own name and email address; a webhook only as an administrator', one('User')),
  'PUT /api/v1/session/password': S(
    'Session',
    'session',
    'self',
  )('Change your own password', EMPTY),
  'GET /api/v1/session/access': S(
    'Session',
    'signed in',
    'self',
  )(
    'Your own access, workspace by workspace (level, flows of your own, approves, through), and the administrators who give access',
    json(ANSWERS.myAccess),
  ),

  'GET /api/v1/session/preferences': S(
    'Session',
    'signed in',
    'self',
  )(
    'Your own choices: `home` (inbox or operations; unset: Operations when you can run an operation and edit nothing, else Inbox) and `favourites`, the ids of the published operations you starred (one you can no longer run stays listed and is not shown)',
    json(ANSWERS.preferences),
  ),
  'PATCH /api/v1/session/preferences': S(
    'Session',
    'signed in',
    'self',
  )(
    'Choose your home page: `home` inbox, operations, or null for the default your rights suggest. A new grant does not change it',
    json(ANSWERS.preferences),
  ),
  'PUT /api/v1/operations/published/:id/favourite': S(
    'Published operations',
    'signed in',
    'self',
  )('Star a published operation: it is listed under Favourites', json(ANSWERS.preferences)),
  'DELETE /api/v1/operations/published/:id/favourite': S(
    'Published operations',
    'signed in',
    'self',
  )('Unstar a published operation', json(ANSWERS.preferences)),

  'GET /api/v1/tokens': S('Tokens', 'signed in', 'self')('Your access tokens', list('TokenInfo')),
  'POST /api/v1/tokens': S(
    'Tokens',
    'session',
    'self',
  )(
    'Make an access token (shown once); optionally read-only or for one workspace',
    one('NewToken', 201),
  ),
  'DELETE /api/v1/tokens/:id': S('Tokens', 'session', 'self')('Revoke one of your tokens', EMPTY),
  'GET /api/v1/users/:id/tokens': S(
    'Tokens',
    'administrators',
    'server',
  )("A user's tokens", list('TokenInfo')),
  'POST /api/v1/users/:id/tokens': S(
    'Tokens',
    'administrator session',
    'server',
  )('Make a token for a service account (shown once)', one('NewToken', 201)),
  'DELETE /api/v1/users/:id/tokens/:token': S(
    'Tokens',
    'administrators',
    'server',
  )("Revoke a user's token", EMPTY),

  'GET /api/v1/users': S(
    'People',
    'administrators',
    'server',
  )('Users and service accounts', list('User')),
  'POST /api/v1/users': S(
    'People',
    'administrators',
    'server',
  )(
    'Add a user, or a service account (`service: true`, no password). With a password or `admin: true` it takes a session, not a token',
    one('User', 201),
  ),
  'GET /api/v1/users/:id': S('People', 'administrators', 'server')('One user', one('User')),
  'PATCH /api/v1/users/:id': S(
    'People',
    'administrators',
    'server',
  )(
    'Change a user: name, contact, administrator, disabled. Making someone an administrator takes a session, not a token',
    one('User'),
  ),
  'PUT /api/v1/users/:id/password': S(
    'People',
    'administrators',
    'server',
  )("Set a user's password (not a service account's)", EMPTY),
  'DELETE /api/v1/users/:id': S('People', 'administrators', 'server')('Delete a user', EMPTY),
  'GET /api/v1/groups': S('People', 'administrators', 'server')('Groups', list('Group')),
  'POST /api/v1/groups': S('People', 'administrators', 'server')('Add a group', one('Group', 201)),
  'GET /api/v1/groups/:id': S('People', 'administrators', 'server')('One group', one('Group')),
  'PATCH /api/v1/groups/:id': S(
    'People',
    'administrators',
    'server',
  )('Change a group', one('Group')),
  'PUT /api/v1/groups/:id/members': S(
    'People',
    'administrators',
    'server',
  )("Set a group's members", one('Group')),
  'DELETE /api/v1/groups/:id': S('People', 'administrators', 'server')('Delete a group', EMPTY),
  'GET /api/v1/users/:id/access': S(
    'People',
    'administrators',
    'server',
  )(
    'What one person reaches, workspace by workspace: level, flows of their own, approves, through; `admin` for an administrator',
    one('UserReach'),
  ),
  'GET /api/v1/groups/:id/grants': S(
    'People',
    'administrators',
    'server',
  )(
    'The grants that name a group, in every workspace: workspace, level, the flow when on one',
    json(ANSWERS.groupGrants),
  ),
  'GET /api/v1/groups/:id/operation-grants': S(
    'People',
    'administrators',
    'server',
  )(
    'AFS-207: the published operations a group lets its members run, in every workspace',
    list('OperationGrant'),
  ),

  // AFS-580: `self`, not `server`: the route itself keeps a token made for one workspace to that one.
  'GET /api/v1/workspaces': S(
    'Workspaces',
    'signed in',
    'self',
  )('Workspaces you may see (a token made for one workspace: that one only)', list('Workspace')),
  'POST /api/v1/workspaces': S(
    'Workspaces',
    'administrators',
    'server',
  )('Add a workspace', one('Workspace', 201)),
  'GET /api/v1/workspaces/:id': S(
    'Workspaces',
    'signed in',
    W,
  )('One workspace, by id or key', one('Workspace')),
  'PATCH /api/v1/workspaces/:id': S(
    'Workspaces',
    'administrators',
    W,
  )('Change a workspace', one('Workspace')),
  'DELETE /api/v1/workspaces/:id': S(
    'Workspaces',
    'administrators',
    W,
  )('Delete an empty workspace', EMPTY),

  'GET /api/v1/workspaces/:id/projects': S(
    'Projects',
    'signed in',
    W,
  )("A workspace's projects", list('Project')),
  'POST /api/v1/workspaces/:id/projects': S(
    'Projects',
    'administrators',
    W,
  )('Add a project: one the server keeps, or a mirror of a repository', one('Project', 201)),
  'POST /api/v1/workspaces/:id/projects/check': S(
    'Projects',
    'administrators',
    W,
  )(
    "Read a repository's address before a project mirrors it: whether it answers, its branches",
    json(ANSWERS.repositoryCheck),
  ),
  'GET /api/v1/projects/:id': S(
    'Projects',
    'signed in',
    P,
  )('One project, with its sync state', one('Project')),
  'PATCH /api/v1/projects/:id': S(
    'Projects',
    'administrators',
    P,
  )('Change a project', one('Project')),
  'DELETE /api/v1/projects/:id': S(
    'Projects',
    'administrators',
    P,
  )('Delete a project (refused while runs go)', EMPTY),
  'POST /api/v1/projects/:id/move-to-source': S(
    'Projects',
    'administrators',
    P,
  )(
    'Move a project the server hosts to an external repository: its branches are pushed there, and it is the source from then on. Refused when that repository has other content',
    one('Project'),
  ),
  'POST /api/v1/projects/:id/sync': S(
    'Projects',
    'administrators',
    P,
  )('Look at the source now', one('Project')),
  'GET /api/v1/projects/:id/host-key': S(
    'Projects',
    'signed in',
    P,
  )(
    "The SSH host key the server trusts for the project's ssh source (fingerprints)",
    json(ANSWERS.hostKey),
  ),
  'POST /api/v1/projects/:id/host-key/forget': S(
    'Projects',
    'administrators',
    P,
  )(
    'Forget the trusted host key of the ssh source (after a change you expected) and look again: the key found is trusted',
    one('Project'),
  ),
  'GET /api/v1/samples': S(
    'Projects',
    'signed in',
    'server',
  )('The sample projects a hosted project can start from', json(ANSWERS.samples)),
  'POST /api/v1/projects/:id/start': S(
    'Projects',
    'signed in',
    P,
  )(
    'The first commit of a hosted project with none: {"sample"}, or a zip or tar.gz as the body',
    one('Project', 201),
  ),
  'GET /api/v1/projects/:id/branches': S(
    'Projects',
    'signed in',
    P,
  )(
    "A project's branches: names, and each with its newest commit, commits not on the project's branch and the operations that run it",
    json(ANSWERS.branches),
  ),
  'POST /api/v1/projects/:id/branches': S(
    'Projects',
    'signed in',
    P,
  )(
    'Make a branch from a branch or a commit (at the source first for a project with one)',
    json(ANSWERS.branchChanged, 201),
  ),
  'DELETE /api/v1/projects/:id/branches': S(
    'Projects',
    'signed in',
    P,
  )(
    "Delete a branch (?name=, ?force=true for one with commits not on the project's branch)",
    json(ANSWERS.branchChanged),
  ),
  'GET /api/v1/projects/:id/lost-commits': S(
    'Projects',
    'signed in',
    P,
  )(
    "Commits the project's source no longer has (kept here for a while), the newest first",
    json(ANSWERS.commitsLost),
  ),
  'POST /api/v1/projects/:id/lost-commits/:lost/seen': S(
    'Projects',
    'signed in',
    P,
  )(
    'Says that somebody read it: real runs that nobody starts by hand go on',
    json(ANSWERS.commitsLostOne),
  ),
  'GET /api/v1/projects/:id/pushes': S(
    'Projects',
    'signed in',
    P,
  )(
    'Pushes through the server, newest first: who, how (`kind`), the new commit and its message',
    list('Push'),
  ),
  'GET /api/v1/projects/:id/flows': S(
    'Projects',
    'signed in',
    P,
  )(
    "The flows at the project's commit, with their findings and newest run (`lastRun`)",
    one('FlowList'),
  ),
  'GET /api/v1/projects/:id/flows/view': S(
    'Projects',
    'signed in',
    P,
  )('One flow as the designer shows it (at a commit when asked)', json(ANSWERS.flowView)),
  'POST /api/v1/projects/:id/flows/catalog': S(
    'Projects',
    'signed in',
    P,
  )(
    "The module catalog of a flow's image as the designer asks it while showing the flow (search, doc, names, status); 202 while it is first read",
    { ...json(ANSWERS.catalog), also: 202 },
  ),
  'GET /api/v1/projects/:id/events': S(
    'Projects',
    'signed in',
    P,
  )(
    "The project's branch as it moves, as server-sent events: `commit` at once, then `moved` (from, to)",
    EVENTS('commit and moved: where the branch is'),
  ),
  'GET /api/v1/projects/:id/changes': S(
    'Projects',
    'signed in',
    P,
  )(
    "The flows that differ between `from` and the project's commit (or `to`): added, changed or removed (`movedTo`: the file git takes for the same flow under a new name), and who changed them",
    json(ANSWERS.flowChanges),
  ),
  'GET /api/v1/projects/:id/flows/history': S(
    'Projects',
    'signed in',
    P,
  )('The commits that changed a flow, newest first', json(ANSWERS.flowHistory)),
  // AFS-45 (ADR-0041 §5): scenario tests on the server.
  'GET /api/v1/projects/:id/scenarios': S(
    'Projects',
    'signed in',
    P,
  )(
    "A flow's scenarios (?path=) at a commit (?commit=, else the newest of ?branch= or the project's branch): its verdict (passed, failed, simulated only, not checked) and each scenario's; ?text=true adds the scenarios file as written",
    json(ANSWERS.scenarios),
  ),
  'GET /api/v1/projects/:id/scenarios/history': S(
    'Projects',
    'signed in',
    P,
  )(
    'The commits that changed a flow or its scenarios (?path=), newest first, each with its scenario verdict; `next` is the ?skip= of the next page',
    json(ANSWERS.scenarioHistory),
  ),
  'GET /api/v1/projects/:id/scenarios/verdicts': S(
    'Projects',
    'signed in',
    P,
  )(
    'The scenario verdicts of the flows checked at these commits (?commits=, full hashes separated by commas), of the flows the caller may see',
    json(ANSWERS.scenarioVerdicts),
  ),
  'POST /api/v1/projects/:id/scenarios/checks': S(
    'Projects',
    'signed in',
    P,
  )(
    "Checks a flow's scenarios now (operator on the flow): simulated at once, then verified in Ansible by a worker; a check of the same scenario key reuses its verdict",
    json(ANSWERS.scenarioCheckMade, 201),
  ),
  'GET /api/v1/projects/:id/commits': S(
    'Projects',
    'signed in',
    P,
  )(
    "The commits of the project's branch (or ?branch=, or up to ?commit=), newest first: ?q= keeps those whose message, author, hash or changed files have its words; ?path= a flow's commits (its flow and scenarios files); `next` is the ?skip= of the next page",
    json(ANSWERS.commits),
  ),
  'GET /api/v1/projects/:id/commits/:commit': S(
    'Projects',
    'signed in',
    P,
  )(
    'One commit: author, time, message, and the files it changed (added, changed, removed or renamed from another path; flows with their title)',
    json(ANSWERS.commit),
  ),
  'GET /api/v1/projects/:id/flows/commit': S(
    'Projects',
    'signed in',
    P,
  )(
    "What a commit did to a flow (added, changed, removed or nothing), with its author, time and message, the commit to compare with, and whether the project's branch has it (else the branches that do); ?commit= is a full commit id or its start (7 characters or more)",
    json(ANSWERS.flowAtCommit),
  ),
  'GET /api/v1/library/subflows': S(
    'Library',
    'signed in',
    'server',
  )(
    "The subflows the server's library projects offer, of the libraries whose workspace you may read: source (afs://…), title, flow, version and commit; and `projects`, those library projects, also one that offers no subflow yet, with `mayWrite` where you may save a subflow to it (rw on its workspace)",
    json(ANSWERS.librarySubflows),
  ),
  'GET /api/v1/library/subflow': S(
    'Library',
    'signed in',
    'server',
  )('One library subflow as it is now, to copy (?from=afs://…)', json(ANSWERS.librarySubflow)),
  'GET /api/v1/projects/:id/files': S(
    'Files',
    'signed in',
    P,
  )(
    "The files of the project's branch (or ?branch=): path, size, program or link",
    json(ANSWERS.files),
  ),
  'GET /api/v1/projects/:id/files/content': S(
    'Files',
    'signed in',
    P,
  )('A file at a commit: text as text/plain, anything else (or ?download=true) as a download', {
    text: 'text/plain',
    description:
      'The file as text; a file that is not text (or with download) comes as application/octet-stream',
  }),
  'GET /api/v1/projects/:id/files/history': S(
    'Files',
    'signed in',
    P,
  )(
    'The commits that changed a file or folder up to a commit, newest first',
    json(ANSWERS.fileHistory),
  ),
  'POST /api/v1/projects/:id/vars': S(
    'Files',
    'signed in',
    P,
  )(
    "Where a value comes from: the variables the repository defines at a commit (the inventory a run uses, or ansible.cfg's; group_vars and host_vars; the `roles` and the playbooks and task files (`files`) a flow runs), with file, line and precedence; never a secret value",
    json(ANSWERS.varIndex),
  ),
  'POST /api/v1/projects/:id/files': S(
    'Files',
    'signed in',
    P,
  )(
    'Save a change set as one commit on a branch: write (text or base64), delete, move (files or folders) and unpack (a zip or tar.gz into a folder); refused when the branch changed the same files since `base` (a change may name the commit it was made on itself, as its own `base`). Operations that run a flow it deletes or moves have their schedules turned off (`turnedOff`), unless `repoint` makes those of a moved flow run it from its new file (`repointed`). `stillOn`: the published operations that read what changed and go on with an older commit; `unusedValues`: values kept for inputs the flows no longer have',
    { ...json(ANSWERS.filesSaved, 201), also: 200 },
  ),
  // AFS-225 (ADR-0040 §1): the inventory editor.
  'GET /api/v1/projects/:id/inventory': S(
    'Inventory',
    'signed in',
    P,
  )(
    "The project's inventory at a commit (?commit=, default the branch's newest; ?inventory= another one than ansible.cfg names): its sources (and whether each can be changed here, else why), groups as a tree, hosts with their groups, variables with the file and line each is written at (values of vaulted and secret-looking names masked), problems, and `inventories`, the files to choose from (when ansible.cfg names several, the first is `ansible.cfg` with `all`: those together, as a run reads them, and the default); ?host= reads one host's variables of a large inventory",
    json(ANSWERS.inventory),
  ),
  'POST /api/v1/projects/:id/inventory/changes': S(
    'Inventory',
    'signed in',
    P,
  )(
    "Change the inventory: the `inventory` tool's ops (add_host, remove_host, rename_host, move_host, add_group, remove_group, rename_group, move_group, set_var with `where`, remove_var; `file` on the last two: the file to change, for a variable written in several), all or none, at `base`, as one commit by you (`create` makes a new YAML inventory first). When ansible.cfg names no inventory, the commit names this one there, so runs that name none use it; `makeDefault` (with or without ops) does so in place of what it names now. With `preview`: the diff per file (masked), the lines saying each change and the inventory as it would be; nothing is written. 409 when the branch changed the same files since `base`; 422 with the reason for an op that cannot be done (`choose`: the files a new group could go to). `stillNamed`, in both answers: the operations, forms and schedules that still use a group or host the change renames or removes",
    { ...json(ANSWERS.inventoryChanged, 201), also: 200 },
  ),
  // AFS-202 (ADR-0040 §2): Save to Library.
  'POST /api/v1/drafts/:id/save-to-library': S(
    'Library',
    'signed in',
    D,
  )(
    "Save a subflow of the draft (`node`: its id) to a library project (`library`: `<workspace>/<project>`, rw on its workspace) as the flow `flows/<key>/<key>.flow.yaml`: its inputs and outputs become the flow's, and steps that run this repository's playbooks or roles are drafts there. One commit by you in the library project; with `link` (the default), the draft's subflow becomes the library's copy, pinned to that version and commit (an edit of the draft, taken back with undo). With `preview`: the file, version, contract, needs and whether the key is taken; nothing is written. 409 when the key is taken and `replace` is not set (a replace makes the next version); 403 without rw on the library's workspace",
    { ...json(ANSWERS.librarySaved, 201), also: 200 },
  ),
  // AFS-405: the same save from a client that edits the flow outside the server.
  'POST /api/v1/library/save': S(
    'Library',
    'signed in',
    'server',
  )(
    "Save a subflow of a flow you send (`flow`: its text, `file`: its path, `node`: the subflow's id) to a library project (`library`, rw on its workspace), as the draft route does: one commit by you, `flows/<key>/<key>.flow.yaml`. With `copy`, the roles and files the steps run that the library lacks are taken from `files` (`path` in your repository, `base64`), in the same commit; files no step needs are left out. With `preview`: the plan, with `needs[].missing` saying what to send; nothing is written. Nothing of yours is changed: `adopt` (`design`, `source`) with `library.from`, `version` and `commit` is what makes your step the library's copy. 409 when the key is taken and `replace` is not set",
    { ...json(ANSWERS.librarySaved, 201), also: 200 },
  ),
  'GET /api/v1/projects/:id/drafts': S(
    'Editing',
    'signed in',
    P,
  )('The flows being edited in the pages, each with who has edited it', list('Draft')),
  'POST /api/v1/projects/:id/drafts': S(
    'Editing',
    'signed in',
    P,
  )("Open the flow's draft (`path`), made from the project's commit when there is none", {
    ...one('Draft', 201),
    also: 200,
  }),
  'POST /api/v1/projects/:id/role-drafts': S(
    'Editing',
    'signed in',
    P,
  )(
    "Open a role (`path`: its folder, `roles/<name>`) as a flow: the role's draft, made from the project's commit when there is none. Its tasks are steps, its handlers follow them, blocks and included task files are subflows and its defaults are inputs. Save writes the role's own files (only what changed, merged with what the branch changed since); what a role cannot hold is refused",
    { ...one('Draft', 201), also: 200 },
  ),
  'GET /api/v1/drafts/:id': S(
    'Editing',
    'signed in',
    D,
  )('A draft, and its flow as the designer shows it', json(ANSWERS.draftShown)),
  'GET /api/v1/drafts/:id/events': S(
    'Editing',
    'signed in',
    D,
  )(
    'A draft as it changes, as server-sent events: `draft`, `edit` (who, which steps and fields, the flow after), `people`, `saving` (send what is being typed, then answer `/flushed`), `saved`, `discarded`; `tab` names the page',
    EVENTS('draft (the draft and its flow), edit, people, saving, saved, discarded'),
  ),
  'POST /api/v1/drafts/:id/commands': S(
    'Editing',
    'signed in',
    D,
  )(
    "One of the designer's commands, on the draft as it is now; `pasteNodes` also takes Ansible tasks, a block or a play as its `text`, and `notes` says what to look at",
    json(ANSWERS.draftEdited),
  ),
  'POST /api/v1/drafts/:id/undo': S(
    'Editing',
    'signed in',
    D,
  )(
    "Take back the caller's own last edit (`nothing` when there is none); refused when someone changed the same place since",
    json(ANSWERS.draftUndone),
  ),
  'POST /api/v1/drafts/:id/redo': S(
    'Editing',
    'signed in',
    D,
  )(
    "Bring back what the caller's own last undo took, while they made no edit since (`nothing` when there is none); refused when someone changed the same place since",
    json(ANSWERS.draftUndone),
  ),
  'POST /api/v1/drafts/:id/tidy': S(
    'Editing',
    'signed in',
    D,
  )('Lay out a level (`level`) again', json(ANSWERS.draftEdited)),
  'POST /api/v1/drafts/:id/here': S(
    'Editing',
    'signed in',
    D,
  )(
    'Say the caller is in the draft, and which step they have selected (`node`)',
    json(ANSWERS.draftPeople),
  ),
  'POST /api/v1/drafts/:id/flushed': S(
    'Editing',
    'signed in',
    D,
  )(
    "Say a page sent what it was typing for a save (the `saving` event's `flush` and `stream`)",
    EMPTY,
  ),
  'POST /api/v1/drafts/:id/save': S(
    'Editing',
    'signed in',
    D,
  )(
    "Save the draft as one commit on the project's branch (merged first when the branch moved; `choices` keeps the draft's or the branch's side per conflict, `force` the draft's side of the rest). 409 `gone` when the flow was deleted or renamed on the branch since: `putBack` makes the file again with the draft's edits. 409 `values` when the draft was begun by a version before 2.0.0 and holds values that version may have misread (the summary's `oldValues.ask`): `seenValues` saves them as they are",
    json(ANSWERS.draftSaved),
  ),
  'POST /api/v1/drafts/:id/dev-bundle': S(
    'Editing',
    'signed in',
    D,
  )(
    "Keep the draft as a commit for a check run before it is saved (on top of the commit it began from, on no branch): launch it with `dev` and the answer's `id`",
    json(ANSWERS.draftCheck, 201),
  ),
  'DELETE /api/v1/drafts/:id': S(
    'Editing',
    'signed in',
    D,
  )(
    "Discard the draft (the other pages send what they are typing first; `tab` names the caller's page); it can be brought back for 15 minutes",
    EMPTY,
  ),
  'POST /api/v1/projects/:id/drafts/restore': S(
    'Editing',
    'signed in',
    P,
  )(
    "Bring back a draft of the flow (`path`) discarded in the last 15 minutes (`draft`, its old id), as the flow's draft again with its edits and who made them; when the flow has a new draft, merged into it (`merged`; `kept` lists the places where the new draft's value stayed); asked again, it answers the draft it went to",
    json(ANSWERS.draftRestored),
  ),
  'GET /api/v1/drafts/:id/summary': S(
    'Editing',
    'signed in',
    D,
  )(
    "What the draft changes against the commit it began at, step by step (and notes and the flow's fields), with who changed each place, the steps moved on the canvas and by whom (`moves`), the wires sent elsewhere (`rewired`) and the ports a Disconnect left with no wire (`opened`, `fail` for a failure port left open), and the files Save adds (`files`); `oldValues`, for a draft begun before 2.0.0: the values that went `back` to what the file says and those to look at (`ask`); `changed` says whether there is anything to save",
    json(ANSWERS.draftSummary),
  ),
  'POST /api/v1/drafts/:id/leave': S(
    'Editing',
    'signed in',
    D,
  )(
    "Say the caller's page (`tab`) left the draft; a draft that changes nothing, with nobody else in it, is dropped (`dropped`)",
    json(ANSWERS.draftLeft),
  ),
  'GET /api/v1/drafts/:id/start-from': S(
    'Editing',
    'signed in',
    D,
  )(
    "What an empty flow can start from: samples, the repository's playbooks (ro on the workspace), AWX credentials (rw on it)",
    json(ANSWERS.startChoices),
  ),
  'GET /api/v1/drafts/:id/start-from/awx': S(
    'Editing',
    'signed in',
    D,
  )(
    "An AWX credential's workflow and job templates (`credential`); rw on the workspace",
    json(ANSWERS.startAwx),
  ),
  'POST /api/v1/drafts/:id/start-from': S(
    'Editing',
    'signed in',
    D,
  )(
    'An empty flow made from a sample, a playbook of the repository (ro on the workspace) or an AWX template (rw on it)',
    json(ANSWERS.started),
  ),
  'POST /api/v1/drafts/:id/expand-role': S(
    'Editing',
    'signed in',
    D,
  )(
    "A step that runs a role (`node`) made the subflow of the role's tasks, read at the draft's commit; `notes` say what to look at",
    json(ANSWERS.roleExpanded),
  ),
  'POST /api/v1/drafts/:id/open-role': S(
    'Editing',
    'signed in',
    D,
  )(
    'The repository folder of the role a step runs (`node`), to open with `POST /projects/:id/role-drafts`; a role of a collection is refused',
    json(ANSWERS.roleOpened),
  ),
  'POST /api/v1/drafts/:id/catalog': S(
    'Editing',
    'signed in',
    D,
  )(
    "The module catalog of the flow's image, as the designer asks it (search, doc, names, status, rebuild); 202 while it is first read",
    { ...json(ANSWERS.catalog), also: 202 },
  ),
  'POST /api/v1/projects/:id/hook': S(
    'Projects',
    'administrators',
    P,
  )('Make (or replace) the push hook token; shown once', json(ANSWERS.pushHook, 201)),
  'DELETE /api/v1/projects/:id/hook': S(
    'Projects',
    'administrators',
    P,
  )('Remove the push hook', EMPTY),
  'POST /api/v1/hooks/projects/:id/push': S(
    'Projects',
    'push hook token',
    'anyone',
  )('Called by the git host on a push: the server looks at the source', {
    ...json(ANSWERS.hookHeard, 202),
    also: 200,
  }),

  'GET /git/:workspace/:repo/info/refs': S('Git', 'signed in', { gitWorkspace: 'workspace' })(
    'git smart HTTP: what the repository has (clone, fetch, push)',
    {
      text: 'application/x-git-upload-pack-advertisement',
      description:
        "git's smart HTTP: the refs (application/x-git-receive-pack-advertisement for a push)",
    },
  ),
  'POST /git/:workspace/:repo/git-upload-pack': S('Git', 'signed in', {
    gitWorkspace: 'workspace',
  })('git smart HTTP: clone and fetch', {
    text: 'application/x-git-upload-pack-result',
    description: "git's smart HTTP: a fetch's pack",
  }),
  'POST /git/:workspace/:repo/git-receive-pack': S('Git', 'administrators', {
    gitWorkspace: 'workspace',
  })('git smart HTTP: push', {
    text: 'application/x-git-receive-pack-result',
    description: "git's smart HTTP: what the push did",
  }),

  'GET /api/v1/workspaces/:id/credentials': S(
    'Credentials',
    'signed in',
    W,
  )("A workspace's credentials (never their secrets)", list('Credential')),
  'POST /api/v1/workspaces/:id/credentials': S(
    'Credentials',
    'administrators',
    W,
  )('Add a credential; its secret goes in and is never shown', one('Credential', 201)),
  'GET /api/v1/credentials/:id': S(
    'Credentials',
    'signed in',
    K,
  )('One credential', one('Credential')),
  'PATCH /api/v1/credentials/:id': S(
    'Credentials',
    'administrators',
    K,
  )('Change a credential, or replace its secret', one('Credential')),
  // AFS-520: a value for the inventory, vaulted with a password the caller never has.
  'POST /api/v1/credentials/:id/encrypt': S(
    'Credentials',
    'signed in',
    K,
  )(
    "Encrypt a value (`value`) with a `vault` credential's password, as `ansible-vault encrypt_string` does: `text` is the vaulted text, labelled with the credential's vault id. Send it as the `value` of a `set_var` inventory change and it is written as `!vault`. Nothing decrypts it but a run with that password",
    json(ANSWERS.vaulted),
  ),
  'DELETE /api/v1/credentials/:id': S(
    'Credentials',
    'administrators',
    K,
  )('Delete a credential (refused while used)', EMPTY),
  // AFS-241: secret parts taken from a secret provider.
  'GET /api/v1/workspaces/:id/secret-providers': S(
    'Credentials',
    'administrators',
    W,
  )(
    'The secret providers open to the workspace: what a credential may read its secrets from',
    json(ANSWERS.secretProviderChoices),
  ),
  'POST /api/v1/workspaces/:id/secret-refs/test': S(
    'Credentials',
    'administrators',
    W,
  )(
    'Test read of a reference to a secret provider: whether it reads, never the value',
    json(ANSWERS.tested),
  ),

  'GET /api/v1/projects/:id/operations': S(
    'Operations',
    'signed in',
    P,
  )("A project's operations, each with its newest run you may see (`lastRun`)", list('Operation')),
  'POST /api/v1/projects/:id/operations': S(
    'Operations',
    'administrators',
    P,
  )('Add an operation (saved only if it could run)', one('Operation', 201)),
  'GET /api/v1/operations/:id': S(
    'Operations',
    'signed in',
    C,
  )('One operation, with its newest run you may see (`lastRun`)', one('Operation')),
  'PATCH /api/v1/operations/:id': S(
    'Operations',
    'administrators',
    C,
  )(
    "Change an operation: what is left out stays as it is. With `was` (settings as you read them), refused with 409 `changed_since` when somebody changed one since. `storedInputs` (AFS-400): secret inputs of the flow to store, by name; write-only, sealed with the server's key, used by every launch that gives no value of its own (schedules and published operations too) and masked in the run; null or an empty text forgets one. The launch form marks such an input `stored`. 400 for an input that is not secret",
    one('Operation'),
  ),
  'DELETE /api/v1/operations/:id': S(
    'Operations',
    'administrators',
    C,
  )('Delete an operation', EMPTY),
  'GET /api/v1/operations/:id/form': S(
    'Operations',
    'signed in',
    C,
  )(
    "The launch form: the flow's inputs with their start values. With `dev` (a draft kept for a check run): at its commit, and of its own flow when it is a role's draft",
    one('LaunchForm'),
  ),
  'POST /api/v1/operations/:id/check': S(
    'Operations',
    'signed in',
    C,
  )(
    'What a launch would run, or what stands in its way (422). `plan` is the facts it would run with (commit, flow, mode, targets and devices in order, inventory and its version, inputs with secrets only as given or stored, credentials, image, approvals, steps that change devices in a check); `expect` is their fingerprint, to launch with; `form.inventoryProblem` says why Ansible would not read the inventory to its end (the run then does not start). Send `devices` (host names) to hold the run to fewer devices than its inputs name: each must be one the launch would run on, else 422 and nothing runs',
    json(ANSWERS.launchCheck),
  ),
  'POST /api/v1/operations/:id/facts': S(
    'Operations',
    'signed in',
    C,
  )(
    "The hosts a launch would touch, read from the inventory in the launch's image; with groups: true, the inventory's groups too",
    json(ANSWERS.facts),
  ),
  'GET /api/v1/operations/:id/hosts': S(
    'Operations',
    'signed in',
    C,
  )(
    "The inventory's hosts and groups by name, for the host lists of its launch form; with ref, commit or dev, as the inventory is there (rw on the flow)",
    json(ANSWERS.publishedHosts),
  ),
  'POST /api/v1/operations/:id/launch': S(
    'Operations',
    'administrators',
    C,
  )(
    'Launch: the run goes in the queue. `expect` (from `check` with the same body) runs only that plan: when its facts changed, 409 `plan_changed` with the plan now, and nothing runs; a real run by a token at /api/v2 must send it (428 `plan_expected`). `readInventory` true reads a dynamic workspace inventory again first; `typedHosts` {hosts, group} adds hosts no inventory has to its inventory for this check run, in one of its groups (rw on the workspace). `devices` (host names) holds the run to fewer devices than its inputs name: each must be one the launch would run on, else 422 and nothing runs',
    one('Run', 201),
  ),

  'GET /api/v1/operations': S(
    'Operations',
    'signed in',
    'self',
  )(
    "Every operation you may launch, in all workspaces: the published ones you may run, as `GET /operations/published` lists them (`published` true), then the others whose flow you may launch (operator or more; `published` false: `title` is the operation's name), each by title, with your newest run of it. `flowGone` when its flow is not on the project's branch any more. Someone who may only run published operations gets those alone",
    list('LaunchableOperation'),
  ),
  'GET /api/v1/operations/published': S(
    'Published operations',
    'signed in',
    'self',
  )(
    'The published operations you may run (title, sentence, workspace, project, inventory), each with your newest run of it; `approval` when a real run of it waits at an approval, `favourite` when you starred it',
    list('PublishedOperation'),
  ),
  'GET /api/v1/operations/published/:id': S(
    'Published operations',
    'may run the published operation',
    C,
  )(
    "A published operation's form: only the inputs it asks (label, help, choices), what will happen in words, whom to ask",
    one('PublishedForm'),
  ),
  'GET /api/v1/operations/published/:id/link': S(
    'Published operations',
    'may run the published operation',
    C,
  )(
    'AFS-176: what a link to a published operation gives (its query: values by input name, `_reply` where the result goes back, `_empty` the inputs that are empty on purpose, by name between commas): the form, the values, what is missing or not right, and whether it is ready to confirm. Nothing runs',
    json(ANSWERS.publishedLink),
  ),
  'GET /api/v1/operations/published/:id/hosts': S(
    'Published operations',
    'may run the published operation',
    C,
  )(
    "The inventory's hosts and groups by name, for a host list the published operation asks",
    json(ANSWERS.publishedHosts),
  ),
  'POST /api/v1/operations/published/:id/check': S(
    'Published operations',
    'may run the published operation',
    C,
  )(
    'AFS-436: what a run with these values would run (the same body as `run`): `plan`, the facts it would run with, without the credentials, and `expect`, their fingerprint, to send with the run. Nothing runs',
    json(ANSWERS.planCheck),
  ),
  'POST /api/v1/operations/published/:id/run': S(
    'Published operations',
    'may run the published operation',
    C,
  )(
    "`expect` (from `check` with the same body) runs only that plan: 409 `plan_changed` with the plan now when it moved; a real run by a person's token at /api/v2 must send it (428), a signed link need not. `seen` (from the form) runs only what that form showed: 409 `operation_changed` with the `form` now when the mode, the commit, the inventory or the form moved; a real run by a signed-in page must send `seen` or `expect` (428 `page_outdated`). Run a published operation with the values it asks (inputs by name); an input it does not ask is refused. `devices` (host names) holds it to fewer devices, as for a launch. The run goes in the queue. `reply` (a NetBox object `dcim.device:1`, a Zabbix event `event:2048`) is where its result goes back when the operation says so. A system with no person runs it with a signed link: `Authorization: Bearer afsl_…`, in the header only",
    json(ANSWERS.publishedRunStarted, 201),
  ),
  'GET /api/v1/operations/published/runs/:id': S(
    'Published operations',
    'may run the published operation',
    R,
  )(
    'How a run of a published operation goes, in words: steps done of N, who an approval waits for, done or failed and why, whom to ask',
    one('PublishedProgress'),
  ),
  'GET /api/v1/operations/published/runs/:id/events': S(
    'Published operations',
    'may run the published operation',
    R,
  )(
    'The same, live, as server-sent events: progress, end',
    EVENTS('progress: the run of the published operation as it goes'),
  ),
  'GET /api/v1/operations/:id/publication': S(
    'Published operations',
    'signed in',
    C,
  )(
    "An operation's publication (null when it is not published), and who may run it",
    json(ANSWERS.publication),
  ),
  'PUT /api/v1/operations/:id/publication': S(
    'Published operations',
    'administrators',
    C,
  )(
    'Publish an operation, or change its publication: title, sentence, the inputs it asks, mode, confirm, on or off. What is left out of confirm, enabled, reply, scope and follow stays as it is. With `was` (the settings as you read them; `{"title": null}` for one not published yet), refused with 409 `changed_since` when somebody changed one since',
    one('Publication'),
  ),
  'GET /api/v1/operations/:id/publication/update': S(
    'Published operations',
    'administrators',
    C,
  )(
    'What "Update to latest" brings a pinned publication: the commits since its commit (at most 50), the files they change, and the fields its form loses with them. Nothing changes',
    json(ANSWERS.publicationUpdate),
  ),
  'POST /api/v1/operations/:id/publication/update': S(
    'Published operations',
    'administrators',
    C,
  )(
    'Update to latest: the publication runs `to` from now on, the commit the update answered (409 `latest_changed` when the branch moved since)',
    one('Publication'),
  ),
  'GET /api/v1/upgrade-report': S(
    'Published operations',
    'administrators',
    'server',
  )(
    'Publications and schedules with real runs that follow a branch, each with the commit it runs now. They keep working; pin them to run one commit. `unusedValues`: values kept for inputs flows no longer have, for which runs are refused',
    json(ANSWERS.upgradeReport),
  ),
  'DELETE /api/v1/operations/:id/publication': S(
    'Published operations',
    'administrators',
    C,
  )('Unpublish an operation (its run grants go too)', EMPTY),
  'POST /api/v1/operations/:id/publication/grants': S(
    'Published operations',
    'administrators',
    C,
  )(
    'Let a user or group run the published operation (nothing else of the workspace)',
    one('OperationGrant', 201),
  ),
  'DELETE /api/v1/operations/:id/publication/grants/:grant': S(
    'Published operations',
    'administrators',
    C,
  )('Take back who may run the published operation', EMPTY),
  'GET /api/v1/operations/:id/publication/tokens': S(
    'Published operations',
    'administrators',
    C,
  )("A published operation's signed links, by name (never the tokens)", list('PublicationToken')),
  'POST /api/v1/operations/:id/publication/tokens': S(
    'Published operations',
    'administrators',
    C,
  )(
    'Make a signed link for a system with no person (a Zabbix action, a NetBox webhook): a token that runs this published operation only, as you, shown this once. In a session only',
    json(ANSWERS.newPublicationToken, 201),
  ),
  'DELETE /api/v1/operations/:id/publication/tokens/:token': S(
    'Published operations',
    'administrators',
    C,
  )('Revoke a signed link: it stops at once', EMPTY),
  'GET /api/v1/workspaces/:id/operation-grants': S(
    'Published operations',
    'administrators',
    W,
  )("Who may run the workspace's published operations", list('OperationGrant')),
  'GET /api/v1/workspaces/:id/published-operations': S(
    'Published operations',
    'administrators',
    W,
  )(
    'Every published operation of the workspace, on or off, with who may run it through a grant (operators of its flow and administrators may too)',
    json({ type: 'array', items: ANSWERS.workspacePublished }),
  ),

  'GET /api/v1/runs': S('Runs', 'signed in', {
    projectQuery: 'project',
    operationQuery: 'operation',
    workspaceQuery: 'workspace',
    narrows: true,
  })(
    "Runs, newest first (a token made for one workspace: that workspace's); filters workspace (a key), project, flow, state, operation (an operation's id), by (who asked, a login), worker (the id or name of the worker that took it), q (words in the flow's name or file, the operation's name or a login; or a run number); `limit` and `before` (the last run's createdAt,number,id, or a time) for paging",
    list('Run'),
  ),
  'GET /api/v1/runs/:id': S(
    'Runs',
    'signed in',
    R,
  )(
    'One run, with its credentials by name (`credentialNames`), the environment its image came from (`environment`) and the targets Ansible skipped because the inventory does not have them (`skippedTargets`)',
    one('Run'),
  ),
  'GET /api/v1/runs/:id/output': S(
    'Runs',
    'signed in',
    R,
  )('What Ansible wrote, secrets hidden (text); `from` for what came after', {
    text: 'text/plain',
    description: "The run's output, as text",
  }),
  'GET /api/v1/runs/:id/view': S(
    'Runs',
    'signed in',
    R,
  )('How the run went, step by step, as the designer shows it', json(ANSWERS.runView)),
  'GET /api/v1/runs/:id/hosts/:node/:host': S(
    'Runs',
    'signed in',
    R,
  )('What one host did in one step', json(ANSWERS.hostOutput)),
  'GET /api/v1/runs/:id/hosts/:host': S(
    'Runs',
    'signed in',
    R,
  )('What one host did in the run, step by step', json(ANSWERS.hostSteps)),
  'GET /api/v1/runs/:id/events': S(
    'Runs',
    'signed in',
    R,
  )(
    'The run as it goes, as server-sent events: run, view, output, end, and `alive` every 15 seconds while the server can read it (every stream has it)',
    EVENTS('run, view, output and end: the run as it goes'),
  ),
  'POST /api/v1/runs/:id/cancel': S(
    'Runs',
    'administrators',
    R,
  )('Stop a run; 409 when it has already ended', one('Run', 202)),
  'POST /api/v1/runs/:id/give-up': S(
    'Runs',
    'administrators',
    R,
  )(
    'Give up on an out-of-contact run (its remote worker fell silent): it is lost now, with how far it got as the server knows it, so it can be run again on another worker before its contact limit. Its worker may still be running it: when it reconnects it is told to stop, and its report is still kept. Also a run whose container engine does not answer (engineAway): Ansible may go on in its container until the engine answers, then the container is removed. 409 for any other run',
    one('Run'),
  ),
  'POST /api/v1/runs/:id/step': S(
    'Runs',
    'administrators',
    R,
  )(
    'Drive a step-by-step run: `command` step (run the next step, pause again), continue (run on to a pause point), pause (pause before the next step), stop (end before the next step), retry (a debug run paused where hosts failed: run the step again on them; changes on hosts are not undone); `pause`: the pause that step, continue or retry answers, its id as GET /runs/:id/view has it (`step.paused.id`; also in the inbox): 409 when the run waits at another pause by then or went on, so nothing runs that was not looked at (send it always; without it the command answers whichever pause is current); `points`: new pause points (step ids, or a step key when only one step has it; in a debug run also {node, condition, hits, log}; a point on no step of the flow of the run: 422); `failures` {failed, unreachable}: which failures pause a debug run. A debug run is driven by who launched it and administrators (Stop: operators too)',
    one('Run', 202),
  ),
  'POST /api/v1/runs/:id/inspect': S(
    'Runs',
    'signed in',
    R,
  )(
    "Ask a paused debug run (who launched it, or an administrator): `op` scopes (a host's scopes; `facts` lists facts too), vars (`scope`, `path`, `start`, `count`), facts, eval (`expr` for `host`; lookups refused, 2 s limit) or watch (`exprs` for `hosts`, all paused hosts by default). Waits for the run's answer, masked by the run. 409 when the run is not a debug run or goes on another server; 410 when the pause or the run has ended. Audited with the op and the expression, never the answer",
    json(ANSWERS.inspect),
  ),
  'GET /api/v1/runs/:id/debug': S(
    'Runs',
    'signed in',
    R,
  )(
    "What a debug run's pauses showed (scopes and watches, masked), kept with the run (at most 1 MB): for who launched it and administrators",
    json(ANSWERS.debugKept),
  ),
  'GET /api/v1/projects/:id/approvers': S(
    'Approvals',
    'signed in',
    P,
  )(
    'Who an approval of a flow (`path`) asks when its approvers are empty: the people and groups holding approve on the flow or its workspace, by name; and whether the workspace lets who launched a run decide it (`selfApprove`)',
    json(ANSWERS.approvers),
  ),
  'GET /api/v1/projects/:id/pause-points': S(
    'Runs',
    'signed in',
    P,
  )(
    'Your pause points on a flow (`path`): the steps your step-by-step runs of it pause before',
    json(ANSWERS.pausePoints),
  ),
  'PUT /api/v1/projects/:id/pause-points': S(
    'Runs',
    'signed in',
    P,
  )(
    'Keep your pause points on a flow (`path`, body `points`: step ids, or a step key when only one step has it, or {node, condition, hits, log} for debug runs; a point on no step of the flow: 422; `failures` {failed, unreachable}: which failures pause your debug runs); your step-by-step runs of it going now get them too',
    json(ANSWERS.pausePoints),
  ),
  'GET /api/v1/projects/:id/watches': S(
    'Runs',
    'signed in',
    P,
  )(
    'Your watch expressions on a flow (`path`): what Watch asks your debug runs of it at each pause',
    json(ANSWERS.watches),
  ),
  'PUT /api/v1/projects/:id/watches': S(
    'Runs',
    'signed in',
    P,
  )(
    'Keep your watch expressions on a flow (`path`, body `exprs`: at most 20 Jinja expressions, without {{ }}); kept for you, not for the browser',
    json(ANSWERS.watches),
  ),
  'GET /api/v1/runs/:id/relaunch': S(
    'Runs',
    'signed in',
    R,
  )(
    "What Run again offers: the run's hosts in sets (failed, unreachable, stopped, handled, notOk) with the step each went wrong at, the outcome line, what a host limit changes in the flow (`risks`), and its approvals",
    json(ANSWERS.relaunchOffer),
  ),
  'GET /api/v1/projects/:id/awx/templates': S(
    'Projects',
    'signed in',
    P,
  )(
    "The job and workflow templates an AWX or AAP credential's token reaches (`credential`, of the project's workspace and kind awx), a page of 25 at a time (`page`; `search` asks AWX): kind, id, name, playbook, survey, schedule count, and `before`, the flow an earlier import made of it. `awx` names AWX's host, version and API base (/api/v2/, or /api/controller/v2/ on AAP 2.5). Audited as project.awx-read",
    json(ANSWERS.awxTemplates),
  ),
  'POST /api/v1/projects/:id/awx/templates': S(
    'Projects',
    'signed in',
    P,
  )(
    'The same from an export file (`file`: base64 of `awx export --job_templates --workflow_job_templates --schedules`, at most 10 MB)',
    json(ANSWERS.awxTemplates),
  ),
  'POST /api/v1/projects/:id/awx/previews': S(
    'Projects',
    'signed in',
    P,
  )(
    "Reads the templates (`source` {credential} or {file}; `templates` [{kind, id}] from AWX, [{kind, name}] from a file; at most 50) and their schedules, and keeps a preview for a day: each template's flow file, steps and drafts, playbooks the repository lacks, notes, operation, AWX inventory with the repository file suggested, AWX credentials with the workspace's suggested (or later), start values and secret-looking variables left out, image, schedules (turned off; a rule the server cannot say is listed). `branch`: the new branch (default awx-import-<date>). Answers within 2 minutes: templates not read by then are in `notRead`",
    json(ANSWERS.awxImport, 201),
  ),
  'GET /api/v1/projects/:id/awx/imports': S(
    'Projects',
    'signed in',
    P,
  )(
    "The project's AWX imports and previews, newest first: who, when, the source (a credential's name or export file), AWX's host, the branch, the commit and each template with what it became",
    json(ANSWERS.awxImports),
  ),
  'GET /api/v1/awx-imports/:id': S(
    'Projects',
    'signed in',
    A,
  )('One AWX import or preview', json(ANSWERS.awxImport)),
  'POST /api/v1/awx-imports/:id/import': S(
    'Projects',
    'signed in',
    A,
  )(
    "Imports a kept preview into a new branch made from the project's (`branch`; never the project's own): one commit of every flow by you, an operation per template (Check mode, on that branch) with `inventories` (AWX name to a repository file; an empty name for a template with none in AWX) and `credentials` (AWX name to a workspace credential; none: left to add), and its schedules turned off. `skip`: indexes of templates left out. Answers `{branch, commit, flows, operations, schedules, left}`; 409 when the branch exists or the preview was imported",
    json(ANSWERS.awxImported, 201),
  ),
  'GET /api/v1/projects/:id/first-check': S(
    'Projects',
    'signed in',
    P,
  )(
    "What a first check run of a playbook offers on a branch (`branch`, else the project's): the branch's playbooks, the repository's inventories (`cfgInventory`: the one ansible.cfg names), the workspace's machine credentials and environments, the image a run gets without one, the flow files there are, and the project's operation names (`operations`), so the operation made is named as the server will name it",
    json(ANSWERS.firstCheckOffer),
  ),
  'POST /api/v1/projects/:id/first-check': S(
    'Projects',
    'signed in',
    P,
  )(
    'From a playbook to its first check run in one press: imports `playbook`, commits flows/<key>/<key>.flow.yaml on `branch` (one commit, you its author; a key that is taken gets -2), makes the operation "<name> (check)" in Check mode with `inventory`, `credentials` (none is allowed: hosts that need one are unreachable) and `environment`, and queues a check run. What fails after the commit is said in `left`, with what was made. 404 for a file that is not a playbook of the branch. With `flow` in place of `playbook` (a flow file of the branch): nothing is committed; the operation is made for that flow and its check run queued. 422 when both or neither are given',
    json(ANSWERS.firstCheck, 201),
  ),
  'POST /api/v1/projects/:id/make-operation': S(
    'Projects',
    'signed in',
    P,
  )(
    'An operation to keep, made without the canvas from one of `playbook`, `script` (a .py or .sh file) or `flow` of `branch`. A playbook or a script gets a flow of one step bound to it, committed as flows/<key>/<key>.flow.yaml (one commit, you its author); a flow is taken as it is. A script\'s `fields` (names, as script-fields reads them) become the flow\'s inputs and the script\'s arguments; `runs` says where and how often it runs: `targets` (on each device), `controller` (on the controller, once for each device) or `once` (on the controller, once, with the list of devices). The operation is "<name>", or "<name> 2" when that is taken, with `inventory`, `credentials` and `environment`. No run is started. What fails after the commit is said in `left`',
    json(ANSWERS.firstCheck, 201),
  ),
  'GET /api/v1/projects/:id/script-fields': S(
    'Projects',
    'signed in',
    P,
  )(
    "The fields a script of the branch (`path`, a .py or .sh file; `branch`, else the project's) takes, as far as its text says, without running it: argparse arguments (name, type, flag, default, help, choices, required) and the keys it reads from its JSON input. Empty when none is found; `tooLarge` when the script is past what is read",
    json(ANSWERS.scriptFields),
  ),
  'GET /api/v1/runs/:id/hosts': S(
    'Runs',
    'signed in',
    R,
  )(
    "How each host of a run that ended went, one line per host (`page`, 500 a page; `count`, the key of one of `counts`: only the hosts it counts, and `total` is theirs): `outcome` changed, not changed (what its steps reported to Ansible, in a check what they would change: not an effect checked on the device), went well (a run that does not say what changed), failed, unreachable, stopped or not reached; `step` where it went wrong; `stoppedWhere` before, after, at or in that step for a stopped host; `end` the end of the flow it reached ({key, title, label, failed}: `label` is the end's result label, else its title); `rolledBack` when a rollback step ran for it (then `ok` is false, whatever end it reached); `recovery` verified, failed or not verified: what is known of the device after the rollback (verified only when a step that verifies the recovery then went well for it); `effect` verified, none expected or unknown: what is known of the device itself, apart from what Ansible reported (none expected only where no step that ran could have changed it: in a check a module or role step only reports, in a real run it reported no change; unknown where a shell, command, raw, script or playbook step ran, a real change went unchecked, a step failed or the run stopped in one); `error` the first failed task's message, masked, at most 300 characters; `notApproved` rejected or timed out when its approval let it go no further. `counts` the run's hosts counted once each by where they ended, adding up to the total: an end of the flow (`end:<key>`, by its label), else rolled back (a rollback ran for it, whatever end it reached), recovery failed (its rollback or the check of its recovery failed), failed, unreachable, stopped, not reached or unknown (the run does not say). Empty while the run goes",
    json(ANSWERS.runHosts),
  ),
  'GET /api/v1/runs/:id/hosts.csv': S(
    'Runs',
    'signed in',
    R,
  )(
    "The devices of a run that ended as a CSV file, one row each as the run's report lists them: device, outcome, effect, end, recovery, step, first error, then one column per flow output (the run's secret values masked). 409 while the run goes",
    {
      text: 'text/csv',
      description: 'One row per device, with a header row',
    },
  ),
  'GET /api/v1/runs/:id/status': S(
    'Runs',
    'signed in',
    R,
  )(
    "Where a run is now, for its report's status: `stepAt` the step it runs ({at, of, title}, counted as the progress bar counts them), `devices` how many it has, `waiting` the approval it waits at (step, who may decide it by name, since, `deadline` until when, `timeout` the step its hosts go to when nobody decides by then, `gate` the approval's node id)",
    json(ANSWERS.runStatus),
  ),
  'POST /api/v1/runs/:id/relaunch/check': S(
    'Runs',
    'administrators',
    R,
  )(
    'AFS-436: what Run again with this body would run (the same body as Run again): `plan`, the facts it would run with and `again` (the run, and the hosts it is limited to, in order), and `expect`, their fingerprint, to send with it. `devices`: the hosts it starts on now, by name (absent when only the run finds out), and `added`: those of them the run was not for, such as a host that joined its group since. Nothing runs',
    json(ANSWERS.relaunchCheck),
  ),
  'POST /api/v1/runs/:id/relaunch': S(
    'Runs',
    'administrators',
    R,
  )(
    "`expect` (from `relaunch/check` with the same body) runs only that plan: 409 `plan_changed` with the plan now when it moved; a real run by a token at /api/v2 must send it (428). The run again, as a new run, through the launch's checks (its operation's credentials now; approvals are asked again). Body, every field optional: `hosts` all (default), not-ok, failed, unreachable, stopped, not-finished (a run lost with its worker: the hosts in progress or not reached when contact was lost), or names of its hosts (at most 5000; they go to a limit file); `includeHandled` adds hosts whose failure the flow handled; `mode` check or real; `step` {every, points, timeoutMinutes, debug, pauseOnFailure, failures} or null (a debug run needs rw on the flow, or operator where the workspace lets operators debug); `commit` same (default) or newest; `avoidWorker` true: not on the worker a lost run was lost with. 409 while the run goes; 422 for an empty set, a run that reached no host, a host not of the run, a pause point not in the flow",
    one('Run', 201),
  ),

  'GET /api/v1/workspaces/:id/grants': S(
    'Access',
    'administrators',
    W,
  )('The grants of a workspace: who has which level, on it or on one flow', list('Grant')),
  'POST /api/v1/workspaces/:id/grants': S(
    'Access',
    'administrators',
    W,
  )(
    'Give a user or group a level (ro, operator, rw, approve) on the workspace or one flow',
    one('Grant', 201),
  ),
  'PATCH /api/v1/grants/:id': S('Access', 'administrators', { grant: 'id' })(
    "Change a grant's level (ro, operator, rw) in place; approve is given and taken back on its own",
    one('Grant'),
  ),
  'DELETE /api/v1/grants/:id': S('Access', 'administrators', { grant: 'id' })(
    'Take a grant back',
    EMPTY,
  ),
  'GET /api/v1/workspaces/:id/access': S(
    'Access',
    'administrators',
    W,
  )('Who can do what in a workspace, as their grants and groups come out', json(ANSWERS.whoCan)),
  'GET /api/v1/workspaces/:id/recipients': S(
    'Operations',
    'signed in',
    W,
  )(
    'Whom an operation can tell: logins (with names) and group names, no addresses',
    json(ANSWERS.recipients),
  ),
  'GET /api/v1/projects/:id/access': S(
    'Access',
    'signed in',
    P,
  )('What you may do in a project: your level on it and on each flow', json(ANSWERS.projectAccess)),
  // AFS-212: across workspaces, as the Work pages are (ADR-0039 §10); a token made for one
  // workspace is narrowed to it by the route itself.
  'GET /api/v1/inbox': S(
    'Inbox',
    'signed in',
    'self',
  )(
    "What needs you now, in every workspace you may see: approvals you may decide, your paused and failed runs, your drafts nobody saved, the certificate's end for administrators, and your runs that wait for someone else's decision. Each item names its workspace and the verbs you may use there. With the day's numbers (`since`: the start of your day, at most 7 days back; else the last 24 hours), the last 7 days', and the server's runners. `?workspace=<key>`: of that workspace only. Items you marked read are left out, and never counted; `?read=1` lists them too, marked `read`. `counts` and `newest`: the unread items by kind, and when the newest of each began to wait",
    one('Inbox'),
  ),
  // AFS-299: one's own items; a token made for one workspace marks that workspace's only.
  'POST /api/v1/inbox/read': S(
    'Inbox',
    'signed in',
    'self',
  )(
    'Mark your inbox items read: `items`, each `{kind, id}` as the inbox lists them. Only items that wait for no one are marked (a failed or lost run of yours, your draft, the certificate notice); approvals and paused runs leave when decided or continued. Read items leave the inbox and its counts; a draft comes back when it changes, the certificate notice when fewer days are left. Not audited',
    one('InboxRead'),
  ),
  // AFS-305: Undo of a Mark read.
  'POST /api/v1/inbox/unread': S(
    'Inbox',
    'signed in',
    'self',
  )(
    'Undo of Mark read: `items`, each `{kind, id}`, are your unread items again (those you had marked read). Not audited',
    one('InboxUnread'),
  ),
  // AFS-274: across workspaces, as the Work pages are; a token made for one workspace is narrowed
  // to it by the route itself.
  'GET /api/v1/approvals': S(
    'Approvals',
    'signed in',
    'self',
  )(
    'Approvals that wait for a decision, that you may see, in every workspace; each says whether you may decide it, and its workspace. `?decided=1`: the newest 50 decided ones instead. `?workspace=<key>`: of that workspace only',
    list('WaitingApproval'),
  ),
  'GET /api/v1/runs/:id/approvals': S(
    'Approvals',
    'signed in',
    R,
  )(
    "A run's approvals: waiting or decided, by whom, when, why; whether you may decide each",
    list('Gate'),
  ),
  'POST /api/v1/runs/:id/approvals/:node': S(
    'Approvals',
    'signed in',
    R,
  )(
    "Decide an approval the run waits at: approved or rejected, with a comment; the run goes on. `evidenceVersion`: the evidence you were shown (409 `evidence_changed` with the current evidence when it is not the gate's); needed for an approval that was waiting before evidence was kept",
    one('Gate'),
  ),
  'GET /api/v1/audit': S(
    'Audit',
    'administrators',
    'server',
  )(
    'The audit log, newest first, filtered; `before` for older entries; `refs`: the workspaces, projects, operations and runs it names by id that still exist (name, page)',
    json(ANSWERS.audit),
  ),
  'GET /api/v1/audit/export': S(
    'Audit',
    'administrators',
    'server',
  )('The audit log as a CSV or JSON file', {
    text: 'text/csv',
    description:
      'The entries as CSV; with format=json, as a JSON array of entries (application/json)',
  }),
  'POST /api/v1/projects/:id/dev-bundles': S(
    'Launch',
    'signed in',
    P,
  )(
    'Send unpushed work as a git bundle (application/x-git-bundle, one ref) for a dev run: a check run of it',
    json(ANSWERS.devBundle, 201),
  ),
  'GET /api/v1/notifications': S(
    'Notifications',
    'administrators',
    'server',
  )(
    'The delivery log: each message, where it went, and how; newest first, filtered',
    list('Delivery'),
  ),
  'POST /api/v1/notifications/:id/retry': S(
    'Notifications',
    'administrators',
    'server',
  )('Try a message that was given up on again', EMPTY),
  'GET /api/v1/notifications/settings': S(
    'Notifications',
    'administrators',
    'server',
  )(
    'How the server sends: the mail server (never its password), whether webhooks are signed',
    one('NotifySettings'),
  ),
  'PUT /api/v1/notifications/smtp': S(
    'Notifications',
    'administrator session',
    'server',
  )('Set the mail server email goes through', one('NotifySettings')),
  'DELETE /api/v1/notifications/smtp': S(
    'Notifications',
    'administrator session',
    'server',
  )('Turn email off (forget the mail server)', EMPTY),
  'POST /api/v1/notifications/webhook-key': S(
    'Notifications',
    'administrator session',
    'server',
  )(
    'A new key webhooks are signed with, shown in this answer only; the old one stops working',
    json(ANSWERS.webhookKey, 201),
  ),
  'POST /api/v1/notifications/test': S(
    'Notifications',
    'administrators',
    'server',
  )('Send a test message now, by email or webhook, and say how it went', one('Delivery')),
  'GET /api/v1/workspaces/:id/environments': S(
    'Environments',
    'signed in',
    W,
  )(
    "A workspace's execution environments, with the image a launch gets now and the newest build",
    list('Environment'),
  ),
  'POST /api/v1/workspaces/:id/environments': S(
    'Environments',
    'signed in',
    W,
  )(
    'Add an execution environment: a spec the server builds (`kind: spec`), or a registered image (`kind: image`). A spec with `registry` (and a `registryCredential` of kind registry) pushes each good build there, and launches get the pushed name',
    one('Environment', 201),
  ),
  // AFS-424 (ADR-0043 stage 2): inventories kept on the server for a workspace.
  'GET /api/v1/workspaces/:id/inventories': S(
    'Inventories',
    'signed in',
    W,
  )(
    "A workspace's inventories: each one's version, how many hosts and groups it has, and the operations that run with it",
    list('WorkspaceInventory'),
  ),
  'POST /api/v1/workspaces/:id/inventories': S(
    'Inventories',
    'signed in',
    W,
  )(
    'Add an inventory (`name`, `description`, and `text`, its YAML; default: an empty one with a few lines of help). 422 for a text Ansible would refuse',
    one('WorkspaceInventory', 201),
  ),
  'GET /api/v1/inventories/:id': S(
    'Inventories',
    'signed in',
    I,
  )(
    "One inventory: its YAML text (vaulted and secret-looking values masked; a script only for who may change it) and its model, the groups as a tree, hosts with their groups and variables; ?host= reads one host's variables of a large inventory",
    json(ANSWERS.workspaceInventory),
  ),
  'PATCH /api/v1/inventories/:id': S(
    'Inventories',
    'signed in',
    I,
  )(
    "Rename an inventory or change its description; of a dynamic one (AFS-426) also `environment` (null: the server's default image), `credentials` (env and NetBox ones) and `everyMinutes` (5 to 10080, 0: only when asked), and it is read again soon. With `updatedAt` (the inventory's, as it was read): 409 when it was changed since",
    one('WorkspaceInventory'),
  ),
  'POST /api/v1/inventories/:id/read': S(
    'Inventories',
    'signed in',
    I,
  )(
    "AFS-426: read a dynamic inventory now, in its environment's image. 200 with `outcome` (ok with the read's number and counts, or the error) when it answers within 25 s, else 202 with `reading`: the inventory says how it went",
    { ...json(ANSWERS.workspaceInventoryRead), also: 202 },
  ),
  'POST /api/v1/inventories/:id/changes': S(
    'Inventories',
    'signed in',
    I,
  )(
    "Change an inventory, as a new version made at `base` (the version it was read at): the `inventory` tool's ops (add_host, remove_host, rename_host, move_host, add_group, remove_group, rename_group, move_group, set_var, remove_var; variables are written in the inventory), all or none, or the whole `text` (a value still shown hidden is the one of the same host or group and name; 422 naming it where that is not certain). `begun`, the version the text was typed from when it goes over a newer one, puts what it undoes of others first in the lines. `note` says what it did, else the lines of the change. With `preview`: the diff (masked), the lines and the inventory as it would be; nothing is written. 409 when it was saved since `base`; 422 with the reason for a change that cannot be made",
    { ...json(ANSWERS.workspaceInventoryChanged, 201), also: 200 },
  ),
  'GET /api/v1/inventories/:id/versions': S(
    'Inventories',
    'signed in',
    I,
  )(
    'The versions kept of an inventory, the newest first: what each did, by whom, when',
    json(ANSWERS.inventoryVersions),
  ),
  'GET /api/v1/inventories/:id/versions/:version': S(
    'Inventories',
    'signed in',
    I,
  )('One version of an inventory, its text masked', json(ANSWERS.inventoryVersion)),
  'POST /api/v1/inventories/:id/restore': S(
    'Inventories',
    'signed in',
    I,
  )(
    'Make an old version (`version`) the newest again, as a new version made at `base`. 409 when it was saved since `base`',
    { ...json(ANSWERS.workspaceInventoryChanged, 201), also: 200 },
  ),
  'DELETE /api/v1/inventories/:id': S(
    'Inventories',
    'signed in',
    I,
  )(
    'Delete an inventory and its versions. 409 while an operation runs with it',
    one('WorkspaceInventory'),
  ),
  'GET /api/v1/environments/:id': S(
    'Environments',
    'signed in',
    E,
  )('One execution environment', one('Environment')),
  'PATCH /api/v1/environments/:id': S(
    'Environments',
    'signed in',
    E,
  )(
    'Change an execution environment; a new spec takes effect at its next build',
    one('Environment'),
  ),
  'DELETE /api/v1/environments/:id': S(
    'Environments',
    'signed in',
    E,
  )('Delete an execution environment no operation uses, with its builds and images', EMPTY),
  'GET /api/v1/environments/:id/builds': S(
    'Environments',
    'signed in',
    E,
  )(
    'Its builds, newest first: state, image, the versions settled (lock), what the image holds (catalog), and the pushed name and digest (or why the push failed)',
    list('EnvironmentBuild'),
  ),
  'POST /api/v1/environments/:id/builds': S(
    'Environments',
    'signed in',
    E,
  )(
    'Build it now (a registered image: pull it and read what it holds); builds go one at a time',
    one('EnvironmentBuild', 201),
  ),
  'GET /api/v1/environments/:id/builds/:build/log': S(
    'Environments',
    'signed in',
    E,
  )("A build's log, as text", { text: 'text/plain', description: 'The build log, as text' }),
  'GET /api/v1/environments/:id/execution-environment.yml': S(
    'Environments',
    'signed in',
    E,
  )('The environment as ansible-builder v3 reads it, for AWX or AAP', {
    text: 'application/yaml',
    description: "ansible-builder's file for the environment's image",
  }),
  'GET /api/v1/environments/:id/catalog': S(
    'Environments',
    'signed in',
    E,
  )(
    "The collections of the environment's image whose plugin docs the server has read (`ready`), for a designer that fills its module pickers and checks from them without the image; `loading` while they are first read, `error` with why",
    json(ANSWERS.environmentCatalog),
  ),
  'GET /api/v1/environments/:id/catalog/collections/:name': S(
    'Environments',
    'signed in',
    E,
  )(
    "One collection's plugin docs from the environment's image, as the designer's catalog reads them",
    json(ANSWERS.collectionDocs),
  ),
  'GET /api/v1/default-environment': S(
    'Environments',
    'signed in',
    'self',
  )(
    "The server's default image: what runs get when their operation names no environment or image; the environment picked for it, else AFS_EE_IMAGE",
    json(ANSWERS.serverDefault),
  ),
  'PUT /api/v1/default-environment': S(
    'Environments',
    'administrators',
    'server',
  )(
    "Pick the environment whose image is the server's default (`environment`: its id), or null for AFS_EE_IMAGE",
    json(ANSWERS.serverDefault),
  ),
  'GET /api/v1/search': S(
    'Search',
    'signed in',
    'self',
  )(
    'What the words name, among what the caller may see: workspaces, projects, flows, operations, runs (by number too), environments, the pages of the app menu; people and groups for administrators. Each with the page it opens',
    list('SearchHit'),
  ),
  'GET /api/v1/galaxy/search': S(
    'Environments',
    'signed in',
    'self',
  )(
    'Collections on the collection server (AFS_GALAXY_URL) whose name or description has the words: newest version, description',
    json(ANSWERS.collections),
  ),
  'GET /api/v1/operations/:id/environment-check': S(
    'Environments',
    'signed in',
    C,
  )(
    "What the operation's flow needs (its steps and collections/requirements.yml) against what its environment's image holds, or another environment's (`environment`)",
    json(ANSWERS.environmentCheck),
  ),
  'POST /api/v1/operations/:id/environment': S(
    'Environments',
    'signed in',
    C,
  )(
    "Make an environment for the operation's flow (`name`), its spec from what the flow needs, and build it; rw on the workspace",
    one('Environment', 201),
  ),
  'GET /api/v1/operations/:id/schedules': S(
    'Schedules',
    'signed in',
    C,
  )("An operation's schedules: their rule, next times and last fire", list('Schedule')),
  'POST /api/v1/operations/:id/schedules': S(
    'Schedules',
    'signed in',
    C,
  )(
    'Run the operation on a cron (`cron`, `timezone`) or once (`onceAt`); the caller owns the schedule and its runs are checked against the owner’s grants when they fire',
    one('Schedule', 201),
  ),
  'PATCH /api/v1/operations/:id/schedules/:schedule': S(
    'Schedules',
    'signed in',
    C,
  )('Change a schedule; `owner` (a service account) only by an administrator', one('Schedule')),
  'DELETE /api/v1/operations/:id/schedules/:schedule': S(
    'Schedules',
    'signed in',
    C,
  )('Delete a schedule', EMPTY),
  'GET /api/v1/schedule-times': S(
    'Schedules',
    'signed in',
    'self',
  )(
    'The next times a cron expression fires in a time zone, or why it cannot be read; with `check=1`, every problem in `problems` (each with its field) instead of a refusal',
    json(ANSWERS.scheduleTimes),
  ),
  // AFS-30: sign-in with OIDC providers.
  'GET /api/v1/auth/methods': S(
    'Session',
    'anyone',
    'anyone',
  )(
    'How people may sign in: with a password (everyone, or administrators only) and which providers',
    json(ANSWERS.signInMethods),
  ),
  'GET /api/v1/auth/oidc/:key/start': S(
    'Session',
    'anyone',
    'anyone',
  )('Sign in with a provider: to its sign-in page (`return`: the page to come back to)', {
    redirect: 'to the provider (or back to the sign-in page, with what went wrong)',
  }),
  'GET /api/v1/auth/oidc/:key/callback': S(
    'Session',
    'anyone',
    'anyone',
  )('Back from the provider: a session, then the page asked for (the provider calls this)', {
    redirect:
      'signed in, to the page asked for (or back to the sign-in page, with what went wrong)',
  }),
  'GET /api/v1/admin/oidc-providers': S(
    'Sign-in',
    'administrators',
    'server',
  )(
    'The sign-in providers, each with the address to register at the provider (`redirectUri`)',
    list('OidcProvider'),
  ),
  'POST /api/v1/admin/oidc-providers': S(
    'Sign-in',
    'administrator session',
    'server',
  )(
    'Add a provider: issuer, client id and secret, scopes, the groups claim and what its values are here',
    one('OidcProvider', 201),
  ),
  'GET /api/v1/admin/oidc-providers/:id': S(
    'Sign-in',
    'administrators',
    'server',
  )('One provider', one('OidcProvider')),
  'PATCH /api/v1/admin/oidc-providers/:id': S(
    'Sign-in',
    'administrator session',
    'server',
  )('Change a provider; a secret left out is kept, null removes it', one('OidcProvider')),
  'DELETE /api/v1/admin/oidc-providers/:id': S(
    'Sign-in',
    'administrator session',
    'server',
  )('Remove a provider; its people stay, the groups and administrator rights it gave go', EMPTY),
  'POST /api/v1/admin/oidc-providers/:id/test': S(
    'Sign-in',
    'administrators',
    'server',
  )('Whether the provider answers its discovery, and what it offers', json(ANSWERS.oidcTest)),
  // AFS-241: secret providers (HashiCorp Vault, CyberArk Conjur and CCP, AWS Secrets Manager).
  'GET /api/v1/admin/secret-providers': S(
    'Secret providers',
    'administrators',
    'server',
  )(
    'The secret providers credentials may read their secrets from (never their own secrets)',
    list('SecretProvider'),
  ),
  'POST /api/v1/admin/secret-providers': S(
    'Secret providers',
    'administrator session',
    'server',
  )(
    'Add a secret provider: its kind, address, CA, timeout, its own settings, its secret part (never shown again) and the workspaces that may use it',
    one('SecretProvider', 201),
  ),
  'GET /api/v1/admin/secret-providers/:id': S(
    'Secret providers',
    'administrators',
    'server',
  )('One secret provider, with the credentials that read from it (`uses`)', one('SecretProvider')),
  'PATCH /api/v1/admin/secret-providers/:id': S(
    'Secret providers',
    'administrator session',
    'server',
  )(
    'Change a secret provider; a secret part left out is kept, one given replaces it whole',
    one('SecretProvider'),
  ),
  'DELETE /api/v1/admin/secret-providers/:id': S(
    'Secret providers',
    'administrator session',
    'server',
  )('Remove a secret provider (refused while a credential reads from it)', EMPTY),
  'POST /api/v1/admin/secret-providers/:id/test': S(
    'Secret providers',
    'administrators',
    'server',
  )(
    'Sign in to the provider; with `ref`, read that secret too. The value is never answered',
    json(ANSWERS.tested),
  ),
  // AFS-328 (ADR-0041 §1.3, §6): workers, for administrators, and the worker's own routes.
  'GET /api/v1/admin/workers': S(
    'Workers',
    'administrators',
    'server',
  )(
    'Every worker, the built-in `server` first: its state (waiting, online, offline, update-needed, draining, drained, revoked), version, tags, workspaces, slots and slots used, last seen, engine',
    list('Worker'),
  ),
  'POST /api/v1/admin/workers': S(
    'Workers',
    'administrator session',
    'server',
  )(
    'Register a worker (`name`, `tags`, `workspaces`: `all` or ids or keys, `slots`: 1 to 32, default 2): `{worker, registration}`, the registration token shown this once, good for one hour and one use',
    one('WorkerRegistration', 201),
  ),
  'GET /api/v1/admin/workers/:id': S(
    'Workers',
    'administrators',
    'server',
  )('One worker, with the images it holds', one('Worker')),
  'GET /api/v1/admin/workers/:id/jobs': S(
    'Workers',
    'administrators',
    'server',
  )(
    "A worker's jobs: `running`, the runs it holds now (preparing, paused, out of contact), and `recent`, the last 10 it ended, with how",
    json(ANSWERS.workerJobs),
  ),
  'PATCH /api/v1/admin/workers/:id': S(
    'Workers',
    'administrators',
    'server',
  )(
    'Change a worker: name, tags, workspaces, slots (lowering slots stops no running job). Not the built-in worker: 409',
    one('Worker'),
  ),
  'DELETE /api/v1/admin/workers/:id': S(
    'Workers',
    'administrators',
    'server',
  )(
    'Remove a revoked or drained worker, or one that never started (409 otherwise); its runs keep its name',
    EMPTY,
  ),
  'POST /api/v1/admin/workers/:id/registration': S(
    'Workers',
    'administrator session',
    'server',
  )(
    'A new registration token for a worker that waits to start (the ones before stop working): `{worker, registration}`',
    one('WorkerRegistration', 201),
  ),
  'POST /api/v1/admin/workers/:id/drain': S(
    'Workers',
    'administrators',
    'server',
  )(
    'Drain a worker: it takes no new job and ends the ones it has, then shows drained',
    one('Worker'),
  ),
  'POST /api/v1/admin/workers/:id/resume': S(
    'Workers',
    'administrators',
    'server',
  )('Resume a draining worker: it takes jobs again', one('Worker')),
  'POST /api/v1/admin/workers/:id/revoke': S(
    'Workers',
    'administrators',
    'server',
  )(
    'Revoke a worker: its token stops working at once, and it sends nothing more, late reports included. `?preview=true` changes nothing and names the runs it would lose',
    json(ANSWERS.workerRevoke),
  ),
  'POST /api/v1/admin/workers/:id/rotate': S(
    'Workers',
    'administrator session',
    'server',
  )(
    "A new token for a worker, carried by its next heartbeat's answer; the old one works until 10 minutes after the new one is first used (tokens also rotate every 30 days by themselves)",
    one('Worker'),
  ),
  'POST /api/v1/workers/register': S(
    'Worker protocol',
    'worker registration token',
    'anyone',
  )(
    "A worker's first start: spends its registration token (`registration`, with its `version`, `engine` and `os`) and gets its id and worker token (`afsw_`). 401 when the token is spent, past its hour or unknown",
    json(ANSWERS.workerRegistered),
  ),
  'POST /api/v1/worker/heartbeat': S(
    'Worker protocol',
    'worker',
    'anyone',
  )(
    "Every 15 s, with the worker token as a bearer: its free slots, the jobs it holds, its images (at most 200), free disk, version and engine. The answer says whether to drain, carries a new token at rotation, and the server's version (a worker of another version takes no job)",
    json(ANSWERS.workerHeartbeat),
  ),
  // AFS-331 (ADR-0041 §1.5): the job protocol. Every call about a job carries its lease token
  // (`x-afs-lease`); a job the worker no longer holds answers 409.
  'POST /api/v1/worker/claim': S(
    'Worker protocol',
    'worker',
    'anyone',
  )(
    'Take the oldest job the worker may run (`free`: its free slots, at least 1; `wait`: up to 25 s for one). The job comes with its lease; 204 when there is none, or the worker drains or must update',
    { json: ANSWERS.workerJob, also: 204 },
  ),
  'GET /api/v1/worker/commands': S(
    'Worker protocol',
    'worker',
    'anyone',
  )(
    "What the server asks of the worker's jobs (`stop`; `step`, `points` and `inspect` of a step-by-step or debug run, answered in the run's next event batch; `probe`: read a launch's inventory), each given once; `wait` up to 25 s for one",
    json(ANSWERS.workerCommands),
  ),
  'GET /api/v1/worker/jobs/:id/snapshot': S(
    'Worker protocol',
    'worker',
    'anyone',
  )("The repository's files at the run's commit, as tar.gz", {
    text: 'application/gzip',
    description: "The repository's files at the run's commit (git archive)",
  }),
  'POST /api/v1/worker/jobs/:id/secrets': S(
    'Worker protocol',
    'worker',
    'anyone',
  )(
    "The job's credentials, secret inputs and run token, once per attempt and before it starts (409 after). Audited by name",
    json(ANSWERS.workerSecrets),
  ),
  'POST /api/v1/worker/jobs/:id/start': S(
    'Worker protocol',
    'worker',
    'anyone',
  )(
    "The job begins to change things (`dir`: its run folder name): from here it is the worker's alone, also out of contact",
    json(ANSWERS.workerOk),
  ),
  'POST /api/v1/worker/jobs/:id/segments': S(
    'Worker protocol',
    'worker',
    'anyone',
  )('A segment of a flow with approvals begins (`name`, `dir`)', json(ANSWERS.workerOk)),
  'POST /api/v1/worker/jobs/:id/events': S(
    'Worker protocol',
    'worker',
    'anyone',
  )(
    'What the job says, in order: `seq` numbers the batches from 1, a batch sent again is kept once; `items` of output, view, state, events, paused (the pause of a step-by-step run) and answer (to a command). Masked with the secrets sent',
    json(ANSWERS.workerEvents),
  ),
  'POST /api/v1/worker/jobs/:id/wait': S(
    'Worker protocol',
    'worker',
    'anyone',
  )(
    'The run waits at an approval (`gate`, `view`, `control`, `said`): it leaves the worker until it is decided',
    json(ANSWERS.workerOk),
  ),
  'POST /api/v1/worker/jobs/:id/finish': S(
    'Worker protocol',
    'worker',
    'anyone',
  )(
    'How the job ended (`outcome`, `error`, `view`, `endedAt`; `output`: what a job that never started said): the server writes the record',
    json(ANSWERS.workerOk),
  ),
  'POST /api/v1/worker/jobs/:id/pieces': S(
    'Worker protocol',
    'worker',
    'anyone',
  )(
    'One of the reports `events`, `segments`, `wait` or `finish` (`entry`) in pieces, for a proxy that takes only small requests: `upload` names the sending, `index` (from 0) and `of` the piece, `data` is base64 of a part of the report’s JSON, all but the last of one size. The last piece is answered as the report itself; 409 `pieces`: send all of it again',
    json(ANSWERS.workerPiece),
  ),
  // AFS-333 (ADR-0041 §3): the launch dialog's inventory read on a worker; the `probe` command's
  // id stands for a lease.
  'GET /api/v1/worker/probes/:id/snapshot': S(
    'Worker protocol',
    'worker',
    'anyone',
  )("The repository's files at the launch's commit, as tar.gz, for the worker given the probe", {
    text: 'application/gzip',
    description: "The repository's files at the launch's commit (git archive)",
  }),
  'POST /api/v1/worker/probes/:id/secrets': S(
    'Worker protocol',
    'worker',
    'anyone',
  )(
    "What the launch's inventory needs of its credentials (a registry sign-in, a dynamic source's variables), once per probe (409 after). Audited by name",
    json(ANSWERS.workerProbeSecrets),
  ),
  'POST /api/v1/worker/probes/:id/answer': S(
    'Worker protocol',
    'worker',
    'anyone',
  )(
    "The inventory as the probe read it (`answer`: the launch dialog's facts and groups); masked again with what was sent",
    json(ANSWERS.workerOk),
  ),
  // AFS-330 (ADR-0041 §2, §6): the queue view, and where a configuration's runs may go.
  'GET /api/v1/queue': S(
    'Runs',
    'signed in',
    'self',
  )(
    'The queued runs you may see, oldest first: each with its targets (the reached ones marked) and why it waits, in words; administrators also get the workers with their free slots (not with a token for one workspace)',
    json(ANSWERS.queue),
  ),
  'GET /api/v1/worker-targets': S('Workers', 'rw on the workspace', {
    projectQuery: 'project',
    workspaceQuery: 'workspace',
  })(
    "What an operation's targets are chosen from (`workspace`: its id or key): the workers that may run the workspace's jobs with their tags, state and free slots, the tags in use with how many workers are online, the default worker tags and the server's last resort",
    json(ANSWERS.workerTargets),
  ),
  // AFS-53: event streaming to syslog and OpenTelemetry.
  'GET /api/v1/admin/streams': S(
    'Event streaming',
    'administrators',
    'server',
  )(
    'The event streaming destinations, each with its backlog, drops, last success and last error',
    list('EventStream'),
  ),
  'POST /api/v1/admin/streams': S(
    'Event streaming',
    'administrator session',
    'server',
  )(
    'Add a destination: a syslog receiver (TLS, TCP or UDP) or an OpenTelemetry collector (OTLP/HTTP JSON), and what it gets (audit entries, runs)',
    one('EventStream', 201),
  ),
  'GET /api/v1/admin/streams/:id': S(
    'Event streaming',
    'administrators',
    'server',
  )('One destination', one('EventStream')),
  'PATCH /api/v1/admin/streams/:id': S(
    'Event streaming',
    'administrator session',
    'server',
  )(
    'Change a destination; a header sent without its value keeps the value it has',
    one('EventStream'),
  ),
  'DELETE /api/v1/admin/streams/:id': S(
    'Event streaming',
    'administrator session',
    'server',
  )('Remove a destination and what waits to go to it', EMPTY),
  'POST /api/v1/admin/streams/:id/test': S(
    'Event streaming',
    'administrators',
    'server',
  )('Send a test message to a destination now, and say how it went', json(ANSWERS.tested)),
  // AFS-31: LDAP and Active Directory directories.
  'GET /api/v1/admin/ldap-directories': S(
    'Sign-in',
    'administrators',
    'server',
  )(
    'The LDAP and Active Directory directories people sign in with, in the order they are tried',
    list('LdapDirectory'),
  ),
  'POST /api/v1/admin/ldap-directories': S(
    'Sign-in',
    'administrator session',
    'server',
  )(
    'Add a directory: address, service account, where people and groups are, what the groups are here',
    one('LdapDirectory', 201),
  ),
  'GET /api/v1/admin/ldap-directories/:id': S(
    'Sign-in',
    'administrators',
    'server',
  )('One directory', one('LdapDirectory')),
  'PATCH /api/v1/admin/ldap-directories/:id': S(
    'Sign-in',
    'administrator session',
    'server',
  )('Change a directory; a bind password left out is kept, null removes it', one('LdapDirectory')),
  'DELETE /api/v1/admin/ldap-directories/:id': S(
    'Sign-in',
    'administrator session',
    'server',
  )('Remove a directory; its people stay, the groups, rights and disabling it gave go', EMPTY),
  'POST /api/v1/admin/ldap-directories/:id/test': S(
    'Sign-in',
    'administrators',
    'server',
  )(
    'Whether the service account binds; with `login`, the entry found and its groups (no password)',
    json(ANSWERS.ldapTest),
  ),
  'POST /api/v1/admin/ldap-directories/:id/sync': S(
    'Sign-in',
    'administrator session',
    'server',
  )(
    "Bring the directory's people in step now: names, groups, administrator; those it no longer has are disabled",
    json(ANSWERS.ldapSync),
  ),
  'GET /api/v1/admin/sign-in': S(
    'Sign-in',
    'administrators',
    'server',
  )('Who may sign in with a password here', json(ANSWERS.localSignIn)),
  'PUT /api/v1/admin/sign-in': S(
    'Sign-in',
    'administrator session',
    'server',
  )('Passwords for everyone (`all`) or administrators only (`admins`)', json(ANSWERS.localSignIn)),
  'GET /api/v1/certificate.pem': S(
    'Certificate',
    'anyone',
    'anyone',
  )('The server certificate in use, for git and scripts to trust a self-signed one', {
    text: 'application/x-pem-file',
    description: 'The certificate in use (404 when the server does not serve HTTPS itself)',
  }),
  'GET /api/v1/admin/certificate': S(
    'Certificate',
    'administrators',
    'server',
  )(
    'The server certificate in use, the one before it, a waiting request, and whether TLS is on',
    one('CertificateState'),
  ),
  'GET /api/v1/admin/certificate/history': S(
    'Certificate',
    'administrators',
    'server',
  )('Every change made to the server certificate, newest first', json(ANSWERS.certificateHistory)),
  'GET /api/v1/admin/certificate/request.pem': S(
    'Certificate',
    'administrators',
    'server',
  )('The waiting certificate request, as a file for a certificate authority', {
    text: 'application/pkcs10',
    description: 'The request that waits, as a file',
  }),
  'POST /api/v1/admin/certificate/request': S(
    'Certificate',
    'administrator session',
    'server',
  )(
    'Make a new key and a request for a certificate authority (`names`, `organization`); the key stays with the server',
    one('CertificateState', 201),
  ),
  'POST /api/v1/admin/certificate/install': S(
    'Certificate',
    'administrator session',
    'server',
  )(
    'Install a signed certificate (its chain may follow it), with its key or for the waiting request or the key in use; 422 with every reason it is refused',
    one('CertificateState'),
  ),
  'POST /api/v1/admin/certificate/self-signed': S(
    'Certificate',
    'administrator session',
    'server',
  )(
    'Replace the certificate with a new self-signed one (`names`, else the names the server is reached by)',
    one('CertificateState'),
  ),
  'POST /api/v1/admin/certificate/rollback': S(
    'Certificate',
    'administrator session',
    'server',
  )('Go back to the certificate that was in use before', one('CertificateState')),
  // AFS-200 (ADR-0041 §4): audited as server.setting-change, one entry per setting.
  'GET /api/v1/admin/settings': S(
    'Settings',
    'administrators',
    'server',
  )(
    'Every setting of the server: its value in use and where it comes from (environment, page, default), its kind, range and help, a value waiting for the next start, and why one was refused',
    one('Settings'),
  ),
  'PATCH /api/v1/admin/settings': S(
    'Settings',
    'administrators',
    'server',
  )(
    'Change settings (`values`: a value as its variable would say it, `null` for the default, `{discard: true}` to drop a pending one); all or none: 422 with a problem per setting, 409 for one the environment sets or that is environment-only',
    one('Settings'),
  ),
};

/**
 * The access level each route needs (AFS-27), in place of "signed in" or "administrators" in
 * the list above. Routes not named here keep theirs. Lists that span what a person may see
 * (workspaces, projects, flows, runs) are narrowed by their handlers.
 */
const NEEDS: Record<string, Who> = {
  // AFS-397: a workspace's projects and credentials are its managers' to add, change and delete.
  'POST /api/v1/workspaces/:id/projects': 'manage on the workspace',
  'POST /api/v1/workspaces/:id/projects/check': 'manage on the workspace',
  'PATCH /api/v1/projects/:id': 'manage on the workspace',
  'DELETE /api/v1/projects/:id': 'manage on the workspace',
  'POST /api/v1/projects/:id/move-to-source': 'manage on the workspace',
  'POST /api/v1/projects/:id/host-key/forget': 'manage on the workspace',
  'POST /api/v1/projects/:id/hook': 'manage on the workspace',
  'DELETE /api/v1/projects/:id/hook': 'manage on the workspace',
  'POST /api/v1/workspaces/:id/credentials': 'manage on the workspace',
  'PATCH /api/v1/credentials/:id': 'manage on the workspace',
  'DELETE /api/v1/credentials/:id': 'manage on the workspace',
  'GET /api/v1/workspaces/:id': 'can see',
  'GET /api/v1/workspaces/:id/projects': 'can see',
  'GET /api/v1/projects/:id': 'can see',
  'GET /api/v1/projects/:id/branches': 'can see',
  // AFS-206: the pushes' messages and authors are the repository's: ro on it, as History.
  'GET /api/v1/projects/:id/pushes': 'ro',
  'GET /api/v1/projects/:id/lost-commits': 'ro',
  'POST /api/v1/projects/:id/lost-commits/:lost/seen': 'rw on the workspace',
  'GET /api/v1/projects/:id/flows': 'can see',
  'GET /api/v1/projects/:id/access': 'can see',
  'GET /api/v1/projects/:id/flows/view': 'ro',
  'POST /api/v1/projects/:id/flows/catalog': 'ro',
  'GET /api/v1/projects/:id/events': 'can see',
  'GET /api/v1/projects/:id/drafts': 'can see',
  'POST /api/v1/projects/:id/drafts': 'rw',
  'POST /api/v1/projects/:id/role-drafts': 'rw',
  'GET /api/v1/drafts/:id': 'ro',
  'GET /api/v1/drafts/:id/events': 'ro',
  'POST /api/v1/drafts/:id/commands': 'rw',
  'POST /api/v1/drafts/:id/undo': 'rw',
  'POST /api/v1/drafts/:id/redo': 'rw',
  'POST /api/v1/drafts/:id/tidy': 'rw',
  'POST /api/v1/drafts/:id/here': 'ro',
  'POST /api/v1/drafts/:id/flushed': 'ro',
  'POST /api/v1/drafts/:id/save': 'rw',
  'POST /api/v1/drafts/:id/dev-bundle': 'rw',
  'POST /api/v1/drafts/:id/save-to-library': 'rw',
  'DELETE /api/v1/drafts/:id': 'rw',
  'POST /api/v1/projects/:id/drafts/restore': 'rw',
  'GET /api/v1/drafts/:id/summary': 'ro',
  'POST /api/v1/drafts/:id/leave': 'ro',
  'POST /api/v1/drafts/:id/catalog': 'ro',
  'GET /api/v1/drafts/:id/start-from': 'rw',
  'GET /api/v1/drafts/:id/start-from/awx': 'rw',
  'POST /api/v1/drafts/:id/start-from': 'rw',
  'POST /api/v1/drafts/:id/expand-role': 'rw',
  'POST /api/v1/drafts/:id/open-role': 'rw',
  'GET /api/v1/projects/:id/changes': 'can see',
  'GET /api/v1/projects/:id/flows/history': 'ro',
  'GET /api/v1/projects/:id/scenarios': 'ro',
  'GET /api/v1/projects/:id/scenarios/history': 'ro',
  'GET /api/v1/projects/:id/scenarios/verdicts': 'can see',
  'POST /api/v1/projects/:id/scenarios/checks': 'can see',
  'GET /api/v1/projects/:id/commits': 'ro',
  'GET /api/v1/projects/:id/commits/:commit': 'ro',
  'GET /api/v1/projects/:id/flows/commit': 'ro',
  'GET /api/v1/projects/:id/files': 'ro',
  'GET /api/v1/projects/:id/files/content': 'ro',
  'GET /api/v1/projects/:id/files/history': 'ro',
  'POST /api/v1/projects/:id/vars': 'ro',
  'POST /api/v1/projects/:id/files': 'rw on the workspace',
  'GET /api/v1/projects/:id/inventory': 'ro',
  'POST /api/v1/projects/:id/inventory/changes': 'rw on the workspace',
  'POST /api/v1/projects/:id/sync': 'rw on the workspace',
  'GET /api/v1/projects/:id/host-key': 'ro',
  'POST /api/v1/projects/:id/branches': 'rw on the workspace',
  'DELETE /api/v1/projects/:id/branches': 'rw on the workspace',
  'POST /api/v1/projects/:id/start': 'rw on the workspace',
  'GET /git/:workspace/:repo/info/refs': 'ro on the workspace',
  'POST /git/:workspace/:repo/git-upload-pack': 'ro on the workspace',
  'POST /git/:workspace/:repo/git-receive-pack': 'rw on the workspace',
  'GET /api/v1/workspaces/:id/credentials': 'ro on the workspace',
  'GET /api/v1/workspaces/:id/recipients': 'rw on the workspace',
  'GET /api/v1/credentials/:id': 'ro on the workspace',
  'POST /api/v1/credentials/:id/encrypt': 'rw on the workspace',
  'GET /api/v1/projects/:id/operations': 'can see',
  // The flow is in the body: the handler asks for rw on it.
  'POST /api/v1/projects/:id/operations': 'can see',
  'GET /api/v1/operations/:id': 'ro',
  'PATCH /api/v1/operations/:id': 'rw',
  'DELETE /api/v1/operations/:id': 'rw',
  'GET /api/v1/operations/:id/form': 'ro',
  'POST /api/v1/operations/:id/check': 'ro',
  // AFS-67: it starts a container, so it is for who may launch.
  'POST /api/v1/operations/:id/facts': 'operator',
  // AFS-401: the names a launch may pick from: for who may launch.
  'GET /api/v1/operations/:id/hosts': 'operator',
  // Another branch or commit than the configuration's: the handler asks for rw.
  'POST /api/v1/operations/:id/launch': 'operator',
  // AFS-32: environments are read by who sees the workspace, set up by who may push to it.
  'GET /api/v1/workspaces/:id/environments': 'ro on the workspace',
  'POST /api/v1/workspaces/:id/environments': 'rw on the workspace',
  'GET /api/v1/environments/:id': 'ro on the workspace',
  // AFS-424: inventories are read by who sees the workspace's files, changed by who may push.
  'GET /api/v1/workspaces/:id/inventories': 'ro on the workspace',
  'POST /api/v1/workspaces/:id/inventories': 'rw on the workspace',
  'GET /api/v1/inventories/:id': 'ro on the workspace',
  'PATCH /api/v1/inventories/:id': 'rw on the workspace',
  'POST /api/v1/inventories/:id/changes': 'rw on the workspace',
  'GET /api/v1/inventories/:id/versions': 'ro on the workspace',
  'GET /api/v1/inventories/:id/versions/:version': 'ro on the workspace',
  'POST /api/v1/inventories/:id/restore': 'rw on the workspace',
  'POST /api/v1/inventories/:id/read': 'rw on the workspace',
  'DELETE /api/v1/inventories/:id': 'rw on the workspace',
  'PATCH /api/v1/environments/:id': 'rw on the workspace',
  'DELETE /api/v1/environments/:id': 'rw on the workspace',
  'GET /api/v1/environments/:id/builds': 'ro on the workspace',
  'POST /api/v1/environments/:id/builds': 'rw on the workspace',
  'GET /api/v1/environments/:id/builds/:build/log': 'ro on the workspace',
  'GET /api/v1/environments/:id/execution-environment.yml': 'ro on the workspace',
  'GET /api/v1/environments/:id/catalog': 'ro on the workspace',
  'GET /api/v1/environments/:id/catalog/collections/:name': 'ro on the workspace',
  // AFS-33: the check reads like the configuration; making an environment asks rw on the workspace too.
  'GET /api/v1/operations/:id/environment-check': 'ro',
  'POST /api/v1/operations/:id/environment': 'rw',
  // AFS-34: schedules are set up by who manages the configuration.
  'GET /api/v1/operations/:id/schedules': 'ro',
  'POST /api/v1/operations/:id/schedules': 'rw',
  'PATCH /api/v1/operations/:id/schedules/:schedule': 'rw',
  'DELETE /api/v1/operations/:id/schedules/:schedule': 'rw',
  // AFS-26: unpushed work comes from someone who may push.
  'POST /api/v1/projects/:id/dev-bundles': 'rw on the workspace',
  'GET /api/v1/runs/:id': 'ro',
  // AFS-175: who sets up actions and gives them: rw on the workspace (ADR-0036).
  'GET /api/v1/operations/:id/publication': 'ro',
  'GET /api/v1/operations/:id/publication/update': 'rw on the workspace',
  'POST /api/v1/operations/:id/publication/update': 'rw on the workspace',
  'PUT /api/v1/operations/:id/publication': 'rw on the workspace',
  'DELETE /api/v1/operations/:id/publication': 'rw on the workspace',
  'POST /api/v1/operations/:id/publication/grants': 'rw on the workspace',
  'DELETE /api/v1/operations/:id/publication/grants/:grant': 'rw on the workspace',
  'GET /api/v1/workspaces/:id/operation-grants': 'rw on the workspace',
  'GET /api/v1/workspaces/:id/published-operations': 'rw on the workspace',
  // AFS-176: signed links are made and revoked by who sets up the action.
  'GET /api/v1/operations/:id/publication/tokens': 'rw on the workspace',
  'POST /api/v1/operations/:id/publication/tokens': 'rw on the workspace',
  'DELETE /api/v1/operations/:id/publication/tokens/:token': 'rw on the workspace',
  'GET /api/v1/runs/:id/output': 'ro',
  'GET /api/v1/runs/:id/view': 'ro',
  'GET /api/v1/runs/:id/hosts/:node/:host': 'ro',
  'GET /api/v1/runs/:id/hosts/:host': 'ro',
  'GET /api/v1/runs/:id/events': 'ro',
  'POST /api/v1/runs/:id/cancel': 'operator',
  // AFS-332: operators of the flow and administrators give up on an out-of-contact run.
  'POST /api/v1/runs/:id/give-up': 'operator',
  // AFS-177: who may stop a run may drive it step by step (the person who launched it is
  // operator on its flow; administrators too).
  'POST /api/v1/runs/:id/step': 'operator',
  // AFS-179: who launched a debug run and administrators: checked by the handler.
  'POST /api/v1/runs/:id/inspect': 'operator',
  'GET /api/v1/runs/:id/debug': 'operator',
  'GET /api/v1/projects/:id/pause-points': 'ro',
  'GET /api/v1/projects/:id/approvers': 'ro',
  'PUT /api/v1/projects/:id/pause-points': 'operator',
  // AFS-250: a person's watches: kept by who may drive a debug run of the flow.
  'GET /api/v1/projects/:id/watches': 'ro',
  'PUT /api/v1/projects/:id/watches': 'operator',
  'GET /api/v1/runs/:id/relaunch': 'ro',
  'GET /api/v1/runs/:id/hosts': 'ro',
  'GET /api/v1/runs/:id/hosts.csv': 'ro',
  'GET /api/v1/runs/:id/status': 'ro',
  // AFS-46: reading AWX and importing write a branch, configurations and schedules: rw on the
  // workspace; what was imported is seen with ro.
  'GET /api/v1/projects/:id/awx/templates': 'rw on the workspace',
  'POST /api/v1/projects/:id/awx/templates': 'rw on the workspace',
  'POST /api/v1/projects/:id/awx/previews': 'rw on the workspace',
  'GET /api/v1/projects/:id/awx/imports': 'ro',
  'GET /api/v1/awx-imports/:id': 'ro',
  'POST /api/v1/awx-imports/:id/import': 'rw on the workspace',
  // AFS-217: a first check writes a commit and makes an operation.
  'GET /api/v1/projects/:id/first-check': 'rw on the workspace',
  'POST /api/v1/projects/:id/first-check': 'rw on the workspace',
  // AFS-413: an operation made from a playbook, a script or a flow writes a commit too.
  'POST /api/v1/projects/:id/make-operation': 'rw on the workspace',
  'GET /api/v1/projects/:id/script-fields': 'rw on the workspace',
  // AFS-240: another branch or commit than its configuration names, a dev run, and a debug run
  // need rw on the flow: checked by the handler.
  // AFS-570: and who was given its form to run, for a run of that form: checked by the handler.
  'POST /api/v1/runs/:id/relaunch/check': 'ro',
  'POST /api/v1/runs/:id/relaunch': 'ro',
  // An approver sees what they decide: approve counts as ro; deciding is checked by the handler
  // (the approve grant, the approval's approvers, self-approval).
  'GET /api/v1/runs/:id/approvals': 'ro',
  'POST /api/v1/runs/:id/approvals/:node': 'ro',
};
const RELAUNCHERS =
  'operator on its flow, or ro and the published form it was started with; never more than this person could start now (the guide, "Who may run what again"); rw for any other commit, mode or value';
/** AFS-566: who may, where the level a route asks for is not enough: its handler decides. */
const WHO_SAYS: Record<string, string> = {
  'POST /api/v1/runs/:id/approvals/:node':
    'who may decide it (the approval names them, else those with Approve on the flow; administrators always), other than who launched the run unless the workspace allows that',
  'POST /api/v1/runs/:id/relaunch/check': RELAUNCHERS,
  'POST /api/v1/runs/:id/relaunch': RELAUNCHERS,
};
/**
 * AFS-253: a refusal in the words of who may, where the level alone would mislead: an operator
 * may not look into someone else's debug run either, so "This needs operator" is not the reason.
 */
const REFUSED: Record<string, string> = {
  'POST /api/v1/runs/:id/inspect':
    'Only who launched this debug run, or an administrator, looks into its variables',
  'GET /api/v1/runs/:id/debug':
    'Only who launched this debug run, or an administrator, reads what its pauses showed',
};
/**
 * AFS-258: Step, Continue, Pause and Retry of a debug run are its launcher's (and administrators'):
 * an operator is refused too, so "This needs operator" is not the reason. Stop stays an operator's.
 */
async function stepRefusal(
  db: Kysely<Schema>,
  request: FastifyRequest,
): Promise<string | undefined> {
  const id = (request.params as { id?: string } | undefined)?.id;
  const command = (request.body as { command?: string } | undefined)?.command;
  if (!id || command === 'stop') return undefined;
  const run = await db
    .selectFrom('run')
    .select(['requested_login', 'step_json'])
    .where('id', '=', id)
    .executeTakeFirst();
  if (!run?.step_json) return undefined;
  const debug = (() => {
    try {
      return !!(JSON.parse(run.step_json) as { debug?: boolean }).debug;
    } catch {
      return false;
    }
  })();
  return debug
    ? `Only ${run.requested_login} (who launched it) or an administrator drives this debug run`
    : undefined;
}
for (const [route, who] of Object.entries(NEEDS)) {
  const doc = ROUTES[route];
  if (doc) doc.who = who;
}
/** The level a `who` asks for; none for the rest (signed in, administrators, ...). */
const LEVEL_OF: Partial<Record<Who, Level | 'see'>> = {
  'can see': 'see',
  ro: 'ro',
  operator: 'operator',
  rw: 'rw',
  'ro on the workspace': 'ro',
  'rw on the workspace': 'rw',
};
/** flows/view names its flow in the query. */
const FLOW_QUERY: Record<string, string> = {
  'GET /api/v1/projects/:id/flows/view': 'path',
  'POST /api/v1/projects/:id/flows/catalog': 'path',
  'POST /api/v1/projects/:id/drafts': 'path',
  'POST /api/v1/projects/:id/role-drafts': 'path',
  'POST /api/v1/projects/:id/drafts/restore': 'path',
  'GET /api/v1/projects/:id/flows/history': 'path',
  'GET /api/v1/projects/:id/scenarios': 'path',
  'GET /api/v1/projects/:id/scenarios/history': 'path',
  'GET /api/v1/projects/:id/commits': 'path',
  'GET /api/v1/projects/:id/flows/commit': 'path',
  'GET /api/v1/projects/:id/pause-points': 'path',
  'GET /api/v1/projects/:id/approvers': 'path',
  'PUT /api/v1/projects/:id/pause-points': 'path',
  'GET /api/v1/projects/:id/watches': 'path',
  'PUT /api/v1/projects/:id/watches': 'path',
};

/** What a route reaches: the workspace, and the project and flow when it reaches one. */
interface Target {
  workspace: string;
  project?: string;
  file?: string;
}

/** What a route reaches for this request; undefined when it reaches no workspace. */
async function targetOf(
  db: Kysely<Schema>,
  reach: Reach,
  request: FastifyRequest,
  flowQuery?: string,
): Promise<Target | undefined> {
  if (typeof reach === 'string') return undefined;
  const params = request.params as Record<string, string | undefined>;
  const query = request.query as Record<string, string | undefined>;
  if ('workspace' in reach || 'gitWorkspace' in reach) {
    const key = params['workspace' in reach ? reach.workspace : reach.gitWorkspace];
    if (!key) return undefined;
    const row = await db
      .selectFrom('workspace')
      .select('id')
      .where((eb) => eb.or([eb('id', '=', key), eb('key', '=', key)]))
      .executeTakeFirst();
    return row ? { workspace: row.id } : undefined;
  }
  const ofProject = async (id: string | undefined, file?: string) => {
    if (!id) return undefined;
    const row = await db
      .selectFrom('project')
      .select('workspace_id')
      .where('id', '=', id)
      .executeTakeFirst();
    return row
      ? { workspace: row.workspace_id, project: id, ...(file ? { file } : {}) }
      : undefined;
  };
  if ('project' in reach)
    return ofProject(params[reach.project], flowQuery ? query[flowQuery] : undefined);
  if ('projectQuery' in reach) {
    if (query[reach.projectQuery]) return ofProject(query[reach.projectQuery]);
    // No project named, an operation is: the list reaches that one's project.
    const config = reach.operationQuery ? query[reach.operationQuery] : undefined;
    // AFS-274: neither, a workspace is: the list reaches that workspace.
    const space = reach.workspaceQuery ? query[reach.workspaceQuery] : undefined;
    if (!config && space) {
      const row = await db
        .selectFrom('workspace')
        .select('id')
        .where((eb) => eb.or([eb('id', '=', space), eb('key', '=', space)]))
        .executeTakeFirst();
      return row ? { workspace: row.id } : undefined;
    }
    if (!config) return undefined;
    const row = await db
      .selectFrom('launch_config')
      .select('project_id')
      .where('id', '=', config)
      .executeTakeFirst();
    return row ? ofProject(row.project_id) : undefined;
  }
  if ('grant' in reach) {
    const id = params[reach.grant];
    const row = id
      ? await db
          .selectFrom('access_grant')
          .select('workspace_id')
          .where('id', '=', id)
          .executeTakeFirst()
      : undefined;
    return row ? { workspace: row.workspace_id } : undefined;
  }
  if ('environment' in reach) {
    const id = params[reach.environment];
    const row = id
      ? await db
          .selectFrom('environment')
          .select('workspace_id')
          .where('id', '=', id)
          .executeTakeFirst()
      : undefined;
    return row ? { workspace: row.workspace_id } : undefined;
  }
  if ('inventory' in reach) {
    const id = params[reach.inventory];
    const row = id
      ? await db
          .selectFrom('workspace_inventory')
          .select('workspace_id')
          .where('id', '=', id)
          .executeTakeFirst()
      : undefined;
    return row ? { workspace: row.workspace_id } : undefined;
  }
  if ('draft' in reach) {
    const id = params[reach.draft];
    const row = id
      ? await db
          .selectFrom('flow_draft')
          .innerJoin('project', 'project.id', 'flow_draft.project_id')
          .select(['project.workspace_id', 'flow_draft.project_id', 'flow_draft.file'])
          .where('flow_draft.id', '=', id)
          .executeTakeFirst()
      : undefined;
    return row
      ? { workspace: row.workspace_id, project: row.project_id, file: row.file }
      : undefined;
  }
  if ('awxImport' in reach) {
    const id = params[reach.awxImport];
    const row = id
      ? await db
          .selectFrom('awx_import')
          .select('project_id')
          .where('id', '=', id)
          .executeTakeFirst()
      : undefined;
    return row ? ofProject(row.project_id) : undefined;
  }
  if ('credential' in reach) {
    const id = params[reach.credential];
    const row = id
      ? await db
          .selectFrom('credential')
          .select('workspace_id')
          .where('id', '=', id)
          .executeTakeFirst()
      : undefined;
    return row ? { workspace: row.workspace_id } : undefined;
  }
  const id = params['config' in reach ? reach.config : reach.run];
  if (!id) return undefined;
  const row =
    'config' in reach
      ? await db
          .selectFrom('launch_config')
          .select(['project_id', 'flow_file'])
          .where('id', '=', id)
          .executeTakeFirst()
      : await db
          .selectFrom('run')
          .select(['project_id', 'flow_file'])
          .where('id', '=', id)
          .executeTakeFirst();
  return row ? ofProject(row.project_id, row.flow_file) : undefined;
}

interface Seen {
  method: string;
  url: string;
  schema?: RouteOptions['schema'];
}

const STATUS_WORDS: Record<number, string> = {
  200: 'Done',
  201: 'Made',
  202: 'Accepted: it goes on after this answer',
};

/** AFS-245: a route's answers, as OpenAPI writes them. */
export function answered(answer: Answer): Record<string, unknown> {
  if ('empty' in answer) return { '204': { description: answer.description ?? 'Done' } };
  if ('text' in answer)
    return {
      '200': {
        description: answer.description,
        content: { [answer.text]: { schema: { type: 'string' } } },
      },
    };
  if ('events' in answer)
    return {
      '200': {
        description: `Server-sent events: ${answer.events}`,
        content: { 'text/event-stream': { schema: { type: 'string' } } },
      },
    };
  if ('redirect' in answer)
    return {
      '302': {
        description: `A redirect: ${answer.redirect}`,
        headers: { Location: { schema: { type: 'string' }, description: 'Where to' } },
      },
    };
  const status = answer.status ?? 200;
  const content = { 'application/json': { schema: answer.json } };
  return {
    [String(status)]: { description: answer.description ?? STATUS_WORDS[status], content },
    ...(answer.also === 204
      ? { '204': { description: 'Nothing to say' } }
      : answer.also
        ? { [String(answer.also)]: { description: STATUS_WORDS[answer.also], content } }
        : {}),
  };
}

/** A route's parameters, `:id` as OpenAPI writes it (`{id}`). */
const pathOf = (url: string) => url.replace(/:([A-Za-z_]+)/g, '{$1}');

/** A text as one line of a Markdown list: a line end would end the item. */
const oneLine = (text: string) => text.replace(/\s*\n\s*/g, ' ');

/**
 * AFS-199: the MCP tools on the API reference page, from the list /mcp itself lists: a section of
 * the document's description (Scalar shows it first, under Introduction) with a line per tool, and each tool's input schema as a model, `mcp.<tool>`, which Scalar draws as it draws
 * the answers' schemas. Not operations: a tool is called through /mcp, not at an address of its
 * own, so Test Request has nothing to send.
 */
export function mcpSection(tools: McpToolDoc[] = mcpTools()): {
  text: string;
  models: Record<string, Record<string, unknown>>;
} {
  const needs = {
    mcpApprovals: 'a token that allows approvals',
    mcpRunControl: 'a token that allows run control',
  };
  const text = [
    '## MCP tools',
    '',
    'Agents (Claude Code, Codex, Cursor) call these tools at `/mcp` (MCP over Streamable HTTP) with an access token as a bearer token: they act as its owner, with the same access, limits and audit as this API. The input of each is the model `mcp.<tool>` under Models.',
    '',
    // A list, not a table: Scalar's narrow middle column squeezed the names of a table to a
    // letter a line beside the long descriptions.
    ...tools.map(
      (t) =>
        `- **\`${t.name}\`** (${t.readOnly ? 'reads' : 'changes'}${t.needs ? `; listed only for ${needs[t.needs]}` : ''}): ${oneLine(t.description)}`,
    ),
  ].join('\n');
  const models = Object.fromEntries(
    tools.map((t) => {
      // The schema's own dialect is the document's (2020-12): a $schema of its own is left out.
      const { $schema: _dialect, ...schema } = t.inputSchema;
      // Scalar names a model by its title: the key, so the tools stand together under Models.
      return [
        `mcp.${t.name}`,
        {
          ...schema,
          title: `mcp.${t.name}`,
          description: `The input of the MCP tool \`${t.name}\` (${t.title}): ${t.description}`,
        },
      ];
    }),
  );
  return { text, models };
}

/** The OpenAPI 3.1 document of the routes the server has. */
export function openApi(routes: Seen[], version: ApiVersion = 'v1'): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  // AFS-435: asked at /api/v2, the document names the v2 addresses, so the reference page and
  // generated clients speak v2. /api/v1/meta has no v2 twin: /api/meta says what a server speaks.
  const openPath = (url: string) =>
    pathOf(version === 'v2' ? url.replace(/^\/api\/v1(?=\/)/, '/api/v2') : url);
  for (const route of routes) {
    const doc = ROUTES[`${route.method} ${route.url}`];
    if (!doc) continue;
    if (version === 'v2' && route.url === '/api/v1/meta') continue;
    const schema = (route.schema ?? {}) as Record<string, Record<string, unknown> | undefined>;
    const parameters: Record<string, unknown>[] = [];
    for (const [where, part] of [
      ['path', schema.params],
      ['query', schema.querystring],
    ] as const) {
      const properties = (part?.properties ?? {}) as Record<string, unknown>;
      const required = (part?.required ?? []) as string[];
      for (const [name, property] of Object.entries(properties)) {
        // AFS-199: routes share a params schema (an environment's routes name `build` too); a
        // path parameter is one the address has.
        if (where === 'path' && !route.url.split('/').includes(`:${name}`)) continue;
        parameters.push({
          name,
          in: where,
          required: where === 'path' || required.includes(name),
          schema: property,
        });
      }
    }
    // A path parameter without a schema of its own is still a parameter.
    for (const name of route.url.match(/:([A-Za-z_]+)/g) ?? [])
      if (!parameters.some((p) => p.in === 'path' && p.name === name.slice(1)))
        parameters.push({
          name: name.slice(1),
          in: 'path',
          required: true,
          schema: { type: 'string' },
        });
    const method = route.method.toLowerCase();
    paths[openPath(route.url)] ??= {};
    // AFS-255: the summary is the operation's heading: a few words; the whole text, with its
    // code in backticks, is the description (Markdown).
    const title = headingOf(doc.summary);
    (paths[openPath(route.url)] as Record<string, unknown>)[method] = {
      summary: title,
      tags: [doc.tag],
      description:
        title === doc.summary
          ? `Who: ${WHO_SAYS[`${route.method} ${route.url}`] ?? doc.who}.`
          : `${doc.summary}${/[.!?]$/.test(doc.summary) ? '' : '.'}\n\nWho: ${WHO_SAYS[`${route.method} ${route.url}`] ?? doc.who}.`,
      operationId: `${method}${openPath(route.url).replace(/[^A-Za-z0-9]+(.)?/g, (_m, c: string) => (c ?? '').toUpperCase())}`,
      ...(parameters.length ? { parameters } : {}),
      ...(schema.body
        ? {
            requestBody: {
              required: true,
              content: { 'application/json': { schema: schema.body } },
            },
          }
        : {}),
      responses: {
        ...(doc.returns
          ? answered(doc.returns)
          : {
              default: {
                description: 'The answer, as JSON (an output as text, events as a stream)',
              },
            }),
        '4XX': { $ref: '#/components/responses/Refused' },
      },
      ...(doc.who === 'anyone' ||
      doc.who === 'push hook token' ||
      doc.who === 'worker registration token'
        ? { security: [] }
        : {}),
    };
  }
  const meta = serverMeta();
  const mcp = mcpSection();
  return {
    openapi: '3.1.0',
    info: {
      title: 'Ansible Flow Server API',
      version: meta.version,
      license: { name: 'MIT', identifier: 'MIT' },
      description: `Sign in with a personal access token as a bearer token (\`Authorization: Bearer afs_...\`), or with the session cookie of the pages. A token made for one workspace reaches only that workspace; a read-only token only reads.\n\n${mcp.text}`,
    },
    // AFS-199: this server, wherever it is reached (behind a TLS proxy too): the pages' Try it
    // and generated clients send to the address the document came from.
    servers: [{ url: '/', description: 'This server' }],
    components: {
      schemas: { ...SCHEMAS, ...mcp.models },
      responses: {
        Refused: {
          description: 'Refused: what was wrong, in words fit to show',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['error', 'message'],
                properties: {
                  error: {
                    type: 'string',
                    description: 'A code: invalid, not_found, forbidden, ...',
                  },
                  message: { type: 'string' },
                  field: { type: 'string', description: 'The field it is about, when one' },
                  problems: {
                    type: 'array',
                    description: 'Everything in the way of a launch (422)',
                    items: {
                      type: 'object',
                      properties: { field: { type: 'string' }, message: { type: 'string' } },
                    },
                  },
                  now: {
                    type: 'object',
                    description:
                      '`changed_since` (409): the settings of `was` that are another by now, as they are now (null: not set). Nothing was saved',
                    additionalProperties: true,
                  },
                },
              },
            },
          },
        },
      },
      securitySchemes: {
        token: {
          type: 'http',
          scheme: 'bearer',
          description:
            'A personal access token (`afs_...`), made on the Access tokens page. Pasted in the API reference it stays on that page only.',
        },
        session: {
          type: 'apiKey',
          in: 'cookie',
          name: 'afs_session',
          description:
            'The session of the pages, after signing in: the browser sends it, there is nothing to type.',
        },
      },
    },
    security: [{ token: [] }, { session: [] }],
    paths: Object.fromEntries(Object.entries(paths).sort(([a], [b]) => a.localeCompare(b))),
  };
}

declare module 'fastify' {
  interface FastifyContextConfig {
    /** For a route outside /api/ and /git/, which the catalog does not check: who may call it. */
    open?: string;
  }
}

/**
 * AFS-570: what a request is in the catalog. Fastify answers HEAD with the GET route by itself: it is
 * the same question, so the same rules are asked. Looked up by its own name it had none, and told
 * who may not see a project that it is there, and how long its answer is.
 */
const keyOf = (method: string, route: string | undefined) =>
  `${method === 'HEAD' ? 'GET' : method} ${route}`;

/** Who calls without an account here: a route for them asks for what they have itself. */
const WITHOUT_ACCOUNT: ReadonlySet<Who> = new Set([
  'anyone',
  'push hook token',
  'may run the published operation',
  'worker',
  'worker registration token',
]);

interface Refusal {
  status: 403 | 404;
  error: string;
  message: string;
}

export function registerCatalog(app: FastifyInstance, deps: { db: Kysely<Schema> }): void {
  const seen: Seen[] = [];
  app.addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) {
      const own = route.url.startsWith('/api/') || route.url.startsWith('/git/');
      const key = keyOf(method, route.url);
      if (!own) {
        if (route.config?.open) continue;
        throw new Error(`${key} does not say who may call it: give it \`config.open\``);
      }
      if (!ROUTES[key])
        throw new Error(`${key} is not described in api/catalog.ts: say what it does and reaches`);
      if (method === 'HEAD') continue;
      seen.push({ method, url: route.url, ...(route.schema ? { schema: route.schema } : {}) });
    }
  });

  // AFS-570: who is not signed in is told so here, for every route that is not for them, before
  // anything of the request is looked at. Left to each handler, one that forgot to ask gave a
  // workspace's people to whoever knew its key. Git clients are asked by their own routes, in
  // their own way (gitHttp.ts).
  app.addHook('preValidation', async (request, reply) => {
    const route = request.routeOptions.url;
    if (request.user || !route?.startsWith('/api/')) return;
    const key = keyOf(request.method, route);
    // AFS-144: the pages ask this one whether anyone is signed in, and it answers nobody itself.
    if (key === 'GET /api/v1/session') return;
    const who = ROUTES[key]?.who;
    if (who && WITHOUT_ACCOUNT.has(who)) return;
    return reply.code(401).send(SIGN_IN);
  });

  // AFS-570: a stream has no head to give without being opened: asked for one, it would stay open
  // and go on listening for nobody. Said before anything is looked up, so it tells of no run.
  app.addHook('preValidation', async (request, reply) => {
    if (request.method !== 'HEAD') return;
    const doc = ROUTES[keyOf(request.method, request.routeOptions.url)];
    if (!doc?.returns || !('events' in doc.returns)) return;
    return reply
      .code(405)
      .header('allow', 'GET')
      .send({ error: 'method_not_allowed', message: 'A stream of events answers GET only' });
  });

  // AFS-145: a read-only token is refused before its body is checked: it must not learn what a
  // write would need, nor fill the audit with refusals of its form. The routes still refuse it
  // themselves (signedIn); this only answers first. A POST that changes nothing is the route's
  // to judge (asking what a launch would run is open to a read-only token).
  app.addHook('preValidation', async (request, reply) => {
    if (!request.user?.token?.readOnly || ['GET', 'HEAD', 'OPTIONS'].includes(request.method))
      return;
    const route = request.routeOptions.url;
    const key = `${request.method} ${route}`;
    const doc = route ? ROUTES[key] : undefined;
    // AFS-195: a draft's edits are kept with the draft, not in the audit log, but they are
    // writes all the same: refused here first, not after a form error ("Path is needed.").
    const open = READS.has(key) && !key.includes('/drafts');
    if (!doc || doc.who === 'anyone' || doc.who === 'push hook token' || open) return;
    return reply.code(403).send({ error: 'read_only_token', message: 'This token may only read' });
  });

  // A token made for one workspace reaches that workspace only: what is not in it, or not in
  // any one workspace (people, the audit log, every workspace), is refused.
  const scopeRefusal = async (request: FastifyRequest): Promise<Refusal | undefined> => {
    const scope = request.user?.token?.workspace;
    const route = request.routeOptions.url;
    if (!scope || !route) return undefined;
    const doc = ROUTES[keyOf(request.method, route)];
    if (!doc || doc.reach === 'self' || doc.reach === 'anyone') return undefined;
    if (typeof doc.reach === 'object' && 'projectQuery' in doc.reach && doc.reach.narrows) {
      const { projectQuery, operationQuery, workspaceQuery } = doc.reach;
      const query = request.query as Record<string, string | undefined>;
      if (![projectQuery, operationQuery, workspaceQuery].some((q) => q && query[q]))
        return undefined;
    }
    const reached = (await targetOf(deps.db, doc.reach, request))?.workspace;
    if (reached === scope) return undefined;
    return {
      status: 403,
      error: 'out_of_scope',
      message: 'This token is for one workspace: it cannot reach this',
    };
  };

  // The access level a route needs, on what it reaches (AFS-27). Who is not signed in is told
  // so by the route itself; what does not exist is the route's to say (404).
  const levelRefusal = async (request: FastifyRequest): Promise<Refusal | undefined> => {
    const route = request.routeOptions.url;
    if (!route || !request.user) return undefined;
    const key = keyOf(request.method, route);
    const doc = ROUTES[key];
    if (!doc) return undefined;
    if (doc.who === 'manage on the workspace') {
      // AFS-397: these routes were the administrators' alone, and their handlers no longer ask
      // for one: nobody passes here without Manage on the workspace reached. What is not there
      // is not found for who is not an administrator, whatever the handler would say.
      const access = await accessOf(deps.db, request);
      if (!access || access.admin) return undefined;
      const target = await targetOf(deps.db, doc.reach, request);
      if (target && access.manages(target.workspace)) return undefined;
      if (!target || !access.sees(target.workspace, target.project))
        return { status: 404, error: 'not_found', message: missingOf(doc.reach) };
      return {
        status: 403,
        error: 'forbidden',
        message: 'This needs Manage on the workspace, or an administrator',
      };
    }
    const level = LEVEL_OF[doc.who];
    if (!level) return undefined;
    const target = await targetOf(deps.db, doc.reach, request, FLOW_QUERY[key]);
    if (!target) return undefined;
    const access = await accessOf(deps.db, request);
    if (!access || access.admin) return undefined;
    const allowed =
      level === 'see'
        ? access.sees(target.workspace, target.project)
        : atLeast(
            doc.who.endsWith('on the workspace') || !target.project || !target.file
              ? access.onWorkspace(target.workspace)
              : access.onFlow(target.workspace, target.project, target.file),
            level,
          );
    if (allowed) return undefined;
    // Who may not see it at all is not told it is there: the same answer as for one that does
    // not exist (AFS-135), so neither a key nor an id can be tried for.
    if (!access.sees(target.workspace, target.project))
      return { status: 404, error: 'not_found', message: missingOf(doc.reach) };
    const runWords =
      key === 'POST /api/v1/runs/:id/step' ? await stepRefusal(deps.db, request) : undefined;
    return {
      status: 403,
      error: 'forbidden',
      message:
        runWords ?? REFUSED[key] ?? `This needs ${doc.who === 'can see' ? 'access' : doc.who} here`,
    };
  };
  app.addHook('preHandler', async (request, reply) => {
    const refused = (await scopeRefusal(request)) ?? (await levelRefusal(request));
    if (!refused) return;
    return reply.code(refused.status).send({ error: refused.error, message: refused.message });
  });

  // AFS-461: a stream is one request that goes on for hours: what was right when it opened is asked
  // again while it goes, for every route that answers with events, so a new one is covered too.
  app.addHook('preHandler', async (request, reply) => {
    const doc = ROUTES[keyOf(request.method, request.routeOptions.url)];
    if (!doc?.returns || !('events' in doc.returns)) return;
    watchStream(deps.db, request, reply.raw, async (now) => {
      const refused = (await scopeRefusal(now)) ?? (await levelRefusal(now));
      return !refused;
    });
  });

  app.get('/api/v1/openapi.json', async (request) =>
    openApi(seen, versionOf(request.originalUrl) ?? 'v1'),
  );
}
