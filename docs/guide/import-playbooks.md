# Import playbooks

[The guide](README.md)

You do not need to redraw existing automation from scratch. Bring your Ansible repository into a
project, then turn existing playbooks or AWX templates into flows in one step — either in the web
editor or in VS Code with
[Ansible Flow Designer](https://github.com/ChistokhinSV/ansible-flow-designer).

![Starting an empty flow from existing playbooks, AWX templates or samples](images/import-flow.png)

## 1. Put your playbooks and roles in a project

Choose the setup that matches where your files live today (see
[Workspaces, projects and Git](workspaces-and-projects.md)):

- **Connect an existing Git repository**: in a workspace, click **Add project** and enter its
  `https://` or `ssh://` URL (plus a Git token or SSH key credential if private). The server mirrors
  the repository and stays in sync by webhook or polling.
- **Upload to a server-hosted project**: click **Add project** with no external URL. You can unpack
  a `.zip` or `.tar.gz` archive right at creation (**Start with › An archive of files**), upload
  files and folders on the project's **Files** tab (**Upload files**, **Upload a folder (zip)**) and
  press **Save**, or `git push` to the project's `/git/<workspace>/<project>.git` address.

Your existing repository layout works as-is: runs automatically load the project's `ansible.cfg`,
`roles/`, `templates/`, root `group_vars/` and `host_vars/`, `library/`, `module_utils/` and custom
filter/lookup/action plugins.

## From a playbook to its first check run

The shortest way from a playbook to a run: on the project's **Files** tab, open the playbook and
press **Make a flow and check it** (an empty project's **Overview** offers it for each of its
playbooks too, and a playbook just saved on the Files tab has it at once). It needs rw on the
workspace.

A sheet asks only what it cannot guess:

- **Flow name**: from the playbook (`site.yml` is _Site_). The file is
  `flows/<key>/<key>.flow.yaml`; a key that is taken gets `-2`.
- **Inventory**: the one `ansible.cfg` names, else the repository's only inventory, preselected;
  with several, you pick one. The inventories the project's operations use and INI or
  YAML inventories at the top of the repository (such as `lab.ini`) are offered too. With none, the sheet links to **Inventory › New inventory** and stops
  there.
- **Credentials**: the workspace's SSH key and login credentials, or **None**. None is allowed:
  hosts that need a password or key will be unreachable.
- **Image**: the workspace's environment when it has exactly one, else the server's default, named.

**Make it and check** then does it all in one press: it imports the playbook as the importer below
does, commits the flow (one commit, you its author), makes the operation
_Site (check)_ in Check mode (_Site (check 2)_ when that name is taken; the sheet says which), starts a check run, and opens the run. If something after the commit
cannot be done (an input the flow needs a value for, say), the sheet says what was made and what is
left, with a link to finish it. Check mode reports what would change on the hosts, where a
step supports it; tasks marked `check_mode: false` still run.

A playbook or role file that is not UTF-8 text is refused by name when the flow made of it would
lose characters, here and everywhere a flow is made of it (an empty flow's start, **Expand into
Subflow**, the AWX import): save the file as UTF-8 first.

A playbook with a `vars_prompt` that has no default needs a flow input of that name: nobody can
answer a prompt in a run, so a launch without a value for it is refused and names the prompt.

Runs search the repository's top-level `roles/` and `collections/` folders, so a standard layout
needs no `ansible.cfg` for them; an `ansible.cfg` that names its own paths still wins.

## An operation of a playbook or a script, without the canvas

To run a playbook or a script as it is, as an operation people launch and publish, open it on the
**Files** tab and press **Create operation from playbook** (beside **Make a flow and check it**) or,
for a `.py` or `.sh` script, **Make an operation**. It needs rw on the workspace. You are not taken to
the canvas.

The sheet asks the **Operation name** (from the file: `site.yml` is _Site_, `check_bgp.py` is
_Check bgp_; _Site 2_ when the name is taken), the **Inventory**, **Credentials** and **Image** as above,
and for a script two more things:

- **Fields found in the script**: what the script takes, read from its text without running it:
  its `argparse` arguments (flag, type, default, help, whether it is required) and the keys it reads
  from its JSON input. Untick the ones the operation should not ask. Each one ticked becomes an input
  of the operation's form and is handed to the script on its command line. A script whose text shows
  none says so; add its inputs on the flow's canvas then.
- **Where and how often it runs**: on each device (the script is copied there); on the controller,
  once for each device; or on the controller once for all the devices together, handed the list of
  devices.

**Make the operation** commits a flow of one step that runs the file
(`flows/<key>/<key>.flow.yaml`, one commit, you its author), makes the operation and opens it. No
run starts: a check run is one press on the operation's page.

### A wrapped playbook runs on the devices you pick, and on no other

A playbook names its own hosts (`hosts: firewalls`), so a flow that runs one is held to the
devices picked at launch. Every launch, including one through the API, a schedule or a published
operation, and after the branch moved, works this out again:

- **The devices** are the pick within the operation's limit, read from the launch's inventory.
  The run's limit is exactly those devices: the playbook's own group never widens it, and a play
  of the playbook on other hosts skips them. None left: the launch is refused.
- **A pick that only partly survives** (a name the inventory does not have, a device outside the
  limit) is named, and you confirm: "Run on 1 device: fw-01? Not on fw-07 (not in hosts.yml)."
  Through the API, send `devices` with the devices that remain (or fewer of them). A schedule or a
  signed link has nobody to confirm, so it is refused.
- **The controller is a separate permission.** A play on `localhost`, a task delegated to it or a
  `local_action` runs only when the operation's **Its playbooks may work on the controller** is on;
  otherwise the launch is refused and names the file and line. Work on the controller is never
  counted as a device. With it on and `localhost` in the inventory, a play on `all` (or any pattern
  that could match `localhost`) is refused: name the devices in that play.
- **Refused before it runs:** a task delegated to another host, `add_host`, `refresh_inventory`, and
  anything the server cannot read now: an include or role named only when it runs, or a role the
  repository does not have (a collection's role).
- **A device counts as done only when a task of the playbook's own plays ran for it.** A picked
  device that received none reads **Nothing ran for this device**, is shown failed at the playbook
  step, and the run does not end well.
- **A check run skips commands, shells and scripts**: that is how Ansible checks. When a playbook has
  nothing else for a device, the check does not fail, and it says nothing about the device either: it
  reads **not checked**, and is counted so, not at the flow's good end. The real run is the first
  time those tasks run there. A device with no task at all still reads **Nothing ran for this device**.
- With a dynamic inventory (its hosts known only when it runs), pick the devices by name, not by
  group or pattern.

**The first operation of a flow** (its **Add an operation**) starts as the
project's newest one, and says so: "Same as Site (check): inventory, credentials, image". **Start
empty** clears those fields.

## Import an Ansible playbook

Once your playbooks are committed to the project:

1. On the project's **Overview**, click **New flow**, name it, and click **Make the flow**.
2. On the empty canvas's start card, choose **Import Ansible Playbooks…**.
3. Pick a playbook from the repository list.

The importer turns the playbook's tasks, roles and task includes into wired steps on the canvas
(and notes anything that did not map one-to-one). Review the steps, wire any open `failed_hosts`
ports, and press **Save** (`Ctrl+S`). `Ctrl+Z` undoes the import cleanly if you picked the wrong
file.

> Starting from an import or sample is available only on an empty flow so it never overwrites
> existing steps.

## Import from AWX or Automation Controller

### Import many templates at once

On a project's **Overview**, **Import from AWX…** (rw on the workspace) turns AWX or Ansible
Automation Platform job and workflow templates into flows, operations and schedules, in
four steps:

1. **Connect**: an AWX credential of the workspace (kind **AWX token**: the address and a token; a
   read-only token is enough), with **Test** ("AWX 24.6.1 at awx.example.com"), or an export file
   from `awx export --job_templates --workflow_job_templates --schedules` (at most 10 MB). AAP 2.5
   and later answer under `/api/controller/v2/`: the server finds it.
2. **Templates**: the job and workflow templates the token reaches, a page at a time, with their
   playbook or AWX's nodes (a workflow's flow can have more steps: a playbook the repository has
   becomes a subflow of its tasks), survey and schedules. On a phone each template is a block, and **Select all shown** beside the count picks the page's templates. **Search** asks AWX. A template an earlier import made a
   flow of says "imported before as edge-baseline". At most 50 per import.
3. **Preview**, one card per template:
   - **Flow**: the file `flows/<key>/<key>.flow.yaml` (a key that is taken gets `-2`), its steps,
     drafts, and the playbooks the repository does not have. A step whose playbook (or a role its
     playbook names) is not in the repository is a draft in the flow file and counted as one: it is
     written without its binding, and its description names what AWX ran. A role of a collection
     is not looked for. A parallel or a join counts as implemented, as in the file. An AWX project
     sync, inventory sync or system job is a draft too, said apart: it misses no playbook, a flow
     just does not run it.
   - **Operation**: the template's name, in Check mode, as it will be made: a name an
     operation of the project has already gets `2`, `3` and on ("Demo Job Template 3").
   - **Inventory**: AWX's inventory mapped to a file of the repository: matched by name when one
     fits, else the one `ansible.cfg` names (listed once, marked "ansible.cfg's"), else the only
     one, else the one the project's operations use, else you pick. A template with no
     inventory in AWX gets the same choice, shown as "none in AWX". Every inventory of
     the repository counts, also an INI or YAML one at its top such as `lab.ini`. The launch
     operation names the inventory picked. With no `ansible.cfg` that names an inventory, an
     operation without one would run with none: the card says **Pick one** in red and
     **Import** waits until each is picked (the server refuses it too). A repository with no
     inventory at all is imported, and the card and **Left to do** say its operations have none.
     When the page cannot read the repository's inventories, it says so with **Try again**, and
     **Import** waits until they are read.
   - **Credentials**: each AWX credential mapped to a workspace credential of its kind, or **Add
     later**. AWX never gives secret values, so none are copied.
   - **Start values** from the extra variables; secret-looking names are left out and listed.
   - **Image**: the workspace's environment with AWX's execution environment image, else that image
     by name.
   - **Schedules**: "every Saturday at 02:00, Europe/Berlin", made **turned off**, with the
     variables AWX gives them that are inputs of the flow. A schedule with a limit of its own gets
     an operation of its own with that limit, and one AWX runs as a check gets one that stays in
     Check. One that runs only some tags, or on another inventory or branch than its template, is
     not made but listed: a schedule here would run the whole flow. Secret-looking variables, those the flow has no input
     for, and a rule the server's schedules cannot say ("every second Tuesday") are left out and
     listed.
   - **Into a new branch**: `awx-import-<date>` (`awx-import-<date>-2` and on when that branch
     exists), made from the project's branch. You can change its name; it is never the project's
     branch, and a name that is a branch already, one git does not allow (`bad name..`), or none,
     is said under the field before **Import**.
   - **Not one to one**: what the import cannot copy as it is. A sentence shared by several steps
     (one playbook missing from the repository) is said once, naming the steps; notes about the
     template itself (a secret imported by name) come first.
4. **Result**: the branch and its one commit (you are its author; the message lists each template
   with its AWX id and flow file), the flows, the operations (pointing at the branch) and
   the schedules, what is left to do (credentials to add, steps that are drafts, schedules turned
   off), and **Check run** on each operation.

AWX is read once, for the preview, which is kept for a day: **Import** makes exactly what the
preview showed, with your mapping. Merge the branch where your team merges; then point the
operations at the project's branch and turn the schedules on. The audit log records each read
of AWX (`project.awx-read`, with AWX's host) and the import (`project.awx-import`, with the branch,
the commit and the counts); each operation and schedule made also has its own entry. The token
is used only to read AWX and never leaves the server.

### Start one flow from a template

You can also start one empty flow from one AWX or Ansible Automation Platform job or workflow
template:

1. **Add an AWX credential**: an administrator opens **Administration › Credentials › Add credential**, picks
   kind **AWX token**, enters the controller URL (`https://awx.example.com`) and a read-scope user
   token (**Users › Tokens** in AWX). This token is used only for importing and is never passed to
   runs.
2. **Import into a new flow**: create a **New flow**, click **Import AWX Workflow or Job Template…**
   on the empty canvas, choose the AWX credential, and select a workflow or job template.
3. Workflow nodes become flow steps and branches; when a job template's playbook exists in this
   project's repository, its tasks expand into steps automatically. Press **Save** (`Ctrl+S`) to
   commit.

## Start from a built-in sample

To explore how flows, roles, inventories and approvals fit together before importing your own files:

- **Whole sample project**: when creating a hosted project (or on an empty hosted project's
  **Overview**), choose **Start with › A sample project** (_Hello, Ansible_, _Edge baseline_, or
  _Firewall firmware upgrade_). Each creates an `inventory.ini`, roles and a ready-to-run launch
  operation.
- **Sample inside a project**: on an empty flow's start card, click **Open Sample Flow…**. Saving
  the draft commits both the flow and any sample `roles/<name>` the project does not already have.

Next: configure inputs, inventory and credentials to run your imported flow in
[Run playbooks](runs.md). The [API reference](/docs/api) lists every draft import (`/start-from`)
and project start call and who may make it.
