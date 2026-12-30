// AFS-424: a workspace's inventories, kept by the server: a list on the workspace's page, and one
// inventory's page with its hosts and groups (the inventory editor), its YAML and its versions.
// AFS-426: a dynamic one is an inventory plugin's configuration the server reads on a schedule: its
// page says how its reads go, its hosts are the newest good answer (read-only), and its text is
// the configuration.

import type { InventoryChangeOp } from '@ansible-flow/core/inventory/plan';
import { useEffect, useRef, useState } from 'react';
import type {
  InventoryPlanned,
  InventoryRead,
  InventoryVersion,
  WorkspaceInventory,
} from '../server/inventories/store';
import type { FileDiff } from '../server/inventory/inventory';
import type { StillNamed as Still } from '../server/inventory/stillNamedTypes';
import { ApiError, api, apiCall, create } from './api';
import { ask } from './confirm';
import { type BindableCredential, Diff, InventoryEditor, vaultsOf } from './inventory';
import { Link, navigate, useUnsaved } from './router';
import { StillNamed } from './stillNamed';
import {
  Breadcrumb,
  Field,
  Form,
  Labelled,
  Loading,
  messageOf,
  PageHead,
  Scroll,
  Tabs,
  Time,
  useFocusLanding,
  useLoad,
  useRefresh,
  WorkspaceName,
} from './ui';

type Op = InventoryChangeOp;
type Changed = {
  inventory: WorkspaceInventory;
  lines?: string[];
  unchanged?: boolean;
  stillNamed?: Still[];
};
const enc = encodeURIComponent;

export const workspaceInventoryApi = {
  list: (workspace: string) =>
    apiCall<WorkspaceInventory[]>('GET', `/workspaces/${enc(workspace)}/inventories`),
  create: (
    workspace: string,
    body: { name: string; description?: string; text?: string; kind?: 'static' | 'dynamic' },
  ) => create<WorkspaceInventory>(`/workspaces/${enc(workspace)}/inventories`, body),
  read: (id: string, host?: string) =>
    apiCall<InventoryRead & { mayChange: boolean }>(
      'GET',
      `/inventories/${enc(id)}${host ? `?host=${enc(host)}` : ''}`,
    ),
  rename: (
    id: string,
    body: {
      name?: string;
      description?: string;
      environment?: string | null;
      credentials?: string[];
      everyMinutes?: number;
      /** The inventory's, as this page read it: refused when it was changed since. */
      updatedAt?: string;
    },
  ) => apiCall<WorkspaceInventory>('PATCH', `/inventories/${enc(id)}`, body),
  /** AFS-426: a dynamic inventory read now. */
  readNow: (id: string) =>
    apiCall<{
      inventory: WorkspaceInventory;
      outcome?: { ok: boolean; error?: string; changed?: boolean };
      reading?: boolean;
    }>('POST', `/inventories/${enc(id)}/read`),
  preview: (id: string, body: { base: number; ops?: Op[]; text?: string; begun?: number }) =>
    apiCall<InventoryPlanned>('POST', `/inventories/${enc(id)}/changes`, {
      ...body,
      preview: true,
    }),
  save: (
    id: string,
    body: { base: number; ops?: Op[]; text?: string; begun?: number; note?: string },
  ) => apiCall<Changed>('POST', `/inventories/${enc(id)}/changes`, body),
  versions: (id: string) => apiCall<InventoryVersion[]>('GET', `/inventories/${enc(id)}/versions`),
  version: (id: string, version: number) =>
    apiCall<InventoryVersion & { text: string }>(
      'GET',
      `/inventories/${enc(id)}/versions/${version}`,
    ),
  restore: (id: string, version: number, base: number) =>
    apiCall<Changed>('POST', `/inventories/${enc(id)}/restore`, { version, base }),
  remove: (id: string) => apiCall<void>('DELETE', `/inventories/${enc(id)}`),
};

export const inventoryAddress = (workspace: string, id: string) =>
  `/w/${enc(workspace)}/inventories/${enc(id)}`;

const counted = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** AFS-426: how often a dynamic inventory may be read, in words. */
const EVERY: [number, string][] = [
  [15, 'Every 15 minutes'],
  [30, 'Every 30 minutes'],
  [60, 'Every hour'],
  [240, 'Every 4 hours'],
  [1440, 'Every day'],
  [0, 'Only when asked'],
];
const everyWords = (m: number) =>
  EVERY.find(([n]) => n === m)?.[1] ?? (m ? `Every ${m} minutes` : 'Only when asked');

/** AFS-426: a dynamic inventory's state in a few words, for the list and the page. */
function readWords(inv: WorkspaceInventory): string {
  const d = inv.dynamic;
  if (!d) return '';
  if (d.reading) return 'being read now';
  if (d.failedAt && !d.lastRead) return 'not read yet: its reads fail';
  if (!d.lastRead) return 'not read yet';
  return d.failedAt ? 'its newest read failed' : 'read';
}

/** The Inventories tab of a workspace's page. */
export function WorkspaceInventories({
  workspace,
  mayChange,
}: {
  workspace: string;
  mayChange: boolean;
}) {
  const list = useLoad(() => workspaceInventoryApi.list(workspace), [workspace]);
  const [adding, setAdding] = useState(false);
  const [input, setInput] = useState({
    name: '',
    description: '',
    kind: 'static' as 'static' | 'dynamic',
  });
  return (
    <section className="panel" aria-labelledby="inventories">
      <div className="panel-head">
        <h2 id="inventories">Inventories</h2>
        {mayChange && !adding && (
          <button type="button" className="primary" onClick={() => setAdding(true)}>
            Add inventory
          </button>
        )}
      </div>
      <p className="muted small">
        Hosts and groups kept by this server, for the operations of every project in this workspace.
        Each save is a version; a run keeps the version it started with.
      </p>
      {adding && (
        <Form
          submit="Add"
          open
          onCancel={() => setAdding(false)}
          onSubmit={async () => {
            const made = await workspaceInventoryApi.create(workspace, {
              name: input.name.trim(),
              kind: input.kind,
              ...(input.description.trim() ? { description: input.description.trim() } : {}),
            });
            navigate(inventoryAddress(workspace, made.id));
          }}
        >
          <Field
            label="Name"
            name="name"
            value={input.name}
            onChange={(e) => setInput({ ...input, name: e.target.value })}
            required
            maxLength={63}
            pattern="[A-Za-z0-9][A-Za-z0-9 ._\-]{0,62}"
            placeholder="Branch offices"
          />
          <Field
            label="Description"
            name="description"
            value={input.description}
            onChange={(e) => setInput({ ...input, description: e.target.value })}
            maxLength={500}
          />
          <fieldset className="choice">
            <legend>Hosts</legend>
            <label>
              <input
                type="radio"
                name="kind"
                checked={input.kind === 'static'}
                onChange={() => setInput({ ...input, kind: 'static' })}
              />{' '}
              Kept here: hosts, groups and variables you edit
            </label>
            <label>
              <input
                type="radio"
                name="kind"
                checked={input.kind === 'dynamic'}
                onChange={() => setInput({ ...input, kind: 'dynamic' })}
              />{' '}
              From an inventory plugin, such as NetBox's, read on a schedule
            </label>
          </fieldset>
        </Form>
      )}
      <Loading state={list} />
      {list.data?.length === 0 && (
        <p className="empty">
          No inventory here yet: operations use an inventory file of their repository.
        </p>
      )}
      {!!list.data?.length && (
        <Scroll>
          <table>
            <thead>
              <tr>
                <th scope="col">Inventory</th>
                <th scope="col">Hosts</th>
                <th scope="col">Version</th>
                <th scope="col">Used by</th>
              </tr>
            </thead>
            <tbody>
              {list.data.map((i) => (
                <tr key={i.id}>
                  <td>
                    <Link to={inventoryAddress(workspace, i.id)}>{i.name}</Link>
                    {i.description && <div className="muted">{i.description}</div>}
                  </td>
                  <td>
                    {counted(i.hosts, 'host')}, {counted(i.groups, 'group')}
                    {i.dynamic && (
                      <div className={i.dynamic.failedAt ? 'warn-text' : 'muted'}>
                        {readWords(i)}
                        {i.dynamic.lastRead && !i.dynamic.reading && (
                          <>
                            {' '}
                            <Time at={i.dynamic.lastRead.lastAt} />
                          </>
                        )}
                      </div>
                    )}
                  </td>
                  <td>
                    {i.version} · <Time at={i.updatedAt} />
                  </td>
                  <td>{i.usedBy.length ? counted(i.usedBy.length, 'operation') : 'nothing'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroll>
      )}
    </section>
  );
}

export type InventoryPart = '' | 'yaml' | 'versions';

/** One workspace inventory's page: its hosts and groups, its YAML or its versions. */
export function WorkspaceInventoryPage({
  workspace,
  id,
  part = '',
}: {
  workspace: string;
  id: string;
  part?: InventoryPart;
}) {
  const view = useLoad(() => workspaceInventoryApi.read(id), [id]);
  // AFS-426: a read going on is watched until it ends.
  useRefresh(view.poll, view.data?.inventory.dynamic?.reading ? 3000 : undefined);
  // AFS-425: what a group or host may connect and become with.
  const credentials = useLoad(async () => {
    const all = await api.credentials(workspace).catch(() => []);
    return {
      bindable: all.flatMap((c): BindableCredential[] =>
        c.kind === 'ssh_key' || c.kind === 'login' || c.kind === 'become'
          ? [{ name: c.name, kind: c.kind }]
          : [],
      ),
      // AFS-520: what a variable can be encrypted with.
      vaults: vaultsOf(all),
    };
  }, [workspace]);
  const [problem, setProblem] = useState<string>();
  const data = view.data;
  const inv = data?.inventory;
  const crumbs = (
    <Breadcrumb>
      <Link to="/workspaces">Workspaces</Link> /{' '}
      <Link to={`/w/${enc(workspace)}`}>
        <WorkspaceName workspace={workspace} />
      </Link>{' '}
      / <Link to={`/w/${enc(workspace)}/-/inventories`}>Inventories</Link> /{' '}
      <span aria-current="page">{inv?.name ?? 'inventory'}</span>
    </Breadcrumb>
  );
  if (!data || !inv)
    return (
      <>
        {crumbs}
        <PageHead title="Inventory" />
        <Loading state={view} />
      </>
    );
  const remove = async () => {
    if (
      !(await ask(`Delete the inventory ${inv.name} and all its versions?`, {
        yes: 'Delete',
        danger: true,
      }))
    )
      return;
    try {
      await workspaceInventoryApi.remove(inv.id);
      navigate(`/w/${enc(workspace)}/-/inventories`);
    } catch (e) {
      setProblem(messageOf(e));
    }
  };
  return (
    <>
      {crumbs}
      <PageHead
        title={inv.name}
        help="inventory.md#workspace-inventories"
        lead={`${inv.description ? `${inv.description} · ` : ''}${inv.dynamic ? 'from an inventory plugin, ' : ''}version ${inv.version}, ${counted(inv.hosts, 'host')}, ${counted(inv.groups, 'group')}`}
      >
        {data.mayChange && (
          <button type="button" className="danger" onClick={remove}>
            Delete
          </button>
        )}
      </PageHead>
      {problem && (
        <p className="notice error" role="alert">
          {problem}
        </p>
      )}
      {inv.usedBy.length > 0 && (
        <p className="muted small">
          Used by{' '}
          {inv.usedBy.map((o, n) => (
            <span key={o.id}>
              {n > 0 && ', '}
              {o.name}
            </span>
          ))}
          .
        </p>
      )}
      {inv.dynamic && (
        <Reading
          workspace={workspace}
          inventory={inv}
          mayChange={data.mayChange}
          onChanged={view.reload}
        />
      )}
      <Tabs
        label="Inventory"
        base={inventoryAddress(workspace, inv.id)}
        current={part}
        tabs={[
          { key: '', label: 'Hosts and groups' },
          { key: 'yaml', label: inv.dynamic ? 'Configuration' : 'YAML' },
          { key: 'versions', label: 'Versions', count: inv.version },
        ]}
      />
      {part === '' && inv.dynamic && !inv.dynamic.lastRead && (
        <p className="empty">No hosts yet: they come from its plugin once a read goes well.</p>
      )}
      {part === '' && (!inv.dynamic || inv.dynamic.lastRead) && (
        <InventoryEditor
          key={inv.id}
          keepAs={{ scope: `inventory:${inv.id}`, name: 'inventory.yml' }}
          source={{
            model: data.model,
            ...(data.hostVarsLeftOut ? { hostVarsLeftOut: true } : {}),
            base: String(inv.version),
            // AFS-426: a dynamic one's hosts are what its plugin said: change them at the source.
            mayChange: data.mayChange && !inv.dynamic,
            preview: async (ops, base) => {
              const p = await workspaceInventoryApi.preview(inv.id, {
                base: Number(base ?? inv.version),
                ops,
              });
              return { ...p, base: String(p.base) };
            },
            save: async (ops, base, note) => {
              const done = await workspaceInventoryApi.save(inv.id, {
                base: Number(base ?? inv.version),
                ops,
                ...(note ? { note } : {}),
              });
              return `Saved as version ${done.inventory.version}.`;
            },
            onSaved: view.reload,
            saveLabel: 'Save as a new version',
            restartLabel: 'Begin from the newest version',
            restartWords: 'Someone saved this inventory since: begin the changes again from it.',
            ini: false,
            oneFile: true,
            hostOf: async (name) =>
              (await workspaceInventoryApi.read(inv.id, name)).model.hosts.find(
                (h) => h.name === name,
              ),
            unsavedAt: inventoryAddress(workspace, inv.id),
            vaults: credentials.data?.vaults ?? [],
            ...(inv.dynamic ? {} : { credentials: credentials.data?.bindable ?? [] }),
          }}
        />
      )}
      {part === 'yaml' && (
        <YamlText
          key={inv.id}
          inventory={inv}
          text={data.text}
          mayChange={data.mayChange}
          onSaved={view.reload}
        />
      )}
      {part === 'versions' && (
        <Versions inventory={inv} mayChange={data.mayChange} onRestored={view.reload} />
      )}
    </>
  );
}

/** The inventory as YAML: secret-looking values stay masked, and are kept when saved back. */
function YamlText({
  inventory,
  text,
  mayChange,
  onSaved,
}: {
  inventory: WorkspaceInventory;
  text: string;
  mayChange: boolean;
  onSaved(): void;
}) {
  /**
   * What is typed, the version it was begun from and that version's text; undefined while nothing
   * is typed. A version somebody else saves meanwhile leaves it as it is, and is said.
   */
  const [typed, setTyped] = useState<{
    text: string;
    base: number;
    of: string;
    /** The version it was typed from first: it has nothing of the ones after. */
    begun: number;
  }>();
  /** The version saved here, shown until the page has read it. */
  const [own, setOwn] = useState<{ text: string; version: number }>();
  const newest =
    own && own.version > inventory.version ? own : { text, version: inventory.version };
  const draft = typed?.text ?? newest.text;
  const base = typed?.base ?? newest.version;
  const begun = typed?.begun ?? base;
  const [note, setNote] = useState('');
  const [checked, setChecked] = useState<{ lines: string[]; files: FileDiff[]; still?: Still[] }>();
  /** What the last save here changed, and what still uses a name it took away. */
  const [saved, setSaved] = useState<{ version: number; lines: string[]; still?: Still[] }>();
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const land = useFocusLanding();
  const area = useRef<HTMLTextAreaElement>(null);
  // AFS-575: what is typed is what is saved: a save whose answer was lost, most often.
  const changed = !!typed && typed.text !== typed.of && typed.text !== newest.text;
  const moved = changed && base < newest.version;
  useUnsaved(changed || !!note.trim());
  const dynamic = !!inventory.dynamic;
  // The newest version may be this very text, a secret typed in it hidden there: the server knows.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once for each version that comes
  useEffect(() => {
    if (!moved || !typed) return;
    const { text: asked, base: from } = typed;
    workspaceInventoryApi.preview(inventory.id, { base: from, text: asked }).then(
      (p) => {
        if (p.lines.length || p.base <= from) return;
        setTyped((now) => (now?.text === asked && now.base === from ? undefined : now));
        setSaved({ version: p.base, lines: [] });
        setProblem(undefined);
      },
      // Another text is stored, or it is not known: the notice stays.
      () => undefined,
    );
  }, [moved, newest.version]);
  const run = async (save: boolean) => {
    setBusy(true);
    setProblem(undefined);
    setSaved(undefined);
    try {
      if (save) {
        const done = await workspaceInventoryApi.save(inventory.id, {
          base,
          text: draft,
          ...(begun < base ? { begun } : {}),
          ...(note.trim() ? { note: note.trim() } : {}),
        });
        const version = done.inventory.version;
        setOwn({ text: draft, version });
        // What was typed while it was being saved is not in it: it goes on from the new version.
        setTyped((now) =>
          now && now.text !== draft
            ? { text: now.text, base: version, of: draft, begun: version }
            : undefined,
        );
        setSaved({
          version,
          lines: done.lines ?? [],
          ...(done.stillNamed ? { still: done.stillNamed } : {}),
        });
        setNote((now) => (now === note ? '' : now));
        setChecked(undefined);
        onSaved();
      } else {
        const p = await workspaceInventoryApi.preview(inventory.id, {
          base,
          text: draft,
          ...(begun < base ? { begun } : {}),
        });
        setChecked({
          lines: p.lines,
          files: p.files,
          ...(p.stillNamed ? { still: p.stillNamed } : {}),
        });
      }
    } catch (e) {
      setChecked(undefined);
      setProblem(messageOf(e));
      // Somebody else saved it: the page reads their version, and says so beside what is typed.
      if (e instanceof ApiError && e.status === 409) onSaved();
    }
    setBusy(false);
  };
  return (
    <section className="panel inv-yaml" aria-label="YAML">
      <p className="muted small">
        {dynamic
          ? 'The configuration of its inventory plugin, or a script starting with "#!". Put tokens in the credentials it reads with, not here. A saved change is read again at once.'
          : ''}{' '}
        Secrets and vaulted values show as a mark: leave it under the same host and name and the
        value is kept.
      </p>
      <Labelled label={dynamic ? 'Configuration' : 'inventory.yml'} name="inventory-text">
        {(props) => (
          <textarea
            {...props}
            ref={area}
            className="mono inv-text"
            rows={20}
            spellCheck={false}
            readOnly={!mayChange}
            value={draft}
            onChange={(e) => {
              const value = e.target.value;
              setTyped((now) => ({
                text: value,
                base: now?.base ?? newest.version,
                of: now?.of ?? newest.text,
                begun: now?.begun ?? newest.version,
              }));
              setChecked(undefined);
            }}
          />
        )}
      </Labelled>
      {moved && (
        <div className="notice warn" role="alert" data-newer-version>
          <p>
            Version {newest.version} was saved since you began from version {base}. What you typed
            is still here and not saved. To keep both, copy what you need, take it back and type it
            into the newest version. Saved over the newest version, your text undoes what it
            changed: Check shows that first.
          </p>
          <p className="actions">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setTyped({ text: draft, base: newest.version, of: newest.text, begun });
                setChecked(undefined);
                setProblem(undefined);
                land(() => area.current);
              }}
            >
              Go on from version {newest.version} with my text
            </button>
          </p>
        </div>
      )}
      {mayChange && (
        <>
          <Field
            label="What changed"
            name="note"
            value={note}
            maxLength={2000}
            onChange={(e) => setNote(e.target.value)}
          />
          <p className="actions">
            <button type="button" disabled={!changed || moved || busy} onClick={() => run(false)}>
              Check
            </button>
            <button
              type="button"
              className="primary"
              disabled={!changed || moved || busy}
              onClick={() => run(true)}
            >
              {busy ? 'Saving…' : 'Save as a new version'}
            </button>
            {changed && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setTyped(undefined);
                  setChecked(undefined);
                  setProblem(undefined);
                }}
              >
                Take back
              </button>
            )}
          </p>
        </>
      )}
      {problem && (
        <p className="notice error" role="alert">
          {problem}
        </p>
      )}
      <StillNamed names={saved ? saved.still : checked?.still} saved={!!saved} />
      {checked && (
        <div className="notice" role="status">
          {checked.lines.length ? (
            <ul>
              {checked.lines.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          ) : (
            <p>
              {dynamic
                ? 'It names a plugin; whether it answers shows when it is read.'
                : 'Ansible reads it; nothing it finds changes.'}
            </p>
          )}
          {checked.files.some((f) => f.lines.length > 0) && (
            <details>
              <summary>The changed lines</summary>
              {checked.files.map((f) => (
                <Diff key={f.path} diff={f} />
              ))}
            </details>
          )}
        </div>
      )}
      {saved && !checked && (
        <div className="notice" role="status" data-saved-lines>
          {saved.lines.length ? (
            <>
              <p>Saved as version {saved.version}:</p>
              <ul>
                {saved.lines.map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
            </>
          ) : (
            <p>Version {saved.version} is what you typed: it is saved.</p>
          )}
        </div>
      )}
    </section>
  );
}

function Versions({
  inventory,
  mayChange,
  onRestored,
}: {
  inventory: WorkspaceInventory;
  mayChange: boolean;
  onRestored(): void;
}) {
  const list = useLoad(
    () => workspaceInventoryApi.versions(inventory.id),
    [inventory.id, inventory.version],
  );
  const [shown, setShown] = useState<number>();
  const one = useLoad(
    async () => (shown ? workspaceInventoryApi.version(inventory.id, shown) : undefined),
    [inventory.id, shown],
  );
  const [problem, setProblem] = useState<string>();
  const restore = async (version: number) => {
    if (!(await ask(`Save version ${version} again as the newest version?`, { yes: 'Restore' })))
      return;
    try {
      await workspaceInventoryApi.restore(inventory.id, version, inventory.version);
      onRestored();
    } catch (e) {
      setProblem(messageOf(e));
    }
  };
  return (
    <section className="panel" aria-label="Versions">
      {problem && (
        <p className="notice error" role="alert">
          {problem}
        </p>
      )}
      <Loading state={list} />
      {!!list.data?.length && (
        <Scroll>
          <table>
            <thead>
              <tr>
                <th scope="col">Version</th>
                <th scope="col">What changed</th>
                <th scope="col">By</th>
                <th scope="col">When</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {list.data.map((v) => (
                <tr key={v.version}>
                  <td>
                    {v.version}
                    {v.version === inventory.version && (
                      <>
                        {' '}
                        <span className="badge ok">newest</span>
                      </>
                    )}
                  </td>
                  <td>{v.note || <span className="muted">no note</span>}</td>
                  <td>{v.by}</td>
                  <td>
                    <Time at={v.at} />
                  </td>
                  <td>
                    <div className="actions">
                      <button
                        type="button"
                        aria-pressed={shown === v.version}
                        onClick={() => setShown(shown === v.version ? undefined : v.version)}
                      >
                        {shown === v.version ? 'Hide' : 'Show'}
                      </button>
                      {mayChange && v.version !== inventory.version && (
                        <button type="button" onClick={() => restore(v.version)}>
                          Restore
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroll>
      )}
      {shown && (
        <>
          <h3>Version {shown}</h3>
          <Loading state={one} />
          {one.data && <pre className="mono inv-text">{one.data.text}</pre>}
        </>
      )}
    </section>
  );
}

/**
 * AFS-426: how a dynamic inventory is read: its newest answer and a failed read, Read now, and
 * what it reads with (environment, credentials, how often).
 */
function Reading({
  workspace,
  inventory,
  mayChange,
  onChanged,
}: {
  workspace: string;
  inventory: WorkspaceInventory;
  mayChange: boolean;
  onChanged(): void;
}) {
  const d = inventory.dynamic as NonNullable<WorkspaceInventory['dynamic']>;
  const environments = useLoad(() => api.environments(workspace).catch(() => []), [workspace]);
  const usable = useLoad(
    async () =>
      (await api.credentials(workspace).catch(() => [])).filter(
        (c) => c.kind === 'env' || c.kind === 'netbox',
      ),
    [workspace],
  );
  const [problem, setProblem] = useState<string>();
  const [said, setSaid] = useState<string>();
  const [busy, setBusy] = useState(false);
  const readNow = async () => {
    setBusy(true);
    setProblem(undefined);
    setSaid(undefined);
    try {
      const r = await workspaceInventoryApi.readNow(inventory.id);
      if (r.reading) setSaid('Still reading: this page says when it ends.');
      else if (r.outcome?.ok)
        setSaid(r.outcome.changed ? 'Read: its hosts changed.' : 'Read: nothing changed.');
      onChanged();
    } catch (e) {
      setProblem(messageOf(e));
    }
    setBusy(false);
  };
  const change = async (body: Parameters<typeof workspaceInventoryApi.rename>[1]) => {
    setProblem(undefined);
    try {
      // AFS-487: made on what this page shows; refused when someone changed it since.
      await workspaceInventoryApi.rename(inventory.id, { ...body, updatedAt: inventory.updatedAt });
      setSaid('Saved: it is read again with this soon.');
    } catch (e) {
      setProblem(messageOf(e));
    }
    onChanged();
  };
  return (
    <section className="panel inv-reading" aria-label="Reading">
      <p role="status" className="inv-read">
        {d.reading ? (
          <>
            <span className="spinner" aria-hidden="true" /> Reading it now…
          </>
        ) : d.lastRead ? (
          <>
            Read <Time at={d.lastRead.lastAt} />
            {d.lastRead.firstAt !== d.lastRead.lastAt && (
              <span className="muted">
                {' '}
                (the same answer since <Time at={d.lastRead.firstAt} />)
              </span>
            )}
            . Launches use this answer.
          </>
        ) : (
          'Not read yet: launches with it are refused until a read goes well.'
        )}{' '}
        {d.nextReadAt && !d.reading && (
          <span className="muted">
            Next read <Time at={d.nextReadAt} />.
          </span>
        )}
      </p>
      {d.failedAt && (
        <div className="notice error" role="alert">
          <p>
            The newest read failed <Time at={d.failedAt} />
            {d.lastRead ? ': launches keep the answer above.' : '.'}
          </p>
          <pre className="mono inv-text">{d.readError}</pre>
        </div>
      )}
      {mayChange && (
        <>
          <p className="actions">
            <button type="button" disabled={busy || d.reading} onClick={() => void readNow()}>
              {busy || d.reading ? 'Reading…' : 'Read now'}
            </button>
          </p>
          <div className="inv-connects">
            <Labelled label="Read in" name="environment">
              {(props) => (
                <select
                  {...props}
                  value={d.environment ?? ''}
                  onChange={(e) => void change({ environment: e.target.value || null })}
                >
                  <option value="">The server's default image</option>
                  {(environments.data ?? []).map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.name}
                    </option>
                  ))}
                </select>
              )}
            </Labelled>
            <Labelled label="How often" name="everyMinutes">
              {(props) => (
                <select
                  {...props}
                  value={String(d.everyMinutes)}
                  onChange={(e) => void change({ everyMinutes: Number(e.target.value) })}
                >
                  {(EVERY.some(([n]) => n === d.everyMinutes)
                    ? EVERY
                    : [...EVERY, [d.everyMinutes, everyWords(d.everyMinutes)] as [number, string]]
                  ).map(([n, words]) => (
                    <option key={n} value={n}>
                      {words}
                    </option>
                  ))}
                </select>
              )}
            </Labelled>
          </div>
          <fieldset className="choices">
            <legend>Reads with</legend>
            {usable.data?.length === 0 && (
              <p className="muted small">
                No env or NetBox credential in this workspace: add one under Credentials.
              </p>
            )}
            {(usable.data ?? []).map((c) => (
              <label key={c.id}>
                <input
                  type="checkbox"
                  checked={d.credentials.includes(c.id)}
                  onChange={(e) =>
                    void change({
                      credentials: e.target.checked
                        ? [...d.credentials, c.id]
                        : d.credentials.filter((x) => x !== c.id),
                    })
                  }
                />{' '}
                {c.name} <span className="muted">({c.kind === 'env' ? 'env' : 'NetBox'})</span>
              </label>
            ))}
          </fieldset>
        </>
      )}
      {said && (
        <p className="notice" role="status">
          {said}
        </p>
      )}
      {problem && (
        <p className="notice error" role="alert">
          {problem}
        </p>
      )}
    </section>
  );
}

/**
 * What an operation, a launch or a run takes its hosts from: a workspace inventory (at a version),
 * a file of the repository, or what its ansible.cfg names.
 */
export function InventoryWords({
  file,
  kept,
  none = 'what ansible.cfg names',
}: {
  file?: string | undefined;
  kept?: { name?: string | undefined; version?: number; read?: number } | undefined;
  none?: string;
}) {
  if (kept)
    return (
      <>
        {kept.name ?? 'a workspace inventory'}{' '}
        <span className="muted">
          (workspace inventory{kept.version ? `, version ${kept.version}` : ''}
          {kept.read ? `, read ${kept.read}` : ''})
        </span>
      </>
    );
  return file ? <code>{file}</code> : <>{none}</>;
}
