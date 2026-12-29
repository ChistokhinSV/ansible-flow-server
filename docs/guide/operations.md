# Operations

[The guide](README.md)

## The Settings page

Administrators open **Settings** in the menu's Govern group (it took the place of **Server**). It
starts with one row per part of the server that has its own page (sign-in, secret providers, the
certificate, notifications, event streaming, the default image): what each is for, how it stands
now, and a link to its page. Below come the server's settings, changed in place; see
[Configuration](configuration.md#the-settings-page). `/readyz` lists the saved settings that wait
for a restart under `restartNeeded`.

## Health checks and metrics

- **`GET /healthz`**: returns `200 {"status":"ok"}` while the process is alive.
- **`GET /readyz`**: checks database connectivity, writable `AFS_DATA_DIR`, free disk space
  (`AFS_MIN_FREE_MB`) and container engine availability — returning `200` (`ready`, or `degraded`
  when no container engine answers or disk space is low) or `503` (`unavailable` when the database
  or data directory fails). The engine is asked again and again: when it goes away while the server
  runs, `/readyz` says so within about 15 seconds, runs and environment builds wait in the queue,
  and both go on by themselves when it is back. The same holds for a server started before its
  engine. It is `degraded` too while another server works on the same database (`work` in `checks`).

  When the disk of the data folder fills up, runs already going go on, and the part of their output
  that could not be written is marked in it. When nothing of what Ansible did could be recorded, the
  run fails and says so, and its devices show as stopped, their change unknown: look at them before
  you run it again. A run that is about to start is not started: it fails
  and says that nothing ran on any device. Make room, then run it again.
- **`GET /metrics`**: set `AFS_METRICS_TOKEN` (`openssl rand -hex 24`) to expose Prometheus metrics
  with `Authorization: Bearer <token>` (`404` when unset, `401` on wrong token) — covering runs by
  state (`afs_runs`), queue depth, run and EE build duration histograms, waiting approvals,
  notification deliveries, event stream backlogs, certificate expiry
  (`afs_certificate_expiry_seconds`), [workers](workers.md) by state (`afs_workers`) and their
  slots (`afs_worker_slots`), HTTP latency and Node.js process stats. Metric labels never
  include user-typed flow or host names.

**While the database is away or a disk is full**, pages and the API answer `503` and say which; a
page opened meanwhile comes back by itself. A change that was being made may or may not have been
done: look before you make it again. The server stays up, runs that are going go on on their
devices, and their ends are recorded once the database takes them again
([Runs](runs.md) says more). No new run starts meanwhile; one that was just being prepared, also one
that goes on after an approval, waits for it up to ten minutes, then ends and says what ran and what
did not.

**When PostgreSQL moves to another machine** (a failover) or a firewall drops its connections, a
query gets neither an answer nor an error. The server asks PostgreSQL about one that has waited a
minute: one it still works on goes on, for up to ten minutes (migrations and the clean-up as long as
they take); the others end, and the next ones go over a new connection. Schedules that were due
meanwhile fire then, as after a restart. No server restart is needed.

**A standby that takes over must not lag behind.** What the old database had written last is then
missing: a run it had already started reads as waiting, starts again, and its first step reaches
its devices **a second time**. Use synchronous replication, or stop the server before the switch and
look at the runs that were going before you start it again.

## Backup and restore

Create a consistent online backup while the server is running:

```sh
# Docker Compose (then copy out with docker compose cp)
docker compose exec server node dist/server.js backup /var/lib/afs/backup.tar.gz
# Linux systemd service
sudo -u afs /usr/local/bin/ansible-flow-server backup /var/lib/ansible-flow-server/backup.tar.gz
```

The command makes no backup, and says so, when the data folder or the PostgreSQL database it was
pointed at has no server's data: give it the settings the server itself runs with.

- **Included**: a single-transaction export of all database tables (portable between SQLite and
  PostgreSQL), Git repositories, TLS certificates and history, run outputs/views and EE build logs.
- **Master key**: omitted by default so backups do not carry your encryption key — store
  `master.key` (or `AFS_MASTER_KEY`) separately, or pass `--with-key` and protect the archive like a
  secret.
- **Restore**: stop the server (`restore` refuses while one runs on the data folder, or uses the
  same PostgreSQL database; when the machine of that server died, PostgreSQL lets go of it within
  some two minutes, or as soon as you start PostgreSQL again) and restore into an empty data directory and database (`--force`
  overwrites existing data) with the matching master key in place. A server that has started but was
  never used counts as empty. Mismatched keys and backups from a newer server version are refused
  before anything is replaced:

```sh
# Docker Compose
docker compose stop server
docker compose run --rm -v ./backup.tar.gz:/b.tar.gz server restore /b.tar.gz
docker compose up -d

# Linux systemd service (the user `afs` must be able to read the file)
sudo systemctl stop ansible-flow-server
sudo install -o afs -m 600 backup.tar.gz /var/lib/ansible-flow-server/restore.tar.gz
sudo /usr/local/bin/ansible-flow-server restore /var/lib/ansible-flow-server/restore.tar.gz
sudo systemctl start ansible-flow-server
```

- **The master key for a restore**: a backup taken without `--with-key` needs the key of the server
  it was taken from. Each server makes a key of its own at its first start, so put the right one in
  place before you restore:
  - **Docker Compose**: set `AFS_MASTER_KEY=` in `.env` to the content of the old `master.key` (one
    line of base64). This also works with a new, empty volume. To keep it as a file in the volume
    instead, move the volume's own `master.key` away first:

    ```sh
    docker compose run --rm --entrypoint sh -v ./master.key:/k:ro server \
      -c 'install -m 600 /k /var/lib/afs/master.key'
    ```

  - **Linux service**:
    `sudo install -o afs -g afs -m 600 master.key /var/lib/ansible-flow-server/master.key`

  A key you overwrite is gone: keep a copy when that server ever stored credentials. When the backup
  was taken with `--with-key` and the new server has made a key already, move that key file away
  first; the restore puts the backup's key there.

**Every project's repository is checked** before a backup says that it went well, also while people
save and runs go. If one is broken on the server itself, no backup is made and the command names the
project and the branch; `--allow-broken` makes the backup all the same and says what is not whole.
`restore` checks them again, because backups of earlier versions, taken while somebody saved, can
lack a project's newest commit: it then names the project and changes nothing. With
`--allow-broken` it restores the rest, and that project's branch goes back to the newest commit the
backup knows and has: what was saved after it is not in the backup. A project whose newest commit is
in the database and not in its repository is named too, by both. Both commands need `git`.

A backup needs room for the database's rows in the data folder and for the archive itself (while it
is written its name ends in `.part`), and for a copy of the files where the file system has no hard
links; a restore needs room for the unpacked repositories. When the disk is full, the command says
so and removes what it had written. What a killed backup left (`.afs-backup-…` in the data folder,
and the unfinished `.part` file beside the archive it was making) is removed by the next one, also
when that has another name.

**Repositories are packed by the server**: every save leaves a few small files in its project's
repository (`repos` in the data folder), and one that has some thousands of them is packed within the
hour, beside saves, pushes, backups and runs. Nothing is removed from the history. When the log says
that a repository was not packed (it is very large), stop the server and run `git gc` on it as the
account the server runs as.

**A data folder copied by hand** must belong to the account the server runs as, with all that is in
it (`chown -R`): git does not open repositories of another account. The pages then say so for each
project; nothing is lost.

A restore that was cut off (killed, or the disk was full) is not complete: the server refuses to
start on it and says so. Run the restore again with `--force`.

**A restored server does not go on with the work the backup had under way**, because the server it
was taken from may have finished it. At the first start after a restore:

- **Runs** that were queued, going or waiting for an approval become `lost`, with the reason. Look
  at their devices, then run them again yourself.
- **One-time schedules** whose time has passed are turned off, with the reason. To run one, give it
  a new time. One whose time is still ahead stays on.
- **Repeating schedules** go on from their next time, without a catch-up run.
- **Messages** not sent yet stay in the delivery log as failed; an administrator can send them.
- **Environment builds** not finished are failed: build them again.
- **Images of environments** are not in a backup. On another machine (or after a clean-up of its
  images) build each environment again before its flows run, unless it was pushed to a registry: a
  run without its image fails before it starts and says so.
- A program that sends a run start again with an `Idempotency-Key` the backup holds gets the first
  answer, for a day from the restore. The server knows nothing of what was started **after** the
  backup: such a request starts a new run, so check before you let programs send again.

**To rehearse a restore beside the server that is running**, also on the same Docker or podman, give
the copy a data folder (volume) and a database of its own and use `restore`. The restored server
gets an identity of its own and never touches the containers of the original. It has the same
credentials and schedules, so the schedules still ahead run there too: turn them off, or set
`AFS_CONTAINER_ENGINE=off` for the copy, unless it is to take over. **With Docker Compose, give the
copy a project name of its own first**: the Compose file names its project `ansible-flow-server`, so
in any folder on the same machine its commands act on the server that is running. In the copy's
`.env`, before the first command:

```sh
COMPOSE_PROJECT_NAME=afs-rehearsal
AFS_PUBLISH_PORT=9443
AFS_CONTAINER_ENGINE=off
```

`docker compose config` must then show `name: afs-rehearsal`. `docker compose down -v` in that folder
removes the copy with its data.

Never start two servers on one data folder: the second one takes no runs, and says so in its log and
in the queue, until the first has stopped.

Never run two servers on one PostgreSQL database either, each with a data folder of its own: the
repositories and the output of runs are in the folder of one of them. The work belongs to the server
that was first. A second one serves its pages but takes no runs, for its own worker or for remote
ones, fires no schedules and builds nothing; its log and the queue say so, and its `/readyz` is
`degraded`. It also refuses to save files, to commit drafts, to change branches and to take a git
push: the commit would be missing on the server that has the work. A remote worker that reaches it
keeps its reports and sends them again, until it reaches the server that has the work. It takes the
work over only when the first one has said nothing for two minutes, and gives it back when that one
returns (within a minute); after a day it keeps it. A server that starts
again on its own data folder does not wait for a crash or a stop of its own, nor does a new
container started beside the old one on the same volume. A copy of a data folder counts as the same
folder and is not told apart, and servers of an earlier version do not take part: stop those first.

When the database goes away in the middle of a save, the answer says that the change is made, with
its commit, but not written down yet. Do not make it again: the pages and the runs follow by
themselves, within half a minute after the database answers. Until then a launch waits or is
refused, and never runs the older commit. Only the list of pushes can lack that entry.

The log and the [audit log](audit.md) say what was held. Only `restore` does this: a copy of the
data folder or of the database put back by other means looks like an ordinary restart, and the
server goes on with its queue. A worker that still runs a run of before the restore is told to stop
when it connects: let such runs end before you restore, when you can.

## Upgrades and rollback

1. **Finish or cancel the work first**: let going runs end, cancel queued and waiting ones, and turn
   schedules off, above all one-time ones. A backup with work under way can run that work a second
   time after a rollback (step 4). Then take a backup and verify your master key copy is stored safely outside the container/folder.
2. Upgrade the server:
   - **Docker Compose**: set `AFS_VERSION=<version>` **in `.env`**, then run
     `docker compose pull && docker compose up -d` (do not pass `AFS_VERSION=…` only on the first
     command: `up -d` reads `.env` and would keep the previous version).
   - **Linux service**: unpack the new release bundle and run `sudo ./install.sh`.
3. Forward-only database migrations run automatically on startup (`changes=` in the startup log);
   check `/readyz`. They are made all together or not at all: when the start is interrupted (a
   killed container, a power cut), start the server again and they begin anew. A second server
   started meanwhile waits until they are made.
4. **Rollback**: because database migrations are forward-only, stop the server, restore your
   pre-upgrade backup into a clean data folder/database, and start the previous version. An older
   version does not start on a database a newer one has upgraded, and changes nothing there.
   Versions before 2.0 say it as `corrupted migrations: previously executed migration … is
   missing`: the database is not damaged, it is of the newer version.

   **Versions before 2.0.0-rc.6 go on with the work the backup had under way**: queued runs start,
   and schedules that have passed fire, also when the newer version ran them already, so a real
   change reaches its devices **a second time**. When the backup was taken with work under way:
   - stop every remote worker, and start the previous version with `AFS_CONTAINER_ENGINE=off`: it
     runs nothing then;
   - turn off or delete the schedules, wait a minute, then cancel every queued run and every run
     waiting for an approval;
   - look at the devices of those runs, then start the server without that setting, start the
     workers, and turn the schedules on that you still want.

### From 1.x: jobs that ran before and may be refused

Version 2 stops before Ansible starts where a run could reach another device than you meant, say it
went well when it did not, or lose something without a word. A schedule or a signed link that is
refused for this [tells its people](notifications.md). After the upgrade, open each operation once and
press **Launch** as far as its check, or run it in check mode, to see which of these it meets:

- **Flows that run a playbook** ([what the server holds them to](import-playbooks.md)): the playbook
  works on the controller (`localhost`, `delegate_to: localhost`, `local_action`): turn on **Its playbooks
  may work on the controller**. It delegates to another device, uses `add_host` or `refresh_inventory`,
  or names an include or a role only when it runs: take that out, or draw those tasks as steps of the
  flow. It asks for a value (`vars_prompt`) without a default: add an input of that name. The operation
  picks its devices by a pattern, or by a group of a dynamic inventory: name the devices. A schedule or
  a signed link picks a device that is not in the inventory or outside the limit: take it out of the pick.
- **Limits and host lists**: a limit or a host list with blanks that can be read in two ways: write the
  names with commas between them. A host list that is a pattern (`edge:!sw-edge-01`) runs as Ansible
  reads it; it is refused only where the operation takes a set number of hosts or runs a playbook: name
  the devices there.
- **Inventories**: a file in the inventory folder that Ansible cannot read to its end (move it out, or
  give it an ending Ansible skips, such as `.bak`); a host name that YAML reads as a number, a date or
  yes/no (put it in quotes); a host range Ansible cannot read.
- **Repository files**: the commit names files of a submodule or of Git LFS, which the server does not
  have: bring them into the repository, or mark those that no run needs `export-ignore` in
  `.gitattributes`.
- **Flows**: a step carries a keyword that is not run and whose loss changes the run (`when`, `loop`,
  `delegate_to`, `check_mode`, `no_log`, `until` and the like), or a join that holds back healthy hosts.
  Open the flow: **Problems** names the step and the way out. A recovery wired to a playbook step's
  failure ports is a warning only: no host ever gets there, the run stops and fails.
- **Credentials**: more than one vault credential on an operation, or one that was deleted or cannot be
  read any more: choose one that is there.
- **Workers**: the operation asks for a worker that nobody registered.
- **The API**: a real run started with a token at `/api/v2` sends the fingerprint of its plan
  ([API](api-and-mcp.md)). Scripts at `/api/v1` and signed links need no change for this.
- **Settings**: `AFS_GALAXY_URL` that is no address or has a password in it, and `AFS_CA_FILE` without a
  certificate, stop the server's start and say so.

The [API reference](/docs/api) lists every operational and administrative endpoint and who may call
it.
