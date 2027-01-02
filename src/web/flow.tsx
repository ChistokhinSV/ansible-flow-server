// One flow on the designer's canvas, and editing its draft together (AFS-76). AFS-85: a slim line
// over the canvas leads to the flow's operations and its latest runs. AFS-265: a debug
// run started from the canvas is debugged in place: the debug workbench opens around the canvas.

import { Fragment, type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { devicesOnly } from '../server/runs/controller';
import { atLeast, flowLevel, useProjectAccess } from './access';
import { listWords, stillOnWords, unusedWords } from './afterSave';
import { AnsiText } from './ansi';
import {
  ApiError,
  api,
  type Draft,
  type DraftSummary,
  type FlowAtCommit,
  type LaunchConfig,
  type Run,
} from './api';
import { behindSince } from './behind';
import { ask } from './confirm';
import { useNarrow } from './debugger';
import { AWAY_WORDS, allFit, changeWords, oldValueWords, subjectOf } from './draftWords';
import { CheckFlowButton, useFirstCheckOffer } from './firstCheck';
import { FlowFileActions, FlowFileMenu } from './flowFiles';
import { MissingProject } from './help';
import { FlowHistory, flowAt } from './history';
import { launchAddress } from './launch';
import { InsertFromLibrary, LibraryCopies } from './library';
import { LiveStream } from './liveStream';
import { OperationsButton } from './makeOperation';
import { decidedOutcomes, quietEndOrigins } from './outputText';
import { isRefusal, refusedNow } from './refused';
import { roleEditAddress } from './roleEdit';
import { Link, navigate, useSearch } from './router';
import { startAgain } from './runAgain';
import { tellFrame, useFrameAsked, useFrameForward, useRunFeed } from './runFeed';
import {
  ACTIVE,
  againQuestion,
  hostLines,
  personOf,
  RunStatusWords,
  RunWords,
  shownState,
  WhyList,
} from './runs';
import { useSaveKey } from './saveKey';
import { SaveToLibrary } from './saveToLibrary';
import {
  type CheckSaid,
  checking,
  checkWords,
  FlowScenariosPanel,
  freshCheckAwaited,
  runCheck,
  usePollWhile,
  VerdictTag,
  verdictMark,
} from './scenarios';
import { StartFrom, type StartWhat } from './startFrom';
import { useHere } from './startHold';
import { stopsIn } from './stepBar';
import type { ThemeChoice } from './theme';
import {
  Breadcrumb,
  HelpButton,
  Icon,
  Loading,
  messageOf,
  PageHead,
  ProjectName,
  Time,
  useFocusLanding,
  useLoad,
  WorkspaceName,
} from './ui';
import {
  forgetUnsavedTexts,
  heldBackWords,
  sendTyping,
  type UnsavedText,
  unsavedNames,
  useUnsavedTexts,
} from './unsavedTexts';
import { watchedLine } from './viewerRuns';
import {
  DebugWorkbench,
  NO_RUN,
  PHONE,
  terminalInSight,
  useFollowEnd,
  useWorkbenchState,
} from './workbench';

/**
 * One flow on the designer's canvas, read-only. The designer is a page of its own
 * (viewer.html), shown here in a frame under the application's bar.
 */
export function FlowPage({
  me,
  workspace,
  project: key,
  file,
  theme,
}: {
  me: { login: string; name?: string; admin?: boolean };
  workspace: string;
  project: string;
  file: string;
  theme: ThemeChoice;
}) {
  const found = useLoad(
    async () => (await api.projects(workspace)).find((p) => p.key === key),
    [workspace, key],
  );
  const project = found.data;
  const flows = useLoad(
    // Nothing before the project is known: an empty list would say the flow is not there.
    async () => (project ? api.flows(project.id) : undefined),
    [project?.id, project?.commit],
  );
  const flow = flows.data?.flows.find((f) => f.file === file);
  // AFS-123: `?commit=<hash>`: the flow as that commit left it, in the Changes lens.
  const search = useSearch();
  // AFS-190: any commit asked for is the flow at a commit, never the current one to edit: the
  // start of an id (as the pages show it) is looked up, and what names no commit is refused.
  const at = new URLSearchParams(search).get('commit')?.trim() || undefined;
  const wellFormed = !!at && /^[0-9a-f]{7,40}$/i.test(at);
  const past = useLoad(
    async () =>
      project && at && wellFormed
        ? api.flowAtCommit(project.id, file, at.toLowerCase())
        : undefined,
    [project?.id, file, at],
  );
  // The commit found, by its full id: what the frame shows and the address keeps.
  const full = past.data?.commit;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once the commit is found
  useEffect(() => {
    if (full && at !== full) navigate(flowAt(workspace, key, file, full), { replace: true });
  }, [full]);
  // AFS-123: the flow's history, opened from the More menu.
  const [historyOpen, setHistoryOpen] = useState(false);
  const title = flow?.name ?? file.split('/').at(-1) ?? file;
  // AFS-76: editing the flow's draft (rw on the flow), and the drafts there are.
  const access = useProjectAccess(project?.id).data;
  // AFS-135: only a flow that is there (not a missing one) offers editing and configurations.
  const exists = !!flow;
  // AFS-147: the project's flows are read, and this one is not among them (deleted, or moved).
  const gone = !!flows.data && !flow && !flows.data.more;
  const drafts = useLoad(
    async () => (project ? api.drafts(project.id) : ([] as Draft[])),
    [project?.id, project?.commit],
  );
  const waiting = drafts.data?.find((d) => d.file === file);
  // AFS-506: a flow gone from the branch still offers its unsaved draft: Save puts the flow back.
  const leftDraft = gone && !!waiting?.editors.length;
  const mayEdit =
    (exists || leftDraft) && !!access && (access.admin || access.flows?.[file] === 'rw');
  // AFS-85: from the flow to launching it: its operations and its newest runs.
  const configs = useLoad(
    async () =>
      project
        ? (await api.launchConfigs(project.id)).filter((c) => c.flowFile === file)
        : ([] as LaunchConfig[]),
    [project?.id, file],
  );
  const runs = useLoad(async () => {
    if (!project) return [] as Run[];
    const [newest, mine] = await Promise.all([
      api.runs({ project: project.id, flow: file, limit: 3 }),
      // AFS-205: your own run that still goes (paused step by step, say) stays in the list
      // after others launched newer ones.
      api
        .runs({ project: project.id, flow: file, by: me.login, state: 'running', limit: 1 })
        .catch(() => [] as Run[]),
    ]);
    return latestRuns(newest, mine);
  }, [project?.id, file, me.login]);
  // As on the project's page: rw on the flow adds a configuration for it.
  const mayAdd = exists && !!access && flowLevel(access, file) === 'rw';
  // AFS-383: what Check it offers (inventories, credentials, the image); AFS-413: and what a new
  // operation's sheet does. The server gives it to rw on the workspace.
  const checkOffer = useFirstCheckOffer(project?.id, undefined, mayAdd, project?.commit);
  // AFS-109: copying and deleting the file is a change of the project's files (rw on the workspace).
  const mayChangeFiles = !!access && (access.admin || access.workspace === 'rw');
  const here = `/w/${encodeURIComponent(workspace)}/${encodeURIComponent(key)}`;
  const [editing, setEditing] = useState<Draft>();
  // AFS-107: the canvas, for Full screen; AFS-114: with what opens over it (the library picker).
  const stage = useRef<HTMLDivElement>(null);
  // AFS-265: the run the canvas shows comes from this page's one stream; a debug run started from
  // the canvas (or one of yours that goes) is debugged here, in the workbench around the canvas.
  const frame = useCallback(() => stage.current?.querySelector('iframe') ?? null, []);
  const watched = useFrameAsked(frame);
  const fed = useRunFeed(watched);
  useFrameForward(frame, watched, fed.feed, true);
  const [startedHere, setStartedHere] = useState<ReadonlySet<string>>(new Set());
  const [closed, setClosed] = useState<string>();
  const wb = useWorkbenchState(true);
  // AFS-149: this page, as the draft's frame and Save name it (the same person's other tabs are
  // other pages, asked for their typing before a save).
  const tab = useRef(
    globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random()}`,
  ).current;
  // AFS-149: Save in the full screen bar does what the draft bar's Save does. AFS-165: it asks for
  // the commit's message first (a second Save, or Ctrl+S, while it asks saves).
  const saveNow = useRef<() => void>(() => undefined);
  // AFS-166: Ctrl+S while editing (on the page or in the canvas) is Save.
  useSaveKey(editing ? () => saveNow.current() : undefined);
  // AFS-165: where the draft's Save, Stop editing and Discard go: the head, beside Full screen.
  const [tools, setTools] = useState<HTMLElement | null>(null);
  // AFS-164: `?step=<id>` (a link to an error on it) selects that step on the canvas.
  const [step, setStep] = useState(
    () => new URLSearchParams(window.location.search).get('step') ?? '',
  );
  // AFS-110: Copy or Delete, picked in the head's More menu.
  const [fileAction, setFileAction] = useState<'copy' | 'delete'>();
  const [people, setPeople] = useState<
    { login: string; name: string; tabs?: number; saving?: boolean; discarding?: boolean }[]
  >([]);
  // AFS-186: the draft changes something against its commit (the frame says; unknown at first).
  const [draftChanged, setDraftChanged] = useState<boolean>();
  // AFS-186: the draft ended (saved or discarded anywhere): nothing more is said to the server.
  const draftOver = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: per draft
  useEffect(() => {
    draftOver.current = false;
  }, [editing?.id]);
  const [edits, setEdits] = useState<Activity[]>([]);
  const [said, setSaid] = useState<ReactNode>();
  // AFS-190: what was said ("Saved as …", "The draft is discarded.") is about the flow shown
  // then: another commit, or the current flow again, starts without it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: on another commit only
  useEffect(() => setSaid(undefined), [at]);
  const [inserting, setInserting] = useState<{ level?: string; at?: { x: number; y: number } }>();
  // AFS-202: the subflow Save to Library… was asked for (its id).
  const [savingToLibrary, setSavingToLibrary] = useState<string>();
  const [starting, setStarting] = useState<StartWhat>();
  // AFS-79: the draft changed (an insert here, an edit by anyone): the library copies are read again.
  const [changed, setChanged] = useState(0);
  const reloadAll = useRef<() => void>(() => undefined);
  reloadAll.current = () => {
    found.reload();
    drafts.reload();
  };
  // AFS-139: the canvas launched a run or one it shows ended: Latest runs is read again.
  const reloadRuns = useRef<() => void>(() => undefined);
  reloadRuns.current = runs.poll;
  // A run listed there that has not ended (launched anywhere) is looked at until it ends.
  const runsGoing = !!runs.data?.some((r) => ACTIVE.includes(r.state));
  // AFS-147: a queued run is taken in a moment: looked at sooner, so the list does not say
  // "queued" while the canvas already shows it running.
  const runsQueued = !!runs.data?.some((r) => r.state === 'queued');
  useEffect(() => {
    if (!runsGoing) return;
    const timer = setInterval(() => reloadRuns.current(), runsQueued ? 1500 : 5000);
    return () => clearInterval(timer);
  }, [runsGoing, runsQueued]);
  // AFS-365 R2E4-4: Bring back and the Scenarios panel's Close take their own button away: the
  // focus goes on to the editor (the draft's canvas) and to the Scenarios button, not the body.
  const landFocus = useFocusLanding();
  /**
   * AFS-186: a draft discarded a moment ago, back as the flow's draft (anyone who was in it, for
   * the server's few minutes).
   */
  const bringBack = async (id: string) => {
    if (!project) return;
    try {
      const back = await api.restoreDraft(project.id, file, id);
      // AFS-209: someone began a new draft meanwhile: the edits went into it, not lost.
      setSaid(
        back.merged
          ? `The discarded edits are in the flow's new draft${back.kept?.length ? `, except where it changed the same places (its values stay): ${back.kept.join('; ')}` : ''}.`
          : undefined,
      );
      setEditing(back);
      landFocus(frame);
    } catch (e) {
      setSaid(messageOf(e));
    }
    drafts.reload();
  };
  const backButton = (id: string) => (
    <button type="button" className="link" data-bring-back onClick={() => void bringBack(id)}>
      Bring back
    </button>
  );
  const stopEditing = (words?: ReactNode, discarded?: boolean) => {
    const was = editing?.id;
    setEditing(undefined);
    setStep('');
    setPeople([]);
    setEdits([]);
    setDraftChanged(undefined);
    setSaid(
      discarded && was && words ? (
        <>
          {words} {backButton(was)}
        </>
      ) : (
        words
      ),
    );
    // AFS-149: the canvas shows the project's commit again (the one the save made), not the one an
    // Update showed before editing.
    setShown(undefined);
    reloadAll.current();
    // AFS-369 R3E4-1: Stop editing, Save and Discard take their buttons away with the draft: the
    // focus goes to Bring back (a discard said so), else to Edit, not to the page's body.
    landFocus(() =>
      document.querySelector<HTMLElement>(
        discarded && was && words ? '[data-bring-back]' : '[data-edit-flow]',
      ),
    );
  };
  const stop = useRef(stopEditing);
  stop.current = stopEditing;
  // AFS-75: the designer's frame says which commit it shows after an Update.
  const [shown, setShown] = useState<string>();
  // AFS-149: a new commit of the project is a new frame, at that commit.
  // biome-ignore lint/correctness/useExhaustiveDependencies: on a new commit only
  useEffect(() => setShown(undefined), [project?.commit]);
  // AFS-149: this page sent its typing for a save someone is making: the saved note says so too.
  const typingSent = useRef(false);
  // AFS-149: a saved draft's commit, as a link to the flow at that commit.
  const commitLink = useRef<(commit: string) => ReactNode>((c) => <code>{c.slice(0, 12)}</code>);
  // AFS-404: where a role opened from the canvas goes (the listener below is made once).
  const place = useRef({ workspace, key });
  place.current = { workspace, key };
  commitLink.current = (c) =>
    project ? (
      <a
        href={`/viewer.html?project=${encodeURIComponent(project.id)}&path=${encodeURIComponent(file)}&commit=${c}&theme=${theme === 'system' ? 'auto' : theme}`}
        target="_blank"
        rel="noreferrer"
        title="The flow at this commit, on a page of its own"
      >
        <code>{c.slice(0, 12)}</code>
      </a>
    ) : (
      <code>{c.slice(0, 12)}</code>
    );
  useEffect(() => {
    const heard = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as {
        type?: string;
        commit?: string;
        by?: string;
        people?: {
          login: string;
          name: string;
          tabs?: number;
          saving?: boolean;
          discarding?: boolean;
        }[];
        steps?: string[];
        changed?: boolean;
        level?: string;
        at?: { x: number; y: number };
        what?: string;
        sent?: boolean;
        mine?: boolean;
        here?: boolean;
        away?: boolean;
        coAuthors?: string[];
        unsent?: boolean;
        fields?: string[];
        id?: string;
        node?: string;
        path?: string;
        notes?: string[];
      } | null;
      if (data?.type === 'afs-flow-shown' && data.commit) setShown(data.commit);
      if (data?.type === 'afs-flow-runs') reloadRuns.current();
      // AFS-265: a debug run launched from the canvas: its workbench opens here.
      if (data?.type === 'afs-run-started' && data.id) {
        const id = data.id;
        setStartedHere((had) => new Set([...had, id]));
      }
      if (data?.type === 'afs-draft-people') setPeople(data.people ?? []);
      if (data?.type === 'afs-draft-edit' && data.by) {
        const by = data.by;
        const what = data.what ?? `changed ${data.steps?.join(', ') || 'the flow'}`;
        // AFS-186: the same change again (a burst of typing) is one entry, counted.
        setEdits((e) => addActivity(e, { by, what, at: new Date().toISOString() }));
        setChanged((n) => n + 1);
      }
      if (data?.type === 'afs-draft-changed') setDraftChanged(!!data.changed);
      // AFS-136: a notice about the last thing done (an import) goes once it is taken back.
      if (data?.type === 'afs-draft-undone') setSaid(undefined);
      // AFS-525: what to look at after a paste, until dismissed, undone or the next paste.
      if (data?.type === 'afs-draft-pasted')
        setSaid(
          data.notes?.length ? (
            <PasteNotes notes={data.notes} onDismiss={() => setSaid(undefined)} />
          ) : undefined,
        );
      // AFS-149: the same person saving in another tab is "you", not their name.
      // AFS-186: or discarding it (Bring back has what was being typed).
      if (data?.type === 'afs-draft-saving') {
        typingSent.current = !!data.sent;
        const doing = data.what === 'discard' ? 'discarding' : 'saving';
        setSaid(
          `${data.mine ? `You are ${doing} the draft in another tab` : `${data.by ?? 'Someone'} is ${doing} the draft`}${data.sent ? `: what you were typing here is in it` : ''}.${unsentWords(data)}`,
        );
      }
      if (data?.type === 'afs-draft-saved') {
        draftOver.current = true;
        const sent = typingSent.current;
        typingSent.current = false;
        stop.current(
          <>
            {data.mine
              ? 'You saved the draft in another tab'
              : `${data.by ?? 'Someone'} saved the draft`}
            {data.commit ? <> as {commitLink.current(data.commit)}</> : null}
            {coAuthorWords(data.coAuthors)}.{sent ? ' What you were typing here is in it.' : ''}
            {unsentWords(data)}
          </>,
        );
      }
      // AFS-186: this page's own Discard or Stop editing then says its own words.
      if (data?.type === 'afs-draft-gone') {
        draftOver.current = true;
        // AFS-232: this page discarded it: its own Discard said so already.
        if (data.here) return;
        stop.current(
          data.away
            ? `${AWAY_WORDS} If it was discarded:`
            : data.mine
              ? 'You discarded the draft in another tab.'
              : `${data.by ?? 'Someone'} discarded the draft.${unsentWords(data)}`,
          true,
        );
      }
      // AFS-79: Insert Shared Subflow… on the canvas picks from the library here.
      // AFS-126: the empty canvas's Import / Open Sample pick what to start from here.
      if (data?.type === 'afs-draft-start-from' && data.what) setStarting(data.what as StartWhat);
      if (data?.type === 'afs-draft-insert-shared')
        setInserting({ level: data.level ?? 'root', ...(data.at ? { at: data.at } : {}) });
      // AFS-202: Save to Library… on a subflow opens the page's dialog.
      if (data?.type === 'afs-draft-save-to-library' && data.node) setSavingToLibrary(data.node);
      // AFS-404: Edit Role as Flow on a role step: the role's own page (this draft stays).
      if (data?.type === 'afs-draft-open-role' && data.path)
        navigate(roleEditAddress(place.current.workspace, place.current.key, data.path));
    };
    window.addEventListener('message', heard);
    return () => window.removeEventListener('message', heard);
  }, []);
  const commit = shown ?? project?.commit;
  // AFS-45 (ADR-0041 section 5): the flow's scenarios at the commit the canvas shows: their
  // verdict on the flow's line, the Scenarios panel over the canvas (`?scenarios=1` opens it),
  // and the canvas's own read-only Scenarios panel fed with the same verdicts.
  const [scenariosOpen, setScenariosOpen] = useState(
    () => new URLSearchParams(window.location.search).get('scenarios') === '1',
  );
  /** Bumped when the canvas asked for a check: the panel reads its list again. */
  const [scenarioTurn, setScenarioTurn] = useState(0);
  const scenarios = useLoad(
    async () =>
      project && commit && !at && exists ? api.scenarios(project.id, file, { commit }) : undefined,
    [project?.id, file, commit, !!at, exists],
  );
  // AFS-359 R1E4-3: a new commit (a save here, a push seen) is checked by the server a moment
  // later: its "not checked" is read again until the check shows, as while a check goes; the
  // line, the panel and the canvas all follow this one reading.
  const movedAt = useRef<{ commit?: string; at: number }>({ at: 0 });
  if (commit !== movedAt.current.commit) {
    movedAt.current = {
      ...(commit ? { commit } : {}),
      at: movedAt.current.commit ? Date.now() : 0,
    };
  }
  usePollWhile(
    checking(scenarios.data?.check?.state) ||
      freshCheckAwaited(scenarios.data, movedAt.current.at, Date.now()),
    scenarios.poll,
  );
  const mayRunScenarios = exists && atLeast(flowLevel(access, file), 'operator');
  // AFS-358 R1E3-5 (here too): "being checked in Ansible now" gives way to the verdict.
  const [checkSaid, setCheckSaid] = useState<CheckSaid>();
  useEffect(() => {
    if (!checkSaid) return;
    const now = checkWords(checkSaid, scenarios.data);
    if (now === checkSaid.words) return;
    setSaid(now);
    setCheckSaid(undefined);
  }, [checkSaid, scenarios.data]);
  const saidCheck = (done: CheckSaid) => {
    setSaid(done.words);
    setCheckSaid(done.ok && done.job ? done : undefined);
  };
  // The canvas gets each new reading (an older designer ignores it). AFS-365 R2E4-2: with whether
  // the check of a commit just made is awaited, which the canvas then counts as being checked.
  useEffect(() => {
    if (scenarios.data?.hasScenarios && !editing)
      tellFrame(frame(), {
        type: 'afs-scenario-results',
        scenarios: scenarios.data,
        ...(freshCheckAwaited(scenarios.data, movedAt.current.at, Date.now())
          ? { awaited: true }
          : {}),
      });
  }, [scenarios.data, editing, frame]);
  /** The canvas's Run (Verify All in Ansible): a check of the commit it shows. */
  const runFromCanvas = useRef<() => Promise<void>>(async () => undefined);
  runFromCanvas.current = async () => {
    if (!project || !commit) return;
    if (!mayRunScenarios) {
      setSaid('Checking scenarios needs operator on this flow.');
      if (scenarios.data)
        tellFrame(frame(), { type: 'afs-scenario-results', scenarios: scenarios.data });
      return;
    }
    const done = await runCheck(project.id, file, commit);
    saidCheck(done);
    scenarios.reload();
    setScenarioTurn((n) => n + 1);
  };
  useEffect(() => {
    const heard = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const from = frame()?.contentWindow;
      if (!from || event.source !== from) return;
      if ((event.data as { type?: string } | null)?.type === 'afs-run-scenarios')
        void runFromCanvas.current();
    };
    window.addEventListener('message', heard);
    return () => window.removeEventListener('message', heard);
  }, [frame]);
  /**
   * AFS-364 R2E2-1: Show on the canvas on a phone, where the panel is above the canvas: the canvas
   * was loaded with the scenario below the window's edge. It is brought into sight when less than
   * half the window shows it.
   */
  const showCanvas = () => {
    const box = stage.current;
    if (!box) return;
    const at = box.getBoundingClientRect();
    const seen = Math.min(at.bottom, window.innerHeight) - Math.max(at.top, 0);
    if (seen < Math.min(at.height, window.innerHeight) / 2) box.scrollIntoView({ block: 'start' });
  };
  const closeScenarios = () => {
    setScenariosOpen(false);
    landFocus(() => document.querySelector<HTMLElement>('[data-scenarios-toggle]'));
    const q = new URLSearchParams(window.location.search);
    if (!q.has('scenarios')) return;
    q.delete('scenarios');
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${q.size ? `?${q}` : ''}`,
    );
  };
  const viewer =
    project &&
    `/viewer.html?project=${encodeURIComponent(project.id)}&path=${encodeURIComponent(file)}${
      editing && !at ? `&draft=${encodeURIComponent(editing.id)}` : ''
    }${at && full ? `&commit=${full}&history=1` : ''}${!editing && !at ? '&feed=1' : ''}${step ? `&node=${encodeURIComponent(step)}` : ''}&theme=${theme === 'system' ? 'auto' : theme}`;
  // AFS-123: at a commit, the canvas shows unless the commit removed the flow; else unless the
  // flow is gone from the branch.
  // AFS-152: gone, and nothing of it left (no run, no configuration): it may never have been here.
  const missing = gone && !at && !configs.data?.length && !runs.data?.length;
  const noCanvas = at ? !full || past.data?.change === 'removed' : gone && !editing;
  const frameKey = `${project?.commit}:${theme}:${editing?.id ?? ''}:${full ?? ''}`;
  const [loadedFrame, setLoadedFrame] = useState<string>();
  const viewerOf = editing && !at ? `${viewer}&tab=${encodeURIComponent(tab)}` : viewer || '';
  const canvas = useHeldCanvas({ key: frameKey, src: viewerOf }, !!editing && !at);
  // AFS-314: a slow server took seconds to open the draft with nothing said: Edit says it opens.
  const onPage = useHere();
  const [opening, setOpening] = useState(false);
  const edit = async () => {
    if (!project || opening) return;
    setSaid(undefined);
    setOpening(true);
    try {
      setEditing(await api.openDraft(project.id, file));
      // AFS-369 R3E4-1: Edit is gone with the draft open: the focus goes on to the editor.
      landFocus(frame);
    } catch (e) {
      setSaid(messageOf(e));
    } finally {
      setOpening(false);
    }
  };
  // AFS-115: while editing, the branch moves (a push from VS Code, another save): who changed this
  // flow since the draft began, so nobody's work is saved over unknowingly.
  const [outside, setOutside] = useState<{
    who: string;
    to: string;
    removed: boolean;
    movedTo?: string;
    mine: boolean;
  }>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: per draft
  useEffect(() => {
    setOutside(undefined);
    if (!editing || !project || typeof EventSource === 'undefined') return;
    const base = editing.baseCommit;
    let last: string | undefined;
    const moved = (to?: string) => {
      if (!to || to === base || to === last) return;
      last = to;
      void api
        .changes(project.id, base, to)
        .then((c) => {
          const found = c.flows.find((f) => f.file === file);
          // AFS-149: the commits name their author; this person is "you", the others by name.
          const others = found?.authors.filter((a) => a !== me.name) ?? [];
          const byMe = !!found && !!me.name && found.authors.includes(me.name);
          if (found)
            setOutside({
              who: byMe
                ? `You${others.length ? ` and ${others.join(', ')}` : ''}`
                : others.join(', ') || 'Someone',
              to,
              removed: found.change === 'removed',
              ...(found.movedTo ? { movedTo: found.movedTo } : {}),
              mine: byMe && !others.length,
            });
        })
        .catch(() => {
          // Asked again when the stream says it next.
          last = undefined;
        });
    };
    // `commit` comes at once and after each reconnect: the branch may have moved meanwhile.
    const heard = (data: unknown) => {
      const news = data as { commit?: string; to?: string };
      moved(news.to ?? news.commit);
    };
    const events = new LiveStream({
      url: () => `/api/v2/projects/${encodeURIComponent(project.id)}/events`,
      on: { commit: heard, moved: heard },
    });
    return () => events.close();
  }, [editing?.id, project?.id, file]);
  // AFS-113: `?edit=1` (a flow just made) opens it for editing once, then leaves the address.
  const asked = useRef(new URLSearchParams(window.location.search).get('edit') === '1');
  // AFS-160: once the project, the access and the project's flow list are all read. The list can
  // answer after the access; until it has, the flow is not known to be there and Edit was dropped.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when all three are read
  useEffect(() => {
    // AFS-160, AFS-164: and the project's flows read, this project's (whether this one is there
    // decides who may edit it): read after the access, the address was dropped without the draft.
    if (!asked.current || !project?.commit || access === undefined) return;
    if (flows.loading || !flows.data) return;
    asked.current = false;
    window.history.replaceState(null, '', window.location.pathname);
    if (mayEdit && !editing) void edit();
  }, [project?.commit, access, flows.loading, flows.data]);
  // AFS-265: the run shown on the canvas, and whether it is debugged here.
  const shownRun = fed.run && fed.run.id === watched ? fed.run : undefined;
  const runGoing = !!shownRun && ACTIVE.includes(shownRun.state);
  const drivesShown =
    !!shownRun && (!!me.admin || !!access?.admin || shownRun.requestedBy.login === me.login);
  const mayStopShown =
    !!shownRun && (!!access?.admin || atLeast(flowLevel(access, shownRun.flow.file), 'operator'));
  const debugHere =
    !!shownRun?.step?.debug &&
    !at &&
    closed !== shownRun.id &&
    (startedHere.has(shownRun.id) || (runGoing && drivesShown));
  // AFS-619: a step-by-step run going, for who may drive it (operators of the flow): the same
  // toolbar and status line around the canvas, for as long as it goes.
  const stepsHere =
    !!shownRun?.step &&
    !shownRun.step.debug &&
    runGoing &&
    !!shownRun.startedAt &&
    !at &&
    mayStopShown;
  const inPlace = (debugHere || stepsHere) && !editing;
  /** AFS-310: a debug run going that someone else drives, shown on the canvas but not debugged here. */
  const watchedDebug =
    !!shownRun?.step?.debug && runGoing && !debugHere && !drivesShown && !editing && !at;
  // AFS-320: as on the run's page (AFS-315), a Stop that ends the run here at once takes its
  // button away with the focus on it: the focus goes to the status line that says how it ended.
  const land = useFocusLanding();
  const goingHere = useRef<string | undefined>(undefined);
  useEffect(() => {
    const id = shownRun?.id;
    if (id && goingHere.current === id && !runGoing && shownRun?.state === 'cancelled')
      land(
        () =>
          stage.current?.querySelector<HTMLElement>('[data-debug-reason]') ??
          document.querySelector<HTMLElement>('.flow-head h1'),
      );
    goingHere.current = runGoing ? id : undefined;
  }, [shownRun?.id, shownRun?.state, runGoing, land]);
  // AFS-304: a run debugged here stays in place once it ends (its outcome, Restart, Ctrl+B), as one
  // launched here does: who drives it no longer counts then.
  const placedId = inPlace ? shownRun?.id : undefined;
  useEffect(() => {
    if (placedId) setStartedHere((had) => (had.has(placedId) ? had : new Set([...had, placedId])));
  }, [placedId]);
  /**
   * AFS-304: Edit while the debug run here is paused hides its workbench: the page says the run
   * still waits, and when it stops by itself.
   */
  const waitsWhileEditing =
    editing && debugHere && runGoing ? (fed.step ?? fed.view?.step)?.paused : undefined;
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    if (!waitsWhileEditing) return;
    setClock(Date.now());
    const timer = setInterval(() => refusedNow() ?? behindSince() ?? setClock(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [waitsWhileEditing]);
  // AFS-287: a canvas loaded again while a debug run is in place here (after Stop editing, in
  // another theme) starts with no run: it is shown the run again, which it then asks the page for.
  const showAgain = useRef<string | undefined>(undefined);
  showAgain.current = inPlace ? shownRun?.id : undefined;
  useEffect(() => {
    const heard = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const from = frame()?.contentWindow;
      if (!from || event.source !== from) return;
      const data = event.data as { type?: string } | null;
      const id = showAgain.current;
      if (data?.type === 'afs-canvas-ready' && id) tellFrame(frame(), { type: 'afs-show-run', id });
    };
    window.addEventListener('message', heard);
    return () => window.removeEventListener('message', heard);
  }, [frame]);
  /**
   * AFS-287: Edit while the debug run here is paused asks first: the canvas shows the draft, and
   * the run waits until it is driven again.
   */
  const pausedHere = inPlace && debugHere && runGoing && !!(fed.step ?? fed.view?.step)?.paused;
  const editAsked = async () => {
    if (
      pausedHere &&
      !(await ask(
        'Edit the flow while the debug run is paused? The run keeps waiting at its pause; the canvas shows the draft until you stop editing, then the run again.',
        { yes: 'Edit' },
      ))
    )
      return;
    void edit();
  };
  // AFS-304: the Problems tab, as on the run's page: why hosts failed, at a failure pause too.
  const shownLines =
    shownRun && fed.view
      ? hostLines(
          devicesOnly(fed.view, shownRun.controllerSteps),
          shownRun.state,
          shownRun.decidedAgainst,
        )
      : [];
  const whys = shownLines.filter((l) => l.why);
  // AFS-284: the debug run's output follows its end, as on the run's page.
  const outputBox = useRef<HTMLPreElement>(null);
  const phone = useNarrow(PHONE);
  const onOutputScroll = useFollowEnd(
    outputBox,
    fed.output,
    () => inPlace && terminalInSight(wb, phone),
  );
  /** Restart: the debug run again (its commit, inputs and pause points), followed here. */
  const restarting = useRef(false);
  const restart =
    shownRun && !runGoing && mayStopShown
      ? () => {
          if (restarting.current) return;
          restarting.current = true;
          // AFS-595: for real only after a question that names the devices of now.
          void startAgain(shownRun, undefined, onPage, againQuestion(shownRun))
            .then(
              (next) => {
                if (!next) return;
                setStartedHere((had) => new Set([...had, next.id]));
                tellFrame(frame(), { type: 'afs-show-run', id: next.id });
                reloadRuns.current();
              },
              (e: unknown) => fed.setError(messageOf(e)),
            )
            .finally(() => {
              restarting.current = false;
            });
        }
      : undefined;
  // AFS-152: a project not there (or not shared) is the same page as on the project's address.
  if (!found.loading && !project)
    return <MissingProject workspace={workspace} project={key} state={found} />;
  return (
    <div className="flow-page">
      <div className="flow-head">
        <Breadcrumb>
          <Link to="/workspaces">Workspaces</Link> /{' '}
          <Link to={`/w/${workspace}`}>
            <WorkspaceName workspace={workspace} />
          </Link>{' '}
          /{' '}
          <Link to={`/w/${workspace}/${key}`}>
            <ProjectName workspace={workspace} project={key} />
          </Link>
          {/* AFS-277: the flow's own name is the title right under the crumbs, said once. */}
        </Breadcrumb>
        <PageHead
          title={!found.loading && !project ? 'Not found' : title}
          // Shown, the flow's facts are in the line under the title; editing, they are behind the
          // "i" (AFS-165): the canvas gets the room.
        >
          {editing ? <span className="draft-tools" ref={setTools} /> : null}
          {editing && project ? (
            <DraftInfo
              draft={editing}
              branch={project.gitRef}
              link={(c) => commitLink.current(c)}
            />
          ) : null}
          {mayEdit && !editing && !at && project?.commit ? (
            <button
              type="button"
              // AFS-160: a flow with no step yet is there to be edited: Edit comes first.
              className={flow?.ok && flow.steps === 0 ? 'primary' : undefined}
              data-edit-flow
              disabled={opening}
              aria-busy={opening || undefined}
              onClick={() => void editAsked()}
            >
              {opening ? 'Opening…' : waiting?.editors.length ? 'Open the draft' : 'Edit'}
            </button>
          ) : null}
          {/* AFS-136: a draft can be dropped from here too, without opening it. */}
          {mayEdit && !editing && !at && waiting?.editors.length ? (
            <button
              type="button"
              className="danger"
              onClick={async () => {
                const question = discardQuestion(waiting.editors, me.login);
                if (question && !(await ask(question, { yes: 'Discard', danger: true }))) return;
                try {
                  await api.discardDraft(waiting.id);
                  setSaid(<>The draft is discarded. {backButton(waiting.id)}</>);
                  landFocus(() => document.querySelector<HTMLElement>('[data-bring-back]'));
                } catch (e) {
                  setSaid(messageOf(e));
                }
                reloadAll.current();
              }}
            >
              Discard the draft
            </button>
          ) : null}
          {/* AFS-107: the canvas the whole screen (viewing or editing), or on a page of its own
              (with the draft while editing); icons, so the head takes little room. */}
          {viewer && !noCanvas && (
            <button
              type="button"
              className="icon-button"
              aria-label="Full screen"
              title="Full screen (Esc to come back)"
              onClick={() => void stage.current?.requestFullscreen?.()}
            >
              <Icon name="fullscreen" />
            </button>
          )}
          {viewer && !noCanvas && (
            <a
              href={viewer}
              target="_blank"
              rel="noreferrer"
              className="button icon-button"
              aria-label="Open on its own page"
              title={editing ? 'Open the draft on its own page' : 'Open on its own page'}
            >
              <Icon name="external" />
            </a>
          )}
          {/* AFS-277: Help among the buttons, about this page: viewing and editing a flow. */}
          <HelpButton page="edit-flows.md" about="viewing and editing a flow" />
          {/* AFS-152: a flow that is not there has no file to copy or delete. */}
          {/* AFS-123: and the flow's History, for anyone who sees the flow (a deleted one too, to
              find its last version; not one that may never have been there). */}
          {project && !editing && project.commit && !missing && (
            <FlowFileMenu
              mayChange={mayChangeFiles && !gone && !at}
              onPick={(what) => {
                if (what !== 'history') return setFileAction(what);
                setHistoryOpen(true);
                setSaid(undefined);
              }}
            />
          )}
        </PageHead>
        {project && !editing && !at && mayChangeFiles && commit && fileAction && (
          <FlowFileActions
            workspace={workspace}
            project={project}
            file={file}
            name={title}
            commit={commit}
            usedBy={(configs.data ?? []).map((c) => c.name)}
            configIds={(configs.data ?? []).map((c) => c.id)}
            doing={fileAction}
            onDone={() => setFileAction(undefined)}
          />
        )}
        {/* AFS-152: a flow not there, with nothing of it left, has no facts to show. */}
        {at && project ? (
          <PastNote
            at={at}
            wellFormed={wellFormed}
            past={past}
            branch={project.gitRef}
            // AFS-190: back to the flow as it is now, or to the project when it is gone.
            back={
              gone ? (
                <Link to={here}>Back to {project.name}</Link>
              ) : (
                <Link to={flowAt(workspace, key, file)}>Back to the current flow</Link>
              )
            }
            history={() => setHistoryOpen(true)}
            last={(c) => flowAt(workspace, key, file, c)}
          />
        ) : null}
        {project && !editing && !at && !(gone && !configs.data?.length && !runs.data?.length) ? (
          <p className="statusline flow-line">
            {commit && (
              <span>
                {/* AFS-143: plain words for a flow shown and not being edited. */}
                {project.gitRef} at <code>{commit.slice(0, 12)}</code> · read only
              </span>
            )}
            {/* AFS-45: the scenarios' verdict at this commit opens the Scenarios panel. */}
            {scenarios.data && (scenarios.data.hasScenarios || mayEdit) ? (
              <button
                type="button"
                className="link"
                aria-expanded={scenariosOpen}
                data-scenarios-toggle
                onClick={() => (scenariosOpen ? closeScenarios() : setScenariosOpen(true))}
              >
                Scenarios{' '}
                {/* AFS-357 R1E2-9: a flow without scenarios says so, not a bare "Scenarios". */}
                <VerdictTag
                  mark={
                    scenarios.data.hasScenarios
                      ? verdictMark({
                          verdict: scenarios.data.verdict,
                          ...(scenarios.data.check
                            ? {
                                state: scenarios.data.check.state,
                                passed: scenarios.data.check.passed,
                                total: scenarios.data.check.total,
                              }
                            : {}),
                        })
                      : { words: 'none yet', tone: 'none' }
                  }
                />
              </button>
            ) : null}
            {/* AFS-153: a flow with no step yet does nothing when run: it says so, and how. */}
            {flow?.ok && flow.steps === 0 && (
              <span className="warn-text" data-empty-flow>
                {/* AFS-194: the button named as it reads. */}
                No steps yet
                {mayEdit
                  ? `: ${waiting?.editors.length ? 'Open the draft' : 'Edit'} to add them`
                  : ''}
              </span>
            )}
            {/* AFS-147: a flow that is gone offers no launch: its configurations cannot run. */}
            {gone && !!configs.data?.length && (
              <span className="warn-text">
                Its operations cannot launch:{' '}
                {configs.data.map((c, i) => (
                  <span key={c.id}>
                    {i > 0 && ', '}
                    <Link to={`${here}/launch/${encodeURIComponent(c.id)}`}>{c.name}</Link>
                  </span>
                ))}
              </span>
            )}
            {/* AFS-413: one button, Operations: none opens the sheet, one is that operation,
                several a list with Create another. */}
            {!gone && project && configs.data && (
              <OperationsButton
                workspace={workspace}
                project={project}
                flow={{ file, name: flow?.name ?? file }}
                configs={configs.data}
                offer={mayAdd ? checkOffer : undefined}
                newAddress={
                  mayAdd ? `${here}/launch/new?flow=${encodeURIComponent(file)}` : undefined
                }
              />
            )}
            {/* AFS-383: a flow with no configuration yet is checked from here in one press. */}
            {configs.data?.length === 0 && mayAdd && !gone && project && flow?.ok && (
              <CheckFlowButton
                workspace={workspace}
                project={project}
                flow={{ file, name: flow.name ?? file }}
                offer={checkOffer}
              />
            )}
            {!!runs.data?.length && (
              <span>
                Latest runs:{' '}
                {runs.data.map((r, i) => (
                  <span key={r.id}>
                    {i > 0 && ', '}
                    <Link to={`/runs/${r.id}`}>
                      #{r.number} <RunWords state={shownState(r)} against={r.decidedAgainst} />
                    </Link>
                    {/* AFS-575: a run of another branch ran another version of the flow, maybe. */}
                    {r.ref && r.ref !== project?.gitRef ? ` on ${r.ref}` : ''}
                  </span>
                ))}
              </span>
            )}
          </p>
        ) : null}
        {/* AFS-190: the flow's History under the line of its facts, not between it and the title. */}
        {historyOpen && project ? (
          <FlowHistory
            workspace={workspace}
            project={project}
            file={file}
            {...(full ? { current: full } : {})}
            onClose={() => setHistoryOpen(false)}
          />
        ) : null}
        {scenariosOpen && project && !at && !editing && exists && scenarios.data ? (
          <FlowScenariosPanel
            project={project.id}
            file={file}
            branch={project.gitRef}
            {...(commit ? { canvasCommit: commit } : {})}
            hasScenarios={scenarios.data.hasScenarios}
            mayRun={mayRunScenarios}
            mayEdit={mayEdit}
            changed={scenarioTurn}
            {...(scenarios.data.commit === commit ? { current: scenarios.data } : {})}
            onRun={(done) => {
              saidCheck(done);
              scenarios.reload();
            }}
            onShow={(_, name) => {
              tellFrame(frame(), { type: 'afs-show-scenario', name });
              showCanvas();
            }}
            onClose={closeScenarios}
          />
        ) : null}
        {gone && project && !at && !editing ? (
          // AFS-152: with nothing of it left to see (no run, no configuration), it may never have
          // been there, or not be shared: said as on every page of something not there.
          configs.data?.length || runs.data?.length || leftDraft ? (
            <p className="notice warn" role="status">
              There is no flow <code>{file}</code> on {project.gitRef}
              {project.commit ? (
                <>
                  {' '}
                  at <code>{project.commit.slice(0, 12)}</code>
                </>
              ) : null}
              : it was deleted or moved. Its runs stay in the history.{' '}
              {leftDraft && mayEdit
                ? 'Its unsaved draft is kept: open it and save to put the flow back. '
                : null}
              <Link to={here}>Back to {project.name}</Link>
            </p>
          ) : (
            <p className="empty" data-missing="flow">
              The flow <code>{file}</code> is not here, or is not shared with you.{' '}
              <Link to={here}>Back to {project.name}</Link>
            </p>
          )
        ) : null}
        {/* AFS-310: someone else's debug run on the canvas: who drives it and where it waits, at
            every width (the canvas's side panel, which named them, is folded on narrow screens). */}
        {watchedDebug && shownRun ? (
          <p className="notice" role="status" data-debug-watched>
            {watchedLine(shownRun)}{' '}
            <Link to={`/runs/${encodeURIComponent(shownRun.id)}`}>The run's page</Link>
          </p>
        ) : null}
        {/* AFS-186: while editing, what is said goes in the line in the head: the canvas stays. */}
        {said && !editing ? (
          <p className="notice" role="status">
            {said}
          </p>
        ) : null}
        {/* AFS-136: a draft nobody changed is not "unsaved edits" (opening it joins it). */}
        {!editing && !at && waiting && waiting.editors.length > 0 ? (
          <p className="notice" role="status">
            Unsaved draft by{' '}
            {waiting.editors.map((e) => (e.login === me.login ? 'you' : e.name)).join(', ')} (begun{' '}
            <Time at={waiting.createdAt} />
            ).{' '}
            {gone ? null : (
              <>
                {/* AFS-147: a run launched from here runs the branch, never the draft. */}
                Runs use {project?.gitRef ? <code>{project.gitRef}</code> : 'the branch'}
                {project?.commit ? (
                  <>
                    {' '}
                    at <code>{project.commit.slice(0, 12)}</code>
                  </>
                ) : null}{' '}
                until saved.
              </>
            )}
          </p>
        ) : null}
        {waitsWhileEditing && shownRun ? (
          <p className="notice info small" role="status" data-run-waits>
            Debug run #{shownRun.number} is still paused: it waits for you and stops by itself in{' '}
            {stopsIn(waitsWhileEditing, clock)}. Stop editing to drive it, or go to{' '}
            <Link to={`/runs/${encodeURIComponent(shownRun.id)}`}>the run's page</Link>.
          </p>
        ) : null}
        {editing ? (
          <DraftBar
            draft={editing}
            title={title}
            me={me.login}
            myName={me.name || me.login}
            tools={tools}
            tab={tab}
            frame={() => stage.current?.querySelector('iframe') ?? null}
            // AFS-136: the others; the page's list has this person too.
            people={people.filter((p) => p.login !== me.login)}
            // AFS-149: this person's other tabs, asked for their typing too.
            myTabs={people.find((p) => p.login === me.login)?.tabs ?? 1}
            edits={edits}
            news={said}
            {...(draftChanged !== undefined ? { changed: draftChanged } : {})}
            onDone={stopEditing}
            ended={draftOver}
            checks={configs.data?.map((c) => ({
              id: c.id,
              name: c.name,
              to: launchAddress(workspace, key, c.id),
            }))}
            saveNow={saveNow}
            link={(c) => commitLink.current(c)}
            {...(outside
              ? { outside: { ...outside, branch: project?.gitRef ?? 'the branch' } }
              : {})}
          />
        ) : null}
        {project?.commit && !at ? (
          <LibraryCopies
            project={project}
            file={file}
            changed={changed}
            {...(editing ? { editing } : {})}
          />
        ) : null}
        <Loading state={found} />
      </div>
      {/* AFS-152: no canvas for a flow that is not there (it would say so in a frame of its own). */}
      {viewer && project?.commit && !noCanvas && (
        <div className="flow-stage" ref={stage}>
          {/* AFS-136: in full screen, the way back stays in sight; AFS-149: and Save. */}
          <div className="fullscreen-bar">
            {editing ? (
              <button
                type="button"
                className="primary"
                aria-label="Save the draft"
                onClick={() => saveNow.current()}
              >
                Save
              </button>
            ) : null}
            <button type="button" onClick={() => void document.exitFullscreen?.()}>
              Exit full screen
            </button>
          </div>
          <DebugWorkbench
            active={inPlace}
            run={shownRun ?? NO_RUN}
            // AFS-316: the step of the run shown before (stopped) went with no run for a moment
            // after a new one started here, and asked for the flow of no project.
            step={shownRun ? (fed.step ?? fed.view?.step) : undefined}
            debug={!stepsHere}
            steps={
              stepsHere && shownRun?.state === 'running'
                ? { drives: true, mine: shownRun.requestedBy.login === me.login }
                : undefined
            }
            going={runGoing}
            mayDrive={drivesShown}
            mayStop={mayStopShown}
            launcher={shownRun ? personOf(shownRun.requestedBy) : ''}
            hostProblems={fed.view?.summary?.problems}
            {...(whys.length
              ? { problems: <WhyList whys={whys} />, problemCount: whys.length }
              : {})}
            state={wb}
            panelWanted={debugHere && !!fed.output}
            frame={frame}
            sizeKey="flow"
            canvas={
              <iframe
                // A new commit, theme or draft is a new page for the designer.
                key={canvas.key}
                // AFS-314: hidden until it has loaded: a frame loading painted the page white in
                // the dark theme for seconds on a slow server.
                data-loading={loadedFrame !== canvas.key || undefined}
                onLoad={() => setLoadedFrame(canvas.key)}
                className="flow-frame"
                // AFS-149: the frame of a draft is this page's tab (its typing is sent for a save).
                src={canvas.src}
                title={
                  full
                    ? `The flow ${title} as commit ${full.slice(0, 12)} left it, on the designer's canvas`
                    : `The flow ${title} on the designer's canvas`
                }
              />
            }
            terminal={
              fed.output ? (
                <pre ref={outputBox} className="output wb-output" onScroll={onOutputScroll}>
                  <AnsiText text={decidedOutcomes(quietEndOrigins(fed.output))} />
                </pre>
              ) : (
                <p className="muted wb-empty">{runGoing ? 'Nothing yet.' : 'No output.'}</p>
              )
            }
            statusText={
              shownRun && fed.view ? (
                <RunStatusWords run={shownRun} hosts={shownLines.length} />
              ) : undefined
            }
            statusExtra={
              shownRun ? (
                <>
                  {fed.error && <span className="bad-text small">{fed.error}</span>}
                  <Link to={`/runs/${encodeURIComponent(shownRun.id)}`} className="small">
                    The run's page
                  </Link>
                </>
              ) : null
            }
            onRestart={restart}
            onRun={fed.setRun}
            onError={fed.setError}
            onClose={() => shownRun && setClosed(shownRun.id)}
            watched={watchedDebug}
          />
          {editing && starting ? (
            <StartFrom
              draft={editing}
              what={starting}
              onDone={(words) => {
                setStarting(undefined);
                if (words) {
                  setSaid(words);
                  setChanged((n) => n + 1);
                }
              }}
            />
          ) : null}
          {editing && savingToLibrary ? (
            <SaveToLibrary
              draft={editing}
              node={savingToLibrary}
              onDone={(words) => {
                setSavingToLibrary(undefined);
                if (words) {
                  setSaid(words);
                  setChanged((n) => n + 1);
                }
              }}
            />
          ) : null}
          {editing && inserting ? (
            <InsertFromLibrary
              draft={editing}
              where={inserting}
              onDone={(words) => {
                setInserting(undefined);
                if (words) {
                  setSaid(words);
                  setChanged((n) => n + 1);
                }
              }}
            />
          ) : null}
        </div>
      )}
    </div>
  );
}
/** AFS-525: what did not come over one to one when Ansible tasks were pasted. */
export function PasteNotes({ notes, onDismiss }: { notes: string[]; onDismiss: () => void }) {
  return (
    <div className="paste-notes">
      <div>
        Pasted. To look at:
        <ul>
          {notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      </div>
      <button type="button" onClick={onDismiss}>
        Dismiss
      </button>
    </div>
  );
}

/**
 * AFS-123: over the flow at a commit: whose commit, when, its message, what it did to the flow,
 * and the way back to the flow as it is now. AFS-190: the one place the commit is said (the
 * canvas does not repeat it), in two short lines; an id that names no commit, or a commit
 * without the flow, is said here with the ways on, and nothing else shows.
 */
function PastNote({
  at,
  wellFormed,
  past,
  branch,
  back,
  history,
  last,
}: {
  /** The commit asked for, as the address has it. */
  at: string;
  /** It reads as a commit id (or the start of one). */
  wellFormed: boolean;
  past: { data?: FlowAtCommit; loading: boolean; error?: string };
  /** The project's branch. */
  branch: string;
  back: ReactNode;
  /** Opens the flow's History. */
  history(): void;
  last(commit: string): string;
}) {
  const d = past.data;
  const ways = (
    <>
      {back} ·{' '}
      <button type="button" className="link" onClick={history}>
        History of this flow
      </button>
    </>
  );
  if (!wellFormed || (!d && past.error))
    return (
      <div className="notice error past-note" role="alert" data-past="refused">
        <p>
          {wellFormed ? (
            past.error
          ) : (
            <>
              <code>{at.length > 60 ? `${at.slice(0, 59)}…` : at}</code> is not a commit id. A
              commit id is a hash such as the ones History shows.
            </>
          )}
        </p>
        <p>{ways}</p>
      </div>
    );
  if (!d) return <Loading state={past} />;
  let words: ReactNode;
  if (d.change === 'removed')
    words = (
      <>
        It removed the flow.
        {d.last ? (
          <>
            {' '}
            <Link to={last(d.last)}>Its last version</Link> ·
          </>
        ) : null}
      </>
    );
  else if (d.change === 'added') words = 'It added the flow: every step shows as new.';
  else if (d.change === 'unchanged') words = 'It did not change the flow: it shows as it was then.';
  else words = 'The Changes lens shows what it changed.';
  // AFS-190: a commit the project's branch does not have says where it is.
  const elsewhere =
    d.onBranch === false
      ? d.branches?.length
        ? ` It is not on ${branch}: it is on ${d.branches.join(', ')}.`
        : ` It is not on ${branch}, nor on another branch.`
      : '';
  return (
    <div className="notice past-note" role="status" data-past={d.change}>
      <p>
        Commit <code>{d.commit.slice(0, 12)}</code> by <strong>{d.author}</strong>,{' '}
        <Time at={d.at} />: <q>{d.subject || '(no message)'}</q>
      </p>
      <p>
        Read only. {words}
        {elsewhere} {ways}
      </p>
    </div>
  );
}

/** AFS-149: one line of the activity: who did what, when. */
export interface Activity {
  by: string;
  what: string;
  at: string;
  /** AFS-186: the same change by the same person, one after another, is one entry. */
  times?: number;
}

/** AFS-186: the activity with one more entry: the same as the newest only counts once more. */
/**
 * AFS-205: the flow's latest runs: the newest three, and your own run that still goes when it is
 * not among them (first: it is the one you came back for).
 */
export function latestRuns(newest: Run[], mine: Run[]): Run[] {
  const yours = mine.find((r) => !newest.some((n) => n.id === r.id));
  return yours ? [yours, ...newest] : newest;
}

export function addActivity(list: Activity[], next: Activity): Activity[] {
  const [first, ...rest] = list;
  if (first && first.by === next.by && first.what === next.what)
    return [{ ...next, times: (first.times ?? 1) + 1 }, ...rest];
  return [next, ...list].slice(0, 20);
}

export { stillOnWords };

/** AFS-186: " with Mia Ortega as co-author", " with A and B as co-authors", or nothing. */
export function coAuthorWords(names?: string[]): string {
  if (!names?.length) return '';
  return ` with ${listWords(names)} as co-author${names.length > 1 ? 's' : ''}`;
}

/** AFS-369: a port as the canvas names it: `failed_hosts` is "the failed hosts port". */
const portWords = (port: string) => `the ${port.replace(/_/g, ' ')} port`;

/** AFS-209: the folders of a sample's files (`roles/x/tasks/main.yml` -> `roles/x`). */
const fileGroups = (files: string[]) => [
  ...new Set(files.map((f) => /^roles\/[^/]+/.exec(f)?.[0] ?? f)),
];

/**
 * AFS-186: what the Save dialog says a draft changes, a line per place with who changed it, and
 * the commit message made of it. AFS-209: in the forms' words; the steps moved, by whom; the
 * files a sample adds; the message whole changes only ("and N more"), never cut with "…".
 */
export function summaryWords(
  summary: DraftSummary,
  /** The name of who saves: a draft only they changed names nobody. */
  myName?: string,
): {
  lines: string[];
  subject: string;
  /** AFS-359 R1E4-5: someone else changed it too: each line names who. */
  who: boolean;
} {
  const everyone = new Set([
    ...summary.changes.flatMap((c) => c.by),
    ...(summary.wiresBy ?? []),
    ...(summary.moves?.by ?? []),
  ]);
  const who = everyone.size > 1 || (everyone.size === 1 && !!myName && !everyone.has(myName));
  const by = (names: string[]) => (who && names.length ? ` (${listWords(names)})` : '');
  const lines = summary.changes.map((c) => `${changeWords(c)}${by(c.by)}`);
  // AFS-304: a step put in (or taken out) moves the wires around it: one inserted step is not
  // "changed 3 wires". AFS-359 R1E4-5: nor one wire sent elsewhere "changed 2 wires".
  const placed = summary.changes.flatMap((c) => (c.step && c.kind !== 'changed' ? [c.step] : []));
  const rewired = Math.min(summary.rewired ?? 0, Math.floor(summary.wires / 2));
  // AFS-369: a Disconnect says which port it leaves without a wire, and that a failure port is
  // open now (the flow is not finished with one), not "changed 1 wire".
  const opened = (summary.opened ?? []).slice(0, Math.max(0, summary.wires - 2 * rewired));
  const rest = summary.wires - 2 * rewired - opened.length;
  const plural = (n: number) => `${n} wire${n === 1 ? '' : 's'}`;
  const openWords = opened.length
    ? `disconnected ${listWords(opened.map((o) => `${portWords(o.port)} of ${o.step}`))}${
        opened.some((o) => o.fail)
          ? `, leaving ${opened.filter((o) => o.fail).length === 1 ? 'a failure port' : 'failure ports'} open`
          : ''
      }`
    : '';
  const wireWords = summary.wires
    ? placed.length
      ? `changed the wires around ${listWords(placed)}`
      : [
          rewired ? `sent ${plural(rewired)} elsewhere` : '',
          openWords,
          rest ? `changed ${plural(rest)}` : '',
        ]
          .filter(Boolean)
          .join(' and ')
    : '';
  if (wireWords) lines.push(`${wireWords}${by(summary.wiresBy ?? [])}`);
  const moved = summary.moves?.steps ?? 0;
  const moves = moved ? `moved ${moved} step${moved === 1 ? '' : 's'}` : '';
  if (moves) lines.push(`${moves} on the canvas${by(summary.moves?.by ?? [])}`);
  const files = summary.files?.length ?? 0;
  const groups = fileGroups(summary.files ?? []);
  if (files)
    lines.push(
      `adds ${files} file${files === 1 ? '' : 's'} from the sample: ${groups.slice(0, 4).join(', ')}${groups.length > 4 ? ` and ${groups.length - 4} more` : ''}`,
    );
  // AFS-365: the message names every change (a rename and a rewire, not the rename alone); the
  // wires around a step put in go with that step.
  // AFS-369: changes too long to go whole (two editors' rename and edit) are named in fewer
  // words ("changed Backup"), each of them, before any goes into "and N more".
  const partsOf = (size: true | 'tiny') => {
    const parts = summary.changes.map((c) => changeWords(c, size));
    if (wireWords && !placed.length) parts.push(wireWords);
    if (moves) parts.push(moves);
    if (files) parts.push(`add ${groups.length === 1 ? groups[0] : `${files} files`}`);
    return parts;
  };
  const whole = partsOf(true);
  return { lines, subject: subjectOf(allFit(whole) ? whole : partsOf('tiny')), who };
}

/** AFS-149: a place both the draft and the branch changed, with each side's value. */
interface Clash {
  id: string;
  label: string;
  draft?: string | null;
  branch?: string | null;
}

/**
 * AFS-149: the one question before a draft is discarded (on the flow's page and in the editor):
 * whose unsaved edits go. AFS-186: none for a draft that changes nothing and has nobody else in it
 * (nothing is lost); one that changes nothing names who is in it; Bring back keeps the edits a
 * while.
 */
export function discardQuestion(
  editors: { login: string; name: string }[],
  me: string,
  changed = true,
  here: string[] = [],
  /** AFD-505: typed on the canvas and never in the draft: Bring back does not have it. */
  typed: readonly UnsavedText[] = [],
): string | undefined {
  if (typed.length)
    return `${discardQuestion(editors, me, true, here)} What you typed in ${unsavedNames(typed)} is not in the draft: it is lost for good.`;
  if (!changed)
    return here.length
      ? `Discard the draft? It changes nothing, but ${listWords(here)} ${here.length === 1 ? 'is' : 'are'} in it: their editing stops.`
      : undefined;
  const names = [...new Set(editors.map((e) => (e.login === me ? 'you' : e.name)))];
  if (names.includes('you')) names.sort((a, b) => (a === 'you' ? -1 : b === 'you' ? 1 : 0));
  const whose = names.length ? `The unsaved edits by ${listWords(names)} go` : 'Its edits go';
  return `Discard the draft for everyone? ${whose} (Bring back restores them for ${KEPT_MINUTES} minutes).`;
}

/** AFD-505: what a save or a discard by someone else did not have of what was typed here. */
export const unsentWords = (news: { unsent?: boolean; fields?: string[] }) =>
  news.fields?.length
    ? ` What you typed here in ${listWords(news.fields)} may not be in it.`
    : news.unsent
      ? ' What you were typing here when it was saved may not be in it.'
      : '';

/**
 * AFD-505: the draft's canvas stays the one it is while it holds text the draft does not: another
 * theme or a new commit of the project would load it again and drop the text without a word.
 */
export function useHeldCanvas(now: { key: string; src: string }, editing: boolean) {
  const typing = useUnsavedTexts();
  const shown = useRef(now);
  if (!editing || !typing.length) shown.current = now;
  const { key } = shown.current;
  // Another canvas has none of what was typed in the one before.
  // biome-ignore lint/correctness/useExhaustiveDependencies: on another canvas only
  useEffect(() => forgetUnsavedTexts, [key]);
  return shown.current;
}

/** AFS-186: how long the server keeps a discarded draft to bring back (drafts.ts). */
const KEPT_MINUTES = 15;
/** AFS-209: how often an open Save dialog reads again what the draft changes. */
const SUMMARY_MS = 3000;

/** AFS-209: a person's initials, for their chip ("Mia Ortega" -> "MO"). */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters =
    words.length > 1 ? `${words[0]?.[0] ?? ''}${words.at(-1)?.[0] ?? ''}` : name.slice(0, 2);
  return letters.toUpperCase() || '?';
}

/** AFS-186: a modal dialog of the page's own, shown while `open`; Escape calls `onClose`. */
function Modal({
  open,
  label,
  onClose,
  children,
}: {
  open: boolean;
  label: string;
  onClose(): void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  // AFS-195: closed (Escape, Cancel), focus goes back where it was (Save, the canvas), not to the
  // page's body: the dialog leaves the page before it is closed, so the browser cannot. Read as
  // it opens, before its field takes focus.
  const before = useRef<HTMLElement | null>(null);
  if (!open) before.current = null;
  else if (!before.current && document.activeElement instanceof HTMLElement)
    before.current = document.activeElement;
  useEffect(() => {
    const d = ref.current;
    if (!d || !open) return;
    const back = before.current;
    if (typeof d.showModal === 'function') {
      try {
        d.showModal();
      } catch {
        d.setAttribute('open', '');
      }
    } else d.setAttribute('open', '');
    return () => {
      if (typeof d.close === 'function' && d.open) d.close();
      d.removeAttribute('open');
      if (back && back !== document.body && back.isConnected) back.focus();
    };
  }, [open]);
  if (!open) return null;
  return (
    <dialog
      ref={ref}
      className="confirm draft-dialog"
      aria-label={label}
      aria-modal="true"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      {children}
    </dialog>
  );
}

/** What a check run of a draft needs, where the flow has no operation to lend it. */
const NO_CHECK =
  'A check run needs an operation of this flow (its inventory and environment): add one first.';

/**
 * AFS-76: while a flow's draft is being edited: who is here, what the others changed lately,
 * Save (one commit, with a message) and Discard. AFS-165: Save, Stop editing and Discard sit in the
 * page's head (`tools`). AFS-186: so does one line (`line`) of who is here and what happened last,
 * the same height whoever comes and goes: nothing over or above the canvas moves it or covers it.
 * Save opens a dialog: what the draft changes and who changed each place, the commit's message
 * made of it, a note when the branch moved, and the places both changed, each with both values
 * (the draft's as they are when chosen: a change since asks again). Save is off while the draft
 * changes nothing.
 */
export function DraftBar({
  draft,
  me,
  myName,
  tools,
  tab,
  frame,
  people,
  myTabs,
  edits,
  news,
  changed,
  onDone,
  ended,
  outside,
  saveNow,
  link,
  title,
  checks,
}: {
  draft: Draft;
  /** AFS-403: the flow's operations, each with its launch form's address. None: not read yet. */
  checks: { id: string; name: string; to: string }[] | undefined;
  me: string;
  /** AFS-209: this person's name, for their chip. */
  myName: string;
  /** AFS-194: the flow's title, for the commit message offered. */
  title?: string;
  /** Where Save, Stop editing and Discard go (the head). */
  tools: HTMLElement | null;
  tab: string;
  frame(): HTMLIFrameElement | null;
  people: { login: string; name: string; saving?: boolean; discarding?: boolean }[];
  /** How many tabs this person has the draft open in (this one too). */
  myTabs: number;
  edits: Activity[];
  /** AFS-186: the newest thing said while editing (a save coming, what an import added). */
  news?: ReactNode;
  /** AFS-186: the draft changes something (unknown: as if it did). */
  changed?: boolean;
  onDone(words?: ReactNode, discarded?: boolean): void;
  /** AFS-186: the draft ended elsewhere (saved, discarded): nothing more is said to the server. */
  ended: { current: boolean };
  /** AFS-115: the flow changed on the branch since the draft began. */
  outside?: {
    who: string;
    to: string;
    removed: boolean;
    movedTo?: string;
    mine: boolean;
    branch: string;
  };
  saveNow: { current: () => void };
  /** A commit, as a link to the flow at it. */
  link(commit: string): ReactNode;
}) {
  const [message, setMessage] = useState('');
  // AFS-165: Save asks for the commit's message first (AFS-186: in a dialog).
  const [asking, setAsking] = useState(false);
  const [summary, setSummary] = useState<DraftSummary>();
  const [conflicts, setConflicts] = useState<Clash[]>();
  const [conflictNote, setConflictNote] = useState<string>();
  const seen = useRef<number | undefined>(undefined);
  const [choices, setChoices] = useState<Record<string, 'draft' | 'branch'>>({});
  const [error, setError] = useState<string>();
  // AFS-506: a Save was refused as the flow is gone from the branch, before this page knew.
  const [goneSaid, setGoneSaid] = useState(false);
  const putsBack = goneSaid || !!outside?.removed;
  const [hint, setHint] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [earlier, setEarlier] = useState(false);
  const [branchOpen, setBranchOpen] = useState(false);
  // AFS-209: the "N earlier" and "branch moved" popovers close on Escape and on a click elsewhere.
  const lineBox = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!earlier && !branchOpen) return;
    const close = () => {
      setEarlier(false);
      setBranchOpen(false);
    };
    const away = (e: MouseEvent) => {
      if (!lineBox.current?.contains(e.target as Node)) close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', key);
    // A click on the canvas (the designer's frame) takes the focus from this window.
    window.addEventListener('blur', close);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', key);
      window.removeEventListener('blur', close);
    };
  }, [earlier, branchOpen]);
  const frameNow = useRef(frame);
  frameNow.current = frame;
  const messageId = useId();
  const others = listWords(people.map((p) => p.name));
  // AFS-171: while this page asks for the commit's message, the others are told a save is coming
  // (it ends the draft for everyone), before it is made. AFS-186: not once the draft ended.
  const told = useRef(false);
  const over = useRef(false);
  useEffect(() => {
    if (asking === told.current || over.current) return;
    told.current = asking;
    void api.draftSaving(draft.id, tab, asking).catch(() => undefined);
  }, [asking, draft.id, tab]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: on leaving the draft only
  useEffect(
    () => () => {
      if (told.current && !over.current && !ended.current)
        void api.draftSaving(draft.id, tab, false).catch(() => undefined);
    },
    [draft.id],
  );
  // AFS-186: what it changes, read when Save opens; the message is made of it until typed in.
  // AFS-209: read again while the dialog is open (others edit and move steps meanwhile), at once
  // when someone's edit comes and every few seconds; once typed in, the message stays as typed.
  const typed = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `edits` only says when to read again
  useEffect(() => {
    if (!asking) return;
    let live = true;
    const read = () =>
      void api
        .draftSummary(draft.id)
        .then((s) => {
          if (!live) return;
          setSummary(s);
          if (!typed.current) setMessage(summaryWords(s).subject);
        })
        // AFS-461: a draft gone, or no longer this person's to read, is not asked for again.
        .catch((e) => e instanceof ApiError && isRefusal(e.status) && clearInterval(timer));
    const timer = setInterval(read, SUMMARY_MS);
    read();
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [asking, draft.id, edits]);
  useEffect(() => {
    if (!hint) return;
    const t = setTimeout(() => setHint(undefined), 5000);
    return () => clearTimeout(t);
  }, [hint]);
  const savers = people.filter((p) => p.saving).map((p) => p.name);
  const discarders = people.filter((p) => p.discarding).map((p) => p.name);
  // AFD-505: text typed on the canvas and not in the draft yet is something to save.
  const typing = useUnsavedTexts();
  const nothing = changed === false && !typing.length;
  // What was asked for and did not go on because of it: said until the canvas has none left.
  const [refused, setRefused] = useState<'save' | 'check'>();
  const held = refused && typing.length ? heldBackWords(typing, refused) : undefined;
  useEffect(() => {
    if (!typing.length) setRefused(undefined);
  }, [typing.length]);
  /** Sends what is being typed; false: some of it is not in the draft, and the page says so. */
  const allIn = async (doing: 'save' | 'check') => {
    setRefused(undefined);
    const slow = setTimeout(
      () => setHint('Waiting for the server to take what you typed on the canvas.'),
      1000,
    );
    const left = await sendTyping(frame()).finally(() => clearTimeout(slow));
    if (!left.length) return true;
    setRefused(doing);
    // The page's own line is not seen in full screen.
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    return false;
  };
  const finish = (words?: ReactNode, discarded?: boolean) => {
    over.current = true;
    told.current = false;
    onDone(words, discarded);
  };
  // AFS-136: saving ends the draft for everyone in it: whoever else is here is named first.
  // AFS-149: so are this person's other tabs. AFS-209: in Save's dialog, not a second one.
  const also = [
    ...(people.length
      ? [`${others} ${people.length === 1 ? 'is' : 'are'} editing this draft too`]
      : []),
    ...(myTabs > 1 ? ['you have it open in another tab too'] : []),
  ];
  const save = async (picked?: Record<string, 'draft' | 'branch'>) => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      if (!(await allIn('save'))) return;
      const done = await api.saveDraft(draft.id, {
        ...(message.trim() ? { message: message.trim() } : {}),
        ...(picked ? { choices: picked } : {}),
        ...(picked && seen.current !== undefined ? { seen: seen.current } : {}),
        tab,
        answerConflicts: true,
        // The dialog says so before this is sent.
        ...(putsBack ? { putBack: true } : {}),
        ...(summary?.oldValues?.ask || summary?.oldValues?.unchecked ? { seenValues: true } : {}),
      });
      if (done.conflicts) {
        // AFS-186: the choices are for the draft as it is now; asked again when it changed.
        seen.current = done.revision;
        setConflicts(done.conflicts);
        setConflictNote(picked ? done.message : undefined);
        setChoices(
          Object.fromEntries(done.conflicts.map((c) => [c.id, picked?.[c.id] ?? 'draft'])),
        );
        return;
      }
      setAsking(false);
      finish(
        done.unchanged ? (
          'Nothing to save: the flow is as the branch has it.'
        ) : (
          <>
            Saved as {link(done.commit)}
            {done.added?.length
              ? `, with the sample's ${done.added.length} file${done.added.length === 1 ? '' : 's'}`
              : ''}
            {coAuthorWords(done.coAuthors)}.{stillOnWords(done.stillOn)}
            {unusedWords(done.unusedValues)}
            {done.leftOut?.length
              ? ` Not in it, as what they stood at is gone or was replaced: the comment${done.leftOut.length === 1 ? '' : 's'} ${done.leftOut.join(' ; ')}`
              : ''}
          </>
        ),
      );
    } catch (e) {
      if (e instanceof ApiError && e.details.conflicts) setConflicts(e.details.conflicts);
      else setError(messageOf(e));
      if (e instanceof ApiError && e.code === 'gone') setGoneSaid(true);
    } finally {
      setBusy(false);
    }
  };
  // AFS-165: Save (in the head, in full screen, Ctrl+S) asks for the message; asked, it saves.
  // AFS-186: a draft that changes nothing has nothing to save: said, not asked.
  const openSave = () => {
    setConflicts(undefined);
    setConflictNote(undefined);
    setError(undefined);
    setAsking(true);
  };
  const opening = useRef(false);
  saveNow.current = () => {
    if (asking) void save();
    else if (typing.length) {
      // The dialog covers the canvas: what is held back there is said before it opens.
      if (opening.current || busy) return;
      opening.current = true;
      void allIn('save')
        .then((ok) => ok && !over.current && !ended.current && openSave())
        .finally(() => {
          opening.current = false;
        });
    } else if (nothing && !outside && !putsBack)
      setHint('Nothing to save: the draft changes nothing yet.');
    else openSave();
  };
  const closeSave = () => {
    setAsking(false);
    setConflicts(undefined);
    setConflictNote(undefined);
  };
  const discard = async () => {
    // Sent first, so Bring back has it.
    const left = await sendTyping(frame());
    // AFS-149: who changed it, as the server has it now, and who is here. AFS-186: the others are
    // told while the question is open; a draft that changes nothing goes without one.
    const now = (await api.drafts(draft.project).catch(() => [] as Draft[])).find(
      (d) => d.id === draft.id,
    );
    const editors = [...(now?.editors ?? draft.editors), ...people];
    const question = discardQuestion(
      editors,
      me,
      !nothing,
      people.map((p) => p.name),
      left,
    );
    if (question) {
      void api.draftDiscarding(draft.id, tab, true).catch(() => undefined);
      const yes = await ask(question, { yes: 'Discard', danger: true });
      if (!yes) {
        void api.draftDiscarding(draft.id, tab, false).catch(() => undefined);
        return;
      }
    }
    try {
      await api.discardDraft(draft.id, tab);
      finish(nothing && !people.length ? undefined : 'The draft is discarded.', true);
    } catch (e) {
      setError(messageOf(e));
    }
  };
  /**
   * AFS-136: leaving a draft nobody changed (and nobody else is in) drops it. AFS-186: one that
   * changes nothing too (its edits taken back): the server decides, as it knows who is in it.
   */
  const leave = async () => {
    const left = await sendTyping(frame());
    if (
      left.length &&
      !(await ask(
        `Stop editing? What you typed in ${unsavedNames(left)} is not in the draft: it is lost when the canvas closes.`,
        { yes: 'Stop editing', no: 'Keep editing', danger: true },
      ))
    )
      return;
    await api.leaveDraft(draft.id, tab).catch(() => undefined);
    finish();
  };
  // AFS-403: the draft as it is now, kept for a check run: the launch forms that run it.
  const [checkable, setCheckable] = useState<{ id: string; commit: string }>();
  const check = async () => {
    if (busy) return;
    if (!checks?.length) {
      setHint(checks ? NO_CHECK : 'The operations are still being read: try again in a moment.');
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      if (!(await allIn('check'))) return;
      setCheckable(await api.draftCheck(draft.id, tab));
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  // AFD-602: the canvas's Run tab has the same button. It is told whether this one would go on,
  // also once it (re)loads, and asks this page, which does what its own Check… does.
  const mayCheck = !!checks?.length;
  const noCheck = checks && !mayCheck ? NO_CHECK : undefined;
  const checkNow = useRef<() => Promise<void>>(async () => undefined);
  checkNow.current = async () => {
    // What it says and offers is on the page's head, which full screen hides and a phone may have
    // scrolled away.
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
    lineBox.current?.scrollIntoView?.({ block: 'nearest' });
    await check();
  };
  useEffect(() => {
    const tell = () =>
      tellFrame(frameNow.current(), {
        type: 'afs-draft-check',
        may: mayCheck,
        ...(noCheck ? { why: noCheck } : {}),
      });
    tell();
    const heard = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const from = frameNow.current()?.contentWindow;
      if (!from || event.source !== from) return;
      const type = (event.data as { type?: string } | null)?.type;
      if (type === 'afs-draft-ready') tell();
      else if (type === 'afs-check-draft') void checkNow.current();
    };
    window.addEventListener('message', heard);
    return () => window.removeEventListener('message', heard);
  }, [mayCheck, noCheck]);
  const newest = edits[0];
  const say = (e: Activity) => (
    <>
      {e.by} {e.what}
      {e.times && e.times > 1 ? `, ${e.times} times` : ''} (<Time at={e.at} />)
    </>
  );
  const branchWords = outside ? (
    <>
      <strong>
        {outside.who} {outside.movedTo ? 'renamed' : outside.removed ? 'removed' : 'changed'} this
        flow {outside.movedTo ? <>to {outside.movedTo} </> : null}on {outside.branch}
      </strong>{' '}
      since this draft began (now <code>{outside.to.slice(0, 12)}</code>).{' '}
      {outside.movedTo
        ? `Saving puts ${draft.file} back with the draft’s edits, beside ${outside.movedTo}, which does not get them.`
        : outside.removed
          ? 'Saving puts it back with the draft’s edits.'
          : `Saving puts the draft’s edits on top of ${outside.mine ? 'that change' : 'theirs'} step by step; where both changed the same place, you choose which to keep.`}
    </>
  ) : null;
  // AFS-186: a save or discard coming first, then what was said here (an error, an import's note).
  // AFS-209: those are read in full, in a bar across the page over the canvas; the head keeps
  // who is here, as chips, and the newest of the others' edits.
  const coming = savers.length
    ? `${listWords(savers)} ${savers.length === 1 ? 'is' : 'are'} about to save: your editing stops then; what you type is sent first.`
    : discarders.length
      ? `${listWords(discarders)} ${discarders.length === 1 ? 'is' : 'are'} about to discard the draft: your editing stops then; Bring back restores it.`
      : undefined;
  const whoWords = `${people.length ? `Here now: you, ${others}` : 'Only you here'}${myTabs > 1 ? ' (and your other tabs)' : ''}`;
  const chip = (key: string, name: string, words: string, warn?: boolean) => (
    <span key={key} className={`draft-chip${warn ? ' warn' : ''}`} title={words} aria-hidden="true">
      {initials(name)}
    </span>
  );
  const notice = coming ?? error ?? held ?? hint ?? news;
  const bar = notice ? (
    <div
      className={`notice draft-notice${coming || error || held ? ' warn' : ''}`}
      role={coming || error || held ? 'alert' : 'status'}
    >
      {coming ? <strong>{coming}</strong> : notice}
    </div>
  ) : null;
  const line = (
    <section
      ref={lineBox}
      className="draft-line"
      aria-label="Editing together"
      data-together={people.length > 0 || myTabs > 1 ? '' : undefined}
    >
      <span className="draft-chips" title={whoWords}>
        <span className="sr-only">{whoWords}</span>
        {chip('me', myName, myTabs > 1 ? 'You (and your other tabs)' : 'You')}
        {people.map((p) =>
          chip(
            p.login,
            p.name,
            `${p.name}${p.saving ? ': about to save' : p.discarding ? ': about to discard' : ''}`,
            p.saving || p.discarding,
          ),
        )}
      </span>
      {newest ? (
        <span className="draft-line-news" title={`${newest.by} ${newest.what}`}>
          {say(newest)}
        </span>
      ) : null}
      {edits.length > 1 ? (
        <button
          type="button"
          className="link"
          aria-expanded={earlier}
          onClick={() => setEarlier((open) => !open)}
        >
          {edits.length - 1} earlier
        </button>
      ) : null}
      {outside ? (
        <button
          type="button"
          className="link warn-text"
          aria-expanded={branchOpen}
          onClick={() => setBranchOpen((open) => !open)}
        >
          {outside.branch} moved
        </button>
      ) : null}
      {earlier && edits.length > 1 ? (
        <ul className="plain draft-popover">
          {edits.slice(1).map((e) => (
            <li key={`${e.at}-${e.by}-${e.what}`}>{say(e)}</li>
          ))}
        </ul>
      ) : null}
      {branchOpen && branchWords ? (
        <div className="draft-popover" role="note">
          <p>{branchWords}</p>
        </div>
      ) : null}
      {checkable ? (
        <div className="draft-popover" role="status" data-draft-check={checkable.commit}>
          <p>
            The draft as it is now is ready for a check run. Nothing is saved.{' '}
            {checks?.map((c, i) => (
              <Fragment key={c.id}>
                {i > 0 ? ' · ' : ''}
                <a
                  href={`${c.to}?draft=${encodeURIComponent(checkable.id)}&commit=${checkable.commit}`}
                  target="_blank"
                  rel="noopener"
                >
                  Check with {c.name}
                </a>
              </Fragment>
            ))}{' '}
            <span className="muted">(opens in a new tab)</span>{' '}
            <button type="button" className="link" onClick={() => setCheckable(undefined)}>
              Close
            </button>
          </p>
        </div>
      ) : null}
    </section>
  );
  const buttons = (
    <>
      {line}
      <button
        type="button"
        className="primary"
        disabled={busy || (nothing && !outside && !putsBack)}
        aria-expanded={asking}
        title={
          nothing && !outside && !putsBack
            ? 'Nothing to save: the draft changes nothing yet'
            : 'Save the draft as one commit (Ctrl+S)'
        }
        onClick={() => saveNow.current()}
      >
        Save
      </button>
      <button
        type="button"
        disabled={busy}
        title="Run the draft in check mode before saving it: nothing reaches the branch"
        onClick={() => void check()}
      >
        Check…
      </button>
      <button type="button" disabled={busy} onClick={() => void leave()}>
        Stop editing
      </button>
      <button type="button" className="danger" disabled={busy} onClick={() => void discard()}>
        Discard
      </button>
    </>
  );
  const summaryText = summary ? summaryWords(summary, myName) : undefined;
  return (
    <>
      {tools ? createPortal(buttons, tools) : buttons}
      {bar}
      <Modal open={asking} label="Save the draft" onClose={closeSave}>
        {conflicts ? (
          <div className="draft-conflict" role="alert">
            <p>
              <strong>The branch changed the same places</strong> since this draft began. Pick which
              to keep at each:
            </p>
            {conflictNote ? <p className="warn-text">{conflictNote}.</p> : null}
            {held ? <p className="notice error">{held}</p> : null}
            <ul className="plain draft-clashes">
              {conflicts.map((c) => (
                <li key={c.id}>
                  <code>{c.label}</code>
                  <label>
                    <input
                      type="radio"
                      name={`clash-${c.id}`}
                      checked={choices[c.id] !== 'branch'}
                      onChange={() => setChoices((now) => ({ ...now, [c.id]: 'draft' }))}
                    />{' '}
                    The draft’s: <ClashValue value={c.draft} />
                  </label>
                  <label>
                    <input
                      type="radio"
                      name={`clash-${c.id}`}
                      checked={choices[c.id] === 'branch'}
                      onChange={() => setChoices((now) => ({ ...now, [c.id]: 'branch' }))}
                    />{' '}
                    The branch’s: <ClashValue value={c.branch} />
                  </label>
                </li>
              ))}
            </ul>
            <div className="draft-conflict-actions">
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() =>
                  void save(
                    Object.fromEntries(conflicts.map((c) => [c.id, choices[c.id] ?? 'draft'])),
                  )
                }
              >
                Save with these
              </button>
              <button type="button" className="link" onClick={closeSave}>
                Not now
              </button>
            </div>
          </div>
        ) : (
          <form
            className="draft-save"
            aria-label="Save the draft"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            {branchWords ? <p className="notice warn">{branchWords}</p> : null}
            {also.length ? (
              <p className="notice warn" role="note">
                {also.join('; ').replace(/^./, (c) => c.toUpperCase())}: Save ends the draft for
                everyone (what is being typed is sent first).
              </p>
            ) : null}
            {summary?.oldValues ? (
              <div className="notice warn" role="note">
                <p>
                  This draft was begun in an earlier version, which read some values another way
                  than Ansible.
                  {summary.oldValues.unchecked
                    ? ' It can no longer be compared with its commit: look at the values it changes before you save.'
                    : ''}
                </p>
                <ul>
                  {(summary.oldValues.ask ?? []).map((v) => (
                    <li key={v.at}>{oldValueWords(v, false)}</li>
                  ))}
                  {(summary.oldValues.back ?? []).map((v) => (
                    <li key={v.at}>{oldValueWords(v, true)}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {summaryText?.lines.length ? (
              <div className="draft-summary">
                <p>
                  {summaryText.who
                    ? 'What the draft changes, and who changed it (as it is now):'
                    : 'What the draft changes (as it is now):'}
                </p>
                <ul>
                  {summaryText.lines.map((l) => (
                    <li key={l}>{l}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            <label htmlFor={messageId}>Commit message</label>
            <input
              id={messageId}
              // biome-ignore lint/a11y/noAutofocus: the one field of what Save just opened
              autoFocus
              aria-label="What changed (the commit's message)"
              placeholder={`Edit ${title ?? draft.file}`}
              value={message}
              onChange={(e) => {
                typed.current = true;
                setMessage(e.target.value);
              }}
            />
            <small className="muted">
              Makes one commit and closes the draft for everyone; other editors are named as
              co-authors.
            </small>
            {(error ?? held) ? <p className="notice error">{error ?? held}</p> : null}
            <div className="draft-conflict-actions">
              <button type="submit" className="primary" disabled={busy}>
                {putsBack ? 'Put it back and save' : 'Save'}
              </button>
              <button type="button" onClick={closeSave}>
                Cancel
              </button>
            </div>
          </form>
        )}
      </Modal>
    </>
  );
}

/**
 * AFS-165: "i" beside Full screen while editing: the commit the draft is of, and how editing in
 * the pages goes (shared at once, Ctrl+Z, Ctrl+S, runs use saved flows). Closes on a click
 * elsewhere or Escape.
 */
export function DraftInfo({
  draft,
  branch,
  link,
}: {
  draft: Draft;
  branch: string;
  link(commit: string): ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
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
        type="button"
        className="icon-button"
        aria-label="About this draft"
        title="The commit this draft is of, and how saving goes"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Icon name="info" />
      </button>
      {open && (
        <div className="more-menu-list draft-info" role="status">
          <p>
            A draft of {branch} at {link(draft.baseCommit)}, begun <Time at={draft.createdAt} />.
          </p>
          <p>
            Save (Ctrl+S) makes one commit on {branch} and ends the draft for everyone in it. Runs
            use saved flows: save, then launch.
          </p>
          <p>
            Edits are shared at once with anyone in the draft; Ctrl+Z takes back your own last one,
            Ctrl+Y brings it back.
          </p>
        </div>
      )}
    </div>
  );
}

/** AFS-149: one side's value at a clashing place; none: that side removed it. */
function ClashValue({ value }: { value?: string | null }) {
  return value === null || value === undefined ? (
    <em>removed or not set</em>
  ) : (
    <code className="draft-clash-value">{value}</code>
  );
}
