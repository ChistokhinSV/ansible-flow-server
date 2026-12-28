// The devices a launch asks for (`devices`): the run is held to them, whatever kind of flow it is.
// They only ever take away: each must be a device the launch would reach without them, and what
// cannot be worked out before the run (a pattern, a group whose hosts only the run finds) is
// refused in words, so nobody believes a run narrower than it is.
import { hostsOf, type InventoryNames } from '../actions/store';
import type { StepDevices } from './stepDevices';
import type { TypedHosts } from './typedHosts';
import { CONTROLLER } from './wrapped';

const short = (v: string) => (v.length > 60 ? `${v.slice(0, 57)}...` : v);
const listed = (names: readonly string[]) =>
  names.slice(0, 4).map(short).join(', ') +
  (names.length > 4 ? ` and ${names.length - 4} more` : '');

/** The names asked for, once each; or what is wrong with the list itself. */
export function askedDevices(asked: readonly string[]): { names: string[] } | { problem: string } {
  const names = [...new Set(asked.map((n) => n.trim()))];
  if (!names.length || names.some((n) => !n))
    return { problem: 'devices names no device: name at least one, or leave it out' };
  return { names };
}

/** Why these names cannot run: they are not among the devices the launch runs on. */
export const notAmong = (names: readonly string[], devices: readonly string[]) =>
  `${listed(names)} ${names.length === 1 ? 'is' : 'are'} not among the devices this launch runs on (${listed(devices)})`;

export interface NarrowInput {
  /** As `askedDevices` gave them. */
  names: readonly string[];
  /** The hosts and groups the flow starts on. */
  targets: readonly string[];
  limit?: string;
  inventory?: InventoryNames;
  typedHosts?: TypedHosts;
  /** The devices steps reach on their own. */
  stepDevices: readonly StepDevices[];
  /** Whether a step's own target is the controller. */
  onController: boolean;
}

/** The names a text (names, groups) comes to: whether each is one of them, or why nobody knows. */
function within(
  text: string,
  names: readonly string[],
  input: NarrowInput,
  what: string,
): { missing: string[] } | { problem: string } {
  const inv = input.inventory;
  const written = text
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean);
  const got = inv ? hostsOf(text, inv) : { hosts: [], unknown: written, patterns: [] };
  const typed = input.typedHosts;
  const joined =
    typed && written.some((n) => n === 'all' || n === typed.group) ? [...typed.hosts] : [];
  const have = new Set([...got.hosts, ...got.unknown, ...joined]);
  const missing = names.filter((n) => !have.has(n));
  if (!missing.length) return { missing };
  if (got.patterns[0] !== undefined)
    return { problem: `${what} ${short(got.patterns[0])}, a pattern only the run can read` };
  const open =
    !inv || inv.dynamic || inv.cut
      ? written.find((n) => n === 'all' || !inv?.hosts.includes(n))
      : undefined;
  if (open !== undefined && !names.includes(open))
    return { problem: `${what} ${short(open)}, whose hosts are known only when it runs` };
  return { missing };
}

/**
 * An ordinary flow (it wraps no playbook) held to the devices asked for: what its limit file
 * holds. A step with a target of its own runs on those of the devices that are its; when none
 * is, it would fail every host that comes to it, so that is refused before anything runs.
 */
export function narrowed(
  input: NarrowInput,
): { devices: string[]; limitHosts: string[] } | { problem: string } {
  const cannot = (why: string) => ({
    problem: `The run cannot be held to ${listed(input.names)}: ${why}. Name the devices in the launch's inputs instead`,
  });
  const inv = input.inventory;
  const group = input.names.find(
    (n) =>
      n === 'all' ||
      // A device the inventory has may be named "core 01" or "sw:abc": the limit file takes it whole.
      (inv?.hosts.includes(n)
        ? /^[!&~@]|[*?[\],]/.test(n)
        : /[*?:!&~[\],\s]/.test(n) || !!inv?.groups[n]),
  );
  if (group !== undefined)
    return { problem: `devices takes names of devices, one each, not ${short(group)}` };
  const controller = input.names.find((n) => CONTROLLER.has(n) && !input.targets.includes(n));
  if (controller !== undefined)
    return { problem: `${controller} is the controller, not a device of this launch` };

  const own = input.stepDevices.filter((u) => u.by === 'target');
  const steps = new Set(own.flatMap((u) => u.hosts));
  const started = input.names.filter((n) => !steps.has(n));
  const text = input.targets.join(',');
  const at = within(text, started, input, 'it starts on');
  if ('problem' in at) return cannot(at.problem);
  const all = [...new Set([...(inv ? hostsOf(text, inv).hosts : input.targets), ...steps])];
  if (at.missing.length) return { problem: notAmong(at.missing, all) };
  if (input.limit) {
    const lim = within(input.limit, input.names, input, 'its limit is');
    if ('problem' in lim) return cannot(lim.problem);
    if (lim.missing.length)
      return {
        problem: `${listed(lim.missing)} ${lim.missing.length === 1 ? 'is' : 'are'} outside the launch's limit (${short(input.limit)})`,
      };
  }
  for (const u of own) {
    const step = listed(u.steps);
    if (u.unknown) return cannot(`${step} runs on ${short(u.to)}: ${u.unknown}`);
    if (u.hosts.length && !u.hosts.some((h) => input.names.includes(h)))
      return {
        problem: `${step} runs on ${listed(u.hosts)}: name one of those in devices too, or leave devices out`,
      };
  }
  // A step on the controller needs localhost in the limit, unless the flow itself would then
  // start there as well.
  const starts = inv ? hostsOf(text, inv).hosts.some((h) => CONTROLLER.has(h)) : false;
  const add = input.onController && !starts && !input.names.some((n) => CONTROLLER.has(n));
  return {
    devices: [...input.names],
    limitHosts: [...input.names, ...(add ? ['localhost'] : [])],
  };
}
