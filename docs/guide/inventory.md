# The inventory of a project

A project's **Inventory** tab shows the Ansible inventory its runs use, as its files have it: groups
as a tree, each host with its groups, and every variable with the file and line it is written in.
People with `rw` on the workspace change it there: add, move, rename and remove hosts and groups, and
set or remove variables. Each save is one commit on the project's branch, written the way you would
write it by hand: comments, order and layout of the files stay.

The tab is shown once the project has a commit, to whoever may read its files (`ro` on the
workspace). Everyone else changes the inventory in git, as before.

## Which inventory

The **Inventory** list at the top offers what `ansible.cfg` names first ("named by ansible.cfg"),
then the inventories the project's operations run with ("used by Edge lab hosts"), then
the files that look like inventories: `hosts`, `inventory.*` at the top of the repository, the files
and folders under `inventory/` or `inventories/`, and any other INI or YAML file at the top of the
repository that reads as an inventory, such as `lab.ini` (a playbook, a `tox.ini` or a variables
file does not). When `ansible.cfg` names several, the first choice is all of them together, as a run
reads them: of a variable written in two, it shows the value of the last. The tab starts at what
`ansible.cfg` names, else the one an operation uses, else the first.

A folder is read as Ansible reads a directory inventory: every file in it, `.ini` files too, with
`host_vars/` and `group_vars/` beside it. Notes, backups and `.cfg` files are skipped, or what
`inventory_ignore_extensions` in `ansible.cfg` says. A file that is no inventory (a README, a
Makefile, a template) stops no run: Ansible gives up on it and goes on, and so does the check before
a launch.

A project with no inventory offers **New inventory**: an empty YAML inventory at
`inventories/hosts.yml`, or at a path you type. It is a commit of its own.

### The project's inventory

Runs use the inventory `ansible.cfg` names unless their operation names another. You do not have to
write that file yourself:

- **The first inventory you save here is named in `ansible.cfg`**, in the same commit: when
  `ansible.cfg` names none, or there is no such file, the save adds `inventory = <path>` under
  `[defaults]`. **Review** shows it before you save. An inventory that is named already is kept, also
  one outside the repository.
- **Settings › Inventory** of the project shows the one runs use and lets people with `rw` on the
  workspace pick another. **Save** commits the change to `ansible.cfg` on the project's branch; the
  rest of the file stays as it is.

Ansible reads one `ansible.cfg`: with one in the repository, it no longer reads the one an execution
environment image may have in `/etc/ansible`. If your image sets something there, write it in the
repository's file too. The same goes for an inventory the image has in `/etc/ansible/hosts`. An
`ansible.cfg` that is a link or is not UTF-8 text is not changed here, nor one whose settings Ansible
would read otherwise afterwards (such as settings that are indented): **Settings › Inventory** says
so, and you name the inventory on the **Files** tab.

## The tree and the details

- `all` holds every group, and `ungrouped` the hosts written in no group, as Ansible has them. Each
  group shows how many hosts it has, the groups under it counted in.
- **Find a host or group** lists the hosts and groups whose names have what you type.
- Pick a host or a group to see, on the right:
  - where it is written (the file and the line);
  - its groups (for a host), or its children and hosts (for a group);
  - its variables: name, value, and where each is written. A variable can be written in the
    inventory file, in `host_vars/` or in `group_vars/` (a file, or a file in a folder named after
    the host or group). Written in several of them, it has a row for each, and the last row is the
    value a run uses.

A host has the name Ansible gives it: `sw-01:2222` and `"sw-01"` in a file are the device `sw-01`,
and `[2001:db8::2]:22` is `2001:db8::2`. Use that name in a launch, a limit and a published
operation; a rename keeps the port that is written with it. A name YAML reads as a number, a date or
yes and no (`10:`) needs quotes (`"10":`): Ansible refuses a file with one, so a launch and a
workspace inventory refuse it too and name the line.

Problems Ansible would refuse in the files (a host written in two forms, a range it cannot read such
as `sw[01-04]` for `sw[01:04]`, a group name Ansible warns
about) are listed above the tree, with the file and line. So are variables files Ansible does not
read, such as `group_vars/core.yml` beside a folder `group_vars/core/`, and files too large to read
here. What Ansible refuses and what it only reads another way are two lists. A name written twice in one
YAML file is of the second kind: the last one counts, as in a run, and the file is not changed here
until the others are taken out. Where a refused line makes Ansible stop reading (a `; comment` behind a host in an INI file too), the
launch page says that a run will not start, with the file and line.

### What cannot be changed here, and why

The tab says why on the row:

| What                                        | It says                                                                                               |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| A host of a range, `sw-edge-[01:04]`        | From a range in `inventories/lab.ini`: its line is not edited; its variables still go to `host_vars/` |
| A dynamic source (`netbox.yml`, a script)   | Dynamic source `inventories/netbox.yml` (an inventory plugin): its hosts are known when a run starts  |
| A vaulted file, `group_vars/edge/vault.yml` | A vaulted file: its variables are listed by name and never changed here                               |
| A file that could not be read here          | Why: encrypted with Ansible Vault, over 1 MB, or a link that leads out of the repository              |
| A YAML anchor or alias, a TOML inventory    | The reason, in the designer's words                                                                   |

Static YAML and INI inventories are changed here. Dynamic sources are read-only: their hosts are
known only when a run starts, so they are not listed.

### Secrets are never shown

A value that is vaulted reads "(vaulted)". A value whose name looks like a secret (such as
`password`, `ansible_ssh_pass`, `api_token` or `snmp_community`; the whole list is under
[Workspace inventories](#workspace-inventories)) reads "(hidden: the name looks like a secret)". The server masks both before it answers, so the value never reaches the browser. A
value written over several lines (a `|` or `>` block, a mapping, a list, a quoted text) is masked
on every line, in **Review** too. A mapping or list whose own name is not a secret but has one in
it (`creds:` with a `password:` inside) reads "(hidden: a value in it looks like a secret)", with
the secrets in it hidden.

Such a variable can be replaced (**Replace**: the new value typed twice, never shown) or removed,
never read. Until **Save**, a change that holds a secret in plain text is not kept in this browser
(it goes if the page is reloaded or closed), and the change bar warns that **Save** writes it as it
is into the repository and its history, for example:

> api_token looks like a secret: Save writes its value into the inventory as plain text, kept in
> the repository's history. Encrypt it instead if it is a real secret.

### Encrypting a value

With a `vault` [credential](credentials.md) in the workspace, **Add variable** and **Replace** have
**Encrypt with**: pick the credential, type the value twice, and the server encrypts it with that
password as Ansible Vault does. The file gets `api_token: !vault |` and the encrypted text. This
works in a project's inventory and in a [workspace inventory](#workspace-inventories).

- It is chosen for you when the name looks like a secret. Choose **nothing: plain text** to write
  the value as it is.
- To encrypt a variable that is there in plain text, use **Replace**, or **Add variable** with the
  same name. The old value stays in the repository's history: change the secret itself too.
- Nobody can read the value here afterwards, and it cannot be replaced here: remove the lines on
  the **Files** tab (or the **YAML** tab of a workspace inventory) and add the variable again.
- The value is a text, whatever you type: `120` is not a number and `[a, b]` is not a list.
- An INI inventory line cannot hold an encrypted value, so it goes to `host_vars/` or
  `group_vars/`, and the plain one is taken off the line.
- Give the operation the same `vault` credential, so its runs can decrypt the value. A run takes
  one vault password, so encrypt everything an operation reads with the same one.

It needs `rw` on the workspace. The password never leaves the server, and the audit log says who
encrypted a value with which credential, never the value.

To do it on your computer instead, run
`ansible-vault encrypt_string --vault-id network@prompt --name api_token` with the password the
runs use, and put the result in the group's or host's variables file with **Files** (or a commit
of your own).

Masking goes by name, so a secret under another name (`note`) shows. Vault such values.

## Changing it

With `rw` on the workspace:

- **Add host** (into a group) and **Add group** (at the top level, or under a group).
- On a host: **Move to group…**, **Add to group…**, **Rename**, **Remove**. On a group: **Rename**
  and **Remove** (its hosts stay in their other groups; the question names those that are in no
  other group and so leave the inventory). Renaming a host or group that has a `host_vars/` or
  `group_vars/` file renames that file too.
- **What still uses a name**: before you save a change that renames or removes a group or host, and
  after it, the tab lists the operations (limit, start values, allowed devices), forms and schedules
  that still use the old name, each a link to where you change it. A
  published operation that runs an older commit is marked: change its limit, start values and allowed
  devices with its next **Update to latest**, not before. Playbooks and flow steps that
  write the name are not looked through.
- Change a value in place: type in its box and press Enter. Values are typed as in YAML: `120` is a
  number, `true` a yes or no, `[a, b]` a list, `{k: v}` a map, anything else text. A value that is
  text stays text whatever you type over it: `0600` changed to `0644`, or to `120`. To make it a
  number, change it in the file.
- **Add variable**: its name, its value and where it goes. "Next to the others" puts it where the
  host's or group's variables are written, else in `host_vars/` for a host and in the inventory file
  for a group. You can pick `host_vars/` (or `group_vars/`) or the inventory file instead. An INI
  inventory line holds simple values only: in an INI inventory a list or map "next to the others"
  goes to `host_vars/` (or `group_vars/`), and the form says so; with the inventory file picked,
  the form says why and **Add** waits.
- The **×** on a variable's row removes it. A row's value and its **×** change the file the row
  names, and no other.

A name Ansible refuses ("bad name!"), or a host or group the inventory has already, is said under
the form and never joins the change set: **Add** waits until the name is right. The same goes for
**Rename** and for a variable's name.

Changes pile up as a change set, kept in this browser until you save or discard them, as on the
Files tab. A change that holds a secret value (a value replaced with **Replace**, a variable whose
name looks like a secret such as `api_token` or `become_password`, or a map with such a key inside)
is never written to the browser's storage: it stays on the page only, and the bar says so; reloading
or closing the page asks first, and then drops it. Signing out forgets every change set this browser keeps (the Files
tab's too).

The tree and the details show the inventory as it will be, with **new** on the hosts and groups the
change set adds and **changed** on what else it touches. The server checks each change as you make
it: a change it cannot make says why in a line above the tree, with **Take back the last change**,
and Save waits until you take it back.

The bar at the foot of the window says how many changes there are:

- **Review** lists each change in words, with **Take back** on each, also when the server refused
  one, and shows the lines each file gains and loses, as the server would write them. Secrets are
  masked there too.
- **Save…** (or Ctrl+S) asks for a message, prefilled from the changes ("Inventory: added sw-edge-03
  to edge; set ntp_server for edge in inventories/lab.yml"), and makes one commit on the branch, with
  you as its author. Escape closes it, and the focus goes back to **Save…**.
- **Discard** drops the change set, after asking; the focus goes to the tree.

After **Take back the last change**, the focus is on the bar (or on the tree when no change is left).

From the keyboard, the tree moves as a tree view: the Up and Down arrows go from row to row, Home
and End to the first and last, Right unfolds a group and Left folds it (or goes to its group). After
**Add host** or **Add group**, the focus is on what was added, and the groups it is in unfold in
the tree so it shows there too. **Move to group…**, **Add to group…**
and **Rename** put the focus in the form they open; after **Remove**, it stays in the details.

Leaving the page with changes not saved asks first.

If the branch changed the same files since your change set began (a push, another person's save),
Save is refused and lists those files. **Begin from the branch now** keeps your changes and applies
them again to the branch as it is now. A project with a source pushes the commit there first; if the
source refuses it, your changes stay on the page with the source's words. A file that is not UTF-8
text is not changed here (Save says which): save it as UTF-8 first.

Each save is recorded like a push and in the audit log as "changed the inventory", with the
inventory, the commit and each change by its names (host, group, variable name). Values are never
recorded.

## Agents and the API

- `GET /api/v2/projects/<id>/inventory` reads the inventory at a commit (`?inventory=`, `?commit=`),
  masked as on the tab. `POST /api/v2/projects/<id>/inventory/changes` takes the changes as the
  designer's `inventory` tool takes them, with `preview: true` to see the diff without writing. See
  the [API reference](/docs/api).
- Over MCP, the `inventory` tool lists a project's inventory (`project`: `network/edge`, and
  optionally `inventory`, `host` or `group`; it refuses any other argument). It does not change it:
  inventories change in git or on this tab. See [REST API and agents](api-and-mcp.md).

## Workspace inventories

A workspace can keep inventories of its own, for the operations of all its projects: **Build ›
Inventories** in the menu, or the workspace's **Inventories** tab. They are read with `ro` on the
workspace and changed with `rw`. **Add inventory** asks for a name (letters, digits, spaces, `.`,
`_`, `-`) and starts it empty.

An inventory's page has three tabs:

- **Hosts and groups**: the same tree, details and change set as a project's Inventory tab. A
  workspace inventory is one YAML file, so every variable is written in it: there is no
  `host_vars/` or `group_vars/`, and **Add variable** does not ask where.
- **YAML**: the whole inventory as text. **Check** names every host, group and value the
  text changes (a secret by its name only), first what it undoes of a colleague's newer version, or
  says why Ansible refuses it; **Save as a new version** saves it. Secrets show
  as `(hidden: the name looks like a secret)`, `(vaulted)`, `(hidden: a value in it looks like a
  secret)` or, in a comment, `(hidden: comment 1)`. Leave them as they are and the values are kept:
  each goes back to the same host or group and the same name, wherever you move that host. Where
  that is not certain (another host or name, a changed list item, a host with several different
  values) the save is refused and says which value, of which host and on which line: type it again,
  or set it on **Hosts and groups** with **Replace**. When somebody else saves a version while you
  type, your text stays and the page says so: go on from the newest version with it, or take it back.
- **Versions**: every save, newest first, with its note, who and when. **Show** gives a version's
  text (masked), **Restore** saves it again as the newest version.

What counts as a secret: a name with `password`, `passwd`, `pass`, `secret`, `token`, `key`, `psk`,
`pwd`, `passphrase` or `community` (not `bgp_community`), or one that ends with `cred` or
`credentials`, so all of Ansible's own, such as `ansible_ssh_pass` and `ansible_become_pass`;
everything under such a name, and the value of a pair such as `{name: password, value: …}`; vaulted
values; private keys; a password in a URL, in an option such as `sshpass -p` or `curl -u user:…`, or
in an `Authorization: Bearer …` text; a comment such as `# root password is: …`; and a value used
under such a name through an anchor. A text that does not read as YAML shows nothing. An inventory script shows only
to those who may change the inventory, with the lines that look like a secret hidden. The
**Inventory** tab of a project, its previews and the MCP tool hide the same.

If someone saved the inventory since you began, your save is refused: **Begin from the newest
version** keeps your changes and applies them again. Of several people saving at the same moment,
one save is taken and the others are told so; the same goes for the settings of a dynamic
inventory.

To use one, open an operation's **Settings** and pick it under **Hosts from** (shown when the
workspace has inventories); the **Inventory** file field is then not used. A launch takes the
inventory's newest version, and the run keeps that version, shown in its details as "Branch
offices (workspace inventory, version 4)": saves after the launch do not change it. **Run again**
takes the newest version. An inventory that an operation uses cannot be deleted: pick another for
the operation first.

The operation's launch form, published or not, offers the hosts and groups of that inventory, not
those of a file in the repository. A host list narrowed to a group offers that group's hosts in
the inventory. A host outside them is refused before anything runs: by the form, by a link, by
**Check** of the launch and by the launch itself. When the inventory gets a new version or a new
answer between the check and the launch, the launch checks the picked hosts again against the one
it runs with.

### Credentials on groups and hosts

A group or host of a workspace inventory can name the workspace credentials its hosts connect
with: an **SSH key**, a **login** (user and password) and a **become** password. Pick them in its
**Connection** section, **Connect with** and **Become with**, or write them in the YAML:

```yaml
all:
  children:
    branch:
      vars:
        afs_credential: [lab-ssh, lab-become]
      hosts:
        sw-edge-01: {}
        fw-01:
          afs_credential: fw-login
```

Every operation that uses the inventory then connects to those hosts with them; the operation's
own credentials apply where no group or host names one. A host takes what Ansible would give it:
its own, else that of its deepest group. Of groups as deep, the one with the higher
`ansible_group_priority`, else the last by name (capital letters come before small ones). Written
on a range such as `sw-[01:03]`, it is that of every host of the range.

A host that has credentials named for it uses **only those**: no key or password of an outer group
or of the operation is offered to it. So name everything it needs: with only a login or an SSH key
named, it gets no become password, and the run's output says for how many hosts that is so. Things
to know:

- A host or group that names only a become password still connects as it would without it: with the
  key or login of an outer group, else the operation's.
- How to become is one credential, whole: its password, method and user. One without a method or a
  user takes neither from another credential. The step's own `become_method` and `become_user`
  then count, or what the inventory itself says, else Ansible's defaults (`sudo` to `root`).
- An SSH key without a user name signs in as the user the host would have otherwise: the
  inventory's `ansible_user`, or that of an outer credential or of the operation.
- When the operation's SSH key has a passphrase, it is held by an ssh-agent for the whole run, and
  ssh may offer it to these hosts too. The run's output says so.

What you write in the inventory yourself, such as `ansible_user` on the same host or group, wins
over a named credential. An empty list (`afs_credential: []`) means the operation's own
credentials, also for a host in a group that names others.

`afs_credential` works in workspace inventories only. In an inventory file of the repository, or in
its `group_vars/` and `host_vars/`, it does nothing: the project's **Inventory** page and the run's
output say so, with the file and the line.

A save is refused when a name is not a credential of the workspace, is not one of those three
kinds, or names two to connect (or two to become) with. A credential an inventory names cannot be
deleted or renamed while the inventory names it: the refusal says which inventory and group. An
SSH key with a passphrase cannot be named on a group or host yet; give it to the operation.
Vault passwords, environment variables and registry sign-ins stay on the operation.

The launch form says how the hosts connect: "Connects with **fw-login**: 2 hosts (fw-01,
sw-edge-02)" and "Connects with the operation's credentials: 1 host". A run writes the values
into its inventory in its credential folder, never into the run's own folder, and masks them in
everything it says.

### Dynamic inventories

A dynamic inventory takes its hosts from an inventory plugin, such as NetBox's
`netbox.netbox.nb_inventory`, `amazon.aws.aws_ec2` or any other the image has, or from an
inventory script. Choose **From an inventory plugin** when you add the inventory. Its
**Configuration** tab holds the plugin's configuration (or a script starting with `#!`), saved as
versions like any inventory:

```yaml
plugin: netbox.netbox.nb_inventory
validate_certs: true
group_by:
  - device_roles
  - sites
```

The server reads it with `ansible-inventory` in a container on its own engine:

- **Read in**: the environment whose image has the plugin's collection; none, the server's default
  image.
- **Reads with**: env and NetBox credentials of the workspace. An env credential's variables are
  given to the plugin as they are; a NetBox credential gives `NETBOX_API` and `NETBOX_TOKEN`. Keep
  tokens there, not in the configuration. Give the address the source itself answers at: the plugin
  signs in, not the server, and NetBox's follows a redirect with the token.
- **How often**: every hour by default, from every 15 minutes to every day, or only when asked.
  **Read now** reads it at once, and a saved change of its configuration or settings is read soon.
- **How long**: a read that takes longer than 5 minutes is stopped, with its container, and counts as
  failed. Up to four inventories are read at once on their schedule, so a source that does not answer
  does not hold up the others.

The answer is kept: **Hosts and groups** shows it (read-only: change hosts at their source), with
when it was read. Launches and the launch form use the newest good answer, and a run keeps the
answer it started with, shown in its details as "NetBox sites (workspace inventory, version 2,
read 7)". The last 50 different answers are kept, and older ones as long as a run that has not
ended needs them: a run may wait for its approval for days. Until a read goes well, launches with it are refused.

A change of the configuration, the environment or the credentials may give other hosts, so the
answer kept before it is not used any more: launches are refused, and say so, until a read with
the new settings went well. A read that was going on when the change was saved is thrown away and
begun again. How often it is read can change without that.

A run gets the answer as the source gave it: `no`, `0600` or `12:30` stay the texts they are, and
a group `no` or a host `on` keeps its name. Text the plugin marks as unsafe, as NetBox's does with
everything typed into NetBox, stays marked, so a run never evaluates it as a template. A host
whose name Ansible reads as a pattern (`sw-[01:03]`, `sw-01:22`) is refused at the read, because a
run would work on other hosts. Hosts and groups are sorted by name.

After an upgrade that keeps answers in a new way, each inventory is read again when the server
starts. A run still queued, or waiting for an approval, with an answer the older version kept does
not go on: it fails and says so, and is to be launched again. Let such runs finish, or cancel them,
before you upgrade.

A source that answers with no hosts is a good read: the inventory then has none, and a run with it
finds no hosts, so check the filter when **Hosts and groups** is empty. A plugin that stops with an
error, as NetBox's does for a site it does not know, is a failed read.

A read that fails keeps the last good answer. The inventory says when and why, in the words of the
plugin or script: a refused token, a source that does not answer, a script that is not there or
answers something other than JSON. The Home inbox
of whoever may change it shows "The inventory NetBox sites could not be read" until a read goes
well again. Values of the credentials it read with never show in the error.

For a device just added at the source, open **Another branch or commit, a limit, a fresh read of
the inventory** on the launch form and tick **Read the inventory again before the run**: the
launch reads it first and the run uses that answer. A read already going on when you ask is waited
for and another one follows, as it may have begun before the device was added. If that read fails,
the launch is refused; launch without it to run with the last good answer. When there is none a run
may use (the configuration was changed since), the refusal says so: correct it and read it first.

### Hosts not in the inventory, for one check run

To try a check run on a device no inventory has yet, type its name or address into the targets
field as usual, for example `192.0.2.50`. The form says it is not in the inventory; with read and
write access to the workspace and **Check** chosen, tick **Add it to the inventory for this check
run** and pick the group it joins, so it gets that group's variables (such as
`ansible_network_os`). It connects with the operation's credentials.

The typed hosts are added to the operation's inventory for that run only: nothing is saved to the
inventory. The run's details say "and, for this run only, 192.0.2.50 in edge", and the audit log
names them on the launch. **Run again** takes them again, as a check run, for someone with read
and write access. At most 20 hosts; an operation that names no inventory (only what `ansible.cfg`
names) cannot add any.

Creating, changing and deleting an inventory are recorded in the audit log, with the changes by
their names, never their values. The API: `GET` and `POST /api/v2/workspaces/<key>/inventories`,
`GET`, `PATCH` and `DELETE /api/v2/inventories/<id>`, `POST /api/v2/inventories/<id>/changes`
(`base`, the version it was made on, then `ops` or `text`, with `preview: true` to check),
`GET /api/v2/inventories/<id>/versions`, `POST /api/v2/inventories/<id>/restore`, and for a
dynamic one `POST /api/v2/inventories/<id>/read`; a launch takes `readInventory: true`.
