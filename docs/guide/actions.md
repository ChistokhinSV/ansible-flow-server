# Published operations

[The guide](README.md)

A **published operation** is an operation with a **form**: a simple self-service form for
people who need to run an approved task without reading flows, Git commits or inventories — such
as a service desk resetting a port or an on-call manager restarting an edge switch. A launch is
set up in one place: the operation, with the operation's form as one section of its
settings.

![The form of a published operation on a phone](images/action-form.png)

## Publish an operation

With `rw` on the workspace (or as an administrator), open an operation's **Settings**
and, under **Operation's form**, click **Publish it** (the published operation's ID is its
operation's ID; the address `/operations/<id>/edit` opens that section). The same fields are what
the operation's **Launch** tab shows first: see [Launching a run](runs.md#launching-a-run).

- **Title** and **What it does**: plain words shown to runners (_Restart the edge switch_). Whoever
  saves the form last becomes its **owner**, named to runners when something goes wrong. If somebody
  else saves the form while you have it open, your save is refused and says what they changed:
  **Keep their changes and save mine**, or **Drop mine, show what is saved**. The operation's other
  settings, schedules, credentials, people, groups, workers and sign-in work the same way.
- **What it asks**: tick only the inputs the runner should choose, giving each a friendly label and
  help text. Unticked inputs stay locked to the operation's values (secrets are never asked —
  supply them via [credentials](credentials.md)).
  - Constrain inputs with comma-separated **Choices**, or restrict a host list to **Only hosts of
    group** (choices and a group cannot be combined) and cap **How many hosts** (_one host_, _up to
    N_, or _any number_). Asked host lists start empty unless you set **Starts with**: the launch
    operation's start value never fills them in.
- **Values** (under Operation's form, once it is published): every input of the flow in one list.
  What the form asks is shown as runners see it (label, help, choices, group, how many hosts). What
  it does not ask runs with the operation's start values, and you change them right here,
  with the same fields as the form, then **Save values** (or **Discard**). They are the
  operation's start values: a launch from its Launch tab starts with them too. An asked
  input shows its choices on a line of their own and the operation's start value the form
  starts with; a start value that is not one of the choices is said in a warning (the form then
  starts with none picked). An asked host list says what its form starts with: the hosts of
  **Starts with**, or no host picked (the operation's start value is not used for it, so one
  press of Run never reaches a whole group by itself). Changing them
  needs `rw` on the flow; otherwise the list is read-only. A secret input is never a start
  value: the list says so. Store it on the operation's launch form
  ([Store this value](runs.md#operations)) or give it with a [credential](credentials.md). The audit log names
  the inputs changed, never their values.
- **Mode and confirmation**: fix whether the published operation runs as **Check** or **Real**, and
  whether **Run** asks to confirm first. Published operations never run step by step. In a real run,
  [approvals](approvals.md) in the flow still wait for authorized approvers as usual; a check run
  passes them by itself, and the form says so.
  Publishing ends on the operation's form as its runners see it, with one line: _3 people can run
this now_, or _Nobody but editors can run this yet_, and a link to who may run it and its NetBox and
  Zabbix links. The count is the people the grants below name, and the members of the groups they
  name, each once. People who may run it through their operator role on the flow, its project or
  its workspace are said apart: _2 people can run this through their role; nobody is given it
  here_. **Operation's form** says what the published operation runs: _Published · follows
main, now at 3f2ac91e04b7_ (the branch's newest commit, which a run takes when it starts) or
  _Published · pinned to 3f2ac91e04b7_. While the flow has an edit that is not saved yet, it adds
  _Unsaved changes to the flow are not in this operation_. There is no version counter: the commit is
  the version.
- **The commit it runs**: a published operation with real runs runs one commit, the one it was
  published at (or turned to real runs at), so a change pushed to its branch never reaches its
  runners unseen. That holds for everyone who may not change the flow, whichever way they start it:
  this form, a link, the operation's **Launch** tab, the API, MCP or the Ansible collection. Who may
  change the flow launches the branch's newest commit from the **Launch** tab; it says which of the
  two runs, with the other one a press away. A schedule follows what its own settings say (the
  branch, or a commit of its own), and says so beside the published commit. A save names the
  published operations that read what it changed (the flow, its inventory and variables, the roles and
  templates it uses) and still run an older commit. That commit keeps its own paths: a flow or an
  inventory moved since runs from where it was then. When
  the branch moves on, its Settings say so (_main has moved on to
  4b81c07d9a2e (2 newer commits)_). **Update to latest** lists those commits and the files they
  change; **Update to 4b81c07d9a2e** then runs that commit, and only that one: if the branch
  moved again in between, nothing changes and the list is read again. The audit log records each
  update. An input the flow renamed or removed takes its field off the form: the list says which
  fields the form loses and which start values have no input there, and afterwards the summary says
  what is **Not on the form** until you change the form to ask for the new input.
  The operation has one set of start values for both commits. While they fit only the published or
  only the newest one, the **Launch** tab and Settings say which, with **Update to latest** beside it.
  Moving or removing a value that the published form still runs with asks first: the form may then
  wait for the update.
  To run the branch's newest commit instead, tick **Follow its branch** in the form: that
  is a choice you make. A published operation made before this keeps following its branch until
  someone chooses; its Settings offer **Run only** the commit it runs now. Check-only published
  operations follow their branch as before.
- **Upgrade report** (administrators, **Govern › Settings › Upgrade report**): every published
  operation and schedule with real runs that still follows a branch, each with the commit it runs
  now. They keep working; pin each from its Settings. It also lists the published operations with
  no device scope, with who set each up, and the [values kept for inputs that are
gone](runs.md#operations), which stop their runs.
- **Device scope**: the groups, hosts or patterns (`edge`, `fw-0?`, between commas) every run of the operation may
  reach, and how many devices one run may reach at most. It holds every way a run starts: this
  form, links, the operation's **Launch** tab, the API and MCP, schedules and **Run again**. The
  devices a launch picks are worked out on the inventory the run would use, and a launch that
  reaches a device outside the scope, more devices than the count, no device at all, or a name or
  pattern that cannot be checked against the inventory is refused before it starts, naming the
  devices. It holds for every step: a step with a target of its own (its own or its subflow's
  **inventory_target**) and a step or a role task delegated to another host count with the devices
  picked, and are named in **What would run**. Whatever sends a task to another address than the
  inventory's is refused: `ansible_host` or the ssh arguments (`ansible_ssh_common_args` and its
  like) set by a step, a role with its variable files or a wrapped playbook, or built in the
  inventory from an input or from something the run sets. So is one built from a fact that a step can
  write on the device: its fact files (`ansible_local`), environment (`ansible_env`), name, addresses
  and distribution, and what `getent`, `service_facts`, `package_facts` and `mount_facts` find there
  (`getent_hosts`, `services`, `packages`, `mount_points`); what it is (`ansible_system`,
  `ansible_architecture`) is fine. A module of the
  repository that answers with `ansible_facts` sets the variables whose names are written in its
  code, or any, when its code puts names together: when an input goes into it or into a step of the
  run, an address built from one of those is refused too, and with a module of a collection that is not a public one, an address built from
  a variable some of the devices do not have. An address read outside the inventory
  (`lookup('file', ...)`, `pipe`, `url` and other lookups, or a file that is there or not) is
  refused as well; a password may come from one. `lookup('env', ...)` is fine: a run's environment
  comes from the server and its credentials. The same holds for what chooses the way to
  a device (`ansible_connection`, `ansible_port` and their like, but not `ansible_network_os`, also as
  `connection` or `port` of a step): a fixed value, or one the inventory has per host or group, is
  fine; one built from an input is refused, and the reason names the variable to give a fixed value.
  A name put together in a template (`lookup('vars', 'mgmt_' ~ site)`) is refused when it can be an
  input's name. The `group_vars` and `host_vars` beside a wrapped playbook, and beside each playbook
  it imports, are held to the same rule as the inventory's. A `group_by` whose group an input names
  is refused when that group sets an address or the way to a device; the same holds for a group named by
  a step's result when an input goes into that step and the devices are not all in the group already
  (a lookup by site whose groups hold time servers goes on, and so does a group by the system a device
  names whose `ansible_connection` is `ssh`, `paramiko`, `network_cli`, `netconf` or `httpapi`, when the
  inventory has no address, port or proxy for one of these alone). The variables of a dynamic inventory's
  groups cannot be read before the run, so there both are refused, unless the name has a text of its own
  that no known group has (`wave_{{ site }}`). One by the device's facts is
  fine, and so is one written out whose group has fixed ssh arguments that only say how to talk to a
  device (key algorithms, timeouts, host key checks). What `module_defaults` gives a task counts as
  written on it, and what a run keeps of a step (`<step>_result`, `afd_<step>__<output>`, a cached
  fact) as something the run sets. A step whose devices only the run can
  tell (a template that is not one of the inputs, a pattern, a group of a dynamic inventory, a role
  the repository does not have, `add_host`, `include_vars` of a file named by anything but the
  host's facts or a value that is fixed text in the inventory or the playbook
  (`vars/{{ net_os }}.yml`, also for `include_tasks`, `include_role` and `vars_files`, and with
  `{{ item }}` of a written list), variable files of a role encrypted as a whole) is refused with the reason: name the host in the flow or
  in an input. Of a file named so, or by the host's facts
  (`include_tasks: "{{ ansible_facts['os_family'] }}.yml"`), every file it can be is read, and the
  run is held to the strictest of them. An input that a run leaves out counts as one of those: the inventory may have a
  variable of that name. A file of the repository that was not read (an inventory, `group_vars`,
  `host_vars`, a role or a task file that is over the size limit or not text) is refused
  too, and named. A link is followed inside the repository; one that leads out of it, nowhere or in
  a circle is refused. A `group_vars` or `host_vars` file encrypted as a whole with Ansible Vault is not
  read and not refused: do not set addresses in one. The controller (`localhost`) is not a device: a scope of it alone cannot be saved. The run
  keeps to the scope too: before each step it works out the address of the device, and the port and SSH
  options, once more from the inventory and the code alone. A step that would connect to a device outside
  the scope, or that the run itself sent to another address, fails before it connects (`Not run: the
  address of sw-edge-01 is not the one its inventory and the code give, the run changed it`). That holds
  whatever changed it: a fact, a module of the repository or of a collection, a result. An address or an
  SSH option made of what the run finds (a fact it gathers, say) is therefore refused: write it in the
  inventory or in variable files. A group that a step puts the device in
  while it runs (`group_by`) may set how to talk to it (the kind of connection, the port, SSH options), but
  not a jump host, a proxy or another host name: write those in the inventory. For a step delegated to
  another device, write `ansible_host` in SSH options, not `inventory_hostname`, which stays the first
  device's. What a script or a shell command connects to by itself cannot be seen, nor the device
  that a module names in its own parameters (`url` of `uri`, `host` or `provider` of a module that
  calls an API from the controller): the scope does not hold such a step, nor
  an SSH configuration that the run writes on the controller (`~/.ssh/config`). No confirmation gets past it. A schedule outside it cannot be saved, and a fire outside
  it (after the scope changed) is refused and says why. Someone who may change the operation can
  still run outside it on purpose from the API (`engineering: true` on a launch); the audit log
  marks that run. The form offers its runners only the devices and groups inside the scope (a
  group when all its hosts are). Leave the fields empty for no scope. An operation's limit is where it starts,
  never what it may reach.

- **Who may run it**: grant the published operation to specific users or groups (workspace `rw`
  editors can grant to users/groups who already have access in the workspace; administrators can
  grant to anyone). **May run** exposes _only_ that operation and the runner's own runs of it —
  nothing else in the workspace. Operators, `rw` editors of the flow and administrators can already run it. On the
  operation's **Launch** tab an operator is held to the operation's form too: see
  [Launching a run](runs.md#launching-a-run).

## The Operations page

**Work › Operations** (`/operations`) lists every operation you may launch, in all workspaces. A
**published** one is marked and opens its form; any other opens its
[Launch page](runs.md#launching-a-run) and is there for operators of its flow (`operator` or higher).
Who may only run published operations sees those alone.

- **All / Published** narrows the list to the published ones. The choice is kept in the address.
- **Search** finds an operation by any word of its title or description ("running configuration"
  finds "Back up the firewall: Saves the running configuration of fw-01").
- **Favourites** come first: star a published operation with its ☆ button (**Star** / **Unstar**). The server
  keeps your stars for you, on every device.
- **Recent** lists the five operations you ran last, newest first.
- Then every operation, by workspace and project. With one operation to show, its card is there once,
  without Favourites and Recent.

Each card has the title, the description, **For real · changes hosts** or **Check · shows what
would change**, and **asks for approval** when a real run of it waits at an approval. When two operations
you see have the same title, each card also says its workspace, project, inventory and mode
("Lab · Edge · lab.ini · real run"). An operation you can no longer run leaves Favourites and Recent;
given back, it is a favourite again. An operation whose flow is no longer on the project's branch says
so: it cannot be launched. The list is in the API too: `GET /api/v2/operations`.

## Running a published operation and watching progress

Runners open **Work › Operations**, fill the short form, review **What will happen** (mode, what it may
change in the editor's words, step titles and any approvals ahead), and press **Run** (identical submissions within 30 seconds ask before
running twice).

A page runs only what it shows. When the operation changed since the page was opened (it runs for
real now, another commit, another inventory, other questions or fixed values), **Run** starts
nothing: the page says what changed, shows the operation as it is now and asks again on the next
press. A page left open since before an upgrade of the server is told to reload before a real run.

A host input is picked, not typed. Its picker lists the hosts and groups the operation allows (only
the group's hosts when it is narrowed to a group), with a search box (**Enter** takes the only
match, **Esc** clears it). Groups are marked with their size ("edge · group, 12 hosts"). Each pick
becomes a chip with **×** to take it out, and a counter says how many it takes ("1 of 1"):

- An input that takes **one host** shows groups but does not take them ("a group, 12 hosts: pick one
  host"); a second pick takes the place of the first.
- Names must be in the inventory. When the inventory has a dynamic source, or a part of it could not be
  read here (the form says why), a name it does not list can be added: it is checked when the run
  starts. So is how many hosts the names come to: a group with more hosts than the input takes starts
  nothing, and the run says why. A device scope and an input narrowed to a group refuse what cannot be checked.
- A link that gives a group for a one-host input is not right: the form opens with that field empty
  and the reason under it ("Switch takes one host; edge is a group of 12").
- The confirmation names the hosts: "Switch on 1 host: sw-edge-02".

![Step-by-step progress of a run of a published operation](images/action-progress.png)

Progress updates live in plain words (`/operations/runs/<run>`), in the words the run's Report
uses ("Step 2 of 4: Save backup · 4 devices"; at an approval, who may decide it, since when and,
when it has a time limit, when it goes on its timed out path): current step count, approval status,
and clear error guidance naming the published operation's owner if a step fails, without Ansible's exit codes.
Once the run ended, it leads with where the hosts ended ("5 hosts: 2 upgraded · 1 rolled back · 2
skipped", see [Where the hosts ended](runs.md#where-the-hosts-ended)) and one line per host
("sw-edge-04: failed at Apply config, rollback ran · recovery not verified", see
[How each host went](runs.md#how-each-host-went)), and the steps fold under
**Details**. Users with `ro` on the flow also get **The full run page**.

## Links from NetBox and Zabbix

Under **Links** on `/operations/<id>/edit`, you can generate pre-filled URLs
(`https://flows.example.com/a/<operation id>?<input>=<value>&…`):

- **A link with values**: pre-fill some or all asked inputs to share in tickets, chat or runbooks
  (runners also have **Copy a link with these values** on the form; `_empty=note,ntp` in it names the start values you emptied, which are empty for who opens it too; where the browser does not let
  the page copy, the link is shown under it to copy by hand). Opening a link never starts a run:
  a complete link opens a confirmation page with **Run**, and an incomplete one asks only for the
  missing fields.
- **Copy link for NetBox / Zabbix**: generates ready-to-paste templates:
  - **NetBox**: add under **Customization › Custom Links** on _DCIM › Device_ using Jinja macros
    such as `{{ object.name|string|urlencode }}` (or `POST /api/extras/custom-links/`).
  - **Zabbix**: add under **Alerts › Scripts** (_Manual host action_ or _Manual event action_, type
    _URL_) using `{HOST.HOST}`, `{HOST.IP}`, `{EVENT.ID}` or `{MANUALINPUT}`.

### Result back

Configure **Result back** in the operation's form settings with a workspace **NetBox token** or **Zabbix
token** [credential](credentials.md) (and set `AFS_PUBLIC_URL`) to post plain-language outcomes and
progress links back when runs started from a link finish:

- **NetBox**: writes a **journal entry** on the object. The link carries
  `_reply=dcim.device:{{ object.id }}` (added automatically by **Copy link**), and the NetBox API
  token needs permission to **add journal entries**.
- **Zabbix**: posts a **message on the problem** (acknowledgement message without closing it). The
  link carries `_reply=event:{EVENT.ID}` (added automatically for problem-menu links), and the
  Zabbix token's user needs permission to **acknowledge problems** on the host.

### Signed links (automated triggers)

For Zabbix trigger actions or NetBox webhooks with no person to sign in, open **Links › Signed
links**, enter a name and click **Make a signed link**:

- The `afsl_…` token is **shown once** — store it in the calling system.
- It is accepted **only in the `Authorization: Bearer` header** of `POST /api/v2/operations/published/<operation
  id>/run` (and `/check`) — **never in a URL**, and no other endpoint accepts it.
- Each call sends an `Idempotency-Key` header: new for each run, the same when the call is sent
  again, so a resend never starts a second run (a Zabbix event's id fits). The link's sheet shows a
  call with it:

```sh
curl -X POST https://flows.example.com:8443/api/v2/operations/published/<operation id>/run \
  -H 'Authorization: Bearer afsl_…' -H 'Idempotency-Key: zabbix-{EVENT.ID}' \
  -H 'Content-Type: application/json' \
  -d '{"inputs": {"devices": "{HOST.HOST}"}, "reply": "event:{EVENT.ID}"}'
```

- Every run started with the signed link **runs as you** (recorded in the [audit log](audit.md) with
  your account and the token's name).
- It needs no plan first: with nobody to look at one, it runs what the publication allows (its mode,
  its pinned commit, its devices), for real when the publication runs for real. A system that
  asks `…/check` first and sends the `expect` it got is held to it: 409 `plan_changed` when
  something moved since, and nothing runs.
- **Revoke** stops the signed link immediately; switching off or unpublishing the operation, or disabling/deleting
  your account stops it too.

The [API reference](/docs/api) lists every `/api/v2/operations/published` and `/operations/:id/publication` call
and who may make it.
