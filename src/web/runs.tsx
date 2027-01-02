// The run pages: every run, newest first; and one run, live while it goes, in the debug workbench
// (AFS-64, AFS-265): its canvas, the side bar with the approval that waits, its hosts and what ran
// (and a debug run's views), its output and what went wrong in the panel below.

import type { RunView } from '@ansible-flow/core/protocol';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { actionEditAddress } from '../server/actions/types';
import { devicesOnly } from '../server/runs/controller';
import type { WorkerInfo } from '../server/workers/types';
import { atLeast, flowLevel, launchesAny, useMyAccess, useProjectAccess } from './access';
import { AnsiText } from './ansi';
import {
  ApiError,
  answerLost,
  api,
  apiCall,
  type HostAt,
  type HostSets,
  NO_ANSWER,
  type Project,
  type RelaunchBody,
  type RelaunchCheck,
  type Run,
  type RunsFilter,
  runCursor,
  type User,
  type Workspace,
} from './api';
import { APPROVALS_CHANGED, RunApprovals, runSaid } from './approvals';
import { ask } from './confirm';
import { ContactNotices, lostShort } from './contact';
import { DebugKept, RunStepBar, useNarrow } from './debugger';
import { environmentAddress } from './environments';
import { Missing } from './help';
import { AfterCheck, countsText, errorLineOf, HostOutcomes, useRunHosts } from './hostOutcomes';
import { useReadAgain } from './lostAnswer';
import { decidedOutcomes, hostOutputOnly, quietEndOrigins } from './outputText';
import { usePageWorkspace } from './pageWorkspace';
import { useRefused } from './refusedNotice';
import { Link, navigate, useQueryChoices, useSearch } from './router';
import {
  type AgainQuestion,
  newDevices,
  onDevices,
  otherDevices,
  RunAgainMenu,
  relaunchWords,
  startAgain,
  steppedWords,
} from './runAgain';
import { useFrameFeed, useRunFeed } from './runFeed';
import { DeviceTable, EndBlocks, HostKeyHelp, StatusBlock } from './runReport';
import { useHere } from './startHold';
import { waitedFor } from './stepBar';
import { EndSummaries } from './summaryText';
import { RunsTabs, RunWhereFacts } from './targets';
import type { ThemeChoice } from './theme';
import {
  ago,
  Breadcrumb,
  formatTime,
  HelpButton,
  Icon,
  keptFold,
  Loading,
  PageHead,
  span,
  Time,
  useFocusLanding,
  useLoad,
  WorkspaceFilter,
  WorkspaceName,
} from './ui';
import { stopQuestion } from './viewerRuns';
import {
  DebugWorkbench,
  PHONE,
  SIDE_FOLDED,
  terminalInSight,
  useFollowEnd,
  useWorkbenchState,
} from './workbench';
import { InventoryWords } from './workspaceInventories';

export const ACTIVE = ['queued', 'running', 'waiting'];
/**
 * AFS-205: a run's state as the pages say it: a step-by-step run paused before a step is "paused"
 * (the API says `running`, with `pausedBefore`), not "running".
 */
export const shownState = (run: {
  state: string;
  pausedBefore?: string | undefined;
  pausedAfter?: string | undefined;
  contact?: unknown;
}): string =>
  // AFS-332: a running run whose remote worker fell silent is "out of contact".
  run.state === 'running' && run.contact
    ? 'out-of-contact'
    : run.state === 'running' && (run.pausedBefore || run.pausedAfter)
      ? 'paused'
      : run.state;
/** AFS-143: a person as the pages show people: by name (the login on hover). */
export const personOf = (p: { login: string; name?: string | undefined }) => p.name || p.login;
/** How many runs the list asks for at once. */
const PAGE = 100;

const LABEL: Record<string, string> = {
  queued: 'queued',
  running: 'running',
  waiting: 'waiting for a decision',
  // AFS-205: a step-by-step run that waits for Step or Continue.
  paused: 'paused',
  // AFS-143: the words of the lists (went well, stopped), on the badge too.
  succeeded: 'went well',
  failed: 'failed',
  cancelled: 'stopped',
  lost: 'lost',
  'out-of-contact': 'out of contact',
};

/** AFS-146: a run that failed because its approval was decided against says so. */
const AGAINST: Record<string, string> = {
  rejected: 'rejected',
  'timed out': 'not decided in time',
};

export function StateBadge({ state, against }: { state: string; against?: string | undefined }) {
  // AFS-461: no longer followed: how it goes now is not known here.
  const refused = useRefused();
  if (refused && ACTIVE.includes(state))
    return (
      <span className="badge" title="As this page saw it last: it is no longer followed here">
        was {LABEL[state] ?? state}
      </span>
    );
  if (state === 'failed' && against && AGAINST[against])
    return (
      <span className="badge bad">
        <StateGlyph state={state} against={against} />
        {AGAINST[against]}
      </span>
    );
  const tone =
    state === 'succeeded'
      ? 'ok'
      : ['failed', 'lost'].includes(state)
        ? 'bad'
        : state === 'waiting' || state === 'paused' || state === 'out-of-contact'
          ? 'warn'
          : ACTIVE.includes(state)
            ? 'busy'
            : '';
  return (
    <span className={`badge ${tone}`}>
      <StateGlyph state={state} />
      {LABEL[state] ?? state}
    </span>
  );
}

const CIRCLE = 'M8 2.25a5.75 5.75 0 1 0 0 11.5a5.75 5.75 0 1 0 0-11.5';
const DIAMOND = 'M8 1.75 14.25 8 8 14.25 1.75 8z';
/**
 * ADR-0039 §3: every state has a shape of its own, so it reads without its colour (a person who
 * does not tell red from green, a projector, a grey print). The word stays the accessible text.
 */
const SHAPES: Record<string, string> = {
  queued: CIRCLE,
  running: 'M8 2.25a5.75 5.75 0 0 1 5.75 5.75',
  paused: `${CIRCLE}M6.5 5.75v4.5M9.5 5.75v4.5`,
  // The approval's own shape on the canvas.
  waiting: `${DIAMOND}M8 5.5v3M8 10.6h.01`,
  ok: `${CIRCLE}M5.4 8.2l1.8 1.8 3.4-3.7`,
  failed: `${CIRCLE}M6 6l4 4M10 6l-4 4`,
  against: `${DIAMOND}M6.4 6.4l3.2 3.2M9.6 6.4l-3.2 3.2`,
  stopped: `${CIRCLE}M6.25 6.25h3.5v3.5h-3.5z`,
  lost: 'M8 2.25a5.75 5.75 0 0 1 5.75 5.75M8 13.75A5.75 5.75 0 0 1 2.25 8M8 5.5v3M8 10.6h.01',
  // AFS-332: the lost run's broken ring, with a dot where its mark will be: not heard from.
  'out-of-contact': 'M8 2.25a5.75 5.75 0 0 1 5.75 5.75M8 13.75A5.75 5.75 0 0 1 2.25 8M8 8h.01',
};
const SHAPE_OF: Record<string, string> = {
  queued: 'queued',
  running: 'running',
  paused: 'paused',
  waiting: 'waiting',
  succeeded: 'ok',
  failed: 'failed',
  cancelled: 'stopped',
  lost: 'lost',
  'out-of-contact': 'out-of-contact',
};

/** The shape of a run's state: `against` when its approval was decided against it (AFS-146). */
export const shapeOf = (state: string, against?: string): string =>
  state === 'failed' && against && AGAINST[against] ? 'against' : (SHAPE_OF[state] ?? 'queued');

export function StateGlyph({ state, against }: { state: string; against?: string | undefined }) {
  const shape = shapeOf(state, against);
  return (
    <svg
      className={`state-glyph glyph-${shape}`}
      data-glyph={shape}
      viewBox="0 0 16 16"
      width="16"
      height="16"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {shape === 'running' && <path d={CIRCLE} opacity="0.3" />}
      <path d={SHAPES[shape]} {...(shape === 'queued' ? { strokeDasharray: '2.2 2' } : {})} />
    </svg>
  );
}

/**
 * ADR-0039 §4: a real run changes the hosts and a check run does not, so they look different
 * everywhere: a solid badge and a dashed one, not a word among the facts.
 */
export function ModeBadge({ mode, long = false }: { mode: string; long?: boolean }) {
  const real = mode === 'real';
  const word = real ? 'real' : 'check';
  return (
    <span
      className={`mode-badge ${word}`}
      data-mode={word}
      title={
        real
          ? 'A real run: it changes the hosts'
          : "A check run: Ansible's check mode (tasks with check_mode: false still run)"
      }
    >
      {real && (
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor">
          <path d="M9 1.5 3.5 9H8l-1 5.5L12.5 7H8z" />
        </svg>
      )}
      {long ? `${word} run` : word}
    </span>
  );
}

/**
 * Runs as rows (AFS-82): the flow and its run number, who started it and when, check or real,
 * from which configuration; where it stands in coloured words at the end.
 */
export function RunList({
  runs,
  me,
  showConfig = true,
  workspaceOf,
  showWorker = false,
}: {
  runs: Run[];
  me?: User;
  showConfig?: boolean;
  /**
   * AFS-338 (ADR-0041 §2): a column with the worker that took each run (hidden on a phone). Only
   * the Runs page with workspaces names it, so its grid is the one with a column more.
   */
  showWorker?: boolean;
  /**
   * AFS-212, AFS-274: a list of several workspaces names each run's in a column of its own, the
   * first of the facts (on a phone, the first on the run's second line).
   */
  workspaceOf?: (run: Run) => string | undefined;
}) {
  // AFS-95: runs are read down a column (which failed, whose, when), so each fact has its own;
  // where there is no room for columns (a phone, a narrow pane) a run is two lines again.
  const kind = `list runs${workspaceOf ? ' with-workspace' : ''}${showConfig ? '' : ' no-config'}${showWorker && workspaceOf && showConfig ? ' with-worker' : ''}`;
  const worker = showWorker && !!workspaceOf && showConfig;
  return (
    <div className="runs-box">
      <ul className={kind}>
        <li className="runs-head" aria-hidden="true">
          <span>State</span>
          <span>Run</span>
          {workspaceOf && <span>Workspace</span>}
          {showConfig && <span>Operation</span>}
          <span>Mode</span>
          {worker && <span>Worker</span>}
          <span>By</span>
          <span>Launched</span>
          <span>Commit</span>
        </li>
        {runs.map((run) => (
          <li key={run.id}>
            <Link to={`/runs/${run.id}`}>
              <span className="c-state">
                <RunWords state={shownState(run)} against={run.decidedAgainst} />
              </span>
              <span className="title">
                {run.flow.name} <span className="muted">#{run.number}</span>
                {/* AFS-205: a step-by-step run is marked in the lists, as on its page. */}
                {run.step && (
                  <>
                    {' '}
                    <span
                      className="badge"
                      title={
                        run.pausedBefore || run.pausedAfter
                          ? `Paused at ${run.pausedBefore ?? run.pausedAfter}: it goes on when someone says Step or Continue`
                          : run.step.debug
                            ? 'A debug run: pauses at its pause points and where a host fails'
                            : 'Pauses before its steps until someone says Step or Continue'
                      }
                      {...(run.step.debug ? { 'data-debug-badge': true } : {})}
                    >
                      {/* AFS-249: a debug run says so in the lists, as on its page. */}
                      {run.step.debug ? 'debug run' : 'step by step'}
                    </span>
                  </>
                )}
                {run.dev && (
                  <>
                    {' '}
                    <span
                      className="badge"
                      title={
                        run.draft
                          ? "A check run of a flow's draft, before it was saved"
                          : "A check run of someone's unpushed work"
                      }
                    >
                      {run.draft ? 'draft' : 'dev run'}
                    </span>
                  </>
                )}
                {run.schedule && (
                  <>
                    {' '}
                    <span className="badge" title="Launched by a schedule">
                      scheduled
                    </span>
                  </>
                )}
                {/* AFS-407: where its hosts ended, counted once each, under the run. */}
                {run.counts?.length ? (
                  <span className="run-counts" data-run-counts>
                    {countsText(run.counts)}
                  </span>
                ) : null}
              </span>
              {/* The facts are cells of the row; with no room for columns they are one line
                  under the run. */}
              <span className="c-facts">
                {workspaceOf && <span className="c-fact">{workspaceOf(run) ?? ''}</span>}
                {showConfig && <span className="c-fact">{run.operation?.name ?? ''}</span>}
                <span className="c-fact">
                  <ModeBadge mode={run.mode} />
                </span>
                {worker && (
                  <span className="c-fact c-worker" data-worker={run.ranOn?.name ?? ''}>
                    {run.ranOn?.name ?? ''}
                  </span>
                )}
                <span className="c-fact" title={run.requestedBy.login}>
                  {personOf(run.requestedBy)}
                </span>
                {/* AFS-305: when it was launched, as the list is ordered (a queued run had its
                    start time beside runs launched before it). */}
                <span
                  className="c-fact"
                  data-launched
                  title={`Launched ${new Date(run.createdAt).toLocaleString()}${run.startedAt ? `, started ${new Date(run.startedAt).toLocaleString()}` : ''}`}
                >
                  {ago(run.createdAt)}
                </span>
                <span className="c-fact mono">{run.commit.slice(0, 8)}</span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Filters a list of runs by state: a row of choices, one picked. */
function StateChoices({ value, onChange }: { value: string; onChange(state: string): void }) {
  // AFS-417: [state, label, what it holds when the label does not say it all].
  const choices: [string, string, string?][] = [
    ['', 'All'],
    // The address keeps `going`, which links and bookmarks have.
    ['going', 'Not ended', 'Every run that has not ended: queued, running, paused, waiting'],
    ['running', 'Running', 'Started and not ended, paused step-by-step runs included'],
    ['waiting', 'Waiting', 'Waiting for an approval, or paused step by step'],
    // AFS-205: step-by-step runs paused before a step (Waiting has them too).
    ['paused', 'Paused'],
    // AFS-332: running on a worker that fell silent.
    ['out-of-contact', 'Out of contact'],
    ['failed', 'Failed'],
    // AFS-193: a run whose approval was rejected (or not decided in time) is not a failure.
    ['rejected', 'Rejected'],
    ['succeeded', 'Went well'],
    ['queued', 'Queued'],
    ['cancelled', 'Stopped'],
    ['lost', 'Lost'],
  ];
  return (
    <fieldset className="chips">
      <legend className="sr-only">State</legend>
      {choices.map(([state, label, tip]) => (
        <label key={state || 'all'} className={value === state ? 'chip on' : 'chip'} title={tip}>
          <input
            type="radio"
            name="run-state"
            value={state}
            checked={value === state}
            onChange={() => onChange(state)}
          />
          {label}
        </label>
      ))}
    </fieldset>
  );
}

/** Every project the person can see, workspace by workspace. */
interface Place {
  workspace: Workspace;
  projects: Project[];
}
const places = async (): Promise<Place[]> =>
  Promise.all(
    (await api.workspaces()).map(async (workspace) => ({
      workspace,
      // A workspace that does not answer is left out, not the reason for an empty list.
      projects: await api.projects(workspace.key).catch(() => []),
    })),
  );

const STATES = [
  'going',
  'running',
  'waiting',
  'paused',
  'out-of-contact',
  'failed',
  'rejected',
  'succeeded',
  'queued',
  'cancelled',
  'lost',
];

/** The choices the address holds (AFS-86), so that a reload or a shared link shows the same list. */
interface Choices {
  state: string;
  /** AFS-274: a workspace's key: its runs only. */
  workspace: string;
  project: string;
  /** An operation of the project chosen. */
  config: string;
  /** Only the runs the person asked for themself. */
  mine: boolean;
  /** AFS-147: words in the flow's or configuration's name, a login, or a run's number. */
  q: string;
  /** AFS-338: the name of the worker that took the runs. */
  worker: string;
  /** AFS-356 (R1E1-7): runs made since this time (Home's "Today" links). */
  since: string;
}
function choicesInAddress(): Choices {
  const query = new URLSearchParams(window.location.search);
  const state = query.get('state') ?? '';
  const project = query.get('project') ?? '';
  return {
    state: STATES.includes(state) ? state : '',
    workspace: (query.get('workspace') ?? '').slice(0, 100),
    project,
    // A configuration is one of a project's: without its project it is not a choice.
    // AFS-408: the address says `operation`; a bookmark from before 1.4 says `config`.
    config: project ? (query.get('operation') ?? query.get('config') ?? '') : '',
    mine: query.get('mine') === '1',
    q: (query.get('q') ?? '').slice(0, 200),
    worker: (query.get('worker') ?? '').slice(0, 63),
    since: Number.isNaN(Date.parse(query.get('since') ?? '')) ? '' : (query.get('since') ?? ''),
  };
}

/**
 * The newest page read again, over what is shown: older runs loaded with "Older runs" stay
 * under it. When the newest page is not full there is nothing older, and it is the whole list.
 */
function merged(shown: Run[], newest: Run[]): Run[] {
  const last = newest.at(-1);
  if (!last || newest.length < PAGE) return newest;
  const ids = new Set(newest.map((r) => r.id));
  return [...newest, ...shown.filter((r) => !ids.has(r.id) && r.createdAt <= last.createdAt)];
}

/**
 * The runs a filter gives, a page at a time: the newest page, read again while runs go, and
 * older pages added under it when asked for. Rows carry the filter they answer: the list of the
 * last filter stays until the new one is there (`fresh` says which it is), and nothing read for
 * another filter is added to it.
 */
export function useRunPages(filter: RunsFilter) {
  const key = JSON.stringify(filter);
  const list = useLoad(
    async () => ({ key, runs: await api.runs({ ...filter, limit: PAGE }) }),
    [key],
  );
  const [shown, setShown] = useState<{ key: string; runs: Run[] }>();
  // Older runs: none left once a page comes back short. Said of one filter, like the rows.
  const [olderOf, setOlder] = useState<{
    key: string;
    busy?: boolean;
    end?: boolean;
    error?: string;
  }>();
  const older = olderOf?.key === key ? olderOf : undefined;
  const current = useRef(key);
  current.current = key;

  const newest = list.data;
  useEffect(() => {
    if (newest)
      setShown((before) => ({
        key: newest.key,
        runs: merged(before?.key === newest.key ? before.runs : [], newest.runs),
      }));
  }, [newest]);
  const rows = shown?.runs;
  const fresh = shown?.key === key;

  const going = rows?.some((r) => ACTIVE.includes(r.state));
  // While runs go, the list keeps up with them.
  useEffect(() => {
    if (!going) return;
    const timer = setInterval(list.poll, 5000);
    return () => clearInterval(timer);
  }, [going, list.poll]);

  const last = rows?.at(-1);
  const more = fresh && !!last && !older?.end && (newest?.runs.length ?? 0) >= PAGE;
  const loadOlder = async () => {
    if (!last || older?.busy) return;
    setOlder({ key, busy: true });
    try {
      // The next page starts after the last row: its time alone would skip the runs made in
      // the same moment, so the server is told which run it was.
      const page = await api.runs({ ...filter, limit: PAGE, before: runCursor(last) });
      if (current.current !== key) return;
      setShown((before) => {
        if (before?.key !== key) return before;
        const ids = new Set(before.runs.map((r) => r.id));
        return { key, runs: [...before.runs, ...page.filter((r) => !ids.has(r.id))] };
      });
      setOlder({ key, end: page.length < PAGE });
    } catch (e) {
      if (current.current === key) setOlder({ key, error: (e as Error).message });
    }
  };
  return {
    list,
    /** The rows shown; of the filter asked for when `fresh`. */
    rows,
    fresh,
    more,
    busy: !!older?.busy,
    end: !!older?.end,
    error: older?.error,
    loadOlder,
  };
}

/** Under a list of runs: the button for the next page, and what went wrong or that it ended. */
export function OlderRuns({ pages }: { pages: ReturnType<typeof useRunPages> }) {
  // AFS-485: the button is off while it reads and gone after the last page: the focus goes on to
  // it, or to the line that says there is no more.
  const land = useFocusLanding();
  const button = useRef<HTMLButtonElement>(null);
  const end = useRef<HTMLParagraphElement>(null);
  return (
    <>
      {pages.error && (
        <p className="notice error" role="alert">
          {pages.error}
        </p>
      )}
      {pages.more && (
        <p className="run-more">
          <button
            type="button"
            ref={button}
            disabled={pages.busy}
            onClick={() =>
              void pages.loadOlder().then(() => land(() => button.current ?? end.current))
            }
          >
            {pages.busy ? 'Loading…' : 'Older runs'}
          </button>
        </p>
      )}
      {pages.fresh && !!pages.rows?.length && pages.end && (
        <p className="run-more muted small" ref={end} tabIndex={-1}>
          No older runs.
        </p>
      )}
    </>
  );
}

export function RunsPage({ me }: { me: User }) {
  const [{ state, workspace, project, config, mine, q, worker, since }, setChoices] =
    useState(choicesInAddress);
  // AFS-485: the menu's Runs is every run: the filters follow the address when a link changes it.
  const write = useQueryChoices(() => {
    const next = choicesInAddress();
    setChoices(next);
    setTyped(next.q);
  });
  // AFS-152: where runs start is said only to who may start one.
  const myAccess = useMyAccess();
  // What is typed asks the server once typing pauses.
  const [typed, setTyped] = useState(q);
  useEffect(() => {
    const timer = setTimeout(() => {
      if (typed.trim() !== q) setChoices((before) => ({ ...before, q: typed.trim() }));
    }, 300);
    return () => clearTimeout(timer);
  }, [typed, q]);
  const filter: RunsFilter = {
    ...(q ? { q } : {}),
    ...(state ? { state } : {}),
    ...(workspace ? { workspace } : {}),
    ...(project ? { project } : {}),
    ...(project && config ? { operation: config } : {}),
    // "Mine" is the runs this person asked for: the server is asked for their login's.
    ...(mine ? { by: me.login } : {}),
    ...(worker ? { worker } : {}),
    ...(since ? { since } : {}),
  };
  const pages = useRunPages(filter);
  const { list, rows, fresh } = pages;
  const where = useLoad(places, []);
  // The configurations of the project chosen, to narrow its runs to one.
  const configs = useLoad(async () => (project ? api.launchConfigs(project) : []), [project]);

  const choose = (next: Partial<Choices>) =>
    setChoices((before) => ({
      ...before,
      ...next,
      // Another project has other configurations.
      ...(next.project !== undefined && next.project !== before.project ? { config: '' } : {}),
    }));
  // The router reads the path only, so the choices can live in the query.
  useEffect(() => {
    const query = new URLSearchParams({
      ...(state ? { state } : {}),
      ...(workspace ? { workspace } : {}),
      ...(project ? { project } : {}),
      ...(project && config ? { operation: config } : {}),
      ...(mine ? { mine: '1' } : {}),
      ...(q ? { q } : {}),
      ...(worker ? { worker } : {}),
      ...(since ? { since } : {}),
    }).toString();
    write(query);
  }, [state, workspace, project, config, mine, q, worker, since, write]);
  // AFS-274: nor is a workspace the person cannot see; and a project is one of the workspace's.
  const space = where.data?.find((w) => w.workspace.key === workspace);
  useEffect(() => {
    if (workspace && where.data && !space) setChoices((before) => ({ ...before, workspace: '' }));
  }, [workspace, where.data, space]);
  // A project from the address that the person cannot see (or that is gone) is not a choice.
  const known = where.data?.some((w) => w.projects.some((p) => p.id === project));
  useEffect(() => {
    if (project && where.data && !known)
      setChoices((before) => ({ ...before, project: '', config: '' }));
  }, [project, where.data, known]);
  // Nor is a configuration the project does not have (any more).
  const knownConfig = configs.data?.some((c) => c.id === config);
  useEffect(() => {
    if (config && configs.data && !knownConfig) setChoices((before) => ({ ...before, config: '' }));
  }, [config, configs.data, knownConfig]);

  // AFS-338 (ADR-0041 §2): the workers to filter by: administrators see them all; others, the
  // workers of the runs they were shown (they may not list workers). With one worker only (the
  // server) there is nothing to choose.
  const registered = useLoad(
    async () =>
      me.admin
        ? (await apiCall<WorkerInfo[]>('GET', '/admin/workers').catch(() => [])).map((w) => w.name)
        : [],
    [me.admin],
  );
  const [seenWorkers, setSeenWorkers] = useState<string[]>([]);
  useEffect(() => {
    const names = (rows ?? []).flatMap((r) => (r.ranOn ? [r.ranOn.name] : []));
    setSeenWorkers((before) =>
      names.some((n) => !before.includes(n)) ? [...new Set([...before, ...names])].sort() : before,
    );
  }, [rows]);
  const workerNames = [
    ...new Set([...(registered.data ?? []), ...seenWorkers, ...(worker ? [worker] : [])]),
  ];
  // A list that has run on other workers than the server says which worker took each run.
  const showWorker = workerNames.length > 1;

  const groups = where.data?.filter((w) => w.projects.length) ?? [];
  // AFS-274: each run names its workspace; with one chosen, its projects are the choices.
  const workspaceOfProject = new Map(
    (where.data ?? []).flatMap((w) => w.projects.map((p) => [p.id, w.workspace.name] as const)),
  );
  const shownGroups = workspace ? groups.filter((w) => w.workspace.key === workspace) : groups;
  // AFS-194: someone who reaches no project sees no run: no choices to narrow nothing with.
  const nowhere = !me.admin && !!where.data && groups.length === 0;
  // AFS-207: someone who may only run actions finds their runs on Actions, not here.
  const actionRuns = useLoad(
    async () => (nowhere ? api.actions().catch(() => []) : []),
    [nowhere],
  ).data?.some((a) => a.lastRun);

  return (
    <>
      <PageHead help="runs.md" title="Runs">
        {/* AFS-200: run timeouts, limits and the queue's last resort, for administrators. */}
        {me.admin && (
          <Link className="button" to="/admin/settings#runs">
            Run settings
          </Link>
        )}
      </PageHead>
      {/* AFS-337: every run, and the queue with why each run waits. */}
      {!nowhere && <RunsTabs current="" />}
      {nowhere && actionRuns && (
        <p className="empty">
          The runs you started of a published operation are on{' '}
          <Link to="/operations">Operations</Link>: each operation's card opens your last run of it.
          This page lists the runs of projects shared with you, and none is yet.
        </p>
      )}
      {nowhere && !actionRuns && (
        <p className="empty">
          No project is shared with you yet, so there is no run to see. An administrator gives
          access on a workspace's Access tab.
        </p>
      )}
      <div className="run-filters filter-grid" hidden={nowhere}>
        <label>
          Find
          <input
            type="search"
            className="run-find"
            value={typed}
            placeholder="flow, operation, login or #number"
            onChange={(e) => setTyped(e.target.value)}
            spellCheck={false}
          />
        </label>
        <WorkspaceFilter
          workspaces={(where.data ?? []).map((w) => w.workspace)}
          chosen={workspace || undefined}
          onChange={(next) =>
            choose({
              workspace: next ?? '',
              // A project of another workspace is not one of this one's.
              ...(next &&
              project &&
              !where.data
                ?.find((w) => w.workspace.key === next)
                ?.projects.some((p) => p.id === project)
                ? { project: '' }
                : {}),
            })
          }
        />
        <label>
          Project
          <select
            className="run-project"
            value={known ? project : ''}
            onChange={(e) => choose({ project: e.target.value })}
          >
            <option value="">all projects</option>
            {shownGroups.map((w) => (
              <optgroup key={w.workspace.id} label={w.workspace.name}>
                {w.projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
        {showWorker && (
          <label>
            Worker
            <select
              className="run-worker"
              value={worker}
              onChange={(e) => choose({ worker: e.target.value })}
            >
              <option value="">all workers</option>
              {workerNames.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
        )}
        {known && project && (
          <label>
            Operation
            <select
              className="run-project"
              value={knownConfig ? config : ''}
              onChange={(e) => choose({ config: e.target.value })}
            >
              <option value="">all operations</option>
              {configs.data?.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="filter-chips">
          <StateChoices value={state} onChange={(next) => choose({ state: next })} />
          <div className="chips">
            <label className={mine ? 'chip on' : 'chip'}>
              <input
                type="checkbox"
                checked={mine}
                onChange={(e) => choose({ mine: e.target.checked })}
              />
              Mine
            </label>
          </div>
        </div>
      </div>
      {since && (
        <p className="muted runs-since" data-runs-since>
          Made since <Time at={since} />.{' '}
          <button type="button" className="link" onClick={() => choose({ since: '' })}>
            Any date
          </button>
        </p>
      )}
      {(!fresh || list.error) && <Loading state={list} />}
      {fresh && rows?.length === 0 && !nowhere && (
        <p className="empty">
          {mine || config || q || worker || since ? (
            'No run for these choices.'
          ) : state && project ? (
            'No run of this project in this state.'
          ) : state ? (
            'No run in this state.'
          ) : project ? (
            'No run of this project yet.'
          ) : launchesAny(myAccess.data) ? (
            // AFS-289: the projects, a link.
            <>
              No run yet. Runs start from an operation of a <Link to="/workspaces">project</Link>.
            </>
          ) : (
            'No run yet.'
          )}
          {/* AFS-144: a way back from choices that leave nothing. */}
          {(state || workspace || project || mine || q || worker || since) && (
            <>
              {' '}
              <button
                type="button"
                className="link"
                onClick={() => {
                  setTyped('');
                  setChoices({
                    state: '',
                    workspace: '',
                    project: '',
                    config: '',
                    mine: false,
                    q: '',
                    worker: '',
                    since: '',
                  });
                }}
              >
                Show all runs
              </button>
            </>
          )}
        </p>
      )}
      {!!rows?.length && (
        <RunList
          runs={rows}
          me={me}
          workspaceOf={(run) => workspaceOfProject.get(run.project)}
          showWorker={showWorker}
        />
      )}
      <OlderRuns pages={pages} />
    </>
  );
}

/** A run's state in a few words and a colour, for lists (AFS-64). */
export function RunWords({ state, against }: { state: string; against?: string | undefined }) {
  const [text, tone] =
    state === 'failed' && against && AGAINST[against]
      ? [AGAINST[against], 'bad-text']
      : (WORDS[state] ?? [state, 'muted']);
  return (
    <span className={`state ${tone}`} data-state={shapeOf(state, against)}>
      <StateGlyph state={state} against={against} />
      {text}
    </span>
  );
}
const WORDS: Record<string, [string, string]> = {
  queued: ['queued', 'muted'],
  running: ['running', 'busy-text'],
  waiting: ['waiting for a decision', 'warn-text'],
  // AFS-205
  paused: ['paused', 'warn-text'],
  succeeded: ['went well', 'ok-text'],
  failed: ['failed', 'bad-text'],
  cancelled: ['stopped', 'muted'],
  lost: ['lost', 'bad-text'],
};

/**
 * How long, after the state's badge: "running · for 6 min", "went well · in 2 min". AFS-143: the
 * badge says the state; this does not say it again.
 */
function standing(run: Run, pause?: { kind?: string }): string {
  const from = run.startedAt ?? run.createdAt;
  switch (run.state) {
    case 'running':
      // AFS-205: "paused · before Push baseline", not how long it has gone. AFS-249: a debug run
      // paused where a host failed is after the step, as its reason line says.
      return run.pausedAfter
        ? `after ${run.pausedAfter}`
        : run.pausedBefore
          ? `${pause?.kind === 'failure' ? 'after' : 'before'} ${run.pausedBefore}`
          : `for ${span(from)}`;
    case 'succeeded':
      return `in ${span(from, run.endedAt)}`;
    case 'failed':
      return `after ${span(from, run.endedAt)}`;
    // AFS-147: a stopped run says how long it went too.
    case 'cancelled':
      return run.startedAt ? `after ${span(from, run.endedAt)}` : '';
    // AFS-362 (R1E3-2): a queued run says what it waits for, since when and why (the queue's words).
    case 'queued': {
      if (!run.waits) return 'waiting for a worker';
      const ago = waitedFor(run.waits.since, Date.now());
      return `waiting for a worker${ago ? ` for ${ago}` : ''}: ${run.waits.reason.replaceAll('`', '')}`;
    }
    default:
      return '';
  }
}

/**
 * A run's status line: "went well · in 2 min · 4 hosts". AFS-294: an ended debug run says its end
 * in these words too, on its page and on the flow's.
 */
export function RunStatusWords({
  run,
  hosts,
  pause,
}: {
  run: Run;
  hosts: number;
  pause?: { kind?: string } | undefined;
}) {
  const how = standing(run, pause);
  const refused = useRefused();
  if (refused && ACTIVE.includes(run.state))
    return <strong>was {LABEL[shownState(run)] ?? run.state} when last seen here</strong>;
  return (
    <>
      <strong>
        {/* AFS-309: the header's word: a run decided against is rejected, not failed. */}
        {(run.state === 'failed' && run.decidedAgainst && AGAINST[run.decidedAgainst]) ||
          (LABEL[shownState(run)] ?? run.state)}
      </strong>
      {how && ` · ${how}`}
      {hosts > 0 && ` · ${hosts} ${hosts === 1 ? 'host' : 'hosts'}`}
    </>
  );
}

/**
 * AFS-185: a stopped run says when, after who stopped it: "Stopped by Dana Whitfield at
 * 21.11.2026, 08:47:56 CET during Push baseline".
 */
export function stoppedWhen(text: string, endedAt?: string, locale?: string): string {
  if (!endedAt || !text.startsWith('Stopped')) return text;
  const at = ` at ${formatTime(endedAt, locale)}`;
  const by = /^Stopped by .+?(?= during | while | before |; |$)/.exec(text);
  if (by) return `${by[0]}${at}${text.slice(by[0].length)}`;
  return text.replace(/^Stopped( on request)?/, (m) => `${m}${at}`);
}

/** AFS-143: a port of a step as people say it. */
const PORT_WORDS: Record<string, string> = {
  failed_hosts: 'failed hosts',
  unreachable: 'unreachable hosts',
  timeout: 'hosts that timed out',
  rejected: 'rejected hosts',
  ok_hosts: 'hosts that went well',
};

/**
 * AFS-143: why a host stopped, in words: the generated playbook says "Stopped at [precheck]
 * Pre-checks: failed_hosts is not wired"; the page says "Stopped at Pre-checks: its failed hosts
 * have no next step in the flow". Step keys in brackets before a title go.
 */
export function plainWhy(text: string): string {
  return text
    .replace(
      /\[[\w.-]+\] (.+?): (\w+) is not wired/,
      (_, title: string, port: string) =>
        `${title}: its ${PORT_WORDS[port] ?? port} have no next step in the flow`,
    )
    .replace(
      /\[[\w.-]+\] (.+?): (\w+) open on purpose/,
      (_, title: string, port: string) =>
        `${title}: its ${PORT_WORDS[port] ?? port} end here on purpose`,
    )
    .replace(/\[[\w.-]+\] (?=\S)/g, '');
}

/**
 * AFS-284: why a run ended, after the line of how its hosts went ("2 of 4 hosts did not go well: 2
 * failed at Push baseline"). A run whose hosts failed says so in its error too ("2 of 4 hosts
 * failed at Push baseline (Ansible ended with code 2: …)"): only what the line does not say stays,
 * how Ansible ended.
 */
export function endedWhy(line: string | undefined, error: string): string {
  if (!line) return error;
  const hosts =
    /^\d+ of \d+ hosts? (?:failed|could not be reached)\b.*?(?:\((Ansible ended with code .*)\))?$/s.exec(
      error,
    );
  if (!hosts) return error;
  return hosts[1] ?? '';
}

/**
 * AFS-193: Ansible's reason for a failed task, in words. A task its failed_when condition failed
 * has no message of its own: Ansible says "Unknown error"; the designer's callback says the
 * condition since 1.0.2 (older runs keep Ansible's words, explained).
 */
export function failureWords(msg: string): string {
  const said = plainWhy(msg);
  if (/^(Task failed: )?(Action failed: )?Unknown error\.?$/.test(said.trim()))
    return 'Ansible gave no reason. A failed_when condition that was true fails a task this way.';
  return said;
}

/** AFS-256: where a stopped host stopped, as a word before the step: after, at (an approval), in, before. */
const stoppedWord = (h: Pick<HostAt, 'after' | 'waiting' | 'inside'>) =>
  h.after ? 'after' : h.waiting ? 'at' : h.inside ? 'in' : 'before';

interface HostLine {
  host: string;
  /** AFS-575: its approval let it go no further: nothing went wrong there. */
  notApproved?: 'rejected' | 'timed out';
  words: string;
  tone: string;
  /** What went wrong, when it did. */
  why?: { task: string; msg?: string };
}

/**
 * AFS-575: how many hosts did not get to a good end, each in its own words: the ones an approval
 * stopped are not the ones that failed or were not reached.
 */
export function badHostWords(lines: readonly HostLine[]): string {
  const bad = lines.filter((l) => l.tone === 'bad-text');
  const count = (n: number, words: string) => (n ? [`${n} ${words}`] : []);
  const of = (how?: HostLine['notApproved']) => bad.filter((l) => l.notApproved === how).length;
  return [
    ...count(of('rejected'), 'not approved'),
    ...count(of('timed out'), 'not decided in time'),
    ...count(of(), 'with a problem'),
  ].join(', ');
}

/**
 * Each host of a run and how it fares, those with a problem first. AFS-256: once the run has
 * ended, its host sets (the server's) say which hosts could not be reached, and in a stopped run
 * which failed and where the others stopped; a run stopped before its first step lists the hosts
 * that waited there.
 */
export function hostLines(
  view: RunView,
  state: Run['state'],
  against?: string,
  sets?: HostSets,
): HostLine[] {
  const summary = view.summary;
  if (!summary && !sets?.total) return [];
  const problem = new Map<string, HostLine>();
  const why = (h: HostAt) =>
    h.task
      ? { why: { task: plainWhy(h.task), ...(h.msg ? { msg: failureWords(h.msg) } : {}) } }
      : {};
  for (const h of sets?.unreachable ?? [])
    problem.set(h.host, { host: h.host, words: 'not reachable', tone: 'bad-text', ...why(h) });
  for (const host of summary?.unreachable ?? [])
    if (!problem.has(host)) problem.set(host, { host, words: 'not reachable', tone: 'bad-text' });
  if (state === 'cancelled')
    for (const h of sets?.failed ?? [])
      problem.set(h.host, {
        host: h.host,
        words: h.title ? `failed at ${h.title}` : 'failed',
        tone: 'bad-text',
        ...why(h),
      });
  for (const f of summary?.failures ?? [])
    if (!problem.has(f.host))
      problem.set(f.host, {
        host: f.host,
        words: 'failed',
        tone: 'bad-text',
        why: { task: plainWhy(f.task), ...(f.msg ? { msg: failureWords(f.msg) } : {}) },
      });
  // The host sets say it of each host; before they are read, a host ended by its flow in a run
  // that was decided against is taken for one of those.
  const decided = new Map((sets?.failed ?? []).map((h) => [h.host, h.notApproved]));
  const guessed = against === 'rejected' || against === 'timed out' ? against : undefined;
  for (const [host, reason] of Object.entries(summary?.outcome ?? {})) {
    const notApproved = sets ? decided.get(host) : guessed;
    if (!problem.has(host))
      problem.set(host, {
        host,
        ...(notApproved ? { notApproved } : {}),
        // AFS-146: a host ended by a rejection ended there because of it, not because Ansible
        // failed: "Ended at Not approved (rejected)".
        words: against
          ? plainWhy(reason).replace(/\(outcome: failed\)$/, `(${AGAINST[against] ?? against})`)
          : plainWhy(reason),
        tone: 'bad-text',
      });
  }
  // AFS-304: at a debug run's failure pause the hosts that failed the step, and why (the run's
  // summary has them only once the run goes on, or not at all when it is stopped there).
  for (const f of view.step?.paused?.failed ?? []) {
    const said = { task: plainWhy(f.task), ...(f.msg ? { msg: failureWords(f.msg) } : {}) };
    const line = problem.get(f.host);
    if (line) line.why ??= said;
    else
      problem.set(f.host, {
        host: f.host,
        words: f.unreachable ? 'not reachable' : 'failed',
        tone: 'bad-text',
        why: said,
      });
  }
  // AFS-131: the run's own state says whether it ended: a stopped run's view can still read as
  // running (it was stopped while it waited, or before its last view was written).
  const going = state === 'running' || state === 'queued' || state === 'waiting';
  const waits = new Set(going ? view.step?.paused?.hosts : []);
  // A problem a step rescued into a port: the host went on, but that is where it went wrong.
  for (const hosts of Object.values(summary?.problems ?? {}))
    for (const [host, p] of Object.entries(hosts)) {
      const said = { task: plainWhy(p.task), ...(p.msg ? { msg: failureWords(p.msg) } : {}) };
      const line = problem.get(host);
      if (line) line.why ??= said;
      // While the run goes on nobody knows yet whether the flow handles it (its end says so), but
      // it did fail there: said now, for who decides whether the run may go on.
      else if (going)
        problem.set(host, {
          host,
          words: `${p.status === 'unreachable' ? 'not reachable' : 'failed'} at a step${
            waits.has(host) ? ', waiting for Step or Continue' : ''
          }`,
          tone: 'bad-text',
          why: said,
        });
    }
  // AFS-575: a host its role ended (`meta: end_host`) has no failed task: the step it was in, and
  // what Ansible left, is all there is to say, and it is said.
  for (const h of against ? [] : (sets?.failed ?? [])) {
    const line = problem.get(h.host);
    if (line && !line.why && h.title && h.msg && !h.notApproved)
      line.why = { task: h.title, msg: plainWhy(h.msg) };
  }
  // AFS-569: a device the run was for, and its inventory did not have.
  const lacking = new Set((view as { notInInventory?: string[] }).notInInventory ?? []);
  const stopped = new Map((sets?.stopped ?? []).map((h) => [h.host, h]));
  const never = new Set((sets?.notReached ?? []).map((h) => h.host));
  const all = [
    ...new Set([
      ...(summary?.hosts ?? []),
      ...(sets?.notOk ?? []),
      ...(sets?.handled ?? []).map((h) => h.host),
    ]),
  ];
  const rest = all
    .filter((h) => !problem.has(h))
    .map(
      (host): HostLine =>
        lacking.has(host)
          ? { host, words: 'not in the inventory', tone: 'bad-text' }
          : never.has(host)
            ? { host, words: 'not reached', tone: 'muted' }
            : state === 'cancelled'
              ? {
                  host,
                  words: stopped.get(host)?.title
                    ? `stopped ${stoppedWord(stopped.get(host) as HostAt)} ${stopped.get(host)?.title}`
                    : 'stopped',
                  tone: 'muted',
                }
              : // AFS-146: a run held at an approval: its hosts wait for the decision, they are
                // not in progress.
                state === 'waiting'
                ? { host, words: 'waiting for a decision', tone: 'muted' }
                : // AFS-205: a host waiting at a step-by-step run's pause waits for Step or Continue.
                  waits.has(host)
                  ? { host, words: 'waiting for Step or Continue', tone: 'muted' }
                  : going && view.state === 'running'
                    ? { host, words: 'in progress', tone: 'muted' }
                    : going
                      ? { host, words: 'waiting', tone: 'muted' }
                      : { host, words: 'went well', tone: 'ok-text' },
    );
  return [...problem.values(), ...rest];
}

/**
 * AFS-485: names the browser's tab. A part of the page and not of RunPage: the workbench names the
 * tab itself (it says a pause there), and the report has no other part that does.
 */
function TabTitle({ title }: { title: string }) {
  useEffect(() => {
    document.title = `${title} · Ansible Flow Server`;
  }, [title]);
  return null;
}

/** The workbench's Problems: why each host failed or was not reached, where it did. */
export function WhyList({
  whys,
  steps,
  reasons,
  toOutput,
}: {
  whys: readonly HostLine[];
  /** AFS-309: the step each host went wrong at, as its host line names it (by host). */
  steps?: ReadonlyMap<string, string>;
  /**
   * AFS-450: the host's reason line, as its card and the CSV say it (masked): said in place of
   * Ansible's own message, so the three never differ.
   */
  reasons?: ReadonlyMap<string, string>;
  /** AFS-450: opens the output at the host's error, the part of it its reader may see. */
  toOutput?: (host: string) => void;
}) {
  return (
    <div className="wb-problems">
      {whys.map((why) => (
        <section key={why.host} className="why" aria-labelledby={`why-${why.host}`}>
          <h2 id={`why-${why.host}`}>
            Why {why.host} {why.words.startsWith('not reachable') ? 'was not reached' : 'failed'}
          </h2>
          <p>
            {/* AFS-309: the step, as the host line says it; its task (an internal one, like
                Apply role) after it. */}
            {steps?.get(why.host) && steps.get(why.host) !== why.why?.task
              ? `At “${steps.get(why.host)}”, task “${why.why?.task}”.`
              : `At “${why.why?.task}”.`}
          </p>
          {reasons?.get(why.host) ? (
            <p data-why-reason>{reasons.get(why.host)}</p>
          ) : (
            why.why?.msg && <pre>{why.why.msg}</pre>
          )}
          {toOutput && (
            <p>
              <button
                type="button"
                className="link"
                data-why-output
                onClick={() => toOutput(why.host)}
              >
                Show {why.host} in the output
              </button>
            </p>
          )}
        </section>
      ))}
      <HostKeyHelp texts={whys.flatMap((w) => [w.why?.msg, reasons?.get(w.host)])} />
    </div>
  );
}

const SHOWN_HOSTS = 8;

/**
 * The hosts beside the canvas (AFS-86). When some have a problem, those are what the list is
 * read for: only they show until all are asked for. The canvas panel lists every host anyway.
 */
function Hosts({ run, lines }: { run: string; lines: HostLine[] }) {
  const [all, setAll] = useState(false);
  // AFS-170: a host's row opens what it did, step by step.
  const [open, setOpen] = useState<string>();
  if (!lines.length) return null;
  const problems = lines.filter((l) => l.tone === 'bad-text');
  const short = (problems.length ? problems : lines).slice(0, SHOWN_HOSTS);
  const shown = all ? lines : short;
  return (
    <section className="hosts" aria-labelledby="hosts">
      <div className="section-head">
        <h2 id="hosts">Hosts</h2>
        {short.length < lines.length && (
          <button
            type="button"
            className="link small"
            aria-expanded={all}
            onClick={() => setAll(!all)}
          >
            {all ? (problems.length ? 'Only with a problem' : 'Fewer') : `All ${lines.length}`}
          </button>
        )}
      </div>
      {!all && problems.length > 0 && short.length < lines.length && (
        <p className="muted small">
          {short.length < problems.length
            ? `The first ${short.length} of ${problems.length} with a problem.`
            : problems.length === 1
              ? 'The one with a problem.'
              : `The ${problems.length} with a problem.`}
        </p>
      )}
      <ul className="list">
        {shown.map((line) => (
          <li key={line.host}>
            <button
              type="button"
              className="item host-row"
              aria-expanded={open === line.host}
              title={`What ${line.host} did`}
              onClick={() => setOpen(open === line.host ? undefined : line.host)}
            >
              <span className="mono">{line.host}</span>
              <span className={`end ${line.tone}`}>{line.words}</span>
            </button>
            {open === line.host && (
              <HostOutput
                run={run}
                host={line.host}
                state={line.words}
                // AFS-193: where the host ended, at the end of what it did.
                {...(/^(Ended|Stopped) at /.test(line.words) ? { end: line.words } : {})}
              />
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** AFS-170: what one host did in the run: each step it ran in, and each task's result there. */
function HostOutput({
  run,
  host,
  state,
  end,
}: {
  run: string;
  host: string;
  state: string;
  end?: string;
}) {
  const [steps, setSteps] = useState<Awaited<ReturnType<typeof api.runHost>>['steps']>();
  const [error, setError] = useState<string>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: read again when the host's state changes
  useEffect(() => {
    let live = true;
    api.runHost(run, host).then(
      (r) => live && setSteps(r.steps),
      (e: unknown) => live && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, [run, host, state]);
  if (error)
    return (
      <p className="notice error small" role="alert">
        {error}
      </p>
    );
  if (!steps) return <p className="muted small">Reading what {host} did…</p>;
  if (!steps.length) return <p className="muted small">No output for {host} yet.</p>;
  return (
    <section className="host-output" aria-label={`What ${host} did`}>
      {steps.map((s) => (
        <div key={s.node}>
          <h3>{s.step}</h3>
          <ul>
            {s.entries.map((e, i) => {
              const text = e.censored
                ? 'Not shown: the task hides its output'
                : [e.msg, e.out?.msg, e.out?.stdout, e.out?.stderr]
                    .filter((t, at, all) => t && all.indexOf(t) === at)
                    .join('\n');
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: a host's results, in order.
                <li key={i}>
                  <span className={`host-status ${STATUS_TONE[e.status] ?? 'muted'}`}>
                    {e.changed && e.status === 'ok' ? 'changed' : e.status}
                  </span>{' '}
                  {e.task}
                  {e.rc !== undefined && e.rc !== 0 && (
                    <span className="muted"> (code {e.rc})</span>
                  )}
                  {text && <pre className="output">{text}</pre>}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
      {end && (
        <p className="bad-text" data-host-end>
          {end}
        </p>
      )}
    </section>
  );
}
const STATUS_TONE: Record<string, string> = {
  ok: 'ok-text',
  failed: 'bad-text',
  unreachable: 'bad-text',
  skipped: 'muted',
  // AFS-193: an approval the host waited at, and how it was decided.
  approved: 'ok-text',
  rejected: 'bad-text',
  'timed out': 'bad-text',
  waiting: 'warn-text',
  'run stopped': 'muted',
};

/**
 * AFS-117: what the run gave back (its flow's outputs), per host, as a flow that launched it gets
 * them (the Ansible collection's run and run_info).
 */
function Outputs({ summary }: { summary: NonNullable<RunView['summary']> }) {
  const hosts = Object.entries(summary.outputs ?? {});
  const text = (v: unknown) => {
    const t = typeof v === 'string' ? v : JSON.stringify(v);
    return t.length > 200 ? `${t.slice(0, 200)}…` : t;
  };
  return (
    <section className="outputs" aria-labelledby="outputs">
      <h2 id="outputs">Outputs</h2>
      {summary.outputsTooLarge ? (
        <p className="muted small">The outputs were too large to keep.</p>
      ) : hosts.length === 0 ? (
        <p className="muted small">No host gave a value.</p>
      ) : (
        <dl className="facts">
          {hosts.map(([host, values]) => (
            <div key={host}>
              <dt className="mono">{host}</dt>
              <dd>
                {Object.entries(values).map(([name, value]) => (
                  <div key={name}>
                    <span className="mono">{name}</span> ={' '}
                    <span
                      className="mono"
                      title={typeof value === 'string' ? value : JSON.stringify(value)}
                    >
                      {text(value)}
                    </span>
                  </div>
                ))}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

/** Where a run belongs, as far as the person may see it: what its pages are addressed by. */
interface Belongs {
  workspace: string;
  project: string;
  /** AFS-146: the project's name, as the breadcrumb says it. */
  projectName?: string;
  /** The flow's page, when the project has the flow now. */
  flow?: string;
  /** The operation's page, when it is still there. */
  config?: string;
}

const part = encodeURIComponent;

/**
 * Finds a run's workspace and project (a run names its project by id; pages are addressed by
 * keys), and whether its flow and operation can be linked to. What is not found is
 * left out: a dev run's flow may not be in the project, a configuration may be gone.
 */
async function belongs(project: string, file: string, config?: string): Promise<Belongs | null> {
  for (const { workspace, projects } of await places()) {
    const found = projects.find((p) => p.id === project);
    if (!found) continue;
    const base = `/w/${part(workspace.key)}/${part(found.key)}`;
    const [flows, configs] = await Promise.all([
      api.flows(found.id).then(
        (l) => l.flows.map((f) => f.file),
        () => [] as string[],
      ),
      config
        ? api.launchConfigs(found.id).then(
            (l) => l.map((c) => c.id),
            () => [] as string[],
          )
        : ([] as string[]),
    ]);
    return {
      workspace: workspace.key,
      project: found.key,
      ...(found.name ? { projectName: found.name } : {}),
      ...(flows.includes(file)
        ? { flow: `${base}/flow/${file.split('/').map(part).join('/')}` }
        : {}),
      ...(config && configs.includes(config) ? { config: `${base}/launch/${part(config)}` } : {}),
    };
  }
  return null;
}

/** AFS-147: an input's value in a line. */
const inputText = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value));

/**
 * AFS-147: what Run again does, in words: the button's title (mode and the inputs it reuses) and
 * the question asked first: for a real run (Launch's, with the inputs), and for one that reached
 * no host (AFS-191). AFS-251: a real run's question says its approvals are asked again, and a run
 * again of some hosts names them.
 */
export function againWords(
  run: Run,
  approvals: readonly string[] = [],
  /** AFS-595: what it would run now: its devices take the place of the run's. */
  now?: RelaunchCheck,
): { title: string; confirm?: string; yes: string } {
  const reuses = reusesWords(run);
  const only = limitWords(run);
  const then = only ? ` on ${only}` : run.limit ? ` limited to ${run.limit}` : '';
  const where = now?.devices ? onDevices(now) : then;
  const mode = run.mode === 'real' ? 'A real run' : 'A check run';
  // AFS-191: a run that reached no host would again (same commit, inputs and limit): asked first.
  // So is one that may have done its work without a record of it.
  const none = run.error?.startsWith('No host ran')
    ? ` ${run.error}. It would likely end the same way.`
    : /^Ansible (ran|may have run), and what it did/.test(run.error ?? '')
      ? ` ${run.error}.`
      : '';
  const real = run.mode === 'real';
  return {
    title: `${mode} again, at the same commit${where}. ${reuses}`,
    ...(real
      ? {
          confirm: `Run ${run.flow.name} for real again${where}? It changes the hosts it reaches.${now ? newDevices(run, now) : ''} ${reuses}${approvals.length ? ` Approvals are asked again (${approvals.slice(0, 3).join(', ')}${approvals.length > 3 ? ` and ${approvals.length - 3} more` : ''}).` : ''}${none}`,
        }
      : none
        ? { confirm: `Run ${run.flow.name} again as a check run?${none}` }
        : {}),
    yes: real ? 'Run for real' : 'Run again anyway',
  };
}

/** AFS-595: the question before a run runs for real again, with the devices it would run on now. */
export const againQuestion =
  (run: Run, approvals: readonly string[] = []): AgainQuestion =>
  (now) => {
    const words = againWords({ ...run, mode: 'real' }, approvals, now);
    return { text: `${words.confirm}${steppedWords(run)}`, yes: words.yes, cancelFirst: true };
  };

/** AFS-147: the inputs a run again reuses, in a sentence. */
export function reusesWords(run: Pick<Run, 'inputs'>): string {
  const inputs = Object.entries(run.inputs).map(([name, v]) => `${name} = ${inputText(v)}`);
  return inputs.length ? `It reuses the inputs ${inputs.join(', ')}.` : 'It takes no inputs.';
}

/**
 * AFS-251: the limit of a run again of some hosts (its own list of hosts, not a limit pattern):
 * "only sw-edge-02", "only 40 hosts: leaf-01, … and 20 more".
 */
export function limitWords(run: Pick<Run, 'hostLimit'>): string | undefined {
  const h = run.hostLimit;
  if (!h) return undefined;
  const more = h.count - h.hosts.length;
  const names = `${h.hosts.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
  return h.count === 1 ? `only ${names}` : `only ${h.count} hosts: ${names}`;
}

/** The items of an open menu, in order. */
const menuItems = (box: HTMLElement | null): HTMLElement[] => [
  ...(box?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []),
];

/** AFS-265: the run's page header's More menu: All runs, and the whole output as text. */
function RunMoreMenu({ id }: { id: string }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    menuItems(box.current)[0]?.focus();
    const away = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (box.current?.contains(document.activeElement)) button.current?.focus();
      setOpen(false);
    };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', key);
    };
  }, [open]);
  return (
    <div className="more-menu" ref={box}>
      <button
        ref={button}
        type="button"
        className="icon-button"
        aria-label="More"
        title="More: all runs, the output as text"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Icon name="more" />
      </button>
      {open && (
        <div
          className="more-menu-list"
          role="menu"
          tabIndex={-1}
          onKeyDown={(e) => {
            const all = menuItems(box.current);
            const at = all.indexOf(document.activeElement as HTMLElement);
            const to =
              e.key === 'ArrowDown'
                ? (at + 1) % all.length
                : e.key === 'ArrowUp'
                  ? (at - 1 + all.length) % all.length
                  : undefined;
            if (to !== undefined) {
              e.preventDefault();
              all[to]?.focus();
            } else if (e.key === 'Tab') setOpen(false);
          }}
        >
          <Link to="/runs" role="menuitem" className="run-link" onClick={() => setOpen(false)}>
            All runs
          </Link>
          <a
            role="menuitem"
            href={`/api/v2/runs/${encodeURIComponent(id)}/output`}
            target="_blank"
            rel="noreferrer"
            onClick={() => setOpen(false)}
          >
            The output as text
          </a>
        </div>
      )}
    </div>
  );
}

/**
 * One run (AFS-64), in the debug workbench (AFS-265): the canvas in the middle with the toolbar
 * over it, the side bar (Run and Debug for a debug run, Details: approvals, hosts, outputs, what
 * ran), the bottom panel (Debug Console, Terminal, Problems) and the status line.
 */
/**
 * AFS-299: a failed or lost run of one's own, opened, is its inbox item read (once per page). The
 * server ignores a run that is not the person's.
 */
export function useMarkFailedRead(id: string, state: string | undefined, mine: boolean): void {
  const marked = useRef<string>(undefined);
  useEffect(() => {
    if (!mine || (state !== 'failed' && state !== 'lost') || marked.current === id) return;
    marked.current = id;
    api.markInboxRead([{ kind: 'failed', id }]).catch(() => undefined);
  }, [id, state, mine]);
}

/** AFS-398: how a run's page shows it: as a report, or on the workbench with the diagram. */
type RunViewChoice = 'report' | 'workbench';
const RUN_VIEW = 'afs.run.view';
function keptRunView(): RunViewChoice | undefined {
  try {
    const kept = window.localStorage.getItem(RUN_VIEW);
    return kept === 'report' || kept === 'workbench' ? kept : undefined;
  } catch {
    return undefined;
  }
}
function keepRunView(view: RunViewChoice): void {
  try {
    window.localStorage.setItem(RUN_VIEW, view);
  } catch {
    // Storage is closed: the choice lasts for this page.
  }
}

const STOP_UNKNOWN =
  'The server did not answer: it is not known whether the run is being stopped. It is asked again by itself.';

export function RunPage({ id, me, theme }: { id: string; me: User; theme: ThemeChoice }) {
  const onPage = useHere();
  const asking = useRef(false);
  const [reading, setReading] = useState(false);
  const fed = useRunFeed(id);
  const { output, missing, error, setError, setRun, setView } = fed;
  const run = fed.run?.id === id ? fed.run : undefined;
  const view = fed.view;
  /** AFS-177: a step-by-step run's state, from its live view (as the canvas hears it). */
  const step = fed.step;
  const accessLoad = useProjectAccess(run?.project);
  const access = accessLoad.data;
  // A project whose access cannot be read (gone, or not shared): nothing more to wait for.
  const accessGone = !!run && !accessLoad.loading && !!accessLoad.error;
  // AFS-212: Home's Run again comes here with `?again=1`: the menu opens with its choices.
  const againAsked = new URLSearchParams(useSearch()).get('again') === '1';
  // AFS-181: no generated-code excerpt under a failed end's error (the output file keeps it).
  // AFS-193: and a rejected host's end says rejected, not failed.
  const shown = useMemo(() => decidedOutcomes(quietEndOrigins(output)), [output]);
  const [busy, setBusy] = useState(false);
  const pre = useRef<HTMLPreElement>(null);
  const below = useRef<HTMLElement>(null);
  const frameEl = useRef<HTMLIFrameElement>(null);
  const frame = useCallback(() => frameEl.current, []);
  // AFS-265: the canvas takes the run's events from this page's stream.
  useFrameFeed(frame, fed.feed);
  const projectId = run?.project;
  const flowFile = run?.flow.file;
  const configId = run?.operation?.id;
  const where = useLoad(
    async () => (projectId && flowFile ? belongs(projectId, flowFile, configId) : null),
    [projectId, flowFile, configId],
  ).data;
  // AFS-296: the menu's workspace switcher shows the run's workspace, as the breadcrumb does.
  usePageWorkspace(where?.workspace);
  // AFS-214: once the run has ended, how its hosts went and what Run again offers.
  const over = !!run && !ACTIVE.includes(run.state);
  // R6T6: a command whose answer was lost is no news once the run has ended: how it ended is.
  const lostWords = useRef(false);
  lostWords.current = error === NO_ANSWER || error === STOP_UNKNOWN;
  useEffect(() => {
    if (over && lostWords.current) setError(undefined);
  }, [over, setError]);
  const readAgain = useReadAgain();
  const offer = useLoad(
    async () => (over ? await api.relaunchOffer(id).catch(() => undefined) : undefined),
    [id, over, run?.state],
  ).data;
  // AFS-213: and one plain line per host.
  const outcomes = useRunHosts(id, over, run?.state);
  // AFS-309: after a good check run, whether its configuration is an action already (it is
  // opened, not made again).
  const checked = over && run?.mode === 'check' && run.state === 'succeeded';
  const configAction = useLoad(
    async () =>
      checked && configId ? await api.configAction(configId).catch(() => undefined) : undefined,
    [checked, configId],
  ).data;
  const debugRun = !!run?.step?.debug;
  const wb = useWorkbenchState(debugRun);
  // AFS-398: the run as a report (how each host went, then the output) or on the workbench. What
  // the person picked last is kept; until they pick, it follows what they may do (below).
  const [picked, setPicked] = useState(keptRunView);
  const pickView = (view: RunViewChoice) => {
    keepRunView(view);
    setPicked(view);
  };
  const [hostShown, setHostShown] = useState('');

  // AFS-193: a run that stops waiting (decided, stopped, timed out) changes the sidebar's count of
  // approvals: it looks again, not only on its timer.
  const state = run?.state;
  // AFS-299: opening one's own failed or lost run is reading its inbox item: it leaves "Needs you".
  useMarkFailedRead(id, state, run ? run.requestedBy.login === me.login : false);
  const wasWaiting = useRef(false);
  useEffect(() => {
    if (wasWaiting.current && state !== 'waiting')
      window.dispatchEvent(new Event(APPROVALS_CHANGED));
    wasWaiting.current = state === 'waiting';
  }, [state]);

  // AFS-193: the workbench fits the window under whatever is above it (a notice of why the run
  // ended, targets left out): the canvas's zoom controls and the status line stay in sight.
  const body = useRef<HTMLDivElement>(null);
  // AFS-284: and when the line of how the hosts went comes, after the run.
  const notes = `${run?.error ?? ''}|${error ?? ''}|${run?.skippedTargets?.length ?? 0}|${offer?.line ?? ''}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: measured again when the notes change
  useLayoutEffect(() => {
    const el = body.current;
    if (!el) return;
    const place = () =>
      el.style.setProperty(
        '--run-flow-top',
        `${Math.round(el.getBoundingClientRect().top + window.scrollY) + 8}px`,
      );
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [notes, !!run]);

  // Its hosts, from how it went: read when it changes, and now and then while it goes.
  const going = run ? ACTIVE.includes(run.state) : false;
  // AFS-315: a Stop that ends the run at once (one waiting at an approval, a check or debug run)
  // takes its button away with the focus on it, wherever it was pressed (the Run toolbar, the step
  // bar, the debugger's). The focus goes to the status line that says how the run ended.
  const land = useFocusLanding();
  const wasGoing = useRef(false);
  useEffect(() => {
    if (wasGoing.current && !going && state === 'cancelled')
      land(
        () =>
          body.current?.querySelector<HTMLElement>('[data-debug-reason]') ??
          document.querySelector<HTMLElement>('.run-head h1'),
      );
    wasGoing.current = going;
  }, [going, state, land]);
  // AFS-147: of this run: right after Run again the run shown is still the one before for a moment.
  const started = !!run?.startedAt;
  // AFS-258: a run that ended before it ran anything has no view: not asked for. A run stopped
  // before its first step has hosts to list (AFS-256): stopped runs are always asked.
  const viewless = !going && !!run?.error && !run?.hosts && run?.state !== 'cancelled';
  // biome-ignore lint/correctness/useExhaustiveDependencies: read again when the run's state changes
  useEffect(() => {
    if (!started || viewless || fed.refused) return;
    let current = true;
    const read = () =>
      api.runView(id).then(
        (v) => current && setView(v),
        // AFS-461: 404 is also a run that has no view yet; the run's own events say it is gone.
        (e) => e instanceof ApiError && [401, 403].includes(e.status) && clearInterval(timer),
      );
    const timer = going ? setInterval(read, 5000) : undefined;
    void read();
    return () => {
      current = false;
      if (timer) clearInterval(timer);
    };
  }, [id, started, going, run?.state, fed.refused]);

  // The output follows its end unless the reader scrolled up (AFS-284: the output is the box
  // that scrolls, and it lands on its end when the Terminal comes into sight).
  const phone = useNarrow(PHONE);
  // AFS-398: a report shows the output always; which view it is, is known once the run is read.
  const reportRef = useRef(false);
  const onOutputScroll = useFollowEnd(
    pre,
    output,
    () => reportRef.current || terminalInSight(wb, phone),
  );

  // AFS-284, AFS-288: a run opened after it ended opens its panel on what says how it ended: a
  // failed run's Problems, a debug run's Terminal (its Debug Console evaluates only at a pause). A
  // run watched to its end keeps the tab the person has.
  const problemsFound = useMemo(
    () =>
      run && view
        ? hostLines(
            devicesOnly(view, run.controllerSteps),
            run.state,
            run.decidedAgainst,
            offer?.sets,
          ).some((l) => l.why)
        : false,
    [run, view, offer?.sets],
  );
  const watchedGoing = useRef(new Set<string>());
  if (run && !over) watchedGoing.current.add(id);
  const opened = useRef<string>(undefined);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per run, as what it needs comes
  useEffect(() => {
    if (!run || !over || watchedGoing.current.has(id)) return;
    // AFS-460: a link to the output (#output) asked for the Terminal; the problems, often known
    // later, do not take the panel from it.
    if (window.location.hash === '#output') return;
    if (run.state === 'failed' && problemsFound) {
      if (opened.current === `${id}:problems`) return;
      opened.current = `${id}:problems`;
      wb.pickPanel('problems');
    } else if (
      debugRun &&
      opened.current !== `${id}:problems` &&
      opened.current !== `${id}:terminal`
    ) {
      opened.current = `${id}:terminal`;
      wb.pickPanel('terminal');
    }
  }, [id, !!run, over, run?.state, problemsFound, debugRun]);

  // AFS-618: what opens the panel by itself: a debug run's first output, and what says why another
  // run failed. A run with nothing to read keeps its room for the canvas.
  const panelWanted = debugRun
    ? !!output
    : (run?.state === 'lost' || (run?.state === 'failed' && !run.decidedAgainst)) &&
      (!!output || problemsFound);

  // AFS-96: Show Terminal on the canvas of this page opens the panel's Terminal (the canvas asks,
  // in its frame); from elsewhere it opens this page at #output. The output is marked for a moment,
  // so it is plain where the eye should go.
  const [shownOutput, setShownOutput] = useState(0);
  const toOutput = () => {
    wb.showPanel('terminal');
    wb.setTab('panel');
    setShownOutput((n) => n + 1);
  };
  // AFS-213: Show in the output, at the host's error line.
  const toHostError = (host: string) => {
    toOutput();
    // AFS-459: the output filtered to another host hides this one's error: all hosts are shown.
    const own = hostShown === host;
    if (hostShown && !own) setHostShown('');
    const at = errorLineOf(own ? hostOutputOnly(shown, host) : shown, host);
    setTimeout(() => {
      const el = pre.current;
      if (!el || at < 0) return;
      const height = Number.parseFloat(getComputedStyle(el).lineHeight) || 18;
      el.scrollTop = Math.max(0, at * height - 2 * height);
    }, 60);
  };
  const toOutputRef = useRef(toOutput);
  toOutputRef.current = toOutput;
  useEffect(() => {
    const heard = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as { type?: string; run?: string } | undefined;
      if (data?.type === 'afs-show-output' && data.run === id) toOutputRef.current();
    };
    window.addEventListener('message', heard);
    return () => window.removeEventListener('message', heard);
  }, [id]);
  const loaded = !!run;
  // biome-ignore lint/correctness/useExhaustiveDependencies: refs only
  useEffect(() => {
    if (!loaded || window.location.hash !== '#output') return;
    toOutputRef.current();
    // AFS-460: what is drawn above the output after the run (its hosts, its report) pushes it down
    // the page, and a redrawn output loses the focus. The body may keep the window's height while
    // the document grows, so the output's own place is watched: until the page settles (5 s) or
    // the person moves, the output is brought back to the top of the window and given the focus.
    let moved = false;
    const stop = () => {
      moved = true;
    };
    const kinds = ['wheel', 'keydown', 'touchstart', 'mousedown'] as const;
    for (const k of kinds) window.addEventListener(k, stop, { capture: true });
    const keep = () => {
      const el = below.current;
      if (moved || !el) return;
      if (Math.abs(el.getBoundingClientRect().top) > 2) el.scrollIntoView?.({ block: 'start' });
      const at = document.activeElement;
      if (!at || at === document.body) el.focus({ preventScroll: true });
    };
    const watch = setInterval(keep, 150);
    const end = setTimeout(() => clearInterval(watch), 5000);
    return () => {
      clearInterval(watch);
      clearTimeout(end);
      for (const k of kinds) window.removeEventListener(k, stop, { capture: true });
    };
  }, [loaded]);
  useEffect(() => {
    if (!shownOutput) return;
    // Once the Terminal is shown (this effect runs after it is drawn).
    below.current?.scrollIntoView?.({ block: 'nearest' });
    below.current?.focus({ preventScroll: true });
    const timer = setTimeout(() => setShownOutput(0), 1600);
    return () => clearTimeout(timer);
  }, [shownOutput]);

  // AFS-139, AFS-143: a run is "flow #number", as the lists, the audit log and the mails name it.
  const title = run ? `${run.flow.name} #${run.number}` : 'Run';
  useEffect(() => {
    if (!run) document.title = `${title} · Ansible Flow Server`;
  }, [title, run]);

  // AFS-152: a run not there (or not shared) is the same page as a project not there.
  if (missing && !run)
    return (
      <div className="run-below">
        <Missing
          what={
            <>
              The run <code>{id}</code>
            </>
          }
          back={{ to: '/runs', label: 'Back to Runs' }}
          help="runs.md"
        />
      </div>
    );
  if (error && !run)
    return (
      <div className="run-below">
        <PageHead title="Run" />
        <p className="notice error" role="alert">
          {error}
        </p>
      </div>
    );
  if (!run)
    return (
      <div className="run-below">
        <Loading state={{ loading: true }} />
      </div>
    );
  // operator on the run's flow stops it and runs it again.
  const mayAct =
    !fed.refused && (me.admin || atLeast(flowLevel(access, run.flow.file), 'operator'));
  const rwFlow = me.admin || atLeast(flowLevel(access, run.flow.file), 'rw');
  const rwWorkspace = me.admin || access?.workspace === 'rw';
  // AFS-398: a debug run is driven on the workbench. Any other run opens as the person left the
  // choice; with none made, people who may edit the flow get the workbench, as before, and those
  // who run and read get the report. Not shown until the access is read: it would change sides.
  const accessRead = me.admin || access !== undefined || accessGone;
  const report = !debugRun && (picked ?? (rwFlow ? 'workbench' : 'report')) === 'report';
  reportRef.current = report;
  const again = againWords(run, offer?.approvals);
  // AFS-214: Debug this failure looks into the run's variables: rw on the flow.
  const mayDebug = me.admin || atLeast(flowLevel(access, run.flow.file), 'rw');
  const relaunch = async (
    body?: RelaunchBody,
    named?: string[],
    question: AgainQuestion = named ? otherDevices(run) : againQuestion(run, offer?.approvals),
  ) => {
    // One at a time; the buttons stay on until it starts, so a question gives the focus back.
    if (asking.current) return;
    asking.current = true;
    setError(undefined);
    try {
      const next = await startAgain(run, body, onPage, question, {
        ...(named ? { named } : {}),
        starting: () => setBusy(true),
        reading: setReading,
      });
      if (next) navigate(`/runs/${next.id}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      asking.current = false;
      setBusy(false);
    }
  };
  const act = async (what: 'cancel') => {
    // AFS-185: so does Stop of a real run: it cuts off what is in progress.
    if (
      what === 'cancel' &&
      run.mode === 'real' &&
      !(await ask(stopQuestion({ number: run.number, flowName: run.flow.name, state: run.state }), {
        yes: 'Stop the run',
        danger: true,
      }))
    )
      return;
    setBusy(true);
    try {
      setRun(await api.cancelRun(run.id));
      setError(undefined);
    } catch (e) {
      if (!answerLost(e)) {
        setError((e as Error).message);
        return;
      }
      setError(STOP_UNKNOWN);
      const now = await readAgain(() => api.run(run.id));
      if (!now) return;
      setRun(now);
      setError(
        now.cancelRequested || !ACTIVE.includes(now.state)
          ? undefined
          : 'The server has no word of your Stop: the run goes on. Press Stop again.',
      );
    } finally {
      setBusy(false);
    }
  };
  const viewer = `/viewer.html?project=${encodeURIComponent(run.project)}&path=${encodeURIComponent(
    run.flow.file,
  )}&commit=${run.commit}&run=${run.id}&feed=1&theme=${theme === 'system' ? 'auto' : theme}`;
  const lines = view
    ? hostLines(devicesOnly(view, run.controllerSteps), run.state, run.decidedAgainst, offer?.sets)
    : [];
  const bad = badHostWords(lines);
  // AFS-258: a run paused before its first step counts the hosts waiting there.
  const hostCount = lines.length || ((step ?? view?.step)?.paused?.hosts.length ?? 0);
  const whys = lines.filter((l) => l.why);
  const listed = new Set(lines.map((l) => l.host));
  const sameHosts =
    !run.skippedTargets?.length &&
    run.targets.length === listed.size &&
    run.targets.every((t) => listed.has(t));
  const by = personOf(run.requestedBy);
  // AFS-284: why it ended, less what the line of how its hosts went says already.
  const why = run.error ? (lostShort(run) ?? endedWhy(offer?.line, run.error)) : '';
  // AFS-177: a step-by-step run going: paused where, and Continue, Pause, Step, Stop. AFS-619: on
  // the same toolbar as a debug run's.
  const stepBar = !!run.step && going && run.state === 'running' && !!run.startedAt;
  // AFS-179: a debug run going has the debug toolbar and views; its launcher and administrators
  // drive it and see variables, others the reason line.
  const debugging = stepBar && debugRun;
  const debugDriver = !fed.refused && (me.admin || run.requestedBy.login === me.login);
  // AFS-288: an ended debug run is run again from Run again ▾ in the head, not from a Restart
  // floating over the canvas beside it.

  const details = (
    <div className="run-side" data-run-details>
      <RunApprovals
        run={run.id}
        named={runSaid(run)}
        changed={`${run.state}|${run.attempts}|${run.endedAt ?? ''}`}
        inputs={run.inputs}
        // A debug run opens on its debug views, folded for who does not drive it: the decision
        // asked of this person is what the page is for then.
        // AFS-617: and on a window where the side bar starts folded, the decision is in it: it opens,
        // unless this person keeps it folded.
        onYours={() => {
          if (!debugRun) {
            if (!keptFold(SIDE_FOLDED)) wb.setSideOpen(true);
            return;
          }
          wb.setSide('details');
          wb.setSideOpen(true);
          wb.setTab('side');
        }}
      />
      {/* AFS-213: after a check run that went well, what it did not test and what comes next. */}
      {run.mode === 'check' && run.state === 'succeeded' && (
        <AfterCheck
          notChecked={outcomes?.counts?.find((c) => c.key === 'not checked')?.count ?? 0}
          {...(offer?.may?.again && offer.may.real !== false
            ? {
                onReal: () =>
                  void relaunch({ mode: 'real' }, undefined, (now) => ({
                    text: `Launch ${run.flow.name} for real${onDevices(now)}? It changes the devices it reaches.${newDevices(run, now)}${offer?.approvals.length ? ' Approvals are asked again.' : ''}`,
                    yes: 'Launch for real',
                    danger: true,
                  })),
              }
            : {})}
          {...(where?.config && rwFlow ? { schedule: `${where.config}/schedules` } : {})}
          {...(configAction?.publication && run.operation
            ? { action: actionEditAddress(run.operation.id), isAction: true }
            : where?.config && rwWorkspace
              ? { action: `${where.config}/settings` }
              : {})}
        />
      )}
      {/* AFS-395: what the flow's end said, before how each host went. AFS-411: one block per End
          the devices reached; a run read before the ends were counted keeps the summaries. */}
      {outcomes?.ends?.length ? (
        <EndBlocks ends={outcomes.ends} summaries={view?.summary?.summaries} />
      ) : (
        <EndSummaries
          summaries={
            (view?.summary as { summaries?: Record<string, string> } | undefined)?.summaries
          }
          approvals={view?.approvals}
        />
      )}
      {/* AFS-213: one plain line per host once the run ended; the step-by-step list while it goes.
          AFS-411: the Report has them as a table, with the outputs as its columns. */}
      {report && outcomes?.hosts.length ? (
        <DeviceTable
          run={run.id}
          lines={outcomes.hosts}
          counts={outcomes.counts}
          outputs={outcomes.outputs ?? view?.summary?.outputs}
          total={outcomes.total}
          exportable
        />
      ) : outcomes?.hosts.length ? (
        <HostOutcomes
          data={outcomes}
          run={run.id}
          onOutput={toHostError}
          more={(host) => (
            <HostOutput
              run={run.id}
              host={host}
              state={lines.find((l) => l.host === host)?.words ?? ''}
            />
          )}
        />
      ) : (
        <Hosts run={run.id} lines={lines} />
      )}
      {(view?.summary?.outputs || view?.summary?.outputsTooLarge) &&
      !(report && outcomes?.hosts.length && !view.summary.outputsTooLarge) ? (
        <Outputs summary={view.summary} />
      ) : null}
      <section aria-labelledby="facts">
        <h2 id="facts">What ran</h2>
        <dl className="facts">
          <dt>Flow</dt>
          <dd>
            {where?.flow ? <Link to={where.flow}>{run.flow.name}</Link> : run.flow.name}{' '}
            <span className="muted">
              ({run.flow.file}, version {run.flow.version})
            </span>
          </dd>
          <dt>Commit</dt>
          <dd>
            <code>{run.commit.slice(0, 12)}</code>
            {run.ref && <span className="muted"> · newest of {run.ref} at launch</span>}
          </dd>
          <dt>Launched</dt>
          <dd>
            by <span title={run.requestedBy.login}>{by}</span>
            {run.operation && (
              <>
                {' '}
                from{' '}
                {where?.config ? (
                  <Link to={where.config}>{run.operation.name}</Link>
                ) : (
                  <>“{run.operation.name}”</>
                )}
              </>
            )}
            , <Time at={run.createdAt} />
          </dd>
          <dt>Started</dt>
          <dd>
            {/* AFS-368 (R3E3-6): a queued run has not started yet, as Ended says. */}
            {!run.startedAt && run.state === 'queued' ? 'not yet' : <Time at={run.startedAt} />}
          </dd>
          <dt>Ended</dt>
          <dd>{going ? fed.refused ? 'not known here' : 'not yet' : <Time at={run.endedAt} />}</dd>
          <dt>Number</dt>
          <dd>{run.number}</dd>
          <dt>Mode</dt>
          <dd>{run.mode}</dd>
          {/* AFS-284: the targets, unless they are the hosts listed above already. */}
          {!sameHosts && (
            <>
              <dt>Targets</dt>
              <dd>
                {run.targets.join(', ') || 'none'}
                {!!run.skippedTargets?.length && (
                  <span className="warn-text">
                    {' '}
                    (not in the inventory: {run.skippedTargets.join(', ')})
                  </span>
                )}
              </dd>
            </>
          )}
          <dt>Limit</dt>
          <dd data-limit>{limitWords(run) ?? (run.limit ? <code>{run.limit}</code> : 'none')}</dd>
          <dt>Inventory</dt>
          <dd>
            <InventoryWords file={run.inventory} kept={run.workspaceInventory} />
            {/* AFS-427: hosts typed at launch, added for this run. */}
            {run.typedHosts && (
              <div data-typed-hosts>
                and, for this run only, {run.typedHosts.hosts.join(', ')}
                {run.typedHosts.group ? ` in ${run.typedHosts.group}` : ''}
              </div>
            )}
          </dd>
          <dt>Environment</dt>
          <dd>
            {run.environment ? (
              where ? (
                <Link to={environmentAddress(where.workspace, run.environment.id)}>
                  {run.environment.name}
                </Link>
              ) : (
                run.environment.name
              )
            ) : (
              'none'
            )}
          </dd>
          {/* AFS-284: the image on a line of its own: "none · an image" read as no image. */}
          <dt>Image</dt>
          <dd>
            {run.eeImage ? (
              <>
                <code>{run.eeImage}</code>
                {/* AFS-163: the image came from the server's default, not the configuration. */}
                {run.serverDefault && <span className="muted"> (the server's default)</span>}
              </>
            ) : (
              <span className="muted">the server's default</span>
            )}
          </dd>
          <dt>Credentials</dt>
          <dd>{(run.credentialNames ?? run.credentials).join(', ') || 'none'}</dd>
          {/* AFS-337 (ADR-0041 §2): where it may go, why it waits, its moves, its worker. */}
          <RunWhereFacts run={run} />
        </dl>
        {/* AFS-147: the inputs it ran with (secret ones as ***): what Run again reuses. */}
        <h3>Inputs</h3>
        {Object.keys(run.inputs).length ? (
          <dl className="facts" data-run-inputs>
            {Object.entries(run.inputs).map(([name, value]) => (
              <div key={name} className="fact">
                <dt className="mono">{name}</dt>
                <dd>
                  <code>{inputText(value)}</code>
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="muted small">None.</p>
        )}
      </section>
    </div>
  );
  const stepOf = new Map(
    (outcomes?.hosts ?? []).flatMap((h) => (h.step ? [[h.name, h.step.title] as const] : [])),
  );
  const reasonOf = new Map(
    (outcomes?.hosts ?? []).flatMap((h) => (h.reason ? [[h.name, h.reason.text] as const] : [])),
  );
  const problems = whys.length ? (
    <WhyList whys={whys} steps={stepOf} reasons={reasonOf} toOutput={toHostError} />
  ) : undefined;
  const hostNames = lines.map((l) => l.host);
  const ofHost = report && hostNames.includes(hostShown) ? hostShown : '';
  const terminal = (
    <section
      ref={below}
      tabIndex={-1}
      id="output"
      className={`run-output${shownOutput ? ' run-output-shown' : ''}`}
      aria-labelledby="output-head"
    >
      <div className="section-head">
        <h2 id="output-head" className={report ? undefined : 'sr-only'}>
          {report ? 'Output' : 'Terminal output'}
        </h2>
        {/* AFS-398: the report's output for one host: its results under their tasks. */}
        {report && hostNames.length > 1 && !!output && (
          <label className="run-output-host">
            <span>Host</span>
            <select value={ofHost} data-output-host onChange={(e) => setHostShown(e.target.value)}>
              <option value="">All hosts</option>
              {hostNames.map((h) => (
                <option key={h} value={h}>
                  {h}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {output ? (
        <pre ref={pre} className="output" onScroll={onOutputScroll}>
          <AnsiText text={ofHost ? hostOutputOnly(shown, ofHost) : shown} />
        </pre>
      ) : (
        <p className="muted">{going ? 'Nothing yet.' : 'No output.'}</p>
      )}
    </section>
  );
  const steps =
    stepBar && !debugging
      ? { drives: !!mayAct, mine: run.requestedBy.login === me.login }
      : undefined;
  const toolbar =
    mayAct && going && !stepBar ? (
      <div className="wb-toolbar" role="toolbar" aria-label="Run">
        <button
          type="button"
          className="wb-tool danger"
          // AFS-312: a phone shows only its icon. Not disabled once pressed (the focus would
          // drop to the page's body): it says it is stopping instead.
          title={run.cancelRequested ? 'Stopping: the run ends soon' : 'Stop the run'}
          aria-disabled={busy || run.cancelRequested ? true : undefined}
          data-run-stop
          onClick={() => {
            if (!busy && !run.cancelRequested) void act('cancel');
          }}
        >
          <Icon name="stop" />
          <span className="wb-tool-label">Stop</span>
        </button>
      </div>
    ) : undefined;

  return (
    <>
      {/* ADR-0039 §4: a real run's head carries a stripe along its top. */}
      <header className={run.mode === 'real' ? 'run-head real-run' : 'run-head'}>
        <div>
          <Breadcrumb>
            {where ? (
              <>
                <Link to="/workspaces">Workspaces</Link> /{' '}
                <Link to={`/w/${part(where.workspace)}`}>
                  <WorkspaceName workspace={where.workspace} />
                </Link>{' '}
                /{' '}
                <Link to={`/w/${part(where.workspace)}/${part(where.project)}`}>
                  {where.projectName ?? where.project}
                </Link>{' '}
                {where.config && run.operation && (
                  <>
                    {' '}
                    / <Link to={where.config}>{run.operation.name}</Link>
                  </>
                )}
              </>
            ) : (
              // Where it belongs is not known (yet, or not to this person): the list is the way back.
              <Link to="/runs">Runs</Link>
            )}
            {/* AFS-277: the run itself is the title right under the crumbs, said once. */}
          </Breadcrumb>
          {/* AFS-147: the number counts the project's runs, not the flow's. */}
          <h1 tabIndex={-1} title={`Run ${run.number} of the project's runs`}>
            {title}
          </h1>
          {/* AFS-277: where it stands is said by the status line under the canvas (and why it
              paused there only); here, the state and what kind of run it is. */}
          <p className="run-facts">
            <StateBadge state={shownState(run)} against={run.decidedAgainst} /> · started by {by} ·{' '}
            <ModeBadge mode={run.mode} long />
            {hostCount > 0 && (
              <>
                {' '}
                · {hostCount} {hostCount === 1 ? 'host' : 'hosts'}
                {bad && <span className="bad-text">, {bad}</span>}
              </>
            )}
            {/* AFS-147: targets Ansible dropped are said, also on a run that went well; named on
                hover and in Details. */}
            {!!run.skippedTargets?.length && (
              <span
                className="warn-text"
                title={`Not in the inventory${run.inventory ? ` ${run.inventory}` : ''}, so nothing ran there: ${run.skippedTargets.join(', ')}`}
                data-skipped-targets
              >
                {' '}
                · {run.skippedTargets.length}{' '}
                {run.skippedTargets.length === 1 ? 'target' : 'targets'} not in the inventory
              </span>
            )}
            {run.dev && (
              <>
                {/* AFS-362: read aloud, the badges are words of their own. */}
                {' · '}
                <span
                  className="badge"
                  title={
                    run.draft
                      ? "A flow's draft, checked before it was saved: its commit is on no branch"
                      : 'Unpushed work sent from VS Code, run in check mode'
                  }
                >
                  {run.draft ? 'draft, not saved' : 'dev run'}
                </span>
              </>
            )}
            {run.schedule && (
              <>
                {' · '}
                <span
                  className="badge"
                  title="Launched by a schedule of its operation, as its owner"
                >
                  scheduled
                </span>
              </>
            )}
            {run.step && (
              <>
                {' · '}
                <span
                  className="badge"
                  title={
                    run.step.debug
                      ? 'A debug run: pauses at its pause points and where a host fails, and shows the variables of each host there'
                      : run.step.every
                        ? 'Pauses before each step until someone says Step, Continue or Stop'
                        : 'Pauses at its pause points until someone says Step, Continue or Stop'
                  }
                  data-debug-badge={run.step.debug ? true : undefined}
                >
                  {run.step.debug ? 'debug run' : 'step by step'}
                </span>
              </>
            )}
            {run.cancelRequested && going && ' · asked to stop'}
            {/* AFS-214: a run of another run again: which, and which of its hosts. */}
            {run.relaunchOf && (
              <>
                {' · '}
                <Link
                  to={`/runs/${encodeURIComponent(run.relaunchOf.id)}`}
                  title={`It ran with the inputs of run #${run.relaunchOf.number}. ${reusesWords(run).replace('It reuses the inputs', 'They are')}`}
                  data-relaunch-of
                >
                  {relaunchWords(run.relaunchOf)}
                </Link>
              </>
            )}
          </p>
          {/* AFS-213: how the hosts went, in one line, once the run has ended. AFS-277: with why it
              ended or stopped, in the same line: no block of notes between the head and the canvas.
              The targets left out are counted above and named in Details. */}
          {(offer?.line || run.error) && (
            <p className="run-outcome" data-outcome>
              {offer?.line && (
                <span className={offer.sets?.notOk.length ? 'bad-text' : undefined}>
                  {offer.line}
                </span>
              )}
              {offer?.line && why ? ' · ' : null}
              {why && (
                <span
                  className={run.state === 'cancelled' ? undefined : 'bad-text'}
                  role="status"
                  data-run-error
                >
                  {run.state === 'cancelled'
                    ? stoppedWhen(plainWhy(why), run.endedAt)
                    : plainWhy(why)}
                </span>
              )}
            </p>
          )}
          {reading && (
            <p className="notice" role="status">
              Reading which devices it would run on now…
            </p>
          )}
          {error && (
            <p className="notice error run-alert" role="alert">
              {error}
            </p>
          )}
          {/* AFS-332: out of contact with its worker, lost with it, hosts changed twice. */}
          <ContactNotices
            run={run}
            mayAct={mayAct}
            busy={busy}
            onRun={setRun}
            onError={setError}
            onAgain={(b, named) => void relaunch(b, named)}
          />
        </div>
        <div className="actions">
          {/* AFS-214: Run again ▾: as it was, changed, only the hosts that did not go well, or
              Debug this failure. */}
          {mayAct && !going && (
            <RunAgainMenu
              run={run}
              {...(offer ? { offer } : {})}
              again={again}
              {...(where?.config
                ? { change: `${where.config}?from=${encodeURIComponent(run.id)}` }
                : {})}
              mayDebug={mayDebug}
              busy={busy}
              openAtStart={againAsked}
              upFront={report}
              onAgain={(b, named) => void relaunch(b, named)}
              onChange={navigate}
            />
          )}
          {/* AFS-398: the other view of the run, one press away; a debug run has the workbench. */}
          {!debugRun && accessRead && (
            <button
              type="button"
              data-run-view={report ? 'workbench' : 'report'}
              title={
                report
                  ? 'Show the run on the flow diagram, with the panels of the workbench'
                  : 'Show the run as a report: how each host went, then the output'
              }
              onClick={() => pickView(report ? 'workbench' : 'report')}
            >
              {report ? 'Diagram' : 'Report'}
            </button>
          )}
          <HelpButton page="runs.md" about="a run's page" />
          <RunMoreMenu id={run.id} />
        </div>
      </header>
      {!accessRead ? (
        <div className="run-below">
          <Loading state={{ loading: true }} />
        </div>
      ) : report ? (
        <div className="run-report" ref={body} data-run-report>
          <TabTitle title={title} />
          {/* AFS-411: the run's number and where it is, from queued through a gate to its end. */}
          <StatusBlock
            run={run.id}
            number={run.number}
            going={going}
            changed={`${run.state}|${run.attempts}|${run.pausedBefore ?? ''}|${view?.summary?.running ?? ''}`}
            fallback={
              <RunStatusWords run={run} hosts={hostCount} pause={(step ?? view?.step)?.paused} />
            }
          />
          {steps ? (
            <RunStepBar
              run={run}
              step={step ?? view?.step}
              steps={steps}
              launcher={by}
              onRun={setRun}
              onError={setError}
            />
          ) : (
            toolbar
          )}
          {problems && (
            <section aria-labelledby="report-problems" data-report-problems>
              <h2 id="report-problems">Problems</h2>
              {problems}
            </section>
          )}
          {details}
          {terminal}
        </div>
      ) : (
        <div className="run-workbench" ref={body}>
          <DebugWorkbench
            run={run}
            step={step ?? view?.step}
            debug={debugRun}
            steps={steps}
            going={going}
            mayDrive={debugDriver}
            mayStop={mayAct}
            launcher={by}
            hostProblems={view?.summary?.problems}
            state={wb}
            panelWanted={panelWanted}
            frame={frame}
            sizeKey="run"
            titleBase={`${title} · Ansible Flow Server`}
            canvas={
              run.startedAt ? (
                <iframe
                  ref={frameEl}
                  key={`${run.id}:${theme}`}
                  className="flow-frame"
                  src={viewer}
                  title={`Run ${run.number} on the canvas`}
                />
              ) : (
                <p className="muted wb-empty">The canvas shows the run once it started.</p>
              )
            }
            details={details}
            kept={debugDriver ? <DebugKept run={run} logs={view?.step?.logs ?? []} /> : undefined}
            terminal={terminal}
            problems={problems}
            problemCount={whys.length}
            toolbar={toolbar}
            statusText={
              <RunStatusWords run={run} hosts={hostCount} pause={(step ?? view?.step)?.paused} />
            }
            onRun={setRun}
            onError={setError}
          />
        </div>
      )}
    </>
  );
}
