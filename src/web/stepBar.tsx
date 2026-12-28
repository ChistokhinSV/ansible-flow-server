// AFS-177: a step-by-step run on its page, outside the canvas (and on a phone, where the canvas is
// small): where it is paused and how many hosts wait, and Step, Continue, Pause, Stop.
// AFS-205: the same bar as the canvas's: "Running X…" with Pause once it goes on, the hosts that
// wait, the pause points and whose they are, who may go on, keys (F10, F8), and the focus kept.
import { pointHow } from '@ansible-flow/core/run/debug';
import {
  type PausePoint,
  type PointSpec,
  pointNode,
  type RunStep,
  type StepCommand,
} from '@ansible-flow/core/run/step';
import { useEffect, useRef, useState } from 'react';
import { pauseTitle, playTitle } from '../server/runs/words';
import { api, type Run } from './api';
import { behindSince } from './behind';
import { ask } from './confirm';
import { refusedNow } from './refused';
import { typingInField } from './typing';
import { stepAsk } from './viewerRuns';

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

export function RunStepBar({
  run,
  step,
  mayDrive,
  launcher,
  mine,
  onRun,
  onError,
}: {
  run: Run;
  step: ShownStep | undefined;
  /** Operator on the run's flow (or an administrator): may press the buttons. */
  mayDrive: boolean;
  /** Who launched the run, by name. */
  launcher: string;
  /** The person looking launched it. */
  mine: boolean;
  onRun(run: Run): void;
  onError(message: string | undefined): void;
}) {
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  // The view (live) says whether it waits; the record only until the view is there.
  const paused = step ? !!step.paused : !!run.pausedBefore;
  // The minutes left tick on while it waits.
  useEffect(() => {
    if (!paused) return;
    const timer = setInterval(() => refusedNow() ?? behindSince() ?? setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [paused]);
  const send = async (command: StepCommand) => {
    if (busy) return;
    // Step and Continue answer the pause this bar shows, and no other.
    const asked = stepAsk(command, step?.paused?.id);
    if ('error' in asked) return onError(asked.error);
    // AFS-205: Stop of someone else's run asks first, naming whose it is.
    if (
      command === 'stop' &&
      !mine &&
      !(await ask(
        paused
          ? `Stop ${launcher}'s run #${run.number}? It is paused before ${run.pausedBefore ?? 'a step'}: its hosts stop there and the run cannot go on.`
          : `Stop ${launcher}'s run #${run.number}? It stops before its next step and cannot go on.`,
        { yes: 'Stop the run', danger: true },
      ))
    )
      return;
    setBusy(true);
    try {
      onRun(await api.stepRun(run.id, asked));
      // AFS-205: a refusal said before (409) goes once the run is driven again.
      onError(undefined);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const sendRef = useRef(send);
  sendRef.current = send;
  // AFS-518: read at the press. A listener made anew for each state comes a moment after the bar
  // is drawn, and until then F10 stepped a run that goes.
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  // AFS-205: F10 and F8 while the bar shows (F5 reloads a page, so it is not one of them).
  useEffect(() => {
    if (!mayDrive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || typingInField(e)) return;
      const command = stepKey(e, pausedRef.current);
      if (!command) return;
      e.preventDefault();
      if (!e.repeat) void sendRef.current(command);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [mayDrive]);
  // AFS-205: buttons are never taken away or disabled under the focus: one that cannot be
  // pressed now says why (aria-disabled), and Continue and Pause share one place.
  const button = (
    command: StepCommand,
    label: string,
    title: string,
    options: { primary?: boolean; key?: string; off?: string } = {},
  ) => (
    <button
      type="button"
      className={command === 'stop' ? 'danger' : options.primary ? 'primary' : undefined}
      aria-disabled={busy || options.off ? true : undefined}
      title={`${options.off ?? title}${options.key ? ` (${options.key})` : ''}`}
      aria-keyshortcuts={options.key}
      data-step-command={command}
      onClick={() => {
        if (!options.off) void send(command);
      }}
    >
      {label}
    </button>
  );
  const pause = step?.paused;
  const point = pointWords(run, step, launcher);
  const pointIds = pausingPoints(run, step);
  const points = pointIds.length;
  // AFS-258: the pause points still ahead: paused at the only one, Continue runs to the end.
  const ahead = pointIds.filter((id) => id !== pause?.node).length;
  return (
    <div className={`step-bar${paused ? ' paused' : ''}`} data-step-bar>
      <div className="step-says">
        <span className="step-line" role="status" aria-live="polite">
          {stepLine(run, step, now)}
          {point ? ` · ${point}` : ''}
        </span>
        <span className="step-more muted">
          {pause?.hosts.length ? `Waiting there: ${pause.hosts.join(', ')}. ` : ''}
          {!points
            ? 'No pause point: Continue runs to the end. '
            : !ahead
              ? `${points === 1 ? 'The only pause point is here' : `${points} pause points, all here`}: Continue runs to the end. `
              : `${points} pause point${points === 1 ? '' : 's'}: Continue runs on to the next one. `}
          {mayDrive
            ? 'Keys: F10 Step, F8 Continue or Pause.'
            : paused
              ? `Waiting for ${launcher} or an operator of this flow to go on.`
              : ''}
        </span>
      </div>
      {mayDrive && (
        <span className="step-actions">
          {button('step', 'Step', 'Run this step, then pause before the next one', {
            primary: true,
            key: 'F10',
            ...(paused ? {} : { off: 'The run is going: Step answers its next pause' }),
          })}
          {paused
            ? button('continue', 'Continue', 'Run on; pause only at a pause point', { key: 'F8' })
            : button('pause', 'Pause', 'Pause before the next step', { key: 'F8' })}
          {button('stop', 'Stop', 'End the run before its next step; what ran is kept')}
        </span>
      )}
    </div>
  );
}
