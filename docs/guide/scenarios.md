# Scenario tests

[The guide](README.md)

A flow's **scenarios** say where each host must end when chosen steps fail: "a host that does not
answer stops there", "a failed change on `sw-edge-01` is rolled back". They live in git beside the
flow, as `<key>.scenarios.yaml` (`hello.flow.yaml` has `hello.scenarios.yaml`), and are written in
VS Code (the designer's Scenarios tab) or by an agent (`flow_scenarios`).

The server checks them for you, at each commit:

- **Simulated at once.** The server walks the flow's wiring for each scenario and says where each
  host would end. It costs nothing and answers in the same moment.
- **Verified in Ansible.** A worker runs each scenario through Ansible, with stand-ins for every
  step: nothing reaches a device, and no credential goes with the job. Each scenario's result
  arrives as it ends.

A flow's **verdict** at a commit is Ansible's where it ran (**passed** or **failed**), else the
simulation's (**simulated only**), else **not checked**.

## In the pages

- **The flow's page** says the verdict at the commit the canvas shows, on the line under the title:
  **Scenarios** `1 of 5 failed`. Click it (or open the flow's address with `?scenarios=1`) for the
  **Scenarios** panel above the canvas. The line, the panel and the canvas say the same verdict:
  after a save, the line reads the new commit again until its check shows.
  - **Commits on main**: the branch's commits that changed the flow or its scenarios, newest first,
    each with its verdict: **passed 5 of 5**, **1 of 5 failed**, **simulated only**, **not
    checked**, **being checked**, or **same as 4c5d6e7** when nothing the scenarios depend on
    changed. **Earlier commits** reads further back.
  - **One commit's scenarios**: pick a commit to see a row per scenario with its verdict and the
    hosts that ended elsewhere ("sw-edge-01: expected stopped, ended at done"), else where its hosts
    ended. A line says when it was checked, by whom or on a new commit, and in which image.
  - **Show on the canvas** (for the commit the canvas shows) puts that scenario's result on the
    canvas as a run, and on a phone scrolls the canvas into sight.
  - **Run scenarios** checks the commit picked now. Only who may launch the flow (`operator` on it,
    or `rw`) sees it. Each scenario's result comes as it ends; the panel reads them as they come.
    When nothing the scenarios depend on changed since a check, the verdict holds at once, and the
    page says so.
  - The panel sizes itself to its own width: beside the menu on a laptop the commits go above the
    scenarios. On a phone it is part of the page, which scrolls, not a box of its own.
  - A flow without scenarios shows **Scenarios** `none yet` to who may edit it (`rw`), and its panel
    says "No scenarios yet: add them in VS Code or ask an agent with flow_scenarios", with no list
    of commits and no **Run scenarios**. Others see no Scenarios on a flow that has none.
- **The canvas's Scenarios panel** (the top bar's Scenarios chip) shows the same verdicts, read
  only: what each scenario plants, where each host must end and its latest result, labelled "at
  a1b2c3d, Ansible". Its **Verify All in Ansible** and each scenario's **Verify in Ansible** ask the
  server for a check of the commit shown (all of the flow's scenarios are checked); they are shown
  only to who may check them. While the page says **being checked** (or **not checked** right after
  a save, until the server's check begins), the chip only counts the scenarios ("Scenarios · 2")
  and the panel marks each as being checked: the verdicts come once the check ends.
- **Editing a flow** (its draft), the canvas's Scenarios panel stays read only: each host's end is
  simulated on the draft as it is edited, beside the verdicts at the commit the draft began at. A
  draft is not verified: it is checked once saved.
- **The project's History** marks each commit with the verdict of each flow checked there:
  "Hello, Ansible: passed 2 of 2".
- **The launch form** says the verdict of the commit it will run in **What will happen**: "Scenarios at
  a1b2c3d: passed 5 of 5", a link to the flow's Scenarios panel. An operation that needs passing
  scenarios says when real runs are refused, with **Run scenarios** for who may launch; once pressed
  it says what came of it there, and the verdict when the check in Ansible ends. A refused launch
  says why, with **Run scenarios** and **The flow's scenarios**.

## When scenarios are checked

- **On each new commit** of a project's branch: a push to a project the server hosts, a fetch from
  its source that finds a new commit, or a flow saved in the pages. Every flow with a scenarios file
  is checked. Administrators turn this off with `AFS_SCENARIOS_ON_PUSH=off`
  ([Configuration](configuration.md)).
- **By hand**: whoever may launch the flow (`operator`, or `rw`) asks for a check of a commit
  (`POST /api/v2/projects/{id}/scenarios/checks`, or the MCP tool below).

A commit that changed nothing the scenarios read (a README, another flow, a step's message) gets
the verdict of the commit before it at once, "same as" that commit: the server compares the flow's
wiring, the scenarios file and the image, not the commit. Only a check of a commit in the checked
commit's own history counts, and only the newest one there: a check of another branch is never
reused, and when the scenarios changed after it (even if they were put back since), they are
checked again. One check of a project runs at a time;
a newer commit's check replaces an older one that still waits.

A check that loses its worker is given to a worker again, up to three times in all. A check that
takes longer than `AFS_RUN_TIMEOUT_MINUTES` ends in error, and its verdict stays "simulated only".

## Where checks run

Checks in Ansible go to the workers with all the tags of `AFS_SCENARIO_WORKER_TAGS` (default
`server`: the server's own worker), then to the last resort, as runs do ([Workers](workers.md)).
They need no inventory, no credential and no access to devices: a small worker in a lab can take
them all.

The image a flow's scenarios run in is the one the flow's newest operation runs in: its
[environment](environments.md), or the server's default image when it names none. A flow without
an operation uses the workspace's only environment, else the server's default image.

Check jobs are not runs: they have no run number and are left out of Runs, a flow's last run, the
inbox and the notifications of runs; a worker's Recent jobs mark them as scenario checks. A
project's first run is #1, also after checks.

## Real runs need passing scenarios

An [operation](launch-configurations.md) can say **Real runs need passing scenarios**
(`requireScenarios: true`). A real run of it is then refused unless the flow's scenarios at the
commit that would run passed in Ansible. A flow with no scenarios file does not pass. Check runs are
never held back.

A result counts only for what it looked at: the flow, its scenarios, the image the flow runs in, and
the way this version of the server checks. After an update of the server that checks more strictly,
or when the operation names another image, the scenarios read as not checked: run them again.

- A launch by hand, through a published operation, an agent (MCP) or the Ansible collection is answered `409`
  with `error: scenarios_not_passed` and why: "Scenarios of Hello, Ansible at 1a2b3c4: simulated
  only: 2 of 2 passed, not passed in Ansible". The audit log records it as a refused launch.
- In the launch form, a real launch whose scenarios have not passed is refused at the scenarios
  line before it is sent; a check run can still be launched.
- A schedule's fire is refused and recorded on the schedule, and people are told (the
  `schedule.refused` [notification](notifications.md)).

The option is off by default. It is in an operation's **Settings**, under the mode. A
workspace can make it the default of its new operations: an administrator ticks **New
operations start with "Real runs need passing scenarios"** on the workspace's **Access**
tab (`requireScenarios` on `PATCH /api/v2/workspaces/{id}`). Operations already there keep their
own choice.

## API and MCP

| Route                                          | What it answers                                                                                                              |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v2/projects/{id}/scenarios?path=`    | A flow's verdict at a commit (`commit`, `branch`), and each scenario's hosts; `text=true` adds the scenarios file as written |
| `GET /api/v2/projects/{id}/scenarios/history`  | The commits that changed the flow or its scenarios, newest first, each with a verdict                                        |
| `GET /api/v2/projects/{id}/scenarios/verdicts` | The verdicts of the flows checked at some commits (the History page's marks)                                                 |
| `POST /api/v2/projects/{id}/scenarios/checks`  | Checks a flow's scenarios now (`operator` on the flow), audited as `scenarios.check`                                         |

Reading needs `ro` on the flow. The MCP tool **`scenarios`** reads the same, for an agent: a flow's
verdict at a commit, or with `history: true` the verdict of each of its commits. `check: true` asks
for a check, only with a token made to allow run control ([API and MCP](api-and-mcp.md)).

An answer of `GET .../scenarios`:

```json
{
  "flow": "flows/hello.flow.yaml",
  "commit": "1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d",
  "branch": "main",
  "hasScenarios": true,
  "verdict": "failed",
  "words": "1 of 2 failed (A host that does not answer stops there on sw-edge-01)",
  "check": {
    "state": "failed",
    "passed": 1,
    "total": 2,
    "scenarios": [
      { "name": "Every host says hello", "state": "passed", "engine": "ansible" },
      {
        "name": "A host that does not answer stops there",
        "state": "failed",
        "engine": "ansible",
        "failedHosts": ["sw-edge-01: expected stopped, ended at done"]
      }
    ]
  }
}
```
