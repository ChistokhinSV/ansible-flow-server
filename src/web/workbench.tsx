// AFS-265: the debug workbench, laid out as VS Code's debugger. A side bar on the left (an
// activity bar picks its view: Run and Debug, with Variables, Watch, Hosts and Pause points; and,
// on a run's page, Details), one toolbar over the canvas (Continue or Pause, Step, Retry, Stop,
// Restart), a bottom panel (Debug Console, Terminal, Problems) and a status line. The same frame
// holds a run on its page (/runs/:id) and a debug run on the flow's page, in place: the canvas stays
// where it was and the debug views open around it.
// AFS-266: the debug toolbar floats over the canvas, icons only (dragged sideways by its grip); why
// it paused is said once, in the status line. The side bar folds to its activity bar (Ctrl+B,
// Ctrl+Shift+D, or its active icon), the panel to its tab strip (Ctrl+J or its chevron); both folds
// are kept in this browser. AFS-618: until the person folds or opens the panel, it is folded while
// there is nothing in it, and opens by itself once there is (`panelWanted`).
// At a pause the side bar (unless kept folded) opens on Variables at the first failed or matching host, Continue takes
// the focus (the page does not scroll), the window's title says "⏸ Paused", a hidden tab shows a
// notification (once the person allowed them), and a phone shows the Debug tab.
// The canvas (viewer.ts, in its frame) and the page talk by postMessage:
//   canvas → page: afs-canvas-ready, afs-node-selected {node}, afs-points {points, failures},
//                  afs-debug-key {key, shift}, afs-canvas-dialog {open} (AFS-286)
//   page → canvas: afs-host-toolbar {on, floats, f5, stop}, afs-host {host}, afs-reveal {node},
//                  afs-set-points {points, failures}, afs-edit-point {node} (AFS-288)
import type { FailureFilters, PausePoint, PointSpec } from '@ansible-flow/core/run/step';
import {
  type CSSProperties,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { Run } from './api';
import {
  ConsoleView,
  type DebugSession,
  DebugToolbar,
  HostsView,
  PointsView,
  runKey,
  type Steps,
  useDebugSession,
  useNarrow,
  useRunKeys,
  useStepNames,
  VariablesView,
  WatchView,
} from './debugger';
import { tellFrame } from './runFeed';
import { pausedByName, type ShownStep, StepWords } from './stepBar';
import { Icon, keepFold, keptChoice, keptFold, Splitter, useKeptSize } from './ui';

export type SideView = 'debug' | 'details';
export type PanelTab = 'console' | 'terminal' | 'problems';
/** Up to 860 px: one part at a time. */
export type PhoneTab = 'flow' | 'side' | 'panel';

/** Where the workbench stands: which views are open (the page may open one, as Show Terminal). */
export interface WorkbenchState {
  side: SideView;
  setSide(view: SideView): void;
  sideOpen: boolean;
  /** `keep`: the person folded or unfolded it (kept in this browser); a pause opening it is not. */
  setSideOpen(open: boolean, keep?: boolean): void;
  panel: PanelTab;
  /** The person picked a tab of the panel: it unfolds, and stays so (kept in this browser). */
  setPanel(tab: PanelTab): void;
  /** AFS-618: shows a tab of the panel for a link or a button of the page; nothing is kept. */
  showPanel(tab: PanelTab): void;
  /** AFS-618: there is something to read in the panel: it opens, unless the person chose. */
  offerPanel(): void;
  /** AFS-284: picks the panel's tab the page opens on, leaving the panel folded if it was. */
  pickPanel(tab: PanelTab): void;
  /** AFS-266: the panel folded to its tab strip. */
  panelOpen: boolean;
  setPanelOpen(open: boolean): void;
  tab: PhoneTab;
  setTab(tab: PhoneTab): void;
}

/** Up to this width the side bar is narrower, starts folded and has no splitter (AFS-304). */
export const NOT_WIDE = '(max-width: 1100px)';
/** Up to this width, the parts are tabs. */
export const PHONE = '(max-width: 860px)';
/** AFS-266: where this browser keeps the folds (the same on a run's page and a flow's page). */
export const SIDE_FOLDED = 'afs.workbench.sideFolded';
export const PANEL_FOLDED = 'afs.workbench.panelFolded';
export const TOOLBAR_AT = 'afs.workbench.toolbarX';

export function useWorkbenchState(debug: boolean): WorkbenchState {
  const wide = !useNarrow(NOT_WIDE);
  const wideRef = useRef(wide);
  wideRef.current = wide;
  const [side, setSide] = useState<SideView>(debug ? 'debug' : 'details');
  // 1100 px or less it starts folded; wider, as the person last left it.
  const [sideOpen, setSideShown] = useState(() => wide && !keptFold(SIDE_FOLDED));
  const [panel, setPanelTab] = useState<PanelTab>(debug ? 'console' : 'terminal');
  const [panelOpen, setPanelShown] = useState(() => keptChoice(PANEL_FOLDED) === false);
  // By hand, on this page: it holds where the browser keeps nothing too.
  const panelChosen = useRef(false);
  const [tab, setTab] = useState<PhoneTab>(debug ? 'side' : 'flow');
  const setSideOpen = useCallback((open: boolean, keep = false) => {
    setSideShown(open);
    if (keep && wideRef.current) keepFold(SIDE_FOLDED, !open);
  }, []);
  const setPanelOpen = useCallback((open: boolean) => {
    panelChosen.current = true;
    setPanelShown(open);
    keepFold(PANEL_FOLDED, !open);
  }, []);
  const setPanel = useCallback(
    (next: PanelTab) => {
      setPanelTab(next);
      setPanelOpen(true);
    },
    [setPanelOpen],
  );
  const showPanel = useCallback((next: PanelTab) => {
    setPanelTab(next);
    setPanelShown(true);
  }, []);
  const offerPanel = useCallback(() => {
    if (!panelChosen.current && keptChoice(PANEL_FOLDED) === undefined) setPanelShown(true);
  }, []);
  // A debug run seen after the page opened (the run's record came later): its views first.
  useEffect(() => {
    if (!debug) return;
    setSide('debug');
    setPanelTab('console');
  }, [debug]);
  // The window crossed the width: wide it is as kept, narrower folded (not at first: a
  // pause may have opened it already).
  const wasWide = useRef(wide);
  useEffect(() => {
    if (wasWide.current === wide) return;
    wasWide.current = wide;
    setSideShown(wide && !keptFold(SIDE_FOLDED));
  }, [wide]);
  return {
    side,
    setSide,
    sideOpen,
    setSideOpen,
    panel,
    setPanel,
    showPanel,
    offerPanel,
    pickPanel: setPanelTab,
    panelOpen,
    setPanelOpen,
    tab,
    setTab,
  };
}

/**
 * AFS-284: a terminal's output follows its end while it grows, unless the reader scrolled up; and
 * lands on its end when it comes into sight (a hidden box has no height to scroll). AFS-518: so
 * does a box drawn after its output (the page did not know yet which view to show, or the person
 * changed the view): it is a new element, and nothing else says so. `inSight` is asked once the
 * page is drawn. Returns what the output's scroll event calls.
 */
export function useFollowEnd(
  ref: { current: HTMLElement | null },
  output: unknown,
  inSight: () => boolean,
): (e: { currentTarget: HTMLElement }) => void {
  const follow = useRef(true);
  const last = useRef<{ el: HTMLElement | null; output: unknown; shown: boolean }>(undefined);
  // After every render: a box that was replaced shows in its ref alone.
  useEffect(() => {
    const el = ref.current;
    const shown = inSight();
    const was = last.current;
    last.current = { el, output, shown };
    if (was?.el === el && was.output === output && was.shown === shown) return;
    // A box of its own starts at its top, whatever the one before it was scrolled to.
    if (was?.el !== el) follow.current = true;
    if (el && shown && follow.current) el.scrollTop = el.scrollHeight;
  });
  return useCallback((e) => {
    const el = e.currentTarget;
    // A box out of sight scrolls to 0: that is not the reader scrolling up.
    if (!el.clientHeight) return;
    follow.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 24;
  }, []);
}

/** Whether the panel's Terminal is what is in sight (a phone: its Console tab). */
export const terminalInSight = (wb: WorkbenchState, phone: boolean) =>
  wb.panel === 'terminal' && (phone ? wb.tab === 'panel' : wb.panelOpen);

/** A run's pause points as the canvas has them: the ids, with the settings of those that have some. */
export function pointsOf(
  step: Pick<ShownStep, 'points' | 'settings'> | undefined,
  run: Pick<Run, 'step'>,
): PointSpec[] {
  if (!step) return run.step?.points ?? [];
  const settings = new Map((step.settings ?? []).map((p: PausePoint) => [p.node, p]));
  return step.points.map((id) => settings.get(id) ?? id);
}

/** The window's title at a pause. */
export const pausedTitle = (run: Pick<Run, 'flow' | 'number'>) =>
  `⏸ Paused · ${run.flow.name} #${run.number}`;

export function DebugWorkbench({
  run,
  step,
  active = true,
  debug: debugRun,
  steps: stepRun,
  going,
  mayDrive,
  mayStop = false,
  launcher,
  hostProblems,
  state,
  canvas,
  frame,
  details,
  kept,
  terminal,
  problems,
  problemCount = 0,
  panelWanted = false,
  toolbar,
  statusText,
  titleBase,
  statusExtra,
  sizeKey,
  onRestart,
  onRun,
  onError,
  onClose,
  watched = false,
}: {
  run: Run;
  step: ShownStep | undefined;
  /**
   * The flow's page: false while no debug run is shown there; the canvas alone then, in the same
   * place (its frame is not loaded again when the views open around it).
   */
  active?: boolean;
  /** A debug run: the Run and Debug view, the Debug Console and the debug toolbar. */
  debug: boolean;
  /**
   * AFS-619: a step-by-step run that runs or waits at a pause, and is not a debug run: the same
   * toolbar and keys, its words in the status line, and no views that look into it.
   */
  steps?: Steps | undefined;
  going: boolean;
  mayDrive: boolean;
  mayStop?: boolean;
  launcher: string;
  /** AFS-297: the run's view of where hosts went wrong, per step and host. */
  hostProblems?: Readonly<Record<string, Readonly<Record<string, { status: string }>>>> | undefined;
  state: WorkbenchState;
  /** The canvas: its frame stays put whatever the workbench shows around it. */
  canvas: ReactNode;
  frame(): HTMLIFrameElement | null | undefined;
  /** A run's page: what ran, its hosts, outputs and approvals. */
  details?: ReactNode;
  /** A debug run that ended: what its pauses showed. */
  kept?: ReactNode;
  terminal: ReactNode;
  problems?: ReactNode;
  problemCount?: number;
  /** AFS-618: the panel holds something to read now (a debug run's output, why a run failed). */
  panelWanted?: boolean;
  /** Neither a debug run nor a step-by-step one: what the toolbar holds instead (Stop). */
  toolbar?: ReactNode;
  /** Not a debug run: the status line. */
  statusText?: ReactNode;
  /** The window's title when the run is not paused (a run's page names the run). */
  titleBase?: string;
  /** More in the status line (the flow's page: a link to the run's page). */
  statusExtra?: ReactNode;
  /** Where the side bar's and the panel's sizes are kept. */
  sizeKey: string;
  onRestart?: (() => void) | undefined;
  onRun(run: Run): void;
  onError(message: string | undefined): void;
  /** The flow's page: closes the debug views (the canvas stays). */
  onClose?: () => void;
  /**
   * AFS-314: the flow's page shows a debug run someone else drives, with no views around the
   * canvas: the page's line says where it waits, so the canvas leaves its run words out too.
   */
  watched?: boolean;
}) {
  const phone = useNarrow(PHONE);
  const wide = !useNarrow(NOT_WIDE);
  const debug = active && debugRun;
  const steps = active && !debugRun && going ? stepRun : undefined;
  const hasViews = debug || !!details;
  const s = useDebugSession({
    run,
    step,
    mayDrive: debug && mayDrive,
    mayStop: debug && mayStop,
    steps,
    launcher,
    problems: hostProblems,
    onRun,
    onError,
  });
  const drives = debug && mayDrive && going;
  const [sideSize, setSideSize] = useKeptSize(`afs.workbench.${sizeKey}.side`, 320);
  const [panelSize, setPanelSize] = useKeptSize(`afs.workbench.${sizeKey}.panel`, 220);
  const continueRef = useRef<HTMLButtonElement>(null);
  const [told, setTold] = useState<{ points: PointSpec[]; failures?: FailureFilters }>();
  const [selected, setSelected] = useState<string>();
  // AFS-286: a dialog open on the canvas: the floating toolbar steps aside until it closes.
  const [canvasDialog, setCanvasDialog] = useState(false);
  const points = told?.points ?? pointsOf(step, run);
  const failures = told ? told.failures : run.step?.failures;
  const names = useStepNames(run, debug && mayDrive && points.length > 0);

  // The canvas leaves its own step buttons to this toolbar (designer: config.hostToolbar).
  // AFS-310: and its run words to the status line, for everyone the workbench is around: a
  // watcher with no Stop got the canvas's failure bar again, and a run that ended its "Stopped"
  // pill beside Restart.
  // AFS-619: a step-by-step run's words and buttons are the page's too.
  const hostToolbar = debug || watched || !!steps;
  const tools =
    (debug || !!steps) && ((going && (s.drives || s.mayStop)) || (!going && !!onRestart));
  // AFS-369: the toolbar floats in the canvas's top bar row (not on a phone, where it sits above
  // the tabs): only then does the canvas keep its flow chip and scenario chip clear of the middle.
  const floats = !!tools && !phone;
  // AFS-619: the keys the page answers, which the canvas then hands over (F10 and F8 it sends to
  // the run itself). The others stay the browser's: F5 reloads the page for a reader, for a
  // step-by-step run and once the run has ended.
  const stopKey = drives || !!steps?.drives;
  const tellToolbar = useCallback(
    () =>
      tellFrame(frame(), {
        type: 'afs-host-toolbar',
        on: hostToolbar,
        floats,
        f5: drives,
        stop: stopKey,
      }),
    [frame, hostToolbar, floats, drives, stopKey],
  );
  useEffect(() => {
    tellToolbar();
  }, [tellToolbar]);
  // AFS-304: the canvas hands Ctrl+B, Ctrl+J and Ctrl+Shift+D to the page while the workbench is
  // there (and keeps them otherwise).
  const tellKeys = useCallback(
    () => tellFrame(frame(), { type: 'afs-workbench-keys', on: active && !phone }),
    [frame, active, phone],
  );
  useEffect(() => {
    tellKeys();
  }, [tellKeys]);

  // What the canvas says.
  const sRef = useRef<DebugSession>(s);
  sRef.current = s;
  useEffect(() => {
    const heard = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const from = frame()?.contentWindow;
      if (!from || event.source !== from) return;
      const data = event.data as {
        type?: string;
        node?: string | null;
        points?: PointSpec[];
        failures?: FailureFilters;
        key?: string;
        shift?: boolean;
        open?: boolean;
      } | null;
      if (data?.type === 'afs-canvas-ready') {
        tellToolbar();
        tellKeys();
        setCanvasDialog(false);
      } else if (data?.type === 'afs-canvas-dialog') setCanvasDialog(!!data.open);
      else if (data?.type === 'afs-node-selected') setSelected(data.node ?? undefined);
      else if (data?.type === 'afs-points' && Array.isArray(data.points))
        setTold({ points: data.points, ...(data.failures ? { failures: data.failures } : {}) });
      else if (data?.type === 'afs-debug-key' && stopKey) {
        const command = runKey(
          {
            key: String(data.key),
            shiftKey: !!data.shift,
            ctrlKey: false,
            metaKey: false,
            altKey: false,
          },
          sRef.current.paused,
          drives,
        );
        if (command) void sRef.current.send(command);
      }
    };
    window.addEventListener('message', heard);
    return () => window.removeEventListener('message', heard);
  }, [frame, tellToolbar, tellKeys, drives, stopKey]);

  const paused = !!s.pause;
  // F8 Continue or Pause, F10 Step, Shift+F5 Stop, and a debug run's F5.
  useRunKeys(s, stopKey);

  // Ctrl+Shift+D: the Run and Debug view, as in VS Code (again: the side bar closes). AFS-266:
  // Ctrl+B folds the side bar and unfolds it, Ctrl+J the panel; the person's choice is kept.
  const stateRef = useRef(state);
  stateRef.current = state;
  useEffect(() => {
    if (!active) return;
    type FoldKey = Pick<
      KeyboardEvent,
      'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'preventDefault'
    >;
    const onKey = (e: FoldKey) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const key = e.key.toLowerCase();
      const st = stateRef.current;
      const onPhone = !!window.matchMedia?.(PHONE).matches;
      if (key === 'd' && e.shiftKey && debug) {
        e.preventDefault();
        if (onPhone) return st.setTab('side');
        if (st.sideOpen && st.side === 'debug') st.setSideOpen(false, true);
        else {
          st.setSide('debug');
          st.setSideOpen(true, true);
        }
      } else if (key === 'b' && !e.shiftKey && hasViews && !onPhone) {
        e.preventDefault();
        st.setSideOpen(!st.sideOpen, true);
      } else if (key === 'j' && !e.shiftKey && !onPhone) {
        e.preventDefault();
        st.setPanelOpen(!st.panelOpen);
      }
    };
    // AFS-304: the same keys pressed while the canvas has the focus (its frame hands them over).
    const fromFrame = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const from = frame()?.contentWindow;
      if (!from || event.source !== from) return;
      const data = event.data as { type?: string; key?: string; shift?: boolean } | null;
      if (data?.type !== 'afs-workbench-key' || typeof data.key !== 'string') return;
      onKey({
        key: data.key,
        shiftKey: !!data.shift,
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        preventDefault: () => undefined,
      });
    };
    document.addEventListener('keydown', onKey);
    window.addEventListener('message', fromFrame);
    return () => {
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('message', fromFrame);
    };
  }, [active, debug, hasViews, frame]);

  // AFS-288: someone who may only watch another person's debug run has one sentence in Run and
  // Debug and nothing to evaluate: the side bar folds (not kept) and the panel shows the Terminal.
  const reader = debug && going && !mayDrive;
  const folded = useRef<string | undefined>(undefined);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per run watched
  useEffect(() => {
    if (!reader || folded.current === run.id) return;
    folded.current = run.id;
    state.setSideOpen(false);
    state.pickPanel('terminal');
    if (phone) state.setTab('panel');
  }, [reader, run.id]);

  // AFS-310: a debug run that ended in place with nothing kept from its pauses leaves the side bar
  // empty: it folds (not kept), and the status line says how the run ended.
  const wasGoing = useRef(going);
  // biome-ignore lint/correctness/useExhaustiveDependencies: when the run ends
  useEffect(() => {
    const ended = wasGoing.current && !going;
    wasGoing.current = going;
    if (ended && debug && !kept && !details) state.setSideOpen(false);
  }, [going]);

  // AFS-618: once per run, as the first of it comes; folded again by hand, it stays folded.
  // biome-ignore lint/correctness/useExhaustiveDependencies: another run is offered anew
  useEffect(() => {
    if (active && panelWanted) state.offerPanel();
  }, [active, panelWanted, run.id]);

  // At a new pause: the side bar on Variables, the host marked on the canvas, the focus on Continue.
  // AFS-310: from 861 to 1100 px it stays folded, as it started (the guide says so): the canvas
  // keeps its room, the status line says the pause, and Ctrl+B opens the side bar. AFS-618: so does
  // one the person keeps folded.
  const pauseId = s.pause?.id;
  const seen = useRef<string | undefined>(undefined);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per pause
  useEffect(() => {
    if (!pauseId || seen.current === pauseId || !drives) return;
    seen.current = pauseId;
    state.setSide('debug');
    if (phone || (wide && !keptFold(SIDE_FOLDED))) state.setSideOpen(true);
    if (phone) state.setTab('side');
    // Not revealed: that selects the step, and the canvas's own panel then takes half its room
    // (CI layout check). The canvas marks the paused step itself; Hosts and Pause points reveal.
    const typing = document.activeElement?.closest?.('textarea, input, select');
    if (!typing) continueRef.current?.focus({ preventScroll: true });
    notify(s);
  }, [pauseId, drives]);
  const host = s.host;
  // biome-ignore lint/correctness/useExhaustiveDependencies: when the host changes
  useEffect(() => {
    if (debug && mayDrive && pauseId) tellFrame(frame(), { type: 'afs-host', host: host ?? null });
  }, [host, pauseId]);

  // The window's title says the run is paused.
  const label = `${run.flow.name} #${run.number}`;
  useEffect(() => {
    if (!(debug && going && paused)) {
      if (titleBase) document.title = titleBase;
      return;
    }
    const before = document.title;
    document.title = `⏸ Paused · ${label}`;
    return () => {
      document.title = titleBase ?? before;
    };
  }, [debug, going, paused, titleBase, label]);

  const reveal = (node: string) => {
    tellFrame(frame(), { type: 'afs-reveal', node });
    if (phone) state.setTab('flow');
  };
  // AFS-288: the canvas opens its own Edit Pause Point… dialog and saves the point as its menu does.
  const editPoint = (node: string) => {
    tellFrame(frame(), { type: 'afs-edit-point', node });
    if (phone) state.setTab('flow');
  };
  const setPoints = (next: PointSpec[], nextFailures?: FailureFilters) => {
    setTold({ points: next, ...(nextFailures ? { failures: nextFailures } : {}) });
    tellFrame(frame(), {
      type: 'afs-set-points',
      points: next,
      ...(nextFailures ? { failures: nextFailures } : {}),
    });
  };

  const views: { id: SideView; label: string; icon: 'debug' | 'details' }[] = [
    ...(debug ? [{ id: 'debug' as const, label: 'Run and Debug', icon: 'debug' as const }] : []),
    ...(details ? [{ id: 'details' as const, label: 'Details', icon: 'details' as const }] : []),
  ];
  const view = views.some((v) => v.id === state.side) ? state.side : views[0]?.id;
  const sideShown = phone ? state.tab === 'side' && !!view : state.sideOpen && !!view;
  const panelTabs: { id: PanelTab; label: string }[] = [
    // AFS-288: only who drives the run evaluates in it.
    ...(debug && mayDrive ? [{ id: 'console' as const, label: 'Debug Console' }] : []),
    { id: 'terminal', label: 'Terminal' },
    ...(problems ? [{ id: 'problems' as const, label: 'Problems' }] : []),
  ];
  const panel = panelTabs.some((t) => t.id === state.panel) ? state.panel : 'terminal';
  const phoneTabs: { id: PhoneTab; label: string }[] = [
    { id: 'flow', label: 'Flow' },
    ...(view ? [{ id: 'side' as const, label: debug ? 'Debug' : 'Details' }] : []),
    { id: 'panel', label: debug ? 'Console' : 'Output' },
  ];
  // A step-by-step run on the flow's page has no side bar: the canvas then, not an empty tab.
  const phoneTab = phoneTabs.some((t) => t.id === state.tab) ? state.tab : 'flow';
  const shows = (t: PhoneTab) => !phone || phoneTab === t;
  // A phone shows one part at a time: the panel is never folded there.
  const panelOpen = phone || state.panelOpen;
  const debugBar = (
    <DebugToolbar s={s} going={going} onRestart={onRestart} continueRef={continueRef} />
  );

  const pauser = pausedByName(run, s.pause);
  // AFS-294: a debug run that ended says so as every run does ("went well · in 2 min · 4 hosts");
  // one stopped at a step keeps the debugger's line, which names the step.
  const status =
    debug && (going || !statusText || s.step?.stopped) ? (
      <>
        <strong title={s.pause?.kind === 'failure' ? s.pause.retryRefused : undefined}>
          {s.reason}
        </strong>
        {going && mayDrive && pauser && <span> · paused by {pauser}</span>}
        {going && !mayDrive && (
          <span className="muted">
            {' '}
            · {pauser ? `Paused by ${pauser}. ` : ''}Debugged by {launcher}: only {launcher} or an
            administrator drives it and sees its variables
            {!!details && run.state === 'waiting' && '; who may decide does it under Details'}
          </span>
        )}
      </>
    ) : steps ? (
      <StepWords run={run} step={step} now={s.now} launcher={launcher} mayDrive={steps.drives} />
    ) : (
      statusText
    );

  return (
    <div
      className={`workbench${!active ? ' wb-off' : phone ? ' wb-phone' : wide ? ' wb-wide' : ' wb-narrow'}${
        sideShown ? ' wb-side-open' : ''
      }${s.pause ? ' wb-paused' : ''}`}
      style={
        {
          '--wb-side': `${sideSize}px`,
          '--wb-panel': `${panelSize}px`,
        } as CSSProperties
      }
      data-workbench
    >
      {/* AFS-312: a phone shows the toolbar of a run that is not debugged too (its Stop). */}
      {active && (debug || steps ? phone && tools : toolbar) && (
        <div className="wb-bar">{debug || steps ? debugBar : toolbar}</div>
      )}
      {active && phone && (
        <WorkbenchTabs
          tabs={phoneTabs}
          tab={phoneTab}
          onTab={state.setTab}
          label="Parts of the debugger"
          idOf={(t) => `wb-tab-${t}`}
          controls={(t) => (t === 'flow' ? 'wb-canvas' : t === 'side' ? 'wb-side' : 'wb-panel')}
        />
      )}
      <div className="wb-body">
        {active && !phone && views.length > 0 && (
          <nav className="wb-activity" aria-label="Side bar views">
            {views.map((v) => (
              <button
                key={v.id}
                type="button"
                className="icon-button"
                aria-label={v.label}
                title={`${v.label} (${v.id === 'debug' ? 'Ctrl+Shift+D' : 'Ctrl+B'})`}
                aria-pressed={sideShown && view === v.id}
                aria-controls="wb-side"
                onClick={() => {
                  if (sideShown && view === v.id) state.setSideOpen(false, true);
                  else {
                    state.setSide(v.id);
                    state.setSideOpen(true, true);
                  }
                }}
              >
                <Icon name={v.icon} />
              </button>
            ))}
          </nav>
        )}
        {active && (
          <aside
            className="wb-side"
            id="wb-side"
            aria-label={view === 'debug' ? 'Run and Debug' : 'Details'}
            hidden={!sideShown}
            {...(phone ? { role: 'tabpanel', 'aria-labelledby': 'wb-tab-side' } : {})}
          >
            {phone && views.length > 1 && (
              <fieldset className="wb-side-switch">
                <legend className="sr-only">Side bar views</legend>
                {views.map((v) => (
                  <button
                    key={v.id}
                    type="button"
                    aria-pressed={view === v.id}
                    onClick={() => state.setSide(v.id)}
                  >
                    {v.label}
                  </button>
                ))}
              </fieldset>
            )}
            <div className="wb-side-body" hidden={view !== 'debug'} id="run-debugger">
              {debug && going && mayDrive && (
                <>
                  <Section title="Variables">
                    <VariablesView s={s} />
                  </Section>
                  <Section title="Watch">
                    <WatchView s={s} />
                  </Section>
                  <Section title="Hosts">
                    <HostsView s={s} />
                  </Section>
                  <Section title="Pause points">
                    <PointsView
                      points={points}
                      failures={failures}
                      names={names}
                      onChange={setPoints}
                      onReveal={reveal}
                      onEdit={editPoint}
                      selected={selected}
                    />
                  </Section>
                </>
              )}
              {debug && going && !mayDrive && (
                <p className="muted small wb-empty" data-debug-reader>
                  {pauser ? `Paused by ${pauser}. ` : ''}Debugged by {launcher}: only {launcher} or
                  an administrator drives it and sees its variables.
                </p>
              )}
              {debug && !going && kept}
              {/* AFS-369 R3E4-4: a reader of an ended debug run gets no pauses kept (they hold
                  values): one sentence says so, not an empty column. */}
              {debug && !going && !mayDrive && (
                <p className="muted small wb-empty" data-debug-reader>
                  Debugged by {launcher}: only {launcher} or an administrator sees what its pauses
                  showed.{' '}
                  {details
                    ? 'Details and the Terminal show the run.'
                    : 'The Terminal shows the run.'}
                </p>
              )}
            </div>
            {details && (
              <div className="wb-side-body" hidden={view !== 'details'} id="run-details">
                {details}
              </div>
            )}
          </aside>
        )}
        {active && !phone && sideShown && (
          <Splitter
            orientation="vertical"
            size={sideSize}
            min={220}
            max={640}
            label="Side bar width"
            controls="wb-side"
            onSize={setSideSize}
          />
        )}
        <div className="wb-main" hidden={active && phone && phoneTab === 'side'}>
          <section
            className="wb-canvas"
            id="wb-canvas"
            aria-label="The run on the flow's canvas"
            hidden={active && !shows('flow')}
            // The tabs are there only with a run on the page (active).
            {...(active && phone ? { role: 'tabpanel', 'aria-labelledby': 'wb-tab-flow' } : {})}
          >
            {canvas}
            {tools && !phone && <FloatingBar hidden={canvasDialog}>{debugBar}</FloatingBar>}
          </section>
          {active && !phone && panelOpen && (
            <Splitter
              orientation="horizontal"
              size={panelSize}
              min={96}
              max={720}
              label="Panel height"
              controls="wb-panel"
              onSize={setPanelSize}
            />
          )}
          {active && (
            <section
              className={panelOpen ? 'wb-panel' : 'wb-panel wb-panel-folded'}
              id="wb-panel"
              aria-label="Panel"
              hidden={!shows('panel')}
              {...(phone ? { role: 'tabpanel', 'aria-labelledby': 'wb-tab-panel' } : {})}
            >
              <WorkbenchTabs
                tabs={panelTabs.map((t) =>
                  t.id === 'problems' && problemCount
                    ? { ...t, label: `${t.label} ${problemCount}` }
                    : t,
                )}
                tab={panel}
                onTab={state.setPanel}
                label="Panel views"
                idOf={(t) => `wb-panel-tab-${t}`}
                controls={(t) => `wb-panel-${t}`}
                end={
                  !phone && (
                    <button
                      type="button"
                      className="icon-button wb-fold"
                      aria-label={panelOpen ? 'Fold the panel' : 'Unfold the panel'}
                      title={`${panelOpen ? 'Fold the panel' : 'Unfold the panel'} (Ctrl+J)`}
                      aria-expanded={panelOpen}
                      aria-keyshortcuts="Control+J"
                      onClick={() => state.setPanelOpen(!panelOpen)}
                    >
                      <Icon name={panelOpen ? 'chevron-down' : 'chevron-up'} />
                    </button>
                  )
                }
              />
              {debug && mayDrive && (
                <div
                  className="wb-panel-body"
                  id="wb-panel-console"
                  role="tabpanel"
                  aria-labelledby="wb-panel-tab-console"
                  hidden={!panelOpen || panel !== 'console'}
                >
                  <ConsoleView s={s} />
                </div>
              )}
              <div
                className="wb-panel-body wb-terminal"
                id="wb-panel-terminal"
                role="tabpanel"
                aria-labelledby="wb-panel-tab-terminal"
                hidden={!panelOpen || panel !== 'terminal'}
              >
                {terminal}
              </div>
              {problems && (
                <div
                  className="wb-panel-body"
                  id="wb-panel-problems"
                  role="tabpanel"
                  aria-labelledby="wb-panel-tab-problems"
                  hidden={!panelOpen || panel !== 'problems'}
                >
                  {problems}
                </div>
              )}
            </section>
          )}
        </div>
      </div>
      {active && (
        <div className="wb-status" data-debug-status>
          <div
            className="debug-reason"
            role="status"
            aria-live="polite"
            data-debug-reason
            // AFS-315: where the focus goes when a Stop ends the run and takes its button away.
            tabIndex={-1}
          >
            {status}
          </div>
          {statusExtra}
          {drives && <NotifyOffer />}
          {onClose && !going && (
            <button type="button" className="link small" onClick={onClose}>
              Close the debugger
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** A part of the Run and Debug view, folded by its title (all open at first). */
function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="wb-section" open>
      <summary>
        <h3>{title}</h3>
      </summary>
      <div className="wb-section-body">{children}</div>
    </details>
  );
}

/** Tabs that are not addresses (the panel's views, a phone's parts), with the arrow keys. */
function WorkbenchTabs<T extends string>({
  tabs,
  tab,
  onTab,
  label,
  idOf,
  controls,
  end,
}: {
  tabs: { id: T; label: string }[];
  tab: T;
  onTab(tab: T): void;
  label: string;
  idOf(tab: T): string;
  controls(tab: T): string;
  /** AFS-266: after the tabs, at the strip's end (the panel's fold). */
  end?: ReactNode;
}) {
  const strip = (
    <div className="wb-tabs" role="tablist" aria-label={label}>
      {tabs.map((t, i) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          id={idOf(t.id)}
          aria-selected={tab === t.id}
          aria-controls={controls(t.id)}
          tabIndex={tab === t.id ? 0 : -1}
          onClick={() => onTab(t.id)}
          onKeyDown={(e) => {
            const to =
              e.key === 'ArrowRight'
                ? (i + 1) % tabs.length
                : e.key === 'ArrowLeft'
                  ? (i - 1 + tabs.length) % tabs.length
                  : undefined;
            if (to === undefined) return;
            e.preventDefault();
            const next = tabs[to];
            if (!next) return;
            onTab(next.id);
            document.getElementById(idOf(next.id))?.focus();
          }}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
  if (!end) return strip;
  return (
    <div className="wb-strip">
      {strip}
      {end}
    </div>
  );
}

/** Where the floating toolbar was left, as px from the canvas's centre (0 there, or none kept). */
function keptOffset(): number {
  try {
    const at = Number(window.localStorage.getItem(TOOLBAR_AT));
    return Number.isFinite(at) ? at : 0;
  } catch {
    return 0;
  }
}

/**
 * AFS-266: the debug toolbar floats over the top centre of the canvas, as VS Code's does over the
 * editor. AFS-286: in the row of the canvas's own top bar, so it covers no step. Its grip drags it sideways (a step it covers comes out
 * from under it); where it was left is kept in this browser. A double click on the grip centres it.
 */
function FloatingBar({ children, hidden }: { children: ReactNode; hidden?: boolean }) {
  const [offset, setOffset] = useState(keptOffset);
  const box = useRef<HTMLDivElement>(null);
  const place = (next: number) => {
    setOffset(next);
    try {
      window.localStorage.setItem(TOOLBAR_AT, String(Math.round(next)));
    } catch {
      // Not kept: the next page has it in the centre.
    }
  };
  const onPointerDown = (e: ReactPointerEvent<HTMLSpanElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const grip = e.currentTarget;
    const from = e.clientX;
    const start = offset;
    const bar = box.current;
    const room = bar?.parentElement;
    // It stays inside the canvas: half the canvas's width less half its own each way.
    const most = room && bar ? Math.max(0, (room.clientWidth - bar.offsetWidth) / 2 - 8) : 0;
    grip.setPointerCapture?.(e.pointerId);
    const move = (m: PointerEvent) =>
      place(Math.min(most, Math.max(-most, start + m.clientX - from)));
    const up = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
  };
  return (
    <div
      className="wb-float"
      ref={box}
      style={{ '--wb-float-x': `${offset}px` } as CSSProperties}
      hidden={hidden}
      data-debug-float
    >
      <span
        className="wb-grip"
        aria-hidden="true"
        title="Drag to move the toolbar; double-click to centre it"
        onPointerDown={onPointerDown}
        onDoubleClick={() => place(0)}
      >
        <Icon name="grip" />
      </span>
      {children}
    </div>
  );
}

/** Notifications are allowed and the tab is hidden: the pause is said there too. */
function notify(s: DebugSession): void {
  try {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    if (!document.hidden) return;
    const note = new Notification(pausedTitle(s.run), { body: s.reason, tag: `afs-${s.run.id}` });
    note.onclick = () => {
      window.focus();
      note.close();
    };
  } catch {
    // A browser that has none: the title says it.
  }
}

/** Asks once whether pauses may be told by a notification while the tab is hidden. */
function NotifyOffer() {
  const [asked, setAsked] = useState(() =>
    typeof Notification === 'undefined' ? 'denied' : Notification.permission,
  );
  const offered = useMemo(() => asked === 'default', [asked]);
  if (!offered) return null;
  return (
    <button
      type="button"
      className="link small"
      title="A notification at each pause while this tab is hidden"
      onClick={() => {
        void Notification.requestPermission().then(setAsked, () => setAsked('denied'));
      }}
    >
      Notify me at pauses
    </button>
  );
}

/** The flow's page before a debug run is shown there: the workbench holds the canvas alone. */
export const NO_RUN = {
  id: '',
  number: 0,
  project: '',
  commit: '',
  flow: { file: '', key: '', name: '', version: 0 },
  mode: 'check',
  state: 'succeeded',
  inputs: {},
  targets: [],
  credentials: [],
  requestedBy: { id: '', login: '' },
  createdAt: '',
  attempts: 0,
  cancelRequested: false,
} as unknown as Run;
