// AFS-410, AFS-439: what a launch will do to the devices, read from the flow alone. The designer
// works it out (@ansible-flow/core run/impact) and words it, so the launch form, the action
// pages, the API and MCP say the same as the editor: whether it reaches the devices, which steps
// change them even in a check, which steps the flow cannot vouch for, and never that a check
// changes nothing. The inventory says which devices.
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { type ImpactCode, impactCodes, impactLines, impactOf } from '@ansible-flow/core/run/impact';
import { cutShortLines } from './cutShort';
import type { InsideSteps } from './insideSteps';

export interface Happens {
  /**
   * `yes`: some step runs on the devices. `no`: every step runs on the server (or none is
   * bound). `unknown`: no step plainly reaches them, but a playbook step may.
   */
  contact: 'yes' | 'no' | 'unknown';
  /** Steps set to run for real in a check run (`check_mode` not true), by title. */
  realInCheck: string[];
  /**
   * AFS-505: steps whose role, playbook or included file changes devices in a check too, and those
   * it is not known of, with where or why. Absent: none.
   */
  inside?: InsideSteps;
  /** Steps whose effect the flow cannot show (playbooks, scripts, shell, command, raw), by title. */
  unknowable: string[];
  /** AFS-611: where Ansible can end a real run with work left undone, a sentence a line. Absent: nowhere. */
  cutShort?: string[];
  /** The impact's codes in a check run and a real one, in the order the lines say them. */
  codes: { check: ImpactCode[]; real: ImpactCode[] };
  /** What a check run and a real one may change, a sentence a line, in the designer's words. */
  lines: { check: string[]; real: string[] };
}

export function happensOf(doc: FlowDocument, inside?: InsideSteps): Happens {
  const impact = impactOf(doc);
  const cutShort = cutShortLines(doc);
  // AFS-575: a step that is known to change devices in a check is not also one it cannot be known of.
  const inCheck = {
    ...impact,
    unknown: impact.unknown.filter((s) => !impact.runsInCheck.includes(s)),
  };
  return {
    contact: impact.contact,
    realInCheck: impact.runsInCheck.map((s) => s.title),
    ...(inside ? { inside } : {}),
    unknowable: impact.unknown.map((s) => s.title),
    ...(cutShort.length ? { cutShort } : {}),
    codes: { check: impactCodes(impact, 'check'), real: impactCodes(impact, 'real') },
    lines: {
      check: [...impactLines(inCheck, 'check'), ...insideLines(inside)],
      real: [...impactLines(impact, 'real'), ...cutShort],
    },
  };
}

/** AFS-505: what a check run does that the flow itself does not show, a sentence a line. */
function insideLines(inside: InsideSteps | undefined): string[] {
  if (!inside) return [];
  const lines: string[] = [];
  if (inside.steps.length)
    lines.push(
      `Tasks inside these steps change devices even in a check: ${inside.steps.join(', ')}`,
    );
  if (inside.unknown.length)
    lines.push(
      `Not known whether these change something in a check (one with no reason beside it is not in the repository): ${inside.unknown.join(', ')}`,
    );
  return lines;
}
