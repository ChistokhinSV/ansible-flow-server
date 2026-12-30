// The MCP endpoint (AFS-24): Streamable HTTP at /mcp for agents (Claude Code, Codex, Cursor),
// signed in with an access token. Stateless: each request gets its own MCP server, answered with
// JSON, so any server of a group can answer any request.
//
// Tools:
//   - the designer's flow tools that read (flow_list, flow_describe, flow_validate,
//     flow_reference) on the server's projects (flowIO.ts);
//   - the server's: projects, operations, check and launch, runs (status, output, stop,
//     list, run again: all hosts or the ones that did not go well, AFS-240), approvals (list; decide only with a token that allows it), step-by-step runs
//     (run_launch's step; run_step only with a token that allows run control, AFS-177), and the
//     inbox: what needs the token's owner now (AFS-276), and a flow's scenario checks (AFS-45:
//     read; a check asked only with a token that allows run control).
// The server's tools call the server's own API in-process with the caller's token: the same access
// checks, the same limits of a token made for one workspace, the same audit entries (source mcp).

import { runTool } from '@ansible-flow/core/ai/handlers';
import { TOOL_SPECS } from '@ansible-flow/core/ai/specs';
import type { StepPause } from '@ansible-flow/core/run/step';
import { Server, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { Access } from '../access/grants';
import {
  absentWords,
  comparedLines,
  evidenceWords,
  type Gate,
  NOBODY_DECIDES,
  throughWords,
  waysOut,
} from '../approvals/types';
import type { Schema } from '../db/schema';
import type { Inbox, InboxItem, InboxVerb } from '../inbox/types';
import { INVENTORY_TOOL, listInventory } from '../inventory/mcp';
import { serverMeta } from '../meta';
import { ProjectFlows } from '../projects/flows';
import type { Git } from '../projects/git';
import { type LostReport, partWayHosts } from '../runs/contact';
import { type RunCursor, runCursor } from '../runs/cursor';
import {
  countsText,
  type HostOutcomeLine,
  type OutcomeCount,
  outcomeWords,
} from '../runs/outcomes';
import { ACTIVE, type RunState } from '../runs/queue';
import { summaryPlain } from '../runs/summaries';
import { type RunTarget, targetsWords } from '../runs/targets';
import { playTitle } from '../runs/words';
import { argumentProblem } from './args';
import { READ_TOOLS, ServerFlowIO } from './flowIO';
import { MCP_CALL, MCP_HEADER } from './mark';

/** The most text a tool answers with; longer output is cut at its start. */
const MAX_TEXT = 40_000;

const INSTRUCTIONS = `Tools of an Ansible Flow Server: the flows of its projects (read-only) and their runs.
Flows are named <workspace>/<project>/<file> (flow_list); read one with flow_describe. Flows change in git, not here.
A run is launched from an operation (operation_list): run_check says what a launch would run (commit, inputs, hosts) or what is in the way; run_launch queues it. A real run needs run_check's expect: show the user its plan and get their go-ahead first. Follow it with run_status and run_output; run_stop stops it.
run_relaunch runs a run again: the same commit, inputs and credentials, all its hosts or those of the reasons named (reasons: ["failed", "unreachable"]; a rollback or a missing approval only when the user says so), in check mode if asked; its approvals are asked again. run_status says how each host went.
A run launched with step: true pauses before each step until someone says Step, Continue or Stop on its page; run_step says it for an agent (name the pause run_status showed: pause.id, so it never answers a later one), and run_inspect reads a paused debug run's variables and evaluates expressions there, only with a token made to allow run control and when the user has told you to.
A run of a flow with approvals waits at each until a person decides (approval_list). Approvals stay with people: approval_decide works only with a token made to allow it, and only for someone allowed to decide.
inventory lists a project's inventory as its files have it (read-only: inventories change in git).
scenarios says how a flow's scenario tests went at a commit (passed in Ansible, failed, simulated only, not checked) and each scenario's hosts; with history, the verdict of each commit that changed the flow or its scenarios. check: true asks for a check now, only with a token made to allow run control and when the user has told you to.
inbox says what needs the token's owner now: approvals they may decide, their paused and failed runs, their unsaved drafts, each with its link and what they may do.
You act as the token's owner: you see and do only what they may.`;

interface ServerTool {
  name: string;
  title: string;
  description: string;
  readOnly: boolean;
  inputSchema: Record<string, unknown>;
}

const str = (description: string) => ({ type: 'string', description });
const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const LAUNCH = {
  operation: str(
    'The operation: its id, or <workspace>/<project>/<name> as operation_list shows it',
  ),
  mode: {
    type: 'string',
    enum: ['check', 'real'],
    description: 'check (shows what would change) or real',
  },
  ref: str('Another branch to run the newest commit of (needs rw on the flow)'),
  commit: str('A commit to run, its id: 7 to 40 hex digits (needs rw on the flow)'),
  limit: str("Ansible's --limit, in place of the operation's; empty: no limit"),
  devices: {
    type: 'array',
    items: { type: 'string' },
    minItems: 1,
    description:
      'Host names the run is held to: fewer than it would run on by its inputs. It is refused when a name is not one of those',
  },
  inputs: {
    type: 'object',
    description:
      'The flow\'s inputs as text, by name: "fw-edge-01, fw-edge-02" is a host list, and so is ["fw-edge-01", "fw-edge-02"]; "" or [] is given empty, one left out takes its start value',
    additionalProperties: {
      anyOf: [
        { type: ['string', 'number', 'boolean'] },
        { type: 'array', items: { type: ['string', 'number'] } },
      ],
    },
  },
  step: {
    type: 'boolean',
    description:
      'AFS-177: run step by step: the run pauses before each step until someone says Step, Continue or Stop (its page, or run_step)',
  },
  expect: str(
    "AFS-436: run_check's expect for the same arguments: the launch runs only the plan the user was shown, else it is refused with the plan now. A real run needs it",
  ),
};

/** AFS-436: a real run asked of an agent without the plan the user was shown. */
const NEEDS_EXPECT = {
  text: 'A real run changes devices: show the user the plan first (run_check, or run_relaunch with check: true), get their go-ahead, and pass its expect',
  isError: true,
};

export const SERVER_TOOLS: ServerTool[] = [
  {
    name: 'project_list',
    title: 'List projects',
    description: 'The workspaces and projects you may see: their commit and how their sync stands',
    readOnly: true,
    inputSchema: object({}),
  },
  {
    name: 'environment_list',
    title: 'List execution environments',
    description:
      "A workspace's execution environments: the image runs get, whether another machine can pull it, and the collections and Python packages it holds",
    readOnly: true,
    inputSchema: object({ workspace: str('The workspace: its key or id') }, ['workspace']),
  },
  {
    name: 'operation_list',
    title: 'List operations',
    description:
      "A project's operations: what each runs (flow, mode, inventory) and how its last run went",
    readOnly: true,
    inputSchema: object({ project: str('<workspace>/<project>, or the project id') }, ['project']),
  },
  {
    name: 'run_check',
    title: 'Check a launch',
    description:
      'What a launch would run (commit, inputs as the flow gets them, hosts) or everything in its way; nothing is run. `plan` is the facts it would run with and `expect` their fingerprint: show the plan to the user and pass expect to run_launch',
    readOnly: true,
    inputSchema: object(LAUNCH, ['operation']),
  },
  {
    name: 'run_launch',
    title: 'Launch a run',
    description:
      "Queues a run of an operation (operator on the flow). The run waits in the queue for a worker of the operation's targets (its main target, then its fallbacks and the server's last resort, each after its condition held for its wait); the answer says where it may go, and run_status why it waits. A launch no worker of any target could ever take is refused. A real run changes devices: show the user run_check's plan, get their go-ahead, and pass its expect (a real run without it is refused)",
    readOnly: false,
    inputSchema: object(LAUNCH, ['operation']),
  },
  {
    name: 'run_relaunch',
    title: 'Run a run again',
    description:
      "Runs a run again as a new run (operator on the flow), through the launch's checks: the same commit (or the newest), inputs and credentials of its operation; approvals are asked again. reasons: the hosts of these reasons only (failed, unreachable, stopped, not-reached, rolled-back, recovery-failed, not-approved, handled): name each one meant, a rollback or a missing approval is never taken by itself; or hosts: all, a set, or names (not-ok also takes rollbacks, missing approvals and stops); a lost run: not-finished (the hosts that did not finish), with avoidWorker to keep it off the worker it was lost with. A real run changes devices: call it with check: true first, show the user the plan, get their go-ahead, and pass its expect (a real run without it is refused)",
    readOnly: false,
    inputSchema: object(
      {
        run: str('The run id'),
        hosts: {
          description:
            'all (default); not-ok (every host that did not go well: failures, unreachable, stops, rollbacks and missing approvals); failed; unreachable; stopped; not-finished (a lost run: the hosts that did not finish); or a list of host names of the run. Prefer reasons',
          anyOf: [
            {
              type: 'string',
              enum: ['all', 'not-ok', 'failed', 'unreachable', 'stopped', 'not-finished'],
            },
            { type: 'array', items: { type: 'string' }, minItems: 1 },
          ],
        },
        reasons: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'string',
            enum: [
              'failed',
              'unreachable',
              'stopped',
              'not-reached',
              'rolled-back',
              'recovery-failed',
              'not-approved',
              'handled',
            ],
          },
          description:
            'The hosts of these reasons, in place of hosts: failed and unreachable are the usual retry; rolled-back, recovery-failed, not-approved, stopped and not-reached need the user to say so',
        },
        includeHandled: {
          type: 'boolean',
          description: 'Add hosts whose failure the flow handled through a wired fail port',
        },
        avoidWorker: {
          type: 'boolean',
          description: 'A lost run: never run it again on the worker it was lost with',
        },
        mode: {
          type: 'string',
          enum: ['check', 'real'],
          description: "check (shows what would change) or real; default: the run's mode",
        },
        commit: {
          type: 'string',
          enum: ['same', 'newest'],
          description: "same (default): the run's commit; newest: the newest of its branch",
        },
        step: {
          type: 'boolean',
          description:
            'Run step by step: pause before each step until someone says Step, Continue or Stop; false: not step by step; absent: as the run was',
        },
        points: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Step by step, pausing only before these steps (node ids, as run_status shows them, or a step key when only one step has it)',
        },
        check: {
          type: 'boolean',
          description:
            'AFS-436: say what it would run (plan, and expect to pass back) without running it',
        },
        expect: str(
          'AFS-436: the expect of check: true with the same arguments: it runs only that plan. A real run needs it',
        ),
      },
      ['run'],
    ),
  },
  {
    name: 'run_status',
    title: 'Run status',
    description:
      'How a run stands: its state, why a queued run waits and where it may go (waits), the worker it ran on, whether that worker is out of contact or the run was lost with it and how far each host got then (contact), why it failed, its approvals, the pause a step-by-step or debug run waits at (pause: its id for run_step, the step, the hosts), once it ended its hosts counted once each by where they ended (results: "5 hosts: 2 upgraded · 1 rolled back · 2 skipped", by the end\'s result label) and how each host went (change reported or no change reported: what its steps told Ansible, not a checked effect on the device; effect: verified, none expected or unknown, what is known of the device itself: none expected only where no step that ran could have changed it, unknown where a shell, command, raw, script or playbook step ran or a real change went unchecked; failed at a step, unreachable, not reached, the end it reached, after a rollback whether its recovery was verified, failed or not verified, with the first error), hosts per step, and what it gave back (the flow\'s outputs, per host)',
    readOnly: true,
    inputSchema: object({ run: str('The run id') }, ['run']),
  },
  {
    name: 'run_output',
    title: 'Run output',
    description: 'What Ansible wrote for a run, secrets hidden; the end of it when it is long',
    readOnly: true,
    inputSchema: object(
      {
        run: str('The run id'),
        tail: {
          type: 'integer',
          minimum: 1000,
          maximum: MAX_TEXT,
          description: 'Characters from the end (default 20000)',
        },
      },
      ['run'],
    ),
  },
  {
    name: 'run_stop',
    title: 'Stop a run',
    description: 'Stops a run: at once when it waits or is queued, else at its next heartbeat',
    readOnly: false,
    inputSchema: object({ run: str('The run id') }, ['run']),
  },
  {
    name: 'run_step',
    title: 'Drive a step-by-step run',
    description:
      'Step (run the next step, pause again), continue (run on to a pause point), pause (pause before the next step) or stop (end before the next step) for a step-by-step run; retry (a debug run paused where hosts failed: the step runs again on them, what it changed is not undone). Pass pause, the pause.id of run_status you looked at: step, continue and retry are then refused when the run waits at another pause by now (read run_status again before you go on). Without it the command answers whichever pause is current. Only with a token made to allow run control, and only when the user has told you to',
    readOnly: false,
    inputSchema: object(
      {
        run: str('The run id'),
        command: { type: 'string', enum: ['step', 'continue', 'pause', 'stop', 'retry'] },
        pause: str(
          'step, continue and retry: the pause they answer, as run_status names it (pause.id); refused at any other pause',
        ),
      },
      ['run', 'command'],
    ),
  },
  {
    name: 'run_inspect',
    title: 'Look into a paused debug run',
    description:
      "Ask a debug run paused at a step: op scopes (a host's variables by scope, no values), vars (the values under scope and path), facts, eval (a Jinja expression for one host; lookups are refused) or watch (expressions for hosts, to compare them). Secrets come back masked with the reason. Only with a token made to allow run control, for runs launched with it (or by an administrator), and when the user has told you to",
    readOnly: true,
    inputSchema: object(
      {
        run: str('The run id'),
        op: { type: 'string', enum: ['scopes', 'vars', 'facts', 'eval', 'watch'] },
        host: str('The host (scopes, vars, facts, eval)'),
        hosts: { type: 'array', items: { type: 'string' }, description: 'watch: the hosts' },
        scope: { type: 'string', enum: ['inputs', 'host', 'flow', 'facts'] },
        path: {
          type: 'array',
          items: { type: ['string', 'integer'] },
          description: 'vars: names and indexes under the scope',
        },
        start: { type: 'integer', minimum: 0 },
        count: { type: 'integer', minimum: 1, maximum: 1000 },
        expr: str('eval: the expression, without {{ }}'),
        exprs: { type: 'array', items: { type: 'string' }, description: 'watch: expressions' },
      },
      ['run', 'op'],
    ),
  },
  {
    name: 'run_list',
    title: 'List runs',
    description:
      'Runs you may see, newest first; when there are more, the answer has next: pass it as before for the next page',
    readOnly: true,
    inputSchema: object({
      project: str('<workspace>/<project>, or the project id'),
      operation: str(
        'Only runs of this operation: its id, or <workspace>/<project>/<name> as operation_list shows it',
      ),
      by: str('Only runs this person asked for: their login'),
      mine: { type: 'boolean', description: 'Only runs you asked for' },
      state: {
        type: 'string',
        enum: [
          'queued',
          'running',
          'waiting',
          'succeeded',
          'failed',
          'cancelled',
          'lost',
          'rejected',
          'paused',
          'going',
        ],
        description:
          'rejected: failed because an approval was rejected or not decided in time; failed leaves those out. paused: a step-by-step run paused before a step (its state is running); waiting has those too. going: every run that has not ended (queued, running, paused, waiting, out of contact)',
      },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      before: str('Where the last page ended: the next of its answer'),
    }),
  },
  {
    name: 'approval_list',
    title: 'List approvals',
    description:
      'Approvals that wait for a decision that you may see, and whether you may decide each: what each decision does (ifApproved, ifRejected), what this run found before the approval (found) and the earlier check run of the same operation compared with this run, line by line (earlierCheck: commit, inputs, selection, devices, inventory, each same, differs or not verified; a secret input only says that it differs)',
    readOnly: true,
    inputSchema: object({}),
  },
  // AFS-225 (ADR-0040 §1): the designer's inventory tool, list only.
  INVENTORY_TOOL,
  // AFS-45 (ADR-0041 §6): a flow's scenario checks on the server.
  {
    name: 'scenarios',
    title: 'Scenario checks',
    description:
      "How a flow's scenario tests went at a commit (the project's branch by default): the verdict (passed in Ansible, failed, simulated only, not checked yet) and per scenario where each host had to end and where it ended. history: true lists the commits that changed the flow or its scenarios, each with its verdict. check: true checks them now (simulated at once, verified in Ansible by a worker), only with a token that allows run control",
    readOnly: true,
    inputSchema: object(
      {
        flow: str('The flow: <workspace>/<project>/<file>, as flow_list shows it'),
        commit: str('A commit, 7 to 40 hex digits; by default the newest of the branch'),
        branch: str("A branch; by default the project's"),
        history: { type: 'boolean', description: 'The verdict of each commit of the flow' },
        check: {
          type: 'boolean',
          description:
            'Check the scenarios now (a token that allows run control, operator on the flow)',
        },
      },
      ['flow'],
    ),
  },
  // AFS-276 (ADR-0040 §6): GET /api/v1/inbox, in words a model can act on.
  {
    name: 'inbox',
    title: 'What needs you',
    description:
      "What needs the token's owner now, in every workspace they may see (a token made for one workspace: that one): approvals they may decide, their paused runs, their failed or lost runs of the last 7 days that nothing ran after, drafts they changed that nobody saved, and for administrators a certificate that ends within 30 days; then their runs that wait for someone else's decision. One line each: the workspace, what it is, its link, and what they may do there (an approval names its step and who decides). Items they marked read are left out unless read is true",
    readOnly: true,
    inputSchema: object({
      workspace: str(
        "Only this workspace: its key (as project_list's <workspace>/<project> has it)",
      ),
      since: str(
        "The start of the day the numbers count from, an ISO time at most 7 days back; by default the start of the server's day",
      ),
      read: { type: 'boolean', description: 'List the items marked read too, said as read' },
    }),
  },
  {
    name: 'approval_decide',
    title: 'Decide an approval',
    description:
      'Approve or reject an approval a run waits at, with a comment (a rejection needs one). Only with a token made to allow it, and only when the user has told you to decide it',
    readOnly: false,
    inputSchema: object(
      {
        run: str('The run id'),
        node: str("The approval's node key or id"),
        decision: { type: 'string', enum: ['approved', 'rejected'] },
        comment: str('Why, for the record; required to reject'),
        evidence_version: str(
          "The evidence version approval_list showed: refused when the approval's evidence is not that one",
        ),
      },
      ['run', 'node', 'decision'],
    ),
  },
];

/** AFS-199: a tool of the MCP endpoint, as the API reference lists it. */
export interface McpToolDoc {
  name: string;
  title: string;
  description: string;
  readOnly: boolean;
  inputSchema: Record<string, unknown>;
  /** Listed only for a token made to allow it. */
  needs?: 'mcpApprovals' | 'mcpRunControl';
}

/** The token setting a tool needs before tools/list shows it, if any. */
const needsOf = (name: string): McpToolDoc['needs'] =>
  name === 'approval_decide'
    ? 'mcpApprovals'
    : name === 'run_step' || name === 'run_inspect'
      ? 'mcpRunControl'
      : undefined;

/**
 * AFS-199: every tool /mcp can list, with its input schema, for the API reference page: the
 * designer's flow tools that read, then the server's. A token sees those its settings allow.
 */
export function mcpTools(): McpToolDoc[] {
  return [
    ...TOOL_SPECS.filter((s) => READ_TOOLS.includes(s.name)).map((s) => ({
      name: s.name,
      title: s.title,
      description: s.description,
      readOnly: true,
      inputSchema: s.inputSchema as Record<string, unknown>,
    })),
    ...SERVER_TOOLS.map((t) => {
      const needs = needsOf(t.name);
      return { ...t, ...(needs ? { needs } : {}) };
    }),
  ];
}

export interface McpDeps {
  db: Kysely<Schema>;
  git: Git;
  /** The address people open (AFS_PUBLIC_URL), for the inbox's links; else the request's. */
  publicUrl?: string;
}

/** AFS-276: what each verb of an inbox item is, said for a model (and the tool that does it). */
const VERB_WORDS: Record<InboxVerb, string> = {
  review: 'review and decide it (on its page, or approval_decide with a token that allows it)',
  open: 'open it',
  step: 'step (run_step with a token that allows run control)',
  continue: 'continue (run_step)',
  runAgain: 'run it again (run_relaunch)',
  openDraft: 'open the draft (in the web editor)',
  replace: 'replace the certificate',
};

/** AFS-276: where an inbox item is opened, as a path of the pages. */
function itemPath(item: InboxItem): string {
  if (item.kind === 'certificate') return '/admin/certificate';
  if (item.kind === 'draft' && item.draft && item.workspace && item.project)
    return `/w/${encodeURIComponent(item.workspace.key)}/${encodeURIComponent(item.project.key)}/flow/${item.draft.file}?edit=1`;
  if (item.notLaunched && item.workspace && item.project)
    return `/w/${encodeURIComponent(item.workspace.key)}/${encodeURIComponent(item.project.key)}/launch/${encodeURIComponent(item.notLaunched.operation.id)}/${item.notLaunched.by === 'schedule' ? 'schedules' : 'settings'}`;
  if (item.run)
    return item.run.asRunner
      ? `/operations/runs/${encodeURIComponent(item.run.id)}`
      : `/runs/${encodeURIComponent(item.run.id)}`;
  return '/';
}

/** AFS-276: an inbox item in one line: where, what, its link, what the asker may do. */
export function inboxLine(item: InboxItem, origin: string): string {
  const run = item.run;
  const named = run ? `${run.flow.name} #${run.number} (run ${run.id}, ${run.mode})` : '';
  let what: string;
  switch (item.kind) {
    case 'approval': {
      const a = item.approval;
      what = `Approval at step "${a?.step}" of ${named}, launched by ${a?.requestedBy}; ${
        a?.deciders?.length ? `who decides: ${a.deciders.join(', ')}` : 'you may decide it'
      }`;
      break;
    }
    case 'request':
      what = `Your run ${named} waits for a decision at "${item.approval?.step}"${
        item.approval?.deciders?.length ? ` by ${item.approval.deciders.join(' or ')}` : ''
      }`;
      break;
    case 'paused':
      // AFS-321: a debug run's failure pause waits after the step, as the inbox title says.
      what = `Your run ${named} is paused ${item.pause?.after ? 'after' : 'before'} "${item.pause?.before}"${
        run?.debug ? ' (a debug run)' : ''
      }${item.pause?.stopsAt ? `; it stops by itself at ${item.pause.stopsAt}` : ''}`;
      break;
    case 'failed': {
      const f = item.failure;
      what = `Your run ${named} ${f?.lost ? 'was lost' : 'failed'}${f?.error ? `: ${f.error}` : ''}${
        f?.hosts ? ` (${f.hosts.failed} of ${f.hosts.total} hosts failed)` : ''
      }`;
      break;
    }
    case 'draft':
      what = `Your draft of ${item.draft?.flow} (${item.draft?.file}) is not saved${
        item.draft?.behind ? '; the flow changed since it began' : ''
      }${item.draft?.others.length ? `; ${item.draft.others.join(', ')} edited it too` : ''}`;
      break;
    default:
      what = `${item.title}${item.certificate ? ` (${item.certificate.names.join(', ')})` : ''}`;
  }
  const where = item.workspace ? item.workspace.key : 'the server';
  return `- [${where}] ${item.read ? '(read) ' : ''}${what}. ${origin}${itemPath(item)} · since ${item.since}. You may: ${item.verbs.map((v) => VERB_WORDS[v]).join('; ')}.`;
}

/** Kinds that wait for somebody: past the most that are listed, the newest are left out. */
const LISTED_OLDEST: ReadonlySet<string> = new Set(['approval', 'paused', 'contact']);

/** AFS-276: the inbox in words: what needs you, then your runs that wait for others. */
export function inboxText(inbox: Inbox, origin: string): string {
  const needs = inbox.items.filter((i) => i.kind !== 'request');
  const others = inbox.items.filter((i) => i.kind === 'request');
  const kinds = Object.entries(inbox.counts ?? {})
    .filter(([k, n]) => k !== 'request' && n)
    .map(([k, n]) => `${n} ${k}`);
  const lines = [
    inbox.count
      ? `${inbox.count} ${inbox.count === 1 ? 'item needs' : 'items need'} you (${kinds.join(', ')}).`
      : 'Nothing needs you.',
    ...needs.map((i) => inboxLine(i, origin)),
  ];
  const { request, ...more } = inbox.unlisted ?? {};
  // AFS-575: which are missing is said: what waits is listed from the oldest, the rest from the newest.
  const left = Object.entries(more).map(
    ([kind, n]) =>
      `${n} ${kind} (${LISTED_OLDEST.has(kind) ? 'newer' : 'older'} than those listed)`,
  );
  if (left.length) lines.push(`Not listed here: ${left.join(', ')}.`);
  if (others.length)
    lines.push('Your runs that wait for someone else:', ...others.map((i) => inboxLine(i, origin)));
  if (request) lines.push(`Not listed here: ${request} more that wait, newer than those listed.`);
  return lines.join('\n');
}

type Answer = { text: string; isError?: boolean };

export function registerMcp(app: FastifyInstance, deps: McpDeps): void {
  const flows = new ProjectFlows(deps.git);
  const meta = serverMeta();

  /** The server's own API, as the caller (their token), marked as MCP's. */
  const api = async (authorization: string, method: string, url: string, body?: unknown) => {
    // An argument of `..` in the path would lead to another route.
    if (/\/(\.|%2e){1,2}(\/|$)/i.test(url.split('?')[0] ?? ''))
      return { status: 404, json: { message: 'There is no such object' }, text: '' };
    const res = await app.inject({
      method: method as 'GET',
      url,
      headers: {
        authorization,
        [MCP_HEADER]: MCP_CALL,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
    let json: unknown;
    try {
      json = res.json();
    } catch {}
    return { status: res.statusCode, json, text: res.body };
  };

  const toolsFor = (request: FastifyRequest) => {
    const authorization = request.headers.authorization as string;
    const token = request.user?.token;
    const json = (value: unknown): Answer => ({ text: JSON.stringify(value, null, 2) });
    const refused = (r: { status: number; json: unknown; text: string }): Answer => {
      const body = r.json as { message?: string; problems?: unknown } | undefined;
      return {
        text: body?.problems
          ? JSON.stringify({ refused: body.message, problems: body.problems }, null, 2)
          : `Refused (${r.status}): ${body?.message ?? r.text.slice(0, 300)}`,
        isError: true,
      };
    };
    const get = async (url: string) => api(authorization, 'GET', url);

    /** An id goes into the path of a route: nothing but an id is taken for one (AFS-566). */
    const plainId = (text: string) => (/^[\w-]{1,100}$/.test(text) ? text : undefined);
    /** A project named <workspace>/<project>, or its id. */
    const projectId = async (name: string): Promise<string | undefined> => {
      const [ws, key] = name.split('/');
      if (!key) return plainId(name);
      const r = await get(`/api/v1/workspaces/${encodeURIComponent(ws as string)}/projects`);
      return (r.json as { id: string; key: string }[] | undefined)?.find?.((p) => p.key === key)
        ?.id;
    };
    /** An operation named <workspace>/<project>/<name>, or its id. */
    const configId = async (name: string): Promise<string | undefined> => {
      const parts = name.split('/');
      if (parts.length < 3) return plainId(name);
      const project = await projectId(`${parts[0]}/${parts[1]}`);
      if (!project) return undefined;
      const r = await get(`/api/v1/projects/${project}/operations`);
      const wanted = parts.slice(2).join('/');
      return (r.json as { id: string; name: string }[] | undefined)?.find?.(
        (c) => c.name === wanted,
      )?.id;
    };
    const launchBody = (input: Record<string, unknown>) => {
      const { operation: _c, step, ...rest } = input;
      // AFS-177: step: true is a run that pauses before every step.
      return { ...rest, ...(step === true ? { step: { every: true } } : {}) };
    };

    const handlers: Record<string, (input: Record<string, unknown>) => Promise<Answer>> = {
      project_list: async () => {
        // A token for one workspace may not list them all: it lists its own.
        const ws = await get(
          token?.workspace ? `/api/v1/workspaces/${token.workspace}` : '/api/v1/workspaces',
        );
        if (ws.status === 404) return json([]);
        if (ws.status !== 200) return refused(ws);
        const out = [];
        for (const w of [ws.json].flat() as { id: string; key: string; name: string }[]) {
          const projects = await get(`/api/v1/workspaces/${w.id}/projects`);
          if (projects.status !== 200) continue;
          for (const p of projects.json as {
            id: string;
            key: string;
            name: string;
            gitRef: string;
            commit?: string;
            sync: { state: string; error?: string };
          }[])
            out.push({
              project: `${w.key}/${p.key}`,
              id: p.id,
              name: p.name,
              branch: p.gitRef,
              commit: p.commit ?? null,
              sync: p.sync.state,
              ...(p.sync.error ? { syncError: p.sync.error } : {}),
            });
        }
        return json(out);
      },
      environment_list: async ({ workspace }) => {
        const r = await get(
          `/api/v1/workspaces/${encodeURIComponent(String(workspace))}/environments`,
        );
        if (r.status !== 200) return refused(r);
        return json(
          (r.json as Record<string, unknown>[]).map((e) => {
            const spec = e.spec as { python?: string[] } | undefined;
            const catalog = e.catalog as
              | { ansibleCore?: string; collections?: Record<string, string> }
              | undefined;
            return {
              id: e.id,
              name: e.name,
              kind: e.kind,
              ...(e.description ? { description: e.description } : {}),
              ...(e.current ? { image: e.current } : {}),
              ...(e.pull ? { pull: e.pull } : {}),
              ...(catalog?.ansibleCore ? { ansibleCore: catalog.ansibleCore } : {}),
              ...(catalog?.collections ? { collections: catalog.collections } : {}),
              ...(spec?.python?.length ? { python: spec.python } : {}),
            };
          }),
        );
      },
      operation_list: async ({ project }) => {
        const id = await projectId(String(project));
        if (!id) return { text: `No project ${project}`, isError: true };
        const r = await get(`/api/v1/projects/${id}/operations`);
        if (r.status !== 200) return refused(r);
        return json(
          (r.json as Record<string, unknown>[]).map((c) => ({
            id: c.id,
            name: c.name,
            flow: c.flowFile,
            mode: c.mode,
            ...(c.inventory ? { inventory: c.inventory } : {}),
            ...(c.gitRef ? { branch: c.gitRef } : {}),
            ...(c.commit ? { commit: c.commit } : {}),
            ...(c.limit ? { limit: c.limit } : {}),
            ...(c.description ? { description: c.description } : {}),
            ...(c.lastRun ? { lastRun: c.lastRun } : {}),
          })),
        );
      },
      run_check: async (input) => {
        const id = await configId(String(input.operation));
        if (!id) return { text: `No operation ${input.operation}`, isError: true };
        const r = await api(
          authorization,
          'POST',
          `/api/v1/operations/${id}/check`,
          launchBody(input),
        );
        if (r.status !== 200) return refused(r);
        const checked = r.json as { launch: object; plan: unknown; expect: string };
        return json({ ...checked.launch, plan: checked.plan, expect: checked.expect });
      },
      run_launch: async (input) => {
        const id = await configId(String(input.operation));
        if (!id) return { text: `No operation ${input.operation}`, isError: true };
        // AFS-436: an agent runs for real only the plan the user was shown.
        if (!input.expect) {
          const c = await api(
            authorization,
            'POST',
            `/api/v1/operations/${id}/check`,
            launchBody(input),
          );
          if (c.status !== 200) return refused(c);
          if ((c.json as { plan: { mode?: string } }).plan.mode === 'real') return NEEDS_EXPECT;
        }
        const r = await api(
          authorization,
          'POST',
          `/api/v1/operations/${id}/launch`,
          launchBody(input),
        );
        if (r.status !== 201) return refused(r);
        const run = r.json as {
          id: string;
          number: number;
          state: string;
          flow: { name: string };
          workerTargets?: RunTarget[];
        };
        // AFS-338 (ADR-0041 §2): where it may go, in the queue's words, in order.
        return json({
          run: run.id,
          number: run.number,
          state: run.state,
          flow: run.flow.name,
          ...(run.workerTargets?.length ? { where: targetsWords(run.workerTargets) } : {}),
        });
      },
      run_relaunch: async ({ run, step, points, check, ...rest }) => {
        // AFS-251: step and points are turned into the API's own; a wrong type is refused here,
        // never dropped (the API checks the other arguments itself).
        if (step !== undefined && typeof step !== 'boolean')
          return { text: 'step must be true or false', isError: true };
        if (
          points !== undefined &&
          (!Array.isArray(points) || points.some((p) => typeof p !== 'string'))
        )
          return { text: 'points must be a list of step ids', isError: true };
        const pointList = Array.isArray(points) ? points.map(String) : [];
        // AFS-240: step: true pauses before every step, points only before those; false: none.
        const stepBody =
          pointList.length > 0
            ? { step: { every: step === true, points: pointList } }
            : step === true
              ? { step: { every: true } }
              : step === false
                ? { step: null }
                : {};
        const at = `/api/v1/runs/${encodeURIComponent(String(run))}/relaunch`;
        // AFS-436: what it would run; and a real run only of the plan the user was shown.
        if (check === true || !rest.expect) {
          const { expect: _expect, ...asked } = rest;
          const c = await api(authorization, 'POST', `${at}/check`, { ...asked, ...stepBody });
          if (c.status !== 200) return refused(c);
          if (check === true) return json(c.json);
          if ((c.json as { plan: { mode?: string } }).plan.mode === 'real') return NEEDS_EXPECT;
        }
        const r = await api(authorization, 'POST', at, { ...rest, ...stepBody });
        if (r.status !== 201) return refused(r);
        const again = r.json as {
          id: string;
          number: number;
          state: string;
          mode: string;
          flow: { name: string };
          relaunchOf?: { hosts: string; count?: number };
        };
        return json({
          run: again.id,
          number: again.number,
          state: again.state,
          mode: again.mode,
          flow: again.flow.name,
          hosts: again.relaunchOf?.count ?? 'all',
        });
      },
      run_status: async ({ run }) => {
        const id = encodeURIComponent(String(run));
        const r = await get(`/api/v1/runs/${id}`);
        if (r.status !== 200) return refused(r);
        const approvals = await get(`/api/v1/runs/${id}/approvals`);
        const view = await get(`/api/v1/runs/${id}/view`);
        // AFS-213: how each host went, in the run page's words.
        const hosts = await get(`/api/v1/runs/${id}/hosts`);
        const got =
          hosts.status === 200
            ? (hosts.json as {
                hosts: HostOutcomeLine[];
                counts?: OutcomeCount[];
                outputs?: Record<string, Record<string, unknown>>;
              })
            : undefined;
        const lines = got?.hosts ?? [];
        // AFS-407: the hosts counted by where they ended, in words; "unknown" for a run that ended
        // without them (it never reached a host, or its flow cannot be read).
        const state = (r.json as { state?: RunState }).state;
        const results =
          state && !ACTIVE.includes(state) ? (countsText(got?.counts) ?? 'unknown') : undefined;
        const summary = (
          view.json as
            | {
                summary?: {
                  nodes?: Record<string, unknown>;
                  outputs?: Record<string, Record<string, unknown>>;
                  summaries?: Record<string, unknown>;
                };
              }
            | undefined
        )?.summary;
        const said = summary?.summaries;
        const paused =
          state === 'running'
            ? (view.json as { step?: { paused?: StepPause } } | undefined)?.step?.paused
            : undefined;
        // AFS-337 (ADR-0041 §6): where a queued run waits and why, in the queue's words; the
        // worker a run ran on by name.
        const runJson = r.json as {
          state?: string;
          ranOn?: { name: string };
          waits?: { reason: string };
          contact?: { lostAt: string; limit: string; worker: string };
          lost?: { reason: string; at: string };
          lostReport?: LostReport;
          lateReport?: { receivedAt: string; outcome?: string };
        };
        // AFS-571: the run's own answer says it, however long the queue is.
        const place = runJson.waits;
        return json({
          ...(r.json as object),
          ...(place ? { waits: place.reason.replaceAll('`', '') } : {}),
          ...(runJson.ranOn ? { worker: runJson.ranOn.name } : {}),
          // AFS-332 (ADR-0041 §3): out of contact or lost with its worker, in words.
          ...contactWords(runJson),
          ...(results ? { results } : {}),
          ...(paused
            ? {
                pause: {
                  id: paused.id,
                  [paused.kind === 'failure' ? 'after' : 'before']: playTitle(paused.play),
                  hosts: paused.hosts,
                  ...(paused.failed?.length ? { failed: paused.failed.map((f) => f.host) } : {}),
                },
              }
            : {}),
          approvals:
            approvals.status === 200
              ? (approvals.json as Record<string, unknown>[]).map((g) => ({
                  node: (g.node as { key: string }).key,
                  title: (g.node as { title: string }).title,
                  status: g.status,
                  // AFS-421: Markdown with HTML as the run rendered it: as text for an agent.
                  ...(g.message ? { message: summaryPlain(String(g.message)) } : {}),
                  ...(g.decidedBy ? { decidedBy: g.decidedBy, comment: g.comment } : {}),
                  mayDecide: g.mayDecide,
                }))
              : [],
          ...(lines.length
            ? {
                hosts: lines.map((l) => ({
                  name: l.name,
                  said: outcomeWords(l),
                  outcome: l.outcome,
                  ...(l.step ? { step: l.step.key } : {}),
                  // AFS-407: the end it reached and what a rollback left known of it.
                  ...(l.end ? { end: l.end.label } : {}),
                  ...(l.recovery ? { recovery: l.recovery } : {}),
                  // AFS-439: what is known of the device, apart from what Ansible reported.
                  ...(l.effect ? { effect: l.effect } : {}),
                  ...(l.notApproved ? { notApproved: l.notApproved } : {}),
                  ...(l.rolledBack ? { rolledBack: true } : {}),
                  ...(l.notChecked ? { notChecked: true } : {}),
                  // AFS-438: the reason line (masked, never stderr); the raw first error as 1.x.
                  ...(l.reason ? { reason: l.reason.text } : l.error ? { error: l.error } : {}),
                })),
              }
            : {}),
          ...(summary?.nodes ? { steps: summary.nodes } : {}),
          // AFS-117: what the run gave back (its flow's outputs), per host.
          // AFS-438: as the hosts API gives them, the run's secret inputs masked.
          ...(got?.counts
            ? got.outputs
              ? { outputs: got.outputs }
              : {}
            : summary?.outputs
              ? { outputs: summary.outputs }
              : {}),
          // AFS-395: what the flow's approvals and ends said, by step id, as text.
          ...(said && Object.keys(said).length
            ? {
                summaries: Object.fromEntries(
                  Object.entries(said).map(([node, text]) => [node, summaryPlain(String(text))]),
                ),
              }
            : {}),
        });
      },
      run_output: async ({ run, tail }) => {
        const r = await get(`/api/v1/runs/${encodeURIComponent(String(run))}/output`);
        if (r.status !== 200) return refused(r);
        const keep = Math.min(Number(tail ?? 20_000), MAX_TEXT);
        return {
          text:
            r.text.length > keep
              ? `… (the first ${r.text.length - keep} characters left out)\n${r.text.slice(-keep)}`
              : r.text || '(no output yet)',
        };
      },
      run_stop: async ({ run }) => {
        const r = await api(
          authorization,
          'POST',
          `/api/v1/runs/${encodeURIComponent(String(run))}/cancel`,
        );
        if (r.status !== 202) return refused(r);
        const after = r.json as { state: string; number: number };
        return {
          text:
            after.state === 'cancelled'
              ? `Run ${after.number} is stopped`
              : `Run ${after.number} is asked to stop (it is ${after.state})`,
        };
      },
      run_list: async ({ project, operation: config, by, mine, state, limit, before }) => {
        const query = new URLSearchParams();
        if (project) {
          const id = await projectId(String(project));
          if (!id) return { text: `No project ${project}`, isError: true };
          query.set('project', id);
        }
        if (config) {
          const id = await configId(String(config));
          if (!id) return { text: `No operation ${config}`, isError: true };
          query.set('operation', id);
        }
        // "mine" is the token's owner; with a login beside it, the login is asked for.
        const login = by ? String(by) : mine ? request.user?.login : undefined;
        if (login) query.set('by', login);
        if (state) query.set('state', String(state));
        const size = Number(limit ?? 20);
        query.set('limit', String(size));
        if (before) query.set('before', String(before));
        const r = await get(`/api/v1/runs?${query}`);
        if (r.status !== 200) return refused(r);
        const rows = r.json as Record<string, unknown>[];
        const last = rows.at(-1) as RunCursor | undefined;
        return json({
          runs: rows.map((x) => ({
            id: x.id,
            number: x.number,
            flow: (x.flow as { name: string }).name,
            ...(x.operation ? { operation: (x.operation as { name: string }).name } : {}),
            state: x.state,
            mode: x.mode,
            // AFS-205: a step-by-step run paused before a step: which.
            ...(x.pausedBefore ? { pausedBefore: x.pausedBefore } : {}),
            // AFS-310: a debug run paused where a step failed waits after it.
            ...(x.pausedAfter ? { pausedAfter: x.pausedAfter } : {}),
            by: (x.requestedBy as { login: string }).login,
            createdAt: x.createdAt,
            ...(x.endedAt ? { endedAt: x.endedAt } : {}),
          })),
          // A full page may have more behind it: where to go on from.
          ...(last && rows.length >= size ? { next: runCursor(last) } : {}),
        });
      },
      approval_list: async () => {
        const r = await get('/api/v1/approvals');
        if (r.status !== 200) return refused(r);
        return json(
          (r.json as Record<string, unknown>[]).map((a) => {
            const gate = a.gate as Gate;
            const ways = waysOut(gate);
            const check = gate.evidence?.checkRun;
            const run = a.run as { id: string; number: number; flow: { name: string } };
            return {
              run: run.id,
              number: run.number,
              flow: run.flow.name,
              node: gate.node.key,
              title: gate.node.title,
              ...(gate.message ? { message: gate.message } : {}),
              // AFS-395: what the flow found for the approvers, as text.
              ...(gate.summary ? { summary: summaryPlain(gate.summary) } : {}),
              // AFS-412: what this run found before the approval, apart from the earlier check.
              ...(gate.summary || gate.hosts?.length || gate.notHere?.length
                ? {
                    found: {
                      ...(gate.summary ? { summary: summaryPlain(gate.summary) } : {}),
                      ...(gate.hosts?.length ? { waitingHosts: gate.hosts } : {}),
                      ...(gate.notHere?.length
                        ? { didNotGetHere: gate.notHere.map(absentWords) }
                        : {}),
                    },
                  }
                : {}),
              ifApproved: ways.approve,
              ifRejected: ways.reject,
              ...(gate.evidence
                ? {
                    earlierCheck: check
                      ? {
                          run: check.number,
                          state: check.state,
                          ...(check.endedAt ? { endedAt: check.endedAt } : {}),
                          ...(check.compared
                            ? { compared: comparedLines(check.compared).map((l) => l.text) }
                            : {}),
                        }
                      : evidenceWords(gate.evidence),
                    // AFS-431: whether it was kept when the approval opened, and its version.
                    ...(gate.evidence.state ? { evidence: evidenceWords(gate.evidence) } : {}),
                    ...(gate.evidence.version ? { evidenceVersion: gate.evidence.version } : {}),
                  }
                : {}),
              ...(gate.deadline ? { deadline: gate.deadline } : {}),
              launchedBy: a.requestedBy,
              ...(throughWords(a).length ? { launchedThrough: throughWords(a) } : {}),
              mayDecide: a.mayDecide,
              ...(a.why ? { why: a.why } : {}),
              ...(gate.nobodyDecides ? { nobodyDecides: NOBODY_DECIDES } : {}),
            };
          }),
        );
      },
      run_step: async ({ run, command, pause }) => {
        if (!token?.mcpRunControl)
          return {
            text: 'This token may not drive step-by-step runs: they stay with people. Ask the user to press Step, Continue or Stop on the page of the run, or to make a token that allows agents to drive runs.',
            isError: true,
          };
        const r = await api(
          authorization,
          'POST',
          `/api/v1/runs/${encodeURIComponent(String(run))}/step`,
          { command, ...(pause ? { pause } : {}) },
        );
        if (r.status !== 202) return refused(r);
        const after = r.json as { number: number };
        const unnamed = !pause && ['step', 'continue', 'retry'].includes(String(command));
        return {
          text: `Run ${after.number}: ${String(command)} sent${
            unnamed
              ? '. No pause was named, so it answered the one that was current: next time pass pause (pause.id of run_status), and it never answers a pause you have not seen'
              : ''
          }`,
        };
      },
      // AFS-179: variables, evaluate and watch at a debug run's pause, as the Debugger panel asks.
      run_inspect: async ({ run, ...ask }) => {
        if (!token?.mcpRunControl)
          return {
            text: 'This token may not look into debug runs: they stay with people. Ask the user to open the run page, or to make a token that allows agents to drive runs.',
            isError: true,
          };
        const r = await api(
          authorization,
          'POST',
          `/api/v1/runs/${encodeURIComponent(String(run))}/inspect`,
          ask,
        );
        if (r.status !== 200) return refused(r);
        return { text: JSON.stringify(r.json) };
      },
      // AFS-276: the inbox, as GET /api/v1/inbox answers it for the token: the same scoping.
      scenarios: async ({ flow, commit, branch, history, check }) => {
        const parts = String(flow ?? '').split('/');
        const path = parts.slice(2).join('/');
        const id = parts.length >= 3 ? await projectId(`${parts[0]}/${parts[1]}`) : undefined;
        if (!id || !path)
          return {
            text: `No flow ${String(flow)}: name a flow as <workspace>/<project>/<file>, as flow_list shows them`,
            isError: true,
          };
        const at = {
          ...(typeof commit === 'string' && commit ? { commit } : {}),
          ...(typeof branch === 'string' && branch ? { branch } : {}),
        };
        if (check === true) {
          if (!token?.mcpRunControl)
            return {
              text: 'This token may not check scenarios: ask the user to press Run scenarios on the flow page, or to make a token that allows agents to drive runs.',
              isError: true,
            };
          const r = await api(authorization, 'POST', `/api/v1/projects/${id}/scenarios/checks`, {
            path,
            ...at,
          });
          if (r.status !== 201) return refused(r);
          return json(r.json);
        }
        const query = new URLSearchParams({ path, ...(history === true ? {} : at) });
        if (history === true && at.branch) query.set('branch', at.branch);
        const r = await get(
          `/api/v1/projects/${id}/scenarios${history === true ? '/history' : ''}?${query}`,
        );
        if (r.status !== 200) return refused(r);
        return json(r.json);
      },
      inventory: async (input) => {
        const id = await projectId(String(input.project ?? ''));
        if (!id) return { text: `No project ${input.project}`, isError: true };
        return listInventory(deps.git, get, id, input);
      },
      inbox: async ({ workspace, since, read }) => {
        // The start of the server's day, unless asked: the API's day numbers count from it.
        const day = new Date();
        day.setHours(0, 0, 0, 0);
        const query = new URLSearchParams({
          since: typeof since === 'string' && since ? since : day.toISOString(),
          ...(typeof workspace === 'string' && workspace ? { workspace } : {}),
          ...(read === true ? { read: '1' } : {}),
        });
        const r = await get(`/api/v1/inbox?${query}`);
        if (r.status !== 200) return refused(r);
        const origin = deps.publicUrl ?? `${request.protocol}://${request.host}`;
        return { text: inboxText(r.json as Inbox, origin) };
      },
      approval_decide: async ({ run, node, decision, comment, evidence_version }) => {
        if (!token?.mcpApprovals)
          return {
            text: 'This token may not decide approvals: approvals stay with people. Ask the user to decide it on the Approvals page, or to make a token that allows agents to decide approvals.',
            isError: true,
          };
        const r = await api(
          authorization,
          'POST',
          `/api/v1/runs/${encodeURIComponent(String(run))}/approvals/${encodeURIComponent(String(node))}`,
          {
            decision,
            ...(comment ? { comment } : {}),
            ...(evidence_version ? { evidenceVersion: String(evidence_version) } : {}),
          },
        );
        if (r.status !== 200) return refused(r);
        return { text: `The approval is ${decision}; the run goes on` };
      },
    };
    return handlers;
  };

  const handle = async (request: FastifyRequest, reply: FastifyReply) => {
    const user = request.user;
    // An agent signs in with an access token; a browser's session is not taken here.
    if (!user?.token)
      return reply.code(401).header('www-authenticate', 'Bearer realm="ansible-flow-server"').send({
        error: 'unauthorized',
        message: 'Sign in with an access token: Authorization: Bearer <token>',
      });
    const access = await Access.of(deps.db, user);
    const io = new ServerFlowIO(deps.db, deps.git, flows, {
      access,
      ...(user.token.workspace ? { workspace: user.token.workspace } : {}),
    });
    const tools = toolsFor(request);
    const flowSpecs = TOOL_SPECS.filter((s) => READ_TOOLS.includes(s.name));

    const server = new Server(
      { name: 'ansible-flow-server', version: meta.version },
      { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
    );
    server.setRequestHandler('tools/list', async () => ({
      tools: [
        ...flowSpecs.map((s) => ({
          name: s.name,
          title: s.title,
          description: s.description,
          inputSchema: s.inputSchema as { type: 'object' },
          annotations: { title: s.title, readOnlyHint: true, openWorldHint: false },
        })),
        ...SERVER_TOOLS.filter((t) => {
          const needs = needsOf(t.name);
          return !needs || user.token?.[needs];
        }).map((t) => ({
          name: t.name,
          title: t.title,
          description: t.description,
          inputSchema: t.inputSchema as { type: 'object' },
          annotations: {
            title: t.title,
            readOnlyHint: t.readOnly,
            destructiveHint: !t.readOnly,
            openWorldHint: !t.readOnly,
          },
        })),
      ],
    }));
    server.setRequestHandler('tools/call', async (call) => {
      const name = call.params.name;
      const input = (call.params.arguments ?? {}) as Record<string, unknown>;
      let answer: Answer;
      try {
        if (READ_TOOLS.includes(name)) answer = await runTool(io, name, input);
        else if (tools[name]) {
          const schema = SERVER_TOOLS.find((t) => t.name === name)?.inputSchema;
          const wrong = schema && argumentProblem(schema, input);
          answer = wrong ? { text: wrong, isError: true } : await tools[name](input);
        } else answer = { text: `No tool ${name} on this server`, isError: true };
      } catch (e) {
        answer = { text: `Error: ${(e as Error).message}`, isError: true };
      }
      request.log.info({ tool: name, ok: !answer.isError }, 'MCP tool');
      const text =
        answer.text.length > MAX_TEXT
          ? `${answer.text.slice(0, MAX_TEXT)}\n… (cut at ${MAX_TEXT} characters)`
          : answer.text;
      return {
        content: [{ type: 'text' as const, text }],
        ...(answer.isError ? { isError: true } : {}),
      };
    });

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    const headers = new Headers();
    for (const [k, v] of Object.entries(request.headers))
      if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
    const url = `http://${request.hostname}${request.url}`;
    const webRequest = new Request(url, {
      method: request.method,
      headers,
      ...(request.method === 'POST' ? { body: JSON.stringify(request.body ?? null) } : {}),
    });
    try {
      const res = await transport.handleRequest(webRequest, {
        ...(request.method === 'POST' ? { parsedBody: request.body } : {}),
      });
      reply.code(res.status);
      res.headers.forEach((value, key) => {
        reply.header(key, value);
      });
      return reply.send(await res.text());
    } finally {
      await server.close().catch(() => undefined);
    }
  };

  const open = 'who has an access token: the handler asks, each tool goes through /api/v2';
  app.post('/mcp', { config: { open } }, handle);
  // Stateless: there is no stream to open (GET) or session to end (DELETE).
  app.get('/mcp', { config: { open: 'anyone: it is refused' } }, async (_request, reply) =>
    reply
      .code(405)
      .header('allow', 'POST')
      .send({ error: 'method_not_allowed', message: 'This MCP endpoint answers POST only' }),
  );
}

/** AFS-332: a run out of contact with its worker, or lost with it, said for an agent. */
function contactWords(run: {
  state?: string;
  ranOn?: { name: string };
  contact?: { lostAt: string; limit: string; worker: string };
  engineAway?: { since: string };
  lost?: { reason: string; at: string; paused?: { step: string; after?: true } };
  lostReport?: LostReport;
  lateReport?: { receivedAt: string; outcome?: string };
}): { contact?: Record<string, unknown> } {
  const worker = run.contact?.worker || (run.ranOn?.name ?? 'its worker');
  const partWay = partWayHosts(run.lostReport);
  if (run.state === 'running' && run.contact)
    return {
      contact: {
        state: 'out-of-contact',
        said: `Out of contact with ${worker} since ${run.contact.lostAt}: waiting for its report; lost at ${run.contact.limit} if none comes. Hosts may be part-way through a step.`,
        lastContact: run.contact.lostAt,
        lostAt: run.contact.limit,
        ...(partWay.length ? { partWay } : {}),
      },
    };
  if (run.state === 'running' && run.engineAway)
    return {
      contact: {
        state: 'engine-away',
        said: `The container engine on ${worker} has not answered since ${run.engineAway.since}: Ansible may still be running and changing hosts. The run is held until the engine says how it ended; do not run it again before that. An operator can give up on it on its page; it may still be running then.`,
        since: run.engineAway.since,
      },
    };
  if (run.state === 'lost' && run.lost)
    return {
      contact: {
        state: 'lost',
        why: run.lost.reason,
        said: `Lost with ${worker} (${run.lost.reason === 'given-up' ? 'given up on' : run.lost.reason === 'revoked' ? 'the worker was revoked' : run.lost.reason === 'stopped' ? 'the server stopped while it was going' : 'no report by the contact limit'}): hosts part-way may be half changed; run_relaunch with hosts "not-finished" runs those that did not finish.`,
        ...(partWay.length ? { partWay } : {}),
        ...(run.lost.paused
          ? { paused: `${run.lost.paused.after ? 'after' : 'before'} ${run.lost.paused.step}` }
          : {}),
        ...(run.lateReport
          ? { lateReport: { at: run.lateReport.receivedAt, outcome: run.lateReport.outcome } }
          : {}),
      },
    };
  return {};
}
