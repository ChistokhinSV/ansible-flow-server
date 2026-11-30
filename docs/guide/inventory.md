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
then the files that look like inventories: `hosts`, `inventory.*` at the top of the repository, and
the files and folders under `inventory/` or `inventories/`. The tab starts at the one `ansible.cfg`
names, else the only one, else the first.

A folder is read as Ansible reads a directory inventory: every file in it, with `host_vars/` and
`group_vars/` beside it.

A project with no inventory offers **New inventory**: an empty YAML inventory at
`inventories/hosts.yml`, or at a path you type. It is a commit of its own.

## The tree and the details

- `all` holds every group, and `ungrouped` the hosts written in no group, as Ansible has them. Each
  group shows how many hosts it has, the groups under it counted in.
- **Find a host or group** lists the hosts and groups whose names have what you type.
- Pick a host or a group to see, on the right:
  - where it is written (the file and the line);
  - its groups (for a host), or its children and hosts (for a group);
  - its variables: name, value, and where each is written. A variable can be written in the
    inventory file, in `host_vars/` or in `group_vars/` (a file, or a file in a folder named after
    the host or group).

Problems Ansible would refuse in the files (a host written in two forms, a group name Ansible warns
about) are listed above the tree, with the file and line.

### What cannot be changed here, and why

The tab says why on the row:

| What                                        | It says                                                                                               |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| A host of a range, `sw-edge-[01:04]`        | From a range in `inventories/lab.ini`: its line is not edited; its variables still go to `host_vars/` |
| A dynamic source (`netbox.yml`, a script)   | Dynamic source `inventories/netbox.yml` (an inventory plugin): its hosts are known when a run starts  |
| A vaulted file, `group_vars/edge/vault.yml` | A vaulted file: its variables are listed by name and never changed here                               |
| A YAML anchor or alias, a TOML inventory    | The reason, in the designer's words                                                                   |

Static YAML and INI inventories are changed here. Dynamic sources are read-only: their hosts are
known only when a run starts, so they are not listed.

### Secrets are never shown

A value that is vaulted reads "(vaulted)". A value whose name looks like a secret (it has
`password`, `passwd`, `secret`, `token` or `key` in it) reads "(hidden: the name looks like a
secret)". The server masks both before it answers, so the value never reaches the browser. A
value written over several lines (a `|` or `>` block, a mapping, a list, a quoted text) is masked
on every line, in **Review** too. A mapping or list whose own name is not a secret but has one in
it (`creds:` with a `password:` inside) reads "(hidden: a value in it looks like a secret)", with
the secrets in it hidden.

Such a variable can be replaced (**Replace**: the new value typed twice, never shown) or removed,
never read. The new value is written into the file as it is: vault it if it is a real secret.

Masking goes by name, so a secret under another name (`snmp_community`) shows. Vault such values.

## Changing it

With `rw` on the workspace:

- **Add host** (into a group) and **Add group** (at the top level, or under a group).
- On a host: **Move to group…**, **Add to group…**, **Rename**, **Remove**. On a group: **Rename**
  and **Remove** (its hosts stay in their other groups). Renaming a host or group that has a
  `host_vars/` or `group_vars/` file renames that file too.
- Change a value in place: type in its box and press Enter. Values are typed as in YAML: `120` is a
  number, `true` a yes or no, `[a, b]` a list, `{k: v}` a map, anything else text.
- **Add variable**: its name, its value and where it goes. "Next to the others" puts it where the
  host's or group's variables are written, else in `host_vars/` for a host and in the inventory file
  for a group. You can pick `host_vars/` (or `group_vars/`) or the inventory file instead.
- The **×** on a variable's row removes it.

Changes pile up as a change set, kept in this browser until you save or discard them, as on the
Files tab. The tree and the details show the inventory as it will be, with **changed** and **new**
on what the change set touches. The server checks each change as you make it: a change it cannot
make says why in a line above the tree ("op 2 (add_host): A host name has letters, digits, dots,
dashes and underscores …"), and Save waits until you take it back.

The bar at the foot of the window says how many changes there are:

- **Review** lists each change in words, with **Take back**, and shows the lines each file gains
  and loses, as the server would write them. Secrets are masked there too.
- **Save…** asks for a message, prefilled from the changes ("Inventory: added sw-edge-03 to edge;
  set ntp_server for edge in inventories/lab.yml"), and makes one commit on the branch, with you as
  its author.
- **Discard** drops the change set, after asking.

Leaving the page with changes not saved asks first.

If the branch changed the same files since your change set began (a push, another person's save),
Save is refused and lists those files. **Begin from the branch now** keeps your changes and applies
them again to the branch as it is now. A project with a source pushes the commit there first; if the
source refuses it, your changes stay on the page with the source's words.

Each save is recorded like a push and in the audit log as "changed the inventory", with the
inventory, the commit and each change by its names (host, group, variable name). Values are never
recorded.

## Agents and the API

- `GET /api/v1/projects/<id>/inventory` reads the inventory at a commit (`?inventory=`, `?commit=`),
  masked as on the tab. `POST /api/v1/projects/<id>/inventory/changes` takes the changes as the
  designer's `inventory` tool takes them, with `preview: true` to see the diff without writing. See
  the [API reference](/docs/api).
- Over MCP, the `inventory` tool lists a project's inventory (`project`: `network/edge`, and
  optionally `inventory`, `host` or `group`). It does not change it: inventories change in git or on
  this tab. See [REST API and agents](api-and-mcp.md).
