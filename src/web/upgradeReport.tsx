// AFS-436: publications and schedules with real runs that follow a branch: what each runs now.
// AFS-437: and the publications with no device scope.
// They keep working; a publication's own Settings pins it ("Run only ..."), a schedule's its
// commit.
import { keptBy } from './afterSave';
import { api, type Unscoped, type UpgradeItem, type V1Use } from './api';
import { Link } from './router';
import { Loading, PageHead, Scroll, useLoad } from './ui';

type Kept = NonNullable<Awaited<ReturnType<typeof api.upgradeReport>>['unusedValues']>[number];

const settingsOf = (i: Pick<UpgradeItem, 'workspaceKey' | 'projectKey' | 'operation'>) =>
  `/w/${encodeURIComponent(i.workspaceKey)}/${encodeURIComponent(i.projectKey)}/launch/${encodeURIComponent(i.operation)}/settings`;

function Rows({ items, kind }: { items: UpgradeItem[]; kind: 'publication' | 'schedule' }) {
  if (!items.length)
    return (
      <p className="muted" data-upgrade-none={kind}>
        {kind === 'publication'
          ? 'Every published operation with real runs runs one commit.'
          : 'Every schedule with real runs runs one commit.'}
      </p>
    );
  return (
    <Scroll>
      <table data-upgrade={kind}>
        <thead>
          <tr>
            <th scope="col">{kind === 'publication' ? 'Published operation' : 'Schedule'}</th>
            <th scope="col">Operation</th>
            <th scope="col">Follows</th>
            <th scope="col">Runs now</th>
          </tr>
        </thead>
        <tbody>
          {items.map((i) => (
            <tr key={i.schedule ?? i.operation}>
              <td>
                {kind === 'publication' ? i.title : i.name}
                {i.chosen && <span className="muted"> (chosen)</span>}
                {i.enabled === false && (
                  <>
                    {' '}
                    <span className="badge warn">off</span>
                  </>
                )}
              </td>
              <td>
                <Link to={settingsOf(i)}>
                  {i.workspaceKey}/{i.projectKey} · {i.operationName}
                </Link>
              </td>
              <td>{i.branch}</td>
              <td>{i.runs ? <code>{i.runs.slice(0, 12)}</code> : 'cannot be read'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Scroll>
  );
}

/** AFS-437: publications whose runs reach any device their form lets a runner pick. */
function UnscopedRows({ items }: { items: Unscoped[] }) {
  if (!items.length)
    return (
      <p className="muted" data-upgrade-none="scope">
        Every published operation has a device scope.
      </p>
    );
  return (
    <Scroll>
      <table data-upgrade="scope">
        <thead>
          <tr>
            <th scope="col">Published operation</th>
            <th scope="col">Operation</th>
            <th scope="col">Set up by</th>
          </tr>
        </thead>
        <tbody>
          {items.map((i) => (
            <tr key={i.operation}>
              <td>{i.title}</td>
              <td>
                <Link to={settingsOf(i)}>
                  {i.workspaceKey}/{i.projectKey} · {i.operationName}
                </Link>
              </td>
              <td>{i.owner ?? 'unknown'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Scroll>
  );
}

/** AFS-571: values kept for inputs flows no longer have: their runs are refused since 2.0. */
function UnusedRows({ items }: { items: Kept[] }) {
  if (!items.length)
    return (
      <p className="muted" data-upgrade-none="unused">
        Every kept value has its input.
      </p>
    );
  return (
    <Scroll>
      <table data-upgrade="unused">
        <thead>
          <tr>
            <th scope="col">Operation</th>
            <th scope="col">Input</th>
            <th scope="col">Kept as</th>
          </tr>
        </thead>
        <tbody>
          {items.map((i) => (
            <tr key={`${i.operation} ${i.name} ${i.schedule ?? ''}${i.form ?? i.stored ?? ''}`}>
              <td>
                <Link
                  to={
                    i.form
                      ? settingsOf(i)
                      : settingsOf(i).replace(/\/settings$/, i.schedule ? '/schedules' : '')
                  }
                >
                  {i.workspaceKey}/{i.projectKey} · {i.operationName}
                </Link>
              </td>
              <td>
                <code>{i.name}</code>
              </td>
              <td>{keptBy(i)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Scroll>
  );
}

/** AFS-435: who still calls /api/v1, which 2.1 removes. */
function V1Rows({ items }: { items: V1Use[] }) {
  if (!items.length)
    return (
      <p className="muted" data-upgrade-none="v1">
        Nothing has called /api/v1 since this server was upgraded.
      </p>
    );
  return (
    <Scroll>
      <table data-upgrade="v1">
        <thead>
          <tr>
            <th scope="col">Route</th>
            <th scope="col">Caller</th>
            <th scope="col">Calls</th>
            <th scope="col">Last</th>
          </tr>
        </thead>
        <tbody>
          {items.map((i) => (
            <tr key={`${i.route} ${i.caller}`}>
              <td>
                <code>{i.route}</code>
              </td>
              <td>{i.caller}</td>
              <td>{i.count}</td>
              <td>{new Date(i.lastAt).toLocaleString()}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Scroll>
  );
}

export function UpgradeReportPage() {
  const report = useLoad(api.upgradeReport, []);
  return (
    <>
      <PageHead
        title="Upgrade report"
        help="actions.md"
        lead="Published operations and schedules with real runs that use their branch's newest commit. They keep working; pin each to run one commit you have looked at."
      />
      {!report.data ? (
        <Loading state={report} />
      ) : (
        <>
          <section className="panel" aria-labelledby="upgrade-publications">
            <h2 id="upgrade-publications">Published operations</h2>
            <Rows items={report.data.publications} kind="publication" />
          </section>
          <section className="panel" aria-labelledby="upgrade-schedules">
            <h2 id="upgrade-schedules">Schedules</h2>
            <Rows items={report.data.schedules} kind="schedule" />
          </section>
          {report.data.unscoped && (
            <section className="panel" aria-labelledby="upgrade-scope">
              <h2 id="upgrade-scope">No device scope</h2>
              <p className="hint">
                Their runs reach any device their form lets a runner pick. Ask each owner to set a
                device scope in the operation's Settings.
              </p>
              <UnscopedRows items={report.data.unscoped} />
            </section>
          )}
          {report.data.unusedValues && (
            <section className="panel" aria-labelledby="upgrade-unused">
              <h2 id="upgrade-unused">Values without an input</h2>
              <p className="hint">
                Their flow no longer has the input. Before 2.0 the value was left out without a
                word; now the run does not start until it is removed or moved to another input.
              </p>
              <UnusedRows items={report.data.unusedValues} />
            </section>
          )}
          {report.data.v1Use && (
            <section className="panel" aria-labelledby="upgrade-v1">
              <h2 id="upgrade-v1">Calls to /api/v1</h2>
              <p className="hint">
                Since 2.0, /api/v1 answers only what 1.3 clients need; 2.1 removes it. Move each
                caller to /api/v2.
              </p>
              <V1Rows items={report.data.v1Use} />
            </section>
          )}
        </>
      )}
    </>
  );
}
