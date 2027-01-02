# Changelog

All notable changes to Ansible Flow Server.

## 2.0.1 — More room for the canvas, one toolbar for debug runs, and fixes for workers, sign-in and Git

Carries Ansible Flow Designer 2.0.1.

### Added

- **Operations** lists every operation you may launch, in all workspaces. Published ones are marked and open their form; the others open their **Launch** page, and were missing here before. **All / Published** narrows the list. People who may only run published operations see what they saw. In the API: `GET /api/v2/operations`.
- **Editing a flow**: the canvas's **Run** tab has a **Check run** button that does what **Check…** above the canvas does. Where a check run is not possible, the tab says why.

### Changed

- **Approvals**: **Approve…** and **Reject…** stay in sight at the bottom of the window while you read what is asked, on a computer as on a phone. On a laptop a run that waits for your decision opens with it beside the canvas.
- **Runs and flows**: the canvas has more room. The panel under it starts folded to its tabs: it opens at the first output of a debug run, and when another run fails. The menu starts as icons on the pages of a flow and a run. What you fold or open yourself stays as you left it: a pause no longer opens a side bar you keep folded.
- **Step-by-step and debug runs** have the same toolbar over the canvas and the same keys: `F8` Continue or Pause, `F10` Step, `Shift+F5` Stop, on the page and on the canvas. **Continue** is the filled button. `F5` still continues a debug run. The flow's page has the toolbar for a step-by-step run too. What the run waits for, until when, and who may go on is in the line under the canvas.
- **Inbox** is calmer: how many items need you is said once, in the heading, only the first item has a filled button, and a row says in plain words what happened. **Why** opens the error as it was given. The line of the day's totals is gone; **Runs today** opens the runs of the day.
- **Menu**: folded to icons, all of it fits a laptop's window, with the button that unfolds it.

### Fixed

- **F5** reloads the page again where it has nothing to continue: with the canvas in use, it did nothing for people who only watch a debug run, and after the run had ended.
- **Workers**: a repository with a link that points outside it (`hosts -> /etc/ansible/hosts`) runs on a remote worker too. Every run of such a repository failed there, also when nothing used the link.
- **Sign-in**: with an LDAP directory that does not answer, people waiting for it behind one address no longer keep an account of the server itself from signing in from there.
- **Audit log**: someone who is not signed in can no longer fill the log with refused requests. Of these an address gets 20 entries in 15 minutes, and the last one says that more are not recorded. Every wrong password is still recorded.
- **Run again**: a device that left the inventory no longer stops a run again of other hosts you chose by name. With nobody chosen, the refusal says to choose the hosts; for a run that reached no other host it says to start the operation instead.
- **Roles edited as flows**: a save is refused, instead of changing what the role does, when the merge would give a task a key twice in a file that had another double key already, when one side added `loop` and the other `with_items` to the same task, and when the branch got the same defaults file under another ending (`defaults/main.yaml` beside `defaults/main.yml`).
- **Saving files**:
  - a save or an inventory change that waits while somebody sets another branch for the project goes to the branch it was made on;
  - a save refused because the branch changed the same files no longer disturbs another save that goes on at the same moment;
  - a project deleted during a save is said to be gone, not that the database did not answer.
- **Git hosts**: a refused push says why in more cases: the change is too large for the host or a proxy (HTTP 413), the branch is no longer there, or another push landed in the same moment. Gitea's reasons no longer end in an empty `error:`.
- **Lost commits**: commits that a side branch lost at the source are told also when the database did not answer during that look.
- **Moving a project to an external repository**: a branch named `HEAD`, or one with a tag of the same name, keeps its name.
- **Workers**: a late request with a worker's previous token no longer cuts off the worker that has the new one.

## 2.0.0 — Operations, workers, inventories of a workspace, scenario checks, and what is known of each device after a run

Carries Ansible Flow Designer 2.0.0.

**Coming from 1.3, start with [Upgrading from 1.3](docs/guide/upgrading.md):** what to do before, during and after, what stops working, and what looks different.

**1.3 has security faults, and only this version closes them: upgrade.** They are the first entries under **Fixed**. The guide says [what to check and which tokens and secrets to renew](docs/guide/upgrading.md#security-faults-of-13).

**Install version 2.0 of the Ansible collection and of Ansible Flow Designer together with the server.** Against this server most modules of the 1.3 collection stop.

### Added

- **A real run that can be cut short says so first:** when all hosts of a playbook step fail, or a role in batches loses a whole batch, Ansible ends the run, and hosts of other branches get no further step, not even a rollback. **What will happen** and the question before a real run name these steps. Schedules, links and the API run as before.
- **Expand into Subflow** on a step that runs a playbook, while editing a flow: it becomes a step per task, so hosts that fail can go on to a recovery and the run goes on for the others. Where steps would do something else than the playbook, it is refused with the reason.
- **The project's inventory** is set without writing `ansible.cfg` by hand: the first inventory you save on the Inventory tab is named there in the same commit, and the project's **Settings › Inventory** picks another. An inventory that is named already is kept. See [The project's inventory](docs/guide/inventory.md#the-projects-inventory).
- A project kept by the server can move to an external Git repository and stay the same project: **Settings › Move to an external repository** pushes every branch to a new, empty repository, checks that they arrived, and follows it from then on. Its key, Git address on the server, operations, schedules and runs stay. A repository with other content is refused and never overwritten; when anything fails, the project stays on the server. Needs **Manage** on the workspace. The API has it too: `POST /api/v2/projects/{id}/move-to-source`.
- **Paste Ansible tasks** while editing a flow: copy tasks, a block or a whole play from a playbook and press Ctrl+V on the canvas. Each task becomes a step bound to its module, wired in order; a play becomes one subflow. A message lists what to look at: relative paths, variables the tasks do not set, handlers that were not copied. Vaulted values are not copied.
- An inventory variable can be encrypted on the pages: **Add variable** and **Replace** have **Encrypt with**, which takes a vault password of the workspace's credentials. The value is written as Ansible Vault text, in a project's inventory or a workspace's, and is never shown again. The API has it too: `POST /api/v2/credentials/{id}/encrypt`.
- Approval evidence says when a device has another address, or other variables, than in the check.
- A run says who paused it. The list of a run's hosts can be asked for one result only (`?count=`).
- The queue says when a run waits for the run its schedule started before.
- **Give up on it** also works for a run whose container engine does not answer.
- The server notices when two workers use one identity (a copied data folder): the worker reads "not ready", gets no job, and the audit log says so.
- A worker whose container engine does not answer, or whose disk is full, is shown as not ready with the reason. It takes no run; runs wait or go to their next target.
- The API is `/api/v2`; what is left at `/api/v1` is under **Changed**. `GET /api/meta` says which API versions the server speaks and what each offers. An unknown address under `/api` answers 404 in JSON.
- An operation's check over the API says the plan a launch would run (the commit, the devices in order, the inventory version, the inputs, approvals) with a fingerprint. A launch that sends the fingerprint runs only that plan: when something changed since, it is refused with the plan as it is now and nothing runs. A real run started with a token at `/api/v2` must send it. **Run again** and a published operation's run have the same check and fingerprint; a published operation's runner sees the plan without its credentials. Each run keeps the plan it was launched with, scheduled runs included. The launch form runs what it showed: when something changed before the run started, nothing runs and the form says what changed. Over MCP, an agent's real run needs the fingerprint of the plan it showed.
- A new published operation with real runs runs the commit it was published at. Its Settings say when its branch has moved on; **Update to latest** lists the commits and files that would change, then runs that commit. Following the branch is a choice in the form. Published operations made before keep following their branch until someone chooses. **Govern › Settings › Upgrade report** lists the published operations and schedules with real runs that still follow a branch, each with the commit it runs now.
- A published operation can have a device scope: the groups, hosts or patterns its runs may reach, and how many devices at most. Every way a run starts is held to it (the form, links, the Launch tab, the API and MCP, schedules and **Run again**): a launch reaching a device outside it, too many devices, none, or a name that cannot be checked against the inventory is refused before it starts, naming the devices. People who may change the operation can run outside it on purpose from the API, and the audit log marks that run. The upgrade report lists the published operations with no scope.
- The API's host outcomes and MCP's `run_status` give each failed or unreachable host a `reason`: one masked line from the failing task, or "The step failed; see its output" where Ansible gave no cause.
- After a run, each device says what is known of its effect apart from the changes Ansible reported: effect verified, no effect expected, or effect unknown. A check run's device whose steps only report what they would change reads "no effect expected"; a device where a shell, command, raw, script or playbook step ran, or where a real change went unchecked, reads "effect unknown". A device that passed a step the flow marks as verifying the change, after the steps that changed it, reads "effect verified". The run's devices, the Report's table and its CSV, a published operation's result, the API and MCP all say it.
- **Run again ▾ › Choose hosts by reason…** lists a run's hosts by why they did not go well: failed, unreachable, stopped, not finished when contact was lost, rolled back, rolled back with recovery failed or not verified, not approved, and failures the flow handled. Only failed and unreachable hosts are ticked to start with; the dialog says which hosts the ticks take before anything runs. The API and MCP take the same reasons.
- A launch, a published operation's run and **Run again** accept an `Idempotency-Key` header: sent again with the same key and body within a day, the request gets the first run back and no second run starts. The same key with another body is refused. Scripts and systems that use a token or a signed link must send it at `/api/v2`.
- The web pages and **Help › API reference** use `/api/v2`. The OpenAPI document asked at `/api/v2/openapi.json` names the `/api/v2` addresses. A signed link's sample call goes to `/api/v2` with an `Idempotency-Key` header.
- **Inventories** of a workspace, kept by the server for the operations of all its projects. Each one has its hosts and groups (the same tree and forms as a project's Inventory tab), its YAML with **Check**, and its versions: every save is a new version with who, when and a note, and any old one can be shown or restored. Values of secret-looking names stay hidden, also in the YAML, and are kept when it is saved back. An operation picks one under **Hosts from** in place of a file of its repository; each run keeps the version it started with, shown in its details. An inventory an operation uses cannot be deleted.
- A group or host of a workspace inventory can name the credentials its hosts connect with: an SSH key, a login or a become password of the workspace, picked under **Connection** or written as `afs_credential` in the YAML. Every operation that uses the inventory connects to those hosts with them, and uses its own credentials for the rest; the launch form says which hosts connect with which. A name that is not a credential of the workspace is refused when saved, and a credential an inventory names cannot be deleted or renamed.
- Dynamic inventories of a workspace: an inventory plugin's configuration, such as NetBox's, or an inventory script, read by the server in an environment's image with the workspace's env or NetBox credentials. It is read every hour by default, on **Read now**, and soon after a change. Launches use the newest good answer and each run keeps the one it started with; the launch form can read it again first for a device just added. A failed read keeps the last good answer and shows why on the inventory and in the Home inbox.
- A check run can try hosts no inventory has: type a name or an address into the targets, tick **Add it to the inventory for this check run** and pick the group it joins. It is added for that run only, shown in the run's details and named in the audit log. Only people who may change the workspace can do this.
- A role of the repository can be edited on the canvas: **Open as flow** on a `roles/<name>` folder in **Files**, or **Edit Role as Flow** on a role step while editing a flow. The role opens as a shared draft (its tasks as steps, handlers after them, blocks and included files as subflows, defaults as inputs). **Save** writes only what changed into the role's own files in one commit, keeping comments; a change someone made to the same files on the branch meanwhile is merged, and Save refuses, naming the file, where both changed the same lines. A step a role cannot hold, such as a decision, is refused. **Check…** runs the edited role in check mode on the hosts picked in an operation's launch form, before anything is saved.
- **Device report** sample project: a flow with two script steps from the repository (the site's maintenance window asked once, each device's model and firmware read), with its scripts, scenarios and fictional devices.
- A flow that runs a playbook runs on the devices picked at launch, and on no other. The run is limited to the pick within the operation's limit, so the playbook's own group never widens it. A pick that only partly matches the inventory is named and confirmed first ("Run on 1 device: fw-01? Not on fw-07"); a schedule or a signed link is refused instead. A picked device the playbook did no task for reads "Nothing ran for this device", and the run does not end well. Plays and tasks on the controller run only when the operation's **Its playbooks may work on the controller** is on. Delegation to other hosts, hosts added while it runs, and includes or roles that cannot be read before it runs refuse the launch, naming the file and line.
- An operation can be made without the canvas. On the **Files** tab a playbook has **Create operation from playbook**, and a `.py` or `.sh` script has **Make an operation**. Either one commits a flow of one step that runs the file and makes the operation, without starting a run. For a script, the sheet lists the fields read from its text (its `argparse` arguments, the keys of its input) for you to confirm, and asks where and how often it runs: on each device, on the controller once for each device, or on the controller once with the list of devices. A flow's page has one **Operations** button: with none it makes one, with one it opens it, with several it lists them with **Create another**.
- Publishing an operation ends on its form as its runners see it, with "3 people can run this now" or "Nobody but editors can run this yet". **Operation's form** says what it runs, "Published · follows main, now at …" or "Published · pinned to …", and "Unsaved changes to the flow are not in this operation" while the flow has an unsaved edit.
- An approval separates **This run found** from the **Earlier check**. The earlier check of the same operation is compared with this run line by line: commit, inputs, the hosts asked for, the devices each run actually had, and the inventory file. Each line reads same, differs (and how) or not verified. A secret input that differs reads "a protected input differs", never its value. **Approve** and **Reject** say in the flow's words where the run goes: "The run continues now with Upgrade", "The run takes its rejected path: Notify on-call, then ends". The MCP tools' approval list gives the same.
- A run's **Report** follows the run from queued to its end under one run number: "Step 3 of 7: Save backup · 4 devices" while it runs, and at an approval who may decide it, since when, until when, and where nobody deciding sends it, with **Decide** for those who may. Once it ended: one block per End the devices reached with that End's summary, and the devices as a table (outcome, recovery, step, first error, a column per flow output) with a filter and **Export CSV**. People who may only run see the same status words on their progress page.

- The launch form says **What will happen** before anything runs: which devices (the first names, the whole list one press away, or that a dynamic inventory decides them when it runs), whether it connects to them, what it may change (in a check, the steps that change devices anyway, and the playbook and script steps whose changes cannot be known from the flow) and who must approve. The launch button says what it does, **Check 4 devices** or **Run on 4 devices**, and is off with the reason while a required input is empty or no device would run. The real-run question names the devices.

- The role list when binding a step in the web editor has the roles of collections: those installed in the flow's execution environment and those kept in the repository under `collections/`, by full name with the collection's version and the role's parameters. It also lists the roles in the `roles/` folder beside the flow. Before, only the repository's top `roles/` folder was listed.

- An approval's **Message** is shown as the run rendered it: its `{{ }}` values filled in, Markdown and HTML shown as for summaries, secret values masked. Emails, webhooks and the MCP tools give it as text. It needs flows made with designer 2.0; older ones show the message as written.

- **Summary HTML** setting: set it to `trusted` and the summaries of approvals and ends keep styles and pictures, for flows that come from your own sources. `safe`, the default, works as before.
- **Check it…** on the page of a flow that has no operation: pick the inventory, credentials and image, and a check run starts. The operation is made for you; a flow that asks for inputs opens its launch form first.
- An operation can store a secret input (an API token, a licence key): **Store this value** on the launch form keeps it encrypted, never shows it again and masks it in the run. Launches, schedules and published operations then run without asking for it. **Replace** and **Forget the stored value** change it.
- **Manage**, a new access grant on a workspace: who has it adds, changes and deletes that workspace's projects and credentials without being an administrator of the server, and edits there too. Administrators give it on **Govern › Access**. Workspaces, access, people and secret providers stay with administrators.
- A flow's **Summary** is shown where people decide and read results: an approval step's summary (what the run computed for the approvers: which hosts, what changes) on its card on **Work › Approvals** and on the run's page, in the email and webhook that say it waits and in the MCP tools; an end's summary on the run's page under **Summary**. It may be Markdown or plain HTML: scripts, styles, forms, pictures and frames are removed, links open in a new tab, and the run's secret values are masked. It needs flows made with a designer that has summaries.
- **Check…** on a flow being edited: a check run of the draft before it is saved. It opens the launch form of one of the flow's operations in a new tab, with the draft's inputs and **Check** mode only; the run is marked **draft, not saved**. Nothing reaches the branch and the draft stays open, so a flow can be fixed, checked again and saved once. Needs `rw` on the flow; the kept draft is dropped after 24 hours. The API: `POST /api/v2/drafts/{id}/dev-bundle`.
- For Ansible Flow Designer and other API clients: each execution environment says whether another machine can pull its image (a registered image, or a build pushed to a registry) or why not, and serves the plugin docs the server read from the image, so a designer can fill its module pickers and checks from them without the image. A dev run can name the environment and the inventory it runs in, in place of the operation's. The MCP endpoint has `environment_list`.
- **Save to Library…** can take what the subflow's steps run with it: tick **Copy what the steps run** and the roles, playbooks and files the library project lacks go into the same commit, and those steps keep their status there instead of becoming drafts. An expanded role saved this way brings its templates, files and the roles it still includes. Files the library already has are never written over.
- A subflow can be saved to a library from an editor outside the server, such as VS Code: `POST /api/v2/library/save` takes the flow and, to copy what its steps run, those files, and makes the same single commit, version and audit entry as **Save to Library…** in the pages. A preview says what the library lacks. The server names the feature `library-save`.
- Workers, for administrators, through the API: register a worker with its name, tags, the workspaces it may run and its slots (1 to 32), and get a registration token shown once, good for one hour and one use. A worker's first start spends it for a worker token of its own, which reaches only the worker's routes and is replaced every 30 days (the old one works 10 minutes more). Drain, resume, change, rotate the token, revoke (its token stops at once) and remove a worker. Each worker says its health from its heartbeats: waiting, online, offline, update needed, draining, drained or revoked. The server's own executor is listed as the built-in worker `server`.
- **Govern › Workers**: administrators see every worker with its state in words (online, offline, update needed, draining, waiting to start), its tags, workspaces, slots in use, version and last heartbeat, the built-in worker `server` first, and a note for each worker that is offline. **Register a worker…** asks for its name, tags, workspaces and slots, then shows the command that starts it (Docker or Podman) with the one-time registration token and, for a self-signed certificate, the server's fingerprint, with **Copy command**; the token is shown only in that dialog. A worker's page shows its details (engine, address, last heartbeat, token, free disk) and the images it holds, with **Edit…**, **Drain** or **Resume**, **Rotate token**, **Revoke…** (which first names the runs the worker holds), **New token** while it waits to start, and **Remove**. The built-in worker is shown as such, with nothing to change.
- Administrators are told by email and webhook when a worker has been offline for 10 minutes, once per outage.
- Workers run jobs: start the server's image with the command `worker`, the server's address and the registration token. A worker takes a job only when it has a free slot, gets the files of the run's commit from the server (no git access needed; kept by commit, up to `AFS_WORKER_CACHE_MB`), its secrets once per job, and runs the flow in its own container engine. Secrets are never logged and do not stay on the worker after the job. Stop reaches the worker at once.
- A worker checks the server's certificate against the system's authorities and `AFS_CA_FILE`; for a self-signed certificate, `AFS_SERVER_FINGERPRINT` pins it, and the worker learns the server's new fingerprint from its heartbeat.
- When a worker cannot reach the server, its started jobs run to their end and their reports wait on the worker (up to `AFS_WORKER_SPOOL_MB`, 500 MB) and are sent when it reaches the server again; it takes no new job meanwhile. On the server such a run stays running, out of contact, until the worker reports or the run timeout plus 15 minutes has passed. The audit log records secrets sent to a worker (by credential name), and contact lost and back.
- Step-by-step and debug runs run on workers too: Step, Continue, Pause, Retry, Stop, pause points, Variables, Watch and the Debug Console work from any page of the server, the status line names the worker, and a worker that does not answer within 10 seconds is named. What a pause shows is masked on the worker and again on the server.
- The launch dialog's hosts are read on a worker of the configuration's targets (the server itself for the built-in worker), within 30 seconds, and the dialog's answer names the worker; the worker gets only what the inventory needs of the credentials, once, recorded in the audit log by name. When none of the targets has a worker online, the dialog says so.
- Revoking a worker loses its started runs at once and gives its claimed jobs that had not started back to the queue.
- `/metrics` counts workers by state and each worker's slots in use and free.
- The audit log records workers registered, started for the first time, changed, drained, resumed, revoked, removed and their tokens rotated; never a token.
- **Govern › Settings**: administrators see and change the server's settings in the pages, grouped (address and TLS, runs, the last-resort worker, retention, environments, storage, logs and metrics) with a search. A setting the environment gives is shown fixed with its variable and cannot be changed there. Most settings apply at once; those that need a restart (such as the listen address, ports and TLS) are saved as pending, with the running and saved values side by side, **Discard**, and a banner until the restart. A pending value that the server cannot use at its next start is not applied: it is marked refused on the page and in the administrators' Inbox, and the server starts with the old value. Changes pile up until **Save**, which saves all or none and says why at each refused row. The database, master key, data folder and env file stay environment-only and are never shown when secret; the metrics token can be replaced or removed, never read. Each change is in the audit log, and the menu's search finds settings by name, variable or help. The API: `GET` and `PATCH /api/v1/admin/settings`.
- Settings for the last-resort worker (`AFS_LAST_RESORT`, `AFS_LAST_RESORT_WHEN`, `AFS_LAST_RESORT_WAIT_MINUTES`) are checked and kept, ready for the queue to use.
- Operations say where their runs go, through the API: a main target and up to four fallbacks, each a named worker or a set of worker tags. A fallback is used when the target before it stays offline (or busy, draining or waiting for an update, as chosen) for its wait, 5 minutes unless set; a run moves one target at a time and keeps the ones it reached. The server's last resort is added at the end unless the configuration says **No last resort**. A configuration without targets runs on the server as before.
- A launch is refused, with the reason, when no target of its configuration, the last resort included, has a worker that may run the workspace.
- The queue, through the API (`GET /api/v2/queue`): the waiting runs you may see, oldest first, with their targets and why each waits (no worker online, waiting for a slot, the project's limit, an image built on the server only, when it moves on and to where). Administrators also see each worker's free slots. `GET /api/v2/worker-targets` lists the workers and tags a workspace's configurations can target.
- A run records the worker it ran on and each move to a fallback; the audit log records the moves. A run no target took within the queue wait (`AFS_QUEUE_WAIT_MINUTES`, 60 minutes) fails with the targets it tried, once a remote worker is registered.
- Settings **Default worker tags** and **Queue wait**.
- An operation's **Settings** show **Where runs go**: the main target and up to four fallbacks, each a worker (offered by name from the workers that may run the workspace) or a set of tags, a fallback's conditions and wait, moving a target up, removing one, and **No last resort**. Each target names the workers it matches now; one no registered worker matches is said in a warning and can still be saved. A line says in words where runs go, the workspace's workers are listed with their tags and free slots, and the launch form says where the run will go.
- **Runs › Queue**: the waiting runs you may see, oldest first, with where each may go (the target reached underlined), how long it has waited, why it waits in one line, and **Stop** for who may stop it. Administrators see each worker's free slots above the list.
- A run's page says where it may go and the target it reached, why it waits while queued, each move to a fallback and the worker it ran on.
- The MCP tool `run_status` says why a queued run waits and the worker a run ran on; the audit log's launch entries record the run's targets with their conditions and waits.
- A run whose worker stops answering shows **out of contact** with the worker, when it was last heard from and when it will be lost; **Runs › Out of contact** lists such runs, and who launched it and the flow's operators are told once (Inbox, email, webhook).
- **Give up on it…** (operators and administrators) loses an out-of-contact run at once, warning that its worker may still be running it.
- A lost run says why (given up on, past its contact limit, its worker revoked) and how far each host got, the hosts that may be part-way through a step first, on its page, in the Inbox and in the run-ended notification.
- **Run again on another worker…** on a lost run runs the hosts that did not finish (or all, or chosen ones), never on the worker it was lost with, and asks first before a real run over hosts that were part-way.
- A report that arrives after its run was lost is kept beside the run as a late report, shown on the run page and in its output, and recorded in the audit log; the run stays lost.
- Hosts changed by both a lost run's late report and its run again are said on both runs, in the Inbox and in the audit log.
- A worker past its spool size keeps both the first and the last 10 MB of a job's output.
- A worker restarted while out of contact sends what its jobs left at its next start when it fits the spool, and says in its log when it does not.
- The MCP tool `run_status` says when a run is out of contact or lost, with the worker and the hosts that were part-way.
- A job whose environment was built on the server and not pushed to a registry waits for the server's own worker; a remote worker is never given it.
- `/readyz` lists the saved settings that wait for a restart.
- The API reference (Help › API reference) lists the MCP tools: what each does, whether it reads or changes, which need a token that allows approvals or run control, and each tool's input as a model.
- The API reference describes the answer of every route of the API: drafts, files, history and branches, inventory, access, the audit log, notifications, sign-in providers and directories, secret providers, event streaming, the certificate, search and environments too. The OIDC sign-in's two addresses are described as the redirects they are.
- An environment built from a spec can push each good build to a registry, signing in with a workspace registry credential. The build shows the name it was pushed as and the image's digest, and launches get that name, so remote workers and AWX can pull the same image. A push that fails leaves the build good, with the registry's answer, and runs on the server keep the local image. Removing old builds deletes only the server's local copies.
- Settings **Built-in worker** (`AFS_BUILTIN_WORKER`, on or off) and **Built-in worker tags** (`AFS_BUILTIN_WORKER_TAGS`, `server` unless set). Turned off, the server runs no job itself and the queue says so; the built-in worker's page has **Turn off** and **Turn on**.
- **Runs** has a **Worker** column and filter when more than one worker ran runs, and a run whose approval segments ran on different workers names the worker of each.
- The launch form says where the run would go now: each target's workers online and their free slots, with a warning when the main target has none online.
- A worker's page lists its **Running now** jobs (preparing, paused, out of contact) with **Stop**, and its **Recent jobs** with how each ended and late reports. It shows the worker's unsent reports, its snapshot cache use, and the operations that name it. **Drain** and **Revoke…** first name the configurations whose only place is that worker, and the revoke preview says which runs would be lost and which go back to the queue.
- Workers report the images their container engine holds, checked once a minute.
- The launch dialog says which worker it is asking while it reads the inventory there, and the debugger's Variables and Watch say which worker they are asking, with a spinner, until it answers.
- The MCP tool `run_launch` says where the run may go: its targets and fallbacks in words.
- Scenario tests on the server: each new commit of a project's branch checks the scenarios of its flows that have them (`AFS_SCENARIOS_ON_PUSH`, on by default). A check is simulated at once and then run through Ansible on a worker with the tags of `AFS_SCENARIO_WORKER_TAGS` (`server` by default), with stand-ins for every step and no credential; each scenario's result arrives as it ends. A commit that changed nothing the scenarios read gets the verdict of the one before it at once. A check whose worker stops answering is given again, up to three times. Check jobs are not runs: Runs, the inbox and run notifications leave them out.
- An operation can say **Real runs need passing scenarios** (off by default; a workspace can make it the default of its new configurations): a real run, by hand, through a published operation, an agent or a schedule, is refused unless the flow's scenarios passed in Ansible at its commit, and a flow with no scenarios does not pass. A refused schedule tells its owner.
- The API answers a flow's scenario verdict at a commit and per commit of its history, and checks a flow's scenarios on demand (operator on the flow, in the audit log). The MCP tool `scenarios` reads them; `check: true` needs a token that allows run control.
- A flow's page says its scenarios' verdict on the line under its title; **Scenarios** opens a panel with the branch's commits that changed the flow or its scenarios, each with its verdict (passed, failed, simulated only, not checked, same as an earlier commit), and one commit's scenarios with the hosts that ended elsewhere. **Show on the canvas** shows a scenario's result on the canvas, and **Run scenarios** checks the commit now, for who may launch the flow. A flow without scenarios tells who may edit it to add them in VS Code or with an agent.
- The canvas's Scenarios panel shows the server's verdicts, read only; its Run checks the scenarios through the server.
- The project's History marks each commit with the scenario verdict of the flows checked there.
- The launch form says the scenario verdict of the commit it will run; a real run refused for its scenarios says why, with **Run scenarios** and a link to the flow's scenarios.
- **Real runs need passing scenarios** in an operation's settings, and on a workspace's Access tab the default for its new configurations (administrators).
- **Files**: **New folder** makes an empty folder, and a folder whose files are all deleted or moved away stays; **Delete the folder** removes it. An empty folder is kept in Git by a `.gitkeep` file, which the tree does not list.
- Credentials for git have **Git servers**: the servers the token or login may be sent to.
- A schedule or a signed link that launches nothing tells its owner and those told of failed runs, once for each reason, and shows in their inbox until it launches again.
- The API takes `was`, the settings a change was made on, and refuses the change when somebody changed one of them since.
- The API's step command and the MCP tool `run_step` take `pause`, the pause a command is meant for.
- The API reads the hosts of an operation at a branch, a commit or a kept draft.
- Pages say when they are not up to date, and catch up by themselves.
- An approval names the hosts that did not get to it, and why. A launch says when nobody can decide its approval, and an operation says when no mail server is set.
- Saving a flow says which published operations still run the older version.
- The question before a person is disabled or deleted names the operations that tell them, their schedules and signed links, and the approvals waiting for them.
- Approvals and their messages say which schedule started the run. The audit log has approvals nobody decided in time, and to whom a schedule was handed.
- `backup` and `restore` check every project's repository and name one that is not whole. `--allow-broken` goes on all the same.
- Editing a flow in the pages: **Expand into Subflow** on a step that runs a role of the project's repository puts the role's tasks in its place as a subflow, and **Update Expanded Role** reads the role again; `Ctrl+Z` takes either back.
- When a project's repository no longer has commits it had, the project page, inbox, mail and audit log say which, by whom and what waits on them. The server keeps them for 90 days, and a new branch brings them back.
- The Inventory tab lists the operations, forms and schedules that still use a group or host you rename or remove. After a rename, the notice says which settings of a published operation must wait for its next update.
- Saving variables, inventories, roles or templates names the published operations that stay on an older commit.

### Changed

- Pages are laid out alike: the same distances between fields, buttons and groups, **Add** buttons in one place and one look for tables. The audit log and the runs have their filters in one row with the name over each. A form has one main button, and a warning about it stands above it.
- Long lists take less room: a credential used in more than three places shows the number and opens to the list, and the notice about a renamed host has one line for each operation. With one operation to run, **Operations** shows it once, not under **Favourites** and **Recent** too, and a run lost with its worker says why once at the top.
- The printed report of a run has no menus or buttons on it.
- Moving a project to another git server needs a credential for that server. Add the server to the credential, with its secret again, or choose another credential. Projects of an upgraded server go on as they are. An API script that uses one new git credential on two servers names both in `servers`.
- Changing the address of a secret provider, sign-in provider, directory, stream, mail server or credential to another server asks for its secret again.
- Adding a person with a password, or making someone an administrator, takes a signed-in session, not an access token. Scripts that did this with a token must stop sending the password or `admin`.
- An agent's real run always needs `expect`, the fingerprint of the plan it has seen, and MCP tools refuse arguments they do not know or of the wrong type instead of ignoring them.
- A limit no longer takes hosts from a file (`@hosts.txt`): name the hosts or groups.
- API: a request without a sign-in gets 401 before its body is checked. HEAD is answered with the rights of GET, and with 405 on an event stream. Paging runs or the audit log with a `before` that is not a time is refused instead of answering the newest.
- A whole number too long to be exact is refused when sent as a JSON number: send it as text. The launch form says when spaces around a text are left out.
- A run for a device that is not in the inventory fails and names the device on every page, in mails and in the API. It ended as a success.
- A run fails when a device was lost and never answered again, also when the playbook ignores it.
- A run whose repository has group variables, roles or plugins is not started when the server cannot find out how its image reads `ansible.cfg`. It went on without them before.
- The Inventory tab shows all the inventories `ansible.cfg` names together, as a run reads them.
- Settings refuse an address with a user or password in it. A server whose environment sets such an `AFS_GALAXY_URL` does not start until it is removed.
- StartTLS to a directory given by an IP address checks the certificate for that address. It was checked for `localhost`: a certificate made for `localhost` only is now refused.
- `backup` refuses to run against a database no server has used. A backup of a project with many saves restores much faster.
- The server packs project repositories that hold many small files.
- **Who may run it** takes a person's full name as well as the login. **Change and run** says when the operation has moved on to another commit. A run stopped by an unknown host key links to the guide.
- A check run says "It reports what would change, where a step supports it": not every module can tell in a check.
- A schedule's runs never overlap, also when the project may run several at once.
- A flow whose approvals cannot wait for a person is refused at the launch, with the reason.
- A queued run does not start when a credential it uses was changed after its launch.
- A locked SSH key needs its passphrase when it is saved, an operation takes one vault password, and environment variables that change how Ansible or the server runs (such as `PATH` or `ANSIBLE_CONFIG`) are refused. Credentials saved before stay.
- A directory's person filter that does not read is refused. One that matches nobody disables nobody, and a sync never disables the only administrator left.
- A token for one workspace lists that workspace's runs instead of an error.
- A project cannot be changed to a branch that is not there.
- Trusted summaries stay inside their own box on the page and no longer keep `class` attributes.
- A worker's log says when the server's certificate did not match, and how many jobs it runs at once.
- Results of scenarios count only for this version's way to check and the image the flow runs in now. Others read as not checked: run the scenarios again before a real run that needs them.
- Hosts with credentials named in the inventory use only those. If such hosts need a become password, name it there too: the operation's is not used for them any more. Hosts that name only a become password connect as before.
- Whoever made or changed a schedule, or changed the operation after a schedule or signed link was made, does not decide the approvals of its runs.
- An inventory script is shown only to people who may change the inventory.
- Runs of a commit with Git submodules or Git LFS files are refused, with the paths. The server does not fetch their content, and such a run could end well without it. If no flow uses them, mark the paths `export-ignore` in `.gitattributes`.
- **The Ansible collection 2.0 goes with this server: install both together.** It uses `/api/v2` and stops on an older server before it changes anything. Of the collection 1.3.1 only `run` and `run_info` work with this server: `approval`, `run_cancel`, `run_relaunch`, `workspace`, `project`, `credential`, `launch_config`, `schedule`, `grant` and the lookup `runs` end with `410 gone`. Its `run` and `run_relaunch` start only the plan the server showed right before, and a start whose answer was lost is sent again without starting a second run.
- **`/api/v1` keeps 14 routes and refuses the rest.** The routes that start an operation or a published operation and follow its run go on at their 1.3 addresses with their 1.3 names; the [guide](docs/guide/upgrading.md#scripts-that-call-the-api) lists them. An answer 1.3 has no words for, such as a device that failed and the flow handled it, is refused there (409). Git push hooks, sign-in methods, the identity provider's callback, the worker protocol and `GET /api/v1/meta` stay as well. Every other `/api/v1` address answers 410 with its `/api/v2` address and does nothing. Every `/api/v1` answer says it is deprecated; `/api/v1` is removed in 2.1. `GET /api/meta` lists the `/api/v1` routes that are left. **Govern › Settings › Upgrade report** lists who still calls `/api/v1`, by route and caller, with how often and when last.
- What a run may change is said in the same words on the launch form, a published operation's form, the API's check, MCP's `run_check` and the editor. Shell, command and raw steps are named as steps whose changes cannot be known from the flow, like playbooks and scripts, and a flow with no step bound to code says so. The API's launch form also gives these lines and their codes for a check and a real run.
- A failed host's line on the run page and in the devices CSV no longer says only "non-zero return code": where Ansible gave no cause it says "The step failed; see its output", with **Show in the output**. The task's error output is never quoted there or over MCP.
- **Run failed hosts again** on a run's report takes only the hosts that failed or could not be reached. Rolled-back hosts, hosts an approval did not let on and stopped hosts are run again only when ticked in **Choose hosts by reason…**.
- Opening a published operation's link never starts a run; a complete link opens its confirmation page with **Run**. The setting to run as a link opens is gone.
- The Runs page's **Going** filter is now **Not ended** and lists every run that has not ended, runs waiting for an approval and paused runs included; **Running** and **Waiting** say what they hold when you point at them. Home's day sentence counts the same runs ("3 not ended (1 waits for a decision)").
- **Stop** is filled red on the debug toolbar, the step bar and a run's page, so it reads as ending the run.
- The flow's canvas shows the summaries of approvals and ends as formatted text in its run panel, at the **Summary HTML** level (it showed the tags).

- **Work › Operations** is a catalog: a search over titles and descriptions, **Favourites** you star (kept on the server, on every device) and **Recent** (your last five) on top, then every operation by workspace and project. A card says **asks for approval** when a real run of it waits at one, and two operations with the same title say where each is (workspace, project, inventory, mode).
- Your home page is your choice: **Home: Inbox** or **Home: Operations** in the account menu, kept on the server. Until you choose, someone who can run a published operation and edit nothing lands on Operations, everyone else on Inbox; a new grant does not change it. Inbox is at `/inbox` when Operations is home.
- The menu follows rights only: **Work** in full for anyone with a workspace, **Build** (Projects, Library) only for people who may edit something, and a new **Administration** group: Environments and Credentials for administrators and the workspace's managers, Workers and Secret providers for administrators.
- **A run counts each host once, by where it ended**, and the counts add up to the total: "5 hosts: 2 upgraded · 1 rolled back · 2 skipped". An end counts by its result label, else its title. A host a rollback ran for counts as rolled back, also when it then reached a failed end. A host with no end reads unreachable, stopped, not reached or unknown. The run's header, its report, the runs list, the published operation's run page, the email and webhook that say a run ended, the API (`counts`) and `run_status` over MCP all say the same counts.
- **"Put back as it was" is no longer said**: a rollback that went well says nothing about the device. A host's line says "rollback ran · recovery verified" only when a step that verifies the recovery then went well for it, "recovery failed" when it failed, and "recovery not verified" otherwise. A rolled-back host no longer counts as having gone well, even when the rollback led to a good end, and **Only the hosts that did not go well** runs it again. At `/api/v2`, a host's `putBack` is replaced by `end`, `rolledBack` and `recovery`.
- **Launch configurations and actions are now operations.** An operation is one way of running a flow: with which inventory, credentials and image, who may run it, and what they are asked. A flow can have several. An operation offered to people with its own simple form (an action, until now) is a **published operation**, and the Actions page is **Operations**. Pages, emails, the audit log, the API, the MCP tools and the Ansible collection say so.
- **The API's addresses changed with the words.** The new ones are at `/api/v2` only. An old one answers `410 Gone` and names the new one, except the 14 routes `/api/v1` keeps: a project's `launch-configs`, `/launch-configs/<id>` and its `/launch`, `/actions/<id>/run`, `/actions/runs/<run>` and its `/events` among them. The link pasted into other systems (`/a/<id>?…`) and its signed links work as before. What moved:

  | Before, at `/api/v1`                                                                                                                        | Now, at `/api/v2`                                                                    |
  | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
  | `/projects/<id>/launch-configs`                                                                                                             | `/projects/<id>/operations`                                                          |
  | `/launch-configs/<id>` and everything under it (`/form`, `/check`, `/launch`, `/facts`, `/schedules`, `/environment`, `/environment-check`) | `/operations/<id>` and the same under it                                             |
  | `/launch-configs/<id>/action` (and `/grants`, `/tokens` under it)                                                                           | `/operations/<id>/publication` (and the same under it)                               |
  | `/actions` (and `/<id>`, `/<id>/run`, `/<id>/link`, `/<id>/hosts`, `/runs/<run>`, `/runs/<run>/events`)                                     | `/operations/published` (and the same under it)                                      |
  | `/workspaces/<id>/actions`                                                                                                                  | `/workspaces/<id>/published-operations`                                              |
  | `/workspaces/<id>/action-grants`, `/groups/<id>/action-grants`                                                                              | `…/operation-grants`                                                                 |
  | Pages `/actions`, `/actions/<id>`, `/actions/<id>/edit`, `/actions/runs/<run>`                                                              | `/operations`, `/operations/<id>`, `/operations/<id>/edit`, `/operations/runs/<run>` |
  | MCP tool `launch_config_list`; argument `config` of `run_check`, `run_launch` and `run_list`                                                | `operation_list`; `operation` (the old names are refused)                            |
  | Collection module `launch_config`, option `launch_config`                                                                                   | `operation` (the old names still work in collection 2.0 and warn)                    |

  A script that starts a run with `POST /api/v1/actions/<id>/run` or `/api/v1/launch-configs/<id>/launch` needs no change until 2.1. At `/api/v2` the same start also sends an `Idempotency-Key`, and with a token a real run sends the fingerprint of its check.
- **The API's fields changed with the words too.** `/api/v2` has only the new names; the 14 routes left at `/api/v1` keep the old ones. What a script reads or sends:

  | Where                                          | Before                                                                                               | Now                                                                                                                          |
  | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
  | A run, and a check before launch               | `config`, `action`                                                                                   | `operation`, `published`                                                                                                     |
  | The run list's filter                          | `?config=`                                                                                           | `?operation=` (`/api/v2` refuses the old one with the new name)                                                              |
  | A schedule, an operation grant, a worker's job | `config`                                                                                             | `operation`                                                                                                                  |
  | Inbox items and webhook messages, under `run`  | `config`                                                                                             | `operation`                                                                                                                  |
  | An operation's publication                     | `action`, `configName`                                                                               | `publication`, `operationName`                                                                                               |
  | A published operation's form and progress      | `configPage`, `action`                                                                               | `operationPage`, `published`                                                                                                 |
  | Operation grants                               | `action` with `config` inside                                                                        | `published` with `operation` inside                                                                                          |
  | A workspace's published operations             | `config`, `configName`                                                                               | `operation`, `operationName`                                                                                                 |
  | What a person or group reaches                 | `actions`, each with `config`                                                                        | `published`, each with `operation`                                                                                           |
  | Branches                                       | `configurations`                                                                                     | `operations`                                                                                                                 |
  | AWX import                                     | `config`, `configId`, `configs`                                                                      | `operation`, `operationId`, `operations`                                                                                     |
  | First check                                    | `configs`, `config`                                                                                  | `operations`, `operation`                                                                                                    |
  | Execution environments                         | `usedByConfigs`                                                                                      | `usedByOperations`                                                                                                           |
  | Search result kinds                            | `launch-config`, `action`                                                                            | `operation`, `published-operation`                                                                                           |
  | Names in the OpenAPI document                  | `LaunchConfig`, `Action`, `ActionCard`, `ActionForm`, `ActionGrant`, `ActionToken`, `ActionProgress` | `Operation`, `Publication`, `PublishedOperation`, `PublishedForm`, `OperationGrant`, `PublicationToken`, `PublishedProgress` |

- **The audit log's codes follow the words**, also on entries written before: `launch-config.create`, `.change` and
  `.delete` are `operation.create`, `.change` and `.delete`; `action.set`, `.remove`, `.run`, `.grant`, `.grant-remove`,
  `.link-create` and `.link-revoke` are `published-operation.` with the same ending. The object types `launch-config`
  and `action` are `operation` and `published-operation`. A filter, an export or an event stream that picks entries by
  the old codes needs the new ones.
- **Needs Ansible Flow Designer 2.0 in VS Code.** An older extension is told that the address it asks for moved; the 2.0 extension refuses an older server in plain words.
- **Operation › Runs on:** the form shows one choice, the worker or tags that take the runs. Fallbacks and the last resort are folded under **Worker failover**, which is open for a configuration that has them.
- The operation form warns when the chosen environment is built on the server and pushed to no registry while the runs go to another worker, which could not pull its image.
- A new server starts with one workspace, **Default**, made with the first administrator, so the first page is no longer an empty list of workspaces. A server that has a workspace is not changed.
- With one workspace, people who cannot add another see its name as a heading in the menu, not a switcher.
- A run's page opens as a report for people who may not edit the flow: where the run stands, its problems, how each host went, what ran and the output, on one page with no panels to open. **Host** above the output narrows it to one host, and **Run failed hosts again** stands beside **Run again ▾**. **Diagram** shows the workbench and **Report** comes back; the choice is remembered. People who may edit the flow still get the workbench first, and a debug run always does.
- An action's settings are a section of its operation's **Settings**, called **Launch form**: its title and sentence, what it asks, its links, the result back and who may run it. The address the settings had opens that section. A launch is set up in one place.
- An operation's **Launch** tab shows what its launch form asks first, with the form's labels, help, choices and host picker. **All inputs** opens the rest for people with read and write on the flow. An operator launches within the launch form, in the pages and through the API: the other inputs run with the configuration's values, and a value outside the choices or a host outside the form's group or count is refused.
- Without a launch form, a host list on the Launch tab is picked from the inventory's hosts and groups by search; **Type a pattern instead** gives the text field back.
- Upgrading changes the database: an action's settings are now kept with its operation. Published operations, who may run them, their links and signed links work as before. A backup taken before the upgrade restores on the new version; an older server cannot open the upgraded database.
- Opening an operation's **Launch** tab again no longer starts a container to read the same inventory: the server keeps the groups and hosts it read for 10 minutes, per commit, inventory, image and credentials. The form says when a kept answer was read, and **Read the inventory again** reads it now. A new commit is always read.
- The menu's search finds every page of the menu by its name (Inbox, Runs, Queue, Operations, Workers and the others), the workspace's pages with the workspace named, and the API's search answers them too.
- The Inbox's **Launch again** names the project beside the workspace; the section of runs going says **Queued now** when they only wait; the runners tile says **whole server** when the page shows one workspace.
- Deleting a person asks with their name and their login.
- "rw" is written "read and write" on the pages.
- Archives to unpack are read when picked: the change names the archive and its files, and an archive with a path outside the project is refused at once.
- Workers' tags say a tag the server would refuse while it is typed, keep the text that was not added, and say when 16 tags are reached.
- The Settings page's search finds a section by its name and the parts with their own page.
- A run's page says **since** for the time it reached its target, and a queued run's **Started** says **not yet**.
- Where runs go no longer says the server's last resort twice when it is one of the targets.
- `AFS_MAX_RUNS` is the server's own worker's slots, and a change on the Settings page reaches them at once.
- The menu's **Server** item is now **Settings**: the overview of the parts with their own page comes first on it. The old `/admin/server` address opens it.
- After a repository lost commits, schedules, signed links and service accounts start no real run of the older state until somebody has read the notice. A new repository address that lacks commits of the project asks first; over the API it is refused with `commits_lost` unless `acceptLostCommits` is sent. A yes counts for the branches and commits the question named, sent back as the `accept` of each; a loss it did not name stays unread.
- Who may not change a flow launches the commit its operation is published at, from everywhere, and the Launch tab says which commit runs.
- Running a run again gives nobody more than they could launch now. People with only a form are held to the form as it is today, and a check does not become a real run at a commit you may not launch. The guide has a table of [who may run what again](docs/guide/runs.md).
- A run does not start while its operation, schedule or form keeps a value for an input the flow no longer has. One press removes or moves it, the Schedules tab says it before the next time, and the Upgrade report lists such values: look at it before you upgrade.
- A git token that names no server is tied to the first server a new project's address is checked at.
- An operation that has a limit with a file (`@hosts.txt`) from an earlier version says so on its page. Its launches and schedules do not start until the limit is changed.

### Fixed

- A real run limited to some devices no longer ends when all devices of a role step become unreachable: the devices of other branches go on to their next step, a rollback included.
- An inventory that `ansible.cfg` names on the line below the key, with a capital letter or under `[DEFAULT]` is found and kept when an inventory is saved, and an `ansible.cfg` with indented settings is left as it is. In the candidate before, such a save could send runs that name no inventory to other devices, or make Ansible ignore the file's settings.
- Links to operations and their runs that 1.3 wrote into NetBox's journal or a mail (`/actions/...`) open the page as it is named now.
- `install.sh` without `--engine` keeps the engine a Linux service was installed with. Before, an upgrade of a service installed with Docker could switch its user to the one for podman when podman was there too. The guide's backup and restore commands now work for both.
- The Upgrade report no longer lists callers of the `/api/v1` addresses that stay, such as a repository's push hook.
- An empty flow's **Start from**: who may change only that flow no longer sees the repository's other playbooks or the workspace's AWX. Importing a playbook needs `ro` on the workspace, reading AWX `rw`.
- **Run again** of a real run asks with the devices it would run on now and names those the run did not have ("Not in run #41: fw-03"). When they change before you answer, nothing starts and the page says so. Before, a group that had grown since took its new devices along unasked.
- **Run again** of a run whose hosts were chosen keeps to those hosts, also when the group they were chosen from has others now.
- A device scope is held while a run goes on, too: a step that would connect to a device outside the scope, or whose address, port or SSH options the run itself changed, fails before it connects. Before, an answer of some modules could send a run to a device outside the scope.
- A project's Git address, branch or credential changes only when a save, a push or a new branch on its way is through, and what the new address lacks is asked about then. Before, a save answered as done could be gone from the project.
- Undo of a flow's upgrade to the newer format brings the earlier format back. When somebody changed the flow since, it is refused with the reason; before, it said it was undone and nothing changed.
- **Rollback:** an "Undo" step runs with the Become setting and user of the step it reverses. It ran without them, so an undo that needs root failed. Check the Rollbacks you already have: their steps are not changed.
- The summary of an end, and the summary and message of an approval, keep an input you picked when only `afd_each` reads it (`has.os_version`). Problems now names what such a text reads that is not an input, with **Add as input**; the run left out a summary like that without a word.
- On the canvas: **Extract into Subflow** on steps with nothing wired after them lets the hosts leave by `ok_hosts`; a wire let go anywhere on a step connects to it; a box drawn with Shift around wired steps selects the steps; a value a `set_fact` step sets inside an earlier subflow is offered in the **@** list.
- **Binding › About** on the canvas: each parameter is a title line with its description as a paragraph below. In a narrow panel the descriptions were squeezed to about one word per line.
- Runs with a device scope that were refused although nothing had changed the address now run: a platform group that sets the HTTP API port or the WinRM transport, a device whose address is in its connection plugin's own variable, a port set in a handler or by a role taken in with `public: true`. A run that turns the container daemon or instance of a connection is refused.
- **Rollback** in the flow editor: an "Undo" step runs on the **Inventory target** of the step it reverses, not on the hosts that failed. Problems names such steps in the Rollbacks you already have.
- Undo passes over a format upgrade that cannot be taken back any more and takes back what you did before it.
- Run again names only the devices the run will touch when the targets have an exclusion or an intersection (`edge` with `!fw-01`).
- The flow editor offers the modules and roles of the image the flow's newest operation runs in; for a flow without an operation, of the workspace's only environment. Before, a new flow always got the server's default image, and with several operations any one of their environments could be read.
- The guide says how runs trust the SSH keys of network devices reached through `ansible-pylibssh`: from the execution environment image. The setting it named works only for hosts reached with `ssh`.
- A project with a repository address such as `git@host:/srv/git/flows.git` (a path from the host's root) can be given its SSH key on the pages.
- **Security, 1.3 is affected:** someone holding a leaked access token of an administrator could make an account with a password, or a new administrator, that stayed after the token was revoked. Look through the list of people for accounts nobody knows.
- **Security, 1.3 is affected:** whoever could add an SSH key credential (an administrator, or a token of one) could run commands on the server through its user name when a project used it for git. Look at the user names of such credentials.
- **Security, 1.3 is affected:** whoever could change a project's address (an administrator, or a token of one) could have its stored git token or password sent to a server of their own. It now goes only to the servers the credential names.
- **Security, 1.3 is affected:** when a project's git server redirected to another host, the project's token or password was sent there too. The project now says where the source redirects to, and nothing is read or pushed. Redirects on the same host still work. Renew the git tokens and passwords used on 1.3.
- **Security, 1.3 is affected:** the Ansible collection sent its access token to another host when the server's address redirects there. It stops and names the host. AWX's token stays with the address in its credential.
- **Security, 1.3 is affected:** values of environment credentials and secret providers could be read in what a step said on a device, on the run's page and in the files kept of a run. An input the flow marks as secret is now hidden whatever its name. Runs and backups made before keep them: renew these values.
- **Security, 1.3 is affected:** the names, logins and groups of a workspace's people could be read without signing in by someone who knew the workspace's key.
- **Security, 1.3 is affected:** someone signed in could learn that projects, runs and operations they may not see exist, and how large they are, but not what is in them.
- **Security, 1.3 is affected:** an agent's tool that says it only checks could be made to start a real run, within what its token may do.
- **Security, 1.3 is affected:** an archive made for it could stop the server when a project was started from it. An archive with a refused path, a link, too many or too large files, or damage is refused with the reason, and a zip that was cut off is refused as damaged.
- **Security, 1.3 is affected:** many wrong passwords sent at the same moment were all checked, past the limit of five for a login. The limit now counts those being checked too. Look at the refused sign-ins in the server's log, and give weak passwords a new one.
- **Security, 1.3 is affected:** a value or comment somebody typed could show as a link, or call a whole channel, in the approval messages a webhook posts to Slack, Mattermost or Rocket.Chat. The webhook's `text` now shows it as typed; the other fields are unchanged.
- The server's archive and certificate libraries are new versions without known vulnerabilities.
- Whoever stores or forgets a secret input of an operation, or removes its published form, no longer approves the runs of the schedules and signed links made before, as for its other settings.
- A run that was asked to stop is stopped when its worker is revoked before it began. It went back to the queue, and another worker could start it. The same holds for a scenario check whose worker stops answering.
- A worker that misses the answer with its new token and is out of contact for longer than 10 minutes is no longer locked out, and its runs go on. The token before works until 10 minutes after the new one is first used.
- `secrets rotate` could leave the stored secrets sealed with a key that was never shown, when an old certificate key could not be opened. 1.3 is affected: do not change the master key before you upgrade.
- Error texts of git, image pushes and connection tests no longer show single lines or other written forms of a credential. A secret in a URL is hidden in a run's output and records.
- Variables of a credential such as `DOCKER_HOST` or `HTTPS_PROXY` changed how the server itself reached its container engine. They now reach the run only.
- A device whose name has a blank runs as that device; a group with a part of that name no longer runs instead.
- A value that holds a secret never reaches a device as `********` after an approval: when a later step reads it, the run ends before anybody is asked, and names the step, the output and the secrets it was given.
- Versions such as 17.0 and long IDs reach devices exactly, over an approval, from the launch form and in **Run again**.
- An input given as an empty text or an empty list, or emptied on purpose, reaches the run empty; the inventory's value no longer takes its place. A number or yes/no field left empty runs with its start value or default, and the form says which.
- **Run again** at the same commit gives just the inputs the first run had, and offers the devices left behind by an end that stops the run.
- Schedules and published operations take a list of devices as JSON, as a launch does. A text of several lines keeps its indentation and last line end in published operations and signed links, and a copied launch link keeps emptied fields.
- An input that takes one device, or a number of them, is held to it when only the run can tell how many a group has: the run stops before its first step.
- A playbook that asks a question at its start (`vars_prompt`) is refused when nothing answers it, instead of running with the word None.
- A run whose inventory Ansible cannot read to its end does not start, and says which file and why. It ran on the hosts before the mistake and said it went well. The launch page and the API's check name the line, and the Inventory tab points out host ranges Ansible refuses, such as `sw[01-04]`.
- Devices written with a port or in quotes in an inventory (`sw-01:2222`, `"sw-01"`) are offered and run under the name Ansible gives them. An inventory with a host name YAML reads as a number (`10:`) is refused with its line and how to write it.
- Inventories with names written twice and comments in `ansible.cfg` are read as Ansible reads them.
- Changing or removing a variable on the Inventory tab changes the file its row names. A variables file that was too large to read is no longer replaced; the page says so.
- Removing a group names what leaves the inventory; a change that would take more is refused.
- Two people with the same settings open: the later save no longer puts back what the other one changed. It is refused, says what they changed and keeps what you typed. Two API changes to one operation or schedule at the same moment are both kept.
- Changing a published operation through the API without naming On/Off, the confirmation or the result back keeps them as they were.
- Going from one operation straight to another no longer launches the second with the first one's values, and opening another flow while editing one no longer shows the first flow's draft under the second one's title.
- With another branch or commit typed, the launch form names and counts the devices of that branch or commit, offers its hosts and start values, and says when the devices are not known.
- **Run for Real** on the canvas starts only on the hosts its question named.
- A launch whose answer was lost says that it is not known whether the run started. Pressed again, it finds that run and asks before it starts another. Adding a schedule, credential, person and the like, and saving files, say so too.
- An operation on a branch of its own no longer runs an old commit when the project's repository cannot be read; it is refused, as on the project's own branch.
- Step, Continue and Retry answer the pause you saw. If the run waits at another pause by then, nothing is sent and the page says where it waits.
- A double tap on **Approve…** or **Reject…** no longer decides: a question names the run and starts on **Keep waiting**. The page of a debug run that waits for an approval asks the approver.
- A host that failed a step reads as failed while the run still goes on, in the counts and in Problems too. When a step on the controller fails, the devices it failed for say why.
- The controller (`localhost`) is no longer counted or listed as a device, unless the inventory or launch names it. **Run again** of some devices also runs the steps on the controller.
- A run's reason says that devices could not be reached where it blamed the playbook or inventory, and a host that its role ended is listed under Problems with its step.
- A run that waited long is kept from its end, not deleted right after it. Run numbers are not used again after a clean-up.
- More than 500 waiting runs no longer keep other runs from starting.
- A git host that does not answer no longer delays the schedules of other projects.
- A schedule that skips missed times no longer starts late, and a run shows when it was really made. A schedule whose time has come can be paused, deleted or given another time until its run is made.
- A paused one-time schedule reads "paused" and can be resumed; a new time turns on one that is done. Changing a schedule keeps the inputs it gives empty; its row shows the values.
- A schedule stays on when the server itself cannot read the commit it should run. A schedule whose owner is gone says that it does not run, and an administrator can take it over.
- A message whose recipients are all gone, disabled or without an address goes to whose the run is, the flow's operators or the administrators, and says why. The delivery log shows it, also when nobody could be told, and shows every message when older ones are loaded. An operation that tells somebody who is gone can be changed again.
- An approval only administrators can decide is told to them. Messages about a check run say it was a check.
- The inbox left out the newest failed runs when there were more than 20. It lists the newest now, and says how many of what it does not list.
- Saving a draft keeps comments that were pushed meanwhile, and names any that found no place. It is refused, and the draft kept, when the merge with the branch would break the flow or a step would read a value that was renamed or taken away.
- Saving, undoing or bringing back a draft no longer loses a wire when someone else regrouped the steps, and no longer keeps "tested" on a step the other side changed. Edits of a draft are applied in the order they were made.
- **Run again** of a flow that runs a playbook runs on the devices its question and its plan name. When the flow or the inventory had changed, or the run was one of 1.3, the playbook could also change devices that were not picked. A chosen device that the flow would not run on now is refused by name.
- A run of a flow with a playbook that 1.3 had queued, or that waited for an approval, does not start its playbook after the upgrade, as 1.3 kept no list of its devices: it ends and says to run it again.
- A published operation's device scope also refuses an address built from what `getent`, `service_facts`, `package_facts` or `mount_facts` found on a device.
- A file save, a new branch or a push that waited while its project moved to an external repository goes to that repository. It was answered as done and then lost.
- Saving a role edited as a flow is refused when you and the branch each added the same setting, such as `when`, to one task. Both were written, and Ansible used only the last.
- When Git refuses a save, a draft's too, or a new branch, the page shows the host's own reason. A push that the source redirects, and a source that redirects to a sign-in page, are explained in plain words.
- When the database stops answering while a flow is saved or pushed, runs no longer stay on the version before. The save says that it is not finished, and the server brings the runs up to date by itself.
- A cancelled `git push` no longer locks its project for ten minutes.
- Git sources honour `NO_PROXY` and `HTTPS_PROXY`.
- Repositories that belong to another account are shown as an error that says what to do, not as an empty project.
- Opening or editing a flow with hundreds of steps no longer stops the server for many seconds, and pages with inventories of thousands of hosts open faster. With thousands of large runs on SQLite, the Runs list, the inbox and the metrics no longer stop the server for seconds.
- Opening a flow with git conflict markers says so, with the line.
- A PostgreSQL restart no longer ends the server, and runs that are going carry on. When the database's machine disappears, the server recovers by itself within about a minute and schedules go on. The log names PostgreSQL when it does not answer at the start.
- A short database outage around an approval no longer ends the run, and a run whose first part changed devices never says that nothing ran.
- A run whose record could not be written (a full disk) says so, lists its devices as unknown and warns before **Run again**.
- A second server on the same PostgreSQL database with a data folder of its own takes no runs, refuses saves and pushes, and says so. It takes over when the first has been silent for two minutes.
- A jump of the server's clock no longer loses healthy runs or keeps dead ones, and a skipped schedule says why it was missed. Runs queued while the clock was ahead no longer wait behind all later ones.
- A server that meets an unexpected error writes it to its log and stops in order.
- Decrypted keys of runs cut off by a crash are removed at the next start.
- The image a run still needs is not removed, and its environment cannot be deleted until the run has ended. The part after an approval goes on when the registry is away and the same image is still on the machine. A run whose environment image is gone says to build the environment again.
- Environments install collections from the collection server that is set, not from public Galaxy. A long wrong Python package line in an environment no longer stops the server for minutes.
- A backup made while people saved could lack a project's newest commit, and the restored project could not be opened. Backup and restore now name such a project.
- Backups of large databases are much faster, and a backup or restore needs much less memory. A backup beside runs no longer fails with a missing file, and what a killed backup left is removed by the next one.
- Linux service: the command line reads the settings file as the service does. A password with `&` or `$` in it could make `backup` save an empty database.
- After the server's machine died, PostgreSQL held its connections for up to two hours and a restore was refused.
- An OpenTelemetry collector that answers with an error (an expired token, a wrong path) no longer loses audit entries: they wait. Only an entry it refuses while it takes others is dropped, and the audit log says so.
- One syslog receiver that stopped reading held up every event stream, without a notification. A receiver's IPv6 address may be typed in brackets.
- Event streaming: **Change** on a second destination while the first was open could save the first one's settings into the second.
- An audit export over 50,000 entries says of how many it is a part. Searching runs and the audit log finds names with capital letters such as Ø on SQLite.
- Deleting a workspace that still has credentials names them instead of failing.
- AWX import: a schedule keeps its limit and variables, or the import names what is left out.
- A password typed on one person's page, and the access switches and add forms of one workspace, no longer stay on the page of the next. An access switch just saved no longer shows off again after you visit another tab.
- Opening another directory, provider, schedule or credential, or leaving a published form, an approval's comment or **Give** access, asks before it drops what you typed. A failed refresh no longer empties a page and what you typed in it.
- When the server or its database does not answer, workspace and project pages say so instead of "Not found".
- `Ctrl+S` saves the changes on the Files page. Zip files made by Windows PowerShell 5.1 are accepted.
- **Update to latest** says which fields the form loses when the flow renamed or removed an input. An operation just published is shown as published when you stay on the page, and its Settings show a field that is not on the form any more.
- Inputs that a role or template may read are not called unread. Reports with long device names fit the page and print in light colours. The Debug Console keeps its lines for the whole run.
- Collection: texts with a line end or blanks around no longer report a change each time, null means "not given", and a wrong `ca_path` is named.
- **No log** and **Ignore errors** on a step that includes a task file reach the tasks of the file. The output of those tasks was printed in the run. Generate such flows again.
- An included task file runs with the `become` of its play or block when an import or a paste keeps it as one step. It ran without it, and nothing said so. Import or paste such tasks again.
- Pasting Ansible tasks names passwords copied as plain text, refuses text that starts inside a task, and no longer asks to look at paths already written from the repository root.
- While editing a flow whose last wire was deleted, pasting several steps or adding a failure pattern that brings several wires works. It was refused with "overlapping edits".
- A backup restored into a server that was still running had its waiting runs started at once, a second time. `restore` now refuses while a server runs on the data folder or uses the PostgreSQL database, and changes nothing.
- While the database is away or the disk is full, pages and the API say so (`503`) instead of "The server could not do this". A page opened meanwhile comes back by itself.
- The readiness check no longer leaves a file in the data folder when the disk is full.
- A device stopped while a step ran on it reads "stopped in" that step, not "stopped before" it, on its line and in the run's header.
- A device or the controller reached by a second name, or moved with `add_host`, no longer reads **effect verified** after a later change to it. A device whose name cannot be looked up reads unknown when another device is changed after its check; giving it an address avoids that.
- A rollback that went well no longer reads "recovery failed" when its devices leave the subflow as failed.
- A flow with a module step that can never run, such as `include_role`, is refused with the reason. A mistyped built-in module and a step tagged `never` are named.
- An imported task file whose include is tagged `never` no longer runs.
- Run output and the debugger also hide SNMP communities and passwords inside URLs.
- A password written in a repository's inventory with the `!unsafe` tag no longer appears in the server's own log.
- A password with `{{` in it was read as a template.
- A broken line in an INI inventory could show a password.
- The base64 form of a run's secrets is hidden in its output and on its page.
- A run that ends while the database is away or its disk is full keeps its real result, and no run ends before it started when a worker's clock is behind.
- A device that failed before contact was lost reads failed at its step, and lost runs count it.
- A schedule goes on at the right time after the server's clock was ahead.
- A webhook or mail server that hangs no longer holds up everyone's notifications.
- Git sources: the reason is shown instead of git's advice, and `git@host:/path` keeps its path from the root.
- An empty environment variable no longer hides a saved setting, and settings that need each other apply at one start.
- Health checks and pages answer signed-in browsers while the database is away.
- A backup can be restored into a server that has only started once, and a full disk gives a clear message.
- Files a killed server had unpacked to read a commit are removed at the next start.
- Runs with more than 500 devices: the Failed filter and the result groups show their devices.
- The debugger named the person who launched a run as the one who paused it, and sometimes a login instead of a name.
- The launch page no longer says "Reading the inventory" forever to people who may not read it, or when the read fails.
- Runs, Audit log and History in the menu show the whole list again after a filter.
- The keyboard focus stays near the button you pressed after saving start values, opening the publish form or reading older entries.
- Long paths in a failure's reason no longer widen the page on a phone, and the browser tab names the run in the Report view.
- Live output no longer breaks non-English letters and colours. Green output is easier to read in the light theme, and the chosen tab can be told with Windows contrast themes.
- Running an operation again asks whether it is a check or a real run.
- After a reload with full browser storage, the Files page says that unsaved changes are an older copy.
- A page left open while the server was updated asks to be reloaded.
- Looking at a variable without choosing a host says to name one.
- Before a check run, the server also looks at the action plugins and collections in your repository. What sits behind a link out of the repository is reported as not known.
- An inventory value that is text, such as 0600, stays text when you type another value over it.
- **Effect verified** needs a check that looked at the device itself, after any change of its own. A look at the controller, a ping or a plain wait no longer counts, and a change made through the device's address or its second name does. A report written on the controller, or a copy to a backup server, leaves the device verified. After a step ran over its timeout the effect stays **unknown**. After a rollback, a ping is still enough for **recovery verified**.
- A step setting nothing reads is reported. An Ansible keyword in the wrong place, such as `delegate_to` under `settings`, is an error that says where it belongs, and the flow does not launch until it is moved: the step ran on the devices instead of the controller. A name nobody knows is a warning.
- Text typed at launch, or saved with an operation or a schedule, reaches the steps as text: `{{ }}` in it is not filled in. A default written in the flow still is.
- A script step with outputs or a timeout ends on the device when it times out, also in the middle of a change.
- Undo and redo give a flow back as it was written.
- Making an operation from a script: options with a yes and a no form keep both.
- Text you are still typing on the canvas is sent before a save, a check, Stop editing or Discard. If it cannot go into the draft, the draft is not saved and the page names the field. Leaving the page asks first.
- A new theme or a push to the branch no longer drops what you are typing on the canvas.
- Run again sent several times at once starts one run; the others say which run already goes.
- An approval cannot be decided after its time ran out, and a run whose approval was decided just before a server crash no longer waits for ever: it goes on within 15 minutes of the decision, and later it ends as failed and says why.
- A run lost when the server stopped lists its devices with the step each was in, and can be run again on them, also when it stopped in the run's first seconds, from the page, the API and the MCP tools.
- A device that a playbook step changed reads "change reported"; a script step no longer reads "no change reported".
- A signed link starts a real run as the guide shows.
- Live pages stop within about a second when access is taken away, a token is revoked or expires, an account is disabled or someone signs out.
- A check run of a playbook with only commands, shells or scripts no longer fails: its devices read "not checked".
- A run on a worker no longer hangs or starts without control when the answer to its start is lost.
- Large reports of a worker pass a proxy that takes only small requests.
- A full disk on a worker no longer stops the worker or loses what its runs say while it goes on.
- Two workers with the same name on one machine no longer remove each other's run containers.
- A revoked worker, or an old token in a script, hook or signed link, no longer locks out others behind the same address.
- A run lost with its worker no longer says "nothing changed" or "finished" of a device when that is not known, for example right after an approval. Devices nobody had heard of yet, such as those of later batches, read as not known instead of "not reached". **Not finished** takes every device that had not reached an end of the flow.
- A run that ends before every batch of a rolling subflow started names the devices of the later batches as **not reached**, and **Run again** offers them.
- A killed run no longer gives an earlier failure, which the flow had handled, as its reason.
- A server restored from a backup no longer stops the runs of the original on the same Docker or podman.
- Two servers or two workers started on one data folder no longer remove each other's runs: the second waits and says so.
- An approval whose group has no members says that an administrator decides it.
- `restore --force` with another server's master key is refused before anything is replaced.
- An upgrade of a SQLite database that is interrupted can simply be started again.
- A schedule due while the server stops is started after the restart, or recorded as missed.
- A full data disk no longer stops the server: runs going go on, and new ones say that nothing ran.
- The server notices when its container engine goes away or comes back; runs and environment builds wait for it.
- A server on a machine with no file watches left starts, and still picks up a new certificate, also after the `tls` folder was replaced.
- A start that fails no longer uses up waiting runs or schedules.
- After a restore that was cut off, the server says so instead of starting empty.
- The guide says that a rollback to an older version runs waiting work a second time, and how to prevent it.
- A sign-in through an identity provider ends only in the browser that began it.
- A directory that does not answer is said as such, not as a wrong password, and locks nobody out.
- A host is no longer offered the key or password of an outer group or of the operation when it has its own credential.
- A user name written in the inventory wins over the named credential's; credentials can be named on a range of hosts; the launch form and the run name the credential that is really used.
- Credentials named on hosts of an inventory with more than 2000 hosts are used.
- A failed read of a dynamic inventory says why it failed.
- A run that waits long for its approval keeps the inventory it was launched with.
- A push that arrives while the server looks at the source is no longer missed.
- Files: a Save is no longer refused because of your own earlier save, and text typed while saving is kept.
- Files: text typed and undone no longer counts as a change.
- Inventory: a change made while a save is under way is kept.
- The draft of a flow that was deleted or renamed can be opened and saved; Save says it puts the file back.
- Many open tabs no longer block Approve, Stop or loading pages. With four or more live pages open, tabs in the background are updated about every half minute, and at once when shown.
- A run's output is no longer shown twice after a dropped connection.
- A run opened while it writes shows the end of its output, not the top, also after changing between **Report** and **Diagram**.
- F10 or F8 pressed just as a paused run goes on does what the bar says at that moment.
- Live pages reconnect by themselves after a server restart behind a proxy.
- A live page stops and says why, with Reload, when your access was taken away or you are signed out; it no longer looks as if it were still followed.
- A draft begun before 2.0.0 no longer saves misread values such as `mode: 600` for `mode: 0600`: values nobody changed go back to what the file says, and Save lists those to look at.
- A device reads **effect verified** only when a check ran on it and passed after its last change, and **recovery verified** only when a check of the recovery passed after its last rollback. A change made after that leaves the effect **unknown**. A check that was skipped, ignored its failure or ran for another device no longer counts, and more devices read **effect unknown** than before.
- An **all** join lets a device through when the branches it took have arrived; before, two wires that exclude each other stopped every device there. Generate such flows again.
- Values such as `yes`, `off` and `0600` in flows, playbooks and inventories are read as Ansible reads them. Generate flows with such unquoted values again.
- Before a check run, **What will happen**, an operation's form, the API and the MCP tools name the steps whose role, playbook or included file changes devices even in a check. A step whose files are not in the repository or cannot be read is named as not known.
- A server that starts while Docker or Podman is away takes runs once it is back, without another restart. The queue says that it waits for it.
- Runs no longer fail with "the playbook could not be found" when Docker or Podman stopped answering as the server or a worker started.
- A run whose container never started because Docker or Podman was away says that nothing ran.
- A run lost with the server lists its devices as far as they got, and can be run again for them.
- A start value nobody edited runs as it is written: a list of maps, an item with a comma, `null` or `1.5` no longer reaches the run as another value.
- A run whose Ansible was killed, or that was stopped inside a step, says its devices stopped there with an unknown effect. It no longer says they went well or were not changed.
- When the connection to Docker or Podman breaks, a run goes on with its container and takes its real result. It is no longer marked failed while Ansible still changes devices. While the engine does not answer, the run says so and is held.
- After a restart, the server and workers take no run until the containers left from before are gone.
- `localhost`, which the server adds to the limit of a flow with approvals, no longer lets in a device of that name: such a run is not started and says why.
- A launch sent again with the same Idempotency-Key never starts a second run, also when the server died in between.
- Saving an inventory's YAML gives every hidden password back to its own host or group, also after hosts were moved or removed; where that is not certain the save is refused and says which value.
- Two people saving the same inventory at the same moment no longer lose one of the changes.
- Inventory pages, previews and the MCP tool hide secrets in one-line maps, lists, anchors, comments and under all of Ansible's password names, such as `ansible_ssh_pass`.
- Hosts and variables of a dynamic inventory reach a run exactly as the source gave them; text typed in NetBox is never evaluated as a template.
- After a change of a dynamic inventory's configuration, launches wait for hosts read with it instead of using the old ones.
- A run that waited through an upgrade with hosts an older version had read says why it stops and what to do. Before you upgrade, let runs on a dynamic inventory that are queued or wait for an approval finish, or cancel them.
- When a dynamic inventory cannot be read again before a launch, the advice given is one that works.
- Passwords in `curl -u`, `Authorization` headers, comments in plain words and pairs of a name and a value are hidden in inventories.
- An operation's device scope now holds for every step: steps with a target of their own, subflows, delegated tasks and tasks that set `ansible_host` (in a step, a role and its variable files, a wrapped playbook) count with the devices picked. A step whose devices cannot be known before the run is refused with the reason.
- What would run, the real-run question and the operation's page name the devices steps reach besides the ones picked.
- An operation's page starts only what it shows. When the mode, commit, inventory or form changed since it was opened, nothing runs: the page says what changed and asks again. Pages opened before the upgrade ask to be reloaded before a real run.
- The launch page and Run on the canvas start only the plan that was on the screen. When it changed, nothing runs and the page shows the difference.
- Files: uploads and text too large for the browser's storage are no longer dropped; the page says a reload would lose them.
- Files: picking a branch shows that branch's files, and changes not saved stay on the branch they were made on.
- Files: when two tabs type into one file, the tab that did not save keeps its text and warning until you choose.
- Files: an edit keeps the file's line ends and byte order mark; a file that is not UTF-8 text opens read-only and says why.
- Inventory: picking another inventory shows it; a file that is not UTF-8 text is no longer changed.
- Flows and roles: a file that is not UTF-8 text is refused by name where editing, copying, importing or saving to the library would have lost characters in it.
- A server restored from a backup does not start the backup's unfinished runs or overdue schedules by itself. Those runs are shown as lost, overdue one-time schedules are turned off, and recurring ones go on from their next time.
- A person the LDAP person filter no longer matches loses access at the next sync, with their sessions and API tokens.
- A project's status line and Files page say when runs are refused because of submodules or Git LFS files.
- With the same file open in two browser tabs, a **Save** in one tab could commit the text typed in the other, while the tab showed its own text: that text was lost without a word. Each tab now says when another tab changed the file too, and **Save** waits until you choose which text to keep. A file a tab has not typed into shows the other tab's text at once.
- Real runs made before this version that ended before their hosts reached an approval still listed those hosts as gone well, in the pages, both API versions and the CSV, so **Run again** did not offer them. They now read stopped at the approval, as newer runs do.
- On a run's page, **Show in the output** from **Problems** kept the output on another host picked there, so the error it opened at was hidden; it now shows all hosts again. A link to a run's output (`#output`) opened the top of the page once the run had loaded; it now stays at the output while the page loads, and opens the panel on the Terminal also for a failed run.
- A host that went through a second rollback after its recovery was checked read "recovery verified", though nothing checked it after that rollback. Now only a check after the last rollback that ran for the host verifies its recovery; without one it reads "recovery not verified".
- A failed host's reason read differently in the CSV export, the host card and **Problems**. They now say the same line, and **Problems** opens the output at that host's error.
- A script step in the web designer could not read its script, so it offered none of the script's fields. It now reads the script at the commit the draft started from.
- Two browser tabs on a project's **Files** of the same branch wrote over each other's unsaved changes, and a **Save** in one cleared the other's. Tabs now show each other's changes, and a save leaves the ones it did not commit.
- The plan a launch is checked against did not say which workers its runs go to, so a change to the operation's worker targets between the check and the launch went unnoticed. The plan now names them, and such a launch is refused with the plan as it is now.
- A published operation said "Nobody but editors can run this yet" while operators of its flow or workspace ran it. It now says how many may run it through their role, apart from those given it.
- A published form with a device scope offered devices outside it, which every way of starting the run then refused. Its runners are now offered only the devices and groups inside the scope.
- An approval that was waiting when the server was upgraded read "Evidence not recorded" once decided, losing the facts the decider reviewed. It now keeps them, with their version and the check they compare with.
- Pages asked for the server's details at an address that does not exist: the guide's links to files of the repository went to the newest sources, not this version's, and summaries were shown as safe even with `AFS_SUMMARY_HTML=trusted`. `GET /api/meta` now also says `summaryHtml`.
- The collection's `approval` module could not decide an approval that was waiting when the server was upgraded to 2.0. It now takes `evidence_version`, and says which version to review when it is missing.
- **Download** of a repository file whose name has letters outside English ("план.md") failed with an error; it now downloads under its own name.
- A real run of a flow with approvals, run again for some of its hosts or limited in the form, never asked for the approval: it failed before the approval and its hosts read as gone well. It now reaches the approval. A run that ends before its hosts reach an approval says they stopped at it.
- A check operation no longer promises that it changes nothing: the operations list reads **Check · shows what would change**, and a check that went well says that steps set to run even in a check (`check_mode: false`) ran for real.
- A device's line in a run's results reads **change reported** or **no change reported**, what the flow's steps told Ansible, in place of "changed" or "not changed". It is no longer read as a checked effect on the device, nor set against Ansible's PLAY RECAP counters, which also count the flow's own tasks between steps.

- With PostgreSQL and more than one server, events waiting to be streamed to Syslog or OpenTelemetry are shared between the servers as they should be. Two servers taking events at the same moment could both reach for the same ones, and one of them then sent nothing that round, though more were waiting. No event was sent twice or lost.
- A run limited to some hosts counts each of its devices once, alike in its Devices list, its Report and its CSV. A run of more than 20 hosts left out the ones it never reached, and `localhost`, kept in the limit for a playbook's plays on the controller, was counted as a device. Running such a run again on some of its devices keeps those controller plays running.
- An approval keeps the earlier check it was decided on. The comparison is kept when the run reaches the approval, and a decided approval still shows it on the run's page; it was lost once the approval was decided, and could change while the approval waited. Approvals decided before this say the evidence was not recorded. One that was already waiting when the server was upgraded shows the facts as they are now, and is decided only on the facts the card showed: when they changed, the decision is refused and the card shows them again.
- An approval's comparison with the earlier check compares every host that was picked. It compared the shortened list it shows, so two runs that differed only in a host past the sixth read the same. It now also compares the workspace inventory and its version, and hosts typed at launch. The line that was called Selection is now called Limit filter.
- The launch form of an operation that uses a workspace inventory offers and checks the hosts of that inventory. It offered the hosts of the repository's inventory file, and a host from there could pass the check. A host outside the inventory or the form's group is now refused before anything runs, also when the launch reads a dynamic inventory again first.
- A **Run once** step that fails sends every host of the batch to its fail port; only the first host went there and the others went on.
- When you edit a flow in the browser, a step's menu no longer offers **Open in Text Editor**, **Peek Code**, **Paste Here** or the partial runs, which did nothing there.
- In a debug run, **Variables** and **Watch** open the items of a list: they answered "no such variable" for every list item.
- **Environments**: **Environment settings** sits beside **Add environment** at the right of the heading, not in the middle of the row.
- The launch dialog's inventory groups wrap onto more lines instead of running off to the right.
- On a flow's page that only shows the flow, **Expand into Subflow** says to edit the flow instead of doing nothing.
- On a flow's page, **Edit** leaves the keyboard's focus on the canvas, **Stop editing** and **Save** on **Edit**, and **Discard** on **Bring back**, not at the top of the page.
- Editing a flow in the pages no longer offers **Generate Code**, which did nothing there; Code mode no longer suggests Re-sync to compile.
- The Debug Console and Watch take braces inside a quoted string (`"a}}b"`), and a quote or bracket left open is said so, not as a `{% %}` statement.
- On an ended debug run someone else launched, Run and Debug says that only they and administrators see what its pauses showed, instead of an empty column.
- A step's run line on a run's canvas now wraps at every width, instead of being cut.
- The **Save** dialog names each person's change in fewer words when they do not all fit, instead of "and 1 more"; a **Disconnect** names the port it leaves without a wire and says when a failure port is left open.
- On a phone, a debug run's status line ends at the window's bottom when the page is scrolled to its end.
- On a phone, the canvas's **Scenarios** chip is no longer cut short during a debug run.
- The hosts of a stopped or lost run say where each stopped as the run's header does ("stopped before Hold the host", "stopped after" a failure pause), not "stopped at".
- Forms (inventory changes, Add workspace and others) give the focus back to the button that opened them when they close, also when that button was drawn again; **Rename or move** on the Files page closes on Escape.
- Deleting a file leaves the focus on **Keep it**, and taking a change back moves the focus to the file's buttons, not the page's body.
- Deleting a branch or making it the project's branch says what happened in a line that takes the focus.
- **Add workspace** says a key that is not allowed, or that is taken, while it is typed.
- The AWX import moves the focus to the step reached after **Next** and **Back**.
- A refused launch leaves the focus on **Launch**; **Run scenarios** moves it to what the check said; a flow with no scenarios says to add some, not to run them.
- **Change and run** puts the focus on the launch page's title once it is drawn, not on the page's body.
- A queued run's page reads why it waits again every 15 seconds while it is open.
- **Runs › Queue** has no Stop column for who may stop none of the runs.
- A setting of ticks (the last resort condition) with none ticked says to tick at least one and is not saved, instead of saving the default.
- The notifications log says, for an empty list, what the chosen status means.
- The audit log's details wrap instead of being cut on screens narrower than 1280 px.
- A step-by-step or debug run paused on a worker that restarted is stopped at once and says the worker restarted, instead of waiting out of contact until it was lost.
- A run stopped by its step timeout while its worker was out of contact says so, with the worker's name.
- A worker started from the server's image could not run flows in an execution environment that runs as its own user: Ansible was refused the run's files.
- A worker that could not reach the server stopped once its last running job ended, and the reports it held were sent only if it was started again. It now waits for the server and sends them when it reaches it.
- Scenario checks failed with "the playbook could not be found" when the server or the worker runs in a container.
- A worker restarted for the first time now removes the run containers it left, and starting a new worker on the same engine no longer removes the run containers of another new worker.
- After Discard on an inventory's change bar, the keyboard focus could fall to the page instead of the tree.
- A project whose repository holds a flow file with no flow in it could not list its flows; the file is now listed with its problem.
- Opening the Settings page or saving it without being an administrator could answer with a server error instead of a plain refusal.
- **Reset** on a setting (or `null` in the API) left it marked as set on the page with an empty value; it is back to its default, and the audit log says so. Removing the metrics token works again.
- Turning the built-in worker off while the last resort is the built-in worker, or naming it as the last resort while it is off, is refused at the row.
- Refused worker actions and refused settings changes were recorded in the audit log against an unnamed project; they name the worker or the settings.
- The command that starts a new worker uses the server's public address, not the address the administrator's browser used.
- A scenario check no longer takes a run number: a project's first run is #1, a check is not shown as a flow's last run, and a worker's recent jobs mark checks as scenario checks.
- A run lost with its worker no longer reads as gone well, nor a host stopped part-way through a step as unchanged or finished: those hosts read stopped at the step they were in, also after a late report, and Run again on another worker offers them as not finished.
- A scenario verdict is reused only from a commit in the checked commit's own history, and not when the scenarios changed in between.
- A flow's scenario checks run in the image its newest operation runs in; for a flow without an operation, in the workspace's only environment.
- A registry credential's Used by names the environments that push with it.
- A registry with a port outside 1 to 65535 is refused when an environment is saved.
- Server backups and restores have words in the audit log.
- Where a launch would go says when the launch would be refused, and a queued run says that it waits and why.
- A flow without scenarios now says how to add them (to who may edit it) instead of listing its commits as "not checked" with **Run scenarios**; its line under the title reads **Scenarios** `none yet`.
- After saving a flow, the line under its title kept saying "Scenarios not checked" while the Scenarios panel and the canvas gave the new commit's verdict: all three now say the same.
- The flow's Scenarios panel squeezed each scenario to a letter a line beside the menu at 1024 to 1180 px wide, and on a phone it was a box of its own that cut the scenarios off.
- After **Run scenarios**, a page that kept redrawing could go on saying "being checked" long after the check had ended.
- **Run scenarios** on a commit already checked ended with no word and the focus on the page; it now says the verdict holds, keeps the focus, and never calls a commit "the same as" itself.
- Editing a flow, the canvas offered **Add Scenarios** for a flow that has scenarios, then refused it; it now shows them read only, each host's end simulated on the draft.
- The canvas's **Verify in Ansible** and **Verify All in Ansible** are no longer offered to who may not check the scenarios.
- A step bound to a script or file that is not in the repository is now warned about while editing in the pages, as in VS Code.
- The Save dialog of a draft called one wire sent elsewhere "changed 2 wires", and promised to say who changed it when nobody else had.
- The launch form's scenarios line kept saying "being checked in Ansible now" after the check ended, and its **Run scenarios** left the focus on the page.
- **Make a flow and check it** was missing for a playbook just saved on the Files tab until the page was reloaded.
- A host added into a folded group on the Inventory tab was not shown in the tree: its groups now unfold.
- The AWX import's preview said one missing playbook's sentence once per step; it now says it once, naming the steps, with the template's own notes first. An empty branch name is said under the field.
- The **New branch** form says a bad or taken name while it is typed.
- A screen reader read the dot before a fact of a status line as part of it ("· Scenarios").
- A worker's recent jobs showed a scenario check with a negative number and a link to no run; it now reads as a scenario check of its flow. The command shown when a worker is registered names the server's public address for the collection too.
- The worker offline notification kind is said in words.
- A queued run's page and the debugger's status line say how long the run has waited and why, and the launch form says when no target could take the launch, which is then refused.
- A real launch that its scenarios block is refused in the form, at the scenarios line, before the launch is asked for.
- The launch form shows the server's refusal words with their names marked as code, and a sentence that starts with a worker's or tag's name keeps it as written.
- On **Runs › Queue**, **Stop** keeps the keyboard focus on the list; in **Where runs go**, adding or removing a target keeps the focus on the targets.
- Registering or editing a worker with **Only these** workspaces and none ticked is refused at the field.
- The Settings page names the setting on each **Undo**, **Reset**, **Discard** and **Replace** button, shows the default of a setting the environment does not give, keeps the focus on the row after Undo, Reset or Discard, and marks the row a link opened. On a phone the bar with **Save** stays in view.
- The Inbox's **Step** and **Continue** say they are working and cannot be pressed twice; the Today links open the runs of that day in that workspace, and **Runs** says the runs are made since then.
- The Inbox's runner count sums the slots of the workers online.
- A workspace's Access tab says whether a switch was saved, marks administrators (who need no grant) apart, and puts the focus on **Cancel** of a question that removes something.
- The People page names its Add forms and keeps the focus on the note after adding.
- The menu's search finds **Runs › Queue**, **Workers** and **Secret providers**, and finds the access pages by "access".
- Changing a password with two new passwords that differ is said at the second one, which gets the focus.
- **New self-signed** on the Certificate page names the workers that may have pinned the current certificate and would need its new fingerprint, online and away apart.
- The Certificate page shows IPv6 names short.
- An environment's registry is lower-cased as it is typed.
- The debugger's Watch: its compare table has headers for screen readers, and its "left out" note clears when another host or pause is shown. A pause point turned off keeps its place in the list.
- The Help pages list Scenario tests and Workers.
- A late report of a lost run that its flow stopped short no longer counts the hosts the flow stopped as finished: they are said as not finished, at the step they did not run, on the server and on the run page.
- A queued run's status line says why it waits and for how long, check runs too, also after the run's page is updated live.
- Someone who may only read an operation sees its real last resort, also when the last resort is one of its targets.
- A refused **Where runs go** names the target ("The main target: a worker is needed."), and the configuration form's "Not saved" line names the field; after **Save** the focus stays on **Save**.
- Refusals in forms and schedules show worker and tag names as code and end with a full stop.
- **Runs › Queue** marks debug and step-by-step runs; the run lists separate their badges.
- The Runs filter "Every day" is now "Any date".
- The Settings page goes to the setting a link names also when only the part after `#` changes.
- The audit log no longer shows "[object Object]" for an approval, and its long values wrap on narrower screens.
- The Inbox keeps the focus in the list when a paused run leaves it after **Continue**.
- The Access tab's **Give** form and a token's **Cancel** close on Escape and return the focus to the button that opened them; the profile keeps the focus on **Save**.
- **Import from AWX** has **Select all shown** on a phone.
- The flow list's error and warning badges open the flow and say what they count.
- **New flow**, **Rename or move**, **New file** and **Add project** say a name or path they would refuse while it is typed.
- The Overview's **Last run** link no longer underlines the space before the time.
- The Inventory tab warns before **Save** that a value whose name looks like a secret is written into the inventory as plain text, with how to vault it, and no longer reads as if such a value stays on the page after **Save**.
- A paused debug run's page on a phone keeps its status line, with the pause reason, whole at the bottom of the window, and the Debug side bar scrolls with the page instead of in a box of its own.
- While a flow's scenarios are being checked, the canvas's **Scenarios** chip no longer says a verdict the page does not: it counts the scenarios until the check ends.
- Code mode's **Re-sync from Git** on a flow's page says that it runs in VS Code, instead of doing nothing.
- After **Bring back** the focus goes to the flow's canvas, and after closing the Scenarios panel to the **Scenarios** button.
- **Show on the canvas** in the Scenarios panel brings the canvas into sight on a phone.
- The **Save** dialog's suggested message names every change of the draft, a rewire or a move as well as a rename.
- The debugger's Hosts list keeps each host's note in one column, so rows wrap alike.
- A step's run line on the canvas ("ran 1 s, waited 2 min") wraps instead of being cut.
- The Debug Console says when it left out braces typed on one side only, as Watch does.
- Runs of a published operation can be run again, all or only failed hosts, by who may run it. Moving a flow or an inventory leaves published forms and links working.
- A schedule, a published form and an operation's switches can always be turned off, also when the flow is broken, gone or has lost an input.
- A schedule that starts just as the database goes away is no longer recorded as failed: it runs once the database is back, or is recorded as missed if it is set to skip missed times.
- A schedule can be made or turned on as soon as the project's source answers again. A daily schedule made while the server's clock was ahead no longer skips a day once the clock is right.
- A push that was stopped, or a save that took too long, is no longer passed on to the project's repository minutes later.
- Checking a launch in a repository with a variables file per device takes about a second instead of many. With many projects, sources are looked at as often as set, and sources that do not answer no longer slow down the others.
- A launch cut off by a restart of the server or its database can be pressed again at once. A launch that started is no longer answered with an error of the database.
- A launch whose answer was lost is sent again only while you stay on its page. Leaving or signing out asks first and says where to look.
- A page still open for one person does nothing once somebody else has signed in in the same browser, and says so.
- The flow's page draws a run only on the steps that run had, and names the run's branch and commit.
- A refused launch reads its form again: it says when the project moved, and which inputs left the flow. **Run scenarios** checks the newest commit.
- When an operation's start values fit only its published commit or only the newest one, the Launch tab and Settings say so and offer **Update to latest**.
- Checking or saving an inventory's text names every value it changes, and first what it undoes of somebody else's change. Moving an inventory group is refused when it would change a host's address or put the group inside itself.
- Saving something that is stored already is answered as saved, not as changed by somebody else. A switch whose answer was lost is read again instead of being set back.
- **Stop** says whether it reached the server. An approval comment that was not sent is kept to copy, and a mistyped branch no longer hides the launch form.
- A limit that leaves devices out (`!sw-edge-02`) works on a flow with an approval. One that cannot work there (`&`) is refused before the first step, with the reason.
- **Run again** of a run that was started without a value for an input no longer sends that input empty.
- A flow template, a note or another file beside the inventory no longer stops a run as an inventory that cannot be read.
- A start that is refused (another or no master key, a port in use, a certificate or a data folder that cannot be used) no longer upgrades the database first: the previous version still starts on it. A server started on a database of a newer version says so, and what to do.
- Servers started at the same moment on one PostgreSQL database upgrade it one after the other; before, one of them could end with an error.
- An access token can no longer enable an administrator who was disabled.
- A key rotation cut off at its last step no longer makes the server write a new master key: it names the file to put in place.
- A full disk is said in plain words when saving and pushing, and projects can still be cloned.
- AWX import: a schedule that is a check, runs only some tags or uses another inventory is no longer treated as an ordinary one; what is left out is named. A job gets the limit, tags, job type and variables of its node or workflow only when its template asks for them at launch.
- The flow page warns about a step's file outside the repository.
- Approval mails name the operation, and a message no longer names the same person twice. A run that could not be started says why.
- VS Code connects with a token made for one workspace: it was refused before the project could be picked. The list of workspaces now gives such a token its own workspace only, instead of an error.
- The Debug Console, Watch, pause conditions and log messages no longer read the environment or the files of the machine that runs Ansible: a filter such as `expandvars` could show a credential of the run. They say why they refuse it; the run itself uses these filters as before.
- Saving a flow's draft keeps the changes of both sides when only one of them has the flow in the newer format. Before, every other change of the side not picked was lost.

## 1.3.1 — Focus after Stop on a flow's page, unreachable hosts in stopped debug runs, pause points by step key

Carries Ansible Flow Designer 1.3.1.

### Fixed

- On a flow's page, a **Stop** that ends a debug run at once no longer drops the keyboard's focus to the top of the page: it goes to the status line that says how the run ended, as on a run's page.
- A host that could not be reached at a step now reads "unreachable" when a debug run is stopped at that step's failure pause (in the host lines, the run's outcome line and the status line), not "stopped": stopping the run does not change how the host ended.
- Starting a debug run on a flow's page right after another one no longer makes a failing request for a flow with no project.
- Pause points given to the API by a step's key (such as `facts`) now pause at that step when only one step of the flow has that key; a pause point that names no step of the flow is refused with its name, instead of being kept where a run never pauses. This holds for kept pause points, a launch, new points for a run going and Run again; step ids keep working.

## 1.3.0 — An Inventory tab, import from AWX, a line per host, and the first check run in one press

Carries Ansible Flow Designer 1.3.0.

### Added

- A project's **Inventory** tab, beside Files: the inventory its runs use (what `ansible.cfg` names, or another file chosen) as a tree of groups and hosts, a search, and each host's or group's variables with the file and line each is written in. People with rw on the workspace add, move, rename and remove hosts and groups and set or remove variables; the changes pile up as a change set with **Review** (each file's lines, as they will be written) and **Save…**, one commit by you that keeps the files' comments and layout. Hosts of a range and of a dynamic source, vaulted files and anchors are read-only and say why. Vaulted values and values whose name looks like a secret never reach the page: they can be replaced (typed twice) or removed, never read. A project with no inventory offers **New inventory**. The API: `GET /api/v1/projects/<id>/inventory` and `POST /api/v1/projects/<id>/inventory/changes` (with a preview); the audit log names each change, never a value.
- **Save to Library…** on a subflow while editing a flow in the pages (its menu on the canvas and its Details), for people with rw on a library project's workspace. The dialog picks the library project, the name and key (`flows/<key>/<key>.flow.yaml`), shows the subflow's inputs and outputs as the new flow's, the playbooks and roles the library project lacks (those steps are drafts there) and what the steps read around the subflow, and saves one commit by you in the library project. A key already taken asks **Replace** (the next version, so flows with a copy see **Update**) or **Rename**. With **Use the library's copy in this flow** (ticked), the subflow becomes the library's copy pinned to that version and commit, an edit Ctrl+Z takes back. **Build › Library** lists it at once. The API: `POST /api/v1/drafts/<id>/save-to-library` (with a preview), and `mayWrite` on the library projects of `GET /api/v1/library/subflows`; the audit log records each save.
- MCP: an `inventory` tool lists a project's inventory (sources, groups, hosts, a host's or group's variables, masked). It does not change it.
- A dot on the menu's **Inbox** when an approval waits for you or a run of yours is paused, and on **Approvals** when an approval waits for you. It ripples three times when something new comes since you last opened Inbox or Approvals, then stays still while it waits; with reduced motion it is always still. Folded, the dot sits on the icon; on a phone, on the **Menu** button too. Screen readers hear "Approvals, 1 waiting for you, new" instead of the dot.
- An action's host inputs are picked from a searchable list of the hosts and groups it allows, with each group's size, the picks as chips and a counter ("1 of 1"); the free comma-separated text is gone. A one-host input shows groups but does not take them. With a dynamic inventory source, a name it does not list can still be added and is checked when the run starts. The confirmation names the hosts ("Switch on 1 host: sw-edge-02").
- An action's page lists every input of its flow under **Values**: what it asks, as runners see it, and the values of the rest, which can now be changed there in place and saved as the launch configuration's start values (one set of values, two places). Changing them needs rw on the flow; a secret input says it is never kept there. The audit log names the inputs changed, never their values.
- MCP: an `inbox` tool says what needs the token's owner now, in every workspace they may see (or one, by its key): approvals they may decide with the step and who decides, their paused and failed runs, their unsaved drafts and, for administrators, the certificate's end. One line per item with its link and what they may do; items marked read are left out unless asked for. A token made for one workspace sees that workspace only.
- Inbox items that wait for no one (a failed or lost run of yours, your unsaved draft, the certificate notice) can be marked read: each has a checkbox, and one **Mark read** button above the list, with **Select all**, says how many it marks. Opening a failed or lost run's page marks it read. Read items leave **Needs you** and the menu's count on every device; a draft comes back when it changes again, and the certificate notice when fewer days are left than when it was read. Approvals and paused runs still leave when they are decided or continued.
- The API: `POST /api/v1/inbox/read`, and `GET /api/v1/inbox` gains `id` on each item, `counts` and `newest` of the unread items by kind, and `?read=1` to list the read ones too.
- A run that ended says what happened to each host, one plain line per host in its Details: "sw-edge-01: changed", "sw-edge-02: not changed", "sw-edge-04: failed at Apply config, put back as it was", "fw-01: unreachable", "not reached". A failed or unreachable host shows its first error (secrets masked) with **Show in the output**, which opens the Terminal at that host's error. Past 20 hosts the lines are grouped by outcome, with counts. "Put back as it was" is said when the flow's rollback step went well for the host, whatever end it reached after; the run's outcome line names those hosts apart ("1 was put back as it was").
- After a check run that went well, the run's Details say what Check mode did not test and offer **Launch for real**, **Schedule** and **Make it an action** to who may do each.
- An action's run page leads with the same line per host once it ended, folds its steps under **Details**, and no longer shows Ansible's exit codes.
- Import from AWX or Ansible Automation Platform: a project's Overview offers **Import from AWX…**, which reads job and workflow templates through a workspace's AWX credential (AAP 2.5's API path too) or from an export file, and turns up to 50 at once into flows on a new branch (one commit), a launch configuration per template in Check mode on that branch, and its schedules, turned off. A preview shows each flow, its draft steps and missing playbooks, AWX's inventory mapped to a repository file, AWX's credentials mapped to the workspace's or left to add later (no secret is copied), start values without secret-looking variables, the image, and schedules the server cannot say. The result lists what is left to do and offers a check run of each configuration. Templates imported before are marked.
- The API: routes to list AWX templates (from AWX or an export file), keep an import preview for a day, import it, and list a project's imports.
- From a playbook to its first check run in one press: on the Files tab a playbook offers **Make a flow and check it** (an empty project's Overview offers it for its playbooks too). A sheet asks only the flow's name, the inventory (the only one preselected), credentials (none is allowed: hosts that need one will be unreachable) and the image; one press commits the flow, makes the launch configuration "Site (check)" in Check mode, starts a check run and opens it. What could not be done after the commit is listed with a link to finish it.
- The first launch configuration of a flow starts as the project's newest one (inventory, credentials, image), and says so, with **Start empty**.
- The API: `GET` and `POST /api/v1/projects/<id>/first-check`, what the first check run of a playbook offers and the press itself.
- The API: `GET /api/v1/runs/<id>/hosts` gives each host's outcome, the step where it went wrong, whether it was put back and its first error; the MCP tool `run_status` lists each host the same way.
- The guide says how a run checks the SSH host keys of the hosts it manages (a run keeps no known hosts from one run to the next), how to give it the keys to trust (a known hosts file in the repository named in the inventory, the execution environment image, or the project's `ansible.cfg`), and why turning the check off is for labs only. Its page on runs links there from the "Host key verification failed" failure.
- Inbox: after **Mark read** a line says how many items were marked, and **Undo** brings them back for 10 seconds. The API: `POST /api/v1/inbox/unread`.
- An environment's page names the launch configurations that run in it, each a link to its settings.
- The certificate's page has **Download the certificate** for the one in use.
- The Notifications delivery log says it shows the newest 50 messages and has **Show older**.

### Fixed

- On a run's page, a **Stop** that ends the run at once (a run waiting at an approval, a check or debug run) no longer drops the keyboard's focus to the top of the page: it goes to the status line that says how the run ended.
- Import from AWX: when the page cannot read the repository's inventories, the preview says so and offers **Try again**, and **Import** waits; before, it offered only "Pick one" with nothing to pick, and the server refused the import.
- The certificate page's reasons for refusing a certificate end with a full stop.
- A workspace's **Credentials** table fits its box at 1024 px instead of scrolling a few pixels sideways.
- Debugging: on a flow's page, **Stop** on the canvas for someone else's debug run asks every time, also on a slow server; before, some presses did nothing. When the run cannot be read it says so and stops nothing, and a press while the question is open brings it back.
- Debugging: on a flow's page, someone watching another person's debug run at a failure no longer gets the canvas's failure bar and paused pill as well as the line above the canvas: the canvas keeps its room.
- Debugging: a failed host's long error wraps in the canvas's side panel instead of running past its edge.
- Debugging: Watch says when it left out braces typed on one side only (`{{ broken` is watched as `broken`).
- Edit on a flow's page says **Opening…** while the draft opens, and the canvas no longer shows a white area in the dark theme while it loads.
- On a phone or a narrow window (860 px or less) a running or waiting run's page shows **Stop** again, as an icon in the bar above the canvas; a step-by-step run shows its Step, Continue and Stop there too. Once pressed, Stop reads "Stopping" and keeps the keyboard's focus.
- An action's **Values** no longer say an asked host list starts with the launch configuration's start value: they say what the form really starts with, the action's own **Starts with** hosts or no host picked.
- A stopped run's host lines say where each host stopped ("localhost: stopped at Change approval"), also when the run was stopped while it waited at an approval.
- The keyboard's focus no longer drops to the top of the page after **Not now** or Escape on an action's Run confirm, **Approve…**, **Reject…**, **Keep waiting** and a decision (Approvals page and a run's approval card), **Add schedule** and a schedule's **Save**, **Save values**, a host chip's **×**, the Stop confirm, **What would run**, and Add, Save or Remove on the sign-in, secret provider and event streaming pages.
- Revoking a token just made, before **I have copied it**, closes the box that still showed it.
- A damaged certificate pasted under **Install a certificate** is refused in plain words, not with OpenSSL's error codes.
- Adding or changing an event stream's destination records in the audit log where it sends (host and port, or the endpoint), and where it sent before when that moved.
- On **Approvals**, each comment box and button names its run for screen readers, and the event streams table names each row's Test, Change and Remove.
- A decision email's subject reads "Approved: …" or "Rejected: …", not "Approval approved: …".
- **Copy a link with these values** shows the link to copy by hand when the browser does not let the page copy it.
- **Debug this failure** on a run that failed in Check mode no longer says the failure may not show in Check mode.
- Projects of one name in **Give access › On** are told apart by their keys; the sign-in page's wrong-password notice and an environment build's error end with a full stop; the audit log says when **Since** is after **Until**.
- Inventory tab: the inventory list also offers the inventories the project's launch configurations run with ("used by …") and INI or YAML inventories at the top of the repository, such as `lab.ini`, not only files named `hosts` or `inventory`; a playbook or a tool's settings file is not listed. Make a flow and check it and Import from AWX offer the same inventories, so AWX import no longer calls one "the only inventory" when there are others.
- Inventory tab: the change bar puts a space before what it says of secret values, and says "1 of them holds a secret value". Move to group… and Add to group… put the focus in their form, and after Remove the focus stays in the details instead of going to the page's top.
- Import from AWX: with no inventory picked (also for a template that has none in AWX) and no `ansible.cfg` that names one, **Import** waits for a pick and says why, instead of making a launch configuration that runs with no inventory; the server refuses such an import too. A repository with no inventory at all is still imported, and the preview and **Left to do** say its configurations have none.
- Import from AWX: the preview names each launch configuration as the import makes it ("Demo Job Template 3" when the name is taken), and a branch name git does not allow is said under the field before **Import**. When Import is refused, the focus moves to the reason instead of the page's top.
- Inventory tab: a change the server refuses is said without the internal change number and name ("An INI inventory holds simple values…"). In an INI inventory, a list or map added "next to the others" goes to `host_vars/` or `group_vars/` instead of being refused.
- Inventory tab: the focus no longer falls to the page's top after closing the Save form with Escape or Cancel, after Discard, after Save, or after **Take back the last change**: it goes to the change bar, else the tree.
- Save to Library: when the library already has the key, the focus is on **Rename**, and back on the key after **Back** or **Rename**, instead of on the page's top.
- Save to Library: the name given titles the subflow in the library too, so **Build › Library** tells apart subflows saved under different names instead of listing them all by the original title.
- Import from AWX: a second import on the same day offers a branch name that is free (`awx-import-<date>-2`), and a name that is a branch already is said before Import, which no longer has to refuse it.
- Import from AWX: a workflow's parallel steps and joins count as implemented, as in the flow file, and a draft that was an AWX project sync, inventory sync or system job is no longer blamed on a missing playbook. AWX's description of a step and the note about its missing playbook are two sentences.
- Make a flow and check it: when the launch configuration name is taken, the sheet says the name it will make ("Rollback (check 2)"), not the taken one.
- Escape closes the New branch form on the Branches tab, and the focus goes back to New branch.
- Save to Library: a key the server refuses no longer shows the file and version of the previous key.
- A run started with **Run again** or **Launch for real** from a scheduled run read "scheduled" and "Launched by a schedule"; it now says who launched it. Runs made before keep their old label.
- Questions before a real run (Launch real run, **Run again ▾**, an action's **Run**) start on **Cancel**, so a stray Enter no longer starts a real change.
- An action's **Run** question, answered no, gives the focus back to **Run**; it fell to the page.
- After **Delete** on a schedule the focus goes to the **Schedules** heading and a screen reader hears which schedule was deleted; it fell to the page.
- A link to an action with a value it does not ask, opened by the action's owner, no longer reads "Questions about it: ask ." with nobody named.
- After a good check run of a configuration that is an action already, Details offers **Open the action**, not **Make it an action**.
- A rejected run's status line says "rejected", as its header does, not "failed".
- On the canvas of a run Ansible gave up on, a fail wire into a step that never ran no longer says hosts went there.
- Check mode is described as showing what would change, no longer as changing nothing: steps set to run even in a check do change hosts.
- **Only the N hosts that did not go well** includes hosts that were not approved, as the guide now says, and is not offered when no host went well (it was the same as **Run again**).
- **Launch for real** after a check run says approvals are asked again only when the flow has one.
- **Problems** names the step a host failed at, as its host line does, then the task inside it; it named only an internal task like "Apply role".
- "All 4 hosts did not go well" now reads "None of the 4 hosts went well".
- The host picker of an action lists names from the left; they were centred.
- An action's **Values** shows an asked input's choices on a line of their own and the launch configuration's start value, with a warning when it is not one of the choices; the choices ran into the help text.
- Inventory tab: a secret value typed into a change set (a replaced value, a variable whose name looks like a secret, or a map with such a key) is no longer kept in the browser's storage. It stays on the page only, and the bar says so; secret values a change set kept before are dropped. Signing out forgets the change sets this browser keeps, the Files tab's too.
- Inventory tab: a host or group name Ansible refuses, or one already there, is said under the form and no longer joins the change set (only Discard got out of it). Rename and a new variable's name are checked the same way. Review lists each change with **Take back**, also when the server refused one, and the refusal offers **Take back the last change**.
- Inventory tab: Ctrl+S opens Save and Escape closes it; the arrow keys, Home and End move in the group tree; after Add host or Add group the focus is on what was added; a host or group the change set adds is tagged new, not changed. The read-only notice no longer doubles its brackets, the Add host example names a host the inventory does not have, and the fold button of the `all` group no longer reads as "Fold all".
- Import from AWX: a step whose playbook (or a role its playbook names) is not in the repository is a draft in the flow file and counted as one; the preview's counts and the result's "Left to do" say so for each template, each line once.
- Import from AWX: on a phone the templates are blocks, with no sideways box and no empty column; the column says a workflow's nodes in AWX, not steps. The inventory picker lists the one `ansible.cfg` names once, and the launch configuration names it.
- The Inventory tab names the workspace and counts the branches as the project's other tabs do, and the Branches, Runs, History and Settings tabs end the page's trail with their own name.
- The library lists each subflow at the commit that last changed its flow, not at the project's newest commit: saving one flow to the library no longer makes every entry show the new commit.
- A run Ansible gave up on (a role a step includes was not found) and that ended with code 0 read "went well", its hosts "not changed", and offered **Launch for real**. Hosts that failed at a step and reached no end of the flow now fail the run, which says where, and no real launch is offered.
- A check action's form and its link's question said it would wait at an approval until someone decided; a check run passes its approvals by itself, and the form says so.
- The audit log's What column was squeezed to a few letters at tablet and laptop widths; the other columns give it room.
- An action's **Values** said "The flow's default when empty" with the configuration's start value, which went stale after a save; it says the flow's own default.
- A host its approval rejected read "failed at Change approval" while the run said "not approved"; it reads "not approved at Change approval" (or "not decided in time").
- Escape on the question of **Only the N hosts that did not go well** left the focus nowhere; it goes back to **Run again**.
- An action's host picker counted a host and a group as two hosts, and its question named the group as a host; it counts hosts and groups apart and names a group as one.
- The runs list said a queued run's time beside runs launched before it; it says when each run was launched, as the list is ordered.
- After **Mark read** the focus fell to the page and nothing was said.
- Home with a workspace in its address that you may not see showed an empty Needs you and "No run yet"; it says there is no such workspace, with a way back.
- Where Home is in one column (a phone, a laptop with the menu open), **Running now** sat under **Latest runs**; it comes first.
- On a phone, screen readers did not hear that something waits behind the **Menu** button's dot.
- **Help** on the Profile tab of My account opened the access tokens' part of the guide; it opens the account's. A person's page has **Help** too.
- A token of someone who may only read said it may "read and change"; it says it may only read, as its person.
- Access levels had different names on different pages; they are Read, Operate, Edit and Approve everywhere, in the audit log too.
- The Delivery log tab stayed marked for messages given up on long ago; only one given up on in the last day marks it.
- A notification test's result stayed when email or webhook was picked again; it goes.
- A failed test of an event stream that is off said "off since" the time of the test; it is the destination's last error only.
- The notifications guide page showed a literal `**` and a wrongly nested line.
- The certificate's "Or a file:" broke letter by letter on a phone.
- An OpenLDAP directory showed Active Directory's option for disabled accounts and its nested-groups hint; they show for Active Directory only.
- Unticking a single sign-on provider's "On the sign-in page" turned it off entirely; the box now says **People may sign in with it**, and the Server page counts the providers that are off.
- A link that gave a group to an action input that takes one host said only that the group was too many hosts, and kept it in the field; it now says "Switch takes one host; edge is a group of 12", and the field starts empty for the person to pick one.
- The inbox's count never went down: a failed run stayed in "Needs you" for 7 days unless its launch configuration ran again, and a draft or the certificate notice stayed until saved or replaced. Items marked read now leave it.
- On a run's page and an action's settings page, the menu's workspace switcher showed the first workspace instead of the one the run or action belongs to; it shows theirs, as the breadcrumb does.
- A debug run stopped while paused where hosts could not be reached said "4 hosts failed" in its status line; it says they were unreachable, as the run's head does.
- A step-by-step run's bar counted pause points that only log a message among the pause points Continue runs on to; they never pause, so they are left out, and with only those it says Continue runs to the end.
- A click on the workspace switcher or the account menu just as the page finished loading could be undone, leaving the menu closed; it opens.
- A debug run stopped at a step said "Stopped before the step" in its status line when the page was opened after the Stop, or when it stopped before its first step; it names the step.
- An ended debug run said "The run went well" in its status line while other runs say "went well · in 2 min · 4 hosts"; it says it the same way, on its page and on the flow's page.
- Someone watching another person's debug run on the flow's page got the canvas's Step, Continue and Retry, which the server then refused; as on the run's page, the canvas there shows none of them and says who drives the run.
- At 1024 px the debugger's side bar lay over the canvas and the bottom panel, hiding the paused step and the Debug Console and Terminal tabs; from 861 to 1100 px it now sits beside the canvas, narrower, so the canvas keeps most of the room.
- On a phone, a debug run on the flow's page had its status line below the fold; it stays at the window's bottom.
- A debug run's Problems tab was missing at a failure pause, and on the flow's page altogether; it lists why each host failed there too.
- **Edit** while a debug run was paused on the flow's page hid the debugger with nothing saying the run still waits; a line says so, with when it stops by itself and a link to the run's page.
- A pause point turned off in **Pause points** lost its Edit pencil; Edit turns it back on and opens its dialog.
- `Ctrl+B`, `Ctrl+J` and `Ctrl+Shift+D` did nothing while the canvas had the focus; they fold the side bar and the panel there too. A debug run followed on the flow's page closed its debugger as it ended (unless started there); it stays, with its outcome and **Restart**.
- Unticking **Pause before the first step** on a launch configuration with no pause points did nothing; it stays ticked and says why: a debug run without pause points pauses before its first step.
- A failure pause where Retry is not offered said why only in Retry's tooltip; the status line says it.
- Run › Debug… with several launch configurations asked "Which launch configuration?"; it asks which to debug with.
- The Save dialog said "changed 3 wires" for one step put in; it says the wires around that step changed.
- The flow page: someone who may stop another person's paused debug run is asked first, as on the run's page ("Stop Dana Whitfield's debug run #37? It is paused after Apply motd role…"), before the canvas's Stop ends it.
- The flow page names who drives a debug run you watch and where it waits, at every width, with a link to the run's page.
- The run's page: someone who watches a debug run without Stop no longer gets the canvas's own failure bar repeating the status line.
- The debugger after a run ends on the flow page: the empty side bar folds, and the canvas no longer adds its own "Stopped" beside Restart.
- The debugger between 861 and 1100 px wide: the side bar stays folded at a pause, as it starts, so the canvas keeps its room; Ctrl+B opens it.
- A pause point's condition that cannot be a Jinja expression (an operator with nothing after it, an unclosed bracket or quote) is refused with why, and the point goes back as it was; it is not kept or sent to the run.
- The API and MCP: a debug run paused where a step failed says `pausedAfter` with that step, not `pausedBefore`; the inbox says "paused after" it too.
- The debugger: a long Watch value scrolls in its row, so Hosts and Pause points stay in sight; at a failure pause that cannot be retried, the status line gives the reason in a few words (the whole on hover); the Debug Console's prompt fits the panel at 1024 px.
- The Save dialog and the draft's activity say "renamed Validate to Validate (e4 test)" for a step renamed, not "changed the name of" the new name.
- The keyboard's focus no longer falls to the top of the page when the control it was on goes: after **Undo** (or when the "items marked read" line ends while it has the focus) it stays in the Inbox list; after **Give** on a workspace's Access tab it is on what Give said; after **Make token**, **I have copied it** and **Revoke** on the tokens tab it is on the token, **Make a token** or the note; **Fold the menu** and **Unfold the menu** hand it to the button that takes their place.
- Inbox in one column (a phone, or a laptop with the menu open): Running now comes before Latest runs for the keyboard and screen readers too, not only on screen.
- **Give access** no longer offers a level to someone who already has one on the same workspace or flow (only to refuse it): those levels are greyed out and the form offers **Change the level…**, which asks in their row.
- Quick search: `#12` or `run 12` lists runs only (not a project whose key holds 12), the newest first; a group with one member says "1 member".
- A group's page: the Members heading counts the group's members, with ticks not yet saved said beside it, and a **Find** that matches no one says so.
- A workspace's tab says **Environments**, as the menu does.
- An environment's spec: a field reached with Tab is scrolled clear of the Save and Build bar.
- A build that fails says why in the build's own words (for example pip's "No matching distribution found for ansible-core==2.99.*"), not only "see its log"; its log says "1 collection".
- Event streaming: a **Test** that could not send is a failed test in the audit log, a change names only the fields that changed, and the last Test line goes when the destination's settings are changed.
- Sign-in: a provider's **Test** says it reads the issuer's discovery only, so a wrong client ID or secret is not taken as working. A directory whose "Where people are" is not there says so in Test and in **Sync now** (which disables nobody), not "Code: 0x20" or "0 of 0 people looked up". OpenLDAP's example of where people are is in its own form.
- Sign-in: **Administrators only** for passwords is refused at once, with why, while no provider or directory is on; when one is, the question names them.
- Notifications: your own test that could not be sent no longer marks the Delivery log; a test result after a shortened address no longer reads "…. Not reachable".
- Secret providers: the Key field says it takes lower-case letters, digits and dashes, and a plain `http://` address warns that the sign-in and secrets would cross the network unencrypted.
- The Server page has **Help**. The audit log's Detail column at 768 and 1024 px wide puts **All of it** under the detail instead of cutting the detail to two letters.

## 1.2.0 — A debugger, secret providers, event streaming, and pages arranged as an inbox and a workbench

Carries Ansible Flow Designer 1.2.0.

### Added

- **Secret providers**: credentials can take a password, key, token or variable from HashiCorp Vault (AppRole or a token, KV version 2), CyberArk Conjur (a host's API key), CyberArk Central Credential Provider (AppID and a client certificate) or AWS Secrets Manager (an access key). Administrators keep the list under **Administration › Secret providers**, with each provider's own certificate authority, the workspaces that may use it, and **Test the provider**.
- In a credential's form, each secret part is **Stored here** or **From a secret provider**, with **Test read**, which says whether it reads and never shows the value. The workspace's administrators see where each part is read from; others see which provider.
- A run reads these values once as it starts (after its approval, at its schedule's time), hides them from its output and events (a JSON secret value by value too), names the provider in its output, and revokes the Vault token it signed in with when it ends. A read that fails ends the run before any container starts, saying the credential, the provider and why, never the path.
- The audit log records each read for a run, and every test.
- The API: `/api/v1/admin/secret-providers`, `refs` on credentials, `/api/v1/workspaces/<id>/secret-providers` and `/api/v1/workspaces/<id>/secret-refs/test`.
- **Event streaming** (Administration › Event streaming): audit entries and runs go, as they happen, to a syslog receiver or an OpenTelemetry collector. **Test** sends one message now and says how it went.
- Syslog: RFC 5424 over TLS (RFC 5425), TCP or UDP, with the receiver's certificate authority, the facility (13, log audit, by default), the enterprise number of the structured data (32473 by default) and the byte order mark as settings. An audit entry is one message whose MSGID is its action; a run sends one line when it starts and one when it ends.
- OpenTelemetry (OTLP/HTTP JSON): audit entries become log records; each run becomes a trace with a span for its time in the queue and one per step, with host counts per port. A run sent twice is one trace. Headers such as `Authorization` are kept encrypted. Flow inputs are never sent.
- What a destination should get waits while it is down and is sent when it is back, up to 100,000 rows or 7 days (settings); past that the oldest are dropped, counted on the page and in the audit log. Administrators are told when a destination has sent nothing for 15 minutes (`stream.failing`).
- Metrics: `afs_stream_backlog`, `afs_stream_oldest_pending_seconds`, `afs_stream_dropped_total` and `afs_stream_last_success_timestamp_seconds`, per destination.
- The API: `/api/v1/admin/streams`.
- **Run again ▾** on a run that has ended: **Run again** as it was; **Change and run…**, the launch form filled in from the run with a line naming what differs from its configuration; **Only the N hosts that did not go well**, the hosts that failed, could not be reached or stopped before the end; and **Debug this failure…**, a check run of those hosts, step by step, that pauses before the step they failed at and when a host fails (a real run if asked, which asks first and names the hosts).
- A run's page says how its hosts went, in one line: "3 of 40 hosts did not go well: 2 failed at Apply config, 1 unreachable". A run of another run again names it ("Run again of #41 on the 3 hosts that did not go well").
- Running only some hosts again asks first, naming the hosts and what a host limit changes in the flow: steps on `localhost` or a controller group are skipped, and `run_once`, failure percentages and rolling batches see only those hosts.
- `POST /api/v1/runs/<id>/relaunch` takes `hosts` (`not-ok`, `failed`, `unreachable`, `stopped`, or host names), `includeHandled`, `mode`, `step` (with `debug` and `pauseOnFailure`) and `commit` (`same` or `newest`); `GET /api/v1/runs/<id>/relaunch` gives the run's hosts in sets, with the step each went wrong at. The audit entry names the hosts.
- MCP: `run_relaunch`. The collection's `run_relaunch` module takes the same options.
- **Debug a run**: **Debug** beside **Launch**, and **Run ▾ › Debug…** on the canvas, start a debug run: a step-by-step run that pauses at your pause points and where a host fails, and shows each host's variables there. Debugging needs read and write on the flow, or operator where the workspace's administrator ticked **Operators may debug**.
- The run's page has a **Debugger** panel while it is paused: a line saying where and why it paused (a pause point, a condition, a failure, an unreachable host) and for how long it waits; **Retry**, **Continue**, **Step** and **Stop**; a host list that starts at the first failed host; the host's variables by scope (step inputs, host variables, flow data, facts on request); **Watch** with **Compare across hosts**; and the **Debug Console** for Jinja (Enter). Keys: F5 Continue, F10 Step.
- **Retry** at a failure pause runs the step again on the hosts that failed, and says first that changes on the hosts are not undone.
- Pause points take settings in **Edit Pause Point…**: pause when a condition holds, after N arrivals, or only log a message. The failure filters (a host failed, a host is unreachable) are kept with your pause points on each flow.
- Secrets never show in the debugger: a masked value says why (vault, no_log, credential, external secret, secret-looking name), never its size, also for values read from secret providers and for copies made from a secret.
- Only who launched a debug run and administrators see its variables and drive it; others see where and why it waits. Each question to a paused run is in the audit log with its expression, never its answer. What the pauses showed is kept with the run (at most 1 MB) and listed on its page after it ends.
- The API: `POST /api/v1/runs/<id>/inspect`, `GET /api/v1/runs/<id>/debug`, `retry` and `failures` on `/runs/<id>/step`, points with settings on pause points. MCP: `run_inspect`, for tokens that allow run control.

### Changed

- **Help and the user guide** are reorganized around what people do first: **Edit flows** (on the canvas or in VS Code with Ansible Flow Designer, shared drafts and the subflow library), **Import playbooks** (from Git repositories, uploaded files, Ansible playbooks, AWX templates and samples), **Run playbooks** (launch configurations, live runs and **Run again**) and **Debug a run**, followed by projects and workflows, administration and setup, and API and automation. Every guide page is rewritten to be concise and task-focused, older guide addresses still open their merged sections, and the screenshots reflect the current interface.
- Every page is tidier, with less explanatory text and less repetition across pages. Tutorial paragraphs under page and section titles are gone where **Help** already opens the guide. Facts stay in the one place they belong: your access is on **My account** (and shown on a project only when a flow grant differs from the workspace's), a project's repository source is in its status line and **Settings**, and a launch configuration's summary lives in **What will run** on its **Launch** tab and in **Settings** instead of repeating above them. Secondary details fold until needed: action links (**A link with values**, **Links from NetBox and Zabbix**, **Signed links**), **Pushes through this server** on **Branches**, **What the flow needs** when the environment already has every collection, long collection lists in an environment's image, **Test the directory** on **Sign-in**, and advanced syslog and queue fields (**More options**) on **Event streaming**. Library copies above a flow's canvas hide when all are up to date and the flow is not being edited, and the **API reference** header keeps to one compact line so the reference gets the screen.
- A flow's page and a run's page give the canvas more room. The bar and the head above it are slimmer, and the buttons are smaller. A run's title, state, who started it, check or real and its hosts share one line on a wide screen. Why a run ended, or who stopped it, is in the line under the title instead of a box of its own. The flow's name is said once: the breadcrumb ends at the project, and the canvas on the page does not repeat it (its key and version stay). **Help** on these pages is a **?** button among the others, and on a flow's page it opens the guide's Edit flows page.
- The side menu has three groups. Work (Inbox, with how many things need you, Runs, Approvals, Actions) spans every workspace. Build (Projects, Library, Environments, Credentials) is headed by a workspace switcher that shows the workspace of the page you are on, or the one you picked last. Govern (Access, Audit log, People, Server) is for administrators; Server is a new page with each part of the server, how it stands (or that it could not be read) and its page. Your name opens one menu with Profile, Access tokens, Theme, Help and Sign out. The folded menu keeps the same groups, and offers administrators Add a workspace when there is none. With the menu folded, the runs lists no longer run past the page's edge at tablet widths.
- Runs, Approvals and Actions list every workspace you may see, and each row names its workspace; a Workspace choice at the top narrows a page to one and stays in the address. On Approvals and Actions it offers the workspaces of what is listed, also to someone who only approves or runs actions, and an address naming a workspace you no longer see shows them all. The runs list in the API takes a workspace, and the approvals list now answers a token made for one workspace with that workspace's approvals.
- A workspace's Access tab shows who can do what as a matrix: each person and group in a row, Read, Operate, Edit and Approve across, each mark saying whether it is given here, comes through a group or comes with a higher level. Grants on single flows have a table of their own, with what each replaces. Change the level and Take back are in each row's menu, and are asked in the row; a level can now be changed in place. The audit log lists its entries by day, each on one line. The audit log, people and groups are shown in tables with a title bar and alternating rows.
- Home is an inbox. It says the day in a sentence and four numbers, then what needs you from every workspace you may see, each with its workspace and only what you may do there: approvals you may decide (Review), your paused runs (Continue, Step), your failed runs of the last 7 days until they run again (Open, Run again), drafts you changed that nobody saved (Open draft, and whether the flow changed since), and for administrators a certificate that ends within 30 days (Replace). Your runs waiting for someone else's decision are listed apart. Running now and Launch again sit beside it, and the latest runs name their workspace. A workspace filter at the top narrows it to one, kept in the address. Someone who only runs actions sees their own failed and waiting runs on their Actions page. The same inbox is in the API.
- The flow's canvas has the pages' colours, in light and dark: its ground, panels, lines, text and buttons no longer look like another application inside the page.
- A launch configuration's Launch tab says what will run beside the form, kept current as you type: the flow and its version, the commit, the steps, the hosts the targets match, the image, the credentials, the approvals ahead and the last run. Check or Real is a choice of two that says what each does (a check run is Ansible's check mode), and the button names the run it starts: **Launch check run** or **Launch real run**. Ctrl+Enter launches from any field.
- An approval says what each answer lets happen before anyone decides, on the Approvals page and on the run's page: the steps the hosts go through once approved, the step a rejection sends them to, when it times out and where the hosts go then, and the last check run of the same launch configuration that had ended when the run was launched (how it went, when, and whether at the same commit). On a phone, Approve and Reject stay at the bottom of the screen.
- A run's state has a shape of its own beside its words (a tick for went well, a cross for failed, a diamond for waiting for a decision, two bars for paused, a square for stopped), so it reads without colour. Real and check runs look different wherever runs are listed and on a run's page: a solid **Real** badge, a dashed **Check** badge, and a striped line along the top of a real run's header.
- Run again checks the run as a launch: it uses the credentials its launch configuration gives now, needs rw on the flow for a run of another branch or commit than the configuration names, and asks the run's approvals again. A run whose launch configuration is gone cannot run again.
- The hosts that ran again are given to Ansible in a limit file, one host per line, so host names with commas, or starting with `!`, `&`, `~` or `@`, run only that host.
- The debugger is laid out like VS Code's. A side bar on the left holds **Variables**, **Watch** (each watch compares its value across hosts from its row), **Hosts** (choose the host the views and the console look at; it is marked on the canvas) and **Pause points** (with **Pause on failure** and **Pause on unreachable**). One toolbar over the canvas has **Continue** or **Pause** (F5), **Step** (F10), **Retry** at a failure pause, **Stop** (Shift+F5) and, once the run has ended, **Restart**. A panel under the canvas has the **Debug Console** (evaluate expressions; the arrow up brings back earlier ones), the **Terminal** and **Problems**. A status line says why the run paused, how many hosts wait, who paused it and when it stops by itself. The side bar and the panel can be resized; Ctrl+Shift+D shows or hides the side bar.
- A debug run started from a flow's canvas is debugged on the flow's page, around the canvas: the page no longer has to be left for the run's page.
- At a pause the side bar opens on Variables, Continue takes the focus, the tab's title starts with "⏸ Paused", and a phone shows the Debug tab. While the tab is hidden, a notification says so once you allowed notifications (**Notify me at pauses** in the status line).
- The debug toolbar floats over the canvas with icons only (Continue or Pause, Step, Retry at a failure pause, Stop, Restart), each named in its tooltip with its key; drag it sideways by its grip. Why the run paused is said once, in the status line: the row of buttons and words above the canvas is gone, and Retry's warning is its tooltip.
- The side bar and the panel are as dense as VS Code's (smaller type, rows and fields). **Watch** adds with Enter and the Debug Console evaluates with Enter (Shift+Enter: a new line), without buttons.
- The side bar folds to its activity bar (its open view's icon, Ctrl+B, Ctrl+Shift+D) and the panel to its tabs (Ctrl+J, or the chevron by its tabs); the browser keeps what you folded.
- The side menu folds to a rail of icons on a wide screen (« at its end): Workspaces and Administration become menus of their pages, Approvals keeps its count, and the browser keeps the choice.
- A run's page is quieter: its header has the run, Run again and a **More** menu (All runs, the output as text). What ran, its inputs, hosts, outputs and approvals are in the **Details** view of the side bar, the output in the panel's **Terminal**, and why a host failed in **Problems**. On a phone the page has the tabs Flow, Details (or Debug) and Output (or Console).
- A run's approval card says the run's inputs, as the Approvals page does, and says when an approval has no time limit. Who may not decide reads that only people given **Approve** on the flow or its workspace decide it; a rejection says the hosts "do not go on".
- On a launch configuration's **Launch** tab, **Pause before the first step** sits beside **Debug**, the only button it changes.
- Search finds **Help**, the **User guide** and **Access tokens**, and lists what is named by what you typed first ("sw" no longer starts with My account).
- Where you are told to ask an administrator, they are named; "Runs start from a launch configuration" links to where those are.
- A project's flows that share a title show their file paths. **Library** lists a library project that offers no subflow yet, saying so, instead of "No library yet"; `GET /api/v1/library/subflows` gives those projects as `projects`.

### Fixed

- A run's page was about 40 pixels taller than the window, so it scrolled and, on a 1024 × 768 screen, a paused run's status line (the only place that says why it paused) fell below the window. A run's page and the debugger on a flow's page now fill the window exactly, with the status line at its bottom edge.
- A debug run shown on the flow's page listed your own pause points, not the run's: a point added on the run's page was missing there. While a step-by-step run you launched goes, both pages now show the points the run has, and the flow's page shows yours again once it ends.
- The debugger's **Pause points** list could only turn a point off or on: changing its condition, its count of arrivals or its log message meant finding the step on the canvas. An **Edit** button beside each point now opens **Edit Pause Point…** for it.
- A debug run that had ended said "Running" and the step's name in its status line; it now says how it ended. Opened after its end, it shows its Terminal (or Problems when it failed) instead of an empty Debug Console, and a run's page offers **Run again ▾** without a second **Restart** over the canvas.
- In the debugger, scopes opened in **Variables** and a **Compare across hosts** closed at every **Step** or **Continue**; they now stay open at the next pause.
- Someone who may only watch another person's debug run got a side bar with one sentence and a Debug Console they could not use. The side bar now starts folded for them, the panel shows the Terminal, and there is no Debug Console tab.
- Debugger words: **Step**'s and **Retry**'s tooltips say what they do without "Step over" or "Restart Frame", the Launch page's **Debug** names F5 for Continue as the debugger does, refusals say "in the debugger" rather than naming an "Evaluate" control there is not, and an empty Pause points list no longer says to right-click.
- On a flow's page, **Edit** during a paused debug run and then **Stop editing** left the canvas showing no run, offering **Run a Check** again, while the run still waited. The canvas now shows the run again, and **Edit** asks first while the run is paused.
- The debug toolbar covered the Start step and the title of the canvas's **Edit Pause Point…** dialog. It now sits in the row of the canvas's top bar and steps aside while a dialog is open there. In full screen, **Exit full screen** no longer covers the status line that says why the run paused.
- A run's Terminal did not scroll: a live run did not follow its output, and the sideways scrollbar of long lines was out of sight under all of it. It now follows the end until you scroll up, and a failed run opened after it ended shows its Problems first, with its Terminal at the end of the output.
- The line of how a run ended said the failed hosts twice; it now says them once, then how Ansible ended. The page no longer scrolls a little once that line comes, so the status line stays in sight. A run's Details list its image on a line of its own, and its targets only when they are not the hosts listed above.
- The save summary said "moved 6 steps on the canvas" after adding one step to a flow whose steps had no saved places. Steps the canvas placed itself now count as moved only when someone moves them.
- Editing a group's members by hand made the members an OIDC provider or LDAP directory had put there manual ones, so they kept the group after the provider stopped returning it. They now stay the provider's, and it takes them back as before.
- **Decided lately** on the Approvals page, and the decided approvals in the API, could be empty for someone who is not an administrator on a busy server: only the server's newest 200 decisions were looked at, so their own workspaces' older ones never showed. They now show the newest 50 they may see.
- A debug run started from the flow's **Debug** dialog with pause points and **Pause before the first step** ticked paused only at the first pause point; it now pauses before the first step too. The Launch page has the same tick for **Debug**, ticked at first.
- The question before **Only the hosts that did not go well** says approvals are asked again only when the flow has an approval, and two hosts read "Both hosts did not go well", not "All 2 hosts".
- Event streaming: a destination that was down got a run's `run.started` line with a later time than the others; every destination now gets the same time, the moment the run started.
- Event streaming: changing a destination away from an address that does not answer sent what waited about 19 seconds later; it is sent at once.
- Event streaming: the last error of a destination's old settings stayed under **Last error** after a change; a change clears it, and an error from before the destination sent again reads "Before it sent again".
- Event streaming: the boxes of an OpenTelemetry header have labels, **Name** and **Value**, and examples.
- Event streaming: the page gives the time a destination is failing since in UTC too, as the `stream.failing` e-mail does.
- An action link with an empty value (NetBox's for a device without a primary address) opens the form asking for that value, instead of a form with nothing to fill in and a Run that did nothing.
- An action switched off stays on its runner's **Actions**, said to be off and whom to ask; someone who may only run actions still lands on **Actions** and keeps its menu, and **Runs** still points there.
- **Who may run it** on an action's page says that the flow's operators and administrators may already run it, without a grant.
- **Test the provider** no longer calls the parts a read needs "(optional)", and its button keeps its name.
- The launch form showed "No groups to pick from the inventory" when a credential of the configuration could not be read from its secret provider. The inventory's groups are read with the credentials it needs only, and when they cannot be read the form says why.
- Changing a Vault provider from AppRole to a token asks for the token at once and drops the AppRole mount, role id and secret id, instead of being refused with "A token is needed".
- A secret that cannot be read names the provider ("AWS Secrets Manager "Lab AWS" has no such secret"), not only its kind.
- The audit log lists only what a change of a secret provider changed, names the provider a refused add was adding, and no longer shows "200" beside a failed provider test.
- Stop at a failure pause (also after **Retry**) counted the failed host twice and added a host with no name: "All 5 hosts did not go well", every host listed as stopped "before" the step. **Only the hosts that did not go well** and **Debug this failure** then failed with "The run could not be started". The failed host now counts once, as failed at the step, the others as stopped after it, the banner says "Stopped ... after Push baseline", and a run again never takes a host with no name.
- A host that failed and went on by its fail port, then stopped by a later Stop, is counted as stopped before the step its port leads to ("1 before Rollback"), not before the step the others waited at.
- A run stopped while it waited for an approval said "The host went well"; its host now counts as stopped at the approval, and **Run again** offers it.
- A rejected run said "1 failed" and offered **Debug this failure**; its line says "1 not approved at Change approval", the host is named "not approved", and **Debug this failure** leaves out hosts an approval did not let on.
- A host that could not be reached was called failed in the run's banner ("1 of 2 hosts failed at ...") and in the heading of why it went wrong; both say it could not be reached.
- A run stopped before its first step showed no **Hosts** list and no host count; they list the hosts that waited there.
- **Debug this failure** said "Pauses before each step"; it names the step where the hosts went wrong.
- An operator who may not debug was offered **Run again** of a debug run, which the server refused. **Run again** is greyed with a line saying who may run it again; that line also shows when only **Change and run…** is left.
- **Run again** of a step-by-step or debug run says it runs the same way, and asks first.
- People who watch someone else's debug run no longer get its pause points' conditions and log messages, nor the log points' lines, through the run's view, its live events, its output, the run page or the MCP `run_output` tool. They see where the log points are, not what they wrote.
- Evaluate over the API and MCP takes an expression written with `{{ }}`, as the run page does.
- A request with a field it does not take says so, naming the field (for example "This request does not take a field named gitRef: a launch names its branch, tag or commit in ref."), instead of reading as if a branch or a limit did not exist.
- A reader refused Step or Continue on a debug run is told that only who launched it, or an administrator, drives it, not that it needs operator.
- An Evaluate the run refused (a lookup) is recorded in the audit log as refused, not as ok.
- On a run page at 1024 px and on a phone, the canvas's failure bar no longer covers the failed step: it takes at most a third of the canvas and scrolls. On a phone the Run tab gives the canvas most of the window.
- Someone who may not drive a debug run no longer reads Retry, Continue and Stop instructions in the canvas's failure bar.
- The Debugger panel's buttons are in the canvas's order: Retry, Step, Continue, Stop.
- An expression with an open bracket or quote says "Not a complete expression" in Watch and Evaluate, not "Refused".
- The Evaluate answer stays when the window is resized across the phone width.
- Log points in the Debugger and in **What the pauses showed** name their step, also one where the run did not pause.
- **What the pauses showed** names the scopes Step inputs, Host variables and Flow data, gives each pause the time it paused rather than the time it was last looked at, and keeps that time on one line.
- The engine's own variables (such as `afd_inputs`) are no longer listed under Host variables.
- At the only pause point of a step-by-step run, the bar says Continue runs to the end.
- A debug run's header counts its hosts while it waits before its first step.
- The run page of a run that ended before it ran anything no longer asks for a view it does not have.
- The canvas of someone with access to some flows only no longer asks again and again for the project's variables it may not read.
- Leaving an untouched **Change and run** form no longer asks whether to leave what you typed.
- In the API reference, the answer of **Test Request** is in sight after Send, its time leaves out the time the question before it was open, and the Help page links to the reference.
- The flow pages now show the warnings that need the repository, such as a network module on hosts the inventory reaches with `ansible_connection: local`, as VS Code does.
- Run again used the credentials of the run it repeated, even ones its launch configuration no longer gives.
- The lists of runs did not count hosts that could not be reached among the hosts that did not go well.
- A run that went well said its hosts "did not go well: stopped before the end", and **Run again** offered to run them again or debug them. Hosts that reached one of the flow's ends now count as went well, and **Only the hosts that did not go well** takes only the hosts that failed, could not be reached or stopped.
- A host that could not be reached was counted as failed when a step failed it for that; it is counted as unreachable.
- A run stopped before its first step counted no host; its hosts now count as stopped before that step, and **Only the hosts that did not go well** runs them.
- Stop at a failure pause said every host stopped before the step: the hosts that failed are counted as failed there, the others as stopped after it, and hosts already at an end as went well.
- A run again of some hosts said "Limit none" under **What ran**; it names its hosts ("only sw-edge-02"), and `GET /api/v1/runs/<id>` gives them as `hostLimit`.
- **Change and run…** of a step-by-step run fills in **Step by step**, and its line says so.
- The question before **Only the hosts that did not go well** says when the run again goes step by step; the question before **Run again** of a real run says its approvals are asked again.
- **Run again ▾** says under each item what it takes, and names the hosts that did not go well with their set (failed, unreachable, stopped).
- The question before a run again of some hosts no longer says "1 of 3 is 33%" about failure percentages and rolling batches.
- MCP `run_relaunch` refuses a `step` that is not true or false, or `points` that are not a list of step ids, instead of running without them.
- Stopping a run that has already ended is refused (409) and no longer recorded in the audit log as a stop.
- **Run again ▾** no longer offers what the server refuses: an operator of a run that ran another branch or commit than its configuration names sees a line saying who may run it again, not items that fail with "needs rw".
- The launch form says once what a host list is ("The hosts the run starts on" was said twice under `devices`).
- Event streaming: what waited for a destination that was down or set wrong goes as soon as it works again, all of it, oldest first, in batches of 500. It went a few rows a minute, in no order, and the first only 20 to 30 seconds after a change. Changing a destination, or a **Test** that reaches it, sends what waits at once; the page shows when a failing destination is tried next.
- Event streaming: syslog lines written just before the server stops are sent again first when it starts, not minutes later.
- Event streaming errors say what is wrong in words, on the page, in **Test** and in the `stream.failing` e-mail: "Its certificate is not trusted: add the authority (CA) that signed it", "Nothing listens on host:port", "The answer is not HTTP: OTLP/HTTP is usually on port 4318", with the code in brackets. A certificate problem no longer reads "Not reachable".
- A run's trace has no span for a step no host reached, such as a rollback in a run that went well. A step whose hosts left by its failure port is an error in the trace.
- The result of **Test** on the Event streaming page is under the destination's buttons, with **Dismiss**, not in the Last error column.
- An action has a page of its own for its settings, links and who may run it (`/actions/<id>/edit`). The launch configuration's **Settings** keep one line that leads there; the action's form has **Change this action** for whoever may change it.
- **A link with values**: on the action's page, fill in some or all of the values and copy the whole link to hand to someone. The page checks the values as the form does and says what the person will see: a confirm page, or the short form asking for what is left.
- **Copy a link with these values** on an action's form, to share what you filled in.
- An action's page lists the values of the inputs it does not ask (**Runs with**); a secret one is never shown.
- `GET /api/v1/projects/<id>/approvers?path=<flow>`: who an approval with empty approvers asks. An action's **What will happen** names them too.
- Watches in the Debugger panel were kept by the browser, so the next person signed in on it found them and ran them in their own name. Each person's watches are now kept by the server, on every browser (`/api/v1/projects/<id>/watches`).
- The Debugger panel showed a template as "[object Object]" and listed the engine's own `afd_repo_root` among the step inputs. It shows the template's text, marked not rendered, and leaves the engine's variables out.
- The reason line said "condition held on 0 of 4 hosts" at a pause point that counts arrivals and after Step; it says "pause point, after 3 arrivals". A condition's pause names the hosts it held on.
- After a Retry that failed again, the panel said "1 of 1 host" and its host list had only the retried host; every host the pause holds is listed and counted. At a failure pause the page's header said "paused before" the step; it says "after", as the panel does.
- A cut value said it was cut at its full size; it says "cut at 64 KB of 164.9 KB".
- Evaluate says "lookups are not allowed in Evaluate", takes `{{ foo(` like `foo(`, and says an expression left open has a bracket or quote not closed, not a `}` you never typed. F10 and F8 work while the cursor is in the Evaluate box.
- Log points' lines show in the Debugger panel and with what a finished debug run's pauses showed.
- What a finished debug run's pauses showed lists the values of the scopes opened (not only "str, 7 bytes"), each watch once, and tells pauses at one step apart.
- Debug runs read "debug run" in the runs list and on Home, not "step by step".
- An operator of the flow had no Stop on someone else's debug run, though the server allows it; the panel offers Stop and asks first. On a debug run's page the canvas no longer offers others **Pause here** and Step, which the server refuses.
- Others reading a debug run see where its pause points are, not their conditions and log messages. Asking to look into someone else's debug run is refused with who may, not "This needs operator here".
- The run-control option of an access token now says it also lets an agent read a paused debug run's variables, Watch, Evaluate and Retry.
- Closing the **Debug this failure** dialog puts the focus back on **Run again**; its mode labels wrap beside their radio buttons. The Watch and Evaluate boxes no longer show example expressions that look like values.
- A secret provider test or a credential's **Test read** that could not sign in or read is in the audit log as failed, with why, not as done.
- The **Key** fields of the secret provider, sign-in provider and directory forms are checked in the browser again (their pattern was refused by browsers).
- A Vault path written with its mount and `data/` says to leave them out; an untrusted certificate says whether the authority given to the provider does not sign it; a provider's **Change** form is headed with its name; the CCP and AWS region hints say what they mean.
- In a credential's form, **Stored here** and back keeps the provider reference as it was; "Kept encrypted on the server" and **Replace the secret stored here** show only when a part is kept on the server; the Test fields line up at every width.
- Launch takes a host list given as a JSON list (`["web-01", "web-02"]`) over the API, as the field's help says.
- An action's settings ask before unsaved changes are left; the page's heading follows a save at once; a success notice no longer stays beside a refusal; refusals name an input by its label.
- An action's **Choices** no longer drop **Only hosts of group** in silence: Save says they do not go together. A host list's choices the inventory does not have are refused when saved and at **Run**; the settings list the choices under **Hosts**.
- An action link with no values says so; a list of two hosts for a one-host input reads "is 2 hosts: this action takes one host. Pick one."; sentences typed without a full stop no longer run into the next one; "off" is set apart from an action's title.
- People who have only actions have **Search** too: it finds the actions they may run.
- On an action's progress view, **Run it again** and **All actions** sit on one line.
- The API reference no longer shows a sample value under the session cookie, keeps the answer of **Test Request** in sight in its frame, heads each address with a few words (the rest, with its code, below), opens the operation a link names and keeps the one shown in the page's address, no longer hides the last item of its side list under "Powered by Scalar", names the address of **Send** without a double slash, shows the Operations box in the page's colours, and leaves Scalar's cookie warning and a cancelled request out of the browser console.
- The API reference says that stopping a run that has already ended is refused (409).
- A flow's read-only page now says who an approval with an empty **Approvers** asks, as the edit page does.
- **Event streaming**: **Test** says **Testing…** and cannot be pressed again until the answer comes; a test that fails now shows on the destination's **Status** and **Last error**.
- The audit log's **Result** column shows a whole "refused 401" or "failed 500".
- The user guide no longer breaks setting names such as `AFS_EE_IMAGE` in the middle; a `git clone` command on a phone breaks after a `/`, not inside a word.
- **Server**: the **Default image** row, when no environment is the default, links to the guide and says how to choose one.
- An environment's collection search shows its results counted, in a box of their own that scrolls and closes.
- **Secret providers**: the **Test the provider** fields line up, and **Test** keeps its distance from **Change** and **Remove**.
- Deleting a workspace takes it out of the menu's workspace switcher at once.
- Your name at the foot of the menu has room to show in full (it was cut as "Dana Whit…").

### Changed

- A waiting approval says **Who decides**, not "decided by".
- Someone who launched a run and is in the group that decides its approval reads who else in the group decides ("Sam Reyes (change-board) decides it"). Refusing them through the API names the deciders too.
- The request email says the launcher does not decide only when they would otherwise be asked.
- An approval email or webhook about a run that ended because of a rejection says **rejected** (or **not decided in time**), not failed, as the pages do; the webhook's run has `decidedAgainst`.
- The Approvals page says "No run waits for a decision." once when nothing waits.
- Help lists the guide's pages in four groups: **Edit, import and run**, **Projects and workflows**, **Administration and setup** and **API and automation**.
- A refused sign-in reads "sign-in refused" in the audit log, not "signed in"; other refused entries say so before what was tried.
- **Who can do what** and a person's **What they reach** say operators and read-and-write people of a workspace may run every action of it.
- The `run` module of the collection, with `wait: true`, fails at once and says why when the run it launched waits for the place its own run holds in the project (`AFS_MAX_RUNS_PER_PROJECT`), instead of waiting until `wait_timeout`.

### Fixed

- What ran names targets the inventory does not have ("not in the inventory: ghost-01") also when Ansible gives no warning about them.
- After Discard in a draft open in two sessions of the same person, the page where Discard was pressed no longer says "You discarded the draft in another tab".
- Bring back's note after merging into a new draft names a step's description as "description", not "intent".
- An empty **What it does** on an action is said by its label, not as "Summary is needed".
- During a conflict in **Files**, the project's header shows the branch's commit and when it was looked at, without waiting for the save.
- The API reference (**Help › API reference**) is interactive: every address with its parameters, body, answers and example requests, and **Test Request** to send one as you or as an access token you paste. A pasted token stays on that page only and is never stored; anything but a read asks before it is sent. The page is served by the server, with nothing loaded from the internet, and follows the pages' theme.
- The OpenAPI document says what the main resources look like in the answers: runs, flows, launch configurations, schedules, actions, approvals, tokens, people, workspaces and projects.

### Changed

- The OpenAPI document's server is `/`, the address it was read from: clients behind a TLS proxy send to the right address.

## 1.1.0 — Step by step runs, pause points, and who may run each action

Carries Ansible Flow Designer 1.1.0.

### Added

- **Step by step**: a run can pause before each step until someone says **Step** (run that step, pause again), **Continue** (run on to a pause point), **Pause** or **Stop** (end before the next step, keeping what ran). Tick **Step by step** on the **Launch** tab or in the canvas's Run dialog (**Run Step by Step**). The run's page says where it waits and how many hosts wait there, with the buttons above the canvas, also on a phone; the canvas rings the step.
- Pause points: set on a step's menu on the canvas, kept per person and flow by the server, and sent to your step-by-step run going now.
- Who may stop a run may drive it (operator on its flow, administrators); each command is in the audit log as `run.step`.
- A paused run stops by itself after `AFS_RUN_STEP_TIMEOUT_MINUTES` (default 60); a launch may ask for less. A run paused when the server stops or restarts ends as stopped, saying why.
- The API: `step` on `POST /api/v1/launch-configs/<id>/launch`, `POST /api/v1/runs/<id>/step`, and `/api/v1/projects/<id>/pause-points`. MCP: `step` on `run_launch`, and `run_step` for a token made to allow agents to drive step-by-step runs.
- The workspace's **Access** tab lists every action of the workspace and who may run it, also those nobody was given yet, and **Who can do what** has an Actions column. A person's **What they reach** and **Your access** on My account list the actions they may run. `GET /api/v1/workspaces/<id>/actions`.
- A paused run reads **paused** on its page, in the lists (with a **step by step** mark), on the flow's page and on Home, which says when your own run waits for you. The Runs page has a **Paused** filter; **Waiting** lists paused runs too (`state=paused` and `state=waiting` in the API, `paused` in MCP's `run_list`).
- Keys while a step-by-step run shows its bar: **F10** Step, **F8** Continue or Pause, on the run's page and on the canvas.
- Pause points on a read-only canvas: **Add Pause Point** on a step's menu, and a dot at a step's corner that shows on hover. On a run's page they are that run's, and the run says whose pause point it waits at.
- The run's output says who said Step, Continue or Pause.
- The **Launch** tab offers **Only at your pause points** and how long a pause waits; a real run's question says that it pauses.
- Readers of a paused run are told who may go on.
- An action's host input can take **one host** or **up to a number** of hosts; a group counts by its hosts, so a "one switch" action refuses a group of four. **Starts with** gives a host input a start value of its own.
- An action's form checks its values before the question: a host outside its group or the inventory, or more hosts than it takes, is said at the field. The host picker marks groups with their size, and the question says a group's number of hosts and whether it runs for real.
- Running an action with the same values as your run of a moment ago asks **Run again** or **Open that run**; the API answers 409 `duplicate` unless `again` is sent.
- **Search** finds the actions you may run. A group's page lists the actions its members may run (`GET /api/v1/groups/<id>/action-grants`).
- An action card marks an action that runs for real and opens your last run of it; **Run it again** starts with that run's values.
- Moving or renaming a flow in **Files** names, before Save, the launch configurations that run it and their schedules, and offers to point them at the new file in the same save. Deleting one there names them too.
- A schedule the server turned off because its flow was moved or deleted says why on its page (`offWhy` in the API).
- `repoint` on `POST /api/v1/projects/<id>/files`; the answer names the configurations it pointed at a moved flow (`repointed`) and the schedules it turned off (`turnedOff`).

### Changed

- Someone whose grants in a workspace are on some of its flows only sees those flows, their launch configurations and runs: a project's page shows them **Overview** and **Runs**, with "You see 1 flow of this project" under its title, and no Files, History, Branches or Settings tabs. Read only on one flow no longer says it clones.
- Someone with read and write on a workspace gives an action to people and groups who already have access to that workspace, offered as they type; an administrator gives it to anyone.
- Deleting a launch configuration asks with the action it is, who can no longer run it, and a run of it that still goes or is paused.
- The audit log says what was done in words ("gave access", "took back an action"), with the code on hover; an action set up for the first time is named by its title; an action grant's entry names the person, not the grant's id.
- A reader no longer sees the Check / Real choice and Step by step on a launch configuration's page; the token form offers deciding approvals and driving step-by-step runs only to people who can.
- The Actions page has one intro, whether it is your Home or a page of the menu.
- A host input of an action starts empty (the runner picks) instead of with the launch configuration's value, which could be a whole group.
- An action switched off, or one you may not run, says so with whom to ask and a way back to Actions, instead of a bare "No such action". Nobody is told to ask themselves.
- **Copy link for NetBox and Zabbix** puts the object's name into the host input and its site into a site input by default, and warns when the page is open at an address only your machine reaches.
- The Runs page points someone who may only run actions to Actions.
- **Only hosts of group** offers every group of the configuration's inventory with its number of hosts, also before the action is saved, and refuses one the inventory does not have.
- While a step runs, the bar says "Running Say hello…" and offers **Pause**; the focus stays on the button pressed.
- A step-by-step run has one **Stop**, in its bar; stopping someone else's run asks first, naming whose it is.
- A pause inside a subflow is named by its path ("Pre-checks › Read device status"), and a subflow stopped inside reads stopped.
- Step times leave the pauses out ("ran 1 s, waited 31 s"); a time near a whole minute no longer reads "7 min 60 s".
- A pause is said once in the run's output, in plain words, after the step before it.
- Your own run that still goes stays in the flow page's **Latest runs** and on its canvas after others launched newer ones.
- Home's counts of today's runs say they are everyone's, and each is a link to those runs on the Runs page ("still go" to the runs going: the Runs page's **Going**, `state=going` in the API and MCP's `run_list`).
- An upload over a file that is there says it replaces it ("Replace inventory.ini with an upload").
- A Files save left without a message lists every change in the commit's body when its subject sums them up, so History shows them all.
- History opens one commit at a time.
- `?line=` in **Files** scrolls only as far as it takes to show the line: a line near the top keeps the page where it is.

### Fixed

- **Bring back** after someone else discarded the draft and began a new one failed and the edits were lost: they are merged into the new draft (where both changed the same place, the new draft's value stays and the page names it). A second **Bring back**, in another tab or by someone else, opens the draft they went to; a brought-back draft keeps who made each edit (co-authors, Ctrl+Z).
- Who is here while editing shows as chips with names on hover instead of a line cut to a few letters; someone about to save or discard, errors and what an import or sample added are a bar across the page, read whole.
- The Save dialog stays current while it is open (others' edits and notes made meanwhile), lists the steps moved on the canvas and by whom (a draft of moves only is no longer empty) and the files a sample adds, and names fields as the forms do ("changed the description of Rollback", not "changed Rollback (intent)"); so do the activity line and the Undo note.
- The commit message made of the changes no longer ends with "…": it names whole changes, then "and N more".
- One Save asks once: who else is editing is said in the Save dialog, not in a second question.
- The "N earlier" list closes on Escape and on a click elsewhere.
- A tab closed while editing no longer counts as "your other tabs" for about a minute.
- Someone with a grant on one flow could read every commit message and author of the project's repository through its Branches tab and `GET /api/v1/projects/<id>/pushes` and `/branches`, and the names of its other flows and their drafts. Pushes now need read only on the workspace; branches answer such a person with their names only; the project's access, drafts and the project itself show only what their flows need.
- Workspaces and Home counted every project of a workspace for someone who sees only some of them.
- Someone with read and write on a workspace could learn whether any login or group existed on the server (and a person's full name) by giving an action to it. Anyone outside the workspace now gets the same answer as a name that does not exist.
- Deleting a launch configuration that is an action, or a person or group with action grants, ended the action and its grants without a word in the audit log: each is now recorded as ended, with why.
- `/w/<workspace>/access` (and `environments`, `credentials`) said Not found: it opens the workspace's tab.
- **Step** and **Continue** on the canvas of a flow's page (toolbar and side panel) did nothing.
- After **Step** or **Continue** the run's page kept saying "Paused before" until the run paused again, and a refusal stayed on the page after the run went on.
- A paused step's Run tab said "0 hosts" while hosts waited there.
- "Stops by itself in 61 s" with a 60 s timeout.
- The **Launch** tab's **Step by step** box was smaller than the radios beside it and grey in the dark theme; the host list's help said what it is twice.
- Browser **Back** after a link that runs its action as it opens started the action again.
- An action run's progress said **Done** for steps no host reached (a run where no host ran showed every step done and a full bar; a rollback not needed showed as done).
- Someone who started a run of an action could not open it any more after the action was taken back from them or its configuration was deleted.
- Saving an action that tells NetBox or Zabbix without a credential said "Reply is not the right kind of value"; it now asks to choose a token credential.
- A link with a value that is not among an action's choices said the link gives only some of what it needs.
- The audit log listed every field of an action as changed when one changed.
- A revoked signed link's token stayed on the page.
- `GET /api/v1/actions/<id>/hosts` gave the whole inventory for an action whose host inputs are narrowed to a group.
- On a phone, **Back to actions** and **Not now** now line up with the buttons; the NetBox and Zabbix choice sits on one line; an action's page is named in its settings instead of by its address.
- A run whose only host failed at a step (a role that cannot be found) said "went well" when Ansible ended with 0: it fails, "1 of 1 host failed at Apply motd role", and the host row says where it stopped.
- A run a rejection ended reads **rejected** in Search, and the flow page's Run panel lists its steps under "Not approved", not as failed steps.
- On the canvas of a run, a step no longer shows its authoring status as if it were a result (a green check on a step waiting for approval); a step without code says **TODO**.
- **What would run** of a check goes away when **Real** is ticked, and a real run's question says how many hosts it reaches.
- A host list that cannot be read is said once, at its field.
- A new launch configuration of a repository without `ansible.cfg` starts with its only inventory (such as `inventory.ini`), or names those it has.
- After the settings are saved (another inventory), the **Launch** tab reads the inventory again instead of keeping the old groups and target warning.
- The Run dialog on the canvas no longer says what the host list is twice.
- A playbook imported with its role in the project's top `roles/` folder failed with "the role was not found" unless an `ansible.cfg` named that folder: runs now search `roles/` at the top of the project, after the roles path the config gives.
- Moving a flow in **Files** broke its launch configurations and turned their schedules off without a word.
- A refusal on a schedule stayed on the page after a later change was saved.
- The History tab dropped `?commit=` unless it was the full 40-character hash: the 12 characters the pages show open the commit, also one older than the list shows, and a wrong one is said.
- The clone help broke `-c http.sslBackend=openssl` across lines.
- **Files**: after a save refused because the branch changed the same files, taking back those changes and making them again was refused the same way every time (only **Discard all** helped): once no change touches those files, the change set is made on the branch as it is now, and the file list shows it without a reload. The refusal names that commit (`head`).
- The audit log's "gave access" entries name the workspace so it links in Detail, as "took back access" entries do; a grant on a flow names the flow by its title, as the Access tab does.

## 1.0.3 — Steps move again after Undo

Carries Ansible Flow Designer 1.0.3.

### Fixed

- After Undo of a flow's first move or Tidy Up in the pages, steps can be moved again: every move was refused with "overlapping edits".

## 1.0.2 — Actions for everyone, links from NetBox and Zabbix, History, and where a value comes from

Carries Ansible Flow Designer 1.0.2.

### Added

- **Actions**: a launch configuration can be made an action (on its **Settings**, by an administrator or someone with read and write on the workspace): a plain title, a sentence on what it does, the inputs a runner chooses with their own labels, help lines and choices, check or real fixed by the action, and whether Run asks to confirm. Everything else runs with the configuration's values and cannot be changed by a runner.
- "May run this action", given to people or groups on the action: it lets them run that action and follow their runs, and nothing else of the workspace. Operators of the flow and administrators may run actions too; approvals in the flow still apply. The workspace's **Access** tab lists who may run each action, and the audit log records setting, granting and running actions.
- **Actions** in the side menu, for anyone with an action: cards with each action's last run of yours; an action opens a short form with only what it asks, what will happen in words, and **Run**. Someone whose only access is actions lands on Actions and sees only it in the menu.
- A run of an action has a plain progress view at its own address: steps done of how many, by title, who an approval waits for, done or failed with the reason in words and whom to ask, and the values it was asked for. It follows the run live; who may see the run also gets a link to its full page. The form and the progress view work on phones.
- The API: `GET /api/v1/actions`, `GET /api/v1/actions/<id>`, `POST /api/v1/actions/<id>/run`, `GET /api/v1/actions/runs/<run>` (and `/events`), and `/api/v1/launch-configs/<id>/action` with its `/grants`.
- Links to actions from NetBox and Zabbix: `/a/<action>?<input>=<value>` opens a confirm page when the link gives every value the action asks (checked as the form checks them), else the short form with the link's values in and only the rest to fill. A name the action does not ask is refused in plain words. Opening a link never runs anything; an action can be set to run as its link opens (the page starts it and says so). Signing in comes back to the link, with your own access deciding.
- **Copy link for NetBox / Zabbix** on an action's settings: the link with a value per input from the object (NetBox Jinja, Zabbix macros), and what to paste as a NetBox custom link or a Zabbix URL script.
- Signed links for systems with no person (a Zabbix action, a NetBox webhook): a token per action, shown once, that runs that action only, taken only in the `Authorization` header of its run; made and revoked on the action's settings and recorded in the audit log.
- An action can tell NetBox or Zabbix how a run started from their link ended: a journal entry on the NetBox object, or a message on the Zabbix problem, with the link to its progress. New credential kinds **NetBox token** and **Zabbix token** hold the address and token.
- An action's host list can be narrowed to one inventory group.

- Where a value comes from, from the repository: on a flow's page, a run's page, a flow at a commit and while editing a draft, a variable's tooltip and **Details › Data** list every place in the repository that sets the name (the inventory the flow's runs use, `group_vars/` and `host_vars/`, a role's defaults and vars, a playbook's vars files), with its precedence and the one that wins for the host picked in **For host**. A file and line opens the **Files** tab at that line in a new tab. It needs read access to the project's files; secret values are never shown (`POST /api/v1/projects/<id>/vars`).
- The launch form says under each input which steps read it, its default and what it wins over (a step input of the same name, and the repository's definitions of the name).
- The **Files** tab opens a file at a line with `?path=<file>&line=<n>`.
- A run records the value each step's inputs had for each host. On the run's page, a step's **Details › Data** shows **In this run** under each input, with the hosts that had each value or one host's value, and says when it differs from what the flow states; a variable's tooltip and the step's **Run** tab show them too. Secrets are never recorded, long values are cut, and a run keeps 256 KB of values at most. The new setting `AFS_RUN_RECORD_INPUTS` (default `true`) turns it off.
- A project's **History** tab: the commits of a branch, newest first, with author, time and short hash; a filter by words in the message, author, hash or changed files; more on request. A commit opens to the files it changed: flows by their title, to the flow at that commit; every other file to its text at that commit; a file moved is one line, **renamed**, with the path it had (`GET /api/v1/projects/<id>/commits`, `GET /api/v1/projects/<id>/commits/<hash>`).
- A flow's history, from **History** in its page's **More** menu: the commits that changed the flow or its scenarios.
- A flow at a commit (`?commit=<hash>` on its page): the flow as that commit left it, read only, in the Changes lens against the version before, with the commit's author, time and message said once above the canvas, a way back to the current flow (to the project when the flow is gone) and to the flow's history. The hash may be its start, as History shows it; one that names no commit, or a commit without the flow, is said with the same ways on, never the current flow to edit. A commit the project's branch does not have names the branches that do (`GET /api/v1/projects/<id>/flows/commit`).
- Redo while editing a flow in the pages: Ctrl+Y (or Ctrl+Shift+Z) brings back what Ctrl+Z took, one edit at a time, until you make a new edit; it says what came back, and is refused when someone changed the same place since (`POST /api/v1/drafts/<id>/redo`).
- Adding an existing repository as a project reads its address first. When it cannot be read (or has no branch `main`), the form says why at the address and offers **Add anyway** (`POST /api/v1/workspaces/:id/projects/check`).
- While someone has **Save** open on a flow's draft, everyone else in it sees that a save is coming and ends their editing, before it is made.
- On a run's page, a host's row in **Hosts** opens what that host did, step by step (`GET /api/v1/runs/:id/hosts/:host`).
- A schedule whose fire found errors in its flow lists them under **Last**, each a link to its step.
- While editing a flow in the pages, **Save** opens a dialog that lists what the draft changes, place by place, with who changed each, and fills the commit message from it.
- **Bring back** restores a discarded draft, with everyone's edits, for 15 minutes after it was discarded (for whoever discarded it and the others who were in it). While someone asks whether to discard a draft, the others in it see that a discard is coming, and what they are typing goes into the draft first.

### Changed

- The progress view of an action's run opens for whoever started it and whoever may see the flow's runs; someone who may only run the action no longer sees runs others started.
- An action's **What will happen** no longer lists the values the action keeps fixed by their variable names.
- Signing in with your organisation's sign-in comes back to the page asked for with its query.

- The questions the pages ask name their button by what it does (**Delete**, **Revoke**, **Take back**, **Discard**, **Disable**, **Turn email off**) instead of OK. A question whose answer loses something has Cancel focused and a solid red button; opening a question no longer scrolls the page.
- **Take back** on a workspace's Access says what the person keeps (their other grants and those of their groups), and afterwards a note says what was taken back, as **Give** does. **Revoke** on a token leaves a note too.
- A flow's page names the flow by its title in the breadcrumbs (its file in the tooltip), and a draft saved with no message is committed as "Edit <flow title>".
- An existing-image environment speaks of pulls: **Pulls**, "Pull 1 failed", "Not pulled yet". The launch configuration's environment picker says "(could not be pulled)" or "(its build failed)" after a failed try.
- What the flow needs: "any version" instead of `*`, where each need comes from in words, the steps that use a collection by their titles, and a suggested environment name made from the flow's file.
- A person's page names projects by their names in **What they reach**. An AWX credential reads "AWX address …" under **Holds**.
- Words: a webhook or email test that fails reads "Not sent to …. Not reachable: …"; **Turn email off** and **New self-signed** say beside them what they do; "No steps yet: Open the draft to add them" when a draft waits; a branch name with `..`, `//`, a trailing slash or `.lock` is refused with that reason; "Nothing to start from: the repository has no branch …"; the AWX import box with no AWX credential offers **Close**.
- A project's Settings tab tells someone without read and write that they may clone and pull but not push.
- Someone who reaches no project sees a line saying so on **Runs** instead of filters, and **Library** tells only administrators where to make a project a library.
- **Stop** on a real run asks first, naming the run and what stopping does (the step in progress is cut off; a run that waits for approval is not decided any more), as **Launch** and **Run again** do. A check run stops at once.
- A stopped run says when it was stopped, after who stopped it ("Stopped by Dana Whitfield at … during Push baseline"); its output names that person by name, not by login.
- When a run's approval waited and the run is stopped, those its approval asked are told that it no longer waits, and the approval reads "run stopped" (was "cancelled").
- A run whose steps had all ended when **Stop** reached it is recorded as it ended (went well, or failed), not as stopped; its output says the stop came after its steps had ended.
- Credential kinds have one name each on every page and in messages (SSH key, login and password, become password, vault password, git token, container registry, environment variables, AWX token).
- A new schedule's **Cron** starts empty, with an example in it, instead of a cron that looked chosen.
- A launch configuration's header names whom its runs tell, as its Settings tab does.
- On the **Files** tab, **Changes not saved** sits under the files and stays at the window's foot: the first change no longer pushes the editor down.
- **Open Sample Flow…** in an existing project brings the roles the sample's flow runs: **Save** adds them to the repository in the same commit as the flow, so it runs at once. A role the project has already is kept, and the note after the start says which.
- Questions such as "Delete …?" are asked on the page itself, in its own look, instead of the browser's dialog: Escape or **Cancel** says no, and a question that loses something has a red button with **Cancel** focused.
- Saving a flow's draft that changes the flow raises its version by one from the branch's, as a save in VS Code does.
- A project's state badge explains itself on hover, and **cannot be read** says beside git's reason what it means and what to do.
- A mirrored project with no commit says why it has no Files tab or **New flow**, and how to give it its first commit.
- An error the server answers without words (a bare 422, 404, 500…) says what it means and what to do.
- "N of M hosts failed at a step" also says Ansible's exit code and what it means.
- On the **Files** tab, an upload is the file shown next (so **Rename or move** is about it), with its text when it is a text file. An upload moved before **Save** is one change at its new path ("Upload group_vars/all.yml"); an upload deleted before Save is taken back. A file marked for deletion stays in the tree, struck through, with **Keep it**.
- A project started from a sample names the launch configurations it came with, and lists them at once.
- An external project whose repository cannot be read shows **Source** first on its Settings tab. While it has no commit, it offers no git clone and no **Add a launch configuration**.
- A workspace says that administrators add projects, to those who have no **Add project**.
- **Open Sample Flow…** names the roles the project keeps in one sentence.
- **New branch** says at the field when a name is not allowed or taken, without asking the server.
- The audit log says whether a launch or a run again was real or a check, and names the new run of a run again by its number.
- A launch configuration cannot be given an environment that has no image and no build going: the form says why at the field.
- While editing a flow in the pages, who is here and what happened last is one line beside **Save** in the flow's head: someone joining, saving or discarding no longer moves the canvas down, and notes no longer lie over the canvas's toolbar or side panel. The same change made again and again (a burst of typing) is one entry with a count. What a save's clashes, the branch's move and the commit message say is in **Save**'s dialog.
- **Save** is off while a draft changes nothing (no edit yet, or every edit taken back), and Ctrl+S says there is nothing to save. Discard of such a draft asks nothing, and **Stop editing** drops it when nobody else is in it.
- Ctrl+Z and Ctrl+Y say what they took back or brought back (a note's text, a step's fields), not "your last move on the canvas".
- A save with one co-author says "as co-author"; a commit's details on the **History** tab name co-authors without their e-mail addresses.
- The flow's page says "A draft of this flow has unsaved edits by …" for a draft waiting to be saved.
- A launch on which no host would run (no target in the inventory, or a limit that leaves none) asks first, on the launch page and in the canvas's Run dialog. **Run again** of a run that reached no host asks first too, and its question's button names the action (**Run for real**, **Run again anyway**).
- Enter in a field of the launch form launches (asking first where **Launch** asks), instead of **What would run**.
- The launch form says once that another branch or commit needs read and write access, and a host list with its own description is not described twice.
- The audit log names who by their name (the login on hover), says a grant in the pages' words ("read only for group netops on Network team", "operator for Nora Brandt on the flow hello in Hello"), and shows **refused** in the warning colour, not one close to **ok**.
- Taking back a grant records its workspace in the audit log, as giving one does. Deleting a group or a person records each grant it ended as **grant.delete** ("the group was deleted"), and the deletion lists them.
- An existing image's environment speaks of pulls, not builds: **Pulls**, "Pull 1 failed", **pulled**. The launch form's environment picker says "(its pull failed)" or "(its build failed)", and an environment with no image is not offered as the server's default.
- **Add a provider** puts the cursor in the provider's **Name**.
- The flow page's **More** menu works with the keyboard: the first item has the focus when it opens, the arrows, Home and End move, and Escape gives the focus back to **More**.
- Closing **Save**'s dialog with Escape or **Cancel** gives the focus back to where it was (Save, the canvas), not to the page.
- Approvers see what they decide: the Approvals page, the run's page and the request email show the approval's message (or, without one, its step's intent); the email lists the hosts waiting, and the pages say how long it has waited.
- Who launched a run and may not decide its approval reads "You launched this run, so others decide its approvals (only an administrator can change that)" and who decides it, on the pages and on the canvas; the request email to a group they belong to says they do not decide it.
- A run whose approval was rejected or not decided in time is no longer counted or filtered as failed: the Runs page has a **Rejected** filter (`state=rejected`; `state=failed` leaves such runs out), Home counts them as rejected, the flow page's Run panel and its list of runs say rejected, and the output says "(outcome: rejected)".
- A host's own output (its row in **Hosts**) ends with the approval it waited at, how it was decided, and where it ended.
- A task its `failed_when` condition failed says the condition ("Its failed_when condition was true: …") instead of Ansible's "Unknown error"; the step is named without its key.

### Fixed

- A step bound to one of the repository's own roles lists the role's options and required ones from its `meta/argument_specs.yml` in **Binding**, and **About** opens with them, on the flow's and run's pages and while editing. Before, every role read as having no argument_specs and **About** stayed on "Reading…".
- On a phone the folded side panel under the canvas is one row with its label written across, not a tall strip with the label on end.
- The Approvals count in the side menu drops as soon as a run stops waiting (decided, stopped or timed out elsewhere) and on every page opened, not only on reload.
- On a run's page the canvas fits the window under a notice of why the run ended: its zoom controls stay in sight.
- A time on an approval's Run tab names its time zone.
- The output of a run no longer shows generated playbook code under the error of a host stopped at a port with no next step.
- Deleting a flow turns off the schedules that fire it in the same save (the delete question already said so); before, they stayed on, fired once and failed. A move or delete through the **Files** tab or the API does the same.
- A schedule whose flow has errors, or is gone, can be paused, changed and deleted; before, only Delete worked and it kept firing. Turning it on again is refused while the flow cannot run, as adding one is.
- A launch configuration's settings (description, credentials, notifications and the rest) save while its flow has errors or is gone; only launching is refused. Changing it to another flow still needs one that can run.
- A refused change of a launch configuration or schedule lists in the audit log only the fields it asked to change, not every field the form sent.
- Home no longer offers **Launch again** for a configuration whose flow is gone.
- A configuration's **Launch** tab says once that its flow is gone or has errors; **What the flow needs** is not shown while the flow cannot be read.
- Opening a commit of a flow from its **History** no longer keeps the note of the last save or discard ("Saved as …", "The draft is discarded.") above it.
- A read-only token may read the repository's variables (`POST /api/v1/projects/<id>/vars`), as it reads the project's files; it was refused as a write.
- The repository's variables include those written on a host range line of the inventory (`sw-edge-0[1:4] ansible_connection=local`) for each host of the range.
- On a run's page, **For host** lists only the run's hosts, and a variable's tooltip shows **In this run** without a host picked; a flow input a step reads directly shows the value the run was given.
- The launch form names every step that reads an input, not three "and 1 more", and a required input that no step reads says that a run must give it.
- Typing "/" in a file's text on the **Files** tab typed it; it moved the cursor to **Search**, and the rest of the typing went there.
- A host list typed as a JSON list (`["sw-edge-01", "sw-edge-02"]`) runs on those hosts; one that is not valid JSON is refused at its field instead of being launched as a host name.
- Emptying the **Limit** at launch runs without a limit; it kept the configuration's limit.
- The notifications guide no longer says a run's inputs are never in a message: an approval's request email carries them (secrets as `***`).
- The **Find** boxes of **Runs** and **History** are wide enough to show their hint whole.
- A flow's page no longer keeps an old note ("Saved as …", "The draft is discarded.") when you open a commit of the flow or its **History**; the **History** list opens under the flow's line, not between it and the title.
- In a shared draft, a step's binding open on someone else's page no longer writes its old parameters back over a parameter you changed.
- A conflict choice in **Save** is for the values shown: when someone changes the draft while you choose, the save stops and shows the places again with their values now, instead of saving a value you did not see.
- A page no longer calls the draft's "I am here" after the draft was saved or discarded (a 404 and a console error each time).
- Asking a question on a phone no longer scrolls the page behind it.
- On a run's canvas, the last step inside a subflow (Check the upgrade path, Wait for the target version) read "not reached" though its hosts ran it.
- The flow page's Run panel and badge said "went well" for a run that failed without running anything (no host to run on); they say failed, with the reason.
- While a run waits for approval, the flow page's Run panel says "waiting for approval", not "running", and the steps after the approval read "not reached yet", not "waiting".
- A stopped run marks the step it was stopped in as stopped; it read "not reached".
- The flow page's Run panel calls its run list **Run shown** (it lists the newest run too, not only earlier ones) and names the run's hosts, not only how many.
- A run's **Terminal output** shows a host that a rejection, a timeout or any route sent to a failed end with its error alone, without the excerpt of generated code Ansible prints under it (the downloadable output keeps it).
- The delivery log says why a webhook was not reached: connection refused, timed out, the host name not found (DNS), or its certificate (expired, for another name, not trusted). A certificate problem, or a port web requests may not use, is not tried again.
- The **Take back** buttons on the **Access** tab no longer move sideways when a longer grant is added.
- **What ran** marks an image as the server's default by how the run started, not by how its launch configuration reads now; dev runs are marked too.
- The launch form offers the inventory's groups for a flow whose host list is not marked as its targets (the first host list is then the targets).
- Search no longer shows, or opens with Enter, the results of the question typed before while the new one is asked.
- The audit log's **Since** and **Until** stay whole words; they broke inside the word ("Sinc e").
- One long credential name no longer squeezes the credentials list: kinds stay on one line and **Change** and **Delete** side by side in every row.
- A read-only token that tries to open a draft is told it may only read, before any word about the request's form.
- The guide's project table says that branches, pushes and flows need access to the project, not only a sign-in.
- A flow's page with a long file path no longer leaves a lone "/" on a line of the breadcrumb, nor scrolls a little at tablet and laptop widths.
- A page of a project that is not shared with you asks for the workspace's projects once, not twice.

## 1.0.1 — Access you can see, guided first steps, plainer words

Carries Ansible Flow Designer 1.0.1.

### Added

- An administrator can make an execution environment the server's default image: runs whose launch configuration names no environment or image get its newest good image (`AFS_EE_IMAGE` until one is picked, and while the one picked has none). The environments pages say which image is the default, and a run's **What ran** names the image it got (`GET`, `PUT /api/v1/default-environment`).
- **My account** shows your access, workspace by workspace: the level, the flows a grant of your own gives another level on (by title), whether you approve, and whose grants gave it (`GET /api/v1/session/access`, which also names the administrators who give access).
- Giving access says what was given, and the form starts again empty.
- A project's name, description and branch can be changed on its **Settings** tab.
- A one-time schedule shows its **At** in your own time too.
- The credentials list names what uses each credential, with links (for administrators).
- Each approval names who may decide it: its approvers, or the people and groups with approve on the flow or its workspace (`deciders` in the API). The Approvals page shows the run's inputs (secret-looking values as `***`), its workspace and project, and whether it is a real run; the request email carries the inputs too.
- An empty flow edited in the pages starts from what its canvas offers: **Import Ansible Playbooks…** (a playbook of the project's repository), **Import AWX Workflow or Job Template…** (through a new credential kind, `awx`: an address and a token), **Open Sample Flow…** and **Get Started**. Before, only **Add a Step** did anything.
- A project started from a sample comes with a launch configuration of its flow, inputs filled in for the sample's hosts, so **Launch** runs it at once.
- The launch page says how many of the hosts a **Limit** leaves (and warns when it leaves none), and names targets that are not in the inventory.
- Workspace and project pages say what your own access there is.
- An approval shows the hosts waiting at it. The Approvals page lists the approvals decided lately, with who decided and why (`GET /api/v1/approvals?decided=1`).
- A flow's draft can be discarded from the flow page, without opening it. In full screen, **Exit full screen** stays in sight.
- **Help** in the side menu (also at `/help`) lists the user guide's pages and the API reference, and most pages link their part of the guide with **Help** beside the title.
- An empty project's Overview shows how to clone it. The clone help says what to do when git does not trust a self-signed certificate, and anyone can download the certificate in use at `/api/v1/certificate.pem`.
- A refused form says why at the field it is about, which is marked, scrolled to and focused; the words go once that field is changed. Messages use the fields' labels, not internal names or the server's schema wording.
- Forms opened by a button (Give access, Add credential, Change, Add schedule, New flow, Copy the flow, Add project, Add workspace) come into view with the cursor in their first field. **What would run** brings its answer into view.
- Leaving a page with typing not sent in a form (a link, a tab, Back, closing the tab) asks first.
- Credentials are checked before they are sent: the become method (with the usual ones offered), the registry host, the AWX address, the vault id, the private key, and two variables of one name.
- Password fields state the rules (12 characters, 5 different ones, not the login) and check them before sending.
- **Add a provider** shows the redirect address while the key is typed. LDAP filters are typed in a box of several lines.
- An external project whose source cannot be read when it is added opens on Settings, which says why; its repository address can be changed there. **Look at the source now** says what it found.
- Starting a project from a sample or an archive says what its first commit holds, and when it has playbooks, how to make a flow of one.
- Search says it needs at least two characters.
- A run's page lists what it ran with: its inputs (secret ones hidden), the limit, the inventory, the environment and its image, and the credentials by name.
- The launch page says, at the field and before **Launch**, which targets are not in the inventory, when the targets match no host, and how many hosts the limit leaves. A launch with targets the inventory does not have names them first.
- A run names the targets Ansible skipped because the inventory does not have them, also when it went well.
- The Runs page has a **Find** box: words in a flow's or configuration's name, a login, or a run's number (`q` in the API).
- A launch configuration's page names its environment (with its image, or why it has none), its limit and its credentials. The inventory's group buttons say how many hosts each holds.
- A save the branch's changes clash with lists each place with the draft's value and the branch's; you pick which to keep at each and **Save with these**.
- After a save, the page says the commit (a link to the flow at it) and the co-authors. The Branches tab's pushes name the person, say how each came (git push, draft saved, files changed, branch, project started) and show the new commit's message.
- Full screen has a **Save** while editing a draft.
- The draft bar's line of what the others did says what each edit was ("removed Ping", "changed Backup (timeout)", "changed the flow's goal"); **N earlier** lists the ones before.
- The server shows its own user guide, as it is for its version, at `/help/guide/`: it works without internet. **Help**, the **Help** links beside page titles, the not-found pages and the certificate hint open it; a link in it that leaves the server says it opens GitHub.
- **Get Started** on an empty canvas opens a new guide page, **Your first flow**: a flow made in the pages, step by step, from New flow to a launch.
- An empty project the server hosts has its **Files** tab from the start: upload your playbooks (or a zip of the folder) or write new files before the first flow, then make a **New flow** and start it from one. Its Overview says so.
- Ctrl+S (Cmd+S) saves a flow's draft while you edit it, on the page and inside the canvas. On other pages it submits the form you are typing in (not one that deletes); it no longer opens the browser's Save page dialog.

### Changed

- A run that ends with only Ansible's exit code says what the code means, with Ansible's last error line (which names the file or the host) when there is one, on the run page, in mails and in the API. A run whose failed hosts could only not be reached names them.
- Deleting a project, a workspace, a flow, an execution environment or a launch configuration sits in one red-bordered box, apart from the other settings, in both themes.
- The setup code line in the server's log names the address to open: the setup page under the public address (or the address the server listens on), with the code filled in.
- An execution environment's **Save the spec** and **Build** sit together at the bottom of its spec and stay in sight while the spec is long.
- Access levels are said in words everywhere in the pages (read only, operator, read and write, approver), not as ro or rw. Every tab of a project says your access, including a grant on one of its flows ("read only; operator on Hello, Ansible").
- The Access tab names flows by their titles and projects by their names, in the grants, in **Who can do what** and in the question before taking a grant back; groups are marked as groups in **Who**, and **Through** says "group ops, their own grant".
- A run, a flow, a launch configuration or a project that is not there, or not shared with you, shows one page: what was looked for, a way back to a page you can open (no links to pages you cannot), and the administrators who give access. A project missing from a workspace you have a level on is said not to exist.
- Who cannot launch is no longer told that runs start from a launch configuration. Who has no workspace yet is told which administrators to ask, and the side menu has no empty **Workspaces** heading.
- The disabled **Branch** and **Or a commit** fields of the launch page say why they cannot be changed.
- A token's **Reaches** column names the workspace, as the form does.
- **Upload a folder (zip)** no longer replaces files that are there without asking: Save lists them and **Replace them and save** saves. Over the API an `unpack` that would replace files is refused unless it says `replace: true`.
- **Discard all** on the Files tab asks first.
- Deleting a flow turns off the schedules that would fire it, and says so. A schedule whose flow is gone is turned off at its next fire instead of failing every time.
- A variable of a credential with no value is refused.
- A launch configuration tells of its runs only people and groups with access to the flow: saving one that names someone without access is refused and says who, and someone whose access was taken back later is no longer told. The same goes for the people an approval in a flow names to ask or to tell.
- The audit log names the token an action was done with, beside where it came from, and an entry of a token made says what it reaches.
- A read-only token is refused as such at once, before what it sent is checked.
- A run that failed because its approval was rejected (or nobody decided in time) reads as **rejected** (or **not decided in time**) in the run lists and on its page, and its hosts as ended at the rejection's step, not failed.
- Approvals, their emails and the run's notice name people by their names, not their logins. The run page's breadcrumb names the project by its name.
- **Approve…** and **Reject…** name the step the hosts go to, keep your comment in sight while they ask, and **Keep waiting** no longer looks like Reject. The decision email says who decided without a stray comma and names the step the hosts go to.
- Refusing someone who launched the run says the workspace can allow it on its Access page.
- The audit log names a run by its flow and number on every entry, and a refused decision names the approval by its title.
- Emails sent from a bare address carry the name Ansible Flow Server.
- A pinned commit (launch configurations, schedules, a launch) can be given as the pages show it (12 digits) or in full.
- Keys made from a name keep accented letters as their plain letter (Ünïcödé: unicode) and a long name is cut between words.
- A cron that cannot be read says which part is out of range and what it takes; a time-zone problem is said at the time zone.
- A file saved on the Files page without a message is committed with the words the Message field showed, and the note after it counts the changes.
- **Add a launch configuration** on a project without flows says so instead of offering an empty list.
- **Delete the environment** cannot be clicked while launch configurations use it, and says why beside it.
- **Add workspace** and **Add project** make the key from the name as you type it (lower case, other characters as dashes); a key you type yourself stays. The same for a new directory or sign-in provider.
- **Approve** and **Reject** ask once more and say where the hosts go; rejecting needs a comment. The Approvals page says what you just decided, the sidebar count goes down at once, and every approval says who may decide it. The audit log keeps the approval's name and the comment.
- A real launch, disabling a person and **Administrators only** for passwords ask first. Password sign-in cannot be limited to administrators while no sign-in provider or directory is enabled.
- A disabled person who types the right password is told the account is disabled, not that the password is wrong.
- **Save** and **Discard** of a flow's draft name who else is editing it before they go ahead. **Save** takes in what everyone in the draft is still typing: the others' pages send it first. The latest change by someone else shows on one line, so the canvas no longer moves down. A draft nobody changed is not shown as unsaved edits, and is dropped when you stop editing it.
- The notification recipients a launch configuration offers are the people and groups of its workspace (administrators still see everyone).
- Something you may not see gets the same "No such …" answer as something that does not exist.
- Ctrl+Z in a draft says which step it took back. While a draft is edited it has no Run buttons (runs use saved flows).
- **Save as Launch Configuration** in the canvas's launch dialog is offered only to those who may add one. Empty lists say who adds things, someone without access to any workspace is told to ask an administrator, and fields that cannot be used look it.
- The Access tab names people by their names and flows by theirs; taking access back names the flow.
- One set of words for runs: a run is "flow #number" on its page, in lists and in emails; its state reads "went well" and "stopped" everywhere, said once in its header; emails name the workspace and project by name. People who launched runs are shown by name. The mode choice says what **Check** and **Real** do, a flow shown and not edited is "read only", a decided approval no longer says "Waiting since", and why a host stopped names the step by its title, not its key.
- A page that is not there, or not shared with you, says what was looked for ("The project edge in network") with the way back, not the address's last part as its title. **Copy** says when it could not copy and selects the text instead.
- The audit log names environments, schedules, sign-in providers and directories, not their ids; access grants name the workspace or flow they are on. A group's entry says who was added and who left, a person not added is named by the login tried with the reason, and a change lists only the fields whose values changed. **About** filters by every kind, access grants and approvals among them, and the detail column wraps within the page.
- **New flow** puts the file in a folder of its own, `flows/<key>/<key>.flow.yaml`, as the samples do; a copy of such a flow gets a folder too.
- Breadcrumbs name the workspace ("Network team"), not its key.
- Home says when a run of yours waits for someone else's approval. A runs list emptied by its filters offers **Show all runs**.
- **Add a provider** sits at the head of the Providers section, as **Add a directory** does at its own.
- Notes about a draft (the branch moved, a save's clashes) lie over the top of the canvas, and the line of what the others did is there from the start: the canvas no longer moves down while you edit.
- Discarding a draft asks the same question on the flow's page and in the editor, naming whose unsaved edits go.
- The Run tab of a flow being edited says runs use the saved flow (save, then launch), not AWX or the local environment.
- "Reading the hosts from the inventory…" shows only when reading takes a while, and no longer stays over the launch dialog.
- **New configuration…** from the canvas's Run goes back to the flow once the configuration is saved.
- Every page has the same width and right edge as the top bar: the flow page, the Files tab, a run's page (its side panel too) and the not-found box no longer reach further. On a very wide screen every page widens alike.
- On a phone, tables show each row as a card, each value named by its column, with the row's buttons under it: Take back, Launch, Revoke, Change and Delete no longer cover other columns.
- Breadcrumbs name the project, not its key.
- A button that cannot be pressed looks it: faded, unfilled, with a dashed edge.
- A field cut at its length (a pasted name of more than 100 characters) says so under it.
- The canvas on the server's pages tells a run in the pages' words: **Run a Check** (not **Run as Skeleton**), "check run", "went well", "failed" and "stopped" (no exit code, no "Run interrupted"), "1 host", and the earlier runs with the time and its zone. A stopped run's status is "stopped", with who stopped it as its **Why**.
- Search names workspaces and projects by name, not by key, and says a run's state as the run pages do ("went well", "stopped").
- Breadcrumbs name the project, schedules name their owner, and launch configurations name their flow, by name (the key, login or file on hover).
- The audit log's **Who** finds part of a login or a name, in any case, and a refused sign-in by the login typed; the filters are kept in the address, so a reload or a shared link shows the same entries. A login stays on one line, and a refused sign-in says the login was typed, not signed in. A request the server turned down (a field that is not right, a login already taken) is **refused**, as a missing access is; **failed** is for what the server could not do.
- The audit log's entry for a changed credential lists only the fields whose values changed (and `secret` when a new secret was given).
- Deleting a person or a group says so on the list it leads back to. A person's groups link to their pages; a group's page calls its grants **Access this group gives**.
- **Send no email** is now **Turn email off**, says on hover that nobody gets email until a mail server is saved again, and asks first in those words.
- A new file made on the Files page is "Add <file>" in the change list and in the commit message, not "Edit".
- A flow with no steps is "no steps yet" in the project's list (not "no findings"), and its page says to Edit to add them.
- An image environment with no image yet says "pull it" (not "build it"), and the launch configuration form says "(not pulled yet)"; the environments list says "1 launch configuration" as the environment's page does.
- A registry host typed as an address (`https://registry.example.net:5000/`) is taken as its host and port. The AWX address error says http:// is accepted too. An email address that is not one is said plainly.
- A schedule's true-or-false input is picked from a list, as on the launch form.
- A flow with no steps yet offers **Edit** as the main button to who may edit it.
- "The flow has N errors" names them (the step and what is wrong, a few, then how many more), and the launch page lists each as a link that opens the flow with that step selected (for editing, when you may edit it).
- Editing a flow in the pages leaves the canvas right under its head: **Save**, **Stop editing** and **Discard** sit beside the title, **Save** asks for the commit message, the draft's commit is behind **i** beside Full screen, and the line about the others shows only when someone else (or another tab of yours) is in the draft.

### Fixed

- **Add a collection** on an execution environment no longer offers collections already in the spec; one removed is offered again.
- A flow that is not there no longer shows an empty white canvas in the dark theme nor offers to copy or delete it; it links back to its project.
- Pressing Delete on a flow's canvas when it is shown read only says so, instead of nothing happening.
- A page for something that is not there asks the server once: no repeated failing requests, and a run's page no longer asks for the events of a run that is not there.
- A flow started from a sample keeps its own version and owner; before, it took the sample's (version 3, owner netops).
- The note after starting a flow from a playbook or sample counts the steps as **Readiness** does, on every level.
- Ctrl+Z after starting a flow from a sample or a playbook says what it took back in one line ("Took back the import of site.yml (28 steps)"), and a change inside a subflow is named by its step, not "a step".
- A step bound to a role the project does not have is shown with a warning and as specified, not implemented, in the flow editor and the flow page.
- **Add a directory** on the sign-in settings puts the focus on the form's first field.
- On a laptop (1024 px wide, or 1280 x 720 with the side menu) a flow's canvas keeps the window's height: the designer's side panel stays beside it, folded to a strip until a step is selected, instead of going under the canvas. Only on a phone does it go under.
- The canvas opens with the whole flow in view, notes included, at every width and in the editor; a sample opened in the editor is fitted again, and a new note is brought into view. The open fail port question names its step in full and wraps on a narrow window.
- After a step is clicked on a run's page, the mouse wheel scrolls the page again; a click on the empty canvas still lets it zoom.
- On a run's canvas a step the run did not reach no longer shows a check beside "not reached", and wires no host took have no "0 hosts" label. Notes read clearly on a flow's page when no run is shown.
- The **Import…** and **Open Sample Flow…** pickers dim the canvas behind them (a click there closes them), and the AWX picker takes the focus.
- Leaving a launch configuration's Settings, the launch page or a new launch configuration with changes not saved asks first; switching between a configuration's own tabs keeps the launch form's typing and does not ask. Typing in **Send a test** of Notifications no longer asks.
- Pending uploads show each file's own size.
- The note of the last save on the Files tab goes once a new change starts.
- A field's problem no longer pushes the other fields of a credential's variable row or of a collection row out of line. The private key's problem marks the key box, not the file chooser.
- A credential name that is taken, an empty token or password, and a schedule's missing input are said at their field, not as a banner or the browser's tooltip. A schedule's input hint says when there is no start value.
- A schedule with no commit of its own says it runs the configuration's pinned commit when the configuration has one, not the newest commit.
- A wrong time zone and a wrong cron are both said at once, and checking them as they are typed no longer logs errors in the browser's console. The cron's hint no longer repeats a wrong zone.
- An operator who opens the address of a new launch configuration is told it needs rw, instead of a form refused at Add.
- On an external project's Settings, the reason its source cannot be read is said once, under Source.
- Deleting a project with a run going says to stop the run, as the pages do.
- A rejection without a comment is refused by the server, whatever asks for it (the canvas, the API, an agent), not only by the pages.
- The Approvals count in the side menu follows a decision made on the canvas, and what the Approvals page shows, at once.
- The hosts of a run waiting at an approval read as waiting for a decision, not in progress.
- The home page accounts for every run of the day (those going and stopped too), and says whose decision your waiting run needs.
- On a run's page the canvas fits the window beside a long side panel: the whole flow and its zoom controls are in sight.
- A comment is typed in the page's font, not in monospace.
- **Run again** on a real run asks first, as a real launch does, and says which inputs it reuses; the page no longer asks for the new run's view before it has started.
- A run stopped while it waited for approval no longer shows the approval waiting and the later steps waiting on the canvas: the step it stopped at reads stopped, the rest not reached. A stopped run says who stopped it and during which step, its output ends with that, and its header says how long it went.
- A failed run says how many hosts failed and at which step, not Ansible's exit code. A run that reached no host says which targets or limit left none, not Ansible's own error.
- Home counts stopped runs and runs still going in the day's total, and the runs that wait for a decision are a link to them.
- The flow page says that runs use the branch, not the unsaved edits of a draft. **Latest runs** follows a queued run sooner, so it does not say queued while the canvas shows it running. A run that was stopped, failed or lost says so in the canvas's run list instead of "did not finish" (with a designer after 1.0.1-rc.7).
- A launch configuration whose flow was deleted is marked on the project's page and offers no **Launch…**; its page says so. A deleted flow's page says it is gone and offers no launch. Deleting a flow names the schedules that would then fail.
- A step where hosts failed in the run shown no longer has a green check beside "1 failed" (with a designer after 1.0.1-rc.7).
- Disabled fields (Branch and Commit for an operator) look disabled.
- The page for adding or changing a launch configuration says what saving checks: an environment still building and the hosts are checked at launch.
- An empty flow's **Get Started** opens the guide's part on building a flow in the pages. The pickers of **Import …** and **Open Sample Flow…** take the focus when they open and close with Escape. A sample opened in a project that lacks its roles says which roles to copy.
- A flow's page shows its newest run on the canvas, as **Latest runs** above it lists it; before, the Run panel said there was no run. A run the canvas launches, or one that ends while shown, updates **Latest runs** and the canvas's run list, and a run that is still going is listed as running, not "did not finish". The Run panel names a run of the server as one, with its number, not as a local run (with designer 1.0.1-rc.7).
- Every time on the pages names its time zone (yours), in one format: search results showed runs in UTC, other pages in local time without saying so.
- Schedules: the **At** of a one-time schedule is in the schedule's **Time zone**, as its hint now says (before, it was in the browser's zone whatever the field said). The cron and **At** hints name the zone they are read in, and the next times are shown in your time zone, named.
- Schedules fire at their time; before, up to half a minute late. The Schedules tab follows fires while it is open: **Next** moves on, and **Last** shows the run it launched as it stands now (went well, failed), not "queued".
- The Branches tab counts and lists the branch a project's start made, with no reload.
- **Last used** of access tokens follows a token's use elsewhere when you come back to the page, and every half minute while it is open.
- A run is named the same everywhere: its flow and #number (the run page, its breadcrumb, search, the home page).
- **What the flow needs** says that a configuration without an environment runs on the server's default image, as **What would run** does.
- **Upload files** with several files picked at once keeps every file, not only the last.
- A new file or a rename onto a path outside the project (`../`) or onto a file that is there is refused when typed, not at **Save**, and no longer hides that file.
- **Copy the flow** says what is wrong with the file (outside the project, not `.flow.yaml`, already there) and offers a name that is free, instead of "Something went wrong".
- A file deleted but not saved yet is said to be marked for deletion, not missing. **New file** puts the cursor in the new file's editor, and the editor is a labelled text box for screen readers.
- A schedule's cron problem is said once, not three times.

- On a phone the breadcrumb is on a line of its own above the search box; it was squeezed to one letter per line. All of a project's tabs show, wrapped.
- In a narrow window (a phone, a tablet, a laptop with the menu) a flow's side panel goes under the canvas, so the canvas keeps the width; it was left a few pixels, and about 200 in edit mode at 1024 px.
- Tables fit the page: long names, user names, paths and audit details wrap instead of pushing **Launch**, **Change**, **Delete** and **Revoke** out of sight. On a phone a row's buttons stay at the right edge, and a table that still scrolls sideways shows a shade on the side that has more.
- The runs' project filter no longer grows to the longest project name and makes the page scroll sideways.
- Every page has one frame: the breadcrumb, the search box and the page's title start at the same edge on a run's page, a flow's page and the Files tab, and the search box no longer moves between them. On a phone the search box lines up with the page.
- Terminal output keeps its columns (PLAY RECAP): long lines scroll sideways in their box instead of breaking.
- On a phone the search's results line up their titles.
- The launch form no longer moves while it loads (the inventory's groups take their place from the start), and **Another branch or commit, a limit** comes before the mode and **Launch**, so a limit is seen before launching.
- **Limit** is applied: a run limited to some hosts runs on those only. Before, it ran on every host it targeted.
- **Stop** stops a running run at once, and a run asked to stop never ends as succeeded; its hosts show as stopped.
- A run that reached no host (none of its targets is in the inventory) fails, saying so, rather than "went well".
- A run whose image could not be pulled says why, not only "The run produced no events". An image environment whose pulls all failed is refused at launch, and its page no longer says runs get an earlier build.
- A run that fails after an approval was rejected says who rejected it and why, not Ansible's exit code; the email about a rejection no longer says "The run goes on."
- While a run goes on after an approval, the steps before it keep their results on the canvas.
- **Open in Text Editor** on a run's or flow's canvas opens the flow's file on the project's Files tab.
- The launch page of a configuration whose flow was deleted says why it cannot launch, not "The server answered 422"; a missing flow's page offers no **Edit** or new configuration.
- Saves of a flow's draft are listed among the pushes through the server. After **Copy the flow**, the copy's page closes the form and shows the new commit. The notice of what a flow was imported from goes once the import is taken back.
- **Delete the flow** cannot be sent twice; signing out leaves the address of the last page; the token form starts from its defaults; a credential that launch configurations use cannot be deleted; deleting an environment returns to Environments.
- A project started from the **Edge baseline** sample runs: its steps use the roles the sample brings. Before, its first run failed with "the role netops.baseline.push_ntp_aaa was not found", and Push baseline showed as an empty subflow. A project made from it before keeps that flow; start a new one, or copy the sample's flow over it.
- After going to another page, the keyboard focus is on the new page's title, not at the top of the document. Esc in the search field empties it and leaves the cursor there; `/` and Ctrl+K open the search while the flow canvas has the focus too. Esc closes the phone menu, whose button says **Close menu** while it is open.
- Screen readers hear which schedule a **Change**, **Pause** or **Delete** button is for.
- The sign-in page no longer logs an error in the browser's console, and its card no longer shows the picture through it.
- Small layout fixes: the dot of a status line sits outside the "active" badge; the "Added …" note goes when you switch tabs; **Launch…** and a branch's buttons line up at the right of their rows; tabs keep their width when opened; unchosen radio buttons show in the dark theme; file choosers follow the theme; a flow's long name is shortened on one line beside its buttons; a run's title lines up with its breadcrumbs; gaps under hints and fact lists; **Replace the certificate** is ruled off from the history; a sent test message is shown in green; the delivery log no longer repeats an address; collections found have no list bullets.
- Two runs of different projects that started in the same second could not both run: the second failed with "The run produced no events" (its container's name was taken). Each run's container now has a name of its own.
- A save in one tab now takes in what the same person is still typing in another tab of the draft (a background tab too); before, that typing was lost. The save waits only until each page has sent its typing. A page whose typing could not be sent says so.
- After **Save with the draft's side** (now: per place), the flow's page shows the new commit at once, not the one shown before editing.
- Your own push to the branch while you edit is "You changed this flow", not your name and "theirs"; your own save made in another tab says "You saved the draft".
- Ctrl+Z with nothing to undo, and a save that clashes with the branch, no longer log errors in the browser's console.
- A status line that wraps (a project's, a launch configuration's) no longer starts a line with a dot.
- A long credential name on a launch configuration's form wraps, instead of making the page scroll sideways.
- The Files tab no longer makes the window scroll by a few pixels; after deleting the picked file or folder and saving, the pane no longer says it is not there.
- The Help page's descriptions line up in every section; the side menu's **Workspaces** link is as easy to hit as the others.
- A field with a problem keeps its red mark while it has the focus.
- A flow just made with **New flow** (the first of a project too) opens for editing again; it sometimes opened read only, showing "No steps yet".

## 1.0.0 — First release

The first release of Ansible Flow Server, with Ansible Flow Designer 1.0: it reads and runs the
flows of designer 1.x. The image is `ghcr.io/chistokhinsv/ansible-flow-server` and
`chistokhinsv/ansible-flow-server` on Docker Hub; the Ansible collection `chistokhinsv.ansible_flow`
has the server's version from now on.

### Added

- A user guide in [docs/guide](docs/guide/README.md), with screenshots and a walkthrough of a first project (a workspace, a project from a sample, a launch and an approval); the README is a short introduction with a quick start.
- Release candidates: each version is tested by hand as a candidate (`X.Y.Z-rc.N`, a GitHub pre-release and an image tagged with its exact version) before it is released. See [RELEASING.md](RELEASING.md).
- What a run gives back: a flow's outputs (set in the designer) are kept with each run, per host, shown on the run's page under Outputs, and returned to a flow that launched it (the Ansible collection's `run` and `run_info`), over the API (the run's view) and over MCP (`run_status`).
- Every run has the Ansible collection `chistokhinsv.ansible_flow` and the server's address with a token of the run (acting as whoever launched it, deciding no approval, ending with the run), so a flow can launch another flow, wait for it or stop it with no settings. `AFS_RUN_URL` sets the address runs use and `AFS_RUN_VERIFY_TLS` whether they check the certificate. The collection can also stop a run and run one again.
- An Ansible collection, `chistokhinsv.ansible_flow` on Ansible Galaxy: launch runs and wait for them, read runs, decide approvals, and keep workspaces, projects, launch configurations, credentials, schedules and grants as code. See [Ansible collection](docs/guide/collection.md).
- Lists of runs are columns: state first, then the run, its launch configuration, mode, who started it, when, and the commit, so a list can be read down a column. On a phone or in a narrow pane a run is two lines.
- Pages to work on use the width of the screen. An execution environment shows what runs get now beside a wide spec: collections are a table of names and versions with one line to find or add one, Python and Debian packages are side by side, the base image and certificate authorities are folded, and Delete is the last section. A project's Files is one of its tabs: a bar with the branch and what adds files, the tree, and the file beside it as tall as the window; the README or the first file is open when you come. A launch configuration's settings are rows of two fields with one chooser for the execution environment (the server's default, an environment, or an image by name).
- The runs list has a Mine choice and, for a chosen project, a choice of one of its launch configurations; both are kept in the address. A launch configuration's Runs tab lists all of its runs, older ones a page at a time. A project's Overview says how each flow's last run went, with a link to the run. Over the API, runs are filtered by launch configuration (`config`) and by who asked for them (`by`), and paging no longer skips runs made at the same moment; launch configurations and a project's flows say their newest run (`lastRun`); administrators read what one person reaches (`GET /users/:id/access`) and where a group is named (`GET /groups/:id/grants`) in one request. Agents get the same in `run_list` and `launch_config_list`. See [Runs](docs/guide/runs.md).
- The pages are arranged by what people do on them; long pages are split into tabs, each with its own address. A workspace has Projects, Execution environments, Credentials and Access (who can do what comes first). A project shows its state in one line and has Overview (launch configurations with their last run and a Launch button, flows, the newest runs), Runs, Files, Branches and Settings. A launch configuration has Launch (the form and the button on top), Runs, Schedules and Settings. A flow's page links to its launch configurations and newest runs, and Home lists the configurations you launched lately. A run's page leads through its workspace, project and launch configuration, shows the hosts with a problem first and has a button to its output; the runs list filters by project and loads older runs. The administration's pages are in the side menu: People and Groups are tabs with adding behind a button, a person's page shows what they reach in each workspace, the certificate page shows the certificate and its history before the ways to replace it, Notifications opens on the delivery log, and My account has Profile and Access tokens. See [The web pages](docs/guide/web-pages.md).
- Every page now has the new look: workspaces, projects and the administration's pages are rows divided by thin lines; runs are rows with their state in words and are filtered with a row of choices; approvals waiting for you are each a tinted box with the decision in it, others' are rows with why not; forms being filled in sit on a quiet surface. See [The web pages](docs/guide/web-pages.md).
- A new look for the pages: dark by default with a light theme beside it (the theme button goes dark, light, as the device), calm flat sections, and colour only where something needs you. A side menu replaces the top bar, with the count of approvals waiting for you and your workspaces. Sign-in is a card over a picture of a flow. A new Home says how the day went, lists the approvals waiting for you, the latest runs and the workspaces; the workspaces list moved to `/workspaces`. A run's page shows the run on its canvas with, beside it, the approval that waits, its hosts with problems first, and why a host failed. See [The web pages](docs/guide/web-pages.md).
- A flow library: an administrator makes a project a library, and its flows' subflows are offered to every project (to people who may read the library's workspace) on a new Library page and in **Insert Shared Subflow…** while editing a flow in the pages. A copy is pinned to the library flow's version and commit; a flow's page lists its library copies and which are behind, with **Update** while its draft is edited. The same over the API. See [Flow library](docs/guide/web-pages.md#flow-library).
- A project's files in the pages: **Files of the project** shows the tree of a branch; read and download any file, edit text files with highlighting, add, upload (also a folder as zip), move and delete files and folders. The changes are kept until **Save**, one commit on the branch by you; it goes on top of a branch that moved, and is refused with the files listed when the branch changed the same files. The same over the API. See [Files of a project](docs/guide/web-pages.md#files-of-a-project).
- Runs find the repository's own modules (`library/` with `module_utils/`), plugins (`filter_plugins/`, `lookup_plugins/`, `test_plugins/`, `action_plugins/`), the callbacks its `ansible.cfg` enables, and `group_vars/` and `host_vars/` at the repository root, as runs from VS Code do; a relative file a step reads is the repository's. See [Runs](docs/guide/runs.md).
- The server certificate's private keys are kept sealed with the master key in the data folder, so a copy of the folder without the master key does not give them away. Keys kept plain by an older version are sealed at the next start, and `secrets rotate` seals them again. Keep the master key outside the data folder for this to help. See [HTTPS and the certificate](docs/guide/certificates.md).
- Push hooks from GitHub: the hook's token is GitHub's webhook secret, and the server checks GitHub's signature of each call. A project's page has a **Push hook** section to set one up (the address and token shown once, with how to enter them at GitHub, GitLab and Gitea), make a new token or remove it. See [Workspaces and projects](docs/guide/workspaces-and-projects.md).
- A project's source over SSH signs in with an SSH key from the workspace's credentials, with or without a passphrase, for reading it and for passing pushes on. SSH host keys are trusted on first use and kept in the data folder; the project's page shows the fingerprint, and a host that shows another key later stops the project until an administrator accepts the new key. See [Credentials and the master key](docs/guide/credentials.md).
- Manage a project's branches on its page and over the API: each with its newest commit and the commits not on the project's branch; make one from a branch or a commit, delete one, and (administrators) make another the branch that runs. For a project with a source the change is made at the source. The branch that runs and branches launch configurations use are not deleted, and a branch with unmerged commits is deleted only when you confirm. See [Branches](docs/guide/workspaces-and-projects.md#branches).
- Start a project the server hosts from a sample project (Hello, Edge baseline, Firewall upgrade) or from an archive of your files (zip or tar.gz), when adding it or on its page while it is empty; the same over the API. Archives are checked before anything is committed: no paths outside the project, no links, no `.git` folder, at most `AFS_ARCHIVE_MAX_MB` unpacked. See [Starting a hosted project from a sample or an archive](docs/guide/workspaces-and-projects.md#starting-a-hosted-project-from-a-sample-or-an-archive).
- Install a server certificate from a PFX (PKCS#12) file: `cert install <file.pfx> --passphrase-file <file>`, a PFX upload with its passphrase on the Server certificate page, and the same over the API. The certificate, its chain and its key go through the usual checks; the passphrase is never an argument or a log line and is kept nowhere. See [HTTPS and the certificate](docs/guide/certificates.md).
- Edit flows in the pages, together: **Edit** on a flow's page opens the designer in full. Everyone editing one flow edits one shared draft and sees the others' changes at once, with who is here and what they changed; Ctrl+Z takes back your own last edit; **Save** makes one commit on the branch with everyone who edited as co-authors (merged step by step when the branch moved, conflicts listed); **Discard** drops the draft. Binding a step searches the module catalog read from the flow's execution environment image. See [Editing flows in the pages](docs/guide/web-pages.md#editing-flows-in-the-pages).
- When someone changes a flow you have open, a bar on the canvas says who and how much, with Show changes (the Changes lens against the version you had) and Update. The Changes lens compares with any earlier commit of the flow, and a project's page lists the flows changed while it is open. The same over the API: a project's event stream, the changes between two commits, and a flow's history. See [The web pages](docs/guide/web-pages.md).
- Sign in with a directory (LDAP, Active Directory): people type their directory login and password in the usual form. Administrators add directories on the Sign-in page from an Active Directory or OpenLDAP preset, map the directory's groups (nested AD groups too) to server groups or administrator, and test a login. A sync on a timer disables people who left the directory or were disabled in Active Directory, and their open sessions stop at once; a directory that does not answer disables nobody. See [People, groups and sign-in](docs/guide/people-and-sign-in.md).
- Sign in with your organisation (OIDC: Keycloak, Entra ID, Google and others): administrators add providers on the new Sign-in page, with what the provider's groups are here (server groups or administrator). People are made at their first sign-in; their groups follow the provider at each sign-in, while what was set here by hand stays. Passwords can be kept for administrators only. See [People, groups and sign-in](docs/guide/people-and-sign-in.md).
- Operations: `/metrics` for Prometheus (runs by state, queue depth, run and build durations, approvals waiting, notification deliveries, certificate expiry, requests), behind `AFS_METRICS_TOKEN`; `/readyz` says ready, degraded or unavailable check by check (database, data folder, disk space, container engine); `backup` and `restore` commands that take everything the server keeps while it runs and restore it into SQLite or PostgreSQL; an upgrade guide. See [Operations](docs/guide/operations.md).
- Install as a Linux service: a bundle per architecture (x64, arm64) with the server and Node.js on each release, and `install.sh`, which installs, upgrades (settings and data kept) and removes it as a systemd service. Runs use rootless podman as a service user of their own, or docker. SELinux systems are set up for it. A command line, `ansible-flow-server`, manages users, certificates and secrets. See [Install as a Linux service](docs/guide/install.md#install-as-a-linux-service).
- Run with docker compose: the server image (GitHub's registry and Docker Hub, amd64 and arm64, published for each release), a compose file with SQLite by default and a PostgreSQL profile, and an `.env` example. Runs start as sibling containers through the engine's socket; the data may be any volume, since the server finds where the engine has it (or `AFS_ENGINE_DATA_DIR` says). See [Run with docker compose](docs/guide/install.md#run-with-docker-compose).
- The server speaks HTTPS itself. At first start it makes a self-signed certificate; the `cert` commands request a certificate from your authority, install one, roll back, or make a new self-signed one, and the server uses a new certificate without a restart. Behind a proxy that does HTTPS, set `AFS_TLS=off`. See [HTTPS and the certificate](docs/guide/certificates.md).
- A Server certificate page for administrators, and the same actions over the API: the certificate in use with its days left, a request made and downloaded for your certificate authority, the signed certificate installed (or replaced with a certificate and key), a new self-signed one, a rollback, the history. A refused certificate is shown with every reason. Administrators see a banner on every page while the certificate has 30 days or fewer left.
- Settings from the environment or a `.env` file; SQLite by default, or PostgreSQL with `AFS_DATABASE_URL`. See [Configuration](docs/guide/configuration.md).
- People and groups, with sign-in by password. The first administrator is made with a setup code from the server's log, or with `user add --admin` on the server's machine. See [People, groups and sign-in](docs/guide/people-and-sign-in.md).
  - After five wrong passwords for a login in fifteen minutes, sign-in for it waits.
  - The `user` commands set a password, enable, disable and make administrators when nobody can sign in.
- Personal access tokens for programs (git, scripts, the VS Code extension): sent as a bearer token or as the password of a git sign-in. A token can be read-only, expires (90 days unless set), and cannot make tokens or set passwords. See [Access tokens](docs/guide/people-and-sign-in.md#access-tokens).
- Workspaces and projects. A project is a git repository: one the server keeps, or an existing one the server mirrors and looks at on a timer, on request, or when the git host calls the project's push hook. See [Workspaces and projects](docs/guide/workspaces-and-projects.md).
- Every project can be cloned, fetched and pushed through the server, signed in with an access token. A push to a project with an external repository is passed on to it and accepted only if that repository accepts it. The project's branch cannot be deleted or rewritten through the server. Who pushed what is listed per project.
- Web pages at the server's address: first-run setup, sign-in, workspaces, projects with their state, branches, flows and pushes, and your access tokens. Light and dark, at phone width too. See [The web pages](docs/guide/web-pages.md).
- Pages for people and groups, for administrators: add people, administrators and service accounts; change their profile, make or unmake administrators, disable, set a password, see and revoke tokens (and make them for a service account), delete; add, rename and delete groups, set their email address, webhook and members. See [The web pages](docs/guide/web-pages.md).
- A project's flows are listed with their errors and warnings, and a flow opens on the designer's canvas, read-only.
- Run on a flow's canvas opens the designer's launch dialog over one of the flow's launch configurations: its start values, the inventory's groups, and the hosts the targets match, counted again as you type; Run launches it and shows the run on the canvas.
- A launch configuration's page shows the hosts a launch would touch, read from the inventory in the launch's image: how many, which names the inventory does not have, and what looks like production. Also over the API: `POST /api/v1/launch-configs/:id/facts`. See [Launch configurations](docs/guide/launch-configurations.md).
- Credentials kept encrypted with a master key outside the database: SSH keys, logins, become passwords, vault passwords, git tokens, registry sign-ins and environment variables. A secret goes in and is never shown again. `secrets status` and `secrets rotate` manage the key; rotating seals again every secret the server keeps, runs' inputs included. See [Credentials and the master key](docs/guide/credentials.md).
- Runs use SSH keys with a passphrase: the key is unlocked into an ssh-agent inside the run, and a wrong passphrase fails the run with a clear reason. A registry credential signs in to the image's registry and pulls a private image before the run, without touching the engine's own sign-ins.
- A workspace's page lists its credentials, what each holds and how much uses it; administrators add one with a form for its kind, change it, replace its secret (never shown, not filled in by the browser; a private key from a file) and delete one nothing uses. An external project chooses its git sign-in when added and on its page, and says when its source asks for one.
- A project with a private repository over HTTPS signs in to it with a git token or login credential, also when passing pushes on.
- Launch configurations: a flow with its inventory, execution environment, check or real mode, limit, start values and credentials, saved only if it could run. Ask what a launch would run (commit, inputs, hosts) before running it. By default the newest commit of the project's branch runs; a launch can name another branch or a commit. See [Launch configurations](docs/guide/launch-configurations.md).
- Launching puts a numbered run in a queue kept in the database; runs can be listed and cancelled. At most `AFS_MAX_RUNS` runs at once (4), and `AFS_MAX_RUNS_PER_PROJECT` of one project (1). See [Runs](docs/guide/runs.md).
- The server runs flows: Ansible in an execution environment container (docker or podman), the same way VS Code runs them. See [How a run is run](docs/guide/runs.md).
  - The repository at the run's commit, with the flow's code generated fresh from the flow.
  - The image from the launch configuration, else `AFS_EE_IMAGE`. With no container engine, runs wait in the queue.
  - SSH keys, login and become passwords, vault passwords and environment variables from the credentials store; secret values are hidden in the output.
  - A run's output and how it went, step by step, are kept; a run longer than `AFS_RUN_TIMEOUT_MINUTES` (240) is stopped.
  - The server can itself run in a container, with the engine's socket.
- Runs can be watched as they go. See [Runs](docs/guide/runs.md).
  - **Runs** page: every run, filtered by state. A project's page lists its recent runs.
  - A run's page: what ran, the run on the flow's canvas live (hosts through each step), and Ansible's output as it comes. Administrators can **Stop** a run and **Run again** an ended one with the same commit, inputs and credentials.
  - On the canvas, a step's host output, the flow's earlier runs and Stop work as in VS Code.
  - Scripts can follow a run with `GET /api/v1/runs/<id>/events` (server-sent events).
  - Ended runs are removed after `AFS_RUNS_KEEP_DAYS` (90), and beyond `AFS_RUNS_KEEP_PER_FLOW` (200) of one flow.
- `/api/v1/meta` says which flow formats the server reads, what a client may rely on (`features`) and which designer canvas the pages carry. See [Compatibility with the designer](docs/guide/getting-started.md#compatibility-with-the-designer).
- Search in the top bar of every page (`/` or Ctrl+K): workspaces, projects, flows, launch configurations, runs (by number too), environments and settings pages as you type, only what you may see; people and groups for administrators. See [The web pages](docs/guide/web-pages.md).
- A launch configuration's page shows what its flow needs (the collections its steps run, and the project's `collections/requirements.yml`) against what its environment's image holds, and makes an environment for the flow in one step. Collections can be searched on Galaxy, or the configured hub, when writing a spec. See [Execution environments](docs/guide/environments.md).
- Execution environments: a workspace keeps the images its runs happen in, built by the server from a spec (ansible-core, collections with a version, a range or latest, Python and Debian packages, certificate authorities) or an image that exists already. A build settles versions into a lock, reads what the image really holds, keeps a log, and old images are removed. A launch configuration chooses an environment and gets its newest good build. The same environment can be taken to AWX or AAP as an ansible-builder file. See [Execution environments](docs/guide/environments.md).
- Schedules: a launch configuration runs by itself on a cron in a time zone, or once at a set time, as the schedule's owner, whose access is checked each time. A schedule has its own mode, input values and optionally a pinned commit; after downtime it runs once or skips; while its last run goes it skips or queues. Its page shows the next times and how the last fire went; administrators can hand a schedule to a service account. See [Schedules](docs/guide/schedules.md).
- Dev runs: someone who may push sends work they have not pushed yet, committed or not, and the server checks it with the flow's launch configuration, in check mode only. The work is kept a day under a ref nobody else sees and never reaches a branch or an external source; the run is marked a dev run. See [Dev runs](docs/guide/runs.md#dev-runs).
- Agents (Claude Code, Codex, Cursor) use the server over MCP at `/mcp`, signed in with an access token. See [Agents (MCP)](docs/guide/api-and-mcp.md#agents-mcp).
  - They read the projects' flows with the designer's flow tools, and list, check, launch, follow and stop runs, seeing and doing only what the token's owner may.
  - Approvals stay with people: an agent decides one only with a token made to allow it.
  - What an agent changes is in the audit log as coming from an agent.
- Notifications by email and webhook. See [Notifications](docs/guide/notifications.md).
  - Approvers are asked when a run waits for them; who launched a run is told when its approval is approved, rejected or times out; the approval's `notify` list is told of both.
  - A launch configuration can tell people and groups when its runs fail, or whenever they end.
  - Everyone sets their own email address on My account; webhooks are set by administrators.
  - Administrators are told as the server certificate nears its end (30, 14, 7, 3 and 1 days before, and once it has ended).
  - Email through a mail server set on the new Notifications page; its password is kept encrypted. Webhooks get the event as JSON with a `text` line for chat tools, signed with a key administrators make.
  - Messages are tried again when the mail server or receiver is busy or unreachable, survive a restart, and are listed in a delivery log with Try again. A message never holds a run's inputs or a secret.
- Approvals: a flow with approval steps stops at each one until someone allowed decides, then goes on with the hosts that waited. See [Approvals](docs/guide/approvals.md).
  - Whoever has the `approve` grant decides; when the approval names its approvers in the flow, only they. Who launched the run does not, unless the workspace allows it.
  - Decide with a comment on the **Approvals** page, on the run's page, on the canvas, or over the API. Who decided, when and why is shown with the run and kept in the audit log.
  - An approval with a timeout that nobody decides in time sends its hosts through its timeout port.
  - A waiting run holds no container, and still waits after the server restarts.
  - The `approve` grant lets its holder see the flows and runs they decide.
- Access levels: administrators give a user or a group `ro`, `operator`, `rw` or `approve` on a whole workspace or on one flow, on the workspace's page or over the API. See [Access levels](docs/guide/people-and-sign-in.md#access-levels).
  - `ro` sees the workspace's projects, flows, launch configurations and runs, and clones; `operator` also launches as a configuration says and stops runs; `rw` also launches another branch or commit, manages launch configurations and pushes through the server.
  - A grant on one flow replaces the workspace's for that flow; the highest of a person's own and their groups' grants counts.
  - **Who can do what** on the workspace's page lists every person with access as their grants come out.
  - People who are not administrators now see only what they were given: give grants after upgrading.
- The API is described as an OpenAPI 3.1 document at `/api/v1/openapi.json`, and the **API reference** page shows it by subject: what each address does, who may call it, what it takes. See [The API](docs/guide/api-and-mcp.md#the-api).
- Service accounts: an identity for a pipeline or program, with no password, signed in only with tokens an administrator makes for it (`"service": true`, or `user add --service`). See [Service accounts](docs/guide/people-and-sign-in.md#service-accounts).
- An access token can be limited to one workspace: it reaches that workspace's projects, credentials, launch configurations, runs and repositories, and nothing that spans workspaces. Choose it when making the token, or `user token --workspace`.
- Launching from the pages. See [Launch configurations](docs/guide/launch-configurations.md).
  - A project's page lists its launch configurations; administrators add, change and delete them, choosing the flow, branch or pinned commit, inventory, image, mode, limit and credentials.
  - A configuration's page has the launch form: the flow's inputs (secret ones typed hidden and never kept), check or real, another branch or a commit, and the limit.
  - **What would run** shows the commit, inputs and hosts before anything runs, with any problem shown at its field. **Launch** starts the run and opens its page. **Keep as start values** saves the typed values as the configuration's.
- An audit log of who did what and when: sign-ins (refused ones too), tokens, people and groups, workspaces, projects, credentials, launch configurations, runs launched, stopped and run again, pushes (refused ones too), and the server's `user`, `cert` and `secrets` commands. See [The audit log](docs/guide/audit.md).
  - Each entry names who, from where (pages, API, git, server command), what, to what, and how it ended. No secret values are kept.
  - Administrators read it on the **Audit log** page, filtered by person, subject, result, source and dates, and export it as CSV or JSON; `GET /api/v1/audit` for scripts.
  - Entries are kept for `AFS_AUDIT_KEEP_DAYS` (365); `0` keeps them all.
- Running a flow from its canvas: the choice of launch configuration also offers New configuration…, which opens the page that adds one for this flow (also when the flow has none yet). The canvas's launch dialog has Save as Launch Configuration…: a new configuration like the one chosen, with the dialog's mode and inputs (secret inputs are never kept). On a launch configuration's Launch tab, host lists suggest the inventory's groups; under Settings, Whom suggests the server's people and groups.
- Administrators delete a project on its Settings tab and a workspace on its Access tab, after typing its key; what goes with it is said first, and a refusal (a run going, a workspace not empty) is shown.
- My account has a Password section: change your own password (your other sessions are signed out).
- Flows are made, copied and deleted in the pages: New flow on a project's Flows (the designer's starting flow, opened on its page), Copy the flow… and Delete the flow… in the More (⋯) menu of a flow's page (the copy gets its own id and key; Delete says which launch configurations run it). Each is one commit on the project's branch, for people with rw on the workspace.

### Changed

- Insert Shared Subflow… opens a small picker over the canvas, also in full screen, closed with Cancel or Escape; with no library yet it says how a project becomes one. A flow's library copies are a line each above the canvas.
- New flow opens the new flow for editing, and an empty project the server hosts offers New flow too (its first commit).
- A check (skeleton) run passes its approvals by itself, as a skeleton run in VS Code does, and notifies nobody; only real runs wait for the approvers.
- Built on Ansible Flow Designer 0.86.0.
- Clearer pages: every approval waiting for you is tinted on Home, waiting is amber on the approvals pages too and Reject reads clearly beside Approve; the day's line on Home says how many runs failed and wait, not only how many went well; New branch, Make a token and Add a directory sit at the head of their sections; Keep as start values, To the output and a file's Download are buttons; a launch configuration's notification fields are Notify when and Recipients; the commit message field of a flow being edited is labelled; an empty library says how a project becomes one; an empty reason in the notifications log shows a dash.
- The top bar is as wide as the page under it, so the search box ends where the page does, and a page's breadcrumbs sit in the bar beside it instead of a row of their own. On a flow's page, Full screen (the canvas, viewing or editing) and Open on its own page (with the draft while editing) are icon buttons beside Edit.

### Fixed

- A run's page no longer repeats the run on its canvas: the canvas leaves the run's state, hosts, outputs, Stop and Run again to the page, and points to the steps for what each host did. On a flow's page the canvas offers Run only to those who may launch the flow, and Stop only to those who may stop a run. The canvas's earlier runs say how many hosts each ran on and how many failed (they said "0 hosts, did not finish").
- The audit log names what an entry is about: workspaces, projects, launch configurations and runs by name, linked to their pages while they exist, and said to be deleted when they are not; a push lists each branch as `main: 37e668ed → 71595cb5`; the whole detail of an entry opens under it. Over the API, a page of the log has `refs` with those names and pages.
- Links on a flow's canvas open in a new tab: a link in a note did nothing, and a step's Full Docs opened inside the page and was blocked.
- A run's page and a flow's page show a step's module docs in its Binding (they said "Reading the docs" for good), and the modules of the collection `chistokhinsv.ansible_flow` that every run has are found when adding a step and documented while editing.
- While you edit a flow in the pages, a note says when someone changes or removes it on the branch (a push from VS Code, another save), and what Save will do with both.
- When saving a draft finds the branch changed the same places, the notice is one short row with its choices, apart from the Save row under it, and can be closed with Not now.
- Stopping a run that waits for approval ends it on its canvas too: the run says who stopped it instead of waiting, and the approval says who cancelled it.
- Fields side by side stay on one line when the hint under one of them wraps.
- A workspace's Add project button shows on its Projects tab only.
- Finding a collection for an execution environment lists the collection named by the words first, and finds a full name such as `fortinet.fortios`, which found nothing before.
- An execution environment's page says under its title how the newest build went: built and whether runs get its image, failed and what runs get meanwhile, or still going; whether the spec changed since, and whether building again can bring newer versions. The button reads Build again once built.
- Building an execution environment while its spec has changes not saved no longer builds the old spec without a word: the page says the changes are not saved, and the button reads Save and build, which saves them first.
- The ansible-builder file of an execution environment follows its saved spec: collections added since the last build are in it, given as the spec writes them; collections the last build installed stay pinned to that version while it still meets the spec. With changes not saved, the page's link reads Save and get ansible-builder file and saves them first.
- Show Terminal on a run's canvas goes to the run's output without loading the page again, and outlines it for a moment; from elsewhere it opens the run's page at its output. The output is headed Terminal output and shows Ansible's colours and bold text; All of it as text and agents still get plain text.
- The suggestions for host lists and Whom show: they keep what is already typed in the field, so a field that starts filled (`all`, `olga`) offers the rest after it. A host list also shows the inventory's groups as buttons under the field, read when the Launch tab opens; a button adds its group or takes it out.
- Approvers see the runs of the workspaces and flows they approve in run lists (Runs, Home, a project's recent runs, the canvas's earlier runs); before, only one run at a time could be opened.
- The Add project form no longer stays open over a workspace's other tabs, and the search box empties when another page opens.
- A workspace's Access tab and the administration pages say they are for administrators to someone else, instead of an empty page or Nothing here.
- Pages line up: the dot between items of a status line is no longer underlined with the link after it, a page head's buttons and links are centred, filter choices are as tall as the box beside them, the e-mail settings' two buttons sit side by side, the audit log's Since and Until stay together, API rows that do not open line up with those that do, and the sign-in title does not leave one word alone.
- A project's page no longer draws two lines with nothing between them where one section ends and the next begins.
