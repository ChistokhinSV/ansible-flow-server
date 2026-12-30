// A flow file as the server lists it: what it is and whether it can run. The flow is read,
// checked against its schema and validated by the designer's own code, so the server and the
// editor never disagree about a flow.
import { parseFlow } from '@ansible-flow/core/flow/document';
import { CURRENT_FORMAT, formatOf } from '@ansible-flow/core/flow/format';
import { modelOf } from '@ansible-flow/core/flow/model';
import { createSchemaValidator } from '@ansible-flow/core/flow/schema';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { validateFlow } from '@ansible-flow/core/flow/validate';
import type { FlowError } from './flowErrors';
import type { LastRun } from './runs/cursor';

export interface FlowSummary {
  /** The file's path in its repository. */
  file: string;
  /** False when the file is not a flow this server can read; `problem` says why. */
  ok: boolean;
  problem?: string;
  key?: string;
  name?: string;
  version?: number;
  format?: number;
  /** Nodes on every level, without the start and end nodes. */
  steps?: number;
  errors: number;
  warnings: number;
  /**
   * Its newest run in the project, among the runs the person asking may see; only a project's
   * list of flows says it.
   */
  lastRun?: LastRun;
}

// Compiling the schema takes a moment; one validator serves every flow.
export const schemaIssues = createSchemaValidator();

/**
 * Why a text is no flow. What YAML says of git's conflict markers names a scalar, not the merge
 * that left them: they are named with their line, as a newer designer does itself.
 */
export function notReadable(text: string, errors: readonly { message: string }[]): string {
  const said = errors[0]?.message;
  if (said?.startsWith('A git merge')) return said;
  const marks = /^<{7}(?: .*)?\r?\n[\s\S]*?^={7}\r?\n[\s\S]*?^>{7}(?: |\r?$)/m.exec(text);
  return marks
    ? `A git merge left both versions in this file (line ${text.slice(0, marks.index).split('\n').length}, from "<<<<<<<" to ">>>>>>>"). In each such part keep one version and remove the marker lines`
    : (said ?? 'Not a flow file');
}

export function summarizeFlow(file: string, text: string): FlowSummary {
  return checkFlow(file, text).summary;
}

/** At most this many errors are kept with a flow that cannot run (AFS-164). */
const KEPT = 100;

/**
 * A flow file read and validated: its summary, the flow when it is one, and its errors with the
 * step each is on (AFS-164: a flow that cannot run says where).
 */
export function checkFlow(
  file: string,
  text: string,
): { summary: FlowSummary; doc?: FlowDocument; errors: FlowError[] } {
  const parsed = parseFlow(text);
  if (!parsed.doc)
    return {
      summary: {
        file,
        ok: false,
        problem: notReadable(text, parsed.errors),
        errors: 0,
        warnings: 0,
      },
      errors: [],
    };
  const doc = parsed.doc;
  // AFS-354: YAML that parses but holds no `flow` mapping (a file with only its format line) is
  // not a flow; the designer's parse leaves that to its schema, so say the schema's first word.
  if (!isMapping(doc.flow)) return notAFlow(file, doc);
  const format = formatOf(doc);
  // A flow written by a newer designer may mean things this server does not know: it is not run.
  if (format > CURRENT_FORMAT)
    return {
      summary: {
        file,
        ok: false,
        problem: `The flow is in format ${format}; this server reads up to format ${CURRENT_FORMAT}. Upgrade the server.`,
        key: doc.flow?.key,
        name: doc.flow?.name,
        format,
        errors: 0,
        warnings: 0,
      },
      doc,
      errors: [],
    };
  let findings: ReturnType<typeof validateFlow>['findings'];
  let nodes: ReturnType<typeof modelOf>['nodes'];
  try {
    findings = validateFlow(doc, schemaIssues(doc)).findings;
    nodes = modelOf(doc).nodes;
  } catch {
    // A document shaped too far from a flow for the designer's checks: one bad file must not
    // fail the list of all of them.
    return notAFlow(file, doc);
  }
  const steps = [...nodes.values()].filter(
    (entry) => entry.node.type !== 'start' && entry.node.type !== 'end',
  ).length;
  const errors = findings.filter((f) => f.severity === 'error');
  return {
    summary: {
      file,
      ok: true,
      key: doc.flow.key,
      name: doc.flow.name,
      version: doc.flow.version,
      format,
      steps,
      errors: errors.length,
      warnings: findings.filter((f) => f.severity === 'warning').length,
    },
    doc,
    errors: errors.slice(0, KEPT).map((f) => {
      const step = f.node ? nodes.get(f.node)?.node : undefined;
      return {
        message: f.message,
        ...(step ? { node: step.id, step: step.title || step.key || step.id } : {}),
      };
    }),
  };
}

const isMapping = (v: unknown): boolean => !!v && typeof v === 'object' && !Array.isArray(v);

function notAFlow(file: string, doc: FlowDocument): { summary: FlowSummary; errors: FlowError[] } {
  const issue = schemaIssues(doc)[0];
  const problem = issue
    ? `Not a flow: ${issue.pointer ? `${issue.pointer} ` : ''}${issue.message}`
    : 'Not a flow: the file has no flow section';
  return { summary: { file, ok: false, problem, errors: 0, warnings: 0 }, errors: [] };
}
