// AFS-463: the devices steps reach on their own, as a plan says them, and their words (the pages
// use them too: nothing of the server is imported here).

/** Devices some steps reach besides the run's own. */
export interface StepDevices {
  /** The steps, by title. */
  steps: string[];
  /** `target`: the steps run there; `delegate`: tasks of theirs are delegated there. */
  by: 'target' | 'delegate';
  /** As the flow writes it. */
  to: string;
  /** The devices by the inventory, in order (the controller is not one). */
  hosts: string[];
  /** Why they cannot be known before the run; then `hosts` is empty. */
  unknown?: string;
}

const short = (v: string) => (v.length > 60 ? `${v.slice(0, 57)}...` : v);

/** The devices of some steps in words: "db (h07, h08)"; or why they are not known. */
export function stepDevicesWords(use: StepDevices): string {
  const steps = `${use.steps.slice(0, 3).join(', ')}${use.steps.length > 3 ? ` and ${use.steps.length - 3} more` : ''}`;
  const verb = use.by === 'target' ? 'runs on' : 'delegates to';
  if (use.unknown) return `${steps}: ${verb} ${short(use.to)}: ${use.unknown}`;
  const hosts = `${use.hosts.slice(0, 10).join(', ')}${use.hosts.length > 10 ? ` and ${use.hosts.length - 10} more` : ''}`;
  return `${steps}: ${verb} ${hosts}`;
}
