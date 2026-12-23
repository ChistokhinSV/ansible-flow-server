// AFS-274 (ADR-0039 §10): the parts of the server an administrator looks after, each with how it
// stands now and the page that changes it; the pages keep their own addresses. It reads what those
// pages read: no API of its own. AFS-200 (ADR-0041 §4): the first group of Govern › Settings,
// which took the Server page's place.
import type { ReactNode } from 'react';
import { api } from './api';
import { Link } from './router';
import { Scroll, useLoad } from './ui';

/** Where the guide says how an environment becomes the server's default image. */
const DEFAULT_IMAGE_GUIDE = '/help/guide/environments.md#default-image-and-awx-export';

const count = (n: number, one: string, many: string) =>
  n === 0 ? `no ${many}` : `${n} ${n === 1 ? one : many}`;

/**
 * How a part stands: "…" while it is read, "could not read" when its call failed (that part's
 * page says why), else its words. A failure is not the same as a part not set up.
 */
function stateOf<T>(load: { data?: T; error?: string }, words: (data: T) => ReactNode): ReactNode {
  if (load.error !== undefined) return 'could not read';
  if (load.data === undefined) return '…';
  return words(load.data);
}

/**
 * The parts with their own page, by the words the settings' search finds them by (AFS-370,
 * R3E5-2: "certificate" or "email" found no setting and hid this table).
 */
const PART_WORDS: Record<string, string> = {
  'Sign-in': 'sign-in login passwords single sign-on sso oidc directories ldap',
  'Secret providers': 'secret providers secrets vault credentials',
  'Server certificate': 'server certificate https tls',
  Notifications: 'notifications email smtp webhooks approvals',
  'Event streaming': 'event streaming audit log syslog otlp',
  'Default image': 'default image environment ee AFS_EE_IMAGE',
  'Upgrade report': 'upgrade report publications schedules pin commit branch scope devices',
};

/** The parts whose name or words have every word of `query` (all for none). */
export function partsMatching(query: string): string[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return Object.entries(PART_WORDS)
    .filter(([part, more]) => words.every((w) => `${part} ${more}`.toLowerCase().includes(w)))
    .map(([part]) => part);
}

export function ServerParts({ query = '' }: { query?: string } = {}) {
  const providers = useLoad(api.oidcProviders, []);
  const directories = useLoad(api.directories, []);
  const secrets = useLoad(api.secretProviders, []);
  const certificate = useLoad(api.certificate, []);
  const notify = useLoad(api.notifySettings, []);
  const streams = useLoad(api.streams, []);
  const image = useLoad(api.defaultEnvironment, []);
  const upgrade = useLoad(api.upgradeReport, []);

  const rows: { to: string; part: string; does: string; now: ReactNode }[] = [
    {
      to: '/admin/sign-in',
      part: 'Sign-in',
      does: 'How people sign in: passwords, single sign-on, directories',
      now: stateOf(providers, (p) =>
        stateOf(directories, (d) => {
          // AFS-305: one that is off is said so: it was counted as if people signed in with it.
          const off = p.filter((x) => !x.enabled).length + d.filter((x) => !x.enabled).length;
          return `${count(p.length, 'single sign-on provider', 'single sign-on providers')}, ${count(d.length, 'directory', 'directories')}${off ? ` (${off} off)` : ''}`;
        }),
      ),
    },
    {
      to: '/admin/secret-providers',
      part: 'Secret providers',
      does: 'Where credentials read their secret parts from',
      now: stateOf(secrets, (list) => count(list.length, 'provider', 'providers')),
    },
    {
      to: '/admin/certificate',
      part: 'Server certificate',
      does: 'The certificate the server speaks HTTPS with',
      now: stateOf(certificate, (c) => {
        const info = c.current?.info;
        if (c.tls === 'off') return 'HTTPS is a proxy’s: the server speaks plain HTTP';
        if (!info) return 'none installed';
        if (info.daysLeft <= 0) return 'it has ended';
        return `ends in ${info.daysLeft} ${info.daysLeft === 1 ? 'day' : 'days'}`;
      }),
    },
    {
      to: '/admin/notifications',
      part: 'Notifications',
      does: 'Email and webhooks: who is told of approvals and runs',
      now: stateOf(
        notify,
        (n) =>
          `${n.smtp ? 'email on' : 'no email'}, webhooks ${n.webhookKey ? 'signed' : 'not signed yet'}`,
      ),
    },
    {
      to: '/admin/streams',
      part: 'Event streaming',
      does: 'The audit log and runs, sent on to other systems',
      now: stateOf(streams, (list) => count(list.length, 'stream', 'streams')),
    },
    {
      // AFS-289: with no environment chosen, the guide's section on how to choose one, not this
      // page again.
      to: image.data?.environment?.workspaceKey
        ? `/w/${image.data.environment.workspaceKey}/environments/${image.data.environment.id}`
        : DEFAULT_IMAGE_GUIDE,
      part: 'Default image',
      does: 'The image runs get when they name none',
      now: stateOf(image, (i) =>
        i.environment ? (
          <>
            {i.environment.name}: <code>{i.image}</code>
          </>
        ) : (
          <>
            <code>{i.configured}</code>{' '}
            <span className="muted" data-default-image-hint>
              (the server's setting AFS_EE_IMAGE, until an environment's page makes that environment
              the default)
            </span>
          </>
        ),
      ),
    },
    {
      to: '/admin/upgrade-report',
      part: 'Upgrade report',
      does: 'Published operations and schedules with real runs that follow a branch, and publications with no device scope',
      now: stateOf(
        upgrade,
        (u) =>
          (u.publications.length + u.schedules.length
            ? `${count(u.publications.length, 'publication', 'publications')}, ${count(u.schedules.length, 'schedule', 'schedules')} to pin`
            : 'nothing follows a branch') +
          (u.unscoped?.length
            ? `; ${count(u.unscoped.length, 'publication', 'publications')} with no device scope`
            : ''),
      ),
    },
  ];
  const matching = new Set(partsMatching(query));
  const shown = rows.filter((r) => matching.has(r.part));
  if (!shown.length) return null;
  return (
    <div className="ledger" id="parts">
      <div className="ledger-head">
        <h2>Parts with their own page</h2>
      </div>
      <Scroll>
        <table className="server-parts">
          <thead>
            <tr>
              <th scope="col">Part</th>
              <th scope="col">What it is</th>
              <th scope="col">Now</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.part}>
                <td>
                  <Link to={r.to}>{r.part}</Link>
                </td>
                <td className="muted">{r.does}</td>
                <td>{r.now}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Scroll>
    </div>
  );
}
