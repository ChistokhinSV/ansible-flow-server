// AFS-225 (ADR-0040 §1): a project's Inventory tab. The server reads the inventory with the
// designer's code and sends it masked; changes are the designer's `inventory` tool ops, kept here
// as a change set (in this browser, as the Files tab keeps its own) and previewed by the server,
// which sends the inventory as it would be and a masked diff. Save makes one commit by the person.
// No value of a vaulted or secret-looking variable ever reaches this page: such a value is
// replaced write-only, typed twice.

import {
  groupNameProblem,
  hostNameProblem,
  parseValue,
  varNameProblem,
} from '@ansible-flow/core/inventory/edit';
import type {
  InventoryModel,
  ModelGroup,
  ModelHost,
  ModelVar,
} from '@ansible-flow/core/inventory/model';
import type { InventoryChangeOp } from '@ansible-flow/core/inventory/plan';
import {
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { FileDiff, InventoryView } from '../server/inventory/inventory';
import type { Said } from '../server/inventory/reads';
import { secretLooking } from '../server/inventory/secretNames';
import type { StillNamed as Still } from '../server/inventory/stillNamedTypes';
import type { Credential } from '../server/secrets/credentials';
import { atLeast, useProjectAccess } from './access';
import { stillOnWords } from './afterSave';
import { ApiError, answerLost, api, apiCall, type User } from './api';
import { ask } from './confirm';
import { MissingProject } from './help';
import {
  type ChangeSet,
  freeName,
  holdInMemory,
  isSecretOp,
  keepSet,
  loadSet,
  opWords,
  plainSecrets,
  plainSecretWords,
} from './inventoryChanges';
import { ProjectStatus } from './pages';
import { Link, navigate, useSearch, useUnsaved } from './router';
import { useSaveKey } from './saveKey';
import { StillNamed } from './stillNamed';
import {
  AdminNames,
  Breadcrumb,
  Loading,
  messageOf,
  PageHead,
  ProjectName,
  Tabs,
  useFocusLanding,
  useLoad,
  useOpenerReturn,
  WorkspaceName,
} from './ui';

type Op = InventoryChangeOp;

/** A variable's change in the file of its row: the name can be written in others too. */
const inFile = (op: Extract<Op, { op: 'set_var' | 'remove_var' }>, file: string): Op =>
  // `file` is newer than the types of the designer release this may be built with.
  ({ ...op, ...{ file } });

/** What Remove asks of a group: the hosts it takes out of the inventory are named. */
export function removeGroupWords(
  group: ModelGroup,
  model: Pick<InventoryModel, 'groups' | 'hosts'>,
): string {
  const names = (list: string[]) =>
    list.length > 8
      ? `${list.slice(0, 8).join(', ')} and ${list.length - 8} more`
      : list.join(', ');
  const gone = model.hosts
    .filter((h) => h.groups.length === 1 && h.groups[0] === group.name)
    .map((h) => h.name);
  return [
    `Remove the group ${group.name}? Its hosts stay in their other groups.`,
    ...(gone.length ? [`In no other group, so they leave the inventory: ${names(gone)}.`] : []),
    ...(group.children.length ? [`The groups in it stay: ${names(group.children)}.`] : []),
  ].join(' ');
}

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
  stillNamed?: Still[];
}
interface Saved {
  branch: string;
  commit: string;
  files: string[];
  lines: string[];
  unchanged?: boolean;
  /** AFS-575: the published operations that go on with an older commit. */
  stillOn?: { name: string; commit: string }[];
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

/** AFS-308: what the change bar says of changes that hold a secret, in the right number. */
export function heldWords(held: number, all: number): string {
  // AFS-364 (R2E2-4): until Save, not after: "kept on this page only" read as if Save kept the
  // secret off the repository too.
  const goes = 'not kept in this browser, and go if the page is reloaded or closed before Save.';
  if (held === all)
    return held === 1
      ? 'It holds a secret value: until Save it is not kept in this browser, and goes if the page is reloaded or closed.'
      : `They hold secret values: until Save they are ${goes}`;
  return held === 1
    ? '1 of them holds a secret value: until Save it is not kept in this browser, and goes if the page is reloaded or closed.'
    : `${held} of them hold secret values: until Save those are ${goes}`;
}

/** AFS-308: the operations that run with an inventory, for its line in the picker. */
export function usedByWords(configs: readonly string[]): string {
  const shown = configs.slice(0, 2).join(', ');
  return configs.length > 2
    ? `used by ${shown} and ${configs.length - 2} more`
    : `used by ${shown}`;
}

/** A value as text to edit in place: strings as they are, the rest as YAML-like JSON. */
export function valueText(v: ModelVar): string {
  if (v.value === undefined) return v.text;
  return typeof v.value === 'string' ? v.value : JSON.stringify(v.value);
}

export type Picked = { kind: 'host' | 'group'; name: string } | { kind: 'range'; name: string };

/** A form open in the detail pane or the head. */
type Form =
  | { kind: 'add-host' }
  | { kind: 'add-group' }
  | { kind: 'rename' }
  | { kind: 'move' }
  | { kind: 'add-to-group' }
  | { kind: 'add-var' }
  | { kind: 'replace'; key: string; file: string };

export function InventoryPage({
  me,
  workspace,
  project: key,
}: {
  me: User;
  workspace: string;
  project: string;
}) {
  const params = new URLSearchParams(useSearch());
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

  // AFS-520: the vault passwords a variable can be encrypted with.
  const vaults = useLoad(
    async () => (mayChange ? vaultsOf(await api.credentials(workspace).catch(() => [])) : []),
    [workspace, mayChange],
  );
  const [made, setMade] = useState<string>();
  const branches = useLoad(
    async () => (id && mayRead ? (await api.branches(id)).branches : undefined),
    [id, mayRead, project?.commit],
  );

  const base = `/w/${workspace}/${key}`;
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
      <MissingProject workspace={workspace} project={key} state={found} />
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
              {
                key: 'branches',
                label: 'Branches',
                ...(branches.data ? { count: branches.data.length } : {}),
              },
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
    navigate(`${window.location.pathname}?${q.toString()}`, { replace: true });
  };

  return (
    <>
      {head}
      {made && (
        <p className="notice error" role="alert">
          {made}
        </p>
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
              setMade(messageOf(e));
            }
          }}
        />
      )}
      {data && inventory && data.model && id && (
        <InventoryEditor
          key={`${id}:${inventory}`}
          keepAs={{ scope: id, name: inventory }}
          head={
            <label className="inv-choice">
              Inventory
              <select value={inventory} onChange={(e) => choose(e.target.value)}>
                {(data.inventories.some((c) => c.path === inventory)
                  ? data.inventories
                  : [{ path: inventory }, ...data.inventories]
                ).map((c) => (
                  <option key={c.path} value={c.path}>
                    {'all' in c && c.all
                      ? `${c.all.join(' + ')} · together, as ansible.cfg names them`
                      : `${c.path}${'named' in c && c.named ? ' · named by ansible.cfg' : ''}`}
                    {'usedBy' in c && c.usedBy?.length ? ` · ${usedByWords(c.usedBy)}` : ''}
                  </option>
                ))}
              </select>
            </label>
          }
          source={{
            model: data.model,
            ...(data.hostVarsLeftOut ? { hostVarsLeftOut: true } : {}),
            base: data.commit,
            mayChange,
            preview: (ops, base) =>
              inventoryApi.preview(id, { inventory, ops, ...(base ? { base } : {}) }),
            save: async (ops, base, message) => {
              const done = await inventoryApi.save(id, {
                inventory,
                ops,
                ...(base ? { base } : {}),
                ...(message ? { message } : {}),
              });
              return `Saved to ${done.branch} as ${done.commit.slice(0, 12)}.${stillOnWords(done.stillOn)}`;
            },
            onSaved: () => {
              found.reload();
              view.reload();
            },
            saveLabel: `Save to ${data.branch}`,
            restartLabel: 'Begin from the branch now',
            restartWords:
              'Take back the changes to those files, or begin them again from where the branch is now.',
            ini: (data.inventories.find((c) => c.path === inventory)?.all ?? [inventory]).some(
              iniFile,
            ),
            hostOf: async (name) =>
              (await inventoryApi.view(id, inventory, name)).model?.hosts.find(
                (h) => h.name === name,
              ),
            unsavedAt: `/w/${workspace}/${key}/inventory`,
            vaults: vaults.data ?? [],
          }}
        />
      )}
    </>
  );
}

/**
 * AFS-424: where an inventory editor's inventory comes from and goes to: a file of a project
 * (saved as a commit) or a workspace's inventory (saved as a version).
 */
export interface InventorySource {
  model: InventoryModel;
  hostVarsLeftOut?: boolean;
  /** Where a change set begins: a commit, or a version (as text). */
  base?: string;
  mayChange: boolean;
  preview(ops: Op[], base?: string): Promise<Preview>;
  /** Saves the changes; says what was saved. */
  save(ops: Op[], base: string | undefined, message?: string): Promise<string>;
  /** Read again after a save, or to begin again from what is there now. */
  onSaved(): void;
  saveLabel: string;
  restartLabel: string;
  restartWords: string;
  /** An INI file: its lines hold simple values. */
  ini: boolean;
  /** One file: variables are written in it, never in host_vars/ or group_vars/. */
  oneFile?: boolean;
  /** One host's variables, for a large inventory read without them. */
  hostOf(name: string): Promise<ModelHost | undefined>;
  /** The page the change set is not saved on, for the leaving prompt. */
  unsavedAt: string;
  /**
   * AFS-425: the workspace's credentials a group or host may connect or become with: offered on
   * each, kept as its `afs_credential` variable. Absent: a project's inventory, which has none.
   */
  credentials?: BindableCredential[];
  /** AFS-520: the workspace's vault passwords, to encrypt a variable's value with. */
  vaults: VaultPassword[];
}

/** AFS-520: a `vault` credential as the forms offer it. */
export interface VaultPassword {
  id: string;
  name: string;
}

export const vaultsOf = (credentials: readonly Credential[]): VaultPassword[] =>
  credentials.filter((c) => c.kind === 'vault').map(({ id, name }) => ({ id, name }));

/** AFS-425: a credential a group or host of a workspace inventory may name. */
export interface BindableCredential {
  name: string;
  kind: 'ssh_key' | 'login' | 'become';
}

/** How soon a preview whose answer was lost is asked for again. */
const PREVIEW_AGAIN_MS = 3_000;
const CREDENTIAL_VAR = 'afs_credential';

/** AFS-225: the editor of an inventory: a tree, details, and a change set kept in this browser. */
export function InventoryEditor({
  source,
  keepAs,
  head,
}: {
  source: InventorySource;
  /** Where its change set is kept in this browser. */
  keepAs: { scope: string; name: string };
  /** What goes first in its head (the inventory to choose). */
  head?: ReactNode;
}) {
  // The newest source, for the effects and handlers that outlive a render.
  const src = useRef(source);
  src.current = source;
  const mayChange = source.mayChange;
  const [set, setSet] = useState<ChangeSet>({ ops: [] });
  useEffect(() => {
    setSet(loadSet(keepAs.scope, keepAs.name));
  }, [keepAs.scope, keepAs.name]);
  const newest = useRef(set);
  newest.current = set;
  const update = (next: ChangeSet) => {
    setSet(next);
    keepSet(keepAs.scope, keepAs.name, next);
  };
  const add = (...ops: Op[]) => {
    setSaid(undefined);
    // AFS-520: the newest set: a value being encrypted joins it later than it was typed.
    const now = newest.current;
    const base = now.base ?? src.current.base;
    update({ ...(base ? { base } : {}), ops: [...now.ops, ...ops] });
  };
  // AFS-313: a control that goes with what it did (the Save form, Discard's bar, Take back's
  // notice) leaves the focus on the change bar, else on the tree, not on the page's body.
  const land = useFocusLanding();
  const toBar = () =>
    land(
      () =>
        document.querySelector<HTMLElement>('.inv-bar-actions .primary:not(:disabled)') ??
        document.querySelector<HTMLElement>('.inv-bar-actions button:not(:disabled)') ??
        document.querySelector<HTMLElement>('.inv-tree .inv-row.selected') ??
        document.querySelector<HTMLElement>('.inv-tree .inv-row'),
    );
  const takeBack = (i: number) => {
    update({ ...set, ops: set.ops.filter((_, j) => j !== i) });
    toBar();
  };
  // AFS-302: changes with a secret value are not in browser storage: the page says they go.
  const inMemory = set.ops.filter(isSecretOp).length;
  const plain = plainSecrets(set.ops);
  useUnsaved(set.ops.length > 0, source.unsavedAt);
  // The inventory as the change set would leave it, from the server.
  const [preview, setPreview] = useState<Preview>();
  const [refused, setRefused] = useState<string>();
  // AFS-575: the server did not answer: nothing is refused, so it is asked again by itself.
  const [unanswered, setUnanswered] = useState(false);
  const [previewTurn, setPreviewTurn] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: previewTurn asks for the same set again
  useEffect(() => {
    if (!set.ops.length) {
      setUnanswered(false);
      setPreview(undefined);
      setRefused(undefined);
      return;
    }
    let live = true;
    let again: ReturnType<typeof setTimeout> | undefined;
    src.current.preview(set.ops, set.base).then(
      (p) => {
        if (!live) return;
        setPreview(p);
        setRefused(undefined);
        setUnanswered(false);
      },
      (e) => {
        if (!live) return;
        const lost = answerLost(e);
        setUnanswered(lost);
        setRefused(lost ? undefined : refusalWords(messageOf(e)));
        if (lost) again = setTimeout(() => setPreviewTurn((n) => n + 1), PREVIEW_AGAIN_MS);
      },
    );
    return () => {
      live = false;
      clearTimeout(again);
    };
  }, [set, previewTurn]);

  /** What the server last said is not of the changes as they are now. */
  const noPreview = !!refused || unanswered;
  const model = preview?.model ?? source.model;
  const touched = useMemo(() => new Set(set.ops.flatMap(opTouches)), [set.ops]);
  const [picked, setPicked] = useState<Picked>();
  // On a phone the details are under the tree: a pick brings them into sight.
  useEffect(() => {
    if (picked && window.innerWidth <= 900)
      document.querySelector('.inv-detail')?.scrollIntoView?.({ block: 'start' });
  }, [picked]);
  const [filter, setFilter] = useState('');
  const [form, setForm] = useState<Form>();
  /** Another host or group: a form open on the one before is not the next one's. */
  const pick = (p: Picked) => {
    setPicked(p);
    setForm((f) => (f?.kind === 'add-host' || f?.kind === 'add-group' ? f : undefined));
  };
  const [review, setReview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{
    ok?: string;
    still?: Still[];
    error?: string;
    files?: string[];
    restart?: boolean;
  }>();
  // AFS-302: after Add host or Add group, focus goes to what was added (its details), not to the
  // page's body.
  // The details show it once the server's preview has it: focus waits for that.
  const [focusAdded, setFocusAdded] = useState<string>();
  const [added, setAdded] = useState<Picked>();
  useEffect(() => {
    if (!focusAdded) return;
    const title = document.querySelector<HTMLElement>('.inv-detail .inv-title');
    if (title?.dataset.name !== focusAdded) return;
    title.focus();
    setFocusAdded(undefined);
  });
  const [focusDetails, setFocusDetails] = useState(false);
  useEffect(() => {
    if (!focusDetails) return;
    document.querySelector<HTMLElement>('.inv-detail')?.focus();
    setFocusDetails(false);
  }, [focusDetails]);
  // AFS-302: Ctrl+S (Cmd+S) opens Save while there are changes; in the open Save box it submits
  // it, as the page's form being typed in.
  const maySave = mayChange && set.ops.length > 0 && !!preview && !noPreview;
  useSaveKey(
    set.ops.length > 0 && !saving
      ? () => {
          if (!maySave) return;
          setMessage(messageFrom(preview?.lines ?? []));
          setSaving(true);
        }
      : undefined,
  );

  // AFS-506: changes made while a save was under way begin at the inventory as that save left it.
  const savedOver = useRef<{ base?: string }>(undefined);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once the inventory is read again
  useEffect(() => {
    const over = savedOver.current;
    if (!over || source.base === over.base) return;
    savedOver.current = undefined;
    if (set.ops.length && !set.base && source.base) update({ ...set, base: source.base });
  }, [source.base]);
  const save = async () => {
    setBusy(true);
    const still = preview?.stillNamed;
    try {
      const ok = await src.current.save(set.ops, set.base, message.trim() || undefined);
      // Only what was sent goes: a change made meanwhile stays.
      savedOver.current = { base: src.current.base };
      update({ ops: newest.current.ops.filter((op) => !set.ops.includes(op)) });
      setSaving(false);
      setReview(false);
      setMessage('');
      setSaid({ ok, ...(still ? { still } : {}) });
      toBar();
      src.current.onSaved();
    } catch (e) {
      setSaid({
        error: refusalWords(messageOf(e)),
        ...(e instanceof ApiError && e.details.files ? { files: e.details.files } : {}),
        // Saved by someone else since: the changes can begin again from what is there now.
        ...(e instanceof ApiError && e.status === 409 ? { restart: true } : {}),
      });
    }
    setBusy(false);
  };

  return (
    <>
      {said?.ok && (
        <p className="notice ok" role="status">
          {said.ok}
        </p>
      )}
      {said?.still && <StillNamed names={said.still} saved />}
      {said?.error && (
        <div className="notice error" role="alert">
          <p>{said.error}</p>
          {said.files && (
            <ul>
              {said.files.map((f) => (
                <li key={f}>
                  <code>{f}</code>
                </li>
              ))}
            </ul>
          )}
          {(said.files || said.restart) && (
            <p>
              {source.restartWords}{' '}
              <button
                type="button"
                onClick={() => {
                  setSaid(undefined);
                  update({ ops: set.ops });
                  src.current.onSaved();
                }}
              >
                {source.restartLabel}
              </button>
            </p>
          )}
        </div>
      )}
      {model && (
        <>
          <div className="inv-head">
            {head}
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
              {/* AdminNames says its names in brackets: the sentence has none of its own. */}
              Read-only: changing the inventory needs read and write on the workspace; ask an
              administrator
              <AdminNames />. Masking goes by name, so a secret under another name (snmp_community)
              shows: vault such values.
            </p>
          )}
          {refused && (
            <div className="notice error" role="alert">
              <p>
                {refused}{' '}
                <button type="button" onClick={() => takeBack(set.ops.length - 1)}>
                  Take back the last change
                </button>
              </p>
            </div>
          )}
          {unanswered && (
            <p className="notice warn" role="status" data-preview-lost>
              The server did not answer, so what Save writes is not known yet. Your changes are
              kept; it is asked again by itself.{' '}
              <button type="button" onClick={() => setPreviewTurn((n) => n + 1)}>
                Ask now
              </button>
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
                const what: Picked = { kind: form.kind === 'add-host' ? 'host' : 'group', name };
                setPicked(what);
                setAdded(what);
                setFocusAdded(name);
              }}
            />
          )}
          <Problems
            head="Ansible refuses these lines:"
            problems={model.problems.filter((p: Said) => !p.goesOn)}
          />
          <Problems
            head="These lines do not stop Ansible, but are not what they look like:"
            problems={model.problems.filter((p: Said) => p.goesOn)}
          />
          {set.ops.length > 0 && !refused && <StillNamed names={preview?.stillNamed} />}
          <div className="inv-main">
            <section className="panel inv-tree" aria-label="Groups and hosts">
              <Tree
                model={model}
                baseModel={source.model}
                filter={filter}
                picked={picked}
                touched={touched}
                {...(added ? { added } : {})}
                onPick={pick}
              />
              {model.sources
                .filter((s) => !s.changeable)
                .map((s) => (
                  <p key={s.path} className="inv-source" role="note">
                    {s.reason ?? `${s.path}: read-only`} <span className="tag">read-only</span>
                  </p>
                ))}
            </section>
            <section className="panel inv-detail" aria-label="Details" tabIndex={-1}>
              {picked ? (
                <Detail
                  key={`${picked.kind}:${picked.name}`}
                  hostOf={(name) => src.current.hostOf(name)}
                  ini={source.ini}
                  vaults={source.vaults}
                  {...(source.credentials ? { credentials: source.credentials } : {})}
                  {...(source.oneFile ? { oneFile: true } : {})}
                  model={model}
                  baseModel={source.model}
                  picked={picked}
                  hostVarsLeftOut={!!source.hostVarsLeftOut}
                  mayChange={mayChange}
                  form={form}
                  setForm={setForm}
                  touched={touched}
                  onPick={pick}
                  onOps={(ops, next) => {
                    add(...ops);
                    setForm(undefined);
                    if (next) setPicked(next);
                    // AFS-308: Remove's button goes with what it removed: the place stays the
                    // details, not the page's body.
                    else if (ops.some((o) => o.op === 'remove_host' || o.op === 'remove_group'))
                      setFocusDetails(true);
                  }}
                />
              ) : (
                <p className="muted">
                  Pick a host or group to see its variables and where each is written.
                </p>
              )}
            </section>
          </div>
          {review && set.ops.length > 0 && (
            <section className="panel inv-review" aria-labelledby="inv-review">
              <h2 id="inv-review">{preview && !noPreview ? 'What Save writes' : 'The changes'}</h2>
              <ol className="inv-lines">
                {/* AFS-302: each change can be taken back alone, also one the server refused
                    (its preview then has no lines: the change is said here). */}
                {set.ops.map((op, i) => {
                  const line = (!noPreview && preview?.lines[i]) || `${opWords(op)}.`;
                  return (
                    // biome-ignore lint/suspicious/noArrayIndexKey: a line is its op's place
                    <li key={i}>
                      {line}{' '}
                      <button
                        type="button"
                        className="link"
                        aria-label={`Take back: ${line}`}
                        onClick={() => takeBack(i)}
                      >
                        Take back
                      </button>
                    </li>
                  );
                })}
              </ol>
              {/* AFS-601: what the save does besides the changes: ansible.cfg names the inventory. */}
              {!noPreview &&
                preview?.lines.slice(set.ops.length).map((line) => (
                  <p key={line} className="muted">
                    {line}
                  </p>
                ))}
              {!noPreview && preview?.files.map((f) => <Diff key={f.path} diff={f} />)}
            </section>
          )}
          {set.ops.length > 0 && (
            <section className="inv-bar" aria-label="Changes not saved">
              <p className="inv-bar-words">
                <strong>
                  {set.ops.length} change{set.ops.length === 1 ? '' : 's'}
                </strong>{' '}
                <span className="muted">
                  {(noPreview ? set.ops.map(opWords) : (preview?.lines ?? [])).join(' · ')}
                </span>
                {inMemory > 0 && (
                  <>
                    {' '}
                    <span className="small inv-held" data-inv-held>
                      {heldWords(inMemory, set.ops.length)}
                    </span>
                  </>
                )}
              </p>
              {plain.length > 0 && (
                <p className="small warn-text inv-plain" role="note" data-inv-plain-secret>
                  {plainSecretWords(plain)}
                </p>
              )}
              {saving && mayChange ? (
                <form
                  className="inv-save"
                  onSubmit={(e: FormEvent) => {
                    e.preventDefault();
                    void save();
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape' && !busy) {
                      e.preventDefault();
                      setSaving(false);
                      toBar();
                    }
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
                  <button type="submit" className="primary" disabled={busy || noPreview}>
                    {busy ? 'Saving…' : source.saveLabel}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSaving(false);
                      toBar();
                    }}
                    disabled={busy}
                  >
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
                      toBar();
                    }}
                  >
                    Discard
                  </button>
                  <button
                    type="button"
                    aria-pressed={review}
                    onClick={() => setReview((r) => !r)}
                    disabled={!preview && !noPreview}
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
                      disabled={!maySave}
                      title="Save… (Ctrl+S)"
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

function Problems({ head, problems }: { head: string; problems: Said[] }) {
  if (!problems.length) return null;
  return (
    <div className="notice inv-problems" role="note">
      <p>{head}</p>
      <ul>
        {problems.map((p) => (
          <li key={`${p.file}:${p.line}:${p.message}`}>
            <code>
              {p.file}:{p.line + 1}
            </code>{' '}
            {p.message}
          </li>
        ))}
      </ul>
    </div>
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
        No ansible.cfg names one, and no file looks like one (hosts, inventory, inventories/…). The
        one made here is named in ansible.cfg, so runs use it unless their operation names another.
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
        <p className="muted">Making one needs read and write on the workspace.</p>
      )}
    </section>
  );
}

/** The groups as a tree, with `all` and `ungrouped` as Ansible has them; drawn by open group. */
/**
 * AFS-302: the tree's keys, as a tree view has them: Up and Down move between rows, Home and End
 * to the first and last, Right unfolds a group (or goes into it), Left folds it (or goes to its
 * group).
 */
export function treeKey(e: KeyboardEvent<HTMLElement>): void {
  const rows = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button.inv-row')];
  const at = rows.indexOf(document.activeElement as HTMLButtonElement);
  if (at < 0) return;
  const row = rows[at] as HTMLButtonElement;
  const fold = row.parentElement?.querySelector<HTMLButtonElement>(':scope > .inv-fold');
  const go = (i: number) => rows[Math.max(0, Math.min(rows.length - 1, i))]?.focus();
  switch (e.key) {
    case 'ArrowDown':
      go(at + 1);
      break;
    case 'ArrowUp':
      go(at - 1);
      break;
    case 'Home':
      go(0);
      break;
    case 'End':
      go(rows.length - 1);
      break;
    case 'ArrowRight':
      if (fold?.getAttribute('aria-expanded') === 'false') fold.click();
      else if (fold) go(at + 1);
      break;
    case 'ArrowLeft': {
      if (fold?.getAttribute('aria-expanded') === 'true') {
        fold.click();
        break;
      }
      // To the group the row is in: the row of the list item around this row's list.
      const up = row
        .closest('ul')
        ?.closest('li')
        ?.querySelector<HTMLButtonElement>('button.inv-row');
      up?.focus();
      break;
    }
    default:
      return;
  }
  e.preventDefault();
}

/**
 * AFS-357 R1E2-5: the groups to unfold for a host or group to show in the tree: the groups it is
 * in, and theirs, up to `all`.
 */
export function groupsToOpen(
  model: Pick<InventoryModel, 'hosts' | 'groups'>,
  added: Picked,
): string[] {
  const parents = new Map(model.groups.map((g) => [g.name, g.parents]));
  const start =
    added.kind === 'host'
      ? (model.hosts.find((h) => h.name === added.name)?.groups ?? [])
      : (parents.get(added.name) ?? []);
  const out = new Set<string>();
  const queue = [...start];
  while (queue.length) {
    const g = queue.shift() as string;
    if (out.has(g)) continue;
    out.add(g);
    queue.push(...(parents.get(g) ?? []));
  }
  // A group's parents are linked to `all` (the tree's root) only through `all` itself.
  if (out.size) out.add('all');
  return [...out];
}

function Tree({
  model,
  baseModel,
  filter,
  picked,
  touched,
  added,
  onPick,
}: {
  model: InventoryModel;
  baseModel: InventoryModel | undefined;
  filter: string;
  picked: Picked | undefined;
  touched: Set<string>;
  /** AFS-357 R1E2-5: what Add host or Add group just added: shown, its groups unfolded. */
  added?: Picked;
  onPick(p: Picked): void;
}) {
  const groups = useMemo(() => new Map(model.groups.map((g) => [g.name, g])), [model]);
  const hosts = useMemo(() => new Map(model.hosts.map((h) => [h.name, h])), [model]);
  // AFS-302: a host or group the change set adds is tagged new, not changed.
  const before = useMemo(
    () =>
      baseModel
        ? new Set([...baseModel.hosts.map((h) => h.name), ...baseModel.groups.map((g) => g.name)])
        : undefined,
    [baseModel],
  );
  const tag = (name: string) =>
    before && !before.has(name) ? (
      <span className="tag new">new</span>
    ) : touched.has(name) ? (
      <span className="tag changed">changed</span>
    ) : null;
  const total = model.hosts.length;
  const [open, setOpen] = useState<Set<string>>(
    () => new Set(['all', ...(total <= 100 ? (groups.get('all')?.children ?? []) : [])]),
  );
  // Once the preview has it: before that the model does not know its groups.
  const revealed = useRef<Picked | undefined>(undefined);
  useEffect(() => {
    if (!added || revealed.current === added) return;
    const groups = groupsToOpen(model, added);
    if (!groups.length) return;
    revealed.current = added;
    setOpen((o) => (groups.every((g) => o.has(g)) ? o : new Set([...o, ...groups])));
  }, [added, model]);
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
      <ul className="inv-list" aria-label="Found" onKeyDown={treeKey}>
        {!g.length && !h.length && <li className="muted">Nothing matches.</li>}
        {g.map((x) => (
          <li key={`g:${x.name}`}>
            <button
              type="button"
              className={`inv-row inv-group${isPicked('group', x.name) ? ' selected' : ''}`}
              onClick={() => onPick({ kind: 'group', name: x.name })}
            >
              {x.name} <span className="muted">group · {x.hostCount}</span>
              {tag(x.name)}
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
              {tag(x.name)}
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
              // "Fold all" read as folding everything: the group is named as one.
              aria-label={`${isOpen ? 'Fold' : 'Unfold'} the group ${name}`}
              title={`${isOpen ? 'Fold' : 'Unfold'} the group ${name}`}
              tabIndex={-1}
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
            {tag(name)}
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
                      {!range && tag(line)}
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
    <ul className="inv-tree-list inv-top" onKeyDown={treeKey}>
      {node('all', 0, [])}
      {/* Groups no parent links (only a group_vars/ file names them). */}
      {model.groups
        .filter((g) => g.name !== 'all' && !g.parents.length)
        .map((g) => node(g.name, 0, ['all']))}
    </ul>
  );
}

/**
 * AFS-302: why a host or group cannot be added, before it joins the change set: a name Ansible
 * refuses, or one the inventory has (a host already in that group; another group is fine).
 */
export function addProblem(
  kind: 'add-host' | 'add-group',
  name: string,
  group: string,
  model: Pick<InventoryModel, 'hosts' | 'groups'>,
): string | undefined {
  if (kind === 'add-host') {
    const problem = hostNameProblem(name);
    if (problem) return problem;
    const host = model.hosts.find((h) => h.name === name);
    if (host && (!group || host.groups.includes(group)))
      return `${name} is in ${group || 'the inventory'} already`;
    return undefined;
  }
  return (
    groupNameProblem(name) ??
    (model.groups.some((g) => g.name === name) ? `The group ${name} is there already` : undefined)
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
  // AFS-367 (R3E2-2): closed (done, Cancel, Escape), the focus goes back to its button.
  useOpenerReturn();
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
  // AFS-302: a name Ansible refuses, or one taken, is said here and never joins the change set
  // (the server would refuse the whole set, and only Discard got out of it).
  const taken = useMemo(
    () =>
      new Set(
        kind === 'add-host' ? model.hosts.map((h) => h.name) : model.groups.map((g) => g.name),
      ),
    [kind, model],
  );
  const [tried, setTried] = useState(false);
  const n = name.trim();
  const problem = n || tried ? addProblem(kind, n, group || 'ungrouped', model) : undefined;
  const errorId = `inv-add-${kind}-problem`;
  const placeholder = freeName(kind === 'add-host' ? 'sw-edge-03' : 'site_b', taken);
  return (
    <form
      className="panel inv-form"
      aria-label={kind === 'add-host' ? 'Add host' : 'Add group'}
      onSubmit={(e) => {
        e.preventDefault();
        setTried(true);
        if (!n || problem) return;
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
          placeholder={placeholder}
          aria-invalid={!!problem}
          aria-describedby={problem ? errorId : undefined}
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
      <button type="submit" className="primary" disabled={!n || !!problem}>
        Add
      </button>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
      {problem && (
        <p id={errorId} className="bad-text small inv-form-note" role="alert">
          {problem}.
        </p>
      )}
    </form>
  );
}

function Detail({
  hostOf,
  ini,
  vaults,
  credentials,
  oneFile,
  model,
  baseModel,
  picked,
  hostVarsLeftOut,
  mayChange,
  form,
  setForm,
  touched,
  onPick,
  onOps,
}: {
  hostOf(name: string): Promise<ModelHost | undefined>;
  ini: boolean;
  vaults: VaultPassword[];
  credentials?: BindableCredential[];
  oneFile?: boolean;
  model: InventoryModel;
  baseModel: InventoryModel | undefined;
  picked: Picked;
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
          <h2 className="inv-title" tabIndex={-1} data-name={picked.name}>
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
                      : removeGroupWords(group as ModelGroup, model),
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
          check={(to) =>
            (host ? hostNameProblem(to) : groupNameProblem(to)) ??
            ((host ? model.hosts : model.groups).some((x) => x.name === to)
              ? `${to} is in the inventory already`
              : undefined)
          }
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
      {credentials && (
        <Connection
          credentials={credentials}
          vars={(host ? host.vars : group?.vars) ?? []}
          mayChange={changeable && !host?.varsReadOnly}
          onOps={(ops) => onOps(ops)}
          target={target}
        />
      )}
      <Variables
        hostOf={hostOf}
        ini={ini}
        vaults={vaults}
        {...(oneFile ? { oneFile: true } : {})}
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

/**
 * AFS-425: the credentials a group or host of a workspace inventory connects and becomes with,
 * kept as its `afs_credential` variable: a name, or a list of two.
 */
function Connection({
  credentials,
  vars,
  mayChange,
  onOps,
  target,
}: {
  credentials: BindableCredential[];
  vars: ModelVar[];
  mayChange: boolean;
  onOps(ops: Op[]): void;
  target: { host: string } | { group: string };
}) {
  const v = vars.find((x) => x.key === CREDENTIAL_VAR)?.value;
  const named = typeof v === 'string' ? [v] : Array.isArray(v) ? v.map(String) : [];
  const kindOf = (name: string) => credentials.find((c) => c.name === name)?.kind;
  const connect = named.find((n) => kindOf(n) !== 'become') ?? '';
  const become = named.find((n) => kindOf(n) === 'become') ?? '';
  const set = (c: string, b: string) => {
    const next = [c, b].filter(Boolean);
    onOps([
      next.length
        ? {
            op: 'set_var',
            ...target,
            key: CREDENTIAL_VAR,
            value: next.length === 1 ? next[0] : next,
            where: 'inventory',
          }
        : { op: 'remove_var', ...target, key: CREDENTIAL_VAR },
    ] as Op[]);
  };
  const isGroup = 'group' in target;
  const fallback = isGroup
    ? "its parent groups' or the operation's"
    : "its groups' or the operation's";
  const choose = (
    label: string,
    value: string,
    kinds: BindableCredential['kind'][],
    onChange: (name: string) => void,
  ) => (
    <label className="inv-connect">
      <span>{label}</span>
      <select value={value} disabled={!mayChange} onChange={(e) => onChange(e.target.value)}>
        <option value="">{fallback}</option>
        {credentials
          .filter((c) => kinds.includes(c.kind))
          .map((c) => (
            <option key={c.name} value={c.name}>
              {c.name} ({c.kind === 'ssh_key' ? 'SSH key' : c.kind === 'login' ? 'login' : 'become'}
              )
            </option>
          ))}
        {/* A name the workspace has no more: shown, so it can be changed. */}
        {[connect, become].includes(value) && value && !kindOf(value) && (
          <option value={value}>{value} (not in this workspace)</option>
        )}
      </select>
    </label>
  );
  return (
    <>
      <h3 className="inv-sub">Connection</h3>
      <div className="inv-connects">
        {choose('Connect with', connect, ['ssh_key', 'login'], (c) => set(c, become))}
        {choose('Become with', become, ['become'], (b) => set(connect, b))}
      </div>
      <p className="muted small">
        Every operation that uses this inventory connects to {isGroup ? 'its hosts' : 'it'} with
        these; empty: {fallback}.
      </p>
    </>
  );
}

function Variables({
  hostOf,
  ini,
  vaults,
  oneFile,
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
  hostOf(name: string): Promise<ModelHost | undefined>;
  ini: boolean;
  vaults: VaultPassword[];
  oneFile?: boolean;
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
    async () => (host && !host.vars && leftOut ? (await hostOf(host.name))?.vars : undefined),
    [host?.name, !!host?.vars],
  );
  const vars = host ? (host.vars ?? asked.data ?? []) : (group?.vars ?? []);
  const before = host
    ? baseModel?.hosts.find((h) => h.name === host.name)?.vars
    : baseModel?.groups.find((g) => g.name === group?.name)?.vars;
  const stateOf = (v: ModelVar) => {
    const same = before?.find((b) => b.key === v.key && b.file === v.file);
    if (same) return same.text !== v.text ? 'changed' : undefined;
    // Moved: its row before is there no more. Else it is one more place for the name.
    return before?.some(
      (b) => b.key === v.key && !vars.some((n) => n.key === b.key && n.file === b.file),
    )
      ? 'changed'
      : 'new';
  };
  /**
   * AFS-520: the encrypted value in place of the plain one. No INI line holds one, so there it
   * goes to a variables file; written in another place than now, the plain value is taken out of
   * the old one, or it would stay readable there.
   */
  const setEncrypted = (
    key: string,
    value: string,
    asked?: 'file' | 'inventory',
    file?: string,
  ) => {
    // Of several, the last is the one a run uses.
    const was = vars.findLast((v) => v.key === key && (!file || v.file === file));
    const to = asked ?? (ini ? 'file' : undefined);
    const stays = was && (!to || (was.where === 'inventory') === (to === 'inventory'));
    onOps([
      ...(was && !stays ? [inFile({ op: 'remove_var', ...target, key }, was.file)] : []),
      was && stays
        ? inFile({ op: 'set_var', ...target, key, value }, was.file)
        : { op: 'set_var', ...target, key, value, ...(to ? { where: to } : {}) },
    ]);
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
                onSet={(value) =>
                  onOps([inFile({ op: 'set_var', ...target, key: v.key, value }, v.file)])
                }
                onReplace={() => setForm({ kind: 'replace', key: v.key, file: v.file })}
                onRemove={async () => {
                  if (await ask(`Remove ${v.key} from ${v.file}?`, { yes: 'Remove', danger: true }))
                    onOps([inFile({ op: 'remove_var', ...target, key: v.key }, v.file)]);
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
          vaults={vaults}
          onEncrypted={(text) => setEncrypted(form.key, text, undefined, form.file)}
          onCancel={() => setForm(undefined)}
          onSet={(value) =>
            onOps([
              holdInMemory(inFile({ op: 'set_var', ...target, key: form.key, value }, form.file)),
            ])
          }
        />
      )}
      {mayChange &&
        (form?.kind === 'add-var' ? (
          <AddVariable
            isHost={!!host}
            ini={ini}
            {...(oneFile ? { oneFile: true } : {})}
            vars={vars}
            vaults={vaults}
            onEncrypted={setEncrypted}
            onCancel={() => setForm(undefined)}
            onAdd={(key, value, where) => {
              const was = where ? undefined : vars.findLast((v) => v.key === key && !v.readOnly);
              const op = { op: 'set_var' as const, ...target, key, value };
              onOps([was ? inFile(op, was.file) : { ...op, ...(where ? { where } : {}) }]);
            }}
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
    // AFD-507: over a text the typing stays a text (`0600` changed to `120` is no number).
    onSet(parseValue(text, v.value));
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
          <span className="tag">{/vault/i.test(v.readOnly) ? 'vaulted' : 'read-only'}</span>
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
  check,
  onCancel,
  onDone,
}: {
  label: string;
  start: string;
  action: string;
  /** AFS-302: why the value cannot be taken, said before it joins the change set. */
  check?(value: string): string | undefined;
  onCancel(): void;
  onDone(value: string): void;
}) {
  // AFS-367 (R3E2-2): closed (done, Cancel, Escape), the focus goes back to its button.
  useOpenerReturn();
  const [value, setValue] = useState(start);
  const v = value.trim();
  const problem = v && v !== start ? check?.(v) : undefined;
  return (
    <form
      className="inv-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (v && v !== start && !problem) onDone(v);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onCancel();
      }}
    >
      <label>
        {label}
        <input
          // biome-ignore lint/a11y/noAutofocus: the form just opened
          autoFocus
          value={value}
          aria-invalid={!!problem}
          aria-describedby={problem ? 'inv-one-problem' : undefined}
          onChange={(e) => setValue(e.target.value)}
        />
      </label>
      <button type="submit" className="primary" disabled={!!problem}>
        {action}
      </button>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
      {problem && (
        <p id="inv-one-problem" className="bad-text small inv-form-note" role="alert">
          {problem}.
        </p>
      )}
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
  // AFS-367 (R3E2-2): closed (done, Cancel, Escape), the focus goes back to its button.
  useOpenerReturn();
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
        <select
          // biome-ignore lint/a11y/noAutofocus: the form just opened (AFS-308), as Rename's field
          autoFocus
          value={from}
          onChange={(e) => setFrom(e.target.value)}
        >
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
  // AFS-367 (R3E2-2): closed (done, Cancel, Escape), the focus goes back to its button.
  useOpenerReturn();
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
        <select
          // biome-ignore lint/a11y/noAutofocus: the form just opened (AFS-308), as Rename's field
          autoFocus
          value={g}
          onChange={(e) => setG(e.target.value)}
        >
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

/** AFS-520: a value encrypted by the server for a form: busy meanwhile, and why it was not. */
function useEncrypt() {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  // Cancelled meanwhile: the form is gone, and its value joins nothing.
  const open = useRef(false);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  const encrypt = async (vault: string, value: string, done: (text: string) => void) => {
    setBusy(true);
    setProblem(undefined);
    try {
      const { text } = await api.encryptValue(vault, value);
      if (open.current) done(text);
    } catch (e) {
      setProblem(messageOf(e));
      setBusy(false);
    }
  };
  return { busy, problem, encrypt };
}

/** AFS-520: which vault password a value is encrypted with, or none. */
function EncryptWith({
  vaults,
  value,
  onChange,
}: {
  vaults: VaultPassword[];
  value: string;
  onChange(id: string): void;
}) {
  return (
    <label>
      Encrypt with
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">nothing: plain text</option>
        {vaults.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
    </label>
  );
}

const ENCRYPTED_NOTE =
  'The server encrypts it with Ansible Vault. Nobody can read it here afterwards, and a run needs the same vault password among its credentials.';

/** A value of a masked variable: typed twice, never shown; AFS-520: encrypted when it can be. */
function ReplaceSecret({
  name,
  vaults,
  onEncrypted,
  onCancel,
  onSet,
}: {
  name: string;
  vaults: VaultPassword[];
  onEncrypted(text: string): void;
  onCancel(): void;
  onSet(value: string): void;
}) {
  // AFS-367 (R3E2-2): closed (done, Cancel, Escape), the focus goes back to its button.
  useOpenerReturn();
  const [one, setOne] = useState('');
  const [two, setTwo] = useState('');
  // Encrypted unless the person says otherwise, also when the credentials come after the form.
  const [chosen, setChosen] = useState<string>();
  const vault = chosen ?? vaults[0]?.id ?? '';
  const { busy, problem, encrypt } = useEncrypt();
  const differ = !!two && one !== two;
  return (
    <form
      className="inv-form"
      aria-label={`Replace ${name}`}
      onSubmit={(e) => {
        e.preventDefault();
        if (!one || one !== two || busy) return;
        if (vault) void encrypt(vault, one, onEncrypted);
        else onSet(one);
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
      {vaults.length > 0 && <EncryptWith vaults={vaults} value={vault} onChange={setChosen} />}
      {differ && <span className="bad-text small">The two differ.</span>}
      <button type="submit" className="primary" disabled={!one || one !== two || busy}>
        {busy ? 'Encrypting…' : 'Replace'}
      </button>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
      {problem && (
        <p className="bad-text small inv-form-note" role="alert">
          {problem}
        </p>
      )}
      <p className="muted small inv-form-note">
        {vault
          ? ENCRYPTED_NOTE
          : vaults.length
            ? 'This writes the value in the file as it is.'
            : 'This writes the value in the file as it is. With a vault password among the credentials of the workspace, it can be encrypted here.'}
      </p>
    </form>
  );
}

/** AFS-313: an inventory file in INI (not YAML, not a folder): its lines hold simple values. */
export const iniFile = (inventory: string): boolean =>
  !!inventory && !inventory.endsWith('/') && !/\.ya?ml$/i.test(inventory);

/**
 * AFS-313: the person's words for a refusal of the change set. The server names the op by its
 * place and name for the agents that send them ("op 1 (set_var): …"); the page sent the change
 * set itself, so the words start at the reason.
 */
export function refusalWords(message: string): string {
  const rest = message.replace(/^op \d+ \([a-z_]+\)[^:]*:\s*/, '');
  return rest ? rest.charAt(0).toUpperCase() + rest.slice(1) : message;
}

function AddVariable({
  isHost,
  ini,
  oneFile,
  vars,
  vaults,
  onEncrypted,
  onCancel,
  onAdd,
}: {
  isHost: boolean;
  ini: boolean;
  /** AFS-424: one file: a variable is written in it, nowhere else. */
  oneFile?: boolean;
  /** The variables there are: a name typed again replaces that one's value. */
  vars: readonly ModelVar[];
  vaults: VaultPassword[];
  onEncrypted(key: string, text: string, where?: 'file' | 'inventory'): void;
  onCancel(): void;
  onAdd(key: string, value: unknown, where?: 'file' | 'inventory'): void;
}) {
  // AFS-367 (R3E2-2): closed (done, Cancel, Escape), the focus goes back to its button.
  useOpenerReturn();
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [where, setWhere] = useState<'' | 'file' | 'inventory'>('');
  // AFS-520: offered encrypted for a name that looks like a secret, until the person chooses.
  const [chosen, setChosen] = useState<string>();
  const [again, setAgain] = useState('');
  const { busy, problem: notEncrypted, encrypt } = useEncrypt();
  const vault = chosen ?? (secretLooking(key.trim()) ? (vaults[0]?.id ?? '') : '');
  const differ = !!vault && !!again && again !== value;
  // AFS-302: a name Ansible refuses is said here, not by the server's refusal of the change set.
  const parsed = parseValue(value, vars.find((v) => v.key === key.trim())?.value);
  // AFS-313: an INI line holds simple values: a list or mapping "next to the others" goes to
  // host_vars/ or group_vars/ instead of being refused when the change set is saved.
  const nested = ini && !vault && parsed !== null && typeof parsed === 'object';
  const varsDir = isHost ? 'host_vars/' : 'group_vars/';
  const problem = key.trim() ? varNameProblem(key.trim()) : undefined;
  const lineProblem =
    ini && vault && where === 'inventory'
      ? `An INI inventory line cannot hold an encrypted value: put it in ${varsDir}`
      : nested && where === 'inventory'
        ? `An INI inventory line holds simple values: put a list or mapping in ${varsDir}`
        : undefined;
  return (
    <form
      className="inv-form"
      aria-label="Add variable"
      onSubmit={(e) => {
        e.preventDefault();
        if (!key.trim() || problem || lineProblem || busy) return;
        if (vault) {
          if (value && value === again)
            void encrypt(vault, value, (text) => onEncrypted(key.trim(), text, where || undefined));
        } else onAdd(key.trim(), parsed, where || (nested ? 'file' : undefined));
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
          aria-invalid={!!problem}
          aria-describedby={problem ? 'inv-var-problem' : undefined}
          onChange={(e) => setKey(e.target.value)}
        />
      </label>
      <label>
        Value
        <input
          type={vault ? 'password' : 'text'}
          autoComplete={vault ? 'new-password' : 'off'}
          value={value}
          placeholder={vault ? undefined : '192.0.2.1, 120, true, [a, b]'}
          onChange={(e) => setValue(e.target.value)}
        />
      </label>
      {vault && (
        <label>
          Again
          <input
            type="password"
            autoComplete="new-password"
            value={again}
            aria-invalid={differ}
            onChange={(e) => setAgain(e.target.value)}
          />
        </label>
      )}
      {vaults.length > 0 && <EncryptWith vaults={vaults} value={vault} onChange={setChosen} />}
      {!oneFile && (
        <label>
          Where
          <select value={where} onChange={(e) => setWhere(e.target.value as typeof where)}>
            <option value="">next to the others</option>
            <option value="file">{isHost ? 'host_vars/' : 'group_vars/'}</option>
            <option value="inventory">the inventory file</option>
          </select>
        </label>
      )}
      <button
        type="submit"
        className="primary"
        disabled={
          !key.trim() ||
          !!problem ||
          !!lineProblem ||
          busy ||
          (!!vault && (!value || value !== again))
        }
      >
        {busy ? 'Encrypting…' : 'Add'}
      </button>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
      {problem && (
        <p id="inv-var-problem" className="bad-text small inv-form-note" role="alert">
          {problem}.
        </p>
      )}
      {differ && <p className="bad-text small inv-form-note">The two differ.</p>}
      {notEncrypted && (
        <p className="bad-text small inv-form-note" role="alert">
          {notEncrypted}
        </p>
      )}
      {vault && <p className="muted small inv-form-note">{ENCRYPTED_NOTE}</p>}
      {lineProblem ? (
        <p className="bad-text small inv-form-note" role="alert">
          {lineProblem}.
        </p>
      ) : (
        nested &&
        !where && (
          <p className="muted small inv-form-note">
            A list or mapping goes to {varsDir}: an INI inventory line holds simple values.
          </p>
        )
      )}
    </form>
  );
}

export function Diff({ diff }: { diff: FileDiff }) {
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
