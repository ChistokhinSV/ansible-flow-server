// Operations on the pages: a project's list of them, one with its launch form, and
// the form that adds or changes one. A launch is asked about first ("what would run": the
// commit, the inputs as the flow reads them, the hosts), then started; what stands in the way is
// shown at the field it is about.
// AFS-85: a configuration's page is four tabs (Launch, Runs, Schedules, Settings), each with an
// address; the launch form comes first, and what is rarely typed is folded away.

import { readFields, realRunLines } from '@ansible-flow/core/run/launch';
import {
  type FormEvent,
  Fragment,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { errorsLead, type FlowError } from '../server/flowErrors';
import type { FactsReply } from '../server/launch/facts';
import { hostNames, hostText, limitProblem } from '../server/launch/hostNames';
import { type StepDevices, stepDevicesWords } from '../server/launch/stepDevices';
import {
  emptyValue,
  givenTexts,
  losesSpaces,
  runsWhenEmpty,
  valueText,
} from '../server/launch/values';
import { type CredentialKind, KIND_NAME as KIND_LABEL } from '../server/secrets/kinds';
import { atLeast, flowLevel, useProjectAccess } from './access';
import { LaunchFormSection } from './actionEdit';
import { ActionInput, picksFor } from './actions';
import {
  ApiError,
  api,
  type Credential,
  type FlowScenarios,
  type LaunchCheck,
  type LaunchConfig,
  type LaunchConfigInput,
  type LaunchForm,
  type LaunchRequest,
  type PreparedLaunch,
  type Problem,
  type Project,
  type Run,
  type User,
} from './api';
import { NobodyDecides } from './approvals';
import { useChangedSince, wasOf } from './changedSince';
import { ask } from './confirm';
import { EnvironmentCheck, environmentAddress } from './environments';
import { SameAsLine, useSameAs } from './firstCheck';
import { launchHeld } from './heldDevices';
import { Missing, MissingProject, NotRead, notRead } from './help';
import { OlderState } from './lostCommits';
import { noHostWhy } from './noHost';
import { movedWords, planChangedWords, screenFacts } from './planWords';
import { OperationValues } from './publishedValues';
import { Link, navigate, useUnsaved } from './router';
import { ModeBadge, OlderRuns, RunList, RunWords, useRunPages } from './runs';
import {
  type CheckSaid,
  checking,
  checkWords,
  LaunchScenarios,
  runCheck,
  scenariosAddress,
} from './scenarios';
import { SchedulesSection } from './schedules';
import { useHere } from './startHold';
import {
  draftsOf,
  inputsOf,
  TargetsEditor,
  useTargetChoices,
  WhereNowWords,
  WhereWords,
} from './targets';
import {
  ago,
  Breadcrumb,
  COMMIT_PATTERN,
  COMMIT_TITLE,
  Fold,
  Labelled,
  Loading,
  limitNote,
  messageOf,
  PageHead,
  ProjectName,
  reveal,
  Scroll,
  ServerSentence,
  Tabs,
  Time,
  useFocusLanding,
  useLoad,
  useReveal,
  WorkspaceName,
} from './ui';
import { InventoryWords, workspaceInventoryApi } from './workspaceInventories';

type LaunchField = LaunchForm['fields'][number];
/** The kinds of credential a run can be given (a git token is for a repository). */
const RUN_KINDS = ['ssh_key', 'login', 'become', 'vault', 'registry', 'env'];

const base = (workspace: string, project: string) =>
  `/w/${encodeURIComponent(workspace)}/${encodeURIComponent(project)}`;
/** AFS-149: a flow's page, where the canvas's Run asked for a new configuration. */
const flowPage = (workspace: string, project: string, file: string) =>
  `/w/${encodeURIComponent(workspace)}/${encodeURIComponent(project)}/flow/${file.split('/').map(encodeURIComponent).join('/')}`;
/** AFS-149: the flow whose canvas asked for a new configuration (`?flow=…&back=flow`). */
const canvasFlow = () => {
  const q = new URLSearchParams(window.location.search);
  return q.get('back') === 'flow' ? (q.get('flow') ?? undefined) : undefined;
};
export const launchAddress = (workspace: string, project: string, id: string) =>
  `${base(workspace, project)}/launch/${encodeURIComponent(id)}`;
/** A flow's page (as the project page builds it: that page reads this file, so it is not read here). */
const flowAddress = (workspace: string, project: string, file: string) =>
  `${base(workspace, project)}/flow/${file.split('/').map(encodeURIComponent).join('/')}`;
export type LaunchTab = 'launch' | 'runs' | 'schedules' | 'settings';

/** What a configuration takes: its branch or its pinned commit. */
function Takes({ config, project }: { config: LaunchConfig; project?: Project }) {
  if (config.commit) return <code title="pinned">{config.commit.slice(0, 12)}</code>;
  return (
    <>
      newest of <code>{config.gitRef ?? project?.gitRef ?? 'the project branch'}</code>
    </>
  );
}

/**
 * AFS-214: Change and run: the launch form filled from a run (`?from=<run>`): its inputs (not the
 * secret ones, which are never shown), mode, limit, step by step (AFS-251), and its commit for who
 * may pick one; and a line naming what differs from the configuration.
 */
export function fillFrom(
  run: Pick<Run, 'number' | 'mode' | 'commit' | 'limit' | 'inputs'> &
    Partial<Pick<Run, 'step' | 'hostLimit'>>,
  form: Pick<LaunchForm, 'mode' | 'commit' | 'limit' | 'fields' | 'launchForm' | 'published'>,
  mayPickCommit: boolean,
): {
  texts: Record<string, string>;
  mode?: 'check' | 'real';
  limit?: string;
  commit?: string;
  stepped?: true;
  line: string;
} {
  const texts: Record<string, string> = {};
  const secret: string[] = [];
  for (const f of form.fields) {
    if (!(f.name in run.inputs)) continue;
    if (f.secret) {
      secret.push(f.name);
      continue;
    }
    const text = valueText(run.inputs[f.name], f.type);
    // AFS-570: what its form asks starts with the form's own text (a host list: none picked).
    const start = form.launchForm?.fields.find((a) => a.name === f.name)?.text ?? f.text;
    if (text !== start) texts[f.name] = text;
  }
  const differs: string[] = [];
  const notes: string[] = [];
  const mode = run.mode !== form.mode ? run.mode : undefined;
  if (mode) differs.push(`${mode === 'real' ? 'a real run' : 'a check run'}`);
  const limit = (run.limit ?? '') !== (form.limit ?? '') ? (run.limit ?? '') : undefined;
  if (limit !== undefined) differs.push(limit ? `the limit ${limit}` : 'no limit');
  const short = run.commit.slice(0, 12);
  const commit = run.commit !== form.commit && mayPickCommit ? run.commit : undefined;
  if (commit) {
    differs.push(`commit ${short}`);
    // AFS-575: who has just saved the fix would run the old files again. The line below says it of
    // a published operation, with the way there.
    if (!form.published)
      notes.push(
        `The operation now runs commit ${form.commit.slice(0, 12)}: clear “Or a commit” to run that one.`,
      );
  } else if (run.commit !== form.commit)
    notes.push(`It runs commit ${form.commit.slice(0, 12)}; run #${run.number} ran ${short}.`);
  const names = Object.keys(texts);
  if (names.length)
    differs.push(`${names.length === 1 ? 'the input' : 'the inputs'} ${names.join(', ')}`);
  // AFS-251: a step-by-step run is filled in step by step (a debug run too: Debug starts one).
  const stepped = !!run.step;
  if (stepped) differs.push('step by step');
  if (run.hostLimit)
    notes.push(
      `Run #${run.number} ran on only ${run.hostLimit.count === 1 ? run.hostLimit.hosts[0] : `${run.hostLimit.count} hosts`}: this launch runs on every host its limit takes.`,
    );
  if (secret.length)
    notes.push(`Secret inputs are not filled in (${secret.join(', ')}): type them again.`);
  const head = differs.length
    ? `Filled in from run #${run.number}: unlike the operation, ${differs.join('; ')}.`
    : `Filled in from run #${run.number}: the same as the operation.`;
  return {
    texts,
    ...(mode ? { mode } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(commit ? { commit } : {}),
    ...(stepped ? { stepped: true as const } : {}),
    line: [head, ...notes].join(' '),
  };
}

/**
 * AFS-570: an operation pinned to a published commit: which commit this launch runs, that one or
 * another, and for who may choose, the other one press away.
 */
function WhichCommit({
  form,
  asked,
  mayChoose,
  onCommit,
}: {
  form: LaunchForm;
  /** The branch or commit typed; empty: the operation's own. */
  asked: string;
  mayChoose: boolean;
  onCommit(commit: string): void;
}) {
  if (!form.published) return null;
  const { title, commit } = form.published;
  const own = form.commit === commit;
  const other = own ? mayChoose && !!asked : mayChoose || !!asked;
  return (
    <p className="notice" role="status" data-which-commit={own ? 'published' : 'other'}>
      {own ? (
        <>
          This runs <strong>the published commit</strong> <code>{commit.slice(0, 12)}</code>, the
          one “{title}” runs.
        </>
      ) : (
        <>
          This runs commit <code>{form.commit.slice(0, 12)}</code>
          {form.ref ? `, the newest of ${form.ref}` : ''}: <strong>not the published one</strong>. “
          {title}”, and who may not change this flow, run <code>{commit.slice(0, 12)}</code>.
        </>
      )}
      {other && (
        <>
          {' '}
          <button type="button" className="link" onClick={() => onCommit(own ? '' : commit)}>
            {own ? 'Run the newest commit instead' : 'Run the published commit instead'}
          </button>
        </>
      )}
    </p>
  );
}

/** The choice of the environment chooser that asks for an image's name instead. */
const IMAGE_BY_NAME = ':image';

/**
 * A project's operations, on its page. Each row says how the configuration's newest
 * run went: the server says which that is (`lastRun`), among the runs this person may see.
 */
export function LaunchConfigsSection({
  me,
  workspace,
  project,
}: {
  me: User;
  workspace: string;
  project: Project;
}) {
  // AFS-192: read again once the project starts (a sample brings its configurations).
  const list = useLoad(() => api.launchConfigs(project.id), [project.id, project.commit]);
  const access = useProjectAccess(project.id).data;
  const flowNames = useFlowNames(project.id);
  // Who has rw on the workspace, or on one of its flows, may add a configuration for it.
  const mayAdd =
    me.admin ||
    access?.workspace === 'rw' ||
    Object.values(access?.flows ?? {}).some((l) => l === 'rw');
  return (
    <section className="panel" aria-labelledby="launch-configs">
      <div className="panel-head">
        <h2 id="launch-configs">Operations</h2>
        {/* AFS-192: a project with no commit has no flow to launch yet. */}
        {mayAdd && project.commit && (
          <Link to={`${base(workspace, project.key)}/launch/new`} className="button primary">
            Add an operation
          </Link>
        )}
      </div>
      <Loading state={list} />
      {list.data?.length === 0 && <p className="muted">None yet.</p>}
      {!!list.data?.length && (
        <Scroll>
          <table>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Flow</th>
                <th scope="col">Last run</th>
                <th scope="col" className="act">
                  <span className="sr-only">Launch</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {list.data.map((c) => {
                const last = c.lastRun;
                const mayLaunch = me.admin || atLeast(flowLevel(access, c.flowFile), 'operator');
                return (
                  <tr key={c.id}>
                    <td>
                      <Link to={launchAddress(workspace, project.key, c.id)}>{c.name}</Link>
                    </td>
                    <td>
                      <FlowLabel file={c.flowFile} names={flowNames} />
                      {/* AFS-147: a flow deleted from the branch: its configuration cannot run. */}
                      {c.flowGone && (
                        <span className="warn-text" title={c.flowGone}>
                          {' '}
                          · the flow is gone
                        </span>
                      )}
                      {/* The branch is said only when it is not the project's own. */}
                      {(c.commit || c.gitRef) && (
                        <span className="muted">
                          {' '}
                          · <Takes config={c} project={project} />
                        </span>
                      )}
                    </td>
                    <td>
                      {last ? (
                        <Link to={`/runs/${last.id}`} className="last-run-ago">
                          <RunWords state={last.state} />{' '}
                          <span className="muted">{ago(last.createdAt)}</span>
                        </Link>
                      ) : (
                        <span className="muted">none yet</span>
                      )}
                    </td>
                    <td className="act">
                      {mayLaunch && !c.flowGone && (
                        <Link
                          to={launchAddress(workspace, project.key, c.id)}
                          className="button"
                          aria-label={`Launch ${c.name}`}
                        >
                          {/* AFS-94: it opens the launch form (inputs, mode), it does not start a run. */}
                          Launch…
                        </Link>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Scroll>
      )}
    </section>
  );
}

/**
 * AFS-152: an operation not there, or not shared (the server answers both the same
 * way), in a project the person can open.
 */
function MissingConfig({
  workspace,
  project,
  id,
  state,
}: {
  workspace: string;
  project: Project;
  id: string;
  state: Parameters<typeof NotRead>[0]['state'];
}) {
  if (notRead(state.failure))
    return (
      <>
        <Crumbs workspace={workspace} project={project.key} last="Operation" />
        <NotRead title="Operation" state={state} />
      </>
    );
  return (
    <>
      <Crumbs workspace={workspace} project={project.key} last="Operation" />
      <Missing
        what={
          <>
            The operation <code>{id}</code> in {project.name}
          </>
        }
        back={{ to: base(workspace, project.key), label: `Back to ${project.name}` }}
        help="runs.md#operations"
      />
    </>
  );
}

/** The project of an address, with the crumbs that lead to it. */
function useProject(workspace: string, key: string) {
  return useLoad(
    async () => (await api.projects(workspace)).find((p) => p.key === key),
    [workspace, key],
  );
}

/** AFS-153: a project's flows by their names, for what names a flow by its file. */
function useFlowNames(projectId: string | undefined): Map<string, string> {
  const flows = useLoad(
    async () => (projectId ? (await api.flows(projectId)).flows : []),
    [projectId],
  );
  return useMemo(
    () => new Map((flows.data ?? []).flatMap((f) => (f.name ? [[f.file, f.name]] : []))),
    [flows.data],
  );
}

/** A flow by its name, its file on hover; by its file while the name is not known. */
function FlowLabel({ file, names }: { file: string; names: Map<string, string> }) {
  const name = names.get(file);
  return name ? <span title={file}>{name}</span> : <code>{file}</code>;
}

function Crumbs({
  workspace,
  project,
  last,
  config,
}: {
  workspace: string;
  project: string;
  last: string;
  config?: { id: string; name: string };
}) {
  return (
    <Breadcrumb>
      <Link to="/workspaces">Workspaces</Link> /{' '}
      <Link to={`/w/${workspace}`}>
        <WorkspaceName workspace={workspace} />
      </Link>{' '}
      /{' '}
      <Link to={base(workspace, project)}>
        <ProjectName workspace={workspace} project={project} />
      </Link>{' '}
      /{' '}
      {config && (
        <>
          <Link to={launchAddress(workspace, project, config.id)}>{config.name}</Link> /{' '}
        </>
      )}
      <span aria-current="page">{last}</span>
    </Breadcrumb>
  );
}

/** One input of the flow, as text, the way its type is typed. */
/** The names of a list as typed, between commas or as a JSON list; none while that is not whole. */
/** AFS-402: a time of today as the person's clock shows it. */
const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export const listNames = (typed: string): string[] => {
  const names = hostNames(typed);
  return typed.trimStart().startsWith('[') && names[0]?.startsWith('[') ? [] : names;
};

/**
 * AFS-97, AFS-99: suggestions for a comma-separated list being typed, for a datalist. A browser
 * shows only options that contain what is typed, so every option starts with the whole text: the
 * last name completed (`web-01, d` → `web-01, db`), and, when the last name is whole, each name not
 * in the list yet added after it (`olga` → `olga, change-board`).
 */
export function listSuggestions(typed: string, names: readonly string[]): string[] {
  if (typed.trimStart().startsWith('[')) return [];
  const parts = typed.split(',');
  const before = parts
    .slice(0, -1)
    .map((p) => p.trim())
    .filter(Boolean);
  const last = (parts.at(-1) ?? '').trim();
  const used = new Set([...before, last]);
  const head = before.length ? `${before.join(', ')}, ` : '';
  const free = names.filter((n) => !used.has(n));
  if (!last) return free.map((n) => `${head}${n}`);
  const out = names
    .filter((n) => n !== last && n.toLowerCase().includes(last.toLowerCase()))
    .filter((n) => !before.includes(n))
    .map((n) => `${head}${n}`);
  if (names.includes(last) || !out.length) out.push(...free.map((n) => `${head}${last}, ${n}`));
  return [...new Set(out)];
}

/** AFS-99: a name added to or taken out of a comma-separated list. */
export function toggleName(typed: string, name: string): string {
  const names = listNames(typed);
  return hostText(names.includes(name) ? names.filter((n) => n !== name) : [...names, name]);
}

/** A datalist of these suggestions, for an input's `list`. */
function Suggestions({ id, values }: { id: string; values: string[] }) {
  return (
    <datalist id={id}>
      {values.map((v) => (
        <option key={v} value={v} />
      ))}
    </datalist>
  );
}

function InputField({
  field,
  value,
  problem,
  onChange,
  groups,
  groupsWhy,
  counts,
  warning,
  origin,
  onForget,
  onStore,
  readAt,
  onReread,
}: {
  field: LaunchField;
  value: string;
  problem?: string;
  onChange: (text: string) => void;
  /** AFS-147: how many hosts each group holds, for its chip. */
  counts?: Record<string, { count: number }>;
  /** AFS-147: what the inventory says of the typed targets, before Launch. */
  warning?: ReactNode;
  /** AFS-183: where the input goes: the steps that read it, its default, what it wins over. */
  origin?: string;
  /**
   * AFS-97/99: the inventory's groups for a host list, as the canvas's dialog offers them: a button
   * each under the field (adds or takes out the group) and suggestions while typing.
   */
  groups?: string[] | 'reading';
  /** AFS-261: why there are no groups to offer, when reading them failed. */
  groupsWhy?: string;
  /**
   * AFS-400: the person may change the configuration: a secret input says it can be stored, and
   * one that is stored can be forgotten.
   */
  onForget?: () => void;
  /** AFS-400: stores what is typed in this secret input with the configuration. */
  onStore?: () => void;
  /** AFS-402: when the inventory said this (an answer kept), and how to have it read again. */
  readAt?: string;
  onReread?: () => void;
}) {
  const listId = useId();
  const known = field.targets && Array.isArray(groups) ? groups : [];
  // AFS-205: the host list's help says what it is once ("The hosts the run starts on" is what the
  // hint above says already); where the hosts go next is kept. The designer's line ends with a
  // full stop ("The hosts the run starts on."): that alone is said once too.
  const told = field.targets
    ? origin?.replace(/^The hosts the run starts on(; |\.?$)/, '')
    : origin;
  const shownOrigin = told ? told.charAt(0).toUpperCase() + told.slice(1) : undefined;
  const suggest = known.length ? listSuggestions(value, known) : [];
  const chosen = new Set(listNames(value));
  const label = (
    <>
      {field.name}
      {field.required && <span className="muted"> (required)</span>}
      {field.type && <span className="muted"> · {field.type}</span>}
    </>
  );
  const sentence = (text?: string) => (text && !/[.!?]$/.test(text) ? `${text}.` : text);
  const uses = field.secret ? undefined : runsWhenEmpty(field, value);
  const hint = [
    sentence(field.description),
    uses ? `Empty: it runs with ${uses}.` : '',
    losesSpaces(field, value) ? 'The run gets it without the spaces before and after it.' : '',
    // AFS-191: a host list with its own description is not described twice.
    field.targets
      ? field.description
        ? 'Comma-separated, or a JSON list.'
        : 'The hosts or groups the flow starts on: comma-separated, or a JSON list.'
      : '',
    field.secret
      ? field.stored
        ? 'Secret: a value is stored with this operation, so launches, schedules and published operations need not give it. What you type here is for this run only.'
        : onForget
          ? 'Secret: typed hidden. Store this value keeps it with the operation, never to be shown again.'
          : 'Secret: typed hidden, never kept.'
      : '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <Labelled
      label={label}
      hint={
        hint || shownOrigin ? (
          <>
            {hint}
            {shownOrigin && (
              <span className="input-origin" data-origin={field.name}>
                {shownOrigin}
              </span>
            )}
          </>
        ) : undefined
      }
      problem={problem}
    >
      {(props) =>
        field.type === 'boolean' ? (
          <select {...props} value={value} onChange={(e) => onChange(e.target.value)}>
            <option value="">{uses ? `(empty: ${uses})` : '(not set)'}</option>
            <option value="true">true</option>
            <option value="false">false</option>
          </select>
        ) : (field.type === 'dict' || field.type === 'list') && !field.targets ? (
          <textarea
            {...props}
            rows={3}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            spellCheck={false}
          />
        ) : (
          <>
            <input
              {...props}
              type={field.secret ? 'password' : 'text'}
              autoComplete={field.secret ? 'new-password' : 'off'}
              spellCheck={false}
              value={value}
              onChange={(e) => onChange(e.target.value)}
              required={field.required && !field.stored}
              {...(field.stored ? { placeholder: 'stored' } : {})}
              {...(suggest.length ? { list: listId } : {})}
            />
            {field.secret && onStore && (
              <span className="stored-input">
                <button
                  type="button"
                  className="quiet"
                  onClick={onStore}
                  disabled={value === ''}
                  data-store={field.name}
                >
                  {field.stored ? 'Replace the stored value' : 'Store this value'}
                </button>
                {field.stored && onForget && (
                  <button
                    type="button"
                    className="quiet"
                    onClick={onForget}
                    data-forget={field.name}
                  >
                    Forget the stored value
                  </button>
                )}
              </span>
            )}
            {suggest.length > 0 && <Suggestions id={listId} values={suggest} />}
            {/* AFS-138: the groups come a moment after the form: their row keeps its height from
                the start, so Launch does not move under the pointer. */}
            {field.targets && groups !== undefined && (
              <div className="group-slot">
                {groups === 'reading' ? (
                  <small className="muted">Reading the inventory's groups…</small>
                ) : known.length > 0 ? (
                  <fieldset className="name-chips" aria-label={`Groups for ${field.name}`}>
                    {/* AFS-147: what the chips are, and how many hosts each adds. */}
                    <small className="muted">Groups in the inventory:</small>
                    {known.map((g) => {
                      const count = counts?.[g]?.count;
                      return (
                        <button
                          key={g}
                          type="button"
                          className={`chip${chosen.has(g) ? ' on' : ''}`}
                          aria-pressed={chosen.has(g)}
                          title={
                            count === undefined
                              ? undefined
                              : `${chosen.has(g) ? 'Take out' : 'Add'} the group ${g}: ${count} ${count === 1 ? 'host' : 'hosts'}`
                          }
                          onClick={() => onChange(toggleName(value, g))}
                        >
                          {g}
                          {count !== undefined && <span className="muted"> · {count}</span>}
                        </button>
                      );
                    })}
                  </fieldset>
                ) : groupsWhy ? (
                  <small className="warn-text" role="status">
                    {groupsWhy}
                  </small>
                ) : (
                  <small className="muted">No groups to pick from the inventory.</small>
                )}
                {/* AFS-402: the names are kept a while: a host added since is read on request. */}
                {groups !== 'reading' && onReread && (
                  <small className="muted" data-inventory-read>
                    {readAt ? `Read at ${clock(readAt)}. ` : ''}
                    <button type="button" className="link" onClick={onReread}>
                      Read the inventory again
                    </button>
                  </small>
                )}
              </div>
            )}
            {warning}
          </>
        )
      }
    </Labelled>
  );
}

/**
 * AFS-147: the key of the targets and the limit as typed, and of the branch, commit or draft they
 * are read at: what a reading of the inventory is of.
 */
function targetsKey(
  fields: readonly LaunchField[],
  texts: Record<string, string>,
  limit: string,
  place: string,
): string {
  return JSON.stringify([
    place,
    fields.filter((f) => f.targets).map((f) => (texts[f.name] ?? f.text).trim()),
    limit.trim(),
  ]);
}

/**
 * AFS-147: what the inventory says of the targets typed, at their field: those it does not have,
 * or that they match no host at all.
 */
function TargetsWarning({
  reply,
  name,
  added,
}: {
  reply: FactsReply;
  name: string;
  /** AFS-427: the hosts it lacks are added to it for this run. */
  added?: string | undefined;
}) {
  const facts = reply.facts;
  if (facts?.unknown.length && added !== undefined)
    return (
      <small className="muted" data-unknown-hosts role="status">
        Added to the inventory for this check run{added ? `, in ${added}` : ''}:{' '}
        {facts.unknown.join(', ')}
      </small>
    );
  // AFS-191: this list does not read (a broken JSON list): said here, before Launch refuses it.
  if (!facts && reply.factsError && reply.field === name)
    return (
      <small className="error-text" data-unknown-hosts role="status">
        {reply.factsError}
      </small>
    );
  if (facts?.unknown.length)
    return (
      <small className="warn-text" data-unknown-hosts role="status">
        Not in the inventory{reply.inventory ? ` ${reply.inventory}` : ''}, so nothing runs there:{' '}
        {facts.unknown.join(', ')}
        {facts.count === 0 ? '. No host would run.' : ''}
      </small>
    );
  if (facts?.count && facts.empty?.length)
    return (
      <small className="muted" data-empty-groups role="status">
        No hosts in {facts.empty.join(', ')}: nothing runs there.
      </small>
    );
  if (facts && facts.count === 0)
    return (
      <small className="warn-text" data-unknown-hosts role="status">
        These targets match no host in the inventory{reply.inventory ? ` ${reply.inventory}` : ''}:
        no host would run.
      </small>
    );
  if (!facts && reply.factsError && !reply.field)
    return (
      <small className="warn-text" data-unknown-hosts role="status">
        {reply.factsError}
      </small>
    );
  return null;
}

/** AFS-147: what the limit leaves of the targets' hosts, at the Limit field. */
function LimitWarning({ limited }: { limited: NonNullable<FactsReply['limited']> }) {
  return limited.count === 0 ? (
    <p className="error-text small" data-limit-hosts role="status">
      The limit <code>{limited.pattern}</code> leaves none of the targets' hosts: the run would stop
      at once.
    </p>
  ) : (
    <p className="muted small" data-limit-hosts>
      The limit leaves {limited.count} {limited.count === 1 ? 'host' : 'hosts'}:{' '}
      {limited.hosts.slice(0, 10).join(', ')}
      {limited.count > 10 ? ', …' : ''}
    </p>
  );
}

/** AFS-67: the hosts as the inventory has them, read in the launch's image. */
function InventoryHosts({ hosts, reader }: { hosts: HostsState; reader?: string | undefined }) {
  return (
    <>
      <h3>Hosts in the inventory</h3>
      {hosts === 'reading' ? (
        // AFS-338: read on a remote worker, it says which, since that takes a moment longer.
        <p className="muted" role="status" data-reading-on={reader ?? ''}>
          <span className="spinner" aria-hidden="true" />{' '}
          {reader
            ? `Asking ${reader} to read the inventory in the launch's image…`
            : "Reading the inventory in the launch's image…"}
        </p>
      ) : 'error' in hosts ? (
        <p className="error-text">{hosts.error}</p>
      ) : hosts.facts ? (
        <>
          <ul className="plain" data-facts>
            {/* The first line says "not check mode": the mode is said above. */}
            {realRunLines(hosts.facts)
              .slice(1)
              .map((l) => (
                <li key={l}>{l}</li>
              ))}
          </ul>
          {hosts.facts.unknown.length > 0 && (
            <p className="warn-text" data-unknown-hosts>
              Not in the inventory, so nothing runs there: {hosts.facts.unknown.join(', ')}
            </p>
          )}
          {hosts.limited &&
            (hosts.limited.count === 0 ? (
              <p className="error-text" data-limit-hosts>
                The limit <code>{hosts.limited.pattern}</code> leaves none of these hosts: the run
                would stop at once.
              </p>
            ) : (
              <p data-limit-hosts>
                The limit <code>{hosts.limited.pattern}</code> leaves {hosts.limited.count} of them:{' '}
                {hosts.limited.hosts.slice(0, 10).join(', ')}
                {hosts.limited.count > 10 ? ', …' : ''}
              </p>
            ))}
          {/* AFS-425: how they connect, when the workspace inventory names credentials. */}
          {hosts.connections && (
            <ul className="plain" data-connections>
              {hosts.connections.map((c) => (
                <li key={c.via.join(',') || '-'}>
                  {c.via.length ? (
                    <>
                      Connects with <strong>{c.via.join(' and ')}</strong>
                    </>
                  ) : (
                    "Connects with the operation's credentials"
                  )}
                  : {c.count} host{c.count === 1 ? '' : 's'} ({c.hosts.join(', ')}
                  {c.count > c.hosts.length ? ', …' : ''})
                </li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <p className="error-text">{hosts.factsError}</p>
      )}
      {/* AFS-333: read where the runs would go, on a remote worker of the targets. */}
      {hosts !== 'reading' && !('error' in hosts) && hosts.worker && (
        <p className="muted small" data-read-on>
          Read on the worker {hosts.worker}
        </p>
      )}
    </>
  );
}

type HostsState = 'reading' | FactsReply | { error: string };

/** What a check said would run. */
function WouldRun({
  launch,
  form,
  hosts,
  names,
  reader,
  steps,
}: {
  /** AFS-463: the devices steps reach besides the ones it starts on. */
  steps?: readonly StepDevices[] | undefined;
  launch: PreparedLaunch;
  form: LaunchForm;
  hosts?: HostsState;
  /** AFS-147: the credentials by name. */
  names?: string[];
  /** AFS-338: the remote worker the inventory is read on (none: the server). */
  reader?: string | undefined;
}) {
  const shown = Object.entries(launch.inputs);
  // AFS-140: the answer comes below the form: it is brought into view.
  const place = useReveal<HTMLElement>(launch, false);
  return (
    <section ref={place} className="panel ok-panel" aria-labelledby="would-run" aria-live="polite">
      <h2 id="would-run" tabIndex={-1}>
        What would run
      </h2>
      <dl className="facts">
        <dt>Flow</dt>
        <dd>
          {launch.flow.name} <span className="muted">version {launch.flow.version}</span>
        </dd>
        <dt>Commit</dt>
        <dd>
          <code>{launch.commit.slice(0, 12)}</code>
          {launch.ref && (
            <span className="muted">
              {' '}
              · newest of <code>{launch.ref}</code>
            </span>
          )}
        </dd>
        <dt>Mode</dt>
        <dd>{launch.mode === 'check' ? 'check (shows what would change)' : 'real'}</dd>
        <dt>Starts on</dt>
        <dd>{launch.targets.length ? launch.targets.join(', ') : 'no hosts'}</dd>
        {!!steps?.length && (
          <>
            <dt>Steps on other devices</dt>
            <dd>
              <ul data-step-devices>
                {steps.map((s) => (
                  <li key={`${s.by} ${s.to} ${s.unknown ?? ''}`}>{stepDevicesWords(s)}</li>
                ))}
              </ul>
            </dd>
          </>
        )}
        {launch.limit && (
          <>
            <dt>Limit</dt>
            <dd>
              <code>{launch.limit}</code>
            </dd>
          </>
        )}
        <dt>Inventory</dt>
        <dd>
          <InventoryWords file={form.inventory} kept={form.workspaceInventory} />
        </dd>
        <dt>Image</dt>
        <dd>{form.eeImage ? <code>{form.eeImage}</code> : "the server's default"}</dd>
        <dt>Credentials</dt>
        <dd>{launch.credentials.length ? (names ?? launch.credentials).join(', ') : 'none'}</dd>
      </dl>
      {hosts && <InventoryHosts hosts={hosts} reader={reader} />}
      {shown.length > 0 && (
        <>
          <h3>Inputs, as the flow gets them</h3>
          <dl className="facts">
            {shown.map(([name, value]) => (
              <div key={name} className="fact">
                <dt>{name}</dt>
                <dd>
                  <code>{typeof value === 'string' ? value : JSON.stringify(value)}</code>
                </dd>
              </div>
            ))}
          </dl>
        </>
      )}
    </section>
  );
}

const hostsWord = (n: number) => `${n} ${n === 1 ? 'host' : 'hosts'}`;
const devicesWord = (n: number) => `${n} ${n === 1 ? 'device' : 'devices'}`;

/** AFS-410: names in a line: the first few, then how many more ("a, b and 2 more"). */
export function namesLine(names: readonly string[], count = names.length, shown = 2): string {
  const first = names.slice(0, shown);
  const more = count - first.length;
  if (more <= 0)
    return first.length < 2
      ? first.join('')
      : `${first.slice(0, -1).join(', ')} and ${first.at(-1)}`;
  return `${first.join(', ')} and ${more} more`;
}

/**
 * AFS-410: what the launch button says: what it does and to how many devices, when the inventory
 * said (a dynamic inventory decides them when it runs: no number is guessed).
 */
export function launchWord(real: boolean, count: number | undefined): string {
  if (count === undefined) return real ? 'Run on the devices' : 'Check the devices';
  return real ? `Run on ${devicesWord(count)}` : `Check ${devicesWord(count)}`;
}

/**
 * AFS-410: the devices line of "What will happen": how many and the first names, the whole list
 * one press away; a dynamic inventory's are decided when the run starts.
 */
function DevicesNow({
  reply,
  hasTargets,
  dynamic,
  unread,
}: {
  reply: FactsReply | undefined;
  hasTargets: boolean;
  dynamic: boolean;
  /** AFS-485: why there is no reply and none comes: not theirs to read, or the read failed. */
  unread?: string | undefined;
}) {
  if (dynamic) return <>The devices are decided when it runs</>;
  if (!hasTargets) return <>The devices the flow's steps name</>;
  if (!reply) return <>{unread ?? 'Reading the inventory…'}</>;
  // Why is said once, at the targets' field.
  if (noHostWhy(reply)) return <>No device would run</>;
  const facts = reply.facts;
  if (!facts) return <>Not known yet</>;
  const hosts = reply.limited ? reply.limited.hosts : facts.hosts;
  const count = reply.limited ? reply.limited.count : facts.count;
  const missing = facts.unknown.length;
  return (
    <>
      {devicesWord(count)}: {namesLine(hosts, count)}
      {reply.limited ? ` (the limit leaves ${count} of ${facts.count})` : ''}
      {missing > 0 && `; not in the inventory: ${facts.unknown.join(', ')}`}
      {count > 2 && hosts.length > 0 && (
        <details className="all-devices" data-all-devices>
          <summary>All {devicesWord(count)}</summary>
          <p>
            {hosts.join(', ')}
            {hosts.length < count ? `, and ${count - hosts.length} more` : ''}
          </p>
        </details>
      )}
    </>
  );
}

/** AFS-410: whether the run reaches the devices at all, as the flow's steps say. */
function contactWords(happens: LaunchForm['happens']): string {
  if (!happens) return 'Not known';
  if (happens.contact === 'yes') return 'It connects to the devices';
  if (happens.contact === 'no') return 'It does not connect to any device';
  return 'It is not known whether it connects to the devices: a playbook step names its own hosts';
}

/** AFS-410, AFS-439: what the run may change, in a check or for real, in the designer's words. */
function changeLines(happens: LaunchForm['happens'], real: boolean): string[] {
  const said = happens?.lines?.[real ? 'real' : 'check'];
  // The approvals line says the check's approvals itself.
  if (said?.length) return said.filter((l) => l !== CHECK_PASSES_APPROVALS);
  const lines = [
    real ? 'It may change the devices' : 'It reports what would change, where a step supports it',
  ];
  if (!real && happens?.realInCheck.length)
    lines.push(`These steps change devices even in a check: ${happens.realInCheck.join(', ')}`);
  if (happens?.unknowable.length)
    lines.push(
      `It cannot be known from the flow whether ${happens.unknowable.join(', ')} ${happens.unknowable.length === 1 ? 'changes' : 'change'} anything`,
    );
  return lines;
}

const CHECK_PASSES_APPROVALS = 'No approval wait in a check: its approvals pass by themselves';

/** AFS-410: who must approve, or that a check does not wait. */
function approvalWords(approvals: NonNullable<LaunchForm['approvals']>, real: boolean): string {
  if (!approvals.length) return 'No approval in this flow';
  if (!real) return CHECK_PASSES_APPROVALS;
  return approvals
    .map(
      (a) =>
        `It waits for ${a.approvers.length ? a.approvers.join(', ') : 'an approver'} at ${a.title}`,
    )
    .join('; ');
}

/** AFS-575: what a form read again after a refusal has that the one on the page had not. */
function formMovedWords(was: LaunchForm, now: LaunchForm, own: ReadonlySet<string>): string {
  const names = (of: LaunchForm) => of.fields.map((f) => f.name);
  const gone = names(was).filter((n) => !names(now).includes(n));
  const added = names(now).filter((n) => !names(was).includes(n));
  const typed = gone.filter((n) => own.has(n));
  return [
    `Nothing ran. The project moved while this form was open: from commit ${was.commit.slice(0, 7)} to ${now.commit.slice(0, 7)}${now.ref ? `, the newest of ${now.ref}` : ''}. The form shows it as it is now, with what you typed.`,
    gone.length
      ? `The flow no longer has ${gone.length === 1 ? 'the input' : 'the inputs'} ${gone.join(', ')}${typed.length ? ': what you typed there is not used' : ''}.`
      : '',
    added.length ? `New in the flow: ${added.join(', ')}.` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * AFS-272 (ADR-0039 §8): what a launch will run, beside the form and kept current as it changes:
 * the flow at its commit, its steps, the hosts the targets match now, the image, the credentials,
 * the approvals ahead (which a check run passes by itself) and the configuration's last run.
 */
function WillRun({
  form,
  real,
  reply,
  unread,
  hasTargets,
  config: c,
  workspace,
  project,
  mayRun,
  scenariosAsked,
  onScenariosBlock,
  onScenariosRead,
}: {
  form: LaunchForm;
  real: boolean;
  /** AFS-358 R1E3-7: told whether a real run would be refused for its scenarios now. */
  onScenariosBlock?(blocked: boolean): void;
  onScenariosRead?(now: FlowScenarios): void;
  /** AFS-45: may check the flow's scenarios (operator on it). */
  mayRun: boolean;
  /** AFS-45: bumped when the page asked for a check: the verdict is read again. */
  scenariosAsked: number;
  /** What the inventory says of the targets and the limit as typed now; undefined: not read. */
  reply?: FactsReply | undefined;
  /** AFS-485: why the inventory is not read, when it is not and will not be. */
  unread?: string | undefined;
  hasTargets: boolean;
  config: LaunchConfig;
  workspace: string;
  project: string;
}) {
  const approvals = form.approvals ?? [];
  const nobody = approvals.find((a) => a.nobodyDecides)?.nobodyDecides;
  const credentials = c.credentialNames?.length ? c.credentialNames : c.credentials;
  return (
    <aside className="panel will-run" aria-labelledby="will-run" data-will-run>
      <h2 id="will-run">What will happen</h2>
      {/* AFS-410: four lines, worked out again when a field changes. */}
      <dl className="facts happens" data-happens>
        <dt>Devices</dt>
        <dd data-will-hosts>
          <DevicesNow
            reply={reply}
            unread={unread}
            hasTargets={hasTargets}
            dynamic={!!form.dynamic}
          />
        </dd>
        <dt>Contact</dt>
        <dd data-will-contact>{contactWords(form.happens)}</dd>
        <dt>Changes</dt>
        <dd data-will-changes>
          {changeLines(form.happens, real).map((l) => (
            <span key={l} className="happens-line">
              {l}
            </span>
          ))}
        </dd>
        <dt>Approval</dt>
        <dd data-will-approvals>{approvalWords(approvals, real)}</dd>
      </dl>
      {real && nobody && <NobodyDecides of={nobody} launching />}
      {form.inventoryProblem && (
        <p className="notice error" role="note" data-inventory-problem>
          A run will not start: {form.inventoryProblem}
        </p>
      )}
      <h3>What runs</h3>
      <dl className="facts">
        <dt>Flow</dt>
        <dd>
          <Link to={flowAddress(workspace, project, c.flowFile)} title={c.flowFile}>
            {form.flow.name}
          </Link>{' '}
          <span className="muted">version {form.flow.version}</span>
        </dd>
        <dt>Commit</dt>
        <dd>
          <code>{form.commit.slice(0, 12)}</code>
          {form.ref && (
            <span className="muted">
              {' '}
              · newest of <code>{form.ref}</code>
            </span>
          )}
        </dd>
        {!!form.steps?.length && (
          <>
            <dt>Steps</dt>
            <dd data-will-steps>{form.steps.join(' › ')}</dd>
          </>
        )}
        {/* AFS-45: the verdict of the commit it will run ("Scenarios at a1b2c3d: passed 5 of 5"). */}
        <LaunchScenarios
          project={c.project}
          flow={c.flowFile}
          commit={form.commit}
          flowAddress={flowAddress(workspace, project, c.flowFile)}
          required={!!c.requireScenarios}
          mayRun={mayRun}
          changed={scenariosAsked}
          {...(onScenariosBlock ? { onBlocked: onScenariosBlock } : {})}
          {...(onScenariosRead ? { onRead: onScenariosRead } : {})}
        />
        <dt>Inventory</dt>
        <dd>
          <InventoryWords
            file={c.inventory}
            kept={c.inventoryId ? { name: c.inventoryName } : undefined}
            none="as ansible.cfg names"
          />
        </dd>
        <dt>Image</dt>
        <dd>
          {c.environment ? (
            <EnvironmentWords config={c} workspace={workspace} />
          ) : form.eeImage ? (
            <code>{form.eeImage}</code>
          ) : (
            "the server's default"
          )}
        </dd>
        <dt>Credentials</dt>
        <dd>{credentials.length ? credentials.join(', ') : 'none'}</dd>
        {/* AFS-337 (ADR-0041 §2): the launch form says where the run will go. */}
        {/* AFS-338: with its targets' workers as they stand now; said also when the main
            target has no worker online, targets or not. */}
        {(c.targets?.length ||
          c.lastResort === 'none' ||
          c.where?.states[0]?.online === 0 ||
          c.where?.refused) && (
          <>
            <dt>Where</dt>
            <dd data-will-where>
              {c.where ? (
                <WhereNowWords where={c.where} />
              ) : (
                <WhereWords targets={c.targets} noLastResort={c.lastResort === 'none'} />
              )}
            </dd>
          </>
        )}
        {c.notify && (
          <>
            <dt>Tells</dt>
            <dd>
              {notifyWords(c.notify)}
              <Untold config={c} />
              {c.noMail && <span className="warn-text"> · {NO_MAIL}</span>}
            </dd>
          </>
        )}
        {c.lastRun && (
          <>
            <dt>Last run</dt>
            <dd>
              <Link to={`/runs/${encodeURIComponent(c.lastRun.id)}`}>
                <RunWords state={c.lastRun.state} /> #{c.lastRun.number}
              </Link>{' '}
              <span className="muted">· {ago(c.lastRun.endedAt ?? c.lastRun.createdAt)}</span>
            </dd>
          </>
        )}
      </dl>
    </aside>
  );
}

/**
 * AFS-147: a configuration's environment by name, and what a launch gets from it now: its image,
 * or why there is none.
 */
function EnvironmentWords({ config: c, workspace }: { config: LaunchConfig; workspace: string }) {
  if (!c.environment) return null;
  const info = c.environmentInfo;
  return (
    <>
      <Link to={environmentAddress(workspace, c.environment)}>
        {info ? `environment ${info.name}` : 'its environment'}
      </Link>
      {info?.why ? (
        <span className="bad-text"> · {info.why}</span>
      ) : info?.image ? (
        <>
          {' '}
          · <code>{info.image}</code>
        </>
      ) : null}
    </>
  );
}

/** AFS-572: a recipient set, and no way to send mail. */
const NO_MAIL =
  'No mail server is set on this server (Govern › Settings › Notifications), so nobody is told by mail.';

/** Whom a configuration's runs tell, and when. */
const notifyWords = (notify: NonNullable<LaunchConfig['notify']>) =>
  `${notify.to.join(', ')}, ${notify.when === 'failed' ? 'when a run fails' : 'whenever a run ends'}`;

/** AFS-572: those it tells that cannot be told any more, and who is told when that is all of them. */
export const untoldText = (c: Pick<LaunchConfig, 'notify' | 'untold'>): string | undefined => {
  if (!c.notify || !c.untold?.length) return undefined;
  const who = c.untold.map((u) => `${u.name} ${u.why}`).join(', ');
  return c.untold.length < c.notify.to.length
    ? `${who}: not told.`
    : `${who}: instead, whose the run is is told, else the flow's operators, else the administrators.`;
};

function Untold({ config }: { config: LaunchConfig }) {
  const text = untoldText(config);
  return text ? (
    <span className="warn-text" data-untold>
      {' '}
      · {text}
    </span>
  ) : null;
}

/** A configuration's settings, read: for who may not change them. */
function SettingsFacts({
  config: c,
  project,
  workspace,
}: {
  config: LaunchConfig;
  project: Project;
  workspace: string;
}) {
  const flowNames = useFlowNames(project.id);
  return (
    <dl className="facts">
      <dt>Flow</dt>
      <dd>
        <FlowLabel file={c.flowFile} names={flowNames} />
      </dd>
      <dt>Runs</dt>
      <dd>
        <Takes config={c} project={project} />
      </dd>
      <dt>Mode</dt>
      <dd>{c.mode}</dd>
      {c.requireScenarios && (
        <>
          <dt>Scenarios</dt>
          <dd data-require-scenarios>real runs need passing scenarios</dd>
        </>
      )}
      <dt>Inventory</dt>
      <dd>
        <InventoryWords
          file={c.inventory}
          kept={c.inventoryId ? { name: c.inventoryName } : undefined}
        />
      </dd>
      {c.environment && (
        <>
          <dt>Environment</dt>
          <dd>
            <EnvironmentWords config={c} workspace={workspace} />
          </dd>
        </>
      )}
      <dt>Image</dt>
      <dd>{c.eeImage ? <code>{c.eeImage}</code> : "the server's default"}</dd>
      {/* AFS-337: where its runs go. */}
      <dt>Where runs go</dt>
      <dd data-where>
        <WhereWords
          targets={c.targets}
          noLastResort={c.lastResort === 'none'}
          lastResort={c.where?.lastResort ?? c.where?.targets.find((t) => t.lastResort)}
        />
      </dd>
      {c.limit && (
        <>
          <dt>Limit</dt>
          <dd>
            <code>{c.limit}</code>
          </dd>
        </>
      )}
      <dt>Credentials</dt>
      <dd>{(c.credentialNames ?? c.credentials).join(', ') || 'none'}</dd>
      <dt>Tells</dt>
      <dd>
        {c.notify ? notifyWords(c.notify) : 'nobody'}
        <Untold config={c} />
        {c.notify && c.noMail && <span className="warn-text"> · {NO_MAIL}</span>}
      </dd>
      <dt>Changed</dt>
      <dd>
        <Time at={c.updatedAt} />
      </dd>
    </dl>
  );
}

/**
 * The runs of one configuration, newest first, a page at a time: the server is asked for the
 * configuration's own runs.
 */
function ConfigRuns({ config, me }: { config: LaunchConfig; me: User }) {
  const pages = useRunPages({ operation: config.id });
  const { list, rows, fresh } = pages;
  return (
    <section className="panel" aria-label="Runs">
      {(!fresh || list.error) && <Loading state={list} />}
      {fresh && rows?.length === 0 && <p className="empty">No run of this operation yet.</p>}
      {fresh && !!rows?.length && <RunList runs={rows} me={me} showConfig={false} />}
      <OlderRuns pages={pages} />
    </section>
  );
}

/**
 * AFS-206: what deleting a configuration ends, in the question: the action it is and who can no
 * longer run it, and runs of it that still go (one paused step by step among them).
 */
async function deleteQuestion(config: LaunchConfig): Promise<string> {
  const [info, runs] = await Promise.all([
    api.configAction(config.id).catch(() => undefined),
    api.runs({ operation: config.id, limit: 20 }).catch(() => []),
  ]);
  const parts = [`Delete the operation "${config.name}"?`];
  if (info?.publication) {
    const who = (info.grants ?? []).map((g) =>
      g.principal.type === 'group' ? `group ${g.principal.name}` : g.principal.name,
    );
    parts.push(
      `It is published as "${info.publication.title}": the published operation ends${who.length ? ` and ${who.join(', ')} can no longer run it` : ''}.`,
    );
  }
  const going = runs.filter((r) => ['queued', 'running', 'waiting'].includes(r.state));
  const paused = going.filter((r) => r.pausedBefore || r.pausedAfter);
  if (paused.length)
    parts.push(
      `${paused.length === 1 ? 'A run of it is' : `${paused.length} runs of it are`} paused step by step (${paused[0]?.pausedAfter ? `after ${paused[0].pausedAfter}` : `before ${paused[0]?.pausedBefore}`}).`,
    );
  else if (going.length)
    parts.push(
      `${going.length === 1 ? 'A run of it still goes' : `${going.length} runs of it still go`}.`,
    );
  parts.push('Its runs stay.');
  return parts.join(' ');
}

/** Deleting a configuration: at the end of its settings, asked about first. */
function DeleteConfig({ config, to }: { config: LaunchConfig; to: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const remove = async () => {
    if (
      !(await ask(await deleteQuestion(config), {
        yes: 'Delete',
        danger: true,
      }))
    )
      return;
    setBusy(true);
    setError(undefined);
    try {
      await api.deleteLaunchConfig(config.id);
      navigate(to);
    } catch (e) {
      setError(messageOf(e));
      setBusy(false);
    }
  };
  return (
    <section className="panel danger-zone" aria-labelledby="delete-config">
      <h2 id="delete-config">Delete the operation</h2>
      <p className="muted">Its runs stay.</p>
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        <button type="button" className="danger" onClick={() => void remove()} disabled={busy}>
          Delete this operation
        </button>
      </div>
    </section>
  );
}

/**
 * One operation, in tabs: the form that launches it, its runs, its schedules and its
 * settings. What is typed into the launch form stays while the other tabs are looked at.
 */
export function LaunchConfigPage({
  me,
  workspace,
  project: key,
  id,
  tab,
}: {
  me: User;
  workspace: string;
  project: string;
  id: string;
  tab: LaunchTab;
}) {
  const project = useProject(workspace, key);
  const flowNames = useFlowNames(project.data?.id);
  const config = useLoad(() => api.launchConfig(id), [id]);
  const { data: access, error: accessError } = useProjectAccess(project.data?.id);
  const branches = useLoad(
    async () => (project.data ? (await api.branches(project.data.id)).branches : []),
    [project.data?.id],
  );
  const [modeChosen, setMode] = useState<'check' | 'real' | undefined>();
  const [ref, setRef] = useState('');
  const [commit, setCommit] = useState('');
  const [limit, setLimit] = useState<string | undefined>();
  // AFS-426: read the dynamic inventory again before the run (a device just added at its source).
  const [readInventory, setReadInventory] = useState(false);
  // AFS-427: targets the inventory lacks, added to it for this check run (rw), in one group.
  const [extraAdd, setExtraAdd] = useState(false);
  const [extraGroup, setExtraGroup] = useState('');
  /** AFS-177: run step by step: pause before each step until Step, Continue or Stop. */
  const [stepped, setStepped] = useState(false);
  /** AFS-205: pause only at this person's pause points (not before every step). */
  const [atPoints, setAtPoints] = useState(false);
  /**
   * AFS-264: Debug pauses before the first step too, not only at the pause points: ticked at first,
   * as in the designer's Debug dialog.
   */
  const [firstStep, setFirstStep] = useState(true);
  /** AFS-304: why the tick came back: a debug run with no pause points pauses before step 1. */
  const [firstStepWhy, setFirstStepWhy] = useState<string>();
  /** AFS-205: how long a pause waits (minutes); empty: the server's longest. */
  const [stepWait, setStepWait] = useState('');
  // AFS-205: this person's pause points on the flow, read once step by step is chosen.
  const stepFlow = config.data ? [config.data.project, config.data.flowFile] : undefined;
  const myPoints = useLoad(
    async () =>
      stepped && stepFlow
        ? ((await api.pausePoints(stepFlow[0] ?? '', stepFlow[1] ?? '').catch(() => undefined))
            ?.points ?? [])
        : [],
    [stepped, stepFlow?.[0], stepFlow?.[1]],
  );
  // AFS-403: a flow's draft kept for a check run (the editor's Check…): the form is the draft's,
  // the run its commit's, in check mode only. Nothing of it is on the branch.
  const draftRun = useMemo(() => {
    const q = new URLSearchParams(window.location.search);
    const dev = q.get('draft') ?? '';
    const commit = q.get('commit') ?? '';
    return /^[A-Za-z0-9-]{1,64}$/.test(dev) && /^[0-9a-f]{7,40}$/.test(commit)
      ? { dev, commit }
      : undefined;
  }, []);
  const mode = draftRun ? ('check' as const) : modeChosen;
  /** The commit and branch the form was read at: what the inputs are of. */
  const [at, setAt] = useState({ ref: '', commit: draftRun?.commit ?? '' });
  /** What a request names of where it is read: the draft, or the branch or commit. */
  const placeOf = (ref: string, commit: string) =>
    draftRun ? { dev: draftRun.dev } : { ...(ref ? { ref } : {}), ...(commit ? { commit } : {}) };
  const readPlace = JSON.stringify(placeOf(at.ref, at.commit));
  const typedPlace = JSON.stringify(placeOf(ref.trim(), commit.trim()));
  // AFS-152: asked for once the configuration is there, so one not there is asked for once.
  const form = useLoad(
    async () =>
      config.data
        ? api.launchForm(id, {
            ...(mode ? { mode } : {}),
            ...(at.ref ? { ref: at.ref } : {}),
            ...(at.commit ? { commit: at.commit } : {}),
            // AFS-404: a role's draft runs a flow of its own: the server reads it from the dev id.
            ...(draftRun ? { dev: draftRun.dev } : {}),
          })
        : undefined,
    [id, mode, at.ref, at.commit, !!config.data],
  );
  /** R6T6: the form last read: a mistyped branch or commit does not take the fields away. */
  const lastForm = useRef<LaunchForm>(undefined);
  if (form.data) lastForm.current = form.data;
  const [texts, setTexts] = useState<Record<string, string>>({});
  // AFS-401: every input shown beside the launch form's; host lists typed as a pattern.
  const [allInputs, setAllInputs] = useState(false);
  const [typedHosts, setTypedHosts] = useState<ReadonlySet<string>>(new Set());
  // The inventory's names for the host pickers; none (the fields are typed) when they cannot be
  // read, or for who may not launch.
  const needsNames = !!form.data?.fields.some((f) => f.type === 'host_list');
  const hostNames = useLoad(
    async () =>
      needsNames ? api.configHosts(id, JSON.parse(readPlace)).catch(() => undefined) : undefined,
    [id, needsNames, readPlace],
  );
  /** AFS-150: the inputs typed into (not a text the form changed by itself, on a new mode). */
  const [typed, setTyped] = useState<ReadonlySet<string>>(new Set());
  /**
   * The inputs whose text is this person's: typed or filled from a run, also once kept as start
   * values. A ref: a form that arrives while a letter is typed knows of it.
   */
  const own = useRef<ReadonlySet<string>>(new Set());
  // A newly read form (another branch, settings saved) starts from its own texts; only what was
  // typed into a field of the same name stays: a start value of the form before is not typing.
  useEffect(() => {
    const fields = form.data?.fields;
    if (!fields) return;
    // AFS-401: an input the launch form asks starts as the form has it (a host list empty, or
    // with the form's own hosts), not with the configuration's value.
    const asked = new Map((form.data?.launchForm?.fields ?? []).map((a) => [a.name, a.text]));
    setTexts((texts) =>
      Object.fromEntries(
        fields.map((f) => [
          f.name,
          (own.current.has(f.name) ? texts[f.name] : undefined) ?? asked.get(f.name) ?? f.text,
        ]),
      ),
    );
  }, [form.data]);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [error, setError] = useState<string>();
  /**
   * AFS-575: the form as it was when the server refused, for its reading after that: the
   * server judges the newest commit, and this form may be of the one before.
   */
  const refusedOn = useRef<LaunchForm>(undefined);
  const [formMoved, setFormMoved] = useState<string>();
  useEffect(() => {
    const [was, now] = [refusedOn.current, form.data];
    if (!was || !now || now === was) return;
    refusedOn.current = undefined;
    if (now.commit === was.commit) return;
    setFormMoved(formMovedWords(was, now, own.current));
  }, [form.data]);
  // AFS-45: a check of the flow's scenarios asked from the refusal: what came of it.
  const [scenariosAsked, setScenariosAsked] = useState(0);
  // AFS-358 R1E3-7: the scenarios refuse a real run now: Launch says so without asking first.
  const [scenariosBlock, setScenariosBlock] = useState(false);
  const [scenariosSaid, setScenariosSaid] = useState<CheckSaid>();
  const [scenariosNow, setScenariosNow] = useState<FlowScenarios>();
  // AFS-368 (R3E3-3): the flow has no scenarios at all: running them cannot help.
  const [noScenarios, setNoScenarios] = useState(false);
  const scenariosSaidRef = useRef<HTMLParagraphElement>(null);
  const [checkingScenarios, setCheckingScenarios] = useState(false);
  const [result, setResult] = useState<LaunchCheck>();
  /** AFS-482: the request that answer is of: the same one launched later is held to it. */
  const resultOf = useRef<string>(undefined);
  const [hosts, setHosts] = useState<HostsState>();
  const [busy, setBusy] = useState<'check' | 'launch' | 'debug' | 'save'>();
  // A launch from its start to its end, questions included: `busy` is not set while a question is
  // open, and questions wait in a queue, so a second Ctrl+Enter would queue a second run.
  const launching = useRef(false);
  const onPage = useHere();
  // AFS-312: What would run is disabled while it looks: the focus goes to its answer (or back to
  // the button when it was refused), not to the page's body.
  const land = useFocusLanding();
  const checkButton = useRef<HTMLButtonElement>(null);
  const keepButton = useRef<HTMLButtonElement>(null);
  const [saved, setSaved] = useState<string>();
  /** The fold of rarely typed fields, once the person opened or closed it themselves. */
  const [folded, setFolded] = useState<boolean>();
  /**
   * AFS-97/99: the inventory's groups for host lists, read once when the Launch tab shows a host
   * list, as the canvas's dialog reads them when it opens. Reading starts a container in the
   * launch's image, so only for who may launch.
   */
  const [groups, setGroups] = useState<string[] | 'reading'>();
  /** AFS-261: why the inventory's groups could not be read, said where they would be. */
  const [groupsWhy, setGroupsWhy] = useState<string>();
  /** AFS-402: when the kept answer was read; Read again asks for a new one. */
  const [inventoryReadAt, setInventoryReadAt] = useState<string>();
  const rereading = useRef(false);
  const rereadInventory = () => {
    rereading.current = true;
    setGroups(undefined);
    setGroupsWhy(undefined);
    setGroupCounts(undefined);
    setLive(undefined);
  };
  const [groupCounts, setGroupCounts] = useState<Record<string, { count: number }>>();
  /**
   * AFS-147: what the inventory says of the targets and the limit as typed now (read again a moment
   * after they change), so a target it does not have is said at its field before Launch.
   */
  const [live, setLive] = useState<{ key: string; reply: FactsReply }>();
  /** AFS-485: why the inventory could not be read for the targets typed (`key`). */
  const [liveError, setLiveError] = useState<{ key: string; why: string }>();
  // AFS-208: settings saved (another inventory, image or limit): what the inventory said is of the
  // old settings, so the groups and the targets' warning are read again.
  // The same when the form is read at another branch or commit.
  const changedAt = `${config.data?.updatedAt} ${readPlace}`;
  const [readAt, setReadAt] = useState(changedAt);
  if (changedAt !== readAt) {
    setReadAt(changedAt);
    setGroups(undefined);
    setGroupsWhy(undefined);
    setGroupCounts(undefined);
    setLive(undefined);
  }
  const configId = config.data?.id;
  const flowFile = config.data?.flowFile;
  const formFields = form.data?.fields;
  const formLimit = form.data?.limit ?? '';
  const mayRead =
    !!flowFile && (me.admin || (!!access && atLeast(flowLevel(access, flowFile), 'operator')));
  /** The newest reading of the groups: an answer to one before is of another place. */
  const groupsAsked = useRef<object>(undefined);
  const formLoading = form.loading;
  useEffect(() => {
    if (
      (tab && tab !== 'launch') ||
      groups ||
      formLoading ||
      !configId ||
      !mayRead ||
      !formFields?.some((f) => f.targets)
    )
      return;
    setGroups('reading');
    const mine = {};
    groupsAsked.current = mine;
    const fresh = rereading.current;
    rereading.current = false;
    const start = Object.fromEntries(
      formFields.filter((f) => !f.secret).map((f) => [f.name, f.text]),
    );
    api
      .launchFacts(configId, {
        ...(mode ? { mode } : {}),
        ...JSON.parse(readPlace),
        inputs: start,
        groups: true,
        ...(fresh ? { fresh: true } : {}),
      } as LaunchRequest)
      .then(
        (r) => {
          if (groupsAsked.current !== mine) return;
          setInventoryReadAt(r.readAt);
          setGroups(r.groups ?? []);
          setGroupsWhy(r.groupsError);
          if (r.groupHosts) setGroupCounts(r.groupHosts);
          // The start values' targets and the configuration's limit: what the form shows first.
          setLive({ key: targetsKey(formFields, start, formLimit, readPlace), reply: r });
        },
        (e) => {
          if (groupsAsked.current !== mine) return;
          setGroups([]);
          setGroupsWhy(messageOf(e));
        },
      );
  }, [tab, groups, configId, mayRead, formFields, formLoading, mode, formLimit, readPlace]);
  const typedLimit = limit ?? formLimit;
  const typedKey = formFields ? targetsKey(formFields, texts, typedLimit, typedPlace) : '';
  const hasTargets = !!formFields?.some((f) => f.targets);
  const liveKey = live?.key;
  useEffect(() => {
    if ((tab && tab !== 'launch') || !configId || !mayRead || !hasTargets || !formFields) return;
    if (groups === 'reading' || typedKey === liveKey) return;
    // A branch or commit still being typed is read once the field is left, with the form.
    if (formLoading || typedPlace !== readPlace) return;
    const timer = setTimeout(() => {
      const inputs = Object.fromEntries(
        formFields.filter((f) => !f.secret).map((f) => [f.name, texts[f.name] ?? f.text]),
      );
      api
        .launchFacts(configId, {
          ...(mode ? { mode } : {}),
          ...JSON.parse(readPlace),
          inputs,
          ...(limit !== undefined ? { limit: limit.trim() } : {}),
        })
        .then(
          (reply) => {
            setLive({ key: typedKey, reply });
            setLiveError(undefined);
          },
          (e) => setLiveError({ key: typedKey, why: messageOf(e) }),
        );
    }, 700);
    return () => clearTimeout(timer);
  }, [
    tab,
    configId,
    mayRead,
    hasTargets,
    formFields,
    formLoading,
    groups,
    typedPlace,
    readPlace,
    typedKey,
    liveKey,
    texts,
    limit,
    mode,
  ]);
  // AFS-150: typing not launched or kept (an input, a branch, a commit, a limit) asks before the
  // page is left; the other tabs of the configuration keep it, so going to them does not ask.
  // AFS-258: a form filled from a run (Change and run) starts from that run's values: leaving it
  // untouched does not ask.
  const [filledStart, setFilledStart] = useState<{
    texts: Record<string, string>;
    commit: string;
    limit?: string;
  }>({ texts: {}, commit: '' });
  const release = useUnsaved(
    !!formFields?.some(
      (f) =>
        typed.has(f.name) && (texts[f.name] ?? f.text) !== (filledStart.texts[f.name] ?? f.text),
    ) ||
      ref.trim() !== '' ||
      commit.trim() !== filledStart.commit ||
      (limit !== undefined && limit.trim() !== (filledStart.limit ?? formLimit)),
    launchAddress(workspace, key, id),
  );

  // AFS-214: Change and run on a run's page: the form filled from that run, once, with a line of
  // what differs from the configuration.
  const fromRun = useMemo(
    () => new URLSearchParams(window.location.search).get('from') ?? undefined,
    [],
  );
  const source = useLoad(async () => {
    if (!fromRun) return undefined;
    const [run, offer] = await Promise.all([
      api.run(fromRun).catch(() => undefined),
      // AFS-570: who may not pick a commit keeps the run's when it was a published one.
      api.relaunchOffer(fromRun).catch(() => undefined),
    ]);
    return run && { ...run, keepsCommit: !!offer?.may?.commit };
  }, [fromRun]).data;
  const [filledFrom, setFilledFrom] = useState<string>();
  const filled = useRef(false);
  const accessKnown = me.admin || !!access;
  useEffect(() => {
    if (filled.current || !source || !form.data || !config.data || !accessKnown) return;
    filled.current = true;
    const mayPick =
      me.admin ||
      (!!access && atLeast(flowLevel(access, config.data.flowFile), 'rw')) ||
      !!source.keepsCommit;
    const plan = fillFrom(source, form.data, mayPick);
    setFilledStart({
      texts: plan.texts,
      commit: plan.commit ?? '',
      ...(plan.limit !== undefined ? { limit: plan.limit.trim() } : {}),
    });
    setTexts((t) => ({ ...t, ...plan.texts }));
    own.current = new Set(Object.keys(plan.texts));
    setTyped(own.current);
    if (plan.mode) setMode(plan.mode);
    if (plan.limit !== undefined) setLimit(plan.limit);
    if (plan.stepped) setStepped(true);
    if (plan.commit) {
      setCommit(plan.commit);
      setAt({ ref: '', commit: plan.commit });
    }
    setFilledFrom(plan.line);
  }, [source, form.data, config.data, accessKnown, access, me.admin]);

  /** AFS-575: the start values were kept from another page while these were typed. */
  const flowFields = form.data?.fields ?? [];
  const typedInputs = (texts: Record<string, string>) => {
    const kept = flowFields.filter((f) => !f.secret && (texts[f.name] ?? '').trim() !== '');
    const read = readFields(kept, texts);
    // One that was emptied, or is kept empty, stays so: left out, the flow's default came back.
    const empty = flowFields.flatMap((f) => {
      const value = emptyValue(f.type);
      const had = !!f.text.trim() || Object.hasOwn(config.data?.inputs ?? {}, f.name);
      const blank = !f.secret && !f.required && texts[f.name]?.trim() === '';
      return blank && had && value !== undefined ? [[f.name, value] as const] : [];
    });
    return 'error' in read ? {} : { ...read.inputs, ...Object.fromEntries(empty) };
  };
  /** Read again, the texts start from what is kept now; what is typed in secret inputs stays. */
  const startAgain = () =>
    setTexts((t) =>
      Object.fromEntries(
        Object.entries(t).filter(([n]) => flowFields.some((f) => f.name === n && f.secret)),
      ),
    );
  const savedNote = useRef<HTMLParagraphElement>(null);
  /** The texts now, and as Keep as start values sent them: typing meanwhile is not kept yet. */
  const textsNow = useRef(texts);
  textsNow.current = texts;
  const sentTexts = useRef(texts);
  const secretsOf = (names: ReadonlySet<string>) =>
    new Set([...names].filter((n) => flowFields.some((f) => f.name === n && f.secret)));
  const typedAfter = (names: ReadonlySet<string>) =>
    new Set(
      [...names].filter(
        (n) =>
          flowFields.some((f) => f.name === n && f.secret) ||
          textsNow.current[n] !== sentTexts.current[n],
      ),
    );
  const keeping = useChangedSince({
    body: () => ({ inputs: typedInputs(texts) }),
    opened: { inputs: typedInputs(Object.fromEntries(flowFields.map((f) => [f.name, f.text]))) },
    was: { inputs: config.data?.inputs ?? {} },
    send: (b) => api.changeLaunchConfig(id, b),
    done: (changed, merged) => {
      setError(undefined);
      if (merged) startAgain();
      if (merged) own.current = secretsOf(own.current);
      config.reload();
      // The kept values are the form's start values now: no longer unsaved.
      form.reload();
      setTyped(merged ? secretsOf : typedAfter);
      setSaved(
        `Start values kept: ${Object.keys(changed.inputs).join(', ') || 'none'}. Secret inputs are stored one by one, with Store this value.`,
      );
    },
    drop: () => {
      setError(undefined);
      startAgain();
      own.current = secretsOf(own.current);
      setTyped(secretsOf);
      config.reload();
      form.reload();
    },
    labels: { inputs: 'Start values' },
    after: () => savedNote.current,
  });
  // The settings change what the launch form starts with (its start values, its form): back from
  // them, it is read again.
  const tabBefore = useRef(tab);
  const readAgain = [config.reload, form.reload] as const;
  // biome-ignore lint/correctness/useExhaustiveDependencies: on a change of the tab only
  useEffect(() => {
    if (tabBefore.current === 'settings' && tab !== 'settings') {
      // Kept before, and maybe set anew there: only what is not saved stays.
      own.current = typed;
      for (const read of readAgain) read();
    }
    tabBefore.current = tab;
  }, [tab]);
  const c = config.data;
  // AFS-152: a project or a configuration not there (or not shared): what was looked for, with a
  // way back to a page the person can open.
  if (!project.loading && !project.data)
    return <MissingProject workspace={workspace} project={key} state={project} />;
  if (config.error && project.data)
    return <MissingConfig workspace={workspace} project={project.data} id={id} state={config} />;
  if (!c || !project.data)
    return (
      <>
        <Crumbs workspace={workspace} project={key} last="Operation" />
        <PageHead title="Operation" />
        <Loading state={config.error ? config : project} />
      </>
    );

  /** What the fields are drawn from; nothing is launched while the form itself cannot be read. */
  const drawn = form.data ?? (form.error ? lastForm.current : undefined);
  const fields = drawn?.fields ?? [];
  const level = me.admin ? 'rw' : flowLevel(access, c.flowFile);
  const mayLaunch = atLeast(level, 'operator');
  const mayManage = atLeast(level, 'rw');
  // AFS-179: a debug run shows the hosts' variables: rw, or operator where the workspace allows.
  const mayDebug = mayManage || (atLeast(level, 'operator') && !!access?.operatorsDebug);
  // AFS-401 (ADR-0042 §5): the launch form's fields first; the rest behind "All inputs", for
  // who may change the flow. Who may not is held to the form (the server checks it too).
  const launchForm = drawn?.launchForm;
  const asked = launchForm?.fields ?? [];
  const rest = fields.filter((f) => !asked.some((a) => a.name === f.name));
  const request = () => ({
    ...(mode ? { mode } : {}),
    // AFS-403: a draft's run names its kept commit by its id, and no branch or commit.
    ...placeOf(ref.trim(), commit.trim()),
    ...(limit !== undefined ? { limit: limit.trim() } : {}),
    ...(readInventory ? { readInventory: true } : {}),
    ...(extraNow.length
      ? { typedHosts: { hosts: extraNow, ...(extraGroup ? { group: extraGroup } : {}) } }
      : {}),
    inputs: givenTexts(
      {
        ...Object.fromEntries(
          Object.entries(texts).filter(
            ([name]) =>
              fields.some((f) => f.name === name) &&
              // A value kept from a run ("Change and run") of an input the form does not ask.
              !(launchForm?.limited && !asked.some((a) => a.name === name)),
          ),
        ),
        // What an asked field shows is what runs: a host list starts with the form's own value,
        // not the configuration's.
        ...Object.fromEntries(asked.map((a) => [a.name, texts[a.name] ?? a.text])),
      },
      fields,
    ),
  });
  const formErrors =
    form.failure instanceof ApiError
      ? form.failure.details.problems?.find((p) => p.errors?.length)?.errors
      : undefined;
  const flowErrors = problems.find((p) => p.errors?.length)?.errors;
  // AFS-187: a flow that cannot be read is said once on the page: the banner above (it is gone)
  // or the errors below; the rest of the Launch tab, which reads the flow too, does not repeat it.
  const flowUnread =
    !!c.flowGone ||
    (form.failure instanceof ApiError &&
      !!form.failure.details.problems?.some((p) => p.field === 'flowFile'));
  /** A refusal may be of a newer commit than the form's: it is read again, what is typed stays. */
  const readAfterRefusal = () => {
    refusedOn.current = form.data;
    form.reload();
  };
  const refused = (e: unknown) => {
    if (e instanceof ApiError && e.details.problems?.length) {
      readAfterRefusal();
      setProblems(e.details.problems);
      const general = e.details.problems.filter((p) => !p.field || !isShown(p.field));
      setError(general.length ? general.map((p) => p.message).join(' ') : undefined);
    } else setError(messageOf(e));
  };
  const isShown = (field: string) =>
    ['ref', 'commit', 'limit', 'mode'].includes(field) || fields.some((f) => f.name === field);
  const problemOf = (field: string) => problems.find((p) => p.field === field)?.message;
  const known = hostNames.data
    ? new Set([...hostNames.data.hosts, ...hostNames.data.groups])
    : undefined;
  const pickable = (value: string) =>
    !!known?.size &&
    !hostNames.data?.dynamic &&
    !hostNames.data?.unread &&
    listNames(value).every((n) => known.has(n));
  // AFS-140: a problem goes once the field it is about is changed.
  const settle = (field: string) =>
    setProblems((before) =>
      before.some((p) => p.field === field) ? before.filter((p) => p.field !== field) : before,
    );
  /** A field's value changed: kept, marked as typed, and its problem is no longer said. */
  const change = (name: string, text: string) => {
    own.current = new Set([...own.current, name]);
    setTexts((t) => ({ ...t, [name]: text }));
    setTyped((names) => (names.has(name) ? names : new Set([...names, name])));
    settle(name);
  };
  const start = (what: 'check' | 'launch' | 'debug' | 'save') => {
    setBusy(what);
    setProblems([]);
    setError(undefined);
    setFormMoved(undefined);
    refusedOn.current = undefined;
    setScenariosSaid(undefined);
    setSaved(undefined);
    if (what !== 'save') setResult(undefined);
  };

  const check = async () => {
    start('check');
    setHosts(undefined);
    try {
      const asked = request();
      setResult(await api.checkLaunch(c.id, asked));
      resultOf.current = JSON.stringify(asked);
      land(() => document.getElementById('would-run'));
      // Who may launch also sees the hosts: reading them starts a container in the image.
      if (mayLaunch) {
        setHosts('reading');
        api.launchFacts(c.id, asked).then(setHosts, (e) => setHosts({ error: messageOf(e) }));
      }
    } catch (e) {
      refused(e);
      land(() => checkButton.current);
    } finally {
      setBusy(undefined);
    }
  };
  /**
   * AFS-482: what a launch would run now is not what this page shows: nothing ran, the page says
   * what moved and shows it as it is now, and the next press asks about that.
   */
  const showMoved = (words: string, fresh?: LaunchCheck, of?: string) => {
    setProblems([]);
    setError(words);
    setResult(fresh);
    resultOf.current = fresh ? of : undefined;
    setHosts(undefined);
    config.reload();
    form.reload();
    hostNames.reload();
    rereadInventory();
  };
  /** AFS-179: `debug` is Debug beside Launch: a debug run (variables at each pause). */
  const launch = async (debug = false) => {
    if (launching.current) return;
    launching.current = true;
    try {
      await launchOnce(debug);
    } finally {
      launching.current = false;
    }
  };
  const launchOnce = async (debug: boolean) => {
    const on = onPage();
    // AFS-410: Enter in a field launches too: the button's reason stands, nothing starts.
    if (offWhy) {
      setError(offWhy);
      return;
    }
    // AFS-134: a real run changes the hosts: asked first, with what it runs and where.
    const real = (mode ?? form.data?.mode ?? c.mode) === 'real';
    // AFS-191: what the inventory says of the targets and the limit as they are now; read here
    // when Launch comes before the form read them.
    let facts = liveNow;
    let unreadWhy: string | undefined;
    if (!facts && hasTargets && mayRead) {
      setBusy('launch');
      facts = await api.launchFacts(c.id, request()).catch((e) => {
        unreadWhy = messageOf(e);
        return undefined;
      });
      setBusy(undefined);
    }
    const none = noHostWhy(facts);
    const unknown = facts?.facts?.unknown ?? [];
    // AFS-427: what the inventory lacks as read for this launch, also when the form had not read it.
    const adding = extraAdd && mayAddHosts && unknown.length > 0;
    const skipped = none
      ? ` No host would run: ${none}.`
      : unknown.length
        ? adding
          ? ` Added to the inventory for this run: ${unknown.join(', ')}.`
          : ` Not in the inventory, so nothing runs there: ${unknown.join(', ')}.`
        : '';
    if (real && scenariosBlock) {
      // AFS-368 (R3E3-3): a flow with no scenarios is told so, not to run them.
      const commit = form.data?.commit;
      const read = await api
        .scenarios(c.project, c.flowFile, commit ? { commit } : {})
        .catch(() => undefined);
      const none = !!read && !read.hasScenarios;
      const why = none
        ? `${form.data?.flow.name ?? 'The flow'} has no scenarios${commit ? ` at ${commit.slice(0, 7)}` : ''}, and real runs of this operation need passing scenarios: add scenarios to the flow (in VS Code, or ask an agent), or launch a check run.`
        : 'Real runs of this operation need passing scenarios: run the scenarios first, or launch a check run.';
      setNoScenarios(none);
      setScenariosSaid(undefined);
      setProblems([{ field: 'scenarios', message: why }]);
      setError(why);
      readAfterRefusal();
      return;
    }
    // AFS-436, AFS-482: what the server would run now is read once more, and held to what this
    // person has on the screen: What would run's answer for the same request, else what the form
    // shows. The launch then runs that plan or nothing; without a plan there is no launch.
    const asked = {
      ...request(),
      ...(adding
        ? { typedHosts: { hosts: unknown, ...(extraGroup ? { group: extraGroup } : {}) } }
        : {}),
    };
    const launchButton = () =>
      document.querySelector<HTMLElement>(debug ? '[data-launch-debug]' : '[data-launch]');
    const key = JSON.stringify(asked);
    // The form is read again a moment after a branch or commit is typed: until then what it shows
    // is of the one before, and the question names the commit.
    const readAt = commit.trim()
      ? !!form.data?.commit.startsWith(commit.trim())
      : !ref.trim() || form.data?.ref === ref.trim();
    const moved = (fresh: LaunchCheck): string | undefined => {
      if (result && resultOf.current === key)
        return result.expect === fresh.expect
          ? undefined
          : planChangedWords(result.plan, fresh.plan, 'this page showed it');
      if (!form.data) return undefined;
      const facts = screenFacts(form.data, c, {
        mode: mode ?? form.data.mode,
        limitTyped: limit !== undefined,
        readAt,
        readInventory,
      });
      return movedWords(facts, fresh.plan);
    };
    let shown: LaunchCheck | undefined;
    try {
      shown = await api.checkLaunch(c.id, asked);
    } catch (e) {
      // A devices question is asked below, with the plan of the devices that remain.
      if (!(e instanceof ApiError && e.code === 'confirm_devices')) {
        refused(e);
        land(launchButton);
        return;
      }
    }
    const words = shown && moved(shown);
    if (words) {
      showMoved(words, shown, key);
      land(launchButton);
      return;
    }
    if (real) {
      const where = limitText.trim() ? ` limited to ${limitText.trim()}` : '';
      // AFS-208: and on how many hosts, when the inventory said.
      const count = none ? undefined : (facts?.limited?.count ?? facts?.facts?.count);
      // AFS-410: and which: the dialog repeats the devices' names.
      const names = facts?.limited?.hosts ?? facts?.facts?.hosts ?? [];
      const on = count
        ? ` on ${devicesWord(count)}${names.length ? ` (${namesLine(names, count, 10)})` : ''}`
        : '';
      const why = unreadWhy ?? facts?.factsError;
      const notKnown =
        !none && count === undefined && why && !form.data?.dynamic
          ? ` On which devices is not known: ${why.replace(/[.\s]+$/, '')}.`
          : '';
      // AFS-205: and that it pauses, step by step.
      const pauses = debug
        ? ' It is a debug run: it pauses at your pause points and where a host fails, and shows the hosts’ variables there.'
        : stepped
          ? atPoints
            ? ' It pauses at your pause points until you say Step or Continue.'
            : ' It pauses before each step until you say Step or Continue.'
          : '';
      // R6T6: a branch or commit typed here is not where this operation runs every day.
      const typedCommit = commit.trim();
      const typedRef = typedCommit ? '' : ref.trim();
      const goesAt = shown?.plan.commit ?? typedCommit;
      const commitNow =
        typedCommit || typedRef || !readAt
          ? `${goesAt ? ` at commit ${String(goesAt).slice(0, 7)}` : ''}${typedRef ? ` of branch ${typedRef}` : ''}`
          : '';
      // AFS-463: and the devices its steps reach besides those.
      const stepsToo = (shown?.plan?.stepDevices ?? [])
        .map((s) => ` Also: ${stepDevicesWords(s)}.`)
        .join('');
      // AFS-611: the last place that says it before hosts are left without their rollback.
      const cutShort = (form.data?.happens?.cutShort ?? []).map((l) => ` ${l}.`).join('');
      if (
        !(await ask(
          `Run ${form.data?.flow.name ?? c.name} for real${commitNow}${on}${where}? It changes the hosts it reaches.${cutShort}${notKnown}${stepsToo}${pauses}${skipped}`,
          { yes: 'Run for real', cancelFirst: true },
        ))
      )
        return;
    } else if (
      skipped &&
      !(await ask(`Launch the check run?${skipped}`, { yes: none ? 'Launch anyway' : 'Launch' }))
    )
      return;
    start(debug ? 'debug' : 'launch');
    try {
      // AFS-177: step by step, with this person's pause points on the flow (Continue stops there).
      // AFS-179: a debug run takes their settings (conditions, hit counts, log messages) and
      // failure filters too.
      const mine =
        stepped || debug
          ? await api.pausePoints(c.project, c.flowFile).catch(() => undefined)
          : undefined;
      const points = mine?.points ?? [];
      const minutes = Number(stepWait);
      // The first launch runs the plan asked about above; one after a devices question is checked
      // again (it runs on the devices just confirmed).
      let first = shown?.expect;
      const planned = async (id: string, body: Parameters<typeof api.launch>[1]) => {
        let expect = first;
        first = undefined;
        if (!expect) {
          // `step` is not part of a check.
          const { step: _step, ...facts } = body;
          shown = await api.checkLaunch(id, facts);
          const words = moved(shown);
          if (words) throw new PlanMoved(words);
          expect = shown.expect;
        }
        return api.launch(id, { ...body, expect }, on);
      };
      const run = await launchHeld(
        c.id,
        {
          ...asked,
          ...(stepped || debug
            ? {
                step: {
                  // AFS-205: before each step, or only at the pause points (when there are some).
                  // AFS-179: a debug run pauses at the pause points (before each step without any)
                  // unless Step by step says before each. AFS-264: or "Pause before the first step".
                  every: debug
                    ? firstStep || (stepped && !atPoints) || points.length === 0
                    : !(atPoints && points.length > 0),
                  points,
                  ...(stepWait.trim() && Number.isInteger(minutes) && minutes > 0
                    ? { timeoutMinutes: minutes }
                    : {}),
                  ...(debug
                    ? {
                        debug: true,
                        pauseOnFailure: mine?.failures?.failed !== false,
                        ...(mine?.failures ? { failures: mine.failures } : {}),
                      }
                    : {}),
                },
              }
            : {}),
        },
        planned,
      );
      release();
      navigate(`/runs/${run.id}`);
    } catch (e) {
      if (e instanceof PlanMoved) showMoved(e.message);
      else if (e instanceof ApiError && e.code === 'plan_changed')
        showMoved(planChangedWords(shown?.plan, e.details.plan));
      else refused(e);
      setBusy(undefined);
      // AFS-368 (R3E3-2): Launch was disabled while it asked: the focus goes back to it (as a
      // scenarios refusal leaves it), not to the page's body; the refusal is said above it.
      land(launchButton);
    }
  };
  /** The typed values of the inputs that are not secret become the configuration's. */
  const keep = async () => {
    start('save');
    // AFS-485: the button is off while it saves, which drops the focus on the page.
    const back = () => land(() => keepButton.current);
    const kept = fields.filter((f) => !f.secret && (texts[f.name] ?? '').trim() !== '');
    const read = readFields(kept, texts);
    if ('error' in read) {
      setProblems([{ field: read.field, message: read.error }]);
      setBusy(undefined);
      back();
      return;
    }
    sentTexts.current = texts;
    try {
      await keeping.save();
    } catch (e) {
      refused(e);
    } finally {
      setBusy(undefined);
      back();
    }
  };
  /** AFS-485: Store and Forget go off or away once pressed: the focus goes to the input they are of. */
  const landSecret = (name: string) =>
    land(() =>
      [...document.querySelectorAll<HTMLElement>('[data-store]')]
        .find((b) => b.dataset.store === name)
        ?.closest('.field')
        ?.querySelector('input'),
    );
  /** AFS-400: what is typed in a secret input is stored, write-only, with the configuration. */
  const store = async (name: string) => {
    const value = texts[name] ?? '';
    if (!value) return;
    start('save');
    try {
      await api.changeLaunchConfig(c.id, { storedInputs: { [name]: value } });
      // What was stored is not kept on the page either.
      setTexts((t) => Object.fromEntries(Object.entries(t).filter(([n]) => n !== name)));
      own.current = new Set([...own.current].filter((n) => n !== name));
      setTyped((names) => new Set([...names].filter((n) => n !== name)));
      form.reload();
      landSecret(name);
      setSaved(`${name} is stored, never to be shown again. Launches use it unless one is typed.`);
    } catch (e) {
      refused(e);
    } finally {
      setBusy(undefined);
    }
  };
  /** AFS-400: the stored value of a secret input is forgotten: launches ask for it again. */
  const forget = async (name: string) => {
    if (
      !(await ask(
        `Forget the stored value of ${name}? Launches, schedules and published operations will need it given.`,
        { yes: 'Forget', danger: true },
      ))
    )
      return;
    start('save');
    try {
      await api.changeLaunchConfig(c.id, { storedInputs: { [name]: null } });
      form.reload();
      landSecret(name);
      setSaved(`The stored value of ${name} is forgotten.`);
    } catch (e) {
      refused(e);
    } finally {
      setBusy(undefined);
    }
  };
  const reread = () => {
    if (ref.trim() !== at.ref || commit.trim() !== at.commit)
      setAt({ ref: ref.trim(), commit: commit.trim() });
  };
  const here = launchAddress(workspace, key, c.id);
  const limitText = limit ?? form.data?.limit ?? '';
  // AFS-147: only what the inventory said of the targets as they are typed now.
  const liveNow = live && live.key === typedKey ? live.reply : undefined;
  /** AFS-272: the mode chosen now: what the button names, and what the summary and choices say. */
  const chosen = mode ?? form.data?.mode ?? c.mode;
  // AFS-427: who has rw may add targets the inventory lacks, to a check run, to a named inventory.
  const mayAddHosts =
    mayManage && chosen === 'check' && !!(form.data?.inventory || form.data?.workspaceInventory);
  const addGroups = (hostNames.data?.groups ?? []).filter((g) => g !== 'all' && g !== 'ungrouped');
  /** AFS-272: how many hosts a real run changes, once the inventory said (none: not said). */
  const hostCount = noHostWhy(liveNow)
    ? undefined
    : (liveNow?.limited?.count ?? liveNow?.facts?.count);
  /**
   * AFS-410: why the launch button is off: a required field is empty, or the devices typed match
   * none (a dynamic inventory decides them when it runs: never refused for that).
   */
  // The launch form's own word on a field it asks wins over the flow's.
  const askedFields = new Map((form.data?.launchForm?.fields ?? []).map((a) => [a.name, a]));
  const emptyRequired = (form.data?.fields ?? []).filter(
    // A secret may come from the run's credentials: the server says when it is missing.
    (f) =>
      (askedFields.get(f.name)?.required ?? f.required) &&
      !f.stored &&
      !f.secret &&
      // Not typed yet: the value the field shows, which is what the launch sends.
      !(texts[f.name] ?? askedFields.get(f.name)?.text ?? f.text).trim(),
  );
  const noDevice = hasTargets && !form.data?.dynamic && liveNow ? noHostWhy(liveNow) : undefined;
  const offWhy = emptyRequired.length
    ? `Fill in ${namesLine(
        emptyRequired.map((f) => f.name),
        emptyRequired.length,
        emptyRequired.length,
      )} first.`
    : noDevice
      ? 'No device to run on: see the targets and the limit.'
      : undefined;
  // The fold opens by itself when something in it has a value, and always when the server points
  // at one of its fields.
  // AFS-426: an operation whose workspace inventory is a plugin's (a launch takes one of its reads).
  const dynamicInventory = form.data?.workspaceInventory?.read !== undefined;
  /** AFS-427: hosts added for this run: what the inventory lacks of the targets, when ticked. */
  const extraNow = extraAdd && mayAddHosts ? (liveNow?.facts?.unknown ?? []) : [];
  const foldOpen =
    ['ref', 'commit', 'limit', 'readInventory'].some((f) => problemOf(f)) ||
    readInventory ||
    liveNow?.limited?.count === 0 ||
    (folded ?? !!(ref || commit || limitText));

  return (
    <>
      <Crumbs workspace={workspace} project={key} last={c.name} />
      <PageHead help="runs.md#operations" title={c.name} lead={c.description} />
      {/* Shown on Runs/Schedules (or before WillRun is ready), where neither WillRun nor Settings is open. */}
      {(tab === 'runs' || tab === 'schedules' || (!tab && !form.data)) && (
        <p className="statusline">
          <span>
            Flow{' '}
            <Link to={flowAddress(workspace, key, c.flowFile)}>
              <FlowLabel file={c.flowFile} names={flowNames} />
            </Link>
          </span>
          <span>
            {c.commit ? 'pinned to ' : ''}
            <Takes config={c} project={project.data} />
          </span>
          <span>
            inventory{' '}
            <InventoryWords
              file={c.inventory}
              kept={c.inventoryId ? { name: c.inventoryName } : undefined}
              none="as ansible.cfg names"
            />
          </span>
          <span>
            {c.environment ? (
              <EnvironmentWords config={c} workspace={workspace} />
            ) : c.eeImage ? (
              <>
                image <code>{c.eeImage}</code>
              </>
            ) : (
              "the server's default image"
            )}
          </span>
          {/* AFS-147: the limit and the credentials by name, as What ran says them. */}
          {c.limit && (
            <span>
              limit <code>{c.limit}</code>
            </span>
          )}
          <span>
            {!c.credentials.length
              ? 'no credentials'
              : c.credentialNames?.length
                ? `${c.credentials.length === 1 ? 'credential' : 'credentials'} ${c.credentialNames.join(', ')}`
                : `${c.credentials.length} ${c.credentials.length === 1 ? 'credential' : 'credentials'}`}
          </span>
          {/* AFS-169: whom its runs tell, as the Settings tab says it. */}
          {c.notify && (
            <span>
              tells {notifyWords(c.notify)}
              <Untold config={c} />
            </span>
          )}
        </p>
      )}
      {c.flowGone && (
        <p className="notice warn" role="status">
          {c.flowGone}:{' '}
          {c.formGoesOn
            ? `launches and schedules of the branch do not start until the flow is back, or the operation is pointed at another flow. Its published form and signed links go on: they run commit ${c.formGoesOn.slice(0, 12)}, which has the flow.`
            : 'it cannot be launched until the flow is back, or the operation is pointed at another flow.'}
        </p>
      )}
      {/* The Launch tab says it in place of its form. */}
      {tab !== 'launch' && c.limit && limitProblem(c.limit) && (
        <p className="notice warn" role="status" data-limit-problem>
          {limitProblem(c.limit)}. Nothing starts with the limit <code>{c.limit}</code>, a schedule
          neither, until it is changed under Settings.
        </p>
      )}
      <Tabs
        label="Operation"
        base={here}
        tabs={[
          { key: '', label: 'Launch' },
          { key: 'runs', label: 'Runs' },
          { key: 'schedules', label: 'Schedules' },
          { key: 'settings', label: 'Settings' },
        ]}
        current={tab === 'runs' || tab === 'schedules' || tab === 'settings' ? tab : ''}
      />

      {tab === 'runs' ? (
        <ConfigRuns config={c} me={me} />
      ) : tab === 'schedules' ? (
        <SchedulesSection
          key={c.id}
          config={c.id}
          form={form.data}
          takes={{
            ...(c.commit ? { pinned: c.commit } : {}),
            branch: c.gitRef ?? project.data.gitRef,
            ...(form.data?.published ? { published: form.data.published } : {}),
          }}
          mayManage={mayManage}
          me={me}
          flowTo={flowAddress(workspace, key, c.flowFile)}
        />
      ) : tab === 'settings' ? (
        mayManage ? (
          <>
            <section className="panel" aria-label="Settings">
              <ConfigForm
                key={c.id}
                workspace={workspace}
                project={project.data}
                existing={c}
                onSaved={() => {
                  // The launch form is of the settings: it is read again with them.
                  config.reload();
                  form.reload();
                }}
              />
            </section>
            {/* AFS-401: the configuration as an action: its launch form, with its other settings. */}
            <LaunchFormSection key={`f-${c.id}`} config={c.id} />
            <DeleteConfig key={`d-${c.id}`} config={c} to={base(workspace, key)} />
          </>
        ) : (
          <>
            <section className="panel" aria-label="Settings">
              <SettingsFacts config={c} project={project.data} workspace={workspace} />
              <p className="muted">Changing them needs read and write on this flow.</p>
            </section>
            <LaunchFormSection key={`f-${c.id}`} config={c.id} />
          </>
        )
      ) : (
        <>
          {/* AFS-272: the form and, beside it on a wide screen, what will run. */}
          <div className="launch-grid">
            <section className="panel" aria-label="Launch">
              {/* The server says what is missing or wrong, at each field: the browser does not stop
                the question first. */}
              <form
                className="form"
                noValidate
                onSubmit={(e) => {
                  e.preventDefault();
                  void (mayLaunch ? launch() : check());
                }}
                // AFS-272: Ctrl+Enter launches from any field, a text area too (where Enter is a
                // new line).
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey)) return;
                  e.preventDefault();
                  // A key held down repeats: it is one launch.
                  if (e.repeat) return;
                  if (!busy && form.data) void (mayLaunch ? launch() : check());
                }}
                aria-describedby={error ? 'launch-error' : undefined}
              >
                {/* AFS-214: Change and run: filled from a run, and what differs. */}
                {draftRun && (
                  <p className="notice" role="status" data-draft-run>
                    This runs the flow's <strong>draft</strong> as it was when you pressed Check,
                    not what is saved: in check mode only, and nothing reaches the branch. Save the
                    draft to run it for real.
                  </p>
                )}
                {filledFrom && (
                  <p className="notice" role="status" data-filled-from>
                    {filledFrom}
                  </p>
                )}
                {/* AFS-164: a flow with errors: which, each a link to its step. */}
                {formErrors ? (
                  <FlowErrorsNote
                    errors={formErrors}
                    to={flowAddress(workspace, key, c.flowFile)}
                    edit={mayManage}
                  />
                ) : c.flowGone ? null : (
                  <Loading state={form} />
                )}
                {!form.data && drawn && (
                  <p className="muted small" role="note" data-form-kept>
                    The fields below are of commit {drawn.commit.slice(0, 7)}, with what you typed.
                    Correct the branch or commit to run.
                  </p>
                )}
                {form.data && !draftRun && (
                  <WhichCommit
                    form={form.data}
                    asked={at.ref || at.commit}
                    mayChoose={mayManage}
                    onCommit={(to) => {
                      setRef('');
                      // The operation's own commit needs no typing for who runs it anyway.
                      const typed = mayManage ? to : '';
                      setCommit(typed);
                      setAt({ ref: '', commit: typed });
                    }}
                  />
                )}
                {form.data && (
                  <OperationValues
                    config={c.id}
                    name={c.name}
                    inputs={c.inputs}
                    form={form.data}
                    published={form.data.published?.commit}
                    settings={`${here}/settings`}
                    mayChange={mayManage}
                    onChanged={() => {
                      setError(undefined);
                      setProblems([]);
                      config.reload();
                      form.reload();
                    }}
                  />
                )}
                {!!form.data?.schedulesUnused?.length && (
                  <p className="notice warn" role="status" data-schedules-unused>
                    {form.data.schedulesUnused.length === 1 ? 'Its schedule' : 'Its schedules'}{' '}
                    {form.data.schedulesUnused
                      .map((s) => `${s.name} (${s.inputs.join(', ')})`)
                      .join(', ')}{' '}
                    {form.data.schedulesUnused.length === 1 ? 'keeps' : 'keep'} a value for an input
                    the flow does not take, and will launch nothing until that is settled on the{' '}
                    <Link to={`${base(workspace, key)}/launch/${c.id}/schedules`}>
                      Schedules tab
                    </Link>
                    .
                  </p>
                )}
                {fields.length === 0 && form.data && (
                  <p className="muted">The flow takes no inputs.</p>
                )}
                {/* AFS-401 (ADR-0042 §5): what the launch form asks, in its words, first. */}
                {asked.map((a) => (
                  <ActionInput
                    key={a.name}
                    field={a}
                    value={texts[a.name] ?? a.text}
                    {...(problemOf(a.name) ? { problem: problemOf(a.name) as string } : {})}
                    onChange={(text) => change(a.name, text)}
                    {...(a.hosts ? { hosts: picksFor(a, hostNames) } : {})}
                  />
                ))}
                {launchForm && rest.length > 0 && (
                  <p className="muted small" data-launch-rest>
                    {launchForm.limited ? (
                      <>
                        The other {rest.length === 1 ? 'input runs' : `${rest.length} inputs run`}{' '}
                        with this operation's values: changing them needs read and write on this
                        flow.
                      </>
                    ) : (
                      <button
                        type="button"
                        className="link"
                        aria-expanded={allInputs}
                        onClick={() => setAllInputs(!allInputs)}
                      >
                        {allInputs
                          ? "Only what the operation's form asks"
                          : `All inputs (${rest.length} more)`}
                      </button>
                    )}
                  </p>
                )}
                {(launchForm ? (launchForm.limited || !allInputs ? [] : rest) : fields).map((f) => {
                  const classic = (
                    <InputField
                      key={f.name}
                      field={f}
                      value={texts[f.name] ?? f.text}
                      problem={problemOf(f.name)}
                      onChange={(text) => change(f.name, text)}
                      groups={groups}
                      {...(mayManage && f.secret
                        ? {
                            onForget: () => void forget(f.name),
                            onStore: () => void store(f.name),
                          }
                        : {})}
                      {...(f.targets && mayLaunch ? { onReread: rereadInventory } : {})}
                      {...(inventoryReadAt ? { readAt: inventoryReadAt } : {})}
                      {...(groupsWhy ? { groupsWhy } : {})}
                      {...(form.data?.origins?.[f.name]
                        ? { origin: form.data.origins[f.name] }
                        : {})}
                      {...(groupCounts ? { counts: groupCounts } : {})}
                      {...(f.targets &&
                      liveNow &&
                      !problemOf(f.name) &&
                      // said once: under the groups already
                      !(groupsWhy && liveNow.factsError === groupsWhy)
                        ? {
                            warning: (
                              <>
                                <TargetsWarning
                                  reply={liveNow}
                                  name={f.name}
                                  added={extraNow.length ? extraGroup : undefined}
                                />
                                {/* AFS-427: rw adds what the inventory lacks, for a check run. */}
                                {mayAddHosts && !!liveNow.facts?.unknown.length && (
                                  <span className="typed-hosts" data-typed-hosts>
                                    <label>
                                      <input
                                        type="checkbox"
                                        checked={extraAdd}
                                        onChange={(e) => setExtraAdd(e.target.checked)}
                                      />{' '}
                                      Add {liveNow.facts.unknown.length === 1 ? 'it' : 'them'} to
                                      the inventory for this check run
                                    </label>
                                    {extraAdd && (
                                      <label>
                                        In group{' '}
                                        <select
                                          value={extraGroup}
                                          onChange={(e) => setExtraGroup(e.target.value)}
                                        >
                                          <option value="">all (no group)</option>
                                          {addGroups.map((g) => (
                                            <option key={g} value={g}>
                                              {g}
                                            </option>
                                          ))}
                                        </select>
                                      </label>
                                    )}
                                    {problemOf('typedHosts') && (
                                      <small className="error-text" role="alert">
                                        {problemOf('typedHosts')}
                                      </small>
                                    )}
                                  </span>
                                )}
                              </>
                            ),
                          }
                        : {})}
                    />
                  );
                  // A host list is picked from the inventory when its names can be read and the
                  // value is names of it; a pattern (edge:!sw-edge-01) is typed, as before.
                  if (f.type !== 'host_list' || !pickable(texts[f.name] ?? f.text)) return classic;
                  if (typedHosts.has(f.name))
                    return (
                      <Fragment key={f.name}>
                        {classic}
                        <p className="small">
                          <button
                            type="button"
                            className="link"
                            onClick={() =>
                              setTypedHosts((n) => new Set([...n].filter((x) => x !== f.name)))
                            }
                          >
                            Pick {f.name} from the inventory
                          </button>
                        </p>
                      </Fragment>
                    );
                  return (
                    <Fragment key={f.name}>
                      <ActionInput
                        field={{
                          name: f.name,
                          label: f.name,
                          ...(f.description ? { help: f.description } : {}),
                          type: 'host_list',
                          required: f.required,
                          hosts: true,
                          text: f.text,
                        }}
                        value={texts[f.name] ?? f.text}
                        {...(problemOf(f.name) ? { problem: problemOf(f.name) as string } : {})}
                        onChange={(text) => change(f.name, text)}
                        hosts={picksFor(
                          { name: f.name, label: f.name, required: f.required, text: '' },
                          hostNames,
                        )}
                      />
                      <p className="small">
                        <button
                          type="button"
                          className="link"
                          onClick={() => setTypedHosts((n) => new Set([...n, f.name]))}
                        >
                          Type a pattern for {f.name} instead
                        </button>
                      </p>
                    </Fragment>
                  );
                })}
                {/* Rarely typed, so folded; AFS-138: above Mode and the buttons, so a limit is seen before
                  Launch. */}
                <Fold
                  summary={
                    dynamicInventory
                      ? 'Another branch or commit, a limit, a fresh read of the inventory'
                      : 'Another branch or commit, a limit'
                  }
                  open={foldOpen}
                  onToggle={setFolded}
                >
                  <div className="pair">
                    <Labelled
                      label="Branch"
                      // AFS-152: a field that cannot be typed in says why.
                      hint={
                        mayManage
                          ? `Empty: ${c.commit ? 'the pinned commit' : (c.gitRef ?? project.data.gitRef)}`
                          : // AFS-191: why it cannot be typed in is said once, under the pair.
                            `Runs ${c.commit ? 'the pinned commit' : (c.gitRef ?? project.data.gitRef)}`
                      }
                      problem={problemOf('ref')}
                    >
                      {(props) => (
                        <input
                          {...props}
                          list="branches"
                          value={ref}
                          onChange={(e) => {
                            setRef(e.target.value);
                            settle('ref');
                          }}
                          onBlur={reread}
                          disabled={!mayManage || !!draftRun}
                          spellCheck={false}
                        />
                      )}
                    </Labelled>
                    <datalist id="branches">
                      {branches.data?.map((b) => (
                        <option key={b} value={b} />
                      ))}
                    </datalist>
                    <Labelled
                      label="Or a commit"
                      hint={mayManage ? 'As shown here (12 digits) or in full' : undefined}
                      problem={problemOf('commit')}
                    >
                      {(props) => (
                        <input
                          {...props}
                          value={commit}
                          onChange={(e) => {
                            setCommit(e.target.value);
                            settle('commit');
                          }}
                          onBlur={reread}
                          disabled={!mayManage || !!draftRun}
                          pattern={COMMIT_PATTERN}
                          title={COMMIT_TITLE}
                          spellCheck={false}
                        />
                      )}
                    </Labelled>
                  </div>
                  {mayLaunch && !mayManage && (
                    <p className="muted">
                      You launch what the operation names: another branch or commit needs read and
                      write access.
                    </p>
                  )}
                  <Labelled
                    label="Limit"
                    // AFS-191: emptied, the run has no limit, not the configuration's.
                    hint={`Ansible's --limit: fewer hosts than the flow starts on.${formLimit ? ' Empty: no limit.' : ''}`}
                    problem={problemOf('limit')}
                  >
                    {(props) => (
                      <input
                        {...props}
                        value={limitText}
                        onChange={(e) => {
                          setLimit(e.target.value);
                          settle('limit');
                        }}
                        spellCheck={false}
                      />
                    )}
                  </Labelled>
                  {liveNow?.limited && <LimitWarning limited={liveNow.limited} />}
                  {dynamicInventory && mayLaunch && (
                    <div className={`field${problemOf('readInventory') ? ' invalid' : ''}`}>
                      <label>
                        <input
                          type="checkbox"
                          checked={readInventory}
                          onChange={(e) => setReadInventory(e.target.checked)}
                        />{' '}
                        Read the inventory again before the run
                      </label>
                      <p className="muted small">
                        For a device just added at its source. Off, the run uses its last good
                        answer, as the hosts above.
                      </p>
                      {problemOf('readInventory') && (
                        <p className="error-text">{problemOf('readInventory')}</p>
                      )}
                    </div>
                  )}
                </Fold>
                {/* AFS-206: the mode and step by step are for who may launch; a reader checks the
                  configuration as it is. */}
                {mayLaunch && (
                  <>
                    {/* AFS-272 (ADR-0039 §8): Check or Real, each saying what it does. A check run is
                      Ansible's check mode, which still runs tasks marked check_mode: false. */}
                    <fieldset className="choices mode-choice" data-mode-choice>
                      <legend>Mode</legend>
                      {(['check', 'real'] as const).map((m) => (
                        <label key={m} className={`mode-option ${m}`}>
                          <input
                            type="radio"
                            name="mode"
                            value={m}
                            checked={chosen === m}
                            disabled={!!draftRun && m === 'real'}
                            onChange={() => setMode(m)}
                          />
                          <span className="mode-option-text">
                            <ModeBadge mode={m} long />
                            <span className="muted small">
                              {m === 'check'
                                ? "Ansible's check mode: tasks report changes; check_mode: false still runs. Approvals pass by themselves."
                                : `It changes the hosts${hostCount !== undefined ? `: ${hostsWord(hostCount)}` : ''}. Approvals wait for a decision.`}
                            </span>
                          </span>
                        </label>
                      ))}
                    </fieldset>
                    {/* AFS-177: a step-by-step run pauses before each step; its page has Step and Continue. */}
                    <label className="inline launch-step">
                      <input
                        type="checkbox"
                        checked={stepped}
                        data-launch-step
                        onChange={(e) => setStepped(e.target.checked)}
                      />
                      Step by step: pause for Step, Continue or Stop
                    </label>
                    {/* AFS-205: what the API offers: where it pauses, and how long a pause waits. */}
                    {stepped && (
                      <fieldset className="choices launch-step-options" data-launch-step-options>
                        <legend className="sr-only">Where it pauses</legend>
                        <label className="inline">
                          <input
                            type="radio"
                            name="step-where"
                            checked={!atPoints}
                            onChange={() => setAtPoints(false)}
                          />
                          Before each step
                        </label>
                        <label className="inline">
                          <input
                            type="radio"
                            name="step-where"
                            checked={atPoints}
                            disabled={!myPoints.data?.length}
                            onChange={() => setAtPoints(true)}
                          />
                          {myPoints.data?.length
                            ? `Only at your ${myPoints.data.length} pause point${myPoints.data.length === 1 ? '' : 's'}`
                            : 'Only at your pause points (none yet: add them on the flow, right-click a step)'}
                        </label>
                        <label className="inline launch-step-wait">
                          A pause waits{' '}
                          <input
                            type="number"
                            min={1}
                            max={1440}
                            inputMode="numeric"
                            placeholder="60"
                            value={stepWait}
                            onChange={(e) => setStepWait(e.target.value)}
                            aria-label="Minutes a pause waits"
                            data-launch-step-wait
                          />{' '}
                          minutes at most, then the run stops by itself
                        </label>
                      </fieldset>
                    )}
                  </>
                )}
                {/* AFS-45: a real run refused for its scenarios: why, and Run scenarios. */}
                {error && problems.some((p) => p.field === 'scenarios') ? (
                  <div
                    className="notice error"
                    role="alert"
                    id="launch-error"
                    data-scenarios-refused
                  >
                    <p>
                      <ServerSentence text={error} />
                    </p>
                    <p className="actions">
                      {mayLaunch && !noScenarios ? (
                        <button
                          type="button"
                          disabled={checkingScenarios}
                          aria-busy={checkingScenarios || undefined}
                          data-refusal-run-scenarios
                          onClick={async () => {
                            setCheckingScenarios(true);
                            // AFS-575: the commit a run would take now, not the one this form
                            // was read at.
                            const now = await api
                              .launchForm(c.id, {
                                ...(mode ? { mode } : {}),
                                ...placeOf(ref.trim(), commit.trim()),
                              })
                              .catch(() => undefined);
                            if (now && now.commit !== form.data?.commit) readAfterRefusal();
                            const done = await runCheck(
                              c.project,
                              c.flowFile,
                              now?.commit ?? form.data?.commit,
                            );
                            setCheckingScenarios(false);
                            setScenariosSaid(done);
                            setScenariosAsked((n) => n + 1);
                            // AFS-368: the button was disabled while it checked: the focus goes
                            // to what the check said.
                            land(() => scenariosSaidRef.current);
                          }}
                        >
                          {checkingScenarios ? 'Checking…' : 'Run scenarios'}
                        </button>
                      ) : null}
                      <Link to={scenariosAddress(flowAddress(workspace, key, c.flowFile))}>
                        The flow's scenarios
                      </Link>
                    </p>
                    {scenariosSaid ? (
                      <p className="small" role="status" tabIndex={-1} ref={scenariosSaidRef}>
                        {checkWords(scenariosSaid, scenariosNow)}
                      </p>
                    ) : scenariosNow?.check &&
                      scenariosNow.commit === form.data?.commit &&
                      !form.loading &&
                      !checking(scenariosNow.check.state) ? (
                      // The refusal's words are of when it refused; the check may have ended since.
                      <p className="small" role="status" data-scenarios-now>
                        Now: scenarios at {scenariosNow.commit.slice(0, 7)}: {scenariosNow.words}.
                      </p>
                    ) : null}
                  </div>
                ) : (
                  error &&
                  (flowErrors ? (
                    <FlowErrorsNote
                      id="launch-error"
                      errors={flowErrors}
                      to={flowAddress(workspace, key, c.flowFile)}
                      edit={mayManage}
                    />
                  ) : (
                    <p className="notice error" role="alert" id="launch-error">
                      <ServerSentence text={error} />
                    </p>
                  ))
                )}
                {problems.some((p) => p.field && isShown(p.field)) && !error && (
                  <p className="notice error" role="alert">
                    Some fields need a look: see the ones marked.
                  </p>
                )}
                {formMoved && (
                  <p className="notice warn" role="status" data-form-moved>
                    {formMoved}
                  </p>
                )}
                {saved && (
                  <p className="notice" role="status" ref={savedNote} tabIndex={-1}>
                    {saved}
                  </p>
                )}
                {/* Above the button at every width: "What will happen" is under the form on a phone. */}
                <OlderState lost={form.data?.commitsLost} project={base(workspace, key)} />
                {/* AFS-94: Launch is first and the only filled button. AFS-191: and the form's submit,
                  so Enter in a field launches (asking first as the button does); who may not launch
                  gets What would run. */}
                <div className="actions launch-actions">
                  {mayLaunch && (
                    <button
                      type="submit"
                      className={chosen === 'real' ? 'primary real' : 'primary'}
                      disabled={!!busy || !form.data || !!offWhy}
                      title="Ctrl+Enter"
                      aria-keyshortcuts="Control+Enter"
                      {...(offWhy ? { 'aria-describedby': 'launch-off-why' } : {})}
                      data-launch
                    >
                      {busy === 'launch'
                        ? 'Launching…'
                        : launchWord(chosen === 'real', form.data?.dynamic ? undefined : hostCount)}
                    </button>
                  )}
                  <button
                    type={mayLaunch ? 'button' : 'submit'}
                    ref={checkButton}
                    onClick={mayLaunch ? () => void check() : undefined}
                    disabled={!!busy || !form.data}
                  >
                    {busy === 'check' ? 'Looking…' : 'What would run'}
                  </button>
                  {mayManage && (
                    // AFS-102: it changes the configuration: a button, not a link.
                    <button
                      type="button"
                      className="quiet launch-keep"
                      ref={keepButton}
                      onClick={() => void keep()}
                      disabled={!!busy || !form.data}
                    >
                      Keep as start values
                    </button>
                  )}
                  {/* AFS-179: Debug beside Launch: a debug run, for rw (or operator where the
                    workspace lets operators debug). */}
                  {/* AFS-289: Debug's tick (AFS-264, as in the designer's Debug dialog) sits with
                    Debug, the only button it changes, not with Launch. */}
                  {mayLaunch && mayDebug && (
                    <span className="launch-debug">
                      <button
                        type="button"
                        data-launch-debug
                        title="A debug run: pauses at your pause points and where a host fails, and shows each host's variables there (F5 Continue, F10 Step)"
                        onClick={() => void launch(true)}
                        disabled={!!busy || !form.data || !!offWhy}
                      >
                        {busy === 'debug' ? 'Starting…' : 'Debug'}
                      </button>
                      <label
                        className="inline launch-step"
                        title="For Debug only: also pause before step 1, not only at pause points and host failures"
                      >
                        <input
                          type="checkbox"
                          checked={firstStep}
                          data-launch-first-step
                          onChange={(e) => {
                            const on = e.target.checked;
                            setFirstStep(on);
                            setFirstStepWhy(undefined);
                            if (on || !stepFlow) return;
                            // A debug run with no pause points pauses before step 1 (the server
                            // refuses one that would never pause): the tick stays and says why.
                            void api.pausePoints(stepFlow[0] ?? '', stepFlow[1] ?? '').then(
                              (mine) => {
                                if (mine?.points?.length) return;
                                setFirstStep(true);
                                setFirstStepWhy(
                                  "You have no pause points on this flow: a debug run without them pauses before the first step. Add pause points on the flow's canvas to pause only there.",
                                );
                              },
                              () => undefined,
                            );
                          }}
                        />
                        Pause before the first step
                      </label>
                    </span>
                  )}
                </div>
                {keeping.notice}
                {mayLaunch && offWhy && (
                  <p className="muted small" id="launch-off-why" data-launch-off-why>
                    {offWhy}
                  </p>
                )}
                {firstStepWhy && (
                  <p className="muted small" role="status" data-first-step-why>
                    {firstStepWhy}
                  </p>
                )}
                {!mayLaunch && (
                  <p className="muted">
                    You may see what would run; launching needs operator on this flow.
                  </p>
                )}
              </form>
            </section>
            {form.data && (
              <WillRun
                form={form.data}
                real={chosen === 'real'}
                reply={mayRead ? liveNow : undefined}
                unread={
                  !mayRead
                    ? accessError
                      ? `Not known: ${accessError}`
                      : access
                        ? 'Shown to operators of this flow, who may read its inventory'
                        : undefined
                    : liveError?.key === typedKey
                      ? `Not known: ${liveError.why}`
                      : typedPlace !== readPlace
                        ? 'Not known yet: read at the branch or commit typed once you leave its field'
                        : undefined
                }
                hasTargets={hasTargets}
                config={c}
                workspace={workspace}
                project={key}
                mayRun={mayLaunch}
                scenariosAsked={scenariosAsked}
                onScenariosBlock={setScenariosBlock}
                onScenariosRead={setScenariosNow}
              />
            )}
          </div>
          {result && result.launch.mode === chosen && (
            <WouldRun
              launch={result.launch}
              steps={result.plan?.stepDevices}
              form={result.form}
              hosts={hosts}
              reader={c.where?.reader}
              {...(c.credentialNames ? { names: c.credentialNames } : {})}
            />
          )}
          {!flowUnread && (
            <EnvironmentCheck config={c.id} workspace={workspace} mayManage={mayManage} />
          )}
        </>
      )}
    </>
  );
}

/** AFS-482: a plan read after a devices question is not what the page shows. */
class PlanMoved extends Error {}

/**
 * AFS-208: the repository's inventories at its top (inventory.ini, hosts.yml, an inventory/ folder)
 * when it has no ansible.cfg to name one; undefined when it has one, or before the files are read.
 */
export function inventoryGuess(
  files: readonly { path: string }[] | undefined,
): string[] | undefined {
  if (!files || files.some((f) => f.path === 'ansible.cfg')) return undefined;
  const found = new Set<string>();
  for (const { path } of files) {
    if (/^(inventory|hosts)(\.(ini|ya?ml))?$/.test(path)) found.add(path);
    else if (path.startsWith('inventory/')) found.add('inventory/');
  }
  return [...found].sort();
}

/**
 * The fields of an operation: adding one to a project, or changing `existing`. Who shows
 * it says where to go once it is saved.
 */
function ConfigForm(props: {
  workspace: string;
  project: Project;
  existing?: LaunchConfig;
  onSaved(saved: LaunchConfig): void;
  onCancel?(): void;
}) {
  // AFS-575: read again after somebody else's change, its fields start from what is saved.
  const [again, setAgain] = useState<{ config: LaunchConfig; saved: boolean; turn: number }>();
  return (
    <ConfigFields
      key={again?.turn ?? 0}
      {...props}
      {...(again ? { existing: again.config } : {})}
      justSaved={!!again?.saved}
      anew={!!again}
      onAnew={(config, saved) => setAgain({ config, saved, turn: (again?.turn ?? 0) + 1 })}
    />
  );
}

const CONFIG_LABELS: Record<string, string> = {
  name: 'Name',
  description: 'Description',
  flowFile: 'Flow',
  gitRef: 'Branch',
  commit: 'Pinned commit',
  inventory: 'Inventory',
  inventoryId: 'Workspace inventory',
  eeImage: 'Image',
  environment: 'Environment',
  mode: 'Mode',
  limit: 'Limit',
  credentials: 'Credentials',
  notify: 'Notify',
  targets: 'Where runs go',
  lastResort: 'Last resort',
  requireScenarios: 'Real runs need passing scenarios',
  controllerPlays: 'Plays on the server itself',
};

function ConfigFields({
  workspace,
  project,
  existing,
  onSaved,
  onCancel,
  justSaved,
  anew,
  onAnew,
}: {
  workspace: string;
  project: Project;
  existing?: LaunchConfig;
  onSaved(saved: LaunchConfig): void;
  onCancel?(): void;
  justSaved: boolean;
  /** Drawn anew by a button that went with the old fields: the focus goes to Save. */
  anew: boolean;
  /** Its fields start again from this configuration. */
  onAnew(config: LaunchConfig, saved: boolean): void;
}) {
  const pid = project.id;
  const flows = useLoad(async () => (await api.flows(pid)).flows, [pid]);
  const branches = useLoad(async () => (await api.branches(pid)).branches, [pid]);
  const credentials = useLoad(
    async () => (await api.credentials(workspace)).filter((k) => RUN_KINDS.includes(k.kind)),
    [workspace],
  );
  const environments = useLoad(() => api.environments(workspace), [workspace]);
  const keptInventories = useLoad(() => workspaceInventoryApi.list(workspace), [workspace]);
  const [input, setInput] = useState<LaunchConfigInput>(() =>
    existing
      ? {
          name: existing.name,
          description: existing.description ?? '',
          flowFile: existing.flowFile,
          gitRef: existing.gitRef ?? '',
          commit: existing.commit ?? '',
          inventory: existing.inventory ?? '',
          inventoryId: existing.inventoryId ?? '',
          eeImage: existing.eeImage ?? '',
          environment: existing.environment ?? '',
          mode: existing.mode,
          limit: existing.limit ?? '',
          credentials: existing.credentials,
          requireScenarios: !!existing.requireScenarios,
          controllerPlays: !!existing.controllerPlays,
        }
      : {
          name: '',
          // A flow's page asks for a configuration of that flow (`?flow=`).
          flowFile: new URLSearchParams(window.location.search).get('flow') ?? '',
          mode: 'check',
        },
  );
  // AFS-29: whom its runs tell, and when; typed as names separated by commas.
  const [tellWhen, setTellWhen] = useState<'' | 'failed' | 'ended'>(existing?.notify?.when ?? '');
  const [tellTo, setTellTo] = useState(existing?.notify?.to.join(', ') ?? '');
  // AFS-97: the server's people and groups, suggested while Whom is typed.
  const recipients = useLoad(() => api.recipients(workspace).catch(() => []), [workspace]);
  const whomId = useId();
  const whom = listSuggestions(
    tellTo,
    (recipients.data ?? []).map((r) => r.name),
  );
  const [problem, setProblem] = useState<{
    field?: string;
    message: string;
    errors?: FlowError[];
  }>();
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(justSaved);
  // AFS-362 (R2E3-2): Save is disabled while it saves, which drops the focus on the body: saved,
  // it goes back to Save (the "Saved." note is beside it).
  const saveButton = useRef<HTMLButtonElement>(null);
  const landSaved = useFocusLanding();
  useEffect(() => {
    if (anew) landSaved(() => saveButton.current);
  }, [anew, landSaved]);
  // AFS-337: where its runs go: the targets as rows, and the last resort or none.
  const [targets, setTargets] = useState(() => draftsOf(existing?.targets));
  const [noResort, setNoResort] = useState(existing?.lastResort === 'none');
  const choices = useTargetChoices(workspace);
  // AFS-150: what the form holds now against what was saved (or first shown): leaving with a
  // difference asks first, on the Settings tab of a configuration as on a new one.
  const holds = JSON.stringify([input, tellWhen, tellTo, targets, noResort]);
  const [kept, setKept] = useState(holds);
  const release = useUnsaved(holds !== kept);
  // AFS-208: without an ansible.cfg nothing names the inventory: a new configuration starts with
  // the repository's only inventory, or the hint names those there are.
  const repoFiles = useLoad(
    async () => (existing ? undefined : (await api.files(pid)).files),
    [pid, !!existing],
  );
  const inventories = inventoryGuess(repoFiles.data);
  const onlyInventory = inventories?.length === 1 ? inventories[0] : undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the files are read
  useEffect(() => {
    if (!onlyInventory || input.inventory) return;
    const next = { ...input, inventory: onlyInventory };
    setInput(next);
    // Not typed by anyone: leaving the form does not ask about it.
    if (holds === kept) setKept(JSON.stringify([next, tellWhen, tellTo, targets, noResort]));
  }, [onlyInventory]);
  // AFS-45: a new configuration starts with the workspace's default for "Real runs need passing
  // scenarios" (an administrator sets it on the workspace's Access tab).
  const space = useLoad(
    async () => (existing ? undefined : api.workspace(workspace).catch(() => undefined)),
    [workspace, !!existing],
  );
  const spaceRequires = space.data?.requireScenarios;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the workspace is read
  useEffect(() => {
    if (spaceRequires === undefined || input.requireScenarios !== undefined) return;
    const next = { ...input, requireScenarios: spaceRequires };
    setInput(next);
    // Not chosen by anyone: leaving the form does not ask about it.
    if (holds === kept) setKept(JSON.stringify([next, tellWhen, tellTo, targets, noResort]));
  }, [spaceRequires]);
  // AFS-94: the image is asked for only when "an image by name" is what runs get.
  const [byImage, setByImage] = useState(!existing?.environment && !!existing?.eeImage);
  // AFS-399: a definition built here and pushed to no registry has its image on the server only.
  const chosenEnvironment = environments.data?.find((e) => e.id === input.environment);
  const serverOnlyName =
    chosenEnvironment?.kind === 'spec' && !chosenEnvironment.registry
      ? chosenEnvironment.name
      : undefined;
  // AFS-217: the first configuration of a flow starts as the project's newest one (inventory,
  // credentials, image), said in a line with Start empty.
  const sameAs = useSameAs(pid, input.flowFile || undefined, !existing);
  const [same, setSame] = useState<LaunchConfig>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the newest one is read
  useEffect(() => {
    if (!sameAs || holds !== kept) return;
    const next = {
      ...input,
      inventory: sameAs.inventory ?? '',
      inventoryId: sameAs.inventoryId ?? '',
      credentials: sameAs.credentials,
      environment: sameAs.environment ?? '',
      eeImage: sameAs.eeImage ?? '',
    };
    setInput(next);
    setByImage(!sameAs.environment && !!sameAs.eeImage);
    setSame(sameAs);
    setKept(JSON.stringify([next, tellWhen, tellTo, targets, noResort]));
  }, [sameAs]);
  const startEmpty = () => {
    const next = {
      ...input,
      inventory: onlyInventory ?? '',
      inventoryId: '',
      credentials: [],
      environment: '',
      eeImage: '',
    };
    setInput(next);
    setByImage(false);
    setSame(undefined);
    setKept(JSON.stringify([next, tellWhen, tellTo, targets, noResort]));
  };
  const set = (key: keyof LaunchConfigInput, value: unknown) => {
    setSaved(false);
    setInput((i) => ({ ...i, [key]: value }));
    // AFS-140: a refusal goes once what it is about is changed.
    setProblem((p) => (p && (!p.field || p.field === key) ? undefined : p));
  };
  const at = (field: string) => (problem?.field === field ? problem.message : undefined);
  // AFS-140: a refusal is brought into view: the field it is about, or its notice.
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (!problem) return;
    // AFS-362 (R2E3-2): the field first (Where runs go is a fieldset of its own), else the notice.
    const shown =
      formRef.current?.querySelector<HTMLElement>('.field.invalid, .tg-editor.invalid') ??
      formRef.current?.querySelector<HTMLElement>('.notice.error');
    reveal(shown, shown?.querySelector<HTMLElement>('input, select, textarea') ?? shown);
  }, [problem]);

  // Empty means "not set": the project's branch, no pin, the default image.
  const blank = (text: string | null | undefined) => (text?.trim() ? text.trim() : null);
  const body = (): LaunchConfigInput => ({
    name: input.name.trim(),
    description: input.description?.trim() ?? '',
    flowFile: input.flowFile,
    gitRef: blank(input.gitRef),
    commit: blank(input.commit),
    // AFS-424: a workspace inventory or a file, never both.
    inventory: input.inventoryId ? null : blank(input.inventory),
    inventoryId: blank(input.inventoryId),
    eeImage: blank(input.eeImage),
    environment: blank(input.environment),
    mode: input.mode ?? 'check',
    limit: blank(input.limit),
    credentials: input.credentials ?? [],
    notify: (() => {
      const to = tellTo
        .split(',')
        .map((n) => n.trim())
        .filter(Boolean);
      return tellWhen && to.length ? { when: tellWhen, to } : null;
    })(),
    targets: inputsOf(targets),
    lastResort: noResort ? 'none' : null,
    ...(input.requireScenarios !== undefined ? { requireScenarios: input.requireScenarios } : {}),
    ...(input.controllerPlays !== undefined ? { controllerPlays: input.controllerPlays } : {}),
  });
  const settled = (done: LaunchConfig) => {
    setBusy(false);
    setSaved(true);
    setKept(holds);
    release();
    landSaved(() => saveButton.current);
    onSaved(done);
  };
  const [readAs, setReadAs] = useState(() =>
    existing
      ? { opened: { ...body() }, was: wasOf(existing, Object.keys(CONFIG_LABELS)) }
      : { opened: {}, was: {} },
  );
  const changed = useChangedSince({
    body: () => ({ ...body() }),
    ...readAs,
    send: (b) => api.changeLaunchConfig(existing?.id ?? '', b),
    done: (now, merged) => {
      setReadAs({ opened: { ...body() }, was: wasOf(now, Object.keys(CONFIG_LABELS)) });
      settled(now);
      if (merged) onAnew(now, true);
    },
    drop: () => {
      api
        .launchConfig(existing?.id ?? '')
        .then((now) => {
          release();
          onAnew(now, false);
          onSaved(now);
        })
        .catch((e) => setProblem({ message: messageOf(e) }));
    },
    labels: CONFIG_LABELS,
    asSent: (field, value) =>
      field === 'targets'
        ? inputsOf(draftsOf((value ?? undefined) as NonNullable<LaunchConfig['targets']>))
        : value,
    words: (field, value) => {
      if (field === 'credentials' && Array.isArray(value) && value.length)
        return value.map((k) => credentials.data?.find((c) => c.id === k)?.name ?? k).join(', ');
      if (field === 'environment' && value)
        return environments.data?.find((e) => e.id === value)?.name;
      if (field === 'inventoryId' && value)
        return keptInventories.data?.find((i) => i.id === value)?.name;
      if (field === 'targets' && Array.isArray(value))
        return value
          .map((t: { worker?: string; tags?: string[] }) =>
            t.worker
              ? (choices.data?.workers.find((w) => w.id === t.worker)?.name ?? t.worker)
              : (t.tags ?? []).join(' + '),
          )
          .join(', then ');
      return undefined;
    },
  });

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setSaved(false);
    setProblem(undefined);
    try {
      if (existing) await changed.save();
      else settled(await api.addLaunchConfig(pid, body()));
    } catch (e) {
      setProblem({
        ...(e instanceof ApiError && e.details.field ? { field: e.details.field } : {}),
        ...(e instanceof ApiError && e.details.errors?.length ? { errors: e.details.errors } : {}),
        message: messageOf(e),
      });
      setBusy(false);
    }
  };
  const chosen = new Set(input.credentials ?? []);
  const general = problem && !problem.field ? problem.message : undefined;
  const fieldless =
    problem?.field &&
    ![
      'name',
      'flowFile',
      'gitRef',
      'commit',
      'inventory',
      'eeImage',
      'environment',
      'limit',
      'credentials',
      'notify',
      'targets',
      'lastResort',
    ].includes(problem.field)
      ? problem.message
      : undefined;

  // AFS-140: a configuration runs a flow: with none to choose, the form says why instead.
  if (!existing && flows.data?.length === 0 && !input.flowFile)
    return (
      <div className="notice" role="status">
        <p>
          {project.sync.state === 'error'
            ? `The project's source cannot be read, so there is no flow to choose: ${project.sync.error ?? ''}`
            : project.commit
              ? 'The project has no flow yet: an operation runs a flow (a file named *.flow.yaml).'
              : 'The project has no commit yet, so no flow to run.'}
        </p>
        <p>
          <Link to={base(workspace, project.key)}>
            {project.sync.state === 'error'
              ? 'Back to the project'
              : 'Make a flow on the project page'}
          </Link>
          {project.sync.state === 'error' && (
            <>
              {' · '}
              <Link to={`${base(workspace, project.key)}/settings`}>
                Check its source in Settings
              </Link>
            </>
          )}
        </p>
        {onCancel && (
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    );
  return (
    <form className="form wide" onSubmit={save} ref={formRef}>
      {same && <SameAsLine from={same} onEmpty={startEmpty} />}
      {/* AFS-94: fields that belong together share a row; what is chosen first comes first. */}
      <div className="pair">
        <Labelled label="Name" problem={at('name')} hint={limitNote(input.name, 100)}>
          {(props) => (
            <input
              {...props}
              value={input.name}
              onChange={(e) => set('name', e.target.value)}
              required
              maxLength={100}
            />
          )}
        </Labelled>
        <Labelled label="Flow" problem={at('flowFile')} hint="A flow of the project's branch.">
          {(props) => (
            <select
              {...props}
              value={input.flowFile}
              onChange={(e) => set('flowFile', e.target.value)}
              required
            >
              <option value="">(choose a flow)</option>
              {input.flowFile && !flows.data?.some((f) => f.file === input.flowFile) && (
                <option value={input.flowFile}>{input.flowFile}</option>
              )}
              {flows.data?.map((f) => (
                <option key={f.file} value={f.file}>
                  {f.name ? `${f.name} (${f.file})` : f.file}
                </option>
              ))}
            </select>
          )}
        </Labelled>
      </div>
      {/* AFS-164: the flow's errors, each a link to its step, opened for editing. */}
      {problem?.field === 'flowFile' && problem.errors?.length ? (
        <FlowErrorsNote
          errors={problem.errors}
          to={flowAddress(workspace, project.key, input.flowFile)}
          edit
          quiet
        />
      ) : null}
      <Labelled label="Description">
        {(props) => (
          <input
            {...props}
            value={input.description ?? ''}
            onChange={(e) => set('description', e.target.value)}
            maxLength={1000}
          />
        )}
      </Labelled>
      <fieldset className="choices">
        <legend>Mode a launch starts with</legend>
        {(['check', 'real'] as const).map((m) => (
          <label key={m} className="inline">
            <input
              type="radio"
              name="config-mode"
              value={m}
              checked={input.mode === m}
              onChange={() => set('mode', m)}
            />
            {m === 'check' ? 'Check' : 'Real'}
          </label>
        ))}
      </fieldset>
      {/* AFS-422: a wrapped playbook's plays and tasks on the controller (localhost) run only
          when the operation allows them; never counted as a device. */}
      <label className="choice" data-controller-plays>
        <input
          type="checkbox"
          checked={!!input.controllerPlays}
          onChange={(e) => set('controllerPlays', e.target.checked)}
        />
        Its playbooks may work on the controller (plays on localhost and tasks delegated to it run;
        otherwise such a launch is refused)
      </label>
      {/* AFS-45 (ADR-0041 section 5): real runs refused unless the flow's scenarios passed in
          Ansible at the commit that would run; check runs are never held back. */}
      <label className="choice" data-require-scenarios>
        <input
          type="checkbox"
          checked={!!input.requireScenarios}
          onChange={(e) => set('requireScenarios', e.target.checked)}
        />
        Real runs need passing scenarios (a real run is refused unless the flow's scenarios passed
        in Ansible at the commit it would run; a flow without scenarios does not pass; check runs
        are never held back)
      </label>
      <div className="pair">
        <Labelled
          label="Branch"
          hint={`Empty: the project's branch (${project.gitRef}).`}
          problem={at('gitRef')}
        >
          {(props) => (
            <select
              {...props}
              value={input.gitRef ?? ''}
              onChange={(e) => set('gitRef', e.target.value)}
            >
              <option value="">the project's branch</option>
              {input.gitRef && !branches.data?.includes(input.gitRef) && (
                <option value={input.gitRef}>{input.gitRef}</option>
              )}
              {branches.data
                ?.filter((b) => b !== project.gitRef)
                .map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
            </select>
          )}
        </Labelled>
        <Labelled
          label="Pinned commit"
          hint="Always this commit, as shown here (12 digits) or in full; empty: the newest of the branch."
          problem={at('commit')}
        >
          {(props) => (
            <input
              {...props}
              value={input.commit ?? ''}
              onChange={(e) => set('commit', e.target.value)}
              pattern={COMMIT_PATTERN}
              title={COMMIT_TITLE}
              spellCheck={false}
            />
          )}
        </Labelled>
      </div>
      {/* AFS-424: the workspace's inventories, offered when it has some. */}
      {!!keptInventories.data?.length && (
        <div className="pair">
          <Labelled
            label="Hosts from"
            hint="A workspace inventory, kept by this server, or an inventory of the repository."
            problem={at('inventoryId')}
          >
            {(props) => (
              <select
                {...props}
                value={input.inventoryId ?? ''}
                onChange={(e) => set('inventoryId', e.target.value)}
              >
                <option value="">the repository</option>
                {keptInventories.data?.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name} (workspace inventory)
                  </option>
                ))}
              </select>
            )}
          </Labelled>
        </div>
      )}
      <div className="pair">
        <Labelled
          label="Inventory"
          hint={
            input.inventoryId
              ? 'Not used: the runs take the workspace inventory chosen above.'
              : inventories && inventories.length !== 1 && !input.inventory
                ? inventories.length
                  ? `A file or folder of the repository. It has no ansible.cfg to name one: ${inventories.join(', ')}?`
                  : 'A file or folder of the repository. It has no ansible.cfg to name one, so name it here.'
                : 'A file or folder of the repository; empty: what its ansible.cfg names.'
          }
          problem={at('inventory')}
        >
          {(props) => (
            <input
              {...props}
              value={input.inventory ?? ''}
              onChange={(e) => set('inventory', e.target.value)}
              disabled={!!input.inventoryId}
              placeholder="inventory/hosts.yaml"
              spellCheck={false}
            />
          )}
        </Labelled>
        <Labelled label="Limit" hint="Ansible's --limit." problem={at('limit')}>
          {(props) => (
            <input
              {...props}
              value={input.limit ?? ''}
              onChange={(e) => set('limit', e.target.value)}
              spellCheck={false}
            />
          )}
        </Labelled>
      </div>
      <div className="pair">
        <Labelled
          label="Execution environment"
          hint="An environment gives each launch its newest good build's image."
          problem={at('environment')}
        >
          {(props) => (
            <select
              {...props}
              value={input.environment || (byImage ? IMAGE_BY_NAME : '')}
              onChange={(e) => {
                const picked = e.target.value;
                setByImage(picked === IMAGE_BY_NAME);
                set('environment', picked === IMAGE_BY_NAME ? '' : picked);
                // An image by name is kept only while that is what is chosen.
                if (picked !== IMAGE_BY_NAME) set('eeImage', '');
              }}
            >
              <option value="">the server's default image</option>
              {environments.data?.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                  {/* AFS-153: an image is pulled, a definition is built. */}
                  {/* AFS-194: and one whose last try failed says so, as Save's refusal does. */}
                  {e.current
                    ? ''
                    : e.latest?.state === 'failed'
                      ? e.kind === 'spec'
                        ? ' (its build failed)'
                        : ' (could not be pulled)'
                      : e.kind === 'spec'
                        ? ' (not built yet)'
                        : ' (not pulled yet)'}
                </option>
              ))}
              <option value={IMAGE_BY_NAME}>an image by name…</option>
            </select>
          )}
        </Labelled>
        {byImage && !input.environment && (
          <Labelled
            label="Image"
            hint="As the container engine pulls it: a registry, a name and a tag."
            problem={at('eeImage')}
          >
            {(props) => (
              <input
                {...props}
                value={input.eeImage ?? ''}
                onChange={(e) => set('eeImage', e.target.value)}
                placeholder="registry.example.net/ee/network:2.19"
                spellCheck={false}
                required
              />
            )}
          </Labelled>
        )}
      </div>
      <TargetsEditor
        drafts={targets}
        noLastResort={noResort}
        choices={choices.data}
        workspace={workspace}
        serverOnly={serverOnlyName}
        problem={at('targets') ?? at('lastResort')}
        onChange={(drafts, none) => {
          setSaved(false);
          setTargets(drafts);
          setNoResort(none);
          setProblem((p) => (p?.field === 'targets' || p?.field === 'lastResort' ? undefined : p));
        }}
      />
      <fieldset className="choices grid" aria-describedby="credentials-hint">
        <legend>Credentials the run gets</legend>
        <Loading state={credentials} />
        {credentials.data?.length === 0 && (
          <p className="muted">The workspace has no credential a run can use.</p>
        )}
        {credentials.data?.map((k: Credential) => (
          <label key={k.id} className="inline">
            <input
              type="checkbox"
              checked={chosen.has(k.id)}
              onChange={(e) =>
                set(
                  'credentials',
                  e.target.checked ? [...chosen, k.id] : [...chosen].filter((x) => x !== k.id),
                )
              }
            />
            {/* AFS-154: the name and its kind wrap as one text beside the box. */}
            <span>
              {k.name}{' '}
              <span className="muted">· {KIND_LABEL[k.kind as CredentialKind] ?? k.kind}</span>
            </span>
          </label>
        ))}
        <small id="credentials-hint" className="muted">
          At most one SSH key, one login and password, and one become password.
        </small>
        {at('credentials') && <small className="bad-text">{at('credentials')}</small>}
      </fieldset>
      <div className="pair">
        <Labelled label="Notify when">
          {(props) => (
            <select
              {...props}
              value={tellWhen}
              onChange={(e) => {
                setSaved(false);
                setTellWhen(e.target.value as '' | 'failed' | 'ended');
              }}
            >
              <option value="">nobody</option>
              <option value="failed">when a run fails</option>
              <option value="ended">whenever a run ends</option>
            </select>
          )}
        </Labelled>
        <Labelled
          label="Recipients"
          hint="Logins and groups, separated by commas."
          problem={at('notify')}
        >
          {(props) => (
            <>
              <input
                {...props}
                value={tellTo}
                onChange={(e) => {
                  setSaved(false);
                  setTellTo(e.target.value);
                }}
                placeholder="network-oncall, dana"
                spellCheck={false}
                autoComplete="off"
                disabled={!tellWhen}
                {...(whom.length ? { list: whomId } : {})}
              />
              {whom.length > 0 && <Suggestions id={whomId} values={whom} />}
            </>
          )}
        </Labelled>
      </div>
      {tellWhen && existing && untoldText(existing) && (
        <p className="notice warn" role="status" data-untold>
          {untoldText(existing)}
        </p>
      )}
      {tellWhen && existing?.noMail && (
        <p className="notice warn" role="status" data-no-mail>
          {NO_MAIL}
        </p>
      )}
      {changed.notice}
      {(general || fieldless) && (
        <p className="notice error" role="alert" tabIndex={-1}>
          {general ?? fieldless}
        </p>
      )}
      {problem?.field && !fieldless && (
        <p className="notice error" role="alert">
          Not saved: {FIELD_WORDS[problem.field] ?? 'the field marked above'} says why.
        </p>
      )}
      {saved && (
        <p className="notice" role="status">
          Saved.
        </p>
      )}
      <div className="actions">
        <button type="submit" className="primary" disabled={busy} ref={saveButton}>
          {busy ? 'Saving…' : existing ? 'Save' : 'Add'}
        </button>
        {onCancel && (
          <button type="button" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

/** AFS-362 (R2E3-2): the field a refusal is about, by its label, for the line by Save. */
const FIELD_WORDS: Record<string, string> = {
  name: 'Name, above,',
  flowFile: 'Flow, above,',
  gitRef: 'Branch, above,',
  commit: 'Pinned commit, above,',
  inventory: 'Inventory, above,',
  eeImage: 'Image, above,',
  environment: 'Execution environment, above,',
  limit: 'Limit, above,',
  credentials: 'Credentials the run gets, above,',
  notify: 'Recipients, above,',
  targets: 'Runs on, above,',
  lastResort: 'Worker failover, above,',
};

/**
 * Adds an operation to a project, on a page of its own. With an `id` it changes that
 * one: the same form as the Settings tab of the configuration's page.
 */
export function LaunchConfigEdit({
  workspace,
  project: key,
  id,
}: {
  workspace: string;
  project: string;
  id?: string;
}) {
  const project = useProject(workspace, key);
  const existing = useLoad(async () => (id ? api.launchConfig(id) : undefined), [id]);
  const access = useProjectAccess(project.data?.id);
  const fromCanvas = canvasFlow();
  const title = id ? `Change ${existing.data?.name ?? 'operation'}` : 'Add an operation';

  if (!project.loading && !project.data)
    return <MissingProject workspace={workspace} project={key} state={project} />;
  if (id && existing.error && project.data)
    return <MissingConfig workspace={workspace} project={project.data} id={id} state={existing} />;
  if (!project.data || (id && !existing.data) || (!access.data && !access.error))
    return (
      <>
        <Crumbs workspace={workspace} project={key} last={title} />
        <PageHead title={title} />
        <Loading state={existing.error ? existing : project} />
      </>
    );

  // AFS-150: a configuration is added or changed with rw on its flow. Who has rw on none of the
  // project's flows (or not on this one) is told so, not given a form refused only at Add.
  // Access that cannot be read leaves it to the server, which refuses what it must.
  const a = access.data;
  const mayManage =
    !a ||
    (existing.data
      ? atLeast(flowLevel(a, existing.data.flowFile), 'rw')
      : a.admin ||
        atLeast(a.workspace, 'rw') ||
        Object.values(a.flows).some((level) => atLeast(level, 'rw')));
  if (!mayManage)
    return (
      <>
        <Crumbs workspace={workspace} project={key} last={title} />
        <PageHead help="runs.md#operations" title={title} />
        <section className="panel">
          <p className="notice" role="status">
            {existing.data
              ? 'Changing this operation needs read and write on its flow.'
              : "Adding an operation needs read and write on the flow it runs, and you have read and write on none of this project's flows."}
          </p>
          <p>
            <Link to={id ? launchAddress(workspace, key, id) : base(workspace, key)}>
              {id ? 'Back to the operation' : 'Back to the project'}
            </Link>
          </p>
        </section>
      </>
    );

  return (
    <>
      <Crumbs
        workspace={workspace}
        project={key}
        last={id ? 'Change' : 'Add an operation'}
        {...(id && existing.data ? { config: { id, name: existing.data.name } } : {})}
      />
      <PageHead help="runs.md#operations" title={title} />
      <section className="panel">
        <ConfigForm
          key={id ?? 'new'}
          workspace={workspace}
          project={project.data}
          {...(existing.data ? { existing: existing.data } : {})}
          // AFS-149: opened from the canvas's Run (`back=flow`): back to the flow, where Run now
          // offers the new configuration with its inputs.
          onSaved={(saved) =>
            navigate(
              fromCanvas && !id
                ? flowPage(workspace, key, fromCanvas)
                : launchAddress(workspace, key, saved.id),
            )
          }
          onCancel={() =>
            navigate(
              fromCanvas && !id
                ? flowPage(workspace, key, fromCanvas)
                : id
                  ? launchAddress(workspace, key, id)
                  : base(workspace, key),
            )
          }
        />
      </section>
    </>
  );
}

/** How many of a flow's errors are listed before "and N more" (AFS-164). */
const LISTED = 5;

/**
 * AFS-164: the errors that stop a flow from running, each a link to its step on the flow's page:
 * opened for editing for who may edit it, else shown. `quiet`: the list only (the field above it
 * says how many there are).
 */
export function FlowErrorsNote({
  id,
  errors,
  to,
  edit,
  quiet,
}: {
  id?: string;
  errors: FlowError[];
  to: string;
  edit: boolean;
  quiet?: boolean;
}) {
  const at = (node?: string) => {
    const query = new URLSearchParams();
    if (node) query.set('step', node);
    if (edit) query.set('edit', '1');
    const text = query.toString();
    return text ? `${to}?${text}` : to;
  };
  const shown = errors.slice(0, LISTED);
  const list = (
    <ul className="plain flow-errors">
      {shown.map((e, i) => (
        // Two errors may be alike (same step, same words): the place in the list tells them apart.
        // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list, read once
        <li key={i}>
          <Link to={at(e.node)}>{e.step ?? 'The flow'}</Link>: {e.message}
        </li>
      ))}
      {errors.length > shown.length && (
        <li>
          <Link to={at()}>and {errors.length - shown.length} more</Link>
        </li>
      )}
    </ul>
  );
  if (quiet) return list;
  return (
    <div className="notice error flow-errors-note" role="alert" id={id}>
      <p>{errorsLead(errors.length)}:</p>
      {list}
    </div>
  );
}
