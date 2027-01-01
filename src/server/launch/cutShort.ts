// AFS-611: what Ansible can leave undone in a real run: it ends the whole run when a playbook step or
// a batch loses all its hosts, and a host that fails inside a playbook never gets to the recovery
// wired behind it. The editor warns of it; who launches may never open the editor, so the launch says
// it too. It is said, never a refusal: a schedule or an API call goes on running (AFS-572). A step
// whose problem was accepted with a reason is left out. The designer's run/cutShort says the same in
// VS Code; take it from there once the pinned designer has it.
import { disabledBy } from '@ansible-flow/core/flow/disabled';
import { deadPlaybookPorts } from '@ansible-flow/core/flow/joins';
import { endsTheRun, othersWait, runsHiddenTasks } from '@ansible-flow/core/flow/lastHosts';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { validateFlow } from '@ansible-flow/core/flow/validate';
import { playbookSteps } from './wrapped';

/** A sentence per step that can cut a real run short, without its full stop. */
export function cutShortLines(doc: FlowDocument): string[] {
  const { model, findings } = validateFlow(doc);
  const dead = deadPlaybookPorts(model);
  // AFS-612: a run with a playbook step is held to a list of devices, and localhost, which keeps the
  // run going when a role step loses its hosts, cannot join it: the playbook's own plays may name it.
  const lost = playbookSteps(doc).length
    ? [...model.nodes.values()]
        .map((e) => e.node)
        .filter(
          (n) =>
            !disabledBy(model, n.id) &&
            runsHiddenTasks(n.impl) &&
            !endsTheRun(model, n) &&
            othersWait(model, n.id) &&
            !n.subflow?.nodes?.length,
        )
    : [];
  const said = findings.flatMap((f) => {
    const node = f.node ? model.nodes.get(f.node)?.node : undefined;
    if (!node) return [];
    if (f.code === 'step-can-end-run')
      return [
        `It can be cut short at ${node.title}: if ${
          endsTheRun(model, node) === 'batches'
            ? 'a whole batch becomes unreachable there'
            : 'all its hosts fail in this playbook'
        }, Ansible ends the run, and other hosts get no further step, not even a rollback`,
      ];
    if (f.code !== 'playbook-port-unroutable' || !/^(failed_hosts|unreachable)$/.test(f.port ?? ''))
      return [];
    const behind = dead.find((d) => d.node.id === node.id && d.port === f.port)?.behind;
    return behind
      ? [
          `A host that fails in the playbook of ${node.title} stops there: ${behind.title} never runs for it`,
        ]
      : [];
  });
  return [
    ...said,
    ...lost.map(
      (n) =>
        `It can be cut short at ${n.title}: if all its hosts become unreachable there, Ansible can end the run, and other hosts get no further step, not even a rollback`,
    ),
  ];
}
