// The flow's runs as the designer's Run panel gets them on a page of the server (viewer.ts).
import { diffFlows } from '@ansible-flow/core/flow/semanticDiff';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import type { PastRun } from '@ansible-flow/core/run/pastRuns';
import type {
  FailureFilters,
  PausePoint,
  PointSpec,
  RunStep,
  StepCommand,
} from '@ansible-flow/core/run/step';

/** A run as the designer's run list shows it. */
export interface RunRecord {
  id: string;
  number?: number;
  mode: 'check' | 'real';
  state: string;
  createdAt: string;
  startedAt?: string;
  commit?: string;
  /** The branch it was launched on; absent: the project's. */
  ref?: string;
  operation?: { id: string; name: string };
  flow: { version: number };
  /** AFS-189: the inputs it was given, as anyone may see them (a secret one as ***). */
  inputs?: Record<string, unknown>;
  /** AFS-105: how many hosts it ran on and how many failed, once it went. */
  hosts?: { total: number; failed: number };
  /** AFS-193: a failed run whose approval was decided against. */
  decidedAgainst?: 'rejected' | 'timed out';
  /** AFS-205: who launched it, and a step-by-step run's pause points and pause. */
  requestedBy?: { login: string; name?: string };
  step?: { every: boolean; points: PointSpec[]; debug?: boolean; failures?: FailureFilters };
  pausedBefore?: string;
  /** AFS-310: a debug run paused after a step that failed. */
  pausedAfter?: string;
}

/**
 * AFS-205: the run the flow page shows on its canvas: your own run that still goes (one you
 * left paused step by step, say), else the flow's newest.
 */
export function runToShow(
  runs: readonly RunRecord[],
  me: string | undefined,
): RunRecord | undefined {
  return (me && runs.find((r) => r.requestedBy?.login === me && going(r.state))) || runs[0];
}

/** What of a step a run does not depend on. */
const ONLY_SAID = new Set(['title', 'description']);
/**
 * AFS-575: whether two versions of a flow have the same steps, wired the same: only then does a run
 * of one say anything of the other. Notes, places and titles may differ.
 */
export function sameSteps(a: FlowDocument, b: FlowDocument): boolean {
  const { nodes, wires } = diffFlows(a, b);
  return (
    wires.length === 0 &&
    nodes.every((n) => n.kind === 'changed' && n.fields.every((f) => ONLY_SAID.has(f.field)))
  );
}

/**
 * AFS-575: whether a run may be drawn on the flow shown: it ran these very steps. undefined: the
 * flow it ran cannot be read, so it is not known. `docAt` reads the flow at a commit.
 */
export function runFits(docAt: (commit: string) => Promise<FlowDocument | undefined>) {
  // Asked once for a commit, so the run's views stay in order; again when it could not be read.
  const read = new Map<string, Promise<FlowDocument | undefined>>();
  return async (
    run: Pick<RunRecord, 'commit'> | undefined,
    here: { commit: string; doc: FlowDocument },
  ): Promise<boolean | undefined> => {
    if (!run?.commit) return undefined;
    if (run.commit === here.commit) return true;
    const { commit } = run;
    const asked = read.get(commit) ?? docAt(commit).catch(() => undefined);
    read.set(commit, asked);
    const doc = await asked;
    if (!doc) {
      read.delete(commit);
      return undefined;
    }
    return sameSteps(doc, here.doc);
  };
}

/** "branch lab, commit 9111590ab3d4": which flow a run ran. */
export const placeOf = (run: Pick<RunRecord, 'ref' | 'commit'>): string =>
  [run.ref ? `branch ${run.ref}` : '', run.commit ? `commit ${run.commit.slice(0, 12)}` : '']
    .filter(Boolean)
    .join(', ');

/** Why a run is not drawn on the flow shown. */
export const notDrawnWords = (
  run: Pick<RunRecord, 'number' | 'ref' | 'commit'> | undefined,
  known: boolean,
): string => {
  const which = run?.number ? `Run #${run.number}` : 'The run';
  const place = run ? placeOf(run) : '';
  return known
    ? `${which} is not drawn here: it ran another version of this flow (${place}), whose steps are not the ones shown.`
    : `${which} is not drawn here: the flow it ran${place ? ` (${place})` : ''} could not be read, so it is not known whether its steps are the ones shown.`;
};

/**
 * AFS-293: a step-by-step run's pause points are the run's while it goes. A page that watches a
 * run it drives shows the points the run has now, so its page and the flow's page show the same
 * ones (a point added on the run's page is the run's alone: AFS-205). `next` answers them when the
 * run's own list changed since it last answered (the first time too), else undefined: a change
 * made on the page that the run has not taken yet is not put back by a view from before it.
 */
export function followRunPoints(): {
  next(
    record: Pick<RunRecord, 'state'> | undefined,
    step: Pick<RunStep, 'points' | 'settings'> | undefined,
    drives: boolean,
  ): PointSpec[] | undefined;
  reset(): void;
} {
  let last: string | undefined;
  return {
    next(record, step, drives) {
      if (!drives || !record || !going(record.state) || !step) return undefined;
      const settings = new Map((step.settings ?? []).map((p: PausePoint) => [p.node, p]));
      const points: PointSpec[] = step.points.map((id) => settings.get(id) ?? id);
      const key = JSON.stringify(points);
      if (key === last) return undefined;
      last = key;
      return points;
    },
    reset() {
      last = undefined;
    },
  };
}

/**
 * AFS-304: the flow's page shows a debug run someone else drives (and this person is not an
 * administrator): they watch it, as on its run's page, so the canvas gets no Step, Continue or
 * Retry, which the server refuses them anyway. Not knowing who signed in counts as watching.
 */
export function watchesOnly(
  record: Pick<RunRecord, 'state' | 'step' | 'requestedBy'> | undefined,
  me: { login: string; admin?: boolean } | undefined,
): boolean {
  if (!record?.step?.debug || !going(record.state) || !record.requestedBy) return false;
  return !me || !(me.admin || me.login === record.requestedBy.login);
}

/** AFS-205: who may go on from a pause of a run, for those who may not: its launcher or an operator. */
export const whoGoesOn = (run: RunRecord): string | undefined =>
  run.requestedBy
    ? `${run.requestedBy.name || run.requestedBy.login} or an operator of this flow`
    : undefined;
/** AFS-253: who goes on from a debug run's pause: who launched it, or an administrator. */
export const whoDebugs = (run: RunRecord): string | undefined =>
  run.requestedBy
    ? `${run.requestedBy.name || run.requestedBy.login} or an administrator`
    : undefined;
/** AFS-139: a run that has not ended yet. */
export const going = (state: string | undefined): boolean =>
  state === 'queued' || state === 'running' || state === 'waiting';
/**
 * AFS-105: "ok" is the designer's "the run itself finished": a run that failed because hosts
 * failed did finish (its list line says how many); one stopped, lost or broken did not.
 * AFS-139: one still going says so (`running`, a designer after 1.0.1-rc.6), not "did not finish".
 */
export const pastRunOf = (run: RunRecord): PastRun =>
  ({
    id: run.id,
    mode: run.mode,
    startedAt: run.startedAt ?? run.createdAt,
    // AFS-193: a rejected run reads "rejected" in the list, not "1 host, 1 failed".
    ok:
      run.state === 'succeeded' ||
      (run.state === 'failed' && !run.decidedAgainst && (run.hosts?.failed ?? 0) > 0),
    hosts: run.hosts?.total ?? 0,
    failed: run.hosts?.failed ?? 0,
    flowVersion: run.flow.version,
    // AFS-575: which flow it ran (a designer after 2.0.0-rc.10 says it in the list).
    ...(placeOf(run) ? { place: placeOf(run) } : {}),
    ...(going(run.state) ? { running: true } : {}),
    // AFS-147: how one that did not finish ended, in the list's word (a designer after 1.0.1-rc.7).
    ...(run.state === 'failed' && run.decidedAgainst
      ? { ended: run.decidedAgainst === 'rejected' ? 'rejected' : 'not decided in time' }
      : ENDED[run.state]
        ? { ended: ENDED[run.state] }
        : {}),
  }) as PastRun;
const ENDED: Record<string, string> = { cancelled: 'stopped', lost: 'lost', failed: 'failed' };

/**
 * AFS-139: where a run of the server ran, for the designer's Run panel (a run on Ansible Flow
 * Server with its number), not a local run of the designer's own; and the inputs it was given.
 */
export const runnerOf = (run: RunRecord) => ({
  source: 'runner' as const,
  runner: {
    runId: run.id,
    number: run.number ?? 0,
    url: `/runs/${encodeURIComponent(run.id)}`,
    state: run.state,
    commit: run.commit ?? '',
    // The canvas's key (the designer names it `config`); the server's reply says `operation`.
    config: run.operation?.name ?? '',
  },
  // AFS-575: which flow it ran, on the panel's line "Where".
  ...(placeOf(run) ? { environment: placeOf(run) } : {}),
  // AFS-189: "In this run" on a flow input a step reads directly (a designer after 1.0.2-rc.3
  // reads it; an older one ignores it).
  ...(run.inputs ? { flowInputs: run.inputs } : {}),
});

/**
 * AFS-185: the question Stop asks for a real run (a check run changes nothing, and stops at
 * once): which run, and what stopping it does where it is now.
 */
export function stopQuestion(run: {
  number?: number;
  flowName?: string;
  state: string;
  step?: string;
}): string {
  const which = `real run${run.number ? ` #${run.number}` : ''}${run.flowName ? ` of ${run.flowName}` : ''}`;
  if (run.state === 'waiting')
    return `Stop ${which}? It waits for approval: nobody decides it after this, and its hosts go no further.`;
  if (run.state === 'queued') return `Stop ${which}? It has not started: it will not run.`;
  const at = run.step ? `${run.step} is cut off` : 'The step in progress is cut off';
  return `Stop ${which}? ${at}, and its hosts go no further.`;
}

/**
 * AFS-253: the question an operator is asked before stopping someone else's debug run, on its
 * page and (AFS-310) from the canvas on the flow's page: whose run, and where its hosts stop.
 */
export function debugStopQuestion(run: {
  launcher: string;
  number?: number | undefined;
  pause?: { after: boolean; step: string } | undefined;
}): string {
  const where = run.pause
    ? `It is paused ${run.pause.after ? 'after' : 'before'} ${run.pause.step}: its hosts stop there`
    : 'It stops before its next step';
  return `Stop ${run.launcher}'s debug run${run.number ? ` #${run.number}` : ''}? ${where} and it cannot go on.`;
}

/**
 * What the canvas's Stop asks before it stops the run shown, or undefined to stop at once (a
 * check run). AFS-310: someone else's debug run, watched on the flow's page (or on its page by
 * someone who does not drive it), is asked about as its page's Stop asks: whose, and where it is
 * paused. A real run otherwise asks what stopping it cuts off (AFS-185).
 */
export function canvasStopQuestion(
  record:
    | Pick<
        RunRecord,
        'mode' | 'state' | 'number' | 'step' | 'requestedBy' | 'pausedBefore' | 'pausedAfter'
      >
    | undefined,
  at: {
    me: { login: string; admin?: boolean } | undefined;
    runPage: boolean;
    drives: boolean;
    step?: string | undefined;
  },
): string | undefined {
  if (!record) return undefined;
  const someoneElses =
    !!record.step?.debug &&
    going(record.state) &&
    !!record.requestedBy &&
    (at.runPage ? !at.drives : watchesOnly(record, at.me));
  if (someoneElses && record.requestedBy) {
    const paused = record.pausedAfter ?? record.pausedBefore;
    return debugStopQuestion({
      launcher: record.requestedBy.name || record.requestedBy.login,
      number: record.number,
      pause: paused ? { after: !!record.pausedAfter, step: paused } : undefined,
    });
  }
  if (record.mode !== 'real') return undefined;
  return stopQuestion({
    number: record.number,
    state: record.state,
    ...(at.step ? { step: at.step } : {}),
  });
}

/**
 * AFS-310: the flow page's line about a debug run someone else drives: whose, where it waits, and
 * that only they (or an administrator) drive it, as the run's page says.
 */
export function watchedLine(
  run: Pick<RunRecord, 'number' | 'requestedBy' | 'pausedBefore' | 'pausedAfter'>,
): string {
  const who = run.requestedBy ? run.requestedBy.name || run.requestedBy.login : 'Someone';
  const where = run.pausedAfter
    ? `is paused after ${run.pausedAfter}`
    : run.pausedBefore
      ? `is paused before ${run.pausedBefore}`
      : 'is going';
  return `${who}'s debug run${run.number ? ` #${run.number}` : ''} ${where}: only ${who} or an administrator drives it.`;
}

/** AFS-185: a step's title by its id, at any level of the flow. */
export function stepTitle(doc: unknown, id: string | undefined): string | undefined {
  if (!id) return undefined;
  type Node = { id: string; title?: string; subflow?: { nodes?: Node[] } };
  const find = (nodes: Node[] | undefined): string | undefined => {
    for (const n of nodes ?? []) {
      if (n.id === id) return n.title;
      const inner = find(n.subflow?.nodes);
      if (inner) return inner;
    }
    return undefined;
  };
  return find((doc as { nodes?: Node[] } | undefined)?.nodes);
}

/**
 * What a page sends for a command to a step-by-step or debug run. Step, Continue and Retry name
 * the pause on screen (`pause`), so the server refuses them once the run waits elsewhere; with
 * none known there is nothing to answer yet. Stop and Pause are for the run, wherever it is.
 */
export function stepAsk(
  command: StepCommand,
  pause: string | undefined,
): { command: StepCommand; pause?: string } | { error: string } {
  if (command === 'stop' || command === 'pause') return { command };
  return pause
    ? { command, pause }
    : { error: 'Where the run waits is not read yet: try again in a moment' };
}
