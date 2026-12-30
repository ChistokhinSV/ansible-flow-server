// Approvals on the pages (AFS-28): the inbox of what waits for a decision, and a run's approvals
// on its page. Who may decide is the server's to say (`mayDecide`, else why not); a decision
// takes a comment, kept with it and shown to everyone who looks at the run.
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import {
  absentWords,
  comparedLines,
  decidersWords,
  evidenceWords,
  NOBODY_FIX,
  throughWords,
  waysOut,
} from '../server/approvals/types';
import { ApiError, api, type Gate } from './api';
import { ask } from './confirm';
import { clearRefused } from './refused';
import { Link, navigate, useSearch, useUnsaved } from './router';
import { SummaryText } from './summaryText';
import {
  ago,
  Loading,
  messageOf,
  PageHead,
  span,
  Time,
  useFocusLanding,
  useLoad,
  WorkspaceFilter,
} from './ui';

/** AFS-133: the sidebar's count and other lists read again once a decision is made. */
export const APPROVALS_CHANGED = 'afs-approvals-changed';

/**
 * Approve or reject, with a comment (required to reject). Each asks once more in a dialog, naming
 * the run and what happens next (AFS-133), with the focus on the way out: a second tap where the
 * first one was decides nothing. Resolves when the server has it.
 */
function DecideForm({
  gate,
  run,
  of,
  onDecide,
  onUnsent,
}: {
  gate: Gate;
  /** The run it lets go on, as the question names it: "Firewalls #12 (a real run)". */
  run: string;
  /** AFS-312: the run it is of ("Firewalls #12"), in the controls' names for a screen reader. */
  of?: string | undefined;
  onDecide(decision: 'approved' | 'rejected', comment: string): Promise<void>;
  /** The form went (somebody else decided, the time ran out) with a comment not sent. */
  onUnsent(comment: string): void;
}) {
  const id = useId();
  const land = useFocusLanding();
  const approveButton = useRef<HTMLButtonElement>(null);
  const rejectButton = useRef<HTMLButtonElement>(null);
  // The visible words first (label in name), then the run.
  const named = (words: string) => (of ? { 'aria-label': `${words} for ${of}` } : {});
  const [comment, setComment] = useState('');
  // AFS-575: a comment begun is asked about before the page is left (the run's link on this card).
  useUnsaved(!!comment.trim());
  const unsent = useRef<{ comment: string; tell: (comment: string) => void }>(undefined);
  /** What was sent is on the record, not lost. */
  const sent = useRef(false);
  unsent.current = { comment: comment.trim(), tell: onUnsent };
  useEffect(
    () => () => {
      const at = unsent.current;
      if (at?.comment && !sent.current) at.tell(at.comment);
    },
    [],
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // Decided elsewhere, or the page left, while it asks: the question goes with the card.
  const gone = useRef<AbortController>(undefined);
  useEffect(() => () => gone.current?.abort(), []);
  const decide = async (decision: 'approved' | 'rejected') => {
    const said = comment.trim();
    if (decision === 'rejected' && !said) {
      setError('Say why you reject it: the comment is kept with the run.');
      document.getElementById(`${id}-comment`)?.focus();
      return;
    }
    setError(undefined);
    gone.current = new AbortController();
    const hosts = gate.hosts?.length
      ? `The ${gate.hosts.length === 1 ? 'host' : `${gate.hosts.length} hosts`} waiting here`
      : 'The hosts waiting here';
    const one = gate.hosts?.length === 1;
    const absent = gate.notHere?.length ?? 0;
    const others = absent
      ? ` ${absent === 1 ? '1 other host' : `${absent} other hosts`} did not get here and ${absent === 1 ? 'does' : 'do'} not go on.`
      : '';
    const next = gate.next;
    const what = `"${gate.node.title}" of ${run}`;
    const kept = said
      ? `Your comment: "${said.length > 200 ? `${said.slice(0, 200)}…` : said}"`
      : '';
    const yes = await ask(
      decision === 'approved'
        ? `Approve ${what}? ${hosts} ${one ? 'goes' : 'go'} on to ${next?.approved ? `"${next.approved}"` : 'the next steps'}.${others} ${kept || 'No comment.'}`
        : `Reject ${what}? ${hosts} ${next?.rejected ? `${one ? 'goes' : 'go'} to "${next.rejected}"` : `${one ? 'takes' : 'take'} the rejected path`} and ${one ? 'does' : 'do'} not go on. ${kept}`,
      {
        yes: decision === 'approved' ? 'Approve' : 'Reject',
        no: 'Keep waiting',
        danger: decision === 'rejected',
        cancelFirst: true,
        settle: true,
        signal: gone.current.signal,
      },
    );
    if (!yes) return;
    setBusy(true);
    sent.current = true;
    try {
      await onDecide(decision, said);
      window.dispatchEvent(new Event(APPROVALS_CHANGED));
    } catch (e) {
      sent.current = false;
      setError(messageOf(e));
      setBusy(false);
      land(() => (decision === 'rejected' ? rejectButton : approveButton).current);
    }
  };
  return (
    <form
      className="form decide"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        void decide('approved');
      }}
    >
      <div className="field">
        <label htmlFor={`${id}-comment`}>Comment</label>
        <textarea
          id={`${id}-comment`}
          {...named('Comment')}
          rows={2}
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          placeholder="Why, for the record (required to reject)"
          maxLength={2000}
        />
      </div>
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        <button
          type="submit"
          className="primary"
          disabled={busy}
          ref={approveButton}
          {...named('Approve…')}
        >
          Approve…
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void decide('rejected')}
          ref={rejectButton}
          {...named('Reject…')}
        >
          Reject…
        </button>
      </div>
    </form>
  );
}

/** How a check run went, as the evidence line says it. */
const WENT: Record<string, string> = {
  succeeded: 'went well',
  failed: 'failed',
  cancelled: 'was stopped',
  lost: 'was lost',
};

/**
 * AFS-271 (ADR-0039 §8): what a decision lets happen, said before anyone decides. AFS-412: both
 * ways out in the flow's words, then the earlier check of the same operation compared with this
 * run line by line. Worded for whoever reads it, decider or not.
 */
function Consequences({ gate }: { gate: Gate }) {
  // ADR-0021: a gate that times out takes its timeout port, or the rejected one when it has none.
  const atTimeout = gate.next?.timeout ?? gate.next?.rejected;
  const ways = waysOut(gate);
  return (
    <>
      <dl className="gate-next" data-gate-next>
        <dt>Approve</dt>
        <dd data-gate-after>{ways.approve}</dd>
        <dt>Reject</dt>
        <dd data-gate-rejected>{ways.reject}</dd>
        <dt>If nobody decides</dt>
        {gate.deadline ? (
          <dd>
            At <Time at={gate.deadline} /> it times out
            {atTimeout ? ` and the hosts go to "${atTimeout}"` : ''}
          </dd>
        ) : (
          // AFS-289: no timeout is said too, not left for the reader to guess from a missing line.
          <dd data-gate-no-timeout>It waits until someone decides: it has no time limit</dd>
        )}
      </dl>
      {gate.evidence && <EarlierCheck evidence={gate.evidence} />}
    </>
  );
}

/** AFS-412: the earlier check of the same operation, compared with this run. */
function EarlierCheck({ evidence }: { evidence: NonNullable<Gate['evidence']> }) {
  const check = evidence.checkRun;
  // AFS-431: whether these are the facts kept when the approval opened, or read now.
  const kept = evidence.state && evidence.state !== 'none' && evidence.state !== 'unverifiable';
  return (
    <div className="gate-part" data-gate-evidence data-evidence-state={evidence.state}>
      <p className="gate-part-label">Earlier check</p>
      {kept && (
        <p className="muted" data-evidence-kept>
          {evidenceWords(evidence, (t) => new Date(t).toLocaleString())}
        </p>
      )}
      {check ? (
        <>
          <p>
            <Link to={`/runs/${encodeURIComponent(check.id)}`}>Check run #{check.number}</Link>{' '}
            {WENT[check.state] ?? check.state}
            {check.endedAt ? `, ${ago(check.endedAt)}` : ''}
            {/* An older server's answer compared the commit only. */}
            {!check.compared && ` (${check.sameCommit ? 'same commit' : 'another commit'})`}
          </p>
          {check.compared && (
            <ul className="gate-compared">
              {comparedLines(check.compared).map((line) => (
                <li key={line.key} data-compared={line.key} data-is={line.is}>
                  {line.text}
                </li>
              ))}
            </ul>
          )}
        </>
      ) : evidence.state === 'legacy' || evidence.state === 'current' ? null : (
        <p>{evidenceWords(evidence)}</p>
      )}
    </div>
  );
}

/** AFS-146: who may decide a gate, by name, as a phrase. */
export function decidersText(gate: Gate): string {
  const names = gate.deciders ?? gate.approvers;
  // AFS-571: administrators may always, and were not in the line.
  return decidersWords(
    gate.administrators && names.length ? [...names, 'an administrator'] : names,
  );
}

/** AFS-146: a run's inputs as the approver reads them, secrets already shown as ***. */
function InputsLine({ inputs }: { inputs?: Record<string, unknown> | undefined }) {
  const entries = Object.entries(inputs ?? {});
  if (!entries.length) return null;
  const shown = (v: unknown) => {
    const t = typeof v === 'string' ? v : JSON.stringify(v);
    return t.length > 80 ? `${t.slice(0, 80)}…` : t;
  };
  return (
    <p className="muted" data-approval-inputs>
      Inputs:{' '}
      {entries.slice(0, 8).map(([name, value], i) => (
        <span key={name}>
          {i > 0 && ', '}
          <span className="mono">{name}</span> = {shown(value)}
        </span>
      ))}
      {entries.length > 8 ? ', …' : ''}
    </p>
  );
}

/** AFS-493: who chose what the run does, when that was not its launcher alone. */
function ThroughLines({ of }: { of: Parameters<typeof throughWords>[0] }) {
  const words = throughWords(of);
  return words.length ? <p>{words.join(' ')}</p> : null;
}

const STATUS_TONE: Record<string, string> = {
  // AFS-101: waiting is amber everywhere (a person must act), not the accent of something going.
  waiting: 'warn',
  approved: 'ok',
  rejected: 'bad',
  'timed out': 'bad',
  cancelled: '',
};

/**
 * AFS-185: a gate's status in the pages' words: a gate closed because its run was stopped says
 * so, as the run does ("cancelled" beside a run that reads "stopped" read as two things).
 */
const gateWord = (status: string): string => (status === 'cancelled' ? 'run stopped' : status);

/** AFS-571: nobody can decide: said where it matters, with the setting and the way to it. */
export function NobodyDecides({
  of,
  launching = false,
}: {
  of: NonNullable<Gate['nobodyDecides']>;
  /** Before the launch: what would happen. */
  launching?: boolean;
}) {
  return (
    <p className="notice warn" role="note" data-nobody-decides>
      {launching
        ? 'Nobody else on this server can decide it, and you may not decide a run you launch: it would wait without an answer. '
        : 'Nobody on this server can decide it now: it waits without an answer. '}
      {of.accessPage ? (
        <>
          To change that, {NOBODY_FIX}: <Link to={of.accessPage}>Govern › Access</Link>.
        </>
      ) : (
        <>An administrator can {NOBODY_FIX}, under Govern › Access.</>
      )}
    </p>
  );
}

/** AFS-571: the devices that fell out before the approval: a yes is not for them. */
function NotHere({ hosts, yours }: { hosts: NonNullable<Gate['notHere']>; yours: boolean }) {
  const [all, setAll] = useState(false);
  const shown = all ? hosts : hosts.slice(0, 5);
  return (
    <div data-gate-not-here>
      <p>
        <strong>{hosts.length === 1 ? '1 host' : `${hosts.length} hosts`} did not get here</strong>:{' '}
        {yours ? 'your' : 'the'} decision is not about {hosts.length === 1 ? 'it' : 'them'}.
      </p>
      <ul>
        {shown.map((h) => (
          <li key={h.name}>{absentWords(h)}</li>
        ))}
      </ul>
      {hosts.length > 5 && (
        <button type="button" className="secondary" onClick={() => setAll(!all)}>
          {all ? 'Fewer' : `All ${hosts.length}`}
        </button>
      )}
    </div>
  );
}

/** One gate: what it asks, who decided and why, or the form to decide. */
function GateCard({
  gate,
  mayDecide,
  why,
  run,
  of,
  onDecide,
  onUnsent,
}: {
  gate: Gate;
  mayDecide: boolean;
  /** The run it is of, as the question before a decision names it. */
  run: string;
  why?: string;
  /** AFS-312: the run it is of, where a page lists several runs' approvals. */
  of?: string;
  onDecide(decision: 'approved' | 'rejected', comment: string): Promise<void>;
  /** A page whose card goes with the decision says it itself. */
  onUnsent?(comment: string): void;
}) {
  const [unsent, setUnsent] = useState<string>();
  return (
    <div className="gate" data-gate={gate.node.key}>
      <p>
        <strong>{gate.node.title}</strong>{' '}
        <span className={`badge ${STATUS_TONE[gate.status] ?? ''}`}>
          {gate.status === 'waiting' ? 'waiting for a decision' : gateWord(gate.status)}
        </span>
      </p>
      {/* AFS-193: what the approvers decide: the approval's message, else its step's intent. */}
      {/* AFS-421: the message is Markdown with HTML, as the run rendered it; the intent is text. */}
      {gate.message ? (
        <div data-gate-message>
          <SummaryText text={gate.message} />
        </div>
      ) : gate.intent ? (
        <p data-gate-message>{gate.intent}</p>
      ) : null}
      {/* AFS-412: what this run found, labelled apart from the earlier check below. AFS-395:
          the summary the run computed; AFS-133: the hosts that wait here. */}
      {(gate.summary || (gate.hosts?.length ?? 0) + (gate.notHere?.length ?? 0) > 0) && (
        <div className="gate-part" data-gate-found>
          {gate.status === 'waiting' && <p className="gate-part-label">This run found</p>}
          {gate.summary && <SummaryText text={gate.summary} of={gate.node.key} />}
          {gate.hosts && gate.hosts.length > 0 && (
            <p data-gate-hosts>
              {gate.status === 'waiting' ? 'Hosts waiting' : 'Hosts it was for'} (
              {gate.hosts.length}): {gate.hosts.slice(0, 12).join(', ')}
              {gate.hosts.length > 12 ? ', …' : ''}
            </p>
          )}
          {gate.notHere && gate.notHere.length > 0 && (
            <NotHere hosts={gate.notHere} yours={mayDecide} />
          )}
        </div>
      )}
      {/* AFS-143: "waiting since" only while it waits; a decided one says when it was asked. */}
      {gate.status === 'waiting' ? (
        <p className="muted">
          {/* AFS-193: and for how long, as Home says it. */}
          Waiting since <Time at={gate.createdAt} /> ({span(gate.createdAt)})
          {/* AFS-133, AFS-146: who may decide, always, by name. AFS-211: as it is now, not as
              if it were decided. AFS-271: when it times out is said with what happens then. */}{' '}
          · Who decides: {gate.nobodyDecides ? 'nobody can now' : decidersText(gate)}
        </p>
      ) : (
        <p className="muted">
          Asked <Time at={gate.createdAt} />
        </p>
      )}
      {gate.status !== 'waiting' && (
        <p>
          {gateWord(gate.status)} by{' '}
          <span title={gate.decidedBy}>{gate.decidedByName ?? gate.decidedBy ?? 'nobody'}</span>
          {gate.decidedAt && (
            <>
              , <Time at={gate.decidedAt} />
            </>
          )}
          {gate.comment && <q className="comment">{gate.comment}</q>}
        </p>
      )}
      {gate.nobodyDecides && <NobodyDecides of={gate.nobodyDecides} />}
      {gate.status === 'waiting' && <Consequences gate={gate} />}
      {/* AFS-431: a decided one shows the evidence it was decided on, as it was kept. */}
      {gate.status !== 'waiting' && gate.evidence && <EarlierCheck evidence={gate.evidence} />}
      {gate.status === 'waiting' &&
        (mayDecide ? (
          <DecideForm
            gate={gate}
            run={run}
            of={of}
            onDecide={onDecide}
            onUnsent={onUnsent ?? setUnsent}
          />
        ) : (
          // AFS-193: why not (Who decides is already in the line above).
          <p className="muted" data-gate-why>
            {why ? `${why}.` : gate.nobodyDecides ? '' : `${decidersText(gate)} decides it.`}
          </p>
        ))}
      {unsent && !(gate.status === 'waiting' && mayDecide) && <Unsent comment={unsent} />}
    </div>
  );
}

/** R6T6: what an approver was writing when it stopped waiting for them: not sent, and not lost. */
function Unsent({ comment, of }: { comment: string; of?: string }) {
  return (
    <div className="notice warn" role="status" data-unsent>
      {of ? `${of} no longer waits` : 'This no longer waits'} for your decision: your comment was
      not sent. You had written: <q className="comment">{comment}</q>
    </div>
  );
}

/** A run as the question before a decision names it: what it is, and whether it changes hosts. */
export const runSaid = (run: {
  number: number;
  flow: { name: string };
  mode?: 'check' | 'real';
  operation?: { name: string } | undefined;
}): string =>
  `${run.flow.name} #${run.number}${run.operation && run.operation.name !== run.flow.name ? ` (${run.operation.name})` : ''}${
    run.mode ? `, a ${run.mode === 'real' ? 'real' : 'check'} run` : ''
  }`;

/** A run's approvals, on its page; read again whenever the run changes. */
export function RunApprovals({
  run,
  named,
  changed,
  inputs,
  onYours,
}: {
  run: string;
  /** The run, as `runSaid` says it. */
  named: string;
  changed: string;
  /** AFS-289: the run's inputs, said on the card as the inbox says them (they sit lower down). */
  inputs?: Record<string, unknown> | undefined;
  /** The run waits for this person's decision: the page brings this into sight. */
  onYours?: (() => void) | undefined;
}) {
  const gates = useLoad(() => api.runApprovals(run), [run, changed]);
  const asked = gates.data?.find((g) => g.status === 'waiting' && g.mayDecide)?.id;
  const onYoursRef = useRef(onYours);
  onYoursRef.current = onYours;
  useEffect(() => {
    if (asked) onYoursRef.current?.();
  }, [asked]);
  // AFS-312: once decided the form goes: the focus goes to the approvals' heading.
  const land = useFocusLanding();
  const heading = useRef<HTMLHeadingElement>(null);
  if (!gates.data?.length) return null;
  // One that waits is the tinted thing on the run's page (AFS-64).
  const waiting = gates.data.some((g) => g.status === 'waiting');
  const yours = gates.data.some((g) => g.status === 'waiting' && g.mayDecide);
  return (
    <section className={waiting ? 'panel decision' : 'panel'} aria-labelledby="run-approvals">
      <h2 id="run-approvals" ref={heading} tabIndex={-1}>
        {yours ? 'Your approval' : 'Approvals'}
      </h2>
      {waiting && <InputsLine inputs={inputs} />}
      {gates.data[0] && <ThroughLines of={gates.data[0]} />}
      {gates.data.map((g) => (
        <GateCard
          key={g.id}
          gate={g}
          run={named}
          mayDecide={g.mayDecide}
          {...(g.why ? { why: g.why } : {})}
          onDecide={async (decision, comment) => {
            // AFS-431: evidence changed since it was shown: the card shows it as it is now.
            await api
              .decide(run, g.node.id, decision, comment, g.evidence?.version)
              .catch((e: unknown) => {
                if (e instanceof ApiError && e.status === 409) gates.reload();
                throw e;
              });
            gates.reload();
            land(() => heading.current);
          }}
        />
      ))}
    </section>
  );
}

/** Everything that waits for a decision, that this person may see. */
export function ApprovalsPage() {
  // AFS-274: every workspace the person may see; `?workspace=<key>` narrows to one.
  const chosen = new URLSearchParams(useSearch()).get('workspace') ?? undefined;
  const workspaces = useLoad(api.workspaces, []);
  const list = useLoad(() => api.approvals(chosen), [chosen]);
  // A workspace the person no longer sees (a bookmark, a grant taken away) is let go, as Runs
  // lets go of a choice it does not know, not said as an error.
  const stale = Boolean(chosen) && list.failure instanceof ApiError && list.failure.status === 404;
  useEffect(() => {
    if (!stale) return;
    clearRefused();
    navigate('/approvals', { replace: true });
  }, [stale]);
  // AFS-133: what was just decided here, said until the next decision.
  const [decided, setDecided] = useState<{ text: string; run: string }>();
  // R6T6: a comment begun on one somebody else decided first: its card is gone from the list.
  const [unsent, setUnsent] = useState<{
    gate: string;
    of: string;
    comment: string;
    list: string | undefined;
  }>();
  // AFS-312: the decided item leaves the list: the focus goes to what was said of it.
  const land = useFocusLanding();
  const decidedNote = useRef<HTMLParagraphElement>(null);
  // Runs reach approvals while the page is open: it looks again now and then.
  useEffect(() => {
    const timer = setInterval(list.poll, 15_000);
    return () => clearInterval(timer);
  }, [list.poll]);
  const decidedList = useLoad(
    () => api.decidedApprovals(chosen).catch(() => []),
    [decided, chosen],
  );
  // AFS-146: the sidebar's count follows what this page reads (a run that arrived, one decided
  // elsewhere), not its own slower look.
  const count = list.data?.filter((a) => a.mayDecide).length;
  useEffect(() => {
    if (count !== undefined) window.dispatchEvent(new Event(APPROVALS_CHANGED));
  }, [count]);
  const mine = list.data?.filter((a) => a.mayDecide) ?? [];
  const others = list.data?.filter((a) => !a.mayDecide) ?? [];
  // The filter's choices are the approvals' own workspaces, as on Actions: who only approves
  // has no workspace in `/workspaces`. Kept while the page is open, so a narrowed list still
  // offers the others.
  const seen = useRef(new Map<string, { key: string; name: string }>()).current;
  for (const w of workspaces.data ?? []) seen.set(w.key, { key: w.key, name: w.name });
  for (const a of [...(list.data ?? []), ...(decidedList.data ?? [])])
    if (a.run.workspace) seen.set(a.run.workspace.key, a.run.workspace);
  // A chosen one with nothing in it yet is offered by its key, and not kept: it may be stale.
  const choices = [
    ...seen.values(),
    ...(chosen && !stale && !seen.has(chosen) ? [{ key: chosen, name: chosen }] : []),
  ].sort((a, b) => a.name.localeCompare(b.name));
  // Yours: each a tinted box with the decision in it (AFS-82). Others': plain rows with why not.
  const card = (a: NonNullable<typeof list.data>[number], yours: boolean) => (
    <li key={a.gate.id} className={yours ? 'decision' : 'approval-row'}>
      <p className="approval-run">
        <Link to={`/runs/${a.run.id}`}>
          {a.run.flow.name} #{a.run.number}
        </Link>{' '}
        <span className="muted">
          · launched by <span title={a.requestedBy}>{a.requestedByName ?? a.requestedBy}</span>
          {a.run.projectName && (
            <>
              {' '}
              ·{' '}
              {(a.run.workspace?.name ?? a.run.workspaceName)
                ? `${a.run.workspace?.name ?? a.run.workspaceName} / `
                : ''}
              {a.run.projectName}
            </>
          )}
          {a.run.mode && <> · {a.run.mode === 'real' ? 'real run' : 'check run'}</>}
        </span>
      </p>
      <InputsLine inputs={a.run.inputs} />
      <ThroughLines of={a} />
      <GateCard
        gate={a.gate}
        mayDecide={a.mayDecide}
        {...(a.why ? { why: a.why } : {})}
        run={runSaid(a.run)}
        of={`${a.run.flow.name} #${a.run.number}`}
        onUnsent={(comment) =>
          setUnsent({
            gate: a.gate.id,
            of: `"${a.gate.node.title}" of ${a.run.flow.name} #${a.run.number}`,
            comment,
            list: chosen,
          })
        }
        onDecide={async (decision, comment) => {
          await api
            .decide(a.run.id, a.gate.node.id, decision, comment, a.gate.evidence?.version)
            .catch((e: unknown) => {
              if (e instanceof ApiError && e.status === 409) list.reload();
              throw e;
            });
          setDecided({
            text: `You ${decision} "${a.gate.node.title}" of ${a.run.flow.name} #${a.run.number}.`,
            run: a.run.id,
          });
          list.reload();
          land(() => decidedNote.current);
        }}
      />
    </li>
  );
  return (
    <>
      <PageHead
        help="approvals.md"
        title="Approvals"
        lead={
          // AFS-211: one sentence when nothing waits, not two.
          list.data
            ? mine.length
              ? `${mine.length} waiting for you${others.length ? `, ${others.length} for others` : ''}.`
              : others.length
                ? `Nothing waits for you; ${others.length} for others.`
                : 'No run waits for a decision.'
            : undefined
        }
      >
        <WorkspaceFilter workspaces={choices} chosen={stale ? undefined : chosen} />
      </PageHead>
      {decided && (
        <p className="notice ok" role="status" ref={decidedNote} tabIndex={-1}>
          {decided.text} <Link to={`/runs/${decided.run}`}>Open the run</Link>
        </p>
      )}
      {/* Not when the person themselves went to another workspace's list. */}
      {unsent && unsent.list === chosen && !mine.some((a) => a.gate.id === unsent.gate) && (
        <Unsent comment={unsent.comment} of={unsent.of} />
      )}
      {!stale && <Loading state={list} />}
      {mine.length > 0 && (
        <section aria-labelledby="yours">
          <h2 id="yours">Yours to decide</h2>
          <ul className="approvals mine">{mine.map((a) => card(a, true))}</ul>
        </section>
      )}
      {others.length > 0 && (
        <section aria-labelledby="others">
          <h2 id="others">Waiting for others</h2>
          <ul className="approvals list">{others.map((a) => card(a, false))}</ul>
        </section>
      )}
      {decidedList.data && decidedList.data.length > 0 && (
        <section aria-labelledby="decided">
          <h2 id="decided">Decided lately</h2>
          <ul className="approvals list">
            {decidedList.data.slice(0, 20).map((a) => (
              <li key={a.gate.id} className="approval-row" data-decided={a.gate.status}>
                <p className="approval-run">
                  <Link to={`/runs/${a.run.id}`}>
                    {a.run.flow.name} #{a.run.number}
                  </Link>{' '}
                  <span className="muted">
                    · {a.gate.node.title}
                    {/* AFS-274: decided ones name their workspace too. */}
                    {a.run.workspace ? ` · ${a.run.workspace.name}` : ''}
                  </span>{' '}
                  <span className={`badge ${STATUS_TONE[a.gate.status] ?? ''}`}>
                    {gateWord(a.gate.status)}
                  </span>{' '}
                  <span className="muted">
                    {a.gate.decidedBy ? `by ${a.gate.decidedByName ?? a.gate.decidedBy}` : ''}
                    {a.gate.decidedAt && (
                      <>
                        , <Time at={a.gate.decidedAt} />
                      </>
                    )}
                  </span>
                </p>
                {a.gate.comment && <q className="comment">{a.gate.comment}</q>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
