// What Ansible's own events of a run say of its devices, where the run's summary leaves it open:
// which ones a check learned nothing about, which ones answered again after they were lost, and
// whether Ansible got to the end of the flow at all.
import { isFrame, isGenerated, isHarmless, isOnDevice } from '@ansible-flow/core/run/work';

interface Result {
  event?: string;
  name?: string;
  status?: string;
  host?: string;
  task?: string;
  action?: string;
  rc?: unknown;
  on?: string;
  group?: string;
  unchecked?: boolean;
  out?: { msg?: unknown };
}

function* eventsIn(events: readonly string[]): Generator<Result> {
  for (const text of events)
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        yield JSON.parse(line) as Result;
      } catch {}
    }
}

/**
 * A check skipped the task by itself: a command, a shell or a script, or a module that cannot
 * check. Ansible gives a word with it; for a task its `when` or an empty loop left out it does not,
 * and a loop's "All items skipped" may be either.
 */
const skippedByCheck = (e: Result) =>
  e.status === 'skipped' &&
  (e.unchecked === true || (!!e.out?.msg && e.out.msg !== 'All items skipped'));

/**
 * The devices a check run skipped a task for: `nothing`, those no other task looked at (a ping or
 * the facts are no look), and `part`, those another task did look at.
 */
export function uncheckedDevices(events: readonly string[]): { nothing: string[]; part: string[] } {
  const skipped = new Set<string>();
  const looked = new Set<string>();
  for (const e of eventsIn(events)) {
    if (e.event !== 'result' || !e.host || isGenerated(e.task ?? '')) continue;
    const action = e.action ?? '';
    if (isFrame(action) || isHarmless(action)) continue;
    if (skippedByCheck(e)) skipped.add(e.host);
    else if (e.status === 'ok' && action && !e.on && isOnDevice(action)) looked.add(e.host);
  }
  const all = [...skipped].sort();
  return { nothing: all.filter((h) => !looked.has(h)), part: all.filter((h) => looked.has(h)) };
}

/** Of `lost`, the devices that answered no task after the last one that could not reach them. */
export function neverAnswered(events: readonly string[], lost: readonly string[]): string[] {
  const gone = new Set<string>();
  for (const e of eventsIn(events)) {
    if (e.event !== 'result' || !e.host) continue;
    const action = e.action ?? '';
    if (e.status === 'unreachable') gone.add(e.host);
    else if (
      (e.status === 'ok' || (e.status === 'failed' && typeof e.rc === 'number')) &&
      action &&
      !e.on &&
      !e.group &&
      !isFrame(action) &&
      !/(^|\.)(assert|debug|fail|pause|set_fact)$/.test(action)
    )
      gone.delete(e.host);
  }
  return lost.filter((h) => gone.has(h));
}

/** Ansible came to the generated play that says how each device ended: it did not give up. */
export function cameToTheEnd(events: readonly string[]): boolean {
  for (const e of eventsIn(events))
    if (e.event === 'play' && /^\[[^\]]*\] Outcome$/.test(e.name ?? '')) return true;
  return false;
}
