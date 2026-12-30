# Workers

[The guide](README.md)

A **worker** runs jobs for the server: the server's own package started with the command `worker`
on another machine, close to the devices it runs against. It has no database, no pages and no
listening port: it opens every connection to the server over HTTPS, so a worker behind NAT or a
firewall that allows only outgoing HTTPS works.

The server's own executor is the **built-in worker** `server`. It is always listed first, has
`AFS_MAX_RUNS` slots and the tags of `AFS_BUILTIN_WORKER_TAGS` (default `server`). A server with no
other worker behaves as before.

**Built-in worker** (`AFS_BUILTIN_WORKER`, `on` or `off`) turns it off: then the server runs no job
itself and only remote workers do. It is shown as **turned off**, it ends the runs it has, and runs
aimed at it wait in the queue (it says the worker "is turned off") or move to their fallbacks as for an offline
worker. **Turn off** and **Turn on** on its page set the same setting as
[Settings](configuration.md); when the environment sets it, the page says so and changes nothing.

Operations name the workers and tags their runs go to (see
[Where runs go](runs.md#where-runs-go)). Step-by-step and debug runs go there too (see
[Debug runs and the launch dialog on a worker](#debug-runs-and-the-launch-dialog-on-a-worker)).

## Targets and the last resort

- A target is a worker by name or a set of tags. A worker that may not run the workspace, is
  draining or needs an update takes no job of it.
- The **last resort** (`AFS_LAST_RESORT`: `worker:<name>`, `tags:<a,b>` or `none`; default
  `worker:server`) ends every operation's targets unless the operation says no last resort. It is
  used when the target before it is as `AFS_LAST_RESORT_WHEN` says for
  `AFS_LAST_RESORT_WAIT_MINUTES`.
- **Default worker tags** (`AFS_DEFAULT_WORKER_TAGS`, `server`) are offered to new operations.
- An environment built on the server and not pushed to a registry can run only on the built-in
  worker: a remote worker is never given such a job, and the queue says why the run waits.

## The Workers pages

**Administration › Workers** (administrators) lists every worker, the built-in `server` first:

| Worker     | State                                                              | Tags     | Workspaces | Jobs   | Version | Last seen |
| ---------- | ------------------------------------------------------------------ | -------- | ---------- | ------ | ------- | --------- |
| server     | online                                                             | server   | all        | 1 of 4 | 2.0.1   | now       |
| fw-01      | online                                                             | site-a   | Network    | 2 of 2 | 2.0.1   | 4 s ago   |
| sw-edge-01 | offline, last seen 6 min ago                                       | site-a   | Network    | –      | 2.0.1   | 6 min ago |
| dmz-1      | update needed: the server is 2.0.1. It takes no job until updated. | zone-dmz | all        | 0 of 2 | 2.0.0   | 9 s ago   |
| lab-1      | draining: ends its 1 job, takes no new one.                        | lab      | Lab        | 1 of 3 | 2.0.1   | 2 s ago   |

Each state is a word beside a mark, never a colour alone. A worker that is offline is also named in
a note above the list. The page reads the list again every 15 seconds.

**Register a worker…** asks for the worker's name, tags (type one and press Enter; Backspace in the
empty box takes the last one back; a tag is 1 to 40 lower-case letters, digits, dots, colons,
dashes or underscores, said while it is typed, and a worker has at most 16), the workspaces it may run (all, or **Only these**, with at
least one ticked) and its slots. **Register** then shows
the command that starts it, for Docker or Podman, with the registration token inside it:

```sh
docker run -d --name afs-worker --restart unless-stopped   -v /var/run/docker.sock:/var/run/docker.sock   -v afs-worker:/data   -e AFS_SERVER_URL=https://flows.example.com:8443   -e AFS_REGISTRATION_TOKEN=afsr_…   -e AFS_SERVER_FINGERPRINT=sha256:4F:9A:0C:…:21:7E   ghcr.io/chistokhinsv/ansible-flow-server:2.0.1 worker
```

- The server's address is its public address (`AFS_PUBLIC_URL`), so a worker on another machine
  reaches it whatever address the page was opened at; only a server with no public address set
  uses the page's. The image is of the server's version.
- `AFS_SERVER_FINGERPRINT` is there when the server's certificate is self-signed: it pins that
  certificate, so the worker needs no CA file. A certificate a CA signed needs no pin.
- **Copy command** copies it. The token is shown only in this dialog: once it is closed, nothing
  shows it again. A worker that does not start within the hour gets **New token** on its page.

**A worker's page** (click its name) shows its state, its details (tags, workspaces, slots in use,
version, engine, the address it calls from, last heartbeat, when it was registered and by whom,
when its token was made, free disk, its unsent reports and spool, and the operations
that name it) and the images it holds, with its snapshot cache. It also lists:

- **Running now:** the runs it holds, each with where it is (preparing, its hosts, paused at a
  step, out of contact since a time) and **Stop**, which asks first as Stop on the run's page does.
  A remote worker stops the run when the request reaches it. A worker holds no job waiting: it
  takes one only with a free slot.
- **Recent jobs:** the last 10 runs it ended, how they ended, and whether it reported after a run
  was lost. A [scenario check](scenarios.md) reads "scenario check" with its flow: it is not a run
  and has no number.

A worker keeps each report until the server says that it has stored it, and sends it again when the
server could not (a full disk, a restart).

The images are the ones the worker's engine holds, sent with a heartbeat at most once a minute.

Its buttons:

| Button        | When                        | What                                                                                                                |
| ------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Edit…         | not revoked                 | Change its name, tags, workspaces and slots                                                                         |
| New token     | waiting to start            | A new registration token, in the command, shown once; the old one stops                                             |
| Drain, Resume | started                     | Take no new job and end the ones it has; Resume takes jobs again                                                    |
| Rotate token  | started                     | A new worker token with its next heartbeat; the old one works until 10 minutes after the new one is first used      |
| Revoke…       | started                     | Asks first: the runs it started become lost, those it had not started go back to the queue; its token stops at once |
| Remove        | waiting, drained or revoked | Takes it off the list (asks first); its runs keep its name                                                          |

**Drain** and **Revoke…** first name the operations whose only place is this worker
(no other target and no last resort): their runs would wait until it is back.

The built-in worker's page says what it is, with **Turn off** or **Turn on**: its slots are
`AFS_MAX_RUNS` and its tags `AFS_BUILTIN_WORKER_TAGS` ([Settings](configuration.md)).

## Register a worker through the API

Only administrators register workers, from a signed-in session (a personal access token may not):

```sh
curl -X POST https://flows.example.com:8443/api/v2/admin/workers \
  -H 'Content-Type: application/json' -b "afs_session=..." \
  -d '{"name": "dc-east-1", "tags": ["dc-east", "linux"], "workspaces": ["network"], "slots": 2}'
```

| Field        | What                                                                                   |
| ------------ | -------------------------------------------------------------------------------------- |
| `name`       | Unique, lower case: letters, digits, `.`, `-`, `_` (`server` is the built-in worker's) |
| `tags`       | At most 16; what operations will target                                                |
| `workspaces` | `all` (the default), or the workspaces (keys or ids) whose jobs it may run             |
| `slots`      | Jobs at once, 1 to 32 (default 2)                                                      |

The answer is the worker (state `waiting`), a **registration token** (`afsr_…`), shown this
once, and, when the server has a public address, `server.url` (the address for `AFS_SERVER_URL`) and
`server.runUrl` (the address runs call for the Ansible collection). It works once, for one hour. The worker spends it at its first start
(`POST /api/v1/workers/register`) and gets its own **worker token** (`afsw_…`), which it keeps in its
data folder. A registration not spent in time stops working: make another with
`POST /api/v2/admin/workers/<id>/registration` (the ones before it stop working).

The server keeps only hashes of both tokens and never writes either to its log or the audit log.

## Run a worker

On a machine with Docker (or Podman) that reaches the server over HTTPS:

```sh
docker run -d --name afs-worker --restart unless-stopped   -v /var/run/docker.sock:/var/run/docker.sock   -v afs-worker:/data   -e AFS_SERVER_URL=https://flows.example.com:8443   -e AFS_REGISTRATION_TOKEN=afsr_...   ghcr.io/chistokhinsv/ansible-flow-server:<version> worker
```

Use the server's version: a worker of another version takes no job (`update-needed`). Outside a
container, `node dist/server.js worker` in the server's folder does the same, with the same settings.

| Setting                  | Default       | What                                                                            |
| ------------------------ | ------------- | ------------------------------------------------------------------------------- |
| `AFS_SERVER_URL`         | (required)    | The server's address, `https://…` (plain `http://` only to `localhost`)         |
| `AFS_REGISTRATION_TOKEN` | (first start) | The registration token, spent at the first start; not needed after              |
| `AFS_SERVER_FINGERPRINT` |               | The server certificate's SHA-256, for a self-signed certificate                 |
| `AFS_CA_FILE`            |               | A PEM bundle of private authorities, trusted besides the system's               |
| `AFS_WORKER_DATA_DIR`    | `/data`       | Its state: the worker token, the snapshot cache, the spool                      |
| `AFS_WORKER_CACHE_MB`    | `2048`        | Repository snapshots kept, newest used last out                                 |
| `AFS_WORKER_SPOOL_MB`    | `500`         | Reports kept while the server cannot be reached                                 |
| `AFS_CONTAINER_ENGINE`   | `auto`        | `docker`, `podman` or `auto`                                                    |
| `AFS_ENGINE_DATA_DIR`    | auto-detected | The data folder as the engine's machine sees it, when the worker cannot find it |
| `AFS_LOG_LEVEL`          | `info`        | `trace` to `fatal`                                                              |
| `AFS_LOG_FORMAT`         | `text`        | `text` or `json`                                                                |

How it works:

- **Registration:** at its first start the worker spends the registration token and keeps its
  worker token in `worker.json` in its data folder (mode 0600). The token is sent only to the
  server it came from: a worker pointed at another address registers again.
- **One identity, one process:** do not copy a worker's data folder to a second machine (a cloned
  disk does it too). The server sees within about a minute that two processes use one identity: the
  worker reads "not ready" with both addresses, neither gets a job, and the audit log has
  `worker.copied`. Stop the copy, and jobs are given again about two minutes later; register the
  second machine as a worker of its own. If you do not know the copy, **Revoke…** the worker: a copy
  that took jobs before was sent their credentials.
- **Jobs:** it takes a job only when it has a free slot, and holds none waiting. For each job it
  fetches the files of the run's commit (no git, no git credential: snapshots are kept by commit),
  then the job's secrets, once, then runs the flow in its own engine, in the run's image.
- **Secrets** are never logged, never kept between jobs and never in the spool. The run's
  credential files exist in `secrets-tmp/` of the data folder while the job runs (the engine must
  be able to mount them) and are removed at its end, and at every start. To keep them off disk
  altogether, mount a memory file system of the host there, for example
  `-v /dev/shm/afs-worker:/data/secrets-tmp`. The server records each sending as
  `run.secrets-sent`, with the credentials' names.
- **Stop** reaches the worker at once; a revoke stops it (it exits, with code 3) and its started
  runs are `lost`.
- **Health:** in the image, the container's health check says whether the worker is going round
  its heartbeat.

### The server's certificate

The worker checks the server's certificate against the system's authorities and `AFS_CA_FILE`.
For a self-signed certificate, `AFS_SERVER_FINGERPRINT` (as the Workers page or
`openssl x509 -noout -fingerprint -sha256` shows it, `sha256:4F:9A:…` or plain hex) also lets it
through. The fingerprint adds trust; it never turns the check off. The heartbeat's answer names the
fingerprint of the certificate in use, and the one before it for 7 days after a change; the worker
keeps them. A worker pinned to a self-signed certificate that is replaced cannot reach the server
until it is given the new fingerprint.

**A pinned worker offline through a whole certificate change.** A worker that trusts the server
only by `AFS_SERVER_FINGERPRINT` and does not heartbeat in the 7 days after the certificate changes
never learns the new fingerprint, and is refused at its next start (its log says the certificate
did not match, and the fingerprint it was shown). To bring it back, either:

- give it the new fingerprint: set `AFS_SERVER_FINGERPRINT` to the one the Server certificate page
  shows now and start the worker again. Its token and its name stay as they were; or
- trust an authority instead: put the CA that signs the server's certificate in a PEM file, mount
  it, set `AFS_CA_FILE` to it and start the worker again. Later changes signed by that CA need
  nothing more; or
- register it anew: on its page, **Revoke…** it (its started runs become lost) and register a
  worker of the same machine, with the command the Register dialog shows now.

Its runs out of contact meanwhile stay out of contact until their contact limit, as for any worker
that cannot reach the server.

### When the server cannot be reached

- Jobs that started go on to their end; the worker takes no new job.
- What they say (output, views, the end) is kept in the spool of the data folder, in order, and
  sent when the server answers again. Past `AFS_WORKER_SPOOL_MB`, a job's output keeps its first
  10 MB and its last 10 MB, and says how many lines between them were left out; its end is always
  kept.
- On the server, the run stays `running`, **out of contact**, until the worker reports again
  (`run.out-of-contact` and `run.contact-back` in the audit log), or for the run timeout plus
  15 minutes (the contact limit), after which it is `lost`. Who launched it and the flow's
  operators are told once, by email and webhook and in their Inbox. See
  [Out of contact and lost runs](runs.md#out-of-contact-and-lost-runs) for **Give up on it** and
  **Run again on another worker**.
- A job that had not started when contact was lost goes back to the queue for any worker.
- A started job's spool keeps its lease with it (readable by the worker's user only). A worker
  restarted while out of contact sends what its jobs left at its next start, with an end saying
  the restart cut the run off when the job had not ended. A spool that does not fit
  `AFS_WORKER_SPOOL_MB` at that start is not sent: the worker's log says so, and the run stays
  lost on the server.
- A worker that starts again removes the run containers its last start left before anything else.
  While its container engine does not confirm that they are gone, it takes no job and sends no
  heartbeat, so the server still says **out of contact**: one of them may be changing devices. See
  [When the container engine stops answering](runs.md#when-the-container-engine-stops-answering).
- A report that comes after its run was lost (given up on, or past the contact limit) is still
  taken: the worker is told to stop the run, and what it sends is kept beside the lost run as a
  **late report** (`run.late-report` in the audit log), not as the run's result.
- A revoked worker's started runs are lost at once, and nothing it sends later is taken.
- A step-by-step or debug run paused on a worker that falls silent is out of contact like any other
  run. Given up on or lost, it is no longer paused: its page says before (or after) which step it
  waited, so no host was in a step then.
- A worker that restarts holds no paused run any more: at its first heartbeat, its runs paused
  there are stopped at once ("Stopped: the worker dc-east-1 restarted while the run was paused
  before Apply config"), as the server's own are after a restart, instead of waiting out the
  contact limit.
- A pause that times out while the worker cannot reach the server says so: "Stopped by the step
  timeout on dc-east-1 while out of contact".

### A lost answer, a refused report, a full disk

- **The answer to a run's start is lost:** the worker asks again for up to 2 minutes, under the same
  lease, so the run starts once or not at all. With no answer, nothing runs, and the run ends as
  **failed** with "Not started: … nothing ran on any device" as soon as the server can be told. If
  the server never had it started, it goes back to the queue instead.
- **A proxy in front of the server takes only small requests** (nginx takes 1 MB unless
  `client_max_body_size` says more): the worker sends a large report in pieces and the server puts
  them together, so nothing is missing. A proxy that takes less than about 22 KB gets a shortened report:
  the run's output says how many lines are missing. An end whose results are refused altogether
  makes the run **failed** and says to check its devices, also when it had ended well on the worker.
- **The server may not write a part of a report** (wrong rights on its data folder): the worker sends
  it again for 10 minutes. Then the run goes on without that part, and its output says what is
  missing.
- **The worker's disk is full:** its runs go on. What they say is kept in memory (up to 10 MB of
  output per run, then the newest) and sent; the output says so once. It is lost if the worker
  stops before it was sent. A run that has not begun is not started: it says why. A new worker
  does not spend its registration token before it can write to its data folder. With less than
  50 MB free the worker is [not ready](#states).

### Several workers on one machine

Give each its own data folder (its own volume). A worker marks its run containers with its own id
and removes only those when it starts, so two workers may have the same name, for example one of a
test server and one of the production server. Containers that an older version left are removed only
when they use this worker's data folder; the log names how many others it left alone.

## Debug runs and the launch dialog on a worker

- A step-by-step or [debug run](debugging.md) on a worker pauses there: the paused run keeps its
  container and its slot on the worker. **Step**, **Continue**, **Pause**, **Retry**, **Stop**,
  pause points and failure filters, and the debugger's **Variables**, **Watch** and **Debug
  Console** work as on the server, from any page of the server. The status line names the worker
  ("Paused before Apply config on dc-east-1").
- A question to a paused run waits up to 10 seconds for the worker's answer; a worker that does not
  answer in time is named ("dc-east-1 did not answer within 10 seconds"), and the step that was
  asked is not carried out later. **Stop** on the run's page still stops it when the worker is back.
- What a pause shows is masked on the worker, as on the server, and masked again by the server with
  the secrets it sent; scopes and watches are kept with the run on the server.
- A pause nobody answers stops by itself after `AFS_RUN_STEP_TIMEOUT_MINUTES`, also while the worker
  cannot reach the server.
- The launch dialog's hosts (what a launch would touch) are read where the operation's runs
  would go: on a worker of its first target that has one online, the server itself when that is the
  built-in worker. The worker gets the commit's files and only what the inventory needs of the
  credentials (a registry sign-in, a dynamic source's variables), once per question; secret inputs
  are not sent. While it waits (up to 30 seconds) the dialog says which worker it asks ("Asking
  dc-east-1 to read the inventory…"), and then which worker read the hosts. When none of the
  targets has a worker online, the dialog says so.
- The debugger's **Variables** shows a turning mark and "Asking dc-east-1…" while a question to a
  paused run on a worker waits for its answer.

## Worker tokens

- A worker token reaches the worker's own routes and nothing else: no project, run, person or
  setting.
- **Rotation:** every 30 days the answer to a heartbeat carries a new token. The old one keeps
  working until 10 minutes after the new one is first used. So a worker that misses that answer is
  not locked out, however long it is out of contact: it gets another new token at its next
  heartbeat. `POST /api/v2/admin/workers/<id>/rotate` (from a session) asks
  for one at the next heartbeat.
- **Revoke** (`POST /api/v2/admin/workers/<id>/revoke`): the token stops working at once, the one
  before a rotation too. `?preview=true` changes nothing and names the runs a revoke would lose. The
  worker hears it at its next heartbeat and stops. A container started with
  `--restart unless-stopped` is then started again and again: remove it (`docker rm -f afs-worker`).
- Wrong tokens from one address are slowed down after 30 in 15 minutes. A right token always works,
  so a revoked worker, or a guess, does not lock out the others behind the same address.

## States

A worker sends a heartbeat every 15 seconds with its free slots, the images it holds (at most 200),
its free disk space, version and engine.

| State           | When                                                                |
| --------------- | ------------------------------------------------------------------- |
| `waiting`       | Registered; its registration token is not spent yet                 |
| `online`        | A heartbeat in the last 45 seconds (see **not ready** below)        |
| `offline`       | No heartbeat for longer                                             |
| `update-needed` | Online, but of another version than the server: it takes no job     |
| `draining`      | Drained by an administrator: takes no new job, ends the ones it has |
| `drained`       | Draining and holding no job: ready for an update or removal         |
| `revoked`       | Its token stopped working                                           |

- **Not ready:** an online worker whose container engine does not answer, or whose disk has less
  than 50 MB free, says so within about 15 seconds. The pages show **not ready** with the reason
  (`health.notReady` in the API, where the state stays `online`). It takes no job. For
  [targets](#targets-and-the-last-resort) it counts as offline: a run waits, or moves to its next
  target, and the queue says why. It takes jobs again by itself. The built-in worker waits for its
  engine in the same way, but its runs do not move on.
- **Drain** and **Resume**: `POST /api/v2/admin/workers/<id>/drain` and `/resume`.
- **Change** name, tags, workspaces or slots: `PATCH /api/v2/admin/workers/<id>`. Lowering the
  slots stops no running job.
- **Remove** a revoked or drained worker, or one that never started:
  `DELETE /api/v2/admin/workers/<id>`. Its runs keep its name.
- The built-in worker is set by the server (`AFS_MAX_RUNS`), not by these routes.

## Alerts, metrics and the audit log

- A worker offline for 10 minutes is told to the administrators by email and webhook (event
  `worker.offline`, see [Notifications](notifications.md)), once per outage.
- `/metrics` (see [Operations](operations.md)) has `afs_workers{state}` and
  `afs_worker_slots{worker,used}` (`used="true"`: slots in use; `"false"`: free).
- [The audit log](audit.md) records `worker.register`, `worker.registered` (the worker's first
  start, with its version, engine and address), `worker.change` (old and new), `worker.drain`,
  `worker.resume`, `worker.revoke`, `worker.copied` (two processes use its identity),
  `worker.token-rotate` (by an administrator, or by the 30-day
  schedule) and `worker.remove`; for runs on workers, `run.secrets-sent`, `run.out-of-contact` and
  `run.contact-back`; `worker.probe-secrets` when a launch's inventory is read on a worker (the
  credentials by name).
