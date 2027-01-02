// AFS-177, AFS-205: a step-by-step run in words: where it is paused and how many hosts wait there,
// "Running X…" once it goes on, the pause points and whose they are, who may go on; and its keys.
// AFS-619: its buttons are the debugger's toolbar (debugger.tsx), for both kinds of run.
import { pointHow } from '@ansible-flow/core/run/debug';
import {
  type PausePoint,
  type PointSpec,
  pointNode,
  type RunStep,
  type StepCommand,
} from '@ansible-flow/core/run/step';
import { pauseTitle, playTitle } from '../server/runs/words';
import type { Run } from './api';

/**
 * What the run's view says of it. `running` and `who` came with designer 1.1.0 (AFS-205): typed
 * loosely, so this builds against a designer before it.
 */
export type ShownStep = RunStep & {
  /** The step that runs now, after Step or Continue answered its pause. */
  running?: { node: string; play: string };
};

/** "[precheck] Pre-checks" says Pre-checks: a step as its play is named. */
export const stepName = playTitle;

const hostsOf = (n: number) => `${n} host${n === 1 ? '' : 's'}`;

/**
 * "59 min", "40 s": how long until a pause stops the run by itself; never more than its timeout
 * ("61 s" of a 60 s one: the run's clock may be a little ahead of the page's).
 */
export function stopsIn(pause: { since: number; timeout: number }, nowMs: number): string {
  const left = Math.min(
    pause.timeout,
    Math.max(0, Math.round(pause.since + pause.timeout - nowMs / 1000)),
  );
  return left >= 120 ? `${Math.round(left / 60)} min` : `${left} s`;
}

const GOING = ['queued', 'running', 'waiting'];
/** AFS-288: how an ended run went, in the status line (the badge's words). */
const ENDED: Record<string, string> = {
  succeeded: 'The run went well',
  failed: 'The run failed',
  cancelled: 'The run was stopped',
  lost: 'The run was lost',
};

/**
 * The line a step-by-step run shows: paused before which step (by its path: the run's record
 * names a step inside a subflow as "Pre-checks › Read device status"), or the step running now.
 */
export function stepLine(
  run: Pick<Run, 'pausedBefore'> & Partial<Pick<Run, 'state' | 'waits'>>,
  step: ShownStep | undefined,
  nowMs: number,
): string {
  // AFS-288: a run that ended says so; its last view still names the step that was running.
  if (run.state && !GOING.includes(run.state)) return ENDED[run.state] ?? 'The run ended';
  // AFS-358 (R1E3-2): a queued run runs no step yet: it waits for a worker, and says why.
  if (run.state === 'queued') return queuedLine(run.waits, nowMs);
  // The step "running" then is the approval itself: people decide, and nothing runs meanwhile.
  if (run.state === 'waiting') return 'Waiting for a decision';
  const pause = step?.paused;
  if (pause)
    return `Paused before ${pauseTitle(pause.play, run.pausedBefore) || 'the next step'} · ${hostsOf(
      pause.hosts.length,
    )} · stops by itself in ${stopsIn(pause, nowMs)}`;
  // The view of the run says it goes on before its record does: the view wins.
  if (run.pausedBefore && !step) return `Paused before ${run.pausedBefore}`;
  if (step?.running) return `Running ${stepName(step.running.play)}…`;
  return step?.every === false ? 'Running on to the next pause point…' : 'Running a step…';
}

/** "3 min", "40 s", "2 h": how long something has waited. */
export function waitedFor(since: string, nowMs: number): string {
  const s = Math.max(0, Math.round((nowMs - Date.parse(since)) / 1000));
  if (!Number.isFinite(s)) return '';
  return s < 120
    ? `${s} s`
    : s < 2 * 3600
      ? `${Math.round(s / 60)} min`
      : `${Math.round(s / 3600)} h`;
}

/** A queued run's line: it waits for a worker, since when and why (the queue's words). */
export function queuedLine(waits: Run['waits'], nowMs: number): string {
  if (!waits) return 'Waiting in the queue for a worker';
  const reason = waits.reason.replaceAll('`', '');
  const ago = waitedFor(waits.since, nowMs);
  return `Waiting in the queue for a worker${ago ? ` for ${ago}` : ''}: ${reason}`;
}

/** AFS-205: the command a key gives the run (F10 Step, F8 Continue or Pause); none for others. */
export function stepKey(
  e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>,
  paused: boolean,
): StepCommand | undefined {
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return undefined;
  if (e.key === 'F10') return paused ? 'step' : undefined;
  if (e.key === 'F8') return paused ? 'continue' : 'pause';
  return undefined;
}

/**
 * AFS-485: who pressed Pause, by name, when that is why the run waits: a pause at a failure, a
 * pause point or the first step was nobody's press, and an older server does not say who it was.
 */
export function pausedByName(
  run: Pick<Run, 'pausedBy'>,
  pause: { kind?: string } | undefined,
): string | undefined {
  if (!pause || !run.pausedBy || (pause.kind && pause.kind !== 'step')) return undefined;
  return run.pausedBy.name || run.pausedBy.login;
}

/** AFS-205: whose pause point the run is paused at, in words; none when it is not one. */
export function pointWords(
  run: Pick<Run, 'step' | 'requestedBy'>,
  step: ShownStep | undefined,
  launcher: string,
): string | undefined {
  const at = step?.paused?.node;
  const points = step?.points?.length ? step.points : (run.step?.points ?? []).map(pointNode);
  if (!at || !points.includes(at)) return undefined;
  const by = run.step?.pointsBy;
  return by && by !== run.requestedBy.login
    ? `a pause point set by ${run.step?.pointsByName ?? by}`
    : `${launcher}'s pause point`;
}

/**
 * AFS-298: the pause points that pause the run, by node id: a log point writes its message and
 * never pauses, so it is left out (the view's points with their settings, else the record's).
 */
export function pausingPoints(
  run: Pick<Run, 'step'>,
  step: Pick<ShownStep, 'points' | 'settings'> | undefined,
): string[] {
  const specs: PointSpec[] = step?.points?.length
    ? step.points.map((id) => (step.settings ?? []).find((p: PausePoint) => p.node === id) ?? id)
    : (run.step?.points ?? []);
  return specs.filter((p) => pointHow(p) !== 'log').map(pointNode);
}

/**
 * AFS-619: a step-by-step run in words: where it is and for how long it waits there, whose pause
 * point that is, what Continue does, and who may go on, for someone who may not. Said once on the
 * page: in the workbench's status line, in the report over its hosts.
 */
export function StepWords({
  run,
  step,
  now,
  launcher,
  mayDrive,
}: {
  run: Run;
  step: ShownStep | undefined;
  now: number;
  launcher: string;
  mayDrive: boolean;
}) {
  const pause = step?.paused;
  const point = pointWords(run, step, launcher);
  const pointIds = pausingPoints(run, step);
  const points = pointIds.length;
  // AFS-258: the pause points still ahead: paused at the only one, Continue runs to the end.
  const ahead = pointIds.filter((id) => id !== pause?.node).length;
  const by = pausedByName(run, pause);
  return (
    <>
      <strong
        className="step-line"
        title={pause?.hosts.length ? `Waiting there: ${pause.hosts.join(', ')}` : undefined}
      >
        {stepLine(run, step, now)}
        {point ? ` · ${point}` : ''}
        {by ? ` · paused by ${by}` : ''}
      </strong>{' '}
      <span className="step-more muted">
        {!points
          ? 'No pause point: Continue runs to the end.'
          : !ahead
            ? `${points === 1 ? 'The only pause point is here' : `${points} pause points, all here`}: Continue runs to the end.`
            : `${points} pause point${points === 1 ? '' : 's'}: Continue runs on to the next one.`}
        {!mayDrive && (pause || (!step && run.pausedBefore))
          ? ` Waiting for ${launcher} or an operator of this flow to go on.`
          : ''}
      </span>
    </>
  );
}

/** AFS-205: what Stop of someone else's step-by-step run asks first, naming whose it is. */
export const stopsOthers = (
  run: Pick<Run, 'number' | 'pausedBefore'>,
  launcher: string,
  paused: boolean,
): string =>
  paused
    ? `Stop ${launcher}'s run #${run.number}? It is paused before ${run.pausedBefore ?? 'a step'}: its hosts stop there and the run cannot go on.`
    : `Stop ${launcher}'s run #${run.number}? It stops before its next step and cannot go on.`;
