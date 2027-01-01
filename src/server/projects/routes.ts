// Workspaces and projects over HTTP. Administrators make and change them; others see the
// workspaces, projects and flows they have a grant on (AFS-27; the level each route needs is in
// api/catalog.ts, and the lists here are narrowed to what the person may see).
//   /api/v1/workspaces, /workspaces/:id            :id is the workspace's id or its key
//   /api/v1/workspaces/:id/projects
//   /api/v1/workspaces/:id/projects/check            a source's address read before adding (AFS-171)
//   /api/v1/projects/:id, /sync, /branches, /pushes, /hook
//   /api/v1/projects/:id/move-to-source            a hosted project gets a source (AFS-526)
//   /api/v1/projects/:id/branches                  list with commits, make, delete (AFS-59)
//   /api/v1/projects/:id/flows, /flows/view?path=   the flows at the project's commit
//   /api/v1/projects/:id/events, /changes, /flows/history   who changed which flow (AFS-75)
//   /api/v1/hooks/projects/:id/push                called by the git host, with the hook's token
//   /api/v1/samples, /api/v1/projects/:id/start     a hosted project's first commit (AFS-58)
import type { ServerResponse } from 'node:http';
import { type LibrarySubflow, libraryFindings, usesLibrary } from '@ansible-flow/core/flow/library';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { type Access, accessOf, atLeast } from '../access/grants';
import { manager } from '../access/manager';
import { KEEP_ALIVE_MS, sayAlive } from '../api/streams';
import { administrator, signedIn } from '../auth/guards';
import { FailureLimiter } from '../auth/limiter';
import type { Schema } from '../db/schema';
import { lastRuns } from '../runs/queue';
import { bindFirst } from '../secrets/gitBinding';
import type { MasterKey } from '../secrets/masterKey';
import { BranchRefused, createBranch, deleteBranch, listBranches } from './branches';
import { FLOW_FILE, FlowError, flowInventoryOf, ProjectFlows, withRepo } from './flows';
import { type Git, GitError, gitUrlProblem, refProblem, sshHost, unlessClosed } from './git';
import type { Library } from './library';
import { WouldLose } from './lost';
import { type MoveToSource, moveToSource } from './moveSource';
import { missingFiles } from './notHeld';
import {
  addSampleLaunchConfigs,
  archiveFiles,
  listSamples,
  MAX_FILES,
  type StartFiles,
  StartRefused,
  sampleFiles,
  startProject,
} from './start';
import {
  createProject,
  createWorkspace,
  credentialProblem,
  deleteProject,
  deleteWorkspace,
  getProject,
  getWorkspace,
  hookSignatureMatches,
  hookTokenMatches,
  listProjects,
  listPushes,
  listWorkspaces,
  newHookToken,
  type Project,
  ProjectError,
  removeHookToken,
  updateProject,
  updateWorkspace,
} from './store';
import type { ProjectSync } from './sync';
import type { VarIndexes } from './vars';
import type { ProjectWatch } from './watch';

export interface ProjectDeps {
  db: Kysely<Schema>;
  git: Git;
  sync: ProjectSync;
  /** A repository may be a folder of this machine (AFS_GIT_LOCAL). */
  allowLocal: boolean;
  /** A clone or fetch asks the source first when the last look is older than this (tests). */
  freshMs?: number;
  /** AFS-75: tells the event streams when a project's branch moves. */
  watch?: ProjectWatch;
  /** AFS-61: seals a push hook's secret, so GitHub's signature of a hook can be checked. */
  masterKey?: MasterKey;
  /** AFS-58: an archive a project starts from unpacks to at most this (default 50 MB). */
  archiveMaxBytes?: number;
  /** The address people use for the server (AFS_PUBLIC_URL). */
  publicUrl?: string;
  /** AFS-79: the flow library, to say which library copies of a flow are behind. */
  library?: Library;
  /**
   * AFS-246: the repository's variable index, for the findings that need the repository (an
   * input default hiding the inventory's value, a network module on local connections).
   */
  vars?: VarIndexes;
}

/** AFS-61: a hook's body is read only for its signature; GitHub sends at most 25 MB. */
const HOOK_BODY_MAX = 25 * 1024 * 1024;
const COMMIT_PATTERN = { type: 'string', pattern: '^[0-9a-f]{40}$' };

const STATUS: Record<ProjectError['code'], number> = {
  invalid: 400,
  not_found: 404,
  taken: 409,
  not_empty: 409,
};

const text = (max: number, min = 0) => ({ type: 'string', minLength: min, maxLength: max });
const body = (required: string[], properties: Record<string, unknown>) => ({
  body: { type: 'object', additionalProperties: false, required, properties },
});
const ID = { params: { type: 'object', properties: { id: text(64, 1) }, required: ['id'] } };
const NO_PROJECT = { error: 'not_found', message: 'No such project' };
const NO_WORKSPACE = { error: 'not_found', message: 'No such workspace' };

export function registerProjects(app: FastifyInstance, deps: ProjectDeps): void {
  const { db } = deps;
  const hookFailures = new FailureLimiter({ max: 20, windowMs: 15 * 60 * 1000 });
  const flows = new ProjectFlows(deps.git);
  const archiveMaxBytes = deps.archiveMaxBytes ?? 50 * 1024 * 1024;

  const answering =
    <R extends FastifyRequest>(handler: (request: R, reply: FastifyReply) => Promise<unknown>) =>
    async (request: R, reply: FastifyReply) => {
      try {
        return await handler(request, reply);
      } catch (e) {
        if (e instanceof ProjectError)
          return reply
            .code(STATUS[e.code])
            .send({ error: e.code, message: e.message, ...(e.field ? { field: e.field } : {}) });
        if (e instanceof StartRefused)
          return reply.code(400).send({ error: 'invalid', message: e.message });
        if (e instanceof BranchRefused)
          return reply
            .code(e.code === 'not_found' ? 404 : 409)
            .send({ error: e.code, message: e.message, ...e.details });
        if (e instanceof WouldLose)
          return reply.code(409).send({ error: 'commits_lost', message: e.message, lost: e.lost });
        // A source that refused a branch change: its reason, without what git said around it.
        if (e instanceof GitError && !e.code)
          return reply.code(400).send({ error: 'source_refused', message: e.message });
        throw e;
      }
    };
  type WithId = { Params: { id: string } };

  /**
   * AFS-206: a person whose grants in a workspace are on some of its flows only (no level on the
   * workspace) sees those flows and their runs, nothing of the repository beyond them: not its
   * branches' commits, pushes, files or history, nor the other flows' names, nor how many
   * projects the workspace has.
   */
  const flowOnly = (access: Access | undefined, workspace: string) =>
    !!access && !access.admin && !access.onWorkspace(workspace);
  /** A project as a flow-only person reads it: without its source, credential or source errors. */
  const shownTo = (access: Access | undefined, project: Project): Project => {
    if (!flowOnly(access, project.workspace)) return project;
    const { gitUrl: _url, gitCredential: _credential, ...rest } = project;
    return {
      ...rest,
      sync: { state: project.sync.state, ...(project.sync.at ? { at: project.sync.at } : {}) },
    };
  };
  /** AFS-492: and with why its newest commit cannot run, for the project's status line. */
  const withMissing = async (access: Access | undefined, project: Project): Promise<Project> => {
    const shown = shownTo(access, project);
    if (!project.commit || flowOnly(access, project.workspace)) return shown;
    const missing = await missingFiles(deps.git, project.id, project.commit).catch(() => undefined);
    return missing ? { ...shown, missingFiles: missing } : shown;
  };
  /** How many of a workspace's projects the person sees (AFS-206: not the workspace's count). */
  const seenCount = async (
    access: Access | undefined,
    workspace: { id: string; projects: number },
  ) =>
    !access || access.admin || access.onWorkspace(workspace.id)
      ? workspace.projects
      : (await listProjects(db, workspace.id)).filter((p) => access.sees(workspace.id, p.id))
          .length;

  // --- workspaces

  app.get('/api/v1/workspaces', async (request, reply) => {
    const me = signedIn(request, reply);
    if (!me) return reply;
    const access = await accessOf(db, request);
    // AFS-580: a token made for one workspace lists that one, as the lists of runs and approvals
    // do: VS Code asks for the workspaces to offer their projects, and was refused.
    const only = me.token?.workspace;
    const seen = (await listWorkspaces(db)).filter(
      (w) => access?.sees(w.id) && (!only || w.id === only),
    );
    return Promise.all(seen.map(async (w) => ({ ...w, projects: await seenCount(access, w) })));
  });

  app.post<{ Body: { key: string; name: string; description?: string } }>(
    '/api/v1/workspaces',
    {
      schema: body(['key', 'name'], {
        key: text(63, 1),
        name: text(200, 1),
        description: text(2000),
      }),
    },
    answering(async (request, reply) => {
      const me = administrator(request, reply);
      if (!me) return reply;
      const workspace = await createWorkspace(db, request.body);
      request.log.info({ by: me.login, workspace: workspace.key }, 'Workspace added');
      return reply.code(201).send(workspace);
    }),
  );

  app.get<WithId>('/api/v1/workspaces/:id', { schema: ID }, async (request, reply) => {
    const me = signedIn(request, reply);
    if (!me) return reply;
    const ws = await getWorkspace(db, request.params.id);
    if (!ws) return reply.code(404).send(NO_WORKSPACE);
    // AFS-32: the caller's own level on it, so the pages show only what it allows.
    const access = await accessOf(db, request);
    return {
      ...ws,
      projects: await seenCount(access, ws),
      level: me.admin ? 'admin' : (access?.onWorkspace(ws.id) ?? null),
      // AFS-397: may add, change and delete its projects and credentials.
      ...(access?.manages(ws.id) ? { manage: true } : {}),
    };
  });

  app.patch<
    WithId & {
      Body: {
        name?: string;
        description?: string | null;
        selfApprove?: boolean;
        operatorsDebug?: boolean;
        requireScenarios?: boolean;
      };
    }
  >(
    '/api/v1/workspaces/:id',
    {
      schema: {
        ...ID,
        ...body([], {
          name: text(200, 1),
          description: { type: ['string', 'null'], maxLength: 2000 },
          // AFS-28: who launched a run may decide its approvals too.
          selfApprove: { type: 'boolean' },
          // AFS-179: operators may start debug runs (off: rw on the flow).
          operatorsDebug: { type: 'boolean' },
          // AFS-45: new operations start with "real runs need passing scenarios".
          requireScenarios: { type: 'boolean' },
        }),
      },
    },
    answering(async (request, reply) => {
      const me = administrator(request, reply);
      if (!me) return reply;
      const workspace = await getWorkspace(db, request.params.id);
      if (!workspace) return reply.code(404).send(NO_WORKSPACE);
      const changed = await updateWorkspace(db, workspace.id, request.body);
      request.log.info({ by: me.login, workspace: changed.key }, 'Workspace changed');
      return changed;
    }),
  );

  app.delete<WithId>(
    '/api/v1/workspaces/:id',
    { schema: ID },
    answering(async (request, reply) => {
      const me = administrator(request, reply);
      if (!me) return reply;
      const workspace = await getWorkspace(db, request.params.id);
      if (!workspace) return reply.code(404).send(NO_WORKSPACE);
      await deleteWorkspace(db, workspace.id);
      request.log.info({ by: me.login, workspace: workspace.key }, 'Workspace deleted');
      return reply.code(204).send();
    }),
  );

  // --- projects

  app.get<WithId>('/api/v1/workspaces/:id/projects', { schema: ID }, async (request, reply) => {
    if (!signedIn(request, reply)) return reply;
    const workspace = await getWorkspace(db, request.params.id);
    if (!workspace) return reply.code(404).send(NO_WORKSPACE);
    const access = await accessOf(db, request);
    const shown: Project[] = [];
    // One after another: the first look at a commit starts git (its answer is remembered).
    for (const p of await listProjects(db, workspace.id))
      if (access?.sees(workspace.id, p.id)) shown.push(await withMissing(access, p));
    return shown;
  });

  type NewProjectBody = {
    key: string;
    name: string;
    /** Left out: the server hosts the repository itself. */
    gitUrl?: string;
    gitCredential?: string;
    gitRef?: string;
    pollSeconds?: number;
    /** AFS-58: a hosted project's first commit is this sample project. */
    sample?: string;
  };
  app.post<WithId & { Body: NewProjectBody }>(
    '/api/v1/workspaces/:id/projects',
    {
      schema: {
        ...ID,
        ...body(['key', 'name'], {
          key: text(63, 1),
          name: text(200, 1),
          gitUrl: text(2000, 1),
          gitCredential: text(64, 1),
          gitRef: text(200, 1),
          pollSeconds: { type: 'integer', minimum: 0 },
          sample: text(63, 1),
        }),
      },
    },
    answering(async (request, reply) => {
      const me = await manager(db, request, reply, { workspace: request.params.id });
      if (!me) return reply;
      const workspace = await getWorkspace(db, request.params.id);
      if (!workspace) return reply.code(404).send(NO_WORKSPACE);
      const { sample, ...asked } = request.body;
      if (sample && asked.gitUrl)
        return reply.code(400).send({
          error: 'invalid',
          message: 'A project with a source starts from it, not from a sample',
        });
      // The sample is read before the project is made: a wrong key makes nothing.
      const start = sample ? sampleFiles(sample) : undefined;
      const project = await createProject(db, workspace.id, asked, deps.allowLocal);
      if (start && sample) {
        const started = await startProject(deps, project, start, me, `the ${sample} sample`);
        // AFS-124: and the sample's operations, so it runs at once.
        const launch = await addSampleLaunchConfigs(deps, started.project, sample);
        request.log.info(
          {
            by: me.login,
            workspace: workspace.key,
            project: project.key,
            sample,
            operations: launch.made,
            ...(launch.skipped.length ? { skipped: launch.skipped } : {}),
          },
          'Project added from a sample',
        );
        return reply.code(201).send(started.project);
      }
      request.log.info(
        { by: me.login, workspace: workspace.key, project: project.key },
        'Project added',
      );
      // The first look at the source: the answer already says whether the address works.
      return reply.code(201).send((await deps.sync.sync(project.id)) ?? project);
    }),
  );

  /**
   * AFS-171: the address of a repository read before a project mirrors it: whether it answers
   * (signed in with the credential chosen) and has the branch. Nothing is kept. Not being able to
   * read it is an answer (`ok: false` and why), not a refusal: the page offers "Add anyway".
   */
  app.post<WithId & { Body: { gitUrl: string; gitCredential?: string; gitRef?: string } }>(
    '/api/v1/workspaces/:id/projects/check',
    {
      schema: {
        ...ID,
        ...body(['gitUrl'], {
          gitUrl: text(2000, 1),
          gitCredential: text(64, 1),
          gitRef: text(200, 1),
        }),
      },
    },
    answering(async (request, reply) => {
      const me = await manager(db, request, reply, { workspace: request.params.id });
      if (!me) return reply;
      const workspace = await getWorkspace(db, request.params.id);
      if (!workspace) return reply.code(404).send(NO_WORKSPACE);
      const gitUrl = request.body.gitUrl.trim();
      const gitRef = request.body.gitRef?.trim() || 'main';
      const urlProblem = gitUrlProblem(gitUrl, deps.allowLocal);
      if (urlProblem) throw new ProjectError('invalid', urlProblem, 'gitUrl');
      const branchProblem = refProblem(gitRef);
      if (branchProblem) throw new ProjectError('invalid', branchProblem, 'gitRef');
      const { gitCredential } = request.body;
      if (gitCredential) {
        const why = await credentialProblem(db, gitCredential, workspace.id, gitUrl);
        if (why) throw new ProjectError('invalid', why, 'gitCredential');
      }
      let branches: string[];
      try {
        const auth = await deps.sync.auth({ key: '(new)', gitCredential, gitUrl });
        branches = await deps.git.remoteBranches(gitUrl, auth);
        // Its first repository, as a sync's: the next check cannot take it to another server.
        if (gitCredential) await bindFirst(db, gitCredential, gitUrl);
      } catch (e) {
        if (!(e instanceof GitError)) throw e;
        return { ok: false, message: e.message };
      }
      if (branches.length === 0)
        return { ok: true, branches, message: 'The repository answers; it has no commit yet' };
      if (!branches.includes(gitRef))
        return {
          ok: false,
          branches,
          message: `The repository has no branch ${gitRef} (it has ${branches.slice(0, 8).join(', ')})`,
        };
      return { ok: true, branches };
    }),
  );

  app.get<WithId>('/api/v1/projects/:id', { schema: ID }, async (request, reply) => {
    if (!signedIn(request, reply)) return reply;
    const project = await getProject(db, request.params.id);
    if (!project) return reply.code(404).send(NO_PROJECT);
    const access = await accessOf(db, request);
    return withMissing(access, project);
  });

  /**
   * AFS-498: a project set to a branch its repository has not has no commit, and nothing of it can
   * be launched. The source is asked; when it cannot be read, the server's own copy is. A repository
   * without a commit has no branch yet: any name is the one its first push makes.
   */
  const missingBranch = async (next: Project): Promise<string | undefined> => {
    let branches: string[];
    let unread = '';
    try {
      branches = next.gitUrl
        ? await deps.git.remoteBranches(next.gitUrl, await deps.sync.auth(next))
        : await deps.git.branches(next.id);
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      // Another address that does not answer: the project says why, as for a new project.
      const now = await getProject(db, next.id);
      if (now?.gitUrl !== next.gitUrl) return undefined;
      branches = await deps.git.branches(next.id).catch(unlessClosed([]));
      unread = ` in the server's copy, and the source cannot be read now (${e.message})`;
    }
    if (!branches.length || branches.includes(next.gitRef)) return undefined;
    return `The repository has no branch ${next.gitRef}${unread} (it has ${branches.slice(0, 8).join(', ')}). Nothing was changed: push the branch first, or name one of these`;
  };

  type ProjectChangeBody = {
    name?: string;
    description?: string | null;
    gitUrl?: string;
    gitCredential?: string | null;
    gitRef?: string;
    pollSeconds?: number;
    library?: boolean;
    acceptLostCommits?: boolean | string[];
  };
  app.patch<WithId & { Body: ProjectChangeBody }>(
    '/api/v1/projects/:id',
    {
      schema: {
        ...ID,
        ...body([], {
          name: text(200, 1),
          description: { type: ['string', 'null'], maxLength: 2000 },
          gitUrl: text(2000, 1),
          gitCredential: { type: ['string', 'null'], minLength: 1, maxLength: 64 },
          gitRef: text(200, 1),
          pollSeconds: { type: 'integer', minimum: 0 },
          library: { type: 'boolean' },
          // AFS-568: the caller knows that the new address has not all the commits.
          // AFS-592: the `accept` of each loss the refusal named; `true`: whatever it has not, and
          // then nobody is said to have read of it.
          acceptLostCommits: {
            anyOf: [
              { type: 'boolean' },
              {
                type: 'array',
                maxItems: 1000,
                items: { type: 'string', maxLength: 500 },
              },
            ],
          },
        }),
      },
    },
    answering(async (request, reply) => {
      const me = await manager(db, request, reply, { project: request.params.id });
      if (!me) return reply;
      // AFS-397: the flow library is the server's: a workspace's manager changes the project,
      // not whether it is offered as a library.
      if (request.body.library !== undefined && !me.admin)
        return reply.code(403).send({
          error: 'forbidden',
          message: 'Only an administrator makes a project a library',
        });
      const { acceptLostCommits, ...change } = request.body;
      let accepted: WouldLose['lost'] = [];
      const moved =
        change.gitUrl !== undefined ||
        change.gitRef !== undefined ||
        change.gitCredential !== undefined;
      const make = async () => {
        const changed = await updateProject(
          db,
          request.params.id,
          change,
          deps.allowLocal,
          async (next) => {
            const missing = change.gitRef !== undefined ? await missingBranch(next) : undefined;
            if (missing) return missing;
            const now = await getProject(db, next.id);
            if (!next.gitUrl || !now || now.gitUrl === next.gitUrl) return undefined;
            accepted = await deps.sync
              .auth(next)
              .then((auth) =>
                deps.sync.lost.wouldLose(now, next.gitUrl as string, auth, next.gitRef),
              )
              .catch((e) => {
                // One that does not answer: the project says why, as before.
                if (!(e instanceof GitError)) throw e;
                return [];
              });
            const known = Array.isArray(acceptLostCommits) ? acceptLostCommits : undefined;
            // A save may have come since it was asked: that one was not in the question.
            if (known ? accepted.some((l) => !known.includes(l.accept)) : accepted.length)
              if (acceptLostCommits !== true) throw new WouldLose(accepted);
            if (!known) accepted = [];
            return undefined;
          },
        );
        if (change.gitUrl !== undefined || change.gitCredential !== undefined)
          deps.sync.lost.changedBy(changed.id, me.login, accepted);
        return changed;
      };
      // AFS-592: a save or a push on its way goes to the address it began with, and only then is
      // it asked what the new one has. In between, the next look would throw it away unasked.
      const changed = await (moved ? deps.sync.exclusive(request.params.id, make) : make());
      request.log.info({ by: me.login, project: changed.key }, 'Project changed');
      // A new source or branch is looked at right away.
      return moved ? ((await deps.sync.sync(changed.id)) ?? changed) : changed;
    }),
  );

  /**
   * AFS-526: a hosted project's branches are pushed to an external repository, which is its source
   * from then on. A `gitUrl` in a change of the project stays refused: it would be set without the
   * push.
   */
  app.post<WithId & { Body: MoveToSource }>(
    '/api/v1/projects/:id/move-to-source',
    {
      schema: {
        ...ID,
        ...body(['gitUrl'], {
          gitUrl: text(2000, 1),
          gitCredential: text(64, 1),
          pollSeconds: { type: 'integer', minimum: 0 },
        }),
      },
    },
    answering(async (request, reply) => {
      const me = await manager(db, request, reply, { project: request.params.id });
      if (!me) return reply;
      const { project, branches, kept } = await moveToSource(
        deps,
        request.params.id,
        request.body,
        [request.host, deps.publicUrl ? new URL(deps.publicUrl).host : undefined],
      );
      request.log.info(
        { by: me.login, project: project.key, source: project.gitUrl, branches, kept },
        'Project moved to an external repository',
      );
      return (await deps.sync.sync(project.id)) ?? project;
    }),
  );

  app.delete<WithId>(
    '/api/v1/projects/:id',
    { schema: ID },
    answering(async (request, reply) => {
      const me = await manager(db, request, reply, { project: request.params.id });
      if (!me) return reply;
      const project = await getProject(db, request.params.id);
      if (!project) return reply.code(404).send(NO_PROJECT);
      await deleteProject(db, project.id);
      await deps.sync.forget(project.id, project.hosted);
      request.log.info({ by: me.login, project: project.key }, 'Project deleted');
      return reply.code(204).send();
    }),
  );

  // --- AFS-58: a hosted project's first commit, from a sample or an archive

  app.get('/api/v1/samples', async (request, reply) => {
    if (!signedIn(request, reply)) return reply;
    return listSamples();
  });

  // An archive comes as the body itself: zip or tar.gz, at most the limit (packed).
  for (const type of ['application/zip', 'application/gzip', 'application/x-gzip'])
    app.addContentTypeParser(
      type,
      { parseAs: 'buffer', bodyLimit: archiveMaxBytes },
      (_request, body, done) => done(null, body),
    );
  app.post<WithId & { Body: { sample?: string } | Buffer }>(
    '/api/v1/projects/:id/start',
    { schema: ID, bodyLimit: archiveMaxBytes },
    answering(async (request, reply) => {
      // rw on the workspace: checked before (api/catalog.ts).
      const me = signedIn(request, reply);
      if (!me) return reply;
      const project = await getProject(db, request.params.id);
      if (!project) return reply.code(404).send(NO_PROJECT);
      const body = request.body;
      let files: StartFiles;
      let what: string;
      if (Buffer.isBuffer(body)) {
        files = await archiveFiles(body, { maxBytes: archiveMaxBytes, maxFiles: MAX_FILES });
        what = 'an archive';
      } else if (body && typeof body === 'object' && typeof body.sample === 'string') {
        files = sampleFiles(body.sample);
        what = `the ${body.sample} sample`;
      } else
        return reply.code(400).send({
          error: 'invalid',
          message:
            'Send {"sample": "<key>"}, or a zip (application/zip) or tar.gz (application/gzip) as the body',
        });
      const started = await startProject(deps, project, files, me, what);
      // AFS-124: a sample brings its operations.
      const launch =
        !Buffer.isBuffer(body) && typeof body?.sample === 'string'
          ? await addSampleLaunchConfigs(deps, started.project, body.sample)
          : undefined;
      request.log.info(
        {
          by: me.login,
          project: project.key,
          from: what,
          files: started.files,
          commit: started.commit.slice(0, 12),
          ...(launch ? { operations: launch.made } : {}),
          ...(launch?.skipped.length ? { skipped: launch.skipped } : {}),
        },
        'Project started',
      );
      return reply.code(201).send(started.project);
    }),
  );

  // --- AFS-60: the SSH host key the server trusts for a project's ssh source

  app.get<WithId>('/api/v1/projects/:id/host-key', { schema: ID }, async (request, reply) => {
    if (!signedIn(request, reply)) return reply;
    const project = await getProject(db, request.params.id);
    if (!project) return reply.code(404).send(NO_PROJECT);
    const host = project.gitUrl ? sshHost(project.gitUrl) : undefined;
    if (!host || !project.gitUrl) return { keys: [] };
    return { host, keys: await deps.git.hostKeys(project.gitUrl) };
  });

  app.post<WithId>(
    '/api/v1/projects/:id/host-key/forget',
    { schema: ID },
    answering(async (request, reply) => {
      const me = await manager(db, request, reply, { project: request.params.id });
      if (!me) return reply;
      const project = await getProject(db, request.params.id);
      if (!project) return reply.code(404).send(NO_PROJECT);
      const host = project.gitUrl ? sshHost(project.gitUrl) : undefined;
      if (!host || !project.gitUrl)
        return reply.code(400).send({ error: 'invalid', message: 'The project has no ssh source' });
      const before = await deps.git.hostKeys(project.gitUrl);
      await deps.git.forgetHostKeys(project.gitUrl);
      request.auditDetail = { host, forgot: before.join(', ') };
      request.log.warn(
        { by: me.login, project: project.key, host, forgot: before },
        'SSH host key forgotten: the next look at the source trusts the key it finds',
      );
      // The next look trusts what the host shows now.
      return (await deps.sync.sync(project.id)) ?? reply.code(404).send(NO_PROJECT);
    }),
  );

  app.post<WithId>('/api/v1/projects/:id/sync', { schema: ID }, async (request, reply) => {
    // rw on the workspace: checked before (api/catalog.ts).
    if (!signedIn(request, reply)) return reply;
    return (await deps.sync.sync(request.params.id)) ?? reply.code(404).send(NO_PROJECT);
  });

  app.get<WithId>('/api/v1/projects/:id/lost-commits', { schema: ID }, async (request, reply) => {
    // ro on the workspace: checked before (api/catalog.ts).
    if (!signedIn(request, reply)) return reply;
    if (!(await getProject(db, request.params.id))) return reply.code(404).send(NO_PROJECT);
    return deps.sync.lost.list(request.params.id);
  });

  app.post<{ Params: { id: string; lost: string } }>(
    '/api/v1/projects/:id/lost-commits/:lost/seen',
    {
      schema: {
        params: {
          type: 'object',
          properties: { id: text(64, 1), lost: text(64, 1) },
          required: ['id', 'lost'],
        },
      },
    },
    async (request, reply) => {
      // rw on the workspace: checked before (api/catalog.ts).
      const me = signedIn(request, reply);
      if (!me) return reply;
      const { id, lost } = request.params;
      const seen = await deps.sync.exclusive(id, () => deps.sync.lost.see(id, lost, me.login));
      if (!seen)
        return reply
          .code(404)
          .send({ error: 'not_found', message: 'No such notice: the commits may be back' });
      request.auditDetail = { branch: seen.branch, was: seen.from, commits: String(seen.count) };
      return seen;
    },
  );

  app.get<WithId>('/api/v1/projects/:id/branches', { schema: ID }, async (request, reply) => {
    if (!signedIn(request, reply)) return reply;
    const project = await getProject(db, request.params.id);
    if (!project) return reply.code(404).send(NO_PROJECT);
    // `branches`: the names, as before; `details`: each with its newest commit (AFS-59).
    const details = await listBranches(deps, project);
    const branches = details.map((b) => b.name).sort();
    // AFS-206: a flow-only person gets the names (to launch a branch their flow grant allows),
    // not the newest commits' messages and authors, which are the repository's.
    if (flowOnly(await accessOf(db, request), project.workspace)) return { branches };
    return { branches, details };
  });

  app.post<WithId & { Body: { name: string; from: string } }>(
    '/api/v1/projects/:id/branches',
    { schema: { ...ID, ...body(['name', 'from'], { name: text(200, 1), from: text(200, 1) }) } },
    answering(async (request, reply) => {
      // rw on the workspace: checked before (api/catalog.ts).
      const me = signedIn(request, reply);
      if (!me) return reply;
      const project = await getProject(db, request.params.id);
      if (!project) return reply.code(404).send(NO_PROJECT);
      request.auditDetail = { branch: request.body.name, from: request.body.from };
      const made = await createBranch(deps, project, request.body, me);
      request.log.info(
        { by: me.login, project: project.key, branch: made.name, commit: made.commit.slice(0, 12) },
        'Branch made',
      );
      return reply.code(201).send(made);
    }),
  );

  app.delete<WithId & { Querystring: { name: string; force?: boolean } }>(
    '/api/v1/projects/:id/branches',
    {
      schema: {
        ...ID,
        querystring: {
          type: 'object',
          additionalProperties: false,
          required: ['name'],
          properties: { name: text(200, 1), force: { type: 'boolean' } },
        },
      },
    },
    answering(async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const project = await getProject(db, request.params.id);
      if (!project) return reply.code(404).send(NO_PROJECT);
      request.auditDetail = { branch: request.query.name, force: request.query.force === true };
      const gone = await deleteBranch(
        deps,
        project,
        request.query.name,
        { force: request.query.force === true },
        me,
      );
      request.log.info(
        { by: me.login, project: project.key, branch: gone.name, was: gone.commit.slice(0, 12) },
        'Branch deleted',
      );
      return reply.code(200).send(gone);
    }),
  );

  app.get<WithId & { Querystring: { limit?: number } }>(
    '/api/v1/projects/:id/pushes',
    {
      schema: {
        ...ID,
        querystring: {
          type: 'object',
          properties: { limit: { type: 'integer', minimum: 1, maximum: 200 } },
        },
      },
    },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const project = await getProject(db, request.params.id);
      if (!project) return reply.code(404).send(NO_PROJECT);
      const pushes = await listPushes(db, project.id, request.query.limit);
      // AFS-149: each new commit's first line, so the list says what came, not only commits.
      const subjects = new Map<string, string>();
      for (const p of pushes)
        if (p.to && !subjects.has(p.to))
          subjects.set(
            p.to,
            await deps.git
              .commitInfo(project.id, p.to)
              .then((c) => c.subject)
              .catch(() => ''),
          );
      return pushes.map((p) => {
        const message = p.to ? subjects.get(p.to) : undefined;
        return message ? { ...p, message } : p;
      });
    },
  );

  // --- flows

  app.get<WithId>('/api/v1/projects/:id/flows', { schema: ID }, async (request, reply) => {
    if (!signedIn(request, reply)) return reply;
    const project = await getProject(db, request.params.id);
    if (!project) return reply.code(404).send(NO_PROJECT);
    try {
      const list = await flows.list(project.id, project.commit);
      // Someone with grants on some flows only sees those.
      const access = await accessOf(db, request);
      const maySee = (file: string) => !!access?.onFlow(project.workspace, project.id, file);
      // Each with its newest run: read once for the project.
      const last = await lastRuns(db, project.id, 'flow', maySee);
      return {
        ...list,
        flows: list.flows
          .filter((f) => maySee(f.file))
          .map((f) => {
            const lastRun = last.get(f.file);
            return lastRun ? { ...f, lastRun } : f;
          }),
      };
    } catch (e) {
      // A repository that cannot be read just now has no list; the project's page says why.
      if (e instanceof GitError) return { commit: project.commit, flows: [] };
      throw e;
    }
  });

  /** One flow as the designer shows it: at the project's commit, or at `commit` (a run's). */
  app.get<WithId & { Querystring: { path: string; commit?: string } }>(
    '/api/v1/projects/:id/flows/view',
    {
      schema: {
        ...ID,
        querystring: {
          type: 'object',
          required: ['path'],
          properties: {
            path: text(1000, 1),
            commit: { type: 'string', pattern: '^[0-9a-f]{40}$' },
          },
        },
      },
    },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const project = await getProject(db, request.params.id);
      if (!project) return reply.code(404).send(NO_PROJECT);
      const commit = request.query.commit ?? project.commit;
      if (!commit)
        return reply
          .code(404)
          .send({ error: 'not_found', message: 'The project has no commit yet' });
      if (request.query.commit && !(await deps.git.hasCommit(project.id, commit)))
        return reply
          .code(404)
          .send({ error: 'not_found', message: 'The project has no such commit' });
      try {
        const seen = await flows.view(project.id, commit, request.query.path);
        // AFS-246: the findings that need the repository (its inventory, roles and files), with
        // the inventory the flow's operations name (as the canvas reads it).
        const view = deps.vars
          ? {
              ...seen,
              snapshot: await withRepo(
                seen.snapshot,
                deps.vars,
                project.id,
                commit,
                await flowInventoryOf(db, project.id, request.query.path),
              ),
            }
          : seen;
        // AFS-79: library copies against the library, as the person asking may read it.
        const doc = view.snapshot.doc;
        if (deps.library && doc && usesLibrary(doc)) {
          const access = await accessOf(db, request);
          const listed = await deps.library.list((w) => atLeast(access?.onWorkspace(w), 'ro'));
          return {
            ...view,
            snapshot: {
              ...view.snapshot,
              findings: [
                ...view.snapshot.findings,
                ...libraryFindings(doc, listed as LibrarySubflow[]),
              ],
            },
          };
        }
        return view;
      } catch (e) {
        if (e instanceof FlowError)
          return reply
            .code(e.code === 'not_found' ? 404 : 422)
            .send({ error: e.code, message: e.message });
        if (e instanceof GitError)
          return reply.code(404).send({ error: 'not_found', message: 'No such flow' });
        throw e;
      }
    },
  );

  // --- who changed which flow (AFS-75)

  /** The streams open now: a server that closes ends them, or it would wait for them. */
  const streams = new Set<ServerResponse>();
  app.addHook('preClose', async () => {
    for (const stream of streams) stream.end();
    streams.clear();
  });

  /**
   * The project's branch as it moves, as server-sent events: `commit` (where it is, at once) and
   * `moved` (from, to) each time it goes to another commit. What changed: `/changes`.
   */
  app.get<WithId>('/api/v1/projects/:id/events', { schema: ID }, async (request, reply) => {
    if (!signedIn(request, reply)) return reply;
    const project = await getProject(db, request.params.id);
    if (!project) return reply.code(404).send(NO_PROJECT);
    if (!deps.watch)
      return reply.code(404).send({ error: 'not_found', message: 'This server does not watch' });
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    let open = true;
    const send = (event: string, data: unknown) => {
      if (open) raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    send('commit', { commit: project.commit ?? null });
    const unwatch = await deps.watch.watch(project.id, (move) => send('moved', move));
    const alive = setInterval(() => {
      if (open) sayAlive(raw);
    }, KEEP_ALIVE_MS);
    streams.add(raw);
    raw.on('close', () => {
      open = false;
      unwatch();
      clearInterval(alive);
      streams.delete(raw);
    });
    return reply;
  });

  /**
   * The flows that differ between a commit and the project's commit (or `to`), among those the
   * person may see: added, changed or removed, and who changed them, newest first.
   */
  app.get<WithId & { Querystring: { from: string; to?: string } }>(
    '/api/v1/projects/:id/changes',
    {
      schema: {
        ...ID,
        querystring: {
          type: 'object',
          required: ['from'],
          additionalProperties: false,
          properties: { from: COMMIT_PATTERN, to: COMMIT_PATTERN },
        },
      },
    },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const project = await getProject(db, request.params.id);
      if (!project) return reply.code(404).send(NO_PROJECT);
      const to = request.query.to ?? project.commit;
      const { from } = request.query;
      if (!to)
        return reply
          .code(404)
          .send({ error: 'not_found', message: 'The project has no commit yet' });
      // A commit the server does not have (one not pushed yet) cannot be compared here.
      for (const commit of [from, to])
        if (!(await deps.git.hasCommit(project.id, commit)))
          return reply.code(409).send({
            error: 'unknown_commit',
            message: `The project has no commit ${commit.slice(0, 12)}`,
          });
      const access = await accessOf(db, request);
      const changed = (await deps.git.changedFiles(project.id, from, to)).filter(
        (f) => FLOW_FILE.test(f.file) && access?.onFlow(project.workspace, project.id, f.file),
      );
      // AFS-506: a flow renamed is removed here and added there: the removal names the new file.
      const moved = changed.some((f) => f.change === 'removed')
        ? await deps.git.commitFiles(project.id, from, to).catch(() => [])
        : [];
      const flowsChanged = [];
      for (const f of changed.slice(0, 200)) {
        const movedTo =
          f.change === 'removed' ? moved.find((m) => m.from === f.file)?.file : undefined;
        // Who changed it in between, newest first.
        const commits = await deps.git
          .fileHistory(project.id, to, f.file, { since: from, limit: 50 })
          .catch(() => []);
        flowsChanged.push({
          ...f,
          ...(movedTo && changed.some((c) => c.file === movedTo) ? { movedTo } : {}),
          authors: [...new Set(commits.map((c) => c.author))],
          ...(commits[0] ? { at: commits[0].at, commit: commits[0].commit } : {}),
        });
      }
      return { from, to, flows: flowsChanged };
    },
  );

  /** The commits that changed a flow, newest first, up to the project's commit (or `commit`). */
  app.get<WithId & { Querystring: { path: string; commit?: string; limit?: number } }>(
    '/api/v1/projects/:id/flows/history',
    {
      schema: {
        ...ID,
        querystring: {
          type: 'object',
          required: ['path'],
          additionalProperties: false,
          properties: {
            path: text(1000, 1),
            commit: COMMIT_PATTERN,
            limit: { type: 'integer', minimum: 1, maximum: 100 },
          },
        },
      },
    },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const project = await getProject(db, request.params.id);
      if (!project) return reply.code(404).send(NO_PROJECT);
      const commit = request.query.commit ?? project.commit;
      if (!commit) return [];
      if (!FLOW_FILE.test(request.query.path))
        return reply.code(404).send({ error: 'not_found', message: 'Not a flow file' });
      try {
        return await deps.git.fileHistory(project.id, commit, request.query.path, {
          limit: request.query.limit ?? 30,
        });
      } catch (e) {
        if (e instanceof GitError)
          return reply.code(404).send({ error: 'not_found', message: 'No such commit or flow' });
        throw e;
      }
    },
  );

  /** What the person asking may do in this project: for the pages, to show what applies. */
  app.get<WithId>('/api/v1/projects/:id/access', { schema: ID }, async (request, reply) => {
    if (!signedIn(request, reply)) return reply;
    const project = await getProject(db, request.params.id);
    if (!project) return reply.code(404).send(NO_PROJECT);
    const access = await accessOf(db, request);
    if (!access) return reply;
    const only = flowOnly(access, project.workspace);
    let files: string[] = [];
    try {
      files = (await flows.list(project.id, project.commit)).flows.map((f) => f.file);
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
    }
    // AFS-506: and the flows gone from the branch that have a draft, which can still be saved.
    const drafts = await db
      .selectFrom('flow_draft')
      .select('file')
      .where('project_id', '=', project.id)
      .where('role_json', 'is', null)
      .execute();
    files = [...new Set([...files, ...drafts.map((d) => d.file)])];
    return {
      admin: access.admin,
      workspace: access.onWorkspace(project.workspace) ?? null,
      approve: access.approves(project.workspace),
      // AFS-397: may change and delete the project, and the workspace's credentials.
      ...(access.manages(project.workspace) ? { manage: true } : {}),
      // AFS-206: someone with grants on some flows only learns of those flows, not the others'
      // files; `flowOnly` tells the pages to show them only those flows and their runs.
      flows: Object.fromEntries(
        files
          .map(
            (file) => [file, access.onFlow(project.workspace, project.id, file) ?? null] as const,
          )
          .filter(([, level]) => !only || level),
      ),
      flowOnly: only,
      // AFS-179: operators may start debug runs here (else rw on the flow).
      operatorsDebug: !!(await getWorkspace(db, project.workspace))?.operatorsDebug,
    };
  });

  // --- the push hook

  app.post<WithId>(
    '/api/v1/projects/:id/hook',
    { schema: ID },
    answering(async (request, reply) => {
      const me = await manager(db, request, reply, { project: request.params.id });
      if (!me) return reply;
      const token = await newHookToken(db, request.params.id, deps.masterKey);
      request.log.info({ by: me.login, project: request.params.id }, 'Push hook set up');
      return reply.code(201).send({
        // Shown this once. The git host sends it back in one of these headers, or (GitHub,
        // AFS-61) signs the hook's body with it as the hook's secret.
        token,
        url: `/api/v1/hooks/projects/${request.params.id}/push`,
        headers: ['X-Gitlab-Token', 'X-AFS-Token', 'Authorization: Bearer'],
        ...(deps.masterKey ? { signature: 'X-Hub-Signature-256' } : {}),
      });
    }),
  );

  app.delete<WithId>('/api/v1/projects/:id/hook', { schema: ID }, async (request, reply) => {
    if (!(await manager(db, request, reply, { project: request.params.id }))) return reply;
    await removeHookToken(db, request.params.id);
    return reply.code(204).send();
  });

  /**
   * The git host says the repository changed. It proves who it is with the hook's token in a
   * header, or (GitHub, AFS-61) with a signature of the body made with the token as its secret;
   * what it sends is not read otherwise: the server looks at the source itself. The body is kept
   * as bytes for the signature, whatever its type.
   */
  app.register(async (hooks) => {
    hooks.removeAllContentTypeParsers();
    hooks.addContentTypeParser(
      '*',
      { parseAs: 'buffer', bodyLimit: HOOK_BODY_MAX },
      (_request, body, done) => done(null, body),
    );
    hooks.post<WithId>(
      '/api/v1/hooks/projects/:id/push',
      { schema: ID, bodyLimit: HOOK_BODY_MAX },
      pushHook,
    );
  });
  async function pushHook(request: FastifyRequest<WithId>, reply: FastifyReply) {
    const key = `ip:${request.ip}`;
    const header = (name: string) => {
      const value = request.headers[name];
      return typeof value === 'string' ? value : undefined;
    };
    const token =
      header('x-gitlab-token') ??
      header('x-afs-token') ??
      /^Bearer\s+(\S+)$/i.exec(header('authorization') ?? '')?.[1];
    const signature = header('x-hub-signature-256');
    const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    const proven = token
      ? await hookTokenMatches(db, request.params.id, token)
      : signature && deps.masterKey
        ? await hookSignatureMatches(db, deps.masterKey, request.params.id, body, signature)
        : false;
    if (!proven) {
      // AFS-473: only a wrong one: git hosts send every project's hooks from one address, and a
      // hook with an old token must not stop the others'.
      const wait = hookFailures.retryAfter(key);
      if (wait > 0)
        return reply
          .code(429)
          .header('retry-after', String(wait))
          .send({ error: 'too_many_attempts', message: 'Too many wrong tokens', retryAfter: wait });
      hookFailures.fail(key);
      // One answer for a wrong token or signature, a project without a hook and no such project.
      return reply.code(401).send({ error: 'unauthorized', message: 'The hook token is wrong' });
    }
    // GitHub's first call when a hook is made: the signature is checked, nothing to look at.
    if (header('x-github-event') === 'ping') return reply.code(200).send({ status: 'pong' });
    // The host does not wait for the fetch: it is told the server heard it.
    void deps.sync
      .sync(request.params.id)
      .catch((e) =>
        request.log.error({ err: e }, 'A push hook could not bring a project up to date'),
      );
    return reply.code(202).send({ status: 'accepted' });
  }
}
