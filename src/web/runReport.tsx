// AFS-411: the run Report's parts. A status block while the run goes (queued and why, the step it
// runs of how many, the approval it waits at with its deadline), one block per End its devices
// reached, and the devices as a table with a filter and a CSV export. The run-only progress page
// uses the same status words.
import { recoveryText } from '@ansible-flow/core/run/outcome';
import { type ReactNode, useState } from 'react';
import { api, call } from './api';
import {
  countOf,
  effectText,
  type HostOutcomeLine,
  type OutcomeCount,
  outcomeText,
  useCountHosts,
} from './hostOutcomes';
import { Link } from './router';
import { SummaryText } from './summaryText';
import { Loading, useLoad } from './ui';

export interface RunStatus {
  state: string;
  stepAt?: { at: number; of: number; title: string };
  devices?: number;
  waiting?: {
    step: string;
    by: string[];
    since: string;
    deadline?: string;
    timeout?: string;
    gate?: string;
  };
}

export const runStatus = (id: string) =>
  call<RunStatus>('GET', `/runs/${encodeURIComponent(id)}/status`);

/** "22:41": a time of today in the reader's own clock; another day keeps its date. */
export function clockOf(at: string, now = new Date(), locale?: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return at;
  const time = date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  return date.toDateString() === now.toDateString()
    ? time
    : `${date.toLocaleDateString(locale, { day: '2-digit', month: '2-digit' })} ${time}`;
}

const devicesWord = (n: number) => `${n} ${n === 1 ? 'device' : 'devices'}`;
const names = (by: readonly string[]) =>
  by.length <= 1 ? (by[0] ?? '') : `${by.slice(0, -1).join(', ')} or ${by.at(-1)}`;

/**
 * The status line of a run that goes, in one sentence: "Step 3 of 7: Save backup · 4 devices",
 * "Waiting for approval by Dana Whitfield since 22:41 · if nobody decides by 23:41 the run goes
 * on its timed out path". Undefined when there is nothing more to say than the run's state.
 */
export function statusWords(status: RunStatus | undefined, now = new Date()): string | undefined {
  if (!status) return undefined;
  if (status.state === 'waiting' && status.waiting) {
    const w = status.waiting;
    const by = w.by.length ? ` by ${names(w.by)}` : '';
    // Never that the steps before the gate changed nothing: they ran.
    const after = w.deadline
      ? ` · if nobody decides by ${clockOf(w.deadline, now)} the run goes on its timed out path${w.timeout ? ` (${w.timeout})` : ''}`
      : '';
    return `Waiting for approval at ${w.step}${by} since ${clockOf(w.since, now)}${after}`;
  }
  if (status.state === 'running' && status.stepAt) {
    const s = status.stepAt;
    return `Step ${s.at} of ${s.of}: ${s.title}${status.devices ? ` · ${devicesWord(status.devices)}` : ''}`;
  }
  return undefined;
}

/**
 * The Report's status block while the run goes: the run's number, then where it is. `fallback` is
 * the run's own status words (queued and why, paused), said when this has nothing more.
 * `decide` is the address of the decision, for those who may make it.
 */
export function StatusBlock({
  run,
  number,
  going,
  changed,
  fallback,
  decide = '#run-approvals',
}: {
  run: string;
  number: number;
  going: boolean;
  changed: string;
  fallback: ReactNode;
  decide?: string;
}) {
  const status = useLoad(
    async () => (going ? await runStatus(run).catch(() => undefined) : undefined),
    [run, going, changed],
  ).data;
  // The decision is linked only for who may make it.
  const gate = status?.waiting?.gate;
  const mayDecide = useLoad(
    async () =>
      gate
        ? !!(await api.runApprovals(run).catch(() => [])).find(
            (g) => g.node.id === gate && g.mayDecide,
          )
        : false,
    [run, gate],
  ).data;
  const words = statusWords(status);
  return (
    <div className="run-status-block" data-status-block>
      <p className="run-report-status" role="status" data-debug-reason tabIndex={-1}>
        <strong className="run-number">Run #{number}</strong>
        {' · '}
        {words ? <span data-status-words>{words}</span> : fallback}
      </p>
      {status?.waiting && mayDecide && (
        <p className="small">
          <a href={decide} data-status-decide>
            Decide {status.waiting.step}
          </a>
        </p>
      )}
    </div>
  );
}

export interface EndReached {
  id: string;
  key: string;
  title: string;
  label: string;
  count: number;
  failed?: boolean;
}

/**
 * One block per End the devices reached, with that End's summary: no single End's text stands
 * for the whole run.
 */
export function EndBlocks({
  ends,
  summaries,
}: {
  ends: readonly EndReached[] | undefined;
  summaries: Record<string, string> | undefined;
}) {
  if (!ends?.length) return null;
  return (
    <section className="run-ends" aria-labelledby="run-ends" data-run-ends>
      <h2 id="run-ends">Where the devices ended</h2>
      {ends.map((end) => {
        const text = summaries?.[end.id];
        return (
          <section
            key={end.key}
            className={`run-end${end.failed ? ' run-end-failed' : ''}`}
            aria-label={end.title}
            data-run-end={end.key}
          >
            <h3>
              {end.title}{' '}
              <span className="muted">
                · {devicesWord(end.count)}
                {end.label !== end.title ? ` ${end.label}` : ''}
              </span>
            </h3>
            {typeof text === 'string' && text.trim() ? (
              <SummaryText text={text} of={end.id} />
            ) : null}
          </section>
        );
      })}
    </section>
  );
}

const cellText = (v: unknown) => {
  const t = typeof v === 'string' ? v : JSON.stringify(v);
  return t === undefined ? '' : t;
};

/** AFS-575: a run keeps no host keys from one run to the next: where the guide says what to do. */
export function HostKeyHelp({ texts }: { texts: readonly (string | undefined)[] }) {
  return texts.some((t) => t?.includes('Host key verification failed')) ? (
    <p className="muted" data-host-key-help>
      A run knows only the host keys you give it.{' '}
      <Link to="/help/guide/credentials.md#host-keys-of-the-hosts-a-run-manages">
        How to give runs the hosts' keys
      </Link>
    </p>
  ) : null;
}

/**
 * The devices as a table: outcome, effect (AFS-439), recovery, the step it stopped at, the first error, one column
 * per flow output; filtered by where they ended (the counts), exported as CSV.
 */
export function DeviceTable({
  run,
  lines,
  counts,
  outputs,
  total,
  exportable,
}: {
  run: string;
  lines: readonly HostOutcomeLine[];
  counts: readonly OutcomeCount[] | undefined;
  outputs: Record<string, Record<string, unknown>> | undefined;
  total: number;
  exportable: boolean;
}) {
  const [only, setOnly] = useState('');
  const held = only ? lines.filter((l) => countOf(l).key === only) : lines;
  const of = only ? (counts?.find((c) => c.key === only)?.count ?? held.length) : total;
  // AFS-485: the lines are the run's first 500: a count's others are asked for when it is picked.
  const picked = useCountHosts(run, only || undefined, held, of);
  if (!lines.length) return null;
  const shown = picked.lines;
  const values = picked.outputs ? { ...outputs, ...picked.outputs } : outputs;
  const columns = [...new Set(Object.values(values ?? {}).flatMap((v) => Object.keys(v)))].sort();
  const said = counts?.length
    ? `${total} ${total === 1 ? 'device' : 'devices'}: ${counts.map((c) => `${c.count} ${c.label}`).join(' · ')}`
    : undefined;
  return (
    <section className="device-table" aria-labelledby="device-table" data-device-table>
      <div className="section-head">
        <h2 id="device-table">Devices</h2>
        <span className="muted small">{total}</span>
        {exportable && (
          <a
            className="button"
            href={`/api/v2/runs/${encodeURIComponent(run)}/hosts.csv`}
            download
            data-device-export
          >
            Export CSV
          </a>
        )}
      </div>
      {said && (
        <p className="oc-counts small" data-run-counts>
          {said}
        </p>
      )}
      {counts && counts.length > 1 && (
        <div className="device-tools">
          <label className="device-filter">
            Show{' '}
            <select value={only} onChange={(e) => setOnly(e.target.value)} data-device-filter>
              <option value="">all {total}</option>
              {counts.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label} ({c.count})
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      <div className="table-scroll">
        <table className="list device-rows">
          <thead>
            <tr>
              <th scope="col">Device</th>
              <th scope="col">Outcome</th>
              <th scope="col">Effect</th>
              <th scope="col">Recovery</th>
              <th scope="col">Step</th>
              <th scope="col">First error</th>
              {columns.map((c) => (
                <th key={c} scope="col" className="mono">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((line) => {
              const bad =
                ['failed', 'unreachable', 'stopped'].includes(line.outcome) || !!line.rolledBack;
              return (
                <tr key={line.name} data-device={line.name}>
                  <th scope="row" className={`mono${line.name.length > 32 ? ' long-name' : ''}`}>
                    {line.name}
                  </th>
                  <td className={bad ? 'oc-bad' : undefined}>
                    {outcomeText(line)}
                    {line.end && line.end.label !== line.outcome && (
                      <span className="muted"> · {line.end.label}</span>
                    )}
                  </td>
                  <td data-effect={line.effect}>{line.effect ? effectText(line.effect) : ''}</td>
                  <td>{line.recovery ? recoveryText(line) : ''}</td>
                  <td>{line.step?.title ?? ''}</td>
                  <td>
                    {/* AFS-450: the reason line the CSV and the host card say. */}
                    {(line.reason?.text ?? line.error) ? (
                      <q className="oc-error">{line.reason?.text ?? line.error}</q>
                    ) : (
                      ''
                    )}
                  </td>
                  {columns.map((c) => {
                    const text = cellText(values?.[line.name]?.[c]);
                    return (
                      <td key={c} className="mono" title={text}>
                        {text.length > 120 ? `${text.slice(0, 120)}…` : text}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <HostKeyHelp texts={shown.flatMap((l) => [l.reason?.text, l.error])} />
      {only && <Loading state={picked.state} />}
      {of > shown.length && !(only && picked.state.loading) && (
        <p className="muted small">
          And {of - shown.length} more: {exportable ? 'the CSV lists' : "the run's output names"}{' '}
          them all.
        </p>
      )}
    </section>
  );
}
