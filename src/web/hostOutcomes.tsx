// AFS-213 (ADR-0040 §5): one plain line per host of a run that ended, on the run's page (Details)
// and on an action's run page: "sw-edge-01: changed", "sw-edge-04: failed at Apply config,
// rollback ran · recovery not verified", "fw-01: unreachable", with the first error and Show in
// the output. AFS-407: under the run's hosts counted by where they ended ("5 hosts: 2 upgraded ·
// 1 rolled back · 2 skipped"); past 20 hosts the lines are grouped as they are counted, and each
// group opens.
import { effectText } from '@ansible-flow/core/run/effect';
import { outcomeText as outcomeWords, recoveryText } from '@ansible-flow/core/run/outcome';
import { type ReactNode, useState } from 'react';
import { call } from './api';
import { Link } from './router';
import { Loading, useLoad } from './ui';

export interface HostOutcomeLine {
  name: string;
  outcome:
    | 'changed'
    | 'not changed'
    | 'went well'
    | 'failed'
    | 'unreachable'
    | 'stopped'
    | 'not reached';
  ok: boolean;
  step?: { key: string; title: string };
  /** AFS-362: a stopped host's place against `step` (the header's words). */
  stoppedWhere?: 'before' | 'after' | 'at' | 'in';
  /** AFS-407: the end of the flow it reached; `label` is the word its count shows. */
  end?: { key: string; title: string; label: string; failed: boolean };
  /** AFS-407: a rollback step ran for it. */
  rolledBack?: true;
  /** AFS-407: what is known of the device after its rollback. */
  recovery?: 'verified' | 'failed' | 'not verified';
  error?: string;
  /**
   * AFS-439: what is known of the device itself, apart from what its steps reported to Ansible.
   * Servers before 2.0 do not say it.
   */
  effect?: 'verified' | 'none expected' | 'unknown';
  /** AFS-305: its approval let it go no further (rejected, or nobody decided in time). */
  notApproved?: 'rejected' | 'timed out';
  /** AFS-509: a check run skipped every task its playbook has for it: nothing was learned. */
  notChecked?: true;
  /** AFS-438: one masked line: what the task reported, or the generic line to the output. */
  reason?: { kind: 'reported' | 'generic'; text: string };
}

/** AFS-407: how many of the run's hosts ended in one place (an end of the flow, or a word). */
export interface OutcomeCount {
  key: string;
  label: string;
  count: number;
  failed?: true;
}

export interface RunHosts {
  hosts: HostOutcomeLine[];
  /** AFS-407: the run's hosts counted by where they ended (all of them, not this page). */
  counts?: OutcomeCount[];
  total: number;
  page: number;
  next?: number;
  going?: boolean;
  /** AFS-411: the ends the hosts reached, one block each on the Report. */
  ends?: {
    id: string;
    key: string;
    title: string;
    label: string;
    count: number;
    failed?: boolean;
  }[];
  /** AFS-411: the flow's outputs of this page's hosts, the table's columns. */
  outputs?: Record<string, Record<string, unknown>>;
}

/** Lines are grouped by outcome past this many hosts. */
export const GROUP_PAST = 20;

export const runHosts = (id: string, page = 1) =>
  call<RunHosts>('GET', `/runs/${encodeURIComponent(id)}/hosts${page > 1 ? `?page=${page}` : ''}`);

/**
 * AFS-485: the hosts of one count, asked for when the first page (500 hosts) does not have them
 * all: `held` are the ones it has, shown until the answer and when there is none.
 */
export function useCountHosts(
  run: string | undefined,
  key: string | undefined,
  held: readonly HostOutcomeLine[],
  count: number,
) {
  const asks = !!run && !!key && held.length < count;
  const state = useLoad(
    async () =>
      asks
        ? {
            key,
            data: await call<RunHosts>(
              'GET',
              `/runs/${encodeURIComponent(run)}/hosts?count=${encodeURIComponent(key)}`,
            ),
          }
        : undefined,
    [run, key, asks],
  );
  const got = asks && state.data?.key === key ? state.data?.data : undefined;
  return { lines: got?.hosts ?? held, outputs: got?.outputs, state };
}

/** The lines of a run that ended (undefined while it goes, or when they cannot be read). */
export function useRunHosts(id: string, over: boolean, changed?: string) {
  return useLoad(
    async () => (over ? await runHosts(id).catch(() => undefined) : undefined),
    [id, over, changed],
  ).data;
}

/** A line as the designer's words take it (they read the step's title only). */
export const withId = (line: Pick<HostOutcomeLine, 'outcome' | 'step' | 'stoppedWhere'>) => ({
  outcome: line.outcome,
  ...(line.step ? { step: { id: '', ...line.step } } : {}),
  ...(line.stoppedWhere ? { stoppedWhere: line.stoppedWhere } : {}),
});

/** "failed at Apply config", "changed": what happened to the host, without its name. */
export function outcomeText(line: HostOutcomeLine): string {
  // AFS-305: in the header's words: "not approved", not "failed", at the approval.
  if (line.notApproved) {
    const what = line.notApproved === 'rejected' ? 'not approved' : 'not decided in time';
    return line.step ? `${what} at ${line.step.title}` : what;
  }
  if (line.notChecked && line.outcome === 'went well')
    return 'not checked: a check run skips its tasks';
  // AFS-362: the designer's words, as the run's header says them: "stopped before Hold the host",
  // not "stopped at" it.
  return reportedWords(outcomeWords(withId(line)));
}

/**
 * AFS-439: "changed" is what the flow's steps reported to Ansible (in a check, what they would
 * change), not an effect checked on the device, and Ansible's PLAY RECAP counts the flow's own
 * tasks too: said as reported. As the server says it (`reportedWords` there).
 */
export const reportedWords = (words: string) =>
  words === 'changed' ? 'change reported' : words === 'not changed' ? 'no change reported' : words;

export { effectText };

const EFFECT_TITLE: Record<NonNullable<HostOutcomeLine['effect']>, string> = {
  verified: 'A step that verifies the change (or its recovery) went well for it after the change',
  'none expected': 'No step that ran for it could have changed the device',
  unknown:
    'A step whose effect the flow cannot show ran, a change went unchecked, or a step failed or was stopped',
};

const BAD = new Set(['failed', 'unreachable', 'stopped']);
/** AFS-407: the order of the counts that are not an end, after the ends (the designer's). */
const FIXED = [
  'rolled back',
  'recovery failed',
  'failed',
  'unreachable',
  'stopped',
  'not reached',
  'unknown',
  'not checked',
];

/** AFS-407: "5 hosts: 2 upgraded · 1 rolled back · 2 skipped"; undefined for no counts. */
export function countsText(counts: readonly OutcomeCount[] | undefined): string | undefined {
  if (!counts?.length) return undefined;
  const total = counts.reduce((n, c) => n + c.count, 0);
  return `${total} host${total === 1 ? '' : 's'}: ${counts.map((c) => `${c.count} ${c.label}`).join(' · ')}`;
}

/** AFS-407: the count a host is in, as the server counts it: where it ended. */
export function countOf(line: HostOutcomeLine): { key: string; label: string } {
  if (
    line.outcome === 'unreachable' ||
    line.outcome === 'stopped' ||
    line.outcome === 'not reached'
  )
    return { key: line.outcome, label: line.outcome };
  if (line.recovery === 'failed') return { key: 'recovery failed', label: 'recovery failed' };
  if (line.rolledBack) return { key: 'rolled back', label: 'rolled back' };
  if (line.notChecked && line.ok) return { key: 'not checked', label: 'not checked' };
  if (line.end) return { key: `end:${line.end.key}`, label: line.end.label };
  if (line.outcome === 'failed') return { key: 'failed', label: 'failed' };
  return { key: 'unknown', label: 'unknown' };
}

/** AFS-407: a count that needs a look: a host that did not go well, or an end that fails. */
const badCount = (key: string, counts?: readonly OutcomeCount[]) =>
  BAD.has(key) ||
  key === 'rolled back' ||
  key === 'recovery failed' ||
  !!counts?.find((c) => c.key === key)?.failed;

/** One count's hosts, folded; the ones the first page does not have are read when it opens. */
function OutcomeGroup({
  run,
  id,
  label,
  count,
  held,
  bad,
  first,
  row,
}: {
  run: string | undefined;
  id: string;
  label: string;
  count: number;
  held: readonly HostOutcomeLine[];
  bad: boolean;
  first: boolean;
  row: (line: HostOutcomeLine) => ReactNode;
}) {
  const [open, setOpen] = useState(first);
  const { lines, state } = useCountHosts(open ? run : undefined, id, held, count);
  return (
    <details className="oc-group" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <span className={bad ? 'oc-bad' : undefined}>{label}</span>{' '}
        <span className="muted">· {count}</span>
      </summary>
      <ul className="oc-list">{lines.map(row)}</ul>
      {open && lines.length < count && (
        <>
          <Loading state={state} />
          {!state.loading && (
            <p className="muted small">
              And {count - lines.length} more: the run's output names them all.
            </p>
          )}
        </>
      )}
    </details>
  );
}

function OutcomeRow({
  line,
  onOutput,
  more,
}: {
  line: HostOutcomeLine;
  onOutput?: (host: string) => void;
  more?: (host: string) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const bad = BAD.has(line.outcome) || !!line.rolledBack;
  const recovery = recoveryText(line);
  return (
    <li className="oc-line" data-host-outcome={line.outcome}>
      {/* AFS-170's row: the host's name opens what it did, step by step. */}
      {more ? (
        <button
          type="button"
          className="oc-host oc-open mono"
          aria-expanded={open}
          title={`What ${line.name} did`}
          onClick={() => setOpen(!open)}
        >
          {line.name}
        </button>
      ) : (
        <span className="oc-host mono" title={line.name}>
          {line.name}
        </span>
      )}
      <span className={`oc-what${bad ? ' oc-bad' : ''}`}>
        {outcomeText(line)}
        {recovery && (
          <>
            , <strong data-recovery={line.recovery}>{recovery}</strong>
          </>
        )}
        {/* AFS-407: the end it reached, by the word its count shows. */}
        {line.end && line.end.label !== line.outcome && (
          <span className="muted" data-end={line.end.key}>
            {' '}
            · {line.end.label}
          </span>
        )}
        {/* AFS-439: the device's effect, apart from what Ansible reported. */}
        {line.effect && (
          <span className="muted" data-effect={line.effect} title={EFFECT_TITLE[line.effect]}>
            {' '}
            · {effectText(line.effect)}
          </span>
        )}
      </span>
      {/* AFS-438: the reason line: what the task reported, or the generic line to the output
          where Ansible said only that a command failed. Servers before 2.0: the first error. */}
      {line.reason?.kind === 'generic' ? (
        <span className="oc-why" data-reason="generic">
          <span className="muted">{line.reason.text}</span>
          {onOutput && (
            <button type="button" className="link small" onClick={() => onOutput(line.name)}>
              Show in the output
            </button>
          )}
        </span>
      ) : (line.reason?.text ?? line.error) ? (
        <span className="oc-why" data-reason="reported">
          <q className="oc-error">{line.reason?.text ?? line.error}</q>
          {onOutput && (
            <button type="button" className="link small" onClick={() => onOutput(line.name)}>
              Show in the output
            </button>
          )}
        </span>
      ) : null}
      {open && more && <div className="oc-more">{more(line.name)}</div>}
    </li>
  );
}

/**
 * The lines, as a section titled Hosts. `onOutput` opens the output at the host's error; `more`
 * is what the host did, step by step, opened under its line.
 */
export function HostOutcomes({
  data,
  onOutput,
  more,
  run,
  heading = 'Hosts',
}: {
  data: RunHosts | undefined;
  onOutput?: (host: string) => void;
  more?: (host: string) => ReactNode;
  /** The run, to read the hosts of a count that the first page does not have. */
  run?: string;
  heading?: string;
}) {
  const lines = data?.hosts ?? [];
  if (!lines.length) return null;
  const row = (line: HostOutcomeLine) => (
    <OutcomeRow
      key={line.name}
      line={line}
      {...(onOutput ? { onOutput } : {})}
      {...(more ? { more } : {})}
    />
  );
  const grouped = lines.length > GROUP_PAST;
  const counts = data?.counts;
  const groups = new Map<string, { label: string; lines: HostOutcomeLine[] }>();
  if (grouped)
    for (const line of lines) {
      const c = countOf(line);
      const g = groups.get(c.key) ?? { label: c.label, lines: [] };
      groups.set(c.key, g);
      g.lines.push(line);
    }
  // AFS-485: a count none of whose hosts is on the first page is there too.
  if (grouped)
    for (const c of counts ?? [])
      if (c.count > 0 && !groups.has(c.key)) groups.set(c.key, { label: c.label, lines: [] });
  // As the counts are ordered (the flow's ends, then the words); what needs a look opens first.
  const order = (k: string) => {
    const at = counts?.findIndex((c) => c.key === k) ?? -1;
    return at >= 0 ? at : 100 + (k.startsWith('end:') ? -1 : FIXED.indexOf(k));
  };
  const first = [...groups.keys()]
    .sort((a, b) => order(a) - order(b))
    .find((k) => badCount(k, counts));
  const said = countsText(counts);
  // A group says itself what it does not list.
  const unlisted = grouped && counts?.length ? 0 : (data?.total ?? 0) - lines.length;
  return (
    <section className="hosts oc-hosts" aria-labelledby="oc-hosts" data-host-outcomes>
      <div className="section-head">
        <h2 id="oc-hosts">{heading}</h2>
        <span className="muted small">{data?.total ?? lines.length}</span>
      </div>
      {said && (
        <p className="oc-counts small" data-run-counts>
          {said}
        </p>
      )}
      {grouped ? (
        [...groups]
          .sort(([a], [b]) => order(a) - order(b))
          .map(([key, g]) => (
            <OutcomeGroup
              key={key}
              run={run}
              id={key}
              label={g.label}
              count={Math.max(g.lines.length, counts?.find((c) => c.key === key)?.count ?? 0)}
              held={g.lines}
              bad={badCount(key, counts)}
              first={key === first}
              row={row}
            />
          ))
      ) : (
        <ul className="oc-list">{lines.map(row)}</ul>
      )}
      {unlisted > 0 && (
        <p className="muted small">And {unlisted} more: the run's output names them all.</p>
      )}
    </section>
  );
}

/**
 * After a check run that went well: what Check did not test, and the next steps for who may take
 * each (Launch for real, Schedule, Make it an action).
 */
export function AfterCheck({
  onReal,
  schedule,
  action,
  isAction,
  notChecked = 0,
}: {
  onReal?: () => void;
  schedule?: string;
  action?: string;
  /** AFS-309: the configuration is an action already: `action` opens it, not makes one. */
  isAction?: boolean;
  /** AFS-509: how many hosts the check learned nothing about. */
  notChecked?: number;
}) {
  return (
    <section className="oc-after" aria-labelledby="oc-after" data-after-check>
      <h2 id="oc-after">
        {notChecked
          ? 'After a check run that did not check everything'
          : 'After a check run that went well'}
      </h2>
      {notChecked > 0 && (
        <p className="small" data-not-checked>
          <strong>
            It says nothing about {notChecked === 1 ? '1 host' : `${notChecked} hosts`}.
          </strong>{' '}
          Ansible skips commands, shells and scripts in a check, and there is no other task for{' '}
          {notChecked === 1 ? 'it' : 'them'}. A real run is the first time they run there.
        </p>
      )}
      <p className="small">
        Check mode reports what would change, where a step supports it. Tasks marked{' '}
        <code>check_mode: false</code> ran for real, and steps that depend on a real change were not
        tested.
      </p>
      {(onReal || schedule || action) && (
        <div className="oc-next">
          {onReal && (
            <button type="button" className="primary" onClick={onReal}>
              Launch for real
            </button>
          )}
          {schedule && (
            <Link to={schedule} className="button">
              Schedule
            </Link>
          )}
          {action && (
            <Link to={action} className="button">
              {isAction ? 'Open the published operation' : 'Publish it'}
            </Link>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * The line of the output where a host's error is: Ansible's "fatal: [host]" or "failed: [host]".
 * -1 when there is none.
 */
export function errorLineOf(output: string, host: string): number {
  const lines = output.split('\n');
  const name = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const at = new RegExp(`^(?:\\S*\\s*)?(?:fatal|failed|\\[ERROR\\]):? \\[${name}(?:[\\]\\s:-]|$)`);
  // Colours are in the kept output (AFS-96): they are not part of what is looked for.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: an escape sequence is what is removed
  const plain = (l: string) => l.replace(/\u001b\[[0-9;]*m/g, '');
  return lines.findIndex((l) => at.test(plain(l)));
}
