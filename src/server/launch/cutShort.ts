// AFS-611: what Ansible can leave undone in a real run: it ends the whole run when a playbook step or
// a batch loses all its hosts, and a host that fails inside a playbook never gets to the recovery
// wired behind it. The editor warns of it; who launches may never open the editor, so the launch says
// it too. It is said, never a refusal: a schedule or an API call goes on running (AFS-572). A step
// whose problem was accepted with a reason is left out. The designer's run/cutShort says the same in
// VS Code; take it from there once the pinned designer has it.
import { deadPlaybookPorts } from '@ansible-flow/core/flow/joins';
import { endsTheRun } from '@ansible-flow/core/flow/lastHosts';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { validateFlow } from '@ansible-flow/core/flow/validate';

/** A sentence per step that can cut a real run short, without its full stop. */
export function cutShortLines(doc: FlowDocument): string[] {
  const { model, findings } = validateFlow(doc);
  const dead = deadPlaybookPorts(model);
  return findings.flatMap((f) => {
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
}
