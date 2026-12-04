# Workers

[The guide](README.md)

A **worker** runs jobs for the server: the server's own package started with the command `worker`
on another machine, close to the devices it runs against. It has no database, no pages and no
listening port: it opens every connection to the server over HTTPS, so a worker behind NAT or a
firewall that allows only outgoing HTTPS works.

The server's own executor is the **built-in worker** `server`. It is always listed first, always
online, and has `AFS_MAX_RUNS` slots. A server with no other worker behaves as before.

> Remote workers do not take jobs yet: every run still goes to the built-in worker. Launch
> configurations can already name workers and tags as their targets (see
> [Where runs go](runs.md#where-runs-go)).

## Targets and the last resort

- A target is a worker by name or a set of tags. A worker that may not run the workspace, is
  draining or needs an update takes no job of it.
- The **last resort** (`AFS_LAST_RESORT`: `worker:<name>`, `tags:<a,b>` or `none`; default
  `worker:server`) ends every configuration's targets unless the configuration says no last resort. It is
  used when the target before it is as `AFS_LAST_RESORT_WHEN` says for
  `AFS_LAST_RESORT_WAIT_MINUTES`.
- **Default worker tags** (`AFS_DEFAULT_WORKER_TAGS`, `server`) are offered to new configurations.
- An environment built on the server and not pushed to a registry can run only on the built-in
  worker: a remote worker is never given such a job, and the queue says why the run waits.

## The Workers pages

**Govern › Workers** (administrators) lists every worker, the built-in `server` first:

| Worker     | State                                                              | Tags     | Workspaces | Jobs   | Version | Last seen |
| ---------- | ------------------------------------------------------------------ | -------- | ---------- | ------ | ------- | --------- |
| server     | online                                                             | server   | all        | 1 of 4 | 1.4.1   | now       |
| fw-01      | online                                                             | site-a   | Network    | 2 of 2 | 1.4.1   | 4 s ago   |
| sw-edge-01 | offline, last seen 6 min ago                                       | site-a   | Network    | –      | 1.4.1   | 6 min ago |
| dmz-1      | update needed: the server is 1.4.1. It takes no job until updated. | zone-dmz | all        | 0 of 2 | 1.4.0   | 9 s ago   |
| lab-1      | draining: ends its 1 job, takes no new one.                        | lab      | Lab        | 1 of 3 | 1.4.1   | 2 s ago   |

Each state is a word beside a mark, never a colour alone. A worker that is offline is also named in
a note above the list. The page reads the list again every 15 seconds.

**Register a worker…** asks for the worker's name, tags (type one and press Enter; Backspace in the
empty box takes the last one back), the workspaces it may run and its slots. **Register** then shows
the command that starts it, for Docker or Podman, with the registration token inside it:

```sh
docker run -d --name afs-worker --restart unless-stopped   -v /var/run/docker.sock:/var/run/docker.sock   -v afs-worker:/data   -e AFS_SERVER_URL=https://flows.example.com:8443   -e AFS_REGISTRATION_TOKEN=afsr_…   -e AFS_SERVER_FINGERPRINT=sha256:4F:9A:0C:…:21:7E   ghcr.io/chistokhinsv/ansible-flow-server:1.4.1 worker
```

- The server's address is the one the page was opened at; the image is of the server's version.
- `AFS_SERVER_FINGERPRINT` is there when the server's certificate is self-signed: it pins that
  certificate, so the worker needs no CA file. A certificate a CA signed needs no pin.
- **Copy command** copies it. The token is shown only in this dialog: once it is closed, nothing
  shows it again. A worker that does not start within the hour gets **New token** on its page.

**A worker's page** (click its name) shows its state, its details (tags, workspaces, slots in use,
version, engine, the address it calls from, last heartbeat, when it was registered and by whom,
when its token was made, free disk) and the images it holds. Its buttons:

| Button        | When                        | What                                                                     |
| ------------- | --------------------------- | ------------------------------------------------------------------------ |
| Edit…         | not revoked                 | Change its name, tags, workspaces and slots                              |
| New token     | waiting to start            | A new registration token, in the command, shown once; the old one stops  |
| Drain, Resume | started                     | Take no new job and end the ones it has; Resume takes jobs again         |
| Rotate token  | started                     | A new worker token with its next heartbeat; the old one works 10 minutes |
| Revoke…       | started                     | Asks first and names the runs the worker holds; its token stops at once  |
| Remove        | waiting, drained or revoked | Takes it off the list (asks first); its runs keep its name               |

The built-in worker's page says what it is and offers no button: its slots are `AFS_MAX_RUNS`
([Settings](configuration.md)).

## Register a worker through the API

Only administrators register workers, from a signed-in session (a personal access token may not):

```sh
curl -X POST https://flows.example.com:8443/api/v1/admin/workers \
  -H 'Content-Type: application/json' -b "afs_session=..." \
  -d '{"name": "dc-east-1", "tags": ["dc-east", "linux"], "workspaces": ["network"], "slots": 2}'
```

| Field        | What                                                                                   |
| ------------ | -------------------------------------------------------------------------------------- |
| `name`       | Unique, lower case: letters, digits, `.`, `-`, `_` (`server` is the built-in worker's) |
| `tags`       | At most 16; what launch configurations will target                                     |
| `workspaces` | `all` (the default), or the workspaces (keys or ids) whose jobs it may run             |
| `slots`      | Jobs at once, 1 to 32 (default 2)                                                      |

The answer is the worker (state `waiting`) and a **registration token** (`afsr_…`), shown this
once. It works once, for one hour. The worker spends it at its first start
(`POST /api/v1/workers/register`) and gets its own **worker token** (`afsw_…`), which it keeps in its
data folder. A registration not spent in time stops working: make another with
`POST /api/v1/admin/workers/<id>/registration` (the ones before it stop working).

The server keeps only hashes of both tokens and never writes either to its log or the audit log.

## Worker tokens

- A worker token reaches the worker's own routes and nothing else: no project, run, person or
  setting.
- **Rotation:** every 30 days the answer to a heartbeat carries a new token. The old one keeps
  working for 10 minutes, so a worker that misses that answer is not locked out: it gets another
  new token at its next heartbeat. `POST /api/v1/admin/workers/<id>/rotate` (from a session) asks
  for one at the next heartbeat.
- **Revoke** (`POST /api/v1/admin/workers/<id>/revoke`): the token stops working at once, the one
  before a rotation too. `?preview=true` changes nothing and names the runs a revoke would lose.

## States

A worker sends a heartbeat every 15 seconds with its free slots, the images it holds (at most 200),
its free disk space, version and engine.

| State           | When                                                                |
| --------------- | ------------------------------------------------------------------- |
| `waiting`       | Registered; its registration token is not spent yet                 |
| `online`        | A heartbeat in the last 45 seconds                                  |
| `offline`       | No heartbeat for longer                                             |
| `update-needed` | Online, but of another version than the server: it takes no job     |
| `draining`      | Drained by an administrator: takes no new job, ends the ones it has |
| `drained`       | Draining and holding no job: ready for an update or removal         |
| `revoked`       | Its token stopped working                                           |

- **Drain** and **Resume**: `POST /api/v1/admin/workers/<id>/drain` and `/resume`.
- **Change** name, tags, workspaces or slots: `PATCH /api/v1/admin/workers/<id>`. Lowering the
  slots stops no running job.
- **Remove** a revoked or drained worker, or one that never started:
  `DELETE /api/v1/admin/workers/<id>`. Its runs keep its name.
- The built-in worker is set by the server (`AFS_MAX_RUNS`), not by these routes.

## Alerts, metrics and the audit log

- A worker offline for 10 minutes is told to the administrators by email and webhook (event
  `worker.offline`, see [Notifications](notifications.md)), once per outage.
- `/metrics` (see [Operations](operations.md)) has `afs_workers{state}` and
  `afs_worker_slots{worker,used}` (`used="true"`: slots in use; `"false"`: free).
- [The audit log](audit.md) records `worker.register`, `worker.registered` (the worker's first
  start, with its version, engine and address), `worker.change` (old and new), `worker.drain`,
  `worker.resume`, `worker.revoke`, `worker.token-rotate` (by an administrator, or by the 30-day
  schedule) and `worker.remove`.
