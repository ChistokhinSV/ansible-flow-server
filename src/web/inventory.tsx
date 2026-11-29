// AFS-225 (ADR-0040 §1): a project's Inventory tab. The server reads the inventory with the
// designer's code and sends it masked; changes are the designer's `inventory` tool ops, kept here
// as a change set (in this browser, as the Files tab keeps its own) and previewed by the server,
// which sends the inventory as it would be and a masked diff. Save makes one commit by the person.
// No value of a vaulted or secret-looking variable ever reaches this page: such a value is
// replaced write-only, typed twice.
import { parseValue } from '@ansible-flow/core/inventory/edit';
import type {
  InventoryModel,
  ModelGroup,
  ModelHost,
  ModelVar,
} from '@ansible-flow/core/inventory/model';
import type { InventoryChangeOp } from '@ansible-flow/core/inventory/plan';
import { type FormEvent, type ReactNode, useEffect, useMemo, useState } from 'react';
import type { FileDiff, InventoryView } from '../server/inventory/inventory';
import { atLeast, useProjectAccess } from './access';
import { ApiError, api, apiCall, type User } from './api';
import { ask } from './confirm';
import { MissingProject } from './help';
import { ProjectStatus } from './pages';
import { Link, navigate, useUnsaved } from './router';
import {
  AdminNames,
  Breadcrumb,
  Loading,
  messageOf,
  PageHead,
  ProjectName,
  Tabs,
  useLoad,
} from './ui';

type Op = InventoryChangeOp;

export interface InventoryAnswer extends InventoryView {
  branch: string;
  commit: string;
  mayChange: boolean;
}
interface Preview {
  base: string;
  lines: string[];
  files: FileDiff[];
  model: InventoryModel;
}
interface Saved {
  branch: string;
  commit: string;
  files: string[];
  lines: string[];
  unchanged?: boolean;
}

export const inventoryApi = {
  view: (id: string, inventory?: string, host?: string) => {
    const q = new URLSearchParams();
    if (inventory) q.set('inventory', inventory);
    if (host) q.set('host', host);
    const query = q.toString();
    return apiCall<InventoryAnswer>(
      'GET',
      `/projects/${encodeURIComponent(id)}/inventory${query ? `?${query}` : ''}`,
    );
  },
  preview: (id: string, body: { inventory: string; base?: string; ops: Op[] }) =>
    apiCall<Preview>('POST', `/projects/${encodeURIComponent(id)}/inventory/changes`, {
      ...body,
      preview: true,
    }),
  save: (
    id: string,
    body: { inventory: string; base?: string; ops: Op[]; message?: string; create?: boolean },
  ) => apiCall<Saved>('POST', `/projects/${encodeURIComponent(id)}/inventory/changes`, body),
};

/** The change set of one inventory: the ops, and the commit they began at. */
interface ChangeSet {
  base?: string;
  ops: Op[];
}
const storeKey = (project: string, inventory: string) => `afs.inventory.${project}.${inventory}`;
function loadSet(project: string, inventory: string): ChangeSet {
  try {
    const raw = window.localStorage.getItem(storeKey(project, inventory));
    const parsed = raw ? (JSON.parse(raw) as ChangeSet) : undefined;
    return parsed && Array.isArray(parsed.ops) ? parsed : { ops: [] };
  } catch {
    return { ops: [] };
  }
}
function keepSet(project: string, inventory: string, set: ChangeSet): void {
  try {
    if (set.ops.length)
      window.localStorage.setItem(storeKey(project, inventory), JSON.stringify(set));
    else window.localStorage.removeItem(storeKey(project, inventory));
  } catch {
    // Storage can be blocked: the change set lives as long as the page then.
  }
}

/** The names an op is about (host, group, and the new name of a rename). */
export function opTouches(op: Op): string[] {
  const o = op as Record<string, unknown>;
  return ['host', 'group', 'to', 'from', 'parent']
    .map((k) => o[k])
    .filter((v): v is string => typeof v === 'string');
}

/** The message offered at Save: the change lines, in a few words. */
export function messageFrom(lines: string[]): string {
  const short = lines.map((l) => l.replace(/\.$/, '').replace(/^./, (c) => c.toLowerCase()));
  return short.length ? `Inventory: ${short.join('; ')}` : '';
}

/** A value as text to edit in place: strings as they are, the rest as YAML-like JSON. */
export function valueText(v: ModelVar): string {
  if (v.value === undefined) return v.text;
  return typeof v.value === 'string' ? v.value : JSON.stringify(v.value);
}

type Picked = { kind: 'host' | 'group'; name: string } | { kind: 'range'; name: string };

/** A form open in the detail pane or the head. */
type Form =
  | { kind: 'add-host' }
  | { kind: 'add-group' }
  | { kind: 'rename' }
  | { kind: 'move' }
  | { kind: 'add-to-group' }
  | { kind: 'add-var' }
  | { kind: 'replace'; key: string };

export function InventoryPage({
  me,
  workspace,
  project: key,
}: {
  me: User;
  workspace: string;
  project: string;
}) {
  const params = new URLSearchParams(window.location.search);
  const asked = params.get('inventory') ?? undefined;
  const found = useLoad(
    async () => (await api.projects(workspace)).find((p) => p.key === key),
    [workspace, key],
  );
  const project = found.data;
  const id = project?.id;
  const access = useProjectAccess(id).data;
  const mayRead = me.admin || atLeast(access?.workspace ?? null, 'ro');
  const view = useLoad(
    async () => (id && mayRead && project?.commit ? inventoryApi.view(id, asked) : undefined),
    [id, asked, project?.commit, mayRead],
  );
  const data = view.data;
  const inventory = data?.inventory;
  const mayChange = !!data?.mayChange;

  const [set, setSet] = useState<ChangeSet>({ ops: [] });
  useEffect(() => {
    if (id && inventory) setSet(loadSet(id, inventory));
  }, [id, inventory]);
  const update = (next: ChangeSet) => {
    setSet(next);
    if (id && inventory) keepSet(id, inventory, next);
  };
  const add = (...ops: Op[]) => {
    setSaid(undefined);
    update({ base: set.base ?? data?.commit, ops: [...set.ops, ...ops] });
  };
  useUnsaved(set.ops.length > 0, `/w/${workspace}/${key}/inventory`);

  // The inventory as the change set would leave it, from the server.
  const [preview, setPreview] = useState<Preview>();
  const [refused, setRefused] = useState<string>();
  useEffect(() => {
    if (!id || !inventory || !set.ops.length) {
      setPreview(undefined);
      setRefused(undefined);
      return;
    }
    let live = true;
    inventoryApi
      .preview(id, { inventory, ops: set.ops, ...(set.base ? { base: set.base } : {}) })
      .then(
        (p) => {
          if (!live) return;
          setPreview(p);
          setRefused(undefined);
        },
        (e) => live && setRefused(messageOf(e)),
      );
    return () => {
      live = false;
    };
  }, [id, inventory, set]);

  const model = preview?.model ?? data?.model;
  const touched = useMemo(() => new Set(set.ops.flatMap(opTouches)), [set.ops]);
  const [picked, setPicked] = useState<Picked>();
  // On a phone the details are under the tree: a pick brings them into sight.
  useEffect(() => {
    if (picked && window.innerWidth <= 900)
      document.querySelector('.inv-detail')?.scrollIntoView?.({ block: 'start' });
  }, [picked]);
  const [filter, setFilter] = useState('');
  const [form, setForm] = useState<Form>();
  const [review, setReview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ ok?: string; error?: string; files?: string[] }>();

  const base = `/w/${workspace}/${key}`;
  const crumbs = (
    <Breadcrumb>
      <Link to="/workspaces">Workspaces</Link> / <Link to={`/w/${workspace}`}>{workspace}</Link> /{' '}
      <Link to={base}>
        <ProjectName workspace={workspace} project={key} />
      </Link>{' '}
      / <span aria-current="page">Inventory</span>
    </Breadcrumb>
  );
  if (!project)
    return found.loading ? (
      <>
        {crumbs}
        <PageHead title="Inventory" />
        <Loading state={found} />
      </>
    ) : (
      <MissingProject workspace={workspace} project={key} error={found.error} />
    );

  const tabs = (
    <Tabs
      label="Project"
      base={base}
      current="inventory"
      tabs={[
        { key: '', label: 'Overview' },
        { key: 'runs', label: 'Runs' },
        ...(access?.flowOnly && !me.admin
          ? []
          : [
              { key: 'files', label: 'Files' },
              { key: 'inventory', label: 'Inventory' },
              { key: 'history', label: 'History' },
              { key: 'branches', label: 'Branches' },
              { key: 'settings', label: 'Settings' },
            ]),
      ]}
    />
  );
  const head = (
    <>
      {crumbs}
      <PageHead help="inventory.md" title={project.name} lead={project.description || undefined} />
      <ProjectStatus project={project} me={me} base={base} />
      {tabs}
    </>
  );
  if (access && !mayRead)
    return (
      <>
        {head}
        <p className="empty">
          The inventory is for who may read the project's files: ask an administrator
          <AdminNames /> for access to the whole workspace.
        </p>
      </>
    );
  if (!project.commit)
    return (
      <>
        {head}
        <p className="empty">No commits yet: the inventory comes with the project's files.</p>
      </>
    );

  const choose = (path: string) => {
    const q = new URLSearchParams(window.location.search);
    q.set('inventory', path);
    setPicked(undefined);
    setForm(undefined);
    navigate(`${window.location.pathname}?${q.toString()}`, { replace: true });
  };

  const save = async () => {
    if (!id || !inventory) return;
    setBusy(true);
    try {
      const done = await inventoryApi.save(id, {
        inventory,
        ops: set.ops,
        ...(set.base ? { base: set.base } : {}),
        ...(message.trim() ? { message: message.trim() } : {}),
      });
      update({ ops: [] });
      setSaving(false);
      setReview(false);
      setMessage('');
      setSaid({ ok: `Saved to ${done.branch} as ${done.commit.slice(0, 12)}.` });
      found.reload();
      view.reload();
    } catch (e) {
      setSaid({
        error: messageOf(e),
        ...(e instanceof ApiError && e.details.files ? { files: e.details.files } : {}),
      });
    }
    setBusy(false);
  };

  return (
    <>
      {head}
      {said?.ok && (
        <p className="notice ok" role="status">
          {said.ok}
        </p>
      )}
      {said?.error && (
        <div className="notice error" role="alert">
          <p>{said.error}</p>
          {said.files && (
            <>
              <ul>
                {said.files.map((f) => (
                  <li key={f}>
                    <code>{f}</code>
                  </li>
                ))}
              </ul>
              <p>
                Take back the changes to those files, or begin them again from where the branch is
                now.{' '}
                <button
                  type="button"
                  onClick={() => {
                    setSaid(undefined);
                    update({ ops: set.ops });
                    found.reload();
                    view.reload();
                  }}
                >
                  Begin from the branch now
                </button>
              </p>
            </>
          )}
        </div>
      )}
      <Loading state={view} />
      {data && !inventory && (
        <NewInventory
          mayChange={mayChange}
          onMake={async (path) => {
            if (!id) return;
            try {
              await inventoryApi.save(id, { inventory: path, create: true, ops: [] });
              choose(path);
              found.reload();
            } catch (e) {
              setSaid({ error: messageOf(e) });
            }
          }}
        />
      )}
      {data && inventory && model && (
        <>
          <div className="inv-head">
            <label className="inv-choice">
              Inventory
              <select value={inventory} onChange={(e) => choose(e.target.value)}>
                {(data.inventories.some((c) => c.path === inventory)
                  ? data.inventories
                  : [{ path: inventory }, ...data.inventories]
                ).map((c) => (
                  <option key={c.path} value={c.path}>
                    {c.path}
                    {'named' in c && c.named ? ' · named by ansible.cfg' : ''}
                  </option>
                ))}
              </select>
            </label>
            <label className="inv-find">
              Find a host or group
              <input
                type="search"
                value={filter}
                placeholder="sw-edge"
                onChange={(e) => setFilter(e.target.value)}
              />
            </label>
            {mayChange && model.sources.some((s) => s.changeable) && (
              <div className="inv-adds">
                <button type="button" onClick={() => setForm({ kind: 'add-host' })}>
                  Add host
                </button>
                <button type="button" onClick={() => setForm({ kind: 'add-group' })}>
                  Add group
                </button>
              </div>
            )}
          </div>
          {!mayChange && (
            <p className="muted small inv-why">
              Read-only: changing the inventory needs rw on the workspace (ask an administrator
              <AdminNames />
              ). Masking goes by name, so a secret under another name (snmp_community) shows: vault
              such values.
            </p>
          )}
          {refused && (
            <p className="notice error" role="alert">
              {refused} Take back the last change, or change it.
            </p>
          )}
          {(form?.kind === 'add-host' || form?.kind === 'add-group') && (
            <AddForm
              kind={form.kind}
              model={model}
              picked={picked}
              onCancel={() => setForm(undefined)}
              onAdd={(op, name) => {
                add(op);
                setForm(undefined);
                setPicked({ kind: form.kind === 'add-host' ? 'host' : 'group', name });
              }}
            />
          )}
          {model.problems.length > 0 && (
            <div className="notice inv-problems" role="note">
              <p>Ansible will refuse these lines:</p>
              <ul>
                {model.problems.map((p) => (
                  <li key={`${p.file}:${p.line}`}>
                    <code>
                      {p.file}:{p.line + 1}
                    </code>{' '}
                    {p.message}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="inv-main">
            <section className="panel inv-tree" aria-label="Groups and hosts">
              <Tree
                model={model}
                filter={filter}
                picked={picked}
                touched={touched}
                onPick={(p) => {
                  setPicked(p);
                  setForm((f) =>
                    f?.kind === 'add-host' || f?.kind === 'add-group' ? f : undefined,
                  );
                }}
              />
              {model.sources
                .filter((s) => !s.changeable)
                .map((s) => (
                  <p key={s.path} className="inv-source" role="note">
                    {s.reason ?? `${s.path}: read-only`} <span className="tag">read-only</span>
                  </p>
                ))}
            </section>
            <section className="panel inv-detail" aria-label="Details">
              {picked ? (
                <Detail
                  projectId={id as string}
                  model={model}
                  baseModel={data.model}
                  picked={picked}
                  inventory={inventory}
                  hostVarsLeftOut={!!data.hostVarsLeftOut}
                  mayChange={mayChange}
                  form={form}
                  setForm={setForm}
                  touched={touched}
                  onPick={setPicked}
                  onOps={(ops, next) => {
                    add(...ops);
                    setForm(undefined);
                    if (next) setPicked(next);
                  }}
                />
              ) : (
                <p className="muted">
                  Pick a host or group to see its variables and where each is written.
                </p>
              )}
            </section>
          </div>
          {review && preview && (
            <section className="panel inv-review" aria-labelledby="inv-review">
              <h2 id="inv-review">What Save writes</h2>
              <ol className="inv-lines">
                {preview.lines.map((line, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: a line is its op's place
                  <li key={i}>
                    {line}{' '}
                    {set.ops[i] && (
                      <button
                        type="button"
                        className="link"
                        aria-label={`Take back: ${line}`}
                        onClick={() => update({ ...set, ops: set.ops.filter((_, j) => j !== i) })}
                      >
                        Take back
                      </button>
                    )}
                  </li>
                ))}
              </ol>
              {preview.files.map((f) => (
                <Diff key={f.path} diff={f} />
              ))}
            </section>
          )}
          {set.ops.length > 0 && (
            <section className="inv-bar" aria-label="Changes not saved">
              <p className="inv-bar-words">
                <strong>
                  {set.ops.length} change{set.ops.length === 1 ? '' : 's'}
                </strong>{' '}
                <span className="muted">{(preview?.lines ?? []).join(' · ')}</span>
              </p>
              {saving && mayChange ? (
                <form
                  className="inv-save"
                  onSubmit={(e: FormEvent) => {
                    e.preventDefault();
                    void save();
                  }}
                >
                  <label>
                    Message
                    <input
                      // biome-ignore lint/a11y/noAutofocus: opened by Save…
                      autoFocus
                      value={message}
                      placeholder={messageFrom(preview?.lines ?? [])}
                      onChange={(e) => setMessage(e.target.value)}
                    />
                  </label>
                  <button type="submit" className="primary" disabled={busy || !!refused}>
                    {busy ? 'Saving…' : `Save to ${data.branch}`}
                  </button>
                  <button type="button" onClick={() => setSaving(false)} disabled={busy}>
                    Cancel
                  </button>
                </form>
              ) : (
                <div className="inv-bar-actions">
                  <button
                    type="button"
                    onClick={async () => {
                      const n = set.ops.length;
                      if (
                        !(await ask(
                          `Discard ${n === 1 ? 'the change' : `all ${n} changes`} not saved? ${n === 1 ? 'It' : 'They'} cannot be brought back.`,
                          { yes: 'Discard', danger: true },
                        ))
                      )
                        return;
                      update({ ops: [] });
                      setReview(false);
                    }}
                  >
                    Discard
                  </button>
                  <button
                    type="button"
                    aria-pressed={review}
                    onClick={() => setReview((r) => !r)}
                    disabled={!preview}
                  >
                    Review
                  </button>
                  {mayChange && (
                    <button
                      type="button"
                      className="primary"
                      onClick={() => {
                        setMessage(messageFrom(preview?.lines ?? []));
                        setSaving(true);
                      }}
                      disabled={!!refused || !preview}
                    >
                      Save…
                    </button>
                  )}
                </div>
              )}
            </section>
          )}
        </>
      )}
    </>
  );
}

function NewInventory({
  mayChange,
  onMake,
}: {
  mayChange: boolean;
  onMake(path: string): Promise<void>;
}) {
  const [path, setPath] = useState('inventories/hosts.yml');
  const [busy, setBusy] = useState(false);
  return (
    <section className="panel inv-new" aria-labelledby="inv-new">
      <h2 id="inv-new">No inventory yet</h2>
      <p className="muted">
        No ansible.cfg names one, and no file looks like one (hosts, inventory, inventories/…).
      </p>
      {mayChange ? (
        <form
          className="inline-form"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            await onMake(path.trim());
            setBusy(false);
          }}
        >
          <label>
            New inventory <input value={path} onChange={(e) => setPath(e.target.value)} size={30} />
          </label>{' '}
          <button type="submit" className="primary" disabled={busy || !path.trim()}>
            {busy ? 'Making…' : 'New inventory'}
          </button>
        </form>
      ) : (
        <p className="muted">Making one needs rw on the workspace.</p>
      )}
    </section>
  );
}

/** The groups as a tree, with `all` and `ungrouped` as Ansible has them; drawn by open group. */
function Tree({
  model,
  filter,
  picked,
  touched,
  onPick,
}: {
  model: InventoryModel;
  filter: string;
  picked: Picked | undefined;
  touched: Set<string>;
  onPick(p: Picked): void;
}) {
  const groups = useMemo(() => new Map(model.groups.map((g) => [g.name, g])), [model]);
  const hosts = useMemo(() => new Map(model.hosts.map((h) => [h.name, h])), [model]);
  const total = model.hosts.length;
  const [open, setOpen] = useState<Set<string>>(
    () => new Set(['all', ...(total <= 100 ? (groups.get('all')?.children ?? []) : [])]),
  );
  const toggle = (name: string) =>
    setOpen((o) => {
      const next = new Set(o);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  const isPicked = (kind: Picked['kind'], name: string) =>
    picked?.kind === kind && picked.name === name;
  const q = filter.trim().toLowerCase();
  if (q) {
    const g = model.groups.filter((x) => x.name.toLowerCase().includes(q));
    const h = model.hosts.filter((x) => x.name.toLowerCase().includes(q)).slice(0, 500);
    return (
      <ul className="inv-list" aria-label="Found">
        {!g.length && !h.length && <li className="muted">Nothing matches.</li>}
        {g.map((x) => (
          <li key={`g:${x.name}`}>
            <button
              type="button"
              className={`inv-row inv-group${isPicked('group', x.name) ? ' selected' : ''}`}
              onClick={() => onPick({ kind: 'group', name: x.name })}
            >
              {x.name} <span className="muted">group · {x.hostCount}</span>
            </button>
          </li>
        ))}
        {h.map((x) => (
          <li key={`h:${x.name}`}>
            <button
              type="button"
              className={`inv-row${isPicked('host', x.name) ? ' selected' : ''}`}
              onClick={() => onPick({ kind: 'host', name: x.name })}
            >
              {x.name} <span className="muted">{x.groups.join(', ')}</span>
            </button>
          </li>
        ))}
      </ul>
    );
  }
  const node = (name: string, depth: number, path: string[]): ReactNode => {
    const g = groups.get(name);
    if (!g || path.includes(name)) return null;
    const isOpen = open.has(name);
    const inner = g.children.length + g.hostLines.length > 0;
    return (
      <li key={`${path.join('/')}/${name}`}>
        <div className="inv-item">
          {inner ? (
            <button
              type="button"
              className="quiet icon-button inv-fold"
              aria-expanded={isOpen}
              aria-label={`${isOpen ? 'Fold' : 'Unfold'} ${name}`}
              title={`${isOpen ? 'Fold' : 'Unfold'} ${name}`}
              onClick={() => toggle(name)}
            >
              {isOpen ? '▾' : '▸'}
            </button>
          ) : (
            <span className="inv-fold-space" />
          )}
          <button
            type="button"
            className={`inv-row inv-group${isPicked('group', name) ? ' selected' : ''}`}
            onClick={() => onPick({ kind: 'group', name })}
          >
            {name} <span className="muted">{g.hostCount}</span>
            {touched.has(name) && <span className="tag changed">changed</span>}
          </button>
        </div>
        {isOpen && inner && (
          <ul className="inv-tree-list">
            {g.children.map((c) => node(c, depth + 1, [...path, name]))}
            {g.hostLines.map((line) => {
              const host = hosts.get(line);
              const range = !host && /\[.+\]/.test(line);
              return (
                <li key={`${name}:${line}`}>
                  <div className="inv-item">
                    <span className="inv-fold-space" />
                    <button
                      type="button"
                      className={`inv-row${isPicked(range ? 'range' : 'host', line) ? ' selected' : ''}`}
                      onClick={() => onPick({ kind: range ? 'range' : 'host', name: line })}
                    >
                      {line}
                      {range && <span className="tag">range, read-only</span>}
                      {touched.has(line) && <span className="tag changed">changed</span>}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </li>
    );
  };
  return (
    <ul className="inv-tree-list inv-top">
      {node('all', 0, [])}
      {/* Groups no parent links (only a group_vars/ file names them). */}
      {model.groups
        .filter((g) => g.name !== 'all' && !g.parents.length)
        .map((g) => node(g.name, 0, ['all']))}
    </ul>
  );
}

function AddForm({
  kind,
  model,
  picked,
  onCancel,
  onAdd,
}: {
  kind: 'add-host' | 'add-group';
  model: InventoryModel;
  picked: Picked | undefined;
  onCancel(): void;
  onAdd(op: Op, name: string): void;
}) {
  const named = model.groups.filter((g) => g.name !== 'all');
  const [name, setName] = useState('');
  const [group, setGroup] = useState(
    picked?.kind === 'group' && picked.name !== 'all'
      ? picked.name
      : kind === 'add-host'
        ? (named.find((g) => g.name !== 'ungrouped')?.name ?? 'ungrouped')
        : '',
  );
  const file = model.sources.find((s) => s.changeable)?.path;
  return (
    <form
      className="panel inv-form"
      aria-label={kind === 'add-host' ? 'Add host' : 'Add group'}
      onSubmit={(e) => {
        e.preventDefault();
        const n = name.trim();
        if (!n) return;
        if (kind === 'add-host') onAdd({ op: 'add_host', host: n, group: group || 'ungrouped' }, n);
        else
          onAdd(
            {
              op: 'add_group',
              group: n,
              ...(group ? { parent: group } : {}),
              ...(!group && file ? { file } : {}),
            },
            n,
          );
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onCancel();
      }}
    >
      <label>
        {kind === 'add-host' ? 'Host' : 'Group'}
        <input
          // biome-ignore lint/a11y/noAutofocus: the form just opened
          autoFocus
          value={name}
          placeholder={kind === 'add-host' ? 'sw-edge-03' : 'site_b'}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <label>
        {kind === 'add-host' ? 'In group' : 'Under'}
        <select value={group} onChange={(e) => setGroup(e.target.value)}>
          {kind === 'add-group' && <option value="">the top level</option>}
          {named.map((g) => (
            <option key={g.name} value={g.name}>
              {g.name}
            </option>
          ))}
        </select>
      </label>
      <button type="submit" className="primary" disabled={!name.trim()}>
        Add
      </button>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}

function Detail({
  projectId,
  model,
  baseModel,
  picked,
  inventory,
  hostVarsLeftOut,
  mayChange,
  form,
  setForm,
  touched,
  onPick,
  onOps,
}: {
  projectId: string;
  model: InventoryModel;
  baseModel: InventoryModel | undefined;
  picked: Picked;
  inventory: string;
  hostVarsLeftOut: boolean;
  mayChange: boolean;
  form: Form | undefined;
  setForm(f: Form | undefined): void;
  touched: Set<string>;
  onPick(p: Picked): void;
  onOps(ops: Op[], next?: Picked): void;
}) {
  if (picked.kind === 'range') {
    const of = model.hosts.filter((h) => h.range === picked.name);
    return (
      <>
        <h2 className="inv-title">{picked.name}</h2>
        <p className="muted">
          {of[0]?.readOnly ?? 'A range of hosts: change its line on the Files tab.'}
        </p>
        <ul className="inv-chips">
          {of.map((h) => (
            <li key={h.name}>
              <button
                type="button"
                className="link"
                onClick={() => onPick({ kind: 'host', name: h.name })}
              >
                {h.name}
              </button>
            </li>
          ))}
        </ul>
      </>
    );
  }
  const host = picked.kind === 'host' ? model.hosts.find((h) => h.name === picked.name) : undefined;
  const group =
    picked.kind === 'group' ? model.groups.find((g) => g.name === picked.name) : undefined;
  if (!host && !group)
    return <p className="muted">{picked.name} is not in the inventory (any more).</p>;
  const target = host ? { host: host.name } : { group: (group as ModelGroup).name };
  const at = (host ?? group)?.at;
  const isNew =
    !!baseModel &&
    !(host
      ? baseModel.hosts.some((h) => h.name === host.name)
      : baseModel.groups.some((g) => g.name === group?.name));
  const builtIn = !!group && (group.name === 'all' || group.name === 'ungrouped');
  const lineReadOnly = host?.readOnly;
  const changeable = mayChange && model.sources.some((s) => s.changeable);
  const otherGroups = model.groups.filter(
    (g) => g.name !== 'all' && g.name !== 'ungrouped' && !host?.groups.includes(g.name),
  );
  return (
    <>
      <div className="inv-detail-head">
        <div>
          <h2 className="inv-title">
            {picked.name}
            {group && <span className="muted"> group</span>}
          </h2>
          <p className="muted small">
            {at ? (
              <>
                Written in {at.file}, line {at.line + 1}
              </>
            ) : group && !group.written ? (
              "Ansible's own group"
            ) : (
              'Named only by a variables file'
            )}
            {isNew
              ? ' · added in this change set'
              : touched.has(picked.name)
                ? ' · changed in this change set'
                : ''}
          </p>
        </div>
        {changeable && !builtIn && !lineReadOnly && (
          <div className="inv-detail-actions">
            {host && (
              <button type="button" onClick={() => setForm({ kind: 'move' })}>
                Move to group…
              </button>
            )}
            <button type="button" onClick={() => setForm({ kind: 'rename' })}>
              Rename
            </button>
            <button
              type="button"
              onClick={async () => {
                if (
                  !(await ask(
                    host
                      ? `Remove ${host.name} from the inventory (every group it is in)?`
                      : `Remove the group ${group?.name}? Its hosts stay in their other groups.`,
                    { yes: 'Remove', danger: true },
                  ))
                )
                  return;
                onOps([
                  host
                    ? { op: 'remove_host', host: host.name }
                    : { op: 'remove_group', group: (group as ModelGroup).name },
                ]);
              }}
            >
              Remove
            </button>
          </div>
        )}
      </div>
      {lineReadOnly && <p className="muted small">{lineReadOnly}</p>}
      {form?.kind === 'rename' && (
        <OneField
          label="New name"
          start={picked.name}
          action="Rename"
          onCancel={() => setForm(undefined)}
          onDone={(to) =>
            onOps(
              [
                host
                  ? { op: 'rename_host', host: host.name, to }
                  : { op: 'rename_group', group: (group as ModelGroup).name, to },
              ],
              { kind: host ? 'host' : 'group', name: to },
            )
          }
        />
      )}
      {form?.kind === 'move' && host && (
        <MoveForm
          host={host}
          groups={model.groups.filter((g) => g.name !== 'all')}
          onCancel={() => setForm(undefined)}
          onMove={(from, to) => onOps([{ op: 'move_host', host: host.name, from, to }])}
        />
      )}
      {host && (
        <>
          <h3 className="inv-sub">Groups</h3>
          <ul className="inv-chips">
            {host.groups.map((g) => (
              <li key={g}>
                <button
                  type="button"
                  className="chip"
                  onClick={() => onPick({ kind: 'group', name: g })}
                >
                  {g}
                </button>
              </li>
            ))}
            {changeable && !lineReadOnly && otherGroups.length > 0 && (
              <li>
                <button type="button" onClick={() => setForm({ kind: 'add-to-group' })}>
                  Add to group…
                </button>
              </li>
            )}
          </ul>
          {form?.kind === 'add-to-group' && (
            <PickGroup
              groups={otherGroups}
              onCancel={() => setForm(undefined)}
              onPick={(g) => onOps([{ op: 'add_host', host: host.name, group: g }])}
            />
          )}
        </>
      )}
      {group && (
        <>
          {group.children.length > 0 && (
            <>
              <h3 className="inv-sub">Children</h3>
              <ul className="inv-chips">
                {group.children.map((c) => (
                  <li key={c}>
                    <button
                      type="button"
                      className="chip"
                      onClick={() => onPick({ kind: 'group', name: c })}
                    >
                      {c}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          <h3 className="inv-sub">Hosts ({group.hostCount})</h3>
          {group.hostLines.length ? (
            <ul className="inv-chips">
              {group.hostLines.slice(0, 200).map((h) => (
                <li key={h}>
                  <button
                    type="button"
                    className="chip"
                    onClick={() =>
                      onPick({
                        kind:
                          /\[.+\]/.test(h) && !model.hosts.some((x) => x.name === h)
                            ? 'range'
                            : 'host',
                        name: h,
                      })
                    }
                  >
                    {h}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted small">None written right under it.</p>
          )}
        </>
      )}
      <Variables
        projectId={projectId}
        inventory={inventory}
        host={host}
        group={group}
        baseModel={baseModel}
        leftOut={hostVarsLeftOut}
        mayChange={changeable && !host?.varsReadOnly}
        form={form}
        setForm={setForm}
        onOps={(ops) => onOps(ops)}
        target={target}
      />
      {host?.varsReadOnly && <p className="muted small">{host.varsReadOnly}</p>}
    </>
  );
}

function Variables({
  projectId,
  inventory,
  host,
  group,
  baseModel,
  leftOut,
  mayChange,
  form,
  setForm,
  onOps,
  target,
}: {
  projectId: string;
  inventory: string;
  host: ModelHost | undefined;
  group: ModelGroup | undefined;
  baseModel: InventoryModel | undefined;
  leftOut: boolean;
  mayChange: boolean;
  form: Form | undefined;
  setForm(f: Form | undefined): void;
  onOps(ops: Op[]): void;
  target: { host: string } | { group: string };
}) {
  // A large inventory's hosts come without their variables: one host's are asked for.
  const asked = useLoad(
    async () =>
      host && !host.vars && leftOut
        ? (await inventoryApi.view(projectId, inventory, host.name)).model?.hosts.find(
            (h) => h.name === host.name,
          )?.vars
        : undefined,
    [projectId, inventory, host?.name, !!host?.vars],
  );
  const vars = host ? (host.vars ?? asked.data ?? []) : (group?.vars ?? []);
  const before = host
    ? baseModel?.hosts.find((h) => h.name === host.name)?.vars
    : baseModel?.groups.find((g) => g.name === group?.name)?.vars;
  const stateOf = (v: ModelVar) => {
    const was = before?.find((b) => b.key === v.key);
    return !was ? 'new' : was.text !== v.text || was.file !== v.file ? 'changed' : undefined;
  };
  return (
    <>
      <h3 className="inv-sub">Variables</h3>
      {host && !host.vars && leftOut && <Loading state={asked} />}
      {vars.length ? (
        <table className="inv-vars" aria-label="Variables">
          <thead>
            <tr>
              <th>Name</th>
              <th>Value</th>
              <th>Written in</th>
              <th>
                <span className="sr-only">Changes</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {vars.map((v) => (
              <VarRow
                key={`${v.file}:${v.key}`}
                v={v}
                state={baseModel ? stateOf(v) : undefined}
                mayChange={mayChange && !v.readOnly}
                onSet={(value) => onOps([{ op: 'set_var', ...target, key: v.key, value }])}
                onReplace={() => setForm({ kind: 'replace', key: v.key })}
                onRemove={async () => {
                  if (await ask(`Remove ${v.key} from ${v.file}?`, { yes: 'Remove', danger: true }))
                    onOps([{ op: 'remove_var', ...target, key: v.key }]);
                }}
              />
            ))}
          </tbody>
        </table>
      ) : (
        !(host && !host.vars && leftOut) && <p className="muted small">No variables.</p>
      )}
      {form?.kind === 'replace' && (
        <ReplaceSecret
          name={form.key}
          onCancel={() => setForm(undefined)}
          onSet={(value) => onOps([{ op: 'set_var', ...target, key: form.key, value }])}
        />
      )}
      {mayChange &&
        (form?.kind === 'add-var' ? (
          <AddVariable
            isHost={!!host}
            onCancel={() => setForm(undefined)}
            onAdd={(key, value, where) =>
              onOps([{ op: 'set_var', ...target, key, value, ...(where ? { where } : {}) }])
            }
          />
        ) : (
          <button
            type="button"
            className="inv-add-var"
            onClick={() => setForm({ kind: 'add-var' })}
          >
            Add variable
          </button>
        ))}
    </>
  );
}

function VarRow({
  v,
  state,
  mayChange,
  onSet,
  onReplace,
  onRemove,
}: {
  v: ModelVar;
  state: 'new' | 'changed' | undefined;
  mayChange: boolean;
  onSet(value: unknown): void;
  onReplace(): void;
  onRemove(): void;
}) {
  const shown = valueText(v);
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [shown]);
  const commit = () => {
    if (text === shown) return;
    onSet(parseValue(text));
  };
  return (
    <tr>
      <td className="inv-var-name">
        <code>{v.key}</code>
      </td>
      <td className="inv-var-value">
        {v.masked ? (
          <em className="muted">{v.masked.replace(/^\(|\)$/g, '')}</em>
        ) : mayChange ? (
          <input
            aria-label={`Value of ${v.key}`}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commit();
              if (e.key === 'Escape') setText(shown);
            }}
          />
        ) : (
          <code>{v.text}</code>
        )}
      </td>
      <td className="muted small inv-var-file">
        {v.file}:{v.line + 1}
        {v.readOnly && (
          <span className="tag">{/vault/i.test(v.readOnly) ? 'vaulted file' : 'read-only'}</span>
        )}
      </td>
      <td className="inv-var-actions">
        {state && <span className={`tag ${state}`}>{state}</span>}
        {mayChange && v.masked && (
          <button type="button" className="link" onClick={onReplace}>
            Replace
          </button>
        )}
        {mayChange && (
          <button
            type="button"
            className="quiet icon-button"
            aria-label={`Remove ${v.key}`}
            title={`Remove ${v.key}`}
            onClick={onRemove}
          >
            ×
          </button>
        )}
      </td>
    </tr>
  );
}

function OneField({
  label,
  start,
  action,
  onCancel,
  onDone,
}: {
  label: string;
  start: string;
  action: string;
  onCancel(): void;
  onDone(value: string): void;
}) {
  const [value, setValue] = useState(start);
  return (
    <form
      className="inv-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (value.trim() && value.trim() !== start) onDone(value.trim());
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onCancel();
      }}
    >
      <label>
        {label}
        {/* biome-ignore lint/a11y/noAutofocus: the form just opened */}
        <input autoFocus value={value} onChange={(e) => setValue(e.target.value)} />
      </label>
      <button type="submit" className="primary">
        {action}
      </button>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}

function MoveForm({
  host,
  groups,
  onCancel,
  onMove,
}: {
  host: ModelHost;
  groups: ModelGroup[];
  onCancel(): void;
  onMove(from: string, to: string): void;
}) {
  const [from, setFrom] = useState(host.groups[0] ?? 'ungrouped');
  const others = groups.filter((g) => !host.groups.includes(g.name));
  const [to, setTo] = useState(others[0]?.name ?? '');
  return (
    <form
      className="inv-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (to) onMove(from, to);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onCancel();
      }}
    >
      <label>
        From
        <select value={from} onChange={(e) => setFrom(e.target.value)}>
          {host.groups.map((g) => (
            <option key={g}>{g}</option>
          ))}
        </select>
      </label>
      <label>
        To
        <select value={to} onChange={(e) => setTo(e.target.value)}>
          {others.map((g) => (
            <option key={g.name}>{g.name}</option>
          ))}
        </select>
      </label>
      <button type="submit" className="primary" disabled={!to}>
        Move
      </button>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}

function PickGroup({
  groups,
  onCancel,
  onPick,
}: {
  groups: ModelGroup[];
  onCancel(): void;
  onPick(group: string): void;
}) {
  const [g, setG] = useState(groups[0]?.name ?? '');
  return (
    <form
      className="inv-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (g) onPick(g);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onCancel();
      }}
    >
      <label>
        Group
        <select value={g} onChange={(e) => setG(e.target.value)}>
          {groups.map((x) => (
            <option key={x.name}>{x.name}</option>
          ))}
        </select>
      </label>
      <button type="submit" className="primary" disabled={!g}>
        Add
      </button>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}

/** A value of a masked variable: typed twice, never shown, sent as it is. */
function ReplaceSecret({
  name,
  onCancel,
  onSet,
}: {
  name: string;
  onCancel(): void;
  onSet(value: string): void;
}) {
  const [one, setOne] = useState('');
  const [two, setTwo] = useState('');
  const differ = !!two && one !== two;
  return (
    <form
      className="inv-form"
      aria-label={`Replace ${name}`}
      onSubmit={(e) => {
        e.preventDefault();
        if (one && one === two) onSet(one);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onCancel();
      }}
    >
      <label>
        New value of {name}
        <input
          // biome-ignore lint/a11y/noAutofocus: the form just opened
          autoFocus
          type="password"
          autoComplete="new-password"
          value={one}
          onChange={(e) => setOne(e.target.value)}
        />
      </label>
      <label>
        Again
        <input
          type="password"
          autoComplete="new-password"
          value={two}
          onChange={(e) => setTwo(e.target.value)}
          aria-invalid={differ}
        />
      </label>
      {differ && <span className="bad-text small">The two differ.</span>}
      <button type="submit" className="primary" disabled={!one || one !== two}>
        Replace
      </button>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
      <p className="muted small inv-form-note">
        Better vaulted: this writes the value in the file as it is.
      </p>
    </form>
  );
}

function AddVariable({
  isHost,
  onCancel,
  onAdd,
}: {
  isHost: boolean;
  onCancel(): void;
  onAdd(key: string, value: unknown, where?: 'file' | 'inventory'): void;
}) {
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [where, setWhere] = useState<'' | 'file' | 'inventory'>('');
  return (
    <form
      className="inv-form"
      aria-label="Add variable"
      onSubmit={(e) => {
        e.preventDefault();
        if (key.trim()) onAdd(key.trim(), parseValue(value), where || undefined);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onCancel();
      }}
    >
      <label>
        Name
        <input
          // biome-ignore lint/a11y/noAutofocus: the form just opened
          autoFocus
          value={key}
          placeholder="ntp_server"
          onChange={(e) => setKey(e.target.value)}
        />
      </label>
      <label>
        Value
        <input
          value={value}
          placeholder="192.0.2.1, 120, true, [a, b]"
          onChange={(e) => setValue(e.target.value)}
        />
      </label>
      <label>
        Where
        <select value={where} onChange={(e) => setWhere(e.target.value as typeof where)}>
          <option value="">next to the others</option>
          <option value="file">{isHost ? 'host_vars/' : 'group_vars/'}</option>
          <option value="inventory">the inventory file</option>
        </select>
      </label>
      <button type="submit" className="primary" disabled={!key.trim()}>
        Add
      </button>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}

function Diff({ diff }: { diff: FileDiff }) {
  return (
    <div className="inv-diff">
      <h3>
        <code>{diff.path}</code>
        {diff.from && (
          <span className="muted small">
            {' '}
            renamed from <code>{diff.from}</code>
          </span>
        )}
        {diff.added && <span className="tag new">new</span>}
      </h3>
      {diff.lines.length > 0 && (
        <pre className="inv-diff-lines">
          {diff.lines.map((l, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a line of a diff is its place
            <span key={i} className={l.type === '+' ? 'inv-add' : l.type === '-' ? 'inv-del' : ''}>
              {l.type} {l.text}
              {'\n'}
            </span>
          ))}
        </pre>
      )}
    </div>
  );
}
