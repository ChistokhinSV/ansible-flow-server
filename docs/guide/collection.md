# Ansible collection

[The guide](README.md)

The [`chistokhinsv.ansible_flow`](https://galaxy.ansible.com/ui/repo/published/chistokhinsv/ansible_flow/)
collection lets Ansible playbooks launch and wait on flows, decide approvals, and manage server
workspaces, projects, credentials, operations, schedules and grants as code.

```sh
ansible-galaxy collection install chistokhinsv.ansible_flow
```

The collection's version goes with the server's, so **upgrade both together**: 2.0 needs a server of 2.0
or newer, and stops before it changes anything on an older one. With a 1.3 server, install 1.3.1. Against a
2.0 server, 1.3.1 can only start and read runs (`run`, `run_info`); its other modules and its lookup end
with `410 gone` ([Upgrading from 1.3](upgrading.md#the-ansible-collection)).

```yaml
- hosts: localhost
  module_defaults:
    group/chistokhinsv.ansible_flow.afs:
      url: https://flows.example.com:8443
      token: "{{ afs_token }}"
  tasks:
    - name: Run edge baseline and wait for completion
      chistokhinsv.ansible_flow.run:
        workspace: network
        project: edge
        operation: Baseline edge switches
        mode: real
        wait: true
      register: edge_run
```

`run` and `run_relaunch` ask the server what would run right before they start it, and start only that:
when the commit, the inventory or the devices change in between, the task fails and nothing runs.

While they wait (`wait: true`), a server that is away for a moment is asked again until `wait_timeout`.
Without an answer by then the task fails with `state: unknown` and names the run: it may have gone
well, so look at it before you roll anything back.

`url` is the server's own address. The token is not sent to another host or port the address redirects
to: the task fails and names it. From `http` to `https` on the same host, only reads go on.

## Built into every run

Every container run automatically mounts the server's bundled `chistokhinsv.ansible_flow` collection
and sets `AFS_URL`, `AFS_TOKEN` and `AFS_VALIDATE_CERTS` (when `AFS_RUN_URL` or `AFS_PUBLIC_URL` is
configured). A flow step can therefore orchestrate child flows with zero connection boilerplate:

- The short-lived run token acts as the launcher within the run's workspace only, cannot decide
  approvals, and expires as soon as the run ends.
- In a **Check** run, child-launching modules honour check mode without starting child runs.
- If a flow calls `run` with `wait: true` on another flow in the _same_ project while
  `AFS_MAX_RUNS_PER_PROJECT` is `1`, it fails immediately with a clear explanation instead of
  deadlocking — place child flows in a separate project or raise the per-project limit.
- A run that waits for a child (`wait: true`) keeps its worker's slot. When such runs hold **every**
  slot their children could use, the children cannot start and all of them stand still until
  `wait_timeout`. The server does not see this coming: keep more slots than runs that wait for a
  child at once (`AFS_MAX_RUNS` or the worker's slots), or give the child flow's operation another
  worker as its target.

## Returning flow outputs

Flows that define **Run outputs** in
[Ansible Flow Designer](https://github.com/ChistokhinSV/ansible-flow-designer) record up to 256 KB
of structured per-host output on the run: visible under **Details › Outputs** on the run page, and
returned in `outputs` by `run` (`wait: true`), `run_relaunch`, `run_info`, `GET /api/v2/runs/<id>/view`
and MCP `run_status`.

Full module reference:
[collection/ansible_collections/chistokhinsv/ansible_flow](../../collection/ansible_collections/chistokhinsv/ansible_flow/README.md).
The [API reference](/docs/api) lists every server endpoint the collection calls and who may make it.
