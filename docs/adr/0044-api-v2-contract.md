# ADR-0044: The 2.0 contract: /api/v2, a frozen /api/v1 facade, idempotent automation

- Status: accepted (2026-12-23, AFS-434); fixtures in `test/contract/`, kept true to the code by
  `test/unit/contract2.test.ts`
- Builds on: ADR-0042 (one launch template: operations), ADR-0038 (Run again), ADR-0041 (workers)
- Epic: AFS-428 (server), AFD-470 (designer). Comes before the designer and server work of 2.0.

## Context

1.4 renamed launch configurations and actions to operations, with no aliases (AFS-408). Of the
233 method and path pairs 1.3.1 described, 33 left the catalog and answer 410 with where they
went; 200 kept their address, but not always their JSON (`config` became `operation`, `putBack`
became `end`, `rolledBack` and `recovery`, `not-ok` now holds rollbacks, missing approvals and
stops). A client of 1.3.1 on a kept address can get a different meaning with no error. Run again
and approvals also need facts the 1.x API never carried: what plan the caller was shown, and
which retry is a resend.

The numbers come from the catalogs of the tags (`node scripts/contract-routes.mjs v1.3.1`):
1.3.0 and 1.3.1 describe the same 233 pairs, main describes 293. They count described routes,
including the worker protocol and administration, not clients.

## Decision

### 1. /api/v2, no version header

- The public REST moves to `/api/v2`. There is no intermediate step (no version header on v1).
  The web app, the designer, the collection, OpenAPI, the CLI and the examples move together.
- `GET /api/meta` (no version in its path) says the server version, the API versions it serves
  (`v2`, and `v1` with the routes of its facade) and the features of each. `GET /api/v1/meta`
  stays as it is.
- A new client reads `/api/meta` before its first write and refuses to write when it cannot tell
  (no answer, an older server, an unknown version). It never falls back to another API after a
  write whose result it does not know.
- The 33 moved routes keep answering 410 under `/api/v1`; their `movedTo` points at `/api/v2`
  once it exists. An unknown `/api/...` path answers a JSON 404, never the web app's page.
- Events (webhooks, run event streams, worker protocol, MCP) carry their own versions and are
  not tied to the URL prefix.

### 2. The /api/v1 facade (frozen at 1.3.1)

- Behaviour is that of the v1.3.1 tag. The first subset is the 14 routes in
  `test/contract/v1-facade.json`: the published trigger with its run and events, the
  launch-config launch, `GET /launch-configs/:id`, `/workspaces/:id/projects`,
  `/projects/:id/launch-configs`, `/runs`, `/runs/:id` and its events, `/view`, `/approvals`,
  `/output` and `/hosts`. Each gets a contract test built from the 1.3.1 catalog and answers;
  a route whose test cannot pass honestly moves to 410 instead.
- The facade maps onto the same services as v2: the same run plan, scope and policy. A v1 call
  never reaches more devices than its v2 counterpart, and never skips a required approval.
- Every answer carries `Deprecation`. The facade is removed in 2.1 (owner, 2026-12-23); `Sunset`
  carries that release's date once it is set. Use is counted per route and caller, without
  bodies or secrets.
- A write whose meaning changed answers 410 with the v2 route and how to move. It never runs and
  never redirects. An unknown filter value is refused, never widened to every run.
- `putBack` is always present (1.3.1 made it required): true only when the host rolled back and
  its recovery was verified; false otherwise, unknown included. A host a rollback took
  to an end that did not fail is `failed` with `ok: true`, as 1.3.1 said it, unless its recovery
  failed. An outcome 1.3.1 cannot represent is refused (409) rather than answered wrongly
  (`outcomes.json`).
- Webhook receivers set up before 2.0 keep the 1.3.1 payload (`run.config`) until switched.
- Administration, editing, publishing, schedules and grants are not carried to v1.

### 3. Old and new clients against old and new servers

| Client → server        | Expected                                                              |
| ---------------------- | --------------------------------------------------------------------- |
| 1.3.1 → 2.0            | facade routes answer as 1.3.1; everything else 410 or a clear refusal |
| 2.x → 1.3.1 or 1.4 RC  | `/api/meta` missing or without v2: refuse before the first write      |
| collection 1.3.1 → 2.0 | real results only; no partial change outside the facade               |
| collection 2.x → 1.3.1 | stops before writing unless a v1 adapter is chosen explicitly         |

Each row is a test. The 1.4.0-rc.10 baseline and the 2.0 RC are separate profiles of the same
contract suite, so a baseline answer is never mistaken for a 2.0 one.

### 4. Idempotency keys on mutating automation

- `Idempotency-Key` identifies a request by caller, endpoint (method and route with its ids) and
  key, kept 24 hours. The stored request (a hash of its body) is compared after the lookup.
- A matching repeat returns the earlier answer (the same run) after rights are checked again; a
  different body answers 409; a repeat while the first is unanswered answers 409 in progress. A
  resent request never starts a second run, even when the inventory changed in between.
- Required on v2 automated run starts (runs, Run again, published runs); optional on the v1
  facade. Two independent jobs use two keys and get two runs. Cases: `idempotency.json`.

### 5. Collection 2.0

- Speaks v2 only. Input aliases (`config`, `launch_config`) and cheap output aliases
  (`launch_config`, `config` beside `operation`) stay through 2.x; `removal_version` moves past
  2.x. The `launch_config` module keeps redirecting to `operation`.
- `ansible-playbook --check` sends no launch; `mode: check` queues a check run. The two are never
  mixed.

### 6. The other fixtures

| File                     | Holds                                                                   |
| ------------------------ | ----------------------------------------------------------------------- |
| `run-plan.json`          | the plan's facts, compared in full, and the `expect` fingerprint        |
| `scope.json`             | the rules bounding the devices a run may touch                          |
| `relaunch-reasons.json`  | Run again reasons and how today's host sets break into them             |
| `outcomes.json`          | outcome codes and their 1.3.1 rendering (`putBack`)                     |
| `approval-evidence.json` | what an approval keeps when it starts waiting (version 1), and its gaps |
| `impact.json`            | the impact model before and after a run (owned by the designer core)    |
| `formats.json`           | the flow formats each server reads                                      |
| `v1.3.1-routes.json`     | the 233 routes of 1.3.1, from the tag                                   |
| `moved-routes.json`      | the 33 moved routes and their stand-ins                                 |
| `v1-facade.json`         | the facade's routes and rules                                           |

The test checks what the code already says: the 33 moved routes are exactly what left 1.3.1,
`movedTo` maps each and its stand-in is served, the facade's routes were 1.3.1 routes, the outcome
codes are the host outcome's, and today's Run again sets are all named as reasons. The rest is
the contract the 2.0 work implements; each implementing ticket turns its part into tests.

## Consequences

- Every 1.x client changes at least its base URL; the facade buys time only for the routes it
  proves. Release notes name them and the exceptions; there is no claim of full v1 support.
- The server and designer RCs build against these files. A change to one is a contract change,
  reviewed as such, and the designer's side follows before a release moves the pin.
- The facade lives through 2.0.x only and goes in 2.1; idempotency keys are kept 24 hours (owner,
  2026-12-23).
- Not decided here: whether more v1 routes join the facade in 2.0.x after real use is counted.
