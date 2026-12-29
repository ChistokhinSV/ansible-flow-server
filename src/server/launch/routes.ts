// Operations over HTTP (AFS-27): ro on a flow sees its configurations and asks what a
// launch would run; operator launches as the configuration says; rw makes and changes them and
// launches another branch or commit. Most of it is checked before (api/catalog.ts); what depends
// on the body (the flow of a new configuration, another branch at launch) is checked here.
//   /api/v1/projects/:id/operations
//   /api/v1/operations/:id
//   /api/v1/operations/:id/form     the flow's inputs as a form, with the start values
//   /api/v1/operations/:id/check    what a launch would run, or what stands in its way
//   /api/v1/operations/:id/facts    AFS-67: the hosts it would touch, from the inventory
//   /api/v1/operations/:id/launch   the same, and the run goes in the queue
//   /api/v1/projects/:id/dev-bundles    AFS-26: unpushed work as a git bundle, for a dev run

import { modelOf } from '@ansible-flow/core/flow/model';
import { flowInputUses } from '@ansible-flow/core/flow/origin';
import type { FlowNode } from '@ansible-flow/core/flow/types';
import { indexInputs } from '@ansible-flow/core/inventory/varIndex';
import { checkInputs } from '@ansible-flow/core/run/launch';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { accessOf, atLeast } from '../access/grants';
import { heldToForm, inventoryOf } from '../actions/form';
import { forLauncher, pinOf, ranPublished } from '../actions/pinned';
import { scopeRefusal } from '../actions/scope';
import { actionFields, getAction } from '../actions/store';
import { versionOf } from '../api/versions';
import { approvalPlace, nobodyDecides } from '../approvals/gates';
import { throughOf } from '../approvals/shapers';
import { accessPageOf } from '../approvals/types';
import { signedIn } from '../auth/guards';
import { WAS, type Was } from '../changedSince';
import { environmentImage } from '../environments/image';
import type { InventoryReads } from '../inventories/reader';
import {
  INVENTORY_FILE,
  inventoryConnections,
  inventoryForLaunch,
  inventoryFs,
  inventoryTextAt,
  PROBE_INVENTORY,
} from '../inventories/store';
import { namesIndex } from '../inventory/ansibleNames';
import { Overlay, refusedInventory } from '../inventory/inventory';
import { rangeProblem } from '../inventory/ranges';
import { viaMcp } from '../mcp/mark';
import { untoldNames } from '../notify/recipients';
import { smtpSettings } from '../notify/settings';
import { GitError } from '../projects/git';
import { isProgram } from '../projects/lost';
import { getProject } from '../projects/store';
import type { VarIndexes } from '../projects/vars';
import { pointsOnSteps } from '../runs/pointSteps';
import { lastRuns, type RunQueue } from '../runs/queue';
import {
  debugRefusal,
  STEP_SCHEMA,
  STEP_TIMEOUT_MINUTES,
  type StepRequest,
  stepAsked,
  stepsAt,
} from '../runs/stepping';
import { schedulesStopped } from '../schedules/unused';
import {
  flowAt,
  fullCommit,
  type LaunchConfig,
  type LaunchConfigInput,
  LaunchConfigs,
  LaunchError,
} from './configs';
import type { FactsReply, InventoryAnswer, InventoryQuestion } from './facts';
import { FactsCache } from './factsCache';
import { fingerprintOf, planOf, planRefusal } from './plan';

/** Reads a launch's inventory; the image is this server's when the launch names none. */
export type InventoryReader = (
  q: Omit<InventoryQuestion, 'image'> & { image?: string },
) => Promise<InventoryAnswer>;

import { changedKeys } from '../audit/changes';
import { addDevBundle, getDevBundle } from './dev';
import { INPUT_VALUE, listInputs } from './listInputs';
import {
  type LaunchForm,
  type LaunchRequest,
  type PrepareDeps,
  type PreparedLaunch,
  prepareLaunch,
  readHostLists,
  refusedError,
  refusedStatus,
  varsFor,
  withoutSecrets,
} from './prepare';

const STATUS: Record<LaunchError['code'], number> = { invalid: 400, not_found: 404, taken: 409 };
const text = (max: number, min = 0) => ({ type: 'string', minLength: min, maxLength: max });
const orNull = (max: number) => ({ type: ['string', 'null'], maxLength: max });
const ID = { params: { type: 'object', properties: { id: text(64, 1) }, required: ['id'] } };
const NONE = { error: 'not_found', message: 'No such operation' };

/** AFS-400: secret inputs to store, by name; null or an empty text forgets one. */
type StoredChanges = Record<string, string | null>;

const CONFIG = {
  name: text(100, 1),
  description: text(1000),
  flowFile: text(500, 1),
  gitRef: orNull(200),
  commit: orNull(40),
  inventory: orNull(500),
  // AFS-424: a workspace inventory, by id; null: none.
  inventoryId: orNull(64),
  eeImage: orNull(300),
  // AFS-32: an environment of the workspace, by id; null: none.
  environment: orNull(64),
  mode: { type: 'string', enum: ['check', 'real'] },
  limit: orNull(500),
  // Values of any kind the flow's inputs take; the store checks each against its input.
  inputs: { type: 'object', maxProperties: 200 },
  credentials: { type: 'array', maxItems: 20, items: text(64, 1) },
  // AFS-29: whom its runs tell (logins and group names), and when; null: nobody.
  notify: {
    anyOf: [
      {
        type: 'object',
        additionalProperties: false,
        required: ['when', 'to'],
        properties: {
          when: { type: 'string', enum: ['failed', 'ended'] },
          to: { type: 'array', maxItems: 20, items: text(64, 1) },
        },
      },
      { type: 'null' },
    ],
  },
  // AFS-330: where its runs go: a main target and up to four fallbacks; null: the default tags.
  targets: {
    anyOf: [
      {
        type: 'array',
        maxItems: 5,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            worker: text(64, 1),
            tags: { type: 'array', maxItems: 16, items: text(40, 1) },
            when: {
              type: 'array',
              maxItems: 4,
              items: { type: 'string', enum: ['offline', 'busy', 'draining', 'update-needed'] },
            },
            waitMinutes: { type: 'integer', minimum: 0, maximum: 1440 },
          },
        },
      },
      { type: 'null' },
    ],
  },
  // AFS-330: none: no last resort; null: the server's.
  lastResort: { anyOf: [{ type: 'string', enum: ['none'] }, { type: 'null' }] },
  // AFS-45: real runs need passing scenarios (on create, absent: the workspace's default).
  requireScenarios: { type: 'boolean' },
  // AFS-422: its wrapped playbooks may run plays on the controller (localhost).
  controllerPlays: { type: 'boolean' },
};
const REQUEST = {
  type: 'object',
  additionalProperties: false,
  properties: {
    mode: CONFIG.mode,
    ref: text(200, 1),
    commit: text(40, 7),
    // AFS-26: a dev bundle's id: its commit runs, in check mode only.
    dev: text(64, 1),
    // AFS-396: with `dev`: the environment (id) and the inventory (a path) the dev run uses.
    environment: text(64, 1),
    inventory: text(500, 1),
    limit: text(500),
    // The devices the run is held to; AFS-422: also what a person confirmed of a partial pick.
    devices: { type: 'array', maxItems: 10_000, items: text(255, 1) },
    // AFS-426: read the dynamic workspace inventory again first.
    readInventory: { type: 'boolean' },
    // AFS-427: hosts no inventory has, added to its inventory for this check run (rw only).
    typedHosts: {
      type: 'object',
      additionalProperties: false,
      required: ['hosts'],
      properties: {
        hosts: { type: 'array', maxItems: 100, items: text(253, 1) },
        group: text(100),
      },
    },
    // AFS-177: run step by step: {every: true} pauses before each step, points at those steps.
    step: STEP_SCHEMA,
    // AFS-436: the fingerprint of the plan the caller was shown (`check`): run only that.
    expect: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' },
    // AFS-437: run outside the publication's scope: someone who may change the operation, audited.
    engineering: { type: 'boolean' },
    inputs: {
      type: 'object',
      maxProperties: 200,
      // AFS-254: text as typed, or a JSON list (a host list as ["web-01", "web-02"]): the list
      // is read as its JSON text, as the form's field takes it.
      additionalProperties: INPUT_VALUE(100_000),
    },
  },
};

/**
 * AFS-183: per flow input, one line: the steps that read it, its default, what it wins over (the
 * designer's `flowInputUses`), with the repository's variables at the form's commit when `repo`.
 * Undefined when the flow cannot be read; never a secret value.
 */
export async function inputOrigins(
  deps: PrepareDeps & { vars?: VarIndexes },
  config: { project: string; flowFile: string },
  form: LaunchForm,
  repo: boolean,
): Promise<
  { origins: Record<string, string>; dynamic?: boolean; inventoryProblem?: string } | undefined
> {
  const flow = await flowAt(deps.git, config.project, form.commit, form.flow.file).catch(
    () => undefined,
  );
  if (!flow || 'problem' in flow) return undefined;
  const index =
    repo && deps.vars
      ? await deps.vars
          .index(config.project, form.commit, {
            ...(form.inventory ? { inventory: form.inventory } : {}),
            ...indexInputs(flow.doc.nodes),
          })
          .catch(() => undefined)
      : undefined;
  const own = form.workspaceInventory;
  const text =
    own && repo && deps.db
      ? await inventoryTextAt(deps.db, own.id, own.version, own.read).catch(() => undefined)
      : undefined;
  const named = text
    ? await namesIndex(inventoryFs(text), { inventory: INVENTORY_FILE })
    : undefined;
  const inventoryProblem = named
    ? (named.refused ?? named.hosts.map(rangeProblem).find((p) => p))
    : repo && !own
      ? await repoRefusal(deps, config.project, form)
      : undefined;
  const uses = flowInputUses(modelOf(flow.doc), index ? { index } : {});
  return {
    origins: Object.fromEntries(
      Object.entries(uses).map(([name, use]) => [name, mayBeRead(use.text, flow.doc.nodes)]),
    ),
    // AFS-410: the devices of a dynamic source are decided when the run starts.
    ...(index?.dynamic ? { dynamic: true } : {}),
    ...(inventoryProblem ? { inventoryProblem } : {}),
  };
}

/**
 * R3T6-7: "No step reads it" is not known when a role, a playbook, a task file or a template of the
 * flow sees every input. The designer after 2.0.0-rc.10 says it itself (`mayReadInputs`), and its
 * words are left as they are: when the server moves to it, this goes.
 */
export function mayBeRead(text: string, nodes: readonly FlowNode[]): string {
  const unread = /^No step reads it(, though a run must give it)?/;
  if (!unread.test(text)) return text;
  const names = new Set<string>();
  for (const { impl } of nodes) {
    if (!impl?.ref) continue;
    const module = impl.ref.replace(/^ansible\.(builtin|legacy)\./, '');
    const param = (name: string) =>
      typeof impl.params?.[name] === 'string' ? ` ${impl.params[name]}` : '';
    if (impl.kind === 'role') names.add(`the role ${impl.ref}`);
    else if (impl.kind === 'playbook') names.add(`the playbook ${impl.ref}`);
    else if (impl.kind !== 'module') continue;
    else if (module === 'import_role') names.add(`the role${param('name')}`);
    else if (module === 'include_tasks' || module === 'import_tasks')
      names.add(`the task file${param('file') || param('_raw_params')}`);
    else if (module === 'template') names.add(`the template${param('src')}`);
  }
  const [first, ...more] = names;
  if (!first) return text;
  const who = more.length ? `${first} or ${more.length} more` : first;
  return text.replace(unread, `No step names it, but ${who} may read it`);
}

/** R6T4-2: what `repoRefusal` found, by commit and inventory: a commit never changes. */
const refusals = new WeakMap<object, Map<string, string | undefined>>();
const REFUSALS_KEPT = 64;

/** Why Ansible would not read the repository's inventory of this launch to its end. */
async function repoRefusal(
  deps: Pick<PrepareDeps, 'git'>,
  project: string,
  form: Pick<LaunchForm, 'commit' | 'inventory'>,
): Promise<string | undefined> {
  try {
    const kept = refusals.get(deps.git) ?? new Map<string, string | undefined>();
    refusals.set(deps.git, kept);
    const key = JSON.stringify([project, form.commit, form.inventory ?? '']);
    if (kept.has(key)) return kept.get(key);
    const tree = await deps.git.tree(project, form.commit);
    const overlay = new Overlay(deps.git, project, form.commit, tree);
    const why = await refusedInventory(overlay.fs(), form.inventory ?? '');
    if (!overlay.failed) kept.set(key, why);
    if (kept.size > REFUSALS_KEPT) kept.delete(kept.keys().next().value as string);
    return why;
  } catch {
    // The run's own check says it.
    return undefined;
  }
}

export function registerLaunch(
  app: FastifyInstance,
  deps: PrepareDeps & {
    queue?: RunQueue;
    /** AFS-26: a dev bundle's largest size and how long it is kept. */
    dev?: { maxBytes: number; keepHours: number };
    /** AFS-67: reads a launch's inventory (the executor's probes); without it, no facts route. */
    inventory?: InventoryReader;
    /** AFS-183: the repository's variables, for the form's origins of the inputs. */
    vars?: VarIndexes;
    /** AFS-177: how long a step-by-step run's pause may wait at most (minutes). */
    stepTimeoutMinutes?: number;
    /** AFS-402: how long what an inventory said is kept (tests shorten it). */
    factsKeptMs?: number;
    /** AFS-426: reads dynamic workspace inventories, for a launch that asks for a fresh answer. */
    inventoryReads?: Pick<InventoryReads, 'readFresh'>;
  },
): void {
  const dev = deps.dev ?? { maxBytes: 50 * 1024 * 1024, keepHours: 24 };
  const configs = new LaunchConfigs(deps.db, deps.git);
  /** AFS-147: the flows on a project's branch now (undefined when it has no commit yet). */
  const flowFiles = async (projectId: string): Promise<Set<string> | undefined> => {
    const project = await getProject(deps.db, projectId);
    if (!project?.commit) return undefined;
    try {
      return new Set(await deps.git.files(project.id, project.commit));
    } catch {
      return undefined;
    }
  };
  const answering =
    <R extends FastifyRequest>(handler: (request: R, reply: FastifyReply) => Promise<unknown>) =>
    async (request: R, reply: FastifyReply) => {
      try {
        return await handler(request, reply);
      } catch (e) {
        if (e instanceof LaunchError)
          return reply.code(STATUS[e.code]).send({
            error: e.code,
            message: e.message,
            ...(e.field ? { field: e.field } : {}),
            ...(e.errors?.length ? { errors: e.errors } : {}),
          });
        throw e;
      }
    };
  type WithId = { Params: { id: string } };
  /** True when the person asking has `rw` on this flow of this project; else answers 403. */
  const mayManage = async (
    request: FastifyRequest,
    reply: FastifyReply,
    projectId: string,
    file: string,
  ) => {
    const project = await getProject(deps.db, projectId);
    const access = await accessOf(deps.db, request);
    if (project && access && atLeast(access.onFlow(project.workspace, project.id, file), 'rw'))
      return true;
    reply.code(403).send({ error: 'forbidden', message: `This needs rw on ${file}` });
    return false;
  };
  /**
   * R6T7-2: the operation as this person launches it: who may not change its flow runs the
   * commit it is published at, when it is pinned to one.
   */
  const asLaunched = async (request: FastifyRequest, config: LaunchConfig) => {
    const [action, project, access] = await Promise.all([
      getAction(deps.db, config.id),
      getProject(deps.db, config.project),
      accessOf(deps.db, request),
    ]);
    const full =
      !!project &&
      (access?.admin === true ||
        atLeast(access?.onFlow(project.workspace, project.id, config.flowFile), 'rw'));
    return forLauncher(config, action, full);
  };
  /** R6T7-1: a commit the operation or its publication names, or a published run ran before. */
  const namedCommit = async (config: LaunchConfig, typed: string) => {
    if (config.commit?.startsWith(typed.toLowerCase())) return true;
    const found = await fullCommit(deps.git, config.project, typed);
    return (
      'commit' in found &&
      !!pinOf(await getAction(deps.db, config.id)) &&
      (await ranPublished(deps.db, config.id, found.commit))
    );
  };
  /**
   * AFS-437: a prepared launch held to its publication's scope. True when it answered (refused).
   * `engineering`: someone who may change the operation runs outside the scope on purpose; the
   * audit says so. Without it no one, the operation's editors included, gets past the scope.
   */
  const heldToScope = async (
    request: FastifyRequest,
    reply: FastifyReply,
    config: LaunchConfig,
    prepared: Parameters<typeof scopeRefusal>[2],
    engineering: boolean | undefined,
  ): Promise<boolean> => {
    const refused = await scopeRefusal(deps, config, prepared);
    if (!refused) return false;
    if (!engineering) {
      reply.code(refused.status).send(refused.body);
      return true;
    }
    if (!(await mayManage(request, reply, config.project, config.flowFile))) return true;
    request.auditDetail = { ...request.auditDetail, engineering: true };
    return false;
  };

  app.get<WithId>('/api/v1/projects/:id/operations', { schema: ID }, async (request, reply) => {
    if (!signedIn(request, reply)) return reply;
    const project = await getProject(deps.db, request.params.id);
    if (!project) return reply.code(404).send({ error: 'not_found', message: 'No such project' });
    // The configurations of the flows this person may see.
    const access = await accessOf(deps.db, request);
    const maySee = (file: string) => !!access?.onFlow(project.workspace, project.id, file);
    // Each with its newest run, of the runs this person may see: read once for the project.
    const last = await lastRuns(deps.db, project.id, 'config', maySee);
    // AFS-147: a configuration whose flow is not on the project's branch any more says so, so a
    // list does not offer to launch it as if it could run.
    const files = await flowFiles(project.id);
    return (await configs.list(project.id))
      .filter((c) => maySee(c.flowFile))
      .map((c) => {
        const lastRun = last.get(c.id);
        const gone = files && !c.commit && !c.gitRef && !files.has(c.flowFile);
        return {
          ...c,
          ...(lastRun ? { lastRun } : {}),
          ...(gone ? { flowGone: `There is no flow ${c.flowFile} on the project's branch` } : {}),
        };
      });
  });

  app.post<WithId & { Body: LaunchConfigInput }>(
    '/api/v1/projects/:id/operations',
    {
      schema: {
        ...ID,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'flowFile'],
          properties: CONFIG,
        },
      },
    },
    answering(async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      if (!(await mayManage(request, reply, request.params.id, request.body.flowFile)))
        return reply;
      const made = await configs.create(request.params.id, request.body);
      request.log.info(
        { by: me.login, operation: made.name, flow: made.flowFile, mode: made.mode },
        'Operation added',
      );
      return reply.code(201).send(made);
    }),
  );

  app.get<WithId>('/api/v1/operations/:id', { schema: ID }, async (request, reply) => {
    if (!signedIn(request, reply)) return reply;
    const config = await configs.get(request.params.id);
    if (!config) return reply.code(404).send(NONE);
    const project = await getProject(deps.db, config.project);
    const access = await accessOf(deps.db, request);
    const lastRun =
      project &&
      (
        await lastRuns(
          deps.db,
          project.id,
          'config',
          (file) => !!access?.onFlow(project.workspace, project.id, file),
          config.id,
        )
      ).get(config.id);
    // AFS-147: what it runs with, by name, for its page's header.
    const named = config.credentials.length
      ? new Map(
          (
            await deps.db
              .selectFrom('credential')
              .select(['id', 'name'])
              .where('id', 'in', config.credentials)
              .execute()
          ).map((c) => [c.id, c.name]),
        )
      : undefined;
    const env = config.environment
      ? await environmentImage(deps.db, config.environment)
      : undefined;
    const files =
      project && !config.commit && !config.gitRef ? await flowFiles(project.id) : undefined;
    const pin = pinOf(await getAction(deps.db, config.id));
    const where = project
      ? await deps.queue?.whereNow(config.id, project.workspace).catch(() => undefined)
      : undefined;
    const untold =
      project && config.notify
        ? await untoldNames(deps.db, config.notify.to, {
            workspace: project.workspace,
            project: project.id,
            flowFile: config.flowFile,
          })
        : [];
    return {
      ...config,
      ...(lastRun ? { lastRun } : {}),
      ...(named ? { credentialNames: config.credentials.map((id) => named.get(id) ?? id) } : {}),
      ...(env
        ? {
            environmentInfo: {
              name: env.name ?? 'an environment that is gone',
              ...(env.image ? { image: env.image } : {}),
              ...(env.why ? { why: env.why } : {}),
            },
          }
        : {}),
      ...(files && !files.has(config.flowFile)
        ? {
            flowGone: `There is no flow ${config.flowFile} on the project's branch`,
            ...(pin && (await deps.git.exists(config.project, pin, config.flowFile))
              ? { formGoesOn: pin }
              : {}),
          }
        : {}),
      // AFS-338 (ADR-0041 §2): where its runs go now, with its targets' workers as they stand.
      ...(where ? { where } : {}),
      // R3T6-12: its runs may tell somebody, and the server cannot send mail.
      ...((await smtpSettings(deps.db)) ? {} : { noMail: true }),
      ...(untold.length ? { untold } : {}),
    };
  });

  app.patch<
    WithId & { Body: Partial<LaunchConfigInput> & { storedInputs?: StoredChanges; was?: Was } }
  >(
    '/api/v1/operations/:id',
    {
      schema: {
        ...ID,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ...CONFIG,
            // AFS-400: secret inputs to store (write-only); null or "": forget the one stored.
            storedInputs: {
              type: 'object',
              maxProperties: 50,
              additionalProperties: { type: ['string', 'null'], maxLength: 20000 },
            },
            was: WAS,
          },
        },
      },
    },
    answering(async (request, reply) => {
      // rw on its flow: checked before; pointed at another flow, rw on that one too.
      const me = signedIn(request, reply);
      if (!me) return reply;
      const { storedInputs, was, ...body } = request.body;
      request.body = body;
      const before = await configs.get(request.params.id);
      // AFS-400: checked before anything changes: only a secret input of the flow is stored.
      const stores = Object.entries(storedInputs ?? {});
      if (before && stores.length) {
        if (!deps.queue)
          throw new LaunchError('invalid', 'This server does not run flows', 'storedInputs');
        const form = (await prepareLaunch(deps, before, {}, false)).form;
        if (!form) throw new LaunchError('invalid', 'The flow cannot be read', 'storedInputs');
        for (const [name, value] of stores) {
          const field = form.fields.find((f) => f.name === name);
          // Forgetting is always allowed: the flow may have lost the input since.
          if (value === null || value === '') continue;
          if (!field)
            throw new LaunchError('invalid', `The flow has no input ${name.slice(0, 60)}`, name);
          if (!field.secret)
            throw new LaunchError(
              'invalid',
              `${name} is not a secret input: keep it as a start value`,
              name,
            );
        }
      }
      if (
        before &&
        request.body.flowFile &&
        request.body.flowFile !== before.flowFile &&
        !(await mayManage(request, reply, before.project, request.body.flowFile))
      )
        return reply;
      // AFS-187: a refused change names the fields it asked to change, not every field sent.
      request.auditDetail = { changed: changedKeys(request.body, before, request.body) };
      const changed = await configs.update(request.params.id, request.body, request.user, was);
      // AFS-201: which start values changed, by input name (an action's Values save here too);
      // never their values.
      const inputs = request.body.inputs
        ? changedKeys(
            { ...before?.inputs, ...changed.inputs },
            before?.inputs ?? {},
            changed.inputs,
          ).sort()
        : [];
      if (stores.length) await deps.queue?.keepStoredInputs(changed.id, storedInputs ?? {});
      request.auditDetail = {
        changed: changedKeys(request.body, before, changed),
        ...(inputs.length ? { inputs } : {}),
        // The names only: which were stored and which forgotten. Never a value.
        ...(stores.length
          ? {
              stored: stores
                .filter(([, v]) => v)
                .map(([n]) => n)
                .sort(),
              forgotten: stores
                .filter(([, v]) => !v)
                .map(([n]) => n)
                .sort(),
            }
          : {}),
      };
      request.log.info(
        { by: me.login, operation: changed.name, changed: Object.keys(request.body) },
        'Operation changed',
      );
      return changed;
    }),
  );

  app.delete<WithId>(
    '/api/v1/operations/:id',
    { schema: ID },
    answering(async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const config = await configs.get(request.params.id);
      if (!config) return reply.code(404).send(NONE);
      await configs.delete(config.id);
      request.log.info({ by: me.login, operation: config.name }, 'Operation deleted');
      return reply.code(204).send();
    }),
  );

  /** The form of a launch: reads only, and does not ask the source (a page opens fast). */
  app.get<
    WithId & {
      Querystring: { mode?: 'check' | 'real'; ref?: string; commit?: string; dev?: string };
    }
  >(
    '/api/v1/operations/:id/form',
    {
      schema: {
        ...ID,
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            mode: CONFIG.mode,
            ref: text(200, 1),
            commit: text(40, 7),
            // AFS-404: a draft kept for a check run: its commit, and its own flow when it has one.
            dev: text(80, 1),
          },
        },
      },
    },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const saved = await configs.get(request.params.id);
      if (!saved) return reply.code(404).send(NONE);
      const found = await asLaunched(request, saved);
      const { dev, ref: _ref, commit: _commit, ...rest } = request.query;
      let asked: LaunchRequest = request.query;
      if (dev) {
        const d = await devRequest(found.project, { ...rest, dev });
        if ('status' in d) {
          const { status, ...refusal } = d;
          return reply.code(status).send(refusal);
        }
        asked = d;
      }
      const config = asked.flowFile ? { ...found, flowFile: asked.flowFile } : found;
      const prepared = await prepareLaunch(deps, config, asked, false);
      // A form with empty required inputs is still a form: only what leaves no form is refused.
      if (prepared.form) {
        // AFS-183: where each input goes and what it wins over; the repository's part only for
        // who may read the project's files.
        const project = await getProject(deps.db, config.project);
        const access = await accessOf(deps.db, request);
        const repo = !!project && atLeast(access?.onWorkspace(project.workspace), 'ro');
        const read = await inputOrigins(deps, config, prepared.form, repo);
        // AFS-401 (ADR-0042 §5): its launch form, for the fields the Launch tab shows first.
        const action = await getAction(deps.db, config.id);
        const full =
          !!project &&
          (access?.admin === true ||
            atLeast(access?.onFlow(project.workspace, project.id, config.flowFile), 'rw'));
        // R3T6-5: an approval that nobody could decide is said before the launch, not after it.
        const place = project && (await approvalPlace(deps.db, project, config.flowFile));
        const approvals =
          place &&
          (await Promise.all(
            (prepared.form.approvals ?? []).map(async (a) =>
              (await nobodyDecides(
                deps.db,
                a.approvers,
                place,
                place.selfApprove || !request.user ? [] : [request.user.id],
              ))
                ? {
                    ...a,
                    nobodyDecides: access?.admin ? { accessPage: accessPageOf(place.key) } : {},
                  }
                : a,
            ),
          ));
        const stopped = repo || full ? await schedulesStopped(deps, config) : [];
        return {
          ...prepared.form,
          ...(stopped.length ? { schedulesUnused: stopped } : {}),
          ...(approvals?.length ? { approvals } : {}),
          ...(read ? { origins: read.origins } : {}),
          ...(read?.dynamic ? { dynamic: true } : {}),
          ...(read?.inventoryProblem ? { inventoryProblem: read.inventoryProblem } : {}),
          // R6T7-2: the page says whether this is the published commit or another.
          ...(action && pinOf(action)
            ? { published: { title: action.title, commit: pinOf(action) } }
            : {}),
          ...(action?.enabled
            ? {
                launchForm: {
                  fields: actionFields(action, prepared.form.fields),
                  limited: !full,
                },
              }
            : {}),
        };
      }
      // AFS-132: the first problem as the message (a deleted flow), not a bare status.
      const problems = prepared.ok ? [] : prepared.problems;
      return reply.code(422).send({
        error: 'not_ready',
        message: problems[0]?.message ?? 'The launch is not ready',
        problems,
      });
    },
  );

  /**
   * AFS-26: someone's unpushed work as a git bundle (`application/x-git-bundle`, one ref), taken
   * into the project's repository for a dev run. rw on the workspace: checked before.
   */
  app.addContentTypeParser(
    'application/x-git-bundle',
    { parseAs: 'buffer', bodyLimit: dev.maxBytes },
    (_request, body, done) => done(null, body),
  );
  app.post<WithId>(
    '/api/v1/projects/:id/dev-bundles',
    { schema: ID, bodyLimit: dev.maxBytes },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const project = await getProject(deps.db, request.params.id);
      if (!project) return reply.code(404).send({ error: 'not_found', message: 'No such project' });
      const bytes = request.body;
      if (!Buffer.isBuffer(bytes) || bytes.length === 0)
        return reply.code(400).send({
          error: 'invalid',
          message: 'Send the bundle as the body, with content-type application/x-git-bundle',
        });
      try {
        const bundle = await addDevBundle(deps.db, deps.git, {
          project: project.id,
          bytes,
          by: me,
          keepHours: dev.keepHours,
        });
        request.log.info(
          {
            by: me.login,
            project: project.id,
            commit: bundle.commit.slice(0, 12),
            bytes: bundle.size,
          },
          'Dev bundle taken',
        );
        return reply.code(201).send(bundle);
      } catch (e) {
        if (e instanceof GitError && !e.code)
          return reply.code(400).send({ error: 'invalid', message: e.message });
        throw e;
      }
    },
  );

  type Refusal = { status: number; error: string; message: string; field?: string };
  /**
   * AFS-26: a launch that names a dev bundle runs the bundle's commit, in check mode only: the
   * request as `prepareLaunch` takes it, or a refusal for the reply.
   */
  /**
   * AFS-401 (ADR-0042 §6): who may not change the flow launches within its launch form. Undefined
   * when the form is off or the person may change the flow. AFS-429: a check of the launch is held
   * as the launch is, so what it calls ready is what may run.
   */
  const formHold = async (request: FastifyRequest, config: LaunchConfig, asked: LaunchRequest) => {
    const action = await getAction(deps.db, config.id);
    if (!action?.enabled) return undefined;
    const project = await getProject(deps.db, config.project);
    const access = await accessOf(deps.db, request);
    const full =
      !!project &&
      (access?.admin === true ||
        atLeast(access?.onFlow(project.workspace, project.id, config.flowFile), 'rw'));
    if (full) return undefined;
    let at = await prepareLaunch(deps, config, { ...asked, inputs: {} }, false);
    // Its source may be back since it was last read: looked at again, and never launched unheld.
    if (!at.form) at = await prepareLaunch(deps, config, { ...asked, inputs: {} });
    if (!at.form)
      return {
        action,
        form: undefined,
        held: {
          refused: {
            status: 422,
            body: {
              error: 'not_ready',
              message: (at.ok ? undefined : at.problems[0]?.message) ?? 'The launch is not ready',
              problems: at.ok ? [] : at.problems,
            },
          },
        },
      };
    return {
      action,
      form: at.form,
      held: await heldToForm(deps, config, action, at.form, asked.inputs),
    };
  };

  /**
   * AFS-429: the inventory the held inputs were checked against is not the one the launch runs
   * with (a read or a new version came in between): check them again against that one.
   */
  const heldAgain = async (
    config: LaunchConfig,
    hold: Awaited<ReturnType<typeof formHold>>,
    form: LaunchForm,
    inputs: LaunchRequest['inputs'],
  ) => {
    const was = hold?.form?.workspaceInventory;
    const now = form.workspaceInventory;
    if (!hold || (was?.id === now?.id && was?.version === now?.version && was?.read === now?.read))
      return undefined;
    const again = await heldToForm(deps, config, hold.action, form, inputs);
    if (!('refused' in again)) hold.held = again;
    return 'refused' in again ? again.refused : undefined;
  };
  /** CR-S7: the counts of the form that only the run can check, kept with the launch. */
  const keepCounts = (launch: PreparedLaunch, hold: Awaited<ReturnType<typeof formHold>>) => {
    if (hold && 'atMost' in hold.held && hold.held.atMost) launch.atMost = hold.held.atMost;
  };

  const devRequest = async (
    projectId: string,
    asked: LaunchRequest,
  ): Promise<LaunchRequest | Refusal> => {
    if (!asked.dev && (asked.environment || asked.inventory))
      return {
        status: 400,
        error: 'invalid',
        message:
          "Only a dev run names an environment or an inventory: other runs take the operation's",
        field: asked.environment ? 'environment' : 'inventory',
      };
    const { flowFile: _never, ...plain } = asked;
    if (!plain.dev) return plain;
    const bundle = await getDevBundle(deps.db, plain.dev);
    if (!bundle || bundle.project !== projectId)
      return {
        status: 404,
        error: 'not_found',
        message: 'No such dev bundle for this project: it may have expired; send the work again',
        field: 'dev',
      };
    if (plain.ref || plain.commit)
      return {
        status: 400,
        error: 'invalid',
        message: 'A dev run runs its bundle: name no branch or commit',
        field: 'dev',
      };
    if (plain.mode === 'real')
      return {
        status: 422,
        error: 'not_ready',
        message:
          "A dev run is a check run: a real run takes a commit of the project's branch (push it first)",
        field: 'mode',
      };
    const { dev: _dev, ...rest } = plain;
    return {
      ...rest,
      commit: bundle.commit,
      mode: 'check',
      unpushed: true,
      ...(bundle.flowFile ? { flowFile: bundle.flowFile } : {}),
    };
  };

  /**
   * What a launch would run: the commit (after a look at the source), the inputs as the flow
   * reads them, the hosts it starts on. Nothing runs. 422 lists everything in the way.
   * It is a POST because typed inputs can be secret: they do not belong in an address.
   */
  app.post<WithId & { Body: LaunchRequest }>(
    '/api/v1/operations/:id/check',
    { preValidation: listInputs, schema: { ...ID, body: REQUEST } },
    async (request, reply) => {
      // Asking changes nothing, so a read-only token may ask.
      if (!request.user)
        return reply.code(401).send({ error: 'unauthorized', message: 'Sign in first' });
      const saved = await configs.get(request.params.id);
      if (!saved) return reply.code(404).send(NONE);
      const config = await asLaunched(request, saved);
      const asked = await devRequest(config.project, request.body ?? {});
      if ('status' in asked) {
        const { status, ...refusal } = asked;
        return reply.code(status).send(refusal);
      }
      // AFS-429: who launches within the launch form is checked within it here too.
      const hold = await formHold(request, config, asked);
      if (hold) {
        const { held } = hold;
        if ('refused' in held) return reply.code(held.refused.status).send(held.refused.body);
        asked.inputs = held.inputs;
      }
      const prepared = await prepareLaunch(deps, config, asked);
      if (!prepared.ok)
        return reply.code(refusedStatus(prepared)).send({
          error: refusedError(prepared),
          message: prepared.problems[0]?.message ?? 'The launch is not ready',
          problems: prepared.problems,
          ...(prepared.form ? { form: prepared.form } : {}),
        });
      const moved = await heldAgain(config, hold, prepared.form, asked.inputs);
      if (moved) return reply.code(moved.status).send(moved.body);
      if (await heldToScope(request, reply, config, prepared, request.body?.engineering))
        return reply;
      keepCounts(prepared.launch, hold);
      // AFS-436: the plan as facts, and its fingerprint to launch it with (`expect`).
      const plan = planOf(prepared.launch, prepared.form);
      // R2T5-11: said to who may read the project's files, as on the launch page.
      const project = await getProject(deps.db, config.project);
      const access = await accessOf(deps.db, request);
      const inventoryProblem =
        project &&
        !prepared.form.workspaceInventory &&
        atLeast(access?.onWorkspace(project.workspace), 'ro')
          ? await repoRefusal(deps, config.project, prepared.form)
          : undefined;
      return {
        plan,
        expect: fingerprintOf(plan),
        launch: {
          ...withoutSecrets(prepared.launch, prepared.form.fields),
          ...(request.body?.dev ? { dev: request.body.dev } : {}),
        },
        form: { ...prepared.form, ...(inventoryProblem ? { inventoryProblem } : {}) },
      };
    },
  );

  /**
   * AFS-67: the hosts a launch would touch, read from the inventory in the launch's image (the
   * launch dialog asks while someone types). Inputs that do not read yet are left out, as the
   * designer's dialog does: only an unreadable host list holds the count back.
   */
  const inventory = deps.inventory;
  // AFS-402: what the inventory said, kept a while: the form opened again starts no container.
  const kept = new FactsCache(deps.factsKeptMs);
  if (inventory)
    app.post<WithId & { Body: LaunchRequest & { groups?: boolean; fresh?: boolean } }>(
      '/api/v1/operations/:id/facts',
      {
        preValidation: listInputs,
        schema: {
          ...ID,
          body: {
            ...REQUEST,
            properties: {
              ...REQUEST.properties,
              groups: { type: 'boolean' },
              // AFS-402: read the inventory again, whatever was kept of it.
              fresh: { type: 'boolean' },
            },
          },
        },
      },
      async (request, reply) => {
        if (!signedIn(request, reply)) return reply;
        const saved = await configs.get(request.params.id);
        if (!saved) return reply.code(404).send(NONE);
        const config = await asLaunched(request, saved);
        const { groups, fresh, ...body } = request.body ?? {};
        const asked = await devRequest(config.project, body);
        if ('status' in asked) {
          const { status, ...refusal } = asked;
          return reply.code(status).send(refusal);
        }
        // Not a look at the source: the dialog asks often, and the run looks before it starts.
        const prepared = await prepareLaunch(deps, config, asked, false);
        const form = prepared.form;
        const flow = form && (await flowAt(deps.git, config.project, form.commit, form.flow.file));
        if (!form || !flow || 'problem' in flow) {
          const problems = prepared.ok ? [] : prepared.problems;
          return reply.code(422).send({
            error: 'not_ready',
            message: problems[0]?.message ?? 'The launch is not ready',
            problems,
          });
        }
        const typed = Object.fromEntries(
          form.fields.map((f) => [f.name, asked.inputs?.[f.name] ?? f.text]),
        );
        // AFS-191: a host list typed as JSON reads as its names; a broken one is said at its field.
        const lists = await readHostLists(form.fields, typed, () =>
          inventoryOf({ db: deps.db, vars: varsFor(deps) }, config, form),
        );
        const wrong = lists.problems[0];
        const read = wrong
          ? { field: wrong.field ?? '', error: wrong.message }
          : checkInputs(form.fields, lists.texts);
        const inputs = 'inputs' in read ? { ...read.inputs, ...lists.inputs } : {};
        // Where it is read, and what was typed: an answer kept for both is the answer (AFS-402).
        const ask = {
          place: [
            config.id,
            config.project,
            form.commit,
            config.flowFile,
            form.inventory ?? '',
            // AFS-424: another version of a workspace inventory is another place.
            form.workspaceInventory
              ? `${form.workspaceInventory.id}@${form.workspaceInventory.version}#${form.workspaceInventory.read ?? ''}`
              : '',
            form.eeImage ?? '',
            [...config.credentials].sort(),
            // Where its runs go is where it is read: other targets, another reader.
            config.targets ?? null,
            config.lastResort ?? null,
          ],
          typed: [inputs, form.limit ?? ''],
          groups: !!groups,
        };
        if (fresh) kept.forget(ask.place);
        const had = 'error' in read ? {} : kept.get(ask);
        let answer: InventoryAnswer;
        let readAt: number | undefined;
        if ('answer' in had) {
          answer = had.answer;
          readAt = had.at;
        } else {
          // The groups are kept, the typed targets are new: only those are read.
          const groupsKept = groups ? had.groups : undefined;
          const own = form.workspaceInventory;
          const ownText = own
            ? await inventoryTextAt(deps.db, own.id, own.version, own.read)
            : undefined;
          const read1 = await inventory({
            config: config.id,
            secretInputs: form.fields.filter((f) => f.secret).map((f) => f.name),
            project: config.project,
            commit: form.commit,
            doc: flow.doc,
            inputs,
            ...(form.inventory ? { inventory: form.inventory } : {}),
            ...(ownText !== undefined
              ? { inventory: PROBE_INVENTORY, inventoryText: ownText }
              : {}),
            ...(form.eeImage ? { image: form.eeImage } : {}),
            credentials: config.credentials,
            ...(form.limit ? { limit: form.limit } : {}),
            ...(groups && !groupsKept ? { groups: true } : {}),
          });
          if (!('error' in read)) kept.put(ask, read1);
          answer = { ...read1, ...groupsKept };
        }
        const { facts: _facts, factsError: _why, ...rest } = answer;
        // AFS-425: the hosts the launch runs on, by the credentials they connect with.
        const own = form.workspaceInventory;
        const connections =
          own && answer.facts?.hosts.length && !('error' in read)
            ? await inventoryConnections(
                await inventoryTextAt(deps.db, own.id, own.version, own.read),
                answer.facts.hosts,
              )
            : undefined;
        const replied: FactsReply = {
          ...('error' in read ? { ...rest, factsError: read.error, field: read.field } : answer),
          ...(form.inventory ? { inventory: form.inventory } : {}),
          ...(form.workspaceInventory ? { workspaceInventory: form.workspaceInventory } : {}),
          ...(connections ? { connections } : {}),
          commit: form.commit,
          ...(readAt !== undefined ? { readAt: new Date(readAt).toISOString() } : {}),
        };
        return replied;
      },
    );

  const queue = deps.queue;
  if (!queue) return;
  /** Settles a launch as `check` does, and puts the run in the queue. */
  app.post<WithId & { Body: LaunchRequest & { step?: StepRequest; expect?: string } }>(
    '/api/v1/operations/:id/launch',
    { preValidation: listInputs, schema: { ...ID, body: REQUEST } },
    async (request, reply) => {
      // operator on its flow: checked before. Another branch or commit than the configuration
      // names is rw's: an operator runs what was set up for them.
      const me = signedIn(request, reply);
      if (!me) return reply;
      const saved = await configs.get(request.params.id);
      if (!saved) return reply.code(404).send(NONE);
      const config = await asLaunched(request, saved);
      const { step: stepBody, expect, engineering, ...body } = request.body ?? {};
      // AFS-177: step by step, as long as a pause may wait here.
      const step = stepAsked(stepBody, deps.stepTimeoutMinutes ?? STEP_TIMEOUT_MINUTES);
      if (step && 'error' in step)
        return reply.code(400).send({ error: 'invalid', message: step.error, field: 'step' });
      if (step) request.auditDetail = { step: step.every ? 'every step' : 'pause points' };
      // ADR-0038 §1: a debug run looks into the run's variables: rw on the flow, or operator
      // where the workspace lets operators debug (AFS-179).
      if (step?.debug) {
        const project = await getProject(deps.db, config.project);
        const access = await accessOf(deps.db, request);
        const why = project
          ? await debugRefusal(
              deps.db,
              project.workspace,
              access?.onFlow(project.workspace, project.id, config.flowFile),
              config.flowFile,
            )
          : 'The project is gone';
        if (why) return reply.code(403).send({ error: 'forbidden', message: why, field: 'step' });
      }
      // AFS-427: hosts no inventory has are rw's on the workspace; the audit names them.
      if (body.typedHosts?.hosts.length) {
        const project = await getProject(deps.db, config.project);
        const access = await accessOf(deps.db, request);
        if (
          !project ||
          !(access?.admin === true || atLeast(access?.onWorkspace(project.workspace), 'rw'))
        )
          return reply.code(403).send({
            error: 'forbidden',
            message: 'Hosts not in the inventory need read and write access to the workspace',
            field: 'typedHosts',
          });
        request.auditDetail = {
          ...request.auditDetail,
          typedHosts: body.typedHosts.hosts,
          ...(body.typedHosts.group ? { group: body.typedHosts.group } : {}),
        };
      }
      // A dev run (AFS-26) and another branch or commit are rw's.
      if (
        (body.dev ||
          (body.ref && body.ref !== config.gitRef) ||
          (body.commit && !(await namedCommit(config, body.commit)))) &&
        !(await mayManage(request, reply, config.project, config.flowFile))
      )
        return reply;
      const asked = await devRequest(config.project, body);
      if ('status' in asked) {
        const { status, ...refusal } = asked;
        return reply.code(status).send(refusal);
      }
      // AFS-426: a fresh answer of its dynamic inventory first, when asked: the run takes it.
      // AFS-429: before the form's checks, so they are of the answer the run takes.
      if (body.readInventory && config.inventoryId && !body.dev) {
        const inv = await deps.db
          .selectFrom('workspace_inventory')
          .select(['kind', 'name', 'workspace_id'])
          .where('id', '=', config.inventoryId)
          .executeTakeFirst();
        if (inv?.kind === 'dynamic') {
          const outcome = deps.inventoryReads
            ? await deps.inventoryReads.readFresh(config.inventoryId)
            : { ok: false as const, error: 'This server reads no inventories' };
          if (!outcome.ok) {
            // AFS-490: that advice only while there is an answer a launch takes.
            const last = await inventoryForLaunch(deps.db, config.inventoryId, inv.workspace_id);
            const next =
              last && !last.unread
                ? 'Launch without reading it again to run with its last good answer'
                : 'No launch can run with it until a read succeeds: correct what is wrong, then read it on its page';
            return reply.code(422).send({
              error: 'not_ready',
              message: `The inventory ${inv.name} could not be read again: ${outcome.error}. ${next}`,
              field: 'readInventory',
            });
          }
        }
      }
      // AFS-401 (ADR-0042 §6): who may not change the flow launches within its launch form.
      const hold = await formHold(request, config, asked);
      if (hold) {
        const { held } = hold;
        if ('refused' in held) return reply.code(held.refused.status).send(held.refused.body);
        asked.inputs = held.inputs;
      }
      const prepared = await prepareLaunch(deps, config, {
        ...asked,
        ...((await isProgram(deps.db, me)) ? { automatic: true } : {}),
      });
      if (!prepared.ok)
        return reply.code(refusedStatus(prepared)).send({
          error: refusedError(prepared),
          message: prepared.problems[0]?.message ?? 'The launch is not ready',
          problems: prepared.problems,
          ...(prepared.form ? { form: prepared.form } : {}),
        });
      const moved = await heldAgain(config, hold, prepared.form, asked.inputs);
      if (moved) return reply.code(moved.status).send(moved.body);
      if (await heldToScope(request, reply, config, prepared, engineering)) return reply;
      keepCounts(prepared.launch, hold);
      // AFS-436: run what the caller was shown, or nothing. A program's real run at v2 says what
      // it expects; a person's page and v1 may leave it out, and it is checked when given.
      const plan = planOf(prepared.launch, prepared.form);
      const refused = planRefusal({
        plan,
        expect,
        required:
          !!me.token &&
          prepared.launch.mode === 'real' &&
          (versionOf(request.originalUrl) === 'v2' || viaMcp(request)),
        checkAt: 'POST /api/v2/operations/<id>/check',
      });
      if (refused) return reply.code(refused.status).send(refused.body);
      // AFS-324: a step's key is its step; a pause point on no step of the flow that runs is
      // refused, naming it (the run would never pause there).
      let stepped = step;
      if (step?.points.length) {
        const steps = await stepsAt(
          deps.git,
          config.project,
          prepared.launch.commit,
          config.flowFile,
        );
        const on = steps ? pointsOnSteps(step.points, steps) : { points: step.points };
        if ('error' in on)
          return reply.code(422).send({ error: 'invalid', message: on.error, field: 'step' });
        stepped = { ...step, points: on.points };
      }
      const shown = withoutSecrets(prepared.launch, prepared.form.fields).inputs;
      // AFS-493: a run started by a run is behind what that one was launched through.
      const through = me.token?.run ? await throughOf(deps.db, me.token.run) : undefined;
      const run = await queue.enqueue(
        {
          ...prepared.launch,
          ...(body.dev ? { dev: body.dev } : {}),
          ...(stepped ? { step: stepped } : {}),
          ...(through ? { through } : {}),
        },
        shown,
        me,
        config.name,
        new Date(),
        request.idempotency,
        plan,
      );
      // AFS-232: a run launched by a run of the same project that holds its only place says why it
      // waits (the collection's `run` with wait: true fails at once with these words).
      const held = me.token?.run ? await queue.heldByLauncher(run, me.token.run) : undefined;
      if (held) request.log.warn({ run: run.id, launcher: me.token?.run }, held);
      request.log.info(
        {
          by: me.login,
          run: run.id,
          number: run.number,
          flow: run.flow.file,
          commit: run.commit.slice(0, 12),
          mode: run.mode,
          ...(step
            ? { step: step.every ? 'every step' : `${step.points.length} pause points` }
            : {}),
        },
        'Run queued',
      );
      return reply.code(201).send(held ? { ...run, heldByLauncher: held } : run);
    },
  );
}
