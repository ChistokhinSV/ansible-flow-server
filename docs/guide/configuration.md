# Configuration

[The guide](README.md)

Settings are read from environment variables and `.env` (environment variables win). Copy
[.env.example](../../.env.example) to `.env`. Invalid settings halt startup with every problem
named.

| Setting                        | Default                                              | Meaning                                                                                             | In Settings           |
| ------------------------------ | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------- | --------------------- |
| `AFS_HOST`                     | `127.0.0.1`                                          | Listen address (`0.0.0.0` for all interfaces)                                                       | after a restart       |
| `AFS_PORT`                     | `8443`                                               | Listen port (`8080` when `AFS_TLS=off` unless `AFS_PORT` is set explicitly, as in `compose.yaml`)   | after a restart       |
| `AFS_PUBLIC_URL`               | none                                                 | External URL users open, e.g. `https://flows.example.com:8443`                                      | at once               |
| `AFS_RUN_URL`                  | `AFS_PUBLIC_URL`                                     | Server URL passed to runs for the built-in [Ansible collection](collection.md)                      | at once               |
| `AFS_RUN_VERIFY_TLS`           | unless self-signed                                   | `true` or `false`: whether runs verify the server's TLS certificate                                 | at once               |
| `AFS_HTTP_PORT`                | none                                                 | Optional plain-HTTP port that redirects to HTTPS                                                    | after a restart       |
| `AFS_TLS`                      | `on`                                                 | `off` when TLS is terminated by a trusted reverse proxy                                             | after a restart       |
| `AFS_TRUSTED_PROXIES`          | none                                                 | Trusted proxy IPs/CIDRs when `AFS_TLS=off`                                                          | after a restart       |
| `AFS_CA_FILE`                  | none                                                 | Custom CA bundle (PEM) for outgoing Git, OIDC, LDAP and webhook connections                         | after a restart       |
| `AFS_MASTER_KEY_FILE`          | `<data>/master.key`                                  | Path to the 32-byte master key file (created on first startup if unset)                             | environment only      |
| `AFS_MASTER_KEY`               | none                                                 | Base64-encoded 32-byte master key (`openssl rand -base64 32`) instead of a file                     | environment only      |
| `AFS_DATA_DIR`                 | `data`                                               | Directory holding SQLite, repositories, run outputs, TLS and environments                           | environment only      |
| `AFS_DATABASE_URL`             | `sqlite:afs.db`                                      | `sqlite:<file>` or `postgres://user:pass@host:5432/db`                                              | environment only      |
| `AFS_CONTAINER_ENGINE`         | `auto`                                               | Container engine for runs: `auto`, `docker`, `podman`, or `off`                                     | after a restart       |
| `AFS_ENGINE_DATA_DIR`          | auto-detected                                        | Host path of `AFS_DATA_DIR` when running the server inside a container                              | after a restart       |
| `AFS_EE_IMAGE`                 | `ghcr.io/ansible/community-ansible-dev-tools:latest` | Fallback execution environment image until an admin sets a default environment                      | at once               |
| `AFS_GALAXY_URL`               | `https://galaxy.ansible.com`                         | Collection server builds use ([private hub](environments.md#a-private-collection-server))           | at once               |
| `AFS_BUILD_TIMEOUT_MINUTES`    | `60`                                                 | Maximum duration of an execution environment build                                                  | at once               |
| `AFS_MAX_RUNS`                 | `4`                                                  | The built-in worker's slots: runs at once on the server                                             | at once               |
| `AFS_MAX_RUNS_PER_PROJECT`     | `1`                                                  | Maximum concurrent runs per project                                                                 | at once               |
| `AFS_RUN_TIMEOUT_MINUTES`      | `240`                                                | Maximum duration of a run before automatic cancellation                                             | at once               |
| `AFS_RUN_STEP_TIMEOUT_MINUTES` | `60`                                                 | Maximum idle time at a step-by-step or debug pause (`1`–`1440`)                                     | at once               |
| `AFS_RUN_RECORD_INPUTS`        | `true`                                               | Record non-secret per-host step input values (`256` KB max per run; `false` disables recording)     | at once               |
| `AFS_SUMMARY_HTML`             | `safe`                                               | HTML in approval and end summaries: `safe`, or `trusted` (also styles and pictures)                 | at once               |
| `AFS_LAST_RESORT`              | `worker:server`                                      | Where a run goes after every target of its operation: `worker:<name>`, `tags:<a,b>` or `none`       | at once               |
| `AFS_LAST_RESORT_WHEN`         | `offline`                                            | When a run moves to the last resort: any of `offline`, `busy`, `draining`, `update-needed`          | at once               |
| `AFS_LAST_RESORT_WAIT_MINUTES` | `5`                                                  | How long that condition holds before the run moves (`0`–`1440`)                                     | at once               |
| `AFS_DEFAULT_WORKER_TAGS`      | `server`                                             | Where runs of an operation with no targets go: workers with all these tags (comma-separated)        | at once               |
| `AFS_QUEUE_WAIT_MINUTES`       | `60`                                                 | How long a run waits for a worker, over all its targets, before it fails (`1`–`10080`)              | at once               |
| `AFS_BUILTIN_WORKER`           | `on`                                                 | `off`: the server runs no job itself, only remote workers do                                        | at once               |
| `AFS_BUILTIN_WORKER_TAGS`      | `server`                                             | The tags of the server's own worker (comma-separated)                                               | at once               |
| `AFS_SCENARIOS_ON_PUSH`        | `on`                                                 | Each new commit of a project's branch checks the scenarios of its flows ([Scenarios](scenarios.md)) | at once               |
| `AFS_SCENARIO_WORKER_TAGS`     | `server`                                             | Scenario checks in Ansible run on workers with all these tags (comma-separated)                     | at once               |
| `AFS_RUNS_KEEP_DAYS`           | `90`                                                 | How many days a run and its output are kept, counted from its end                                   | at once               |
| `AFS_RUNS_KEEP_PER_FLOW`       | `200`                                                | Ended runs kept per flow: the ones that ended last                                                  | at once               |
| `AFS_AUDIT_KEEP_DAYS`          | `365`                                                | Audit log retention in days (`0` keeps forever)                                                     | at once               |
| `AFS_NOTIFICATIONS_KEEP_DAYS`  | `30`                                                 | Notification delivery log retention in days                                                         | at once               |
| `AFS_DEV_BUNDLE_MAX_MB`        | `50`                                                 | Maximum size of a VS Code [dev run](runs.md#dev-runs) Git bundle                                    | after a restart       |
| `AFS_DEV_KEEP_HOURS`           | `24`                                                 | Retention hours for uploaded dev run bundles                                                        | at once               |
| `AFS_ARCHIVE_MAX_MB`           | `50`                                                 | Maximum unpacked size of a project archive upload                                                   | after a restart       |
| `AFS_GIT_LOCAL`                | `off`                                                | `on` allows local filesystem paths as external Git sources                                          | after a restart       |
| `AFS_METRICS_TOKEN`            | unset (disabled)                                     | Bearer token (`16+` chars) enabling Prometheus `/metrics`                                           | replace (never shown) |
| `AFS_MIN_FREE_MB`              | `1024`                                               | Free disk threshold in `AFS_DATA_DIR` below which `/readyz` reports `degraded`                      | at once               |
| `AFS_LOG_LEVEL`                | `info`                                               | `trace`, `debug`, `info`, `warn`, `error`, `fatal` or `silent`                                      | at once               |
| `AFS_LOG_FORMAT`               | `text`                                               | `text` or `json`                                                                                    | after a restart       |
| `AFS_ENV_FILE`                 | `.env`                                               | Alternate env file path                                                                             | environment only      |

The **In Settings** column says how each setting changes on the Settings page (below).

A [worker](workers.md#run-a-worker) (`worker`) reads only its own settings: `AFS_SERVER_URL`,
`AFS_REGISTRATION_TOKEN`, `AFS_SERVER_FINGERPRINT`, `AFS_CA_FILE`, `AFS_WORKER_DATA_DIR`,
`AFS_WORKER_CACHE_MB`, `AFS_WORKER_SPOOL_MB`, `AFS_CONTAINER_ENGINE`, `AFS_ENGINE_DATA_DIR`, and the
log settings.

## A proxy for outgoing calls

`HTTPS_PROXY` in the server's environment is used by git for `https://` sources; hosts in `NO_PROXY`
(`git.corp.example.com,.example.com`) are reached without it. Both may be written in lower case.
Webhooks, sign-in, secret stores and event streaming do not use it.

## The Settings page

Administrators find every setting under **Govern › Settings** (`/admin/settings`; the old
`/admin/server` address opens it too). The page's search finds settings by name, variable, help
words or their section's name, and the parts with their own page by theirs (`smtp` finds
**Notifications**). The menu's search finds settings by name, variable or help words: typing `timeout` offers **Settings › Runs › Run timeout**. Runs (for administrators), the
audit log and a workspace's environments link to their part of the page.

The page starts with the parts that have their own page (sign-in, secret providers, the server
certificate, notifications, event streaming, the default image) and how each stands. Then come the
groups: Address and TLS, Runs, Workers and queue, Retention, Limits, Environments, Logs and
metrics, Storage and database. Each row shows the setting's name, a help line, its variable, its
value with its unit and range, and where the value comes from:

- **environment**: the variable is set in the environment or `.env`. **The environment wins**: the
  row shows the value with "set by `AFS_RUN_TIMEOUT_MINUTES`" and no field. To change it on the
  page, remove the variable and restart. Deployments that keep their settings in compose files,
  Helm values or systemd units stay as they are.
- **set here**: saved on this page, with who saved it and when.
- **default**: neither.

Changes pile up until **Save** ("Save 2 changes", or Ctrl+S). Save checks every value with the
same rules the server uses for the environment at start, and refuses all of them, naming each
problem, when one is wrong. **Reset** returns a setting to its default (`null` in the API; a blank
value does the same), and the audit log says `default`. The last resort cannot be the built-in
worker (`worker:server`) while the built-in worker is off: turning it off, or naming it, is refused
at that row until the last resort names another worker, tags or `none`. **Undo** drops a change
not saved yet. Each button names its setting for a screen reader ("Undo Run timeout"), and after
Undo, Reset or Discard the focus stays on the row. A row the environment does not give shows its
default in words. A link to a setting marks its row. Leaving the page with changes not saved asks
first. Every change is recorded in the
audit log (`server.setting-change`, with the old and new value).

How a setting changes, by the **In Settings** column:

| Kind                  | On the page                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| at once               | Used from the next run, build or retention pass, without a restart                                                                                                                                                                                                                                                                                                                      |
| after a restart       | Saved as a **pending** value: the row says "Running: 8443 · Saved: 9443, applies at the next start", with **Discard**. A banner on Settings, a line on the Server certificate page and `restartNeeded` in `/readyz` name what waits. Before saving a new port, address or TLS choice, the page says where the server will answer after the restart. The server never restarts by itself |
| environment only      | Read-only. The database (shown as "PostgreSQL at db.example.com" or the SQLite file, never a password), the master key ("set" or "not set"), the master key file, the data folder and the env file: the server needs them before it can read stored settings                                                                                                                            |
| replace (never shown) | The metrics token: the page says "set" or "not set", never its value; **Replace** writes a new one (sealed with the master key), **Remove** turns metrics off                                                                                                                                                                                                                           |

At the next start the server applies each pending value after checking it again, and records
`server.setting-applied`. A pending value that fails then (a port in use, a CA file gone) is
**not applied**: the server starts with the value it ran with before, keeps the pending one marked
"refused at start: port 9443 is in use", and tells the administrators in their inbox. It never
stops for a value saved on the page, so a wrong value cannot lock everyone out. An invalid
**environment** value still halts startup. A value saved on the page that a variable set later
overrides is shown as "saved here, not used: the environment sets it".

The same settings are read and changed over the API (`GET` and `PATCH /api/v2/admin/settings`,
administrators only); the [API reference](/docs/api) lists every call and who may make it.
