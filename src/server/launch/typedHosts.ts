// AFS-427: hosts typed at launch that no inventory has: checked, and written as an inventory
// source of their own that Ansible reads beside the run's inventory.
import type { RunMode } from './configs';

/** AFS-427: hosts typed at launch, and the group of the inventory they join (none: all). */
export interface TypedHosts {
  hosts: string[];
  group?: string;
}

export const TYPED_HOSTS_MAX = 20;
/** A host name or an IPv4 address: what Ansible takes as a host without quoting. */
const HOST_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?$/;
const GROUP_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;

/** AFS-427: the typed hosts as the run takes them: trimmed, once each; or why they cannot be. */
export function typedHostsOf(
  typed: TypedHosts,
  mode: RunMode,
  groups?: readonly string[],
): TypedHosts | { error: string } {
  const hosts = [...new Set(typed.hosts.map((h) => h.trim()).filter(Boolean))];
  if (!hosts.length) return { error: 'Name at least one host to add for this run' };
  if (mode !== 'check')
    return { error: 'Hosts not in the inventory run in check mode only: launch a check run' };
  if (hosts.length > TYPED_HOSTS_MAX)
    return { error: `At most ${TYPED_HOSTS_MAX} hosts not in the inventory, for one run` };
  const bad = hosts.find((h) => !HOST_NAME.test(h));
  if (bad) return { error: `${bad.slice(0, 60)} is not a host name or an address` };
  const group = typed.group?.trim();
  if (group && group !== 'all') {
    if (!GROUP_NAME.test(group)) return { error: `${group.slice(0, 60)} is not a group name` };
    if (groups && !groups.includes(group)) return { error: `The inventory has no group ${group}` };
  }
  return { hosts, ...(group && group !== 'all' ? { group } : {}) };
}

/** AFS-427: the typed hosts as an inventory source of their own, added to the run's inventory. */
export function typedHostsText(typed: TypedHosts): string {
  const hosts = typed.hosts.map((h) => `${typed.group ? '        ' : '    '}${h}:`).join('\n');
  return typed.group
    ? `all:\n  children:\n    ${typed.group}:\n      hosts:\n${hosts}\n`
    : `all:\n  hosts:\n${hosts}\n`;
}
