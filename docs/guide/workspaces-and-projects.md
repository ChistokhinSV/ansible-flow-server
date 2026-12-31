# Workspaces, projects and Git

[The guide](README.md)

![A project's Overview tab](images/project.png)

A **workspace** groups a team's projects, environments, credentials and access grants. A **project**
is a Git repository containing flows (`*.flow.yaml`), playbooks, roles and inventories.

## Hosted vs mirrored projects

A new server has one workspace, **Default**, made with the first administrator. Rename it in its
settings, or leave it: a team that needs one workspace never has to think about them.

Administrators create workspaces (**All workspaces › Add workspace**). Projects (**Build ›
Projects › Add project**) are created, changed and deleted by administrators and by people with
[**Manage**](people-and-sign-in.md) on the workspace:

- **Server-hosted repository** (no external URL): the server stores and serves the Git repository.
- **Mirrored external repository** (`https://…`, `ssh://…` or `git@host:path`, also `git@host:/path/from/the/root`; URLs containing
  passwords are refused, and local folders require `AFS_GIT_LOCAL=on`): the server mirrors your Git
  host, signing in with a workspace [credential](credentials.md) (`git_token` or `login` for HTTPS,
  `ssh_key` for SSH).
  - **SSH host keys** are trusted on first use (`<data>/repos/known_hosts`, fingerprint shown on
    **Settings**). **If a remote host later presents a different key, the project stops syncing**
    with a reason until an administrator verifies it and clicks **Accept the new host key**.
  - **A source that redirects**: a redirect on the same host (a renamed repository, an address typed
    without `.git`) is followed. The project's credential is never sent to another host or port, or
    over plain `http`: the project then shows where the source points and that nothing was read or
    pushed. If you trust that address, set it as the project's repository address,
    with a credential made for that server.
  - **Empty mirrors**: an external mirror with no commits yet (empty upstream or not yet fetched)
    has **no Files tab and no New flow button** — push the initial commit to the upstream repository
    with Git first, then let the server poll or click **Look at the source now**.
  - **Refused saves**: when your Git host refuses a save or a new branch (a protected branch, a rule
    for commits), the page shows the host's own reason, and nothing is kept on the server.

On a project's **Overview**, flows that share a title also show their file paths, so they can be
told apart. A flow whose checks found errors or warnings has a badge with the count; it opens the
flow, where they are shown on its steps. **Add project** says a key the workspace already has while
it is typed. Administrators rename a project or change its description under **Settings › Name and
branch**.

The project's status badge shows **up to date**, **not read yet**, **empty**, or **cannot be read**
(what was fetched last can still be read, but nothing launches from any branch, by hand, on a schedule
or by a link, until the source can be read again: **Settings › Look at the source now** tries it. A
commit named by its id that the server has still runs).

### Submodules and Git LFS

The server reads the repository itself: it fetches neither **submodules** nor **Git LFS** files. A
run would find an empty folder or a short pointer text in their place and could still end well, so
**runs of a commit that names any are refused**, checks and schedules too, with their paths. The
project's status line and **Files** say it before you launch.

- **Used by a flow**: keep the files in the repository itself, or install roles through a
  collection in the [environment](environments.md).
- **Used by no flow** (a documentation theme, pictures): mark the paths `export-ignore` in
  `.gitattributes` at the top of the repository and commit it. Runs then get none of these files;
  a step that does name one fails.

  ```gitattributes
  docs/theme export-ignore
  docs/images export-ignore
  ```

### Starting a hosted project from a sample or an archive

A hosted project can get its first commit from the server (when created or on its **Overview** while
empty):

- **Samples**: _Hello, Ansible_, _Edge baseline_, _Firewall firmware upgrade_ or _Device report_,
  each with its inventory and what its steps run (roles, or scripts for _Device report_), ready to
  run.
- **Archives**: `.zip` or `.tar.gz` (up to 5,000 files and `AFS_ARCHIVE_MAX_MB`, default `50` MB;
  paths outside the project, symlinks and `.git` folders are refused).

### Moving a hosted project to an external repository

A project that started on this server can move to your Git host later and stay the same project: its
key, Git address on this server, operations, schedules, runs and settings do not change.

1. Make a **new, empty repository** at your Git host, without a README or a licence file.
2. Add a [credential](credentials.md) that may push to it to the workspace, if it needs one.
3. On **Settings › Move to an external repository**, give the address and the credential, and press
   **Push and move…**. This needs [**Manage**](people-and-sign-in.md) on the workspace.

The server pushes every branch in one go, reads them back, and only then follows the new repository:
from there on the project is a mirrored one, looked at every 300 seconds, and what is saved or pushed
through the server goes to your Git host.

- **A repository with other content is refused**, naming the branches. Nothing is ever overwritten
  there. Branches that are already there at the same commit are fine, so a move that was cut short
  can be tried again.
- **What is saved or pushed through the server during the move** waits for it, and then goes to the
  new repository.
- **When something fails**, the project stays on this server and works as before. The reason is shown
  at the form.
- **A copy of the repository** as it was hosted is kept under `data/repos/deleted`.
- **Check first** that your Git host lets the credential push to every branch: later saves are refused
  where a rule protects a branch.
- There is no way back to a hosted project yet.

### Keeping an external repository in sync

External projects sync when added, on demand (**Look at the source now**, `rw`), every
`pollSeconds` (`300` s by default; `0` disables polling), and via **push webhooks** (**Settings ›
Push hook**, administrators). At most eight sources are asked at a time, four of them ones that
failed the last time, so a source that does not answer holds up no other:

- **GitHub**: add a webhook with **Payload URL**, content type `application/json`, **Secret** set to
  the hook token (`X-Hub-Signature-256` verified), and **Just the push event**.
- **GitLab / Gitea / scripts**: send the token in `X-Gitlab-Token`, `X-AFS-Token` or
  `Authorization: Bearer`.

A push told while the server is looking at the source is looked for right after, so the newest push is
always the one it ends at. The same holds for a look you ask for and for a launch of the newest commit.

**When the source has lost commits** (a forced push, or a git server put back to an older copy), the
project follows it and says so: its page, the inbox and mail of those with `rw`, and the audit log
name the branch, how many commits are gone, who made them and what waits for them. The server keeps
them for 90 days (at most 20 such notices per project): **Make a branch from them** gets them back.
Until somebody presses **I have read this**, schedules, signed links and service accounts start no
real run of the older state; check runs, and runs a person starts, go on. The **Launch** tab and a
published form that follows the branch say that they run the older state. A rebase or a squash that
brings the same changes, and a side branch that nothing here uses, are not told. A new address whose
repository lacks commits the project has asks first. The address changes when the saves, pushes and new
branches on their way are through, so what they bring is asked about too. A yes is for the
commits the question named: when others came since, it asks again.

## Git: clone, fetch and push through the server

Every project — hosted or mirrored — has a Git HTTP address on this server (shown with a **Copy**
button on **Settings** and on empty project overviews). Authenticate with a
[personal access token](people-and-sign-in.md#access-tokens) as the password (any username works):

```sh
git clone https://flows.example.com:8443/git/network/edge.git
# Username: dana   Password: <your access token>
git push origin main
```

If the server uses its initial self-signed certificate, download `/api/v2/certificate.pem` (linked
on **Settings**) and pass it on clone:

```sh
git clone -c http.sslCAInfo=/path/to/server-certificate.pem https://flows.example.com:8443/git/network/edge.git
# On Windows, add: -c http.sslBackend=openssl
```

- **Permissions**: `ro` on the workspace clones and fetches; `rw` pushes (for mirrored projects,
  pushes forward to the upstream repository first). A push you stop, or a save that takes too long,
  is no longer sent on; what the upstream repository had received whole by then may still count there.
- **Branch protection**: **the project's active branch** (`gitRef`, `main` by default) cannot be
  deleted or force-pushed (history rewritten) through the server. Other branches allow force-pushes
  and deletion, and only branches (not tags) are pushed through the server.
- **VS Code**: clone the repository and open it in
  [Ansible Flow Designer](https://github.com/ChistokhinSV/ansible-flow-designer) to edit flows,
  playbooks and roles side by side.

## Files of a project

The **Files** tab lets you browse any branch and download or edit non-flow files (`inventory`,
`group_vars/`, `roles/`, `templates/`, `ansible.cfg`, scripts) in the browser with syntax
highlighting (flows open in [Edit flows](edit-flows.md)).

With `rw` on the workspace you can queue **New file**, **New folder**, text edits (up to `1` MB), **Upload files**
(up to `5` MB), **Upload a folder (zip)** (`.zip` or `.tar.gz`), **Rename or move** and **Delete**,
then press **Save** (`Ctrl+S`) to commit them together (pushing upstream first for mirrored
projects; conflicts on files changed concurrently on the branch return `409`). Moving or renaming a
flow offers **Point them at the new file in the same save** so operations and
[schedules](schedules.md) stay on it. Tabs of the same branch in one browser share the changes:
each shows what the others queue, and a **Save** in one commits what it showed and leaves changes
queued meanwhile in another for that one to save. When two tabs type into the same file, each tab
keeps showing its own text and says that another tab changed the file too; **Save** waits until
you choose **Keep this tab's text** or **Show the other tab's text**, so it never commits a text the
tab does not show.

If the other tab saves or discards first, the text you typed stays in your tab and in **Changes not
saved** until you choose **Keep this tab's text** or **Show the file as on** the branch. Until then
only your tab has it, so leaving the page asks first.

Changes not saved belong to the branch they were made on: another branch picked in **Branch** shows
its own files, text and changes, and the first branch's are there when you go back.

The browser keeps these changes over a reload. When they are too large for it (a few megabytes of
uploads, usually) or it keeps nothing, the page says so: everything can still be saved, but a reload
or closing the tab loses it, so save first. If the page was reloaded all the same, it says that what
it shows is an older copy: check it before you save.

An edit changes only what you type: line ends (LF, CRLF or mixed) and a byte order mark stay as the
file has them, and a new line ends as the line it was made in does. A file that is not UTF-8 text
opens read-only and says so, because saving it as text would damage its other characters: download
it, change it and upload it.

**New folder** makes an empty folder. Git keeps no empty folder, so the folder holds a `.gitkeep`
file, which the tree does not list. A folder whose files are all deleted or moved away stays the
same way (the changes say **Folders left empty stay**); **Delete the folder** removes the folder
with everything in it.

An archive is read when it is picked: the change names it and its files (**Unpack roles.zip into
templates (2 files: roles/a.yml, roles/b.yml)**), and one with a path outside the project (`..`, an
absolute path, a drive or a `.git` folder) is refused at once, with the changes before it kept.
**Rename or move** closes on `Esc`, and the focus goes back to its button. After **Delete** the
focus is on **Keep it**.

The **Inventory** tab, beside Files, shows the project's Ansible inventory as a tree of groups
and hosts with their variables, and changes it as a change set saved as one commit: see
[The inventory of a project](inventory.md).

## History

The **History** tab (`ro` on the workspace) lists commits on the selected branch with filtering by
message, author, hash or file path; click a commit to inspect changed files.

To get a file back that was changed or deleted, find the commit that did it (filter by the file's
path), open it and copy the old text from its difference. Then make the file again on **Files**
(**New file**, or edit the one that is there) and **Save**.

### A flow at a commit

Opening a flow from **History** (or **⋯ › History** on a flow page, `?commit=<hash>`) shows that
historical version read-only in the designer's **Changes** lens against its parent commit.

## Branches

The **Branches** tab lists branches with their latest commit and unmerged commit count, plus
**Pushes through this server**. Editors (`rw`) create and delete branches (unmerged branches ask to
confirm; the project's active branch and branches referenced by operations cannot be
deleted), and administrators change which branch runs on **Settings**. The **New branch** form
says a name git does not allow, or one that is a branch already, while it is typed. Escape closes
it, and the focus goes back to its button. After a delete, or after **Make it the project's
branch**, a line says what happened and takes the focus.

## Deleting projects and workspaces

- Administrators delete a project at the bottom of **Settings** after typing its key. **Deleting a
  project also deletes its operations, their schedules, its run history and the server's
  repository copy** (hosted repositories are archived under `data/repos/deleted`; external upstream
  repositories are untouched), and **is refused while any run of the project is active**.
- Administrators delete a workspace at the bottom of **Access**; deletion is refused while the
  workspace still holds projects, [execution environments](environments.md) or credentials. The
  refusal names the credentials; the workspace's inventories go with it.

The [API reference](/docs/api) lists every workspace, project, file, commit, branch and webhook call
and who may make it.
