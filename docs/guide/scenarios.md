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

## When scenarios are checked

- **On each new commit** of a project's branch: a push to a project the server hosts, a fetch from
  its source that finds a new commit, or a flow saved in the pages. Every flow with a scenarios file
  is checked. Administrators turn this off with `AFS_SCENARIOS_ON_PUSH=off`
  ([Configuration](configuration.md)).
- **By hand**: whoever may launch the flow (`operator`, or `rw`) asks for a check of a commit
  (`POST /api/v1/projects/{id}/scenarios/checks`, or the MCP tool below).

A commit that changed nothing the scenarios read (a README, another flow, a step's message) gets
the verdict of the commit before it at once, "same as" that commit: the server compares the flow's
wiring, the scenarios file and the image, not the commit. One check of a project runs at a time;
a newer commit's check replaces an older one that still waits.

A check that loses its worker is given to a worker again, up to three times in all. A check that
takes longer than `AFS_RUN_TIMEOUT_MINUTES` ends in error, and its verdict stays "simulated only".

## Where checks run

Checks in Ansible go to the workers with all the tags of `AFS_SCENARIO_WORKER_TAGS` (default
`server`: the server's own worker), then to the last resort, as runs do ([Workers](workers.md)).
They need no inventory, no credential and no access to devices: a small worker in a lab can take
them all.

The image a flow's scenarios run in is the one of the flow's newest launch configuration, else the
workspace's only [environment](environments.md), else the server's default image.

Check jobs are not runs: they have no run number and are left out of Runs, the inbox and the
notifications of runs.

## Real runs need passing scenarios

A [launch configuration](launch-configurations.md) can say **Real runs need passing scenarios**
(`requireScenarios: true`). A real run of it is then refused unless the flow's scenarios at the
commit that would run passed in Ansible. A flow with no scenarios file does not pass. Check runs are
never held back.

- A launch by hand, through an action, an agent (MCP) or the Ansible collection is answered `409`
  with `error: scenarios_not_passed` and why: "Scenarios of Hello, Ansible at 1a2b3c4: simulated
  only: 2 of 2 passed, not passed in Ansible". The audit log records it as a refused launch.
- A schedule's fire is refused and recorded on the schedule, and its owner is told (the
  `schedule.refused` [notification](notifications.md)).

The option is off by default. A workspace can make it the default of its new launch configurations
(`requireScenarios` on `PATCH /api/v1/workspaces/{id}`).

## API and MCP

| Route                                          | What it answers                                                                       |
| ---------------------------------------------- | ------------------------------------------------------------------------------------- |
| `GET /api/v1/projects/{id}/scenarios?path=`    | A flow's verdict at a commit (`commit`, `branch`), and each scenario's hosts          |
| `GET /api/v1/projects/{id}/scenarios/history`  | The commits that changed the flow or its scenarios, newest first, each with a verdict |
| `GET /api/v1/projects/{id}/scenarios/verdicts` | The verdicts of the flows checked at some commits (the History page's marks)          |
| `POST /api/v1/projects/{id}/scenarios/checks`  | Checks a flow's scenarios now (`operator` on the flow), audited as `scenarios.check`  |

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
