// AFS-571: the devices of a waiting run that did not get to its approval, for whoever decides: "yes"
// to one switch of a pair is another decision when the other one could not be reached.
import type { Git } from '../projects/git';
import { outcomePhrase, runResults } from '../runs/outcomes';
import type { RunQueue } from '../runs/queue';
import type { AbsentHost, Gate } from './types';

const UNKNOWN = 'did not get here, and the run does not say why';

/** Undefined: this cannot be told (a gate that names no waiting hosts, a run without a view). */
export async function notHere(
  deps: { git?: Git | undefined; queue: RunQueue },
  gate: Pick<Gate, 'run' | 'status' | 'hosts' | 'node'>,
): Promise<AbsentHost[] | undefined> {
  // A decided run went on: its results say how each device ended.
  if (gate.status !== 'waiting' || !gate.hosts) return undefined;
  const run = await deps.queue.get(gate.run);
  if (!run || run.state !== 'waiting') return undefined;
  const here = new Set(gate.hosts);
  const lines = deps.git
    ? (await runResults({ git: deps.git, queue: deps.queue }, run, undefined, gate.node.id))?.lines
    : undefined;
  if (!lines) {
    const asked = [
      ...(((await deps.queue.view(run.id)) as { summary?: { hosts?: string[] } } | undefined)
        ?.summary?.hosts ?? []),
      ...(await deps.queue.limitDevicesOf(run.id)),
    ];
    if (!asked.length) return undefined;
    return [...new Set(asked)]
      .filter((name) => !here.has(name))
      .map((name) => ({ name, words: UNKNOWN }));
  }
  return lines
    .filter((l) => !here.has(l.name))
    .map((l) => {
      if (l.outcome === 'stopped') return { name: l.name, words: UNKNOWN };
      const at = l.outcome === 'unreachable' && l.step ? ` at ${l.step.title}` : '';
      const phrase = outcomePhrase(l);
      return {
        name: l.name,
        words: l.end
          ? `${phrase}, ended at ${l.end.title}`
          : l.ok
            ? UNKNOWN
            : at && !phrase.includes(at)
              ? `${phrase}${at}`
              : phrase,
        ...(l.reason ? { reason: l.reason.text } : {}),
      };
    });
}
