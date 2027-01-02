// AFS-175: actions over HTTP (ADR-0036). Who may run an action is checked here, on every route:
// the catalog's access-level hook does not know action grants, so these routes are "may run the
// action" there. A person who may not even see the workspace is told nothing is there (404).
//   GET    /api/v1/operations                                   AFS-620: every operation I may launch
//   GET    /api/v1/operations/published                         the actions I may run, my last run of each
//   GET    /api/v1/operations/published/:id                     its form: the asked inputs, what will happen
//   GET    /api/v1/operations/published/:id/hosts               the inventory's names, for a host list
//   POST   /api/v1/operations/published/:id/run                 run it with the asked values
//   GET    /api/v1/operations/published/runs/:id                how a run of an action goes, in words
//   GET    /api/v1/operations/published/runs/:id/events         the same, live (server-sent events)
//   GET|PUT|DELETE /api/v1/operations/:id/publication
//   POST   /api/v1/operations/:id/publication/grants
//   DELETE /api/v1/operations/:id/publication/grants/:grant
//   GET    /api/v1/workspaces/:id/operation-grants    for the workspace's Access tab
//   GET    /api/v1/workspaces/:id/published-operations          AFS-206: every action, with who may run it
//   GET    /api/v1/groups/:id/operation-grants        AFS-207: the actions a group may run
// AFS-176 (ADR-0037): links to actions from other systems.
//   GET    /api/v1/operations/published/:id/link?<input>=<value>  what a link gives: ready to confirm, or a form
//   GET|POST /api/v1/operations/:id/publication/tokens, DELETE …/tokens/:token   signed links
//   POST   /api/v1/operations/published/:id/run also takes `Authorization: Bearer afsl_…` (a signed link)

import type { ServerResponse } from 'node:http';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import type { RunView } from '@ansible-flow/core/protocol';
import type { LaunchField } from '@ansible-flow/core/run/launch';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { type Access, accessOf, atLeast } from '../access/grants';
import { asNow, endRefused, KEEP_ALIVE_MS, sayAlive } from '../api/streams';
import { versionOf } from '../api/versions';
import {
  approvalPlace,
  approveHolders,
  decidersOf,
  gatesOf,
  nobodyDecides,
} from '../approvals/gates';
import { changersOf, type LaunchedThrough, throughOf } from '../approvals/shapers';
import { NOBODY_DECIDES } from '../approvals/types';
import { changedKeys, sameSetting } from '../audit/changes';
import { administrator, inSession, signedIn } from '../auth/guards';
import { FailureLimiter } from '../auth/limiter';
import { preferencesOf } from '../auth/preferences';
import type { SessionUser } from '../auth/sessions';
import { onNewest, refuseChanged, WAS, type Was } from '../changedSince';
import type { LaunchConfig } from '../launch/configs';
import { flowAt, LaunchConfigs } from '../launch/configs';
import { getDevBundle } from '../launch/dev';
import { INPUT_VALUE, listInputs } from '../launch/listInputs';
import {
  factsFingerprint,
  fingerprintOf,
  planOf,
  planRefusal,
  type RunPlan,
  runnerPlan,
} from '../launch/plan';
import {
  type LaunchForm,
  type PrepareDeps,
  prepareLaunch,
  refusedError,
  refusedStatus,
  withoutSecrets,
} from '../launch/prepare';
import { withinLimit } from '../launch/reach';
import { stepDevicesWords } from '../launch/stepDevices';
import { runsWhenEmpty, valueText } from '../launch/values';
import type { NotLaunched } from '../notify/notLaunched';
import { isProgram } from '../projects/lost';
import { getProject, getWorkspace } from '../projects/store';
import type { VarIndexes } from '../projects/vars';
import type { RunHub } from '../runs/hub';
import { runResults } from '../runs/outcomes';
import { ACTIVE, type Run, type RunQueue, type RunState } from '../runs/queue';
import { everyUnused, startsGone } from './afterSave';
import { atMostOf, inventoryOf as formInventory, hostsAnswer, problemsOf } from './form';
import { unpublishedOperations } from './launchable';
import { forLauncher, pinOf } from './pinned';
import { flowSteps, progressOf, runLine } from './progress';
import { scopedHosts, scopeRefusal } from './scope';
import {
  ActionError,
  type ActionPlace,
  actionFields,
  actionGrants,
  actionTokenOf,
  actionTokens,
  checkSettings,
  createActionToken,
  enabledActions,
  fillAction,
  getAction,
  grantAction,
  grantedActions,
  groupActionGrants,
  groupSizes,
  hostsOf,
  type InventoryNames,
  looksLikeActionToken,
  mayRun,
  noteReply,
  pinAction,
  placeOf,
  removeAction,
  revokeActionToken,
  roleRunnerCount,
  runnerCount,
  setAction,
  ungrantAction,
  workspaceActionGrants,
  workspaceActions,
  workspacePeople,
} from './store';
import {
  type Action,
  type ActionCard,
  type ActionField,
  type ActionForm,
  type ActionLink,
  type ActionPlaceWords,
  type ActionSettings,
  type AtMost,
  actionEditAddress,
  EMPTY_PARAM,
  REPLY_PARAM,
  replyObject,
  SYSTEM_NAME,
} from './types';

/** "a, b or c". */
const orWords = (names: string[]) =>
  names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`;

const STATUS: Record<ActionError['code'], number> = { invalid: 400, not_found: 404, taken: 409 };
const text = (max: number, min = 0) => ({ type: 'string', minLength: min, maxLength: max });
const ID = { params: { type: 'object', properties: { id: text(64, 1) }, required: ['id'] } };
/** Where the names are read: the operation's own commit without it. */
const HOSTS_AT = {
  type: 'object',
  additionalProperties: false,
  properties: { ref: text(200, 1), commit: text(40, 7), dev: text(80, 1) },
};
const NO_ACTION = { error: 'not_found', message: 'No such published operation' };
const NO_RUN = { error: 'not_found', message: 'No such run' };
const LOOK_MS = 1000;
/** AFS-207: the same person, action and values within this long is taken for the same press. */
const TWIN_MS = 30_000;

const SETTINGS = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'summary', 'asked', 'mode'],
  properties: {
    title: text(100, 1),
    summary: text(300, 1),
    asked: {
      type: 'array',
      maxItems: 20,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'label'],
        properties: {
          name: text(200, 1),
          label: text(80, 1),
          help: text(200),
          choices: { type: 'array', maxItems: 50, items: text(200, 1) },
          group: text(200),
          // AFS-207: a host list's start value, and how many hosts it takes.
          start: text(2000),
          max: { type: 'integer', minimum: 1, maximum: 1000 },
        },
      },
    },
    mode: { type: 'string', enum: ['check', 'real'] },
    confirm: { type: 'boolean' },
    enabled: { type: 'boolean' },
    // AFS-437: retired (opening a link never runs); still taken, and ignored, from older pages.
    runOnOpen: { type: 'boolean' },
    // AFS-437: the devices any run may touch; null clears it.
    scope: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          additionalProperties: false,
          required: ['allow', 'max'],
          properties: {
            allow: { type: 'array', maxItems: 20, items: text(200, 1) },
            max: { type: 'integer', minimum: 1, maximum: 1000 },
          },
        },
      ],
    },
    // AFS-436: true: it runs the branch's newest commit; false: one commit until updated.
    follow: { type: 'boolean' },
    was: WAS,
    reply: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          additionalProperties: false,
          required: ['system', 'credential', 'when'],
          properties: {
            system: { type: 'string', enum: ['netbox', 'zabbix'] },
            credential: text(64, 1),
            when: { type: 'string', enum: ['ended', 'failed'] },
          },
        },
      ],
    },
  },
};

/** The settings as sent: a switch or the reply left out stays as it is. */
type SentSettings = Omit<ActionSettings, 'confirm' | 'enabled'> &
  Partial<Pick<ActionSettings, 'confirm' | 'enabled'>>;

/** AFS-176: a wrong signed-link token counts as a wrong attempt: it must not be guessable. */
const TOKEN_WINDOW_MS = 15 * 60_000;

/** AFS-176: the bearer token of a request, when it is a signed link's (never from a URL). */
const actionBearer = (request: FastifyRequest): string | undefined => {
  const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? '')?.[1];
  return bearer?.startsWith('afsl_') ? bearer : undefined;
};

/**
 * AFS-436: an operation as its publication runs it: in the publication's mode, and at its pinned
 * commit when it has one (else as the operation runs: its pin, or its branch's newest).
 */
const atPin = <C extends { commit?: string | undefined; mode: string }>(
  config: C,
  action: { mode: string; commit?: string | undefined },
): C => ({ ...config, mode: action.mode, ...(action.commit ? { commit: action.commit } : {}) });

/**
 * AFS-436: the commit a publication runs once its settings are kept. Following the branch is a
 * choice (`follow`); a new publication with real runs, or one turned to real runs, runs the commit
 * it was checked at; one made before pins existed keeps following until someone chooses.
 * Undefined: as it was.
 */
export function pinChoice(
  before: { mode: string; commit?: string; follow?: boolean } | undefined,
  settings: { mode: string; follow?: boolean },
  current: string,
): { commit: string | null; follow: boolean } | undefined {
  if (settings.follow === true) return { commit: null, follow: true };
  if (settings.follow === false) return { commit: before?.commit ?? current, follow: false };
  const turnsReal = settings.mode === 'real' && (!before || before.mode !== 'real');
  if (turnsReal && !before?.commit && !before?.follow) return { commit: current, follow: false };
  return undefined;
}

/**
 * AFS-481: what an operation's form shows and what a run of it takes that the runner does not
 * give: the page sends it back with the run, so a page left open while the operation, its commit
 * or its inventory changed starts nothing. A stored or start value of a secret is never in it.
 */
export function seenOf(action: Action, config: LaunchConfig, form: LaunchForm): string {
  const fields = actionFields(action, form.fields);
  const asked = new Set(fields.map((f) => f.name));
  return factsFingerprint({
    title: action.title,
    summary: action.summary,
    mode: action.mode,
    confirm: action.confirm,
    reply: action.reply,
    fields,
    fixed: form.fields
      .filter((f) => !asked.has(f.name))
      .map((f) => [f.name, f.secret ? !!f.stored : f.text]),
    commit: form.commit,
    flow: form.flow,
    inventory: form.workspaceInventory ?? form.inventory,
    limit: form.limit,
    image: form.eeImage,
    credentials: config.credentials,
    workers: config.targets?.map(({ workerName: _shown, ...t }) => t),
    lastResort: config.lastResort,
    approvals: form.approvals,
    happens: form.happens,
  });
}

export interface ActionDeps extends PrepareDeps {
  queue?: RunQueue;
  hub?: RunHub;
  vars?: VarIndexes;
  /** Told of a signed link's request that launched nothing: its caller is a program. */
  notLaunched?: (told: NotLaunched) => void;
}

/**
 * "Nora Brandt (who published this operation)", then the administrators: whom a runner asks. AFS-207:
 * never the one who reads it (`viewer`, a login): Nora is not told to ask Nora.
 */
async function whomToAsk(
  deps: ActionDeps,
  action: Action | undefined,
  viewer?: string,
): Promise<string[]> {
  const admins = await deps.db
    .selectFrom('user_account')
    .select(['name', 'login'])
    .where('is_admin', '=', 1)
    .where('disabled', '=', 0)
    .orderBy('name')
    .execute();
  // AFS-575: nor one who cannot sign in any more.
  const there =
    action?.owner && action.owner.login !== viewer
      ? await deps.db
          .selectFrom('user_account')
          .select('id')
          .where('login', '=', action.owner.login)
          .where('disabled', '=', 0)
          .executeTakeFirst()
      : undefined;
  const owner = there ? action?.owner : undefined;
  const ask = owner ? [`${owner.name} (who published this operation)`] : [];
  const names = admins
    .filter((a) => a.login !== viewer)
    .map((a) => a.name || a.login)
    .filter((n) => n !== action?.owner?.name);
  if (names.length)
    ask.push(
      `${names.length === 1 ? 'the administrator' : 'the administrators'} ${names.slice(0, 3).join(', ')}${names.length > 3 ? ' and others' : ''}`,
    );
  return ask;
}

/** AFS-207: an action's form, starting with the values of one of its runs it still asks. */
function againAddress(action: Action, run: Run): string {
  const query = new URLSearchParams();
  for (const a of action.asked)
    if (a.name in run.inputs) query.set(a.name, valueText(run.inputs[a.name]));
  const q = query.toString();
  return `/operations/${action.id}${q ? `?${q}` : ''}`;
}

/** AFS-409: the flow has an approval step, at any level. */
function hasApproval(
  nodes: readonly { type?: string; subflow?: { nodes?: unknown[] } }[],
): boolean {
  return nodes.some(
    (n) =>
      n.type === 'approval' ||
      (!!n.subflow?.nodes &&
        hasApproval(n.subflow.nodes as { type?: string; subflow?: { nodes?: unknown[] } }[])),
  );
}

export function registerActions(app: FastifyInstance, deps: ActionDeps): void {
  const { db } = deps;
  const configs = new LaunchConfigs(db, deps.git);
  /** The progress streams open now: a server that closes ends them, or it would wait for them. */
  const streams = new Set<ServerResponse>();
  app.addHook('preClose', async () => {
    for (const stream of streams) stream.end();
    streams.clear();
  });
  type WithId = { Params: { id: string } };

  const answering =
    <R extends FastifyRequest>(handler: (request: R, reply: FastifyReply) => Promise<unknown>) =>
    async (request: R, reply: FastifyReply) => {
      try {
        return await handler(request, reply);
      } catch (e) {
        if (e instanceof ActionError)
          return reply.code(STATUS[e.code]).send({
            error: e.code,
            message: e.message,
            ...(e.field ? { field: e.field } : {}),
          });
        throw e;
      }
    };

  /**
   * Refuses as the catalog does: 404 for who may not see the workspace at all, else 403. AFS-207:
   * the 403 says whom to ask.
   */
  const refuse = async (
    reply: FastifyReply,
    access: Access | undefined,
    place: ActionPlace | undefined,
    action: Action,
    viewer: string,
  ) =>
    !place || !access?.sees(place.workspace, place.project)
      ? reply.code(404).send(NO_ACTION)
      : reply.code(403).send({
          error: 'forbidden',
          message: `You may not run "${action.title}"${await askWords(action, viewer, ' to let you')}`,
        });

  /** AFS-207: ": ask Nora Brandt (who published this operation) or …<to>." for a refusal. */
  const askWords = async (action: Action, viewer: string, to = '') => {
    const ask = await whomToAsk(deps, action, viewer);
    return ask.length ? `: ask ${ask.join(' or ')}${to}.` : '.';
  };

  /** The action, its place and its configuration, when this person may run it now. */
  const runnable = async (request: FastifyRequest, reply: FastifyReply, id: string) => {
    const user = signedIn(request, reply);
    if (!user) return undefined;
    const access = await accessOf(db, request);
    const [action, place] = await Promise.all([getAction(db, id), placeOf(db, id)]);
    const scope = user.token?.workspace;
    if (!access || !action || !place || (scope && scope !== place.workspace)) {
      reply.code(404).send(NO_ACTION);
      return undefined;
    }
    const may = mayRun(access, place, await grantedActions(db, user.id));
    if (!action.enabled) {
      // AFS-207: who may run it is told it is off for now; nobody else learns it is there.
      reply.code(404).send(
        may
          ? {
              error: 'not_found',
              off: true,
              message: `"${action.title}" is switched off for now: nobody can run it until it is turned on again${await askWords(action, user.login, ' when it will be')}`,
            }
          : NO_ACTION,
      );
      return undefined;
    }
    if (!may) {
      await refuse(reply, access, place, action, user.login);
      return undefined;
    }
    const config = await configs.get(id);
    if (!config) {
      reply.code(404).send(NO_ACTION);
      return undefined;
    }
    return { user, access, action, place, config };
  };

  /** The published operations this person may run, each with their newest run of it. */
  const cardsOf = async (user: SessionUser, access: Access): Promise<ActionCard[]> => {
    const granted = await grantedActions(db, user.id);
    const scope = user.token?.workspace;
    const mine = (await enabledActions(db, true)).filter(
      (a) => (!scope || scope === a.place.workspace) && mayRun(access, a.place, granted),
    );
    // My newest run of each, one query.
    const runs = mine.length
      ? await db
          .selectFrom('run')
          .select('id')
          .where('requested_by', '=', user.id)
          .where('action_title', 'is not', null)
          .where(
            'config_id',
            'in',
            mine.map((a) => a.id),
          )
          .orderBy('created_at', 'desc')
          .limit(500)
          .execute()
      : [];
    const last = new Map<string, Run>();
    for (const { id } of runs) {
      const run = await deps.queue?.get(id);
      if (run?.operation && !last.has(run.operation.id)) last.set(run.operation.id, run);
      if (last.size === mine.length) break;
    }
    // AFS-409: starred ones, and whether a real run of each waits at an approval (its flow at
    // the commit it runs, read once per flow and commit).
    const starred = new Set((await preferencesOf(db, user.id)).favourites);
    const gated = new Map<string, Promise<boolean>>();
    const asksApproval = (place: (typeof mine)[number]['place']) => {
      if (!place.commit) return Promise.resolve(false);
      const at = `${place.project}\0${place.commit}\0${place.file}`;
      let found = gated.get(at);
      if (!found) {
        found = flowAt(deps.git, place.project, place.commit, place.file)
          .then((f) => ('doc' in f && f.doc ? hasApproval(f.doc.nodes) : false))
          .catch(() => false);
        gated.set(at, found);
      }
      return found;
    };
    const cards: ActionCard[] = [];
    for (const a of mine) {
      const run = last.get(a.id);
      // A check run passes its approvals by itself: only a real one asks.
      const approval = a.mode === 'real' && (await asksApproval(a.place));
      cards.push({
        id: a.id,
        title: a.title,
        summary: a.summary,
        mode: a.mode,
        workspace: { key: a.place.workspaceKey, name: a.place.workspaceName },
        project: { key: a.place.projectKey, name: a.place.projectName ?? a.place.projectKey },
        ...(a.place.inventory ? { inventory: a.place.inventory } : {}),
        ...(approval ? { approval: true as const } : {}),
        ...(starred.has(a.id) ? { favourite: true as const } : {}),
        ...(run ? { lastRun: runLine(run) } : {}),
        // AFS-260: a switched-off action stays on its runner's page, said to be off.
        ...(a.enabled
          ? {}
          : {
              off: `Switched off for now: nobody can run it until it is turned on again${await askWords(a, user.login, ' when it will be')}`,
            }),
      });
    }
    return cards;
  };

  app.get('/api/v1/operations/published', async (request, reply) => {
    const user = signedIn(request, reply);
    if (!user) return reply;
    const access = await accessOf(db, request);
    return access ? cardsOf(user, access) : [];
  });

  app.get('/api/v1/operations', async (request, reply) => {
    const user = signedIn(request, reply);
    if (!user) return reply;
    const access = await accessOf(db, request);
    if (!access) return [];
    const only = user.token?.workspace;
    const [cards, others] = await Promise.all([
      cardsOf(user, access),
      unpublishedOperations(
        { db, git: deps.git },
        { user: user.id, access, ...(only ? { only } : {}) },
      ),
    ]);
    return [...cards.map((c) => ({ ...c, published: true })), ...others];
  });

  type Got = NonNullable<Awaited<ReturnType<typeof runnable>>>;

  /** AFS-571: a start value of the form's own (hosts it begins with) the flow has no input for. */
  const startGone = (action: Action, form: LaunchForm): string | undefined => {
    const [name] = startsGone(action.asked, new Set(form.fields.map((f) => f.name)));
    return name === undefined
      ? undefined
      : `"${action.title}" keeps a start value for ${name}, and its flow has no such input at commit ${form.commit.slice(0, 12)}: change what it asks, on the operation's Settings`;
  };

  /** An action's form, the launch form's fields under it, and the commit it reads. */
  const formFor = async ({ action, place, config, access, user }: Got) => {
    const prepared = await prepareLaunch(deps, atPin(config, action), {}, false);
    const launchForm = prepared.form;
    const fields = launchForm ? actionFields(action, launchForm.fields) : [];
    const flow = launchForm
      ? await flowAt(deps.git, config.project, launchForm.commit, launchForm.flow.file)
      : undefined;
    const doc = flow && 'doc' in flow ? flow.doc : undefined;
    // AFS-439: what it may change in the designer's words, the same as the launch form and the
    // editor say. The approvals are said below, by name.
    const mode = action.mode === 'real' ? 'real' : 'check';
    const impact = (launchForm?.happens?.lines[mode] ?? [])
      .filter((l) => l !== 'No approval wait in a check: its approvals pass by themselves')
      .map((l) => `${l}.`);
    const happens: string[] = [
      mode === 'real' ? 'It runs for real.' : 'It runs as a check.',
      ...(impact.length
        ? impact
        : [
            mode === 'real'
              ? 'It may change the machines it runs on.'
              : 'It reports what would change, where a step supports it. Only steps set to run even in a check change anything.',
          ]),
    ];
    // AFS-463: the devices its steps reach besides the ones picked, as far as they are known now.
    if (prepared.ok)
      for (const use of withinLimit(prepared.launch.stepDevices, prepared.launch.limitedTo))
        happens.push(`It also reaches other hosts. ${stepDevicesWords(use)}.`);
    if (doc) {
      const steps = flowSteps(doc).filter((s) => s.onPath);
      if (steps.length)
        happens.push(
          `It goes through ${steps.length === 1 ? 'one step' : `${steps.length} steps`}: ${steps
            .map((s) => s.node.title || s.node.key)
            .join(', ')}.`,
        );
      // AFS-305: a check run passes its approvals by themselves: it waits for nobody.
      const approvals = steps.filter((s) => s.node.type === 'approval');
      if (action.mode !== 'real' && approvals.length)
        happens.push(
          approvals.length === 1
            ? `${approvals[0]?.node.title} passes by itself: a check run waits for nobody.`
            : `Its approvals (${approvals.map((s) => s.node.title).join(', ')}) pass by themselves: a check run waits for nobody.`,
        );
      // AFS-224: an approval with no approvers asks who holds approve: named, not guessed.
      let holders: string[] | undefined;
      for (const { node } of action.mode === 'real' ? approvals : [])
        if (node.type === 'approval') {
          const named = node.approval?.approvers ?? [];
          if (!named.length)
            holders ??= await approveHolders(db, {
              workspace: place.workspace,
              project: place.project,
              flowFile: place.file,
            });
          const who = named.length
            ? named.join(', ')
            : holders?.length
              ? orWords(holders)
              : 'an administrator';
          happens.push(`It waits at ${node.title} until ${who} decides.`);
          // AFS-571: as the launch page says it, before anyone starts a run that nobody can let on.
          const where = await approvalPlace(
            db,
            { id: place.project, workspace: place.workspace },
            place.file,
          );
          if (await nobodyDecides(db, named, where, where.selfApprove ? [] : [user.id]))
            happens.push(NOBODY_DECIDES);
        }
    }
    // AFS-176 (AFS-175's note): the values the action keeps fixed are not listed by their
    // variable names: runners do not read those. Whoever set it up answers for them.
    if (action.reply)
      happens.push(
        `When it was started from a ${SYSTEM_NAME[action.reply.system]} link, ${SYSTEM_NAME[action.reply.system]} is told how it ended${action.reply.when === 'failed' ? ', if it did not go well' : ''}.`,
      );
    const asked = new Set(fields.map((f) => f.name));
    const lost = launchForm && startGone(action, launchForm);
    const problems = [
      ...(lost ? [{ field: undefined, message: lost }] : []),
      ...(prepared.ok ? [] : prepared.problems),
    ];
    const blocking = problems.find((p) => !p.field || !asked.has(p.field));
    const kept = launchForm?.workspaceInventory;
    const inventory = kept ? `${kept.name}, version ${kept.version}` : launchForm?.inventory;
    const form: ActionForm = {
      id: action.id,
      title: action.title,
      summary: action.summary,
      mode: action.mode,
      confirm: action.confirm,
      fields,
      happens,
      ask: await whomToAsk(deps, action, user.login),
      // Only what the runner cannot fix: an empty asked input is the form's to fill.
      ...(!launchForm || blocking
        ? {
            blocked: `It cannot run now: ${(blocking ?? problems[0])?.message ?? 'the flow cannot be read'}`,
          }
        : {}),
      ...(atLeast(access.onFlow(place.workspace, place.project, place.file), 'ro')
        ? {
            operationPage: `/w/${place.workspaceKey}/${place.projectKey}/launch/${place.config}`,
            // AFS-481: to say what moved; a runner who may not read the flow is not told these.
            ...(launchForm ? { commit: launchForm.commit } : {}),
            ...(inventory ? { inventory } : {}),
          }
        : {}),
      ...(atLeast(access.onWorkspace(place.workspace), 'rw')
        ? { editPage: actionEditAddress(place.config) }
        : {}),
      ...(action.reply ? { replies: action.reply.system } : {}),
      ...(launchForm?.commitsLost ? { commitsLost: launchForm.commitsLost } : {}),
      ...(launchForm ? { seen: seenOf(action, config, launchForm) } : {}),
    };
    return { form, fields, launchForm };
  };

  /**
   * AFS-207: the inventory a host list's value is checked against, read at a commit (AFS-176:
   * a group narrows to its hosts). Undefined when it cannot be read.
   */
  const inventoryOf = (config: LaunchConfig, form: LaunchForm | undefined) =>
    formInventory(deps, config, form);

  /** AFS-207: how many hosts each host list's value names, when the inventory says. */
  const countsOf = (
    fields: readonly ActionField[],
    values: Record<string, string>,
    inventory: InventoryNames | undefined,
  ): Record<string, number> | undefined => {
    if (!inventory || inventory.dynamic || inventory.cut) return undefined;
    const counts: Record<string, number> = {};
    for (const f of fields)
      if (f.type === 'host_list' && values[f.name]?.trim()) {
        const got = hostsOf(values[f.name] as string, inventory);
        if (!got.patterns.length) counts[f.name] = got.hosts.length + got.unknown.length;
      }
    return counts;
  };

  app.get<WithId>('/api/v1/operations/published/:id', { schema: ID }, async (request, reply) => {
    const got = await runnable(request, reply, request.params.id);
    if (!got) return reply;
    return (await formFor(got)).form;
  });

  // AFS-176: what a link to an action gives. A GET only reads: nothing runs from here.
  app.get<WithId & { Querystring: Record<string, string | string[]> }>(
    '/api/v1/operations/published/:id/link',
    { schema: ID },
    async (request, reply) => {
      const got = await runnable(request, reply, request.params.id);
      if (!got) return reply;
      const { form, fields, launchForm } = await formFor(got);
      const given: Record<string, string> = {};
      let refused: string | undefined;
      let replyText: string | undefined;
      const emptied = request.query?.[EMPTY_PARAM];
      if (typeof emptied === 'string')
        for (const name of emptied.split(',').filter(Boolean)) {
          const field = fields.find((f) => f.name === name);
          // A number, or yes or no, has no empty value: it runs with its start value, as on the form.
          given[name] = (field && runsWhenEmpty(field, '')) ?? '';
        }
      for (const [name, value] of Object.entries(request.query ?? {})) {
        if (Array.isArray(value)) {
          refused ??= `This link gives ${name.slice(0, 60)} more than once: it is not clear which to use. Ask whoever made the link to fix it.`;
          continue;
        }
        if (name === REPLY_PARAM) replyText = value;
        else if (name === EMPTY_PARAM) continue;
        // AFS-260: an empty value (NetBox's for a device without an address) gives nothing:
        // the input keeps its start value and, when required, the form asks for it.
        else if (value.trim()) {
          if (Object.hasOwn(given, name))
            refused ??= `This link gives ${name.slice(0, 60)} a value and says that it is empty: it is not clear which to use. Ask whoever made the link to fix it.`;
          else given[name] = value;
        } else if (!fields.some((f) => f.name === name)) given[name] = value;
      }
      const unknown = Object.keys(given).find((n) => !fields.some((f) => f.name === n));
      if (unknown)
        refused ??= `This link gives a value for ${unknown.slice(0, 60)}, which "${form.title}" does not ask for. Ask whoever made the link to fix it.`;
      const values = Object.fromEntries(
        fields.map((f) => [f.name, (given[f.name] ?? f.text).trim()]),
      );
      const inventory = fields.some((f) => f.type === 'host_list')
        ? await inventoryOf(got.config, launchForm)
        : undefined;
      const problems = refused ? [] : problemsOf(fields, values, inventory);
      const counts = countsOf(fields, values, inventory);
      const missing = fields.filter((f) => f.required && !values[f.name]).map((f) => f.name);
      let replyTo: string | undefined;
      let replyNote: string | undefined;
      const system = got.action.reply?.system;
      if (system && replyText !== undefined) {
        if (replyObject(system, replyText)) replyTo = replyText.trim();
        else
          replyNote = `The link does not say a ${SYSTEM_NAME[system]} ${system === 'netbox' ? 'object' : 'problem'} to tell: how it ends is not written back.`;
      }
      const link: ActionLink = {
        form,
        values,
        given: Object.keys(given),
        missing,
        problems,
        ready: !refused && !form.blocked && !missing.length && !problems.length,
        ...(refused ? { refused } : {}),
        ...(replyTo ? { reply: replyTo } : {}),
        ...(replyNote ? { replyNote } : {}),
        ...(counts && Object.keys(counts).length ? { counts } : {}),
      };
      return link;
    },
  );

  /**
   * AFS-401 (ADR-0042 §5): the same names for the Launch tab of any configuration: the host
   * picker is not the card view's alone. Who may not change the flow reads what a runner of its
   * launch form would. A branch, commit or kept draft: the names as the form there has them, for
   * who may launch there (rw on the flow).
   */
  app.get<WithId & { Querystring: { ref?: string; commit?: string; dev?: string } }>(
    '/api/v1/operations/:id/hosts',
    { schema: { ...ID, querystring: HOSTS_AT } },
    async (request, reply) => {
      // operator on its flow: checked before.
      if (!signedIn(request, reply)) return reply;
      const config = await configs.get(request.params.id);
      if (!config)
        return reply.code(404).send({ error: 'not_found', message: 'No such operation' });
      const { ref, commit, dev } = request.query;
      const [action, place, access] = await Promise.all([
        getAction(db, config.id),
        placeOf(db, config.id),
        accessOf(db, request),
      ]);
      const full =
        !!access &&
        !!place &&
        (access.admin || atLeast(access.onFlow(place.workspace, place.project, place.file), 'rw'));
      const named = !!commit && !ref && !dev && commit === pinOf(action);
      if ((ref || commit || dev) && !full && !named)
        return reply.code(403).send({
          error: 'forbidden',
          message: 'Another branch or commit needs read and write on this flow',
        });
      const bundle = dev ? await getDevBundle(db, dev) : undefined;
      if (dev && bundle?.project !== config.project)
        return reply
          .code(404)
          .send({ error: 'not_found', message: 'No such dev bundle', field: 'dev' });
      const at = bundle
        ? { commit: bundle.commit, ...(bundle.flowFile ? { flowFile: bundle.flowFile } : {}) }
        : { ...(ref ? { ref } : {}), ...(commit ? { commit } : {}) };
      const prepared = await prepareLaunch(deps, forLauncher(config, action, full), at, false);
      const answer = await hostsAnswer(
        deps,
        config,
        prepared.form,
        action?.enabled ? action : undefined,
        !full,
      );
      return scopedHosts(deps, config, prepared.form, answer, !full);
    },
  );

  app.get<WithId>(
    '/api/v1/operations/published/:id/hosts',
    { schema: ID },
    async (request, reply) => {
      const got = await runnable(request, reply, request.params.id);
      if (!got) return reply;
      const { config, action } = got;
      const prepared = await prepareLaunch(deps, atPin(config, action), {}, false);
      const answer = await hostsAnswer(deps, config, prepared.form, action, true);
      return scopedHosts(deps, config, prepared.form, answer, true);
    },
  );

  const queue = deps.queue;
  if (queue) {
    const wrongTokens = new FailureLimiter({ max: 20, windowMs: TOKEN_WINDOW_MS });

    /**
     * AFS-176: a signed link: a system with no person runs one action with its token, as whoever
     * made it. The request then acts as them for this route only, and says so in the audit log.
     * Undefined when it answered (a token that is not one, or its maker can no longer sign in).
     */
    const signedLink = async (
      request: FastifyRequest,
      reply: FastifyReply,
      id: string,
      token: string,
    ): Promise<{ name: string; at: string } | undefined> => {
      const address = `ip:${request.ip}`;
      // AFS-473: refused for the address only once the token proved wrong: one bad link behind a
      // shared address must not stop the good ones.
      const tooMany = () => {
        const wait = wrongTokens.retryAfter(address);
        if (wait <= 0) return false;
        reply
          .code(429)
          .header('retry-after', String(wait))
          .send({ error: 'too_many_attempts', message: 'Too many wrong tokens: try again later' });
        return true;
      };
      const found = looksLikeActionToken(token) ? await actionTokenOf(db, id, token) : undefined;
      const maker = found
        ? await db
            .selectFrom('user_account')
            .select(['id', 'login', 'name', 'is_admin', 'disabled'])
            .where('id', '=', found.by)
            .executeTakeFirst()
        : undefined;
      if (found && maker?.disabled === 1)
        deps.notLaunched?.({ link: found.id, why: `${maker.login}, who made it, is disabled` });
      if (!found || !maker || maker.disabled === 1) {
        if (tooMany()) return undefined;
        wrongTokens.fail(address);
        reply.code(401).send({
          error: 'unauthorized',
          message: 'This signed link is not valid for this operation, or was revoked',
        });
        return undefined;
      }
      const place = await placeOf(db, id);
      request.user = {
        session: `action-token:${found.id}`,
        id: maker.id,
        login: maker.login,
        name: maker.name,
        admin: maker.is_admin === 1,
        token: {
          id: found.id,
          name: `signed link ${found.name}`,
          readOnly: false,
          ...(place ? { workspace: place.workspace } : {}),
        },
      };
      request.auditDetail = { ...request.auditDetail, via: 'signed link' };
      return { name: found.name, at: found.at };
    };

    type RunBody = {
      inputs?: Record<string, string>;
      reply?: string;
      link?: boolean;
      again?: boolean;
      devices?: string[];
      expect?: string;
      seen?: string;
    };

    /** JSON with its keys sorted: two inputs that say the same compare the same. */
    const canonical = (value: unknown): string =>
      JSON.stringify(value, (_, v: unknown) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(
              Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
            )
          : v,
      );

    /**
     * AFS-207: the run this person started of this action with the same values a moment ago: a
     * page opened again (browser Back to a link that runs as it opens, a second press) must not
     * repeat a change on the devices. The same values for another object to tell (a second Zabbix
     * problem) are another run.
     */
    const twinOf = async (
      by: string,
      config: string,
      shown: Record<string, unknown>,
      replyTo: string | undefined,
      devices: string[] | undefined,
    ) => {
      const since = new Date(Date.now() - TWIN_MS).toISOString();
      const rows = await db
        .selectFrom('run')
        .leftJoin('launch_reply', 'launch_reply.run_id', 'run.id')
        .select([
          'run.id',
          'run.number',
          'run.created_at',
          'run.inputs_shown_json',
          'run.plan_json',
          'launch_reply.object',
        ])
        .where('run.requested_by', '=', by)
        .where('run.config_id', '=', config)
        .where('run.action_title', 'is not', null)
        .where('run.created_at', '>=', since)
        .orderBy('run.created_at', 'desc')
        .limit(20)
        .execute();
      const same = canonical(shown);
      return rows.find((r) => {
        if ((r.object ?? undefined) !== replyTo) return false;
        try {
          // A run held to other devices is not this one.
          const plan = r.plan_json ? (JSON.parse(r.plan_json) as RunPlan) : undefined;
          if (plan && canonical(plan.devices ?? []) !== canonical(devices ?? [])) return false;
          return canonical(JSON.parse(r.inputs_shown_json)) === same;
        } catch {
          return false;
        }
      });
    };
    /**
     * Everything a run of a published operation settles before it starts (who, the values asked,
     * the hosts, the launch's checks): the run and its check share it. Undefined when it has
     * answered already (a refusal).
     */
    const settleRun = async (
      request: FastifyRequest<WithId & { Body: RunBody }>,
      reply: FastifyReply,
    ) => {
      // AFS-176: no session and no person's token: a signed link's, in the header only.
      const bearer = request.user ? undefined : actionBearer(request);
      const signed = bearer
        ? await signedLink(request, reply, request.params.id, bearer)
        : undefined;
      if (bearer && !signed) return undefined;
      const got = await runnable(request, reply, request.params.id);
      if (!got) return undefined;
      const { user, action, config } = got;
      const settled = atPin(config, action);
      let at = await prepareLaunch(deps, settled, {}, false);
      // Its source may be back since it was last read.
      if (!at.form) at = await prepareLaunch(deps, settled, {});
      if (!at.form)
        return void reply.code(422).send({
          error: 'not_ready',
          message: `It cannot run now: ${at.ok ? '' : (at.problems[0]?.message ?? 'the flow cannot be read')}`,
        });
      // AFS-481: a page sends what it showed. Moved since (looked at before the values, which may
      // not fit the form as it is now): nothing runs, and the page is given the form to show.
      const moved = async (form: LaunchForm) => {
        const seen = request.body?.seen;
        if (!seen || seen === seenOf(action, settled, form)) return false;
        reply.code(409).send({
          error: 'operation_changed',
          message: `"${action.title}" changed since this page showed it, so nothing ran. It runs ${action.mode === 'real' ? 'for real' : 'as a check'} now: look at it again, then press Run`,
          form: (await formFor(got)).form,
        });
        return true;
      };
      if (await moved(at.form)) return undefined;
      const lost = startGone(action, at.form);
      if (lost) return void reply.code(422).send({ error: 'not_ready', message: lost });
      const fields = actionFields(action, at.form.fields);
      const filled = fillAction(fields, request.body?.inputs ?? {});
      if ('error' in filled)
        return void reply
          .code(400)
          .send({ error: 'invalid', message: filled.error, field: filled.field });
      const label = (name: string) => fields.find((f) => f.name === name)?.label ?? name;
      if (filled.missing.length)
        return void reply.code(422).send({
          error: 'not_ready',
          message: `${label(filled.missing[0] as string)} is needed`,
          problems: filled.missing.map((name) => ({
            field: name,
            message: `${label(name)} is needed`,
          })),
        });
      // AFS-176: a host list narrowed to a group takes only that group's hosts. AFS-207: and
      // only names of the inventory, as many hosts as the action takes.
      let atMost: AtMost[] | undefined;
      if (fields.some((f) => f.type === 'host_list')) {
        const inventory = await inventoryOf(config, at.form);
        if (!inventory && fields.some((f) => f.group || f.max))
          return void reply.code(422).send({
            error: 'not_ready',
            message: 'The inventory cannot be read now: try again in a moment',
          });
        const wrong = problemsOf(fields, filled.texts, inventory).filter((p) =>
          fields.some((f) => f.name === p.field && f.type === 'host_list'),
        );
        if (wrong[0])
          return void reply.code(400).send({ error: 'invalid', ...wrong[0], problems: wrong });
        atMost = atMostOf(fields, filled.texts, inventory);
      }
      const system = action.reply?.system;
      const replyTo = request.body?.reply?.trim();
      if (replyTo && system && !replyObject(system, replyTo))
        return void reply.code(400).send({
          error: 'invalid',
          field: 'reply',
          message: `reply is a ${SYSTEM_NAME[system]} ${system === 'netbox' ? 'object (dcim.device:1)' : 'event (event:2048)'}`,
        });
      const devices = request.body?.devices;
      const prepared = await prepareLaunch(deps, settled, {
        mode: action.mode,
        inputs: filled.texts,
        ...(devices ? { devices } : {}),
        // AFS-422: a signed link has nobody to confirm the devices: a partial pick is refused.
        ...(signed ? { unattended: true } : {}),
        ...(signed || (await isProgram(deps.db, user)) ? { automatic: true } : {}),
      });
      // The repository was looked at again just now: its newest commit may be another.
      if (prepared.form && (await moved(prepared.form))) return undefined;
      if (!prepared.ok)
        return void reply.code(refusedStatus(prepared)).send({
          error: refusedError(prepared),
          message: prepared.problems[0]?.message ?? 'It cannot run now',
          problems: prepared.problems.map((p) => ({
            ...p,
            // A problem with a value the action asks, in its words.
            ...(p.field && fields.some((f) => f.name === p.field)
              ? { message: p.message.replace(p.field, label(p.field)) }
              : {}),
          })),
        });
      // AFS-437: the devices it resolved to, held to the publication's scope: no answer of the
      // runner, no confirmation and no link reaches past it.
      const outside = await scopeRefusal(deps, settled, prepared);
      if (outside) return void reply.code(outside.status).send(outside.body);
      if (atMost) prepared.launch.atMost = atMost;
      return { user, action, config, prepared, signed, replyTo, system };
    };
    const runSchema = {
      preValidation: listInputs,
      schema: {
        ...ID,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            inputs: {
              type: 'object',
              maxProperties: 50,
              additionalProperties: INPUT_VALUE(10_000),
            },
            // AFS-176: where the result goes back (a link's _reply), and that it came by a link.
            reply: text(200, 1),
            link: { type: 'boolean' },
            // AFS-207: run again although the same values ran a moment ago.
            again: { type: 'boolean' },
            // The devices the run is held to, or confirmed ones (AFS-422).
            devices: { type: 'array', maxItems: 10_000, items: text(255, 1) },
            // AFS-436: the fingerprint of the plan the runner was shown (`check`).
            expect: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' },
            // AFS-481: the fingerprint of the form the page showed (`seen` of the form).
            seen: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' },
          },
        },
      },
    };

    /**
     * AFS-436: what a run with these values would run, as its runner may see it, and the
     * fingerprint to send with the run. Nothing runs.
     */
    app.post<WithId & { Body: RunBody }>(
      '/api/v1/operations/published/:id/check',
      runSchema,
      async (request, reply) => {
        const got = await settleRun(request, reply);
        if (!got) return reply;
        const plan = planOf(got.prepared.launch, got.prepared.form);
        return { plan: runnerPlan(plan), expect: fingerprintOf(plan) };
      },
    );
    /** AFS-572: a refused signed link is told to people too, not to its caller only. */
    const linkRefused = async (request: FastifyRequest, reply: FastifyReply, payload: unknown) => {
      const link = /^action-token:(.+)$/.exec(request.user?.session ?? '')?.[1];
      if (!link || reply.statusCode < 400 || !deps.notLaunched) return payload;
      let said: { error?: string; message?: string; field?: string } = {};
      try {
        said = JSON.parse(String(payload));
      } catch {}
      deps.notLaunched({
        link,
        why: said.message ?? `The server answered ${reply.statusCode}`,
        // A wrong value differs from call to call: the field it is wrong in is the reason.
        ...(reply.statusCode === 400 ? { cause: `${said.error} ${said.field ?? ''}` } : {}),
      });
      return payload;
    };
    app.post<WithId & { Body: RunBody }>(
      '/api/v1/operations/published/:id/run',
      { ...runSchema, onSend: linkRefused },
      async (request, reply) => {
        const got = await settleRun(request, reply);
        if (!got) return reply;
        const { user, action, config, prepared, signed, replyTo, system } = got;
        // AFS-481: a person's page says what it showed; one opened before the server knew this
        // may show a check that is a real run now. A signed link has no page: its publication says.
        if (
          !signed &&
          !request.user?.token &&
          prepared.launch.mode === 'real' &&
          !request.body?.seen &&
          !request.body?.expect
        )
          return reply.code(428).send({
            error: 'page_outdated',
            message: `Nothing ran: this page is out of date and does not say what it showed. "${action.title}" runs for real: reload the page, look at it again, then press Run`,
          });
        // AFS-436: run only what the runner was shown. A person's token at /api/v2 says what it
        // expects for a real run; a signed link runs what its publication allows.
        const plan = planOf(prepared.launch, prepared.form);
        const refused = planRefusal({
          plan,
          expect: request.body?.expect,
          // AFS-468: a link acts with a token of its own, and nobody is there to look at a plan:
          // it runs what its publication holds it to (mode, commit, scope, inputs).
          required:
            !signed &&
            !!request.user?.token &&
            prepared.launch.mode === 'real' &&
            versionOf(request.originalUrl) === 'v2',
          checkAt: 'POST /api/v2/operations/published/<id>/check',
          shown: runnerPlan(plan),
        });
        if (refused) return reply.code(refused.status).send(refused.body);
        const shown = withoutSecrets(prepared.launch, prepared.form.fields).inputs;
        // AFS-207: a system with a signed link keeps its own count of what it started.
        const twin =
          signed || request.body?.again
            ? undefined
            : await twinOf(
                user.id,
                config.id,
                shown,
                replyTo && system ? replyTo : undefined,
                plan.devices,
              );
        if (twin) {
          const seconds = Math.max(
            1,
            Math.round((Date.now() - Date.parse(twin.created_at)) / 1000),
          );
          return reply.code(409).send({
            error: 'duplicate',
            message: `You started "${action.title}" with the same values ${seconds} s ago (run #${twin.number})`,
            run: { id: twin.id, number: twin.number, progress: `/operations/runs/${twin.id}` },
          });
        }
        // AFS-493: a signed link runs as whoever made it: who changed the operation since is kept
        // with the run, and that the values are its holder's. A run's own token starts one for
        // what launched that run.
        const parent = request.user?.token?.run;
        const through: LaunchedThrough | undefined = signed
          ? {
              signedLink: signed.name,
              changedBy: await changersOf(db, { operation: config.id, since: signed.at }, user.id),
            }
          : parent
            ? await throughOf(db, parent)
            : undefined;
        const run = await queue.enqueue(
          { ...prepared.launch, published: action.title, ...(through ? { through } : {}) },
          shown,
          user,
          config.name,
          new Date(),
          request.idempotency,
          plan,
        );
        if (replyTo && system)
          await noteReply(db, { run: run.id, config: config.id, system, object: replyTo });
        request.auditDetail = {
          ...request.auditDetail,
          run: run.id,
          mode: run.mode,
          ...(request.body?.link && !signed ? { via: 'link' } : {}),
          ...(replyTo && system ? { reply: `${system} ${replyTo}` } : {}),
        };
        request.log.info(
          {
            by: user.login,
            published: action.title,
            run: run.id,
            number: run.number,
            ...(signed ? { via: 'signed link' } : {}),
          },
          'Published operation run',
        );
        return reply.code(201).send({
          id: run.id,
          number: run.number,
          state: run.state,
          progress: `/operations/runs/${run.id}`,
        });
      },
    );

    /** What this person may follow of a run, by the request's rights: undefined is not found. */
    const follow = async (request: FastifyRequest, user: SessionUser, id: string) => {
      const run = await queue.get(id);
      const access = await accessOf(db, request);
      const project = run && (await getProject(db, run.project));
      if (!run?.published || !run.operation || !project || !access) return undefined;
      const scope = user.token?.workspace;
      const place = {
        config: run.operation.id,
        workspace: project.workspace,
        project: project.id,
        file: run.flow.file,
      };
      const seesRun = !!access.onFlow(place.workspace, place.project, place.file);
      const action = await getAction(db, run.operation.id);
      const runs = !!action && mayRun(access, place, await grantedActions(db, user.id));
      // AFS-176 (AFS-175's note): who may only run the action follows the runs they started;
      // who sees the flow's runs (ro or more) follows them all. AFS-207: one's own runs stay
      // one's own record after the grant is taken back, or the action or configuration is gone.
      const mine = run.requestedBy.id === user.id;
      if ((scope && scope !== project.workspace) || (!seesRun && !mine)) return undefined;
      return { user, run, access, action, place, seesRun, runs };
    };
    /** The same for a request, answered when there is none. */
    const followable = async (request: FastifyRequest, reply: FastifyReply, id: string) => {
      const user = signedIn(request, reply);
      if (!user) return undefined;
      const got = await follow(request, user, id);
      if (!got) reply.code(404).send(NO_RUN);
      return got;
    };

    const progress = async (got: NonNullable<Awaited<ReturnType<typeof followable>>>) => {
      const { run, action, place } = got;
      const [gates, flow] = await Promise.all([
        gatesOf(db, run.id),
        flowAt(deps.git, run.project, run.commit, run.flow.file).catch(() => undefined),
      ]);
      const doc: FlowDocument | undefined = flow && 'doc' in flow ? flow.doc : undefined;
      const view = (deps.hub?.live(run.id) ?? (await queue.view(run.id))) as RunView | undefined;
      const waiting = gates.find((g) => g.status === 'waiting');
      const deciders = waiting
        ? await decidersOf(
            db,
            waiting,
            { workspace: place.workspace, project: place.project, flowFile: place.file },
            [run.requestedBy, ...(run.changedBy ?? [])],
          )
        : [];
      const by = await db
        .selectFrom('user_account')
        .select(['name', 'login'])
        .where('id', '=', run.requestedBy.id)
        .executeTakeFirst();
      // AFS-146: a failed run decided against reads as that.
      const against = gates.find((g) => g.status === 'rejected' || g.status === 'timed out');
      const named: Run =
        run.state === 'failed' && against
          ? { ...run, decidedAgainst: against.status as 'rejected' | 'timed out' }
          : run;
      const said = progressOf({
        run: named,
        ...(doc ? { doc } : {}),
        ...(view ? { view } : {}),
        gates,
        deciders,
        ...(action ? { action } : {}),
        startedBy: by?.name || by?.login || run.requestedBy.login,
        ask: await whomToAsk(deps, action, got.user.login),
        ...(got.seesRun ? { runPage: `/runs/${run.id}` } : {}),
        // AFS-207: again with the same values (the form starts with them; nothing runs by itself).
        ...(got.runs && action?.enabled ? { again: againAddress(action, run) } : {}),
      });
      // AFS-213: who runs an action reads how each host went, as the run page says it.
      const results = await runResults({ git: deps.git, queue }, run, view).catch(() => undefined);
      const lines = results?.lines;
      return lines?.length
        ? {
            ...said,
            hosts: lines.slice(0, 200),
            ...(lines.length > 200 ? { hostsMore: lines.length - 200 } : {}),
            // AFS-407: and where they all ended, counted once each.
            ...(results ? { counts: results.counts } : {}),
          }
        : said;
    };

    /**
     * AFS-411: where any run is now, for the Report's status block: the step it runs of how many,
     * its devices, the approval it waits at (who, since, until when, where nobody deciding sends
     * it). The same words as the run-only progress page, from the same reading.
     */
    app.get<WithId>('/api/v1/runs/:id/status', { schema: ID }, async (request, reply) => {
      // ro on the run's flow: checked before (api/catalog.ts).
      if (!signedIn(request, reply)) return reply;
      const run = await queue.get(request.params.id);
      const project = run && (await getProject(db, run.project));
      if (!run || !project) return reply.code(404).send(NO_RUN);
      const [gates, flow] = await Promise.all([
        gatesOf(db, run.id),
        flowAt(deps.git, run.project, run.commit, run.flow.file).catch(() => undefined),
      ]);
      const doc: FlowDocument | undefined = flow && 'doc' in flow ? flow.doc : undefined;
      const view = (deps.hub?.live(run.id) ?? (await queue.view(run.id))) as RunView | undefined;
      const waiting = gates.find((g) => g.status === 'waiting');
      const deciders = waiting
        ? await decidersOf(
            db,
            waiting,
            { workspace: project.workspace, project: project.id, flowFile: run.flow.file },
            [run.requestedBy, ...(run.changedBy ?? [])],
          )
        : [];
      const said = progressOf({
        run,
        ...(doc ? { doc } : {}),
        ...(view ? { view } : {}),
        gates,
        deciders,
        startedBy: run.requestedBy.login,
        ask: [],
      });
      return {
        state: run.state,
        ...(said.stepAt ? { stepAt: said.stepAt } : {}),
        ...(said.devices ? { devices: said.devices } : {}),
        ...(said.waiting ? { waiting: { ...said.waiting, gate: waiting?.node.id } } : {}),
      };
    });

    app.get<WithId>(
      '/api/v1/operations/published/runs/:id',
      { schema: ID },
      async (request, reply) => {
        const got = await followable(request, reply, request.params.id);
        if (!got) return reply;
        return progress(got);
      },
    );

    app.get<WithId>(
      '/api/v1/operations/published/runs/:id/events',
      { schema: ID },
      async (request, reply) => {
        const got = await followable(request, reply, request.params.id);
        if (!got) return reply;
        const id = got.run.id;
        reply.hijack();
        const raw = reply.raw;
        raw.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        let open = true;
        let last = '';
        let looked = Date.now();
        const send = async () => {
          if (!open) return;
          if (!(await queue.get(id))) return;
          // AFS-461: said by what the person may see now, not when the stream opened: their grant
          // on the flow or the operation may be gone since.
          const asked = await asNow(db, request);
          const may = asked?.user && (await follow(asked, asked.user, id));
          if (!open) return;
          if (!may) {
            stop();
            endRefused(raw, !!asked);
            return;
          }
          const { run } = may;
          const now = await progress(may);
          looked = Date.now();
          const said = JSON.stringify(now);
          if (said !== last && open) {
            last = said;
            raw.write(`event: progress\ndata: ${said}\n\n`);
          }
          if (!ACTIVE.includes(run.state as RunState)) {
            raw.write(`event: end\ndata: ${JSON.stringify({ state: run.state })}\n\n`);
            stop();
            raw.end();
          }
        };
        let unsubscribe: (() => void) | undefined;
        let looking: NodeJS.Timeout | undefined;
        let alive: NodeJS.Timeout | undefined;
        let pending: NodeJS.Timeout | undefined;
        const stop = () => {
          open = false;
          unsubscribe?.();
          clearInterval(looking);
          clearInterval(alive);
          clearTimeout(pending);
        };
        raw.on('close', stop);
        streams.add(raw);
        raw.on('close', () => streams.delete(raw));
        await send().catch(() => undefined);
        if (!open) return reply;
        // The view comes about twice a second: said again at most once a second.
        unsubscribe = deps.hub?.subscribe(id, (news) => {
          if (news.kind === 'output' || pending) return;
          pending = setTimeout(() => {
            pending = undefined;
            void send().catch(() => undefined);
          }, 500);
        });
        looking = setInterval(() => void send().catch(() => undefined), LOOK_MS * 2);
        alive = setInterval(() => {
          if (open) sayAlive(raw, looked);
        }, KEEP_ALIVE_MS);
        return reply;
      },
    );
  }

  // --- an action's settings and grants, on its operation

  const configPlace = async (reply: FastifyReply, id: string) => {
    const place = await placeOf(db, id);
    if (!place) reply.code(404).send({ error: 'not_found', message: 'No such operation' });
    return place;
  };

  app.get<WithId>('/api/v1/operations/:id/publication', { schema: ID }, async (request, reply) => {
    if (!signedIn(request, reply)) return reply;
    const place = await configPlace(reply, request.params.id);
    if (!place) return reply;
    const action = await getAction(db, place.config);
    const access = await accessOf(db, request);
    const manage = !!access && atLeast(access.onWorkspace(place.workspace), 'rw');
    // AFS-201: where it is, for its own page: to who may see the flow it runs.
    const sees =
      !!access && atLeast(access.onFlow(place.workspace, place.project, place.file), 'ro');
    const where: ActionPlaceWords = {
      workspaceKey: place.workspaceKey,
      workspaceName: place.workspaceName,
      projectKey: place.projectKey,
      operationName: place.configName,
      flowFile: place.file,
    };
    return {
      publication: action ?? null,
      ...(sees ? { place: where } : {}),
      // Who may run it: for who may change it (people's names are theirs to know).
      ...(manage ? { grants: await actionGrants(db, place.config) } : {}),
      // AFS-206: whom they may give it to: the people and groups of the workspace (anyone, for
      // an administrator, who picks from the server's people on the form).
      ...(manage ? { people: await workspacePeople(db, place.workspace) } : {}),
      // AFS-176: its signed links, by name (never the tokens).
      ...(manage && action ? { tokens: await actionTokens(db, place.config) } : {}),
      // AFS-413: what it runs and who may run it, said where it is published.
      ...(manage ? { standing: await standingOf(place, action) } : {}),
      mayManage: manage,
    };
  });

  /**
   * AFS-413: the commit an operation runs (a pin, or its branch's newest), whether the flow has
   * changes not saved yet (a draft, which no run reads), and how many people may run it.
   */
  const standingOf = async (
    place: NonNullable<Awaited<ReturnType<typeof placeOf>>>,
    action?: Action,
  ) => {
    // AFS-436: the commit its publication runs, when pinned.
    const pin = action?.commit;
    const config = await configs.get(place.config);
    const project = await getProject(db, place.project);
    const branch = config?.gitRef ?? project?.gitRef ?? '';
    const now =
      (pin ?? config?.commit)
        ? undefined
        : await deps.git.resolve(place.project, branch).catch(() => undefined);
    const draft = await db
      .selectFrom('flow_draft')
      .select('revision')
      .where('project_id', '=', place.project)
      .where('file', '=', place.file)
      .executeTakeFirst();
    // AFS-575: fields it asks for that the flow it runs does not take.
    const inputs = action && config ? await inputsAt(config, action) : undefined;
    const gone = action && inputs?.fields ? goneOf(action, inputs.fields) : [];
    return {
      ...(gone.length ? { gone } : {}),
      ...((pin ?? config?.commit)
        ? { pinned: (pin ?? config?.commit) as string }
        : { branch, ...(now ? { commit: now } : {}) }),
      ...(draft && draft.revision > 0 ? { unsaved: true } : {}),
      runners: await runnerCount(db, place.config),
      // AFS-448: who runs it through their role is said apart from who is given it here.
      byRole: await roleRunnerCount(db, place.config, place),
    };
  };

  app.put<WithId & { Body: SentSettings & { was?: Was } }>(
    '/api/v1/operations/:id/publication',
    { schema: { ...ID, body: SETTINGS } },
    answering(async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const { was, ...given } = request.body;
      const found = await configs.get(request.params.id);
      if (!found) return reply.code(404).send({ error: 'not_found', message: 'No such operation' });
      // Read, checked and written again when someone else saved it meanwhile.
      return onNewest(() => publish(request, found, given, me, was));
    }),
  );

  const publish = async (
    request: FastifyRequest,
    config: LaunchConfig,
    given: SentSettings,
    me: { id: string; login: string },
    was?: Was,
  ): Promise<Action> => {
    const before = await getAction(db, config.id);
    refuseChanged(
      "The operation's form",
      was,
      before,
      Object.keys(SETTINGS.properties).filter((k) => k !== 'was'),
      undefined,
      given,
    );
    // AFS-575: what is not sent stays as it is, as the scope and the pin do: a client that did
    // not know of a switch turned an operation that was off on again.
    const sent: ActionSettings = {
      confirm: before?.confirm ?? false,
      enabled: before?.enabled ?? true,
      ...(before?.reply ? { reply: before.reply } : {}),
      ...given,
    };
    // AFS-572: only turned off, it is what it was: neither its flow nor its inventory has a say.
    const asIt = (k: string) =>
      sameSetting(
        (given as Record<string, unknown>)[k],
        (before as unknown as Record<string, unknown>)?.[k],
      );
    if (
      before?.enabled &&
      given.enabled === false &&
      (given.follow === undefined || given.follow === !before.commit) &&
      Object.keys(given).every((k) => k === 'enabled' || k === 'follow' || asIt(k))
    ) {
      const { title, summary, asked, mode, confirm, reply } = before;
      const off = { title, summary, asked, mode, confirm, reply: reply ?? null, enabled: false };
      request.auditDetail = { title, asked: asked.map((a) => a.name), mode, changed: ['enabled'] };
      return setAction(db, config.id, off, me, undefined, before);
    }
    const prepared = await prepareLaunch(
      deps,
      atPin(config, { mode: sent.mode, commit: before?.commit }),
      {},
      false,
    );
    if (!prepared.form)
      throw new ActionError(
        'invalid',
        `The flow cannot be read: ${prepared.ok ? '' : (prepared.problems[0]?.message ?? '')}`,
        'asked',
      );
    const settings = checkSettings(sent, prepared.form.fields);
    // AFS-207: a group the inventory does not have would offer its runners nothing to pick.
    const groups = [...new Set(settings.asked.flatMap((a) => (a.group ? [a.group] : [])))];
    // AFS-254: nor would a host list's choice the inventory does not have.
    const hostLists = new Set(
      prepared.form.fields.filter((f) => f.type === 'host_list').map((f) => f.name),
    );
    const chosen = settings.asked.filter((a) => a.choices?.length && hostLists.has(a.name));
    if (chosen.length) {
      const inventory = await inventoryOf(config, prepared.form);
      if (inventory && !inventory.dynamic && !inventory.cut)
        for (const a of chosen) {
          const unknown = hostsOf((a.choices ?? []).join(', '), inventory).unknown[0];
          if (unknown !== undefined)
            throw new ActionError(
              'invalid',
              `A choice of ${a.label}: ${unknown.slice(0, 60)} is not a host or group of the inventory`,
              'asked',
            );
        }
    }
    if (groups.length) {
      const inventory = await inventoryOf(config, prepared.form);
      const missing =
        inventory &&
        !inventory.dynamic &&
        !inventory.cut &&
        groups.find((g) => !inventory.groups[g]);
      if (missing)
        throw new ActionError(
          'invalid',
          `The inventory has no group ${missing.slice(0, 60)}${
            inventory && Object.keys(groupSizes(inventory.groups)).length
              ? `: its groups are ${Object.keys(groupSizes(inventory.groups)).slice(0, 8).join(', ')}`
              : ''
          }`,
          'asked',
        );
    }
    // AFS-176: the result goes back with a credential of this workspace, of the system's kind.
    if (settings.reply) {
      const place = await placeOf(db, config.id);
      const credential = await db
        .selectFrom('credential')
        .select(['kind', 'workspace_id'])
        .where('id', '=', settings.reply.credential)
        .executeTakeFirst();
      if (!credential || credential.workspace_id !== place?.workspace)
        throw new ActionError('invalid', 'No such credential in this workspace', 'reply');
      if (credential.kind !== settings.reply.system)
        throw new ActionError(
          'invalid',
          `The credential is not a ${SYSTEM_NAME[settings.reply.system]} token`,
          'reply',
        );
    }
    const pin = pinChoice(before, settings, prepared.form.commit);
    const action = await setAction(db, config.id, settings, me, pin, before ?? null);
    request.auditDetail = {
      title: action.title,
      asked: action.asked.map((a) => a.name),
      mode: action.mode,
      // AFS-436: the commit it runs, when that was set now.
      ...(pin ? (pin.follow || !pin.commit ? { follow: true } : { commit: pin.commit }) : {}),
      // AFS-207: the fields it really changed, not every field the form sent.
      ...(before ? { changed: changedKeys(given, before, action) } : { made: true }),
    };
    return action;
  };

  /**
   * AFS-575: the flow's inputs at a commit, as the publication's form reads them; or why the flow
   * cannot be read there.
   */
  const inputsAt = async (config: LaunchConfig, action: Action, commit?: string) => {
    const read = await prepareLaunch(
      deps,
      atPin(config, { mode: action.mode, commit: commit ?? action.commit }),
      {},
      false,
    ).catch((e) => ({
      ok: false as const,
      form: undefined,
      problems: [{ message: String((e as Error).message) }],
    }));
    return read.form
      ? { fields: read.form.fields }
      : { unread: (read.ok ? undefined : read.problems[0]?.message) ?? 'The flow cannot be read' };
  };
  /** The fields its form asks for that these inputs do not have: a runner never sees them. */
  const goneOf = (action: Action, fields: readonly LaunchField[]) =>
    action.asked
      .filter((a) => !fields.some((f) => f.name === a.name && !f.secret))
      .map((a) => ({ name: a.name, label: a.label }));

  /** AFS-436: the commit an operation's branch is at now (its own pin, when it has one). */
  const latestOf = async (config: LaunchConfig): Promise<{ branch?: string; latest?: string }> => {
    if (config.commit) return { latest: config.commit };
    const project = await getProject(db, config.project);
    const branch = config.gitRef ?? project?.gitRef ?? '';
    const latest = await deps.git.resolve(config.project, branch).catch(() => undefined);
    return { branch, ...(latest ? { latest } : {}) };
  };

  // AFS-436: what "Update to latest" brings a pinned publication: the commits and files since.
  app.get<WithId>(
    '/api/v1/operations/:id/publication/update',
    { schema: ID },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const config = await configs.get(request.params.id);
      const action = config && (await getAction(db, config.id));
      if (!config || !action)
        return reply.code(404).send({ error: 'not_found', message: 'It is not published' });
      const { branch, latest } = await latestOf(config);
      const pinned = action.commit;
      const base = {
        ...(pinned ? { pinned } : { follows: true }),
        ...(branch ? { branch } : {}),
        ...(latest ? { latest } : {}),
      };
      if (!pinned || !latest || pinned === latest) return { ...base, commits: [], files: [] };
      const onBranch = await deps.git.isAncestor(config.project, pinned, latest).catch(() => false);
      const log = onBranch
        ? await deps.git.log(config.project, latest, { limit: 50 }).catch(() => ({ commits: [] }))
        : { commits: [] };
      const since = log.commits.findIndex((c) => c.hash === pinned);
      const commits = (since < 0 ? log.commits : log.commits.slice(0, since)).map((c) => ({
        commit: c.hash,
        subject: c.subject,
        author: c.author,
        date: c.date,
      }));
      const files = await deps.git.changedFiles(config.project, pinned, latest).catch(() => []);
      // AFS-575: an input renamed or removed takes its field off the form, and with it what the
      // field allowed: said before, not found out by a runner.
      const next = await inputsAt(config, action, latest);
      const now = await inputsAt(config, action);
      const has = (fields: readonly LaunchField[], name: string) =>
        fields.some((f) => f.name === name);
      const { fields } = next;
      const gone = fields ? goneOf(action, fields) : [];
      const added = fields
        ? fields.filter((f) => now.fields && !has(now.fields, f.name)).map((f) => f.name)
        : [];
      const unused = fields ? Object.keys(config.inputs).filter((name) => !has(fields, name)) : [];
      return {
        ...base,
        onBranch,
        commits,
        // At most 50 commits are listed; `more` says there are others.
        ...(onBranch && since < 0 ? { more: true } : {}),
        files: files.slice(0, 200),
        ...(files.length > 200 ? { moreFiles: files.length - 200 } : {}),
        ...(gone.length ? { gone } : {}),
        ...(added.length ? { added } : {}),
        ...(unused.length ? { unused } : {}),
        ...(next.unread ? { unread: next.unread } : {}),
      };
    },
  );

  app.post<WithId & { Body: { to: string } }>(
    '/api/v1/operations/:id/publication/update',
    {
      schema: {
        ...ID,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['to'],
          properties: { to: { type: 'string', pattern: '^[0-9a-f]{40}$' } },
        },
      },
    },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const config = await configs.get(request.params.id);
      const action = config && (await getAction(db, config.id));
      if (!config || !action)
        return reply.code(404).send({ error: 'not_found', message: 'It is not published' });
      const { latest } = await latestOf(config);
      // The commit the person looked at, or nothing: the branch may have moved since.
      if (!latest || latest !== request.body.to)
        return reply.code(409).send({
          error: 'latest_changed',
          message: 'The branch has moved since: look at what it brings again',
          ...(latest ? { latest } : {}),
        });
      await pinAction(db, config.id, latest, me);
      const { fields } = await inputsAt(config, action, latest);
      const gone = fields ? goneOf(action, fields) : [];
      request.auditDetail = {
        title: action.title,
        from: action.commit ?? 'branch',
        to: latest,
        // AFS-575: the fields its form lost with it.
        ...(gone.length ? { gone: gone.map((g) => g.name) } : {}),
      };
      return (await getAction(db, config.id)) as Action;
    },
  );

  /**
   * AFS-436: publications and schedules with real runs that follow a branch: what each runs now.
   * They keep working; this says which to pin.
   */
  app.get('/api/v1/upgrade-report', async (request, reply) => {
    if (!administrator(request, reply)) return reply;
    const rows = await db
      .selectFrom('launch_config')
      .innerJoin('project', 'project.id', 'launch_config.project_id')
      .innerJoin('workspace', 'workspace.id', 'project.workspace_id')
      .select([
        'launch_config.id as id',
        'launch_config.name as name',
        'launch_config.mode as mode',
        'launch_config.git_ref as git_ref',
        'launch_config.form_title as title',
        'launch_config.form_mode as form_mode',
        'launch_config.form_follow as follow',
        'launch_config.form_commit as pin',
        'project.id as project',
        'project.key as project_key',
        'project.git_ref as project_ref',
        'workspace.key as workspace_key',
      ])
      .where('launch_config.commit_id', 'is', null)
      .execute();
    const heads = new Map<string, Promise<string | undefined>>();
    const head = (project: string, branch: string) => {
      const key = `${project}\0${branch}`;
      let got = heads.get(key);
      if (!got) {
        got = deps.git.resolve(project, branch).catch(() => undefined);
        heads.set(key, got);
      }
      return got;
    };
    const where = async (r: (typeof rows)[number]) => {
      const branch = r.git_ref ?? r.project_ref;
      const runs = await head(r.project, branch);
      return {
        operation: r.id,
        operationName: r.name,
        workspaceKey: r.workspace_key,
        projectKey: r.project_key,
        branch,
        ...(runs ? { runs } : {}),
      };
    };
    const publications = [];
    for (const r of rows.filter((r) => r.title !== null && r.form_mode === 'real' && !r.pin))
      publications.push({ ...(await where(r)), title: r.title, chosen: r.follow === 1 });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const scheduled = rows.length
      ? await db
          .selectFrom('schedule')
          .select(['id', 'name', 'config_id', 'mode', 'enabled'])
          .where('commit_id', 'is', null)
          .where(
            'config_id',
            'in',
            rows.map((r) => r.id),
          )
          .execute()
      : [];
    const schedules = [];
    for (const s of scheduled) {
      const r = byId.get(s.config_id);
      if (!r || (s.mode ?? r.mode) !== 'real') continue;
      schedules.push({
        ...(await where(r)),
        schedule: s.id,
        name: s.name,
        enabled: s.enabled === 1,
      });
    }
    // AFS-437: publications with no device scope: their runs reach what their form lets a
    // runner pick. Listed with their owners, to set one.
    const unscoped = (
      await db
        .selectFrom('launch_config')
        .innerJoin('project', 'project.id', 'launch_config.project_id')
        .innerJoin('workspace', 'workspace.id', 'project.workspace_id')
        .select([
          'launch_config.id as id',
          'launch_config.name as name',
          'launch_config.form_title as title',
          'launch_config.form_owner_login as owner',
          'project.key as project_key',
          'workspace.key as workspace_key',
        ])
        .where('launch_config.form_title', 'is not', null)
        .where('launch_config.form_scope', 'is', null)
        .orderBy('launch_config.form_title')
        .execute()
    ).map((r) => ({
      operation: r.id,
      operationName: r.name,
      workspaceKey: r.workspace_key,
      projectKey: r.project_key,
      title: r.title,
      ...(r.owner ? { owner: r.owner } : {}),
    }));
    // AFS-435: who still calls /api/v1, by route: a token by its name and owner, a person by
    // login, a signed link by its hash. 2.1 removes v1.
    await app.flushV1Use();
    const use = await db
      .selectFrom('api_v1_use')
      .selectAll()
      .orderBy('last_at', 'desc')
      .limit(500)
      .execute();
    const ids = (prefix: string) =>
      use.filter((u) => u.caller.startsWith(prefix)).map((u) => u.caller.slice(prefix.length));
    const tokenIds = ids('token:');
    const userIds = ids('user:');
    const tokens = new Map(
      (tokenIds.length
        ? await db
            .selectFrom('api_token')
            .innerJoin('user_account', 'user_account.id', 'api_token.user_id')
            .select(['api_token.id as id', 'api_token.name as name', 'user_account.login as login'])
            .where('api_token.id', 'in', tokenIds)
            .execute()
        : []
      ).map((t) => [t.id, `token ${t.name} of ${t.login}`]),
    );
    const people = new Map(
      (userIds.length
        ? await db
            .selectFrom('user_account')
            .select(['id', 'login'])
            .where('id', 'in', userIds)
            .execute()
        : []
      ).map((u) => [u.id, u.login]),
    );
    const callerName = (caller: string) => {
      const [kind, id = ''] = caller.split(':');
      if (kind === 'token') return tokens.get(id) ?? 'a deleted token';
      if (kind === 'user') return people.get(id) ?? 'a deleted person';
      if (kind === 'link') return 'a signed link';
      return 'not signed in';
    };
    const v1Use = use.map((u) => ({
      route: u.route,
      caller: callerName(u.caller),
      count: u.count,
      lastAt: u.last_at,
    }));
    // AFS-571: kept from before the upgrade, and a run is refused for them now.
    const unusedValues = await everyUnused(db, deps.git, head);
    return { publications, schedules, unscoped, unusedValues, v1Use };
  });

  app.delete<WithId>(
    '/api/v1/operations/:id/publication',
    { schema: ID },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const place = await configPlace(reply, request.params.id);
      if (!place) return reply;
      if (!(await removeAction(db, place.config, me))) return reply.code(404).send(NO_ACTION);
      return reply.code(204).send();
    },
  );

  app.post<WithId & { Body: { user?: string; group?: string } }>(
    '/api/v1/operations/:id/publication/grants',
    {
      schema: {
        ...ID,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: { user: text(200, 1), group: text(200, 1) },
        },
      },
    },
    answering(async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const place = await configPlace(reply, request.params.id);
      if (!place) return reply;
      if (!(await getAction(db, place.config)))
        throw new ActionError('not_found', 'This operation is not published: publish it first');
      // AFS-206: who is not an administrator names people of this workspace only.
      const grant = await grantAction(
        db,
        place.config,
        request.body,
        me.login,
        me.admin ? undefined : place.workspace,
      );
      // AFS-206: the person or group in words; the grant's id is not for people to read.
      request.auditDetail = {
        who: `${grant.principal.type === 'group' ? 'group ' : ''}${grant.principal.name}`,
      };
      return reply.code(201).send(grant);
    }),
  );

  app.delete<{ Params: { id: string; grant: string } }>(
    '/api/v1/operations/:id/publication/grants/:grant',
    {
      schema: {
        params: {
          type: 'object',
          properties: { id: text(64, 1), grant: text(64, 1) },
          required: ['id', 'grant'],
        },
      },
    },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const grants = await actionGrants(db, request.params.id);
      const grant = grants.find((g) => g.id === request.params.grant);
      if (grant)
        request.auditDetail = {
          who: `${grant.principal.type === 'group' ? 'group ' : ''}${grant.principal.name}`,
        };
      if (!(await ungrantAction(db, request.params.id, request.params.grant)))
        return reply.code(404).send({ error: 'not_found', message: 'No such grant' });
      return reply.code(204).send();
    },
  );

  // AFS-176: signed links' tokens. Made only in a session: a leaked token must not make more.
  app.get<WithId>(
    '/api/v1/operations/:id/publication/tokens',
    { schema: ID },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const place = await configPlace(reply, request.params.id);
      if (!place) return reply;
      return actionTokens(db, place.config);
    },
  );

  app.post<WithId & { Body: { name: string } }>(
    '/api/v1/operations/:id/publication/tokens',
    {
      schema: {
        ...ID,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['name'],
          properties: { name: text(100, 1) },
        },
      },
    },
    answering(async (request, reply) => {
      const me = inSession(request, reply);
      if (!me) return reply;
      const place = await configPlace(reply, request.params.id);
      if (!place) return reply;
      if (!(await getAction(db, place.config)))
        throw new ActionError('not_found', 'This operation is not published: publish it first');
      const made = await createActionToken(db, place.config, request.body.name, me);
      request.auditDetail = { link: made.info.name, signed: made.info.id };
      return reply.code(201).send({ ...made.info, token: made.token });
    }),
  );

  app.delete<{ Params: { id: string; token: string } }>(
    '/api/v1/operations/:id/publication/tokens/:token',
    {
      schema: {
        params: {
          type: 'object',
          properties: { id: text(64, 1), token: text(64, 1) },
          required: ['id', 'token'],
        },
      },
    },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const known = (await actionTokens(db, request.params.id)).find(
        (t) => t.id === request.params.token,
      );
      if (known) request.auditDetail = { link: known.name, signed: known.id };
      if (!(await revokeActionToken(db, request.params.id, request.params.token)))
        return reply.code(404).send({ error: 'not_found', message: 'No such signed link' });
      return reply.code(204).send();
    },
  );

  app.get<WithId>(
    '/api/v1/workspaces/:id/operation-grants',
    { schema: ID },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const workspace = await getWorkspace(db, request.params.id);
      if (!workspace)
        return reply.code(404).send({ error: 'not_found', message: 'No such workspace' });
      return workspaceActionGrants(db, workspace.id);
    },
  );

  // AFS-207: a group's page says the actions it lets its members run.
  app.get<WithId>('/api/v1/groups/:id/operation-grants', { schema: ID }, async (request, reply) => {
    if (!administrator(request, reply)) return reply;
    const group = await db
      .selectFrom('user_group')
      .select('id')
      .where('id', '=', request.params.id)
      .executeTakeFirst();
    return group
      ? groupActionGrants(db, group.id)
      : reply.code(404).send({ error: 'not_found', message: 'No such group' });
  });

  app.get<WithId>(
    '/api/v1/workspaces/:id/published-operations',
    { schema: ID },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const workspace = await getWorkspace(db, request.params.id);
      if (!workspace)
        return reply.code(404).send({ error: 'not_found', message: 'No such workspace' });
      return workspaceActions(db, workspace.id);
    },
  );
}
