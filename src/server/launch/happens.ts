// AFS-410, AFS-439: what a launch will do to the devices, read from the flow alone. The designer
// works it out (@ansible-flow/core run/impact) and words it, so the launch form, the action
// pages, the API and MCP say the same as the editor: whether it reaches the devices, which steps
// change them even in a check, which steps the flow cannot vouch for, and never that a check
// changes nothing. The inventory says which devices.
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { type ImpactCode, impactCodes, impactLines, impactOf } from '@ansible-flow/core/run/impact';

export interface Happens {
  /**
   * `yes`: some step runs on the devices. `no`: every step runs on the server (or none is
   * bound). `unknown`: no step plainly reaches them, but a playbook step may.
   */
  contact: 'yes' | 'no' | 'unknown';
  /** Steps set to run for real in a check run (`check_mode` not true), by title. */
  realInCheck: string[];
  /** Steps whose effect the flow cannot show (playbooks, scripts, shell, command, raw), by title. */
  unknowable: string[];
  /** The impact's codes in a check run and a real one, in the order the lines say them. */
  codes: { check: ImpactCode[]; real: ImpactCode[] };
  /** What a check run and a real one may change, a sentence a line, in the designer's words. */
  lines: { check: string[]; real: string[] };
}

export function happensOf(doc: FlowDocument): Happens {
  const impact = impactOf(doc);
  return {
    contact: impact.contact,
    realInCheck: impact.runsInCheck.map((s) => s.title),
    unknowable: impact.unknown.map((s) => s.title),
    codes: { check: impactCodes(impact, 'check'), real: impactCodes(impact, 'real') },
    lines: { check: impactLines(impact, 'check'), real: impactLines(impact, 'real') },
  };
}
