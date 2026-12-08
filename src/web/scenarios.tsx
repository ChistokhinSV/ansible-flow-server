// AFS-45 (ADR-0041 section 5, mock-up docs/design/1.4/scenarios.html): a flow's scenario tests in
// the pages. The server checks them at each commit (simulated at once, then in Ansible on a
// worker); these views say each commit's verdict, one commit's scenarios with the hosts that
// ended elsewhere, and check a commit on demand. The flow's page opens them as a panel over the
// canvas (the page has no tabs); the launch form and the project's History say a verdict in a word.
import { type ReactNode, useEffect, useState } from 'react';
import { api, type FlowScenarios, type ScenarioCommit, type ScenarioMark } from './api';
import { Link } from './router';
import { messageOf, Time, useLoad } from './ui';

type Check = NonNullable<FlowScenarios['check']>;
type Row = Check['scenarios'][number];
type Tone = 'good' | 'bad' | 'warn' | 'none';

/** How long a check that goes waits before it is read again. */
export const SCENARIO_POLL_MS = 3000;

/** A check still waiting for Ansible's results. */
export const checking = (state?: string) => state === 'queued' || state === 'running';

/**
 * A commit's verdict in a few words, as the lists mark it: "passed 5 of 5", "1 of 5 failed",
 * "simulated only", "not checked", "same as 4c5d6e7", "being checked".
 */
export function verdictMark(c: {
  verdict: ScenarioMark['verdict'];
  state?: string;
  passed?: number;
  total?: number;
  sameAs?: string;
}): { words: string; tone: Tone } {
  const tone: Tone =
    c.verdict === 'passed'
      ? 'good'
      : c.verdict === 'failed'
        ? 'bad'
        : c.verdict === 'simulated'
          ? 'warn'
          : 'none';
  if (c.sameAs) return { words: `same as ${c.sameAs.slice(0, 7)}`, tone };
  if (checking(c.state)) return { words: 'being checked', tone: 'none' };
  const total = c.total ?? 0;
  const passed = c.passed ?? 0;
  if (c.verdict === 'passed') return { words: `passed ${passed} of ${total}`, tone };
  if (c.verdict === 'failed') return { words: `${total - passed} of ${total} failed`, tone };
  if (c.verdict === 'simulated') return { words: 'simulated only', tone };
  return { words: 'not checked', tone };
}

/** A scenario's own verdict: from Ansible, or why it has none yet. */
export function rowMark(row: Pick<Row, 'state' | 'simulated'>): { words: string; tone: Tone } {
  switch (row.state) {
    case 'passed':
      return { words: 'passed', tone: 'good' };
    case 'failed':
      return { words: 'failed', tone: 'bad' };
    case 'queued':
    case 'running':
      return { words: 'being checked', tone: 'none' };
    default:
      // The check in Ansible did not run it: the simulation's verdict is all there is.
      return { words: row.simulated ? 'simulated: passed' : 'simulated: failed', tone: 'warn' };
  }
}

/** "Scenarios at a1b2c3d: passed 5 of 5", as the launch form and the flow's line say it. */
export function verdictLine(s: Pick<FlowScenarios, 'commit' | 'words' | 'hasScenarios'>): string {
  return s.hasScenarios
    ? `Scenarios at ${s.commit.slice(0, 7)}: ${s.words}`
    : `No scenarios at ${s.commit.slice(0, 7)}`;
}

/** What a scenario's hosts did, in one line when they all ended where expected. */
export function hostWords(row: Pick<Row, 'hosts' | 'failedHosts' | 'state'>): string[] {
  if (row.failedHosts?.length) return row.failedHosts;
  const n = row.hosts.length;
  if (!n) return [];
  const ends = [...new Set(row.hosts.map((h) => h.actual))];
  if (n === 1) return [`${row.hosts[0]?.host} ends at ${row.hosts[0]?.actual}`];
  return ends.length === 1 ? [`${n} of ${n} at ${ends[0]}`] : [`${n} of ${n} where expected`];
}

/** A verdict as a small mark: the words are read; the colour only repeats them. */
export function VerdictTag({
  mark,
  ...rest
}: {
  mark: { words: string; tone: Tone };
} & Record<`data-${string}`, string | boolean | undefined>) {
  return (
    <span className={`tag verdict verdict-${mark.tone}`} {...rest}>
      {mark.words}
    </span>
  );
}

/** Reads `reload` again while `going`, every few seconds: a check's results come as they end. */
export function usePollWhile(going: boolean, reload: () => void, ms = SCENARIO_POLL_MS) {
  useEffect(() => {
    if (!going) return;
    const timer = setTimeout(reload, ms);
    return () => clearTimeout(timer);
  });
}

/** The flow's address with its Scenarios panel open. */
export const scenariosAddress = (flowAddress: string) => `${flowAddress}?scenarios=1`;

/**
 * Checks a flow's scenarios at a commit, saying what came of it: the simulation at once, Ansible's
 * verdict as the job ends.
 */
export async function runCheck(
  project: string,
  flow: string,
  commit: string | undefined,
): Promise<{ ok: boolean; words: string }> {
  try {
    const done = await api.checkScenarios(project, flow, commit);
    const at = done.check.commit.slice(0, 7);
    return {
      ok: true,
      words: done.job
        ? `Scenarios at ${at}: ${done.words}; being checked in Ansible now.`
        : `Scenarios at ${at}: ${done.words}.`,
    };
  } catch (e) {
    return { ok: false, words: messageOf(e) };
  }
}

/** One commit's scenarios: a row per scenario, with the hosts that ended elsewhere. */
function CommitScenarios({
  data,
  error,
  canvasCommit,
  onShow,
}: {
  data?: FlowScenarios;
  error?: string;
  /** The commit the canvas shows: its scenarios can be shown on it. */
  canvasCommit?: string;
  onShow?(check: Check, name: string): void;
}) {
  if (error)
    return (
      <p className="notice error" role="alert">
        {error}
      </p>
    );
  if (!data) return <p className="muted">Loading…</p>;
  const check = data.check;
  const at = data.commit.slice(0, 7);
  const showable = !!onShow && !!check && data.commit === canvasCommit;
  return (
    <div className="scenario-commit" data-scenario-commit={data.commit}>
      <h3>
        At <code>{at}</code>: {data.hasScenarios ? data.words : 'no scenarios'}
      </h3>
      {check ? <p className="muted small">{checkFacts(check)}</p> : null}
      {!data.hasScenarios ? (
        <p className="muted">The flow has no scenarios file at this commit.</p>
      ) : !check ? (
        <>
          <p className="muted small">Not checked yet: Run scenarios checks this commit.</p>
          <ul className="plain scenario-rows">
            {(data.names ?? []).map((name) => (
              <li key={name} className="scenario-row">
                <span className="scenario-name">{name}</span>
                <VerdictTag mark={{ words: 'not checked', tone: 'none' }} />
              </li>
            ))}
          </ul>
        </>
      ) : (
        <ul className="plain scenario-rows">
          {check.scenarios.map((row) => (
            <li key={row.name} className="scenario-row" data-scenario={row.name}>
              <span className="scenario-name">{row.name}</span>
              <VerdictTag mark={rowMark(row)} data-scenario-verdict={row.state} />
              <span className="scenario-hosts">
                {hostWords(row).map((line) => (
                  <span key={line} className="block">
                    {line}
                  </span>
                ))}
                {row.engine === 'simulated' && row.needsAnsible?.length ? (
                  <span className="muted small block">
                    The simulation cannot judge it alone: {row.needsAnsible.join('; ')}
                  </span>
                ) : null}
                {row.error ? <span className="bad-text small block">{row.error}</span> : null}
              </span>
              {showable && row.result ? (
                <button
                  type="button"
                  className="small"
                  data-show-scenario
                  onClick={() => onShow?.(check, row.name)}
                >
                  Show on the canvas
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Where a check's verdict comes from, in a line. */
function checkFacts(check: Check): ReactNode {
  const who = check.reason === 'push' ? 'on a new commit' : check.by ? `by ${check.by}` : '';
  const image = check.image ? ` in ${check.image}` : '';
  return (
    <>
      Checked <Time at={check.at} /> {who}
      {check.sameAs
        ? `: nothing the scenarios depend on changed since ${check.sameAs.slice(0, 7)}, so its verdict holds.`
        : check.state === 'passed' || check.state === 'failed'
          ? `, then in Ansible${image}.`
          : checking(check.state)
            ? `: simulated; being checked in Ansible${image}, each result as it ends.`
            : check.state === 'error'
              ? `: simulated only; the check in Ansible did not finish${check.error ? ` (${check.error})` : ''}.`
              : ': simulated only.'}
    </>
  );
}

/**
 * The flow's Scenarios panel: the branch's commits that changed the flow or its scenarios, each
 * with its verdict, and one commit's scenarios. Who may launch the flow checks a commit now.
 */
export function FlowScenariosPanel({
  project,
  file,
  branch,
  canvasCommit,
  hasScenarios,
  mayRun,
  mayEdit,
  changed,
  onRun,
  onShow,
  onClose,
}: {
  project: string;
  file: string;
  branch: string;
  /** The commit the canvas shows (the branch's newest). */
  canvasCommit?: string;
  hasScenarios: boolean;
  /** Operator on the flow (or rw): may check scenarios. */
  mayRun: boolean;
  /** rw on the flow: told where scenarios are written when there are none. */
  mayEdit: boolean;
  /** Bumped when a check was asked elsewhere (the canvas's Run): read again. */
  changed: number;
  /** A check was asked here: what came of it, for the page to say. */
  onRun(commit: string | undefined, words: string, ok: boolean): void;
  onShow?(check: Check, name: string): void;
  onClose(): void;
}) {
  const [skip, setSkip] = useState(0);
  const [pages, setPages] = useState<ScenarioCommit[]>([]);
  const history = useLoad(
    () => api.scenarioHistory(project, file, skip),
    [project, file, skip, canvasCommit, changed],
  );
  // Each page read is added to the list; the first one anew when the branch moved.
  useEffect(() => {
    const got = history.data?.commits;
    if (!got) return;
    setPages((had) => {
      if (skip === 0) return got;
      const seen = new Set(had.map((c) => c.commit));
      return [...had, ...got.filter((c) => !seen.has(c.commit))];
    });
  }, [history.data, skip]);
  const [picked, setPicked] = useState<string>();
  const shown = picked ?? pages[0]?.commit ?? canvasCommit;
  const one = useLoad(
    async () => (shown ? api.scenarios(project, file, { commit: shown }) : undefined),
    [project, file, shown, changed],
  );
  const [busy, setBusy] = useState(false);
  usePollWhile(
    !busy && (checking(one.data?.check?.state) || pages.some((c) => checking(c.state))),
    () => {
      one.reload();
      if (skip === 0) history.reload();
    },
  );
  const run = async () => {
    if (busy) return;
    setBusy(true);
    const done = await runCheck(project, file, shown);
    setBusy(false);
    onRun(shown, done.words, done.ok);
    one.reload();
    if (skip === 0) history.reload();
    else setSkip(0);
  };
  const none = !hasScenarios && !pages.length && !history.loading;
  return (
    <section className="panel flow-scenarios" aria-labelledby="flow-scenarios" data-flow-scenarios>
      <div className="panel-head">
        <h2 id="flow-scenarios">Scenarios</h2>
        <span className="flow-scenarios-actions">
          {mayRun && !none ? (
            <button
              type="button"
              className="primary"
              disabled={busy || !shown}
              aria-busy={busy || undefined}
              data-run-scenarios
              onClick={() => void run()}
              title={shown ? `Check the scenarios at ${shown.slice(0, 7)} now` : undefined}
            >
              {busy ? 'Checking…' : 'Run scenarios'}
            </button>
          ) : null}
          <button type="button" className="link" onClick={onClose}>
            Close
          </button>
        </span>
      </div>
      {none ? (
        <p className="muted" data-no-scenarios>
          {mayEdit
            ? 'No scenarios yet: add them in VS Code or ask an agent with flow_scenarios.'
            : 'This flow has no scenarios.'}
        </p>
      ) : (
        <div className="flow-scenarios-body">
          <div className="scenario-commits">
            <h3>Commits on {history.data?.branch ?? branch}</h3>
            {history.error ? (
              <p className="notice error" role="alert">
                {history.error}
              </p>
            ) : null}
            {history.loading && !pages.length ? <p className="muted">Loading…</p> : null}
            <ul className="plain scenario-commit-list">
              {pages.map((c) => (
                <li key={c.commit}>
                  <button
                    type="button"
                    className="scenario-commit-item"
                    aria-pressed={c.commit === shown}
                    data-commit={c.commit}
                    onClick={() => setPicked(c.commit)}
                  >
                    <code>{c.commit.slice(0, 7)}</code>
                    <span className="commit-subject">
                      {c.head
                        ? 'Newest commit (changed neither file)'
                        : c.subject || '(no message)'}
                    </span>
                    <VerdictTag mark={verdictMark(c)} data-verdict={c.verdict} />
                  </button>
                </li>
              ))}
            </ul>
            {history.data?.next !== undefined ? (
              <button
                type="button"
                className="link"
                disabled={history.loading}
                onClick={() => setSkip(history.data?.next ?? 0)}
              >
                {history.loading ? 'Loading…' : 'Earlier commits'}
              </button>
            ) : null}
            <p className="muted small">
              Checked on each new commit of {history.data?.branch ?? branch}. A commit that changes
              nothing the scenarios depend on reuses the verdict.
            </p>
          </div>
          <CommitScenarios
            {...(one.data ? { data: one.data } : {})}
            {...(one.error ? { error: one.error } : {})}
            {...(canvasCommit ? { canvasCommit } : {})}
            {...(onShow ? { onShow } : {})}
          />
        </div>
      )}
    </section>
  );
}

/**
 * The launch form's line: the verdict of the commit it will run, with Run scenarios for who may
 * launch, and where the flow's scenarios are.
 */
export function LaunchScenarios({
  project,
  flow,
  commit,
  flowAddress,
  required,
  mayRun,
  changed = 0,
}: {
  project: string;
  flow: string;
  commit: string;
  flowAddress: string;
  /** The configuration refuses real runs without passing scenarios. */
  required: boolean;
  mayRun: boolean;
  /** Bumped when a check was asked elsewhere on the page: read again. */
  changed?: number;
}) {
  const [asked, setAsked] = useState(0);
  const now = useLoad(
    () => api.scenarios(project, flow, { commit }),
    [project, flow, commit, asked, changed],
  );
  usePollWhile(checking(now.data?.check?.state), now.reload);
  const [said, setSaid] = useState<string>();
  const [busy, setBusy] = useState(false);
  // A flow without scenarios says nothing of them, unless its real runs need them.
  if (!now.data) return required ? <Fact>{now.error ?? 'Loading…'}</Fact> : null;
  if (!now.data.hasScenarios)
    return required ? (
      <Fact>
        <span data-launch-scenarios="none">
          none at <code>{commit.slice(0, 7)}</code>
          <span className="bad-text">: real runs of this configuration are refused</span>
        </span>
      </Fact>
    ) : null;
  const blocked = required && now.data.verdict !== 'passed';
  return (
    <Fact>
      <span data-launch-scenarios={now.data.verdict}>
        <Link to={scenariosAddress(flowAddress)}>{verdictLine(now.data)}</Link>
        {blocked ? (
          <span className="bad-text"> · real runs are refused until they pass in Ansible</span>
        ) : null}
        {mayRun && now.data.verdict !== 'passed' && !checking(now.data.check?.state) ? (
          <>
            {' '}
            <button
              type="button"
              className="link"
              disabled={busy}
              data-launch-run-scenarios
              onClick={async () => {
                setBusy(true);
                const done = await runCheck(project, flow, commit);
                setBusy(false);
                setSaid(done.words);
                setAsked((n) => n + 1);
              }}
            >
              {busy ? 'Checking…' : 'Run scenarios'}
            </button>
          </>
        ) : null}
        {said ? (
          <span className="muted small block" role="status">
            {said}
          </span>
        ) : null}
      </span>
    </Fact>
  );
}

/** A line of the launch form's facts. */
function Fact({ children }: { children: ReactNode }) {
  return (
    <>
      <dt>Scenarios</dt>
      <dd>{children}</dd>
    </>
  );
}

/**
 * The project's History: a small verdict per commit for the flows with scenarios checked there,
 * each flow by its title.
 */
export function HistoryVerdicts({
  marks,
  title,
}: {
  marks?: ScenarioMark[];
  title(flow: string): string;
}) {
  if (!marks?.length) return null;
  return (
    <span className="history-verdicts">
      {marks.map((m) => {
        const mark = verdictMark(m);
        return (
          <VerdictTag
            key={m.flow}
            mark={{ ...mark, words: `${title(m.flow)}: ${mark.words}` }}
            data-history-verdict={m.verdict}
          />
        );
      })}
    </span>
  );
}
