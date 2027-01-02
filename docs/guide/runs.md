# Run playbooks

[The guide](README.md)

Flows run in execution environment containers (Docker or Podman) using the same runner as
[Ansible Flow Designer](https://github.com/ChistokhinSV/ansible-flow-designer), with fresh Ansible
playbooks generated from the flow at the run's Git commit.

## Operations

![An operation with inputs, Check/Real choice and live What will happen summary](images/launch.png)

A **operation** binds a flow to everything needed to run it repeatedly under a clear
name. Operators (`operator` or higher) launch it; editors (`rw` on the flow) create and change it on
the project's **Overview** (**Add an operation**).

**A flow's page** has one **Operations** button. With no operation yet it opens a short sheet
(inventory, credentials, image) that makes one and opens it, without starting a run; with one, it is
that operation; with several, it lists them with **Create another**. It never picks the newest one
for you. Who may not make one goes to the full form of a new operation, or sees _No operation_. A
playbook or a script on the **Files** tab can become an operation too: see
[Import playbooks](import-playbooks.md#an-operation-of-a-playbook-or-a-script-without-the-canvas).

The flow's canvas draws a run only when the run had the same steps as the flow shown, and the run
panel names its branch and commit. A run of another version (on a branch, or before a change) is named
over the canvas, with **Open the run**: its own page shows it on the flow it ran.

**A flow with no operation yet** offers **Check it…** on its page, to people with `rw` on
the workspace. It asks for the inventory, credentials and image, makes the operation
"<flow name> (check)" in Check mode and starts a check run. When the flow asks for inputs, its
launch form opens first. Change the operation later to run for real.

| Setting             | What it sets                                                                                                                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Flow**            | Path to `*.flow.yaml` in the project (flows with validation errors cannot launch)                                                                                                                |
| **Branch / Commit** | Defaults to the newest commit on the project's branch; optionally pin a branch or commit. An operation [published at one commit](actions.md) runs that one for who may not change its flow       |
| **Inventory**       | Inventory path in the repository (defaults to what `ansible.cfg` configures)                                                                                                                     |
| **Hosts from**      | A [workspace inventory](inventory.md#workspace-inventories) in place of the Inventory path (shown when the workspace has one); each run keeps the version it started with                        |
| **Environment**     | Workspace [execution environment](environments.md) or image (defaults to the server default)                                                                                                     |
| **Mode**            | **Check** (default) or **Real**                                                                                                                                                                  |
| **Limit**           | Optional Ansible `--limit` host pattern; not a file (`@hosts.txt`), which an operation cannot be saved with either                                                                               |
| **Inputs**          | Default values for the flow's inputs (secret-looking inputs are typed at launch, never saved)                                                                                                    |
| **Credentials**     | Workspace [credentials](credentials.md) mounted for the run (SSH, login, become, vault, env, registry)                                                                                           |
| **Notify**          | Users or groups [notified](notifications.md) when a run fails or whenever it ends                                                                                                                |
| **Targets**         | Where runs go: a main target and up to four fallbacks (see [Where runs go](#where-runs-go))                                                                                                      |
| **Scenarios**       | **Real runs need passing scenarios**: a real run waits for the flow's [scenarios](scenarios.md) to pass                                                                                          |
| **Controller**      | **Its playbooks may work on the controller**: a [wrapped playbook](import-playbooks.md#a-wrapped-playbook-runs-on-the-devices-you-pick-and-on-no-other)'s plays and tasks on `localhost` may run |

An input given as an empty text or an empty list reaches the run empty: neither the inventory's value
of that name nor the start value takes its place. On a form, a field that had a value and was emptied
is given empty; one that started empty and stayed so is not given, so the inventory's value holds. A
number or a yes or no has no empty value: emptied, it runs with its start value or the flow's
default, which the form then shows; with neither, it is not given. A secret given as an empty text
reaches the run empty, unless a value is stored for it. Over the API, `[]` is the input given empty
and `null` is an input not given. Spaces before and after a one-line text typed at launch are
left out, and the form says so; a text of several lines keeps them. **Run again** at the same commit gives just what the run had.

A host list takes names separated by commas, or a JSON list. A device whose name has a blank in it is
written `["core 01"]` (in **Limit**: `core 01,`, with a comma after it): Ansible would read `core 01`
alone as the two names `core` and `01`. Typed without either, it runs on the device of that name when
the inventory has one, and is refused when it is not clear what was meant.

### Where runs go

An operation's **Settings** say where its runs go, under **Runs on**, beside the image. One
choice is enough: a worker, or the tags of the workers that may take the runs. The rest is folded
under **Worker failover**, which opens by itself for an operation that has fallbacks:

| #   | Target                           | When the one before is | For    |
| --- | -------------------------------- | ---------------------- | ------ |
| 1   | Worker `fw-01` (main)            | first                  |        |
| 2   | Tags `site-a`: fw-01, sw-edge-01 | offline, busy          | 5 min  |
| 3   | Worker `sw-edge-02`              | offline                | 10 min |
| ∞   | Last resort: `server`            | offline (the server's) | 5 min  |

- The **main target**, then under **Worker failover** up to four **fallbacks** (**+ Add
  fallback**) and the last resort. Each is a **Worker**
  (its name, offered from the workers that may run the workspace) or **Tags** (Enter or a comma adds
  a tag, Backspace in the empty box removes the last; every worker with all of them).
- When the chosen environment is built on the server and pushed to no registry, and the main
  target is another worker, the form warns: that worker cannot pull the image. Give the environment
  a registry, or run on the server's own worker.
- Under each target the page names the workers it matches now. A target no registered worker
  matches (a typo, a worker not registered yet) is said in a warning; it can still be saved.
- A fallback says **when** the target before it is `offline` (the default), `busy`, `draining` or
  `update needed`, and **for** how many minutes without a break (5 unless set, 0 to 1440). **↑**
  moves a target up (the conditions stay with their place); **×** removes one. With no target
  left, runs go to the server's **default worker tags**.
- The server's **last resort** ends the list, with its condition and wait from
  [Settings](configuration.md); **No last resort** turns it off: runs no target takes only wait,
  then fail after the queue wait.
- A line under the rows says it all in words: "Runs go to fw-01. If it is offline or busy for 5
  minutes: a worker tagged `site-a`. Last: server, if the one before is offline for 5 minutes."
  **Workers for network** lists the workers that may run the workspace, their tags and how many
  slots they have free. The lists need `rw` on the workspace; without it, a worker is typed by name.
- The launch form's **What will happen** says the same under **Where**, with each target's workers as
  they stand now: "Runs on fw-01 (1 of 2 slots free). If it is offline or busy for 5 minutes: a
  worker tagged `site-a` (2 of 3 online, 3 of 6 slots free). Last: server". When no worker of the
  main target takes jobs now, it says so before **Launch**, also for an operation without
  targets. People who may not change the settings read it under **Where runs go**.

Through the API, `targets` when creating or changing an operation:

```json
{
  "targets": [
    { "tags": ["site-a"] },
    { "worker": "sw-edge-01", "when": ["offline", "busy"], "waitMinutes": 10 }
  ]
}
```

- A run moves one target at a time and never back; the targets it reached stay open to it, so a
  slot freed on the main target still takes it.
- The server's **last resort** (`AFS_LAST_RESORT`, see [Configuration](configuration.md)) is added
  after the last target, unless the operation sets `"lastResort": "none"`.
- An operation without targets runs on the server's built-in worker, as before workers.
- A launch is refused (`422`) when no target, the last resort included, has a registered worker
  that may run the workspace. The operation's `where` (in `GET /api/v2/operations/<id>`)
  says so before Launch, in `refused`, with the same reason.
- A queued run (a step-by-step or debug run too) says that it waits and why: `waits` in
  `GET /api/v2/runs/<id>`, with the queue's reason and since when. Its page and the debugger's
  status line read "Waiting in the queue for a worker for 3 min:" and the reason, a check run's
  too, and keep it while the page is updated live. **Runs › Queue** marks a debug or step-by-step
  run with its badge.
- Someone who may only read an operation sees its last resort as the server applies it, also
  when the last resort is one of the operation's own targets.
- A refused target is named in the form: "The main target: a worker is needed." or "Fallback 2:
  ...".
- `GET /api/v2/worker-targets?workspace=<key>` (`rw` on the workspace) lists the workers and tags
  to choose from, with the default tags and the last resort.

### Launching a run

Open an operation's **Launch** tab (or click **Run** directly on a flow's canvas):

- **Check vs Real**:
  - **Check** runs Ansible's `--check` mode (tasks report what they would change; tasks marked
    `check_mode: false` still execute, so a check run's host can read "change reported") and passes
    [approval gates](approvals.md) automatically. The pages say "shows what would change", never
    "changes nothing": the operations list marks a check operation **Check · shows what would
    change**, and a check that went well reads "It reports what would change, where a
    step supports it; it did not change the devices, except steps set to run even in a check".
  - **Real** applies changes on target hosts and pauses at approval gates for human sign-off.
- **The fields**: an operation with a [form](actions.md) that is on shows what the form
  asks first, with the form's labels, help, choices and host picker (hosts and groups searched by
  name, the group and the number of hosts the form allows). An asked host list starts as the form
  has it, not with the operation's start value.
  - With `rw` on the flow, **All inputs** opens the other inputs by their names, with the
    operation's start values.
  - Without it (an operator), the other inputs run with the operation's values, and the
    server refuses a launch that changes one, picks a value outside the choices or a host outside
    the form's group or count: through the API too.
  - Without an operation's form every input is shown. A host list is picked from the inventory's hosts
    and groups; **Type a pattern for … instead** gives the text field back (`edge:!sw-edge-01`),
    and it stays a text field when the inventory finds its hosts only as it runs or its names
    cannot be read.
- **What will happen**: updates live beside the form as you type. Four lines come first:
  - **Devices**: how many and the first names (`2 devices: fw-01 and sw-edge-01`), the whole list
    under **All … devices**; "The devices are decided when it runs" for an inventory with a
    dynamic source, never a guessed number.
  - **Contact**: "It connects to the devices", "It does not connect to any device" (every step
    runs on the server), or that it is not known, when a wrapped playbook names its own hosts.
  - **Changes**: a real run "may change the devices"; a check "reports what would change, where a
    step supports it" and names the steps set to run even in a check (`check_mode: false`), also when such a task is
    inside a role, a playbook or an included file of the repository. A step whose role or file is
    not in the repository or cannot be read is named as not known. Playbook, script, shell,
    command and raw steps are named as steps whose changes cannot be known from the flow. A flow
    with no step bound to code says so. A check never says it changes nothing. The editor, the
    published operation's form, the API's check and MCP's `run_check` say it in the same words.
    For a real run it also names the steps where Ansible can end the run with work left undone: a
    playbook step whose hosts all fail, or a role in batches that loses a whole batch. Hosts of other
    branches then get no further step, not even a rollback. In a flow that also has a playbook step,
    a role step whose hosts all become unreachable is named too. The question before the run says it again.
    Schedules, links and the API run such a flow as before. To remove the limit from a playbook step,
    [expand it into steps](edit-flows.md#shared-drafts).
  - **Approval**: who it waits for, at which step; a check does not wait, its approvals pass by
    themselves.

  Under **What runs**: the flow version and commit, the expected step path, the inventory, image,
  credentials and the last run. Under
  each input, a precedence note shows which steps read it and which `group_vars` / `host_vars`
  definitions it overrides.
- **The inventory is read once**: opening the tab reads the inventory's groups and hosts in the
  launch's image. The server keeps the answer for 10 minutes (for the same commit, inventory,
  image and credentials), so opening the tab again, or typing targets it already read, starts no
  container. Under the groups the form says when a kept answer was read; **Read the inventory
  again** reads it now, for a host a dynamic source has just got. A new commit is always read.
- Press the launch button (`Ctrl+Enter` / `Cmd+Enter` from any field). It says what it does:
  **Check 4 devices** or **Run on 4 devices** (**Check the devices** while the count is not
  known). It is off, with the reason under it, while a required input is empty or no device would
  run. The real-run question names the devices, and a branch or commit typed on the form.
  Every question before a real run (here, **Run again ▾**, a published operation's **Run**) starts on **Cancel**,
  so a stray Enter does not start a real change. The launch runs what the page showed when you
  pressed it: the answer of **What would run** when you asked for it, else what the form shows. If
  the commit, the devices, the inventory, the image or the credentials changed since, nothing
  runs: the page says what changed (_commit 9f2c1e7 → 4b81c07_), shows it as it is now, and the
  next press asks about that. A launch refused for its inputs or its scenarios reads the form again
  too, and says which commit it is of now and which inputs left the flow. **Run** on the canvas does the same in its dialog. When what would
  run cannot be read, nothing starts. When the server's answer to a launch is lost, the page asks
  for it again for a few seconds; with no answer it says that it does not know whether the run
  started, and the next press shows a run that did start before it offers another. Leaving the
  page or signing out meanwhile asks first, and ends the asking: look in **Runs** then. Use
  **Keep as start values** (`rw`) to save non-secret form edits back to the operation. Launching
  another branch or commit than the operation's requires `rw`. The start values, the hosts offered
  and the devices named are then read at that branch or commit, once you leave its field.
- **A value whose input is gone**: when a flow loses or renames an input the operation keeps a value
  for, nothing starts (a launch, a schedule or the published form), so the flow's own default never
  takes its place unseen. The refusal names the value; the save of the flow says it, and the
  **Launch** tab and the form's **Values** offer to remove it or move it to another input.
- **A secret input** (an API token, a licence key) is typed hidden and is never a start value.
  With `rw`, **Store this value** under it keeps what you typed with the operation:
  encrypted with the server's key, never shown again, masked in the run's output. Launches,
  [schedules](schedules.md) and the operation's [published form](actions.md) then run without asking
  for it; a value typed at launch is used for that run only. **Replace the stored value** and
  **Forget the stored value** change it. The audit log names the input, never its value.

## Watching a run

![A run on the workbench: Details on the left, canvas in the middle, Terminal below](images/run.png)

When the server is not heard for a while (the line is down, or silent), a page that follows something
live says **Not up to date** and when it last heard. It tries again by itself, and the line goes away
once it is up to date. What the page showed stays meanwhile, and so does what you typed in it.

Queued runs execute up to `AFS_MAX_RUNS` (default `4`) on the server's built-in worker and
`AFS_MAX_RUNS_PER_PROJECT` (`1`) per project.

**Runs › Queue** (`/runs/queue`) lists the queued runs you may see, oldest first: the run and its
mode, the flow and operation with who launched it, **Where it may go** (its targets in order,
the one it reached underlined, those not reached yet greyed), how long it **waits**, and **Why it
waits** in one line. Runs queued while the server's clock was ahead move back to their place, and to the
time of now, once the clock is right. **Stop** is there for who may stop the run (operator on its flow); who may
stop none of them gets no Stop column. A queued run's own page reads why it waits again every 15
seconds, and its **Started** says **not yet**. Above the
list, administrators see each worker with its free slots as boxes ("2 free", "full", "offline",
"update needed"). The page reads the queue again every 10 seconds. `GET /api/v2/queue` gives the
same, with why each waits, such as:

- `dc-east-1 is offline; moves to server in 3 minutes if it stays offline`
- `waiting for a slot: dc-east-1 runs 2 of 2`
- `server waits for its container engine, which does not answer`
- `the project network runs 1 of 1 at once (AFS_MAX_RUNS_PER_PROJECT)`
- `network-ee is built on the server only: push it to a registry`

Administrators also get each worker's slots in use and free. A run records the worker it ran on
(`ranOn`) and each move to a fallback (`moves`); the [audit log](audit.md) records the moves as
`run.fallback`, and a launch's entry (`run.launch`) records its targets with their conditions and
waits. A run's **What ran** says **Where it may go** (the target it reached underlined, and when),
**Why it waits** while it is queued, each move ("Moved to `site-a` at 21:43: fw-01 was busy for 5
minutes") and **Ran on** (the worker, and the tags it was taken for). A run of a flow with approvals
whose segments ran on different workers says **Segments ran on**, each segment with its worker. A
run of an operation that names no targets says only where it ran.

Once runs have gone to more than one worker, the **Runs** list has a **Worker** column (left out on
a phone) and a **Worker** filter (`?worker=dc-east-1`; `GET /api/v2/runs?worker=` takes a worker's
name or id). Administrators choose from every worker; others from the workers of the runs they
were shown. The MCP tool `run_status` says why a queued run waits
(`waits`) and the worker a run ran on (`worker`). Once a remote worker is in use, a run no target took within the queue wait
(`AFS_QUEUE_WAIT_MINUTES`, 60 minutes) fails, naming the targets and how each stood. The queue wait
is time spent waiting for a worker: while a worker is there and only the project's limit holds the
run, it does not count, and begins anew when the project has a free place. Time in which the server was off counts neither for
the queue wait nor for the minutes before a move. The list shows the 500
runs that wait longest and says how many more there are; the API says it as `more`.

| State                              | Meaning                                                                                                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `queued`                           | Waiting in the database queue (survives restarts)                                                                                    |
| `running` / `paused`               | Active on a worker (or paused at a step / debugger point)                                                                            |
| `waiting`                          | Waiting at an [approval gate](approvals.md) (holds no container or runner slot)                                                      |
| `succeeded`, `failed`, `cancelled` | Completed outcome (approvals rejected or timed out filter under **Rejected**)                                                        |
| `lost`                             | Worker stopped answering: requeued up to `3` tries if not yet started; marked `lost` and **never restarted on its own** once started |

- **Report or workbench**: a run's page shows the run in one of two ways, and **Diagram** or
  **Report** beside **Run again ▾** changes it. The choice is kept in the browser.
  - **Report**: one page to read down, from queued to the end, under one run number:
    - **The status** while it goes: queued and why it waits; "Step 3 of 7: Save backup · 4
      devices" while it runs; at an approval, "Waiting for approval at Change approval by Dana
      Whitfield since 22:41 · if nobody decides by 23:41 the run goes on its timed out path",
      with **Decide …** for people who may decide it. It never says that the steps before the
      approval changed nothing.
    - **Problems**, then **Where the devices ended**: one block per End the devices reached,
      with how many and that End's [summary](approvals.md#the-summary-a-flow-computes). No single
      End's text stands for the whole run.
    - **Devices**: a table with the counts above it, a row per device: outcome, effect, recovery, the
      step it stopped at, the first error, and one column per flow output. **Show** narrows it to
      one count (the rolled back, an End). **Export CSV** downloads the same rows, every device,
      with the run's secret values masked; it is there for everyone who may read the run.
    - What ran, and the **Output** at the end. **Host** above the output narrows it to one host:
      its results under their tasks, and its line of the recap.

    After a run with failed hosts, **Run failed hosts again** stands beside **Run again ▾** for
    people who may run it.
  - **Workbench**: the diagram with the panels described below.
  - Until you choose, people who may edit the flow get the workbench, and people who run, approve
    or only read it get the report. A debug run always opens on the workbench.
- **Workbench**: the **canvas** updates live as hosts move along wires; **Details** (`Ctrl+B`) lists
  approvals, the [summary](approvals.md#the-summary-a-flow-computes) an end of the flow computed,
  hosts (problem hosts first), flow outputs and what ran (including `skippedTargets` not
  present in the inventory); the bottom panel (`Ctrl+J`) streams **Terminal** output (secrets
  masked) and **Problems**. It starts folded to its tabs and opens by itself when the run fails (a
  debug run: at its first output), unless you folded or opened it yourself. The Terminal follows the end of the output until you scroll up, and
  follows again once you scroll back to the end. A failed run opened after it ended shows
  **Problems** first; its Terminal opens at the end of the output. After a dropped connection the
  output goes on where it stopped.
- **Many tabs**: a browser opens only six connections to a server, so all your tabs together keep
  three pages live (the ones in sight first). The other tabs look for news about every half minute,
  a browser may make that a minute, and are brought up to date as soon as you show them. A desktop
  notice or a tab's title can be that much later with four or more live pages open.
- **When you may no longer follow it** (your access was taken away, or you are signed out), a live
  page says so at its top, stops asking the server, and shows the last state it saw as past ("was
  running"). The run itself goes on. **Reload** shows what you may see now, or the sign-in page.
- **How it ended**: one line under the title counts the run's hosts, each once, by where it ended,
  and the counts add up to the total: "5 hosts: 2 upgraded · 1 rolled back · 2 skipped". After
  it comes only what that line does not say (how Ansible ended, why it was stopped). See
  [Where the hosts ended](#where-the-hosts-ended). The runs list says the same counts under each
  run that ended, and so do the email and webhook that say a run ended, and `run_status` over MCP.
- **One line per host**: once the run ended, **Details › Hosts** (and the **Report**) says what
  happened to each host in plain words, under the counts (see
  [How each host went](#how-each-host-went)).
- **After a check run that went well**: Details says what Check mode did not test, and offers
  **Launch for real**, **Schedule** and **Publish it** to who may do each (**Open the published
  operation** when its operation is published already). **Launch for real** says approvals
  are asked again only when the flow has one.
- **Who launched it**: a run started from another one (**Run again ▾**, **Launch for real**) is the
  launch of whoever pressed it, even when the first run came from a schedule: only runs a schedule
  started read "scheduled".
- **The status line** under the workbench uses the header's word: a run whose approval was rejected
  reads "rejected" there too, not "failed".
- **While a run goes on**, a host that failed a step reads **failed at a step** (or **not reachable
  at a step**), counts as **with a problem** beside the state, and is in **Problems** with why, also
  when a fail wire took it on. Whether the flow handled it is known at the end, which says how each
  host went.
- **Problems** names the step a host failed at, as its host line does, then the task inside it
  (`At "Push baseline", task "Apply role"`). Its reason is the line the host's card, the report
  and the CSV export say, and **Show fw-01 in the output** opens the Terminal at that host's error
  (if the output shows another host only, it shows all hosts again). A link to a run's page that
  ends in `#output` opens it at the output and keeps it there while the rest of the page loads;
  in the workbench its panel opens on the Terminal, also for a failed run.
- **A run Ansible gave up on**: a fail wire into a step that never ran (a rollback "not reached")
  counts no hosts on the canvas.
- **A run Ansible gave up on** (a role a step includes is not found, say) failed, even when
  Ansible ended with code 0: hosts that failed at a step and reached no end of the flow are
  failed, the run says where, and it offers no **Launch for real**.
- **The runs list** says when each run was launched, as it is ordered: a queued run sits with the
  runs launched around it. Hover the time for when it started. Opened from a day of the Inbox, it
  lists the runs made since that day began (`?since=`, also `GET /api/v2/runs?since=`) and says so;
  **Show all runs** clears it.
- **SSH keys with a passphrase**: unlocked into an `ssh-agent` inside the run container, so the
  execution environment image **must contain `openssh-client`**. A wrong passphrase fails the run
  with `"The SSH key could not be unlocked"`.
- **`Host key verification failed`**: the run's hosts are checked against known host keys, and a
  run keeps none between runs. See
  [Host keys of the hosts a run manages](credentials.md#host-keys-of-the-hosts-a-run-manages).
- **Stop**: cancels a queued run at once, and stops a running flow immediately on the worker (or at
  the worker's next lease heartbeat), recording who stopped it and during which step. Runs exceeding
  `AFS_RUN_TIMEOUT_MINUTES` (`240`) stop automatically. Stop sits in the bar above the run's canvas
  at every width; on a phone (860 px wide or less) it is the red square icon in that bar. A real
  run asks first; once pressed, it reads "Stopping" until the run ends. A Stop that ends the run at
  once (a run waiting at an approval, a check or debug run) takes its button away: the keyboard's
  focus goes to the status line under the canvas, which says how the run ended. When the answer to Stop
  is lost, the page reads the run again and says whether it is being stopped.

### Where the hosts ended

A run that ended counts every host it resolved once, by where it ended:

- **An end of the flow**: by its **result label** (what a host there went through, such as
  "upgraded" or "skipped"), else by the end's title. "Skipped" is said only where the flow sends
  hosts to an end labelled so.
- **rolled back**: a rollback step ran for the host. It counts here once, also when it then reached
  a failed end; that end stays in its line.
- **recovery failed**: its rollback failed, or it failed the check after the rollback. Look at these
  hosts first: they may be neither as before nor as wanted.
- **unreachable**, **stopped**, **not reached**: the host reached no end.
- **unknown**: the run does not say where the host ended (a run recorded before a designer that
  records it).

When the run never resolved its hosts (it ended before its first step, or its flow cannot be read),
the total reads "unknown" and nothing is counted.

Over the API, `GET /api/v2/runs/{id}` and `GET /api/v2/runs/{id}/hosts` give `counts`: each with
`key` (`end:<key>` for an end, else the word), `label` and `count`, and `failed` for an end that
fails the run. `/hosts` answers 500 hosts a page; `?count=<key>` gives only the hosts of that count
(`?count=failed`).

### How each host went

Each host of a run that ended gets one line:

| Line                                                                       | What happened                                                                                                                                                                                                                            |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sw-edge-01: change reported`                                              | It went well, and a task of its steps reported a change (in a check run: would change it)                                                                                                                                                |
| `sw-edge-02: no change reported`                                           | It went well, and no task of its steps reported a change                                                                                                                                                                                 |
| `sw-edge-04: failed at Apply config, rollback ran · recovery not verified` | It failed at that step, then a rollback step of the flow ran for it; nothing checked the device afterwards                                                                                                                               |
| `sw-edge-08: failed at Apply config, rollback ran · recovery verified`     | As above, and a step that verifies the recovery then went well for it (`recovery failed` when that step failed, or the rollback itself did)                                                                                              |
| `sw-edge-05: failed at Apply config`                                       | It failed there, and no rollback ran for it                                                                                                                                                                                              |
| `sw-edge-07: not approved at Change approval`                              | Its approval was rejected (or `not decided in time` when nobody decided)                                                                                                                                                                 |
| `fw-01: unreachable`                                                       | Ansible could not reach it                                                                                                                                                                                                               |
| `fw-02: not reached`                                                       | The run never got to it (a host of its limit, or of a batch that had not started)                                                                                                                                                        |
| `sw-edge-06: stopped before Validate`                                      | The run was stopped before the host reached an end, as the run's header says it: `before` the step it had not started, `in` the step it had not finished, `after` the step a failure pause was stopped at, `at` an approval it waited at |

- **A step on the controller failed** (an inventory target `localhost`): the devices it failed for say
  "It failed on localhost" and why. The controller is not counted and has no line of its own.
- **A run cut off in the middle** (Ansible was killed, the engine or the server stopped, the time
  was up, someone stopped the run inside a step) did not go well for the hosts that had reached no
  end: they read `stopped in` the step they were in (`stopped before` it in runs of older versions),
  their effect is **unknown** when that
  step may change them, and a recovery verified earlier reads **not verified**. The run's reason
  names the step. A host that had reached its end keeps its own line.
- **Not checked** (`notChecked` in the API) is a device a check run learned nothing about: every task
  there is for it is a command, a shell, a script or a module that cannot check, which Ansible skips
  in a check. A ping and the facts tell nothing either. When another task did look at the device, it
  reads **went well** with the effect **unknown**, never "no change reported".
- **When Ansible gives up on every host because of one** (`any_errors_fatal`, a `run_once` task that
  failed, too many failures), the others did not go well: they read `stopped in` that step.
- **A device a playbook lost under `ignore_unreachable`** counts as reached again once a task on the
  device itself goes well (a reboot that is waited for). One that never answers again is
  **unreachable** and fails the run, though Ansible ends with 0.
- **A failure a playbook rescues or clears itself** is no failure of the host.
- **A step that runs on hosts of its own** fails on those hosts: they are named at the step, and the
  devices that waited for it read failed at the same step, with their names.
- **Went well** alone says that the run cannot tell whether it changed the host: a script ran for
  it (Ansible reports no change for one whatever it did, unless the step's **changed when** says
  so), or a playbook step in a run recorded before its changes were read. Look at the device or the
  step's output. What a playbook step's own tasks report is counted as any other step's.
- **A run that ended before every batch of a rolling subflow had started** (stopped, killed,
  or its first batch failed) names the hosts of the later batches as **not reached**, with a limit
  or without one. A **lost** run may have gone on to them, so there they read **stopped**, with
  their effect unknown. Hosts no step that started was for are not listed.
- **Change reported** and **no change reported** are what the flow's steps told Ansible, not an
  effect checked on the device. Ansible's PLAY RECAP counts more: its `changed=` also counts the
  flow's own bookkeeping tasks (routing hosts between steps, recording where each ended), so a host
  can read "no change reported" beside `changed=3`. The API's `outcome` keeps the values `changed`
  and `not changed`.
- **The effect on the device** follows the line, apart from what Ansible reported:
  - **effect verified**: it passed a step the flow marks as verifying the change (**Verifies the
    change** in the designer, `verifies_change`) after every step that may have changed it, or a
    step that verifies the recovery went well for it after its rollback. A verifying step that ran
    before the change, failed or was skipped for it verifies nothing. The step has to look at the
    device itself, after any change of its own: a file read on the controller, a ping or a plain
    wait is no look, so a step that does nothing else leaves the effect unknown. A file written on
    another machine, such as a report on the controller or a copy to a backup server, is no change
    of the device;
  - **no effect expected**: no step that ran for it could have changed the device. In a check
    run, a module or role step only reports what it would change; in a real run, it reported no
    change. So a check run's host can read "change reported · no effect expected";
  - **effect unknown**: anything else. A shell, command, raw, script or playbook step ran for it
    (the flow cannot show what those do, so they never read "no effect expected", even when they
    reported no change), a step that runs for real reported a change that nothing verified, a
    step failed or the run was stopped inside one, a step ran over its timeout (what it started on
    the device may go on, so no later step verifies it), a rollback ran without a verified recovery, or
    the run was recorded before the server said what changed. A later passed step that verifies
    the change turns any of these but a stop, a timeout and a rollback into **effect verified**.
    When a task writes to a machine that has only a name the server or worker cannot look up, every
    device may be that machine and reads unknown until a later check: add it to the inventory.
    In the same way, a device whose own name cannot be looked up there (only a jump host knows it)
    may be any other: it reads unknown once another device is changed after its check. Give it an
    address (`ansible_host`) to avoid that.

  The API gives it as `effect` (`verified`, `none expected`, `unknown`); the CSV has it in its own
  column.
- **Rollback ran** is said when the flow marks a step as a rollback (`purpose: rollback`, or
  `handler: rollback` in older flows) and that step ran for the host, whatever end it reached
  after. A rollback step that went well says nothing about the device, so the line says what is
  known: **recovery verified** only when a step the flow marks as verifying the recovery ran for
  the host after its rollback and went well; **recovery failed** when that step or the rollback
  failed; otherwise **recovery not verified** (also when the verifying step was skipped for it).
  When several rollbacks ran for a host, only a check after the last one verifies: a later
  rollback may undo what an earlier check saw. The recovery is about the rollback only: a change
  that a later step made is said by the effect, which then reads **effect unknown** beside
  "recovery verified" until a step verifies that change. A ping is enough here, since it shows that
  the host answers again; the effect then reads **unknown**, because nothing looked at what is on it.
- **A rolled-back host did not go well**, even when the rollback led to an end that is not a
  failure: the change did not land. **Choose hosts by reason…** lists it under **Rolled back**
  (or **Rolled back, recovery failed or not verified**), never ticked by itself.
- **The end it reached** follows the line when it says more than the outcome (`changed ·
  upgraded`). Flows made with a designer older than 2.0 have no result labels and no verifying
  steps: every end counts by its title, and every rollback reads "recovery not verified".
- **Why**, in one line, follows a failed or unreachable host's line: what the failing task
  reported (secrets masked, at most 300 characters). Where Ansible said only that a command
  failed ("non-zero return code"), the line says **The step failed; see its output** instead, since
  the cause is in the step's output, which this line never quotes. **Show in the output** opens the
  Terminal at that host's error. The CSV's `first error` column says the same line. A host's name opens what it did, step by step.
- Runs recorded before 1.3 do not say what changed: their good hosts read `went well`.
- Past 20 hosts the lines are grouped by outcome, with counts; the group that needs a look first is
  open, and each group opens.
- The API gives the same: `GET /api/v2/runs/<id>/hosts` (500 hosts a page), and the MCP tool
  `run_status` lists each host's line.

## Run again

Once a run has ended, operators can open **Run again ▾** in its header:

- **Run again**: repeats the same commit, inputs, mode and limit as a new run (approvals are asked
  again). Groups are read again: it runs on the devices they have now. A real run asks first: the
  question names those devices, and apart from them the ones this run did not have ("Not in run #41:
  fw-03"). When they change before you answer, nothing starts and the page says so. A run of chosen
  hosts runs again on those hosts and on no other, whatever their group has now; one that has left
  the groups the flow runs on is not run on, and the question says when none is left.
- **Change and run…**: opens the **Launch** tab pre-filled from this run (re-enter any secret
  inputs).
- **Choose hosts by reason…**: each host of the run under one reason, with a box per reason:
  **Failed**, **Unreachable** (only when Ansible itself said so), **Stopped before the end**,
  **Not reached** (the run ended before it came to them; for a run lost with its worker, **Not
  finished when contact was lost**), **Rolled back**, **Rolled
  back, recovery failed or not verified**, **Not approved** and **Failure handled by the flow**.
  Only **Failed** and **Unreachable** are ticked to start with: a rollback, a missing approval, a
  stop or a lost contact needs a tick of its own, and the dialog says what to weigh first. Under
  the boxes it says the hosts the ticks take, the commit and the mode before anything runs; with
  no tick nothing runs. The hosts run through a per-host limit file. A finished run's report has
  **Run failed hosts again** beside the menu: the ticked reasons only, asked first, and absent
  when no host failed or was unreachable. Servers before 2.0 offered **Only the N hosts that did
  not go well** here, which took all of these at once (warning first that steps on other hosts are
  skipped unless included, and `run_once`, failure percentages and rolling batches see only the
  limited hosts).
  A flow that runs a playbook whose plays work on the controller keeps `localhost` in that limit
  file, so those plays still run. A chosen host that such a flow would not run on now, because it left
  the group, is refused by name. `localhost` is never counted as one of the hosts. The same holds
  for a step of its own on `localhost`: it runs again with whichever hosts are chosen. Unless the
  inventory or the launch names `localhost`, it is not a device of the run: not counted, not listed
  and not offered here. When its step fails, the run's error names it.
  So does a real run of a flow with approvals, which passes the hosts on from one part of the run
  to the next on `localhost`; a limit typed in the form gets `localhost` added too, one that leaves
  devices out (`edge:!sw-edge-01`) as well. A limit with `&` (`edge:&core`) would leave `localhost`
  out again, and no approval could be asked: the launch is refused and names the limit, or, where
  only Ansible can tell, the run is **not started**. Before Ansible starts, the run asks its inventory whether that `localhost` is
  only the controller. When the inventory has a host named `localhost`, `127.0.0.1` or `::1`, or a
  group named `localhost`, that a step would then reach outside the limit, the run is **not
  started** and says which host: add it to the limit, or take it out of the group the run takes
  (the controller's own entry needs `ansible_connection: local`). If a run still ends before its hosts reach the approval, they read **stopped
  at** that approval, never as gone well, runs from before 2.0.0-rc.2 included.
  A real run limited to some devices gets `localhost` added as well when a role or task file step
  must not end the run for other branches: when all its devices become unreachable, the others still
  get their next step, a rollback included. It is added only where `localhost` is the controller and
  no step would run on it. Otherwise the limit stays as it is, and Ansible ends the run there: in a
  flow with a playbook step, with an `&` limit, or when the run's own group contains `localhost`.
- **Debug this failure…** (`rw`, or operators when allowed): runs those problem hosts under the
  [debugger](debugging.md), pausing before the step where they failed. Defaults to **Check** mode,
  or choose **Real run** (which asks to confirm, names the hosts, and asks approvals again).

**One at a time**: while a run again of a run is queued, going or waiting for an approval, another one
on any of the same hosts is refused, with the number of the one that goes: pressing twice, two people
at once or a script sending it several times starts one. That counts a run again of a run again too,
and a check run as well as a real one. Wait until it has ended, or stop it. Runs again on
different hosts (chosen by name or by reason) go side by side.

**Rules**: every **Run again** validates against the operation **as it stands now**
(current credentials and environment). **A run whose operation was deleted cannot run
again** — launch from an active operation instead.

### Who may run what again

Running again never gives more than you could start now. The menu offers what is allowed, and says
why the rest is not.

| The run's commit                                                                                       | Who may change the flow (`rw`) | Operators of the flow                                                                      | Who was only given the published form                            |
| ------------------------------------------------------------------------------------------------------ | ------------------------------ | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| **The one a launch runs now**: the published commit, or the newest of the branch the operation follows | Anything                       | Anything they could launch now; its hosts that did not go well also with the values it had | All of it, or its hosts that did not go well, as the form is now |
| **An older one of the branch** that the operation follows, with no published commit                    | Anything                       | The same, in the run's own mode or as a check                                              | The same                                                         |
| **One it runs no more**: published before, or run by a schedule beside the published commit            | Anything                       | Only the hosts that did not go well, in the mode and with the values it had                | Only the hosts that did not go well, as the form is now          |
| **Any other** branch or commit, or a dev run                                                           | Anything                       | Nothing                                                                                    | Nothing                                                          |

- _As the form is now_: the mode it runs in, what it asks, its choices, its groups and number of
  devices, and the values the operation has for the rest. The run's values are judged as if they were
  filled in today, so a run of a form that has become check-only does not run for real again. The mode
  is always the run's own.
- For operators, _what they could launch now_ holds the values to a published form in the same way.
- A check run is never run again for real, except at the commit a launch runs now by someone who may
  start a real run of it.
- The operation's **Device scope** holds for everybody here.
- For who may not change the flow, **Change and run…** keeps the run's commit only when a launch
  runs that one now.

**The whole inventory, or no run**: Ansible itself only warns when it cannot read an inventory to its
end, and goes on without the hosts after the mistake. The server does not: such a run ends before its
first step as "Not started", with the file and Ansible's reason, and no device is touched. A device
the run was started for (picked, named in the limit, or in a group as the server reads it) that is not
in the inventory Ansible read did not run: the run ends **failed**, also when all went well on the
others, and names it wherever its result is shown. A host the run adds itself (`add_host`) counts as
there. A group with no host in it today is no missing name: the run goes well on its other targets and
its output says so; with no host at all it fails. On a remote worker this needs a worker of this
version.

**A credential changed after the launch**: a run that waited in the queue does not start when a
credential it uses (its workspace inventory's too) was changed or deleted since: it fails as "Not
started", names the credential, and nothing runs on any device. Launch it again to run with the
credential as it is now. A run that has begun (it waits at an approval, say) goes on with the
credentials as they are. A value changed in a secret provider is not seen by this: it is read as the
run starts.

**The database is away as a run ends** (it restarts, or its disk is full): a run on the built-in
worker is not lost for that. Its end is kept in the server and recorded when the database takes it
again; the run reads running until then. So it is with an approval that was reached meanwhile: it
opens, and its people are asked, once the database is back. Do not restart the server meanwhile: a run whose end was not
recorded is `lost` after that.

**Credential files** of a run on the built-in worker (an SSH key, say) are in `secrets-tmp/` of the
server's data folder while it runs, and removed at its end. Those of a run that a crash cut off are
removed when the server starts again and has its container engine, before it takes a run.

## Out of contact and lost runs

A run on a [worker](workers.md) whose worker stops answering is **out of contact**: its badge says
so, and a line under its title names the worker, when it was last heard from and when the run is
lost if nothing comes (the run timeout plus 15 minutes). The worker may still be running it; its
report is taken when it reconnects. **Runs › Out of contact** lists these runs, and **How far it
got…** opens a table of each host's last known place (with a late report, where it ended).

- **Give up on it…** (operators of the flow and administrators) loses the run now, so it can be run
  again elsewhere. The question warns that the worker may still be running it, and that hosts can
  then be changed twice.
- A **lost** run says why: given up on (by whom), past its contact limit, or its worker was revoked.
  **How far it got** lists each host: in the step the run was in when contact was lost (it may be
  part-way, first in the list), "nothing was heard of it: whether it changed is not known" (the run
  may have gone on to it; in the API `place: "not-reached"`), changed at a step, through a step that
  reported no change, or failed. A host still in a step reads "in" it even if Ansible had not begun it there:
  the run's events say results, not what was about to happen. Only a host that failed or was at an
  end of the flow counts as finished. One that was changed on its way reads "changed at Apply
  config; what it did after that is not known", and where the run said nothing of changes, "whether
  it changed is not known" (in the API `finished: false` and `changeUnknown: true`).
- A run is also lost when the **server itself stopped** while its built-in worker ran it. It has the
  same **How far it got**, and **Run again…** with **Not finished**, **All** or **Choose** (on any
  worker its targets name, the server's own included). Hosts the server heard nothing of before
  the end are said to be unknown, never "not reached" as a fact: check them first. When it stopped
  (or a worker was killed) before the run said a word of any host, every host the run was for is
  listed that way, by its launch and its inventory.
- **Run again on another worker…** runs it again, never on the worker it was lost with:
  **Not finished** (every host that was not at an end of the flow, the default), **All**, or
  **Choose**. A real
  run over hosts that were part-way asks first, naming them, and offers **Check run instead**.
  The API: `POST /api/v2/runs/<id>/relaunch` with `"hosts": "not-finished"` and
  `"avoidWorker": true`.
- A **late report** (the worker came back after the run was lost) is shown on the lost run in a
  **Reported late** column and in its output ("Received from dc-east-2 at 22:31 UTC, after #42 was
  started on dc-east-1"). The run stays lost. A host the late report shows stopped in a step (the
  worker was told to stop the lost run) is still part-way, and **Not finished** offers it. A host
  the flow stopped short (a run limit or a stop step cut it off before its last step) is not
  finished either, though the late report says it ended: it reads **stopped** at the step it did
  not run, on the server and on the page.
- The hosts of a lost run read as a stopped run's do: a host that had not reached an end of the
  flow reads **stopped** at the step it was in, never "went well" or "not changed" on a guess; a
  late report's own outcome is said only in its notice.
- **Changed twice**: when a late report and the run again both changed a host, both runs say so,
  naming the hosts and the other run, the Inbox of who launched them and of the flow's operators
  has an item, and the audit log records `run.changed-twice`. Check those devices.
- The MCP tool `run_status` says when a run is out of contact or lost, with its worker, why, and
  the hosts that were part-way.

### When the container engine stops answering

A run's Ansible works in a container, which goes on when the server's connection to Docker or Podman
breaks. The run then follows the container again: its output goes on where it broke off, and the
exit code is the container's own.

While the engine does not answer at all (its service restarts, its socket is gone), the run stays
`running` and keeps its place, so no other run of the project takes its devices. A line under its
title and in its output says since when, that Ansible may still be changing hosts, and that the end
is not known. The API gives `engineAway.since`, and the MCP tool `run_status` says `engine-away`.
**Stop** and the run timeout are carried out as soon as the engine answers: the run ends only when
its container is gone.

When the engine does not come back, **Give up on it…** beside that line (operators of the flow and
administrators) loses the run now, with how far it got, so it can be run again. Its container is
removed once the engine answers; until then Ansible may still be changing hosts in it, and a run
again can change them twice. Look at the engine's machine first. The API is
`POST /api/v2/runs/<id>/give-up`.

A server that stops meanwhile records no end: the run reads **lost** at the next start, as what it
did is not known. Its devices are listed as far as they got, as for a run lost with its worker.
After any start, the server (and each worker) first removes the containers its last start left, and
takes no run until the engine confirms that none is left; its log says so. A run whose container was
removed this way was cut off: check its hosts.

A server that starts while the engine is away keeps asking for it, every few seconds, and takes runs
once it is back: no second restart is needed. A server in a container also asks the engine where its
data folder is on the engine's machine, and takes no run before it knows: runs would not find their
files. Meanwhile **Why it waits** says that `server` waits for its container engine. A server that
runs outside a container needs no such answer.

A run that was about to start as the engine went away, and whose container was never started, fails
with **Not started**: nothing ran on any device, or nothing after the approval.

Before a run the server asks its image how Ansible reads the repository's `ansible.cfg`, and pulls
an image that is not there first. When it gets no answer after three tries, a run whose repository
has `group_vars/`, `roles/`, plugins or the like at its top is **Not started** too, and says why:
without the answer it would run without them.

## Step by step

Tick **Step by step** on the **Launch** tab (or **Run ▾ › Run Step by Step** on the canvas) to pause
before each step or at your **pause points**. An operator of the flow has the debugger's toolbar over
the canvas, on the run's page and on the flow's: **Continue / Pause** (`F8`), **Step** (`F10`) and
**Stop** (`Shift+F5`).

- **The status line** under the canvas says where the run waits, for how long, whose pause point that
  is, what **Continue** does, and, to others, who may go on.

- **Resource limits while paused**: a paused run **keeps its container and its `AFS_MAX_RUNS`
  runner slot**, and counts toward `AFS_RUN_TIMEOUT_MINUTES`. With `AFS_MAX_RUNS_PER_PROJECT` at its
  default of `1`, a paused run **blocks other runs of that project** until it finishes or stops.
- Unanswered pauses stop automatically after `AFS_RUN_STEP_TIMEOUT_MINUTES` (`60` min), and paused
  runs cannot resume across a server restart.

## Dev runs

With `rw` on a workspace, **Check My Work on Server** in
[Ansible Flow Designer](https://github.com/ChistokhinSV/ansible-flow-designer) uploads uncommitted
local work as a temporary Git bundle (kept `AFS_DEV_KEEP_HOURS`, `24` h, under a hidden ref never
exposed on branches or pushed upstream) and runs it in **Check** mode only.

**Check…** on a flow being edited in the pages does the same with the flow's draft, before it is
saved ([Shared drafts](edit-flows.md#shared-drafts)): such a run is marked **draft**.

A dev run can name the environment and the inventory it runs in, in place of the launch
operation's: an environment of the project's workspace, and an inventory file of the uploaded
work. Runs of the branch always take the operation's.

The [API reference](/docs/api) lists every launch, run, SSE stream, step and relaunch call and who
may make it (see also [REST API and agents](api-and-mcp.md)).
