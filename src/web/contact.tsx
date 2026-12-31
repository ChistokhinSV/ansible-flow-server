// AFS-332 (ADR-0041 §3): a run whose remote worker fell silent, on its page. Out of contact: what
// is known and Give up on it. Lost: why, how far each host got (and what a late report said), Run
// again on another worker with the hosts that did not finish. Hosts changed by both a lost run and
// its run again are said on both runs.
import { useEffect, useId, useRef, useState } from 'react';
import { type HostPlace, notFinished, partWayHosts, placeWords } from '../server/runs/contact';
import { api, type RelaunchBody, type Run } from './api';
import { ask } from './confirm';
import { Link } from './router';

const hhmm = (at: string | undefined) => (at ? `${at.slice(11, 16)} UTC` : '');
const hostsWord = (n: number) => `${n} ${n === 1 ? 'host' : 'hosts'}`;
const list = (names: string[], max = 5) =>
  `${names.slice(0, max).join(', ')}${names.length > max ? ` and ${names.length - max} more` : ''}`;
const partWayOf = (run: Run) => partWayHosts(run.lostReport);
/** The step those hosts were in, when it is the one step of them all. */
const partWayStep = (run: Run) => {
  const names = new Set(partWayOf(run));
  const at = (run.lostReport?.hosts ?? []).filter((h) => names.has(h.host));
  const step = run.lostReport?.step;
  return step && at.every((h) => h.place === 'in' && h.step === step) ? step : 'a step';
};

/** AFS-469: lost with the server's own worker, which is back: it may run it again. */
const onServer = (run: Run) => run.ranOn?.id === 'server';

/** Why a run was lost, in words. */
export function lostWhy(run: Run): string {
  const lost = run.lost;
  const worker = lost?.worker ?? run.ranOn?.name ?? 'its worker';
  if (!lost) return `Lost with ${worker}`;
  if (lost.reason === 'given-up' && lost.engine)
    return `${lost.by ?? 'Someone'} gave up on it at ${hhmm(lost.at)}: the container engine on ${worker} did not answer, and may still run it until it does`;
  if (lost.reason === 'given-up')
    return `${lost.by ?? 'Someone'} gave up on it at ${hhmm(lost.at)}: ${worker} was out of contact`;
  if (lost.reason === 'stopped')
    return `Lost at ${hhmm(lost.at)}: the server stopped while it was going`;
  if (lost.reason === 'revoked') return `Lost: ${worker} was revoked at ${hhmm(lost.at)}`;
  return `Lost at ${hhmm(lost.at)}: nothing came from ${worker} by the contact limit`;
}

/**
 * Why a run was lost, short, for the line above the notice that says all of it: only that its
 * worker was out of contact, and since when (the notice says who, which worker and how it ended).
 * Undefined for a run lost otherwise (its engine, the server, a revoked worker): its own words stay.
 */
export function lostShort(run: Pick<Run, 'state' | 'lost'>): string | undefined {
  const lost = run.state === 'lost' ? run.lost : undefined;
  if (!lost || lost.engine || (lost.reason !== 'given-up' && lost.reason !== 'limit')) return;
  return `Worker out of contact${lost.lastContact ? ` since ${hhmm(lost.lastContact)}` : ''}`;
}

/**
 * The notices under the run's head: out of contact or its engine silent (with Give up on it), lost (with Run again on
 * another worker), a late report, hosts changed twice. Nothing for a run in contact.
 */
export function ContactNotices({
  run,
  mayAct,
  busy,
  onRun,
  onError,
  onAgain,
}: {
  run: Run;
  /** Operator on the flow, or an administrator. */
  mayAct: boolean;
  busy: boolean;
  onRun(run: Run): void;
  onError(message: string): void;
  /** `named`: the hosts the dialog named. */
  onAgain(body: RelaunchBody, named: string[]): void;
}) {
  const [elsewhere, setElsewhere] = useState(false);
  const [giving, setGiving] = useState(false);
  const out = run.state === 'running' && run.contact;
  const lost = run.state === 'lost';
  const engineAway = run.state === 'running' && !out ? run.engineAway : undefined;
  if (!out && !lost && !engineAway && !run.changedTwice?.length) return null;
  const worker = run.contact?.worker || run.lost?.worker || run.ranOn?.name || 'its worker';
  const giveUp = async () => {
    const partWay = partWayOf(run);
    if (
      !(await ask(
        engineAway
          ? `Give up on run #${run.number}? It is lost now and can be run again. The container engine on ${worker} does not answer, so Ansible may still be running and changing hosts${partWay.length ? ` (${list(partWay, 3)} part-way through a step)` : ''}: its container is removed only once the engine answers. If you run it again before that, hosts can be changed twice.`
          : `Give up on run #${run.number}? It is lost now and can be run again on another worker. ${worker} may still be running it${partWay.length ? ` (${list(partWay, 3)} part-way through a step)` : ''}. If it is, hosts can be changed twice when you run it again.`,
        { yes: 'Give up on it', danger: true },
      ))
    )
      return;
    setGiving(true);
    try {
      onRun(await api.giveUpRun(run.id));
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setGiving(false);
    }
  };
  return (
    <div className="contact-notices" data-contact>
      {out && run.contact && (
        <p className="notice warn contact-line" role="status" data-out-of-contact>
          <span>
            Out of contact with {worker} since {hhmm(run.contact.lostAt)}
            {run.contact.step ? `, in ${run.contact.step}` : ''}. It may still be running: its
            report is taken when it reconnects. Lost at {hhmm(run.contact.limit)} if nothing comes.
            {run.cancelRequested && ` Stop was asked: ${worker} is told when it reconnects.`}
          </span>
          {mayAct && (
            <button
              type="button"
              className="danger"
              disabled={busy || giving}
              onClick={() => void giveUp()}
              data-give-up
            >
              Give up on it…
            </button>
          )}
          {(run.lostReport?.hosts.length ?? 0) > 0 && <LostReport run={run} />}
        </p>
      )}
      {engineAway && (
        <p className="notice warn contact-line" role="status" data-engine-away>
          <span>
            The container engine on {worker} has not answered since {hhmm(engineAway.since)}.
            Ansible may still be running and changing hosts: the run is held until the engine says
            how it ended.
            {run.cancelRequested && ' Stop was asked: it is done as soon as the engine answers.'}
          </span>
          {mayAct && (
            <button
              type="button"
              className="danger"
              disabled={busy || giving}
              onClick={() => void giveUp()}
              data-give-up
            >
              Give up on it…
            </button>
          )}
          {(run.lostReport?.hosts.length ?? 0) > 0 && <LostReport run={run} />}
        </p>
      )}
      {lost && (
        <p className="notice error contact-line" data-lost>
          <span>
            {lostWhy(run)}.{' '}
            {run.lateReport
              ? lateWords(run)
              : run.lost?.paused
                ? `It was paused ${run.lost.paused.after ? 'after' : 'before'} ${run.lost.paused.step}: no host was in a step then.`
                : 'Hosts part-way through a step may be half changed: check them before running it again.'}
          </span>
          {mayAct && run.ranOn && (
            <button
              type="button"
              disabled={busy}
              onClick={() => setElsewhere(true)}
              data-run-elsewhere
            >
              {onServer(run) ? 'Run again…' : 'Run again on another worker…'}
            </button>
          )}
          {(run.lostReport?.hosts.length ?? 0) > 0 && <LostReport run={run} />}
        </p>
      )}
      {(run.changedTwice ?? []).map((c) => (
        <p key={c.run.id} className="notice error contact-line" role="alert" data-changed-twice>
          <span>
            Changed twice: {list(c.hosts.map((h) => h.host))} were changed by this run and by{' '}
            <Link to={`/runs/${encodeURIComponent(c.run.id)}`}>run #{c.run.number}</Link>
            {c.late === 'here'
              ? ', whose report of this run came late'
              : `, after #${c.run.number} was lost and reported late`}
            . Check these devices.
          </span>
        </p>
      ))}
      {elsewhere && (
        <ElsewhereDialog
          run={run}
          onClose={() => setElsewhere(false)}
          onStart={(body, named) => {
            setElsewhere(false);
            onAgain(body, named);
          }}
        />
      )}
    </div>
  );
}

function lateWords(run: Run): string {
  const late = run.lateReport;
  if (!late) return '';
  const counts = late.counts
    ? `: ${hostsWord(late.counts.total)}, ${late.counts.changed} changed, ${late.counts.failed} failed`
    : '';
  const end = late.endedAt
    ? `${late.outcome === 'succeeded' ? 'it went well' : late.outcome === 'cancelled' ? 'it stopped' : 'it failed'}${counts}`
    : 'it has not ended yet';
  return `${late.worker} reported late at ${hhmm(late.receivedAt)}${late.afterRunAgain ? `, after run #${late.afterRunAgain.number} was started` : ''}: ${end}. Shown in the output, not as the run's result.`;
}

/**
 * How far each host got when contact was lost, and where the late report put it: a button in the
 * notice opens it in a dialog, so the run's head stays short and the canvas keeps its room.
 */
function LostReport({ run }: { run: Run }) {
  const [open, setOpen] = useState(false);
  const report = run.lostReport;
  const partWay = partWayOf(run).length;
  if (!report) return null;
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} data-lost-report>
        How far it got
        {partWay ? ` (${partWay} part-way)` : ''}…
      </button>
      {open && <LostReportDialog run={run} onClose={() => setOpen(false)} />}
    </>
  );
}

function LostReportDialog({ run, onClose }: { run: Run; onClose(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const uid = useId();
  useModal(ref);
  const report = run.lostReport;
  const late = new Map((run.lateReport?.hosts ?? []).map((h) => [h.host, h] as const));
  const partWay = partWayOf(run).length;
  if (!report) return null;
  return (
    <dialog
      ref={ref}
      className="confirm lost-report-dialog"
      aria-labelledby={`${uid}-h`}
      aria-modal="true"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <h2 id={`${uid}-h`}>How far it got</h2>
      <p>
        {hostsWord(report.hosts.length)}
        {partWay
          ? `, ${partWay} part-way through ${partWayStep(run)} when contact was lost: ${partWay === 1 ? 'it' : 'they'} may be half changed.`
          : '.'}
      </p>
      <div className="lost-report-table">
        <table>
          <thead>
            <tr>
              <th scope="col">Host</th>
              <th scope="col">When contact was lost</th>
              {late.size > 0 && <th scope="col">Reported late</th>}
            </tr>
          </thead>
          <tbody>
            {report.hosts.map((h) => (
              <tr
                key={h.host}
                className={!h.finished && h.place !== 'not-reached' ? 'part-way' : undefined}
              >
                <th scope="row">{h.host}</th>
                <td>{placeText(h)}</td>
                {late.size > 0 && (
                  <td>{late.get(h.host) ? placeText(late.get(h.host) as HostPlace, true) : '—'}</td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="actions confirm-actions">
        <button type="button" className="primary" onClick={onClose}>
          Close
        </button>
      </div>
    </dialog>
  );
}

const placeText = (h: HostPlace, late = false) => placeWords(h, late, hhmm(h.at));

/** Opens a dialog as the page's own modal (Escape closes it), the focus back where it was after. */
function useModal(ref: { current: HTMLDialogElement | null }) {
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    const was = document.activeElement as HTMLElement | null;
    if (typeof d.showModal === 'function') {
      try {
        d.showModal();
      } catch {
        d.setAttribute('open', '');
      }
    } else d.setAttribute('open', '');
    return () => {
      if (typeof d.close === 'function' && d.open) d.close();
      if (was?.isConnected) was.focus({ preventScroll: true });
    };
  }, [ref]);
}

/** Run again on another worker: which hosts, which mode, and a second word before a real run. */
function ElsewhereDialog({
  run,
  onStart,
  onClose,
}: {
  run: Run;
  onStart(body: RelaunchBody, named: string[]): void;
  onClose(): void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const uid = useId();
  const report = run.lostReport;
  // A late report that ended says where each host ended: those are what is left to do.
  const lateHosts = run.lateReport?.endedAt && run.lateReport.hosts;
  const open = notFinished(lateHosts ? { hosts: lateHosts } : report);
  const all = (report?.hosts ?? []).map((h) => h.host);
  const [which, setWhich] = useState<'not-finished' | 'all' | 'chosen'>(
    open.length ? 'not-finished' : 'all',
  );
  const [chosen, setChosen] = useState<string[]>(open);
  const [real, setReal] = useState(run.mode === 'real');
  const [sure, setSure] = useState(false);
  useModal(ref);
  const hosts = which === 'not-finished' ? open : which === 'all' ? all : chosen;
  const partWay = partWayOf(run).filter((h) => hosts.includes(h));
  const body = (mode: 'check' | 'real'): RelaunchBody => ({
    hosts: which === 'chosen' ? chosen : which,
    ...(onServer(run) ? {} : { avoidWorker: true }),
    mode,
  });
  const start = () => {
    if (real && partWay.length && !sure) {
      setSure(true);
      return;
    }
    onStart(body(real ? 'real' : 'check'), hosts);
  };
  const worker = run.lost?.worker ?? run.ranOn?.name ?? 'the worker it was lost with';
  return (
    <dialog
      ref={ref}
      className="confirm run-again-dialog elsewhere-dialog"
      aria-labelledby={`${uid}-h`}
      aria-modal="true"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      data-elsewhere
    >
      <h2 id={`${uid}-h`}>{onServer(run) ? 'Run again' : 'Run again on another worker'}</h2>
      {sure ? (
        <>
          <p className="warn-text" role="alert">
            {list(partWay, 8)} {partWay.length === 1 ? 'was' : 'were'} part-way through{' '}
            {partWayStep(run)} when contact was lost: {partWay.length === 1 ? 'it' : 'they'} may be
            half changed, and {worker} may still be running it. A real run changes them again.
          </p>
          <div className="actions confirm-actions">
            <button type="button" className="danger" onClick={() => onStart(body('real'), hosts)}>
              Run for real
            </button>
            <button type="button" className="primary" onClick={() => onStart(body('check'), hosts)}>
              Check run instead
            </button>
            <button type="button" onClick={onClose}>
              Cancel
            </button>
          </div>
        </>
      ) : (
        <>
          <p>
            The same commit, inputs and credentials as run #{run.number}
            {onServer(run) ? '' : `, never on ${worker}`}. Approvals are asked again.
          </p>
          <fieldset className="run-again-mode">
            <legend>Hosts</legend>
            <label>
              <input
                type="radio"
                name={`${uid}-hosts`}
                checked={which === 'not-finished'}
                disabled={!open.length}
                onChange={() => setWhich('not-finished')}
              />{' '}
              Not finished: {open.length ? `${hostsWord(open.length)} (${list(open, 3)})` : 'none'}
            </label>
            <label>
              <input
                type="radio"
                name={`${uid}-hosts`}
                checked={which === 'all'}
                onChange={() => setWhich('all')}
              />{' '}
              All {hostsWord(all.length)}
            </label>
            <label>
              <input
                type="radio"
                name={`${uid}-hosts`}
                checked={which === 'chosen'}
                onChange={() => setWhich('chosen')}
              />{' '}
              Choose
            </label>
          </fieldset>
          {which === 'chosen' && (
            <fieldset className="elsewhere-hosts">
              <legend>Hosts to run</legend>
              {(report?.hosts ?? []).map((h) => (
                <label key={h.host}>
                  <input
                    type="checkbox"
                    checked={chosen.includes(h.host)}
                    onChange={(e) =>
                      setChosen((was) =>
                        e.target.checked ? [...was, h.host] : was.filter((x) => x !== h.host),
                      )
                    }
                  />{' '}
                  {h.host} <span className="muted">{placeWords(h)}</span>
                </label>
              ))}
            </fieldset>
          )}
          <fieldset className="run-again-mode">
            <legend>Mode</legend>
            <label>
              <input
                type="radio"
                name={`${uid}-mode`}
                checked={!real}
                onChange={() => setReal(false)}
              />{' '}
              Check mode: shows what would change
            </label>
            <label>
              <input
                type="radio"
                name={`${uid}-mode`}
                checked={real}
                onChange={() => setReal(true)}
              />{' '}
              Real run: changes the hosts
            </label>
          </fieldset>
          <div className="actions confirm-actions">
            <button
              type="button"
              className={real ? 'danger' : 'primary'}
              disabled={!hosts.length}
              onClick={start}
            >
              Run {hostsWord(hosts.length)}
            </button>
            <button type="button" onClick={onClose}>
              Cancel
            </button>
          </div>
        </>
      )}
    </dialog>
  );
}
