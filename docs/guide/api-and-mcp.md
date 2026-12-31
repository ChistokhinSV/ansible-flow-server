# REST API and agents (MCP)

[The guide](README.md)

## The API

Every feature in the web UI is backed by `/api/v2` and documented in the server's OpenAPI 3.1
specification (`GET /api/v2/openapi.json`).

Open **Help › API reference** ([/docs/api](/docs/api)) for interactive documentation served locally
by the server:

- Browse endpoints by subject with request/response schemas and `curl` examples. Every route says
  what it answers; files, git and exports say their media type, and the OIDC sign-in addresses are
  redirects.
- **MCP tools**, at the top of the page: every tool of [/mcp](#agents-mcp) with what it does,
  whether it reads or changes, and which need a token that allows approvals or run control. Each
  tool's input is the model `mcp.<tool>` under **Models**.
- Click **Test Request** to call this server directly using your current browser session, or select
  **token** under **Authentication** and paste an [access token](people-and-sign-in.md#access-tokens)
  (kept in page memory only) to test scoped or read-only permissions. Write requests (`POST`, `PUT`,
  `PATCH`, `DELETE`) ask for confirmation and are audited normally.

```sh
curl -H "Authorization: Bearer $AFS_TOKEN" \
  "https://flows.example.com:8443/api/v2/runs?workspace=network&state=failed&limit=20"
```

- **HEAD** is answered as `GET` is, with the same rights and without the body; a stream of events
  answers `GET` only (405).
- **Names**: fields are named as the pages name things. An operation is `operation` everywhere: a
  run's `operation` (`{"id", "name"}`), a schedule's `operation` (its id) and the run filter
  `GET /api/v2/runs?operation=<id>`. A run started through a published operation has its title in
  `published`, and `GET /api/v2/operations/<id>/publication` answers `publication` (`null` when
  the operation is not published). Search results have the kinds `operation` and
  `published-operation`. The names of 1.3 (`config`, `action`) are gone at `/api/v2`: a
  run list asked with `?config=` is refused (400) with the new name.
- **Versions**: the API is `/api/v2`. `/api/v1` keeps only what 1.3 clients and older parts of
  the system still need, and is removed in 2.1:
  - 14 routes that start and follow runs, at their 1.3 addresses and in their 1.3 answers. A 1.3 script
    that uses only these goes on; of the 1.3 collection only `run` and `run_info` do
    ([Upgrading from 1.3](upgrading.md#scripts-that-call-the-api)):
    `GET /api/v1/runs` (with `?config=`), `/runs/<id>` with its `/view`, `/approvals`,
    `/output`, `/events` and `/hosts`, `/workspaces/<id>/projects`,
    `/projects/<id>/launch-configs`, `/launch-configs/<id>`, `POST /launch-configs/<id>/launch`,
    `POST /actions/<id>/run`, and `GET /actions/runs/<id>` with its `/events`. They run on the
    same rights, plans, scopes and approvals as `/api/v2`, and answer only the fields 1.3 knew:
    a run names its `config` and `action`, each host says `putBack` (true only when it rolled
    back and its recovery was verified), and what is new in 2.0 is left out. A host that failed
    and that a rollback took to a good end is `failed` with `ok: true`, as before; `ok` is false when
    its recovery failed. A value 1.3 had no word for is refused (409 `unrepresentable`): ask
    `/api/v2` for it. A `?config=` the server does not know is refused
    (400), never read as every run;
  - the worker protocol, git push hooks, the sign-in methods and the identity provider's
    callback, and `GET /api/v1/meta`.

  Every other `/api/v1` address answers 410 with `movedTo`, its `/api/v2` address; nothing runs. That holds
  for the new names too: `/api/v1/operations/…` is an address of `/api/v2` only.
  A page of the server left open over the upgrade is told to be reloaded.
  Every `/api/v1` answer carries `Deprecation: true`. **Govern › Settings › Upgrade report** lists
  who still calls `/api/v1`: each route and caller (a token by its name and owner), how often and
  when last.
  `GET /api/meta` says which versions the server speaks (`apis.v2`, `apis.v1`) and what each
  offers, and `summaryHtml`, how much HTML a summary may use. A client written for v2 reads it first and stops before it changes anything when `v2`
  is missing. An address the server does not know under `/api` answers 404 in JSON.
- **Sending a run start again**: a launch, a published operation's run or **Run again** may carry
  an `Idempotency-Key` header, any text up to 255 characters, new for each run. If the answer is
  lost and the request is sent again with the same key and body within a day, the answer is the
  first run (header `Idempotent-Replayed: true`); no second run starts, also when the server
  stopped after it made the run and before it answered. When the first request ended before it made
  a run (the server or its database stopped), the same key starts it. The same key with another
  body answers 409, and while the first is still being answered, 409 too. A script or system that
  signs in with a token or a signed link must send the header at `/api/v2` (else 428).
- **Who the page shows**: the server's own pages name the person they show in an `X-AFS-Person`
  header, and a request is refused (409 `other_person`) when somebody else has signed in meanwhile.
  A client need not send it: without it, nothing changes.

  ```sh
  curl -X POST -H "Authorization: Bearer $AFS_TOKEN" -H "Idempotency-Key: nightly-2026-12-23" \
    -H "Content-Type: application/json" -d '{"mode": "check"}' \
    "https://flows.example.com:8443/api/v2/operations/<id>/launch"
  ```

- **Numbers in inputs**: send a version or a long ID as text (`"17.0"`, `"664280945037056789"`). The
  run gets the number as written. Sent as a JSON number, `17.0` arrives as 17, and a whole number too
  long for JSON clients is refused (400).
- **Run what you were shown**: `POST /api/v2/operations/<id>/check` answers what a launch with the
  same body would run, as `plan` (the commit, the flow, the mode, the targets and devices in order,
  the inventory and its version, the inputs, credentials, image, the operation's worker targets and
  last resort (`workers`, absent when it uses the server's), approvals, the steps that
  change devices even in a check and, for a check run, `insideCheck`: the steps whose role, playbook
  or included file does so and those it is not known of, and `saved`: when each credential it uses
  and each stored secret input it takes was last saved, so one whose contents were replaced is
  another plan) and `expect`, a fingerprint of it. Send `expect` with the launch:
  if any of those facts changed in between, the launch answers 409 `plan_changed` with the plan as
  it is now, and nothing runs. A secret input shows only as `given` or `stored`. A real run started
  with a token at `/api/v2` must send `expect` (else 428 `plan_expected`); the run keeps its plan.
  **Run again** works the same with `POST /api/v2/runs/<id>/relaunch/check` (its plan also names the
  run and the hosts it is limited to; `devices` are those it would run on now and `added` those of
  them the run did not have, both absent where only Ansible can tell), and a published operation with
  `POST /api/v2/operations/published/<id>/check` (its runner sees the plan without the credentials;
  a signed link runs what its publication allows and need not send `expect`). Scheduled runs keep
  their plan too. Over MCP, `run_check` answers the `plan` and `expect` too, and `run_relaunch`
  answers them with `check: true`; a real `run_launch` or `run_relaunch` needs that `expect`, so an
  agent shows the person the plan before it changes devices.
- **A form and its run**: a published operation's form carries `seen`, a fingerprint of what it
  shows and would run. A page sends it back with the run (and may with `/check`): 409
  `operation_changed` with the `form` as it is now when the mode, the commit, the inventory or the
  form moved since, and nothing runs. A real run by a signed-in person's session that sends neither
  `seen` nor `expect` is refused (428 `page_outdated`: reload the page).
- **Changing settings**: a change (`PATCH`, and `PUT` of a publication or a group's members) may
  carry `was`, the settings as you read them (null: not set), as in
  `{"limit": "sw-edge-01", "was": {"limit": null}}`. If one of them is another by now, nothing is
  saved: 409 `changed_since`, with those settings as they are in `now`. Without `was` the change is
  made on what is there, and a setting left out stays as it is. `was` may be the whole object, just
  as the API answered it: what the server adds or works out (`updatedAt`, the last run, who uses
  it) and names that are no setting are not compared.
- **Fewer devices**: `devices` (host names, such as `["fw-01"]`) in a launch, a published run, a
  signed link's run or a check, and in MCP's `run_check` and `run_launch`, holds the run to those
  devices, and its plan and **Run again** too. Each must be a device the launch would run on. A name
  that is not, an empty list, and a launch whose hosts are a pattern or are known only when it runs
  are refused with 422, and nothing runs. As with a limit, a task a step delegates to another host
  still goes there: the plan's `stepDevices` says so.
- **MCP arguments**: a tool refuses an argument it does not know, or one of another type
  (`step: "true"` in place of `true`), and says what it takes. Nothing is dropped and nothing runs.
- **Pinned publications**: a published operation's `commit` is the commit it runs when pinned
  (`follow: true`: its branch's newest, by choice). `GET /api/v2/operations/<id>/publication/update`
  says what an update brings (the commits since, at most 50, and the files they change; `gone`: the
  fields its form loses, with the inputs `added` and the start values `unused`);
  `POST` the same with `{"to": "<latest>"}` runs that commit from then on (409 `latest_changed` when
  the branch moved since). `GET /api/v2/upgrade-report` (administrators) lists the publications and
  schedules with real runs that follow a branch, each with the commit it runs now, and in `unscoped`
  the publications with no device scope, in `unusedValues` the values kept for inputs that are gone.
  The answer of a save has the same `unusedValues` for the flows it changed, and in `stillOn` the
  published operations that go on with an older commit of what it changed.
- **Host outcomes**: in `GET /api/v2/runs/<id>/hosts` a host's `outcome` is one of the stable codes
  `changed`, `not changed`, `went well`, `failed`, `unreachable` (only when Ansible itself said so),
  `stopped` and `not reached`. A rollback (`rolledBack`), what is known after it (`recovery`) and a
  missing approval (`notApproved`) are separate fields. `effect` says what is known of the device
  itself, apart from what its steps reported to Ansible: `verified`, `none expected` or `unknown`
  (see [How each host went](runs.md#how-each-host-went)); MCP's `run_status` says it too, and
  `/api/v1` leaves it out. `reason` is one masked line,
  `{"kind": "reported", "text": ...}` from the failing task, or `{"kind": "generic", "text": "The
  step failed; see its output"}` where Ansible gave no cause. stderr is never in it, nor in the CSV
  or MCP's `run_status`, which says the same `reason`.
- **Run again by reason**: `GET /api/v2/runs/<id>/relaunch` answers `reasons`, each host of the
  run under one `code` (`failed`, `unreachable`, `stopped`, `not-reached`, `rolled-back`,
  `recovery-failed`, `not-approved`, `handled`) with its hosts and whether it is `preselected`
  (only `failed` and `unreachable`). `POST .../relaunch` (and `.../relaunch/check`) with
  `{"reasons": ["failed"]}` runs those hosts only; a reason with no host is refused with 422, and
  `reasons` with a `hosts` set is refused too. `hosts: "not-ok"` still works and takes every host
  that did not go well, rollbacks and missing approvals included. MCP's `run_relaunch` takes
  `reasons` too.
- **Device scope**: a publication's `scope` is `{"allow": ["edge", "fw-0?"], "max": 2}` (null: none;
  left out of a `PUT`, it stays as it is). Every launch of the operation, its check, a published run,
  **Run again** and a schedule answer 409 `outside_scope` with the `hosts` outside it when the
  devices they resolve to on the run's inventory leave it, exceed `max`, are none, or cannot be
  checked. The devices steps reach on their own (a step's `inventory_target`, `delegate_to`) count
  too; a plan lists them in `stepDevices` (`steps`, `by` target or delegate, `to`, `hosts`, or
  `unknown` with why they are known only when it runs). Someone with `rw` on the workspace may send `"engineering": true` on
  `POST /api/v2/operations/<id>/launch` (or `check`) to run outside it; the audit entry says
  `engineering`. `runOnOpen` is retired: it reads `false`, and a value sent is ignored.
- **Errors**: JSON `{"error": "<code>", "message": "<plain text>", "field"?: "<name>"}`.
- **Live streams**: follow runs (`GET /api/v2/runs/<id>/events`), the progress of a published operation and collaborative
  drafts over Server-Sent Events (`text/event-stream`). Each `output` event of a run has the text and
  `next`; after a dropped connection, ask again with `?from=<next>` to go on where you were, so no
  output is missed or sent twice.
  A stream whose reader lost access or is signed out ends with a `refused` event
  (`{"error": "forbidden" | "unauthorized", "message": "<plain text>"}`): do not connect again.
- **Inbox**: `GET /api/v2/inbox` returns everything needing attention across visible workspaces,
  without the items you marked read (`?read=1` lists them too, marked `read`). Each item has a
  `kind` and an `id`; `POST /api/v2/inbox/read` with `{"items": [{"kind": "failed", "id": "<run>"}]}`
  marks failed or lost runs, drafts and the certificate notice read. Approvals and paused runs
  leave when they are decided or continued.

## Agents (MCP)

AI coding and operations agents (Claude Code, Codex, Cursor and others) connect over Streamable HTTP
MCP at `/mcp` using a [personal or service-account token](people-and-sign-in.md#access-tokens). All
calls enforce the token owner's permissions (and optional workspace scope) and log under source
`mcp` in the [audit log](audit.md).

| MCP tools                                                                       | Purpose                                                                                  |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `project_list`, `flow_list`, `flow_describe`, `flow_validate`, `flow_reference` | Inspect workspaces, projects and flows (read-only; edit flows via Git or the web editor) |
| `operation_list`, `run_check`, `run_launch`, `run_relaunch`                     | Check what would run, launch a run, or re-run failed hosts                               |
| `run_list`, `run_status`, `run_output`, `run_stop`                              | Monitor runs (how each host went), read masked output, or cancel                         |
| `approval_list`, `approval_decide`                                              | List waiting gates; deciding requires a token minted with `mcpApprovals`                 |
| `run_step`, `run_inspect`                                                       | Drive step/debug runs and inspect paused variables; requires `mcpRunControl`             |
| `inbox`                                                                         | What needs the token's owner now, one line per item with its link and what they may do   |
| `inventory`                                                                     | A project's [inventory](inventory.md) as its files have it, masked; list only            |
| `environment_list`                                                              | A workspace's [environments](environments.md): image, whether it can be pulled, contents |
| `scenarios`                                                                     | A flow's [scenario](scenarios.md) verdicts; `check: true` requires `mcpRunControl`       |

`run_step`, and `POST /api/v2/runs/<id>/step`, take the `pause` that Step, Continue or Retry is meant
for (`pause.id` of `run_status`; `step.paused.id` of `/runs/<id>/view`): they are refused (409) when
the run waits at another pause by then. Send it always: without it the command answers whichever
pause is current.

`inbox` answers what the **Inbox** page shows: approvals the owner may decide (with the step and
who decides), their paused runs, their failed or lost runs of the last 7 days, their unsaved
drafts, and for administrators a certificate that ends within 30 days; then their runs that wait
for someone else. Items they marked read are left out unless `read` is true. `workspace` (a key)
narrows it to one workspace; a token made for one workspace sees only that one, and another key is
refused as out of scope. `since` is the start of the day the numbers count from (at most 7 days
back; by default the start of the server's day). Any token may call it, a read-only one too. A
line looks like this:

```text
- [network] Approval at step "Change approval" of Edge baseline #12 (run 0f3c…, real), launched by dana; you may decide it. https://flows.example.com/runs/0f3c… · since 2026-11-29T09:12:00.000Z. You may: review and decide it (on its page, or approval_decide with a token that allows it).
```

### Agent configuration examples

Keep your token in `AFS_TOKEN` and register `/mcp`:

**Claude Code**:

```sh
claude mcp add --transport http ansible-flow-server https://flows.example.com:8443/mcp \
  --header "Authorization: Bearer $AFS_TOKEN"
```

**Codex** (`~/.codex/config.toml`):

```toml
[mcp_servers.ansible-flow-server]
url = "https://flows.example.com:8443/mcp"
bearer_token_env_var = "AFS_TOKEN"
```

**Cursor** (`.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "ansible-flow-server": {
      "url": "https://flows.example.com:8443/mcp",
      "headers": { "Authorization": "Bearer ${env:AFS_TOKEN}" }
    }
  }
}
```
