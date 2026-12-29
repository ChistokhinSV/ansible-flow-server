// AFS-217 (ADR-0040 §7): from a playbook to the first check run in one press. A playbook's view on
// the Files tab, and an empty project's Overview, offer Make a flow and check it; a sheet asks only
// what it cannot guess (the flow's name, the inventory, credentials, the image), then one press
// commits the flow, makes "<name> (check)" and starts a check run, and the page goes to the run.
// Also: a new operation of a flow that has none starts as the project's newest one.
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { freeConfigName } from '../server/firstCheck/names';
import { api, call, create, type LaunchConfig, type Project } from './api';
import { Link, navigate } from './router';
import { messageOf, useLoad } from './ui';

export interface FirstCheckOffer {
  branch: string;
  commit: string;
  playbooks: string[];
  inventories: string[];
  cfgInventory?: string;
  credentials: { id: string; name: string; kind: string }[];
  environments: { id: string; name: string }[];
  defaultImage: string;
  flows: string[];
  /** The project's operation names (AFS-308): the sheet says the free name. */
  operations?: string[];
  /** AFS-413: the branch's scripts (.py, .sh) an operation can be made of. */
  scripts?: string[];
}

export interface FirstCheckDone {
  flow: { file: string; key: string; name: string; steps: number; notes: string[] };
  commit: string;
  branch: string;
  operation?: { id: string; name: string };
  run?: { id: string; number: number };
  left?: string[];
  noCredential?: true;
}

const KIND_WORDS: Record<string, string> = { ssh_key: 'SSH key', login: 'login and password' };

/** AFS-413: what a run of the operation made runs with: inventory, credential, image. */
export interface RunWith {
  inventory: string;
  credential: string;
  environment: string;
}

/** What the fields start with, from what the repository and the workspace have. */
export function runWithStart(offer: FirstCheckOffer): RunWith {
  const onlyEnv = offer.environments.length === 1 ? offer.environments[0] : undefined;
  return {
    inventory: inventoryStart(offer).value,
    credential: offer.credentials[0]?.id ?? '',
    environment: onlyEnv?.id ?? '',
  };
}

/** The inventory, when one must be picked and none is; or the repository has none at all. */
export const runWithBlocked = (offer: FirstCheckOffer, value: RunWith) =>
  !!inventoryStart(offer).none ||
  (!offer.cfgInventory && offer.inventories.length > 1 && !value.inventory);

/** The body fields a run's inventory, credentials and image are sent as. */
export const runWithBody = (value: RunWith) => ({
  ...(value.inventory ? { inventory: value.inventory } : {}),
  credentials: value.credential ? [value.credential] : [],
  ...(value.environment ? { environment: value.environment } : {}),
});

/** AFS-413: the inventory, credentials and image fields, shared by the sheets. */
export function RunWithFields({
  id,
  offer,
  base,
  value,
  onChange,
}: {
  id: string;
  offer: FirstCheckOffer;
  /** The project's address, for its Inventory tab. */
  base: string;
  value: RunWith;
  onChange: (next: RunWith) => void;
}) {
  const start = inventoryStart(offer);
  const onlyEnv = offer.environments.length === 1 ? offer.environments[0] : undefined;
  return (
    <>
      <div className="field">
        <label htmlFor={`${id}-inv`}>Inventory</label>
        {start.none ? (
          <p className="fc-stop" id={`${id}-inv`} role="note">
            The repository has no inventory yet: add one under{' '}
            <Link to={`${base}/inventory`}>Inventory › New inventory</Link>, then come back.
          </p>
        ) : (
          <>
            <select
              id={`${id}-inv`}
              value={value.inventory}
              aria-describedby={`${id}-inv-hint`}
              onChange={(e) => onChange({ ...value, inventory: e.target.value })}
            >
              {offer.cfgInventory ? (
                <option value="">{`${offer.cfgInventory} (ansible.cfg's)`}</option>
              ) : offer.inventories.length > 1 ? (
                <option value="">Pick one</option>
              ) : null}
              {offer.inventories
                .filter((p) => p !== offer.cfgInventory)
                .map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
            </select>
            <small id={`${id}-inv-hint`} className="muted">
              {start.hint}
            </small>
          </>
        )}
      </div>
      <div className="field">
        <label htmlFor={`${id}-cred`}>Credentials</label>
        <select
          id={`${id}-cred`}
          value={value.credential}
          aria-describedby={`${id}-cred-hint`}
          onChange={(e) => onChange({ ...value, credential: e.target.value })}
        >
          <option value="">None</option>
          {offer.credentials.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name} ({KIND_WORDS[c.kind] ?? c.kind})
            </option>
          ))}
        </select>
        <small id={`${id}-cred-hint`} className="muted">
          None is allowed: hosts that need a password or key will be unreachable.{' '}
          <Link to={`${base.split('/').slice(0, 3).join('/')}/-/credentials`}>
            Add a credential
          </Link>
        </small>
      </div>
      <div className="field">
        <label htmlFor={`${id}-env`}>Image</label>
        {offer.environments.length > 1 ? (
          <select
            id={`${id}-env`}
            value={value.environment}
            onChange={(e) => onChange({ ...value, environment: e.target.value })}
          >
            <option value="">{`The server's default (${offer.defaultImage})`}</option>
            {offer.environments.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name}
              </option>
            ))}
          </select>
        ) : (
          <input
            id={`${id}-env`}
            readOnly
            value={
              onlyEnv
                ? `${onlyEnv.name} (the workspace's environment)`
                : `${offer.defaultImage} (the server's default)`
            }
          />
        )}
      </div>
    </>
  );
}

export const firstCheckOffer = (project: string, branch?: string) =>
  call<FirstCheckOffer>(
    'GET',
    `/projects/${encodeURIComponent(project)}/first-check${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`,
  );

/** "site.yml" → "Site", as the server names it. */
export function nameOfPlaybook(path: string): string {
  const stem = (path.split('/').pop() ?? path)
    .replace(/\.ya?ml$/i, '')
    .replace(/[-_.]+/g, ' ')
    .trim();
  return stem ? `${stem[0]?.toUpperCase()}${stem.slice(1)}` : 'Flow';
}

/** The key of a name, as the server makes it. */
export function flowKeyOf(name: string): string {
  const words = name
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const cut = words.length > 60 ? words.slice(0, 60).replace(/-[^-]*$/, '') : words;
  return cut || 'flow';
}

/** flows/<key>/<key>.flow.yaml, -2 when the key is taken, as the server picks it. */
export function freeFlowFile(name: string, flows: readonly string[]): string {
  const base = flowKeyOf(name);
  for (let n = 1; ; n++) {
    const key = n === 1 ? base : `${base}-${n}`;
    if (!flows.some((f) => f === `flows/${key}/${key}.flow.yaml` || f === `flows/${key}.flow.yaml`))
      return `flows/${key}/${key}.flow.yaml`;
  }
}

/** What the inventory field starts with and says, from what the repository has. */
export function inventoryStart(offer: Pick<FirstCheckOffer, 'inventories' | 'cfgInventory'>): {
  value: string;
  hint: string;
  none?: true;
} {
  if (offer.cfgInventory)
    return { value: '', hint: `ansible.cfg names ${offer.cfgInventory}: runs use it.` };
  if (offer.inventories.length === 1)
    return { value: offer.inventories[0] ?? '', hint: "The repository's only inventory." };
  if (offer.inventories.length > 1)
    return { value: '', hint: `The repository has ${offer.inventories.length}: pick one.` };
  return { value: '', hint: 'The repository has no inventory yet.', none: true };
}

/** The sheet: a dialog at the side of the page (the whole width on a phone). */
export function Sheet({
  label,
  onClose,
  children,
}: {
  label: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    const back = document.activeElement as HTMLElement | null;
    try {
      if (typeof d.showModal === 'function') d.showModal();
      else d.setAttribute('open', '');
    } catch {
      d.setAttribute('open', '');
    }
    return () => {
      if (typeof d.close === 'function' && d.open) d.close();
      if (back?.isConnected) back.focus();
    };
  }, []);
  // On the body, not in the page's column: the sheet is the window's side, not the page's.
  return createPortal(
    <dialog
      ref={ref}
      className="fc-sheet"
      aria-label={label}
      aria-modal="true"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      {children}
    </dialog>,
    document.body,
  );
}

export function FirstCheckSheet({
  workspace,
  project,
  playbook,
  flow,
  offer,
  onClose,
}: {
  workspace: string;
  project: Pick<Project, 'id' | 'key' | 'gitRef'>;
  /** A playbook to make a flow of. With `flow`, not read. */
  playbook: string;
  /**
   * AFS-383: a flow that is there already: nothing is committed, only its first launch
   * configuration is made and its check run started (or its launch form opened, when it asks
   * for inputs).
   */
  flow?: { file: string; name: string };
  offer: FirstCheckOffer;
  onClose: () => void;
}) {
  const id = useId();
  const [name, setName] = useState(() => flow?.name ?? nameOfPlaybook(playbook));
  const [runWith, setRunWith] = useState(() => runWithStart(offer));
  const blocked = runWithBlocked(offer, runWith);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [done, setDone] = useState<FirstCheckDone>();
  const file = freeFlowFile(name.trim() || nameOfPlaybook(playbook), offer.flows);
  const configName = freeConfigName(
    name.trim() || nameOfPlaybook(playbook),
    offer.operations ?? [],
  );
  const base = `/w/${encodeURIComponent(workspace)}/${encodeURIComponent(project.key)}`;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || blocked) return;
    setBusy(true);
    setProblem(undefined);
    try {
      const made = await create<FirstCheckDone>(
        `/projects/${encodeURIComponent(project.id)}/first-check`,
        {
          ...(flow
            ? { flow: flow.file }
            : { playbook, name: name.trim() || nameOfPlaybook(playbook) }),
          ...runWithBody(runWith),
          ...(offer.branch !== project.gitRef ? { branch: offer.branch } : {}),
        },
      );
      if (made.run && !made.left?.length) navigate(`/runs/${encodeURIComponent(made.run.id)}`);
      // AFS-383: a flow that asks for inputs: its launch form is where they are given.
      else if (flow && made.operation && !made.run)
        navigate(`${base}/launch/${encodeURIComponent(made.operation.id)}`);
      else setDone(made);
    } catch (e) {
      setProblem(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  const flowPage = (f: string) => `${base}/flow/${f.split('/').map(encodeURIComponent).join('/')}`;
  return (
    <Sheet
      label={flow ? `Check ${flow.name}` : `Make a flow from ${playbook} and check it`}
      onClose={onClose}
    >
      <form className="fc-form" onSubmit={submit} aria-labelledby={`${id}-head`}>
        <h2 id={`${id}-head`}>
          {flow ? (
            <>Check {flow.name}</>
          ) : (
            <>
              Make a flow from <code>{playbook}</code> and check it
            </>
          )}
        </h2>
        {done ? (
          <div className="fc-done" role="status" data-first-check-left>
            <p>
              {flow ? (
                'Made'
              ) : (
                <>
                  Made <Link to={flowPage(done.flow.file)}>{done.flow.file}</Link> in commit{' '}
                  <code>{done.commit.slice(0, 12)}</code> on {done.branch}
                </>
              )}
              {done.operation && (
                <>
                  {' '}
                  {flow ? '' : 'and '}the operation{' '}
                  <Link to={`${base}/launch/${encodeURIComponent(done.operation.id)}`}>
                    {done.operation.name}
                  </Link>
                </>
              )}
              .
            </p>
            <p className="fc-left">Left to do:</p>
            <ul>
              {(done.left ?? []).map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
            <div className="fc-buttons">
              <button type="button" onClick={onClose}>
                Close
              </button>
              {done.operation ? (
                <Link
                  className="button primary"
                  to={`${base}/launch/${encodeURIComponent(done.operation.id)}`}
                >
                  Open the operation
                </Link>
              ) : (
                <Link className="button primary" to={flowPage(done.flow.file)}>
                  Open the flow
                </Link>
              )}
            </div>
          </div>
        ) : (
          <>
            <div className="field" hidden={!!flow}>
              <label htmlFor={`${id}-name`}>Flow name</label>
              <input
                id={`${id}-name`}
                value={name}
                maxLength={120}
                required
                aria-describedby={`${id}-file`}
                onChange={(e) => setName(e.target.value)}
              />
              <small id={`${id}-file`} className="muted">
                File: <code data-first-check-file>{file}</code>
              </small>
            </div>
            <RunWithFields
              id={id}
              offer={offer}
              base={base}
              value={runWith}
              onChange={setRunWith}
            />
            {flow ? (
              <p className="fc-note">
                Makes the operation <strong>{configName}</strong> and starts a{' '}
                <strong>check run</strong>; when the flow asks for inputs, its launch form opens
                first. A check reports what would change, where a step supports it; tasks marked{' '}
                <code>check_mode: false</code> still run.
              </p>
            ) : (
              <p className="fc-note">
                Makes one commit on <strong>{offer.branch}</strong>, the operation{' '}
                <strong>{configName}</strong>, and starts a <strong>check run</strong>. A check
                reports what would change, where a step supports it; tasks marked{' '}
                <code>check_mode: false</code> still run.
              </p>
            )}
            {problem && (
              <p className="notice error" role="alert">
                {problem}
              </p>
            )}
            <div className="fc-buttons">
              <button type="button" onClick={onClose}>
                Cancel
              </button>
              <button
                type="submit"
                className="primary"
                disabled={busy || blocked}
                data-first-check-go
              >
                {flow
                  ? busy
                    ? 'Starting…'
                    : 'Check it'
                  : busy
                    ? 'Making it…'
                    : 'Make it and check'}
              </button>
            </div>
          </>
        )}
      </form>
    </Sheet>
  );
}

/** The offer, read once per project and branch (undefined for who may not make one). */
export function useFirstCheckOffer(
  project: string | undefined,
  branch: string | undefined,
  may: boolean,
  /**
   * AFS-357 R1E2-4: the branch's commit as the page has it: a save that adds a playbook moves it,
   * and the offer is read again (it lacked the new playbook until the page was reloaded).
   */
  commit?: string,
) {
  return useLoad(
    async () =>
      project && may ? await firstCheckOffer(project, branch).catch(() => undefined) : undefined,
    [project, branch, may, commit],
  ).data;
}

/**
 * Make a flow and check it, for a playbook of the branch: a button that opens the sheet. Nothing
 * when the file is not a playbook, or the person may not make one.
 */
export function FirstCheckButton({
  workspace,
  project,
  path,
  offer,
}: {
  workspace: string;
  project: Pick<Project, 'id' | 'key' | 'gitRef'>;
  path: string;
  offer: FirstCheckOffer | undefined;
}) {
  const [open, setOpen] = useState(false);
  if (!offer?.playbooks.includes(path)) return null;
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} data-first-check>
        Make a flow and check it
      </button>{' '}
      {open && (
        <FirstCheckSheet
          workspace={workspace}
          project={project}
          playbook={path}
          offer={offer}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

/**
 * AFS-383: Check it, on the page of a flow that has no operation: the sheet asks the
 * inventory, credentials and image, makes the configuration and starts the check run. Nothing
 * when the person may not (the offer is for rw on the workspace).
 */
export function CheckFlowButton({
  workspace,
  project,
  flow,
  offer,
}: {
  workspace: string;
  project: Pick<Project, 'id' | 'key' | 'gitRef'>;
  flow: { file: string; name: string };
  offer: FirstCheckOffer | undefined;
}) {
  const [open, setOpen] = useState(false);
  if (!offer?.flows.includes(flow.file)) return null;
  return (
    <>
      <button
        type="button"
        className="primary"
        title="A check run with the project's inventory: makes the flow's first operation"
        onClick={() => setOpen(true)}
        data-check-flow
      >
        Check it…
      </button>
      {open && (
        <FirstCheckSheet
          workspace={workspace}
          project={project}
          playbook=""
          flow={flow}
          offer={offer}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

/** An empty project's Overview: each playbook with Make a flow and check it. */
export function FirstCheckPlaybooks({
  workspace,
  project,
}: {
  workspace: string;
  project: Pick<Project, 'id' | 'key' | 'gitRef'>;
}) {
  const offer = useFirstCheckOffer(project.id, undefined, true);
  if (!offer?.playbooks.length) return null;
  return (
    <div className="fc-playbooks" data-first-check-playbooks>
      <p className="muted small">Or make a flow of a playbook and check it at once:</p>
      <ul>
        {offer.playbooks.slice(0, 10).map((p) => (
          <li key={p}>
            <code>{p}</code>{' '}
            <FirstCheckButton workspace={workspace} project={project} path={p} offer={offer} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The first Run of a flow with no configuration: the new configuration starts as the project's
 * newest one (inventory, credentials, image). Undefined when there is none, or the flow has one.
 */
export function useSameAs(
  project: string,
  flowFile: string | undefined,
  when: boolean,
): LaunchConfig | undefined {
  return useLoad(async () => {
    if (!when || !flowFile) return undefined;
    const all = await api.launchConfigs(project).catch(() => [] as LaunchConfig[]);
    if (all.some((c) => c.flowFile === flowFile)) return undefined;
    return [...all].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  }, [project, flowFile, when]).data;
}

/** "Same as Edge baseline (check): inventory, credentials, image", with Start empty. */
export function SameAsLine({ from, onEmpty }: { from: LaunchConfig; onEmpty: () => void }) {
  const what = [
    from.inventory ? 'inventory' : '',
    from.credentials.length ? 'credentials' : '',
    from.environment || from.eeImage ? 'image' : '',
  ].filter(Boolean);
  return (
    <p className="fc-same notice info" data-same-as>
      Same as {from.name}
      {what.length ? `: ${what.join(', ')}` : ''}.{' '}
      <button type="button" className="link" onClick={onEmpty}>
        Start empty
      </button>
    </p>
  );
}
