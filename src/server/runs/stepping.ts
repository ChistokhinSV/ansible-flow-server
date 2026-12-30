// AFS-177: step-by-step runs (the designer's ADR-0039). A launch may ask that its run pause before
// each step (or only at pause points); the run is one ansible-playbook process whose `afd_step`
// strategy waits there, driven through control.json in the run folder by the designer's
// StepDriver, which the executor keeps while the run goes here.
//
//   POST /api/v1/runs/:id/step          {command: step|continue|pause|stop|retry, pause?, points?, failures?}
//   POST /api/v1/runs/:id/inspect       AFS-179: variables, evaluate and watch at a debug run's pause
//   GET  /api/v1/runs/:id/debug         AFS-179: what was looked at in a debug run's pauses (kept)
//   GET  /api/v1/projects/:id/pause-points?path=   your pause points on a flow
//   PUT  /api/v1/projects/:id/pause-points?path=   {points, failures?}: kept, and sent to your runs
//   GET  /api/v1/projects/:id/watches?path=        AFS-250: your watch expressions on a flow
//   PUT  /api/v1/projects/:id/watches?path=        {exprs}: kept for you (not per browser)
//
// Who drives: whoever may stop the run (operator on its flow, which the person who launched it
// is, and administrators). A paused run keeps its container, its place among the runs at once and
// its lease; a pause nobody answers stops the run by itself (AFS_RUN_STEP_TIMEOUT_MINUTES).
// AFS-179 (ADR-0038 §1): a debug run is driven and looked into only by the person who launched it
// and administrators; others watching see the pause and its reason (Stop stays an operator's).

import {
  type FailureFilters,
  type InspectAnswer,
  type InspectArgs,
  type InspectOp,
  normalPoints,
  type PointSpec,
  pointNode,
  type StepCommand,
  type StepPause,
} from '@ansible-flow/core/run/step';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { atLeast } from '../access/grants';
import type { Level } from '../access/types';
import { closeGates } from '../approvals/gates';
import { signedIn } from '../auth/guards';
import type { SessionUser } from '../auth/sessions';
import type { Schema } from '../db/schema';
import { flowAt } from '../launch/configs';
import type { StepAsked, StepRequest } from '../launch/prepare';
import type { Git } from '../projects/git';
import { getProject, getWorkspace } from '../projects/store';
import { pointsProblem } from './condition';
import { debugKept } from './debugStore';
import type { FlowStep } from './hostSets';
import { pointsOnSteps } from './pointSteps';

export type { StepRequest };

import type { RunHub } from './hub';
import { withNames } from './people';
import { ACTIVE, type RunQueue } from './queue';
import { playTitle } from './words';

export const STEP_COMMANDS = ['step', 'continue', 'pause', 'stop', 'retry'] as const;
/** AFS-179: what a paused debug run answers (ADR-0040 §2). */
export const INSPECT_OPS = ['scopes', 'vars', 'facts', 'eval', 'watch'] as const;
/** At most this many pause points on one flow. */
export const MAX_POINTS = 200;
/** AFS-250: at most this many watches per person and flow (a watch asks for 20 at most). */
export const MAX_WATCHES = 20;
/** How long a pause waits when the server says nothing (minutes). */
export const STEP_TIMEOUT_MINUTES = 60;

const ULIDISH = { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$' };
/** The longest condition, log message or expression a debug run is sent. */
export const MAX_EXPR = 2000;
/** AFS-179 (ADR-0040 §6): a pause point: a node id, or one with settings. */
export const POINT_SCHEMA = {
  anyOf: [
    ULIDISH,
    {
      type: 'object',
      additionalProperties: false,
      required: ['node'],
      properties: {
        node: ULIDISH,
        condition: { type: 'string', maxLength: MAX_EXPR },
        hits: { type: 'integer', minimum: 1, maximum: 1_000_000 },
        log: { type: 'string', maxLength: MAX_EXPR },
      },
    },
  ],
};
/** AFS-179 (ADR-0040 §7): which failures pause a debug run. */
export const FAILURES_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: { failed: { type: 'boolean' }, unreachable: { type: 'boolean' } },
};
/** The launch body's `step`. */
export const STEP_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    every: { type: 'boolean' },
    points: { type: 'array', maxItems: MAX_POINTS, items: POINT_SCHEMA },
    timeoutMinutes: { type: 'integer', minimum: 1, maximum: 24 * 60 },
    // AFS-214 (ADR-0038 §1): a debug run, and pause when a host fails.
    debug: { type: 'boolean' },
    pauseOnFailure: { type: 'boolean' },
    // AFS-179: the failure filters (failed, unreachable); else pauseOnFailure says failed.
    failures: FAILURES_SCHEMA,
  },
};

/**
 * What a launch's `step` asks for, with the server's longest pause; a refusal in words when it
 * asks for nothing (no every step, no pause point) or for a longer pause than the server allows.
 */
export function stepAsked(
  asked: StepRequest | undefined,
  maxMinutes: number,
): StepAsked | { error: string } | undefined {
  if (!asked) return undefined;
  // AFS-179: one point per step; settings only count in a debug run (a plain run pauses there).
  const points = normalPoints(asked.points ?? []).map((p) => (asked.debug ? p : pointNode(p)));
  const every = asked.every ?? points.length === 0;
  if (!every && points.length === 0)
    return { error: 'A step-by-step run pauses before every step or at pause points: name some' };
  // AFS-310: a condition that cannot parse never pauses: refused before the run starts.
  const broken = asked.debug ? pointsProblem(points) : undefined;
  if (broken) return { error: broken };
  const minutes = asked.timeoutMinutes ?? maxMinutes;
  if (minutes > maxMinutes)
    return {
      error: `A pause waits at most ${maxMinutes} minutes on this server (AFS_RUN_STEP_TIMEOUT_MINUTES)`,
    };
  // ADR-0040 §7: a debug run pauses where a host failed unless told not to.
  const failures = asked.debug
    ? {
        failed: asked.failures?.failed ?? asked.pauseOnFailure ?? true,
        ...(asked.failures?.unreachable ? { unreachable: true } : {}),
      }
    : undefined;
  return {
    every,
    points,
    timeoutS: minutes * 60,
    ...(asked.debug ? { debug: true } : {}),
    ...(asked.pauseOnFailure || failures?.failed ? { pauseOnFailure: true } : {}),
    ...(failures ? { failures } : {}),
  };
}

/** AFS-179: the failure filters a debug run starts with (none for other runs). */
export function failuresOf(step: Pick<StepAsked, 'debug' | 'pauseOnFailure' | 'failures'>) {
  if (!step.debug) return undefined;
  return step.failures ?? { failed: step.pauseOnFailure ?? true };
}

/** AFS-179: what a request asks a paused debug run. */
export type InspectAsk = InspectArgs & { op: InspectOp };

/** What a driver of a run asks of it: a command, new pause points, failure filters. */
export interface DriveAsk {
  command?: StepCommand;
  /** The pause that Step, Continue or Retry was given for (its id); none: whichever is current. */
  pause?: string;
  points?: PointSpec[];
  failures?: FailureFilters;
}

/** What the executor answers for a run going here. */
export interface Stepper {
  /**
   * Drives a step-by-step run going on this server: undefined when it is not going here; else
   * the refusal in words (a command that does not fit its state), or none when it was sent.
   */
  drive(
    run: string,
    ask: DriveAsk,
    by: string,
  ): Promise<{ error?: string; paused?: boolean } | undefined>;
  /**
   * AFS-179: asks a debug run going here about its pause, waiting for the answer: undefined when
   * the run is not going here.
   */
  inspect?(run: string, ask: InspectAsk): Promise<InspectAnswer | undefined>;
}

/**
 * Whether a command fits a step-by-step run's state: Step and Continue answer a pause, Pause
 * pauses a run that goes, Stop ends it either way. The refusal in words; none when it fits.
 */
export function refusalFor(command: StepCommand, paused: boolean): string | undefined {
  if ((command === 'step' || command === 'continue') && !paused)
    return 'The run is not paused: Pause pauses it before its next step';
  if (command === 'pause' && paused) return 'The run is paused already';
  if (command === 'retry' && !paused)
    return 'The run is not paused: Retry is offered where hosts failed a step';
  return undefined;
}

/**
 * Why Step, Continue or Retry given for the pause `named` does not go to the run as it is now: the
 * run went on, or waits at another pause, which the person did not see. A client that names no
 * pause means the current one. Stop and Pause are the run's, wherever it is.
 */
export function pauseRefusal(
  command: StepCommand | undefined,
  named: string | undefined,
  now: (Pick<StepPause, 'id'> & Partial<Pick<StepPause, 'play' | 'kind'>>) | undefined,
): string | undefined {
  if (!named || !command || command === 'stop' || command === 'pause' || now?.id === named)
    return undefined;
  if (!now) return 'Nothing was sent: the run went on from that pause since';
  const where = now.play
    ? `, ${now.kind === 'failure' ? 'after' : 'before'} ${playTitle(now.play)}`
    : '';
  return `Nothing was sent: the run waits at another pause now${where}. Look at it, then say how it goes on`;
}

/**
 * AFS-179 (ADR-0038 §1): whether someone at `level` on a flow may start a debug run of it (it
 * looks into the hosts' variables): rw, or operator where the workspace lets operators debug.
 * The refusal in words; none when they may.
 */
export async function debugRefusal(
  db: Kysely<Schema>,
  workspace: string,
  level: Level | undefined,
  file: string,
): Promise<string | undefined> {
  if (atLeast(level, 'rw')) return undefined;
  if (atLeast(level, 'operator') && (await getWorkspace(db, workspace))?.operatorsDebug)
    return undefined;
  return `A debug run needs rw on ${file} (or operator, where the workspace lets operators debug)`;
}

/**
 * AFS-179 (ADR-0038 §1): who drives a debug run and looks into it: the person who launched it,
 * and administrators. Others watching see the pause and its reason only.
 */
export function mayDebugRun(me: Pick<SessionUser, 'login' | 'admin'>, launcher: string): boolean {
  return me.admin || me.login === launcher;
}

/**
 * AFS-253: a debug run as someone who does not drive it reads it: where it pauses (the points'
 * steps), not the points' conditions and log messages, which may hold a literal value.
 */
export function forReader<
  T extends { step?: { debug?: boolean; points?: PointSpec[] }; requestedBy: { login: string } },
>(run: T, me: Pick<SessionUser, 'login' | 'admin'>): T {
  if (!run.step?.debug || !run.step.points || mayDebugRun(me, run.requestedBy.login)) return run;
  return { ...run, step: { ...run.step, points: run.step.points.map(pointNode) } };
}

/**
 * AFS-259: an expression as the run takes it, without the {{ }} around it (the page strips them
 * too); braces on one side only go as well, so the run answers about the expression. {% %} stays,
 * for the run to refuse.
 */
export function bareExpr(expr: string): string {
  let e = expr.trim();
  const opens = e.startsWith('{{');
  const closes = e.endsWith('}}');
  if (opens) e = e.slice(2);
  if (closes && (opens || !e.includes('{{'))) e = e.slice(0, -2);
  return quotedDelimiters(e.trim() || expr);
}

/** Two characters that open or close a Jinja block: the run refuses any of them in an expression. */
const DELIMITER = /^(\{\{|\}\}|\{%|%\}|\{#|#\})$/;

/**
 * AFS-369 R3E4-3: the run refuses an expression holding {{, }}, {% or %} anywhere, as a way out of
 * the one expression it renders, even inside a quoted string ("a}}b"), and then gave {% %} as the
 * reason. Such a string is sent cut in two where the pair is and joined back by Jinja
 * (("a}" ~ "}b"): the same value, without the pair. Outside strings they stay, for the run to
 * refuse; a string left open is cut too, so the run says the quote is not closed.
 */
export function quotedDelimiters(expr: string): string {
  let out = '';
  let i = 0;
  while (i < expr.length) {
    const quote = expr[i] as string;
    if (quote !== '"' && quote !== "'") {
      out += quote;
      i += 1;
      continue;
    }
    // The string's text, up to its closing quote (a backslash escapes the next character).
    let j = i + 1;
    while (j < expr.length && expr[j] !== quote) j += expr[j] === '\\' ? 2 : 1;
    const closed = j < expr.length;
    const body = expr.slice(i + 1, Math.min(j, expr.length));
    const pieces: string[] = [];
    let piece = '';
    for (let k = 0; k < body.length; k += 1) {
      const ch = body[k] as string;
      // An escape goes whole into its piece: a cut never falls between a backslash and what it escapes.
      if (ch === '\\') {
        piece += body.slice(k, k + 2);
        k += 1;
        continue;
      }
      piece += ch;
      if (DELIMITER.test(ch + (body[k + 1] ?? ''))) {
        pieces.push(piece);
        piece = '';
      }
    }
    if (pieces.length === 0) out += expr.slice(i, closed ? j + 1 : j);
    else {
      pieces.push(piece);
      const joined = pieces.map((p) => `${quote}${p}${quote}`).join(' ~ ');
      out += closed ? `(${joined})` : `(${joined.slice(0, -1)}`;
    }
    i = closed ? j + 1 : expr.length;
  }
  return out;
}

/**
 * AFS-259: a debug run's view as someone who does not drive it reads it (GET /view, /events): the
 * points' steps and hit counts, not their conditions and log messages, and none of the log points'
 * lines (rendered from the hosts' values). Other views are as they are.
 */
export function viewForReader<V>(
  view: V,
  run: { step?: { debug?: boolean }; requestedBy: { login: string } },
  me: Pick<SessionUser, 'login' | 'admin'>,
): V {
  if (!run.step?.debug || mayDebugRun(me, run.requestedBy.login)) return view;
  const step = (view as { step?: Record<string, unknown> } | undefined)?.step;
  if (!step) return view;
  const { logs: _logs, settings, ...rest } = step;
  const kept = Array.isArray(settings)
    ? settings.map((p) => {
        const { condition: _c, log: _l, ...point } = p as Record<string, unknown>;
        return point;
      })
    : undefined;
  return { ...view, step: { ...rest, ...(kept ? { settings: kept } : {}) } } as V;
}

/**
 * AFS-259: a log point's line in a debug run's output ("Log point Pre-checks · sw-edge-01: …", the
 * engine's afd_step strategy writes them) as someone who does not drive the run reads it: where,
 * not what it wrote.
 */
// Ansible's colour codes (ESC [ ... m) may come before it.
const LOG_LINE = new RegExp(
  `^((?:${String.fromCharCode(27)}\\[[0-9;]*m)*)Log point ((?:.*? · [^\\s:]+)|[^:]*): (?:the (?:condition|log message|point) failed: )?.*$`,
  'gm',
);
export function outputForReader(text: string): string {
  // The host comes after " · " (a step's title may hold ": " itself); a line without one names
  // only the step.
  return text.replace(
    LOG_LINE,
    (_all, colour: string, where: string) =>
      `${colour}Log point ${where}: (only who launched the run reads this)`,
  );
}

export interface StepRouteDeps {
  queue: RunQueue;
  db: Kysely<Schema>;
  hub?: RunHub;
  /** The executor's drivers; none: this server runs no flows. */
  stepper?: Stepper;
  /** AFS-185: an approval closed because its run was stopped. */
  gateClosed?: (run: string, gate: string) => void;
  /** AFS-324: the projects' repositories: pause points are checked against the flow's steps. */
  git?: Git;
}

/** AFS-324: a flow's steps at a commit; undefined when it cannot be read there. */
export async function stepsAt(
  git: Git | undefined,
  project: string,
  commit: string | undefined,
  file: string,
): Promise<FlowStep[] | undefined> {
  if (!git || !commit) return undefined;
  const flow = await flowAt(git, project, commit, file).catch(() => undefined);
  return flow && 'doc' in flow && flow.doc ? (flow.doc.nodes as unknown as FlowStep[]) : undefined;
}

const text = (max: number, min = 0) => ({ type: 'string', minLength: min, maxLength: max });
const ID = { type: 'object', properties: { id: text(64, 1) }, required: ['id'] };
const PATH = { type: 'object', properties: { path: text(500, 1) }, required: ['path'] };
const HOST = text(300, 1);
// AFS-391: one schema with both types, not anyOf with the text first. Request validation coerces,
// and with anyOf a list index 0 became the text "0", which the engine takes for a dictionary key
// ("no such variable: name/0"). A value that already has one of the listed types is left as sent.
const NAME_OR_INDEX = { type: ['integer', 'string'], minimum: 0, maxLength: 1000 };
/** AFS-179: the body of POST /runs/:id/inspect (ADR-0040 §2's ops). */
const INSPECT_BODY = {
  type: 'object',
  additionalProperties: false,
  required: ['op'],
  properties: {
    op: { type: 'string', enum: [...INSPECT_OPS] },
    host: HOST,
    hosts: { type: 'array', maxItems: 5000, items: HOST },
    scope: { type: 'string', enum: ['inputs', 'host', 'flow', 'facts'] },
    path: { type: 'array', maxItems: 64, items: NAME_OR_INDEX },
    start: { type: 'integer', minimum: 0 },
    count: { type: 'integer', minimum: 1, maximum: 1000 },
    facts: { type: 'boolean' },
    expr: text(MAX_EXPR, 1),
    exprs: { type: 'array', minItems: 1, maxItems: 20, items: text(MAX_EXPR, 1) },
    timeout: { type: 'number', minimum: 0.1, maximum: 10 },
  },
};

export function registerStepping(app: FastifyInstance, deps: StepRouteDeps): void {
  const { queue, db } = deps;

  app.post<{
    Params: { id: string };
    Body: DriveAsk;
  }>(
    '/api/v1/runs/:id/step',
    {
      schema: {
        params: ID,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            command: { type: 'string', enum: [...STEP_COMMANDS] },
            pause: text(200, 1),
            points: { type: 'array', maxItems: MAX_POINTS, items: POINT_SCHEMA },
            failures: FAILURES_SCHEMA,
          },
        },
      },
    },
    async (request, reply) => {
      // operator on the run's flow: checked before (api/catalog.ts).
      const me = signedIn(request, reply);
      if (!me) return reply;
      const { command, pause, failures } = request.body ?? {};
      let points = request.body?.points ? normalPoints(request.body.points) : undefined;
      if (!command && !points && !failures)
        return reply.code(400).send({
          error: 'invalid',
          message: 'Say a command (step, continue, pause, stop, retry)',
        });
      // AFS-310: a condition that cannot parse is refused, not sent to the run to never match.
      const broken = pointsProblem(points);
      if (broken) return reply.code(400).send({ error: 'invalid', message: broken });
      // The log says what was asked: the command, or "points" for new pause points alone.
      request.auditDetail = { command: command ?? (points ? 'points' : 'failures') };
      const run = await queue.get(request.params.id);
      if (!run) return reply.code(404).send({ error: 'not_found', message: 'No such run' });
      const refuse = (message: string) => reply.code(409).send({ error: 'conflict', message });
      if (!run.step) return refuse('This run is not step by step');
      // AFS-179: a debug run is its launcher's (and administrators') to drive; Stop stays an
      // operator's, as for any run.
      if (run.step.debug && command !== 'stop' && !mayDebugRun(me, run.requestedBy.login))
        return reply.code(403).send({
          error: 'forbidden',
          message: `Only ${run.requestedBy.login} (who launched it) or an administrator drives this debug run`,
        });
      if (command === 'retry' && !run.step.debug)
        return refuse('Retry is offered at a failure pause of a debug run');
      if (failures && !run.step.debug) return refuse('Pause on failure needs a debug run');
      if (!ACTIVE.includes(run.state)) return refuse('The run has ended');
      // AFS-324: a step's key is its step; a point on no step of the run's flow is refused.
      if (points?.length) {
        const steps = await stepsAt(deps.git, run.project, run.commit, run.flow.file);
        const on = steps ? pointsOnSteps(points, steps) : { points };
        if ('error' in on)
          return reply.code(422).send({ error: 'invalid', message: on.error, field: 'points' });
        points = on.points;
      }
      const driven = await deps.stepper?.drive(
        run.id,
        {
          ...(command ? { command } : {}),
          ...(command && pause ? { pause } : {}),
          ...(points ? { points: run.step.debug ? points : points.map(pointNode) } : {}),
          ...(failures ? { failures } : {}),
        },
        me.login,
      );
      if (driven) {
        if (driven.error) return refuse(driven.error);
        request.log.info(
          { by: me.login, run: run.id, number: run.number, command: command ?? 'points' },
          'Step-by-step run driven',
        );
        // AFS-205: Step, Continue and Stop answer the pause: the run is not paused any more
        // (its record says so a moment later), so the reply does not say it is.
        // AFS-485: who pressed Pause is kept, until someone lets the run go on: a pause nobody
        // pressed (a failure, a pause point, the first step) then names nobody.
        if (command && command !== 'stop')
          await queue.keepPausedBy(run.id, command === 'pause' ? me.login : undefined);
        // AFS-326: with the people's names: the page shows this answer in place of what it held.
        const [said = run] = await withNames(db, [(await queue.get(run.id)) ?? run]);
        const { pausedBefore: _was, pausedAfter: _after, ...going } = said;
        const answered =
          command === 'step' || command === 'continue' || command === 'stop' || command === 'retry';
        return reply
          .code(202)
          .send({ ...(answered ? going : said), ...(command ? { sent: command } : {}) });
      }
      // Not going here: queued, waiting at an approval, or on another server of the group.
      if (command === 'stop' && (run.state === 'queued' || run.state === 'waiting')) {
        const stopped = await queue.cancel(run.id, me.login);
        if (stopped?.state === 'cancelled') {
          for (const gate of await closeGates(db, run.id, me.login))
            deps.gateClosed?.(run.id, gate);
          deps.hub?.ended(run.id);
        }
        return reply.code(202).send(stopped && (await withNames(db, [stopped]))[0]);
      }
      if (run.state === 'queued') return refuse('The run has not started yet');
      if (run.state === 'waiting')
        return refuse('The run waits for an approval: it pauses again once it goes on');
      return refuse(
        'The run goes on another server of this group: open its page there to drive it',
      );
    },
  );

  // AFS-179 (ADR-0038 §1): a question to a paused debug run, answered in the reply (the run
  // writes it within its 100 ms tick; an evaluate takes at most its time limit).
  app.post<{ Params: { id: string }; Body: InspectAsk }>(
    '/api/v1/runs/:id/inspect',
    { schema: { params: ID, body: INSPECT_BODY } },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const ask = request.body;
      // Audited with the op and the expression, never what it answered (ADR-0038 §1).
      request.auditDetail = {
        op: ask.op,
        ...(ask.host ? { host: ask.host } : {}),
        ...(ask.expr !== undefined ? { expr: ask.expr } : {}),
        ...(ask.exprs ? { exprs: ask.exprs } : {}),
      };
      const run = await queue.get(request.params.id);
      if (!run) return reply.code(404).send({ error: 'not_found', message: 'No such run' });
      if (!run.step?.debug)
        return reply
          .code(409)
          .send({ error: 'conflict', message: 'This run is not a debug run: Debug starts one' });
      if (!mayDebugRun(me, run.requestedBy.login))
        return reply.code(403).send({
          error: 'forbidden',
          message: `Only ${run.requestedBy.login} (who launched it) or an administrator looks into this debug run`,
        });
      if (!ACTIVE.includes(run.state))
        return reply.code(410).send({ error: 'gone', message: 'The run has ended' });
      // AFS-259: an expression is taken with or without the {{ }} around it, as on the page.
      const asked: InspectAsk = {
        ...ask,
        ...(ask.expr !== undefined ? { expr: bareExpr(ask.expr) } : {}),
        ...(ask.exprs ? { exprs: ask.exprs.map(bareExpr) } : {}),
      };
      const answer = await deps.stepper?.inspect?.(run.id, asked);
      // AFS-499: the run says "No host does not wait at this pause" of a question that names none.
      if (answer?.error && !ask.host && ask.op !== 'watch')
        return { ...answer, error: 'Name the host to look at: one that waits at this pause' };
      if (!answer) {
        if (run.state === 'queued' || run.state === 'waiting')
          return reply
            .code(409)
            .send({ error: 'conflict', message: 'The run is not paused at a step' });
        return reply.code(409).send({
          error: 'conflict',
          message: 'The run goes on another server of this group: open its page there to debug it',
        });
      }
      if (answer.gone)
        return reply.code(410).send({
          error: 'gone',
          message: 'That pause has ended: the run went on',
        });
      // AFS-258: an expression the run refused (a lookup) is audited as refused, not as ok.
      if (answer.refused || (answer.results?.length && answer.results.every((r) => r.refused)))
        request.auditResult = 'refused';
      return answer;
    },
  );

  // AFS-179: what was looked at in a debug run's pauses (scopes and watches, masked as the run
  // answered them), kept with the run: a run that ended can be read later.
  app.get<{ Params: { id: string } }>(
    '/api/v1/runs/:id/debug',
    { schema: { params: ID } },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const run = await queue.get(request.params.id);
      if (!run) return reply.code(404).send({ error: 'not_found', message: 'No such run' });
      if (!mayDebugRun(me, run.requestedBy.login))
        return reply.code(403).send({
          error: 'forbidden',
          message: `Only ${run.requestedBy.login} (who launched it) or an administrator reads what its pauses showed`,
        });
      return { pauses: await debugKept(db, run.id) };
    },
  );

  type FlowQuery = { Params: { id: string }; Querystring: { path: string } };
  app.get<FlowQuery>(
    '/api/v1/projects/:id/pause-points',
    { schema: { params: ID, querystring: PATH } },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      return await pausePoints(db, me.id, request.params.id, request.query.path);
    },
  );

  app.put<FlowQuery & { Body: { points: PointSpec[]; failures?: FailureFilters } }>(
    '/api/v1/projects/:id/pause-points',
    {
      schema: {
        params: ID,
        querystring: PATH,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['points'],
          properties: {
            points: { type: 'array', maxItems: MAX_POINTS, items: POINT_SCHEMA },
            failures: FAILURES_SCHEMA,
          },
        },
      },
    },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      let points = normalPoints(request.body.points);
      // AFS-310: a condition that cannot parse is refused, not kept to never match.
      const broken = pointsProblem(points);
      if (broken) return reply.code(400).send({ error: 'invalid', message: broken });
      // AFS-324: a step's key is its step; a point on no step of the flow (at the project's
      // commit) is refused, naming it.
      if (points.length) {
        const project = await getProject(db, request.params.id);
        const steps = await stepsAt(
          deps.git,
          request.params.id,
          project?.commit,
          request.query.path,
        );
        const on = steps ? pointsOnSteps(points, steps) : { points };
        if ('error' in on)
          return reply.code(422).send({ error: 'invalid', message: on.error, field: 'points' });
        points = on.points;
      }
      // AFS-179: the failure filters are kept beside them; none sent: as they were.
      const failures =
        request.body.failures ??
        (await pausePoints(db, me.id, request.params.id, request.query.path)).failures;
      await keepPausePoints(db, me.id, request.params.id, request.query.path, points, failures);
      // Sent to this person's step-by-step runs of the flow going here: their next pause uses them.
      const going = await queue.list({
        project: request.params.id,
        flow: request.query.path,
        by: me.login,
        state: 'running',
        limit: 20,
      });
      for (const run of going.filter((r) => r.step))
        await deps.stepper
          ?.drive(
            run.id,
            run.step?.debug
              ? { points, ...(request.body.failures ? { failures: request.body.failures } : {}) }
              : { points: points.map(pointNode) },
            me.login,
          )
          .catch(() => undefined);
      return { points, ...(failures ? { failures } : {}) };
    },
  );

  // AFS-250: a person's watches on a flow, kept by the server: the next person on the same
  // browser has their own (a watch runs in the name of who asks it).
  app.get<FlowQuery>(
    '/api/v1/projects/:id/watches',
    { schema: { params: ID, querystring: PATH } },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      return { exprs: await watchesOf(db, me.id, request.params.id, request.query.path) };
    },
  );

  app.put<FlowQuery & { Body: { exprs: string[] } }>(
    '/api/v1/projects/:id/watches',
    {
      schema: {
        params: ID,
        querystring: PATH,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['exprs'],
          properties: {
            exprs: { type: 'array', maxItems: MAX_WATCHES, items: text(MAX_EXPR, 1) },
          },
        },
      },
    },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const exprs = [...new Set(request.body.exprs.map((e) => e.trim()).filter(Boolean))];
      await keepWatches(db, me.id, request.params.id, request.query.path, exprs);
      return { exprs };
    },
  );
}

/** AFS-250: a person's watch expressions on a flow; none kept: none. */
export async function watchesOf(
  db: Kysely<Schema>,
  user: string,
  project: string,
  file: string,
): Promise<string[]> {
  const row = await db
    .selectFrom('debug_watch')
    .select('exprs_json')
    .where('user_id', '=', user)
    .where('project_id', '=', project)
    .where('flow_file', '=', file)
    .executeTakeFirst();
  if (!row) return [];
  const kept = JSON.parse(row.exprs_json) as unknown;
  return Array.isArray(kept) ? kept.filter((x): x is string => typeof x === 'string') : [];
}

/** AFS-250: keeps a person's watches on a flow; none: the row goes. */
export async function keepWatches(
  db: Kysely<Schema>,
  user: string,
  project: string,
  file: string,
  exprs: string[],
  now = new Date(),
): Promise<void> {
  await db
    .deleteFrom('debug_watch')
    .where('user_id', '=', user)
    .where('project_id', '=', project)
    .where('flow_file', '=', file)
    .execute();
  if (exprs.length)
    await db
      .insertInto('debug_watch')
      .values({
        user_id: user,
        project_id: project,
        flow_file: file,
        exprs_json: JSON.stringify(exprs.slice(0, MAX_WATCHES)),
        updated_at: now.toISOString(),
      })
      .execute();
}

/**
 * A person's pause points on a flow (node ids, or points with settings: AFS-179), and their
 * failure filters when they set some; none kept: none.
 */
export async function pausePoints(
  db: Kysely<Schema>,
  user: string,
  project: string,
  file: string,
): Promise<{ points: PointSpec[]; failures?: FailureFilters }> {
  const row = await db
    .selectFrom('pause_point')
    .select(['points_json', 'failures_json'])
    .where('user_id', '=', user)
    .where('project_id', '=', project)
    .where('flow_file', '=', file)
    .executeTakeFirst();
  if (!row) return { points: [] };
  return {
    points: JSON.parse(row.points_json) as PointSpec[],
    ...(row.failures_json ? { failures: JSON.parse(row.failures_json) as FailureFilters } : {}),
  };
}

/** Keeps a person's pause points on a flow; none: the row goes. */
export async function keepPausePoints(
  db: Kysely<Schema>,
  user: string,
  project: string,
  file: string,
  points: PointSpec[],
  failures?: FailureFilters,
  now = new Date(),
): Promise<void> {
  await db
    .deleteFrom('pause_point')
    .where('user_id', '=', user)
    .where('project_id', '=', project)
    .where('flow_file', '=', file)
    .execute();
  if (points.length || failures)
    await db
      .insertInto('pause_point')
      .values({
        user_id: user,
        project_id: project,
        flow_file: file,
        points_json: JSON.stringify(points.slice(0, MAX_POINTS)),
        failures_json: failures ? JSON.stringify(failures) : null,
        updated_at: now.toISOString(),
      })
      .execute();
}
