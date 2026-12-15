// AFS-213 (ADR-0040 §5): one plain line per host of a run that ended, on the run's page (Details)
// and on an action's run page: "sw-edge-01: changed", "sw-edge-04: failed at Apply config, put
// back as it was", "fw-01: unreachable", with the first error and Show in the output. Past 20
// hosts the lines are grouped by outcome, with counts, and each group opens.
import { outcomeText as outcomeWords } from '@ansible-flow/core/run/outcome';
import { type ReactNode, useState } from 'react';
import { call } from './api';
import { Link } from './router';
import { useLoad } from './ui';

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
  stoppedWhere?: 'before' | 'after' | 'at';
  putBack: boolean;
  error?: string;
  /** AFS-305: its approval let it go no further (rejected, or nobody decided in time). */
  notApproved?: 'rejected' | 'timed out';
}

export interface RunHosts {
  hosts: HostOutcomeLine[];
  total: number;
  page: number;
  next?: number;
  going?: boolean;
}

/** Lines are grouped by outcome past this many hosts. */
export const GROUP_PAST = 20;

export const runHosts = (id: string, page = 1) =>
  call<RunHosts>('GET', `/runs/${encodeURIComponent(id)}/hosts${page > 1 ? `?page=${page}` : ''}`);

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
  // AFS-362: the designer's words, as the run's header says them: "stopped before Hold the host",
  // not "stopped at" it.
  return outcomeWords(withId(line));
}

const BAD = new Set(['failed', 'unreachable', 'stopped']);
/** The order groups are shown in: what needs a look first. */
const ORDER = [
  'failed',
  'unreachable',
  'stopped',
  'not reached',
  'changed',
  'not changed',
  'went well',
];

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
  const bad = BAD.has(line.outcome) && !line.putBack;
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
        {line.putBack && (
          <>
            , <strong data-put-back>put back as it was</strong>
          </>
        )}
      </span>
      {line.error && (
        <span className="oc-why">
          <q className="oc-error">{line.error}</q>
          {onOutput && (
            <button type="button" className="link small" onClick={() => onOutput(line.name)}>
              Show in the output
            </button>
          )}
        </span>
      )}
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
  heading = 'Hosts',
}: {
  data: RunHosts | undefined;
  onOutput?: (host: string) => void;
  more?: (host: string) => ReactNode;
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
  const groups = new Map<string, HostOutcomeLine[]>();
  if (grouped)
    for (const line of lines) {
      const key = line.putBack ? 'put back' : line.outcome;
      groups.set(key, [...(groups.get(key) ?? []), line]);
    }
  const order = (k: string) => (k === 'put back' ? 0.5 : ORDER.indexOf(k));
  const unlisted = (data?.total ?? 0) - lines.length;
  return (
    <section className="hosts oc-hosts" aria-labelledby="oc-hosts" data-host-outcomes>
      <div className="section-head">
        <h2 id="oc-hosts">{heading}</h2>
        <span className="muted small">{data?.total ?? lines.length}</span>
      </div>
      {grouped ? (
        [...groups]
          .sort(([a], [b]) => order(a) - order(b))
          .map(([key, list], i) => (
            <details key={key} className="oc-group" open={i === 0 && key !== 'changed'}>
              <summary>
                <span className={BAD.has(key) ? 'oc-bad' : undefined}>
                  {key === 'put back' ? 'failed, put back as it was' : key}
                </span>{' '}
                <span className="muted">· {list.length}</span>
              </summary>
              <ul className="oc-list">{list.map(row)}</ul>
            </details>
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
}: {
  onReal?: () => void;
  schedule?: string;
  action?: string;
  /** AFS-309: the configuration is an action already: `action` opens it, not makes one. */
  isAction?: boolean;
}) {
  return (
    <section className="oc-after" aria-labelledby="oc-after" data-after-check>
      <h2 id="oc-after">After a check run that went well</h2>
      <p className="small">
        Check mode reports what would change. Tasks marked <code>check_mode: false</code> ran for
        real, and steps that depend on a real change were not tested.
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
