// AFS-45 (ADR-0041 section 5, mock-up docs/design/1.4/scenarios.html): a flow's scenario tests in
// the pages. The server checks them at each commit (simulated at once, then in Ansible on a
// worker); these views say each commit's verdict, one commit's scenarios with the hosts that
// ended elsewhere, and check a commit on demand. The flow's page opens them as a panel over the
// canvas (the page has no tabs); the launch form and the project's History say a verdict in a word.
import { type ReactNode, useEffect, useRef, useState } from 'react';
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
  /** The commit marked: a verdict "same as" itself is its own (AFS-359 R1E4-7). */
  commit?: string;
}): { words: string; tone: Tone } {
  const tone: Tone =
    c.verdict === 'passed'
      ? 'good'
      : c.verdict === 'failed'
        ? 'bad'
        : c.verdict === 'simulated'
          ? 'warn'
          : 'none';
  const same = sameAsOther(c);
  if (same) return { words: `same as ${same.slice(0, 7)}`, tone };
  if (checking(c.state)) return { words: 'being checked', tone: 'none' };
  const total = c.total ?? 0;
  const passed = c.passed ?? 0;
  if (c.verdict === 'passed') return { words: `passed ${passed} of ${total}`, tone };
  if (c.verdict === 'failed') return { words: `${total - passed} of ${total} failed`, tone };
  if (c.verdict === 'simulated') return { words: 'simulated only', tone };
  return { words: 'not checked', tone };
}

/**
 * The other commit a verdict is reused from; none when it names the commit itself (AFS-359 R1E4-7:
 * a check asked again at a commit already checked read "nothing changed since" that commit).
 */
export const sameAsOther = (c: { sameAs?: string; commit?: string }) =>
  c.sameAs && c.sameAs !== c.commit ? c.sameAs : undefined;

/**
 * A check made of an earlier one's verdict (nothing the scenarios depend on changed): the server
 * ends it the moment it makes it, and nothing ran in Ansible for it.
 */
export const reusedCheck = (c: Pick<Check, 'state' | 'at' | 'endedAt' | 'sameAs'>) =>
  !!c.sameAs ||
  ((c.state === 'passed' || c.state === 'failed') && !!c.endedAt && c.endedAt === c.at);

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
  // The timer outlives a redraw: started anew at each one, a page that redraws more often than
  // `ms` never read again, and kept saying "being checked" (AFS-575).
  const latest = useRef(reload);
  latest.current = reload;
  useEffect(() => {
    if (!going) return;
    const timer = setInterval(() => latest.current(), ms);
    return () => clearInterval(timer);
  }, [going, ms]);
}

/** How long a commit that came while the page was open is read again for its check to show. */
export const FRESH_CHECK_MS = 90_000;

/**
 * AFS-359 R1E4-3: whether the page waits for the server to check a commit that came while it was
 * open (`since`: when it came; 0 for the commit the page opened at): the server checks a new
 * commit a moment after it is made, so its first reading says "not checked".
 */
export function freshCheckAwaited(
  data: Pick<FlowScenarios, 'hasScenarios' | 'check'> | undefined,
  since: number,
  now: number,
): boolean {
  return !!since && !!data?.hasScenarios && !data.check && now - since < FRESH_CHECK_MS;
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
): Promise<CheckSaid> {
  try {
    const done = await api.checkScenarios(project, flow, commit);
    const at = done.check.commit.slice(0, 7);
    const same = sameAsOther(done.check);
    return {
      ok: true,
      commit: done.check.commit,
      check: { id: done.check.id, at: done.check.at },
      ...(done.job ? { job: done.job } : {}),
      // AFS-359 R1E4-7: a check that reuses a verdict ends at once: said so, else nothing seemed
      // to happen.
      words: done.job
        ? `Scenarios at ${at}: ${done.words}; being checked in Ansible now.`
        : `Scenarios at ${at}: ${done.words}. Nothing they depend on changed since ${same ? same.slice(0, 7) : 'the last check'}, so that verdict holds.`,
    };
  } catch (e) {
    return { ok: false, words: messageOf(e) };
  }
}

/** What a check asked here came to, as said beside where it was asked. */
export interface CheckSaid {
  ok: boolean;
  words: string;
  /** The commit checked. */
  commit?: string;
  /** The check asked, and when it was made: a reading of an earlier one says nothing of it. */
  check?: { id: string; at: string };
  /** The job that checks it in Ansible: the words go stale once it ends. */
  job?: string;
}

/**
 * The words about a check asked here, as they stand now: "being checked in Ansible now" gives way
 * to the verdict once the check ended (AFS-358 R1E3-5: the line kept saying it after the link
 * beside it read "passed 2 of 2"). A reading from before this check was made still has the commit's
 * earlier check, with that one's verdict: it is not what came of this one.
 */
export function checkWords(
  said: CheckSaid,
  now: Pick<FlowScenarios, 'commit' | 'words' | 'check'> | undefined,
): string {
  if (!said.job || !now?.check || now.commit !== said.commit || checking(now.check.state))
    return said.words;
  if (said.check && now.check.id !== said.check.id && !(now.check.at > said.check.at))
    return said.words;
  return `Scenarios at ${now.commit.slice(0, 7)}: ${now.words}.`;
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
      {reusedCheck(check)
        ? `: nothing the scenarios depend on changed since ${sameAsOther(check)?.slice(0, 7) ?? 'an earlier check'}, so its verdict holds.`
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
  current,
  onRun,
  onShow,
  onClose,
}: {
  project: string;
  file: string;
  branch: string;
  /** The commit the canvas shows (the branch's newest). */
  canvasCommit?: string;
  /** Whether the flow has scenarios at the commit the canvas shows. */
  hasScenarios: boolean;
  /**
   * The page's reading of the scenarios at the canvas's commit: shown as it is, so the page's line,
   * this panel and the canvas say one verdict (AFS-359 R1E4-3: three verdicts after a save). The
   * page reads it again while a check goes.
   */
  current?: FlowScenarios;
  /** Operator on the flow (or rw): may check scenarios. */
  mayRun: boolean;
  /** rw on the flow: told where scenarios are written when there are none. */
  mayEdit: boolean;
  /** Bumped when a check was asked elsewhere (the canvas's Run): read again. */
  changed: number;
  /** A check was asked here: what came of it, for the page to say. */
  onRun(said: CheckSaid): void;
  onShow?(check: Check, name: string): void;
  onClose(): void;
}) {
  const [skip, setSkip] = useState(0);
  const [pages, setPages] = useState<ScenarioCommit[]>([]);
  // AFS-350: a flow without scenarios lists no commits "not checked": it says how to add them.
  const none = !hasScenarios;
  // Read again when the page's reading of the newest commit moves (a check began or ended).
  const currentState = `${current?.check?.id ?? ''} ${current?.check?.state ?? ''}`;
  const history = useLoad(
    async () => (none ? undefined : api.scenarioHistory(project, file, skip)),
    [project, file, skip, canvasCommit, changed, none, currentState],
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
  const ownReading = !!current && shown === current.commit;
  const other = useLoad(
    async () =>
      shown && !ownReading && !none ? api.scenarios(project, file, { commit: shown }) : undefined,
    [project, file, shown, changed, ownReading, none],
  );
  const one = ownReading ? { data: current, error: undefined } : other;
  const [busy, setBusy] = useState(false);
  // The page reads its own commit again while it is checked; this panel an older one, and the
  // list.
  usePollWhile(
    !busy &&
      ((!ownReading && checking(other.data?.check?.state)) || pages.some((c) => checking(c.state))),
    () => {
      if (!ownReading) other.poll();
      if (skip === 0) history.poll();
    },
  );
  const runButton = useRef<HTMLButtonElement>(null);
  const run = async () => {
    if (busy || !shown) return;
    setBusy(true);
    const done = await runCheck(project, file, shown);
    setBusy(false);
    onRun(done);
    if (!ownReading) other.reload();
    if (skip === 0) history.reload();
    else setSkip(0);
    // AFS-359 R1E4-7: the focus stays on the button pressed (it was lost to the page's body).
    runButton.current?.focus();
  };
  return (
    <section className="panel flow-scenarios" aria-labelledby="flow-scenarios" data-flow-scenarios>
      <div className="panel-head">
        <h2 id="flow-scenarios">Scenarios</h2>
        <span className="flow-scenarios-actions">
          {mayRun && !none ? (
            <button
              ref={runButton}
              type="button"
              className="primary"
              // Not `disabled` while it checks: a disabled button drops the keyboard's focus.
              disabled={!shown}
              aria-disabled={busy || undefined}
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
  onBlocked,
  onRead,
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
  /**
   * AFS-358 R1E3-7: whether a real run would be refused for the scenarios now, each time that
   * changes, so the form need not ask "Run … for real?" to be refused after.
   */
  onBlocked?(blocked: boolean): void;
  /** Each reading: what the page says elsewhere of a check it asked follows it. */
  onRead?(now: FlowScenarios): void;
}) {
  const now = useLoad(() => api.scenarios(project, flow, { commit }), [project, flow, commit]);
  // Read again as the same thing: a reading that fails then keeps the line and is asked again, else
  // the page would miss how the check ended.
  const { reload } = now;
  useEffect(() => {
    if (changed) reload();
  }, [changed, reload]);
  usePollWhile(checking(now.data?.check?.state), now.poll);
  const [said, setSaid] = useState<CheckSaid>();
  const [busy, setBusy] = useState(false);
  const status = useRef<HTMLSpanElement>(null);
  const blockedNow = required && !!now.data && now.data.verdict !== 'passed';
  const tell = useRef(onBlocked);
  tell.current = onBlocked;
  const read = useRef(onRead);
  read.current = onRead;
  useEffect(() => {
    if (now.data) read.current?.(now.data);
  }, [now.data]);
  useEffect(() => {
    if (now.data) tell.current?.(blockedNow);
  }, [blockedNow, now.data]);
  // AFS-358 R1E3-6: Run scenarios goes once pressed (the check waits); the focus goes to what it
  // said, not to the page's body.
  // biome-ignore lint/correctness/useExhaustiveDependencies: looked at again as each reading comes (the button goes then)
  useEffect(() => {
    if (said && document.activeElement === document.body) status.current?.focus();
  }, [said, now.data]);
  // A flow without scenarios says nothing of them, unless its real runs need them.
  if (!now.data) return required ? <Fact>{now.error ?? 'Loading…'}</Fact> : null;
  if (!now.data.hasScenarios)
    return required ? (
      <Fact>
        <span data-launch-scenarios="none">
          none at <code>{commit.slice(0, 7)}</code>
          <span className="bad-text">: real runs of this operation are refused</span>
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
              aria-disabled={busy || undefined}
              data-launch-run-scenarios
              onClick={async () => {
                if (busy) return;
                setBusy(true);
                const done = await runCheck(project, flow, commit);
                setBusy(false);
                setSaid(done);
                reload();
              }}
            >
              {busy ? 'Checking…' : 'Run scenarios'}
            </button>
          </>
        ) : null}
        {said ? (
          <span className="muted small block" role="status" tabIndex={-1} ref={status}>
            {checkWords(said, now.data)}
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
