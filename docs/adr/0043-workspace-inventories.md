# ADR-0043: Inventories: what one said is kept; workspace inventories

- Status: stage 1 accepted (2026-12-14, AFS-402); stage 2 decided (2026-12-21), static part, group credentials, dynamic inventories and typed hosts accepted
  (AFS-424), credentials, dynamic sources and stage 3 to follow (AFS-425, AFS-426, AFS-427)
- Builds on: ADR-0014 (launch configurations), ADR-0027 (execution environments), ADR-0041
  (workers read a launch's inventory)

## Context

An inventory is a file path in the project's repository. Three things follow:

- a new host is a git commit;
- two projects cannot share one inventory;
- opening the launch form starts a container in the launch's image to read the groups, and again
  as targets are typed. On a busy server, or with a remote worker, the form waits seconds for
  names it read a minute ago.

## Decision

### Stage 1 (accepted): keep what an inventory said

- The server keeps the answer of an inventory read: its groups by where it is read (launch
  configuration and its worker targets, project, commit, flow, inventory path, image,
  credentials), and the hosts a
  launch would touch by those and what was typed (inputs and limit).
- Kept in memory, for 10 minutes, at most 200 places. A restart reads again. Typed values are
  kept as a hash only.
- A refusal is never kept (no worker online, a credential that did not read, an image that did
  not answer).
- A new commit is a new place, so a changed inventory file is read at once. An inventory that
  finds its hosts when it runs can change without one: the form says when a kept answer was read
  and offers **Read the inventory again**, which forgets everything kept of that place
  (`fresh: true` on the facts route).
- With the groups kept and other targets typed, only the targets are read.

Not a table: the answer is cheap to read again and wrong to trust for long. A shared cache for
several server processes is not needed while one process serves the pages.

### Stage 2 (decided): workspace inventories

An inventory becomes an object of the workspace that a launch configuration picks:

- **Static**: hosts, groups and variables edited on the server, each save a version with who and
  when; exported as an inventory file for the run.
- **Dynamic**: an inventory plugin's configuration or a URL, read in the background on a
  schedule in an environment's image with the credentials it names; the last good answer is what
  the form shows, with its age.
- **Git file**: a path in a project's repository, as today. Existing configurations keep working
  as this kind without a change.

Access: read with `ro` on the workspace, changed with `rw`; a run gets the inventory as a file in
its working folder. Secret-looking variables are masked as run variables are.

#### Static inventories (accepted, AFS-424)

- One YAML document per inventory, kept in the database with a version number. Every save writes a
  new version (who, when, a note); the newest 200 are kept. A save names the version it was made
  on, and one made on an older version is refused, so two editors never overwrite each other.
- It is edited both ways: the project Inventory page's tree and forms (the same editor, its change
  set of the designer's inventory ops, every variable written in the one file), and as text with a
  check. The text is shown masked; a masked line sent back unchanged keeps its old value, and a
  mask left on a changed line is refused rather than saved as the mask.
- An operation names a workspace inventory or a file of its repository, never both. A launch takes
  the newest version and the run keeps it (id, name, version); the run's job carries that
  version's text, so a remote worker needs no database, and a save after the launch does not
  change the run. The executor writes it as `inventory.yml` in the run's folder (mode 0600) and
  removes it when Ansible ends. A probe that reads the inventory writes it into its own checkout.
- An inventory used by an operation cannot be deleted. Run again keeps the old run's inventory and
  takes its newest version.

#### Credentials on groups and hosts (accepted, AFS-425)

- A group or host names credentials with the variable `afs_credential`: a name, or a list of two
  (one to connect with, one to become with). Being a variable, it is versioned with the inventory
  and edited in the tree or the text. Kinds: SSH key (without a passphrase for now), login and
  become; vault, env and registry stay run-wide on the operation. A save checks each name against
  the workspace, and a named credential cannot be deleted or renamed.
- A host's credentials are Ansible's precedence: its own, else the deepest group's, the last by
  name among groups as deep.
- An operation's connection credentials reach Ansible as extra vars, which beat every inventory
  variable. When the inventory names credentials, the run moves those to `all` in a run copy of
  the inventory, writes each named credential's variables onto its group or host (an SSH key as a
  key file beside it), and drops `afs_credential`. That copy is written in the run's credential
  folder (mode 0600, mounted read-only, removed after) rather than the run folder, since it holds
  secrets. The named credentials are revealed with the run's own, locally and for a remote worker,
  and masked the same way.

#### Dynamic inventories (accepted, AFS-426)

- The text of a dynamic inventory is an inventory plugin's configuration, or a script; it is
  versioned like a static one. It is written as the file name the plugin expects (its short name,
  `nb_inventory.yml`) and read with `ansible-inventory --list --export` in a one-shot container on
  this server's engine, in the picked environment's image (else the server's default), with
  `ANSIBLE_INVENTORY_UNPARSED_FAILED`: an unparsed source otherwise answers an empty inventory with
  exit 0. Env credentials give their variables, a NetBox one `NETBOX_API` and `NETBOX_TOKEN`. Not
  read on remote workers: a server without an engine says so as a failed read.
- The answer is turned into an inventory file (hosts with their variables under `all`, groups with
  their hosts, variables and children), sorted, so the same answer is the same text. A different
  answer is a new numbered read (the newest 50 kept); the same one moves its time. Runs and the
  launch form read that text as they read a static inventory: no container at launch. A run keeps
  its read's number with the version.
  The file is JSON (AFS-489): Ansible's `yaml` plugin tries JSON before YAML, and only there are
  the values exact, with Ansible's marks `__ansible_unsafe` and `__ansible_vault`. In YAML, Ansible
  2.19 to 2.21 resolves an `!unsafe` text again, so an unsafe `no` was false and an unsafe `=` made
  the file unreadable. The server's own pages read it with the marks left out, never a run. An
  answer kept in an older form is not run with, and not converted, as what it lost is not known: it
  is read again when the server starts, and a run queued with it fails, saying so.
- A schedule looks every minute for inventories due (hourly by default, 0: only when asked). A
  failed read keeps the last good answer, records when and why (secret values hidden), and is an
  inbox item for who has rw on the workspace until a read goes well.
- An answer belongs to the configuration (text, image, credentials) it was read with (AFS-490): a
  change of it leaves the inventory without an answer until the next good read, and an answer that
  comes for an older configuration is not kept.
- A launch may ask to read again first (`readInventory`); a failed read then refuses that launch.

#### Hosts typed at launch (accepted, AFS-427)

- Typed in the targets field: a target the inventory lacks can be added for one check run by
  someone with rw on the workspace, in a group of the operation's inventory (its variables apply)
  or under `all`. Names and IPv4 addresses, at most 20; an address is the host's name.
- They are a second inventory source (a small YAML file in the run's folder), not merged into the
  inventory's text: a repository file keeps its `group_vars` beside it. The designer gives Ansible
  one `-i`, so the run names none and puts both sources in `ANSIBLE_INVENTORY`.
- The run keeps them (`typedHosts`), its details and the launch's audit entry name them, and Run
  again takes them again under the same rules. An operation with no named inventory cannot add
  them.

#### Decisions on the open questions

1. Static: both the table with forms and the YAML text, each save a version.
2. Dynamic: any inventory plugin the environment has, read on a schedule (hourly by default); a
   failed read is shown and the last good answer stays (AFS-426).
3. An inventory is its workspace's alone.
4. Credentials: a group or host may name a workspace credential, in the inventory; the
   operation's credentials apply to the rest (AFS-425).
5. Hosts typed inline: `rw` only, and only for check runs (AFS-427).

### Stage 3 (proposed): hosts typed inline

A launch may give hosts that no inventory has (a name or an address, with a connection
credential of the configuration), for a quick run. They are a one-run inventory, shown in the
run's details and the audit log.

## Alternatives considered

- **Keep the answers in the database.** Survives a restart, but needs invalidation that the
  short time already gives, and stores host names of dynamic sources a second time.
- **Resolve typed targets on the server from the kept groups.** Ansible's patterns and limits
  (`edge:!sw-edge-01`, `&`, regular expressions) would be written a second time, and differ.
- **Only ever a git file, with a page that commits to it.** The inventory page already edits the
  file; it does not help two projects share one, or a dynamic source.

## Consequences

- Stage 1: the launch form opened again within 10 minutes starts no container. A host added to a
  dynamic source shows after 10 minutes, or at once with Read again.
- Stages 2 and 3 add tables (inventory, its versions, its last read) and a page, and change what
  a launch configuration's Inventory field is.

## Open questions (stages 2 and 3, answered above)

1. Static inventories: one YAML document edited as text with a check, or a table of hosts and
   groups with forms (as the project's Inventory page), or both?
2. Dynamic inventories: which sources first (NetBox, a URL that answers inventory JSON, any
   inventory plugin the environment has)? How often, and who is told when a read fails?
3. May a project in another workspace use a workspace's inventory (as library projects are
   shared), or is an inventory its workspace's alone?
4. Credentials on groups and hosts (AFS-382): part of the inventory object, or kept with the
   launch configuration?
5. Hosts typed inline: for operators too, or `rw` only? Are they allowed for real runs?
