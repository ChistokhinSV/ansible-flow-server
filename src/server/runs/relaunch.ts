// AFS-214, AFS-240, AFS-238 (ADR-0038 §2): running a run again, all of it or only the hosts that
// did not go well, in another mode, step by step with pause points (Debug this failure), at the
// same commit or the newest.
//
//   GET  /api/v1/runs/:id/relaunch   what Run again offers: the run's host sets, its outcome line,
//                                    the risks of a host limit, the flow's approvals
//   POST /api/v1/runs/:id/relaunch   {hosts?, includeHandled?, mode?, step?, commit?}: the new run
//
// A run again goes through the launch's checks: its operation as it is now (the
// credentials it gives its operators now, its flow, its environment), rw for another branch or
// commit than the configuration or its publication names or for a dev run (actions/pinned.ts), and
// its inputs read again as the flow's types. Approvals are asked again: a run's approvals are its own. `{}` is 1.1's Run again.

import { REDACTED } from '@ansible-flow/core/run/redact';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { type Access, accessOf, atLeast } from '../access/grants';
import { heldToForm, inventoryOf } from '../actions/form';
import {
  type AgainAsked,
  type Asker,
  againRule,
  forLauncher,
  pinOf,
  publicationIn,
  type Standing,
  standingOf,
} from '../actions/pinned';
import { scopeRefusal } from '../actions/scope';
import { getAction, grantedActions, patternHosts } from '../actions/store';
import type { Action, AtMost } from '../actions/types';
import { versionOf } from '../api/versions';
import { signedIn } from '../auth/guards';
import { flowAt, type LaunchConfig, LaunchConfigs } from '../launch/configs';
import { getDevBundle } from '../launch/dev';
import { flowPathAt } from '../launch/moved';
import { fingerprintOf, planOf, planRefusal, type RunPlan } from '../launch/plan';
import {
  branchTip,
  type LaunchForm,
  type LaunchRequest,
  type PrepareDeps,
  type PreparedLaunch,
  prepareLaunch,
  refusedError,
  refusedStatus,
  type StepAsked,
  varsFor,
  withoutSecrets,
} from '../launch/prepare';
import { valueText } from '../launch/values';
import { viaMcp } from '../mcp/mark';
import { getProject, type Project } from '../projects/store';
import { notFinished } from './contact';
import { lostReportOf } from './contactRoutes';
import { devicesOnly } from './controller';
import { cutOf, endedShort, leftNoWord, type ViewOfEnd } from './cut';
import {
  named as aHost,
  chosenHosts,
  type FlowEdge,
  type FlowStep,
  HOST_CHOICES,
  type HostChoice,
  hostSets,
  hostsOfReasons,
  MAX_LIMIT_HOSTS,
  outcomeLine,
  REASON_CODES,
  type RelaunchBody,
  type RelaunchMay,
  type RelaunchOffer,
  reasonsOf,
  type ViewOfHosts,
} from './hostSets';
import { countsText, runResults } from './outcomes';
import { pointsOnSteps } from './pointSteps';
import {
  ACTIVE,
  stepAsked as askedOf,
  CONTROLLERS,
  type RelaunchOf,
  type RelaunchPlan,
  RerunGoing,
  type Run,
  type RunQueue,
} from './queue';
import { debugRefusal, STEP_SCHEMA, STEP_TIMEOUT_MINUTES, stepAsked } from './stepping';
import { BUILT_IN } from './targets';

const text = (max: number, min = 0) => ({ type: 'string', minLength: min, maxLength: max });
const ID = { params: { type: 'object', properties: { id: text(64, 1) }, required: ['id'] } };
/** A device by a masked name would not be found, or be another one. */
const HIDDEN_NAME =
  'The record of this run does not have the full name of one of these hosts, as it holds the text of a secret: run it again on all hosts, or launch the operation with the hosts you choose';
const NONE = { error: 'not_found', message: 'No such run' };
export const RELAUNCH_BODY = {
  type: 'object',
  additionalProperties: false,
  properties: {
    hosts: {
      anyOf: [
        { type: 'string', enum: [...HOST_CHOICES, 'not-finished'] },
        { type: 'array', minItems: 1, maxItems: MAX_LIMIT_HOSTS, items: text(500, 1) },
      ],
    },
    includeHandled: { type: 'boolean' },
    // AFS-438: the hosts of these reasons (GET's `reasons`).
    reasons: {
      type: 'array',
      minItems: 1,
      maxItems: REASON_CODES.length,
      uniqueItems: true,
      items: { type: 'string', enum: [...REASON_CODES] },
    },
    mode: { type: 'string', enum: ['check', 'real'] },
    step: { anyOf: [STEP_SCHEMA, { type: 'null' }] },
    commit: { type: 'string', enum: ['same', 'newest'] },
    avoidWorker: { type: 'boolean' },
    // AFS-436: the fingerprint of the plan the caller was shown: run only that.
    expect: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' },
  },
};

/** AFS-595: the devices a run again starts on, and those of them the run was not for. */
export interface DevicesNow {
  devices?: string[];
  added?: string[];
}

type Refusal = { status: number; error: string; message: string; field?: string };
/** AFS-469: a run that was cut off before it said a word of its hosts. */
const unknownHosts = (number: number) =>
  `Run #${number} was cut off before the server heard of its hosts: which ones it reached is not known. Check the devices, then run it again on all of its hosts`;

const refuse = (status: number, message: string, field?: string): Refusal => ({
  status,
  error: status === 409 ? 'conflict' : status === 403 ? 'forbidden' : 'not_ready',
  message,
  ...(field ? { field } : {}),
});

interface Node extends FlowStep {
  disabled?: boolean;
  type?: string;
  impl?: { keywords?: Record<string, unknown> } | null;
  settings?: FlowStep['settings'] & {
    inventory_target?: string;
    max_fail_percentage?: number;
    serial?: string | number;
  };
  subflow?: { nodes?: Node[] };
}

const each = (nodes: readonly Node[], visit: (n: Node) => void) => {
  for (const n of nodes) {
    visit(n);
    each(n.subflow?.nodes ?? [], visit);
  }
};
const named = (n: Node) => n.title || n.key || n.id;
const listed = (names: string[]) =>
  names.length > 3
    ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`
    : names.join(', ');

/** A step of a result line, as the host sets name one: its id and its title. */
function stepNamed(nodes: readonly Node[], step: { key: string; title: string }) {
  const walk = (level: readonly FlowStep[]): string | undefined => {
    for (const n of level) {
      const id = n.key === step.key ? n.id : walk(n.subflow?.nodes ?? []);
      if (id) return id;
    }
    return undefined;
  };
  const node = walk(nodes);
  return { ...(node ? { node } : {}), title: step.title };
}

/**
 * ADR-0038 §2: what a host limit changes in this flow, said in the form before a run again of some
 * hosts: a step on hosts of its own finds none of them unless they are in the limit, and the hosts
 * that come to it fail (AFS-604); run_once, failure percentages and rolling batches see only the hosts in
 * the limit.
 */
export function limitRisks(nodes: readonly Node[]): string[] {
  const elsewhere = new Map<string, string[]>();
  const once: string[] = [];
  const counted: string[] = [];
  each(nodes, (n) => {
    if (n.disabled) return;
    const target = n.settings?.inventory_target?.trim();
    if (target) elsewhere.set(target, [...(elsewhere.get(target) ?? []), named(n)]);
    const runOnce = n.impl?.keywords?.run_once;
    if (runOnce === true || runOnce === 'true' || runOnce === 'yes') once.push(named(n));
    if (
      n.settings?.max_fail_percentage !== undefined ||
      n.settings?.serial !== undefined ||
      n.settings?.rolling !== undefined
    )
      counted.push(named(n));
  });
  const risks: string[] = [];
  for (const [target, steps] of elsewhere)
    risks.push(
      CONTROLLERS.has(target)
        ? `${listed(steps)} ${steps.length === 1 ? 'runs' : 'run'} on the controller (${target}): ${steps.length === 1 ? 'it runs' : 'they run'} again whichever hosts are chosen`
        : `${listed(steps)} ${steps.length === 1 ? 'runs' : 'run'} on ${target}: with none of its hosts chosen, the chosen hosts fail there`,
    );
  if (once.length)
    risks.push(
      `${listed(once)} ${once.length === 1 ? 'runs' : 'run'} once (run_once): only on these hosts, and ${once.length === 1 ? 'it sees' : 'they see'} only them`,
    );
  if (counted.length)
    risks.push(
      `Failure percentages and rolling batches (${listed(counted)}) count only the hosts in the limit`,
    );
  return risks;
}

/** The approvals of a flow, by title, every level. */
export function approvalTitles(nodes: readonly Node[]): string[] {
  const out: string[] = [];
  each(nodes, (n) => {
    if (n.type === 'approval' && !n.disabled) out.push(named(n));
  });
  return out;
}

/** "No host failed in run #41": a set that is empty, in words. */
export function emptyWords(choice: Exclude<HostChoice, 'all'>, number: number): string {
  const of = `run #${number}`;
  switch (choice) {
    case 'failed':
      return `No host failed in ${of}`;
    case 'unreachable':
      return `Every host of ${of} could be reached`;
    case 'stopped':
      return `No host of ${of} stopped before the end`;
    default:
      return `Every host of ${of} went well: there is no host to run again`;
  }
}

export interface RelaunchDeps extends PrepareDeps {
  queue: RunQueue;
  /** How long a step-by-step run's pause may wait at most (minutes). */
  stepTimeoutMinutes?: number;
}

export function registerRelaunch(app: FastifyInstance, deps: RelaunchDeps): void {
  const configs = new LaunchConfigs(deps.db, deps.git);
  const { queue } = deps;

  /** The flow's nodes at a commit; none when the flow cannot be read there. */
  const docAt = async (run: Run, commit = run.commit, file = run.flow.file) => {
    const flow = await flowAt(deps.git, run.project, commit, file).catch(() => undefined);
    const doc = flow && 'doc' in flow ? flow.doc : undefined;
    return doc ? { nodes: doc.nodes as Node[], edges: (doc.edges ?? []) as FlowEdge[] } : undefined;
  };
  const nodesAt = async (run: Run, commit?: string, file?: string): Promise<Node[] | undefined> =>
    (await docAt(run, commit, file))?.nodes;
  /** The operation's flow is the run's: at its path, or (AFS-570) moved from there since. */
  const sameFlow = async (config: LaunchConfig, run: Run, project: Project) =>
    config.flowFile === run.flow.file ||
    (await flowPathAt(
      deps.git,
      run.project,
      config.flowFile,
      run.commit,
      await branchTip(deps, project, config.id),
    )) === run.flow.file;
  /** What this person may do on the run's flow: on both its paths, when it was moved. */
  const levelOn = (
    access: Access | undefined,
    project: Project,
    config: LaunchConfig,
    run: Run,
  ) => {
    const then = access?.onFlow(project.workspace, project.id, run.flow.file);
    const now = access?.onFlow(project.workspace, project.id, config.flowFile);
    return then && now && atLeast(then, now) ? now : now && then;
  };
  /**
   * How a run's hosts went, by its flow at its own commit (its ends and the wires into them).
   * AFS-407: a host a rollback ran for did not go well, whatever end it reached and whatever its
   * recovery: the change did not land, so a run again of the hosts that did not go well takes it.
   */
  const setsOf = async (run: Run, seen: ViewOfHosts | undefined, fallback?: Node[]) => {
    const view = devicesOnly(seen, run.controllerSteps);
    const flow = await docAt(run);
    const nodes = flow?.nodes ?? fallback ?? [];
    // AFS-458: a run that ended before its hosts reached an approval stopped there, as its results
    // say (runs of earlier releases included).
    // AFS-462: one whose Ansible was killed stopped where it was.
    const cut = cutOf(run, view as ViewOfEnd | undefined, nodes);
    const stoppedAt = cut?.stoppedAt;
    const reported = hostSets(
      stoppedAt && view && !view.stoppedAt ? { ...view, stoppedAt } : view,
      nodes,
      // AFS-349: a lost run stopped short as a stopped one did.
      !!cut,
      flow?.edges ?? [],
    );
    // AFS-516: a run lost before its first view was kept has results all the same, by its events.
    const lost = run.state === 'lost';
    const results =
      view?.summary || lost ? await runResults(deps, run, view).catch(() => undefined) : undefined;
    // Without them (its flow cannot be read), its report says who had not finished.
    const unfinished =
      lost && !results
        ? notFinished(await lostReportOf(queue, run).catch(() => undefined)).filter(aHost)
        : (results?.lines ?? []).filter((l) => l.outcome === 'stopped').map((l) => l.name);
    // An end that stops the run, or Ansible giving up, leaves hosts behind although the run itself
    // was not cut off: where they stopped is said by their results.
    const had = new Set(reported.notOk);
    const behind = (lost ? [] : (results?.lines ?? [])).filter(
      (l) => l.outcome === 'stopped' && !had.has(l.name),
    );
    const sets = behind.length
      ? {
          ...reported,
          stopped: [
            ...reported.stopped,
            ...behind.map((l) => ({
              host: l.name,
              ...(l.step ? stepNamed(nodes, l.step) : {}),
              ...(l.stoppedWhere === 'after' ? { after: true as const } : {}),
              ...(l.stoppedWhere === 'at' ? { waiting: true as const } : {}),
              ...(l.stoppedWhere === 'in' ? { inside: true as const } : {}),
            })),
          ],
          handled: reported.handled.filter((h) => !behind.some((l) => l.name === h.host)),
          notOk: [...reported.notOk, ...behind.map((l) => l.name)],
        }
      : reported;
    const rolled = new Map(
      (results?.lines ?? []).filter((l) => l.rolledBack).map((l) => [l.name, l.recovery] as const),
    );
    const back = new Set(rolled.keys());
    const late = sets.handled.filter((h) => back.has(h.host));
    const withBack = late.length
      ? {
          ...sets,
          handled: sets.handled.filter((h) => !back.has(h.host)),
          notOk: [...sets.notOk, ...late.map((h) => h.host)],
        }
      : sets;
    // AFS-516: a lost run's devices nobody heard of: it may have gone on to them.
    const known = new Set([...withBack.notOk, ...withBack.handled.map((h) => h.host)]);
    const unheard = lost ? unfinished.filter((h) => !known.has(h)) : [];
    const withLost = unheard.length
      ? {
          ...withBack,
          total: withBack.total + unheard.length,
          stopped: [...withBack.stopped, ...unheard.map((host) => ({ host }))],
          notOk: [...withBack.notOk, ...unheard],
        }
      : withBack;
    // AFS-516: the hosts the run ended before it came to did not go well either.
    const never =
      run.state === 'succeeded'
        ? []
        : (results?.lines ?? [])
            .filter((l) => l.outcome === 'not reached' && !withLost.notOk.includes(l.name))
            .map((l) => l.name);
    const withNever = never.length
      ? {
          ...withLost,
          total: withLost.total + never.length,
          notReached: never.map((host) => ({ host })),
          notOk: [...withLost.notOk, ...never],
        }
      : withLost;
    // AFS-438: a run lost with its worker is reconciled first: the hosts that had not finished
    // when contact was lost, by its late report or its worker's last word, are said as such.
    let notReached: string[] = [];
    if (run.state === 'lost' && run.lost && run.ranOn) {
      const record = await queue.contactRecord(run.id);
      const report = record.late?.hosts
        ? { hosts: record.late.hosts }
        : await lostReportOf(queue, run);
      notReached = notFinished(report).filter(aHost);
    }
    // The reasons read the sets as the run reported them: a rollback is its own reason.
    return {
      sets: withNever,
      counts: results?.counts,
      reasons: reasonsOf(sets, rolled, [...new Set([...notReached, ...never])]),
    };
  };

  app.get<{ Params: { id: string } }>(
    '/api/v1/runs/:id/relaunch',
    { schema: ID },
    async (request, reply) => {
      // ro on the run's flow: checked before (api/catalog.ts).
      if (!signedIn(request, reply)) return reply;
      const run = await queue.get(request.params.id);
      if (!run) return reply.code(404).send(NONE);
      const nodes = (await nodesAt(run)) ?? [];
      const view = ACTIVE.includes(run.state)
        ? undefined
        : ((await queue.view(run.id)) as ViewOfHosts | undefined);
      // AFS-247: a run stopped before its first step has its waiting hosts in its step state.
      const got =
        view?.summary?.hosts?.length || view?.step?.stopped?.hosts?.length || run.state === 'lost'
          ? await setsOf(run, view, nodes)
          : undefined;
      // A lost run no host of which is known says nothing of them, as before.
      const sets = got?.sets.total || run.state !== 'lost' ? got?.sets : undefined;
      const reasons = got?.reasons;
      // AFS-407: the hosts counted by where they ended, adding up to the total; the sets' line
      // where they cannot be counted (the flow cannot be read).
      const line = countsText(got?.counts) ?? (sets && outcomeLine(sets));
      const offer: RelaunchOffer = {
        ...(sets ? { sets } : {}),
        ...(line ? { line } : {}),
        ...(reasons?.length ? { reasons } : {}),
        risks: [
          ...(run.state === 'failed' && leftNoWord(view as ViewOfEnd | undefined)
            ? [
                `What run #${run.number} did was not recorded: its devices may be changed already, so look at them first`,
              ]
            : []),
          ...limitRisks(nodes),
        ],
        approvals: approvalTitles(nodes),
        may: await mayOf(request, run),
      };
      return offer;
    },
  );

  /**
   * AFS-253: what this person may do with Run again ▾, by the rules `settle` applies (a run at its
   * own commit): Run again and Only the hosts, Change and run, Debug this failure; and when they
   * may not run it again, why, in words for the page.
   */
  const mayOf = async (request: FastifyRequest, run: Run): Promise<RelaunchMay> => {
    const none = (why: string): RelaunchMay => ({ again: false, change: false, debug: false, why });
    const project = await getProject(deps.db, run.project);
    if (!project) return none('The project is gone');
    const access = await accessOf(deps.db, request);
    const config = run.operation ? await configs.get(run.operation.id) : undefined;
    if (!config || !(await sameFlow(config, run, project)))
      return none(
        config
          ? `The operation ${config.name} runs ${config.flowFile} now: launch it from there`
          : `The operation of run #${run.number} is gone: launch the flow from one of its operations`,
      );
    const level = levelOn(access, project, config, run);
    const row = await deps.db
      .selectFrom('run')
      .select(['dev_bundle', 'plan_json'])
      .where('id', '=', run.id)
      .executeTakeFirst();
    const action = await getAction(deps.db, config.id);
    const who = await askerOf(request, level, run, action);
    if (!who) return none('Operators of this flow run it again');
    const operates = who !== 'form';
    const standing = await standingNow(run, config, project, action, row?.plan_json);
    const dev = !!row?.dev_bundle;
    const debugWhy = await debugRefusal(deps.db, project.workspace, level, run.flow.file);
    // AFS-257: Run again of a debug run is a debug run (settle asks the same of it).
    const debugs = !!run.step?.debug && !!debugWhy;
    const inputs = (await queue.inputsOf(run.id)) ?? {};
    const mayBe = async (onlyFailed: boolean, mode = run.mode): Promise<string | undefined> => {
      if (who === 'changes') return undefined;
      const rule = againRule(
        who,
        dev ? 'other' : standing,
        askedOfRun(run, action, onlyFailed, { mode }),
      );
      if (!rule.ok) return notTheirs(run, dev, action, standing, rule.why);
      if (!rule.held) return undefined;
      const more = heldDevices(row?.plan_json);
      return (await heldNow({ config, project, action, old: run, inputs, mode, who, more }))
        ?.message;
    };
    const not = await mayBe(false);
    const again = !not && !debugs;
    const failed = !again && !debugs && !(await mayBe(true));
    const why =
      not ??
      (debugs
        ? `Run #${run.number} is a debug run: running it again debugs it again, which needs rw on ${run.flow.file} (or operator, where the workspace lets operators debug)`
        : undefined);
    return {
      again,
      change: operates,
      // The debugger may start in another mode: only at a commit they could launch now.
      debug: operates && !debugWhy && !dev && (who === 'changes' || standing === 'now'),
      ...(failed ? { failed: true } : {}),
      // A check run's page offers it for real beside its result.
      ...(again && run.mode === 'check' && (await mayBe(false, 'real')) ? { real: false } : {}),
      ...(operates && !dev && run.commit === pinOf(action) ? { commit: true } : {}),
      ...(why ? { why } : {}),
    };
  };

  /** The devices a run was held to, fewer than its operation's: it runs again on those. */
  const heldDevices = (plan: string | null | undefined): { devices?: string[] } => {
    const was = plan ? (JSON.parse(plan) as RunPlan) : undefined;
    return was?.narrowed && was.devices?.length ? { devices: was.devices } : {};
  };

  /**
   * AFS-587: the hosts somebody chose for a run, or for one it runs again: all its hosts are those.
   * A limit the server read of its targets is none: the launch of now reads them again.
   */
  const chosenBefore = async (id: string, was: RunPlan | undefined) => {
    const held = await queue.limitDevicesOf(id);
    // AFS-594: also where its launch had named devices: these are fewer still.
    if (was?.again?.hosts) return held.length ? held : was.again.hosts;
    const theirs = !was?.devices || was.devices.some((d) => !held.includes(d));
    return held.length && theirs && !was?.narrowed ? held : undefined;
  };

  /** The hosts a flow starts on, as its inventory has them now; undefined: only the run finds out. */
  const startsOn = async (
    config: LaunchConfig,
    { launch, form }: { launch: PreparedLaunch; form: LaunchForm },
  ): Promise<string[] | undefined> => {
    const inventory = await inventoryOf(
      { db: deps.db, vars: varsFor(deps) },
      // What the run takes, never the file its operation has now.
      { ...config, inventory: undefined },
      form,
    );
    if (!inventory || inventory.unread || inventory.dynamic || inventory.cut) return undefined;
    const typed = launch.typedHosts?.hosts ?? [];
    const all = new Set(typed);
    // Together, as Ansible takes them: `!fw-02` alone would be every host but that one.
    if (launch.targets.some((t) => !typed.includes(t))) {
      const hosts = patternHosts(launch.targets, inventory, typed);
      if (!hosts) return undefined;
      for (const h of hosts) all.add(h);
    }
    if (!launch.limit) return [...all];
    const limit = patternHosts(launch.limit, inventory, typed);
    return limit && [...all].filter((h) => limit.includes(h));
  };

  /** The launch without its limit: chosen hosts stand in its place. */
  const unlimited = <T extends { launch: PreparedLaunch }>(prepared: T): T => ({
    ...prepared,
    launch: { ...prepared.launch, limit: undefined },
  });

  /** The devices a run was for, by all that is known of it: which ones a run again adds. */
  const devicesOfOld = async (
    old: Run,
    was: RunPlan | undefined,
    nodes: Awaited<ReturnType<typeof nodesAt>>,
  ): Promise<Set<string>> => {
    const view = (await queue.view(old.id)) as ViewOfHosts | undefined;
    const { sets } = await setsOf(old, view, nodes ?? []);
    const heard = [
      ...(view?.summary?.hosts ?? []),
      ...(view?.step?.stopped?.hosts ?? []),
      ...sets.notOk,
      ...(await queue.limitDevicesOf(old.id)),
      ...(was?.again?.hosts ?? was?.devices ?? []),
    ];
    const meant = was?.again?.hosts
      ? []
      : ((await queue.devicesOf?.(old).catch(() => undefined)) ?? []);
    return new Set([...heard, ...meant]);
  };

  /** Who is asking, by the rule of actions/pinned.ts; undefined: nobody who may. */
  const askerOf = async (
    request: FastifyRequest,
    level: ReturnType<typeof levelOn>,
    run: Run,
    action: Action | undefined,
  ): Promise<Asker | undefined> =>
    atLeast(level, 'rw')
      ? 'changes'
      : atLeast(level, 'operator')
        ? 'operates'
        : (await runsItsForm(request, run, action))
          ? 'form'
          : undefined;

  const standingNow = async (
    run: Run,
    config: LaunchConfig,
    project: Project,
    action: Action | undefined,
    plan: string | null | undefined,
  ) =>
    standingOf(deps.db, {
      run,
      config,
      branch: config.gitRef ?? project.gitRef,
      tip: await branchTip(deps, project, config.id),
      action,
      plan,
    });

  const askedOfRun = (
    run: Run,
    action: Action | undefined,
    onlyFailed: boolean,
    more: Partial<AgainAsked> = {},
  ): AgainAsked => ({
    was: run.mode,
    mode: run.mode,
    ...(action?.enabled
      ? { form: action.mode === 'real' ? ('real' as const) : ('check' as const) }
      : {}),
    onlyFailed,
    ...more,
  });

  /**
   * AFS-570: the run's values and devices as a launch by this person now: held to the published form
   * by the check a filled form gets, then prepared as that launch is. Undefined: they could start
   * it; else why not. `atMost` goes to the run.
   */
  const heldNow = async (of: {
    config: LaunchConfig;
    project: Project;
    action: Action | undefined;
    old: Run;
    inputs: Record<string, unknown>;
    mode: 'check' | 'real';
    who: Asker;
    newest?: boolean;
    more?: Partial<LaunchRequest>;
    keep?(atMost: AtMost[] | undefined): void;
  }): Promise<Refusal | undefined> => {
    const { action, old, mode } = of;
    const say = (message: string, field?: string, status = 403): Refusal => ({
      ...refuse(
        status,
        `Run #${old.number} cannot run again as it was, since you could not start it so now: ${message}. Launch it with values of today`,
        field,
      ),
    });
    const config = forLauncher(of.config, action, false);
    const at = of.newest ? { mode } : { commit: old.commit, mode };
    const now = await prepareLaunch(deps, config, at, false);
    if (!now.form)
      return say((now.ok ? undefined : now.problems[0]?.message) ?? 'its flow cannot be read');
    const form = now.form;
    if (
      !of.newest &&
      (form.workspaceInventory?.id !== old.workspaceInventory?.id ||
        (!form.workspaceInventory && !old.typedHosts && form.inventory !== old.inventory))
    )
      return say(
        `the operation takes its devices from ${form.workspaceInventory?.name ?? form.inventory ?? 'no inventory'} now, and that run took them from ${old.workspaceInventory?.name ?? old.inventory ?? 'none'}`,
        'inventory',
      );
    if (of.who === 'form' && form.limit && form.limit !== old.limit)
      return say(`the operation is limited to ${form.limit} now`, 'limit');
    const types = new Map(form.fields.map((f) => [f.name, f.type]));
    const typed = Object.fromEntries(
      Object.entries(of.inputs).map(([k, v]) => [k, valueText(v, types.get(k))]),
    );
    const given: Record<string, string> = { ...typed };
    if (action?.enabled) {
      const stored = (await queue.storedInputs(config.id)) ?? {};
      const asks = new Set(action.asked.map((a) => a.name));
      for (const f of form.fields) {
        const had = typed[f.name];
        // A secret is never the form's to ask: the run's must be the one kept now.
        if (f.secret) {
          if ((had ?? '') !== (stored[f.name] ?? ''))
            return say(`the operation keeps another value for ${f.name} now`, f.name);
          delete given[f.name];
        } else if (had === undefined && f.text.trim() && config.inputs[f.name] !== undefined)
          return say(`${f.name} starts with a value now, and that run had none`, f.name);
        else if (!asks.has(f.name) && had?.trim() === f.text.trim()) delete given[f.name];
      }
      const held = await heldToForm(
        { db: deps.db, vars: varsFor(deps) },
        config,
        action,
        form,
        given,
      );
      if ('refused' in held) {
        const { status, body } = held.refused;
        return say(
          String(body.message ?? 'its form does not take these values'),
          typeof body.field === 'string' ? body.field : undefined,
          status === 422 ? 422 : 403,
        );
      }
      of.keep?.(held.atMost);
      Object.assign(given, held.inputs);
    }
    const could = await prepareLaunch(
      deps,
      config,
      { ...at, inputs: given, limit: old.limit ?? '', ...of.more },
      false,
    );
    if (could.ok) return undefined;
    return say(could.problems[0]?.message ?? 'it is not ready', could.problems[0]?.field);
  };

  /** What a run ran that only who may change the flow runs again, in words. */
  const notTheirs = (
    run: Run,
    dev: boolean,
    action: Action | undefined,
    standing: Standing,
    why: string,
    needs = false,
  ) => {
    const what = dev
      ? `Run #${run.number} ran unpushed work (a dev run)`
      : standing !== 'other'
        ? `Run #${run.number} ran commit ${run.commit.slice(0, 12)}: ${why}`
        : action?.enabled && action.commit
          ? `Run #${run.number} ran commit ${run.commit.slice(0, 12)}, which "${action.title}" was never published at (it runs ${action.commit.slice(0, 12)})`
          : `Run #${run.number} ran another branch or commit than its operation names`;
    const own = !dev && standing !== 'other';
    return needs
      ? `${what}${own ? '. Else running it again' : ': running it again'} needs rw on ${run.flow.file}`
      : `${what}${own ? '. People' : ': people'} who may change this flow run it again`;
  };

  /** AFS-570: a run of an operation's form, seen by someone who was given that form to run. */
  const runsItsForm = async (request: FastifyRequest, run: Run, action: Action | undefined) =>
    !!run.published &&
    !!action?.enabled &&
    !!request.user &&
    (await grantedActions(deps.db, request.user.id)).has(action.id);

  /** Whether a run again asks only for hosts that did not go well in the run. */
  const wentBadly = async (old: Run, body: RelaunchBody): Promise<boolean> => {
    if (body.reasons) return !body.reasons.includes('handled');
    const hosts = body.hosts ?? 'all';
    if (hosts === 'all') return false;
    if (!Array.isArray(hosts)) return !body.includeHandled;
    const view = (await queue.view(old.id)) as ViewOfHosts | undefined;
    const { sets, reasons } = await setsOf(old, view);
    const bad = new Set([
      ...sets.notOk,
      ...reasons.filter((r) => r.code !== 'handled').flatMap((r) => r.hosts.map((h) => h.host)),
    ]);
    return hosts.every((h) => bad.has(h));
  };

  /** Settles a run again, or says what stands in its way. */
  const settle = async (
    request: FastifyRequest,
    id: string,
    body: RelaunchBody,
  ): Promise<
    | { plan: RelaunchPlan; runPlan: RunPlan; names?: string[]; devices(): Promise<DevicesNow> }
    | Refusal
    | undefined
  > => {
    const old = await queue.get(id);
    if (!old) return undefined;
    if (ACTIVE.includes(old.state))
      return refuse(409, `Run #${old.number} is still going: run it again once it has ended`);
    const config = old.operation ? await configs.get(old.operation.id) : undefined;
    if (!config)
      return refuse(
        422,
        `The operation of run #${old.number} is gone: launch the flow from one of its operations`,
      );
    const project = await getProject(deps.db, old.project);
    if (!project) return refuse(422, 'The project is gone');
    if (!(await sameFlow(config, old, project)))
      return refuse(
        422,
        `The operation ${config.name} runs ${config.flowFile} now: launch it from there`,
      );
    const access = await accessOf(deps.db, request);
    const level = levelOn(access, project, config, old);
    const action = await getAction(deps.db, config.id);
    const who = await askerOf(request, level, old, action);
    if (!who) return refuse(403, `Running it again needs operator on ${old.flow.file}`);
    const rw = who === 'changes';

    const commit = body.commit ?? 'same';
    const mode = body.mode ?? old.mode;
    const row = await deps.db
      .selectFrom('run')
      .select(['dev_bundle', 'step_json', 'plan_json'])
      .where('id', '=', id)
      .executeTakeFirst();
    const dev = row?.dev_bundle ?? undefined;
    if (dev) {
      if (commit === 'newest')
        return refuse(
          422,
          'A dev run runs the work it was sent: it has no newest commit',
          'commit',
        );
      if (mode === 'real')
        return refuse(
          422,
          "A dev run is a check run: a real run takes a commit of the project's branch (push it first)",
          'mode',
        );
      if (!(await getDevBundle(deps.db, dev)))
        return refuse(422, 'The work this dev run ran is gone: send it again from VS Code');
    }
    // The launch's rule: another branch or commit than the configuration names is rw's.
    const configRef = config.gitRef ?? project.gitRef;
    const ownBranch = !!old.ref && old.ref !== configRef;
    const standing = await standingNow(old, config, project, action, row?.plan_json);
    // AFS-427: hosts typed at its launch go again, as rw's on the workspace, in check mode.
    if (
      old.typedHosts &&
      !(access?.admin === true || atLeast(access?.onWorkspace(project.workspace), 'rw'))
    )
      return refuse(
        403,
        `Run #${old.number} ran on hosts not in its inventory (${old.typedHosts.hosts.join(', ')}): running it again needs rw on the workspace`,
      );
    if (!rw && commit === 'newest' && ownBranch)
      return refuse(
        403,
        `Run #${old.number} ran another branch than its operation names: running it again needs rw on ${old.flow.file}`,
      );
    // AFS-570: never more than this person could start now.
    const onlyFailed = await wentBadly(old, body);
    const rule = againRule(
      who,
      dev ? 'other' : standing,
      askedOfRun(old, action, onlyFailed, {
        mode,
        newest: commit === 'newest',
        // A form starts nothing step by step: nor does it repeat a run that was.
        step: !!body.step || (who === 'form' && !!row?.step_json && body.step !== null),
      }),
    );
    if (!rule.ok) return refuse(403, notTheirs(old, !!dev, action, standing, rule.why, true));

    // AFS-214: the step-by-step part: as the run was asked (absent), none (null), or new.
    let step: StepAsked | null;
    if (body.step === undefined) step = row?.step_json ? askedOf(row.step_json) : null;
    else if (body.step === null) step = null;
    else {
      const asked = stepAsked(body.step, deps.stepTimeoutMinutes ?? STEP_TIMEOUT_MINUTES);
      if (asked && 'error' in asked) return refuse(400, asked.error, 'step');
      step = asked ?? null;
    }
    // ADR-0038 §1: a debug run looks into the run's variables: rw on the flow, or operator where
    // the workspace lets operators debug (AFS-179).
    if (step?.debug) {
      const why = await debugRefusal(deps.db, project.workspace, level, old.flow.file);
      if (why) return refuse(403, why, 'step');
    }

    // A run held to fewer devices than its operation's runs again on those, never on the rest.
    const was = row?.plan_json ? (JSON.parse(row.plan_json) as RunPlan) : undefined;
    const held = heldDevices(row?.plan_json);
    // Its chosen hosts take the place of the run's limit.
    const ofHosts = body.reasons || (body.hosts ?? 'all') !== 'all' ? { heldToHosts: true } : {};
    // The launch's checks, with the run's inputs, at its commit or the newest.
    const inputs = (await queue.inputsOf(id)) ?? {};
    const typed = Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, valueText(v)]));
    const {
      environment: _environment,
      inventory: _inventory,
      inventoryId: _inventoryId,
      eeImage: _eeImage,
      limit: _limit,
      ...fixed
    } = config;
    const prepared =
      commit === 'same'
        ? await prepareLaunch(
            deps,
            {
              ...fixed,
              ...(old.inventory ? { inventory: old.inventory } : {}),
              // AFS-424: its workspace inventory, at the newest version (as its credentials are).
              ...(old.workspaceInventory ? { inventoryId: old.workspaceInventory.id } : {}),
              ...(old.eeImage ? { eeImage: old.eeImage } : {}),
            },
            {
              commit: old.commit,
              mode,
              exact: true,
              inputs: typed,
              values: inputs,
              limit: old.limit ?? '',
              ...held,
              ...ofHosts,
              ...(old.typedHosts ? { typedHosts: old.typedHosts } : {}),
            },
            false,
          )
        : await prepareLaunch(
            deps,
            forLauncher(config, action, rw),
            {
              ...(ownBranch && old.ref ? { ref: old.ref } : {}),
              mode,
              inputs: typed,
              values: inputs,
              limit: old.limit ?? '',
              ...held,
              ...ofHosts,
              ...(old.typedHosts ? { typedHosts: old.typedHosts } : {}),
            },
            true,
          );
    if (!prepared.ok)
      return {
        status: refusedStatus(prepared),
        error: refusedError(prepared),
        message: `${prepared.problems[0]?.message ?? 'The run cannot run again'}${
          // AFS-593: nobody can confirm them here, and the hosts can be chosen.
          refusedError(prepared) === 'confirm_devices' ? '. Choose the hosts to run again' : ''
        }`,
      };
    const launch = prepared.launch;
    let atMost = was?.atMost;
    if (rule.held) {
      const not = await heldNow({
        config,
        project,
        action,
        old,
        inputs,
        mode,
        who,
        newest: commit === 'newest',
        more: {
          ...held,
          ...ofHosts,
          ...(old.typedHosts ? { typedHosts: old.typedHosts } : {}),
        },
        keep: (counts) => {
          atMost = counts;
        },
      });
      if (not) return not;
    }

    // The flow at the commit that runs: its steps for the pause points, its titles for the sets.
    const nodes = await nodesAt(old, launch.commit, launch.flow.file);
    // AFS-324: a step's key is its step, as when launching.
    if (step?.points.length) {
      const on = pointsOnSteps(step.points, nodes ?? []);
      if ('error' in on)
        return refuse(
          422,
          `A pause point (${on.point}) is not a step of the flow at commit ${launch.commit.slice(0, 12)}`,
          'step',
        );
      step = { ...step, points: on.points };
    }

    // Which hosts.
    const choice = body.hosts ?? 'all';
    let relaunchOf: RelaunchOf = { id: old.id, number: old.number, hosts: 'all' };
    let names: string[] | undefined;
    // AFS-438: hosts by explicit reasons; a set of hosts and reasons do not go together.
    if (body.reasons) {
      if (body.hosts !== undefined && body.hosts !== 'all')
        return refuse(422, 'Name reasons or hosts, not both', 'reasons');
      const view = (await queue.view(id)) as ViewOfHosts | undefined;
      const { reasons } = await setsOf(old, view, nodes);
      names = hostsOfReasons(reasons, body.reasons);
      if (!names.length)
        return refuse(
          422,
          `Run #${old.number} has no hosts for ${body.reasons.join(', ')}: pick a reason it has`,
          'reasons',
        );
      if (names.length > MAX_LIMIT_HOSTS)
        return refuse(422, `A run again takes at most ${MAX_LIMIT_HOSTS} hosts`, 'reasons');
      if (names.some((n) => n.includes(REDACTED))) return refuse(422, HIDDEN_NAME, 'reasons');
      if (names.some((n) => !aHost(n) || /[\n\r\0]/.test(n)))
        return refuse(422, 'A host name of this run cannot be put in a limit', 'reasons');
      relaunchOf = {
        id: old.id,
        number: old.number,
        hosts: 'reasons',
        count: names.length,
        reasons: [...body.reasons],
      };
    }
    // AFS-332 (ADR-0041 §3): a run lost with its worker, again on another worker.
    // AFS-469: or with the server itself, also in a release that kept no reason of it.
    const lostWorker = old.state === 'lost' && old.ranOn ? old.ranOn : undefined;
    // The built-in worker is back when it answers this: a run kept from it could wait for ever.
    if (body.avoidWorker && (!lostWorker || lostWorker.id === BUILT_IN))
      return refuse(
        422,
        `Run #${old.number} was not lost with a remote worker: it runs again where its targets say`,
        'avoidWorker',
      );
    if (body.reasons) {
      // settled above
    } else if (choice === 'not-finished') {
      if (!lostWorker)
        return refuse(
          422,
          `Only a run lost with its worker has hosts not finished: run #${old.number} was not`,
          'hosts',
        );
      // By what is known now: a late report fills in the hosts it finished.
      const record = await queue.contactRecord(old.id);
      const report = record.late?.hosts
        ? { hosts: record.late.hosts }
        : await lostReportOf(queue, old);
      names = notFinished(report).filter(aHost);
      if (!report?.hosts.length) return refuse(422, unknownHosts(old.number), 'hosts');
      if (!names.length)
        return refuse(
          422,
          `Every host of run #${old.number} finished before contact was lost: there is no host to run again`,
          'hosts',
        );
      if (names.length > MAX_LIMIT_HOSTS)
        return refuse(422, `A run again takes at most ${MAX_LIMIT_HOSTS} hosts`, 'hosts');
      if (names.some((n) => n.includes(REDACTED))) return refuse(422, HIDDEN_NAME, 'hosts');
      if (names.some((n) => /[\n\r\0]/.test(n)))
        return refuse(422, 'A host name of this run cannot be put in a limit', 'hosts');
      relaunchOf = { id: old.id, number: old.number, hosts: 'not-finished', count: names.length };
    } else if (choice !== 'all') {
      const view = (await queue.view(id)) as ViewOfHosts | undefined;
      const { sets } = await setsOf(old, view, nodes);
      // AFS-256: the hosts the run reached, as the sets count them (never one with no name).
      const hosts = [
        ...new Set(
          [
            ...(devicesOnly(view, old.controllerSteps)?.summary?.hosts ?? []),
            ...(view?.step?.stopped?.hosts ?? []),
            ...sets.notOk,
            // AFS-469: a lost run's hosts that only its events name.
            ...(lostWorker
              ? ((await lostReportOf(queue, old))?.hosts ?? []).map((h) => h.host)
              : []),
          ].filter(aHost),
        ),
      ];
      if (!hosts.length)
        return refuse(
          422,
          old.state === 'lost' || endedShort(view as ViewOfEnd | undefined)
            ? unknownHosts(old.number)
            : `Run #${old.number} has no hosts to choose from: it reached none`,
          'hosts',
        );
      if (Array.isArray(choice)) {
        // The controller is no device to choose: it runs its steps again whatever is chosen.
        names = [...new Set(choice)].filter(
          (n) => !(old.controllerSteps && CONTROLLERS.has(n) && !hosts.includes(n)),
        );
        const unknown = names.find((n) => !hosts.includes(n));
        if (unknown)
          return refuse(
            422,
            `${unknown.slice(0, 200)} was not a host of run #${old.number}`,
            'hosts',
          );
      } else
        names = chosenHosts(
          sets,
          choice as Exclude<HostChoice, 'all'>,
          !!body.includeHandled,
        ).filter(aHost);
      if (!names.length)
        return refuse(
          422,
          emptyWords(Array.isArray(choice) ? 'not-ok' : choice, old.number),
          'hosts',
        );
      if (names.length > MAX_LIMIT_HOSTS)
        return refuse(422, `A run again takes at most ${MAX_LIMIT_HOSTS} hosts`, 'hosts');
      if (names.some((n) => n.includes(REDACTED))) return refuse(422, HIDDEN_NAME, 'hosts');
      if (names.some((n) => !aHost(n) || /[\n\r\0]/.test(n)))
        return refuse(422, 'A host name of this run cannot be put in a limit', 'hosts');
      relaunchOf = {
        id: old.id,
        number: old.number,
        hosts: Array.isArray(choice) ? 'chosen' : choice,
        count: names.length,
      };
    } else names = await chosenBefore(old.id, was);

    // AFS-587: a playbook runs on every host of its limit file, whatever the flow starts on: a host
    // that is no longer one of the launch's devices must not get there.
    const may = [
      ...(launch.devices ?? []),
      ...(launch.limitHosts ?? []),
      ...(launch.needsController ? CONTROLLERS : []),
    ];
    const gone = launch.devices && names?.filter((n) => !may.includes(n));
    // AFS-593: a run that had no other host has none to choose.
    const reached = gone?.length
      ? (devicesOnly((await queue.view(id)) as ViewOfHosts | undefined, old.controllerSteps)
          ?.summary?.hosts ?? [])
      : [];
    if (gone?.length)
      return refuse(
        422,
        `${gone.slice(0, 5).join(', ').slice(0, 300)}${gone.length > 5 ? ` and ${gone.length - 5} more` : ''} ${gone.length === 1 ? 'is' : 'are'} not among the devices this would run on now (${launch.devices?.slice(0, 5).join(', ').slice(0, 300)}${(launch.devices?.length ?? 0) > 5 ? ', …' : ''}). ${reached.some((h) => may.includes(h)) ? 'Choose the hosts to run again' : 'Start the operation in place of running this again'}`,
        'hosts',
      );

    if (body.avoidWorker && lostWorker)
      relaunchOf = { ...relaunchOf, avoidWorker: { id: lostWorker.id, name: lostWorker.name } };

    // AFS-437: what runs again stays inside the publication's scope, as at launch: the hosts
    // chosen, on the inventory it runs with now.
    const within = names ? { ...launch, limit: names.join(',') } : launch;
    const outside = await scopeRefusal(deps, config, { launch: within, form: prepared.form });
    if (outside) return { status: outside.status, ...outside.body };
    if (within.scope) launch.scope = within.scope;

    // AFS-432: the hosts chosen are devices; a wrapped playbook whose plays work on the
    // controller needs localhost in the limit file too, as the launch worked it out at the
    // commit that runs, or those plays would match nothing.
    // AFS-571: as does a step whose own target is the controller.
    // AFS-587: with no hosts chosen it is the launch's own, as the plan says.
    const limitFile = names
      ? [
          ...names,
          ...[
            ...(launch.limitHosts ?? []),
            ...(launch.needsController ? ['localhost'] : []),
          ].filter(
            (h, i, all) => CONTROLLERS.has(h) && !names?.includes(h) && all.indexOf(h) === i,
          ),
        ]
      : launch.limitHosts;

    // AFS-471: said here to a check too; the queue holds to it when the run is made.
    try {
      await queue.noRerunGoing(old.id, limitFile);
    } catch (e) {
      if (e instanceof RerunGoing) return refuse(409, e.message);
      throw e;
    }

    const plan: RelaunchPlan = {
      commit: launch.commit,
      ...(commit === 'same'
        ? old.ref
          ? { ref: old.ref }
          : {}
        : launch.ref
          ? { ref: launch.ref }
          : {}),
      flow: launch.flow,
      mode,
      ...(launch.inventory ? { inventory: launch.inventory } : {}),
      ...(launch.workspaceInventory ? { workspaceInventory: launch.workspaceInventory } : {}),
      ...(launch.typedHosts ? { typedHosts: launch.typedHosts } : {}),
      ...(launch.eeImage ? { eeImage: launch.eeImage } : {}),
      // The hosts chosen take the place of the limit (ADR-0038 §2).
      ...(launch.limit && !names ? { limit: launch.limit } : {}),
      // AFS-238: the credentials its configuration gives now, not the ones the old run had.
      credentials: launch.credentials,
      ...(commit === 'newest'
        ? {
            inputs: launch.inputs,
            shown: withoutSecrets(launch, prepared.form.fields).inputs,
            targets: launch.targets,
          }
        : {}),
      step,
      ...(limitFile ? { limitHosts: limitFile } : {}),
      relaunchOf,
    };
    // AFS-436: the facts it runs with, the hosts it is limited to among them.
    const { publication: now, ...facts } = planOf(
      names ? { ...launch, limitedTo: names } : launch,
      prepared.form,
    );
    // A repeat of a published commit is one of it still, once the publication runs another.
    const publication =
      commit === 'same' && now === 'other' && standing === 'once' && !old.schedule
        ? (publicationIn(row?.plan_json) ?? (old.published ? 'pinned' : undefined))
        : now;
    const runPlan: RunPlan = {
      ...facts,
      ...(publication ? { publication } : {}),
      ...(atMost ? { atMost } : {}),
      again: { run: old.id, ...(names ? { hosts: names } : {}) },
    };
    return {
      plan,
      runPlan,
      ...(names ? { names } : {}),
      devices: async () => {
        const starts = launch.devices
          ? undefined
          : await startsOn(config, names ? unlimited(prepared) : prepared);
        const hosts = launch.devices
          ? (names ?? (launch.limitHosts ?? launch.devices).filter((h) => !CONTROLLERS.has(h)))
          : // A chosen host may have left the groups the flow runs on: Ansible skips it then.
            names && starts
            ? names.filter((h) => starts.includes(h))
            : (names ?? starts);
        if (!hosts) return {};
        const had = await devicesOfOld(old, was, nodes);
        const added = had.size ? hosts.filter((h) => !had.has(h)) : [];
        return { devices: hosts, ...(added.length ? { added } : {}) };
      },
    };
  };

  /**
   * AFS-436: what Run again with this body would run, as a plan and its fingerprint, to send back
   * with it. Nothing runs.
   */
  app.post<{ Params: { id: string }; Body: RelaunchBody | undefined }>(
    '/api/v1/runs/:id/relaunch/check',
    {
      schema: { ...ID, body: RELAUNCH_BODY },
      preValidation: async (request) => {
        request.body ??= {};
      },
    },
    async (request, reply: FastifyReply) => {
      if (!signedIn(request, reply)) return reply;
      const settled = await settle(request, request.params.id, request.body ?? {});
      if (!settled) return reply.code(404).send(NONE);
      if ('status' in settled) {
        const { status, ...refusal } = settled;
        return reply.code(status).send(refusal);
      }
      // AFS-595: and the devices by name, which of them the run did not have: a group may have
      // others than it had then.
      return {
        plan: settled.runPlan,
        expect: fingerprintOf(settled.runPlan),
        ...(await settled.devices()),
      };
    },
  );

  app.post<{ Params: { id: string }; Body: RelaunchBody | undefined }>(
    '/api/v1/runs/:id/relaunch',
    {
      schema: { ...ID, body: RELAUNCH_BODY },
      // 1.1's Run again sends no body: that is `{}`.
      preValidation: async (request) => {
        request.body ??= {};
      },
    },
    async (request, reply: FastifyReply) => {
      // ro on the run's flow: checked before (api/catalog.ts); operator, or its form's runner, here.
      const me = signedIn(request, reply);
      if (!me) return reply;
      const body = request.body ?? {};
      const settled = await settle(request, request.params.id, body);
      if (!settled) return reply.code(404).send(NONE);
      if ('status' in settled) {
        const { status, ...refusal } = settled;
        return reply.code(status).send(refusal);
      }
      const { plan, runPlan, names } = settled;
      // AFS-436: run again only what the caller was shown.
      const refused = planRefusal({
        plan: runPlan,
        expect: body.expect,
        required:
          !!me.token &&
          plan.mode === 'real' &&
          (versionOf(request.originalUrl) === 'v2' || viaMcp(request)),
        checkAt: 'POST /api/v2/runs/<id>/relaunch/check',
      });
      if (refused) return reply.code(refused.status).send(refused.body);
      // The audit entry says which hosts (the set, how many, the first names) and how it runs.
      request.auditDetail = {
        hosts: plan.relaunchOf.hosts,
        ...(plan.relaunchOf.reasons ? { reasons: plan.relaunchOf.reasons } : {}),
        ...(plan.relaunchOf.avoidWorker ? { notOn: plan.relaunchOf.avoidWorker.name } : {}),
        ...(names
          ? {
              count: String(names.length),
              names: names.length > 100 ? [...names.slice(0, 100), '…'] : names,
            }
          : {}),
        commit: body.commit ?? 'same',
        ...(plan.step
          ? {
              step: plan.step.debug ? 'debug' : plan.step.every ? 'every step' : 'pause points',
            }
          : {}),
      };
      let run: Run | undefined;
      try {
        run = await queue.relaunch(
          request.params.id,
          me,
          plan,
          new Date(),
          request.idempotency,
          runPlan,
        );
      } catch (e) {
        // Another one started since the check above (several sent at once).
        if (!(e instanceof RerunGoing)) throw e;
        const { status, ...refusal } = refuse(409, e.message);
        return reply.code(status).send(refusal);
      }
      if (!run) return reply.code(404).send(NONE);
      request.log.info(
        {
          by: me.login,
          run: run.id,
          number: run.number,
          of: request.params.id,
          hosts: plan.relaunchOf.hosts,
          ...(names ? { count: names.length } : {}),
          mode: run.mode,
        },
        'Run queued again',
      );
      return reply.code(201).send(run);
    },
  );
}
