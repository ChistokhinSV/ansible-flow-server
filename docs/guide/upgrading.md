# Upgrading from 1.3

[The guide](README.md)

What an administrator does to take a server from 1.3 to 2.0, in order. You do not need the rest of the
guide for it.

**Upgrade soon: 1.3 has security faults that only 2.0 closes.** There is no fixed 1.3 release. They are
in [Security faults of 1.3](#security-faults-of-13), with what to check and renew.

## Before

1. **Find what talks to the server** and plan to change it on the same day:
   - playbooks that use the collection `chistokhinsv.ansible_flow`: most modules of 1.3.1 stop
     ([below](#the-ansible-collection)), so collection 2.0 is installed together with the server;
   - VS Code: Ansible Flow Designer 2.0 needs a 2.0 server, and most of what an older extension asks
     of the server is refused;
   - scripts and CI jobs that call `/api/v1` ([below](#scripts-that-call-the-api));
   - AI agents on `/mcp`, webhook receivers, and audit filters or SIEM rules on action codes.
2. **Check the settings** in `.env` (Docker Compose) or `/etc/ansible-flow-server/afs.env` (Linux
   service). 2.0 does not start with an `AFS_GALAXY_URL` that is no address or has a user or password in
   it, or with an `AFS_CA_FILE` that holds no certificate. It says so in its log.
3. **Do not run `secrets rotate` on 1.3**: it can leave the stored secrets sealed with a key nobody was
   shown.
4. **Finish the work**: let going runs end, decide or cancel the runs that wait for an approval, cancel
   queued ones, and stop paused debug runs (a restart cancels them). One left over whose flow runs a
   playbook does not start the playbook on 2.0: it ends and says to run it again. Pause the schedules, above all
   one-time ones, and write down which.
5. **Copy the master key** out of the server, unless you set `AFS_MASTER_KEY` yourself. Without it the
   credentials in a backup cannot be read.
6. **Make a backup** and copy it to another place, too:

   ```sh
   # Docker Compose
   docker compose exec server node dist/server.js backup /var/lib/afs/before-2.0.tar.gz
   docker compose cp server:/var/lib/afs/before-2.0.tar.gz .
   docker compose cp server:/var/lib/afs/master.key .

   # Linux service
   sudo /usr/local/bin/ansible-flow-server backup /var/lib/ansible-flow-server/before-2.0.tar.gz
   sudo cp /var/lib/ansible-flow-server/before-2.0.tar.gz /var/lib/ansible-flow-server/master.key /root/
   ```

## During

1. **Start 2.0**, one server only: never two at once on one database.
   - **Docker Compose**: set `AFS_VERSION=2.0.0` **in `.env`**, then
     `docker compose pull && docker compose up -d`.
   - **Linux service**: [unpack the 2.0 bundle](install.md#install-as-a-linux-service) and run
     `sudo ./install.sh`.
2. **Wait for the database.** It is changed at the first start, all together or not at all. If the start
   is cut off, start the server again.
3. **Look at the log and at `/readyz`.** The log says `Database ready` with `changes=` and then
   `Server listening`; `/readyz` answers `"status":"ready"`.
4. **Install the new clients**: `ansible-galaxy collection install 'chistokhinsv.ansible_flow:>=2.0.0'`
   where playbooks drive the server, and Ansible Flow Designer 2.0 in VS Code.

## After

1. **Reload** every page that was open. An old page changes nothing and asks to be reloaded.
2. **Close the security faults**: look through the people and renew the secrets named in
   [Security faults of 1.3](#security-faults-of-13).
3. **Check each operation before its next real run**: open it, press **Launch** and read what is in the
   way, or run it in check mode. [Jobs that may be refused](#jobs-that-may-be-refused) names the reasons.
4. **Decide the approvals that still wait** on the pages: look at the facts on the card first, they were
   read anew. Through the API such a decision needs `evidenceVersion`; without it the answer is 409
   `evidence_changed` with the facts and their version.
5. **Resume the schedules.** One that is refused [tells its people](notifications.md).
6. **Open Govern › Settings › Upgrade report.** It lists who still calls `/api/v1`, by route and token,
   the published operations and schedules that follow a branch or have no device scope, and the values
   operations keep for inputs their flows no longer have: 1.3 left such a value out without a word,
   2.0 starts nothing until it is removed or moved. Look again
   after a few days: `/api/v1` is removed in 2.1.
7. **Renew flow merging**: a repository set up for it with a 1.x designer is offered the new merge
   driver in VS Code. One person accepts it and commits it.

## If you have to go back

A 1.3 server does not start on a database 2.0 has changed. It stops with "corrupted migrations:
previously executed migration … is missing". Nothing is damaged: restore the backup you made before. What
was done on 2.0 is lost.

```sh
# Docker Compose: stop, set AFS_VERSION=1.3.1 in .env, then
docker compose stop server
docker compose run --rm -v ./before-2.0.tar.gz:/b.tar.gz server restore /b.tar.gz --force
docker compose up -d

# Linux service (the release before is still there)
sudo systemctl stop ansible-flow-server
sudo ln -sfn /opt/ansible-flow-server/releases/1.3.1 /opt/ansible-flow-server/current
sudo /usr/local/bin/ansible-flow-server restore /var/lib/ansible-flow-server/before-2.0.tar.gz --force
sudo systemctl start ansible-flow-server
```

**1.3 goes on with the work the backup had under way**: queued runs start and schedules that have passed
fire, also when 2.0 ran them already. If the backup was made with work under way, start 1.3 with
`AFS_CONTAINER_ENGINE=off` first, pause the schedules, cancel the queued and waiting runs, look at
their devices, and only then start it without that setting. Go back to the 1.3.1 collection and extension
as well.

## Security faults of 1.3

All of these are in 1.3.1 and closed in 2.0. The upgrade closes them; it does not undo what somebody did
before, or change a secret that has leaked. So check and renew:

| In 1.3                                                                                                                                                                                                | Check and renew after the upgrade                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A leaked access token of an administrator could make a lasting account**: a person with a password, or another administrator, that stayed after the token was revoked.                              | **Govern › People**: disable accounts nobody knows, and look at who is an administrator. The [audit log](audit.md) has every `user.create` and `user.change`, with the token. Revoke tokens nobody needs. |
| **Whoever could add or change an SSH key credential could run commands on the server** when a project used it for Git. In 1.3 that takes an administrator, or a token of one.                         | Look at the user names of the SSH keys that projects use for Git. If one looks wrong, treat the server as taken over: renew the master key and every stored secret.                                       |
| **Whoever could change a project's address could have its stored Git token or password sent to a server of their own.** In 1.3 that takes an administrator, or a token of one.                        | The audit log's changes of projects. Renew the Git tokens and passwords of projects whose address was changed and nobody knows why.                                                                       |
| **A Git server that redirects to another host was sent the project's token or password there**, and the collection sent its access token to a host the server's address redirects to.                 | Renew the Git tokens and passwords that projects use over HTTPS, first those of a Git server that has moved. Renew the access tokens of playbooks whose server address redirects.                         |
| **Values of environment credentials and secret providers, and some secret inputs, can be read in what runs left**: on their pages, in their output, and in backups. People with read access saw them. | Renew those values. Runs and backups made on 1.3 keep them, also after the upgrade: runs until `AFS_RUNS_KEEP_DAYS` has passed (90 days unless set), backups until you delete them.                       |
| **The names, logins and groups of a workspace's people could be read without signing in** by someone who reaches the server and knows the workspace's key.                                            | Nothing to renew. Expect that the names are known, and look at failed sign-ins in the audit log.                                                                                                          |
| **A signed-in person could find out that projects, runs and operations of other workspaces exist**, and how large their answers are. The contents were not given.                                     | Nothing to renew.                                                                                                                                                                                         |
| **An agent's tool that says it only checks could be made to start a real run.** It never went further than its token: one that may not launch could not.                                              | Runs of agents that nobody asked for (source `mcp` in the audit log). Give agents that only look a read-only token.                                                                                       |
| **A prepared archive could stop the server** when somebody with read and write access on a workspace started a project from it.                                                                       | Nothing to renew.                                                                                                                                                                                         |
| **Many wrong passwords sent at the same moment were all checked**, past the limit of five.                                                                                                            | Look at the refused sign-ins in the server's log. Give weak passwords a new one.                                                                                                                          |
| **Text somebody typed could show as a link in the approval messages** that a webhook posts to a chat.                                                                                                 | Nothing to renew.                                                                                                                                                                                         |

Renew a stored secret under **Administration › Credentials** after you have made a new one where it belongs, then
withdraw the old one there. A new master key alone does not help: it changes how secrets are stored, not
the secrets.

## What stops working

### The Ansible collection

With collection 1.3.1 against a 2.0 server only `run` and `run_info` still work. These end with
`410 gone` and change nothing: `approval` and `run_cancel` (unless there is nothing left to decide or
cancel), `run_relaunch`, `workspace`, `project`, `credential`, `launch_config`, `schedule`, `grant` and the
lookup `runs` (it still answers when it is given nothing but `workspace`).

Install collection 2.0. Playbooks with the old names go on:

- the module `launch_config` is `operation`; the old name warns until 3.0, and its result is in
  `operation`, not `launch_config`;
- the option `launch_config` of `run` and `schedule`, and `config` of the lookup `runs`, is `operation`; the
  old ones are still read. What `run`, `schedule` and the lookup give back names it `operation` too: change
  tasks that read `config` from it;
- `approval` needs `evidence_version` for an approval that waited over the upgrade.

Collection 2.0 stops against a 1.3 server before it changes anything.

### Scripts that call the API

The API is `/api/v2`. **These 14 addresses of 1.3 go on until 2.1**, with the names and answers of 1.3 and
with nothing to change in the script:

```text
GET  /api/v1/runs                    (with ?config=)
GET  /api/v1/runs/<id>               and its /view, /approvals, /output, /events and /hosts
GET  /api/v1/workspaces/<id>/projects
GET  /api/v1/projects/<id>/launch-configs
GET  /api/v1/launch-configs/<id>
POST /api/v1/launch-configs/<id>/launch
POST /api/v1/actions/<id>/run
GET  /api/v1/actions/runs/<id>       and its /events
```

`GET /api/v1/meta`, the push hooks (`/api/v1/hooks/projects/<id>/push`) and the sign-in addresses of
identity providers stay too. A device that failed and that the flow took to a good end is still `failed` with
`ok: true`; two answers are stricter now: `putBack` is true only when the rollback was checked, and `ok` is
false when the recovery failed.

**Every other `/api/v1` address answers 410** with the new address in `movedTo`, and does nothing. To move
a script:

1. Put `/api/v2` in place of `/api/v1`. The path stays, but for these words:

   | 1.3, under `/api/v1`                                           | 2.0, under `/api/v2`                     |
   | -------------------------------------------------------------- | ---------------------------------------- |
   | `/projects/<id>/launch-configs`                                | `/projects/<id>/operations`              |
   | `/launch-configs/<id>` and what is under it                    | `/operations/<id>` and the same under it |
   | `/launch-configs/<id>/action` and what is under it             | `/operations/<id>/publication` …         |
   | `/actions` and what is under it                                | `/operations/published` …                |
   | `/workspaces/<id>/actions`                                     | `/workspaces/<id>/published-operations`  |
   | `/workspaces/<id>/action-grants`, `/groups/<id>/action-grants` | `…/operation-grants`                     |

2. Rename the fields it reads and sends: `config` is `operation`, and `action` is `published` or
   `publication`. The filter `?config=` is `?operation=`; `/api/v2` refuses the old one. In a run's hosts,
   `putBack` is replaced by `rolledBack` and `recovery`. The [changelog](https://github.com/ChistokhinSV/ansible-flow-server/blob/main/CHANGELOG.md)
   lists every name.
3. **Starting a run at `/api/v2` takes more than at `/api/v1`**, for a token and a signed link: a header
   `Idempotency-Key`, new for each run (else 428). A real run started with a token also sends `expect`, which
   `/check` at the same address answered for the same body (else 428):

   ```sh
   S=https://flows.example.com:8443/api/v2/operations/$ID
   BODY='{"mode": "real"}'
   EXPECT=$(curl -s -H "Authorization: Bearer $AFS_TOKEN" -H "Content-Type: application/json" \
     -d "$BODY" "$S/check" | jq -r .expect)
   curl -H "Authorization: Bearer $AFS_TOKEN" -H "Content-Type: application/json" \
     -H "Idempotency-Key: $(uuidgen)" -d "$(jq -c --arg e "$EXPECT" '. + {expect: $e}' <<<"$BODY")" "$S/launch"
   ```

Also changed for scripts:

- A token no longer adds a person with a password, and makes nobody an administrator (403
  `session_needed`): do that on the pages. Adding people without a password and service accounts goes on.
- Changing the address of something with a stored secret (a mail server, a directory, a sign-in or secret
  provider, a stream) needs the secret in the same change. A project moved to another Git server needs a
  credential for that server: add the server to the credential's **Git servers**.
- An input sent as empty text or an empty list now reaches the run empty. Leave it out to mean "not given".
- A whole number too long to be exact is refused: send versions and long numbers as text.

### Links, agents, webhooks and the audit log

- **Links go on**: links pasted into NetBox, Zabbix and other systems (`/a/<id>?…`), signed links at their
  1.3 address, `git clone` and push over the server, and push hooks. Opening a link never starts a run by
  itself any more: it opens the page with **Run**.
- **Agents (MCP)**: `launch_config_list` is `operation_list`, and the argument `config` is `operation`. A real
  `run_launch` or `run_relaunch` needs `expect` from `run_check` (for `run_relaunch`: the same tool with
  `check: true`). An argument a tool does not know is refused.
- **Webhooks**: under `run`, `config` is `operation`.
- **Audit log**: `launch-config.*` is `operation.*` and `action.*` is `published-operation.*`, also in old
  entries. Change filters, exports and SIEM rules that name the old codes.

### Jobs that may be refused

Version 2 stops before Ansible starts where a run could reach another device than you meant, say it went
well when it did not, or lose something without a word:

- **Flows that run a playbook** ([what the server holds them to](import-playbooks.md)): the playbook works on
  the controller (`localhost`, `delegate_to: localhost`, `local_action`): turn on **Its playbooks may work on
  the controller**. It delegates to another device, uses `add_host` or `refresh_inventory`, or names an
  include or a role only when it runs: take that out, or draw those tasks as steps of the flow. It asks for a
  value (`vars_prompt`) without a default: add an input of that name. The operation picks its devices by a
  pattern, or by a group of a dynamic inventory: name the devices. A schedule or a signed link picks a device
  that is not in the inventory or outside the limit: take it out of the pick.
- **Limits and host lists**: names with blanks between them, which can be read in two ways: put commas between
  them. A limit that takes its hosts from a file (`@hosts.txt`): name the hosts or groups. A limit with `&`
  (`edge:&core`) on a flow that asks for an approval: name the devices. A host list that is a pattern
  (`edge:!sw-edge-01`) is refused only where the operation takes a set number of hosts.
- **Inventories**: a file in the inventory folder that Ansible cannot read to its end (move it out, or give it
  an ending Ansible skips, such as `.bak`); a host name that YAML reads as a number, a date or yes/no (put it
  in quotes); a host range Ansible cannot read.
- **Repository files**: the commit names files of a submodule or of Git LFS, which the server does not have:
  bring them into the repository, or mark those that no run needs `export-ignore` in `.gitattributes`.
- **Flows**: a step carries a keyword that is not run and whose loss changes the run (`when`, `loop`,
  `delegate_to`, `check_mode`, `no_log`, `until` and the like), or a join that holds back healthy hosts. Open
  the flow: **Problems** names the step and the way out. A recovery wired to a playbook step's failure ports is
  a warning only: no host ever gets there, the run stops and fails.
- **Credentials**: more than one vault credential on an operation, or one that was deleted or cannot be read any
  more: choose one that is there.
- **Directory sign-in**: StartTLS to a directory named by its IP address needs a certificate for that address.

### Jobs that may end or go another way

- **A run fails** when a device it was started for is not in the inventory, or when a device was lost and never
  answered again, also when the playbook ignores it. A role that ends with a reboot needs
  `wait_for_connection` after it.
- **Who decides**: whoever made or changed a schedule, or changed the operation after a schedule or signed link
  was made, does not decide the approvals of its runs. Make sure that somebody else may.
- **Schedules** of one operation wait for their own earlier run and never overlap.
- **Conditions of decisions** are read as a `when:` is, once the flow is generated again: `'\n'`, `'\t'` and
  `'\\d'` in quotes mean what they mean there, where 1.3 kept every backslash. A condition that gives the text
  "no", "false" or "0" stops that host with a message, where it went the way of a yes: write
  `maintenance | bool`. **Problems** names most of them. Look by hand at a pattern where `\\` before `s`, `d` or
  `w` meant a real backslash.
- **Imported playbooks** keep the code they were imported with. Import those again that have plays on hosts of
  their own, multi-line shell commands, `serial`, or handlers that notify other handlers, and compare.
- **Flows that read "out of date"** run as they are until you generate their code again. Then check them in
  check mode once.

## What looks different

- **Launch configurations and actions are both called operations.** An action is a **published operation**, and
  the Actions page is **Work › Operations**. Its settings are in the operation's **Settings**.
- **The menu** has **Work**, **Build** and **Administration**, and shows people only what they may use. Someone
  who only runs published operations starts on **Operations**.
- **A run's page is a report**: each device counts once, by where it ended ("2 upgraded · 1 rolled back").
  People who edit the flow still get the workbench first; **Report** and **Diagram** switch.
- **Careful words**: "change reported" in place of "changed", and "effect verified" only when a step checked the
  device after its last change. "Put back as it was" is gone: a rollback says whether its recovery was
  verified. More devices read "effect unknown" than before.
- **The launch form says What will happen** first, and its button names the number of devices.
- **Approvals** compare the run with the earlier check, line by line.
- **Published operations made from now on stay at their commit** until somebody presses **Update to latest**.
  Those from 1.3 go on following their branch.
- **New**: workspace inventories, dynamic inventories, remote workers, device scopes, scenario tests on the server
  and a **Settings** page. Nothing of it is turned on for you except scenario checks of new commits.
