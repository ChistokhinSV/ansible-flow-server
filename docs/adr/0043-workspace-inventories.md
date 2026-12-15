# ADR-0043: Inventories: what one said is kept; workspace inventories

- Status: stage 1 accepted (2026-12-14, AFS-402); stages 2 and 3 proposed, open questions below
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

### Stage 2 (proposed): workspace inventories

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

## Open questions (stages 2 and 3)

1. Static inventories: one YAML document edited as text with a check, or a table of hosts and
   groups with forms (as the project's Inventory page), or both?
2. Dynamic inventories: which sources first (NetBox, a URL that answers inventory JSON, any
   inventory plugin the environment has)? How often, and who is told when a read fails?
3. May a project in another workspace use a workspace's inventory (as library projects are
   shared), or is an inventory its workspace's alone?
4. Credentials on groups and hosts (AFS-382): part of the inventory object, or kept with the
   launch configuration?
5. Hosts typed inline: for operators too, or `rw` only? Are they allowed for real runs?
