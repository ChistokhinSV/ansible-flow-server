// The page that is only the designer: one flow of a project, shown and not changed. The
// designer takes a whole page (its styles and keys are the page's), so the application shows
// this page in a frame, and it can be opened on its own.
//   /viewer.html?project=<id>&path=<file in the repository>&theme=light|dark|auto
//                [&commit=<40 hex>]   the flow at that commit (a run's), not the project's
//                [&run=<run id>]      that run on the canvas, live while it goes
//                [&history=1]         AFS-123: with commit, the flow as that commit left it, in
//                                     the Changes lens against the version before (viewerPast.ts)
//                [&draft=<draft id>]  AFS-76: the flow's draft, edited (viewerDraft.ts)
//                [&tab=<id>]          AFS-149: the page (tab) around it, for a draft's Save
//                [&node=<step id>]    AFS-164: that step selected and in view (a flow's error)
//                [&feed=1]            AFS-265: in a page's frame, the run shown comes from the
//                                     page's stream (runFeed.ts), and the page's debug workbench
//                                     talks to the canvas (workbench.tsx lists the messages)
// AFS-45: the canvas's Scenarios panel is read-only here (viewerScenarios.ts): the server's
// verdicts at the commit shown; its Run goes to the page as afs-run-scenarios.
// The flow comes from the server once, as a snapshot; this page answers the designer's
// messages itself. The flow's past runs are in the designer's run list; picking one shows it.
// Run opens the designer's launch dialog over an operation (AFS-67, viewerLaunch.ts).
// When someone changes the flow on the branch, a bar says so (AFS-75, viewerChanges.ts).
import '@ansible-flow/designer/index.css';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import type { HostMessage, WebviewMessage } from '@ansible-flow/core/protocol';
import {
  type FailureFilters,
  hasSettings,
  normalPoints,
  type PausePoint,
  type PointSpec,
  pointNode,
} from '@ansible-flow/core/run/step';
import { mount } from '@ansible-flow/designer';
import { answerWords } from './answer';
import type { FlowScenarios } from './api';
import { LiveStream } from './liveStream';
import { followPageColours, pageColours } from './palette';
import { personFetch, personOfFrame } from './person';
import { isSaveKey, SAVE_KEY } from './saveKey';
import { onStarting } from './startOnce';
import { typingInField } from './typing';
import { decideShown } from './viewerApprove';
import { answerCatalog } from './viewerCatalog';
import { followFlow } from './viewerChanges';
import { editDraft, NO_CODE_SYNC, openWebLink } from './viewerDraft';
import { askName, askYes, chooseConfig, launcher } from './viewerLaunch';
import { type PastFacts, showPast } from './viewerPast';
import { watchRefused } from './viewerRefused';
import {
  followRunPoints,
  going,
  notDrawnWords,
  pastRunOf,
  type RunRecord,
  runFits,
  runnerOf,
  runToShow,
  stepAsk,
  stepTitle,
  watchesOnly,
  whoDebugs,
  whoGoesOn,
} from './viewerRuns';
import { scenarioMessages, showScenarioMessage, simulationShown } from './viewerScenarios';
import { canvasStopper } from './viewerStop';
import { filesAddress, flowInventory, openCodeIn, projectKeys, repoVars } from './viewerVars';

personOfFrame();

const params = new URLSearchParams(window.location.search);
const project = params.get('project') ?? '';
const path = params.get('path') ?? '';
const commit = params.get('commit') ?? '';
const runId = params.get('run') ?? '';
const node = params.get('node') ?? '';
/** AFS-265: the page around the frame feeds the runs shown here and holds the debug toolbar. */
const fed = params.get('feed') === '1' && window.parent !== window;
/** AFS-265: says something to the page around the frame. */
const tellPage = (message: { type: string } & Record<string, unknown>) => {
  if (window.parent !== window) window.parent.postMessage(message, window.location.origin);
};
// AFS-575: a run asked for here waits for its answer: the page asks before it is left.
const starting = (going: boolean) => tellPage({ type: 'afs-starting', going });
onStarting(starting);
window.addEventListener('pagehide', () => starting(false));
/**
 * AFS-286: the page hears when the canvas shows a dialog (Edit Pause Point…, Add Node) and when it
 * closes, so the debug toolbar floating over the frame does not lie over the dialog.
 */
const CANVAS_DIALOG = '.afd-modal, [role="dialog"][aria-modal="true"], dialog[open]';
let dialogShown = false;
const watchDialogs = () => {
  if (typeof MutationObserver === 'undefined') return;
  const look = () => {
    const open = !!document.querySelector(CANVAS_DIALOG);
    if (open === dialogShown) return;
    dialogShown = open;
    tellPage({ type: 'afs-canvas-dialog', open });
  };
  new MutationObserver(look).observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['open', 'aria-modal'],
  });
};
/** AFS-265: the page's workbench has the step buttons (designer: config.hostToolbar). */
let hostToolbar = false;
// AFS-277: in a page's frame the page's title names the flow; the canvas need not (viewer.css).
// On a page of its own (Open on its own page) the canvas's name is the only one, and stays.
document.body.classList.toggle('afs-framed', window.parent !== window);
const wanted = params.get('theme');
const theme = wanted === 'light' || wanted === 'dark' ? wanted : 'auto';
const root = document.getElementById('root') as HTMLElement;

// AFS-142: / and Ctrl+K open the pages' search on every page, also while the designer here has
// the focus: the frame hands them to the page around it (search.tsx, SEARCH_KEY).
window.addEventListener(
  'keydown',
  (e) => {
    if (window.parent === window) return;
    const typing = typingInField(e);
    if (!((e.key === 'k' && (e.ctrlKey || e.metaKey)) || (e.key === '/' && !typing))) return;
    e.preventDefault();
    window.parent.postMessage({ type: 'afs-search-key' }, window.location.origin);
    // Before the canvas: it may keep the keys it reads to itself.
  },
  true,
);

// AFS-166: Ctrl+S in the canvas is the page's Ctrl+S (a draft's Save, on the flow's page around the
// frame), and never the browser's Save page dialog. Before the canvas, which keeps keys to itself.
window.addEventListener(
  'keydown',
  (e) => {
    if (!isSaveKey(e)) return;
    e.preventDefault();
    if (window.parent !== window && !e.repeat)
      window.parent.postMessage({ type: SAVE_KEY }, window.location.origin);
  },
  true,
);

/** AFS-619: which of the two the page's toolbar answers now; the other one is the browser's. */
let pageKeys = { f5: false, stop: false };
// AFS-265: F5 and Shift+F5 are the page's toolbar's (a debug run's Continue or Pause; Stop) while it
// answers them: never the browser's reload then. The canvas sends F10 and F8 itself: they are not
// handed over, so neither acts twice.
window.addEventListener(
  'keydown',
  (e) => {
    if (e.key !== 'F5' || e.ctrlKey || e.metaKey || e.altKey) return;
    if (!(e.shiftKey ? pageKeys.stop : pageKeys.f5)) return;
    e.preventDefault();
    if (!e.repeat) tellPage({ type: 'afs-debug-key', key: 'F5', shift: e.shiftKey });
  },
  true,
);

/** AFS-304: the page's debug workbench is around the canvas: its fold keys are the page's. */
let workbenchKeys = false;
// AFS-304: Ctrl+B (side bar), Ctrl+J (panel) and Ctrl+Shift+D (Run and Debug) fold the page's
// workbench while the canvas has the focus too, as in VS Code (and Ctrl+J is never the browser's
// downloads there).
window.addEventListener(
  'keydown',
  (e) => {
    if (!workbenchKeys || !(e.ctrlKey || e.metaKey) || e.altKey) return;
    const key = e.key.toLowerCase();
    if (!(((key === 'b' || key === 'j') && !e.shiftKey) || (key === 'd' && e.shiftKey))) return;
    e.preventDefault();
    if (!e.repeat) tellPage({ type: 'afs-workbench-key', key, shift: e.shiftKey });
  },
  true,
);

/** Says why there is no flow to show, in the page itself. */
function say(text: string): void {
  const note = document.createElement('p');
  note.className = 'viewer-note';
  note.setAttribute('role', 'alert');
  note.textContent = text;
  root.replaceChildren(note);
}

const get = (url: string) =>
  personFetch(url, { credentials: 'same-origin' }).then(async (reply) => ({
    ok: reply.ok,
    status: reply.status,
    data: await reply.json().catch(() => undefined),
  }));

/** AFS-105: the person's level on the flow (its own, else the workspace's), as the server says. */
interface ProjectAccess {
  admin: boolean;
  workspace: string | null;
  flows: Record<string, string | null>;
  /** AFS-179: operators may start debug runs here. */
  operatorsDebug?: boolean;
}
const RANK: Partial<Record<string, number>> = { ro: 1, operator: 2, rw: 3 };
const OPERATOR = 2;
/** AFS-135: rw on the flow: may add and change its operations. */
const mayManage = (access: ProjectAccess | undefined, file: string): boolean =>
  !!access && (access.admin || (RANK[access.flows[file] ?? access.workspace ?? ''] ?? 0) >= 3);
const mayOperate = (access: ProjectAccess | undefined, file: string): boolean =>
  !!access &&
  (access.admin || (RANK[access.flows[file] ?? access.workspace ?? ''] ?? 0) >= OPERATOR);
/** AFS-179: may start debug runs: rw, or operator where the workspace lets operators debug. */
export const mayDebugFlow = (access: ProjectAccess | undefined, file: string): boolean =>
  mayManage(access, file) || (!!access?.operatorsDebug && mayOperate(access, file));

/**
 * AFS-179: pause points as the designer takes them (ADR-0040 "Designer and host messages"): the
 * node ids, the points with settings, and the failure filters.
 */
export function pointsMessage(points: readonly PointSpec[], failures?: FailureFilters) {
  const settings = points.filter(hasSettings) as PausePoint[];
  return {
    type: 'pausePoints' as const,
    points: points.map(pointNode),
    ...(settings.length ? { settings } : {}),
    ...(failures ? { failures } : {}),
  };
}

/** AFS-179: the points after Save in a point's popover (null: the point removed). */
export function withPoint(
  points: readonly PointSpec[],
  node: string,
  point: PausePoint | null,
): PointSpec[] {
  const rest = points.filter((p) => pointNode(p) !== node);
  return point ? normalPoints([...rest, { ...point, node }]) : rest;
}

/** What a run's view says, as far as this page reads it. */
type RunViewSeen = {
  summary?: { running?: string };
  step?: {
    debug?: boolean;
    points?: string[];
    settings?: PausePoint[];
    paused?: { id: string };
  };
  approvals?: Record<string, { status: string; mayDecide?: boolean }>;
} & Record<string, unknown>;

/** Opens a page of the application: in the window that holds this frame, when there is one. */
function go(to: string): void {
  (window.top ?? window).location.assign(to);
}

/** AFS-183: the project's keys for its pages' addresses, read once. */
let keysAsked: ReturnType<typeof projectKeys> | undefined;
let keys: Awaited<ReturnType<typeof projectKeys>>;
const projectKeysOnce = () => {
  keysAsked ??= projectKeys(project).then((k) => {
    keys = k;
    return k;
  });
  return keysAsked;
};

/**
 * AFS-132: Open in Text Editor in the pages: the file on its project's Files tab. Resolves with
 * false when the project or its workspace cannot be read. AFS-183: at a line, when given.
 */
async function openInFiles(file: string, line?: number): Promise<boolean> {
  const k = await projectKeysOnce().catch(() => undefined);
  if (!k) return false;
  go(filesAddress(k, file, line));
  return true;
}

async function start(): Promise<void> {
  watchRefused();
  // AFS-76: editing the flow's draft, with everyone else editing it.
  const draft = params.get('draft');
  if (draft) {
    const me = await get('/api/v2/session').catch(() => undefined);
    if (!me?.ok) return say('Sign in to edit this flow.');
    editDraft({
      root,
      draft,
      me: String(me.data?.login ?? ''),
      theme,
      stateKey: `afs.draft.${draft}`,
      ...(params.get('tab') ? { tab: params.get('tab') as string } : {}),
      ...(node ? { reveal: node } : {}),
    });
    return;
  }
  // AFS-143: the viewer opened by itself, without a flow: where flows are opened instead.
  if (!project || !path)
    return say('This address names no flow. Open a flow from its project page in Workspaces.');
  // AFS-123: the flow as a commit left it, in the Changes lens against the version before.
  if (params.get('history') === '1' && /^[0-9a-f]{40}$/.test(commit)) return startPast();
  // AFS-105: what the person may do here, asked beside the flow: the canvas offers only that.
  const accessAsked = get(`/api/v2/projects/${encodeURIComponent(project)}/access`).catch(
    () => undefined,
  );
  let flow: Awaited<ReturnType<typeof get>>;
  try {
    flow = await get(
      `/api/v2/projects/${encodeURIComponent(project)}/flows/view?path=${encodeURIComponent(path)}${
        commit ? `&commit=${encodeURIComponent(commit)}` : ''
      }`,
    );
  } catch {
    return say('The server does not answer.');
  }
  if (!flow.ok)
    return say(
      flow.status === 401
        ? 'Sign in to see this flow.'
        : flow.status === 404
          ? `The flow ${path} is not here, or is not shared with you.`
          : (flow.data?.message ?? answerWords(flow.status)),
    );

  const access = await accessAsked;
  const operate = mayOperate(access?.ok ? (access.data as ProjectAccess) : undefined, path);
  const manage = mayManage(access?.ok ? (access.data as ProjectAccess) : undefined, path);
  // AFS-105: on a run's page the page shows the run (state, hosts, outputs, approvals, Stop, Run
  // again): the canvas does not repeat it. Elsewhere it launches and stops for an operator.
  // AFS-153: the canvas tells runs in the pages' words (check run, went well, stopped).
  const embed = {
    runShown: !!runId,
    mayRun: operate && !commit,
    mayStop: operate,
    words: 'server' as const,
  };
  // AFS-177: step-by-step runs, pause points, Step/Continue/Pause/Stop for who may launch and stop:
  // on the flow and on a run's page, not on the flow at an older commit.
  let stepping = operate && (!commit || !!runId);
  // AFS-179: debug runs (Run > Debug, a point's settings, the failure filters, Retry) for who may
  // start them.
  let debugging =
    stepping && mayDebugFlow(access?.ok ? (access.data as ProjectAccess) : undefined, path);
  // AFS-253: a debug run's page: only who drives it (who launched it, an administrator) has its
  // pause points and Step on the canvas, which the server refuses to others. An operator of the
  // flow stops it with Stop in the page's debug toolbar (AFS-265).
  const driverAsked: Promise<void> =
    stepping && runId
      ? Promise.all([
          get(`/api/v2/runs/${encodeURIComponent(runId)}`),
          get('/api/v2/session'),
        ]).then(
          ([run, me]) => {
            if (!run.ok || !run.data?.step?.debug) return;
            const drives =
              me.ok && (!!me.data?.admin || me.data?.login === run.data?.requestedBy?.login);
            if (drives) return;
            stepping = false;
            debugging = false;
          },
          () => undefined,
        )
      : Promise.resolve();
  /** AFS-177: this person's pause points on the flow, kept by the server. */
  let points: PointSpec[] = [];
  /** AFS-179: this person's failure filters on the flow (debug runs). */
  let failures: FailureFilters | undefined;
  /** AFS-205: a run's page: the run's pause points (it is step by step), not this person's. */
  let runPoints: PointSpec[] | undefined;
  /** AFS-179: a run's page of a debug run: its points take settings and filters. */
  let runDebug = false;
  /** AFS-293: the points of the run shown while it goes, when this person drives it. */
  const runPointsNow = followRunPoints();
  /** AFS-293: the flow's page shows a run's points now, not this person's own list. */
  let showsRunPoints = false;
  /** AFS-293: who signed in, for the flow's page: their own run's points are the run's. */
  const meAsked: Promise<{ login: string; admin: boolean } | undefined> =
    stepping && !runId
      ? get('/api/v2/session').then(
          (r) =>
            r.ok && typeof r.data?.login === 'string'
              ? { login: r.data.login as string, admin: !!r.data.admin }
              : undefined,
          () => undefined,
        )
      : Promise.resolve(undefined);
  /**
   * AFS-304: the flow's page shows a debug run someone else drives: the canvas is told, as on the
   * run's page, that this person does not step it (no Step, Continue or Retry, its failure bar
   * names the step and the hosts only), until it shows another run or the run ends.
   */
  let watchOnly = false;
  const readerMarks = () =>
    document.body.classList.toggle('afs-run-reader', (!!runId && !stepping) || watchOnly);
  const setWatchOnly = (on: boolean) => {
    if (watchOnly === on) return;
    watchOnly = on;
    readerMarks();
    if (configSent) sendConfig();
  };

  const listeners = new Set<(message: HostMessage) => void>();
  // The designer expects answers after its own call returns, as from a real host.
  const tell = (message: HostMessage) =>
    setTimeout(() => {
      for (const listener of listeners) listener(message);
    }, 0);
  // AFS-183: the repository's variables at the commit shown, for where a value comes from. A
  // run's page uses the run's inventory; elsewhere the flow's operations'.
  const vars = repoVars({
    project,
    commit: flow.data.commit,
    // AFS-258: someone with a grant on some flows only may not read the project's files.
    readsFiles: !(access?.ok && (access.data as { flowOnly?: boolean } | undefined)?.flowOnly),
    inventory: async () => {
      if (runId) {
        const run = await get(`/api/v2/runs/${encodeURIComponent(runId)}`);
        return run.ok ? String(run.data?.inventory ?? '') : '';
      }
      const configs = await get(`/api/v2/projects/${encodeURIComponent(project)}/operations`);
      return configs.ok ? flowInventory(configs.data ?? [], path) : '';
    },
    send: tell,
  });
  void projectKeysOnce();
  /** What goes to the designer; each snapshot with the repository's findings once they are in. */
  const send = (message: HostMessage) =>
    tell(
      message.type === 'snapshot'
        ? { ...message, snapshot: vars.snapshot(message.snapshot) }
        : message,
    );
  // AFS-152: the canvas here only shows the flow; Delete on it is not ignored without a word.
  let toldReadOnly = 0;
  window.addEventListener('keydown', (e) => {
    if ((e.key !== 'Delete' && e.key !== 'Backspace') || e.ctrlKey || e.metaKey || e.altKey) return;
    if (typingInField(e)) return;
    if (e.repeat || Date.now() - toldReadOnly < 4000) return;
    toldReadOnly = Date.now();
    send({
      type: 'notify',
      level: 'info',
      text:
        manage && !runId && !commit
          ? 'The flow is shown read only: Edit on its page opens a draft to change it.'
          : 'The flow is shown read only: changing it needs read and write access to it.',
    });
  });
  /** The run on the canvas now, for a step's host output and Stop. */
  let shown = runId;
  /** AFS-185: the step it was last seen in, for Stop's question. */
  let lastRunning: string | undefined;
  /** The pause of the run on the canvas, as last drawn: Step, Continue and Retry there answer it. */
  let pausedShown: string | undefined;
  /** AFS-314: the shown run's record as its events last said, for Stop's question at once. */
  let heard: { id: string; record: RunRecord | undefined } | undefined;
  let stream: LiveStream | undefined;
  /** AFS-139: the flow's runs as last read, newest first. */
  let known: RunRecord[] = [];
  /** AFS-139: tells the page around the frame that the flow's runs changed (Latest runs). */
  const runsChanged = () => {
    if (window.parent !== window)
      window.parent.postMessage({ type: 'afs-flow-runs' }, window.location.origin);
  };

  /** AFS-265: the run the page feeds (`fed`): its events, as the page passes them on. */
  let feeding:
    | { id: string; on: (kind: 'run' | 'view' | 'end', data: unknown) => void }
    | undefined;
  /** AFS-575: the flow as the canvas shows it, which a run must have run to be drawn on it. */
  let here = { commit: flow.data.commit as string, doc: flow.data.snapshot.doc as FlowDocument };
  const fitsHere = runFits(async (at) => {
    const reply = await get(
      `/api/v2/projects/${encodeURIComponent(project)}/flows/view?path=${encodeURIComponent(path)}&commit=${encodeURIComponent(at)}`,
    );
    return reply.ok ? (reply.data?.snapshot?.doc as FlowDocument | undefined) : undefined;
  });
  /** A run's own page has the flow at the run's commit. */
  const drawable = async (record: RunRecord | undefined) => (runId ? true : fitsHere(record, here));
  const runBar = document.createElement('div');
  runBar.className = 'viewer-bar viewer-run-bar';
  runBar.setAttribute('role', 'status');
  runBar.hidden = true;
  document.body.prepend(runBar);
  /** The run said not to be drawn: once for each time it is picked. */
  let notDrawnRun: string | undefined;
  const notDrawn = (id: string, record: RunRecord | undefined, known: boolean) => {
    if (notDrawnRun === id) return;
    notDrawnRun = id;
    send({ type: 'run', run: null });
    const words = document.createElement('span');
    words.textContent = notDrawnWords(record, known);
    const open = document.createElement('button');
    open.type = 'button';
    open.textContent = 'Open the run';
    open.addEventListener('click', () => go(`/runs/${encodeURIComponent(id)}`));
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'viewer-bar-close';
    close.textContent = '×';
    close.setAttribute('aria-label', 'Dismiss');
    close.title = 'Dismiss';
    close.addEventListener('click', () => {
      runBar.hidden = true;
    });
    runBar.replaceChildren(words, open, close);
    runBar.hidden = false;
  };

  /** Shows a run on the canvas: live while it goes, from its record once it ended. */
  const showRun = (id: string, past: boolean) => {
    shown = id;
    notDrawnRun = undefined;
    runBar.hidden = true;
    pausedShown = undefined;
    stream?.close();
    stream = undefined;
    runPointsNow.reset();
    leaveRunPoints();
    setWatchOnly(false);
    // AFS-139: the run's record (the events send it first) says where it ran and how it stands.
    let record = known.find((r) => r.id === id);
    let ended = !!record && !going(record.state);
    heard = { id, record };
    const onRun = (data: unknown) => {
      record = data as RunRecord;
      if (shown === id) heard = { id, record };
    };
    /**
     * AFS-293: a step-by-step run's pause points are the run's while it goes: shown as it has them
     * now, on its page and on the flow's page (for its launcher), on the canvas and in the
     * workbench. A point added on either page reaches the other with the run's next view.
     */
    const followPoints = async (step: RunViewSeen['step']) => {
      const me = runId ? undefined : await meAsked;
      const drives = runId ? stepping : !!me && record?.requestedBy?.login === me.login;
      // Points of steps this flow does not have are not shown on it.
      if (!(await drawable(record)) || shown !== id || ended) return;
      const now = runPointsNow.next(
        record,
        step?.points
          ? { points: step.points, ...(step.settings ? { settings: step.settings } : {}) }
          : undefined,
        drives,
      );
      if (!now) return;
      points = now;
      if (runId) runPoints = now;
      else showsRunPoints = true;
      const filters = record?.step?.failures;
      if (record?.step?.debug && filters) failures = filters;
      showPoints();
    };
    const onView = (seen: RunViewSeen) => {
      if (stepping && !past) void followPoints(seen.step);
      lastRunning = seen?.summary?.running;
      void watching().then((watch) => {
        if (shown !== id) return;
        setWatchOnly(watch);
        tellView(seen, watch);
      });
    };
    /** AFS-304: the flow's page watches this run (a debug run someone else drives). */
    const watching = async () =>
      !runId && stepping && !past && !ended && watchesOnly(record, await meAsked);
    const tellView = (seen: RunViewSeen, watch: boolean) => {
      // AFS-205: a reader (who may not go on) is told who may.
      const who =
        (!stepping || watch) && record && seen?.step
          ? seen.step.debug
            ? whoDebugs(record)
            : whoGoesOn(record)
          : undefined;
      const view = who ? { ...seen, step: { ...seen.step, who } } : seen;
      void Promise.all([decidable(id, view), drawable(record)]).then(([approvals, fits]) => {
        // AFS-575: another version of the flow: it would say of these steps what others did.
        if (!fits) {
          if (shown === id) notDrawn(id, record, fits === false);
          return;
        }
        if (shown === id) {
          notDrawnRun = undefined;
          runBar.hidden = true;
        }
        if (shown === id) pausedShown = seen?.step?.paused?.id;
        // Named by the server's run id, as the run list names it, so the canvas knows it there.
        send({
          type: 'run',
          run: {
            ...view,
            ...(record ? runnerOf(record) : {}),
            id,
            ...(approvals ? { approvals } : {}),
            ...(past ? { past: true } : {}),
          },
        } as HostMessage);
      });
    };
    const onEnd = () => {
      // AFS-139: a run that ended while shown: the run list and the page's Latest runs say how.
      if (!ended) {
        ended = true;
        void runs();
        runsChanged();
      }
      // AFS-293: the flow's page goes back to this person's own points, which a new run gets.
      if (shown === id) {
        leaveRunPoints();
        setWatchOnly(false);
      }
    };
    if (fed) {
      feeding = {
        id,
        on: (kind, data) => {
          if (kind === 'run') onRun(data);
          else if (kind === 'view') onView(data as RunViewSeen);
          else onEnd();
        },
      };
      tellPage({ type: 'afs-watch-run', id });
      return;
    }
    stream = new LiveStream({
      url: () => `/api/v2/runs/${encodeURIComponent(id)}/events`,
      on: {
        run: (data) => onRun(data as never),
        view: (data) => onView(data as never),
        end: onEnd,
      },
      end: 'end',
    });
  };

  /**
   * AFS-28: an approval that waits says whether this person may decide it here; the server
   * knows (the approve grant, the approval's approvers, who launched the run).
   */
  const decidable = async (
    id: string,
    view: { approvals?: Record<string, { status: string; mayDecide?: boolean }> },
  ) => {
    const approvals = view.approvals;
    if (!approvals || !Object.values(approvals).some((a) => a.status === 'waiting'))
      return approvals;
    const gates = await get(`/api/v2/runs/${encodeURIComponent(id)}/approvals`).catch(
      () => undefined,
    );
    if (!gates?.ok) return approvals;
    type Told = {
      node: { id: string };
      mayDecide: boolean;
      why?: string;
      deciders?: string[];
      nobodyDecides?: object;
      hosts?: string[];
      notHere?: { name: string; words: string; reason?: string }[];
      next?: Record<string, string>;
      evidence?: object;
    };
    const told = new Map((gates.data as Told[]).map((g) => [g.node.id, g]));
    return Object.fromEntries(
      Object.entries(approvals).map(([node, a]) => {
        const g = told.get(node);
        if (a.status !== 'waiting' || !g) return [node, a];
        // AFS-146: and who may decide it, the hosts that wait, and where each decision sends
        // them, for the node's Run tab.
        return [
          node,
          {
            ...a,
            ...(g.mayDecide ? { mayDecide: true } : {}),
            // AFS-193: why this person does not decide it (a designer after 1.0.2-rc.3 says it).
            ...(!g.mayDecide && g.why ? { why: g.why } : {}),
            // AFS-571: the canvas says "<deciders> decides it".
            ...(g.nobodyDecides
              ? { deciders: ['Nobody on this server'] }
              : g.deciders
                ? { deciders: g.deciders }
                : {}),
            ...(g.hosts?.length ? { hosts: g.hosts } : {}),
            // AFS-571: said by a designer that knows it; an older one leaves it out.
            ...(g.notHere?.length ? { notHere: g.notHere } : {}),
            ...(g.next ? { next: g.next } : {}),
            // The check it compares with, and its version, which the decision sends back.
            ...(g.evidence ? { evidence: g.evidence } : {}),
          },
        ];
      }),
    );
  };

  const runs = async () => {
    const list = await get(
      `/api/v2/runs?project=${encodeURIComponent(project)}&flow=${encodeURIComponent(path)}&limit=50`,
    ).catch(() => undefined);
    if (!list?.ok) return;
    known = list.data as RunRecord[];
    send({ type: 'runs', runs: known.map(pastRunOf) });
  };
  /**
   * AFS-139: the flow page shows the flow's newest run on the canvas, the one its header lists
   * first: live while it goes, else as it ended. Not on a run's page (it names its run) nor at
   * an older commit.
   */
  const showLatest = async () => {
    await runs();
    // AFS-205: your own run that still goes before someone else's newer one.
    const me = await get('/api/v2/session').catch(() => undefined);
    const latest = runToShow(known, me?.ok ? (me.data?.login as string | undefined) : undefined);
    if (latest && !shown) showRun(latest.id, !going(latest.state));
  };

  /** AFS-177: this person's own pause points on the flow, as the server keeps them. */
  function ownPoints(): void {
    void get(
      `/api/v2/projects/${encodeURIComponent(project)}/pause-points?path=${encodeURIComponent(path)}`,
    ).then(
      (reply) => {
        // AFS-293: not over the points of a run shown since it was asked.
        if (!reply.ok || showsRunPoints) return;
        points = (reply.data?.points as PointSpec[] | undefined) ?? [];
        failures = reply.data?.failures as FailureFilters | undefined;
        showPoints();
      },
      () => undefined,
    );
  }
  /** AFS-293: the flow's page stops showing a run's points: this person's own again. */
  function leaveRunPoints(): void {
    if (!showsRunPoints) return;
    showsRunPoints = false;
    ownPoints();
  }

  /** The pause points on the canvas, and in the page's workbench (AFS-265). */
  const showPoints = () => {
    send(pointsMessage(points, failures));
    tellPage({ type: 'afs-points', points, ...(failures ? { failures } : {}) });
  };

  const launch = launcher({
    project,
    path,
    send,
    choose: chooseConfig,
    askName,
    go,
    mayAddConfig: manage,
    ...(stepping ? { stepPoints: () => points } : {}),
    ...(debugging ? { debugFailures: () => failures } : {}),
    launched: (id) => {
      // AFS-265: the page opens its debug workbench around the canvas for a debug run.
      tellPage({ type: 'afs-run-started', id });
      void runs().then(() => showRun(id, false));
      runsChanged();
    },
  });

  /** What the canvas gets once it is ready (after a debug run's page knows who drives it). */
  // AFS-254: who an approval with an empty Approvers asks, read-only too (it showed while editing).
  let implied: string[] | undefined;
  // AFS-420: the server's Summary HTML level, for the Run panel's summaries (safe until known).
  let summaryLevel: 'safe' | 'trusted' = 'safe';
  const sendConfig = () =>
    // `embed` typed loosely, so this builds against a designer that does not have it yet.
    send({
      type: 'config',
      testMode: false,
      viewer: true,
      embed,
      ...(stepping && !watchOnly ? { stepRuns: true } : {}),
      ...(debugging && !watchOnly ? { debugRuns: true } : {}),
      ...(implied ? { impliedApprovers: implied } : {}),
      ...(hostToolbar ? { hostToolbar: true } : {}),
      // Designers before 1.4.0-rc.8 ignore it and show summaries as text.
      ...(summaryLevel === 'trusted' ? { summaryHtml: 'trusted' } : {}),
      // AFS-369: the pages never write or compile generated code (Code mode offers no Re-sync).
      codegen: false,
      // AFS-45: the server checks the scenarios; the canvas shows them and asks for a check.
      scenarios: 'readonly',
      // AFS-359 R1E4-6: who may not check them (operator on the flow) is offered no Verify. A
      // designer that does not know the field hides nothing: viewer.css hides the buttons then.
      ...(operate ? {} : { mayCheckScenarios: false }),
    } as HostMessage);
  /** AFS-45: the flow's scenarios at the commit shown, as last read or sent by the page. */
  let scenariosNow: FlowScenarios | undefined;
  /** The scenarios file and whether its simulation went with it, as last sent to the canvas. */
  let scenarioCheckSent: string | undefined;
  const showScenarios = (data: FlowScenarios, awaited = false) => {
    if (data.commit !== flow.data.commit) return;
    // The page sends no text (it has none to send): the file as first read stays.
    const next =
      data.text === undefined && scenariosNow ? { ...data, text: scenariosNow.text } : data;
    scenariosNow = next;
    const messages = scenarioMessages(next, flow.data.snapshot?.doc, awaited);
    // AFS-365: sent again when the file changed, and when a check begins or ends (its simulation
    // is left out while the check goes).
    const sent = `${simulationShown(messages)}:${next.text}`;
    const fresh = sent !== scenarioCheckSent;
    if (messages.some((m) => m.type === 'scenarioCheck')) scenarioCheckSent = sent;
    for (const m of messages) if (m.type !== 'scenarioCheck' || fresh) send(m);
  };
  /** Reads them again: at once, and while a check goes, until it ends. */
  let scenariosTimer: ReturnType<typeof setTimeout> | undefined;
  const readScenarios = async () => {
    clearTimeout(scenariosTimer);
    const reply = await get(
      `/api/v2/projects/${encodeURIComponent(project)}/scenarios?path=${encodeURIComponent(path)}&commit=${encodeURIComponent(flow.data.commit)}&text=true`,
    ).catch(() => undefined);
    if (!reply?.ok) return;
    const data = reply.data as FlowScenarios;
    if (!data.hasScenarios) return;
    showScenarios(data);
    const state = data.check?.state;
    // On its own page nobody else reads them again; in a frame the page sends them.
    if (window.parent === window && (state === 'queued' || state === 'running'))
      scenariosTimer = setTimeout(() => void readScenarios(), 3000);
  };
  /** The canvas's Run (Verify All in Ansible, a scenario's Verify): a check of the commit shown. */
  const runScenarios = async (names?: string[]) => {
    if (!operate) {
      send({
        type: 'notify',
        level: 'info',
        text: 'Checking scenarios needs operator on this flow.',
      });
      if (scenariosNow) showScenarios(scenariosNow);
      return;
    }
    // In the page's frame the page checks them: it holds the verdicts the page shows too.
    if (window.parent !== window) {
      tellPage({ type: 'afs-run-scenarios', ...(names?.length ? { names } : {}) });
      return;
    }
    const reply = await personFetch(
      `/api/v2/projects/${encodeURIComponent(project)}/scenarios/checks`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path, commit: flow.data.commit }),
      },
    ).catch(() => undefined);
    if (!reply?.ok) {
      const why = reply ? (await reply.json().catch(() => undefined))?.message : undefined;
      send({
        type: 'notify',
        level: 'error',
        text: why ?? (reply ? answerWords(reply.status) : 'The server does not answer'),
      });
      if (scenariosNow) showScenarios(scenariosNow);
      return;
    }
    void readScenarios();
  };
  let configSent = false;
  // AFS-265: what the page's debug workbench says to the canvas.
  window.addEventListener('message', (event) => {
    if (event.origin !== window.location.origin || event.source !== window.parent) return;
    const data = event.data as {
      type?: string;
      id?: string;
      kind?: 'run' | 'view' | 'end';
      data?: unknown;
      on?: boolean;
      /** AFS-369: the page's toolbar floats over the canvas's top bar (absent: it does). */
      floats?: boolean;
      /** AFS-619: the page's toolbar answers F5, and Shift+F5. */
      f5?: boolean;
      stop?: boolean;
      host?: string | null;
      node?: string;
      points?: PointSpec[];
      failures?: FailureFilters;
      scenarios?: FlowScenarios;
      awaited?: boolean;
      name?: string;
    } | null;
    switch (data?.type) {
      case 'afs-scenario-results':
        if (data.scenarios?.hasScenarios) showScenarios(data.scenarios, data.awaited === true);
        return;
      case 'afs-show-scenario': {
        const shown =
          scenariosNow?.check && data.name
            ? showScenarioMessage(scenariosNow.check, data.name)
            : undefined;
        if (shown) send(shown);
        return;
      }
      case 'afs-run-event':
        if (feeding && data.id === feeding.id && data.id === shown && data.kind)
          feeding.on(data.kind, data.data);
        return;
      case 'afs-host-toolbar':
        // AFS-369: the top bar's chips keep clear of the page's toolbar only where it floats there.
        document.body.classList.toggle('afs-toolbar-floats', !!data.on && data.floats !== false);
        pageKeys = { f5: !!data.f5, stop: !!data.stop };
        if (hostToolbar === !!data.on) return;
        hostToolbar = !!data.on;
        // rc.3 of the designer does not know hostToolbar: its buttons are hidden by viewer.css.
        document.body.classList.toggle('afs-host-toolbar', hostToolbar);
        if (configSent) sendConfig();
        return;
      case 'afs-workbench-keys':
        workbenchKeys = !!data.on;
        return;
      case 'afs-host':
        send({ type: 'highlightHost', host: data.host ?? null } as unknown as HostMessage);
        return;
      case 'afs-reveal':
        if (!data.node) return;
        send({ type: 'revealNode', node: data.node } as unknown as HostMessage);
        // A designer before AFD-381 knows `reveal` only.
        send({ type: 'reveal', node: data.node });
        return;
      case 'afs-edit-point':
        // AFS-288: the designer acts on it only with hostToolbar, stepRuns and debugRuns; an older
        // one ignores it.
        if (!data.node || !debugging) return;
        send({ type: 'editPausePoint', node: data.node } as unknown as HostMessage);
        return;
      case 'afs-set-points':
        if (!stepping || !Array.isArray(data.points)) return;
        if (data.failures && !debugging) return;
        keepPoints(normalPoints(data.points), data.failures);
        return;
      case 'afs-show-run': {
        const id = data.id;
        if (!id) return;
        void runs().then(() => showRun(id, false));
        runsChanged();
        return;
      }
    }
  });
  const ready = () => {
    // AFS-258: on a run's page the page's Debugger has the failure's words and buttons: the
    // canvas's failure bar is kept short (viewer.css), and says no Retry, Continue and Stop to
    // someone who has none of them.
    document.body.classList.toggle('afs-run-page', !!runId);
    document.body.classList.toggle('afs-no-scenario-checks', !operate);
    readerMarks();
    sendConfig();
    configSent = true;
    tellPage({ type: 'afs-canvas-ready' });
    watchDialogs();
    void get(
      `/api/v2/projects/${encodeURIComponent(project)}/approvers?path=${encodeURIComponent(path)}`,
    ).then(
      (r) => {
        if (!r.ok || !Array.isArray(r.data?.approvers)) return;
        implied = (r.data.approvers as unknown[]).filter((a): a is string => typeof a === 'string');
        sendConfig();
      },
      () => undefined,
    );
    void get('/api/meta').then(
      (r) => {
        if (r.data?.summaryHtml !== 'trusted') return;
        summaryLevel = 'trusted';
        sendConfig();
      },
      () => undefined,
    );
    // AFS-205: on a run's page, the run's own pause points (as its launcher left them);
    // on the flow's page, yours.
    if (stepping && runId)
      void get(`/api/v2/runs/${encodeURIComponent(runId)}`).then(
        (reply) => {
          if (!reply.ok) return;
          if (reply.data?.step) {
            runPoints = (reply.data.step.points as PointSpec[] | undefined) ?? [];
            runDebug = !!reply.data.step.debug;
            points = runPoints;
            failures = runDebug
              ? (reply.data.step.failures as FailureFilters | undefined)
              : undefined;
            showPoints();
          }
        },
        () => undefined,
      );
    else if (stepping) ownPoints();
    send({ type: 'catalogStatus', status: { state: 'idle' } });
    send({ type: 'snapshot', snapshot: flow.data.snapshot });
    // AFS-164: the step a link names (an error on it): selected, its level open.
    if (node) send({ type: 'reveal', node });
    void readScenarios();
    if (runId) {
      void runs();
      showRun(runId, false);
    } else if (commit) void runs();
    else void showLatest();
  };

  const bar = document.createElement('div');
  bar.className = 'viewer-bar';
  bar.setAttribute('role', 'status');
  bar.hidden = true;
  document.body.prepend(bar);
  const following = followFlow({
    project,
    path,
    commit: flow.data.commit,
    snapshot: flow.data.snapshot,
    send,
    bar,
    live: !commit,
    onCommit: (c, doc) => {
      vars.at(c);
      const other = doc !== here.doc;
      here = { commit: c, doc };
      // The run drawn was of the version before: it is looked at again.
      if (other && shown && !runId)
        showRun(shown, !going(known.find((r) => r.id === shown)?.state));
    },
  });

  /**
   * AFS-177, AFS-179: new pause points (and failure filters) shown at once and kept: on a run's
   * page they are the run's (sent to it; your own list stays), elsewhere yours on the flow (and
   * sent to the run shown when it is a step-by-step run going). Put back when not kept.
   */
  const keepPoints = (next: PointSpec[], nextFailures?: FailureFilters) => {
    const before = { points, failures };
    points = next;
    if (nextFailures) failures = nextFailures;
    showPoints();
    const undo = (text: string) => {
      points = before.points;
      failures = before.failures;
      showPoints();
      send({ type: 'notify', level: 'error', text });
    };
    const toRun = (id: string) =>
      personFetch(`/api/v2/runs/${encodeURIComponent(id)}/step`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ points, ...(nextFailures ? { failures: nextFailures } : {}) }),
      });
    // AFS-205: on a run's page they are the run's.
    if (runId && runPoints) {
      if (nextFailures && !runDebug) return undo('Pause on failure needs a debug run');
      void toRun(runId).then(
        async (reply) => {
          if (reply.ok) return;
          const why = (await reply.json().catch(() => undefined))?.message;
          undo(why ?? 'The pause point was not kept');
        },
        () => undo('The server does not answer'),
      );
      return;
    }
    void personFetch(
      `/api/v2/projects/${encodeURIComponent(project)}/pause-points?path=${encodeURIComponent(path)}`,
      {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ points, ...(nextFailures ? { failures: nextFailures } : {}) }),
      },
    )
      .then(async (reply) => {
        // AFS-310: the server says why (a condition that does not parse), and the point goes back.
        if (!reply.ok)
          return undo(
            (await reply.json().catch(() => undefined))?.message ?? 'The pause point was not kept',
          );
        // The run shown, when it is a step-by-step run this person drives.
        const id = shown;
        const record = known.find((r) => r.id === id);
        if (id && record?.step && going(record.state)) void toRun(id).catch(() => undefined);
      })
      .catch(() => undo('The pause point was not kept'));
  };

  /**
   * AFS-314: the canvas's Stop asks at once from the run's record as its events keep it (someone
   * else's debug run: whose, and where it is paused), and reads the server only for a run nothing
   * was heard of.
   */
  const stopShown = canvasStopper({
    record: (id) => (heard?.id === id ? heard.record : undefined) ?? known.find((r) => r.id === id),
    read: async (id) => {
      const fresh = await get(`/api/v2/runs/${encodeURIComponent(id)}`);
      return fresh.ok ? (fresh.data as RunRecord) : undefined;
    },
    me: () => meAsked,
    at: () => ({
      runPage: !!runId,
      drives: stepping,
      step: stepTitle(flow.data.snapshot?.doc, lastRunning),
    }),
    ask: (question) => askYes(question, 'Stop the run'),
    focusAsked: () =>
      document.querySelector<HTMLButtonElement>('.afs-ask .afd-modal-actions button')?.focus(),
    cancel: async (id) => {
      const reply = await personFetch(`/api/v2/runs/${encodeURIComponent(id)}/cancel`, {
        method: 'POST',
        credentials: 'same-origin',
      });
      if (reply.ok) return { ok: true };
      const why = (await reply.json().catch(() => undefined))?.message;
      return { ok: false, why: typeof why === 'string' ? why : 'You may not stop this run' };
    },
    notify: (level, text) => send({ type: 'notify', level, text }),
  });

  const stateKey = `afs.viewer.${project}.${path}`;
  const designer = mount(root, {
    // AFS-270: in the page's colours, which it follows when the device turns light or dark.
    ...pageColours(),
    theme,
    viewer: true,
    transport: {
      hostName: 'Ansible Flow Server',
      post(message: WebviewMessage) {
        // AFS-97: Save as Operation (designer AFD-300; typed loosely, so this builds
        // against a designer that does not have it yet).
        const saving = message as {
          type: string;
          token?: string;
          inputs?: Record<string, unknown>;
        };
        if (saving.type === 'launchSave' && saving.token) {
          void launch.save(saving.token, saving.inputs ?? {});
          return;
        }
        // AFS-265: the step chosen on the canvas, for the page's workbench (designer AFD-381).
        if (saving.type === 'nodeSelected') {
          tellPage({
            type: 'afs-node-selected',
            node: (message as unknown as { node?: string | null }).node ?? null,
          });
          return;
        }
        switch (message.type) {
          case 'ready':
            void driverAsked.then(() => ready());
            return;
          case 'run':
            // AFS-67: the designer's launch dialog, backed by an operation of the flow.
            if (commit) {
              send({
                type: 'notify',
                level: 'info',
                text: 'This is the flow at an older commit: open the flow itself to launch it.',
              });
              return;
            }
            void launch.run(message.mode, message.step, debugging && message.debug === true);
            return;
          case 'launchCheck':
            void launch.check(message.token, message.inputs);
            return;
          case 'launchRun':
            void launch.launch(
              message.token,
              message.inputs,
              message.step,
              debugging && message.debug === true,
            );
            return;
          case 'stepRun': {
            // AFS-177: Step, Continue, Pause, Stop of the step-by-step run on the canvas.
            const id = shown;
            if (!id) return;
            const asked = stepAsk(message.command, pausedShown);
            if ('error' in asked) {
              send({ type: 'notify', level: 'error', text: asked.error });
              return;
            }
            void personFetch(`/api/v2/runs/${encodeURIComponent(id)}/step`, {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(asked),
            }).then(
              async (reply) => {
                if (reply.ok) return;
                const why = (await reply.json().catch(() => undefined))?.message;
                send({ type: 'notify', level: 'error', text: why ?? answerWords(reply.status) });
              },
              () => send({ type: 'notify', level: 'error', text: 'The server does not answer' }),
            );
            return;
          }
          case 'togglePausePoint': {
            // AFS-177: kept per person and flow on the server; a step-by-step run going gets them.
            if (!stepping) return;
            const had = points.some((p) => pointNode(p) === message.node);
            keepPoints(
              had ? points.filter((p) => pointNode(p) !== message.node) : [...points, message.node],
            );
            return;
          }
          case 'setPausePoint': {
            // AFS-179: a point's settings (Edit Pause Point...), or the point removed.
            if (!debugging) return;
            keepPoints(withPoint(points, message.node, message.point));
            return;
          }
          case 'setFailureFilters': {
            // AFS-179: which failures pause this person's debug runs of the flow.
            if (!debugging) return;
            keepPoints(points, { ...message.failures });
            return;
          }
          case 'launchCancel':
            launch.cancel(message.token);
            return;
          case 'lens':
            following.lens(message.lens);
            return;
          case 'compareWith':
            following.compareWith(message.ref);
            return;
          case 'showRun':
            // AFS-139: a run picked from the list that has not ended is followed live.
            showRun(message.id, !going(known.find((r) => r.id === message.id)?.state));
            return;
          case 'openLink':
            // AFS-119: a web link of the flow (a note's link) in a new tab, never in this frame.
            openWebLink(message.url);
            return;
          case 'openText':
            // The flow's file (the designer names a node in it, which the Files tab cannot show).
            void openInFiles(path).then((opened) => {
              if (!opened)
                send({
                  type: 'notify',
                  level: 'error',
                  text: `${path} could not be opened: open it on the project's Files tab.`,
                });
            });
            return;
          case 'openCode':
            // AFS-183: where a value is defined: the Files tab at that line.
            openCodeIn(keys, message.path, message.line, (file, line) => {
              void openInFiles(file, line).then((opened) => {
                if (!opened)
                  send({
                    type: 'notify',
                    level: 'error',
                    text: `${file} could not be opened: open it on the project's Files tab.`,
                  });
              });
            });
            return;
          case 'runScenarios':
            // AFS-45: the read-only Scenarios panel's Run: the server checks the commit shown.
            void runScenarios(message.names);
            return;
          case 'catalog':
            // AFS-118: a step's module docs, from the catalog of the flow's image.
            answerCatalog(project, path, message, send);
            return;
          case 'sync':
            send(NO_CODE_SYNC);
            return;
          case 'showRunOutput': {
            if (!shown) return;
            // AFS-96: on the run's own page, that page scrolls to its output; loading it again
            // flashed the page empty and left the output out of sight. Elsewhere, the run's page
            // opens at its output.
            const page = `/runs/${encodeURIComponent(shown)}`;
            const host = window.parent !== window ? window.parent : undefined;
            if (host && host.location.pathname === page)
              host.postMessage({ type: 'afs-show-output', run: shown }, window.location.origin);
            else go(`${page}#output`);
            return;
          }
          case 'stopRun':
            // AFS-185, AFS-310, AFS-314: asks first (whose run, where it is paused), or says why not.
            void stopShown(shown);
            return;
          case 'approve': {
            void decideShown(message, shown, send, () => {
              // AFS-146: the page around the frame counts what waits again at once (its
              // Approvals badge) and reads the run's approvals again.
              if (window.parent !== window)
                window.parent.postMessage(
                  { type: 'afs-approvals-changed' },
                  window.location.origin,
                );
            });
            return;
          }
          case 'runOutput': {
            const reqId = message.reqId;
            if (!shown) {
              send({ type: 'runOutputReply', reqId, error: 'No run is shown' });
              return;
            }
            void get(
              `/api/v2/runs/${encodeURIComponent(shown)}/hosts/${encodeURIComponent(message.node)}/${encodeURIComponent(message.host)}`,
            ).then(
              (reply) =>
                send(
                  reply.ok
                    ? { type: 'runOutputReply', reqId, entries: reply.data.entries }
                    : { type: 'runOutputReply', reqId, error: 'The output could not be read' },
                ),
              () => send({ type: 'runOutputReply', reqId, error: 'The server does not answer' }),
            );
            return;
          }
          case 'expandRole':
            // AFS-390: asked without waiting for an answer: said, not dropped.
            send({
              type: 'notify',
              level: 'info',
              text: 'Edit the flow to expand a step into a subflow: this page only shows it.',
            });
            return;
          default:
            if ('reqId' in message && typeof message.reqId === 'number')
              send({
                type: 'ack',
                reqId: message.reqId,
                ok: false,
                error: 'This page only shows the flow',
              });
        }
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getState() {
        try {
          return JSON.parse(window.localStorage.getItem(stateKey) ?? 'null') ?? undefined;
        } catch {
          return undefined;
        }
      },
      setState(state) {
        try {
          window.localStorage.setItem(stateKey, JSON.stringify(state));
        } catch {
          // Not kept: the view starts from the flow's own layout next time.
        }
      },
    },
  });
  followPageColours(designer);
}

/** AFS-123: the flow at `commit`, a past version on the canvas (viewerPast.ts). */
async function startPast(): Promise<void> {
  const p = encodeURIComponent(project);
  const f = encodeURIComponent(path);
  let facts: Awaited<ReturnType<typeof get>>;
  try {
    facts = await get(`/api/v2/projects/${p}/flows/commit?path=${f}&commit=${commit}`);
  } catch {
    return say('The server does not answer.');
  }
  if (!facts.ok)
    return say(
      facts.status === 401
        ? 'Sign in to see this flow.'
        : facts.status === 404
          ? `The flow ${path} is not at this commit, or is not shared with you.`
          : (facts.data?.message ?? answerWords(facts.status)),
    );
  const told = facts.data as PastFacts;
  if (told.change === 'removed')
    return say(`Commit ${commit.slice(0, 12)} removed the flow ${path}: it has no version here.`);
  const [shown, before] = await Promise.all([
    get(`/api/v2/projects/${p}/flows/view?path=${f}&commit=${commit}`).catch(() => undefined),
    told.before
      ? get(`/api/v2/projects/${p}/flows/view?path=${f}&commit=${told.before}`).catch(
          () => undefined,
        )
      : undefined,
  ]);
  if (!shown?.ok)
    return say(shown?.data?.message ?? `The flow ${path} cannot be read at this commit.`);
  showPast({
    root,
    project,
    path,
    theme,
    facts: told,
    snapshot: shown.data.snapshot,
    ...(before?.ok && before.data?.snapshot?.doc ? { before: before.data.snapshot.doc } : {}),
  });
}

void start();
