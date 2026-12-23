// AFS-436: publications and schedules with real runs that follow a branch: what each runs now.
// They keep working; a publication's own Settings pins it ("Run only ..."), a schedule's its
// commit.
import { api, type UpgradeItem } from './api';
import { Link } from './router';
import { Loading, PageHead, Scroll, useLoad } from './ui';

const settingsOf = (i: UpgradeItem) =>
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
                {i.enabled === false && <span className="badge warn">off</span>}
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
        </>
      )}
    </>
  );
}
