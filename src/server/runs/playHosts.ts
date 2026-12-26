// AFS-516: the devices a run was for and never came to. Ansible's events name a device once
// something runs for it, so a rolling subflow stopped in its first batch said nothing of the later
// ones. Only Ansible knows whom a play is for (patterns, groups, the limit), so a small callback of
// the server's own, beside the designer's, writes it as each play starts: before its first batch.
// The designer's readers pass over an event they do not know.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CONTROLLERS } from './queue';

const EVENT = 'play_hosts';

/**
 * It needs no enabling, so it works beside whatever callbacks the project enables. Whatever goes
 * wrong in it, the run goes on: the devices are then not named, as before it.
 */
const PLUGIN = `# Ansible Flow Server: the hosts each play of a flow's step is for, every batch of it.
from __future__ import annotations

import json
import os

from ansible.plugins.callback import CallbackBase

DOCUMENTATION = """
    name: afs_play_hosts
    type: notification
    short_description: The hosts of each play, before its first batch
    description: Appends one event to the file named by AFD_EVENTS as a play of a step starts.
    requirements: []
"""


class CallbackModule(CallbackBase):
    CALLBACK_VERSION = 2.0
    CALLBACK_TYPE = "notification"
    CALLBACK_NAME = "afs_play_hosts"
    CALLBACK_NEEDS_ENABLED = False

    def __init__(self) -> None:
        super().__init__()
        self._said: set[str] = set()

    def v2_playbook_on_play_start(self, play) -> None:
        try:
            path = os.environ.get("AFD_EVENTS")
            tags = [str(t) for t in getattr(play, "tags", None) or []]
            step = (play.vars or {}).get("flow_node_id")
            if not path or not (step or any(t.startswith("node_") for t in tags)):
                return
            if not (play.tasks or play.roles or play.pre_tasks or play.post_tasks):
                return
            inventory = play.get_variable_manager()._inventory
            # The limit holds; the batch, which narrows the inventory too, does not.
            hosts = inventory.get_hosts(play.hosts, ignore_restrictions=True)
            new = [n for n in (h.get_name() for h in hosts) if n not in self._said]
            if not new:
                return
            self._said.update(new)
            with open(path, "a", encoding="utf-8") as f:
                f.write(json.dumps({"event": "${EVENT}", "hosts": new}) + "\\n")
        except Exception:  # noqa: BLE001 - never the run's trouble
            pass
`;

/** Puts the callback into the server's copy of the designer's probe. */
export async function addPlayHosts(probeDir: string): Promise<void> {
  const dir = join(probeDir, 'callback_plugins');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'afs_play_hosts.py'), PLUGIN);
}

/** The devices the plays that started were for and that none of `reached` is, in their order. */
export function neverReached(events: readonly string[], reached: readonly string[]): string[] {
  const known = new Set(reached);
  const out = new Set<string>();
  for (const text of events)
    for (const line of text.split('\n')) {
      if (!line.includes(EVENT)) continue;
      try {
        const e = JSON.parse(line) as { event?: string; hosts?: unknown };
        if (e.event !== EVENT || !Array.isArray(e.hosts)) continue;
        for (const h of e.hosts)
          if (typeof h === 'string' && h && !known.has(h) && !CONTROLLERS.has(h)) out.add(h);
      } catch {}
    }
  return [...out];
}
