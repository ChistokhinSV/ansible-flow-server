#!/usr/bin/python
# -*- coding: utf-8 -*-
# Copyright (c) 2026 Sergei Chistokhin
# MIT License (see https://opensource.org/license/mit)

from __future__ import annotations

DOCUMENTATION = r"""
module: run_relaunch
short_description: Run a run of Ansible Flow Server again
description:
  - Runs a run of Ansible Flow Server again, as its Run again button does - the same commit, flow, mode,
    inputs and credentials - as a new run with its own number.
  - With O(hosts), only some of the run's hosts, such as the ones that did not go well; with O(mode), O(commit)
    and O(step), in another mode, at the newest commit, or step by step. The server checks the run again as a
    launch (the credentials its operation gives now) and asks its approvals again.
  - Asks the server what would run right before starting, and starts only that. When it changes in between,
    the module fails and nothing runs.
  - Always makes a new run (C(changed=true)); in check mode it only reads the run.
  - Needs C(operator) or more on the run's flow.
author:
  - Sergei Chistokhin (@ChistokhinSV)
extends_documentation_fragment:
  - chistokhinsv.ansible_flow.connection
  - ansible.builtin.action_common_attributes
attributes:
  check_mode:
    support: full
  diff_mode:
    support: N/A
  platform:
    platforms: all
options:
  run_id:
    description:
      - The run's id, as RV(chistokhinsv.ansible_flow.run#module:id) returns it.
    type: str
    required: true
    aliases: [id, run]
  wait:
    description:
      - Wait for the run to end.
    type: bool
    default: false
  wait_timeout:
    description:
      - Seconds to wait at most; the task fails when the time is up (the run goes on).
      - A server that is away meanwhile (it restarts, say) is asked again until then. When it still gives no
        answer, the task fails and says that the result of the run is not known, with RV(state=unknown).
    type: int
    default: 3600
  poll_interval:
    description:
      - Seconds between looks at the run while waiting.
    type: int
    default: 5
  wait_for_approvals:
    description:
      - While waiting, wait on through approvals the new run reaches, until people decide them. Without it,
        the wait ends when the run waits for an approval (RV(state=waiting)).
    type: bool
    default: false
  fail_on_failure:
    description:
      - With O(wait=true), fail the task when the new run ends V(failed), V(cancelled) or V(lost).
    type: bool
    default: true
  hosts:
    description:
      - Which of the run's hosts run again - V(all), V(not-ok) (the hosts that did not go well - failed,
        unreachable or stopped before the end), V(failed), V(unreachable), V(stopped) - or a list of host names
        of the run.
      - Absent, every host the run had.
    type: raw
  include_handled:
    description:
      - With O(hosts), add the hosts whose failure the flow handled through a wired fail port.
    type: bool
    default: false
  mode:
    description:
      - V(check) or V(real); absent, the run's mode.
    type: str
    choices: [check, real]
  commit:
    description:
      - V(same), the run's commit, or V(newest), the newest commit of its branch.
    type: str
    choices: [same, newest]
    default: same
  step:
    description:
      - V(true) runs step by step, pausing before each step until someone says Step, Continue or Stop;
        V(false) runs without pausing; absent, as the run was asked.
    type: bool
  pause_points:
    description:
      - Run step by step, pausing only before these steps (node ids).
    type: list
    elements: str
seealso:
  - module: chistokhinsv.ansible_flow.run
  - module: chistokhinsv.ansible_flow.run_cancel
"""

EXAMPLES = r"""
- name: Run a failed run again and wait for it
  chistokhinsv.ansible_flow.run_relaunch:
    url: https://afs.example.net
    token: "{{ afs_token }}"
    run_id: "{{ patch.id }}"
    wait: true
  register: again

- name: Run only the hosts that did not go well, as a check run
  chistokhinsv.ansible_flow.run_relaunch:
    run_id: "{{ patch.id }}"
    hosts: not-ok
    mode: check
"""

RETURN = r"""
id:
  description: The run's id.
  returned: success
  type: str
  sample: 9b2e4f60-1c3d-4a5b-8e7f-0a1b2c3d4e5f
number:
  description: The run's number in its project.
  returned: success
  type: int
  sample: 42
state:
  description: The run's state.
  returned: success
  type: str
  sample: succeeded
url:
  description: The run's page on the server.
  returned: success
  type: str
  sample: https://afs.example.net/runs/9b2e4f60-1c3d-4a5b-8e7f-0a1b2c3d4e5f
hosts:
  description: How each host ended (C(status) V(ok), V(failed) or V(unreachable); C(reason) for a failed one).
  returned: success
  type: dict
  sample: {edge-r1: {status: ok}}
outputs:
  description:
    - What the run gave back, per host - the flow's outputs (the designer's Run outputs) - once it ended. A host
      without a value is left out; empty while the run goes on, and for a flow that gives nothing back.
  returned: success
  type: dict
  sample: {edge-r1: {backup_file: /backups/edge-r1-2026-11-16.cfg}}
summary:
  description: The run's summary from its view; null before the run started.
  returned: success
  type: dict
approvals:
  description: The approvals the run waits at, when it waits.
  returned: success
  type: list
  elements: dict
error:
  description: Why the run failed, was stopped or was lost.
  returned: when the run has an error
  type: str
run:
  description: The run's record as the server answers it.
  returned: success
  type: dict
timed_out:
  description: The wait ended before the run did.
  returned: when O(wait=true)
  type: bool
relaunched_from:
  description: The id of the run that was run again.
  returned: success
  type: str
  sample: 1f0e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b
"""

from ansible.module_utils.basic import AnsibleModule
from ansible.module_utils.common.text.converters import to_native

from ansible_collections.chistokhinsv.ansible_flow.plugins.module_utils.afs import (
    FAILED_STATES,
    AFSClient,
    AFSError,
    connection_argument_spec,
    run_result,
    seg,
    wait_result,
)


HOST_SETS = ("all", "not-ok", "failed", "unreachable", "stopped")


def relaunch_body(p):
    """The relaunch body from the module's options, or why the options do not make one."""
    body = {}
    hosts = p.get("hosts")
    if hosts is not None:
        if isinstance(hosts, str) and hosts in HOST_SETS:
            body["hosts"] = hosts
        elif isinstance(hosts, list) and hosts and all(isinstance(h, str) and h for h in hosts):
            body["hosts"] = hosts
        else:
            return "hosts is one of %s, or a list of host names" % ", ".join(HOST_SETS)
    if p.get("include_handled"):
        body["includeHandled"] = True
    if p.get("mode"):
        body["mode"] = p["mode"]
    if p.get("commit") and p["commit"] != "same":
        body["commit"] = p["commit"]
    points = p.get("pause_points") or []
    if points:
        body["step"] = {"every": p.get("step") is True, "points": points}
    elif p.get("step") is True:
        body["step"] = {"every": True}
    elif p.get("step") is False:
        body["step"] = None
    return body


def main():
    spec = connection_argument_spec()
    spec.update(
        run_id=dict(type="str", required=True, aliases=["id", "run"]),
        wait=dict(type="bool", default=False),
        wait_timeout=dict(type="int", default=3600),
        poll_interval=dict(type="int", default=5),
        wait_for_approvals=dict(type="bool", default=False),
        fail_on_failure=dict(type="bool", default=True),
        hosts=dict(type="raw"),
        include_handled=dict(type="bool", default=False),
        mode=dict(type="str", choices=["check", "real"]),
        commit=dict(type="str", choices=["same", "newest"], default="same"),
        step=dict(type="bool"),
        pause_points=dict(type="list", elements="str"),
    )
    module = AnsibleModule(argument_spec=spec, supports_check_mode=True)
    p = module.params
    body = relaunch_body(p)
    if isinstance(body, str):
        module.fail_json(msg=body)
    client = AFSClient.from_module(module)
    try:
        before = client.run(p["run_id"])
        if module.check_mode:
            module.exit_json(changed=True, relaunched_from=before["id"])
        base = "/runs/%s/relaunch" % seg(before["id"])
        run = client.start_run(base, base + "/check", body, wait=p["wait_timeout"] if p["wait"] else 0)
        if p["wait"]:
            result = wait_result(client, run, p["wait_timeout"], p["poll_interval"],
                                 through_approvals=p["wait_for_approvals"])
        else:
            result = run_result(client, run, with_view=False)
        result.update(changed=True, relaunched_from=before["id"])
    except AFSError as e:
        # A run that was started is a change, whatever became of it.
        module.fail_json(msg=to_native(e), status=e.status, error=e.error, changed=bool(e.run), **e.run)
    if result.get("timed_out"):
        module.fail_json(msg="Run %s is still %s after %s seconds: it goes on, see %s" % (
            result["number"], result["state"], p["wait_timeout"], result["url"]), **result)
    if p["wait"] and p["fail_on_failure"] and result["state"] in FAILED_STATES:
        module.fail_json(msg="Run %s ended %s%s: %s" % (
            result["number"], result["state"], " (%s)" % result["error"] if result.get("error") else "",
            result["url"]), **result)
    module.exit_json(**result)


if __name__ == "__main__":
    main()
