// Home (AFS-64), an inbox since AFS-212 (ADR-0039 §9, §10): the day in one sentence and four
// numbers, what needs this person with what they may do about it, what runs now, what they may
// launch again and the latest runs. It spans every workspace they may see (it does not follow the
// menu's workspace); `?workspace=<key>` narrows it to one.
// AFS-85: and what this person launched lately, one step from launching it again.

import { Fragment, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { lostWords, newestWords } from '../server/projects/lostTypes';
import { launchesAny, useMyAccess } from './access';
import { api, type InboxItem, type InboxVerb, type Run, type User, type Workspace } from './api';
import { launchAddress } from './launch';
import { ROLE_FOLDER, roleEditAddress } from './roleEdit';
import { Link, useSearch } from './router';
import { ModeBadge, RunList, StateGlyph } from './runs';
import { ago, Loading, PageHead, span, useFocusLanding, useLoad, WorkspaceFilter } from './ui';

const greeting = (hour: number) =>
  hour < 5
    ? 'Good evening'
    : hour < 12
      ? 'Good morning'
      : hour < 18
        ? 'Good afternoon'
        : 'Good evening';

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** How many configurations "Launch again" offers, and runs "Running now" lists. */
const AGAIN = 5;
const RUNNING = 5;
/** AFS-305: how long Undo stays after Mark read. */
const UNDO_MS = 10_000;

/** The start of this person's day, by their clock: the day's numbers count from it. */
export const midnight = () => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
};

interface ProjectAt {
  id: string;
  key: string;
  name: string;
  workspace: { key: string; name: string };
}

/** Every project of the workspaces this person sees, with its workspace: runs name only ids. */
async function projectsOf(workspaces: Workspace[]): Promise<ProjectAt[]> {
  return (
    await Promise.all(
      workspaces.map((w) =>
        api.projects(w.key).then(
          (list) =>
            list.map((p) => ({
              id: p.id,
              key: p.key,
              name: p.name,
              workspace: { key: w.key, name: w.name },
            })),
          () => [],
        ),
      ),
    )
  ).flat();
}

interface Again {
  to: string;
  name: string;
  flow: string;
  workspace: string;
  /** AFS-366 (R3E1-2): configurations of one name in two projects are told apart by it. */
  project: string;
  mode: string;
  at: string;
}

/**
 * The operations of these runs, with their addresses. A configuration that is gone
 * since, or whose project this person no longer sees, is left out.
 */
async function launchAgain(runs: Run[], projects: ProjectAt[]): Promise<Again[]> {
  if (!runs.length) return [];
  const configs = new Map<string, Promise<{ id: string; name: string; flowGone?: string }[]>>();
  const configsOf = (project: string) => {
    let asked = configs.get(project);
    if (!asked) {
      asked = api.launchConfigs(project).catch(() => []);
      configs.set(project, asked);
    }
    return asked;
  };
  const rows = await Promise.all(
    runs.map(async (run): Promise<Again | undefined> => {
      const project = projects.find((p) => p.id === run.project);
      if (!project || !run.operation) return undefined;
      const config = (await configsOf(project.id)).find((c) => c.id === run.operation?.id);
      // AFS-187: a configuration whose flow is gone cannot be launched again.
      if (!config || config.flowGone) return undefined;
      return {
        to: launchAddress(project.workspace.key, project.key, config.id),
        name: config.name,
        flow: run.flow.name,
        workspace: project.workspace.name,
        project: project.name,
        mode: run.mode,
        at: run.startedAt ?? run.createdAt,
      };
    }),
  );
  return rows.filter((r): r is Again => !!r).slice(0, AGAIN);
}

/** "12 min": how long until `at`, never less than nothing. */
const until = (at: string) => {
  const minutes = Math.max(0, Math.round((Date.parse(at) - Date.now()) / 60_000));
  return minutes >= 120 ? `${Math.round(minutes / 60)} h` : `${minutes} min`;
};

/** Where an item's run opens: its page, or an action's progress for who only runs the action. */
export const runAddress = (run: NonNullable<InboxItem['run']>) =>
  run.asRunner
    ? `/operations/runs/${encodeURIComponent(run.id)}`
    : `/runs/${encodeURIComponent(run.id)}`;

const draftAddress = (item: InboxItem) =>
  item.workspace && item.project && item.draft
    ? // AFS-404: a role's draft has a page of its own (its file is the role's folder).
      ROLE_FOLDER.test(item.draft.file)
      ? roleEditAddress(item.workspace.key, item.project.key, item.draft.file)
      : `/w/${item.workspace.key}/${item.project.key}/flow/${item.draft.file}?edit=1`
    : '/';

/** The item's shape: a run's state where it is about a run. */
function KindGlyph({ item }: { item: InboxItem }) {
  if (item.kind === 'approval' || item.kind === 'request') return <StateGlyph state="waiting" />;
  if (item.kind === 'paused') return <StateGlyph state="paused" />;
  if (item.kind === 'failed') return <StateGlyph state={item.failure?.lost ? 'lost' : 'failed'} />;
  // AFS-332: out of contact has the run's own shape; hosts changed twice are a failure's.
  if (item.kind === 'contact') return <StateGlyph state="out-of-contact" />;
  if (item.kind === 'twice') return <StateGlyph state="failed" />;
  // AFS-426: a failed read of an inventory is a failure.
  if (['inventory', 'not-launched', 'commits-lost'].includes(item.kind))
    return <StateGlyph state="failed" />;
  // A draft: a pen; the certificate: a padlock.
  return (
    <svg
      className="state-glyph"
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
      {item.kind === 'draft' ? (
        <path d="M3 13l1-3.5 6.5-6.5 2.5 2.5-6.5 6.5zM9.5 4l2.5 2.5" />
      ) : (
        <path d="M4.5 7.5h7v6h-7zM6 7.5V5.5a2 2 0 0 1 4 0v2" />
      )}
    </svg>
  );
}

/** What the item is, in a line, and the facts under it (its workspace first). */
function itemWords(item: InboxItem): { what: ReactNode; facts: string[] } {
  const run = item.run;
  const named = run ? `${run.flow.name} #${run.number}` : '';
  const place = item.workspace?.name ?? 'This server';
  switch (item.kind) {
    case 'approval':
      return {
        what: (
          <>
            <strong>{item.approval?.step}</strong> · {named}
          </>
        ),
        facts: [
          place,
          `launched by ${item.approval?.requestedBy}`,
          `${run?.mode === 'check' ? 'check' : 'real'} run`,
          `waiting ${span(item.since)}`,
        ],
      };
    case 'request':
      return {
        what: (
          <>
            <strong>{named}</strong> waits for a decision
          </>
        ),
        facts: [
          place,
          item.approval?.deciders?.length
            ? `by ${item.approval.deciders.join(' or ')}`
            : `at ${item.approval?.step || 'its approval'}`,
          `for ${span(item.since)}`,
        ],
      };
    case 'paused':
      return {
        what: (
          <>
            <strong>{named}</strong> is paused {item.pause?.after ? 'after' : 'before'}{' '}
            {item.pause?.before}
          </>
        ),
        facts: [
          place,
          run?.debug ? 'debug run' : 'step by step',
          ...(item.pause?.stopsAt ? [`stops by itself in ${until(item.pause.stopsAt)}`] : []),
        ],
      };
    case 'failed':
      return {
        what: (
          <>
            <strong>{named}</strong> {item.failure?.lost ? 'was lost' : 'failed'}
          </>
        ),
        facts: [
          place,
          // AFS-332: a lost run: its worker, and the hosts that may be part-way through a step.
          ...(item.failure?.worker ? [`on ${item.failure.worker}`] : []),
          ...(item.failure?.partWay?.length
            ? [
                `${plural(item.failure.partWay.length, 'host', 'hosts')} part-way: ${item.failure.partWay.slice(0, 3).join(', ')}${item.failure.partWay.length > 3 ? ' and more' : ''}`,
              ]
            : []),
          ...(item.failure?.later ? ['a later run was made'] : []),
          ...(item.failure?.hosts?.failed
            ? [`${plural(item.failure.hosts.failed, 'host', 'hosts')} failed`]
            : []),
          ...(item.failure?.error ? [item.failure.error] : []),
          ago(item.since),
        ],
      };
    case 'contact':
      return {
        what: (
          <>
            <strong>{named}</strong> is out of contact
          </>
        ),
        facts: [
          place,
          `${item.contact?.worker || 'its worker'} last heard ${ago(item.since)}`,
          'may still be running',
        ],
      };
    case 'twice':
      return {
        what: (
          <>
            <strong>{named}</strong> and{' '}
            {(item.twice?.runs ?? []).map((r) => `#${r.number}`).join(', ')} both changed{' '}
            {plural(item.twice?.hosts.length ?? 0, 'host', 'hosts')}
          </>
        ),
        facts: [
          place,
          `${item.twice?.hosts.slice(0, 3).join(', ')}${(item.twice?.hosts.length ?? 0) > 3 ? ' and more' : ''}`,
          'check these devices',
        ],
      };
    case 'not-launched': {
      const n = item.notLaunched;
      return {
        what: (
          <>
            <strong>{n?.name}</strong> {n?.off ? 'is turned off' : 'did not run'}
          </>
        ),
        facts: [
          place,
          `${n?.by === 'link' ? 'signed link' : 'schedule'} of ${n?.operation.name}`,
          n?.why ?? '',
          (n?.times ?? 1) > 1
            ? `refused ${n?.times} times, first ${ago(item.since)}`
            : ago(item.since),
        ],
      };
    }
    case 'commits-lost': {
      const l = item.commitsLost;
      return {
        what: (
          <>
            <strong>{item.project?.name}</strong>: {l ? lostWords(l) : item.title}
          </>
        ),
        facts: [
          place,
          ...(l ? [newestWords(l)] : []),
          ...(l?.runs && l.to ? ['schedules start no real run until somebody has read it'] : []),
          ago(item.since),
        ],
      };
    }
    case 'draft':
      return {
        what: (
          <>
            <strong>Your draft of {item.draft?.flow}</strong> is not saved
          </>
        ),
        facts: [
          place,
          ...(item.draft?.behind ? ['the flow changed since it began'] : []),
          ...(item.draft?.others.length ? [`${item.draft.others.join(', ')} edited it too`] : []),
          `last changed ${ago(item.since)}`,
        ],
      };
    default:
      return {
        what: <strong>{item.title}</strong>,
        facts: [
          place,
          ...(item.certificate?.names.slice(0, 1) ?? []),
          // AFS-200: why a setting saved for the restart was refused.
          ...(item.setting?.refused.map((r) => `${r.label}: ${r.why}`) ?? []),
          // AFS-426: why the read failed, and what launches use meanwhile.
          ...(item.inventory
            ? [
                item.inventory.error,
                item.inventory.lastGood
                  ? `launches use its answer of ${ago(item.inventory.lastGood)}`
                  : 'it has no good answer yet: launches with it are refused',
              ]
            : []),
        ],
      };
  }
}

const VERB_WORDS: Record<InboxVerb, string> = {
  review: 'Review',
  open: 'Open',
  step: 'Step',
  continue: 'Continue',
  runAgain: 'Run again',
  openDraft: 'Open draft',
  replace: 'Replace',
};

/** AFS-575: what the inbox does not list, by kind, and the page that has them (drafts have none). */
const UNLISTED: Record<InboxItem['kind'], { one: string; many: string; to?: string }> = {
  approval: { one: 'newer approval', many: 'newer approvals', to: '/approvals' },
  request: { one: 'newer run', many: 'newer runs', to: '/runs?state=waiting' },
  paused: { one: 'newer paused run', many: 'newer paused runs', to: '/runs?state=paused' },
  contact: {
    one: 'newer run out of contact',
    many: 'newer runs out of contact',
    to: '/runs?state=out-of-contact',
  },
  failed: {
    one: 'older failed or lost run',
    many: 'older failed or lost runs',
    to: '/runs?state=failed',
  },
  twice: { one: 'older note of hosts changed twice', many: 'older notes of hosts changed twice' },
  'not-launched': {
    one: 'older schedule or link that did not run',
    many: 'older schedules and links that did not run',
  },
  'commits-lost': {
    one: 'older notice of commits gone from a source',
    many: 'older notices of commits gone from a source',
  },
  inventory: { one: 'older inventory not read', many: 'older inventories not read' },
  draft: { one: 'older draft', many: 'older drafts' },
  certificate: { one: 'certificate notice', many: 'certificate notices' },
  setting: { one: 'refused setting', many: 'refused settings' },
};
const UNLISTED_NEEDS = (Object.keys(UNLISTED) as InboxItem['kind'][]).filter(
  (k) => k !== 'request',
);

function NotListed({
  unlisted,
  kinds,
}: {
  unlisted: Partial<Record<InboxItem['kind'], number>> | undefined;
  kinds: InboxItem['kind'][];
}) {
  const left = kinds.filter((k) => unlisted?.[k]);
  if (!left.length) return null;
  return (
    <p className="muted" role="note">
      Not listed here:{' '}
      {left.map((k, i) => {
        const { one, many, to } = UNLISTED[k];
        const words = `${unlisted?.[k]} ${unlisted?.[k] === 1 ? one : many}`;
        return (
          <Fragment key={k}>
            {i ? ', ' : ''}
            {to ? <Link to={to}>{words}</Link> : words}
          </Fragment>
        );
      })}
      . They come up as those above are done.
    </p>
  );
}

/** AFS-299: items that wait for no one: they may be marked read. */
export const readable = (item: InboxItem) =>
  item.kind === 'failed' ||
  item.kind === 'draft' ||
  item.kind === 'certificate' ||
  item.kind === 'not-launched' ||
  item.kind === 'twice';
const pickKey = (item: InboxItem) => `${item.kind} ${item.id}`;

function InboxRow({
  item,
  onDone,
  onRefused,
  onGone,
  pick,
}: {
  item: InboxItem;
  onDone: () => void;
  /** Step or Continue was refused: what the row shows may be old. */
  onRefused?: () => void;
  /**
   * AFS-363 (R2E1-2): the row left the list while it held the keyboard's focus (Continue ran the
   * run to its end, seconds later): the focus goes on, not to the page's body.
   */
  onGone?: () => void;
  /** AFS-299: the row's checkbox, for an item that may be marked read; absent: none. */
  pick?: { on: boolean; set(on: boolean): void } | undefined;
}) {
  const [busy, setBusy] = useState<'step' | 'continue'>();
  const [error, setError] = useState<string>();
  const row = useRef<HTMLLIElement>(null);
  const gone = useRef(onGone);
  gone.current = onGone;
  // Whether the focus is in the row, kept as it moves: a removed control may take it without a
  // blur, and the row may be read only once it is out of the page.
  const held = useRef(false);
  useLayoutEffect(
    () => () => {
      if (held.current || row.current?.contains(document.activeElement)) gone.current?.();
    },
    [],
  );
  const { what, facts } = itemWords(item);
  const run = item.run;
  // AFS-356 (R1E1-2): the run takes some seconds to move on: the row stays busy until it says
  // something new (or 15 s pass), instead of showing the old step as if nothing was asked.
  const said = `${what} ${facts.join(' ')}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new reading of the item ends the wait
  useEffect(() => setBusy(undefined), [said]);
  useEffect(() => {
    if (!busy) return;
    const done = setTimeout(() => setBusy(undefined), 15_000);
    return () => clearTimeout(done);
  }, [busy]);
  // The visible word first, then what it is about: a list of "Open" buttons says which is which.
  const about = run ? `${run.flow.name} #${run.number}` : (item.draft?.flow ?? item.title);
  const pause = item.pause?.id;
  const step = async (command: 'step' | 'continue') => {
    if (!run || busy) return;
    setBusy(command);
    setError(undefined);
    try {
      await api.stepRun(run.id, { command, ...(pause ? { pause } : {}) });
      onDone();
    } catch (e) {
      setError((e as Error).message);
      setBusy(undefined);
      // Refused as the run waits elsewhere by now: the list is read again, to show where.
      onRefused?.();
    }
  };
  const verb = (v: InboxVerb, main: boolean) => {
    const label = `${VERB_WORDS[v]}: ${about}`;
    const className = main ? 'button primary' : 'button';
    if (v === 'step' || v === 'continue')
      return (
        // aria-disabled, not disabled: the pressed button keeps the keyboard's focus.
        <button
          key={v}
          type="button"
          className={main ? 'primary' : undefined}
          aria-disabled={busy ? true : undefined}
          aria-busy={busy === v ? true : undefined}
          aria-label={label}
          onClick={() => void step(v)}
        >
          {busy === v ? (v === 'step' ? 'Stepping…' : 'Continuing…') : VERB_WORDS[v]}
        </button>
      );
    const to =
      v === 'openDraft'
        ? draftAddress(item)
        : v === 'replace'
          ? '/admin/certificate'
          : item.kind === 'setting'
            ? '/admin/settings'
            : item.inventory && item.workspace
              ? `/w/${item.workspace.key}/inventories/${item.inventory.id}`
              : item.notLaunched && item.workspace && item.project
                ? `/w/${item.workspace.key}/${item.project.key}/launch/${item.notLaunched.operation.id}/${item.notLaunched.by === 'schedule' ? 'schedules' : 'settings'}`
                : item.commitsLost && item.workspace && item.project
                  ? `/w/${item.workspace.key}/${item.project.key}`
                  : run
                    ? // Run again opens the run's own Run again menu: its choices and questions live there.
                      `${runAddress(run)}${v === 'runAgain' ? '?again=1' : ''}`
                    : '/';
    return (
      <Link key={v} to={to} className={className} aria-label={label}>
        {VERB_WORDS[v]}
      </Link>
    );
  };
  // An approval's Review is the main thing to do; one's own run waiting for others is only said.
  const verbs =
    item.kind === 'paused'
      ? // Step and Continue answer the pause this row shows: with none known, its page is opened.
        (['continue', 'step', 'open'] as InboxVerb[]).filter(
          (v) => item.verbs.includes(v) && (pause || v === 'open'),
        )
      : item.verbs;
  return (
    <li
      data-kind={item.kind}
      ref={row}
      onFocus={() => {
        held.current = true;
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) held.current = false;
      }}
    >
      {pick !== undefined && (
        <span className="inbox-pick">
          {readable(item) && (
            <input
              type="checkbox"
              checked={pick.on}
              aria-label={item.title}
              onChange={(e) => pick.set(e.target.checked)}
            />
          )}
        </span>
      )}
      <span className="inbox-glyph" data-kind={item.kind}>
        <KindGlyph item={item} />
      </span>
      <span className="inbox-what">
        <span className="inbox-title">{what}</span>
        <span className="inbox-facts">{facts.join(' · ')}</span>
        {error && (
          <span className="bad-text" role="alert">
            {error}
          </span>
        )}
      </span>
      <span className="inbox-verbs">
        {verbs.map((v, i) => verb(v, i === 0 && item.kind !== 'request'))}
      </span>
    </li>
  );
}

/**
 * AFS-307: below this width of the page the inbox is one column, as the container query in
 * styles.css draws it (`max-width: 787px`).
 */
const ONE_COLUMN = 788;

/** AFS-307: whether the inbox page is one column wide; false until it is measured. */
function useOneColumn(page: HTMLElement | null): boolean {
  const [one, setOne] = useState(false);
  useEffect(() => {
    if (!page) return;
    const check = () => {
      const width = page.clientWidth;
      if (width) setOne(width < ONE_COLUMN);
    };
    check();
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(check);
    watch.observe(page);
    return () => watch.disconnect();
  }, [page]);
  return one;
}

export function Home({ me }: { me: User }) {
  const [page, setPage] = useState<HTMLDivElement | null>(null);
  const oneColumn = useOneColumn(page);
  const chosen = new URLSearchParams(useSearch()).get('workspace') ?? undefined;
  const inbox = useLoad(() => api.inbox(midnight(), chosen), [chosen]);
  const runs = useLoad(() => api.runs({ limit: 100 }), []);
  const workspaces = useLoad(api.workspaces, []);
  const projects = useLoad(() => projectsOf(workspaces.data ?? []), [workspaces.data]);
  const myAccess = useMyAccess();
  // Runs end and approvals arrive while the page is open: it looks again now and then.
  useEffect(() => {
    const timer = setInterval(() => {
      inbox.poll();
      runs.poll();
    }, 15_000);
    return () => clearInterval(timer);
  }, [inbox.poll, runs.poll]);

  const at = new Map((projects.data ?? []).map((p) => [p.id, p]));
  // The runs of the workspace asked for; all of them otherwise. Until the projects are read, a
  // run's workspace is not known: none is left out for that.
  const here = (runs.data ?? []).filter(
    (r) => !chosen || !projects.data || at.get(r.project)?.workspace.key === chosen,
  );
  const shownWorkspace = workspaces.data?.find((w) => w.key === chosen);

  const box = inbox.data;
  const today = box?.today;
  const needs = box?.items.filter((i) => i.kind !== 'request') ?? [];
  // AFS-299 (ADR-0040 §8): items that wait for no one are picked and marked read together.
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [marking, setMarking] = useState(false);
  const [markError, setMarkError] = useState<string>();
  const canRead = needs.filter(readable);
  const toRead = canRead.filter((i) => picked.has(pickKey(i)));
  const all = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (all.current)
      all.current.indeterminate = toRead.length > 0 && toRead.length < canRead.length;
  });
  const pickOne = (item: InboxItem, on: boolean) => {
    const next = new Set(picked);
    if (on) next.add(pickKey(item));
    else next.delete(pickKey(item));
    setPicked(next);
  };
  // AFS-305: what was marked read, said where the focus goes, with Undo for a while (a stray Space
  // on Mark N read after Select all marked every item read).
  const [marked, setMarked] = useState<{ kind: InboxItem['kind']; id: string }[]>();
  const markedNote = useRef<HTMLParagraphElement>(null);
  // AFS-307: once the note is gone (Undo, or its time is up while it has the focus), the focus
  // goes to the list it was about, not to the page's body.
  const land = useFocusLanding();
  const needsHead = useRef<HTMLHeadingElement>(null);
  const backToList = () =>
    land(
      () =>
        all.current ??
        document.querySelector<HTMLElement>('.inbox-items a, .inbox-items button') ??
        needsHead.current,
    );
  // biome-ignore lint/correctness/useExhaustiveDependencies: backToList only reads refs
  useEffect(() => {
    if (!marked) return;
    markedNote.current?.focus();
    const timer = setTimeout(() => {
      if (markedNote.current?.contains(document.activeElement)) backToList();
      setMarked(undefined);
    }, UNDO_MS);
    return () => clearTimeout(timer);
  }, [marked]);
  const markRead = async () => {
    if (!toRead.length || marking) return;
    setMarking(true);
    setMarkError(undefined);
    try {
      const items = toRead.map((i) => ({ kind: i.kind, id: i.id }));
      await api.markInboxRead(items);
      setPicked(new Set());
      setMarked(items);
      inbox.reload();
    } catch (e) {
      setMarkError((e as Error).message);
    } finally {
      setMarking(false);
    }
  };
  const undoRead = async () => {
    const items = marked;
    if (!items) return;
    setMarked(undefined);
    backToList();
    try {
      await api.markInboxUnread(items);
      inbox.reload();
    } catch (e) {
      setMarkError((e as Error).message);
    }
  };
  const requests = box?.items.filter((i) => i.kind === 'request') ?? [];
  // AFS-249: debug runs are said as debug runs, not "step by step".
  const pausedWords = !today
    ? ''
    : today.pausedDebug === 0
      ? `${today.paused} paused step by step`
      : today.pausedDebug === today.paused
        ? `${plural(today.paused, 'debug run', 'debug runs')} paused`
        : `${today.paused} paused`;
  // AFS-356 (R1E1-7): the runs of the day the count is of (and of the workspace shown), not of
  // every day: count and list agree.
  const dayLink = (state: string) =>
    `/runs?${new URLSearchParams({
      state,
      ...(today?.since ? { since: today.since } : {}),
      ...(shownWorkspace ? { workspace: shownWorkspace.key } : {}),
    }).toString()}`;
  // AFS-208: each count is a link to those runs.
  const counts: [string, ReactNode][] = today
    ? [
        [
          'well',
          <Link key="well" to={dayLink('succeeded')}>{`${today.succeeded} went well`}</Link>,
        ],
        ...(today.failed
          ? [
              [
                'failed',
                <Link key="failed" to={dayLink('failed')}>{`${today.failed} failed`}</Link>,
              ] as [string, ReactNode],
            ]
          : []),
        ...(today.rejected
          ? [
              [
                'rejected',
                <Link
                  key="rejected"
                  to={dayLink('rejected')}
                >{`${today.rejected} not approved`}</Link>,
              ] as [string, ReactNode],
            ]
          : []),
        ...(today.cancelled
          ? [
              [
                'stopped',
                <Link key="stopped" to={dayLink('cancelled')}>{`${today.cancelled} stopped`}</Link>,
              ] as [string, ReactNode],
            ]
          : []),
        // AFS-417: one count of the runs not ended, as the Runs page's Not ended lists them; the
        // ones that wait for someone are named inside it.
        ...(today.going + today.waiting + today.paused
          ? [
              [
                'going',
                <Fragment key="going">
                  <Link
                    to={dayLink('going')}
                  >{`${today.going + today.waiting + today.paused} not ended`}</Link>
                  {today.waiting || today.paused ? ' (' : ''}
                  {today.waiting ? (
                    <Link to={dayLink('waiting')}>
                      {`${today.waiting} ${today.waiting === 1 ? 'waits' : 'wait'} for a decision`}
                    </Link>
                  ) : null}
                  {today.waiting && today.paused ? ', ' : ''}
                  {today.paused ? <Link to={dayLink('paused')}>{pausedWords}</Link> : null}
                  {today.waiting || today.paused ? ')' : ''}
                </Fragment>,
              ] as [string, ReactNode],
            ]
          : []),
      ]
    : [];
  // AFS-208: each count is a link to those runs; the totals live in the stat cards right below.
  const summary =
    box &&
    today &&
    (today.runs ? (
      <>
        Today{shownWorkspace ? ` in ${shownWorkspace.name}` : ''}:{' '}
        {counts.map(([k, c], i) => (
          <Fragment key={k}>
            {i ? ' · ' : ''}
            {c}
          </Fragment>
        ))}
      </>
    ) : shownWorkspace ? (
      `No run yet today in ${shownWorkspace.name}.`
    ) : (
      'No run yet today.'
    ));
  // How long a run has waited for this person: a draft or the certificate does not wait so.
  const oldest = needs
    .filter((i) =>
      ['approval', 'paused', 'failed', 'contact', 'twice', 'not-launched', 'commits-lost'].includes(
        i.kind,
      ),
    )
    .reduce<string | undefined>((o, i) => (!o || i.since < o ? i.since : o), undefined);
  const week = box?.week;
  const runners = box?.runners;
  const first = me.name.split(/\s+/)[0] || me.name;
  // AFS-85: the newest run of each configuration this person launched themselves (a schedule's
  // runs are its owner's, and not launched by hand). A few more than are shown, for the ones
  // that are gone since.
  const started: Run[] = [];
  for (const run of here) {
    if (!run.operation || run.schedule || run.requestedBy.login !== me.login) continue;
    if (started.some((r) => r.operation?.id === run.operation?.id)) continue;
    if (started.push(run) >= AGAIN + 3) break;
  }
  const again = useLoad(
    () => launchAgain(started, projects.data ?? []),
    [started.map((r) => `${r.operation?.id}@${r.id}`).join(' '), projects.data],
  );
  const going = here.filter(
    (r) => r.state === 'queued' || (r.state === 'running' && !r.pausedBefore && !r.pausedAfter),
  );
  const queuedCount = going.filter((r) => r.state === 'queued').length;
  const goingHead =
    queuedCount === 0
      ? 'Running now'
      : queuedCount === going.length
        ? 'Queued now'
        : 'Running and queued';
  const goingWords = [
    going.length - queuedCount ? `${going.length - queuedCount} running` : '',
    queuedCount ? `${queuedCount} queued` : '',
  ]
    .filter(Boolean)
    .join(', ');
  const workspaceOf = (run: Run) => at.get(run.project)?.workspace.name;
  const head = (lead?: ReactNode) => (
    <PageHead
      help="inbox-and-navigation.md"
      title={`${greeting(new Date().getHours())}, ${first}`}
      lead={lead}
    >
      {/* AFS-212: the inbox spans workspaces; this narrows it to one, kept in the address. */}
      <WorkspaceFilter workspaces={workspaces.data ?? []} chosen={chosen} />
    </PageHead>
  );

  // AFS-305: a workspace in the address that is not one of this person's (mistyped, gone): said,
  // not an empty Needs you and "No run yet".
  if (chosen && workspaces.data && !shownWorkspace)
    return (
      <div className="home inbox">
        {head()}
        <p className="notice warn" role="status" data-no-workspace>
          There is no workspace {chosen} that you may see.{' '}
          <Link to={window.location.pathname}>Show every workspace</Link>
        </p>
      </div>
    );

  const needsPart = (
    <>
      <section aria-labelledby="needs">
        <div className="section-head">
          <h2 id="needs" tabIndex={-1} ref={needsHead}>
            Needs you {box && <span className="count">{box.count}</span>}
          </h2>
          {needs.some((i) => i.kind === 'approval') && <Link to="/approvals">All approvals</Link>}
        </div>
        {workspaces.data?.length === 0 ? (
          <p className="empty">
            {me.admin ? (
              <>
                No workspace yet. <Link to="/workspaces">Add the first one.</Link>
              </>
            ) : (
              // AFS-135: the server may have workspaces this person has no access to yet.
              // AFS-152: who to ask.
              `You have no access to a workspace yet: ask an administrator for it${
                myAccess.data?.administrators.length
                  ? ` (${myAccess.data.administrators.slice(0, 3).join(', ')})`
                  : ''
              }.`
            )}
          </p>
        ) : box && !needs.length ? (
          <p className="empty">Nothing needs you.</p>
        ) : null}
        {marked && (
          <p className="notice info inbox-marked" role="status" tabIndex={-1} ref={markedNote}>
            {marked.length === 1 ? '1 item marked read.' : `${marked.length} items marked read.`}{' '}
            <button type="button" className="link" onClick={() => void undoRead()}>
              Undo
            </button>
          </p>
        )}
        {workspaces.data?.length === 0 || !box || !needs.length ? null : (
          <>
            {/* AFS-299: one Mark read above the list; the rows keep only a checkbox. */}
            {canRead.length > 0 && (
              <div className="inbox-bar">
                <label className="choice">
                  <input
                    ref={all}
                    type="checkbox"
                    checked={toRead.length === canRead.length}
                    onChange={(e) =>
                      setPicked(new Set(e.target.checked ? canRead.map(pickKey) : []))
                    }
                  />
                  Select all
                </label>
                <button
                  type="button"
                  disabled={!toRead.length || marking}
                  onClick={() => void markRead()}
                >
                  {toRead.length ? `Mark ${toRead.length} read` : 'Mark read'}
                </button>
                {markError && (
                  <span className="bad-text" role="alert">
                    {markError}
                  </span>
                )}
              </div>
            )}
            <ul className={canRead.length ? 'inbox-items picks' : 'inbox-items'}>
              {needs.map((item) => (
                <InboxRow
                  key={`${item.kind}:${item.id}`}
                  item={item}
                  onDone={() => {
                    inbox.reload();
                    // The row may go (the run went on to its end): the focus goes to the list.
                    backToList();
                  }}
                  onRefused={inbox.reload}
                  onGone={() =>
                    land(
                      () =>
                        document.querySelector<HTMLElement>(
                          '.inbox-items li a, .inbox-items li button',
                        ) ?? needsHead.current,
                    )
                  }
                  pick={
                    canRead.length
                      ? {
                          on: picked.has(pickKey(item)),
                          set: (on) => pickOne(item, on),
                        }
                      : undefined
                  }
                />
              ))}
            </ul>
            <NotListed unlisted={box.unlisted} kinds={UNLISTED_NEEDS} />
          </>
        )}
        {/* AFS-144: your own runs held at a gate for someone else are said too. */}
        {requests.length > 0 && (
          <>
            <h3 className="inbox-sub">Waiting for others</h3>
            <ul className="inbox-items quiet">
              {requests.map((item) => (
                <InboxRow key={`request:${item.run?.id}`} item={item} onDone={inbox.reload} />
              ))}
            </ul>
            <NotListed unlisted={box?.unlisted} kinds={['request']} />
          </>
        )}
      </section>
    </>
  );
  const recentPart = (
    <>
      <section aria-labelledby="recent">
        <div className="section-head">
          <h2 id="recent">Latest runs</h2>
          <Link to="/runs">All runs</Link>
        </div>
        <Loading state={runs} />
        {runs.data && here.length === 0 && (
          <p className="empty">
            {/* AFS-152: where runs start, only to who may start one. */}
            {launchesAny(myAccess.data) ? (
              <>
                No run yet. Runs start from an operation of a <Link to="/workspaces">project</Link>.
              </>
            ) : (
              'No run yet.'
            )}
          </p>
        )}
        {here.length > 0 && (
          <RunList runs={here.slice(0, 8)} me={me} workspaceOf={workspaceOf} showConfig={false} />
        )}
      </section>
    </>
  );
  const runningPart = (
    <>
      <section aria-labelledby="running">
        <div className="section-head">
          {/* AFS-366 (R3E1-3): queued runs are listed too: the heading and the count say so. */}
          <h2 id="running">{goingHead}</h2>
          {going.length > 0 && (
            <Link to="/runs?state=going" aria-label={`${goingWords}: show them in Runs`}>
              {going.length}
            </Link>
          )}
        </div>
        {runs.data && going.length === 0 && <p className="empty">Nothing runs now.</p>}
        {going.length > 0 && (
          <ul className="list">
            {going.slice(0, RUNNING).map((r) => (
              <li key={r.id}>
                <Link to={`/runs/${r.id}`}>
                  <span className="two">
                    <span className="title">
                      <StateGlyph state={r.state} /> {r.flow.name}{' '}
                      <span className="muted">#{r.number}</span>
                    </span>
                    <span className="sub">
                      {[
                        workspaceOf(r),
                        r.state === 'queued'
                          ? 'queued'
                          : `started ${ago(r.startedAt ?? r.createdAt)}`,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
  const againPart = !!again.data?.length && (
    <section aria-labelledby="again">
      <h2 id="again">Launch again</h2>
      <ul className="list">
        {again.data.map((a) => (
          <li key={a.to}>
            <Link to={a.to}>
              <span className="two">
                <span className="title">{a.name}</span>
                <span className="sub">
                  <ModeBadge mode={a.mode} /> {a.flow} · {a.workspace} / {a.project}
                </span>
              </span>
              <span className="end">last run {ago(a.at)}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );

  return (
    <div className="home inbox" ref={setPage}>
      {head(summary || undefined)}
      <Loading state={inbox} />
      {box && today && week && runners && (
        <ul className="inbox-numbers" aria-label="The day in numbers">
          <li>
            <span className="label">Runs today</span>
            <span className="number">{today.runs}</span>
            <span className="sub">
              {today.real} real · {today.check} check
            </span>
          </li>
          <li>
            <span className="label">Went well, 7 days</span>
            <span className="number">
              {week.ended ? `${Math.round((100 * week.succeeded) / week.ended)}%` : '–'}
            </span>
            <span className="sub">
              {week.ended
                ? `${week.succeeded} of ${plural(week.ended, 'run', 'runs')}`
                : 'no run ended'}
            </span>
          </li>
          <li>
            <span className="label">Needs you</span>
            <span className={box.count ? 'number warn-text' : 'number'}>{box.count}</span>
            <span className="sub">
              {oldest ? `oldest ${span(oldest)}` : box.count ? 'listed below' : 'nothing waits'}
            </span>
          </li>
          <li>
            <span className="label">Runners</span>
            <span className="number">
              {runners.busy} of {runners.slots}
            </span>
            <span className="sub">
              busy · {runners.queued ? `${runners.queued} queued` : 'nothing queued'}
              {/* AFS-366 (R3E1-4): runners are the server's, not a workspace's: said when the
                  page is narrowed to one. */}
              {shownWorkspace ? ' · whole server' : ''}
            </span>
          </li>
        </ul>
      )}
      {/* AFS-307: in one column the sections come in the order of what needs a look, in the page
          itself (Tab and screen readers follow it), not only as drawn. */}
      <div className="home-split" data-columns={oneColumn ? 1 : 2}>
        {oneColumn ? (
          <div className="inbox-main">
            {needsPart}
            {runningPart}
            {recentPart}
            {againPart}
          </div>
        ) : (
          <>
            <div className="inbox-main">
              {needsPart}
              {recentPart}
            </div>
            <div className="inbox-side">
              {runningPart}
              {againPart}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
