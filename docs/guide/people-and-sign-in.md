# People, groups and access

[The guide](README.md)

## Access levels

![A workspace's Access matrix and single-flow exceptions](images/access.png)

Administrators have full access everywhere. Everyone else sees and does only what their **grants**
allow (unshared workspaces, projects, flows and runs return `404` as if absent; disallowed actions on
visible items return `403`). Grants apply to a user or group on a whole workspace, or as an
exception on a single flow:

| Level                    | What it allows                                                                                                |
| ------------------------ | ------------------------------------------------------------------------------------------------------------- |
| **Read** (`ro`)          | View projects, flows, operations, credential names and runs; `git clone` / `fetch` (workspace grant)          |
| **Operate** (`operator`) | Everything in Read, plus launch configured runs, stop runs and **Run again**                                  |
| **Edit** (`rw`)          | Everything in Operate, plus edit flows and files, `git push`, manage operations and schedules, debug          |
| **Approve** (`approve`)  | Decide [approval gates](approvals.md) and view runs they govern (combines with any level without lowering it) |
| **Manage** (`manage`)    | Everything in Edit, plus add, change and delete the workspace's projects and credentials                      |

- **Effective access**: a user gets the highest level across their personal and group grants. A
  grant on a single flow replaces the workspace level for _that_ flow only (single-flow grants do
  not expose repository files, commit history or `git clone`).
- **Manage**: for the people who run a workspace day to day, so a new project or credential does
  not wait for an administrator of the server. It is given on a whole workspace (never on one
  flow), by administrators only, beside a level or alone; it has no level to change, only **Take
  back Manage…**. Someone with Manage can point a mirrored project at any Git address the server
  can reach, so give it to people you would trust with that. Workspaces, access grants, people,
  secret providers and the server's settings stay with administrators.
- **May run**: lets someone run a specific [published operation](actions.md) without seeing
  anything else in the workspace. It is given in the operation's **Settings**, under **Operation's
  form › Who may run it**, and listed with the levels under **Govern › Access**.
- **Managing grants**: open **Govern › Access** (`/w/<workspace>/-/access`) to view the **Who can do
  what** matrix, click **Give access**, or open any row's **⋯** menu to change or revoke a grant in
  place. Someone who already has a level there (on the workspace, or on the same flow) is not
  offered another one: those levels are greyed out and **Change the level…** asks in their row
  instead. Approve and Manage can still be given beside a level. After **Give** the focus stays on what it
  said. Check your own effective access under **Account › Profile › Your access**.

## Local users, groups and CLI recovery

Administrators manage users, [service accounts](#service-accounts) and groups under **Govern ›
People** (`/admin/people`). A group's page counts its members in the **Members** heading and
says how many are ticked but not saved yet; **Find** says when it matches no one.

- **Passwords and sessions**: passwords require at least 12 characters with 5 distinct characters,
  cannot contain the login, and are stored as `argon2id` hashes. **After five wrong passwords for a
  login within 15 minutes, sign-in for that login waits.** Passwords being checked at the same moment
  count too. Sessions expire after 8 hours idle (7
  days max), and the last administrator cannot be demoted, disabled or deleted.
- **What depends on a person**: the question before **Disable** or **Delete** names the operations
  that tell them of runs, their schedules and signed links (these stop) and the approvals that wait
  for them.
- **What is open ends too**: when access is taken away (a grant or group, a token revoked or past its
  end, a sign-out, a disabled account), a run, draft or project someone was following live stops
  within about a second. The run itself goes on. A page left open does not count as using a session.
- **CLI recovery** when nobody can sign in — run via `docker compose exec server node dist/server.js
  user …` (Docker Compose) or `sudo /usr/local/bin/ansible-flow-server user …` (Linux service; use
  the full `/usr/local/bin` path with `sudo` on RHEL-family hosts):

| Command                                              | Action                                                 |
| ---------------------------------------------------- | ------------------------------------------------------ |
| `user list`                                          | List accounts, admin status, state and groups          |
| `user add <login> [--name] [--email] [--admin]`      | Create a user (prompts unseen for password)            |
| `user password <login>`                              | Reset password and end open sessions                   |
| `user disable <login>` / `user enable <login>`       | Disable (immediately ending sessions/tokens) or enable |
| `user admin <login> on\|off`                         | Grant or remove administrator                          |
| `user token <login> [--name] [--days] [--read-only]` | Mint and print a personal access token                 |

## Your account

**Account › Profile** (`/account`) holds your name, your email address (where notifications reach
you) and, for administrators, your webhook. **Your access** on it lists what your grants let you
do, workspace by workspace, in the same level names as **Govern › Access**.

Administrators see each person under **Govern › People**: their groups, their grants and the
tokens they hold. A token never reaches further than its owner: the token of someone who may only
read says **read, as its person may only read**, whatever it was made to allow.

## Access tokens

Git clients, the [Ansible Flow Designer](https://github.com/ChistokhinSV/ansible-flow-designer) VS
Code extension, scripts and [MCP agents](api-and-mcp.md#agents-mcp) authenticate with access tokens
(`afs_…`), created under **Account › Access tokens** (`/account/tokens`, up to 50 per user).

- Send as `Authorization: Bearer <token>` or as the HTTP Basic password for Git.
- Tokens are shown **once** (stored hashed): after **Make token** the focus is on the new token,
  after **I have copied it** on **Make a token**, and after **Revoke** on the note that says so.
  Revoking the token just made, before **I have copied it**, closes its box too.
  They expire in 90 days by default (up to 365 days), stop
  immediately when revoked or when their owner is disabled, and cannot create/revoke tokens or
  change passwords. An administrator's token adds users and service accounts, but not with a password,
  and makes nobody an administrator. Those require an interactive session.
- **Scoping options**: restrict a token to **one workspace** (`403 out_of_scope` outside it; the lists of
  workspaces, runs, approvals, the queue, the inbox and search give that workspace's only), mark it
  **read-only** (`403 read_only_token` on writes), or explicitly opt in to **MCP approvals**
  (`mcpApprovals`) or **MCP run control / debugging** (`mcpRunControl`).

## Service accounts

For CI pipelines and external automation, administrators create a **service account** under **Govern
› People** (`--service` on the CLI). Service accounts have no password, cannot sign in to the web
UI, receive workspace/flow grants like any user, and authenticate solely with tokens minted by an
administrator on the account's page.

## Single sign-on (OIDC) and LDAP

Administrators configure external sign-in under **Govern › Settings › Sign-in** (`/admin/sign-in`):

- **OIDC** (Keycloak, Microsoft Entra ID, Okta, Google, Authentik): register the callback URL shown
  on the page (`/api/v1/auth/oidc/<key>/callback`), configure issuer, client ID/secret and group
  claim mappings, and click **Test**. Test reads the issuer's discovery document (and says
  whether it offers PKCE); the client ID and secret are first checked at a real sign-in
  (Authorization Code + PKCE), so sign in once in a private window to try them. Untick **People
  may sign in with it** to turn a provider off: nobody signs in with it and it leaves the sign-in
  page. The **Settings** page counts the providers and directories that are off.
  - A sign-in is finished only in the browser that began it, so browsers must accept this server's
    cookies. With `AFS_PUBLIC_URL` set, whoever opens the server under another name is taken to
    that address to sign in.
- **LDAP / Active Directory**: start from the Active Directory or OpenLDAP preset (`ldaps://` or
  StartTLS), bind DN, search base/filter (including nested AD group matching) and group mappings.
  What only Active Directory has (disabled accounts, nested groups) is offered for it only.
  **Test** and **Sync now** say when **Where people are** names an entry the directory does not
  have (or an anonymous search may not see); a sync that cannot read it disables nobody.
  - **Directory sync** runs every `60` minutes by default (`0` syncs only at sign-in), and on demand
    with **Sync now**. Users who left the directory, were disabled in Active Directory or no longer
    match the **Person filter** are disabled here (ending open sessions and tokens immediately) and
    re-enabled if they return. A filter that does not read (a missing bracket) is refused when you
    save it. After a change to the filter, press **Sync now** and read how many it disabled. A
    filter that matches nobody at all is taken for a mistake: it disables nobody, and the sync
    says so. People it leaves out still cannot sign in, but whoever is signed in stays until you
    correct the filter or disable their account. The only administrator left is never disabled by a
    sync: the sync names them, so make another administrator, then sync again. **A directory that
    does not answer disables nobody, and an account disabled here manually stays disabled.**
  - While a directory cannot be asked (it is down, its certificate is not trusted, or this server's
    own bind password is wrong), people read that the directory could not be asked, not that their
    password is wrong. Such tries do not count towards the lock after wrong passwords. Accounts of
    this server sign in as usual; the server log names the directory.
- **How mapped groups and rights behave (OIDC and LDAP)**: at each sign-in (and LDAP sync), mapped
  groups and administrator rights that the provider or directory no longer returns are **taken
  back**, while groups and rights granted manually on this server are **kept**. Editing a group's
  members on this server keeps the mapped members mapped: the provider can still take them back. Removing a provider
  or directory keeps its user accounts and drops the groups, administrator rights and
  directory-driven disables it gave.
- **Passwords for administrators only**: once an OIDC provider or LDAP directory is enabled, you can
  restrict local passwords to administrators. The page names the providers and directories
  everyone else will sign in with before it asks; while none is on it does not ask and says why
  (the API refuses it with `409`).

The [API reference](/docs/api) lists every user, group, session, token, grant and sign-in endpoint
and who may call it.
