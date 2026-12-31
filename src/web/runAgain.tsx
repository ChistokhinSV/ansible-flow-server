// AFS-214 (ADR-0038 §2): Run again ▾ on a run's page: Run again (as it was), Change and run (the
// launch form, filled from the run), Only the N hosts that did not go well, and Debug this
// failure (a check run of those hosts, step by step, pausing before the step they failed at and
// when a host fails). The run's offer (GET /runs/:id/relaunch) says the host sets, the risks of a
// host limit and the flow's approvals.
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { stepDevicesWords } from '../server/launch/stepDevices';
import type {
  HostAt,
  HostReason,
  HostSets,
  ReasonCode,
  RelaunchBody,
  RelaunchCheck,
  RelaunchOffer,
  Run,
} from './api';
import { ApiError, api } from './api';
import { type AskOptions, ask } from './confirm';

const list = (names: readonly string[], max = 5) =>
  names.length > max
    ? `${names.slice(0, max).join(', ')} and ${names.length - max} more`
    : names.join(', ');
const hostsWord = (n: number) => (n === 1 ? '1 host' : `${n} hosts`);

/** AFS-595: a question before a real run, with the devices it would run on now. */
export type AgainQuestion = (now: RelaunchCheck) => { text: string } & AskOptions;

/** " on 3 devices (h1, h2 and h3)": where it starts now; what it adds to the run is said after. */
export const onDevices = (now: RelaunchCheck): string =>
  now.devices?.length
    ? ` on ${now.devices.length === 1 ? '1 device' : `${now.devices.length} devices`} (${list(now.devices, 10)})`
    : '';

/** AFS-595: what the run it runs again was not for, and what the question cannot say. */
export function newDevices(run: Pick<Run, 'number'>, now: RelaunchCheck): string {
  const added = now.added ?? [];
  const other = (now.plan.stepDevices ?? []).map((s) => ` Also: ${stepDevicesWords(s)}.`);
  return `${
    now.devices && !now.devices.length
      ? ' None of its devices is among those the flow runs on now, so it would likely end without having run on any.'
      : added.length
        ? ` Not in run #${run.number}: ${list(added, 10)}.`
        : now.devices
          ? ''
          : ' On which devices is known only when it runs.'
  }${other.join('')}`;
}

/**
 * AFS-595: runs `run` again. A real run is checked first: `question` names the devices it would run
 * on now, and it starts only as it was then. `named`: the hosts a dialog named already; then
 * `question` is asked only when it would be others. Undefined: the person said no.
 */
export async function startAgain(
  run: Run,
  body: RelaunchBody | undefined,
  signal: () => AbortSignal,
  question: AgainQuestion,
  {
    named,
    starting,
    reading,
  }: {
    named?: readonly string[];
    starting?(): void;
    /** While it is asked what it would run on: the page says so. */
    reading?(on: boolean): void;
  } = {},
): Promise<Run | undefined> {
  if ((body?.mode ?? run.mode) !== 'real') {
    starting?.();
    return api.relaunchRun(run.id, body, signal());
  }
  const here = signal();
  reading?.(true);
  const now = await api.checkRelaunch(run.id, body).finally(() => reading?.(false));
  if (here.aborted) return undefined;
  const same =
    named &&
    now.devices?.length === named.length &&
    now.devices.every((h) => named.includes(h)) &&
    !now.plan.stepDevices?.length;
  if (!same) {
    const { text, ...options } = question(now);
    const sure = await ask(text, {
      ...options,
      signal: here,
      yes: options.yes ?? 'Run for real',
      cancelFirst: true,
    });
    if (!sure) return undefined;
  }
  starting?.();
  try {
    return await api.relaunchRun(run.id, { ...body, expect: now.expect }, here);
  } catch (e) {
    if (e instanceof ApiError && e.code === 'plan_changed')
      throw new Error(
        'What it would run changed while you were asked, so nothing was started. Run it again to see what it would run now',
      );
    throw e;
  }
}

/** The question of a real run again whose hosts a dialog named, and which would run on others. */
export const otherDevices =
  (run: Run): AgainQuestion =>
  (now) => ({
    text: `Run ${run.flow.name} for real${onDevices(now)}? It changes the devices it reaches.${newDevices(run, now)}`,
    yes: 'Run for real',
    cancelFirst: true,
  });

/** The hosts that did not go well, each with the step it went wrong at, in the run's order. */
export function notOkHosts(sets: HostSets): HostAt[] {
  const all = [...sets.failed, ...sets.unreachable, ...sets.stopped, ...(sets.notReached ?? [])];
  return sets.notOk.flatMap((h) => all.filter((a) => a.host === h).slice(0, 1));
}

/**
 * AFS-256: the hosts Debug this failure is for: those that did not go well, but not one an
 * approval did not let on (nobody saw it fail: debugging it shows nothing).
 */
export function debuggable(sets: HostSets): HostAt[] {
  const never = new Set((sets.notReached ?? []).map((h) => h.host));
  return notOkHosts(sets).filter((h) => !h.notApproved && !never.has(h.host));
}

/**
 * Where Debug this failure pauses: before each step a host that did not go well went wrong at
 * (their ids and titles); none known (a host stopped before the run said where): every step.
 */
export function debugPoints(sets: HostSets): { points: string[]; titles: string[] } {
  const points: string[] = [];
  const titles: string[] = [];
  // AFD-375: a host stopped after a step did not go wrong there: no pause before it for that.
  // AFS-256: nor at an approval it waited at (a check run passes it by itself).
  for (const h of debuggable(sets))
    if (h.node && !h.after && !h.waiting && !points.includes(h.node)) {
      points.push(h.node);
      titles.push(h.title ?? h.node);
    }
  return { points, titles };
}

/** The body of Debug this failure: the hosts that did not go well, at the run's commit. */
export function debugBody(sets: HostSets, real: boolean): RelaunchBody {
  const { points } = debugPoints(sets);
  // AFS-256: hosts an approval did not let on are left out by name; else the set itself.
  const leftOut = notOkHosts(sets).some((h) => h.notApproved);
  return {
    hosts: leftOut ? debuggable(sets).map((h) => h.host) : 'not-ok',
    mode: real ? 'real' : 'check',
    commit: 'same',
    step: {
      every: points.length === 0,
      ...(points.length ? { points } : {}),
      debug: true,
      pauseOnFailure: true,
    },
  };
}

/** The question before Only the N hosts that did not go well. */
export function onlyQuestion(run: Run, offer: RelaunchOffer): string {
  const hosts = offer.sets?.notOk ?? [];
  const real = run.mode === 'real' ? ' for real' : ' as a check run';
  const risks = offer.risks.length ? ` ${offer.risks.join('. ')}.` : '';
  const changes = run.mode === 'real' ? ' It changes the hosts it reaches.' : '';
  return `Run #${run.number} again${real} on ${hostsWord(hosts.length)}: ${list(hosts)} (commit ${run.commit.slice(0, 12)}, the same inputs, the credentials of its operation)?${changes}${steppedWords(run)}${offer.approvals.length ? ' Approvals are asked again.' : ''}${risks}`;
}

/** AFS-251: a run again keeps step by step: the question says so, as Launch's does. */
export function steppedWords(run: Pick<Run, 'number' | 'step'>): string {
  const s = run.step;
  if (!s) return '';
  const where = s.every || !s.points.length ? 'before each step' : 'at its pause points';
  return s.debug
    ? ` It is a debug run, as run #${run.number} was: it pauses ${where} and when a host fails.`
    : ` It runs step by step, as run #${run.number} did: it pauses ${where} until someone says Step, Continue or Stop.`;
}

/** AFS-251: the hosts that did not go well, each with its set: "sw-02 (failed), sw-05 (stopped)". */
export function namedSets(sets: HostSets, max = 5): string {
  const bad = notOkHosts(sets);
  const named = bad.slice(0, max).map((h) => {
    const why = sets.unreachable.some((u) => u.host === h.host)
      ? 'unreachable'
      : sets.stopped.some((s) => s.host === h.host)
        ? 'stopped'
        : sets.notReached?.some((n) => n.host === h.host)
          ? 'not reached'
          : h.notApproved === 'rejected'
            ? 'not approved'
            : h.notApproved
              ? 'not decided in time'
              : 'failed';
    return `${h.host} (${why})`;
  });
  return `${named.join(', ')}${bad.length > max ? ` and ${bad.length - max} more` : ''}`;
}

/** AFS-438: each reason in words, and what to weigh before taking its hosts again. */
export const REASON_WORDS: Record<ReasonCode, { label: string; note?: string }> = {
  failed: { label: 'Failed' },
  unreachable: { label: 'Unreachable', note: 'Ansible could not reach them' },
  stopped: { label: 'Stopped before the end', note: 'The run was stopped before they finished' },
  'not-reached': {
    label: 'Not finished when contact was lost',
    note: 'They may have changed: check them first',
  },
  'rolled-back': {
    label: 'Rolled back',
    note: 'The change was undone on them: a run again applies it again',
  },
  'recovery-failed': {
    label: 'Rolled back, recovery failed or not verified',
    note: 'Check these devices before running them again',
  },
  'not-approved': {
    label: 'Not approved',
    note: 'An approval did not let them on: a run again asks it again',
  },
  handled: { label: 'Failure handled by the flow', note: 'A fail port took them to an end' },
};

/** A reason of this run: only a lost run's hosts may have changed since they were heard of. */
export const reasonWords = (
  code: ReasonCode,
  state: Run['state'],
): { label: string; note?: string } =>
  code === 'not-reached' && state !== 'lost'
    ? { label: 'Not reached', note: 'The run ended before it came to them' }
    : (REASON_WORDS[code] ?? { label: code });

/** The hosts the ticked reasons take, each once, in the order of the reasons. */
export function reasonHosts(
  reasons: readonly HostReason[],
  picked: readonly ReasonCode[],
): string[] {
  return [
    ...new Set(
      reasons.filter((r) => picked.includes(r.code)).flatMap((r) => r.hosts.map((h) => h.host)),
    ),
  ];
}

/** The reasons ticked to start with: a failure or Ansible's unreachable; nothing else. */
export const preselected = (reasons: readonly HostReason[]): ReasonCode[] =>
  reasons.filter((r) => r.preselected).map((r) => r.code);

/** A modal dialog of the page's own (Escape closes it), focus back where it was. */
function Dialog({
  label,
  onClose,
  children,
}: {
  label: string;
  onClose(): void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    // AFS-250: the menu item that opened it is gone with the menu: focus goes back to the menu's
    // button (Run again), not to the page's body.
    const was = document.activeElement as HTMLElement | null;
    const menu = d.parentElement
      ?.closest('.run-again')
      ?.querySelector<HTMLElement>('button[aria-haspopup]');
    const back = was && was !== document.body && was.isConnected ? was : menu;
    if (typeof d.showModal === 'function') {
      try {
        d.showModal();
      } catch {
        d.setAttribute('open', '');
      }
    } else d.setAttribute('open', '');
    return () => {
      if (typeof d.close === 'function' && d.open) d.close();
      const to = back?.isConnected ? back : menu;
      if (to?.isConnected) to.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className="confirm run-again-dialog"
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

/** Debug this failure: check (default) or real, the hosts, where it pauses, what it risks. */
export function DebugDialog({
  run,
  offer,
  onStart,
  onClose,
}: {
  run: Run;
  offer: RelaunchOffer & { sets: HostSets };
  onStart(body: RelaunchBody): void;
  onClose(): void;
}) {
  const [real, setReal] = useState(false);
  const hosts = debuggable(offer.sets).map((h) => h.host);
  const { titles } = debugPoints(offer.sets);
  const start = async () => {
    if (
      real &&
      !(await ask(
        `Debug run #${run.number} for real on ${list(hosts)}? It changes these hosts. Approvals are asked again: a failure after an approval means passing that approval again.`,
        { yes: 'Debug for real', danger: true },
      ))
    )
      return;
    onStart(debugBody(offer.sets, real));
  };
  return (
    <Dialog label="Debug this failure" onClose={onClose}>
      <h2>Debug this failure</h2>
      <p data-debug-hosts>
        Hosts: {list(hosts, 8)} · commit <code>{run.commit.slice(0, 12)}</code> (the failed run's)
      </p>
      <p>
        {titles.length
          ? `Pauses before ${list(titles, 3)}, where they went wrong, and when a host fails.`
          : 'Pauses before each step (the run did not say where they went wrong) and when a host fails.'}{' '}
        Step by step, with the debugger.
      </p>
      <fieldset className="run-again-mode">
        <legend>Mode</legend>
        <label>
          <input type="radio" name="debug-mode" checked={!real} onChange={() => setReal(false)} />{' '}
          {/* AFS-312: a run that failed in check mode fails there again: no "may not show".
              AFS-323: check mode shows what would change; it may change hosts (check_mode: false). */}
          {run.mode === 'check'
            ? 'Check mode: shows what would change, as the failed run did'
            : 'Check mode: shows what would change; a failure of the real run may not show'}
        </label>
        <label>
          <input type="radio" name="debug-mode" checked={real} onChange={() => setReal(true)} />{' '}
          Real run: changes the hosts; asks for confirmation
        </label>
      </fieldset>
      {real && offer.approvals.length > 0 && (
        <p className="warn-text">
          A real run waits again at {list(offer.approvals, 3)}: approvals are asked again.
        </p>
      )}
      {offer.risks.length > 0 && (
        <ul className="run-again-risks">
          {offer.risks.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}
      <div className="actions confirm-actions">
        <button type="button" className={real ? 'danger' : 'primary'} onClick={() => void start()}>
          Start debugging
        </button>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Dialog>
  );
}

/**
 * AFS-438: Run again by reason: a box per reason with its hosts, failures ticked to start with,
 * the hosts the ticks take said before anything runs. No tick, no run.
 */
export function ReasonsDialog({
  run,
  offer,
  onStart,
  onClose,
}: {
  run: Run;
  offer: RelaunchOffer & { reasons: HostReason[] };
  onStart(body: RelaunchBody): void;
  onClose(): void;
}) {
  const [picked, setPicked] = useState<ReasonCode[]>(() => preselected(offer.reasons));
  const uid = useId();
  const hosts = reasonHosts(offer.reasons, picked);
  const real = run.mode === 'real';
  const risky = offer.reasons.filter((r) => !r.preselected && picked.includes(r.code));
  return (
    <Dialog label="Run again by reason" onClose={onClose}>
      <h2>Run again by reason</h2>
      <fieldset className="run-again-reasons">
        <legend>Which hosts</legend>
        {offer.reasons.map((r) => {
          const words = reasonWords(r.code, run.state);
          const id = `${uid}${r.code}`;
          return (
            <div key={r.code} className="run-again-reason" data-reason={r.code}>
              <label htmlFor={id}>
                <input
                  id={id}
                  type="checkbox"
                  checked={picked.includes(r.code)}
                  aria-describedby={`${id}-hosts`}
                  onChange={(e) =>
                    setPicked(
                      e.target.checked
                        ? offer.reasons
                            .map((x) => x.code)
                            .filter((c) => c === r.code || picked.includes(c))
                        : picked.filter((c) => c !== r.code),
                    )
                  }
                />{' '}
                {words.label} ({r.hosts.length})
              </label>
              <small id={`${id}-hosts`} className="menu-note">
                {list(r.hosts.map((h) => h.host))}
                {words.note && !r.preselected ? ` · ${words.note}` : ''}
              </small>
            </div>
          );
        })}
      </fieldset>
      <p data-reason-preview aria-live="polite">
        {hosts.length
          ? `Runs ${hostsWord(hosts.length)}${real ? ' for real' : ' as a check run'}: ${list(hosts, 8)} · commit ${run.commit.slice(0, 12)}, the same inputs.`
          : 'Tick a reason: no host is picked.'}
      </p>
      {risky.length > 0 && (
        <p className="warn-text" data-reason-warning>
          {risky.map((r) => reasonWords(r.code, run.state).note ?? r.code).join('. ')}.
        </p>
      )}
      {real && offer.approvals.length > 0 && (
        <p className="muted">Approvals are asked again: {list(offer.approvals, 3)}.</p>
      )}
      {offer.risks.length > 0 && (
        <ul className="run-again-risks">
          {offer.risks.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}
      <div className="actions confirm-actions">
        <button
          type="button"
          className={real ? 'danger' : 'primary'}
          disabled={!hosts.length}
          onClick={() => onStart({ reasons: picked })}
        >
          {real ? 'Run for real' : 'Run again'}
        </button>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Dialog>
  );
}

const items = (box: HTMLElement | null) => [
  ...(box?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []),
];

/**
 * Run again ▾: the menu. `again`: Run again's title and question (the run as it was); `change`:
 * where Change and run goes (the launch form, filled from the run), when the run has a
 * configuration this person can open; `mayDebug`: rw on the flow.
 */
export function RunAgainMenu({
  run,
  offer,
  again,
  change,
  mayDebug,
  busy,
  openAtStart = false,
  upFront = false,
  onAgain,
  onChange,
}: {
  run: Run;
  offer?: RelaunchOffer;
  again: { title: string; confirm?: string; yes: string };
  change?: string;
  mayDebug: boolean;
  busy: boolean;
  /** AFS-212: open when shown (Run again in Home's inbox comes here for its choices). */
  openAtStart?: boolean;
  /** AFS-398: the report of a run offers its failed hosts as a button of its own, beside the menu. */
  upFront?: boolean;
  /** `named`: the hosts a question here named; without it a real run is asked about by the page. */
  onAgain(body?: RelaunchBody, named?: string[]): void;
  onChange(to: string): void;
}) {
  const [open, setOpen] = useState(openAtStart);
  const [debugging, setDebugging] = useState(false);
  const [choosing, setChoosing] = useState(false);
  // AFS-251: an item is named by its label; the line under it describes it.
  const uid = useId();
  const named = (item: string) => ({
    'aria-labelledby': `${uid}${item}`,
    'aria-describedby': `${uid}${item}-note`,
  });
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    items(box.current)[0]?.focus();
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
  const sets = offer?.sets;
  const bad = sets?.notOk.length ?? 0;
  // AFS-438: a server that says why each host is offered: hosts are picked by reason.
  // AFS-570: who may run only its failed hosts again is not offered what the flow handled.
  const reasons = offer?.reasons?.filter(
    (r) => r.code !== 'handled' || offer.may?.again !== false || !offer.may.failed,
  );
  const ticked = reasons ? reasonHosts(reasons, preselected(reasons)) : [];
  const pick = async (what: 'again' | 'change' | 'only' | 'debug' | 'failed') => {
    // AFS-305: the item goes with the menu: the question gives the focus back to Run again ▾, not
    // to the page's body (Escape on Only the N hosts' question left it there).
    button.current?.focus();
    setOpen(false);
    if (what === 'again') {
      // AFS-595: a real run is asked about with the devices of now, by who starts it.
      if (
        run.mode !== 'real' &&
        againConfirm &&
        !(await ask(againConfirm, {
          yes: again.confirm ? again.yes : 'Run again',
        }))
      )
        return;
      onAgain();
    } else if (what === 'change' && change) onChange(change);
    else if (what === 'only' && reasons) setChoosing(true);
    else if (what === 'failed' && reasons) {
      const real = run.mode === 'real' ? ' for real' : ' as a check run';
      if (
        !(await ask(
          `Run #${run.number} again${real} on the ${hostsWord(ticked.length)} that failed or could not be reached: ${list(ticked)} (commit ${run.commit.slice(0, 12)}, the same inputs)?${run.mode === 'real' ? ' It changes the hosts it reaches.' : ''}${steppedWords(run)}${offer?.approvals.length ? ' Approvals are asked again.' : ''}`,
          {
            yes: run.mode === 'real' ? 'Run for real' : 'Run again',
            cancelFirst: run.mode === 'real',
          },
        ))
      )
        return;
      onAgain({ reasons: preselected(reasons) }, ticked);
    } else if (what === 'only' && offer) {
      if (
        !(await ask(onlyQuestion(run, offer), {
          yes: run.mode === 'real' ? 'Run for real' : 'Run again',
          cancelFirst: run.mode === 'real',
        }))
      )
        return;
      onAgain({ hosts: 'not-ok' }, offer.sets?.notOk);
    } else if (what === 'debug') setDebugging(true);
  };
  const notOkNames = sets ? namedSets(sets) : '';
  // AFS-253: only what the server would let this person do (all of it before the offer says).
  const may: NonNullable<RelaunchOffer['may']> = offer?.may ?? {
    again: true,
    change: true,
    debug: true,
  };
  const showChange = !!change && may.change;
  // AFS-570: some may run only its failed hosts again: then those are offered also when all failed.
  const mayFailed = may.again || !!may.failed;
  const rest = may.again ? (sets?.total ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY;
  // AFS-309: when no host went well, Only the N hosts is Run again: not offered twice.
  const showOnly = reasons
    ? reasons.length > 0 && mayFailed && (bad < rest || reasons.some((r) => !r.preselected))
    : bad > 0 && bad < rest && mayFailed;
  // AFS-438: the button beside the menu takes only failures; a rollback or a missing approval
  // needs a new decision, made in the dialog.
  const showFailed = reasons ? ticked.length > 0 && ticked.length < rest && mayFailed : showOnly;
  const showDebug = !!sets && debuggable(sets).length > 0 && mayDebug && may.debug;
  if (!may.again && !showChange && !showDebug && !showOnly && !showFailed)
    return (
      <p className="muted run-again-who" data-run-again-who>
        {may.why ?? 'You may not run it again'}
      </p>
    );
  // AFS-257: Run again of a step-by-step or debug run runs as it did: its item and question say so.
  const stepped = steppedWords(run);
  const againNote = run.step?.debug
    ? `All its hosts, the same commit and inputs: a debug run, as #${run.number} was`
    : run.step
      ? `All its hosts, the same commit and inputs: step by step, as #${run.number} ran`
      : 'All its hosts, the same commit and inputs';
  const againConfirm = stepped
    ? `${again.confirm ?? `Run #${run.number} again, at the same commit with the same inputs?`}${stepped}`
    : again.confirm;
  return (
    <div className="more-menu run-again" ref={box}>
      {upFront && showFailed && (
        <button
          type="button"
          className="primary"
          disabled={busy}
          title={
            reasons
              ? `Only ${list(ticked)}: the same commit and inputs`
              : `Only ${notOkNames}: the same commit and inputs`
          }
          data-run-failed-again
          onClick={() => pick(reasons ? 'failed' : 'only')}
        >
          Run failed hosts again
        </button>
      )}
      <button
        ref={button}
        type="button"
        disabled={busy}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        Run again ▾
      </button>
      {open && (
        <div
          className="more-menu-list"
          role="menu"
          tabIndex={-1}
          onKeyDown={(e) => {
            const all = items(box.current);
            const at = all.indexOf(document.activeElement as HTMLElement);
            const to =
              e.key === 'ArrowDown'
                ? (at + 1) % all.length
                : e.key === 'ArrowUp'
                  ? (at - 1 + all.length) % all.length
                  : e.key === 'Home'
                    ? 0
                    : e.key === 'End'
                      ? all.length - 1
                      : undefined;
            if (to !== undefined) {
              e.preventDefault();
              all[to]?.focus();
            } else if (e.key === 'Tab') setOpen(false);
          }}
        >
          {may.again ? (
            <button
              type="button"
              role="menuitem"
              title={again.title}
              {...named('again')}
              onClick={() => pick('again')}
            >
              <span id={`${uid}again`}>Run again</span>
              <small id={`${uid}again-note`} className="menu-note" data-again-note>
                {againNote}
              </small>
            </button>
          ) : (
            // AFS-257: who may run it again, where Run again would be.
            <button
              type="button"
              role="menuitem"
              aria-disabled="true"
              className="menu-disabled"
              {...named('again')}
              onClick={(e) => e.preventDefault()}
            >
              <span id={`${uid}again`}>Run again</span>
              <small id={`${uid}again-note`} className="menu-note" data-run-again-who>
                {may.why ?? 'You may not run it again'}
              </small>
            </button>
          )}
          {showChange && (
            <button
              type="button"
              role="menuitem"
              title="The launch form, filled from this run: change what you need, then launch"
              {...named('change')}
              onClick={() => pick('change')}
            >
              <span id={`${uid}change`}>Change and run…</span>
              <small id={`${uid}change-note`} className="menu-note">
                The launch form, filled from this run
              </small>
            </button>
          )}
          {showOnly && (
            <button
              type="button"
              role="menuitem"
              title={notOkNames}
              {...named('only')}
              onClick={() => pick('only')}
            >
              <span id={`${uid}only`}>
                {reasons
                  ? 'Choose hosts by reason…'
                  : `Only the ${bad === 1 ? 'host' : `${bad} hosts`} that did not go well`}
              </span>
              <small id={`${uid}only-note`} className="menu-note" data-not-ok-hosts>
                {reasons
                  ? reasons
                      .map(
                        (r) =>
                          `${r.hosts.length} ${reasonWords(r.code, run.state).label.toLowerCase()}`,
                      )
                      .join(', ')
                  : notOkNames}
              </small>
            </button>
          )}
          {showDebug && (
            <button
              type="button"
              role="menuitem"
              title="A check run of those hosts, step by step, that pauses before the step they failed at"
              {...named('debug')}
              onClick={() => pick('debug')}
            >
              <span id={`${uid}debug`}>Debug this failure…</span>
              <small id={`${uid}debug-note`} className="menu-note">
                Those hosts step by step, with the debugger
              </small>
            </button>
          )}
        </div>
      )}
      {choosing && offer && reasons && (
        <ReasonsDialog
          run={run}
          offer={{ ...offer, reasons }}
          onClose={() => setChoosing(false)}
          onStart={(body) => {
            setChoosing(false);
            onAgain(body, reasonHosts(reasons, body.reasons ?? []));
          }}
        />
      )}
      {debugging && offer?.sets && (
        <DebugDialog
          run={run}
          offer={{ ...offer, sets: offer.sets }}
          onClose={() => setDebugging(false)}
          onStart={(body) => {
            setDebugging(false);
            // The hosts the server takes, which the dialog's list names.
            onAgain(body, offer.sets && debuggable(offer.sets).map((h) => h.host));
          }}
        />
      )}
    </div>
  );
}

/** "Run again of #41 on 3 hosts that did not go well": what a run again is, for its page. */
export function relaunchWords(of: NonNullable<Run['relaunchOf']>): string {
  const which =
    of.hosts === 'all' || of.count === undefined
      ? ''
      : of.hosts === 'not-ok'
        ? ` on the ${hostsWord(of.count)} that did not go well`
        : of.hosts === 'reasons'
          ? ` on ${hostsWord(of.count)}: ${(of.reasons ?? []).map((r) => (r === 'not-reached' ? 'not finished' : (REASON_WORDS[r as ReasonCode]?.label ?? r)).toLowerCase()).join(', ')}`
          : of.hosts === 'not-finished'
            ? ` on the ${hostsWord(of.count)} that did not finish`
            : of.hosts === 'chosen'
              ? ` on ${hostsWord(of.count)}`
              : ` on the ${hostsWord(of.count)} that ${of.hosts === 'failed' ? 'failed' : of.hosts === 'unreachable' ? 'could not be reached' : 'stopped before the end'}`;
  return `Run again of #${of.number}${which}`;
}
