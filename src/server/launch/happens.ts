// AFS-410: what a launch will do to the devices, read from the flow alone: whether it reaches
// them, which steps change them even in a check run, and which steps the flow cannot vouch for (a
// wrapped playbook or a script does what its own file says). The launch page turns these into
// its "What will happen" lines; the inventory says which devices.
import { modelOf } from '@ansible-flow/core/flow/model';
import type { FlowDocument, FlowNode } from '@ansible-flow/core/flow/types';

export interface Happens {
  /**
   * `yes`: some step runs on the devices. `no`: every step runs on the server (or none is
   * bound). `unknown`: no step plainly reaches them, but a playbook step may.
   */
  contact: 'yes' | 'no' | 'unknown';
  /** Steps set to run for real in a check run (`check_mode` not true), by title. */
  realInCheck: string[];
  /** Playbook and script steps, by title: what they change is in their own files. */
  unknowable: string[];
}

const LOCAL = /^\s*(localhost|127\.0\.0\.1|::1)\s*$/;

/** The designer's reading of `check_mode`: anything but true runs for real in a check. */
function runsForReal(value: unknown): boolean {
  if (value === true) return false;
  if (typeof value === 'string' && /^\s*(true|yes|on)\s*$/i.test(value)) return false;
  return true;
}

/** Where one bound step runs: on the devices, on the server, or not known from the flow. */
function reach(node: FlowNode): 'yes' | 'no' | 'unknown' {
  const impl = node.impl;
  if (!impl) return 'no';
  const keywords = impl.keywords ?? {};
  if (keywords.connection === 'local') return 'no';
  if (typeof keywords.delegate_to === 'string' && LOCAL.test(keywords.delegate_to)) return 'no';
  if (impl.kind === 'script') return impl.params?.run_on === 'controller' ? 'no' : 'yes';
  // A playbook names its own hosts; it may never reach the devices picked here.
  if (impl.kind === 'playbook') return 'unknown';
  return 'yes';
}

export function happensOf(doc: FlowDocument): Happens {
  const reached = new Set<'yes' | 'no' | 'unknown'>();
  const realInCheck: string[] = [];
  const unknowable: string[] = [];
  for (const { node } of modelOf(doc).nodes.values()) {
    if (node.disabled || !node.impl) continue;
    reached.add(reach(node));
    const keywords = node.impl.keywords;
    if (keywords && 'check_mode' in keywords && runsForReal(keywords.check_mode))
      realInCheck.push(node.title);
    if (node.impl.kind === 'playbook' || node.impl.kind === 'script') unknowable.push(node.title);
  }
  const contact = reached.has('yes') ? 'yes' : reached.has('unknown') ? 'unknown' : 'no';
  return { contact, realInCheck, unknowable };
}
