// AFS-46 (ADR-0040 §3): Import from AWX or AAP, the routes.
//
//   GET  /api/v1/projects/:id/awx/templates?credential=&search=&page=   the templates the token
//        reaches, a page at a time (AWX searches), each with survey, schedules, earlier imports
//   POST /api/v1/projects/:id/awx/templates {file}   the same from an export file (base64)
//   POST /api/v1/projects/:id/awx/previews {source, templates, branch?}   reads them and keeps a
//        preview for a day: flows, configurations, schedules, mappings to choose, notes
//   POST /api/v1/awx-imports/:id/import {branch, inventories, credentials, skip?, message?}
//        the branch, one commit, the configurations and the schedules (off)
//   GET  /api/v1/projects/:id/awx/imports   earlier imports and previews
//   GET  /api/v1/awx-imports/:id            one import or preview
//
// rw on the workspace may read AWX and import; ro sees what was imported. The AWX credential must
// be the project's workspace's, of kind awx. Its token goes only in the Authorization header to
// AWX's own address: never to a page, a preview or a log.

import { listTemplates } from '@ansible-flow/core/awx/api';
import { schedulesFromExport } from '@ansible-flow/core/awx/schedules';
import type { AwxExport } from '@ansible-flow/core/awx/workflow';
import { exportTemplates } from '@ansible-flow/core/awx/workflow';
import { parseFlow } from '@ansible-flow/core/flow/document';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { recordAudit } from '../audit/store';
import { signedIn } from '../auth/guards';
import type { SessionUser } from '../auth/sessions';
import { awxApi, awxReader, StartFromError } from '../drafts/startFrom';
import { commitNew, credentialsOf, environmentsOf, repoInventories } from '../firstCheck/repo';
import { usedInventories } from '../inventory/found';
import { LaunchConfigs, LaunchError } from '../launch/configs';
import type { PrepareDeps } from '../launch/prepare';
import { BranchRefused, createBranch, deleteBranch } from '../projects/branches';
import { FilesRefused } from '../projects/files';
import { GitError, refProblem, unlessClosed } from '../projects/git';
import { getProject, type Project, ProjectError } from '../projects/store';
import { ScheduleError, type Schedules } from '../schedules/schedules';
import { reveal } from '../secrets/credentials';
import type { MasterKey } from '../secrets/masterKey';
import { draftReasons } from './draftWords';
import {
  type AwxImport,
  earlierImports,
  freeBranch,
  getImport,
  type KeptItem,
  listImports,
  MAX_TEMPLATES,
  markImported,
  nextConfigName,
  PREVIEW_KEEP_MS,
  previewItems,
  savePreview,
  type TemplateKind,
  type TemplateSource,
  templateKey,
} from './imports';

/** An export file, base64, at most this many bytes once read. */
export const MAX_EXPORT_BYTES = 10 * 1024 * 1024;
/** The preview answers within this time; the templates left are "not read: preview again". */
export const PREVIEW_BUDGET_MS = 2 * 60_000;

export interface AwxDeps extends PrepareDeps {
  key?: MasterKey;
  schedules?: Schedules;
  /** Tests: a shorter time budget for the preview. */
  previewBudgetMs?: number;
}

/** One template as the pick table shows it. */
export interface TemplateLine {
  kind: TemplateKind;
  id?: number;
  name: string;
  description?: string;
  playbook?: string;
  steps?: number;
  survey: boolean;
  schedules: number;
  /** An earlier import of it made this flow (its key). */
  before?: string;
}

interface ImportBody {
  branch: string;
  inventories?: Record<string, string>;
  credentials?: Record<string, string>;
  skip?: number[];
  message?: string;
}

const ID = {
  params: {
    type: 'object',
    properties: { id: { type: 'string', minLength: 1, maxLength: 64 } },
    required: ['id'],
  },
};
const text = (max: number, min = 0) => ({ type: 'string', minLength: min, maxLength: max });
const TEMPLATE_REF = {
  type: 'object',
  required: ['kind'],
  additionalProperties: false,
  properties: {
    kind: { enum: ['job', 'workflow'] },
    id: { type: 'integer', minimum: 1 },
    name: text(512, 1),
  },
};

/** AWX's host only: never its path, a user or a token. */
export const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
};

/** An export file as JSON, or why not. */
export function exportOf(base64: string): AwxExport {
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length > MAX_EXPORT_BYTES)
    throw new StartFromError('refused', 'An export file is at most 10 MB');
  let data: unknown;
  try {
    data = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new StartFromError(
      'refused',
      'The file is not an AWX export: awx export writes JSON (--job_templates --workflow_job_templates --schedules)',
    );
  }
  const names = exportTemplates(data);
  if (typeof names === 'string') throw new StartFromError('refused', names);
  return data as AwxExport;
}

export function registerAwxImport(app: FastifyInstance, deps: AwxDeps): void {
  const { db, git } = deps;
  const configs = new LaunchConfigs(db, git);
  const fail = (reply: FastifyReply, e: unknown) => {
    if (
      e instanceof StartFromError ||
      e instanceof ProjectError ||
      e instanceof FilesRefused ||
      e instanceof BranchRefused
    ) {
      const status =
        e.code === 'not_found'
          ? 404
          : e.code === 'unreachable'
            ? 502
            : e.code === 'exists' || e.code === 'conflict'
              ? 409
              : 422;
      return reply.code(status).send({ error: e.code, message: e.message });
    }
    if (e instanceof GitError && !e.code)
      return reply.code(422).send({ error: 'invalid', message: e.message });
    throw e;
  };

  const projectOf = async (id: string): Promise<Project> => {
    const project = await getProject(db, id);
    if (!project) throw new StartFromError('not_found', 'No such project');
    return project;
  };

  /** The AWX the credential names: its reader on the found API, its host and version. */
  const awxOf = async (project: Project, credential: string) => {
    if (!deps.key) throw new StartFromError('refused', 'The server keeps no credentials');
    const row = await db
      .selectFrom('credential')
      .select(['id', 'name', 'workspace_id', 'kind'])
      .where('id', '=', credential)
      .executeTakeFirst();
    if (!row || row.workspace_id !== project.workspace || row.kind !== 'awx')
      throw new StartFromError('not_found', "The project's workspace has no such AWX credential");
    const revealed = await reveal(db, deps.key, credential);
    const url = revealed?.fields.url;
    const token = revealed?.secret.token;
    if (!url || !token)
      throw new StartFromError('refused', 'The AWX credential has no address or token');
    if (!/^https?:\/\//.test(url))
      throw new StartFromError('refused', 'The AWX address is not http(s)');
    const found = await awxApi(awxReader(url, token));
    return { ...found, host: hostOf(url), label: row.name };
  };

  /** AFS-46: reads of AWX are audited as reads of an external system. */
  const readAudit = (
    request: FastifyRequest,
    me: SessionUser,
    project: Project,
    detail: Record<string, string | boolean | string[]>,
  ) =>
    recordAudit(db, {
      actor: { id: me.id, login: me.login },
      source: me.token ? 'api' : 'ui',
      action: 'project.awx-read',
      object: { type: 'project', id: project.id, name: project.key },
      result: 'ok',
      request: request.id,
      detail: { workspace: project.workspace, ...detail },
    });

  app.get<{
    Params: { id: string };
    Querystring: { credential: string; search?: string; page?: number };
  }>(
    '/api/v1/projects/:id/awx/templates',
    {
      schema: {
        ...ID,
        querystring: {
          type: 'object',
          required: ['credential'],
          additionalProperties: false,
          properties: {
            credential: text(64, 1),
            search: text(200),
            page: { type: 'integer', minimum: 1, maximum: 10_000 },
          },
        },
      },
    },
    async (request, reply) => {
      // rw on the workspace: checked before (api/catalog.ts).
      const me = signedIn(request, reply);
      if (!me) return reply;
      try {
        const project = await projectOf(request.params.id);
        const awx = await awxOf(project, request.query.credential);
        const page = await listTemplates(awx.reader, {
          ...(request.query.search ? { search: request.query.search } : {}),
          page: request.query.page ?? 1,
        }).catch((e: unknown) => {
          throw e instanceof StartFromError
            ? e
            : new StartFromError('unreachable', (e as Error).message);
        });
        const earlier = await earlierImports(db, project.id);
        const templates: TemplateLine[] = page.templates.map((t) => {
          const before = earlier.get(templateKey(t));
          return { ...t, ...(before ? { before } : {}) };
        });
        await readAudit(request, me, project, {
          source: awx.label,
          host: awx.host,
          count: String(templates.length),
        });
        return {
          awx: {
            host: awx.host,
            ...(awx.version ? { version: awx.version } : {}),
            base: awx.base,
          },
          templates,
          count: page.count,
          page: page.page,
          ...(page.next ? { next: page.next } : {}),
        };
      } catch (e) {
        return fail(reply, e);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { file: string } }>(
    '/api/v1/projects/:id/awx/templates',
    {
      bodyLimit: Math.ceil(MAX_EXPORT_BYTES * 1.4) + 4096,
      schema: {
        ...ID,
        body: {
          type: 'object',
          required: ['file'],
          additionalProperties: false,
          properties: { file: { type: 'string', minLength: 1 } },
        },
      },
    },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      try {
        const project = await projectOf(request.params.id);
        const data = exportOf(request.body.file);
        const earlier = await earlierImports(db, project.id);
        const names = exportTemplates(data) as { workflows: string[]; jobs: string[] };
        const line = (kind: TemplateKind, name: string): TemplateLine => {
          const src =
            kind === 'job'
              ? data.job_templates?.find((j) => j.name === name)
              : data.workflow_job_templates?.find((w) => w.name === name);
          const before = earlier.get(templateKey({ kind, name }));
          const playbook = (src as { playbook?: string } | undefined)?.playbook;
          const nodes = (src as { related?: { workflow_nodes?: unknown[] } } | undefined)?.related
            ?.workflow_nodes;
          return {
            kind,
            name,
            ...(playbook ? { playbook } : {}),
            ...(Array.isArray(nodes) ? { steps: nodes.length } : {}),
            survey: !!(src as { survey_enabled?: boolean } | undefined)?.survey_enabled,
            schedules: schedulesFromExport(data as never, name, kind).length,
            ...(before ? { before } : {}),
          };
        };
        const templates = [
          ...names.workflows.map((n) => line('workflow', n)),
          ...names.jobs.map((n) => line('job', n)),
        ].sort((a, b) => a.name.localeCompare(b.name));
        await readAudit(request, me, project, {
          source: 'export file',
          count: String(templates.length),
        });
        return { templates, count: templates.length, page: 1 };
      } catch (e) {
        return fail(reply, e);
      }
    },
  );

  app.post<{
    Params: { id: string };
    Body: {
      source: { credential: string } | { file: string };
      templates: { kind: TemplateKind; id?: number; name?: string }[];
      branch?: string;
    };
  }>(
    '/api/v1/projects/:id/awx/previews',
    {
      bodyLimit: Math.ceil(MAX_EXPORT_BYTES * 1.4) + 64 * 1024,
      schema: {
        ...ID,
        body: {
          type: 'object',
          required: ['source', 'templates'],
          additionalProperties: false,
          properties: {
            source: {
              type: 'object',
              minProperties: 1,
              maxProperties: 1,
              additionalProperties: false,
              properties: { credential: text(64, 1), file: { type: 'string', minLength: 1 } },
            },
            templates: { type: 'array', minItems: 1, maxItems: MAX_TEMPLATES, items: TEMPLATE_REF },
            branch: text(255),
          },
        },
      },
    },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const until = Date.now() + (deps.previewBudgetMs ?? PREVIEW_BUDGET_MS);
      try {
        const project = await projectOf(request.params.id);
        const body = request.body;
        // AFS-308: a second import on the same day is offered a name that is free, not one
        // Import would then refuse.
        const branch =
          body.branch?.trim() ||
          freeBranch(
            `awx-import-${new Date().toISOString().slice(0, 10)}`,
            await git.branches(project.id).catch(unlessClosed([])),
          );
        const problem = refProblem(branch);
        if (problem) throw new StartFromError('refused', problem);
        let from: TemplateSource;
        let source: AwxImport['source'];
        let host: string | undefined;
        if ('credential' in body.source) {
          const awx = await awxOf(project, body.source.credential);
          from = { api: awx.reader };
          source = { kind: 'credential', label: awx.label };
          host = awx.host;
          if (body.templates.some((t) => t.id === undefined))
            throw new StartFromError('refused', 'A template read from AWX is named by its id');
        } else {
          from = { file: exportOf(body.source.file) };
          source = { kind: 'file', label: 'export file' };
          if (body.templates.some((t) => !t.name))
            throw new StartFromError(
              'refused',
              'A template of an export file is named by its name',
            );
        }
        const commit = await git.resolve(project.id, project.gitRef).catch(unlessClosed(undefined));
        if (!commit)
          throw new StartFromError(
            'not_found',
            `${project.gitRef} has no commit yet: push to it first`,
          );
        const read = await previewItems({
          git,
          projectId: project.id,
          commit,
          from,
          templates: body.templates,
          credentials: await credentialsOf(db, project.workspace),
          environments: await environmentsOf(db, project.workspace),
          earlier: await earlierImports(db, project.id),
          until,
          used: (await usedInventories(db, project.id)).map((u) => u.path),
          configNames: (await configs.list(project.id)).map((c) => c.name),
        });
        if (!read.items.length)
          throw new StartFromError(
            'unreachable',
            `No template could be read: ${read.failed.concat(read.notRead).join('; ')}`.slice(
              0,
              600,
            ),
          );
        const preview = await savePreview(db, {
          project: project.id,
          workspace: project.workspace,
          by: { id: me.id, login: me.login },
          source,
          ...(host ? { host } : {}),
          branch,
          items: read.items,
          ...(read.notRead.length ? { notRead: read.notRead } : {}),
        });
        await readAudit(request, me, project, {
          source: source.label,
          ...(host ? { host } : {}),
          count: String(read.items.length),
          preview: preview.id,
        });
        return reply.code(201).send({
          ...preview,
          base: { branch: project.gitRef, commit },
          ...(read.failed.length ? { failed: read.failed } : {}),
          credentialsOfWorkspace: (await credentialsOf(db, project.workspace)).filter((c) =>
            ['ssh_key', 'login', 'vault', 'registry'].includes(c.kind),
          ),
        });
      } catch (e) {
        return fail(reply, e);
      }
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/v1/projects/:id/awx/imports',
    { schema: ID },
    async (request, reply) => {
      // ro: checked before (api/catalog.ts).
      if (!signedIn(request, reply)) return reply;
      try {
        await projectOf(request.params.id);
        return { imports: await listImports(db, request.params.id) };
      } catch (e) {
        return fail(reply, e);
      }
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/v1/awx-imports/:id',
    { schema: ID },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const one = await getImport(db, request.params.id);
      if (!one) return reply.code(404).send({ error: 'not_found', message: 'No such AWX import' });
      const { kept: _k, ...shown } = one;
      return shown;
    },
  );

  app.post<{ Params: { id: string }; Body: ImportBody }>(
    '/api/v1/awx-imports/:id/import',
    {
      schema: {
        ...ID,
        body: {
          type: 'object',
          required: ['branch'],
          additionalProperties: false,
          properties: {
            branch: text(255, 1),
            inventories: { type: 'object', additionalProperties: text(1024) },
            credentials: { type: 'object', additionalProperties: text(64) },
            skip: {
              type: 'array',
              maxItems: MAX_TEMPLATES,
              items: { type: 'integer', minimum: 0 },
            },
            message: text(500),
          },
        },
      },
    },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      try {
        const preview = await getImport(db, request.params.id);
        if (!preview) throw new StartFromError('not_found', 'No such AWX import');
        if (preview.state !== 'preview')
          return reply.code(409).send({
            error: 'imported',
            message: `This preview was imported already, into ${preview.branch}`,
          });
        if (Date.parse(preview.at) < Date.now() - PREVIEW_KEEP_MS)
          throw new StartFromError('refused', 'The preview is more than a day old: preview again');
        const project = await projectOf(preview.project);
        const body = request.body;
        const skip = new Set(body.skip ?? []);
        const items = preview.kept.filter((_, i) => !skip.has(i));
        if (!items.length)
          throw new StartFromError('refused', 'Every template is left out: nothing to import');
        const branch = body.branch.trim();
        // A new branch, always (the product owner's decision): never the project's.
        if (branch === project.gitRef)
          throw new StartFromError(
            'refused',
            `${branch} is the project's branch: an import goes to a new branch`,
          );
        // AFS-313: a configuration without an inventory runs with what ansible.cfg names; with no
        // ansible.cfg inventory it would run with none, so an inventory is picked before anything
        // is made. A repository with no inventory at all is imported, and Left to do says so.
        const base = await git.resolve(project.id, project.gitRef).catch(unlessClosed(undefined));
        const repoInv = base
          ? await repoInventories(
              git,
              project.id,
              base,
              (await usedInventories(db, project.id)).map((u) => u.path),
            )
          : { paths: [] as string[] };
        const noInventory = new Set<KeptItem>();
        if (!repoInv.cfg)
          for (const item of items) {
            // AFS-318: a template with no AWX inventory is not let through: awx '' is its pick.
            const awx = item.inventory?.awx ?? '';
            const chosen = body.inventories?.[awx] ?? item.inventory?.suggested ?? '';
            if (chosen) continue;
            if (repoInv.paths.length)
              throw new StartFromError(
                'refused',
                `Pick an inventory for ${item.name} (${awx ? `AWX "${awx}"` : 'it has none in AWX'}): the repository has no ansible.cfg that names one, so its operation would run with none`,
              );
            noInventory.add(item);
          }
        // The workspace's credentials a mapping may name.
        const own = new Map((await credentialsOf(db, project.workspace)).map((c) => [c.id, c]));
        for (const id of Object.values(body.credentials ?? {}))
          if (id && !own.has(id))
            throw new StartFromError('refused', "A credential mapped is not the workspace's");
        const made = await createBranch(deps, project, { name: branch, from: project.gitRef }, me);
        let commit: string;
        try {
          const subject =
            body.message?.trim() ||
            `Import from AWX: ${items.length} template${items.length === 1 ? '' : 's'}${preview.host ? ` (${preview.host})` : ''}`;
          const lines = items.map(
            (i) =>
              `- ${i.name} (AWX ${i.kind} template${i.id !== undefined ? ` ${i.id}` : ''}): ${i.flow.file}`,
          );
          commit = (
            await commitNew(
              deps,
              project,
              branch,
              items.map((i) => ({ path: i.flow.file, text: i.text ?? '' })),
              `${subject}\n\n${lines.join('\n')}`,
              me,
            )
          ).commit;
        } catch (e) {
          // Nothing made but the branch: it goes again, so the import can be tried again.
          await deleteBranch(deps, project, branch, { force: true }, me).catch(() => undefined);
          throw e;
        }
        const left: string[] = [];
        const done: KeptItem[] = [];
        const configsMade: { id: string; name: string; flow: string }[] = [];
        const schedulesMade: { id: string; name: string; operation: string }[] = [];
        const names = new Set((await configs.list(project.id)).map((c) => c.name));
        for (const item of items) {
          const out: KeptItem = { ...item };
          done.push(out);
          if (item.flow.drafts)
            left.push(
              `${item.name}: ${item.flow.drafts} step${item.flow.drafts === 1 ? ' is a draft' : 's are drafts'}: ${draftReasons(item.flow)}`,
            );
          const inputs = inputsOf(item);
          const unused = Object.keys(item.values ?? {}).filter((k) => !(k in inputs));
          if (unused.length)
            left.push(
              `${item.name}: extra variables that are not inputs of the flow were left out: ${unused.join(', ')}`,
            );
          // The preview named a free name; one taken since gets the next free name after AWX's.
          const name = names.has(item.operation.name)
            ? nextConfigName(item.name, names)
            : item.operation.name;
          if (noInventory.has(item))
            left.push(
              `${item.name}: its operation has no inventory, as the repository has none: add one to the repository and set it on the operation`,
            );
          const inventory =
            body.inventories?.[item.inventory?.awx ?? ''] ?? item.inventory?.suggested ?? '';
          const creds = item.credentials
            .map((c) => body.credentials?.[c.name] ?? '')
            .filter((id) => id && own.has(id));
          for (const c of item.credentials)
            if (!body.credentials?.[c.name])
              left.push(
                `${item.name}: add a credential for AWX's "${c.name}"${c.type ? ` (${c.type})` : ''}`,
              );
          try {
            const settings = {
              flowFile: item.flow.file,
              gitRef: branch,
              mode: 'check' as const,
              ...(inventory ? { inventory } : {}),
              ...(item.image?.environment
                ? { environment: item.image.environment.id }
                : item.image
                  ? { eeImage: item.image.awx }
                  : {}),
              inputs,
              credentials: [...new Set(creds)],
            };
            const operation = async (named: string, limit?: string) => {
              const config = await configs.create(project.id, {
                ...settings,
                name: named,
                ...(limit ? { limit } : {}),
              });
              names.add(config.name);
              configsMade.push({ id: config.id, name: config.name, flow: item.flow.file });
              await recordAudit(db, {
                actor: { id: me.id, login: me.login },
                source: me.token ? 'api' : 'ui',
                action: 'operation.create',
                object: { type: 'operation', id: config.id, name: config.name },
                result: 'ok',
                request: request.id,
                detail: { project: project.id, from: 'AWX import', import: preview.id },
              });
              return config;
            };
            const base = await operation(name, item.limit);
            out.operationId = base.id;
            out.scheduleIds = [];
            for (const [i, s] of item.schedules.entries()) {
              const lost = [
                ...(s.secretVars?.length
                  ? [`${s.secretVars.join(', ')} (secret-looking: store them on the operation)`]
                  : []),
                ...(s.notInputs?.length
                  ? [`${s.notInputs.join(', ')} (not inputs of the flow)`]
                  : []),
              ];
              if (s.unsupported) {
                const own = [
                  ...(s.limit ? [`limit ${s.limit}`] : []),
                  ...(s.check ? ['job type check'] : []),
                  ...(s.leftSettings ?? []),
                  ...(s.vars?.length ? [`variables ${s.vars.join(', ')}`] : []),
                  ...lost,
                ];
                left.push(
                  `${item.name}: the schedule "${s.name}" is not imported (${s.unsupported}): add it by hand${own.length ? `, with its ${own.join('; ')}` : ''}`,
                );
                continue;
              }
              if (!deps.schedules) {
                left.push(
                  `${item.name}: the schedule "${s.name}" is not made: this server has no schedules`,
                );
                continue;
              }
              if (lost.length)
                left.push(
                  `${item.name}: the schedule "${s.name}" had variables in AWX that are left out: ${lost.join('; ')}`,
                );
              if (s.leftSettings?.length)
                left.push(
                  `${item.name}: the schedule "${s.name}" had settings in AWX that are left out: ${s.leftSettings.join(', ')}`,
                );
              try {
                // AFS-569: a schedule has no limit here, and on the template's operation it would run
                // on more hosts than AWX did. So it gets an operation that has its limit. The same
                // for one AWX runs as a check (AFS-569): the template's operation may be set to Real.
                const config =
                  (s.limit && s.limit !== item.limit) || s.check
                    ? await operation(
                        nextConfigName(`${item.name.slice(0, 50)} (${s.name.slice(0, 40)})`, names),
                        s.limit ?? item.limit,
                      )
                    : base;
                if (s.check)
                  left.push(
                    `${item.name}: AWX runs the schedule "${s.name}" as a check: leave its operation "${config.name}" in mode Check`,
                  );
                const at = s.onceAt && s.timezone ? zonedToUtc(s.onceAt, s.timezone) : undefined;
                const made = await deps.schedules.create(
                  config,
                  {
                    name: s.name.slice(0, 100),
                    kind: s.cron ? 'cron' : 'once',
                    ...(s.cron ? { cron: s.cron } : {}),
                    ...(at ? { onceAt: at } : {}),
                    ...(s.timezone ? { timezone: s.timezone } : {}),
                    inputs: item.scheduleValues?.[i] ?? {},
                    // Turned off: a schedule that ran real changes from an unreviewed branch
                    // would be the worst surprise an import can make.
                    enabled: false,
                  },
                  { id: me.id, login: me.login },
                );
                out.scheduleIds.push(made.id);
                schedulesMade.push({ id: made.id, name: made.name, operation: config.id });
                await recordAudit(db, {
                  actor: { id: me.id, login: me.login },
                  source: me.token ? 'api' : 'ui',
                  action: 'schedule.create',
                  object: { type: 'schedule', id: made.id, name: made.name },
                  result: 'ok',
                  request: request.id,
                  detail: { operation: config.id, from: 'AWX import', enabled: false },
                });
              } catch (e) {
                if (!(e instanceof ScheduleError || e instanceof LaunchError)) throw e;
                left.push(`${item.name}: the schedule "${s.name}" is not made: ${e.message}`);
              }
            }
          } catch (e) {
            if (!(e instanceof LaunchError)) throw e;
            left.push(`${item.name}: its operation is not made: ${e.message}`);
          }
        }
        if (schedulesMade.length)
          left.push(
            `Schedules are off. Turn them on after ${branch} is merged and their operations point at ${project.gitRef}.`,
          );
        const marked = await markImported(db, preview.id, { branch, commit, items: done });
        if (!marked)
          return reply
            .code(409)
            .send({ error: 'imported', message: 'This preview was imported already' });
        await recordAudit(db, {
          actor: { id: me.id, login: me.login },
          source: me.token ? 'api' : 'ui',
          action: 'project.awx-import',
          object: { type: 'project', id: project.id, name: project.key },
          result: 'ok',
          request: request.id,
          detail: {
            workspace: project.workspace,
            source: preview.source.label,
            ...(preview.host ? { host: preview.host } : {}),
            templates: items.map((i) => `${i.kind} ${i.id ?? ''} ${i.name}`.replace(/\s+/g, ' ')),
            branch,
            commit,
            configurations: String(configsMade.length),
            schedules: String(schedulesMade.length),
            import: preview.id,
          },
        });
        request.log.info(
          { by: me.login, project: project.key, branch, templates: items.length },
          'AWX import',
        );
        return reply.code(201).send({
          id: preview.id,
          branch: made.name,
          commit,
          flows: items.map((i) => ({ name: i.name, file: i.flow.file, key: i.flow.key })),
          operations: configsMade,
          schedules: schedulesMade,
          // AFS-303: one line once, however many templates or steps say it.
          left: [...new Set(left)],
        });
      } catch (e) {
        if (e instanceof StartFromError || e instanceof BranchRefused || e instanceof FilesRefused)
          await recordAudit(db, {
            actor: { id: me.id, login: me.login },
            source: me.token ? 'api' : 'ui',
            action: 'project.awx-import',
            object: { type: 'awx-import', id: request.params.id },
            result: 'refused',
            request: request.id,
            detail: { reason: e.message.slice(0, 300) },
          }).catch(() => undefined);
        return fail(reply, e);
      }
    },
  );
}

/** The start values of an item that are inputs of its flow (others are said, not copied). */
function inputsOf(item: KeptItem): Record<string, unknown> {
  const declared = parseFlow(item.text ?? '').doc?.flow.inputs ?? {};
  return Object.fromEntries(Object.entries(item.values ?? {}).filter(([k]) => k in declared));
}

/** A local time ("2026-12-05T23:00:00") in a time zone, as an ISO time. */
export function zonedToUtc(local: string, timeZone: string): string {
  const asUtc = Date.parse(`${local}Z`);
  if (Number.isNaN(asUtc)) return local;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(asUtc));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const shown = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return new Date(asUtc - (shown - asUtc)).toISOString();
}
