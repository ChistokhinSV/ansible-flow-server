// AFS-424: a workspace's inventories, kept by the server: a list on the workspace's page, and one
// inventory's page with its hosts and groups (the inventory editor), its YAML and its versions.

import type { InventoryChangeOp } from '@ansible-flow/core/inventory/plan';
import { useState } from 'react';
import type {
  InventoryPlanned,
  InventoryRead,
  InventoryVersion,
  WorkspaceInventory,
} from '../server/inventories/store';
import type { FileDiff } from '../server/inventory/inventory';
import { api, apiCall } from './api';
import { ask } from './confirm';
import { type BindableCredential, InventoryEditor } from './inventory';
import { Link, navigate } from './router';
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
  useLoad,
  WorkspaceName,
} from './ui';

type Op = InventoryChangeOp;
type Changed = { inventory: WorkspaceInventory; lines?: string[]; unchanged?: boolean };
const enc = encodeURIComponent;

export const workspaceInventoryApi = {
  list: (workspace: string) =>
    apiCall<WorkspaceInventory[]>('GET', `/workspaces/${enc(workspace)}/inventories`),
  create: (workspace: string, body: { name: string; description?: string; text?: string }) =>
    apiCall<WorkspaceInventory>('POST', `/workspaces/${enc(workspace)}/inventories`, body),
  read: (id: string, host?: string) =>
    apiCall<InventoryRead & { mayChange: boolean }>(
      'GET',
      `/inventories/${enc(id)}${host ? `?host=${enc(host)}` : ''}`,
    ),
  rename: (id: string, body: { name?: string; description?: string }) =>
    apiCall<WorkspaceInventory>('PATCH', `/inventories/${enc(id)}`, body),
  preview: (id: string, body: { base: number; ops?: Op[]; text?: string }) =>
    apiCall<InventoryPlanned>('POST', `/inventories/${enc(id)}/changes`, {
      ...body,
      preview: true,
    }),
  save: (id: string, body: { base: number; ops?: Op[]; text?: string; note?: string }) =>
    apiCall<Changed>('POST', `/inventories/${enc(id)}/changes`, body),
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
  const [input, setInput] = useState({ name: '', description: '' });
  return (
    <section className="panel" aria-labelledby="inventories">
      <div className="panel-head">
        <h2 id="inventories">Inventories</h2>
        {mayChange && !adding && (
          <button type="button" onClick={() => setAdding(true)}>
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
  // AFS-425: what a group or host may connect and become with.
  const credentials = useLoad(
    async () =>
      (await api.credentials(workspace).catch(() => [])).flatMap((c): BindableCredential[] =>
        c.kind === 'ssh_key' || c.kind === 'login' || c.kind === 'become'
          ? [{ name: c.name, kind: c.kind }]
          : [],
      ),
    [workspace],
  );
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
        lead={`${inv.description ? `${inv.description} · ` : ''}version ${inv.version}, ${counted(inv.hosts, 'host')}, ${counted(inv.groups, 'group')}`}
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
      <Tabs
        label="Inventory"
        base={inventoryAddress(workspace, inv.id)}
        current={part}
        tabs={[
          { key: '', label: 'Hosts and groups' },
          { key: 'yaml', label: 'YAML' },
          { key: 'versions', label: 'Versions', count: inv.version },
        ]}
      />
      {part === '' && (
        <InventoryEditor
          key={inv.id}
          keepAs={{ scope: `inventory:${inv.id}`, name: 'inventory.yml' }}
          source={{
            model: data.model,
            ...(data.hostVarsLeftOut ? { hostVarsLeftOut: true } : {}),
            base: String(inv.version),
            mayChange: data.mayChange,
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
            credentials: credentials.data ?? [],
          }}
        />
      )}
      {part === 'yaml' && (
        <YamlText
          key={inv.version}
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
  const [draft, setDraft] = useState(text);
  const [note, setNote] = useState('');
  const [checked, setChecked] = useState<{ lines: string[]; files: FileDiff[] }>();
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const changed = draft !== text;
  const run = async (save: boolean) => {
    setBusy(true);
    setProblem(undefined);
    try {
      if (save) {
        await workspaceInventoryApi.save(inventory.id, {
          base: inventory.version,
          text: draft,
          ...(note.trim() ? { note: note.trim() } : {}),
        });
        onSaved();
      } else {
        const p = await workspaceInventoryApi.preview(inventory.id, {
          base: inventory.version,
          text: draft,
        });
        setChecked({ lines: p.lines, files: p.files });
      }
    } catch (e) {
      setChecked(undefined);
      setProblem(messageOf(e));
    }
    setBusy(false);
  };
  return (
    <section className="panel" aria-label="YAML">
      <p className="muted small">
        Values of secret-looking names and vaulted values show as a mark: leave those lines as they
        are and the value is kept.
      </p>
      <Labelled label="inventory.yml" name="inventory-text">
        {(props) => (
          <textarea
            {...props}
            className="mono inv-text"
            rows={20}
            spellCheck={false}
            readOnly={!mayChange}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              setChecked(undefined);
            }}
          />
        )}
      </Labelled>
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
            <button type="button" disabled={!changed || busy} onClick={() => run(false)}>
              Check
            </button>
            <button
              type="button"
              className="primary"
              disabled={!changed || busy}
              onClick={() => run(true)}
            >
              {busy ? 'Saving…' : 'Save as a new version'}
            </button>
            {changed && (
              <button type="button" disabled={busy} onClick={() => setDraft(text)}>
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
      {checked && (
        <div className="notice" role="status">
          {checked.lines.length ? (
            <ul>
              {checked.lines.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          ) : (
            <p>Ansible reads it; nothing it finds changes.</p>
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
                  <td className="actions">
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
 * What an operation, a launch or a run takes its hosts from: a workspace inventory (at a version),
 * a file of the repository, or what its ansible.cfg names.
 */
export function InventoryWords({
  file,
  kept,
  none = 'what ansible.cfg names',
}: {
  file?: string | undefined;
  kept?: { name?: string | undefined; version?: number } | undefined;
  none?: string;
}) {
  if (kept)
    return (
      <>
        {kept.name ?? 'a workspace inventory'}{' '}
        <span className="muted">
          (workspace inventory{kept.version ? `, version ${kept.version}` : ''})
        </span>
      </>
    );
  return file ? <code>{file}</code> : <>{none}</>;
}
