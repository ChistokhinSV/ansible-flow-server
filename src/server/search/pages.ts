// The pages of the app menu and the other fixed pages, found by search by their words (AFS-69,
// AFS-367 R3E1-1: every menu page, by its menu name). Values only, no server code: the search
// box finds them as it is typed, and GET /api/v1/search returns them too.

export interface MenuPage {
  title: string;
  /** More words it is found by, besides its title. */
  words: string;
  to: string;
  /** Administrators only. */
  admin?: boolean;
  /** AFS-366: only for who may run an action (the menu shows Actions to them). */
  actions?: boolean;
}

/** The pages that are always there. */
export const PAGES: readonly MenuPage[] = [
  { title: 'Inbox', words: 'home start needs you waiting recent today', to: '/' },
  { title: 'Runs', words: 'runs history', to: '/runs' },
  { title: 'Runs › Queue', words: 'queue queued waiting runs workers', to: '/runs/queue' },
  { title: 'Approvals', words: 'approvals waiting decide', to: '/approvals' },
  {
    title: 'Operations',
    words: 'operations published forms self-service run actions',
    to: '/operations',
    actions: true,
  },
  // AFS-356 (R1E1-5): a workspace's Access, Environments and Credentials are its tabs.
  {
    title: 'Workspaces',
    words: 'workspaces all projects access grants environments credentials',
    to: '/workspaces',
  },
  { title: 'Library', words: 'library shared subflows', to: '/library' },
  {
    title: 'My account',
    words: 'my account profile email password tokens settings',
    to: '/account',
  },
  // AFS-289: the tokens page, Help and the guide are found by their names too.
  {
    title: 'Access tokens',
    words: 'access tokens api token mcp automation',
    to: '/account/tokens',
  },
  { title: 'Help', words: 'help documentation how to', to: '/help' },
  { title: 'User guide', words: 'guide user documentation manual docs', to: '/help/guide' },
  { title: 'API reference', words: 'api reference openapi docs', to: '/docs/api' },
  {
    title: 'People and groups',
    words: 'people users groups accounts service access',
    to: '/admin/people',
    admin: true,
  },
  {
    title: 'Server certificate',
    words: 'server certificate tls https settings',
    to: '/admin/certificate',
    admin: true,
  },
  {
    title: 'Sign-in',
    words:
      'sign-in oidc sso keycloak entra google provider login password ldap active directory ad',
    to: '/admin/sign-in',
    admin: true,
  },
  {
    title: 'Workers',
    words: 'workers worker remote register slots drain revoke',
    to: '/admin/workers',
    admin: true,
  },
  {
    title: 'Secret providers',
    words: 'secret providers secrets vault cyberark aws secrets manager',
    to: '/admin/secret-providers',
    admin: true,
  },
  { title: 'Audit log', words: 'audit log history who did what', to: '/admin/audit', admin: true },
  {
    title: 'Notifications',
    words: 'notifications email smtp webhook settings',
    to: '/admin/notifications',
    admin: true,
  },
  {
    title: 'Event streaming',
    words: 'event streaming syslog siem opentelemetry otlp otel traces collector audit',
    to: '/admin/streams',
    admin: true,
  },
  // AFS-200: the server's settings; each setting is found by the server's search too.
  {
    title: 'Settings',
    words: 'settings server configuration environment variables restart timeout retention limits',
    to: '/admin/settings',
    admin: true,
  },
];

const enc = encodeURIComponent;

/** The menu's pages of one workspace (Projects, Environments, Credentials; Access for admins). */
export function workspacePages(workspace: { key: string; name: string }): MenuPage[] {
  const at = `/w/${enc(workspace.key)}`;
  return [
    { title: `Projects · ${workspace.name}`, words: 'projects flows', to: at },
    {
      title: `Environments · ${workspace.name}`,
      words: 'environments execution images containers',
      to: `${at}/-/environments`,
    },
    {
      title: `Credentials · ${workspace.name}`,
      words: 'credentials secrets passwords keys tokens',
      to: `${at}/-/credentials`,
    },
    {
      title: `Access · ${workspace.name}`,
      words: 'access grants permissions',
      to: `${at}/-/access`,
      admin: true,
    },
  ];
}

/**
 * The pages whose title or words hold every word of the question, among those the person has:
 * the fixed pages and the pages of each workspace they see.
 */
export function pagesFor(
  question: string,
  who: {
    admin: boolean;
    /** May run an action (the menu shows Actions). */
    actions?: boolean;
    workspaces?: readonly { key: string; name: string }[];
  },
): MenuPage[] {
  const ws = question.toLowerCase().split(/\s+/).filter(Boolean);
  if (!ws.length) return [];
  const all = [...PAGES, ...(who.workspaces ?? []).flatMap(workspacePages)];
  return all.filter(
    (p) =>
      (who.admin || !p.admin) &&
      (!p.actions || who.actions || who.admin) &&
      ws.every((w) => `${p.title} ${p.words}`.toLowerCase().includes(w)),
  );
}
