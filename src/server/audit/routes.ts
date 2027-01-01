// Every request that changes something leaves an entry in the audit log, done here once for all
// routes: the route says nothing, this file's list of actions names what each one does. A
// changing route missing from the list is found by a test (test/unit/audit.test.ts), so a new
// endpoint cannot go unrecorded. And the log is read here: a page of it, or an export.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { type GrantLevel, LEVEL_NAME } from '../access/types';
import { administrator } from '../auth/guards';
import { FailureLimiter } from '../auth/limiter';
import type { Schema } from '../db/schema';
import { viaMcp } from '../mcp/mark';
import { titleOf } from '../projects/historyRoutes';
import { type RunTarget, targetsWords } from '../runs/targets';
import { auditRefs } from './refs';
import {
  type AuditEntry,
  type AuditFilter,
  type AuditResult,
  type AuditSource,
  auditCsv,
  auditCursor,
  countAudit,
  listAudit,
  MOST_ENTRIES,
  RESULTS,
  recordAudit,
  SOURCES,
} from './store';

interface Action {
  action: string;
  /** Where the object's id is: a parameter of the route, the reply (a thing made), or the actor. */
  id: { param: string } | 'reply' | 'actor' | 'none';
  /** The route's `:id` names the parent of a thing made (a project's workspace). */
  parent?: string;
  /** The route records what it did itself (it knows more); here only its refusals. */
  self?: boolean;
}

const at = (param = 'id') => ({ param });
/** AFS-544: how long the refusals of somebody unknown are counted. */
const UNKNOWN_WINDOW_MS = 15 * 60 * 1000;
/** What each changing route does, by method and route. */
export const ACTIONS: Record<string, Action> = {
  'POST /api/v1/setup': { action: 'user.setup', id: 'reply' },
  'POST /api/v1/session': { action: 'session.sign-in', id: 'reply' },
  'DELETE /api/v1/session': { action: 'session.sign-out', id: 'actor' },
  'PATCH /api/v1/session': { action: 'user.profile-change', id: 'actor' },
  'PUT /api/v1/session/password': { action: 'user.password-change', id: 'actor' },
  'POST /api/v1/tokens': { action: 'token.create', id: 'reply' },
  'DELETE /api/v1/tokens/:id': { action: 'token.revoke', id: at() },
  'DELETE /api/v1/users/:id/tokens/:token': { action: 'token.revoke', id: at('token') },
  'POST /api/v1/users/:id/tokens': { action: 'token.create', id: 'reply', parent: 'user' },
  'POST /api/v1/users': { action: 'user.create', id: 'reply' },
  'PATCH /api/v1/users/:id': { action: 'user.change', id: at() },
  'PUT /api/v1/users/:id/password': { action: 'user.password-set', id: at() },
  'DELETE /api/v1/users/:id': { action: 'user.delete', id: at() },
  'POST /api/v1/groups': { action: 'group.create', id: 'reply' },
  'PATCH /api/v1/groups/:id': { action: 'group.change', id: at() },
  'PUT /api/v1/groups/:id/members': { action: 'group.members', id: at() },
  'DELETE /api/v1/groups/:id': { action: 'group.delete', id: at() },
  'POST /api/v1/workspaces': { action: 'workspace.create', id: 'reply' },
  'PATCH /api/v1/workspaces/:id': { action: 'workspace.change', id: at() },
  'DELETE /api/v1/workspaces/:id': { action: 'workspace.delete', id: at() },
  'POST /api/v1/workspaces/:id/projects': {
    action: 'project.create',
    id: 'reply',
    parent: 'workspace',
  },
  'PATCH /api/v1/projects/:id': { action: 'project.change', id: at() },
  'DELETE /api/v1/projects/:id': { action: 'project.delete', id: at() },
  'POST /api/v1/projects/:id/move-to-source': { action: 'project.move-to-source', id: at() },
  'POST /api/v1/projects/:id/sync': { action: 'project.sync', id: at() },
  'POST /api/v1/projects/:id/host-key/forget': { action: 'project.host-key-forget', id: at() },
  'POST /api/v1/projects/:id/start': { action: 'project.start', id: at() },
  'POST /api/v1/projects/:id/files': { action: 'project.files-save', id: at() },
  // AFS-225: a preview changes nothing: the route records its own entry when it commits.
  'POST /api/v1/projects/:id/inventory/changes': {
    action: 'project.inventory-change',
    id: at(),
    self: true,
  },

  // AFS-46: an AWX import: the route records it (the project, the branch, the commit, the counts).
  'POST /api/v1/awx-imports/:id/import': { action: 'project.awx-import', id: 'none', self: true },
  // AFS-217: a playbook to a flow, an operation and a check run, in one press.
  'POST /api/v1/projects/:id/first-check': { action: 'project.first-check', id: at() },
  'POST /api/v1/projects/:id/make-operation': { action: 'project.make-operation', id: at() },
  'POST /api/v1/drafts/:id/save': { action: 'draft.save', id: at() },
  // AFS-403: the draft kept as a commit for a check run: nothing saved, but a commit is made.
  'POST /api/v1/drafts/:id/dev-bundle': { action: 'draft.check', id: at() },
  // AFS-202: a preview changes nothing: the route records its own entry when it saves.
  'POST /api/v1/drafts/:id/save-to-library': { action: 'library.save', id: at(), self: true },
  'POST /api/v1/library/save': { action: 'library.save', id: 'none', self: true },
  'DELETE /api/v1/drafts/:id': { action: 'draft.discard', id: at() },
  'POST /api/v1/projects/:id/drafts/restore': { action: 'draft.restore', id: 'reply' },
  'POST /api/v1/drafts/:id/start-from': { action: 'draft.start', id: at() },
  'POST /api/v1/projects/:id/branches': { action: 'project.branch-create', id: at() },
  'DELETE /api/v1/projects/:id/branches': { action: 'project.branch-delete', id: at() },
  'POST /api/v1/projects/:id/lost-commits/:lost/seen': {
    action: 'project.commits-seen',
    id: at(),
  },
  'POST /api/v1/projects/:id/hook': { action: 'project.hook-set', id: at() },
  'DELETE /api/v1/projects/:id/hook': { action: 'project.hook-remove', id: at() },
  'POST /api/v1/hooks/projects/:id/push': { action: 'project.hook-push', id: at() },
  'POST /api/v1/workspaces/:id/credentials': {
    action: 'credential.create',
    id: 'reply',
    parent: 'workspace',
  },
  'PATCH /api/v1/credentials/:id': { action: 'credential.change', id: at() },
  // AFS-520: a value encrypted with a vault password: which credential, never the value.
  'POST /api/v1/credentials/:id/encrypt': { action: 'credential.encrypt', id: at() },
  'DELETE /api/v1/credentials/:id': { action: 'credential.delete', id: at() },
  'POST /api/v1/projects/:id/operations': {
    action: 'operation.create',
    id: 'reply',
    parent: 'project',
  },
  'PATCH /api/v1/operations/:id': { action: 'operation.change', id: at() },
  'DELETE /api/v1/operations/:id': { action: 'operation.delete', id: at() },
  'POST /api/v1/operations/:id/launch': {
    action: 'run.launch',
    id: 'reply',
    parent: 'operation',
  },
  // AFS-175: actions, who may run them, and their runs.
  'PUT /api/v1/operations/:id/publication': { action: 'published-operation.set', id: at() },
  'DELETE /api/v1/operations/:id/publication': { action: 'published-operation.remove', id: at() },
  // AFS-436: Update to latest: the commit a pinned publication runs.
  'POST /api/v1/operations/:id/publication/update': {
    action: 'published-operation.update',
    id: at(),
  },
  'POST /api/v1/operations/:id/publication/grants': {
    action: 'published-operation.grant',
    id: at(),
  },
  'DELETE /api/v1/operations/:id/publication/grants/:grant': {
    action: 'published-operation.grant-remove',
    id: at(),
  },
  'POST /api/v1/operations/published/:id/run': { action: 'published-operation.run', id: at() },
  // AFS-176: signed links for systems with no person.
  'POST /api/v1/operations/:id/publication/tokens': {
    action: 'published-operation.link-create',
    id: at(),
  },
  'DELETE /api/v1/operations/:id/publication/tokens/:token': {
    action: 'published-operation.link-revoke',
    id: at(),
  },
  'POST /api/v1/workspaces/:id/grants': {
    action: 'grant.create',
    id: 'reply',
    parent: 'workspace',
  },
  'PATCH /api/v1/grants/:id': { action: 'grant.change', id: at() },
  'DELETE /api/v1/grants/:id': { action: 'grant.delete', id: at() },
  'POST /api/v1/runs/:id/approvals/:node': { action: 'approval.decide', id: at() },
  'POST /api/v1/runs/:id/cancel': { action: 'run.stop', id: at() },
  // AFS-332: Give up on an out-of-contact run (the server records run.lost too).
  'POST /api/v1/runs/:id/give-up': { action: 'run.give-up', id: at() },
  // AFS-177: Step, Continue, Pause, Stop of a step-by-step run (the command in the entry).
  'POST /api/v1/runs/:id/step': { action: 'run.step', id: at() },
  // AFS-179: a question to a paused debug run: the op and the expression, never the answer.
  'POST /api/v1/runs/:id/inspect': { action: 'run.debug.inspect', id: at() },
  // AFS-177: a person's own pause points on a flow (sent to their step-by-step runs of it).
  'PUT /api/v1/projects/:id/pause-points': { action: 'project.pause-points', id: at() },
  // AFS-250: a person's own watches on a flow (the expressions run only at an inspect, audited there).
  'PUT /api/v1/projects/:id/watches': { action: 'project.watches', id: at() },
  'POST /api/v1/runs/:id/relaunch': { action: 'run.relaunch', id: at() },
  // AFS-45 (ADR-0041 §5): Run scenarios: the flow and the commit (the route names them).
  'POST /api/v1/projects/:id/scenarios/checks': { action: 'scenarios.check', id: at() },
  'POST /git/:workspace/:repo/git-receive-pack': { action: 'git.push', id: 'none', self: true },
  'POST /api/v1/projects/:id/dev-bundles': {
    action: 'dev-bundle.upload',
    id: 'reply',
    parent: 'project',
  },
  'POST /api/v1/notifications/:id/retry': { action: 'notification.retry', id: at() },
  'PUT /api/v1/notifications/smtp': { action: 'notification.smtp-set', id: 'none' },
  'DELETE /api/v1/notifications/smtp': { action: 'notification.smtp-clear', id: 'none' },
  'POST /api/v1/notifications/webhook-key': { action: 'notification.webhook-key', id: 'none' },
  'POST /api/v1/notifications/test': { action: 'notification.test', id: 'none' },
  // AFS-53: event streaming's destinations.
  'POST /api/v1/admin/streams': { action: 'stream.create', id: 'reply' },
  'PATCH /api/v1/admin/streams/:id': { action: 'stream.change', id: at() },
  'DELETE /api/v1/admin/streams/:id': { action: 'stream.delete', id: at() },
  'POST /api/v1/admin/streams/:id/test': { action: 'stream.test', id: at() },
  'POST /api/v1/operations/:id/environment': {
    action: 'environment.create',
    id: 'reply',
    parent: 'operation',
  },
  'POST /api/v1/workspaces/:id/environments': {
    action: 'environment.create',
    id: 'reply',
    parent: 'workspace',
  },
  'PATCH /api/v1/environments/:id': { action: 'environment.change', id: at() },
  // AFS-424: a workspace's inventories; each save is a version of its own as well.
  'POST /api/v1/workspaces/:id/inventories': {
    action: 'inventory.create',
    id: 'reply',
    parent: 'workspace',
  },
  'PATCH /api/v1/inventories/:id': { action: 'inventory.change', id: at() },
  // A preview changes nothing: the route records its own entry when it saves.
  'POST /api/v1/inventories/:id/changes': { action: 'inventory.change', id: at(), self: true },
  'POST /api/v1/inventories/:id/restore': { action: 'inventory.change', id: at() },
  // AFS-426: a dynamic inventory read now (asked by someone, not the schedule).
  'POST /api/v1/inventories/:id/read': { action: 'inventory.read', id: at() },
  'DELETE /api/v1/inventories/:id': { action: 'inventory.delete', id: at() },
  'DELETE /api/v1/environments/:id': { action: 'environment.delete', id: at() },
  'POST /api/v1/environments/:id/builds': { action: 'environment.build', id: at() },
  'PUT /api/v1/default-environment': { action: 'environment.server-default', id: 'none' },
  'POST /api/v1/operations/:id/schedules': {
    action: 'schedule.create',
    id: 'reply',
    parent: 'operation',
  },
  'PATCH /api/v1/operations/:id/schedules/:schedule': {
    action: 'schedule.change',
    id: at('schedule'),
  },
  'DELETE /api/v1/operations/:id/schedules/:schedule': {
    action: 'schedule.delete',
    id: at('schedule'),
  },
  'POST /api/v1/admin/certificate/request': { action: 'certificate.request', id: 'none' },
  'POST /api/v1/admin/certificate/install': { action: 'certificate.install', id: 'none' },
  'POST /api/v1/admin/certificate/self-signed': { action: 'certificate.self-signed', id: 'none' },
  'POST /api/v1/admin/certificate/rollback': { action: 'certificate.rollback', id: 'none' },
  // AFS-200: the route records each setting changed (old and new, pending or not); a secret's
  // value never ("replaced").
  'PATCH /api/v1/admin/settings': { action: 'server.setting-change', id: 'none', self: true },
  // AFS-30: sign-in providers, and who may sign in with a password.
  'POST /api/v1/admin/oidc-providers': { action: 'oidc-provider.create', id: 'reply' },
  'PATCH /api/v1/admin/oidc-providers/:id': { action: 'oidc-provider.change', id: at() },
  'DELETE /api/v1/admin/oidc-providers/:id': { action: 'oidc-provider.delete', id: at() },
  'PUT /api/v1/admin/sign-in': { action: 'sign-in.change', id: 'none' },
  // AFS-241: secret providers, and tests that read a secret (never its value).
  'POST /api/v1/admin/secret-providers': { action: 'secret-provider.create', id: 'reply' },
  'PATCH /api/v1/admin/secret-providers/:id': { action: 'secret-provider.change', id: at() },
  'DELETE /api/v1/admin/secret-providers/:id': { action: 'secret-provider.delete', id: at() },
  'POST /api/v1/admin/secret-providers/:id/test': { action: 'secret-provider.test', id: at() },
  'POST /api/v1/workspaces/:id/secret-refs/test': {
    action: 'credential.test-read',
    id: 'none',
    parent: 'workspace',
  },
  // AFS-328: workers. Their routes record their own entries (the worker's name, what it may run,
  // old and new); here only refusals. A heartbeat is not audited; a rotation it carries is.
  'POST /api/v1/admin/workers': { action: 'worker.register', id: 'reply', self: true },
  'POST /api/v1/admin/workers/:id/registration': {
    action: 'worker.register',
    id: at(),
    self: true,
  },
  'PATCH /api/v1/admin/workers/:id': { action: 'worker.change', id: at(), self: true },
  'DELETE /api/v1/admin/workers/:id': { action: 'worker.remove', id: at(), self: true },
  'POST /api/v1/admin/workers/:id/drain': { action: 'worker.drain', id: at(), self: true },
  'POST /api/v1/admin/workers/:id/resume': { action: 'worker.resume', id: at(), self: true },
  'POST /api/v1/admin/workers/:id/revoke': { action: 'worker.revoke', id: at(), self: true },
  'POST /api/v1/admin/workers/:id/rotate': { action: 'worker.token-rotate', id: at(), self: true },
  'POST /api/v1/workers/register': { action: 'worker.registered', id: 'none', self: true },
  // AFS-31: directories.
  'POST /api/v1/admin/ldap-directories': { action: 'ldap-directory.create', id: 'reply' },
  'PATCH /api/v1/admin/ldap-directories/:id': { action: 'ldap-directory.change', id: at() },
  'DELETE /api/v1/admin/ldap-directories/:id': { action: 'ldap-directory.delete', id: at() },
  'POST /api/v1/admin/ldap-directories/:id/sync': { action: 'ldap-directory.sync', id: at() },
};

/** Routes that are POSTs but change nothing. */
export const READS = new Set([
  'POST /api/v1/operations/:id/check',
  // AFS-436: what a published run or a Run again would run; nothing runs.
  'POST /api/v1/operations/published/:id/check',
  'POST /api/v1/runs/:id/relaunch/check',
  'POST /api/v1/operations/:id/facts',
  'POST /api/v1/admin/oidc-providers/:id/test',
  'POST /api/v1/admin/ldap-directories/:id/test',
  // AFS-171: a source's address read before a project is added: nothing is kept.
  'POST /api/v1/workspaces/:id/projects/check',
  'POST /git/:workspace/:repo/git-upload-pack',
  // AFS-76: edits of a draft are kept with the draft (who, before, after); its save is audited.
  'POST /api/v1/projects/:id/drafts',
  'POST /api/v1/projects/:id/role-drafts',
  'POST /api/v1/drafts/:id/commands',
  'POST /api/v1/drafts/:id/undo',
  'POST /api/v1/drafts/:id/redo',
  'POST /api/v1/drafts/:id/tidy',
  'POST /api/v1/drafts/:id/expand-role',
  'POST /api/v1/drafts/:id/open-role',
  'POST /api/v1/drafts/:id/here',
  'POST /api/v1/drafts/:id/flushed',
  // AFS-186: leaving drops only a draft that changes nothing (no edit is lost).
  'POST /api/v1/drafts/:id/leave',
  'POST /api/v1/drafts/:id/catalog',
  'POST /api/v1/projects/:id/flows/catalog',
  // AFS-183: the repository's variables, read for the canvas: nothing is kept but a cache.
  'POST /api/v1/projects/:id/vars',
  // AFS-46: reads of AWX (templates, a preview kept for a day): audited by the route as
  // project.awx-read, with AWX's host and the count.
  'POST /api/v1/projects/:id/awx/templates',
  'POST /api/v1/projects/:id/awx/previews',
  // AFS-299: a person's own reading of their inbox (ADR-0040 §8: not audited).
  'POST /api/v1/inbox/read',
  'POST /api/v1/inbox/unread',
  // AFS-328: a worker's heartbeat, every 15 s: kept on the worker's row, not in the log. The
  // token rotation it may carry is recorded (worker.token-rotate).
  'POST /api/v1/worker/heartbeat',
  // AFS-331: the job protocol. The run keeps what its worker says (events, the record); what
  // matters is audited by name: run.secrets-sent, run.out-of-contact, run.contact-back.
  'POST /api/v1/worker/claim',
  'POST /api/v1/worker/jobs/:id/secrets',
  'POST /api/v1/worker/jobs/:id/start',
  'POST /api/v1/worker/jobs/:id/segments',
  'POST /api/v1/worker/jobs/:id/events',
  'POST /api/v1/worker/jobs/:id/wait',
  'POST /api/v1/worker/jobs/:id/finish',
  'POST /api/v1/worker/jobs/:id/pieces',
  // AFS-333: a launch's inventory read on a worker; what it was sent is audited by name
  // (worker.probe-secrets).
  'POST /api/v1/worker/probes/:id/secrets',
  'POST /api/v1/worker/probes/:id/answer',
]);

const CHANGES = ['POST', 'PUT', 'PATCH', 'DELETE'];
/**
 * AFS-141: the kinds whose refusals keep the server's reason: their messages name rules and
 * names, never a value sent (a credential's, a sign-in's or a notification's could).
 */
const REASONED = new Set([
  'user',
  'group',
  'workspace',
  'project',
  'grant',
  'operation',
  'schedule',
  'environment',
  'inventory',
  'run',
  'approval',
  'published-operation',
]);
const typeOf = (action: string) => action.slice(0, action.indexOf('.'));

/** AFS-232: reads a file of a project's repository at a commit (a flow's, for its title). */
export interface FlowFiles {
  read(projectId: string, commit: string, path: string): Promise<Buffer | undefined>;
}

/** Where an object's name is, to name it in the entry: what is deleted cannot be asked later. */
async function nameOf(
  db: Kysely<Schema>,
  type: string,
  id: string,
  git?: FlowFiles,
): Promise<string | undefined> {
  const one = async (query: Promise<{ n: string | number } | undefined>) =>
    (await query.catch(() => undefined))?.n?.toString();
  switch (type) {
    case 'user':
      return one(
        db.selectFrom('user_account').select('login as n').where('id', '=', id).executeTakeFirst(),
      );
    case 'group':
      return one(
        db.selectFrom('user_group').select('name as n').where('id', '=', id).executeTakeFirst(),
      );
    case 'token':
      return one(
        db.selectFrom('api_token').select('name as n').where('id', '=', id).executeTakeFirst(),
      );
    case 'workspace':
      return one(
        db
          .selectFrom('workspace')
          .select('key as n')
          .where((eb) => eb.or([eb('id', '=', id), eb('key', '=', id)]))
          .executeTakeFirst(),
      );
    case 'draft':
      return one(
        db.selectFrom('flow_draft').select('file as n').where('id', '=', id).executeTakeFirst(),
      );
    case 'project': {
      const project = await db
        .selectFrom('project')
        .innerJoin('workspace', 'workspace.id', 'project.workspace_id')
        .select(['workspace.key as workspace', 'project.key as project'])
        .where('project.id', '=', id)
        .executeTakeFirst()
        .catch(() => undefined);
      return project ? `${project.workspace}/${project.project}` : undefined;
    }
    case 'credential':
      return one(
        db.selectFrom('credential').select('name as n').where('id', '=', id).executeTakeFirst(),
      );
    case 'operation':
      return one(
        db.selectFrom('launch_config').select('name as n').where('id', '=', id).executeTakeFirst(),
      );
    case 'approval':
      return nameOf(db, 'run', id);
    // AFS-175: an action by its title; one removed since, by its configuration's name.
    case 'published-operation':
      return (
        (await one(
          db
            .selectFrom('launch_config')
            .select('form_title as n')
            .where('id', '=', id)
            .where('form_title', 'is not', null)
            .$narrowType<{ n: string }>()
            .executeTakeFirst(),
        )) ?? nameOf(db, 'operation', id)
      );
    case 'grant': {
      const grant = await db
        .selectFrom('access_grant')
        .leftJoin('user_account', 'user_account.id', 'access_grant.principal_id')
        .leftJoin('user_group', 'user_group.id', 'access_grant.principal_id')
        .leftJoin('workspace', 'workspace.id', 'access_grant.workspace_id')
        .leftJoin('project', 'project.id', 'access_grant.project_id')
        .select([
          'access_grant.level',
          'access_grant.principal_type',
          'access_grant.flow_file',
          'access_grant.project_id',
          'project.commit_id',
          'user_account.login',
          'user_account.name as person',
          'user_group.name',
          'workspace.name as workspace',
          'project.name as project',
        ])
        .where('access_grant.id', '=', id)
        .executeTakeFirst()
        .catch(() => undefined);
      if (!grant) return undefined;
      // AFS-232: a flow by its title, as the Access tab names it, where its file can be read.
      const title =
        git && grant.flow_file && grant.project_id && grant.commit_id
          ? titleOf(
              await git
                .read(grant.project_id, grant.commit_id, grant.flow_file)
                .catch(() => undefined),
            )
          : undefined;
      return grantWords(grant, title);
    }
    // AFS-141: named, not left as ids: what is deleted cannot be asked later.
    case 'environment':
      return one(
        db.selectFrom('environment').select('name as n').where('id', '=', id).executeTakeFirst(),
      );
    case 'inventory':
      return one(
        db
          .selectFrom('workspace_inventory')
          .select('name as n')
          .where('id', '=', id)
          .executeTakeFirst(),
      );
    case 'schedule':
      return one(
        db.selectFrom('schedule').select('name as n').where('id', '=', id).executeTakeFirst(),
      );
    case 'oidc-provider':
      return one(
        db.selectFrom('oidc_provider').select('name as n').where('id', '=', id).executeTakeFirst(),
      );
    case 'secret-provider':
      return one(
        db
          .selectFrom('secret_provider')
          .select('name as n')
          .where('id', '=', id)
          .executeTakeFirst(),
      );
    case 'ldap-directory':
      return one(
        db.selectFrom('ldap_directory').select('name as n').where('id', '=', id).executeTakeFirst(),
      );
    case 'worker':
      return one(
        db.selectFrom('worker').select('name as n').where('id', '=', id).executeTakeFirst(),
      );
    case 'stream':
      return one(
        db.selectFrom('stream_sink').select('name as n').where('id', '=', id).executeTakeFirst(),
      );
    case 'run': {
      const run = await db
        .selectFrom('run')
        .select(['number', 'flow_name'])
        .where('id', '=', id)
        .executeTakeFirst()
        .catch(() => undefined);
      // AFS-146: as the pages name a run (its flow and number), on every run's entry.
      return run ? `${run.flow_name} #${run.number}` : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * AFS-195: a grant in the pages' words: "read only for group netops on Network team", "operator
 * for Nora Brandt on the flow Hello, Ansible in Hello", not level codes and file paths. AFS-232:
 * the flow by its title when known, else by its file's name.
 */
function grantWords(
  grant: {
    level: string;
    principal_type: string;
    flow_file: string | null;
    login: string | null;
    person: string | null;
    name: string | null;
    workspace: string | null;
    project: string | null;
  },
  title?: string,
): string {
  const level = LEVEL_NAME[grant.level as GrantLevel] ?? grant.level;
  const who =
    grant.principal_type === 'user' ? (grant.person ?? grant.login) : `group ${grant.name}`;
  // AFS-141: and where: the workspace, or the flow in it.
  const flow = grant.flow_file
    ? (title ??
      grant.flow_file
        .split('/')
        .at(-1)
        ?.replace(/\.flow\.ya?ml$/, ''))
    : undefined;
  const where = flow ? `the flow ${flow} in ${grant.project ?? grant.workspace}` : grant.workspace;
  return `${level} for ${who} on ${where}`;
}

/**
 * AFS-195: the grants a person or group has, named, with their workspace: deleting them ends
 * those grants, and the log says each one ended.
 */
async function grantsOf(
  db: Kysely<Schema>,
  type: 'user' | 'group',
  id: string,
  git?: FlowFiles,
): Promise<{ id: string; name: string; workspace: string }[]> {
  const rows = await db
    .selectFrom('access_grant')
    .select(['id', 'workspace_id'])
    .where('principal_type', '=', type)
    .where('principal_id', '=', id)
    .orderBy('created_at')
    .execute()
    .catch(() => []);
  const named: { id: string; name: string; workspace: string }[] = [];
  for (const row of rows)
    named.push({
      id: row.id,
      name: (await nameOf(db, 'grant', row.id, git)) ?? row.id,
      workspace: row.workspace_id,
    });
  return named;
}

/** AFS-206: an action grant that ends with what it was given on or to, in words. */
interface EndedActionGrant {
  /** The action's id: its operation's. */
  config: string;
  title: string;
  /** Who could run it: a person by their name, a group as "group x". */
  who: string;
}

/**
 * AFS-206: the action grants that end with a person, a group or an action (its configuration):
 * deleting them ends those grants, and the log says each one ended, as for access grants.
 */
async function actionGrantsOf(
  db: Kysely<Schema>,
  of: { type: 'user' | 'group'; id: string } | { config: string },
): Promise<EndedActionGrant[]> {
  let query = db
    .selectFrom('launch_grant')
    .innerJoin('launch_config', 'launch_config.id', 'launch_grant.config_id')
    .leftJoin('user_account', (j) =>
      j
        .onRef('user_account.id', '=', 'launch_grant.principal_id')
        .on('launch_grant.principal_type', '=', 'user'),
    )
    .leftJoin('user_group', (j) =>
      j
        .onRef('user_group.id', '=', 'launch_grant.principal_id')
        .on('launch_grant.principal_type', '=', 'group'),
    )
    .select([
      'launch_grant.config_id',
      'launch_grant.principal_type',
      'launch_config.form_title as title',
      'user_account.login',
      'user_account.name as person',
      'user_group.name as group_name',
    ])
    .where('launch_config.form_title', 'is not', null)
    .$narrowType<{ title: string }>()
    .orderBy('launch_grant.created_at');
  query =
    'config' in of
      ? query.where('launch_grant.config_id', '=', of.config)
      : query
          .where('launch_grant.principal_type', '=', of.type)
          .where('launch_grant.principal_id', '=', of.id);
  const rows = await query.execute().catch(() => []);
  return rows.map((r) => ({
    config: r.config_id,
    title: r.title,
    who:
      r.principal_type === 'user'
        ? ((r.person || r.login) ?? '(gone)')
        : `group ${r.group_name ?? '(gone)'}`,
  }));
}

/** AFS-206: why grants ended with a change, in words, by the change. */
const ENDED_WHY: Record<string, string> = {
  'user.delete': 'the person was deleted',
  'group.delete': 'the group was deleted',
  'operation.delete': 'the operation was deleted',
  'published-operation.remove': 'the operation was unpublished',
};

/** The name a thing made goes by, from the reply that made it. */
function nameInReply(reply: Record<string, unknown>): string | undefined {
  for (const key of ['login', 'key', 'name'])
    if (typeof reply[key] === 'string') return reply[key] as string;
  return typeof reply.number === 'number' ? `#${reply.number}` : undefined;
}

/**
 * What a request said, without what it said it with: the fields a change named, and the yes/no
 * and number values (a flag, a count of days), never text, which may be a secret.
 */
function detailOfBody(method: string, body: unknown): Record<string, unknown> {
  // Only a JSON object: a git push's body is a stream.
  if (!body || typeof body !== 'object' || Object.getPrototypeOf(body) !== Object.prototype)
    return {};
  const detail: Record<string, unknown> = {};
  if (method === 'PATCH' || method === 'PUT') detail.changed = Object.keys(body);
  for (const [key, value] of Object.entries(body))
    if (typeof value === 'boolean' || typeof value === 'number') detail[key] = value;
  return detail;
}

/** Where a request came from: the pages, a script or tool with a token, or git. */
function sourceOf(request: FastifyRequest): AuditSource {
  if (request.url.startsWith('/git/')) return 'git';
  // AFS-24: a call an MCP tool made for an agent.
  if (viaMcp(request)) return 'mcp';
  if (request.user?.token) return 'api';
  if (request.user) return 'ui';
  // Nobody signed in yet (a sign-in): browsers say where a request comes from; scripts do not
  // (Node's fetch says its mode, but not its site).
  return request.headers['sec-fetch-site'] ? 'ui' : 'api';
}

// AFS-153: the server said no (a field that is not right, a login taken, no access): refused;
// it could not do what it was asked: failed.
const resultOf = (status: number): AuditResult =>
  status < 400 ? 'ok' : status < 500 ? 'refused' : 'failed';

declare module 'fastify' {
  interface FastifyRequest {
    /** The name of the object a change is about, read before the change. */
    auditName?: string;
    /**
     * Names a route adds to its entry that are not secret (a branch, AFS-59; who joined or left
     * a group and the fields a change really changed, AFS-141).
     */
    auditDetail?: Record<string, string | boolean | string[]>;
    /**
     * AFS-252: how it went, where the status cannot say: a test that answers 200 to tell that
     * the provider could not be reached failed all the same.
     */
    auditResult?: AuditResult;
    /** AFS-195: the grants a deleted person or group had: each ends with them. */
    auditGrants?: { id: string; name: string; workspace: string }[];
    /** AFS-206: the action grants that end with a person, a group or an action. */
    auditActionGrants?: EndedActionGrant[];
    /** AFS-206: the action a deleted operation was (its title). */
    auditAction?: { config: string; title: string };
  }
}

export interface AuditDeps {
  db: Kysely<Schema>;
  /** AFS-232: the projects' repositories, for the titles of flows a grant is on. */
  git?: FlowFiles;
}

export function registerAudit(app: FastifyInstance, deps: AuditDeps): void {
  const { db, git } = deps;
  // A route that changes something and is not in the list cannot be added: the server would
  // do it without a word in the log.
  app.addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) {
      const key = `${method} ${route.url}`;
      const own = route.url.startsWith('/api/') || route.url.startsWith('/git/');
      if (own && CHANGES.includes(method) && !ACTIONS[key] && !READS.has(key))
        throw new Error(`${key} changes something, and audit/routes.ts names no action for it`);
    }
  });
  const actionOf = (request: FastifyRequest): Action | undefined => {
    const route = request.routeOptions.url;
    // git asks whether it may push before it sends anything: a refusal comes at that question.
    if (
      route === '/git/:workspace/:repo/info/refs' &&
      (request.query as { service?: string }).service === 'git-receive-pack'
    )
      return ACTIONS['POST /git/:workspace/:repo/git-receive-pack'];
    if (!route || !CHANGES.includes(request.method)) return undefined;
    return ACTIONS[`${request.method} ${route}`];
  };

  app.addHook('preHandler', async (request) => {
    const spec = actionOf(request);
    // AFS-232: a grant given keeps its workspace by id, as one taken back does (the pages name it
    // in the address by its key), so the entry links it while it exists.
    if (spec?.action === 'grant.create') {
      const asked = (request.params as Record<string, string>).id;
      const workspace = asked
        ? await db
            .selectFrom('workspace')
            .select('id')
            .where((eb) => eb.or([eb('id', '=', asked), eb('key', '=', asked)]))
            .executeTakeFirst()
            .catch(() => undefined)
        : undefined;
      if (workspace) request.auditDetail = { ...request.auditDetail, workspace: workspace.id };
    }
    if (!spec || typeof spec.id !== 'object') return;
    const id = (request.params as Record<string, string>)[spec.id.param];
    if (!id) return;
    request.auditName = await nameOf(db, typeOf(spec.action), id, git);
    // AFS-273: a level changed says from which to which, in the pages' words, and its workspace.
    if (spec.action === 'grant.change') {
      const grant = await db
        .selectFrom('access_grant')
        .select(['workspace_id', 'level'])
        .where('id', '=', id)
        .executeTakeFirst()
        .catch(() => undefined);
      const to = (request.body as { level?: unknown } | undefined)?.level;
      if (grant)
        request.auditDetail = {
          ...request.auditDetail,
          workspace: grant.workspace_id,
          from: LEVEL_NAME[grant.level as GrantLevel] ?? grant.level,
          ...(typeof to === 'string' ? { to: LEVEL_NAME[to as GrantLevel] ?? to } : {}),
        };
    }
    // AFS-195: a grant taken back says its workspace, as a grant given does.
    if (spec.action === 'grant.delete') {
      const grant = await db
        .selectFrom('access_grant')
        .select('workspace_id')
        .where('id', '=', id)
        .executeTakeFirst()
        .catch(() => undefined);
      if (grant) request.auditDetail = { ...request.auditDetail, workspace: grant.workspace_id };
    }
    if (spec.action === 'group.delete' || spec.action === 'user.delete') {
      const type = spec.action === 'user.delete' ? 'user' : 'group';
      request.auditGrants = await grantsOf(db, type, id, git);
      request.auditActionGrants = await actionGrantsOf(db, { type, id });
    }
    // AFS-206: a configuration that is an action ends the action and who may run it with it.
    if (spec.action === 'operation.delete' || spec.action === 'published-operation.remove') {
      const action = await db
        .selectFrom('launch_config')
        .select('form_title as title')
        .where('id', '=', id)
        .executeTakeFirst()
        .catch(() => undefined);
      if (action?.title != null) {
        request.auditAction = { config: id, title: action.title };
        request.auditActionGrants = await actionGrantsOf(db, { config: id });
      }
    }
  });

  const unknownOfAddress = new FailureLimiter({ max: 20, windowMs: UNKNOWN_WINDOW_MS });
  const unknownOfAll = new FailureLimiter({ max: 500, windowMs: UNKNOWN_WINDOW_MS });
  app.addHook('onSend', async (request, reply, payload) => {
    const spec = actionOf(request);
    if (!spec) return payload;
    const status = reply.statusCode;
    if (spec.self && status < 400) return payload;
    // Someone who did not even say who they are and was told to: not worth an entry each
    // time (git asks so before every push). A sign-in's credentials are in its body.
    const credentials = !!request.user || !!request.headers.authorization;
    const signingIn = spec.action === 'session.sign-in' || spec.action === 'user.setup';
    if (status === 401 && !credentials && !signingIn) return payload;
    // AFS-544: nor may anyone who is not signed in fill the log: of refusals with nobody known, an
    // address gets so many, and all of them together so many more. Wrong passwords are all kept:
    // the sign-in's own limit ends those.
    let last = false;
    if (!request.user && status >= 400 && !(signingIn && status === 401)) {
      const keys = [`ip:${request.ip}`, 'all'] as const;
      if (unknownOfAddress.retryAfter(keys[0]) || unknownOfAll.retryAfter(keys[1])) return payload;
      unknownOfAddress.fail(keys[0]);
      unknownOfAll.fail(keys[1]);
      last = unknownOfAddress.retryAfter(keys[0]) > 0 || unknownOfAll.retryAfter(keys[1]) > 0;
    }

    let answer: Record<string, unknown> = {};
    if (typeof payload === 'string' && payload.startsWith('{'))
      try {
        answer = JSON.parse(payload);
      } catch {}
    const params = request.params as Record<string, string>;
    const type = typeOf(spec.action);
    const result = (status < 400 && request.auditResult) || resultOf(status);
    const detail = detailOfBody(request.method, request.body);
    if (spec.parent && params.id) detail[spec.parent] = params.id;
    Object.assign(detail, request.auditDetail);
    if (last) detail.notRecorded = 'more refusals like this, for up to 15 minutes';
    // AFS-145: the token by its name, as it was then: a revoked token's row is gone.
    if (request.user?.token) detail.token = request.user.token.name;
    if (result !== 'ok' && typeof answer.error === 'string') detail.error = answer.error;
    // AFS-141: why, in the server's words, where those words echo nothing secret.
    if (result !== 'ok' && REASONED.has(type) && typeof answer.message === 'string')
      detail.reason = answer.message.slice(0, 300);

    let actor: AuditEntry['actor'] = request.user
      ? { id: request.user.id, login: request.user.login }
      : null;
    let object: AuditEntry['object'] = { type };
    if (spec.id === 'reply' && status < 400 && typeof answer.id === 'string')
      // Named as it will be on its later changes (a project with its workspace).
      object = {
        type,
        id: answer.id,
        ...withName((await nameOf(db, type, answer.id, git)) ?? nameInReply(answer)),
      };
    else if (typeof spec.id === 'object' && params[spec.id.param])
      object = { type, id: params[spec.id.param], ...withName(request.auditName) };
    // AFS-261: a refused add is named by what the request was adding, when its route says.
    else if (spec.id === 'reply' && status >= 400 && request.auditName)
      object = { type, name: request.auditName };
    else if (spec.id === 'actor' && actor)
      object = { type, id: actor.id ?? undefined, name: actor.login };
    if (signingIn) {
      // The one who signed in, from the reply; a refused one only by the login tried.
      if (status < 400 && typeof answer.id === 'string' && typeof answer.login === 'string')
        actor = { id: answer.id, login: answer.login };
      else {
        const tried = (request.body as { login?: unknown } | undefined)?.login;
        if (typeof tried === 'string') detail.login = tried.slice(0, 64).toLowerCase();
      }
    }
    // AFS-141: a person not made is named by the login tried.
    if (spec.action === 'user.create' && status >= 400) {
      const tried = (request.body as { login?: unknown } | undefined)?.login;
      if (typeof tried === 'string') object = { type, name: tried.slice(0, 64).toLowerCase() };
    }
    if (spec.action === 'run.relaunch' && typeof answer.id === 'string') {
      detail.run = answer.id;
      // AFS-170: the new run by its number too, which still says it once the run is gone.
      if (typeof answer.number === 'number') detail.number = answer.number;
    }
    // AFS-170: whether a launch was a real run or a check run.
    if (
      (spec.action === 'run.launch' || spec.action === 'run.relaunch') &&
      (answer.mode === 'real' || answer.mode === 'check')
    )
      detail.mode = answer.mode;
    // AFS-337 (ADR-0041 §6): where the run may go, as launched: each target with its condition
    // and wait, and the last resort, in the words the pages use.
    if (spec.action === 'run.launch' && Array.isArray(answer.workerTargets))
      detail.targets = targetsWords(answer.workerTargets as RunTarget[]);
    // AFS-28: the decision is one of two words, and the approval is named by its node.
    if (spec.action === 'approval.decide') {
      const said = request.body as { decision?: unknown; comment?: unknown } | undefined;
      if (said?.decision === 'approved' || said?.decision === 'rejected')
        detail.decision = said.decision;
      // AFS-133: the approval by its title, and the comment the decision was given with.
      const gate = answer as { node?: { title?: unknown; key?: unknown } };
      // AFS-146: a refused decision names the approval by its title too, not by its key.
      const asked =
        params.id && params.node
          ? await db
              .selectFrom('run_gate')
              .select('title')
              .where('run_id', '=', params.id)
              .where((eb) =>
                eb.or([
                  eb('node_id', '=', params.node as string),
                  eb('node_key', '=', params.node as string),
                ]),
              )
              .executeTakeFirst()
              .catch(() => undefined)
          : undefined;
      // AFS-361 (R2E5-3): a node that names no approval of the run is said only when it reads as
      // a key or an id: a caller that sent an object had "[object Object]" written as its words.
      const node = params.node && /^[\w.-]{1,64}$/.test(params.node) ? params.node : undefined;
      detail.approval =
        typeof gate.node?.title === 'string' ? gate.node.title : (asked?.title ?? node);
      if (typeof said?.comment === 'string' && said.comment.trim() && status < 400)
        detail.comment = said.comment.trim().slice(0, 500);
    }
    // AFS-29: which channel a test went by (not where: a webhook's address can be its secret).
    if (spec.action === 'notification.test') {
      const channel = (request.body as { channel?: unknown } | undefined)?.channel;
      if (channel === 'email' || channel === 'webhook') detail.channel = channel;
    }
    // AFS-352: only the git push names its project from the path; other routes that record
    // their own entries keep the object found above (a refused worker drain names the worker).
    if (spec.action === 'git.push')
      object = {
        type: 'project',
        name: `${params.workspace}/${params.repo?.replace(/\.git$/, '')}`,
      };
    const ended = result === 'ok' ? (request.auditGrants ?? []) : [];
    if (ended.length > 0) detail.grants = ended.map((g) => g.name);
    // AFS-206: and the action grants, and the action a deleted configuration was.
    const endedActions = result === 'ok' ? (request.auditActionGrants ?? []) : [];
    if (endedActions.length > 0)
      detail.actionGrants = endedActions.map((g) => `${g.who} may run ${g.title}`);
    const endedAction =
      result === 'ok' && spec.action === 'operation.delete' ? request.auditAction : undefined;
    if (endedAction) detail.action = endedAction.title;
    // AFS-206: an action set for the first time is named by its title, not its configuration's.
    if (
      spec.action === 'published-operation.set' &&
      status < 400 &&
      typeof answer.title === 'string'
    )
      object = { ...object, name: answer.title };

    try {
      const by = {
        actor,
        ...(request.user?.token ? { token: request.user.token.id } : {}),
        source: sourceOf(request),
        ip: request.ip,
        request: request.id,
      };
      await recordAudit(db, { ...by, action: spec.action, object, result, status, detail });
      // AFS-195: each grant that ended with the person or group, as if taken back on its own,
      // so the access grants filter shows when that access ended.
      const why = ENDED_WHY[spec.action] ?? 'it ended';
      for (const grant of ended)
        await recordAudit(db, {
          ...by,
          action: 'grant.delete',
          object: { type: 'grant', id: grant.id, name: grant.name },
          result,
          status,
          detail: { workspace: grant.workspace, why },
        });
      // AFS-206: an action that ended with its configuration, and each action grant that ended,
      // as if removed and taken back on their own: the actions filter shows when access ended.
      if (endedAction)
        await recordAudit(db, {
          ...by,
          action: 'published-operation.remove',
          object: { type: 'published-operation', id: endedAction.config, name: endedAction.title },
          result,
          status,
          detail: { why },
        });
      for (const grant of endedActions)
        await recordAudit(db, {
          ...by,
          action: 'published-operation.grant-remove',
          object: { type: 'published-operation', id: grant.config, name: grant.title },
          result,
          status,
          detail: { who: grant.who, why },
        });
    } catch (e) {
      // What was done is done; the missing entry is said loudly in the server's log.
      request.log.error({ err: e, action: spec.action }, 'The audit entry was not written');
    }
    return payload;
  });

  // --- reading the log

  const FILTER = {
    type: 'object',
    additionalProperties: false,
    properties: {
      actor: { type: 'string', maxLength: 64 },
      action: { type: 'string', maxLength: 64, pattern: '^[a-z][a-z.-]*$' },
      objectType: { type: 'string', maxLength: 32 },
      objectId: { type: 'string', maxLength: 64 },
      result: { type: 'string', enum: [...RESULTS] },
      source: { type: 'string', enum: [...SOURCES] },
      from: { type: 'string', maxLength: 40 },
      to: { type: 'string', maxLength: 40 },
      before: { type: 'string', maxLength: 120 },
      limit: { type: 'integer', minimum: 1, maximum: 1000 },
    },
  } as const;
  type Query = Omit<AuditFilter, 'limit'> & { limit?: number; format?: 'csv' | 'json' };

  /** The filter of a request; a time that is not one is refused, with which. */
  const filterOf = (query: Query, reply: FastifyReply): AuditFilter | undefined => {
    const filter: AuditFilter = { ...query };
    for (const key of ['from', 'to'] as const) {
      const text = query[key];
      if (!text) continue;
      const time = Date.parse(text);
      if (Number.isNaN(time)) {
        reply.code(400).send({ error: 'invalid', message: `${key} is not a time: ${text}` });
        return undefined;
      }
      filter[key] = new Date(time).toISOString();
    }
    if (query.before && !auditCursor(query.before)) {
      reply
        .code(400)
        .send({ error: 'invalid', message: 'before is the next of a page before, or a time' });
      return undefined;
    }
    return filter;
  };

  app.get<{ Querystring: Query }>(
    '/api/v1/audit',
    { schema: { querystring: FILTER } },
    async (request, reply) => {
      if (!administrator(request, reply)) return reply;
      const filter = filterOf(request.query, reply);
      if (!filter) return reply;
      const page = await listAudit(db, filter);
      // AFS-106: the names of what the page mentions by id, and where they are while they exist.
      return {
        ...page,
        refs: await auditRefs(db, page.entries),
        people: await peopleOf(db, page.entries),
      };
    },
  );

  app.get<{ Querystring: Query }>(
    '/api/v1/audit/export',
    {
      schema: {
        querystring: {
          ...FILTER,
          properties: {
            ...FILTER.properties,
            format: { type: 'string', enum: ['csv', 'json'] },
            limit: { type: 'integer', minimum: 1, maximum: MOST_ENTRIES },
          },
        },
      },
    },
    async (request, reply) => {
      const me = administrator(request, reply);
      if (!me) return reply;
      const { format = 'csv', ...query } = request.query;
      const filter = filterOf(query, reply);
      if (!filter) return reply;
      const { entries, next } = await listAudit(db, {
        ...filter,
        limit: filter.limit ?? MOST_ENTRIES,
      });
      // A file that ends at the limit reads as the whole log: its name, a header and the entry of
      // the export say what it is a part of.
      const total = next ? Math.max(await countAudit(db, filter), entries.length) : entries.length;
      // Who took a copy of the log is in the log.
      await recordAudit(db, {
        actor: { id: me.id, login: me.login },
        ...(me.token ? { token: me.token.id } : {}),
        source: sourceOf(request),
        action: 'audit.export',
        object: { type: 'audit' },
        result: 'ok',
        status: 200,
        ip: request.ip,
        request: request.id,
        detail: {
          format,
          entries: entries.length,
          ...(next ? { of: total } : {}),
          ...without(query, ['limit']),
        },
      });
      const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
      const part = next ? `-newest-${entries.length}-of-${total}` : '';
      reply.header('x-total-count', String(total));
      reply.header('content-disposition', `attachment; filename="audit-${stamp}${part}.${format}"`);
      if (format === 'json') return reply.type('application/json').send(JSON.stringify(entries));
      return reply.type('text/csv; charset=utf-8').send(auditCsv(entries));
    },
  );
}

const withName = (name: string | undefined) => (name ? { name } : {});

/** AFS-195: the names of the people a page shows by login, as every other page names them. */
async function peopleOf(
  db: Kysely<Schema>,
  entries: AuditEntry[],
): Promise<Record<string, string>> {
  const ids = [...new Set(entries.flatMap((e) => (e.actor?.id ? [e.actor.id] : [])))];
  if (ids.length === 0) return {};
  const rows = await db
    .selectFrom('user_account')
    .select(['id', 'name'])
    .where('id', 'in', ids)
    .execute();
  return Object.fromEntries(rows.filter((r) => r.name).map((r) => [r.id, r.name]));
}
const without = (o: Record<string, unknown>, keys: string[]) =>
  Object.fromEntries(Object.entries(o).filter(([k, v]) => !keys.includes(k) && v !== undefined));
