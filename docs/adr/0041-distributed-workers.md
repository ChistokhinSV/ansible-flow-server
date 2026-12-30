# ADR-0041: 1.4: distributed workers

- Status: accepted (2026-12-04, epic AFS-221). The product owner took every proposal except open
  questions 5, 9, 10 and 14, which changed, then answered the questions those answers raised, two
  of them with changes (where runs go: ordered targets with conditions): see "Decisions of the
  product owner". The sections below say the decided design; nothing is left open. The mock-ups
  are in `docs/design/1.4/`. The acceptance scenarios are in the KB under the roadmap ("1.4
  Distributed workers: user scenarios").
- Builds on: ADR-0012 (the viewer), ADR-0021 (approvals by segment), ADR-0023 (MCP), ADR-0038
  (debugger, external secrets, streaming), ADR-0039 (Control Room 3, the menu), ADR-0040 (1.3).
  In the designer: the scenario tests (AFD-58, AFD-114, AFD-116) and the step driver (designer
  ADR-0039).
- Scope (KB "Roadmap: 1.2 to 1.5", section "1.4 Distributed workers"):

| Feature                                                        | Ticket  |
| -------------------------------------------------------------- | ------- |
| Remote pull workers: registration, tokens, tags and targeting  | AFS-50  |
| Server settings in the pages (administrators, found by Search) | AFS-200 |
| Scenario tests on the server, on workers, results per commit   | AFS-45  |
| UI exploration until clean                                     | AFS-229 |

## Context

What is there today, read at `main` (server 1.3.1, designer 1.3.1):

- **The queue is already pull-style** (`runs/queue.ts`). A launch puts a run in the `run` table as
  `queued`. A worker calls `claim(worker)` and gets a `Job`: the run, a lease token, the lease's end
  and the inputs in full. The lease lasts 60 s (`LEASE_MS`) and is kept by `heartbeat(id, token)`,
  which also says whether someone asked to stop the run. `start(id, token)` marks the moment the run
  begins to change anything. `finish`, `wait` (an approval) and `resume` end or park it.
  - `expire()` runs on a ticker. A lease that ran out **before** `start` puts the run back in the
    queue (at most 3 attempts, `MAX_ATTEMPTS`). **After** `start` the run is `lost` and is never
    started again: a real run may have changed devices halfway.
  - Every later call carries the lease token, so a worker whose lease was given away cannot finish
    or heartbeat a run it no longer holds.
  - Limits: `AFS_MAX_RUNS` (4) across the server and `AFS_MAX_RUNS_PER_PROJECT` (1). The claim takes
    the oldest queued run whose project is under its limit.
- **The only worker is the server itself** (`runs/executor.ts`). For each run it checks out the
  commit (`workdir.ts`), generates the flow's code with the designer, writes the credentials into a
  folder only the run's container sees (`credentials.ts`), signs in to a private registry and pulls
  the image (`registry.ts`, AFS-66), and runs the designer's `runFlow` in the execution environment
  container. What the run says (the designer's view about twice a second, output lines) goes to the
  hub (`hub.ts`) and to the run's output file in `AFS_DATA_DIR`.
  - Approvals (`approvals/gates.ts`): a real run of a flow with approvals runs segment by segment.
    At a gate the run records it and `wait`s, holding no worker. A decision puts it back in the
    queue, and the next claim continues with the segment the decision picks.
  - Step-by-step and debug runs (`stepping.ts`, ADR-0038 §1): the paused run keeps its container,
    its lease and its slot. Commands (`step`, `continue`, `retry`, `stop`) and the debugger's
    `inspect` go to the designer's `StepDriver` the executor holds. `inspect` waits for the answer
    in the request (100–150 ms at the median). Only the server that holds the driver answers;
    another answers 409.
  - The run gets `AFS_URL` and a run token (`AFS_TOKEN`) for the built-in Ansible collection, so a
    flow can launch or wait for another flow (AFS-116).
  - Probes (`probes.ts`, AFS-67): the launch dialog's "what will this touch" runs the designer's
    probe (`ansible-inventory`) in the launch's image on the server.
- **Environments** (AFS-32) are built on the server's container engine. Their images exist only
  there. Pushing them to a registry is AFS-71 (not built).
- **Settings** are environment variables and `.env`, read once at start (`config.ts`,
  `docs/guide/configuration.md`, 37 settings). Invalid ones halt startup. Some parts already have
  pages: sign-in, secret providers, the certificate, notifications, event streaming and the default
  image. The Server page (`serverPage.tsx`, ADR-0039 §10) lists those parts and links to each. The
  `setting` table keeps what the server remembers about itself (its installation id).
- **Scenario tests** live in the designer. A flow's `<key>.scenarios.yaml` lists scenarios: inputs,
  outcomes forced per step and host, approval outcomes, and where each host must end.
  - `simulateScenario(doc, s)` (`core/scenario/simulate`) judges a scenario in JavaScript, without
    Ansible, and says what it cannot model (`needsAnsible`).
  - `runScenarios(o)` (`@ansible-flow/node`, `scenario/runner`) runs each scenario as a stub build
    of the flow (every step replaced by its stub) on a local-connection inventory, with
    `ansible-playbook` in the execution environment. No device is reached and no credential is
    used. It returns a `ScenarioResult` per scenario: passed, each host's expected and actual end,
    what was forced, and the run summary.
  - The designer's CLI (`afd scenarios`) writes JUnit. The canvas already shows results it is given
    (`{type: 'scenarios', results, show}`, host → canvas) and asks to run them
    (`{type: 'runScenarios'}`, canvas → host).
  - The server reads scenarios files only for a flow's history (`historyRoutes.ts`). It runs none.

## Decision

### 0. Rules for every feature

- **A server with no remote worker behaves as 1.3 does.** The server's own executor becomes the
  **built-in worker**. It claims through the same queue with the same rules, and runs with no tags
  set go to it.
- **One queue.** Runs, scenario checks and probes are jobs in the `run` table, claimed with a lease.
  Nothing keeps a second queue.
- **Never started again by itself.** A job that started (`start` answered true) stays with its
  worker. When the worker falls silent the run is **out of contact**, not lost, and its worker may
  still finish it and report late. Only a person starts it again elsewhere (section 3). Scenario
  checks, which touch no device, are the exception: they are given again.
- **The worker holds nothing between jobs** but its token, its image cache, a cache of
  repository snapshots by commit, and the reports it could not send yet (section 3). Secrets come per job and go when the job ends.
- **Pull only.** A worker opens every connection, over HTTPS, to the server. The server never
  connects to a worker, so a worker behind NAT or a firewall that allows only outgoing HTTPS works.
- **Every new route is listed in `api/catalog.ts`** with its access level, its audit action and its
  answer's schema. Worker routes have their own access level, `worker`.
- **The protocol only grows.** Designer messages and config flags added here are optional and off
  by default. VS Code does not change.

### 1. Remote pull workers (AFS-50)

#### 1.1 What a worker is

A **worker** is the server's own package run as `afs worker`: the same image
(`ghcr.io/chistokhinsv/ansible-flow-server`) or npm package, started with the command `worker`.
It has no database, no web pages and no listening port. It needs:

- a container engine (Docker or Podman), as the server's built-in worker does;
- outgoing HTTPS to the server, and to the registry its images come from;
- network reach to the devices its runs touch.

**Options considered:**

1. **The same package, a `worker` command (chosen).** The worker runs the executor's code, with
   the same designer pin. A run on a worker does exactly what it does on the server. One image to
   build, scan and release.
2. **A separate small image.** Smaller (no web bundle, no database drivers), but a second release
   artefact that must carry the same designer packages. The size saved is small next to an
   execution environment image. Open question 1.
3. **Ansible Runner's receptor mesh, as AWX does.** It brings its own control plane, TLS mesh and
   work-unit model. It would be a second way to run flows beside the designer's `runFlow`, which
   is what makes a run on the server match a run in VS Code.

**Version rule:** a worker takes jobs only from a server of exactly its own version. A worker of
another version registers and heartbeats, shows "update needed: the server is 1.4.2" on its page,
and takes no job. The job protocol has its own number (`protocol: 1`), so a later rule can be
looser (open question 2).

#### 1.2 What runs where

| On the server                                                                     | On the worker                                                                    |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Launch checks, inputs, access, audit, schedules, approvals and their decisions    | Unpacking the commit, generating the flow's code with the designer               |
| The queue: who gets which job, leases, lost and requeued jobs                     | Signing in to the registry and pulling the image                                 |
| Resolving credentials, including external secret providers (AFS-47)               | Writing the job's credentials into its secret folder, removing them at the end   |
| The run's record, its output file, its view, the hub that pages and scripts watch | Running `runFlow` (or `runScenarios`, or the probe) in the execution environment |
| The debugger's routes; pause points and watches kept per person                   | The step driver of a paused run, and the answers to `inspect`                    |
| Environment builds, the default image                                             | Masking the job's secret values before any line leaves (the server masks again)  |
| Scenario simulation (JavaScript, no image)                                        | Scenario verification in Ansible                                                 |

#### 1.3 Registration and tokens

An administrator registers a worker on **Workers › Register a worker** (mock-up
`worker-register`):

- **Name** (`dc-east-1`, unique), **tags** (section 2), **workspaces** it may run (all, or a
  list), **slots** (jobs at once, default 2; see "Slots" below).
- **Register** makes a **registration token** (`afsr_…`): one use, valid for 1 hour, shown once.
  The dialog shows it inside a ready command:

  ```sh
  docker run -d --name afs-worker --restart unless-stopped \
    -v /var/run/docker.sock:/var/run/docker.sock -v afs-worker:/data \
    -e AFS_SERVER_URL=https://flows.example.com:8443 \
    -e AFS_REGISTRATION_TOKEN=afsr_… \
    -e AFS_SERVER_FINGERPRINT=sha256:4F:9A:… \
    ghcr.io/chistokhinsv/ansible-flow-server:1.4.0 worker
  ```

  and the same for Podman and for the npm package.
- **First start:** the worker calls `POST /api/v1/workers/register` with the registration token,
  its version, its engine and its OS. It gets back its id and a **worker token** (`afsw_…`), which
  it keeps in its data folder (mode 0600). The registration token is then spent. The server keeps
  only a hash of each token.
- **A registration not used within the hour** stops working. **New token** on the worker's page
  ("waiting to start") makes another.
- **What the worker token may do:** call the `/api/v1/worker/*` routes, and nothing else. Per job,
  it may fetch only that job's snapshot and secrets, and only while it holds the job's lease. It
  cannot read projects, runs, people or settings.
- **Rotation:** every 30 days the heartbeat's answer carries a new worker token. The old one keeps
  working until 10 minutes after the new one is first used, so a worker that misses the answer is
  not locked out, however long it is away (AFS-531). An administrator
  can also press **Rotate token** on the worker's page.
- **Revoke** (the worker's page): the token stops working at once, so the worker can send no late
  report either. Its started runs become `lost` at once, and its claimed jobs that had not started
  go back to the queue. Revoking asks first, names those runs, and says that what the worker still
  holds will never arrive.
- **Drain:** the worker takes no new job, ends the ones it has, and then shows "drained". Used
  before an update. **Resume** undoes it.
- **Remove:** a revoked or drained worker with no job can be removed. Its runs keep its name.

**Slots: the per-worker job limit.** A worker runs up to its **slots** jobs at once, set at
registration and editable on its page (1 to 32). A paused debug run holds its slot. Lowering the
slots never stops a running job: the worker takes no new one until it is under the new number.
The built-in worker's slots are `AFS_MAX_RUNS`.

**No local queue.** A worker claims a job only when it has a free slot, and holds nothing waiting
beside its running jobs. Options considered:

1. **No local queue (chosen).** Every job that is not running is in the server's queue, where any
   worker of its targets can take it, it can move to a fallback target (section 2), Stop cancels
   it at once, and the queue view says truthfully why it waits. A worker that loses contact holds
   no job it has not started.
2. **A small bounded local queue** (one or two jobs claimed ahead, their snapshot and image fetched
   while the slots are busy). It saves the seconds of unpacking and pulling, but a job sitting
   behind a long run on one worker waits there while another worker is free, and a worker that
   falls silent holds jobs nobody else may take until their leases end. The seconds saved are small
   next to a run, and the snapshot and image caches already save most of them.

Between `claim` and `start` (unpacking, pulling, writing secrets) a job is "preparing" and holds a
slot; that is the only time a worker holds a job it has not started.

**Workers registered by workspace administrators** for their own workspaces would spread the
load of running workers, but they would run code of other workspaces only if an administrator
allowed it. In 1.4 only administrators register workers (open question 6).

#### 1.4 TLS and the server's certificate

- The worker checks the server's certificate against the system's CAs and `AFS_CA_FILE` (a PEM
  bundle), as the server does for its outgoing connections.
- **A self-signed or private certificate:** `AFS_SERVER_FINGERPRINT` (the certificate's SHA-256,
  shown in the registration dialog) pins it, and then no CA is needed.
- **Renewal under a pin:** when an administrator installs a new certificate (Server certificate
  page), the heartbeat answer carries the new fingerprint for 7 days before and after the switch.
  The worker keeps both, so it survives the change. The certificate page warns that pinned workers
  that have not heartbeated in that window will fail, and names them.
- **Plain HTTP** is refused, except to `localhost` and `127.0.0.1` (tests). Behind a proxy that
  ends TLS (`AFS_TLS=off`), the worker speaks HTTPS to the proxy.
- The worker sends its token only in the `Authorization` header and never follows a redirect to
  another host.

#### 1.5 The job protocol

All calls carry the worker token. Calls about one job carry the job's lease token too.

| Route                                                                   | What                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/v1/workers/register` `{registration, version, engine, os}`   | Spends a registration token: `{id, token, heartbeatSec, leaseSec}`. 401 when it is spent or out of date                                                                                                                                                                                                                                            |
| `POST /api/v1/worker/heartbeat` `{jobs: [{id, token}], free, images?}`  | Every 15 s. Keeps every lease the worker holds, in one call. Answers per job `{ok, cancel}`, and `{drain, token?, fingerprints?, settings}`: a new token at rotation, the certificate fingerprints, the timeouts                                                                                                                                   |
| `POST /api/v1/worker/claim` `{free, wait?}`                             | The oldest job the worker may take (section 2), with its lease: run, kind, lease token, the image, inputs (secrets left out), `limitHosts`. Waits up to 25 s for one (long poll). 204: none                                                                                                                                                        |
| `GET /api/v1/worker/commands?wait=25`                                   | What the server asks of the worker's jobs: `stop`, `step` (`step`, `continue`, `pause`, `retry`), `inspect` with its request id, `points` (pause points changed). Long poll; a command is answered by the next event batch or the next `commands` call                                                                                             |
| `GET /api/v1/worker/jobs/:id/snapshot`                                  | The repository at the job's commit, as a `tar.gz` (`git archive`), or a dev run's bundle (AFS-26). The worker keeps snapshots by commit, up to `AFS_WORKER_CACHE_MB` (2 GB), oldest out                                                                                                                                                            |
| `POST /api/v1/worker/jobs/:id/secrets`                                  | The job's credentials, resolved now (vault and external providers included), the registry sign-in and the run token for the collection. **Once per attempt**: a second call is 409. Only while the lease holds and the job has not ended                                                                                                           |
| `POST /api/v1/worker/jobs/:id/start`                                    | `start(id, token)`: from here the job is the worker's alone; if the worker falls silent the run is out of contact (section 3). The worker runs nothing that touches a device before this answers true                                                                                                                                              |
| `POST /api/v1/worker/jobs/:id/events` `{seq, items, late?}`             | What the job says, in order: views (at most 2 a second), output lines, step records, `inspect` answers, segment ends, each with the worker's time. `seq` makes a resend harmless. Answers the last `seq` kept. A started job's token stays good for its report after contact is lost (section 3); 409 for a token of an attempt that never started |
| `POST /api/v1/worker/jobs/:id/wait` `{gate}`                            | The run stops at an approval gate (`wait`). The worker frees the slot and removes the job's folder and secrets                                                                                                                                                                                                                                     |
| `POST /api/v1/worker/jobs/:id/finish` `{outcome, error?, hosts?, view}` | `finish`: how it ended. The server writes the record and tells the hub                                                                                                                                                                                                                                                                             |

- **Snapshots, not git.** The worker never clones. It needs no git credential, and hosted projects
  (which live only on the server) work the same as mirrored ones. Library copies are inside the
  flow file already (ADR-0027), so the snapshot is enough. Submodules and
  Git LFS files are in neither the snapshot nor the server's own checkout: a commit that names any
  is refused at launch (AFS-492).
- **Images:** the job names its image as the run does today. A private registry's sign-in comes in
  the secrets answer and goes to the engine on its input, as `registry.ts` does. An image built on
  the server (an environment) can be pulled by a worker only from a registry, which AFS-71 adds
  (open question 8). Until an environment has been pushed, a job that names it is not given to a
  remote worker, and the queue says why ("Edge EE is built on the server only: push it to a
  registry").
- **Output:** the server keeps the output file and the view, as today, from the events. A page
  watching the run sees the same stream from the hub, wherever the run goes.
- **The collection inside a run** gets `AFS_URL` (the run URL the server gives in the job, from
  `AFS_RUN_URL`) and a run token, as today. The worker's network must reach that URL; the worker's
  page warns when a run's call to it failed.

#### 1.6 The built-in worker

- The server's executor claims as the worker `server`, in process (no HTTP), with the tags of the
  setting **Built-in worker tags** (default `server`) and `AFS_MAX_RUNS` slots.
- **Built-in worker** can be turned off (setting, section 4). Then only remote workers run jobs.
  The Workers page lists `server` first, with "built in" and its switch.
- `AFS_MAX_RUNS` becomes the built-in worker's slots. A remote worker's slots are its own. The
  per-project limit (`AFS_MAX_RUNS_PER_PROJECT`) stays one count across all workers: two runs on
  the same devices from two sites at once is still rarely meant.

#### 1.7 Health

- **Online:** a heartbeat in the last 45 s (three missed). **Offline** after that, with "last seen
  4 minutes ago". **Draining**, **drained**, **revoked**, **update needed** as above.
- The worker reports with each heartbeat: free slots, its engine and version, free disk in its data
  folder, and the images it holds (names and digests, at most 200).
- **Alerts:** a worker offline for 10 minutes is told to the administrators (inbox item and the
  notification channel `worker.offline`), once per outage. Runs waiting longer than the queue wait
  (section 2) also are.
- `/metrics` gains `afs_workers{state}`, `afs_worker_slots{worker,used}` and
  `afs_queue_waiting{reason}`.

### 2. Targeting: tags, targets, the queue view, no match

**Tags** are short lowercase words (`site-a`, `zone-dmz`, `gpu`): letters, digits and `-`, at most
32 characters, at most 16 per worker.

- **A worker has tags.** The built-in worker has `server`.
- **Matching:** a worker may take a job when it is in the job's target (below: it is the named
  worker, or it has **every** tag of a tag target, open question 4), it may run the job's
  workspace, it has a free slot, its version matches, and it holds or can pull the image (section
  1.5).
- **Which worker:** among the workers that may take a job, the job goes to whoever claims first.
  A worker claims only with a free slot, so a busy worker asks less often. The oldest queued job
  goes first, as today, and a job no worker can take does not hold back others behind it.

**Targets** (decided, new questions 1 and 2). A launch configuration says where its runs go as an
ordered list of **targets** (mock-up `launch-tags`), on its Settings beside the image:

- **The main target**, then up to four **fallback targets**. Each target is either **a named
  worker** (`dc-east-1`) or **a set of tags** (`site-a`: every worker with all of them, a pool).
  One configuration so describes a pool of workers and where to go when it is not there, in one
  place.
- **Each fallback has a condition and a wait:** it is used when the target before it has met one
  of its conditions for its wait without a break. The conditions, each about the workers of the
  target that may run the job:

| Condition       | The target before it…                                                                                                                 |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `offline`       | has no such worker online: offline (no heartbeat for 45 s), revoked or removed. Also when it cannot run the job's image (section 1.5) |
| `busy`          | has workers online, and every slot of theirs is taken by other jobs                                                                   |
| `draining`      | has online workers, all of them draining or drained                                                                                   |
| `update-needed` | has online workers, all of them needing an update to the server's version                                                             |

- **Defaults:** a new fallback's condition is `offline` only, and its wait 5 minutes. When the
  main target is merely busy, the run waits in the queue for that worker or pool; it moves on only
  when a fallback says `busy`.
- **Reached targets stay open:** a run that moved to a fallback may still be taken by any target
  it reached before. When the main worker comes back first, it takes the run. A run moves forward
  one target at a time, never back, each move recorded.
- **The project's limit** (`AFS_MAX_RUNS_PER_PROJECT`) is not `busy`: moving would not help, so a
  run waiting for its project waits where it is.
- **The last resort** comes from the server's settings (section 4): a target, a condition and a
  wait, by default the built-in worker `server`, `offline`, 5 minutes. It is used after the last
  target of the configuration, as one more fallback. A configuration may turn it off (**No last
  resort**): then its runs only wait. A last resort that is already one of the configuration's
  targets is not added twice.
- **A configuration with no targets** has one main target, the setting **Default worker tags**
  (default `server`), and the last resort. So a 1.3 configuration keeps running on the server, and
  a new worker gets no run it was not meant for (open question 3).
- **A named worker** is kept by its id, so renaming it changes nothing. A removed or revoked one
  counts as `offline`, and the configuration's Settings and the Workers page say which
  configurations name it. Revoking or draining a worker that is some configuration's only target
  says so before it is done ("Edge baseline (real) names only dc-east-1, and has no last resort").
- **Actions and schedules** use their configuration's targets. Dev runs from VS Code (AFS-26) use
  the configuration's targets too.
- **The run keeps the targets it was launched with** (`run.targets_json`, the last resort
  resolved), so changing a configuration or the settings does not move runs already queued.
- **Per job:** an approval's next segment and a probe are new jobs: each starts again at the main
  target and walks the list by itself. Scenario checks go to their own setting's tags (section 5),
  then the last resort.
- **It is said:** each move is recorded on the run ("Moved to `site-a` at 21:43: dc-east-1 was busy
  for 5 minutes"); the queue view, the run's page and the audit (`run.fallback`) say so, and the
  run's page names the worker it then ran on.
- **Real runs move too**, as the configuration says; whoever sets the configuration sees its
  targets and conditions on its Settings and in the launch form.
- **The queue wait** (setting, default 60 minutes, counted from the launch) limits the whole list:
  then the run fails, "No target took it in 60 minutes: dc-east-1 (busy), `site-a` (busy),
  dc-west-1 (offline), `server` (not reached)", and the inbox says so. It counts the wait for a
  worker only: not while a worker is there for the run and its project's limit alone holds it, and
  it begins anew after that, after an approval, and when a worker took the run and never started it.
  A remote worker that was added and never started brings no queue wait to runs the built-in worker
  takes.

**The launch form** says where the run will go: "Runs on dc-east-1 (1 of 2 slots free). If it is
offline or busy for 5 minutes: a worker tagged `site-a`. If those are offline for 10 minutes:
dc-west-1. Last: `server`". When the main target has no worker online, it says so before Launch.

**No match at launch:** no target of the configuration, the last resort included, has a
registered worker that may run the workspace (a typo, removed workers): the launch is refused with
422, "No worker can run this: dc-east-9 is not registered, no worker has the tags `site-b`, and
the configuration has no last resort". A schedule's launch fails the same way and is told to its
owner as a failed schedule run is today. Saving a configuration with a target no worker matches is
allowed, with a warning, since the worker may be registered later.

**The queue view** (mock-up `queue`): **Runs › Queue**, for anyone, showing the queued runs they
may see, oldest first:

- the run, its flow and configuration, who launched it, how long it has waited;
- its targets, the one it has reached marked;
- **why it waits**, in plain words: "waiting for a slot: dc-east-1 runs 2 of 2; moves to `site-a`
  in 3 minutes if it stays busy", "the project network/edge runs 1 of 1 at once", "no worker tagged
  `zone-dmz` can take it: dmz-1 needs an update; no fallback, no last resort", "moved to dc-west-1
  after 10 minutes: no worker tagged `site-a` was online; waiting for a slot", "Edge EE is built on
  the server only";
- **Stop** for those who may stop it, as on the run's page.

Administrators also see a strip of the workers with their free slots above the list.

**The run's page** (mock-up `run-worker`) names the worker in its Details: "Ran on dc-east-1
(tags site-a)", and per segment when the segments of an approval ran on different workers. Runs
lists gain a **Worker** column (hidden at 390 px) and a filter.

### 3. Failure handling

**A worker falls silent** (crash, reboot, network cut). Decided (open questions 9 and 10): the
worker finishes what it started and reports later; the server waits for it before calling the run
lost.

**On the worker, while it cannot reach the server:**

1. **It finishes the jobs it started**, under the run timeout and the step timeout, which it
   enforces itself.
2. **It starts nothing else.** A job it claimed but had not started (preparing) is dropped: its
   `start` call cannot be answered, and the worker never runs a device-touching step without that
   answer. On the server that job's lease ends and it goes back to the queue (at most 3 attempts,
   as today), where another worker of its targets takes it. It claims nothing new.
3. **It keeps the report** of each started job in a spool in its data folder: every event in order
   with its `seq` and the worker's time, each segment end and the finish. Events are masked before
   they are spooled, as before they are sent, and the job's secret folder is removed when the job
   ends, as always. The spool holds up to `AFS_WORKER_SPOOL_MB` (500 MB) in all; past it, a job
   keeps its first and last 10 MB of output and every view, step record and finish, and the report
   says how many lines were dropped (new question 6).
4. **At a gate or a pause:** a real run that reaches an approval ends that segment and keeps it in
   the report; the gate opens on the server only when the report arrives (its timeout counts from
   then). A debug or step run paused waits for commands it cannot get, until the step timeout
   stops it.
5. **When it reaches the server again** it sends each job's spooled report, oldest first, then its
   heartbeats as usual. Its token is still good unless revoked.

**On the server:**

| State (word on the pages) | When                                                                                                    | What the run's page says                                                                                                                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| running                   | heartbeats come                                                                                         | as today                                                                                                                                                                                                    |
| **out of contact**        | a started job's lease ran out (60 s without a heartbeat)                                                | "Out of contact: dc-east-2 was last heard at 22:14, during Apply config. It finishes the run and reports when it reconnects. If nothing comes by 02:15 the run is lost." Hosts read "not known since 22:14" |
| running again, or ended   | the report arrives before the limit                                                                     | the output fills in, marked "reported at 22:41 by dc-east-2 (27 minutes late)"; the run goes on or ends with the reported outcome                                                                           |
| **lost**                  | nothing came by the **contact limit**, or a person pressed **Give up on it**, or the worker was revoked | the lost report (below)                                                                                                                                                                                     |

- **The contact limit** is the end of the run's own timeout (its start plus `AFS_RUN_TIMEOUT_MINUTES`)
  plus 15 minutes. The worker stops the run at its timeout itself, so after that nothing can still
  be changing devices; only the report is missing (new question 4).
- **Out of contact is a kind of running** in the database (`state = 'running'` with
  `contact_lost_at`), so it still counts against the project's limit (it may still be changing the
  same devices), and lists, filters and the API show it as "out of contact".
- **Not started** jobs whose lease ran out go back to the queue at once, as today: "dc-east-2 went
  away before the run started; queued again".
- **Who is told:** the person who launched it and the flow's operators get an inbox item ("Out of
  contact"), and a notification `run.out-of-contact` once; the worker's own offline alert (section
  1.7) goes to administrators.
- **Give up on it** (operator on the flow, or an administrator): marks an out-of-contact run lost
  now, so it can be run again elsewhere before the limit. It asks first: "dc-east-2 may still be
  running it. If it is, hosts can be changed twice when you run it again".

**Stop while out of contact:** Stop is recorded at once ("Stop asked by Dana Whitfield at 22:20")
and the page says "dc-east-2 is out of contact: it stops the run when it reconnects, and may change
hosts until then". The command waits in `worker_command`. On reconnect the first heartbeat answers
`cancel`, and the worker stops the run if it is still going. If the report shows the run had
already ended, the reported outcome stands, and the page says "Stop asked at 22:20, after the run
had ended at 22:18 (reported late)". Stop on a run whose worker was revoked is not needed: it is
lost.

**A network blip** shorter than the lease (60 s): events are resent with their `seq`, nothing is
lost, the run never shows out of contact.

**Fencing:** every job call carries the lease token. A token of an attempt that never started gets
409 on every call, and the worker drops that job (it touched no device). The token of the attempt
that started stays good for that run's report (events, segment ends, finish) whatever the run's
state, until the worker is revoked; it never gets new secrets, snapshots or commands after the run
ended.

**Late reports** (a report that arrives after the run left `running`):

- **The run was lost and nobody ran it again:** the report is added to the output under "Received
  from dc-east-2 at 06:40, after the run was lost", the host lines are filled in from it, and the
  run stays `lost` with "its worker reported later: succeeded on 3 hosts, failed on 1". The run's
  record keeps both: lost at 02:15, reported at 06:40.
- **The run was lost and run again** (below): both runs are kept as they are, and both say plainly
  what happened (section "A late report after a run again").
- **Audit:** `run.out-of-contact` (the server: run, worker, step, last contact), `run.contact-back`
  (the worker: how late, how many events), `run.late-report` (after lost: the run, the worker, the
  outcome reported, the counts, and the run again's id if any), `run.give-up` (who).

**The lost report** (mock-up `run-worker`), on the run's page, in the inbox item and in the
`run.ended` notification:

- the worker, its last contact, and why it is lost (the limit passed, given up by whom, the worker
  revoked);
- **how far it got:** the step the run was in, and per host its last known place: "changed at
  Apply config", "in Apply config when contact was lost", "not reached";
- the hosts that may be part-way through, said first.

Runs lists gain a **lost** filter (and **out of contact**), and Home's inbox lists lost runs until
read (ADR-0040 §8).

**Run again on another worker** (a person's choice, never by itself):

- The lost report offers **Run again on another worker…**: the Run again dialog (ADR-0038) with the
  run's targets and "not on dc-east-2" while that worker is out of contact or
  revoked. The hosts start as **not finished** (in progress or not reached), a new host set beside
  ADR-0038's; all hosts or a choice are one click away.
- **A real run asks to confirm**, naming the hosts that were part-way: "sw-edge-03 was in Apply
  config when contact was lost. Running it again may apply the change twice. Run again on 2 hosts
  for real?". A check run does not ask.
- The new run records `relaunchOf` with the hosts it took, as today.

**A late report after a run again:**

- The first run's late report is kept on the first run, marked "Received from dc-east-2 at 23:20,
  after #418 was started on dc-east-1 at 23:05". The first run stays lost.
- **Both runs say it at the top**, in the same words: "Hosts changed by both runs: sw-edge-03 was
  changed by #406 at 22:16 (reported late) and by #418 at 23:06. Check these devices." The hosts
  come from both runs' per-host outcomes (changed in both).
- An inbox item goes to who launched each run and to the flow's operators, and stays until read.
  The audit's `run.late-report` names both runs and the hosts changed twice.
- Nothing is undone or run by the server: what to do with a device changed twice is a person's
  call.

**Run timeout:** `AFS_RUN_TIMEOUT_MINUTES` is enforced by the worker (it stops the run) and by the
server (a run still in contact that the worker did not end within 2 minutes after is failed; a
run out of contact waits for its contact limit instead).

**Debug runs and step-by-step runs on a worker:**

- The paused run keeps its container, its slot and its lease on the worker, as on the server.
- **Step, Continue, Pause, Retry, Stop** go through `commands`. **Pause points changed** on the
  canvas go as `points`.
- **`inspect`** (variables, evaluate, watch): the server's route sends `inspect` through
  `commands` and waits up to 10 s for the answer in the next event batch. The aim is under 500 ms
  on a LAN; the page shows a spinner after 300 ms. 1.2's 409 rule ("goes on another server")
  is gone for runs on workers: any server answers, since the command and the answer pass through
  the database (this is also what 1.5's HA needs).
- **The worker falls silent during a pause:** the run is out of contact like any other. The
  worker waits at the pause until the step timeout, then stops the run and reports: "Stopped by
  the step timeout on dc-east-1 while out of contact, paused before Apply config". If the worker
  itself restarted, it has no driver left: it reports the run stopped, as `pausedGone` does for a
  server restart.
- `AFS_RUN_STEP_TIMEOUT_MINUTES` applies as today; the worker enforces it.

**Approvals:**

- At a gate the worker calls `wait`, frees the slot and removes the job's folder and secrets. The
  decision is the server's, as today.
- The next segment goes back to the queue with the run's targets, from the main target (section
  2). **Any** worker of them may take it, not only the first one (open question 11). It gets a
  fresh snapshot of the same commit, fresh secrets and the carried host sets. The run's page names the worker per segment.
- A check run passes its approvals by itself (as today), so it is one job.

**Probes** (the launch dialog's hosts, AFS-67) run where the run would run: as a short job of kind
`probe` on a worker with the configuration's tags, so a dynamic inventory reachable only from one
site is read there (open question 12). It is not `start`ed: it changes nothing, and a lost probe
is asked again. The dialog waits up to 30 s and says "asking dc-east-1…".

### 4. Server settings in the pages (AFS-200)

**What people see** (mock-up `settings`): **Govern › Settings** (`/admin/settings`), for
administrators. It takes the place of the Server page in the menu: the parts that have their own
page (sign-in, secret providers, certificate, notifications, streams, default image, workers) are
its first group, "Parts with their own page", with how each stands now, as the Server page shows
them. `/admin/server` stays and opens Settings.

- **Groups:** Address and TLS, Runs, Workers and queue, Retention, Limits, Environments, Logs and
  metrics, Storage and database. Each setting has a row:
  - its name in words ("Run timeout"), a help line, and its environment variable
    (`AFS_RUN_TIMEOUT_MINUTES`) in small type;
  - its value, and **where the value comes from**: `environment`, `set here` (with who and when)
    or `default`;
  - its unit and its range ("1 to 1440 minutes").
- **Search** at the top filters the rows by name, variable or help words. The menu's search finds
  settings for administrators too: typing "timeout" offers "Settings › Runs › Run timeout".
- **Related pages link here:** Runs (for administrators) has "Run settings", Audit log has
  "Retention", Environments has "Environment settings".

**Which wins** (open question 13): **the environment wins.** A setting given by an environment
variable (or `.env`) shows its value with "set by `AFS_RUN_TIMEOUT_MINUTES`" and no field. To
change it in the page, remove the variable and restart. A value set in the page is used when no
variable gives one. This keeps deployments that hold their settings in compose files, Helm values
or systemd units as they are, and a value in git cannot be changed behind it.

**Three kinds of settings:**

| Kind             | Settings                                                                                                                                                                                                                                                                                                                                                                                                                         | In the page                                                                                                                                                            |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| At once          | `AFS_PUBLIC_URL`, `AFS_RUN_URL`, `AFS_RUN_VERIFY_TLS`, `AFS_EE_IMAGE`, `AFS_GALAXY_URL`, `AFS_BUILD_TIMEOUT_MINUTES`, `AFS_MAX_RUNS`, `AFS_MAX_RUNS_PER_PROJECT`, `AFS_RUN_TIMEOUT_MINUTES`, `AFS_RUN_STEP_TIMEOUT_MINUTES`, `AFS_RUN_RECORD_INPUTS`, the four `*_KEEP_*` retentions, `AFS_DEV_BUNDLE_MAX_MB`, `AFS_DEV_KEEP_HOURS`, `AFS_ARCHIVE_MAX_MB`, `AFS_MIN_FREE_MB`, `AFS_LOG_LEVEL`, and the new worker settings below | A field, checked as the environment's value is (the same code), saved with **Save**, used from the next job or tick                                                    |
| After a restart  | `AFS_HOST`, `AFS_PORT`, `AFS_HTTP_PORT`, `AFS_TLS`, `AFS_TRUSTED_PROXIES`, `AFS_CA_FILE`, `AFS_CONTAINER_ENGINE`, `AFS_ENGINE_DATA_DIR`, `AFS_GIT_LOCAL`, `AFS_LOG_FORMAT`                                                                                                                                                                                                                                                       | A field, checked as at start, saved as a **pending** value: the row shows the running value and the saved one, "applies at the next start" (decided, open question 14) |
| Environment only | `AFS_DATABASE_URL` (shown as "PostgreSQL at db.example.com" or "SQLite", never the password), `AFS_MASTER_KEY`, `AFS_MASTER_KEY_FILE` (its path only), `AFS_DATA_DIR`, `AFS_ENV_FILE`                                                                                                                                                                                                                                            | Read-only: they say where the database, the data and the keys are, so the server needs them before it can read anything stored (new question 8)                        |
| Secret           | `AFS_METRICS_TOKEN` ("set" or "not set")                                                                                                                                                                                                                                                                                                                                                                                         | **Replace** writes a new one; its value is never shown                                                                                                                 |

**Settings that need a restart** (decided, open question 14):

- Editable by administrators, as the others. **Save** keeps the value as **pending**. The row then
  shows both: "Running: 8443 · Saved: 9443, applies at the next start", with **Discard** to drop
  the pending value. A banner at the top of Settings, and a line on the Server certificate and
  Workers pages where it matters, says "2 saved settings wait for a restart: Listen port, Trusted
  proxies".
- **The environment still wins** (open question 13 stands): a setting given by a variable has no
  field, with "set by `AFS_PORT`", and a pending value saved before the variable was set is shown
  as "saved here, not used: the environment sets it".
- **Before saving, the page says what will change:** a new port or address says the new address
  people and workers will need ("Workers call https://flows.example.com:9443 after the restart:
  change `AFS_SERVER_URL` on 3 workers"); turning TLS off says workers need a proxy's HTTPS.
- **At the next start** the server applies each pending value after checking it again. A pending
  value that fails there (a port in use, a CA file gone) is not applied: the server starts with the
  value it ran with before, keeps the pending one marked "refused at start: port 9443 is in use",
  and tells the administrators. It never stops for a value saved in the page, so a wrong value
  cannot lock everyone out (new question 7). An invalid **environment** value still halts startup,
  as today.
- The server does not restart itself. `/readyz` and the Server page say "restart needed" while a
  pending value waits.

A setting of the first kind that cannot change at once in the code today (a limit read at start)
is changed so that it is read where it is used. Each one gets a test that changes it and sees the
effect without a restart.

**New settings (1.4):**

| Setting                      | Variable                       | Default         | Meaning                                                                                                       |
| ---------------------------- | ------------------------------ | --------------- | ------------------------------------------------------------------------------------------------------------- |
| Built-in worker              | `AFS_BUILTIN_WORKER`           | `on`            | `off`: the server runs no job itself                                                                          |
| Built-in worker tags         | `AFS_BUILTIN_WORKER_TAGS`      | `server`        | The built-in worker's tags                                                                                    |
| Default worker tags          | `AFS_DEFAULT_WORKER_TAGS`      | `server`        | The main target of a configuration that names none                                                            |
| Queue wait                   | `AFS_QUEUE_WAIT_MINUTES`       | `60`            | How long a run waits for a worker before it fails (`1`–`10080`)                                               |
| Last resort                  | `AFS_LAST_RESORT`              | `worker:server` | Where a run goes after every target of its configuration (section 2): `worker:<name>`, `tags:<a,b>` or `none` |
| Last resort condition        | `AFS_LAST_RESORT_WHEN`         | `offline`       | When a run moves to it: any of `offline`, `busy`, `draining`, `update-needed`                                 |
| Last resort wait             | `AFS_LAST_RESORT_WAIT_MINUTES` | `5`             | How long the condition holds before the run moves to it (`0`–`1440`)                                          |
| Scenarios on push            | `AFS_SCENARIOS_ON_PUSH`        | `on`            | Check scenarios on each new commit of a project's branch (section 5)                                          |
| Scenario check workers' tags | `AFS_SCENARIO_WORKER_TAGS`     | `server`        | Where scenario checks run                                                                                     |

On the worker (environment only): `AFS_SERVER_URL`, `AFS_REGISTRATION_TOKEN`,
`AFS_SERVER_FINGERPRINT`, `AFS_CA_FILE`, `AFS_WORKER_DATA_DIR`, `AFS_WORKER_CACHE_MB`,
`AFS_WORKER_SPOOL_MB`,
`AFS_CONTAINER_ENGINE`, `AFS_LOG_LEVEL`, `AFS_LOG_FORMAT`.

**Saving:** changes pile up in the page until **Save** ("Save 2 changes"), which checks each value
with the same rules as at start and refuses all of them with each problem named (422). **Reset**
on a row returns it to its default. Leaving the page with unsaved changes asks first.

**Audit:** `server.setting-change` with the setting, the old and new values, whether it is
pending, and who; `server.setting-applied` (the server, at start) for each pending value applied or
refused. The
metrics token's value never appears ("replaced"). The settings page shows the last change of each
row ("set here by Dana Whitfield, 2 December").

**Data and API:**

| Route                                     | Who   | What                                                                                                                                                                                                                                                                                 |
| ----------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/v1/admin/settings`              | admin | Every setting: name, variable, group, help, kind (`now`, `restart`, `environment`, `secret`), type and range, `running` value and `pending` value (or how they are shown), `source` (`environment`, `page`, `default`), last change, `refused` (why a pending value was not applied) |
| `PATCH /api/v1/admin/settings` `{values}` | admin | Sets values (`null` resets one, `{discard: true}` drops a pending one). All or none: 422 with a problem per name. 409 for one the environment sets or an environment-only one. Answers the settings as `GET` does                                                                    |

The settings and their rules are described once in code (`config.ts` gains a table of settings);
the page, the guide's table and the `.env.example` checks are made from it, so they cannot drift.

**Migration:** `0046_server_setting`, a table `server_setting` (name, `value_json`, `pending`,
`refused`, `changed_by`, `changed_at`). The existing `setting` table stays for what the server remembers about itself.

### 5. Scenario tests on the server (AFS-45)

**What people see** (mock-up `scenarios`):

- A flow's page gets a **Scenarios** tab (when the flow has a `<key>.scenarios.yaml`, or to rw:
  "No scenarios yet: add them in VS Code or ask an agent with flow_scenarios").
- **Per commit:** a list of the branch's commits that changed the flow or its scenarios, newest
  first, each with its verdict: **passed** (5 of 5), **failed** (1 of 5), **simulated only** (the
  Ansible check did not run yet or could not), **not checked**, or **same as `a1b2c3d`** when
  nothing the scenarios depend on changed.
- **One commit's scenarios:** a row per scenario: its name, its verdict, and for a failed one the
  hosts that ended elsewhere: "sw-edge-02: expected Rolled back, ended at Failed (Apply config
  forced failed)". **Show on the canvas** puts that scenario on the canvas as a run, with the
  designer's existing `scenarios` message (`show`).
- **Run scenarios** (operator on the flow, or rw): checks this commit now, on demand.
- **The project's History** shows a small verdict per commit for the flows that have scenarios,
  and the **Launch** form says the verdict of the commit it will run ("Scenarios at a1b2c3d:
  passed 5 of 5").

**How a check runs:**

1. **Simulation on the server**, in JavaScript, at once (`simulateScenario` for each scenario).
   No image, no worker. Scenarios the simulator cannot model (`needsAnsible`) are marked so.
2. **Verification in Ansible on a worker:** a job of kind `scenarios`, with the tags of
   `AFS_SCENARIO_WORKER_TAGS`. The worker unpacks the snapshot and calls `runScenarios` with the
   flow, the scenarios file and the image. It posts each scenario's result as it ends.
   - **The image:** the one the flow's newest launch configuration uses, else the workspace's only
     environment, else the server's default, named on the result (open question 17).
   - **No credentials** are sent: scenario runs use a local connection and stubs, and touch no
     device. So any worker can run them, and a lost scenario check is given again (up to 3 times)
     rather than lost.
   - Timeout: `AFS_RUN_TIMEOUT_MINUTES` for the whole check.
3. **The verdict** of the commit is Ansible's where it ran, else the simulation's, marked
   "simulated only".

**When checks run:**

- **On demand:** Run scenarios, on any commit of any branch.
- **On push** (`AFS_SCENARIOS_ON_PUSH`, open question 15): each new commit of a project's branch
  (a push to a hosted project, a fetch from a source, a save from the pages) checks every flow
  that has a scenarios file. A check is skipped, and the earlier verdict reused, when the
  **scenario key** is the same: a hash of the flow's stub build, the scenarios file and the image
  (designer D1). So a commit that changed only a README costs nothing. Other branches are checked
  on demand only.
- At most one check per project runs at once; newer commits wait and an older waiting one of the
  same flow is dropped (its result would be stale at once).

**The rule "real runs need passing scenarios"** (open question 16):

- A launch configuration option, **Real runs need passing scenarios**, off by default (mock-up
  `launch-tags`). A workspace administrator can make it the default for new configurations.
- When on, a **real** launch (by hand, action, schedule, MCP, the collection) is refused with 409
  unless the commit's verdict for that flow is **passed in Ansible**. The answer names what is
  missing: "Scenarios of Edge baseline at a1b2c3d: 1 of 5 failed (Rollback on sw-edge-02)", or
  "not checked yet", with **Run scenarios**. A flow with no scenarios file counts as not passing.
- Check runs, dev runs and Debug this failure in check mode are not affected.
- A refused scheduled launch is told to the schedule's owner, as a failed schedule run is today.

**Data and API:**

| Route                                                            | Who                  | What                                                                                                                                      |
| ---------------------------------------------------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/projects/:id/scenarios?path=&commit=`               | ro                   | One flow's check at a commit (default: the branch's newest): per scenario the verdict, the engine, hosts expected and actual, the summary |
| `GET /api/v1/projects/:id/scenarios/history?path=&branch=&skip=` | ro                   | The commits that changed the flow or its scenarios, with each verdict                                                                     |
| `POST /api/v1/projects/:id/scenarios/checks` `{path, commit?}`   | operator on the flow | Checks now: simulation in the answer, the Ansible job queued. `{check, simulated, job}`                                                   |
| `PATCH /api/v1/launch-configs/:id` (changed)                     | as today             | `targets`, `lastResort` and `requireScenarios` (additive)                                                                                 |

**Migration:** `0049_scenario_check`, a table `scenario_check`: id, project, commit, flow path,
scenario key, state (`queued`, `running`, `passed`, `failed`, `error`), `simulated_json`,
`results_json` (the `ScenarioResult`s, masked), the job, the image, why (`push`, `demand`), by,
at. Kept with the project's runs' retention; the newest check per flow and branch is always kept.
`launch_config` gains `require_scenarios`.

**Audit:** `scenarios.check` (on demand: the flow, commit and who); a launch refused by the rule
is audited as refused launches are, with "scenarios not passed".

### 6. API, MCP, collection and audit

**API**, besides the routes above:

| Route                                                          | Who                  | What                                                                                                                                                                              |
| -------------------------------------------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/admin/workers`                                    | admin                | Workers with state, version, tags, workspaces, slots used, last seen, engine, the jobs they hold                                                                                  |
| `POST /api/v1/admin/workers` `{name, tags, workspaces, slots}` | admin                | Registers one: `{worker, registration}` (the token shown once)                                                                                                                    |
| `GET`, `PATCH`, `DELETE /api/v1/admin/workers/:id`             | admin                | One worker; change name, tags, workspaces, slots; remove one with no job                                                                                                          |
| `POST /api/v1/admin/workers/:id/{drain,resume,revoke,rotate}`  | admin                | As in section 1.3. `revoke` with `preview` names the runs it would lose                                                                                                           |
| `GET /api/v1/worker-targets?workspace=`                        | rw on the workspace  | The workers that may run that workspace (name, tags, state, free slots) and the tags in use with how many are online: for the configuration form                                  |
| `GET /api/v1/queue`                                            | signed in            | The queued runs the person may see, with their targets, the one reached, and the reason each waits                                                                                |
| `GET /api/v1/runs/:id` (changed)                               | as today             | `worker` (name), `targets` (each with when it was reached), `moves`, `segments[].worker`, `contact` (`lostAt`, `limit`), `lostReport`, `lateReport` and `changedTwice` (additive) |
| `POST /api/v1/runs/:id/give-up`                                | operator on the flow | Marks an out-of-contact run lost now (section 3)                                                                                                                                  |
| `POST /api/v1/runs/:id/relaunch` (changed)                     | as today             | `hosts: 'not-finished'` and `avoidWorker` (additive)                                                                                                                              |

**MCP** (open question 18):

- `run_status` and `run_launch` say where a run runs or waits, in the queue's words.
- A read-only tool **`scenarios`**: a flow's verdict at a commit, with the failed hosts. With a
  token that allows run control (`mcpRunControl`), `check: true` checks now.
- No worker or settings tools: those are administrators' work in the pages.

**The collection:** `launch` and `wait` return `worker` (additive). Nothing else.

**Audit:**

| Action                    | When, and what it records                                                                  |
| ------------------------- | ------------------------------------------------------------------------------------------ |
| `worker.register`         | A registration made: name, tags, workspaces, slots, who                                    |
| `worker.registered`       | A worker spent its registration: its id, version, engine, the address it came from         |
| `worker.change`           | Name, tags, workspaces or slots changed: old and new                                       |
| `worker.drain`, `.resume` | Who                                                                                        |
| `worker.revoke`           | Who, and the runs it held                                                                  |
| `worker.token-rotate`     | By the schedule or by whom                                                                 |
| `worker.remove`           | Who                                                                                        |
| `run.secrets-sent`        | The run, the worker, the credential names (never values). One per attempt                  |
| `run.launch` (changed)    | Gains the targets with their conditions and waits, and the last resort                     |
| `run.fallback`            | A run moved to its next target: from, to, the condition that held, for how long            |
| `run.out-of-contact`      | The server: the run, the worker, the step, the last contact                                |
| `run.contact-back`        | The worker: how late, how many events                                                      |
| `run.give-up`             | Who marked an out-of-contact run lost                                                      |
| `run.lost`                | A run lost: the worker, the step, why (limit, given up, revoked) (the server is the actor) |
| `run.late-report`         | A report after the run was lost: outcome, counts, the run again and hosts changed twice    |
| `server.setting-change`   | Section 4                                                                                  |
| `scenarios.check`         | Section 5                                                                                  |

Event streaming (AFS-53) sends the new actions as it sends the others.

### 7. Designer-side changes

Small: the run pipeline, the scenario runner and the canvas's scenario messages exist. These
come first, then a designer release (1.4.0-rc), then the server moves its pin. Each line is one
AFD ticket.

- **D1 `scenarioKey(doc, file, image)`** in `core/scenario/scenarios`: a stable hash of the stub
  build of the flow (as `stageScenario` makes it), the scenarios file and the image, so the server
  reuses a verdict when nothing it depends on changed. Documented in `docs/packages.md`.
- **D2 `runScenarios` reports as it goes:** an optional `onResult(result)` called as each
  scenario ends, and the results masked with the run's masker. The CLI and VS Code do not change.
- **D3 The canvas's Scenarios panel in a web host:** with `config.scenarios: 'readonly'`
  (optional, off by default) the panel shows results and **Run** but hides editing and Undo. Run
  posts the existing `runScenarios` message, which the viewer forwards to the page as
  `afs-run-scenarios`. Results come in the existing `scenarios` message with an optional `label`
  ("at a1b2c3d, Ansible"). VS Code does not change. Documented in `docs/packages.md`.
- **D4 Runs where the commit is a folder, not a checkout:** `runFlow` and `runScenarios` must not
  need a `.git` folder (a worker unpacks `git archive`). Today the run reads the commit for
  messages and the roles path; it takes `commit` as an option instead.

## Order of work

1. This record, the mock-ups and the scenarios (AFS-221), agreed with the product owner.
2. Without the designer, in this order, one branch at a time on the big shared files:
   - AFS-200 settings: the settings table in `config.ts`, migration `0046`, the page, the guide.
     Workers' settings need it.
   - AFS-50 part 1, the queue: migrations `0047` and `0048`, tags on runs and configurations, the
     claim by tags and workspaces, the queue view, the launch form's line. The built-in worker
     still the only one: everything behaves as 1.3.
   - AFS-50 part 2, the worker: the job protocol, `afs worker`, registration, the Workers pages,
     revoke and rotation, out of contact and late reports, the lost report and Run again on another
     worker, debug through `commands`.
   - AFS-71 (push environments to a registry), decided into 1.4.
   - AFS-199 and AFS-245 (API documentation and response schemas) along with each new route; AFD-275
     (script step) in the designer, in parallel.
3. Designer D1 to D4, then a designer release candidate.
4. The server moves its pin, then AFS-45 (scenarios: checks, the tab, the rule, MCP).
5. UI exploration until clean (AFS-229), and the release through staging.

## Migrations

New numbers only; `0045_step_paused_after` is the newest released.

- `0047_worker`: tables `worker` (id, name, `tags_json`, `workspaces_json`, slots, state, token
  hash, previous token hash and until when, `rotated_at`, version, engine, OS, `last_seen_at`,
  `free_slots`, `images_json`, `created_by`, `created_at`), `worker_registration` (id, token hash,
  the worker it is for, `expires_at`, `used_at`, by) and `worker_command` (id, worker, job, kind,
  `body_json`, at, `answered_at`): commands and `inspect` answers pass through the database so any
  server answers (1.5's HA needs it).
- `0048_run_worker`: `run` gains `kind` (`flow`, `scenarios`, `probe`; default `flow`),
  `targets_json` (the targets with their conditions and waits, and the last resort, as launched),
  `target_reached` (the index reached), `target_since`, `moves_json` (from, to, condition, wait,
  when), `worker_id`, `events_seq`, `contact_lost_at`, `lost_reason`, `late_report_json`, and
  `segments_json` gains the worker per segment; `launch_config` gains `targets_json` (null: the
  default tags) and `last_resort` (null: the server's setting; `none`). Jobs of kind `scenarios`
  and `probe` take no run number and are left out of Runs, the inbox and retention per flow.
- `0046_server_setting` (section 4).
- `0049_scenario_check` (section 5).

## Compatibility with 1.3

- **No worker registered:** the built-in worker has `server`, the default tags are `server`, so
  every run goes where it went. Pages show no worker column until a remote worker exists.
- **Existing configurations** have no targets and keep running on the server (the default tags,
  then the last resort, both `server`).
- **The `/step` and `/inspect` routes** keep their requests and answers. The 409 "goes on another
  server" is still answered for a run held by the built-in worker of another server node (one node
  in 1.4).
- **Environment variables** mean what they meant. A setting set in a page never overrides one.
- **Older designers** ignore `config.scenarios` and the `label`.
- **Backups** (`afs backup`) include the new tables. A worker's token is in the worker's data
  folder, not in the backup: after a restore onto a new server, workers register again.

## Test plan

- **Unit (Vitest, no Docker):**
  - claim by tags, workspaces, slots, version and image place; the oldest first; a job no one can
    take does not hold back others;
  - lease fencing: events, finish and secrets with an old lease token are 409; secrets twice is
    409;
  - expiry: not started → queued (3 attempts), started → out of contact → lost at the contact
    limit, Give up, revoke; scenario check → queued again;
  - targets (fake clock): a fallback after its condition held for its wait, and not after a
    break; `offline` by default, so a busy main target makes the run wait; `busy`, `draining`
    and `update-needed` when asked; a named worker and a tag pool; reached targets stay open (the
    main worker back first takes the run); one move at a time; the last resort after the last
    target, not added twice, turned off per configuration; the project's limit is not `busy`;
    the queue wait over the whole list; each job of a run walks the list from the main target;
  - late reports: before the limit (the run goes on or ends), after lost, after a run again (both
    kept, hosts changed twice found), after revoke (refused); Stop while out of contact;
  - the worker's spool (fake clock and a cut network): it finishes the started job, drops the
    preparing one, keeps the report within its size, and sends it in order on reconnect;
  - pending settings: saved, shown beside the running value, applied at start, refused at start
    without halting;
  - token rotation overlap and revoke; registration spent once and out of date after an hour;
  - the certificate fingerprint pin and its renewal window;
  - settings: every setting's check is the one used at start; environment wins; environment-only
    ones refuse a change; each "at once" setting takes effect without a restart;
  - scenarios: the key reuse, the push trigger, the rule on real launches (by hand, schedule, MCP,
    action), a flow with no scenarios file.
- **Integration (in-process HTTP, no Docker):** a fake worker drives the job protocol against the
  server with a stub engine: a run with an approval whose segments go to two workers, a debug
  pause with `inspect`, Stop within 2 s, a worker cut off and coming back.
- **Docker (`*Docker.test.ts`):** the server and a worker as two containers on one engine, a
  fixture flow on `localhost` hosts: a real run on the worker; `docker kill` of the worker before
  `start` (taken again by the built-in worker); a network cut after `start` (`docker network
  disconnect`) for longer than the lease, so the run is out of contact, finishes on the worker and
  reports after reconnect; the same with Give up and a Run again on the built-in worker before the
  report (both runs marked); a scenario check on the worker. When Docker Desktop is off, the same suite runs on the lab VM's
  Docker, as the other Docker suites do.
- **A second host:** a worker on a second machine on another network (the project's lab VM),
  reached through NAT, against the staging server: registration with the fingerprint pin, a run
  against devices only that network reaches, a network cut (firewall drop on the worker's host)
  under the lease (nothing shows) and for 10 minutes (out of contact, finished, late report), the
  fallback to `server` while that worker is down, a certificate renewal on staging with the pinned
  worker online.
- **Layout check (`test/layout`):** Settings, Workers, the registration dialog, a worker's page,
  the queue, the launch configuration's tags and the Scenarios tab, at 390, 1024, 1280×720 and
  1440 px, in both themes.
- **Release:** a release candidate on staging, with the scenarios of the KB article as its test
  plan, then the release.

## Risks

- **A worker that cannot reach the run URL** breaks flows that use the collection (launch or wait
  for another flow). The worker's page and the run's output say so; the guide says to open it.
- **A worker out of contact goes on changing devices unseen** until it reports or its run timeout
  ends. That is the product owner's choice over stopping a playbook mid-change. The page says so
  plainly, Stop waits for the worker, and Run again before the report asks to confirm and marks
  hosts changed twice when the report comes.
- **A fallback sends a run to a worker that may not reach its devices** (a site's worker is down
  and `server` cannot reach the site). Those hosts are then unreachable, which the run says per
  host. The configuration shows its targets, the default condition is `offline` only, and **No
  last resort** is one choice away.
- **A long target list hides where runs go.** At most four fallbacks, the launch form and the
  queue say the path in words, and every move is recorded and audited.
- **Pending restart settings** can make the server answer at another address after a restart. The
  page says what changes before saving, and a value that fails at start is not applied.
- **Images only on the server:** without AFS-71, remote workers run only registry images. The
  queue's reason and the launch form's line say so before anything runs.
- **One server's long polls:** each worker holds two open requests. 100 workers are 200 open
  requests, within what the server handles; the test plan measures 50.
- **Settings read at start in many places:** making them change at once touches several modules.
  Each gets a test; a setting that cannot be made safe stays in "after a restart".
- **The big shared files** (`styles.css`, `app.tsx`, `pages.tsx`) are changed by one branch at a
  time, in the order of work.

## Out of scope

- **One run split across workers** by inventory (AFS-73): after 1.4. The tags and the job
  protocol are its base: a share would be a job with `limitHosts`.
- **High availability** of the server (1.5, AFS-51): workers already talk to the database through
  any server, and commands pass through the database, but more than one server node is not tested
  in 1.4.
- A bounded local queue on workers (section 1.3, Slots).
- Workers resolving secret providers themselves (open question 7), building environments,
  updating themselves, or starting jobs as Kubernetes pods.
- Scheduled rebuilds of environments (AFS-72).
- Scenario editing in the pages: scenarios change in git, in VS Code or through an agent's
  `flow_scenarios`.

## Decisions of the product owner (2026-12-04)

Every proposal below was accepted as proposed, except 5, 9, 10 and 14:

1. Packaging: the server's own package, run as `afs worker`.
2. Versions: exactly the server's version.
3. Configurations with no tags: the default tags, `server`.
4. Tag matching: every tag.
5. **Changed.** No worker online with the configuration's tags: the run falls back after a wait.
   Refined in the second round: ordered targets (section 2). Per-worker slots, editable; no local
   queue on the worker (section 1.3).
6. Administrators register workers.
7. Secrets resolved on the server, sent per job, never kept.
8. AFS-71 (push environments to a registry) joins 1.4; AFS-72 stays out.
9. **Changed.** A worker that cannot reach the server finishes the jobs it started, starts no
   other, keeps their reports and sends them on reconnect. The server shows the run as out of
   contact and calls it lost only at the contact limit (section 3).
10. **Changed.** A lost run gets a lost report (where it was, how far it got per host) and offers
    Run again on another worker, a person's choice, confirmed for real runs. A late report after a
    run again is kept on both runs, with the hosts changed twice said plainly (section 3).
11. Approvals: the next segment on any worker with the run's tags.
12. Probes on a worker with the configuration's tags.
13. Settings: the environment wins.
14. **Changed.** Settings that need a restart are editable, saved as pending values shown beside
    the running ones, applied at the next start; the environment still wins (section 4).
15. Scenarios on each new commit of the project's branch, reusing verdicts.
16. "Real runs need passing scenarios": a configuration switch, off by default, no scenarios
    counting as not passing.
17. The scenario image: the newest configuration's, else the only environment, else the default.
18. MCP: `run_status` names the worker, a read-only `scenarios` tool, no worker or settings tools.
19. Menu: Settings in Govern in the Server item's place, and a Workers item.
20. Backlog: AFS-199, AFS-245 and AFD-275 (designer only) join 1.4; AFS-178/AFD-348,
    AFS-179/AFD-347, AFS-216 and AFS-218 do not.

## Open questions for the product owner (answered 2026-12-04: see "Decisions of the product owner")

1. **Worker packaging:** the server's own image and package, run as `afs worker` (proposed), or a
   separate small worker image?
2. **Versions:** a worker takes jobs only from a server of exactly its version (proposed), or from
   any server of the same minor version (1.4.x)?
3. **Configurations with no tags:** run where the default tags say, `server` at first, so nothing
   moves to a new worker by itself (proposed), or on any worker?
4. **Tag matching:** a worker needs every tag the configuration asks for (proposed), or any one of
   them?
5. **No worker online with the tags:** the run waits in the queue, then fails after the queue wait
   (60 minutes; proposed); refused at once only when no registered worker has the tags. Or refuse
   at once whenever none is online?
6. **Who registers workers:** administrators only (proposed), or also workspace administrators,
   for workers that run only their workspace?
7. **Secrets for workers:** resolved on the server and sent per job, once per attempt, never kept
   (proposed), or should workers read external secret providers (Vault and others) themselves, so
   secrets of a site never pass through the server?
8. **Server-built images:** bring AFS-71 (push environments to a registry) into 1.4, so remote
   workers can run them (proposed)? Without it, remote workers run only images from a registry.
   AFS-72 (scheduled rebuilds) stays out (proposed).
9. **Lost contact:** a worker that has not reached the server for 50 s stops its runs itself
   (proposed), or lets them finish and uploads afterwards (the run stays lost on the server)?
10. **Lost runs:** never started again automatically, check runs included (proposed); only scenario
    checks are given again. Or may check runs be given again too?
11. **Approvals:** the segment after a decision may run on any worker with the run's tags
    (proposed), or must it go back to the worker that ran the first segment (and wait for it)?
12. **Probes** (the launch dialog's hosts): run on a worker with the configuration's tags
    (proposed), or always on the server?
13. **Settings, which wins:** the environment wins and the page shows it fixed (proposed), or a
    value set in the page wins over the environment?
14. **Settings that need a restart:** read-only in the page, naming the variable (proposed), or
    editable there, applied at the next start?
15. **Scenarios on push:** every new commit of the project's branch, reusing a verdict when
    nothing it depends on changed (proposed); other branches on demand only. Or on demand only?
16. **"Real runs need passing scenarios":** a launch configuration switch, off by default, where a
    flow without scenarios counts as not passing (proposed). Or a workspace-wide rule, or "no
    scenarios" counting as passing?
17. **The image for scenario checks:** the flow's newest configuration's image, else the
    workspace's only environment, else the server's default (proposed), or a project setting?
18. **MCP:** `run_status` says the worker, and a read-only `scenarios` tool (check now with run
    control); no worker or settings tools (proposed). Enough?
19. **Menu:** Settings takes the Server item's place in Govern, and Workers gets its own item
    (proposed)?
20. **Backlog items for 1.4.** Proposed: keep 1.4 to workers, settings and scenarios, and add only
    what the new API needs:
    - AFS-199 and AFS-245 (API documentation and response schemas): **yes**, the worker protocol
      and the new admin routes are documented and schema-checked as they are built;
    - AFD-275 (script step): **yes, designer-only**, it touches nothing here and can be built in
      parallel;
    - AFS-178 and AFD-348 (flows that run flows): **no**, 1.5 or later; a child run's tags and
      queue place depend on what 1.4 settles;
    - AFS-179 and AFD-347 (the debugger's set variable, Step Into and Out): **no**, a debugger
      release after 1.4;
    - AFS-216 (approval decision brief) and AFS-218 (Ask): **no**, backlog.

## Decisions of the product owner, second round (2026-12-04)

The questions raised by the answers to 5, 9, 10 and 14 (listed below) were answered. 3 to 10 were
accepted as proposed; 1 and 2 changed:

1. **Changed.** Fallback is both a named worker and tags: an ordered list of targets on the launch
   configuration, a main target then fallback targets, each a named worker or a set of tags, each
   fallback with a condition saying when to move on to it. The server's settings define the last
   resort, used when every target is used up, by default the built-in worker `server` (section 2).
2. **Changed.** The condition is set per fallback target. Default: `offline` only. A merely busy
   main target makes the run wait in the queue for that worker or pool (section 2).
3. Real runs move to fallback targets by themselves, as their configuration says.
4. The contact limit: the run timeout plus 15 minutes.
5. Give up on it: operators of the flow and administrators, with a warning.
6. The worker's spool: 500 MB, past it the first and last 10 MB of output and every step record.
7. A pending restart setting that fails at start: the previous value, the pending one marked
   refused, the administrators told.
8. The database address, the master key, the data folder and the env file stay environment-only.
9. Run again of a lost run: the hosts not finished, on another worker of the run's targets.
10. Hosts changed twice: said on both runs, in the inbox and the audit, nothing more.

## Questions of the second round (answered 2026-12-04: see above)

1. **Fallback, our reading:** fallback **tags** on the launch configuration (default from the
   setting, `server`), not one named worker (proposed). Is that the intended reading, or should a
   configuration name one fallback worker?
2. **When to fall back:** only when no worker with the tags is **online** for the wait; busy
   workers make the run wait for a slot (proposed). Or also fall back when all are busy for the
   wait?
3. **Real runs and fallback:** real runs fall back by themselves, as their configuration says
   (proposed). Or should a real run that would fall back wait for a person's yes (an inbox item),
   and only check runs fall back by themselves?
4. **The contact limit:** an out-of-contact run is lost at the end of its run timeout plus 15
   minutes (proposed). Or a separate setting (for example 24 hours, for sites that reconnect
   late)?
5. **Give up on it:** operators of the flow and administrators may mark an out-of-contact run
   lost before the limit, with a warning (proposed). Or administrators only, or not at all?
6. **The worker's spool:** 500 MB per worker; past it a job keeps its first and last 10 MB of
   output and every step record and result (proposed). Enough?
7. **A pending restart setting that fails at start:** the server starts with its previous value,
   keeps the pending one marked refused and tells the administrators (proposed). Or halt, as for
   an invalid environment value?
8. **Environment-only settings:** the database address, the master key, the data folder and the
   env file stay environment-only, because the server needs them before it can read stored
   settings (proposed). Agreed?
9. **Run again of a lost run:** starts with the hosts not finished (in progress or not reached),
   on another worker with the run's tags (proposed). Or all hosts by default?
10. **Hosts changed twice:** said on both runs, in the inbox and the audit, nothing more
    (proposed). Should it also block the flow's next real run on those hosts until someone marks
    them checked?
