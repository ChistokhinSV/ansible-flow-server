// AFS-46 (ADR-0040 §3): Import from AWX or AAP, in four steps on a page of the project:
// Connect (an AWX credential of the workspace, Test; or an export file), Templates (pick at most
// 50: kind, name, playbook or steps, survey, schedules, imported before), Preview (each
// template's flow, configuration, inventory and credentials mapped, start values, image,
// schedules made off, notes; the new branch) and Result (the branch and commit, what was made,
// what is left, Check run on each configuration).
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { draftReasons } from '../server/awx/draftWords';
import { refProblem } from '../server/projects/refName';
import { atLeast, useProjectAccess } from './access';
import { api, call, create, type User } from './api';
import { firstCheckOffer } from './firstCheck';
import { Link, navigate } from './router';
import { useHere } from './startHold';
import {
  Breadcrumb,
  Loading,
  messageOf,
  PageHead,
  ProjectName,
  Scroll,
  useFocusLanding,
  useLoad,
  WorkspaceName,
} from './ui';

type Kind = 'job' | 'workflow';

export interface TemplateLine {
  kind: Kind;
  id?: number;
  name: string;
  description?: string;
  playbook?: string;
  steps?: number;
  survey: boolean;
  schedules: number;
  before?: string;
}

interface TemplatePage {
  awx?: { host: string; version?: string; base: string };
  templates: TemplateLine[];
  count: number;
  page: number;
  next?: number;
}

export interface PreviewItem {
  kind: Kind;
  id?: number;
  name: string;
  flow: {
    file: string;
    key: string;
    taken?: string;
    steps: number;
    implemented: number;
    drafts: number;
    missing: string[];
    approvals: number;
    awxOnly?: number;
  };
  notes: string[];
  operation: { name: string; mode: 'check' };
  inventory?: { awx: string; suggested?: string; why: string };
  credentials: { name: string; type?: string; suggested?: string; choices: string[] }[];
  startValues: string[];
  secretVars: string[];
  limit?: string;
  image?: { awx: string; environment?: { id: string; name: string } };
  schedules: {
    name: string;
    enabledInAwx: boolean;
    cron?: string;
    onceAt?: string;
    timezone?: string;
    unsupported?: string;
    limit?: string;
    check?: boolean;
    leftSettings?: string[];
    vars?: string[];
    secretVars?: string[];
    notInputs?: string[];
  }[];
  before?: string;
}

export interface Preview {
  id: string;
  branch?: string;
  host?: string;
  source: { kind: 'credential' | 'file'; label: string };
  items: PreviewItem[];
  notRead?: string[];
  failed?: string[];
  base?: { branch: string; commit: string };
  credentialsOfWorkspace?: { id: string; name: string; kind: string }[];
}

export interface Imported {
  id: string;
  branch: string;
  commit: string;
  flows: { name: string; file: string; key: string }[];
  operations: { id: string; name: string; flow: string }[];
  schedules: { id: string; name: string; operation: string }[];
  left: string[];
}

const MAX = 50;
const STEPS = ['Connect', 'Templates', 'Preview', 'Result'] as const;
const KIND_WORDS: Record<string, string> = {
  ssh: 'Machine',
  net: 'Network',
  vault: 'Vault',
  registry: 'Registry',
};
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** "every day at 02:00, Europe/Berlin", as the server will run it. */
/**
 * AFS-357 R1E2-7: an import's notes, a sentence once: the steps that share one (“"backup": the
 * playbook … is not in this repository …”, for each step of a workflow) are named together in it,
 * and the notes about the template itself (a secret imported by name) come first, not under them.
 */
export function notesOnce(notes: readonly string[]): string[] {
  const own: string[] = [];
  const shared = new Map<string, string[]>();
  for (const note of notes) {
    const m = /^"([^"]+)": (.+)$/s.exec(note);
    if (!m) {
      if (!own.includes(note)) own.push(note);
      continue;
    }
    const [, step, rest] = m as unknown as [string, string, string];
    const steps = shared.get(rest) ?? [];
    if (!steps.includes(step)) steps.push(step);
    shared.set(rest, steps);
  }
  const quoted = (names: string[]) => {
    const q = names.map((n) => `"${n}"`);
    return q.length > 1 ? `${q.slice(0, -1).join(', ')} and ${q.at(-1)}` : (q[0] ?? '');
  };
  return [...own, ...[...shared].map(([rest, steps]) => `${quoted(steps)}: ${rest}`)];
}

/** AFS-569: what a schedule has of its own in AWX, and what becomes of it. */
export function scheduleOwnWords(s: PreviewItem['schedules'][number], limit?: string): string {
  const own = s.limit && s.limit !== limit;
  const said = s.unsupported
    ? [
        ...(s.limit ? [`its limit is ${s.limit}`] : []),
        ...(s.check ? ['it is a check'] : []),
        ...(s.vars?.length ? [`it sets ${s.vars.join(', ')}`] : []),
      ]
    : [
        ...(own || s.check
          ? [
              `on an operation of its own${s.check ? ', in mode Check as in AWX' : ''}${own ? `, limited to ${s.limit}` : ''}`,
            ]
          : []),
        ...(s.vars?.length ? [`with ${s.vars.join(', ')}`] : []),
      ];
  if (s.secretVars?.length) said.push(`${s.secretVars.join(', ')} left out (looks like a secret)`);
  if (s.notInputs?.length)
    said.push(`${s.notInputs.join(', ')} left out (not an input of the flow)`);
  if (s.leftSettings?.length) said.push(`${s.leftSettings.join(', ')} left out`);
  return said.join('; ');
}

export function scheduleWords(s: PreviewItem['schedules'][number]): string {
  if (s.unsupported) return s.unsupported;
  if (s.onceAt)
    return `once, at ${s.onceAt.replace('T', ' ')}${s.timezone ? `, ${s.timezone}` : ''}`;
  const [m, h, dom, mon, dow] = (s.cron ?? '').split(/\s+/);
  const at =
    /^\d+$/.test(m ?? '') && /^\d+$/.test(h ?? '')
      ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
      : undefined;
  const tz = s.timezone ? `, ${s.timezone}` : '';
  if (at && dom === '*' && mon === '*' && dow === '*') return `every day at ${at}${tz}`;
  if (at && dom === '*' && mon === '*' && /^[0-6](,[0-6])*$/.test(dow ?? ''))
    return `every ${(dow ?? '')
      .split(',')
      .map((d) => DAYS[Number(d)])
      .join(', ')} at ${at}${tz}`;
  return `${s.cron}${tz}`;
}

/**
 * AFS-303: the inventories a template's AWX inventory may map to, each once: ansible.cfg's says
 * so in its own line (it was offered twice, once as a choice that named no inventory).
 */
export function inventoryChoices(
  paths: readonly string[],
  cfg: string | undefined,
  suggested: string | undefined,
): { path: string; label: string }[] {
  return [...new Set([...(cfg ? [cfg] : []), ...paths, suggested ?? ''])]
    .filter(Boolean)
    .map((path) => ({ path, label: path === cfg ? `${path} (ansible.cfg's)` : path }));
}

/** AFS-318: how an AWX inventory is named; '' is a template that has none in AWX. */
export const awxInventoryName = (awx: string) => (awx ? `AWX “${awx}”` : 'none in AWX');

/** No choice made yet ('') is ansible.cfg's inventory, when it names one. */
export const inventoryValue = (picked: string, cfg: string | undefined) => picked || cfg || '';

/**
 * AFS-313: the AWX inventories left with no pick while ansible.cfg names none: their
 * configurations would run with no inventory. `pickable` when the repository has one to pick
 * (Import waits for it), else the repository has none (Import goes on, and says so).
 */
export function unpickedInventories(
  items: readonly Pick<PreviewItem, 'inventory'>[],
  picked: Record<string, string>,
  repo: { inventories: readonly string[]; cfgInventory?: string } | undefined,
): { awx: string[]; pickable: boolean } {
  if (!repo || repo.cfgInventory) return { awx: [], pickable: false };
  const awx = [
    ...new Set(
      items.flatMap((i) =>
        i.inventory && !inventoryValue(picked[i.inventory.awx] ?? '', undefined)
          ? [i.inventory.awx]
          : [],
      ),
    ),
  ];
  return { awx, pickable: repo.inventories.length > 0 };
}

/**
 * AFS-315: why Import waits for the repository's inventories: still being read, the read failed
 * (with no list there is nothing to pick, and the server would refuse the import), or an AWX
 * inventory has no pick. Nothing when no template maps an inventory.
 */
export function inventoryWait(
  items: readonly Pick<PreviewItem, 'inventory'>[],
  unpicked: { awx: readonly string[]; pickable: boolean },
  read: { data?: unknown; error?: string },
): 'reading' | 'failed' | 'pick' | undefined {
  if (!items.some((i) => i.inventory)) return undefined;
  if (read.error) return 'failed';
  if (!read.data) return 'reading';
  return unpicked.pickable && unpicked.awx.length > 0 ? 'pick' : undefined;
}

/** The step bar: done steps go back, the current one is marked. */
function StepBar({ at, onGo }: { at: number; onGo: (step: number) => void }) {
  return (
    <ol className="awx-steps" aria-label="Import steps">
      {STEPS.map((s, i) => (
        <li key={s}>
          {i < at && at < 3 ? (
            <button type="button" className="awx-step done" onClick={() => onGo(i)}>
              {i + 1} · {s}
            </button>
          ) : (
            <span
              className={`awx-step${i === at ? ' current' : i < at ? ' done' : ''}`}
              aria-current={i === at ? 'step' : undefined}
              // AFS-367 (R3E2-4): the step reached takes the focus (see the page).
              tabIndex={i === at ? -1 : undefined}
            >
              {i + 1} · {s}
            </span>
          )}
        </li>
      ))}
    </ol>
  );
}

const fileBase64 = (file: File): Promise<string> =>
  new Promise((done, fail) => {
    const reader = new FileReader();
    reader.onload = () => done(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.onerror = () => fail(new Error('The file cannot be read'));
    reader.readAsDataURL(file);
  });

export function AwxImportPage({
  me,
  workspace,
  project: key,
}: {
  me: User;
  workspace: string;
  project: string;
}) {
  const id = useId();
  const found = useLoad(
    async () => (await api.projects(workspace)).find((p) => p.key === key),
    [workspace, key],
  );
  const project = found.data;
  const access = useProjectAccess(project?.id).data;
  const may = me.admin || atLeast(access?.workspace ?? null, 'rw');
  const creds = useLoad(
    async () => (await api.credentials(workspace)).filter((c) => c.kind === 'awx'),
    [workspace],
  );
  const [step, setStep] = useState(0);
  const [from, setFrom] = useState<'credential' | 'file'>('credential');
  const [credential, setCredential] = useState('');
  const [file, setFile] = useState<{ name: string; base64: string }>();
  const [tested, setTested] = useState<string>();
  const [page, setPage] = useState<TemplatePage>();
  const [search, setSearch] = useState('');
  const [picked, setPicked] = useState<Map<string, TemplateLine>>(new Map());
  const [preview, setPreview] = useState<Preview>();
  const [branch, setBranch] = useState('');
  const [inventories, setInventories] = useState<Record<string, string>>({});
  const [credMap, setCredMap] = useState<Record<string, string>>({});
  const [done, setDone] = useState<Imported>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  // AFS-313: a refused step leaves its button disabled while asking: the focus goes to the words.
  const problemRef = useRef<HTMLParagraphElement>(null);
  const land = useFocusLanding();
  // AFS-367 (R3E2-4): Next and Back go with the step they leave: the focus goes to the step reached
  // in the step bar (it reads "2 · Templates, current step"), not to the page's body.
  const stepShown = useRef(step);
  useEffect(() => {
    if (stepShown.current === step) return;
    stepShown.current = step;
    land(() => document.querySelector<HTMLElement>('.awx-steps .awx-step.current'));
  }, [step, land]);
  // AFS-315: a failed read is kept, not taken for "no inventories": it is said, with Try again.
  const repoRead = useLoad(
    async () => (project && step >= 2 ? await firstCheckOffer(project.id) : undefined),
    [project?.id, step >= 2],
  );
  const repo = repoRead.error ? undefined : repoRead.data;
  // AFS-308: a branch name that is taken is said before Import, which would refuse it.
  const branches = useLoad(
    async () =>
      project && step === 2
        ? (await api.branches(project.id).catch(() => undefined))?.branches
        : [],
    [project?.id, step === 2],
  ).data;
  const branchTaken = !!branches?.includes(branch.trim());
  // AFS-313: a name git would refuse is said under the field, before Import.
  // AFS-357 R1E2-8: an empty name is said too (Import only went grey).
  const branchBad = branch.trim() ? refProblem(branch.trim()) : 'Name the new branch';
  const unpicked = preview
    ? unpickedInventories(preview.items, inventories, repo)
    : { awx: [], pickable: false };
  const waits = preview ? inventoryWait(preview.items, unpicked, repoRead) : undefined;
  const waitsForPick = waits === 'pick';
  const credentialId = credential || creds.data?.[0]?.id || '';
  const base = `/w/${encodeURIComponent(workspace)}/${encodeURIComponent(key)}`;

  const here = useHere();
  const act = async (what: () => Promise<void>) => {
    setBusy(true);
    setProblem(undefined);
    try {
      await what();
    } catch (e) {
      setProblem(messageOf(e));
      land(() => problemRef.current);
    } finally {
      setBusy(false);
    }
  };
  const lineKey = (t: { kind: Kind; id?: number; name: string }) => `${t.kind}:${t.id ?? t.name}`;
  const loadTemplates = (pageNo = 1, words = search) =>
    act(async () => {
      if (!project) return;
      const got =
        from === 'credential'
          ? await call<TemplatePage>(
              'GET',
              `/projects/${encodeURIComponent(project.id)}/awx/templates?credential=${encodeURIComponent(credentialId)}${words ? `&search=${encodeURIComponent(words)}` : ''}${pageNo > 1 ? `&page=${pageNo}` : ''}`,
            )
          : await call<TemplatePage>(
              'POST',
              `/projects/${encodeURIComponent(project.id)}/awx/templates`,
              { file: file?.base64 ?? '' },
            );
      setPage(got);
      if (got.awx) setTested(`AWX ${got.awx.version ?? ''} at ${got.awx.host}`.replace('  ', ' '));
      setStep(1);
    });
  const test = () =>
    act(async () => {
      if (!project) return;
      const got = await call<TemplatePage>(
        'GET',
        `/projects/${encodeURIComponent(project.id)}/awx/templates?credential=${encodeURIComponent(credentialId)}`,
      );
      setTested(
        `AWX ${got.awx?.version ?? ''} at ${got.awx?.host ?? ''}: ${got.count} template${got.count === 1 ? '' : 's'}`,
      );
    });
  const makePreview = () =>
    act(async () => {
      if (!project) return;
      const made = await call<Preview>(
        'POST',
        `/projects/${encodeURIComponent(project.id)}/awx/previews`,
        {
          source: from === 'credential' ? { credential: credentialId } : { file: file?.base64 },
          templates: [...picked.values()].map((t) =>
            from === 'credential' ? { kind: t.kind, id: t.id } : { kind: t.kind, name: t.name },
          ),
          ...(branch ? { branch } : {}),
        },
      );
      setPreview(made);
      setBranch(made.branch ?? '');
      setInventories(
        Object.fromEntries(
          made.items.flatMap((i) =>
            i.inventory ? [[i.inventory.awx, i.inventory.suggested ?? '']] : [],
          ),
        ),
      );
      setCredMap(
        Object.fromEntries(
          made.items.flatMap((i) => i.credentials.map((c) => [c.name, c.suggested ?? ''])),
        ),
      );
      setStep(2);
    });
  const runImport = () =>
    act(async () => {
      if (!preview) return;
      const made = await create<Imported>(`/awx-imports/${encodeURIComponent(preview.id)}/import`, {
        branch,
        // The configuration names the inventory shown picked, ansible.cfg's too.
        inventories: Object.fromEntries(
          Object.entries(inventories).map(([awx, v]) => [
            awx,
            inventoryValue(v, repo?.cfgInventory),
          ]),
        ),
        credentials: Object.fromEntries(Object.entries(credMap).filter(([, v]) => v)),
      });
      setDone(made);
      setStep(3);
    });
  const checkRun = (config: string) =>
    act(async () => {
      const run = await api.launch(config, { mode: 'check' }, here());
      navigate(`/runs/${encodeURIComponent(run.id)}`);
    });

  if (!project) return <Loading state={found} />;
  const crumbs = (
    <Breadcrumb>
      <Link to="/workspaces">Workspaces</Link> /{' '}
      <Link to={`/w/${workspace}`}>
        <WorkspaceName workspace={workspace} />
      </Link>{' '}
      /{' '}
      <Link to={base}>
        <ProjectName workspace={workspace} project={key} />
      </Link>{' '}
      / <span aria-current="page">Import from AWX</span>
    </Breadcrumb>
  );
  if (access && !may)
    return (
      <>
        {crumbs}
        <PageHead
          title="Import from AWX"
          help="import-playbooks.md#import-from-awx-or-automation-controller"
        />
        <p className="muted">People with read and write on the workspace import from AWX.</p>
      </>
    );
  const shown = page?.templates ?? [];
  const pickedCount = picked.size;
  const allPicked = shown.length > 0 && shown.every((t) => picked.has(lineKey(t)));
  const pickAllShown = () => {
    const next = new Map(picked);
    for (const t of shown)
      if (allPicked) next.delete(lineKey(t));
      else if (next.size < MAX) next.set(lineKey(t), t);
    setPicked(next);
  };
  const credName = (cid: string) =>
    preview?.credentialsOfWorkspace?.find((c) => c.id === cid)?.name;

  let body: ReactNode;
  if (step === 0)
    body = (
      <section className="panel awx-connect" aria-labelledby={`${id}-where`}>
        <h2 id={`${id}-where`}>Where the templates are</h2>
        <fieldset className="awx-choice">
          <legend className="sr-only">Source</legend>
          <label>
            <input
              type="radio"
              name={`${id}-from`}
              checked={from === 'credential'}
              onChange={() => setFrom('credential')}
            />{' '}
            An AWX or AAP the workspace has a credential for
          </label>
          {from === 'credential' && (
            <div className="awx-indent">
              {creds.data?.length ? (
                <>
                  <label htmlFor={`${id}-cred`}>Credential</label>
                  <div className="awx-row">
                    <select
                      id={`${id}-cred`}
                      value={credentialId}
                      onChange={(e) => {
                        setCredential(e.target.value);
                        setTested(undefined);
                      }}
                    >
                      {creds.data.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                    <button type="button" onClick={() => void test()} disabled={busy}>
                      Test
                    </button>
                  </div>
                  <small className="muted">
                    Kind AWX: address and token. A read-only token is enough.
                  </small>
                  {tested && (
                    <p className="awx-ok" role="status">
                      {tested}
                    </p>
                  )}
                </>
              ) : (
                <p className="muted">
                  The workspace has no AWX credential:{' '}
                  <Link to={`/w/${workspace}/-/credentials`}>add one</Link> (kind AWX token).
                </p>
              )}
            </div>
          )}
          <label>
            <input
              type="radio"
              name={`${id}-from`}
              checked={from === 'file'}
              onChange={() => setFrom('file')}
            />{' '}
            An export file
          </label>
          {from === 'file' && (
            <div className="awx-indent">
              <label htmlFor={`${id}-file`}>Export file</label>
              <input
                id={`${id}-file`}
                type="file"
                accept=".json,application/json"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (!f) return;
                  if (f.size > 10 * 1024 * 1024) {
                    setProblem('An export file is at most 10 MB');
                    return;
                  }
                  void fileBase64(f).then((b) => setFile({ name: f.name, base64: b }));
                }}
              />
              <small className="muted">
                From <code>awx export --job_templates --workflow_job_templates --schedules</code>,
                at most 10 MB.
              </small>
            </div>
          )}
        </fieldset>
        <div className="awx-buttons">
          <Link to={base} className="button">
            Cancel
          </Link>
          <button
            type="button"
            className="primary"
            disabled={busy || (from === 'credential' ? !credentialId : !file)}
            onClick={() => void loadTemplates(1)}
          >
            Next: templates
          </button>
        </div>
      </section>
    );
  else if (step === 1)
    body = (
      <section className="awx-pick" aria-label="Templates">
        <div className="awx-row awx-search">
          {from === 'credential' && (
            <form
              className="awx-row"
              aria-label="Search AWX"
              onSubmit={(e) => {
                e.preventDefault();
                void loadTemplates(1, search);
              }}
            >
              <label htmlFor={`${id}-search`} className="sr-only">
                Search AWX
              </label>
              <input
                id={`${id}-search`}
                type="search"
                placeholder="Search AWX"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </form>
          )}
          <span className="muted" data-awx-picked>
            {pickedCount} of {page?.count ?? 0} picked · at most {MAX}
          </span>
          {/* AFS-364 (R2E2-2): on a phone the table's head is for screen readers only: Select all
              shown is here instead, where it can be seen and pressed. */}
          {shown.length > 0 && (
            <label className="awx-all-phone">
              <input type="checkbox" checked={allPicked} onChange={pickAllShown} /> Select all shown
            </label>
          )}
        </div>
        {/* AFS-303: a Scroll, so on a phone each template is a block (no sideways box), and the
            pick box sits in the template's cell: a column of its own was an empty strip there. */}
        <Scroll className="awx-table-box plain">
          <table className="awx-table awx-templates">
            <thead>
              <tr>
                <th>
                  <span className="awx-pick-name">
                    <input
                      type="checkbox"
                      aria-label="Select all shown"
                      title="Select all shown"
                      checked={allPicked}
                      onChange={pickAllShown}
                    />
                    Template
                  </span>
                </th>
                <th>Kind</th>
                <th>Playbook or nodes</th>
                <th>Survey</th>
                <th>Schedules</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((t) => {
                const k = lineKey(t);
                const on = picked.has(k);
                return (
                  <tr key={k}>
                    <td>
                      <label className="awx-pick-name">
                        <input
                          type="checkbox"
                          aria-label={`Pick ${t.name}`}
                          checked={on}
                          disabled={!on && picked.size >= MAX}
                          onChange={() => {
                            const next = new Map(picked);
                            if (on) next.delete(k);
                            else next.set(k, t);
                            setPicked(next);
                          }}
                        />
                        <strong>{t.name}</strong>
                      </label>
                      {t.before && (
                        <span
                          className="badge awx-before"
                          title="An earlier import made a flow of it"
                        >
                          imported before as {t.before}
                        </span>
                      )}
                    </td>
                    <td>{t.kind === 'job' ? 'Job' : 'Workflow'}</td>
                    <td className="muted">
                      {t.playbook ? (
                        <code>{t.playbook}</code>
                      ) : t.steps !== undefined ? (
                        // AWX's nodes: the flow can have more steps (a playbook found in the
                        // repository becomes a subflow of its tasks), as the preview counts.
                        `${t.steps} node${t.steps === 1 ? '' : 's'} in AWX`
                      ) : (
                        '–'
                      )}
                    </td>
                    <td>{t.survey ? 'yes' : '–'}</td>
                    <td>{t.schedules || '–'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Scroll>
        {!shown.length && (
          <p className="muted">No template{search ? ` matches “${search}”` : ''}.</p>
        )}
        <div className="awx-buttons">
          {page && page.page > 1 && (
            <button type="button" onClick={() => void loadTemplates(page.page - 1)} disabled={busy}>
              Previous page
            </button>
          )}
          {page?.next && (
            <button type="button" onClick={() => void loadTemplates(page.next)} disabled={busy}>
              Next page
            </button>
          )}
          <button type="button" onClick={() => setStep(0)}>
            Back
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy || !pickedCount}
            onClick={() => void makePreview()}
          >
            {busy ? 'Reading AWX…' : `Next: preview ${pickedCount}`}
          </button>
        </div>
      </section>
    );
  else if (step === 2 && preview)
    body = (
      <section className="awx-preview" aria-label="Preview">
        <div className="awx-branch">
          <label htmlFor={`${id}-branch`}>Into a new branch</label>
          <div className="awx-row">
            <input
              id={`${id}-branch`}
              className="mono"
              value={branch}
              maxLength={255}
              onChange={(e) => setBranch(e.target.value)}
              aria-invalid={branchTaken || !!branchBad}
              aria-describedby={branchTaken || branchBad ? `${id}-branch-taken` : undefined}
            />
            <small className="muted">
              made from <strong>{preview.base?.branch ?? project.gitRef}</strong>; operations point
              at it until it is merged
            </small>
          </div>
          {branchTaken ? (
            <p className="bad-text small" id={`${id}-branch-taken`} role="alert">
              There is a branch {branch.trim()} already: give the import another name.
            </p>
          ) : (
            branchBad && (
              <p className="bad-text small" id={`${id}-branch-taken`} role="alert">
                {branchBad}.
              </p>
            )
          )}
        </div>
        {(preview.notRead?.length || preview.failed?.length) && (
          <p className="notice warn">
            {preview.notRead?.length
              ? `Not read in time: ${preview.notRead.join(', ')}: preview them again. `
              : ''}
            {preview.failed?.length ? `Not read: ${preview.failed.join('; ')}` : ''}
          </p>
        )}
        {preview.items.map((item, index) => (
          <article
            key={`${item.kind}:${item.id ?? item.name}`}
            className="panel awx-card"
            data-awx-item={index}
          >
            <header className="awx-card-head">
              <h2>
                {item.name} <span className="badge">{item.kind}</span>
              </h2>
              <code className="awx-file">{item.flow.file}</code>
            </header>
            <p className="muted">
              {item.flow.steps} step{item.flow.steps === 1 ? '' : 's'}
              {item.flow.drafts
                ? `: ${item.flow.implemented} implemented, ${item.flow.drafts} draft${item.flow.drafts === 1 ? '' : 's'} (${draftReasons(item.flow)})`
                : ', all implemented'}
              {item.flow.approvals
                ? ` · ${item.flow.approvals} approval${item.flow.approvals === 1 ? '' : 's'}`
                : ''}
              {item.flow.taken ? ` · key ${item.flow.taken} is taken: ${item.flow.key}` : ''}
              {item.before ? ` · imported before as ${item.before}` : ''}
            </p>
            <dl className="awx-facts">
              <dt>Operation</dt>
              <dd>
                {item.operation.name} <span className="badge awx-check">Check</span>
              </dd>
              {item.inventory && (
                <>
                  <dt>
                    <label htmlFor={`${id}-inv-${index}`}>Inventory</label>
                  </dt>
                  <dd className="awx-map">
                    <span>{awxInventoryName(item.inventory.awx)} →</span>
                    <select
                      id={`${id}-inv-${index}`}
                      aria-invalid={
                        waits === 'failed' ||
                        (unpicked.pickable && unpicked.awx.includes(item.inventory.awx))
                      }
                      data-awx-inventory
                      aria-describedby={`${id}-inv-why-${index}`}
                      value={inventoryValue(
                        inventories[item.inventory.awx] ?? '',
                        repo?.cfgInventory,
                      )}
                      onChange={(e) =>
                        setInventories({
                          ...inventories,
                          [item.inventory?.awx ?? '']: e.target.value,
                        })
                      }
                    >
                      {!repo?.cfgInventory && <option value="">Pick one</option>}
                      {inventoryChoices(
                        repo?.inventories ?? [],
                        repo?.cfgInventory,
                        item.inventory.suggested,
                      ).map((c) => (
                        <option key={c.path} value={c.path}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                    {waits === 'failed' || waits === 'reading' ? (
                      <small
                        className={waits === 'failed' ? 'bad-text' : 'muted'}
                        id={`${id}-inv-why-${index}`}
                      >
                        {waits === 'failed'
                          ? "The repository's inventories could not be read: nothing to pick yet"
                          : "Reading the repository's inventories…"}
                      </small>
                    ) : unpicked.awx.includes(item.inventory.awx) ? (
                      <small
                        className={unpicked.pickable ? 'bad-text' : 'warn-text'}
                        id={`${id}-inv-why-${index}`}
                      >
                        {unpicked.pickable
                          ? 'Pick one: no ansible.cfg names an inventory, so the operation would run with none'
                          : 'The repository has no inventory: the operation is made without one, and Left to do says so'}
                      </small>
                    ) : (
                      <small className="muted" id={`${id}-inv-why-${index}`}>
                        {item.inventory.why}
                      </small>
                    )}
                  </dd>
                </>
              )}
              {item.credentials.length > 0 && (
                <>
                  <dt>Credentials</dt>
                  <dd className="awx-creds">
                    {item.credentials.map((c, ci) => (
                      <span key={c.name} className="awx-map">
                        <label htmlFor={`${id}-cred-${index}-${ci}`}>
                          “{c.name}” ({KIND_WORDS[c.type ?? ''] ?? c.type ?? 'credential'}) →
                        </label>
                        <select
                          id={`${id}-cred-${index}-${ci}`}
                          value={credMap[c.name] ?? ''}
                          onChange={(e) => setCredMap({ ...credMap, [c.name]: e.target.value })}
                        >
                          <option value="">Add later</option>
                          {c.choices.map((cid) => (
                            <option key={cid} value={cid}>
                              {credName(cid) ?? cid}
                            </option>
                          ))}
                        </select>
                      </span>
                    ))}
                  </dd>
                </>
              )}
              {(item.startValues.length > 0 || item.secretVars.length > 0) && (
                <>
                  <dt>Start values</dt>
                  <dd>
                    {item.startValues.length ? (
                      <>
                        {item.startValues.map((v, i) => (
                          <span key={v}>
                            {i ? ', ' : ''}
                            <code>{v}</code>
                          </span>
                        ))}{' '}
                        from extra variables
                      </>
                    ) : (
                      'none'
                    )}
                    {item.secretVars.length > 0 && (
                      <>
                        ;{' '}
                        {item.secretVars.map((v, i) => (
                          <span key={v}>
                            {i ? ', ' : ''}
                            <code>{v}</code>
                          </span>
                        ))}{' '}
                        left out (looks like a secret)
                      </>
                    )}
                  </dd>
                </>
              )}
              {item.limit && (
                <>
                  <dt>Limit</dt>
                  <dd>
                    <code>{item.limit}</code>
                  </dd>
                </>
              )}
              <dt>Image</dt>
              <dd>
                {item.image?.environment ? (
                  <>
                    {item.image.environment.name}{' '}
                    <span className="muted">(the workspace's environment)</span>
                  </>
                ) : item.image ? (
                  <>
                    <code>{item.image.awx}</code>{' '}
                    <span className="muted">(no environment has it: named as the image)</span>
                  </>
                ) : (
                  <span className="muted">the server's default</span>
                )}
              </dd>
              {item.schedules.length > 0 && (
                <>
                  <dt>Schedules</dt>
                  <dd className="awx-schedules">
                    {item.schedules
                      .filter((s) => !s.unsupported)
                      .map((s) => (
                        <span key={s.name}>
                          “{s.name}”: {scheduleWords(s)}
                          {scheduleOwnWords(s, item.limit) &&
                            `; ${scheduleOwnWords(s, item.limit)}`}{' '}
                          <span className="badge">made off</span>
                        </span>
                      ))}
                  </dd>
                </>
              )}
            </dl>
            {item.notes.length > 0 && (
              <div className="notice warn awx-notes">
                <p>Not one to one:</p>
                <ul>
                  {notesOnce(item.notes).map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              </div>
            )}
            {item.schedules
              .filter((s) => s.unsupported)
              .map((s) => (
                <p key={s.name} className="notice error awx-unsupported">
                  Schedule “{s.name}” is not imported: {s.unsupported}. Add it by hand
                  {scheduleOwnWords(s) && ` (${scheduleOwnWords(s)})`}.
                </p>
              ))}
          </article>
        ))}
        {waits === 'failed' && (
          <div className="notice error" role="alert" id={`${id}-import-waits`}>
            <p>
              The repository's inventories could not be read: {repoRead.error?.replace(/\.?$/, '.')}{' '}
              Import waits until they are, as each operation needs one picked.
            </p>
            <button
              type="button"
              onClick={() => {
                repoRead.reload();
                // The button goes while it reads: the focus goes to the first inventory to pick.
                land(() => document.querySelector<HTMLElement>('[data-awx-inventory]'));
              }}
            >
              Try again
            </button>
          </div>
        )}
        {waitsForPick && (
          <p className="notice warn" id={`${id}-import-waits`}>
            Import waits for an inventory for{' '}
            {unpicked.awx.map((a) => (a ? `AWX “${a}”` : 'templates with none in AWX')).join(', ')}:
            no ansible.cfg in the repository names one.
          </p>
        )}
        <div className="awx-buttons">
          <button type="button" onClick={() => setStep(1)}>
            Back
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy || !branch.trim() || branchTaken || !!branchBad || !!waits}
            aria-describedby={waitsForPick || waits === 'failed' ? `${id}-import-waits` : undefined}
            onClick={() => void runImport()}
            data-awx-import
          >
            {busy
              ? 'Importing…'
              : `Import ${preview.items.length} template${preview.items.length === 1 ? '' : 's'}`}
          </button>
        </div>
      </section>
    );
  else if (done)
    body = (
      <section className="awx-result" aria-labelledby={`${id}-done`}>
        <h2 id={`${id}-done`}>
          Imported {done.flows.length} template{done.flows.length === 1 ? '' : 's'} into{' '}
          <code>{done.branch}</code>
        </h2>
        <p className="muted">
          Commit <code>{done.commit.slice(0, 12)}</code>. Merge it where your team merges; the
          server does not merge branches.
        </p>
        <div className="awx-table-box">
          <table className="awx-table awx-made">
            <thead>
              <tr>
                <th>Flow</th>
                <th>Operation</th>
                <th>Schedules</th>
              </tr>
            </thead>
            <tbody>
              {done.flows.map((f) => {
                const config = done.operations.find((c) => c.flow === f.file);
                const count = config
                  ? done.schedules.filter((s) => s.operation === config.id).length
                  : 0;
                return (
                  <tr key={f.file}>
                    <td>
                      {f.name} <code className="muted awx-file">{f.key}</code>
                    </td>
                    <td>
                      {config ? (
                        <>
                          <Link to={`${base}/launch/${encodeURIComponent(config.id)}`}>
                            {config.name}
                          </Link>{' '}
                          <span className="badge awx-check">Check</span>{' '}
                          {/* In the configuration's cell: a column of its own went off a phone. */}
                          <button
                            type="button"
                            className="awx-run"
                            disabled={busy}
                            onClick={() => void checkRun(config.id)}
                          >
                            Check run
                          </button>
                        </>
                      ) : (
                        <span className="muted">not made</span>
                      )}
                    </td>
                    <td>{count ? `${count}, off` : '–'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {done.left.length > 0 && (
          <div className="panel awx-left" data-awx-left>
            <h3>Left to do</h3>
            <ul>
              {done.left.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          </div>
        )}
      </section>
    );
  return (
    <>
      {crumbs}
      <PageHead
        title="Import from AWX"
        help="import-playbooks.md#import-from-awx-or-automation-controller"
      />
      <StepBar at={step} onGo={setStep} />
      {problem && (
        <p className="notice error" role="alert" ref={problemRef} tabIndex={-1}>
          {problem}
        </p>
      )}
      {body}
    </>
  );
}
