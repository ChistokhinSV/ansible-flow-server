# Edit flows

[The guide](README.md)

A flow (`*.flow.yaml`) is a diagram of steps, host ports and failure paths that compiles into plain
Ansible playbooks. This server embeds the canvas of
[Ansible Flow Designer](https://github.com/ChistokhinSV/ansible-flow-designer), so you can build and
edit flows either **in the browser** or **in VS Code** with the Ansible Flow Designer extension.

![A flow open on the canvas](images/flow.png)

You need **Edit** (`rw`) access on the workspace or on the flow (administrators always have it; see
[Access levels](people-and-sign-in.md#access-levels)).

## The flow's page

- **Header**: the flow's name, then **Edit** (or **Open the draft** while a draft is open), **Full
  screen** (`Esc` returns), **Open on its own page**, **?** (this page) and **⋯**: **History**, and
  with Edit access **Copy the flow…** and **Delete the flow…**.
- **The line under the name**: the branch and commit shown (read only), a **Launch: …** link for each
  of the flow's operations, and the flow's latest runs with how each went.
- **The canvas** is the designer's: the palette on the left, **Details** on the right, and on its top
  bar the flow's key and version. While you edit, the top bar also has **Design**, **Code** and
  **Run**, **Lens** and **⋯** (no **Generate Code**: the server keeps no generated code; VS Code
  writes it). The designer's
  [Canvas basics](https://github.com/ChistokhinSV/ansible-flow-designer/blob/main/docs/guide/how-to/canvas-basics.md)
  explains each part.

## Create a flow in 5 steps

1. **New flow**: open a project's **Overview** and click **New flow** (also available in an empty
   hosted project). Name it — for example `NTP baseline`, stored at
   `flows/ntp-baseline/ntp-baseline.flow.yaml` — and click **Make the flow**. It opens in the
   editor with **Start** wired to **Done** and a `devices` host input.
2. **Add steps**: click **Add a Step** on the start card (or drag from the left palette), name the
   step, and press `Enter`. With a step selected, press `N` to add the next step after it. To import
   existing work instead, see [Import playbooks](import-playbooks.md).
3. **Bind Ansible modules**: select a step and open **Details** on the right to bind a module from
   the flow's execution environment catalog and fill its parameters. The server indexes the image's
   plugin docs on first use. The catalog is the one of the image the flow's newest operation
   runs in: its [environment](environments.md), or the server's default image when it names none. A
   flow without an operation gets the workspace's only environment, else the server's default
   image. The module list names the image. In a workspace with several
   environments, make the flow's operation first to pick one. To bind a role, pick **Role**: the list has the repository's
   `roles/<name>` folders, the `roles/` folder beside the flow, the roles of collections kept in
   the repository (`collections/ansible_collections/<namespace>/<collection>/roles/`) and the roles
   of the collections installed in the flow's execution environment. Collection roles are listed by
   full name, such as `acme.network.baseline`, with the collection's version and the role's
   parameters. The first time an environment's roles are read can take a few seconds; open the
   list again if they are not there yet. A full name typed into the search box can be used even
   when it is not listed, as long as the collection is installed where the flow runs. A step that
   runs a script of the repository (a `.py` or `.sh` file) reads what the script takes from its
   text at the commit your draft started from, as in VS Code.
4. **Handle failures**: each step has `ok_hosts` and `failed_hosts` ports. An unwired `failed_hosts`
   port highlights in amber and offers one-click failure patterns above the canvas (**Exclude and
   Report**, **Rollback**, **Notify On-Call and Stop**, or **Accept with Reason…**).
5. **Save**: press **Save** (`Ctrl+S` / `Cmd+S`), review what the draft changes and the generated
   commit message, and confirm. A wire sent to another step is one change ("sent 1 wire
   elsewhere"); a **Disconnect** names the port it leaves without a wire and says when that leaves
   a failure port open ("disconnected the failed hosts port of Ping, leaving a failure port open").
   Who changed each thing is named when someone else edited the draft too. The suggested message
   names every change ("Renamed Say hello to Say hi; sent 1 wire elsewhere"); changes too long to
   fit whole are named in fewer words ("changed Backup"), then "and 2 more" if still too many.
   To run the flow, see [Run playbooks](runs.md).

## Shared drafts

Pressing **Edit** on a flow's page opens a live draft shared by everyone editing that flow:

- **Real-time collaboration**: every edit applies immediately on everyone's canvas. Initials in the
  header show who is present and what changed last; **N earlier** lists prior edits.
- **Personal undo**: `Ctrl+Z` undoes only _your_ last edit without reverting teammates' work (if
  someone edited the same field after you, undo tells you why it kept theirs). An upgrade of the
  flow's format goes back only while nobody has changed the flow since; after that, undo leaves it
  and takes back what you did before it. `Ctrl+Y` or `Ctrl+Shift+Z` redoes it.
- **Saving**: **Save** (`Ctrl+S`) commits the draft to the project's branch with you as author and
  every other contributor as `Co-authored-by`, bumping `flow.version` when logic changed. If the
  branch moved while the draft was open, the server merges non-overlapping changes automatically and
  lets you choose between draft and branch values for any conflict. Comments written on the branch
  meanwhile stay; one whose step is gone is named after the save. A merge that would break the flow,
  lose a wire (one of you grouped steps into a subflow, the other wired them) or leave a step reading
  a name the other renamed, is refused: nothing is saved, the draft is kept, and the message says what
  is wrong. A step tested on one side and changed on the other is implemented again.
- **A flow deleted or renamed meanwhile**: its draft is kept. The flow's old address still offers
  **Open the draft**, and **Save** says what happened to the flow; **Put it back and save** makes the
  file again with the draft's edits. A renamed flow keeps its new file as it is, without the edits.
- **A draft begun before 2.0.0**: earlier versions read some values another way than Ansible (an
  unquoted `mode: 0600` became `600`). When such a draft is opened, values nobody changed go back to
  what the file says. **Save** lists them, and the values that may have been misread when they were
  typed: look at those and write them again if needed. They are saved as they are otherwise.
- **UTF-8 only**: a flow file that is not UTF-8 text is not opened, copied or saved over, since
  other characters in it would be lost; the message names the file. Save it as UTF-8 first.
- **Leaving or discarding**: **Stop editing** leaves the draft saved on the server so you or a
  teammate can resume with **Open the draft**. While a draft waits, the flow's page says whose
  unsaved edits it holds, and anyone with Edit access can **Discard the draft** there without
  opening it. **Discard** drops unsaved edits, with **Bring back** available for 15 minutes;
  **Bring back** puts the focus on the canvas. From the keyboard, **Edit** leaves the focus on the
  canvas, **Stop editing** and **Save** on **Edit**, and **Discard** on **Bring back**.
- **What you are typing** counts too: **Save**, **Check…**, **Stop editing** and **Discard** send it
  to the draft first and wait for the server's answer. When a text cannot go in (a value the server
  refuses, or one a teammate changed while you typed), the draft is not saved and the page names the
  field: save the text or drop it there, then save again. Leaving the page asks first while a text is
  not in the draft, and a new theme or a push to the branch waits until it is.
- **Code mode** (design against code) needs the repository compiled in an Ansible environment,
  which VS Code does: in the pages, **Re-sync from Git** says to open the flow in VS Code.
- **Check before saving**: **Check…** keeps the draft as it is at that moment and offers the
  flow's operations, each opening its launch form in a new tab. The form's inputs are
  the draft's, the run is a **Check** run only, and its page marks it **draft, not saved**. Nothing
  reaches the branch and the draft stays open, so you can fix the flow, check again and save once.
  It needs an operation of the flow (for its inventory and environment) and checks the
  flow as edited, on the commit the draft began from: files and inventory changed elsewhere and
  not yet committed are not part of it. A kept draft is dropped after 24 hours. **Check run** in the
  canvas's **Run** tab does the same; where a check run is not possible the tab says why.
- **Real runs use the branch, not the draft**: save your draft before launching a real run.
- **Repository files**: a step bound to a script or a file (`copy`'s `src`, say) that is not in the
  repository gets a warning on the canvas while you edit, as in VS Code: check runs and scenarios
  skip scripts, so nothing else says it before a real run.
- **Scenarios** stay read only in a draft: the canvas's Scenarios panel simulates each host's end on
  the draft as it is edited, beside the verdicts at the commit the draft began at
  ([Scenario tests](scenarios.md)).
- **Roles as steps you can read**: on a step that runs a role of the project's repository,
  **Expand into Subflow** (the step's menu) puts the role's tasks in its place as a subflow, with
  the role's defaults as its inputs. The steps are a copy: the role's files do not change.
  **Update Expanded Role** reads the role again after it changed, **Collapse to Role Step** goes
  back to the one step, and `Ctrl+Z` takes each back. A note says which variables the tasks read
  that neither the role nor the step sets (inventory variables are among them). A step that runs a
  playbook of the repository expands the same way: its failed hosts can then go on to a recovery, and
  the run no longer ends when all of them fail. It is refused, with the reason, where the steps would
  do something else than the playbook.

### Paste steps or Ansible tasks

`Ctrl+V` on the canvas pastes steps copied from a flow, and Ansible tasks copied from a playbook, a
role or a web page. `Ctrl+Z` takes the whole paste back.

- **Tasks** become steps bound to their modules, with their parameters and keywords (`when`, `loop`,
  `register`), wired in order. A `block` becomes a subflow with its failure path.
- **A whole play** becomes one subflow with the play's `vars` as its inputs. It runs on the hosts
  that arrive at it, not on the play's `hosts`.
- **Roles** are found by name in the repository, at the commit the draft began from. One that is not
  there is named: add it to `roles/`, or bind the step to another.
- **Vaulted values** are never copied: each becomes an input of the flow, given at launch.
- **Passwords in plain text** are copied, and named so that you can take them out before you save.
- **Text that starts inside a task** is refused: select from the first line of a task.

A message over the canvas lists what to look at until you dismiss it: relative paths (kept as
written; write them from the repository root), variables the tasks read but do not set (inventory
variables are among them) and handlers that were not copied.

## Edit a role as a flow

A role of the project's repository can be edited on the canvas and saved back as the role's own
files. Open it from either place:

- **Files**: select a role folder (`roles/<name>`, with a `tasks/main.yml`) and press **Open as
  flow**. It is offered on the project's own branch.
- **A role step**: in a draft, **Edit Role as Flow** in the step's menu opens the role the step
  runs. A role from a collection is not part of the repository and is refused.

The role opens as a shared draft, like a flow's: its tasks are steps in order, its handlers follow
them, blocks and included task files are subflows, and its defaults are inputs. Tags, `become`,
timeouts and retries are the steps' settings. Keys the canvas does not show are kept as they are;
a note says which.

- **Save** writes only what changed into the role's files, in one commit. Comments, quotes and
  key order stay as written. If someone changed the role's files on the branch since the draft
  began, both changes are merged line by line; when both changed the same lines, or both gave one
  task the same setting (a `when` each, for example), Save refuses and names the file: discard the draft and open the role again.
- **A file that is not UTF-8 text** is named in a note when the role opens. Changes to it are
  refused at Save, since other characters in it would be lost; changes to the role's other files
  are saved. Save the file as UTF-8 first.
- **What a role cannot hold is refused**, with nothing saved: a decision, an approval or another
  kind of step that is not a task, for example. Take it out, or edit a flow instead.
- **Check…** runs the role as edited before you save it: it offers the project's operations, and
  the one you pick lends its inventory, environment and host picker. The run is a check run of a
  flow with one step that runs the role, on the commit the draft began from. Nothing reaches the
  branch.
- **Stop editing** keeps the draft; **Inbox** and **Open as flow** bring you back to it.

## Inspect variables and changes

- **Where values come from**: hover a variable or open **Details › Data** (and pick a host in **For
  host**) to see every definition across the flow, inventory, `group_vars/` and `host_vars/`, ordered
  by Ansible precedence, with links straight to the file and line on **Files**.
- **Branch updates and history**: if someone pushes to the branch while you view a flow, a banner
  offers **Show changes** (opening the **Changes** lens against your previous commit) or **Update**.
  Open **⋯ › History** on the flow page to compare any earlier commit.
- **Edit in VS Code**: install
  [Ansible Flow Designer](https://github.com/ChistokhinSV/ansible-flow-designer), clone the project
  from **Settings** (see
  [Git: clone, fetch and push](workspaces-and-projects.md#git-clone-fetch-and-push-through-the-server)),
  and connect the extension to this server to edit locally, share the subflow library, or test
  unpushed changes with [Dev runs](runs.md#dev-runs).

## Flow library

Administrators can mark a project as a **library** on its **Settings** tab (**Make it a library**).
All subflows in that project then appear under **Build › Library** for anyone with at least Read
(`ro`) access to the library's workspace. A library project that offers no subflow yet is listed
there too, saying so. Each subflow shows its flow's version and the commit that last changed that
flow, so saving one flow to the library leaves the others' commits as they were.

- While editing a flow (in the browser or in VS Code connected to this server), click **Insert
  Shared Subflow…** to copy a library subflow into your flow, pinned to its version and commit.
- Runs execute the embedded copy directly. When the library flow's `flow.version` increases,
  flows using an older copy show **From the library** with an **Update** button in edit mode.

### Save a subflow to the library

While editing a flow in the browser, a subflow's menu on the canvas and its **Details** offer **Save
to Library…**. It is there for people with `rw` on the workspace of at least one library project,
and it is disabled, with the reason, on a subflow that is already a library copy, on one without
steps and on one holding a step with an error.

The dialog asks:

- **Library project**: the library projects where you may write (`rw` on their workspace). With
  none, it says so: an administrator of a workspace can make a project a library, or give you `rw`
  where one is.
- **Name** and **Key**: the subflow's title and key to start with. The name titles the library
  flow and its subflow, so **Build › Library** lists it by that name. The flow is written as
  `flows/<key>/<key>.flow.yaml` in the library project, version 1. A key the server refuses says why
  under the fields, and no file is shown until the key is right.
- **Takes and gives**: the subflow's inputs and outputs, which become the new flow's.
- **Needs**: the playbooks, roles and files of this repository the steps run that the library
  project does not have. Left as they are, those steps are drafts in the library until it has
  them. Tick **Copy what the steps run to _library_** to send them along: a role's whole folder
  (`roles/<name>`), a playbook or a file, as of the commit your draft started from, in the same
  commit as the flow. The steps then keep their status there. Nothing the library already has is
  written over, links are left behind, and at most 500 files or 8 MB go in one save (push more
  with git). This is how an expanded role becomes a shared subflow: **Expand Role**, then **Save
  to Library…** on the subflow with the tick, so the templates and files its tasks read, and the
  roles it still includes, come with it.
- Steps that read from the flow around the subflow without going through its inputs are named
  ("reads `target_version` from the flow: add it as an input first"). Saving is still possible;
  those steps are then incomplete in the library.
- **Use the library's copy in this flow** (ticked): the subflow here becomes the library's copy,
  pinned to the new version and commit. Its steps, wires and pause points stay. It is an edit of
  your draft: `Ctrl+Z` takes it back, and the draft still needs its own **Save**.
- **Message**: prefilled "Library: add Backup and verify (from network/edge/Edge baseline)".

**Save to library** makes one commit in the library project, with you as its author (pushed to its
source first, for a mirrored project). When the library already has that key, the dialog says which
version it has and who saved it last, and offers **Replace**, which makes the next version (flows
with a copy then see **Update**; nothing changes in them until someone updates), or **Rename**, back
to the key. The focus is on **Rename** when that screen opens, and on the key when you go back.

Afterwards the page says the commit and links **Open in Library**: **Build › Library** lists the new
subflow at once. The audit log records "saved a subflow to a library" with the flow it came from, the
library project, the file, the version, the commit, how many files were copied with it and whether
the copy is used here.

A subflow can also be saved to a library from the VS Code extension connected to this server
(**Save to Library…** on a subflow there): the same single commit, version and audit entry, with
the roles and files its steps run sent from the working copy when asked.

## Shortcuts

| Keys                     | Action                                           |
| ------------------------ | ------------------------------------------------ |
| `N`                      | Add a connected step after the selected step     |
| `Ctrl+S` (`Cmd+S`)       | Save the draft (or submit the active form)       |
| `Ctrl+Z`                 | Undo your own last edit in the draft             |
| `Ctrl+Y`, `Ctrl+Shift+Z` | Redo what `Ctrl+Z` undid                         |
| `Ctrl+V`                 | Paste copied steps or Ansible tasks              |
| `/` or `Ctrl+K`          | Search flows, projects, runs and pages           |
| `Esc`                    | Exit full screen or close the open dialog / menu |

The [API reference](/docs/api) lists every flow, draft, variable-index and library call and who may
make it.
