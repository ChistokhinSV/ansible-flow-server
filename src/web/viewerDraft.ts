// AFS-76: the designer page editing a flow's draft, as its host. The designer's commands go to the
// server, which applies them to the draft everyone edits; each edit, anyone's, comes back on the
// draft's stream as the flow to show. Ctrl+Z takes back the person's own last edit (Ctrl+Y or
// Ctrl+Shift+Z brings it back, AFS-172). The page around the frame (the flow page) is told who is
// there and what each changed.
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import type { HostMessage, Snapshot, WebviewMessage } from '@ansible-flow/core/protocol';
import { mount } from '@ansible-flow/designer';
import { answerWords } from './answer';
import type { FlowScenarios } from './api';
import { changeWords } from './draftWords';
import { guide } from './guide';
import { LiveStream } from './liveStream';
import { followPageColours, pageColours } from './palette';
import { personFetch } from './person';
import { isRefusal, refusalOf } from './refused';
import { isSaveKey } from './saveKey';
import { typingInField } from './typing';
import { type TypingNotice, type UnsavedText, unsavedName } from './unsavedTexts';
import { withFileFindings } from './viewerRepoFiles';
import { scenarioMessages } from './viewerScenarios';
import { flowInventory, openCodeIn, projectKeys, type RepoVars, repoVars } from './viewerVars';

/** AFS-149: what one edit did (the server's words: a step or the flow, and its fields). */
export interface EditChange {
  step?: string;
  /** AFS-186: a note on the canvas, by its first line. */
  note?: string;
  kind: 'added' | 'removed' | 'changed';
  fields: string[];
  /** AFS-310: a step renamed: its name before. */
  was?: string;
}

interface Edit {
  revision: number;
  /** AFS-186: the draft changes something against its commit. */
  changed?: boolean;
  by?: { login: string; name: string };
  nodes?: string[];
  changes?: EditChange[];
  wires?: number;
  snapshot?: { doc?: { nodes?: { id: string; title: string }[] } } & Record<string, unknown>;
}

/** What the frame tells the page around it. */
export type DraftNotice =
  /** AFD-505: the fields that hold text the draft does not. */
  | TypingNotice
  | { type: 'afs-draft-people'; people: { login: string; name: string; tabs?: number }[] }
  | { type: 'afs-draft-edit'; by: string; steps: string[]; what: string }
  | {
      type: 'afs-draft-saved';
      commit?: string;
      by?: string;
      /** AFS-149: saved by the person of this page (in another tab). */
      mine?: boolean;
      coAuthors?: string[];
      /** AFS-149: a field here still had the focus: what was typed in it may not be saved. */
      unsent?: boolean;
      /** AFD-505: those fields, by name, where the designer tells them. */
      fields?: string[];
    }
  | {
      type: 'afs-draft-saving';
      by: string;
      sent: boolean;
      /** AFD-505: what was typed in these is not in it (told once the typing was sent). */
      fields?: string[];
      mine?: boolean;
      /** AFS-186: a discard is coming, not a save. */
      what?: 'discard';
    }
  /** AFS-186: whether the draft changes anything (Save is off while it does not). */
  | { type: 'afs-draft-changed'; changed: boolean }
  | { type: 'afs-draft-undone' }
  /** AFS-525: a paste is in the draft; what did not come over one to one (none: all did). */
  | { type: 'afs-draft-pasted'; notes: string[] }
  /** `away`: saved or discarded while this tab was not told (AFS-483). */
  | {
      type: 'afs-draft-gone';
      by?: string;
      mine?: boolean;
      here?: boolean;
      away?: boolean;
      /** AFD-505: what was typed in these was never in the draft: Bring back does not have it. */
      fields?: string[];
    }
  /** AFS-79: Insert Shared Subflow… on the canvas: the page picks from the library. */
  | { type: 'afs-draft-insert-shared'; level: string; at?: { x: number; y: number } }
  /** AFS-126: the empty canvas's Import / Open Sample: the page picks what to start from. */
  | { type: 'afs-draft-start-from'; what: 'sample' | 'playbooks' | 'awx' }
  /** AFS-202: Save to Library… on a subflow: the page opens its own dialog. */
  | { type: 'afs-draft-save-to-library'; node: string }
  /** AFS-404: Edit Role as Flow on a role step: the page opens the role (its folder). */
  | { type: 'afs-draft-open-role'; path: string }
  /** AFD-602: the canvas takes settings now: the page says again whether the draft may be checked. */
  | { type: 'afs-draft-ready' }
  /** AFD-602: Check run in the draft's Run tab: the page does what its own Check… does. */
  | { type: 'afs-check-draft' };

/**
 * AFS-126: Get Started on the empty canvas: the guide. AFS-155: its walkthrough of a first flow in
 * the pages, as this server serves it (no internet needed).
 */
export const GET_STARTED = guide('edit-flows.md');

/**
 * AFS-149: what an edit did, in a few words: "removed Ping", "changed the name and timeout of
 * Ping", "changed the flow's goal" (AFS-209: the forms' words, not the file's field names; a note
 * by its first words). Names three places at most, and the wires it changed with them.
 */
export function editWords(edit: { changes?: EditChange[]; wires?: number; steps?: string[] }) {
  const parts = (edit.changes ?? []).map((c) => changeWords(c));
  if (!parts.length && edit.steps?.length) parts.push(`changed ${edit.steps.join(', ')}`);
  if (!parts.length) return edit.wires ? 'changed the wires' : 'moved steps on the canvas';
  const named = parts.slice(0, 3).join('; ');
  const wires = edit.wires ? ` and ${edit.wires} wire${edit.wires === 1 ? '' : 's'}` : '';
  return parts.length > 3 ? `${named} and ${parts.length - 3} more${wires}` : `${named}${wires}`;
}

/** AFS-172: Ctrl+Z is undo; Ctrl+Shift+Z and Ctrl+Y are redo (⌘ on macOS). */
export function redoOrUndo(e: {
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey?: boolean;
  key: string;
}): 'undo' | 'redo' | undefined {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return undefined;
  const key = e.key.toLowerCase();
  if (key === 'z') return e.shiftKey ? 'redo' : 'undo';
  if (key === 'y' && !e.shiftKey) return 'redo';
  return undefined;
}

/**
 * AFS-172: what a redo brought back (AFS-186: or an undo took back), in a few words: what the
 * change was, as the activity line says it ("changed the note “Why”", "moved Ping").
 */
export function redoWords(
  reply: { steps?: unknown; started?: unknown; changes?: unknown; wires?: unknown },
  undo = false,
): string {
  const started = reply.started as { what: string; steps: number } | undefined;
  const verb = undo ? 'Took back' : 'Brought back';
  if (started)
    return `${verb} ${started.what} (${started.steps} step${started.steps === 1 ? '' : 's'})`;
  const changes = reply.changes as EditChange[] | undefined;
  if (changes?.length || reply.wires)
    return `${undo ? 'Took back' : 'Redid'} your change: ${editWords({ changes, wires: Number(reply.wires ?? 0) })}`;
  const steps = (reply.steps as string[] | undefined) ?? [];
  if (steps.length) return `${undo ? 'Took back' : 'Redid'} your change to ${steps.join(', ')}`;
  return undo ? 'Took back your last move on the canvas' : 'Redid your last move on the canvas';
}

/** A field being typed in, or none. */
const typingIn = (): HTMLElement | undefined => {
  const typing = document.activeElement as HTMLElement | null;
  return typing &&
    typing !== document.body &&
    (typing.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(typing.tagName))
    ? typing
    : undefined;
};

/**
 * AFS-149: lets the designer act on what just happened (a field left commits on blur) without a
 * timer, which a background tab slows to once a second or more.
 */
const nextTask = () =>
  new Promise<void>((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => resolve();
    channel.port2.postMessage(undefined);
  });

const json = (method: string, url: string, body?: unknown) =>
  personFetch(url, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).then(async (reply) => ({
    ok: reply.ok,
    status: reply.status,
    data: (await reply.json().catch(() => undefined)) as Record<string, unknown> | undefined,
  }));

/** AFS-416: the canvas menu's host actions the draft editor carries out (see `onMessage`). */
export const DRAFT_HOST_ACTIONS = [
  'expandRole',
  // AFS-611: the same message on a playbook step; a designer that does not know it ignores it.
  'expandPlaybook',
  'insertShared',
  'openRole',
] as const;

/** Tells the page around the frame (the same origin only). */
function tellPage(notice: DraftNotice): void {
  if (window.parent !== window) window.parent.postMessage(notice, window.location.origin);
}

export function editDraft(options: {
  root: HTMLElement;
  draft: string;
  me: string;
  theme: 'light' | 'dark' | 'auto';
  stateKey: string;
  /** AFS-149: this page (tab), as the flow page around it names it for its Save. */
  tab?: string;
  /** AFS-164: a step to select once the flow shows (an error on it). */
  reveal?: string;
}): void {
  const { root, draft, me } = options;
  const tab = options.tab ?? (crypto.randomUUID?.() || `${Date.now()}-${Math.random()}`);
  const base = `/api/v2/drafts/${encodeURIComponent(draft)}`;
  const listeners = new Set<(message: HostMessage) => void>();
  const send = (message: HostMessage) =>
    setTimeout(() => {
      for (const listener of listeners) listener(message);
    }, 0);
  const notify = (text: string, level: 'info' | 'error' = 'error') =>
    send({ type: 'notify', level, text });
  let ready = false;
  let latest: Edit['snapshot'];
  /** Step titles by id, to name what others changed. */
  let titles = new Map<string, string>();
  /** AFS-149: the designer's commands on their way to the server. */
  const sending = new Set<Promise<unknown>>();
  /** They arrive in the order they were made: a field renamed, then changed under its new name. */
  let lastCommand: Promise<unknown> = Promise.resolve();
  /**
   * AFD-505: the fields that hold text the draft does not, as the designer tells them; undefined:
   * it never did (an older one), and only the field in use is known.
   */
  let typed: UnsavedText[] | undefined;
  const heldFields = () => (typed?.length ? { fields: typed.map(unsavedName) } : {});
  // A new canvas holds nothing: what the page knew of the one before is over.
  tellPage({ type: 'afs-draft-typing', texts: [] });

  let revealing = options.reveal;
  /** AFS-164: the step asked for, selected once the flow is on the canvas. */
  const revealOnce = () => {
    if (!revealing) return;
    send({ type: 'reveal', node: revealing } as HostMessage);
    revealing = undefined;
  };
  /**
   * AFS-183: the repository's variables at the draft's base commit, for where a value comes from;
   * read again when the draft binds other roles or playbooks.
   */
  let vars: RepoVars | undefined;
  let keys: Awaited<ReturnType<typeof projectKeys>>;
  /**
   * AFS-224: who an approval with an empty Approvers asks (approve holders of the flow or its
   * workspace), told to the designer with its settings: its Approvers field names them.
   */
  let implied: string[] | undefined;
  /**
   * AFS-202: Save to Library… on subflows (designer config.saveToLibrary), for who may write to a
   * library project (rw on its workspace). An older designer ignores the flag.
   */
  let saveToLibrary = false;
  // AFS-136: a draft does not run (runs use saved commits): no Run buttons while editing.
  // AFS-359 R1E4-1: the scenarios are the repository's, checked by the server at each commit: the
  // canvas shows them read-only (no Add Scenario it would then refuse), each host's end simulated
  // on the draft as it is edited, beside the verdicts at the draft's base commit. Nothing is
  // verified from a draft (it is checked once saved): no Verify (viewer.css hides the buttons for
  // a designer that does not know mayCheckScenarios).
  document.body.classList.add('afs-no-scenario-checks');
  /** AFD-602: whether the page's Check… runs here, as the page says it (`afs-draft-check`). */
  let check: { may: boolean; why?: string } = { may: false };
  const sendConfig = () =>
    send({
      type: 'config',
      testMode: false,
      // AFD-602: a designer that does not know the two check fields ignores them.
      embed: {
        mayRun: false,
        words: 'server',
        mayCheckDraft: check.may,
        ...(check.why ? { whyNoDraftCheck: check.why } : {}),
      },
      ...(implied ? { impliedApprovers: implied } : {}),
      ...(saveToLibrary ? { saveToLibrary: true } : {}),
      scenarios: 'readonly',
      mayCheckScenarios: false,
      // AFS-369 R3E4-2: the pages neither write generated/ nor compile: no Generate Code button,
      // and Code mode does not offer Re-sync as the way to compile.
      codegen: false,
      // AFS-416: the canvas menu offers only what this editor carries out. A designer offers
      // every host action when told nothing, and Open in Text Editor, Paste Here, Peek Code and
      // the partial runs did nothing here.
      hostActions: [...DRAFT_HOST_ACTIONS],
    } as HostMessage);
  /** AFS-359 R1E4-1: the flow's scenarios at the draft's base commit, with their text. */
  let scenarios: FlowScenarios | undefined;
  const showScenarios = () => {
    if (!ready || !scenarios?.hasScenarios || !latest?.doc) return;
    for (const m of scenarioMessages(scenarios, latest.doc as FlowDocument)) send(m);
  };
  /** AFS-359 R1E4-4: the branch's files, for the steps bound to a file that is not there. */
  let repoFiles: Set<string> | undefined;
  const withFiles = (message: HostMessage): HostMessage =>
    message.type === 'snapshot'
      ? { ...message, snapshot: withFileFindings(message.snapshot as Snapshot, repoFiles) }
      : message;
  void json('GET', '/api/v2/library/subflows').then(
    (r) => {
      const projects = (r.data?.projects ?? []) as { mayWrite?: boolean }[];
      if (!r.ok || !projects.some((p) => p.mayWrite)) return;
      saveToLibrary = true;
      if (ready) sendConfig();
    },
    () => undefined,
  );
  const withVars = (snapshot: NonNullable<Edit['snapshot']>) =>
    withFileFindings(
      (vars ? vars.snapshot(snapshot as never) : snapshot) as Snapshot,
      repoFiles,
    ) as unknown;
  const show = (snapshot: Edit['snapshot']) => {
    if (!snapshot) return;
    latest = snapshot;
    titles = new Map((snapshot.doc?.nodes ?? []).map((n) => [n.id, n.title]));
    if (ready) {
      send({ type: 'snapshot', snapshot: withVars(snapshot) } as unknown as HostMessage);
      revealOnce();
      showScenarios();
    }
  };

  /** What the draft's stream says, by the event's name. */
  const on: Record<string, (data: unknown) => void> = {};
  on.draft = (data) => {
    const first = data as {
      draft?: { project: string; file: string; baseCommit: string };
      snapshot: Edit['snapshot'];
    };
    const d = first.draft;
    if (d && !vars) {
      vars = repoVars({
        project: d.project,
        commit: d.baseCommit,
        inventory: async () => {
          const r = await json(
            'GET',
            `/api/v2/projects/${encodeURIComponent(d.project)}/operations`,
          );
          return r.ok && Array.isArray(r.data) ? flowInventory(r.data, d.file) : '';
        },
        // A snapshot it sends once the index is in keeps the file warnings.
        send: (m) => send(withFiles(m)),
      });
      void json(
        'GET',
        `/api/v2/projects/${encodeURIComponent(d.project)}/scenarios?path=${encodeURIComponent(d.file)}&commit=${encodeURIComponent(d.baseCommit)}&text=true`,
      ).then(
        (r) => {
          if (!r.ok) return;
          scenarios = r.data as unknown as FlowScenarios;
          showScenarios();
        },
        () => undefined,
      );
      // Someone with a grant on some flows only may not list the files: no warnings then.
      void json('GET', `/api/v2/projects/${encodeURIComponent(d.project)}/files`).then(
        (r) => {
          const files = (r.data?.files ?? []) as { path?: unknown }[];
          if (!r.ok || !Array.isArray(files)) return;
          repoFiles = new Set(files.flatMap((f) => (typeof f.path === 'string' ? [f.path] : [])));
          if (ready && latest)
            send({ type: 'snapshot', snapshot: withVars(latest) } as unknown as HostMessage);
        },
        () => undefined,
      );
      void projectKeys(d.project).then((k) => {
        keys = k;
      });
      void json(
        'GET',
        `/api/v2/projects/${encodeURIComponent(d.project)}/approvers?path=${encodeURIComponent(d.file)}`,
      ).then((r) => {
        if (!r.ok || !Array.isArray(r.data?.approvers)) return;
        implied = (r.data.approvers as unknown[]).filter((a): a is string => typeof a === 'string');
        if (ready) sendConfig();
      });
    }
    show(first.snapshot);
    tellPage({ type: 'afs-draft-changed', changed: !!(first as { changed?: boolean }).changed });
  };
  on.edit = (data) => {
    const edit = data as Edit;
    const before = titles;
    show(edit.snapshot);
    if (edit.changed !== undefined) tellPage({ type: 'afs-draft-changed', changed: edit.changed });
    if (edit.by && edit.by.login !== me) {
      const steps = (edit.nodes ?? []).map(
        (id) => titles.get(id) ?? before.get(id) ?? 'a removed step',
      );
      tellPage({
        type: 'afs-draft-edit',
        by: edit.by.name,
        steps,
        what: editWords({ ...edit, steps }),
      });
    }
  };
  on.people = (data) =>
    tellPage({
      type: 'afs-draft-people',
      people: data as Extract<DraftNotice, { type: 'afs-draft-people' }>['people'],
    });
  // AFS-136: someone is about to save: what is being typed here is sent first (leaving a field
  // commits it), and the page says so. AFS-149: the same person's other tab too (the server tells
  // every page but the saver's), and the server hears once it is sent, so it waits no longer.
  on.saving = (data) => {
    const news = data as {
      by?: { login: string; name: string };
      flush?: string;
      stream?: string;
      what?: 'discard';
    };
    if (!news.by) return;
    const { name, login } = news.by;
    const typing = typingIn();
    const held = !!typed?.length;
    typing?.blur();
    const tell = (sent: boolean, left = {}) =>
      tellPage({
        type: 'afs-draft-saving',
        by: name,
        sent,
        ...left,
        mine: login === me,
        ...(news.what ? { what: news.what } : {}),
      });
    // AFD-505: a designer that names its unsaved fields is believed once they were sent, not
    // before: one may be refused.
    if (typed) tell(false);
    else tell(!!typing);
    void (async () => {
      await nextTask();
      await Promise.allSettled([...sending]);
      if (held)
        void allSent().then(() => {
          if (!over) tell(!typed?.length, heldFields());
        });
      if (news.flush && news.stream)
        await json('POST', `${base}/flushed`, { flush: news.flush, stream: news.stream }).catch(
          () => undefined,
        );
    })();
  };
  /** AFD-505: the fields sent were answered, or a while went by. */
  const allSent = async () => {
    const start = Date.now();
    const wait = () => new Promise((resolve) => setTimeout(resolve, 50));
    // A field just left says so a moment later.
    while (typed?.length && Date.now() - start < 400) await wait();
    while (typed?.some((t) => t.state === 'saving') && Date.now() - start < 12_000) await wait();
  };
  on.saved = (data) => {
    const news = data as {
      commit?: string;
      by?: { login: string; name: string };
      coAuthors?: string[];
    };
    ended();
    tellPage({
      type: 'afs-draft-saved',
      commit: news.commit,
      by: news.by?.name,
      mine: news.by?.login === me,
      coAuthors: news.coAuthors ?? [],
      unsent: typed ? typed.length > 0 : !!typingIn(),
      ...heldFields(),
    });
  };
  on.discarded = (data) => {
    const news = data as {
      by?: { login: string; name: string };
      tab?: string;
    };
    ended();
    // AFS-232: the page whose Discard it was says its own words, whatever the same person's other
    // sessions say.
    tellPage({
      type: 'afs-draft-gone',
      by: news.by?.name,
      mine: news.by?.login === me,
      ...(news.tab && news.tab === tab ? { here: true } : {}),
      ...heldFields(),
    });
  };

  /** The catalog's state, again every 10 seconds while the image's docs are first read. */
  let watching: ReturnType<typeof setTimeout> | undefined;
  const catalogStatus = async (): Promise<void> => {
    const r = await json('POST', `${base}/catalog`, { request: { op: 'status' } }).catch(
      () => undefined,
    );
    const status = r?.data?.status as { state?: string } | undefined;
    if (!status) return;
    send({ type: 'catalogStatus', status } as HostMessage);
    clearTimeout(watching);
    if (status.state === 'loading') watching = setTimeout(() => void catalogStatus(), 10_000);
  };

  // "I am here", now and every 20 seconds while the page is open. AFS-186: not once the draft
  // ended (saved, discarded, gone: a 404), which would only fail.
  let over = false;
  /** AFS-483: the draft ended while its stream was not open: nobody said how. */
  const endedAway = () => {
    if (over) return;
    ended();
    tellPage({ type: 'afs-draft-gone', away: true });
  };
  const here = () => {
    if (over) return;
    void json('POST', `${base}/here`, { tab })
      .then((r) => {
        if (r.status === 404) {
          if (events.steady) ended();
          else endedAway();
        } else if (isRefusal(r.status)) events.refuse(refusalOf(r.status));
      })
      .catch(() => undefined);
  };
  here();
  const beat = setInterval(here, 20_000);
  // AFS-209: the server forgets a tab whose stream ended; a stream that comes back says so again.
  let streamed = false;
  const events = new LiveStream({
    url: () => `${base}/events?tab=${encodeURIComponent(tab)}`,
    first: true,
    on,
    opened: () => {
      if (streamed) here();
      streamed = true;
    },
    // AFS-483: another tab's stream takes its place. A save by someone else cannot ask this tab
    // for its typing then: it is sent now, and this person still counts as in the draft.
    yields: () => typingIn()?.blur(),
    left: here,
    gone: endedAway,
    // AFS-461: the draft goes on without this person.
    refused: () => ended(),
  });
  function ended() {
    over = true;
    clearInterval(beat);
    events.close();
  }

  // AFS-166: on a page of its own the draft has no Save: Ctrl+S says where it is (viewer.ts keeps
  // the browser's dialog away; in a frame, the flow's page saves).
  window.addEventListener('keydown', (e) => {
    if (window.parent !== window || !isSaveKey(e) || e.repeat) return;
    notify("Save the draft on the flow's page: Save there makes the commit.", 'info');
  });

  // Ctrl+Z: the person's own last edit, taken back; Ctrl+Shift+Z or Ctrl+Y (AFS-172): brought back
  // again. Not in a field being typed in, which has its own.
  window.addEventListener('keydown', (e) => {
    const key = redoOrUndo(e);
    if (!key) return;
    if (typingInField(e)) return;
    e.preventDefault();
    if (key === 'redo') {
      void json('POST', `${base}/redo`).then((r) => {
        if (!r.ok || r.data?.nothing)
          return notify(String(r.data?.message ?? 'Nothing to redo'), 'info');
        notify(redoWords(r.data ?? {}), 'info');
      });
      return;
    }
    void json('POST', `${base}/undo`).then((r) => {
      if (!r.ok || r.data?.nothing)
        return notify(String(r.data?.message ?? 'Nothing to undo'), 'info');
      tellPage({ type: 'afs-draft-undone' });
      // AFS-136: what was taken back, said each time; AFS-151: a start from a sample or an import
      // is one thing taken back; AFS-186: a note's text is named, not called a move.
      const stays = r.data?.formatStays
        ? ". The flow's newer format stays: the flow was changed since"
        : '';
      notify(`${redoWords(r.data ?? {}, true)}${stays}`, 'info');
    });
  });

  window.addEventListener('message', (event) => {
    if (event.origin !== window.location.origin || event.source !== window.parent) return;
    const said = event.data as { type?: string; may?: unknown; why?: unknown } | null;
    if (said?.type !== 'afs-draft-check') return;
    const next = {
      may: said.may === true,
      ...(typeof said.why === 'string' ? { why: said.why } : {}),
    };
    if (next.may === check.may && next.why === check.why) return;
    check = next;
    if (ready) sendConfig();
  });

  const designer = mount(root, {
    ...pageColours(), // AFS-270, as on the view (viewer.ts)
    theme: options.theme,
    transport: {
      hostName: 'Ansible Flow Server',
      post(message: WebviewMessage) {
        // AFS-202: typed loosely, so this builds against a designer that does not send it.
        const asked = message as unknown as { type: string; node?: string };
        if (asked.type === 'saveToLibrary') {
          if (saveToLibrary && asked.node)
            tellPage({ type: 'afs-draft-save-to-library', node: asked.node });
          return;
        }
        // AFD-602: loosely too: a newer designer's Check run.
        if (asked.type === 'checkDraft') {
          if (check.may) tellPage({ type: 'afs-check-draft' });
          return;
        }
        // AFD-505: loosely too: the pinned designer may not know it.
        if (asked.type === 'unsavedText') {
          const said = (message as unknown as { texts?: unknown }).texts;
          if (!Array.isArray(said)) return;
          typed = (said as { field: string; node?: string; state: UnsavedText['state'] }[]).map(
            ({ field, node, state }) => {
              const step = node && titles.get(node);
              return { field, ...(step ? { step } : {}), state };
            },
          );
          tellPage({ type: 'afs-draft-typing', texts: typed });
          return;
        }
        switch (message.type) {
          case 'ready':
            ready = true;
            sendConfig();
            tellPage({ type: 'afs-draft-ready' });
            if (latest) {
              send({ type: 'snapshot', snapshot: withVars(latest) } as unknown as HostMessage);
              revealOnce();
              showScenarios();
            }
            void catalogStatus();
            return;
          case 'catalog': {
            const reqId = message.reqId;
            void json('POST', `${base}/catalog`, { request: message.request }).then((r) => {
              if (r.status === 202 || !r.ok) {
                const status = r.data?.status as { message?: string } | undefined;
                send({
                  type: 'catalogReply',
                  reqId,
                  ok: false,
                  error: status?.message ?? String(r.data?.message ?? 'The catalog is not ready'),
                } as HostMessage);
                if (status) void catalogStatus();
                return;
              }
              send({
                type: 'catalogReply',
                reqId,
                ok: true,
                result: (r.data?.result ?? r.data?.status) as never,
              } as HostMessage);
            });
            return;
          }
          case 'command': {
            const reqId = message.reqId;
            const post = () => json('POST', `${base}/commands`, { command: message.command });
            const going = sending.size ? lastCommand.then(post, post) : post();
            lastCommand = going;
            sending.add(going);
            void going.finally(() => sending.delete(going)).catch(() => undefined);
            void going.then(
              (r) => {
                if (r.ok && message.command.kind === 'pasteNodes') {
                  const notes = (r.data?.notes as string[] | undefined) ?? [];
                  // On the page around: a message on the canvas goes in 4 s, too soon to read these.
                  tellPage({ type: 'afs-draft-pasted', notes });
                  if (notes.length && window.parent === window) notify(notes.join(' '), 'info');
                }
                send({
                  type: 'ack',
                  reqId,
                  ok: r.ok,
                  ...(r.ok
                    ? {
                        ...(r.data?.created ? { created: r.data.created as string } : {}),
                        ...(r.data?.pasted ? { pasted: r.data.pasted as string[] } : {}),
                      }
                    : { error: String(r.data?.message ?? answerWords(r.status)) }),
                } as HostMessage);
              },
              () => send({ type: 'ack', reqId, ok: false, error: 'The server does not answer' }),
            );
            return;
          }
          case 'tidyUp':
            void json('POST', `${base}/tidy`, message.level ? { level: message.level } : {}).then(
              (r) => {
                if (!r.ok) notify(String(r.data?.message ?? 'Not laid out'));
              },
            );
            return;
          case 'openLink':
            // AFS-119: a web link of the flow (a note's link) in a new tab, never in this frame.
            openWebLink(message.url);
            return;
          case 'openCode':
            // AFS-183: where a value is defined: the Files tab at that line, in a new tab.
            openCodeIn(keys, message.path, message.line, (file, line) =>
              notify(
                `Open ${file}${line ? ` at line ${line}` : ''} on the project's Files tab.`,
                'info',
              ),
            );
            return;
          case 'startFrom':
            if (message.what === 'tour')
              openWebLink(new URL(GET_STARTED, window.location.origin).href);
            else tellPage({ type: 'afs-draft-start-from', what: message.what });
            return;
          case 'expandRole':
            // AFS-390: the canvas waits for no answer: the server reads the role (or playbook) and edits the
            // draft, which comes back as the next snapshot; what the importer noted is said here.
            void json('POST', `${base}/expand-role`, { node: asked.node }).then(
              (r) => {
                if (!r.ok) return notify(String(r.data?.message ?? answerWords(r.status)));
                const notes = (r.data?.notes as string[] | undefined) ?? [];
                if (notes.length) notify(notes.join(' '), 'info');
              },
              () => notify('The server does not answer'),
            );
            return;
          case 'openRole':
            // AFS-404: the server finds the role's folder; the page opens the role's own draft.
            void json('POST', `${base}/open-role`, { node: asked.node }).then(
              (r) => {
                const path = r.data?.path;
                if (!r.ok || typeof path !== 'string')
                  return notify(String(r.data?.message ?? answerWords(r.status)));
                tellPage({ type: 'afs-draft-open-role', path });
              },
              () => notify('The server does not answer'),
            );
            return;
          case 'insertShared':
            tellPage({
              type: 'afs-draft-insert-shared',
              level: message.level,
              ...(message.at ? { at: message.at } : {}),
            });
            return;
          case 'run':
          case 'launchRun':
            notify('Save the draft first: runs take the flow from the branch.', 'info');
            return;
          case 'runScenarios':
            // AFS-359 R1E4-1: a designer that shows Verify anyway is told why nothing is checked.
            notify('Save the draft first: scenarios are checked at the commits saved.', 'info');
            return;
          case 'sync':
            send(NO_CODE_SYNC);
            return;
          case 'generate':
            // AFS-369 R3E4-2: a designer that still shows Generate Code is answered, not ignored.
            notify(NO_CODE_GENERATE, 'info');
            return;
          default:
            if ('reqId' in message && typeof message.reqId === 'number')
              send({
                type: 'ack',
                reqId: message.reqId,
                ok: false,
                error: 'Not available while editing in the pages',
              });
        }
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getState() {
        try {
          return JSON.parse(window.localStorage.getItem(options.stateKey) ?? 'null') ?? undefined;
        } catch {
          return undefined;
        }
      },
      setState(state) {
        try {
          window.localStorage.setItem(options.stateKey, JSON.stringify(state));
        } catch {
          // Not kept.
        }
      },
    },
  });
  followPageColours(designer);
}

/**
 * AFS-365 R2E4-3: Code mode's Re-sync from Git compiles the repository in an Ansible environment,
 * which VS Code does on the person's machine; the pages have nothing to compile it with. The answer
 * says so in the Code panel (the designer shows a sync error there) instead of nothing at all.
 */
export const NO_CODE_SYNC: HostMessage = {
  type: 'sync',
  state: 'error',
  error:
    'Re-sync from Git runs in VS Code: open the flow there to compare the design with the code. The server does not compile code.',
};

/** AFS-369 R3E4-2: Generate Code writes generated/ in VS Code; the pages keep no such files. */
export const NO_CODE_GENERATE =
  'Generate Code runs in VS Code: open the flow there to write its playbooks. The server does not keep generated code.';

/** AFS-119: a web link the designer asks to open, in a new tab; anything else is ignored. */
export function openWebLink(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (parsed.protocol === 'https:' || parsed.protocol === 'http:')
    window.open(parsed.href, '_blank', 'noopener,noreferrer');
}
