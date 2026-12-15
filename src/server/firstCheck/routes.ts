// AFS-217 (ADR-0040 §7): from a playbook to the first check run in one press.
//
//   GET  /api/v1/projects/:id/first-check?branch=   what the sheet offers: the branch's playbooks,
//        inventories (ansible.cfg's and those that look like one), the workspace's machine
//        credentials and environments, the image a run gets without one, the flow files there are
//   POST /api/v1/projects/:id/first-check   {playbook, name?, inventory?, credentials?,
//        environment?, branch?}: imports the playbook, commits flows/<key>/<key>.flow.yaml (one
//        commit, the person its author), makes the launch configuration "<name> (check)" in Check
//        mode and queues a check run: {flow, commit, config, run}. What fails after the commit is
//        said in `left`, with what was made.
//        AFS-383: {flow, ...} in place of `playbook`: a flow of the branch that is there already.
//        Nothing is committed: the configuration is made and the check run queued.
//
// rw on the workspace (api/catalog.ts). No credential is allowed: the answer says hosts that need
// one will be unreachable. The configuration and the run get their usual audit entries, marked as
// from the first check; the request is `project.first-check`.
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Kysely } from 'kysely';
import { recordAudit } from '../audit/store';
import { signedIn } from '../auth/guards';
import type { Schema } from '../db/schema';
import { playbooksIn, StartFromError } from '../drafts/startFrom';
import { summarizeFlow } from '../flows';
import { usedInventories } from '../inventory/found';
import { type LaunchConfig, LaunchConfigs, LaunchError } from '../launch/configs';
import { prepareLaunch, withoutSecrets } from '../launch/prepare';
import { FilesRefused } from '../projects/files';
import { type Git, GitError } from '../projects/git';
import { getProject, type Project, ProjectError } from '../projects/store';
import type { ProjectSync } from '../projects/sync';
import type { RunQueue } from '../runs/queue';
import { freeConfigName } from './names';
import {
  commitNew,
  credentialsOf,
  environmentsOf,
  flowOfPlaybook,
  freeFlow,
  MACHINE_KINDS,
  nameOfPlaybook,
  repoInventories,
} from './repo';

export interface FirstCheckDeps {
  db: Kysely<Schema>;
  git: Git;
  sync: ProjectSync;
  queue?: RunQueue;
  /** The image a run gets without an environment or image of its own (the server's default). */
  defaultImage?: () => Promise<string>;
}

export interface FirstCheckBody {
  /** A playbook of the branch to make a flow of; or `flow`. */
  playbook?: string;
  /** AFS-383: a flow file of the branch to check as it is; or `playbook`. */
  flow?: string;
  name?: string;
  inventory?: string;
  credentials?: string[];
  environment?: string;
  branch?: string;
}

/** What the sheet offers for a project's branch. */
export interface FirstCheckOffer {
  branch: string;
  commit: string;
  playbooks: string[];
  inventories: string[];
  /** The inventory ansible.cfg names: what a configuration without one runs with. */
  cfgInventory?: string;
  credentials: { id: string; name: string; kind: string }[];
  environments: { id: string; name: string }[];
  defaultImage: string;
  flows: string[];
  /** AFS-308: the names of the project's launch configurations, so the sheet says the free one. */
  configs?: string[];
}

/** What a first check made, and what it left with why. */
export interface FirstCheckDone {
  flow: { file: string; key: string; name: string; steps: number; notes: string[] };
  commit: string;
  branch: string;
  config?: { id: string; name: string };
  run?: { id: string; number: number };
  left?: string[];
  /** No credential: hosts that need a password or key will be unreachable. */
  noCredential?: true;
}

const ID = {
  params: {
    type: 'object',
    properties: { id: { type: 'string', minLength: 1, maxLength: 64 } },
    required: ['id'],
  },
};
const text = (max: number, min = 0) => ({ type: 'string', minLength: min, maxLength: max });

export function registerFirstCheck(app: FastifyInstance, deps: FirstCheckDeps): void {
  const { db, git } = deps;
  const configs = new LaunchConfigs(db, git);
  const fail = (reply: FastifyReply, e: unknown) => {
    if (e instanceof StartFromError || e instanceof FilesRefused || e instanceof ProjectError) {
      const status =
        e.code === 'not_found'
          ? 404
          : e.code === 'conflict'
            ? 409
            : e.code === 'unreachable'
              ? 502
              : 422;
      return reply.code(status).send({
        error: e.code,
        message: e.message,
        ...('files' in e && e.files ? { files: e.files } : {}),
      });
    }
    if (e instanceof GitError)
      return reply.code(422).send({ error: 'invalid', message: e.message });
    throw e;
  };
  const placeOf = async (id: string, branch?: string) => {
    const project = await getProject(db, id);
    if (!project) throw new StartFromError('not_found', 'No such project');
    const ref = branch?.trim() || project.gitRef;
    const commit = await git.resolve(project.id, ref).catch(() => undefined);
    if (!commit)
      throw new StartFromError(
        'not_found',
        `${ref} has no commit yet: push to it or start the project first`,
      );
    return { project, ref, commit };
  };
  const imageOf = async () => (deps.defaultImage ? await deps.defaultImage() : '');

  app.get<{ Params: { id: string }; Querystring: { branch?: string } }>(
    '/api/v1/projects/:id/first-check',
    {
      schema: {
        ...ID,
        querystring: {
          type: 'object',
          properties: { branch: text(255) },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      // rw on the workspace: checked before (api/catalog.ts).
      if (!signedIn(request, reply)) return reply;
      try {
        const { project, ref, commit } = await placeOf(request.params.id, request.query.branch);
        const [playbooks, inventories, credentials, environments, files, image] = await Promise.all(
          [
            playbooksIn(git, project.id, commit),
            usedInventories(db, project.id).then((used) =>
              repoInventories(
                git,
                project.id,
                commit,
                used.map((u) => u.path),
              ),
            ),
            credentialsOf(db, project.workspace, MACHINE_KINDS),
            environmentsOf(db, project.workspace),
            git.files(project.id, commit),
            imageOf(),
          ],
        );
        const offer: FirstCheckOffer = {
          branch: ref,
          commit,
          playbooks,
          inventories: inventories.paths,
          ...(inventories.cfg ? { cfgInventory: inventories.cfg } : {}),
          credentials,
          environments: environments.map((e) => ({ id: e.id, name: e.name })),
          defaultImage: image,
          flows: files.filter((f) => f.endsWith('.flow.yaml')),
          configs: (await configs.list(project.id)).map((c) => c.name),
        };
        return offer;
      } catch (e) {
        return fail(reply, e);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: FirstCheckBody }>(
    '/api/v1/projects/:id/first-check',
    {
      schema: {
        ...ID,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            playbook: text(1024, 1),
            flow: text(1024, 1),
            name: text(120),
            inventory: text(1024),
            credentials: { type: 'array', maxItems: 10, items: text(64, 1) },
            environment: text(64),
            branch: text(255),
          },
        },
      },
    },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const body = request.body;
      try {
        if (!body.playbook === !body.flow)
          throw new StartFromError('refused', 'Name a playbook or a flow, one of them');
        const { project, ref, commit } = await placeOf(request.params.id, body.branch);
        let done: FirstCheckDone;
        let file: string;
        let name: string;
        if (body.flow) {
          // AFS-383: a flow that is there: nothing to commit, only its first configuration.
          file = body.flow.replace(/^\.?\/+/, '');
          const text = file.endsWith('.flow.yaml')
            ? (await git.read(project.id, commit, file).catch(() => undefined))?.toString('utf8')
            : undefined;
          if (text === undefined)
            throw new StartFromError('not_found', `${file} is not a flow of ${ref}`);
          const flow = summarizeFlow(file, text);
          name =
            body.name?.trim() || flow.name || nameOfPlaybook(file.replace(/\.flow\.yaml$/, ''));
          request.auditDetail = { flow: file, commit };
          done = {
            flow: { file, key: flow.key ?? '', name, steps: flow.steps ?? 0, notes: [] },
            commit,
            branch: ref,
            ...(body.credentials?.length ? {} : { noCredential: true }),
          };
        } else {
          const playbook = (body.playbook as string).replace(/^\.?\/+/, '');
          if (!(await playbooksIn(git, project.id, commit)).includes(playbook))
            throw new StartFromError('not_found', `${playbook} is not a playbook of ${ref}`);
          name = body.name?.trim() || nameOfPlaybook(playbook);
          const files = new Set(await git.files(project.id, commit));
          const free = freeFlow(name, files);
          file = free.file;
          const made = await flowOfPlaybook(
            git,
            project.id,
            commit,
            playbook,
            name,
            free.key,
            file,
          );
          const saved = await commitNew(
            deps,
            project,
            ref,
            [{ path: file, text: made.text }],
            `Make a flow of ${playbook} for its first check run`,
            me,
          );
          request.auditDetail = { playbook, flow: file, commit: saved.commit };
          done = {
            flow: { file, key: free.key, name, steps: made.steps, notes: made.notes.slice(0, 20) },
            commit: saved.commit,
            branch: saved.branch,
            ...(body.credentials?.length ? {} : { noCredential: true }),
          };
        }
        const left: string[] = [];
        const config = await makeConfig(project, ref, file, name, body).catch((e: unknown) => {
          if (!(e instanceof LaunchError)) throw e;
          left.push(
            `The launch configuration was not made: ${e.message}. Add one on the flow's page.`,
          );
          return undefined;
        });
        if (config) {
          done.config = { id: config.id, name: config.name };
          request.auditDetail.config = config.id;
          await recordAudit(db, {
            actor: { id: me.id, login: me.login },
            source: me.token ? 'api' : 'ui',
            action: 'launch-config.create',
            object: { type: 'launch-config', id: config.id, name: config.name },
            result: 'ok',
            detail: { project: project.id, from: 'first check' },
          });
          const run = await startCheck(config, me).catch((e: unknown) => {
            left.push(`The check run did not start: ${(e as Error).message}`);
            return undefined;
          });
          if (run && 'problem' in run) left.push(`The check run did not start: ${run.problem}`);
          else if (run) {
            done.run = run;
            request.auditDetail.run = run.id;
            await recordAudit(db, {
              actor: { id: me.id, login: me.login },
              source: me.token ? 'api' : 'ui',
              action: 'run.launch',
              object: { type: 'run', id: run.id, name: `${name} #${run.number}` },
              result: 'ok',
              detail: { 'launch-config': config.id, mode: 'check', from: 'first check' },
            });
          }
        }
        if (left.length) done.left = left;
        request.log.info(
          {
            by: me.login,
            project: project.key,
            ...(body.playbook ? { playbook: body.playbook } : {}),
            flow: file,
            run: done.run?.id,
          },
          'First check',
        );
        return reply.code(201).send(done);
      } catch (e) {
        return fail(reply, e);
      }
    },
  );

  /** "<name> (check)", or "(check 2)" when that name is taken in the project. */
  const makeConfig = async (
    project: Project,
    ref: string,
    file: string,
    name: string,
    body: FirstCheckBody,
  ): Promise<LaunchConfig> => {
    const configName = freeConfigName(
      name,
      (await configs.list(project.id)).map((c) => c.name),
    );
    return configs.create(project.id, {
      name: configName,
      flowFile: file,
      mode: 'check',
      ...(ref !== project.gitRef ? { gitRef: ref } : {}),
      ...(body.inventory?.trim() ? { inventory: body.inventory.trim() } : {}),
      ...(body.environment ? { environment: body.environment } : {}),
      credentials: body.credentials ?? [],
    });
  };

  /** Queues the configuration's check run, as Launch does; or why it cannot start. */
  const startCheck = async (
    config: LaunchConfig,
    me: { id: string; login: string },
  ): Promise<{ id: string; number: number } | { problem: string }> => {
    if (!deps.queue) return { problem: 'this server does not run flows' };
    const prepared = await prepareLaunch(deps, config, { mode: 'check' });
    if (!prepared.ok)
      return {
        problem: `${prepared.problems[0]?.message ?? 'the launch is not ready'}. Open the launch configuration ${config.name} to finish it`,
      };
    const shown = withoutSecrets(prepared.launch, prepared.form.fields).inputs;
    const run = await deps.queue.enqueue(prepared.launch, shown, me, config.name);
    return { id: run.id, number: run.number };
  };
}
