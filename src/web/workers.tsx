// AFS-329 (ADR-0041 §1.3, §1.6, §1.7): Govern › Workers, for administrators. The list (the
// built-in worker first), Register a worker (the one-time registration token inside the command
// that starts the worker, shown once and kept nowhere but this dialog's state), and a worker's
// page: its state, slots, tags, workspaces, heartbeat and images, with Drain or Resume, Rotate
// token, Revoke (which asks with what the worker holds) and Remove. The built-in worker `server`
// is the server's own executor: its switch is a setting (AFS-338), set from its page.
// AFS-338 (mock-up `worker`): the page also lists the worker's runs now (Stop on each, as on the
// run's page) and its last ones, its unsent reports and snapshot cache, and the configurations
// that name it; Drain and Revoke say first which of those have nowhere else to go.

import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { MAX_TAGS, tagProblem } from '../server/workers/tags';
import type {
  WorkerInfo,
  WorkerInput,
  WorkerJobRow,
  WorkerJobs,
  WorkerRegistration,
} from '../server/workers/types';
import { ApiError, answerLost, api, apiCall, create, type OnWas } from './api';
import { useChangedSince } from './changedSince';
import { ask } from './confirm';
import { useReadAgain } from './lostAnswer';
import { Link, navigate, noteHere } from './router';
import { ModeBadge, RunWords } from './runs';
import {
  ago,
  Breadcrumb,
  Field,
  Form,
  Loading,
  messageOf,
  PageHead,
  Scroll,
  Time,
  useFieldProblem,
  useFocusLanding,
  useLoad,
  useRefresh,
} from './ui';

/** The registry's limits (src/server/workers/registry.ts, which the pages cannot import). */
const MIN_SLOTS = 1;
const MAX_SLOTS = 32;
const DEFAULT_SLOTS = 2;
/** Beyond this many slots the row says the numbers only: 32 boxes would not fit a phone. */
const MAX_BOXES = 8;
/** The image a worker runs: the server's own, of the server's version (ADR-0041 §1.1). */
const IMAGE = 'ghcr.io/chistokhinsv/ansible-flow-server';

const path = (id: string, more = '') => `/admin/workers/${encodeURIComponent(id)}${more}`;
export const workersApi = {
  list: () => apiCall<WorkerInfo[]>('GET', '/admin/workers'),
  get: (id: string) => apiCall<WorkerInfo>('GET', path(id)),
  register: (input: WorkerInput & { name: string }) =>
    create<WorkerRegistration>('/admin/workers', input),
  newRegistration: (id: string) => apiCall<WorkerRegistration>('POST', path(id, '/registration')),
  change: (id: string, input: WorkerInput & OnWas) => apiCall<WorkerInfo>('PATCH', path(id), input),
  remove: (id: string) => apiCall<void>('DELETE', path(id)),
  drain: (id: string) => apiCall<WorkerInfo>('POST', path(id, '/drain')),
  resume: (id: string) => apiCall<WorkerInfo>('POST', path(id, '/resume')),
  rotate: (id: string) => apiCall<WorkerInfo>('POST', path(id, '/rotate')),
  jobs: (id: string) => apiCall<WorkerJobs>('GET', path(id, '/jobs')),
  revoke: (id: string, preview = false) =>
    apiCall<{
      worker: WorkerInfo;
      runs: { id: string; number: number; flow: string; started?: boolean }[];
    }>('POST', path(id, `/revoke${preview ? '?preview=true' : ''}`)),
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A state's word, the mark beside it (never colour alone) and the line under it. */
function stateOf(
  w: WorkerInfo,
  serverVersion?: string,
): { word: string; mark: string; more?: string } {
  switch (w.state) {
    case 'waiting':
      return {
        word: 'waiting to start',
        mark: 'ring',
        more: w.registrationExpiresAt
          ? Date.parse(w.registrationExpiresAt) > Date.now()
            ? 'Its registration token works until it starts, for up to an hour.'
            : 'Its registration token is past its hour: make a new one on its page.'
          : 'Its registration token is past its hour: make a new one on its page.',
      };
    case 'online':
      // AFS-473: heard from, but without its container engine or its disk: it takes no job.
      if (w.health?.notReady)
        return {
          word: 'not ready',
          mark: 'warn',
          more: `${w.health.notReady[0]?.toUpperCase()}${w.health.notReady.slice(1)}. It takes no job until that is fixed on its machine.`,
        };
      return { word: 'online', mark: 'on' };
    case 'offline':
      // AFS-338: the built-in worker turned off is not out of reach: it was told to run nothing.
      if (w.off)
        return {
          word: 'turned off',
          mark: 'off square',
          more: 'Built-in worker is off on Settings: the server runs no job itself.',
        };
      return {
        word: 'offline',
        mark: 'off',
        ...(w.lastSeenAt ? { more: `Last seen ${ago(w.lastSeenAt)}.` } : {}),
      };
    case 'update-needed':
      return {
        word: 'update needed',
        mark: 'warn',
        more: `${serverVersion ? `The server is ${serverVersion}. ` : ''}It takes no job until updated.`,
      };
    case 'draining':
      return {
        word: 'draining',
        mark: 'ring warn',
        more: w.used ? `Ends its ${plural(w.used, 'job')}, takes no new one.` : 'Takes no new job.',
      };
    case 'drained':
      return {
        word: 'drained',
        mark: 'ring',
        more: 'Holds no job: ready for an update or to be removed.',
      };
    case 'revoked':
      return { word: 'revoked', mark: 'off square', more: 'Its token stopped working.' };
  }
}

function State({
  worker,
  serverVersion,
  lines = true,
}: {
  worker: WorkerInfo;
  serverVersion?: string;
  lines?: boolean;
}) {
  const s = stateOf(worker, serverVersion);
  return (
    <>
      <span className="wk-state">
        <span className={`wk-mark ${s.mark}`} aria-hidden="true" />
        {s.word}
      </span>
      {lines && s.more && <div className="wk-more muted">{s.more}</div>}
    </>
  );
}

/** Takes jobs now, so its used slots mean something. */
const working = (w: WorkerInfo) =>
  w.builtIn || ['online', 'update-needed', 'draining', 'drained'].includes(w.state);

/** Its slots as boxes, the used ones filled, and "1 of 4" ("–" when it holds none it can say). */
function Slots({ worker }: { worker: WorkerInfo }) {
  const live = working(worker);
  const boxes = Math.min(worker.slots, MAX_BOXES);
  return (
    <span className="wk-slots">
      {worker.slots <= MAX_BOXES && (
        <span className="wk-boxes" aria-hidden="true">
          {Array.from({ length: boxes }, (_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: one box per slot, in order
            <i key={i} className={live && i < worker.used ? 'used' : undefined} />
          ))}
        </span>
      )}
      {live ? (
        `${worker.used} of ${worker.slots}`
      ) : (
        <>
          <span aria-hidden="true">–</span>
          <span className="sr-only">{plural(worker.slots, 'slot')}, none in use</span>
        </>
      )}
    </span>
  );
}

function Tags({ tags }: { tags: string[] }) {
  if (!tags.length) return <span className="muted">none</span>;
  return (
    <span className="wk-tags">
      {tags.map((t) => (
        <span key={t} className="wk-tag">
          {t}
        </span>
      ))}
    </span>
  );
}

const workspacesOf = (w: WorkerInfo) =>
  w.allWorkspaces ? 'all' : w.workspaces.map((s) => s.name).join(', ') || 'none';

export function WorkersPage() {
  const list = useLoad(workersApi.list, []);
  // Health moves with heartbeats (every 15 s) and with time (offline after 45 s).
  useRefresh(list.poll, 15_000);
  const meta = useLoad(() => api.meta(), []);
  const [registering, setRegistering] = useState(false);
  // What was just done on a worker's page (Removed dc-east-2.).
  const [done] = useState(noteHere);
  const opener = useRef<HTMLButtonElement>(null);
  const offline = (list.data ?? []).filter((w) => w.state === 'offline' && w.lastSeenAt);
  return (
    <>
      <PageHead title="Workers" help="workers.md">
        <button type="button" className="primary" ref={opener} onClick={() => setRegistering(true)}>
          Register a worker…
        </button>
      </PageHead>
      {done && (
        <p className="notice ok" role="status">
          {done}
        </p>
      )}
      {offline.map((w) => (
        <p key={w.id} className="notice warn wk-note" role="status">
          <Link to={path(w.id)}>{w.name}</Link> has been offline since {ago(w.lastSeenAt as string)}
          .
        </p>
      ))}
      <Loading state={list} />
      {!!list.data?.length && (
        <Scroll className="wk-list">
          <table>
            <thead>
              <tr>
                <th scope="col">Worker</th>
                <th scope="col">State</th>
                <th scope="col">Tags</th>
                <th scope="col">Workspaces</th>
                <th scope="col">Jobs</th>
                <th scope="col">Version</th>
                <th scope="col">Last seen</th>
              </tr>
            </thead>
            <tbody>
              {list.data.map((w) => (
                <tr key={w.id} data-worker={w.name}>
                  <td>
                    <Link to={path(w.id)}>{w.name}</Link>
                    {w.builtIn && <span className="badge wk-built-in">built in</span>}
                  </td>
                  <td>
                    <State worker={w} serverVersion={meta.data?.version} />
                  </td>
                  <td>
                    <Tags tags={w.tags} />
                  </td>
                  <td>{workspacesOf(w)}</td>
                  <td>
                    <Slots worker={w} />
                  </td>
                  <td>{w.version ?? '–'}</td>
                  <td>{w.builtIn ? 'now' : w.lastSeenAt ? ago(w.lastSeenAt) : 'never'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroll>
      )}
      <p className="muted wk-foot">
        Workers pull jobs over HTTPS; the server never connects to them. The built-in worker is the
        server itself: its slots are the most runs at once (
        <Link to="/admin/settings">Settings</Link>
        ).
      </p>
      {registering && (
        <RegisterDialog
          serverVersion={meta.data?.version}
          onClose={(made) => {
            setRegistering(false);
            list.reload();
            if (!made) opener.current?.focus({ preventScroll: true });
          }}
        />
      )}
    </>
  );
}

/** A modal dialog of the page's own: Escape closes it, the focus goes back where it was. */
function Dialog({
  label,
  onClose,
  className,
  children,
}: {
  label: string;
  onClose(): void;
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    const was = document.activeElement as HTMLElement | null;
    if (typeof d.showModal === 'function') {
      try {
        d.showModal();
      } catch {
        d.setAttribute('open', '');
      }
    } else d.setAttribute('open', '');
    return () => {
      if (typeof d.close === 'function' && d.open) d.close();
      if (was?.isConnected) was.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className={`confirm wk-dialog${className ? ` ${className}` : ''}`}
      aria-label={label}
      aria-modal="true"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onKeyDown={(e) => {
        // Where the browser has no modal dialog, Escape is still the dialog's.
        if (e.key === 'Escape' && !e.defaultPrevented) {
          e.preventDefault();
          onClose();
        }
      }}
    >
      {children}
    </dialog>
  );
}

/** Tags as chips: Enter (or a comma) adds the typed one, Backspace in an empty box takes the last. */
function TagField({ tags, onChange }: { tags: string[]; onChange(tags: string[]): void }) {
  const [typed, setTyped] = useState('');
  // AFS-370 (R3E5-3): what was not added, and why (a tag the server refuses, the 16th reached),
  // said in place; the typed text stays to be fixed instead of being cleared.
  const [kept, setKept] = useState<string>();
  const id = useId();
  const full = tags.length >= MAX_TAGS;
  const typedProblem = tagProblem(typed);
  const problem =
    useFieldProblem('tags', kept ?? (typedProblem ? `${typedProblem}.` : undefined)) ??
    (full ? `${MAX_TAGS} tags: the most a worker may have.` : undefined);
  /** Adds what can be added; returns what is left (with why) to stay typed. */
  const take = (parts: string[]): string[] => {
    const next = [...tags];
    const left: string[] = [];
    let why: string | undefined;
    for (const part of parts) {
      const tag = part.trim().toLowerCase();
      if (!tag || next.includes(tag)) continue;
      const bad = tagProblem(tag);
      if (bad) {
        left.push(part.trim());
        why ??= `${bad}.`;
      } else if (next.length >= MAX_TAGS) {
        left.push(part.trim());
        why ??= `A worker has at most ${MAX_TAGS} tags: ${tag} is not added. Remove one first.`;
      } else next.push(tag);
    }
    if (next.length !== tags.length) onChange(next);
    setKept(why);
    return left;
  };
  const add = () => setTyped(take([typed]).join(', '));
  return (
    <div className={`field${problem ? ' invalid' : ''}`}>
      <label htmlFor={id}>Tags</label>
      <div className="wk-tag-field">
        {tags.map((t) => (
          <span key={t} className="wk-tag">
            {t}
            <button
              type="button"
              className="wk-tag-x"
              aria-label={`Remove the tag ${t}`}
              title={`Remove the tag ${t}`}
              onClick={() => onChange(tags.filter((x) => x !== t))}
            >
              ×
            </button>
          </span>
        ))}
        <input
          id={id}
          name="tags"
          value={typed}
          maxLength={40}
          placeholder={tags.length ? '' : 'site-a'}
          aria-describedby={`${id}-hint${problem ? ` ${id}-problem` : ''}`}
          aria-invalid={problem ? true : undefined}
          onChange={(e) => {
            const text = e.target.value;
            setKept(undefined);
            // A pasted "a, b" or a typed comma adds what is before it.
            if (text.includes(',')) {
              const parts = text.split(',');
              const last = parts.pop() ?? '';
              const left = take(parts);
              setTyped([...left, last.trimStart()].filter(Boolean).join(', '));
            } else setTyped(text);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              // Enter adds a tag; with nothing typed it sends the form.
              if (typed.trim()) {
                e.preventDefault();
                add();
              }
            } else if (e.key === 'Backspace' && !typed && tags.length) {
              e.preventDefault();
              onChange(tags.slice(0, -1));
            }
          }}
          onBlur={add}
        />
      </div>
      <small id={`${id}-hint`} className="muted">
        Short lower-case words (letters, digits, dots, colons, dashes or underscores; no spaces), at
        most {MAX_TAGS}. Enter adds one. Operations will name a worker or the tags it must have.
      </small>
      {problem && (
        <small id={`${id}-problem`} className="bad-text">
          {problem}
        </small>
      )}
    </div>
  );
}

interface Draft {
  name: string;
  tags: string[];
  all: boolean;
  workspaces: string[];
  slots: number;
}

const draftOf = (w?: WorkerInfo): Draft => ({
  name: w?.name ?? '',
  tags: w?.tags ?? [],
  all: w ? w.allWorkspaces : true,
  workspaces: w?.workspaces.map((s) => s.id) ?? [],
  slots: w?.slots ?? DEFAULT_SLOTS,
});

/**
 * AFS-360 (R1E5-7): "Only these" with none ticked is refused here: sending it as "all" would turn a
 * restricted choice into the widest one without a word.
 */
const inputOf = (d: Draft): WorkerInput & { name: string } => {
  if (!d.all && !d.workspaces.length)
    throw new ApiError(
      400,
      'bad_request',
      'Tick at least one workspace, or choose All workspaces.',
      {
        field: 'workspaces',
      },
    );
  return {
    name: d.name.trim(),
    tags: d.tags,
    workspaces: d.all ? 'all' : d.workspaces,
    slots: d.slots,
  };
};

/** Name, tags, workspaces and slots: the same in Register and in a worker's Edit. */
function WorkerFields({ draft, set }: { draft: Draft; set(d: Draft): void }) {
  const spaces = useLoad(() => api.workspaces(), []);
  const problem = useFieldProblem('workspaces');
  return (
    <>
      <Field
        label="Name"
        name="name"
        value={draft.name}
        required
        autoFocus
        maxLength={63}
        pattern="[a-z0-9][a-z0-9._\-]{0,62}"
        placeholder="dc-east-1"
        hint="Lower case: letters, digits, dot, - and _. It names the worker in runs and alerts."
        onChange={(e) => set({ ...draft, name: e.target.value.toLowerCase() })}
      />
      <TagField tags={draft.tags} onChange={(tags) => set({ ...draft, tags })} />
      <fieldset className={`field wk-spaces${problem ? ' invalid' : ''}`}>
        <legend>Workspaces it may run</legend>
        <label className="choice">
          <input
            type="radio"
            name="all-workspaces"
            checked={draft.all}
            onChange={() => set({ ...draft, all: true })}
          />
          All workspaces
        </label>
        <label className="choice">
          <input
            type="radio"
            name="all-workspaces"
            checked={!draft.all}
            onChange={() => set({ ...draft, all: false })}
          />
          Only these:
        </label>
        {!draft.all && (
          <div className="wk-space-list">
            {(spaces.data ?? []).map((s) => (
              <label key={s.id} className="choice">
                <input
                  type="checkbox"
                  name="workspaces"
                  checked={draft.workspaces.includes(s.id)}
                  onChange={(e) =>
                    set({
                      ...draft,
                      workspaces: e.target.checked
                        ? [...draft.workspaces, s.id]
                        : draft.workspaces.filter((x) => x !== s.id),
                    })
                  }
                />
                {s.name}
              </label>
            ))}
            {!draft.workspaces.length && !problem && (
              <small className="muted">Tick at least one.</small>
            )}
          </div>
        )}
        {problem && <small className="bad-text">{problem}</small>}
      </fieldset>
      <Field
        label="Slots"
        name="slots"
        type="number"
        min={MIN_SLOTS}
        max={MAX_SLOTS}
        required
        value={draft.slots}
        hint={`Jobs at once, ${MIN_SLOTS} to ${MAX_SLOTS}. Lowering them stops no running job.`}
        onChange={(e) => set({ ...draft, slots: Number(e.target.value) })}
      />
    </>
  );
}

/** Register a worker: its fields, then its one-time token inside the command that starts it. */
function RegisterDialog({
  serverVersion,
  onClose,
}: {
  serverVersion?: string | undefined;
  onClose(made?: WorkerRegistration): void;
}) {
  const [draft, setDraft] = useState(draftOf());
  const [made, setMade] = useState<WorkerRegistration>();
  if (made)
    return <TokenDialog made={made} serverVersion={serverVersion} onClose={() => onClose(made)} />;
  return (
    <Dialog label="Register a worker" onClose={() => onClose()}>
      <h2>Register a worker</h2>
      <Form
        submit="Register"
        onCancel={() => onClose()}
        keeps={false}
        onSubmit={async () => setMade(await workersApi.register(inputOf(draft)))}
      >
        <WorkerFields draft={draft} set={setDraft} />
      </Form>
    </Dialog>
  );
}

/** What the commands need of this server: its address, its version, a pin for its certificate. */
function useServerFacts(serverVersion?: string) {
  // A self-signed certificate is pinned by its fingerprint (ADR-0041 §1.4); one a CA signed needs
  // no pin. Behind a proxy that does HTTPS (TLS off here) the server cannot say: no pin.
  const certificate = useLoad(() => api.certificate().catch(() => undefined), []);
  const current = certificate.data?.tls === 'on' ? certificate.data.current?.info : undefined;
  return {
    url: window.location.origin,
    version: serverVersion,
    fingerprint: current?.selfSigned ? `sha256:${current.fingerprint}` : undefined,
  };
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

const ENGINES = {
  docker: { label: 'Docker', run: 'docker', socket: '/var/run/docker.sock' },
  podman: { label: 'Podman', run: 'podman', socket: '/run/podman/podman.sock' },
} as const;
type Engine = keyof typeof ENGINES;

function commandOf(
  engine: Engine,
  facts: { url: string; version?: string | undefined; fingerprint?: string | undefined },
  token: string,
): string {
  const e = ENGINES[engine];
  return [
    `${e.run} run -d --name afs-worker --restart unless-stopped`,
    `  -v ${e.socket}:/var/run/docker.sock`,
    '  -v afs-worker:/data',
    `  -e AFS_SERVER_URL=${facts.url}`,
    `  -e AFS_REGISTRATION_TOKEN=${token}`,
    ...(facts.fingerprint ? [`  -e AFS_SERVER_FINGERPRINT=${facts.fingerprint}`] : []),
    `  ${IMAGE}:${facts.version ?? 'latest'} worker`,
  ].join(' \\\n');
}

/**
 * The registration token, shown this once inside the command that starts the worker. It lives
 * only in this dialog's state: closing the dialog drops it, and nothing keeps it.
 */
function TokenDialog({
  made,
  serverVersion,
  onClose,
}: {
  made: WorkerRegistration;
  serverVersion?: string | undefined;
  onClose(): void;
}) {
  const facts = { ...useServerFacts(serverVersion), ...made.server };
  const [engine, setEngine] = useState<Engine>('docker');
  const [copied, setCopied] = useState<'copied' | 'select'>();
  const code = useRef<HTMLElement>(null);
  const copyButton = useRef<HTMLButtonElement>(null);
  const w = made.worker;
  const command = commandOf(engine, facts, made.registration.token);
  // The dialog's showModal put the focus on its first control; what to do next is copy.
  useEffect(() => copyButton.current?.focus({ preventScroll: true }), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied('copied');
    } catch {
      // No clipboard (plain HTTP, an untrusted certificate): the command is selected instead.
      const range = code.current && document.createRange?.();
      if (code.current && range) {
        range.selectNodeContents(code.current);
        window.getSelection()?.removeAllRanges();
        window.getSelection()?.addRange(range);
      }
      setCopied('select');
    }
    setTimeout(() => setCopied(undefined), 4000);
  };
  // AFS-348: the address the worker calls, and the one runs call for the collection (the server's
  // AFS_RUN_URL when set), not necessarily the browser's.
  const host = hostOf(facts.url);
  const runUrl = made.server?.runUrl ?? facts.url;
  return (
    <Dialog label={`${w.name} is registered`} onClose={onClose} className="wk-token">
      <h2>{w.name} is registered: start it within 1 hour</h2>
      <p className="muted wk-summary">
        Tags {w.tags.length ? w.tags.join(', ') : 'none'} · workspaces {workspacesOf(w)} ·{' '}
        {plural(w.slots, 'job')} at once. The token below works once and is shown only now.
      </p>
      <fieldset className="wk-engines">
        <legend className="sr-only">Container engine</legend>
        {(Object.keys(ENGINES) as Engine[]).map((k) => (
          <label key={k} className={`chip${engine === k ? ' on' : ''}`}>
            <input
              type="radio"
              name="engine"
              checked={engine === k}
              onChange={() => setEngine(k)}
            />
            {ENGINES[k].label}
          </label>
        ))}
      </fieldset>
      <pre className="wk-command">
        <code ref={code}>{command}</code>
      </pre>
      <div className="wk-copy">
        <button type="button" ref={copyButton} onClick={() => void copy()}>
          {copied === 'copied'
            ? 'Copied'
            : copied === 'select'
              ? 'Selected: press Ctrl+C'
              : 'Copy command'}
        </button>
        <span className="sr-only" aria-live="polite">
          {copied === 'copied' ? 'Copied' : copied === 'select' ? 'Selected: press Ctrl+C' : ''}
        </span>
        <span className="muted">
          {facts.fingerprint
            ? "The fingerprint pins this server's self-signed certificate, so the worker needs no CA file."
            : "The worker checks the server's certificate against its system's CAs (or AFS_CA_FILE)."}
        </span>
      </div>
      <h3 className="wk-sub">What the worker needs</h3>
      <ul className="wk-needs">
        <li>
          {ENGINES[engine].label}, and outgoing HTTPS to {host} and to its images' registry.
        </li>
        <li>Reach to the devices its runs touch. Nothing needs to reach the worker.</li>
        <li>
          Runs that use the Ansible collection call <code>{runUrl}</code> from the worker's network.
        </li>
      </ul>
      <p className="wk-info">
        The worker shows as <b>waiting to start</b> until it calls in. After an hour the token stops
        working; press <b>New token</b> on its page.
      </p>
      <div className="actions wk-actions">
        <button type="button" className="primary" onClick={onClose}>
          Done
        </button>
      </div>
    </Dialog>
  );
}

/** Revoke asks first, with what the worker holds: those runs never report again. */
/** AFS-338: "Edge baseline (network) names only dc-east-1, and has no last resort." */
function onlyHereWords(w: WorkerInfo, configs: WorkerJobs['operations']): string | undefined {
  const only = (configs ?? []).filter((c) => c.only);
  if (!only.length) return undefined;
  const names = only.map((c) => `${c.name} (${c.project})`);
  const list =
    names.length > 3
      ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`
      : names.join(', ');
  return `${list} ${only.length === 1 ? 'names' : 'name'} only ${w.name}, with no last resort: ${only.length === 1 ? 'its' : 'their'} runs will wait until it is back.`;
}

function RevokeDialog({
  worker,
  configs,
  onClose,
}: {
  worker: WorkerInfo;
  configs?: WorkerJobs['operations'];
  onClose(revoked?: WorkerInfo): void;
}) {
  const preview = useLoad(() => workersApi.revoke(worker.id, true), [worker.id]);
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  // Cancel first, as every question that loses something has it (confirm.ts).
  useEffect(() => cancel.current?.focus({ preventScroll: true }), []);
  const runs = preview.data?.runs ?? [];
  // AFS-338: a started run is lost; one it claimed and had not started goes back to the queue.
  const lost = runs.filter((r) => r.started !== false);
  const back = runs.filter((r) => r.started === false);
  const onlyHere = onlyHereWords(worker, configs);
  const send = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setProblem(undefined);
    try {
      onClose((await workersApi.revoke(worker.id)).worker);
    } catch (err) {
      setProblem(messageOf(err));
      setBusy(false);
    }
  };
  return (
    <Dialog label={`Revoke ${worker.name}`} onClose={() => onClose()}>
      <form onSubmit={send}>
        <h2>Revoke {worker.name}?</h2>
        <p>
          Its token stops working at once, so it can send nothing more, not even a late report. To
          use the machine again, register a new worker.
        </p>
        <Loading state={preview} />
        {preview.data && !!lost.length && (
          <>
            <p>
              {plural(lost.length, 'run')} it started {lost.length === 1 ? 'becomes' : 'become'}{' '}
              lost now; what the worker still holds of {lost.length === 1 ? 'it' : 'them'} will
              never arrive:
            </p>
            <ul className="wk-runs" data-revoke-lost>
              {lost.map((r) => (
                <li key={r.id}>
                  <Link to={`/runs/${r.id}`}>#{r.number}</Link> {r.flow}
                </li>
              ))}
            </ul>
          </>
        )}
        {preview.data && !!back.length && (
          <>
            <p>
              {plural(back.length, 'run')} it took and had not started{' '}
              {back.length === 1 ? 'goes' : 'go'} back to the queue for another worker:
            </p>
            <ul className="wk-runs" data-revoke-requeued>
              {back.map((r) => (
                <li key={r.id}>
                  <Link to={`/runs/${r.id}`}>#{r.number}</Link> {r.flow}
                </li>
              ))}
            </ul>
          </>
        )}
        {preview.data && !runs.length && <p className="muted">It holds no run now.</p>}
        {onlyHere && <p className="notice warn">{onlyHere}</p>}
        {problem && (
          <p className="notice error" role="alert">
            {problem}
          </p>
        )}
        <div className="actions confirm-actions">
          <button type="submit" className="danger" disabled={busy || !preview.data}>
            {busy ? 'Working…' : 'Revoke'}
          </button>
          <button type="button" ref={cancel} onClick={() => onClose()} disabled={busy}>
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  );
}

const gb = (mb: number) =>
  mb >= 1024 ? `${(mb / 1024).toFixed(mb >= 10_240 ? 0 : 1)} GB` : `${mb} MB`;

export function WorkerPage({ id }: { id: string }) {
  const load = useLoad(() => workersApi.get(id), [id]);
  useRefresh(load.poll, 15_000);
  const meta = useLoad(() => api.meta(), []);
  // AFS-338: its runs now and its last ones, read again as often as the worker.
  const jobs = useLoad(() => workersApi.jobs(id), [id]);
  useRefresh(jobs.poll, 15_000);
  const [worker, setWorker] = useState<WorkerInfo>();
  useEffect(() => setWorker(load.data), [load.data]);
  const [editing, setEditing] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [made, setMade] = useState<WorkerRegistration>();
  const [said, setSaid] = useState<{ ok: boolean; text: string }>();
  const [busy, setBusy] = useState(false);
  const note = useRef<HTMLParagraphElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const land = useFocusLanding();
  const w = worker;
  const serverVersion = meta.data?.version;

  const readAgain = useReadAgain();
  /** One button's call: the page shows the worker it answers, and says what happened. */
  const act = async (
    doing: () => Promise<WorkerInfo | undefined>,
    words: (w: WorkerInfo) => string,
  ) => {
    setBusy(true);
    setSaid(undefined);
    try {
      const after = await doing();
      if (after) {
        setWorker(after);
        setSaid({ ok: true, text: words(after) });
      }
    } catch (e) {
      setSaid({ ok: false, text: messageOf(e) });
      if (w && answerLost(e))
        void readAgain(() => workersApi.get(w.id)).then((now) => {
          if (!now) return;
          setWorker(now);
          setSaid({ ok: true, text: 'The server answers again: this is how the worker is now.' });
        });
    } finally {
      setBusy(false);
      land(() => note.current);
    }
  };

  const actions: ReactNode[] = [];
  // AFS-338 (ADR-0041 §1.6): the built-in worker's switch is a setting; the page sets it there,
  // and says so when the environment sets it (the environment wins, ADR-0041 §4).
  if (w?.builtIn)
    actions.push(
      <button
        key="switch"
        type="button"
        disabled={busy}
        onClick={async () => {
          if (
            !w.off &&
            !(await ask(
              'Turn the built-in worker off? The server takes no new job itself: runs aimed at it wait for other workers, or move to their fallbacks. Running ones end as they would.',
              { yes: 'Turn off' },
            ))
          )
            return;
          await act(
            async () => {
              await api.saveSettings({ AFS_BUILTIN_WORKER: w.off ? 'on' : 'off' });
              return workersApi.get(w.id);
            },
            (x) =>
              x.off
                ? 'The built-in worker takes no new job.'
                : 'The built-in worker takes jobs again.',
          );
        }}
      >
        {w.off ? 'Turn on' : 'Turn off'}
      </button>,
    );
  if (w && !w.builtIn) {
    const live = w.state !== 'revoked';
    if (live && !editing)
      actions.push(
        <button key="edit" type="button" ref={editButton} onClick={() => setEditing(true)}>
          Edit…
        </button>,
      );
    if (w.state === 'waiting')
      actions.push(
        <button
          key="token"
          type="button"
          disabled={busy}
          onClick={async () => {
            try {
              setMade(await workersApi.newRegistration(w.id));
            } catch (e) {
              setSaid({ ok: false, text: messageOf(e) });
              land(() => note.current);
            }
          }}
        >
          New token
        </button>,
      );
    else if (live) {
      actions.push(
        w.draining ? (
          <button
            key="resume"
            type="button"
            disabled={busy}
            onClick={() =>
              act(
                () => workersApi.resume(w.id),
                (x) => `${x.name} takes jobs again.`,
              )
            }
          >
            Resume
          </button>
        ) : (
          <button
            key="drain"
            type="button"
            disabled={busy}
            onClick={async () => {
              // AFS-338 (ADR-0041 §2): draining the one place of a configuration says so first.
              const onlyHere = onlyHereWords(w, jobs.data?.operations);
              if (onlyHere && !(await ask(`Drain ${w.name}? ${onlyHere}`, { yes: 'Drain' })))
                return;
              await act(
                () => workersApi.drain(w.id),
                (x) =>
                  `${x.name} takes no new job${x.used ? ' and ends the ones it has' : ''}; Resume undoes it.`,
              );
            }}
          >
            Drain
          </button>
        ),
        <button
          key="rotate"
          type="button"
          disabled={busy || w.rotationDue}
          title={w.rotationDue ? 'A new token waits for its next heartbeat' : undefined}
          onClick={async () => {
            if (
              !(await ask(
                `Give ${w.name} a new token? It gets it with its next heartbeat; the old one keeps working 10 minutes more.`,
                { yes: 'Rotate token' },
              ))
            )
              return;
            await act(
              () => workersApi.rotate(w.id),
              (x) => `${x.name} gets a new token with its next heartbeat.`,
            );
          }}
        >
          Rotate token
        </button>,
        <button
          key="revoke"
          type="button"
          className="danger"
          disabled={busy}
          onClick={() => setRevoking(true)}
        >
          Revoke…
        </button>,
      );
    }
    if (['waiting', 'drained', 'revoked'].includes(w.state))
      actions.push(
        <button
          key="remove"
          type="button"
          className="danger"
          disabled={busy}
          onClick={async () => {
            if (
              !(await ask(
                `Remove ${w.name}? It leaves the list; runs it ran keep its name.${w.state === 'revoked' ? '' : ' Its token stops working.'}`,
                { yes: 'Remove', danger: true },
              ))
            )
              return;
            setBusy(true);
            try {
              await workersApi.remove(w.id);
              navigate('/admin/workers', { note: `Removed ${w.name}.` });
            } catch (e) {
              setSaid({ ok: false, text: messageOf(e) });
              setBusy(false);
              land(() => note.current);
            }
          }}
        >
          Remove
        </button>,
      );
  }

  return (
    <>
      <Breadcrumb>
        <Link to="/admin/workers">Workers</Link> /{' '}
        <span aria-current="page">{w?.name ?? 'worker'}</span>
      </Breadcrumb>
      <Loading state={load} />
      {w && (
        <>
          <PageHead title={w.name} help="workers.md">
            {actions}
          </PageHead>
          <p className="statusline wk-status">
            <State worker={w} serverVersion={serverVersion} lines={false} />
            {w.builtIn && <span className="badge wk-built-in">built in</span>}
            {stateOf(w, serverVersion).more && <span>{stateOf(w, serverVersion).more}</span>}
          </p>
          {said && (
            <p
              className={`notice ${said.ok ? 'ok' : 'error'}`}
              role={said.ok ? 'status' : 'alert'}
              ref={note}
              tabIndex={-1}
            >
              {said.text}
            </p>
          )}
          {w.builtIn && (
            <p className="notice wk-note">
              The server's own executor. Its slots are the most runs at once (
              <code>AFS_MAX_RUNS</code>), its tags are <code>AFS_BUILTIN_WORKER_TAGS</code>, and{' '}
              <code>AFS_BUILTIN_WORKER</code> turns it {w.off ? 'on again' : 'off'} (
              <Link to="/admin/settings#workers-and-queue">Settings</Link>).{' '}
              {w.off
                ? 'Turned off, it takes no job: runs aimed at it wait or move to their fallbacks.'
                : 'Turned off, it takes no new job and ends the ones it has.'}
            </p>
          )}
          {editing && (
            <section className="panel" aria-labelledby="wk-edit">
              <h2 id="wk-edit">Edit {w.name}</h2>
              <EditForm
                worker={w}
                onDone={(after) => {
                  setEditing(false);
                  if (after) {
                    setWorker(after);
                    setSaid({ ok: true, text: `Saved ${after.name}.` });
                    land(() => note.current);
                  } else land(() => editButton.current);
                }}
              />
            </section>
          )}
          <div className="wk-columns">
            <section className="panel wk-details" aria-labelledby="wk-details">
              <h2 id="wk-details">Details</h2>
              <Details worker={w} serverVersion={serverVersion} configs={jobs.data?.operations} />
            </section>
            {!w.builtIn && (
              <section className="panel wk-images" aria-labelledby="wk-images">
                <h2 id="wk-images">Images here</h2>
                {/* AFS-338: repositories are fetched by commit and kept, oldest out. */}
                {w.health && (
                  <p className="muted wk-cache" data-snapshot-cache>
                    Snapshot cache {mbOf(w.health.cacheMb)} of {mbOf(w.health.cacheMaxMb)}.
                  </p>
                )}
                {w.images?.length ? (
                  <ul>
                    {w.images.map((i) => (
                      <li key={`${i.name}@${i.digest ?? ''}`}>
                        <code>{i.name}</code>
                        {i.digest && <div className="muted wk-digest">{i.digest}</div>}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted">
                    {w.state === 'waiting'
                      ? 'It says what it holds once it starts.'
                      : 'None yet: it pulls an image for its first job that needs it.'}
                  </p>
                )}
              </section>
            )}
          </div>
          <Jobs
            worker={w}
            jobs={jobs.data}
            onStopped={(text) => {
              setSaid({ ok: true, text });
              jobs.reload();
              land(() => note.current);
            }}
            onProblem={(text) => {
              setSaid({ ok: false, text });
              land(() => note.current);
            }}
          />
          {revoking && (
            <RevokeDialog
              worker={w}
              configs={jobs.data?.operations}
              onClose={(after) => {
                setRevoking(false);
                if (after) {
                  setWorker(after);
                  setSaid({ ok: true, text: `Revoked ${after.name}: its token no longer works.` });
                  land(() => note.current);
                }
              }}
            />
          )}
          {made && (
            <TokenDialog
              made={made}
              serverVersion={serverVersion}
              onClose={() => {
                setMade(undefined);
                load.reload();
              }}
            />
          )}
        </>
      )}
    </>
  );
}

const mbOf = (mb: number) => (mb >= 1024 ? gb(mb) : `${mb} MB`);

/**
 * AFS-338 (mock-up `worker`): the runs a worker holds now, each with Stop (the run's own Stop:
 * a remote worker stops it when the command reaches it), and the last runs it ended.
 */
function Jobs({
  worker: w,
  jobs,
  onStopped,
  onProblem,
}: {
  worker: WorkerInfo;
  jobs?: WorkerJobs;
  onStopped(text: string): void;
  onProblem(text: string): void;
}) {
  const [stopping, setStopping] = useState<string>();
  if (!jobs) return null;
  const stop = async (r: WorkerJobRow) => {
    const real = r.mode === 'real';
    const check = r.kind === 'scenarios';
    const named = check ? `the scenario check of ${r.flow}` : `run #${r.number}`;
    const question = check
      ? `Stop the scenario check of ${r.flow}?`
      : real
        ? `Stop real run #${r.number} of ${r.flow}? ${r.preparing ? 'It has not started: it will not run.' : `The step in progress is cut off on ${w.name}, and its hosts go no further.`}`
        : `Stop run #${r.number} of ${r.flow}?`;
    if (!(await ask(question, { yes: 'Stop', danger: real }))) return;
    setStopping(r.id);
    try {
      await api.cancelRun(r.id);
      onStopped(
        w.builtIn || r.preparing
          ? `Asked ${named} to stop.`
          : `Asked ${named} to stop: ${w.name} stops it when the request reaches it.`,
      );
    } catch (e) {
      onProblem(messageOf(e));
    } finally {
      setStopping(undefined);
    }
  };
  return (
    <>
      <section className="panel wk-jobs" aria-labelledby="wk-running">
        <h2 id="wk-running">Running now</h2>
        <p className="muted small">
          {w.builtIn
            ? 'Runs the server runs itself.'
            : 'It takes a job only with a free slot: no job waits on the worker.'}
        </p>
        {jobs.running.length ? (
          <ul className="wk-job-list" data-running>
            {jobs.running.map((r) => (
              <li key={r.id} data-run={r.kind === 'scenarios' ? 'scenarios' : r.number}>
                <JobName job={r} />
                <span className="muted">{jobWhere(r)}</span>
                {(r.startedAt ?? r.claimedAt) && (
                  <span className="muted">
                    since <Time at={(r.startedAt ?? r.claimedAt) as string} />
                  </span>
                )}
                <button
                  type="button"
                  className="small"
                  disabled={stopping === r.id}
                  onClick={() => stop(r)}
                >
                  {stopping === r.id ? 'Stopping…' : 'Stop'}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">No run now.</p>
        )}
      </section>
      <section className="panel wk-jobs" aria-labelledby="wk-recent">
        <h2 id="wk-recent">Recent jobs</h2>
        {jobs.recent.length ? (
          <ul className="wk-job-list" data-recent>
            {jobs.recent.map((r) => (
              <li key={r.id} data-run={r.kind === 'scenarios' ? 'scenarios' : r.number}>
                <JobName job={r} />
                <RunWords state={r.state} />
                {r.endedAt && (
                  <span className="muted">
                    <Time at={r.endedAt} />
                  </span>
                )}
                {r.lateReport && <span className="muted">it reported after the run was lost</span>}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">None yet.</p>
        )}
      </section>
    </>
  );
}

/**
 * A job as people know it: a run by its number, a scenario check (AFS-360, R1E5-8) by what it is.
 * A check has no run number and no run page; the flow's Scenarios show its verdict.
 */
function JobName({ job: r }: { job: WorkerJobRow }) {
  if (r.kind === 'scenarios')
    return (
      <>
        <span className="badge">scenario check</span> <span className="wk-job-flow">{r.flow}</span>
      </>
    );
  return (
    <>
      <Link to={`/runs/${r.id}`}>#{r.number}</Link> <ModeBadge mode={r.mode} />{' '}
      <span className="wk-job-flow">{r.flow}</span>
    </>
  );
}

/** Where a running job is, in a few words. */
function jobWhere(r: WorkerJobRow): string {
  if (r.preparing) return 'preparing: fetching its files and image';
  if (r.outOfContactSince)
    return `out of contact since ${new Date(r.outOfContactSince).toLocaleTimeString()}`;
  if (r.pausedAt) return `paused at ${r.pausedAt}${r.debug ? ' (debug)' : ''}`;
  if (r.hosts)
    return `${plural(r.hosts, 'host')}${r.failedHosts ? `, ${r.failedHosts} failed` : ''}`;
  return 'running';
}

function Details({
  worker: w,
  serverVersion,
  configs,
}: {
  worker: WorkerInfo;
  serverVersion?: string;
  configs?: WorkerJobs['operations'];
}) {
  const rows: [string, ReactNode][] = [
    ['Tags', <Tags key="t" tags={w.tags} />],
    ['Workspaces', workspacesOf(w)],
    [
      'Slots',
      <>
        <Slots worker={w} />
        {working(w) ? ' in use' : ''}
      </>,
    ],
  ];
  if (w.version)
    rows.push([
      'Version',
      w.builtIn || w.version === serverVersion
        ? `${w.version}${w.builtIn ? '' : ", the server's"}`
        : `${w.version}; the server is ${serverVersion ?? 'another version'}`,
    ]);
  if (w.engine || w.os) rows.push(['Engine', [w.engine, w.os].filter(Boolean).join(' on ')]);
  if (w.address) rows.push(['Calls from', w.address]);
  if (!w.builtIn)
    rows.push([
      'Last heartbeat',
      w.lastSeenAt ? (
        <span key="seen" title={w.lastSeenAt}>
          {ago(w.lastSeenAt)}
        </span>
      ) : (
        'never'
      ),
    ]);
  if (w.state === 'waiting' && w.registrationExpiresAt)
    rows.push([
      'Registration',
      Date.parse(w.registrationExpiresAt) > Date.now() ? (
        <>
          works until <Time at={w.registrationExpiresAt} />
        </>
      ) : (
        'past its hour: press New token'
      ),
    ]);
  if (!w.builtIn)
    rows.push([
      'Registered',
      <>
        <Time at={w.createdAt} />
        {w.createdBy ? ` by ${w.createdBy}` : ''}
      </>,
    ]);
  if (w.tokenAt || w.rotationDue)
    rows.push([
      'Token',
      <>
        {w.tokenAt && (
          <>
            made <Time at={w.tokenAt} />
          </>
        )}
        {w.rotationDue ? `${w.tokenAt ? '; ' : ''}a new one waits for its next heartbeat` : ''}
      </>,
    ]);
  if (w.diskFreeMb !== undefined) rows.push(['Free disk', gb(w.diskFreeMb)]);
  // AFS-338: what it could not send yet (out of contact, or sending), in its spool.
  if (w.health)
    rows.push([
      'Unsent reports',
      <span key="spool" data-unsent>
        {w.health.unsent ? plural(w.health.unsent, 'run') : 'none'} (spool {mbOf(w.health.spoolMb)}{' '}
        of {mbOf(w.health.spoolMaxMb)})
      </span>,
    ]);
  if (configs?.length)
    rows.push([
      'Named by',
      <span key="configs" data-named-by>
        {configs.map((c, i) => (
          <span key={c.id}>
            {i ? ', ' : ''}
            {c.name}{' '}
            <span className="muted">
              ({c.project}
              {c.only ? ', its only place' : ''})
            </span>
          </span>
        ))}
      </span>,
    ]);
  return (
    <dl className="facts wk-facts">
      {rows.map(([k, v]) => (
        <div key={k} className="fact">
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function EditForm({ worker, onDone }: { worker: WorkerInfo; onDone(after?: WorkerInfo): void }) {
  const [draft, setDraft] = useState(draftOf(worker));
  const [opened] = useState(() => ({
    name: worker.name,
    tags: worker.tags,
    workspaces: worker.allWorkspaces ? 'all' : worker.workspaces.map((s) => s.id),
    slots: worker.slots,
  }));
  const spaces = useLoad(() => api.workspaces().catch(() => []), []);
  const changed = useChangedSince({
    body: () => ({ ...inputOf(draft) }),
    opened,
    was: opened,
    send: (b) => workersApi.change(worker.id, b),
    done: (after) => onDone(after),
    drop: async () => onDone(await workersApi.get(worker.id)),
    labels: { name: 'Name', tags: 'Tags', workspaces: 'Workspaces', slots: 'Slots' },
    words: (field, value) =>
      field !== 'workspaces'
        ? undefined
        : Array.isArray(value)
          ? value.map((id) => spaces.data?.find((s) => s.id === id)?.name ?? id).join(', ')
          : 'all',
  });
  return (
    <Form submit="Save" onCancel={() => onDone()} open onSubmit={changed.save}>
      <WorkerFields draft={draft} set={setDraft} />
      {changed.notice}
    </Form>
  );
}
