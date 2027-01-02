# Debug a run

[The guide](README.md)

A **debug run** pauses at your pause points and whenever a host fails, letting you inspect each
host's live variables, watch expressions across hosts, evaluate Jinja, and retry a failed step in
place. It runs on the same debug engine as
[Ansible Flow Designer](https://github.com/ChistokhinSV/ansible-flow-designer) in VS Code.

## Start a debug run

- Click **Debug** beside **Launch** on an operation's **Launch** tab. The **Pause before
  the first step** tick beside **Debug** also pauses before step 1 (ticked at first). Without pause
  points a debug run always pauses before step 1, so the tick stays on and says why.
- Choose **Run ▾ › Debug…** on a flow's canvas (debugs right in place on the flow page; with
  several operations it asks which to debug with). **Edit** while that run is paused
  asks first: the run keeps waiting, the canvas shows the draft with a line over it saying the run
  still waits and when it stops by itself, and after **Stop editing** it shows the run again.
- Choose **Run again ▾ › Debug this failure…** on a failed run's page to step into the failing step
  on the hosts that did not go well — in **Check** mode by default, or as a **Real** run (asks
  first, names the hosts, and re-asks any approvals).

**Who may debug**: people with **Edit** (`rw`) on the flow, administrators, and operators when an
administrator enables **Operators may debug** under **Govern › Access › Rules** (off by default
because debugging exposes non-secret host variables). Like any [step-by-step run](runs.md#step-by-step),
a paused debug run holds its container and runner slot while waiting. A debug run can run on a
[remote worker](workers.md#debug-runs-and-the-launch-dialog-on-a-worker): it is driven and inspected
the same way, and the status line names the worker.

## Pause points and failure filters

Click the top-left dot on any step to toggle a pause point, or right-click a step and choose **Edit
Pause Point…**:

- **Always**: pause before the step runs.
- **When a condition holds**: evaluate a Jinja condition per host (for example `vlan_id == 210`); if
  any host matches, all hosts pause and the status line names the matching hosts. A condition that
  cannot be an expression (`inventory_hostname ==`, an unclosed bracket or quote) is refused when
  you save it, with why, and the point stays as it was.
- **After N arrivals**: pause once `N` hosts have reached the step.
- **Log only**: render a masked message per host to **Debug Console › Log points** without pausing.
- **Failure filters**: toggle **A host failed** (on by default) and **A host is unreachable**.

Your pause points, conditions and watches are saved per user and flow on the server; editing them on
a running debug page updates that run from its next step.

While a debug run you launched goes, its pause points are the run's, and the run's page and the
flow's page show the same ones:

- A change on the **run's page** is the run's alone; your saved points stay as they were.
- A change on the **flow's page** goes to the run, and the points it then shows are saved as yours
  on the flow.
- When the run ends, the flow's page shows your saved points again; the next debug run starts with
  them.

## The debugger

When a debug run starts, the workbench opens around the canvas (or switches to **Flow · Debug ·
Console** tabs on a phone):

- **Floating toolbar** (drag sideways by `⋮⋮`), in the row of the canvas's top bar so it covers
  no step: **Continue / Pause** (`F8`, the filled button), **Step** (`F10`), **Retry** (at a failure
  pause), **Stop** (`Shift+F5`, filled red: it ends the run), and, on the flow's page, **Restart**
  once ended (a run's page has **Run again ▾** instead). A [step-by-step run](runs.md#step-by-step)
  has the same toolbar and keys. The keys work on the page and on the canvas. It steps aside while a dialog is open on the
  canvas, such as **Edit Pause Point…**. In full screen, **Exit full screen** sits at the end of
  the status line.
  - **Continue**, **Step** and **Retry** answer the pause you see. If someone else drove the run to
    another pause in the meantime, nothing is sent, and the page says where the run waits now.
- **Left side bar (`Run and Debug`, `Ctrl+B` / `Ctrl+Shift+D`)**:
  - **Variables**: inspect the selected host's **Step inputs**, **Host variables** (inventory,
    `set_fact`, registered results), **Flow data** (extra vars) and **Facts** (loaded on demand;
    values above `64` KB are truncated with their size noted). What you open stays open at the
    next pause (after **Step** or **Continue**), read again there.
  - **Watch**: type a Jinja expression and press `Enter`; click the compare icon on a row to group
    all paused hosts by value (it stays open at the next pause). A long value scrolls in its row.
    Type the expression without `{{ }}`: braces typed on one side only (`{{ vlan_id`) are left out,
    and Watch says so under the box until another host or pause is shown. Braces inside a quoted
    string (`"a}}b"`) are part of the string and allowed; outside one, `{{ }}` and `{% %}` are
    refused.
  - **Hosts**: all hosts held at the pause (failed or matching first). Selecting one updates
    Variables, Watch, Debug Console and canvas highlights.
  - **Pause points**: manage active points and failure filters. Clear a point's box to turn it off:
    your saved points no longer have it, but it stays listed in its place while the page is open,
    to turn back on with its settings. Click its name to show the step on the canvas, and click **Edit** (the
    pencil at the row's end) to open **Edit Pause Point…** for it on the canvas (on a point turned
    off, Edit turns it back on first).
- **Bottom panel (`Ctrl+J`)**: folded to its row of tabs until the run's first output, then it opens
  by itself. Once you fold or open it yourself, it stays as you left it, in this browser:
  - **Debug Console**: evaluate read-only Jinja expressions (`Enter`, `Shift+Enter` for newline, `↑`
    for history; `2` s limit; `lookup`/`query` and vault filters are refused). Braces typed on one
    side only are left out, and the line says so under its answer, as Watch does. Log point lines
    appear above it. Questions and answers stay for the whole run, under the step each was asked at.
  - **Terminal** and **Problems**: full Ansible output and per-host failure messages (at a
    failure pause too, on the run's page and on the flow's page).
- **Status line**: states why and where the run paused (at a failure pause where Retry is not
  offered, why not, in a few words: hover for the whole reason), who paused it, auto-stop countdown, and
  **Notify me at pauses** for background browser notifications. Once the run ended, it says how
  in the words of every run ("went well · in 2 min · 4 hosts"). A run stopped at a step names
  the step, also on its page opened later ("Stopped before Pre-checks · 4 hosts"); stopped at a
  failure pause, it names the hosts that failed the step and those that could not be reached
  apart ("Stopped after Check the host answers · 4 hosts unreachable").

A debug run opened after it ended shows its **Terminal**, or **Problems** when it failed. On the
flow's page the debugger stays once the run ends, with its outcome in the status line and
**Restart**; the side bar folds when nothing from the pauses was kept for it.

**Layout**: from 1101 px the side bar is beside the canvas at the width you leave it; from 861 to
1100 px it is narrower (a third of the room at most) and starts folded, and stays folded at a pause
(the status line says the pause; `Ctrl+B` or the activity bar opens it), still beside the canvas so
the paused step and the panel's tabs stay in sight; up to 860 px the parts are tabs, and on the
flow's page and the run's page the status line stays at the window's bottom while the page
scrolls; the Debug tab is as long as what it holds and scrolls with the page. `Ctrl+B`, `Ctrl+J`
and `Ctrl+Shift+D` work while the canvas has the focus too. What you fold yourself stays folded: no
pause opens it again.

**Retry** re-runs the failed step on the hosts that failed (asking first, because partial changes
from the failed attempt are not rolled back). Rolling subflows and failures outside a step's rescue
cannot retry in place — use **Run again** instead.

## Secrets, privacy and history

- **Secret masking and its boundary**: values from Ansible Vault (`vault`), `no_log` tasks
  (`no_log`), workspace credentials (`credential`), [secret providers](secret-providers.md)
  (`external secret`), secret-like variable names (`password`, `token`, `secret`, …) and copies
  derived from them (base64, JSON, case changes, substrings) are masked before leaving the runner,
  showing the reason rather than value or length. **One case is not caught**: a plain-text secret
  stored under a harmless variable name that appears in no credential, Vault or `no_log` task will
  show in Variables, Watch or the Debug Console (though the server still strips known credential values from terminal
  output as a second layer).
- **Who sees what**: only the person who launched the debug run and administrators can drive it, see
  variables or read pause conditions and log-point messages. Others see the canvas, the status line
  and the Terminal (the side bar starts folded for them, and they have no Debug Console); operators
  can still press **Stop**, which asks first, naming whose run it is and where it is paused, on the
  run's page and on the canvas of the flow's page alike. Every press asks at once, also on a slow
  server; when the run cannot be read, it says so and stops nothing. On the flow's page as on the
  run's page, the canvas shows a watcher no Step, Continue or Retry, and no failure bar or paused
  pill: the flow's page says above the canvas whose debug run it is and where it waits, with a link
  to the run's page, and the side panel has the failure's details. The server refuses
  them anyway. Every inspection query is recorded in the
  [audit log](audit.md) (`run.debug.inspect`, expression only, never the value).
- **After the run**: masked snapshots of opened scopes, watches and log points (up to `1` MB) stay
  under **What the pauses showed** until the run is deleted. Only who launched the run and
  administrators see them; for anyone else, Run and Debug says so, and Details and the Terminal
  show the run.

In the API and MCP, a debug run paused where a step failed has `pausedAfter` (that step's title)
instead of `pausedBefore`.

Pause points name steps by their ids. In the API (`/pause-points`, a launch's `step.points`, new
points for a run going, Run again) a step's key, such as `facts`, is taken as that step when no
other step of the flow has the same key. A point that names no step of the flow is refused (`422`,
naming the point) instead of being kept where the run would never pause.

The [API reference](/docs/api) lists `/api/v2/runs/:id/inspect`, `/debug`, `/step`, `/pause-points`
and `/watches` and who may call each (for MCP `run_inspect`, see
[REST API and agents](api-and-mcp.md)).
