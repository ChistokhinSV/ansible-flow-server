# ADR-0040: 1.3: authoring on the web

- Status: accepted (2026-11-29, epic AFS-220; the product owner took every proposal below, see
  "Decisions of the product owner", and added section 8, marking inbox items read). The mock-ups are in `docs/design/1.3/`. The acceptance scenarios are in the KB under
  the roadmap ("1.3 Authoring on the web: user scenarios").
- Builds on: ADR-0012 (the viewer), ADR-0034 (editing in the pages), ADR-0036 and ADR-0037
  (actions and their links), ADR-0038 (Run again, per-host outcome), ADR-0039 (Control Room 3,
  the menu). In the designer: ADR-0015 (AWX workflow import), ADR-0027 (shared subflows), the
  inventory editing of AFD-259 to AFD-262 and the library copies of AFD-295.
- Scope (KB "Roadmap: 1.2 to 1.5", section "1.3 scope, updated 2026-11-29"):

| Feature                                                 | Ticket                    |
| ------------------------------------------------------- | ------------------------- |
| Inventory editor in the pages                           | AFS-225                   |
| Save a subflow to the library                           | AFS-202                   |
| Import from AWX or AAP: job and workflow templates      | AFS-46                    |
| Rippling dot on the menu when something waits for you   | AFS-226                   |
| Actions finished: values, host picker, per-host outcome | AFS-201, AFS-215, AFS-213 |
| MCP: an inbox tool                                      | AFS-276                   |
| From a playbook to the first check run in one press     | AFS-217                   |

## Context

What is there today, read in both repositories at `main` (server 1.2.1-rc.1, designer
1.2.1-rc.1):

- **Inventories.** The designer edits static inventories in its core, without VS Code:
  `editInventory(files, op)` (`core/inventory/edit.ts`) changes YAML and INI files with the
  smallest text edit, so comments, order and layout stay. Its ops are `add_host`, `remove_host`,
  `rename_host`, `move_host`, `add_group`, `remove_group`, `rename_group`, `move_group`, `set_var`
  and `remove_var`. A host of a range (`sw[01:10]`), a dynamic source, an anchor or an alias is
  refused with a reason. `readInventory(fs, setting)` reads what a repository's inventory setting
  names. The agents' `inventory` tool (`core/ai/inventory.ts`) lists and edits through the same
  code. It also plans where a variable goes (the inventory file, `host_vars/` or `group_vars/`) and
  the renames of variables files, but that planner is a private function, and its answer is text
  for a model.
  - Every module of `src/core` is an entry of `@ansible-flow/core`. `inventory/files` and
    `inventory/edit` are documented in the designer's `docs/packages.md`; `ai/inventory` is not.
  - The server already reads a repository at a commit through the designer's `InventoryFs`
    (`gitFs` in `projects/vars.ts`, for the variable index of AFS-183). The pages show no
    inventory. A new launch configuration starts with the repository's only inventory (AFS-208).
  - Hosts of a dynamic source are known only by running `ansible-inventory` in the image: the
    facts route of a launch configuration does that (AFS-67).
- **Library.** A project marked as a library (AFS-79) offers its flows' subflows to every project.
  A flow takes a copy pinned to the library flow's version and the commit it was read at:
  `ref.from: afs://<workspace>/<project>/<file>#<key path>` (designer AFD-295, on top of the
  shared subflows of designer ADR-0027). The pages can only take copies: nothing writes to a
  library from a page.
- **Edits land as commits.** Files (AFS-78) keep a change set until Save, which makes one commit
  on the branch by the person who saves. The change set names the commit it began at, and a
  branch that changed one of the same files since then refuses the save with those files listed.
  A draft's Save (ADR-0034) is one commit with the saver as author and the other editors as
  `Co-authored-by`. Both are recorded like a push (`git_push`) and audited.
- **AWX.** A workspace credential of kind `awx` holds an address and a token. An empty flow can
  start from one AWX template (AFS-126, `drafts/startFrom.ts`): `awxReader`, `awxTemplates` and
  `fromAwx` call the designer's `workflowFromApi`, `jobTemplateFromApi` and `importWorkflow`.
  - That is one template into one flow, in a draft. There are no launch configurations or
    schedules, and the template's inventory and credentials are not looked at.
  - The designer's `core/awx` also reads export files (`workflowFromExport`,
    `jobTemplateFromExport`, `exportTemplates`) and writes them (`sanitizedExport`). It does not
    read schedules.
- **MCP.** The endpoint (ADR-0023) has the designer's read-only flow tools and the server's run
  and approval tools. It has no inbox and no inventory tool. `GET /api/v1/inbox` has answered
  "what needs me" since 1.2.0-rc.6.
- **The menu's counts** (`app.tsx`): Inbox shows the inbox's count, of every workspace, and
  Approvals the approvals the person may decide. Both are read again every 30 seconds, on a page
  change and on a decision. There is no "Paused runs" item: a paused run of yours is an inbox
  item.
- **Actions** (1.2.0): the action's own page `/actions/:id/edit` shows the values the action does
  not ask as a read-only **Runs with** list. A host input takes at most N hosts (AFS-207). The run
  page says "3 of 40 hosts did not go well: 2 failed at Apply config, 1 unreachable" (AFS-213, in
  part).
- **First run.** Runs already search the repository's top-level `roles/` (AFS-210), but not
  `collections/`. Making a first check run from a playbook still takes New flow, Import, Save, a
  new launch configuration and Launch.

## Decision

### 0. Rules for every feature

- **A change is a commit.** It is one commit on a branch, with the person as author and the
  server as committer. The message is the person's, or written from the change. A branch that
  moved since the change began follows the Files rule: the change goes on top, unless the branch
  changed one of the same files. Then the change is refused with those files listed. For a
  project with a source, the commit goes to the source first, with the project's credential
  (`--force-with-lease`), as a draft's Save does. Each commit is recorded like a push and
  audited.
- **The designer's code, not a second copy.** Inventory edits, subflow extraction, AWX reading
  and per-host outcomes run in `@ansible-flow/core`. Where the server needs an answer the core
  only gives as text, the designer adds the structured function first. Then comes a designer
  release, and then the server moves its pin (CLAUDE.md order).
- **The protocol only grows.** New canvas messages and config flags are optional and off by
  default. An older designer ignores them, and VS Code does not change.
- **No secret reaches a page.** Vaulted values and values whose name looks like a secret are
  masked on the server, before the answer is written, by the designer's rule (names matching
  `password|passwd|secret|token|key`).
- **Every new route is listed in `api/catalog.ts`** with its access level, its audit action and
  its answer's schema.

### 1. Inventory editor (AFS-225)

**What people see and do** (mock-up `inventory`):

- A project gets an **Inventory** tab between Files and History. It is shown when the project has
  a commit, to whoever may read its files (ro).
- **Which inventory:** a choice at the top lists what `ansible.cfg` names and the files that look
  like inventories (the launch form's guess). It starts at the one `ansible.cfg` names, else the
  only one, else the first.
- **The tree:** groups as a tree, with `all` and `ungrouped` as Ansible has them. Each group
  shows its host count, and each host its groups. A search box filters hosts and groups by name.
- **The detail pane** for the host or group picked has:
  - its variables: name, value, and where it is written (the inventory file, `host_vars/` or
    `group_vars/`, with the line);
  - its groups (for a host), or its children and hosts (for a group);
  - the file and line where it is written.
- **Changes**, for rw on the workspace:
  - Add host, Add group, Move to group (drag in the tree, or Move… from a row's menu), Rename,
    Remove.
  - Set a variable: Add variable, or edit a value in place. Values are typed: text, number, true
    or false, a list or map as YAML. **Where:** next to the others, else `host_vars/` for a host,
    and the inventory file for a group. A choice in the variable's row changes it.
  - Remove a variable.
- **Changes pile up as a change set**, as on the Files tab. A bar says "3 changes", with
  **Review** (the diff per file, as the server would write it) and **Save…** (a message, prefilled
  from the changes: "Inventory: add sw-edge-03 to edge; set ntp_server on edge"). Leaving the page
  asks first.
- **Read-only places say why, on the row:**
  - "From a range: `sw-edge-[01:04]` in inventories/lab.ini. Change the file on the Files tab."
  - "Dynamic source `netbox.yml` (netbox.netbox.nb_inventory): its hosts are known when a run
    starts."
  - "Vaulted file: `group_vars/edge/vault.yml`".
  - An anchor or alias, with the designer's words.
- **Masked values** read "(vaulted)" or "(hidden: the name looks like a secret)". A masked
  variable may be set to a new value (write-only, typed twice) or removed, but never read.
- **Problems** the designer finds in the files (`sourceProblems`: a host in two forms, a group
  name Ansible warns about) are listed above the tree.
- **A project with no inventory** shows **New inventory**: an empty YAML file
  (`newInventoryText`) at `inventories/hosts.yml`, or a path the person types.

**Options considered:**

1. **The page applies the ops with the core in the browser and saves the files** through
   `POST /files`. No new write route. But the page would need the files' full text, vaulted and
   secret-named values included. Two servers' pages could also plan differently once their
   bundles differ.
2. **The server applies the ops** with the core and writes one commit. _Chosen._
   - The page never holds a secret value.
   - The ops are what the designer's `inventory` tool takes, so an agent and a page change an
     inventory the same way.
   - The audit can list the ops by name.
3. **Text only**, on the Files tab. That is there already; the ticket asks for more.

**Data and API:**

| Route                                                                                      | Who                 | What                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------ | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/projects/:id/inventory?inventory=&commit=`                                    | ro                  | The inventory at a commit (default: the branch's newest). Its sources with kind and whether they can be changed, groups and hosts as a tree, variables with where each is written (values masked), read-only reasons and problems. `inventories`: the files to choose from                                              |
| `POST /api/v1/projects/:id/inventory/changes` `{inventory, base, ops, message?, preview?}` | rw on the workspace | Applies `ops` (the `inventory` tool's ops, with `where` for `set_var`) at `base`. With `preview`: the diff per file and the lines saying each change, nothing written. Else one commit: `{commit, files}`. 409 when the branch changed the same files since `base`; 422 with the designer's reason for an op it refuses |

- At most 200 ops per save, 1 MB per file, and the variable index's limits on files read.
- The answer of `GET` is kept per commit, inventory and person's masking, as the variable index
  is.

**What lands in git:** one commit on the project's branch, with the person as author. Files are
written, and renamed when a host or group with a `host_vars/` or `group_vars/` file is renamed.
The default message is the change lines, the first as the subject.

**Access:** reading needs ro on the project (as Files). Changing needs rw on the workspace (as
Files Save). The tab is read-only otherwise, and says who may change it.

**Audit:** `project.inventory-change` with the project, the inventory path, the commit, and each
op with its names (host, group, variable name). Values never appear.

**MCP and the collection:**

- The server's MCP endpoint gets the designer's `inventory` tool with `action: list` only, on the
  server's projects (`<workspace>/<project>`, optional `inventory`), as `flow_describe` is read
  there.
- `edit` stays out in 1.3: "flows change in git, not here", and the same holds for inventories.
  An open question asks whether to add it.
- The collection gets nothing: an inventory is a file in git.

**Designer:** see "Designer-side changes" (D1 to D3).

**Risks:**

- A big inventory (thousands of hosts in one INI file): the tree is drawn lazily, by group.
- `host_vars/` written as folders (`host_vars/sw-edge-01/main.yml`): the designer's `varPlace`
  already picks the file. A host with both a file and a folder is read-only for variables, with
  the reason.
- A mirrored project whose source refuses the push: the change set stays in the page, with the
  source's words, as for Files.

### 2. Save a subflow to the library (AFS-202)

**What people see and do** (mock-up `library-save`):

- In edit mode, a subflow's context menu and its Details offer **Save to Library…**. It is
  disabled with a reason on a library copy ("already from the library") and on a subflow with an
  error.
- **The dialog** (a page dialog, not the canvas's) has:
  - **Library project:** the library projects where the person has rw on the workspace. None:
    "You may not write to any library project. An administrator of a workspace can make a project
    a library, or give you rw where one is", and nothing else.
  - **Name and key:** the subflow's title and key to start with. The file shown is
    `flows/<key>/<key>.flow.yaml`.
  - **What it takes and gives:** the subflow's inputs and outputs, as the new flow's contract.
  - **Needs:** the playbooks and roles of this repository the steps run, which the library project
    lacks. "Backup config runs playbooks/backup.yml, which edge-library does not have: that step
    will be a draft there."
  - **Use the library's copy here:** ticked by default. The step in this flow becomes a library
    copy pinned to the new version and commit.
  - **Message:** prefilled "Library: add Backup and verify (from network/edge/baseline)".
- **A key already taken** in that library asks: **Replace** (the flow's version goes up by one, so
  flows with copies see **Update**) or **Rename**.
- **After saving:** a toast with the library commit and **Open in Library**. Build › Library lists
  the new entry at once (its listing is read per commit).

**What happens:**

1. The server builds the library flow with the designer's `libraryFlowFromSubflow` (D4): Start, a
   subflow node with the inner steps, End, and the subflow's contract as the flow's inputs and
   outputs. The flow is format 2, `version: 1`, owned by the person.
2. One commit in the library project, with the person as author. When the library project has a
   source, it goes there first.
3. With "use the copy": the server applies the designer's `adoptReference` command (D5) to the
   draft. The command keeps the node's id, key, wires and pause points, and sets
   `ref.from: afs://…#<key>`, version, design and commit. The edit is the person's: Ctrl+Z takes
   it back, and the draft still needs its own Save.

**Options considered:**

- **A new flow per subflow (chosen)**, or one shared "library" flow where saved subflows pile up.
  A flow per subflow gives each its own version, owner and history, so Update means one thing.
- **Copy the playbooks and roles the steps need** into the library project as well. It makes the
  library flow work at once, but it copies code into another repository behind the person's back.
  That is an open question; until it is answered, the steps that need them become drafts there,
  and the dialog says so.
- **Link by commit only.** Library copies are pinned by version (designer ADR-0027) and by commit
  (AFD-295). This keeps both.

**Data and API:**

| Route                                                                                                      | Who                                                                        | What                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/v1/drafts/:id/save-to-library` `{node, library, key, name, message?, replace?, link, preview?}` | rw (the draft's flow); the route also checks rw on the library's workspace | With `preview`: the new flow's contract, its needs, and whether the key is taken (with its version). Else one commit in the library project, and with `link` the edit to the draft: `{library: {project, file, commit, from, version}, linked}`. 409 when the key is taken and `replace` is not set; 403 when the library's workspace is not rw |
| `GET /api/v1/library/subflows` (changed)                                                                   | signed in                                                                  | `projects[]` gains `mayWrite` (additive), for the dialog's list                                                                                                                                                                                                                                                                                 |

**What lands in git:** in the library project, `flows/<key>/<key>.flow.yaml`, one commit by the
person. The body names the source flow and its commit. In the flow's project, nothing until the
draft is saved; then the draft's Save makes its commit, as always.

**Access:** rw on the flow being edited (to change the draft) and rw on the library project's
workspace (to write there). Reading libraries stays as it is (ro on the library's workspace).

**Audit:** `library.save` with the source flow, the node's key, the library project, the file,
the version, the commit and `linked`. The draft edit is the usual draft edit, of kind `command`.

**MCP and the collection:** nothing in 1.3. Agents edit flows in git, and the designer's tools
already offer Insert Shared Subflow in VS Code.

**Designer:** D4 to D6.

**Risks:**

- A subflow whose inner steps read the outer flow's data without going through its contract. The
  designer's `libraryFlowFromSubflow` reports those reads, and the dialog lists them as "reads
  `backup_path` from the flow: add it as an input first". Saving stays possible; the library
  flow's step is then incomplete there.
- A library project in another workspace than the flow: both access checks apply, and the library
  is still read by anyone with ro on its workspace. The dialog names the workspace.

### 3. Import from AWX or AAP (AFS-46)

**What people see and do** (mock-ups `awx-connect`, `awx-pick`, `awx-preview`, `awx-result`):

1. **Connect.** On a project's Overview, **Import from AWX…** (rw on the workspace). The source is
   either:
   - an AWX credential of the workspace (kind `awx`). **Test** answers "AWX 24.6.1 at
     awx.example.com, signed in as svc-import"; or
   - an export file (`awx export --job_templates --workflow_job_templates --schedules`), up to 10
     MB.
2. **Pick templates.** A table of the job and workflow templates the token reaches: kind, name,
   playbook or step count, survey, schedules, and "imported before as `edge-baseline`" when an
   earlier import made a flow of it. Search, Select all shown, at most 50 per import.
3. **Preview**, one row per template:
   - **Flow:** the file `flows/<key>/<key>.flow.yaml` (key from the name, `-2` when taken),
     implemented and draft steps, and playbooks missing from the repository.
   - **Notes:** the importer's notes on what did not map one to one.
   - **Launch configuration:** its name (the template's) and mode (Check).
   - **Inventory:** AWX's inventory name mapped to a file of the repository. Matched by name when
     one fits, else the only inventory, else "pick one".
   - **Credentials:** each AWX credential (name and type) mapped to a workspace credential of
     that kind, or **Add later**. AWX never gives secret values, so none are copied.
   - **Start values:** from extra variables. A secret-looking name is left out and listed.
   - **Limit** and **Image:** the AWX execution environment's image when the workspace has an
     environment with it, else the server's default, said so.
   - **Schedules:** "Nightly at 02:00, Europe/Berlin → every day at 02:00 (off)". A rule the
     server's schedules cannot say ("every second Tuesday") is not imported and is listed.
   - **Target branch:** `awx-import-2026-11-29` (can be changed), made from the project's
     branch.
4. **Result:** the branch and its commit; the flows, the launch configurations and the
   schedules; what is left to do (credentials to add, steps that are drafts, schedules turned
   off); and **Check run** on each configuration.

**Options considered:**

- **Into a branch (chosen), or onto the project's branch.** A branch keeps a 30-template import
  out of what runs until someone reviews it. The configurations point at that branch (`git_ref`),
  so they can be checked at once. Merging is done where the team merges, since the server does
  not merge branches. An open question asks whether to allow the project's branch directly.
- **Configurations made at once, or after merging.** They are made at once, pointing at the
  branch, because a check run is how people review an import. After merging, a configuration's
  branch is changed to the project's on its Settings, or the branch is deleted, which Branches
  refuses while a configuration names it.
- **Schedules turned off (chosen), or as in AWX.** A schedule that starts running real changes
  from an unreviewed branch is the worst surprise an import can make.
- **Preview read again at import, or kept.** It is kept: the preview is stored, and Import uses it
  with the person's mapping. AWX is read once, and what is imported is what was shown.

**Data and API:**

| Route                                                                                                                 | Who                 | What                                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/projects/:id/awx/templates?credential=`                                                                  | rw on the workspace | The job and workflow templates the credential's token reaches, with survey, schedule count and earlier imports of each                                                                                  |
| `POST /api/v1/projects/:id/awx/templates` `{file}`                                                                    | rw on the workspace | The same from an export file (base64, at most 10 MB), read with the designer's `exportTemplates`                                                                                                        |
| `POST /api/v1/projects/:id/awx/previews` `{source: {credential} or {file}, templates: [{kind, id or name}], branch?}` | rw on the workspace | Reads the templates (and their schedules) and keeps a preview: flows, configurations, schedules, mappings to choose, notes. `{id, …}`. Kept for a day                                                   |
| `POST /api/v1/awx-imports/:id/import` `{branch, inventories, credentials, skip?, message?}`                           | rw on the workspace | Imports a kept preview: the branch, one commit, the configurations and the schedules (off). `{branch, commit, flows, configs, schedules, left}`. 409 when the branch exists or the preview was imported |
| `GET /api/v1/projects/:id/awx/imports`                                                                                | ro                  | Earlier imports: who, when, the source's address (host only), the branch, the commit, the templates and what each became                                                                                |
| `GET /api/v1/awx-imports/:id`                                                                                         | ro                  | One import or preview                                                                                                                                                                                   |

- The single-template start of an empty flow (`/drafts/:id/start-from/awx`) stays as it is.
- AWX is read with `awxReader`: a 20 s time limit per request, the token only in the
  `Authorization` header, and refusal of links that point outside AWX's address. The token is
  never sent to a page, written to the preview or put in a log.
- A preview of 50 templates is about 250 requests. The preview route answers within a time budget
  (2 minutes). Past it, the templates read so far are kept and the rest are listed as "not read:
  preview again".

**What lands in git:** a new branch from the project's branch, with one commit holding every
flow. The author is the person. The message is "Import from AWX: 3 templates (awx.example.com)",
and the body lists each template with its AWX id and its flow file. For a project with a source,
the branch is made at the source, as Branches does.

**Access:**

- rw on the workspace, because the import writes a branch and makes configurations and schedules.
- The AWX credential must be of the project's workspace and of kind `awx`, as the start-from route
  checks today.
- Credentials mapped into configurations follow the launch configuration's rules for using a
  credential.

**Audit:**

- `project.awx-import` with the source (the credential's name or "export file"), AWX's host, the
  template ids and names, the branch, the commit, and the counts of configurations and schedules;
- each configuration and schedule made also gets its usual entry (`launch-config.create`,
  `schedule.create`), marked as from the import;
- the read routes (templates, previews) are audited as reads of an external system:
  `project.awx-read`, with the host and the count.

**Migration:** `0044_awx_import` (`0043` went to `inbox_read`, section 8, built first), one table `awx_import`: id, project, workspace, by, at, state
(`preview`, `imported`), source kind and label, AWX host, branch, commit, and `items_json` (each
template's kind, id, name, flow path, configuration id and schedule ids). It stores no secrets.
Previews older than a day are deleted by the retention job.

**MCP and the collection:** nothing in 1.3. An import is a reviewed, one-time act. A collection
module (`awx_import`) can come later on the same routes.

**Designer:** D7 to D9.

**Risks:**

- **AAP 2.5 and later** move the API under `/api/controller/v2/`. The reader tries `/api/v2/`
  first, then the controller path, and says which it used.
- **Workflow templates with approvals inside nested workflows:** the designer's importer notes
  them (designer ADR-0016's `awx-segments`), and the preview shows the notes.
- **Large organisations:** the template list is paged by AWX. The table pages too, and search asks
  AWX (`?search=`).
- **Inventories that exist only in AWX** (built from AWX sources): mapping needs a file in the
  repository. Writing AWX's inventory as a file is an open question.

### 4. Rippling dot on the menu (AFS-226)

**What people see** (mock-up `dot`):

- **Inbox** gets a dot when an approval waits for you or a run of yours is paused. Failed runs,
  drafts and certificates count, but get no dot: they wait for no one.
- **Approvals** gets a dot when an approval waits for you.
- The dot **ripples** (two rings spreading from it, 1.6 s each, three times) when something new
  arrives: an item the person has not seen since they last opened Inbox or Approvals. Then it is
  still for as long as something waits. Under `prefers-reduced-motion` it is always still.
- **The folded menu** puts the dot on the icon's corner. **On a phone**, the dot also sits on the
  menu button in the top bar, so it shows while the menu is closed.
- **For screen readers** the dot is hidden. The link's name already says "Approvals, 1 waiting for
  you", and gains ", new" while it ripples.

**Data and API:** no new route. `GET /api/v1/inbox` gains `counts` (by kind) and `newest` (the
newest item's time, by kind), both additive, counting unread items only (section 8). "Seen" is the
time the person last opened Inbox or Approvals. It is kept in the browser (`localStorage`, in
try/catch). Without it, the dot is still.
The menu keeps its reads: every 30 s, on a page change, and on a decision.

**Options considered:** a dot that ripples for as long as anything waits (it nags on a page left
open all day), a badge only (that exists, and is easy to miss), and a browser notification
(asks for a permission; it belongs with notifications, ADR-0022).

**Access, audit, MCP, designer:** none. The counts already follow access.

### 5. Actions finished (AFS-201, AFS-215, AFS-213)

**AFS-201: values on the action's page** (mock-up `action`):

- **Runs with** becomes **Values**: every flow input in one list.
  - An **asked** input shows its label, help, choices and group, as today.
  - A **fixed** input shows its value, which can be changed in place with the launch form's
    widgets.
  - A secret input shows "set" or "not set" and **Replace**. Its value is never sent back.
- A line under the list says "These values are also the launch configuration Edge VLAN change's
  start values", linking there. It is one set of values in two places, not a copy.
- **Saved** with `PATCH /api/v1/launch-configs/:id` (`startValues`), the route the configuration's
  Settings use. Needs rw on the flow (as today), else the list is read-only.
- **Audit:** the existing `launch-config.change`, with the input names changed and never their
  values.

**AFS-215: the host picker** (mock-up `action`):

- **A host input starts empty.** The configuration's start value no longer fills it in, because
  it was a group, and it sent a one-switch action to four switches (AFS-207). The open question
  asks whether a per-input switch should allow it.
- **The picker** is a searchable list of the hosts and groups the action allows, with each
  group's size ("edge · 12 hosts"). Groups are marked. A pick becomes a chip, and a counter says
  "1 of 1".
  - For a **one-host input**, groups are shown but disabled: "a group, 12 hosts: pick one host".
  - The free comma text is removed. A name must be in the inventory.
  - With a **dynamic source**, free names are allowed, with "checked when the run starts".
- **The count rule** is what is there: required, and at most N (1 = one host). "Exactly one" is
  required with N = 1. No migration.
- **A link that carries a group for a one-host input** is "not right" in `GET /actions/:id/link`:
  "Switch takes one host; edge is a group of 12". The runner sees the form with that field empty
  and the reason under it.
- **The confirm names the hosts:** "on 1 switch: sw-edge-02".
- **API:** `GET /api/v1/actions/:id/hosts` gains `sizes` (hosts per group), additive.

**AFS-213: a plain line per host** (mock-up `run-hosts`):

- The run page's Details, and the action's run page, list one line per host. The outcomes are:
  - "sw-edge-01: changed";
  - "sw-edge-02: not changed";
  - "sw-edge-04: failed at Apply config, put back as it was";
  - "sw-edge-05: unreachable";
  - "not reached", for a host the run never got to.
- Past 20 hosts, the lines are grouped by outcome, with counts, and each group opens.
- **"Put back as it was"** is said when the host passed a step whose purpose is rollback
  (`purpose: rollback` in format 2, `handler: rollback` in format 1) and went well there, whatever
  end it reaches after. The flow says what a rollback is; the server does not guess. The product
  owner chose this on 2026-11-29 (designer AFD-397), because the standard Rollback pattern goes on
  to a Failed end: such a host stays failed and the run still fails, but its line reads "failed at
  Apply config, put back as it was". Only a host a rollback took to an end that is not a failure
  is "handled" in ADR-0038's host sets and counts as going well; the outcome line names put-back
  hosts apart either way: "2 of 6 hosts did not go well: 1 failed at Apply config, 1 unreachable.
  1 was put back as it was".
- **The first error in plain words:** the first failed task's message for that host, masked and
  cut at 300 characters, with **Show in the output**, which opens the Terminal panel at that
  line.
- **After a check run that went well:** "Check mode reports what would change. Tasks marked
  `check_mode: false` ran for real, and steps that depend on a real change were not tested." Then
  **Launch for real**, **Schedule** and **Make it an action**, for those who may do each.
- **`/actions/runs`:** no Ansible exit codes, and steps folded under Details.
- **API:** `GET /api/v1/runs/:id/hosts` (ro) gives `{name, outcome, step?, putBack, error?}` per
  host, paged at 500. `run_status` over MCP uses the same words.
- **Designer:** D10.

### 6. MCP: an inbox tool (AFS-276)

- **A read-only tool `inbox`** with an optional `workspace` (a key) and `since`. It calls
  `GET /api/v1/inbox` in-process with the caller's token, as the other server tools do. The API's
  rules hold:
  - `since` is at most 7 days back, by default the start of the server's day;
  - a token made for one workspace sees that workspace only, and another key gets the API's
    `out_of_scope` refusal;
  - an unknown or unseen key gets "There is no workspace …".
- **The answer** is one line per item: the workspace, what it is, its link, and the verbs the
  asker may use. An approval also names its step and who decides. Secrets stay masked, as in the
  API.
- **Listing:** listed for every token, with a description. The instructions gain one sentence:
  "inbox says what needs the token's owner now."
- **Audit:** none (a read). Calls are marked as from MCP, as today.
- **Guide:** the API and MCP page lists it. The collection gets nothing.

### 7. From a playbook to the first check run (AFS-217)

**What people see and do** (mock-up `first-check`):

- **Where:** on the Files tab, a playbook's row menu, and the head of a playbook's view, offer
  **Make a flow and check it**. A playbook is a file the designer's `readPlaybook` reads as plays.
  The offer is for rw on the workspace. An empty project's Overview offers it for its playbooks
  too.
- **A sheet** asks only what it cannot guess:
  - the flow's name (from the playbook);
  - the inventory: the only one, preselected; several: pick one; none: the sheet links to
    **Inventory › New inventory** (section 1) and stops there;
  - credentials: the workspace's machine credentials, or none, which is allowed and said:
    "Hosts that need a password or key will be unreachable";
  - the image: the workspace's environment if there is exactly one, else the server's default,
    named.
- **Make it and check** imports the playbook (the start-from code of AFS-126), commits
  `flows/<key>/<key>.flow.yaml` (one commit, the person as author), makes the configuration
  "<name> (check)" in Check mode, and queues a check run. The page goes to the run.
  - A key that is taken gets `-2`.
  - If anything after the commit fails, the answer says what was made and what is left, and the
    sheet offers the next step.
- **The first Run of a flow with no configuration** opens the new configuration form prefilled
  from the project's newest configuration, with a line that says so: "Same as Edge baseline
  (check): inventory, credentials, image". **Start empty** clears it.

**Data and API:**

| Route                                                                                               | Who                 | What                                                                                                              |
| --------------------------------------------------------------------------------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `POST /api/v1/projects/:id/first-check` `{playbook, name?, inventory?, credentials?, environment?}` | rw on the workspace | Import, commit, configuration, check run: `{flow, commit, config, run}`, or with `left` what was not done and why |

**Audit:** `project.first-check` with the playbook, the flow file, the commit, the configuration
and the run. The configuration and the run also get their usual entries.

**Designer:** D11 (`collections/` beside `roles/`).

**MCP and the collection:** nothing in 1.3. Agents already have `run_check` and `run_launch` for
an existing configuration.

### 8. Inbox items marked read (AFS-299)

Added by the product owner on review. Today a failed or lost run stays in "Needs you" for 7 days
unless a later run of its configuration starts, and nothing takes it, the certificate notice or an
old draft away, so the count never goes down.

**What people see:**

- **Opening a failed or lost run's page** marks its item read: it leaves "Needs you" and the count
  at once.
- **Informational items** (failed, lost, the certificate notice, drafts) have a checkbox each, and
  one **Mark read** button above the list, with a select-all checkbox, marks the chosen ones read.
  There are no buttons on the rows, so the list stays quiet. **Mark read** says how many ("Mark 3
  read") and is disabled with none chosen.
- **Items that need an action** (an approval for you, your paused run) have no checkbox: they leave
  when decided or continued, as today.
- A new failure of the same configuration is a new item. The certificate notice comes back when
  fewer days are left than when it was read (read at 30 days, back at 7 and at 1).
- The menu count and the dot (section 4) count unread items only.
- Checkboxes are labelled with the item's title for screen readers; at 390 px the button stays at
  the top of the list.

**Data and API:** a table `inbox_read` (person, kind, item id, read at; one row per item, kept 30
days after the item would have left anyway). `POST /api/v1/inbox/read {items: [{kind, id}]}`
(signed in, own items only; ids that are not the person's items are ignored). Opening a run's page
calls it for that run's failed item. `GET /api/v1/inbox` leaves read items out, and `counts` count
unread ones. Audit: none (a person's own reading). MCP: the `inbox` tool (section 6) lists unread
items. Migration: `0043_inbox_read` (it took the next free number, so the AWX import is `0044_awx_import`).

## Decisions of the product owner (2026-11-29)

Every proposal under "Open questions" below was accepted as proposed: static YAML and INI only;
dynamic inventories read-only; MCP lists inventories but does not change them; save to library
leaves playbooks and roles in place and marks those steps draft; rw on the library project's
workspace may save; AWX imports always land on a new branch; AWX credentials are mapped to existing
ones or left for later; AWX inventories are mapped to repository files; rw on the workspace may
import; imported schedules are made turned off; the dot ripples for something new, then stays
still; action host inputs start empty; a first check run may start without a credential, saying
hosts may be unreachable. Section 8 was added.

## Designer-side changes

The canvas and inventory code live in the designer. These come first, then a designer release
(1.3.0-rc), then the server's pin moves. Each line becomes one AFD ticket.

- **D1 `core/inventory/plan.ts`:** `planInventoryChanges(data, ops)` returns
  `{writes, renames, lines}`, or `{error, choose?}`. It is the planner now private in
  `ai/inventory.ts`, moved and exported, with `ai/inventory.ts` calling it. It is documented in
  `docs/packages.md`. No change for agents.
- **D2 `core/inventory/model.ts`:** `inventoryModel(data, options)`, a structured view of what is
  written: sources with kind and whether they can be changed, the group tree, hosts with groups,
  variables with where each is written and its line, read-only reasons and problems. The list
  text of the `inventory` tool is built from it.
- **D3 Masking as one function:** `maskedValue(v)` exported from `core/inventory/edit.ts`, the
  rule now in `shownToAgent`. The server and the tool then mask the same names.
- **D4 `core/flow/library.ts`:** `libraryFlowFromSubflow(doc, nodeId, {key, name, owner})`
  returns the library flow (format 2, Start, subflow and End, the contract as the flow's inputs
  and outputs), the repository files its steps run (`needs`), and the outer data it reads without
  its contract (`reads`).
- **D5 A command `adoptReference`** `{node, ref: {from, version, design, commit}, source}`: makes
  an existing subflow a library copy and keeps its id, key, wires and pause points. It is undoable
  like the others. `addReference` stays for inserting.
- **D6 Canvas:** **Save to Library…** in a subflow's context menu and Details. It shows when the
  host sets `config.saveToLibrary: true` (optional, off by default) and posts a new canvas → host
  message `saveToLibrary {nodeId}`. VS Code leaves the flag off and does not change. Documented
  in `docs/packages.md`.
- **D7 `core/awx/schedules.ts`:** `schedulesFromApi(reader, kind, id)` and
  `schedulesFromExport(data, name)` read the schedules. `scheduleFromRrule(rrule)` gives
  `{cron, timezone}`, `{once, at}`, or `{unsupported: reason}`. A rule with `INTERVAL` greater
  than 1 on weekly or monthly, `BYSETPOS` or `COUNT` is unsupported and is not guessed.
- **D8 `core/awx/launch.ts`:** `launchSettingsOf(source)` gives the template's inventory name,
  its credentials (name and type), the limit, the extra variables (split into plain ones and
  secret-looking ones, left out) and the execution environment's image, for both API and export
  sources.
- **D9 The AWX reader on AAP 2.5 and later:** the API base is found (`/api/v2/` or
  `/api/controller/v2/`) and `listTemplates(reader, {search, page})` returns job and workflow
  templates with schedule counts. The server's `awxTemplates` then moves to it, and VS Code's
  import uses the same.
- **D10 `core/run/outcome.ts`:** `hostOutcomes(doc, summary)` gives changed, not changed, failed,
  unreachable or not reached for each host, `putBack` from steps of purpose rollback, the step
  where it failed, and the first error (masked). It is used by the server's run page and by VS
  Code's run view.
- **D11 Runs:** `ANSIBLE_COLLECTIONS_PATH` gets the repository's top-level `collections/` after
  what `ansible.cfg` gives, as AFS-210 did for `roles/`. Only from a probe that reports the
  configuration's `collections_path`.

Server tickets per feature stay as they are (AFS-225, AFS-202, AFS-46, AFS-226, AFS-201, AFS-215,
AFS-213, AFS-276, AFS-217). Where a feature is large, the build plan splits it.

## Order of work

1. This record, the mock-ups and the scenarios (AFS-220), agreed with the product owner.
2. Without the designer: AFS-276 (MCP inbox), AFS-226 (the dot), AFS-201 and AFS-215 (actions).
3. Designer D1 to D11, then a designer release candidate.
4. The server moves its pin, then AFS-225 (inventory), AFS-213 (outcome lines), AFS-217 (first
   check), AFS-202 (library) and AFS-46 (AWX import), in that order. AWX comes last: it is the
   largest and gains from the inventory tab (mapping) and the first-check sheet.
5. UI exploration until clean (AFS-228).

The big shared files (`styles.css`, `app.tsx`, `pages.tsx`) are changed by one branch at a time:
the dot (`app.tsx`) before the inventory tab (`pages.tsx`).

## Migrations

- `0043_inbox_read` (section 8) and `0044_awx_import` (section 3). Nothing else: the library, inventory, first check and actions
  write to git or to existing tables, and the dot keeps its "seen" time in the browser.

## Risks

- **Designer release before the server's features:** five of the nine features wait for D1 to D11.
  Items in step 2 of the order of work keep the team busy meanwhile.
- **Commits from the pages to mirrored projects** (inventory, library, import) are refused when
  the source refuses the push. Each feature keeps what the person did (the change set, the
  dialog, the preview), and shows the source's words.
- **Masking by name** misses a secret in a variable named `snmp_community`. The designer's rule is
  the product owner's list, and vaulting is the real answer. The inventory tab says so in its
  help.
- **Layout:** four new pages or dialogs at 390, 1024, 1280 and 1440 px in both themes. The layout
  check (`test/layout`) gains the inventory tab, the AWX import steps, the library dialog and the
  first-check sheet.

## Out of scope

- Hosts of a dynamic source listed in the inventory tab (they need a run of `ansible-inventory` in
  the image, with credentials).
- Inventory edits over MCP or the collection (open question), and editing vaulted files.
- Merging branches in the server (the AWX import's branch is merged where the team merges).
- Importing AWX inventories, projects, credentials' values, notification templates, RBAC or job
  history.
- A library flow's own scenarios and pause points: they start empty.
- The debugger's later items (set a variable, Step Into and Out), and AFD-392 (MCP run and debug
  tools in the designer), which is research with its own record.

## Open questions for the product owner (answered: see "Decisions of the product owner")

1. **Inventory formats:** the tab changes static YAML and INI files, the designer's set. Is that
   enough for 1.3, or must TOML inventories or `.yaml` files with `plugin:` (constructed, for
   example) be changeable too?
2. **Dynamic inventories:** read-only, naming the source and its plugin (proposed). Or should the
   tab also list their hosts as a run sees them, which runs `ansible-inventory` in the image with
   the workspace's credentials for each look?
3. **Agents and inventories:** the MCP endpoint gets the `inventory` tool as list only (proposed).
   Should agents also change inventories, with a token that allows it (as `mcpRunControl` does
   for runs)?
4. **Save to library, code the steps need:** leave the playbooks and roles where they are and mark
   those steps draft in the library (proposed), or copy them into the library project in the same
   commit?
5. **Who may save to a library:** rw on the library project's workspace (proposed), or a list of
   publishers on each library project?
6. **AWX import target:** always a new branch (proposed), or may a person pick the project's
   branch directly, for example in a hosted project that nobody else uses yet?
7. **AWX credentials:** map to existing workspace credentials or leave for later (proposed), or
   make empty credentials with AWX's names and kinds, for someone to fill in?
8. **AWX inventories:** map each to a file in the repository (proposed), or offer to write AWX's
   static inventory (hosts, groups, variables without secret-looking ones) as a new YAML file?
9. **Who may import from AWX:** rw on the workspace (proposed), or administrators only?
10. **Imported schedules:** made turned off (proposed), or as they were in AWX?
11. **The dot:** it ripples for something new and is then still (proposed), or ripples as long as
    anything waits?
12. **Action host inputs:** never filled in from the configuration (proposed), or a switch per
    input, "start with the configuration's value", off by default?
13. **First check run without a credential:** allowed, saying that hosts may be unreachable
    (proposed), or must one be picked?
