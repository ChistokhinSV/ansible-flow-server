// Execution environments on the pages (AFS-32): a workspace's list, and an environment's page with
// what a launch gets now, what that image holds, its spec (collections with a version, a range or
// latest; pip and Debian packages; certificates), Build, the builds with their logs (followed while
// one goes), the ansible-builder file, and Delete. rw on the workspace changes and builds; ro reads.
import { type InputHTMLAttributes, useCallback, useEffect, useId, useRef, useState } from 'react';
import { collectionProblem } from '../server/environments/collections';
import {
  ApiError,
  answerLost,
  api,
  type Environment,
  type EnvironmentBuild,
  type EnvironmentSpec,
  type ServerDefault,
} from './api';
import { ask } from './confirm';
import { isRefusal } from './refused';
import { Link, navigate } from './router';
import {
  Breadcrumb,
  Field,
  Fold,
  Form,
  Icon,
  Labelled,
  Loading,
  messageOf,
  PageHead,
  refuse,
  Scroll,
  Time,
  useFieldProblem,
  useLoad,
  WorkspaceName,
} from './ui';

const STATE_TONE: Record<string, string> = {
  done: 'ok',
  failed: 'bad',
  building: 'busy',
  queued: 'busy',
};
const STATE_LABEL: Record<string, string> = {
  done: 'built',
  failed: 'failed',
  building: 'building',
  queued: 'waiting',
};
export const environmentAddress = (workspace: string, id: string) =>
  `/w/${encodeURIComponent(workspace)}/environments/${encodeURIComponent(id)}`;

function BuildBadge({ build, pull = false }: { build?: EnvironmentBuild; pull?: boolean }) {
  if (!build) return <span className="badge">{pull ? 'not pulled' : 'not built'}</span>;
  // AFS-194: an image environment's builds are pulls.
  const label = pull ? PULL_LABEL[build.state] : undefined;
  return (
    <span className={`badge ${STATE_TONE[build.state] ?? ''}`}>
      {label ?? STATE_LABEL[build.state] ?? build.state}
    </span>
  );
}
const PULL_LABEL: Record<string, string> = { done: 'pulled', building: 'pulling' };

/**
 * AFS-163: the server's default image: what runs get when their operation names no
 * environment or image. An administrator picks an environment for it on that environment's page.
 */
function DefaultImage({ now, admin }: { now: ServerDefault; admin: boolean }) {
  const env = now.environment;
  return (
    <p className="muted" data-server-default>
      Default image: <code className="wrap">{now.image}</code>
      {env ? (
        <>
          {' '}
          from the environment{' '}
          {env.workspaceKey ? (
            <Link to={environmentAddress(env.workspaceKey, env.id)}>{env.name}</Link>
          ) : (
            env.name
          )}
          {now.why ? ` (${now.why}: AFS_EE_IMAGE is used until it has one)` : ''}.
        </>
      ) : (
        <>
          {' '}
          (AFS_EE_IMAGE).
          {admin ? " Open an environment to make it the server's default." : ''}
        </>
      )}
    </p>
  );
}

/** A workspace's environments, and a form to add one. */
export function WorkspaceEnvironments({
  workspace,
  mayManage,
  admin = false,
}: {
  workspace: string;
  mayManage: boolean;
  admin?: boolean;
}) {
  const list = useLoad(() => api.environments(workspace), [workspace]);
  const serverImage = useLoad(() => api.defaultEnvironment(), []);
  const [adding, setAdding] = useState(false);
  const [input, setInput] = useState({ name: '', kind: 'spec' as 'spec' | 'image', image: '' });
  const kindId = useId();
  if (list.error && !list.data) return null;
  return (
    <section className="panel" aria-labelledby="environments">
      <div className="panel-head">
        <h2 id="environments">Execution environments</h2>
        {/* AFS-388: one group, or the head's spread puts the link in the middle of the row. */}
        {(admin || (mayManage && !adding)) && (
          <p className="actions">
            {/* AFS-200: the fallback image, Galaxy and build timeout, for administrators. */}
            {admin && (
              <Link className="button" to="/admin/settings#environments">
                Environment settings
              </Link>
            )}
            {mayManage && !adding && (
              <button type="button" className="primary" onClick={() => setAdding(true)}>
                Add environment
              </button>
            )}
          </p>
        )}
      </div>
      {serverImage.data && <DefaultImage now={serverImage.data} admin={admin} />}
      {adding && (
        <Form
          submit="Add"
          onCancel={() => setAdding(false)}
          onSubmit={async () => {
            const made = await api.addEnvironment(workspace, {
              name: input.name.trim(),
              kind: input.kind,
              ...(input.kind === 'image' ? { image: input.image.trim() } : {}),
            });
            navigate(environmentAddress(workspace, made.id));
          }}
        >
          <Field
            label="Name"
            value={input.name}
            onChange={(e) => setInput({ ...input, name: e.target.value })}
            required
            pattern="[a-z0-9][a-z0-9._\-]{0,62}"
            hint="Lower-case letters, digits, dots, dashes: it is part of the image's name."
          />
          <div className="field">
            <label htmlFor={kindId}>Kind</label>
            <select
              id={kindId}
              value={input.kind}
              onChange={(e) => setInput({ ...input, kind: e.target.value as 'spec' | 'image' })}
            >
              <option value="spec">built here from a spec</option>
              <option value="image">an image that exists already</option>
            </select>
          </div>
          {input.kind === 'image' && (
            <Field
              label="Image"
              value={input.image}
              onChange={(e) => setInput({ ...input, image: e.target.value })}
              required
              spellCheck={false}
              placeholder="registry.example.net/ee/network:2.19"
            />
          )}
        </Form>
      )}
      <Loading state={list} />
      {list.data?.length === 0 && (
        <p className="empty">No environment yet: runs use the server's default image.</p>
      )}
      {!!list.data?.length && (
        <Scroll>
          <table>
            <thead>
              <tr>
                <th scope="col">Environment</th>
                <th scope="col">Image runs get</th>
                <th scope="col">Newest build</th>
                <th scope="col">Used by</th>
              </tr>
            </thead>
            <tbody>
              {list.data.map((e) => (
                <tr key={e.id}>
                  <td>
                    <Link to={environmentAddress(workspace, e.id)}>{e.name}</Link>
                    {serverImage.data?.environment?.id === e.id && (
                      <>
                        {' '}
                        <span className="badge ok">server's default</span>
                      </>
                    )}
                    <div className="muted">
                      {e.kind === 'spec'
                        ? `${e.spec?.collections.length ?? 0} collection${e.spec?.collections.length === 1 ? '' : 's'}`
                        : 'existing image'}
                    </div>
                  </td>
                  <td>
                    {e.current ? (
                      <code className="wrap">{e.current}</code>
                    ) : (
                      <span className="muted">none yet</span>
                    )}
                  </td>
                  <td>
                    <BuildBadge build={e.latest} pull={e.kind === 'image'} />
                  </td>
                  {/* AFS-153: one way of saying it in every row. */}
                  <td>
                    {e.usedBy ? `${e.usedBy} operation${e.usedBy === 1 ? '' : 's'}` : 'nothing'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroll>
      )}
    </section>
  );
}

const lines = (text: string) =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

/** What saving the spec form sends; also what the saved spec would send, to tell unsaved changes. */
function specBody(
  keep: number,
  spec: Omit<EnvironmentSpec, 'caCertificates'> & { caCertificates?: string },
  push: { registry?: string; registryCredential?: string },
) {
  // AFS-71: an empty registry is no push, and then no credential either.
  const registry = push.registry?.trim().toLowerCase() || null;
  return {
    keep,
    registry,
    registryCredential: (registry && push.registryCredential) || null,
    spec: {
      baseImage: spec.baseImage,
      ansibleCore: spec.ansibleCore,
      collections: spec.collections
        .filter((c) => c.name.trim())
        .map((c) => ({ name: c.name, version: c.version })),
      python: spec.python,
      system: spec.system,
      ...(spec.caCertificates?.trim() ? { caCertificates: spec.caCertificates } : {}),
    },
  };
}

/** Saves the spec form's changes; given to the page while there are unsaved ones (AFS-92). */
export type SaveSpec = () => Promise<Environment>;

/** AFS-140: a collection row's input, marked with the problem the form's refusal has about it. */
function RowInput(props: InputHTMLAttributes<HTMLInputElement> & { name: string }) {
  const problem = useFieldProblem(props.name);
  const id = useId();
  return (
    <span className="row-input">
      <input
        {...props}
        aria-invalid={problem ? true : undefined}
        aria-describedby={problem ? `${id}-problem` : undefined}
      />
      {problem && (
        <small id={`${id}-problem`} className="bad-text">
          {problem}
        </small>
      )}
    </span>
  );
}

/** AFS-140: the server's refusal about the collections as a whole, said above them. */
function CollectionsProblem() {
  const problem = useFieldProblem('collections');
  return problem ? <p className="bad-text">{problem}</p> : null;
}

/** AFS-161: the build button beside Save, in the spec form's action bar. */
interface SpecBuild {
  label: string;
  disabled: boolean;
  /** Builds the saved spec (the form saves its changes first). */
  run(): Promise<void>;
}

function SpecForm({
  env,
  onSaved,
  onDraft,
  build,
}: {
  env: Environment;
  onSaved(e: Environment): void;
  /** Told whether the form holds changes not saved, with how to save them. */
  onDraft(save: SaveSpec | undefined): void;
  build?: SpecBuild;
}) {
  const spec = env.spec as EnvironmentSpec;
  const [base, setBase] = useState(spec.baseImage);
  const [core, setCore] = useState(spec.ansibleCore);
  const [collections, setCollections] = useState(
    spec.collections.length ? spec.collections : [{ name: '', version: 'latest' }],
  );
  const [python, setPython] = useState(spec.python.join('\n'));
  const [system, setSystem] = useState(spec.system.join('\n'));
  const [ca, setCa] = useState(spec.caCertificates ?? '');
  const [keep, setKeep] = useState(env.keep);
  const [registry, setRegistry] = useState(env.registry ?? '');
  const [registryCredential, setRegistryCredential] = useState(env.registryCredential ?? '');
  const [saved, setSaved] = useState(false);
  const [more, setMore] = useState(!!spec.caCertificates);
  const [pushing, setPushing] = useState(!!env.registry);
  // AFS-71: the workspace's registry sign-ins a push may use (read once the fold is open).
  const signIns = useLoad(
    () =>
      pushing
        ? api.credentials(env.workspace).then((all) => all.filter((c) => c.kind === 'registry'))
        : Promise.resolve([]),
    [pushing, env.workspace],
  );
  // Set by the build button, which submits the form: the same checks, then the build.
  const building = useRef(false);
  const set = (i: number, part: 'name' | 'version', v: string) =>
    setCollections(collections.map((c, j) => (j === i ? { ...c, [part]: v } : c)));
  const body = specBody(
    keep,
    {
      baseImage: base,
      ansibleCore: core,
      collections,
      python: lines(python),
      system: lines(system),
      caCertificates: ca,
    },
    { registry, registryCredential },
  );
  const draft = JSON.stringify(body);
  const dirty = draft !== JSON.stringify(specBody(env.keep, spec, env));
  const save = async () => {
    const changed = await api.changeEnvironment(env.id, body);
    onSaved(changed);
    return changed;
  };
  // The page's Build button builds the saved spec; while the form differs it offers to save first.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `save` is new each render; `draft` says when it changes
  useEffect(() => onDraft(dirty ? save : undefined), [dirty, draft, onDraft]);
  return (
    <Form
      wide
      submit="Save the spec"
      quiet={!!build}
      more={
        build && (
          <button
            type="submit"
            className="primary"
            disabled={build.disabled}
            onClick={() => {
              // The submit reads it at once; a submit the browser's checks stopped leaves no mark.
              building.current = true;
              setTimeout(() => {
                building.current = false;
              });
            }}
          >
            {build.label}
          </button>
        )
      }
      onSubmit={async () => {
        const andBuild = building.current;
        building.current = false;
        setSaved(false);
        // AFS-140: a wrong row is said at its name or version, before the server is asked.
        const seen = new Set<string>();
        for (const [i, c] of collections.entries()) {
          if (!c.name.trim()) continue;
          const problem = collectionProblem(c, seen);
          if (problem) refuse(`collection-${problem.part}-${i}`, problem.message);
          seen.add(c.name);
        }
        if (andBuild && build) {
          if (dirty) await save();
          await build.run();
          return;
        }
        await save();
        setSaved(true);
      }}
    >
      <div className="pair">
        <Field
          label="ansible-core"
          name="ansibleCore"
          value={core}
          onChange={(e) => setCore(e.target.value)}
          required
          hint="2.19 is the newest 2.19.x; 2.19.3 exactly."
        />
        <Field
          label="Images kept"
          type="number"
          min={1}
          max={50}
          value={keep}
          onChange={(e) => setKeep(Number(e.target.value))}
          hint="Older builds' images are removed from the engine."
        />
      </div>
      {/* AFS-94: collections are a table (one line of headings, a row each), with what adds a row
          under it. */}
      <fieldset className="spec-collections">
        <legend>Collections</legend>
        <CollectionsProblem />
        {collections.length > 0 && (
          <div className="spec-rows">
            <div className="spec-row spec-head" aria-hidden="true">
              <span>Name</span>
              <span>Version</span>
              <span />
            </div>
            {collections.map((c, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity but their place
              <div key={i} className="spec-row">
                <RowInput
                  name={`collection-name-${i}`}
                  aria-label={`Collection ${i + 1}`}
                  value={c.name}
                  onChange={(e) => set(i, 'name', e.target.value)}
                  placeholder="cisco.ios"
                  spellCheck={false}
                />
                <RowInput
                  name={`collection-version-${i}`}
                  aria-label={`Version ${i + 1}`}
                  value={c.version}
                  onChange={(e) => set(i, 'version', e.target.value)}
                  placeholder="latest"
                  spellCheck={false}
                />
                <button
                  type="button"
                  className="link"
                  aria-label={`Remove collection ${i + 1}`}
                  onClick={() => setCollections(collections.filter((_, j) => j !== i))}
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
        )}
        <CollectionSearch
          added={collections.map((c) => c.name.trim())}
          onAdd={(name) =>
            setCollections((now) =>
              now.some((c) => c.name === name)
                ? now
                : [...now.filter((c) => c.name.trim()), { name, version: 'latest' }],
            )
          }
          onBlank={() => setCollections([...collections, { name: '', version: 'latest' }])}
        />
        <small className="muted">
          A version (11.6.0), a range as requirements.yml writes it (&gt;=11.0.0,&lt;12), or latest:
          settled at each build.
        </small>
      </fieldset>
      <div className="pair">
        <Labelled
          label="Python packages"
          name="python"
          hint="One per line, as pip reads them: a name and versions."
        >
          {(props) => (
            <textarea
              {...props}
              name="python"
              rows={4}
              className="mono"
              value={python}
              onChange={(e) => setPython(e.target.value)}
              spellCheck={false}
              placeholder="netaddr>=1.3"
            />
          )}
        </Labelled>
        <Labelled label="Debian packages" name="system" hint="One per line, as apt names them.">
          {(props) => (
            <textarea
              {...props}
              name="system"
              rows={4}
              className="mono"
              value={system}
              onChange={(e) => setSystem(e.target.value)}
              spellCheck={false}
              placeholder="iputils-ping"
            />
          )}
        </Labelled>
      </div>
      {/* Rarely changed: folded until asked for, open when certificates are set. */}
      <Fold summary="Base image and certificate authorities" open={more} onToggle={setMore}>
        <div className="form wide">
          <Field
            label="Base image"
            name="baseImage"
            value={base}
            onChange={(e) => setBase(e.target.value)}
            required
            spellCheck={false}
            hint="A Debian-based Python image; the default is the one afd-ee uses."
          />
          <Labelled
            label="Extra certificate authorities"
            name="caCertificates"
            hint="PEM. Trusted in the image: by pip, ansible-galaxy and the hosts runs reach."
          >
            {(props) => (
              <textarea
                {...props}
                name="caCertificates"
                rows={4}
                className="mono"
                value={ca}
                onChange={(e) => setCa(e.target.value)}
                spellCheck={false}
                placeholder="-----BEGIN CERTIFICATE-----"
              />
            )}
          </Labelled>
        </div>
      </Fold>
      {/* AFS-71: so remote workers and AWX can pull what is built here. */}
      <Fold summary="Push to a registry" open={pushing} onToggle={setPushing}>
        <div className="form wide">
          <Field
            label="Registry"
            name="registry"
            value={registry}
            onChange={(e) => setRegistry(e.target.value.toLowerCase())}
            maxLength={200}
            spellCheck={false}
            placeholder="registry.example.com/net"
            hint="Each good build is pushed there as <registry>/<workspace>-<environment>:<hash>, and launches get that name. Empty: not pushed."
          />
          <Labelled
            label="Sign in with"
            name="registryCredential"
            hint="A registry credential of the workspace for that host. None: the push signs in as no one."
          >
            {(props) => (
              <select
                {...props}
                name="registryCredential"
                value={registryCredential}
                onChange={(e) => setRegistryCredential(e.target.value)}
              >
                <option value="">none</option>
                {(signIns.data ?? []).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                    {c.fields.host ? ` (${c.fields.host})` : ''}
                  </option>
                ))}
                {/* One the list does not have (no access to read it) stays chosen. */}
                {registryCredential &&
                  signIns.data &&
                  !signIns.data.some((c) => c.id === registryCredential) && (
                    <option value={registryCredential}>the credential chosen before</option>
                  )}
              </select>
            )}
          </Labelled>
        </div>
      </Fold>
      {saved && (
        <p className="notice ok" role="status">
          Saved. Build to make an image from it.
        </p>
      )}
    </Form>
  );
}

function Builds({
  env,
  builds,
  poll,
}: {
  env: Environment;
  builds: EnvironmentBuild[];
  poll(): void;
}) {
  const [open, setOpen] = useState<string>();
  const [log, setLog] = useState('');
  const going = builds.some((b) => b.state === 'queued' || b.state === 'building');
  // While a build goes, its state and log are looked at again every few seconds.
  useEffect(() => {
    if (!going) return;
    const timer = setInterval(poll, 3000);
    return () => clearInterval(timer);
  }, [going, poll]);
  useEffect(() => {
    if (!open) return;
    let current = true;
    const read = () =>
      api.buildLog(env.id, open).then(
        (t) => current && setLog(t),
        (e) => e instanceof ApiError && isRefusal(e.status) && clearInterval(timer),
      );
    const timer = going ? setInterval(read, 3000) : undefined;
    void read();
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [open, going, env.id]);
  const pull = env.kind === 'image';
  if (!builds.length) return <p className="empty">{pull ? 'Not pulled yet.' : 'Not built yet.'}</p>;
  return (
    <>
      <Scroll>
        <table>
          <thead>
            <tr>
              <th scope="col">{pull ? 'Pull' : 'Build'}</th>
              <th scope="col">State</th>
              <th scope="col">Image</th>
              <th scope="col">By</th>
              <th scope="col">
                <span className="sr-only">Log</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {builds.map((b) => (
              <tr key={b.id}>
                <td>
                  {b.number}
                  <div className="muted">
                    <Time at={b.createdAt} />
                  </div>
                </td>
                <td>
                  <BuildBadge build={b} pull={pull} />
                  {b.pruned && <div className="muted">image removed</div>}
                  {/* AFS-312: a sentence, as the banner says it. */}
                  {b.error && (
                    <div className="bad-text">
                      {/[.!?…]$/.test(b.error) ? b.error : `${b.error}.`}
                    </div>
                  )}
                </td>
                <td>
                  {b.image ? <code className="wrap">{b.image}</code> : ''}
                  {/* AFS-71: the name it was pushed as, which launches get. */}
                  {b.pushedImage && (
                    <div className="muted">
                      pushed as <code className="wrap">{b.pushedImage}</code>
                      {b.pushedDigest && (
                        <>
                          {' '}
                          <code className="wrap" title={b.pushedDigest}>
                            {b.pushedDigest.slice(0, 19)}
                          </code>
                        </>
                      )}
                    </div>
                  )}
                  {b.pushError && (
                    <div className="bad-text">
                      {b.pushError.replace(/\.$/, '')}. Runs on this server use the local image.
                    </div>
                  )}
                </td>
                <td>{b.by}</td>
                <td>
                  <button
                    type="button"
                    aria-expanded={open === b.id}
                    onClick={() => setOpen(open === b.id ? undefined : b.id)}
                  >
                    {open === b.id ? 'Hide log' : 'Log'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Scroll>
      {open && (
        <>
          <h3>
            Log of {pull ? 'pull' : 'build'} {builds.find((b) => b.id === open)?.number}
          </h3>
          <pre className="log">{log || '(nothing yet)'}</pre>
        </>
      )}
    </>
  );
}

/**
 * The newest build's outcome under the page's title, so the Build button coming back after a build
 * does not read as "nothing happened" (AFS-91): built and in use, failed (and what runs get
 * meanwhile), still going, or not built; and what building again would change.
 */
function BuildStatus({
  env,
  newest,
  had,
}: {
  env: Environment;
  newest?: EnvironmentBuild;
  /** One was done before: what runs get meanwhile. */
  had: boolean;
}) {
  if (!newest)
    return (
      <p className="notice" role="status">
        {env.kind === 'image'
          ? 'Not pulled here yet: a run pulls the image when it starts. Pull and read it to check it first.'
          : 'Not built yet: runs cannot use this environment until a build is done.'}
      </p>
    );
  // `latest`, a range or `2.19` may settle on newer versions at the next build; exact ones do not.
  const exact = (v: string) => /^(==)?\d+\.\d+\.\d+$/.test(v.trim());
  const floating =
    env.kind === 'spec' &&
    !!env.spec &&
    (!exact(env.spec.ansibleCore) || env.spec.collections.some((c) => !exact(c.version)));
  const changed = env.kind === 'spec' && env.updatedAt > newest.createdAt;
  // AFS-194: an image environment's builds are pulls, and are called so.
  const pull = env.kind === 'image';
  const Word = pull ? 'Pull' : 'Build';
  if (newest.state === 'queued' || newest.state === 'building')
    return (
      <p className="notice" role="status">
        {Word} {newest.number} is{' '}
        {newest.state === 'queued' ? 'waiting to start' : pull ? 'pulling' : 'building'}
        {newest.startedAt && (
          <>
            {' '}
            (started <Time at={newest.startedAt} />)
          </>
        )}
        . {/* AFS-575: an image named only is there without a pull: a run pulls it too. */}
        {pull && !had
          ? 'A run that starts before it is done pulls the image itself.'
          : `Runs get ${env.current ? 'the previous image' : 'no image'} until it is done.`}
      </p>
    );
  if (newest.state === 'failed')
    return (
      <p className="notice error" role="status">
        {Word} {newest.number} failed <Time at={newest.endedAt ?? newest.createdAt} />
        {newest.error ? `: ${newest.error}` : ''}.{' '}
        {pull && !had
          ? 'A run pulls the image itself when it starts: it can fail the same way.'
          : env.current
            ? `Runs still get the image of an earlier ${pull ? 'pull' : 'build'}.`
            : 'Runs get no image yet.'}
      </p>
    );
  return (
    <p className={`notice ${changed ? 'warn' : 'ok'}`} role="status">
      {pull ? 'Pulled: pull' : 'Built: build'} {newest.number},{' '}
      <Time at={newest.endedAt ?? newest.createdAt} />
      {(newest.pushedImage ?? newest.image) === env.current ? ', is the image runs get now' : ''}.
      {newest.pushError
        ? ` ${newest.pushError.replace(/\.$/, '')}. Runs on this server use the local image.`
        : ''}
      {pull
        ? ''
        : changed
          ? ' The spec changed since: build again to apply.'
          : floating
            ? ' Building again takes the newest versions the spec allows.'
            : ''}
    </p>
  );
}

export function EnvironmentPage({
  workspace,
  id,
  admin = false,
}: {
  workspace: string;
  id: string;
  admin?: boolean;
}) {
  const space = useLoad(() => api.workspace(workspace), [workspace]);
  const serverImage = useLoad(() => api.defaultEnvironment(), []);
  const [defaultError, setDefaultError] = useState<string>();
  const load = useLoad(() => api.environment(id), [id]);
  const builds = useLoad(() => api.environmentBuilds(id), [id]);
  const [env, setEnv] = useState<Environment>();
  const [error, setError] = useState<string>();
  const [deleteError, setDeleteError] = useState<string>();
  useEffect(() => setEnv(load.data), [load.data]);
  const level = space.data?.level;
  const mayManage = level === 'admin' || level === 'rw';
  const reloadEnv = load.reload;
  const reloadBuilds = builds.reload;
  const reload = useCallback(() => {
    reloadEnv();
    reloadBuilds();
  }, [reloadEnv, reloadBuilds]);
  const pollEnv = load.poll;
  const pollBuilds = builds.poll;
  const poll = useCallback(() => {
    pollEnv();
    pollBuilds();
  }, [pollEnv, pollBuilds]);
  // Set while the spec form holds changes not saved: Build then saves them first.
  const [unsaved, setUnsaved] = useState<SaveSpec>();
  const onDraft = useCallback((save: SaveSpec | undefined) => setUnsaved(() => save), []);
  const crumbs = (
    <Breadcrumb>
      <Link to="/workspaces">Workspaces</Link> /{' '}
      <Link to={`/w/${workspace}`}>
        <WorkspaceName workspace={workspace} />
      </Link>{' '}
      / <span aria-current="page">{env?.name ?? 'environment'}</span>
    </Breadcrumb>
  );
  if (!env)
    return (
      <>
        {crumbs}
        <PageHead title="Execution environment" />
        <Loading state={load} />
      </>
    );
  const going = builds.data?.some((b) => b.state === 'queued' || b.state === 'building');
  const newest = builds.data?.reduce<EnvironmentBuild | undefined>(
    (a, b) => (!a || b.number > a.number ? b : a),
    undefined,
  );
  return (
    <>
      {crumbs}
      <PageHead
        help="environments.md"
        title={env.name}
        lead={env.kind === 'spec' ? 'Built here from its spec' : `The existing image ${env.image}`}
      >
        {/* AFS-161: a spec's build is in the spec's action bar, beside Save. */}
        {mayManage && env.kind === 'image' && (
          <button
            type="button"
            className="primary"
            disabled={going}
            onClick={async () => {
              setError(undefined);
              try {
                // A build takes the saved spec: changes still in the form are saved first.
                if (unsaved) await unsaved();
                await api.buildEnvironment(env.id);
                reload();
              } catch (e) {
                setError(messageOf(e));
              }
            }}
          >
            {going ? 'Pulling…' : newest ? 'Pull and read it again' : 'Pull and read it'}
          </button>
        )}
        {env.kind === 'spec' && (
          <a
            className="button"
            href={`/api/v2/environments/${encodeURIComponent(env.id)}/execution-environment.yml`}
            download
            onClick={async (e) => {
              // The file is made from the saved spec: changes still in the form are saved first.
              if (!unsaved) return;
              e.preventDefault();
              const link = e.currentTarget;
              setError(undefined);
              try {
                await unsaved();
                const again = document.createElement('a');
                again.href = link.href;
                again.download = 'execution-environment.yml';
                again.click();
              } catch (err) {
                setError(messageOf(err));
              }
            }}
          >
            {unsaved ? 'Save and get ansible-builder file' : 'ansible-builder file'}
          </a>
        )}
      </PageHead>
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      {unsaved && !going && (
        <p className="notice warn" role="status">
          The spec has changes that are not saved: Save and build (or Save and get ansible-builder
          file) saves them first.
        </p>
      )}
      {builds.data && (
        <BuildStatus env={env} newest={newest} had={builds.data.some((b) => b.state === 'done')} />
      )}
      <div className={env.kind === 'spec' ? 'env' : 'env one'}>
        <section className="panel env-now" aria-labelledby="now">
          <h2 id="now">What runs get now</h2>
          <dl className="facts">
            <dt>Image</dt>
            <dd>
              {env.current ? (
                <code className="wrap">{env.current}</code>
              ) : (
                <span className="muted">
                  {/* AFS-153: the action is the environment's own: an image is pulled. */}
                  none yet: {env.kind === 'spec' ? 'build it' : 'pull it'}
                </span>
              )}
            </dd>
            <dt>ansible-core</dt>
            <dd>{env.catalog?.ansibleCore ?? <span className="muted">not read yet</span>}</dd>
            <dt>Used by</dt>
            <dd data-used-by>
              {env.usedBy ? `${env.usedBy} operation${env.usedBy === 1 ? '' : 's'}` : 'nothing'}
              {/* AFS-305: named, so they can be given another environment before Delete. */}
              {!!env.usedByOperations?.length && (
                <>
                  :{' '}
                  {env.usedByOperations.map((c, i) => (
                    <span key={c.id}>
                      {i > 0 && ', '}
                      <Link to={`/w/${workspace}/${c.projectKey}/launch/${c.id}/settings`}>
                        {c.name}
                      </Link>
                    </span>
                  ))}
                  {env.usedBy > env.usedByOperations.length &&
                    ` and ${env.usedBy - env.usedByOperations.length} more`}
                </>
              )}
            </dd>
            {/* AFS-163: whether its image is the one runs without an environment get. */}
            {serverImage.data && (
              <>
                <dt>Server's default</dt>
                <dd data-server-default>
                  {serverImage.data.environment?.id === env.id ? (
                    <>
                      yes: operations without an environment run in it
                      {serverImage.data.why
                        ? ` once it has an image (${serverImage.data.why})`
                        : ''}
                    </>
                  ) : (
                    <>
                      no: they get <code className="wrap">{serverImage.data.image}</code>
                    </>
                  )}
                  {admin && (
                    <div className="actions">
                      <button
                        type="button"
                        // AFS-195: one with no image (a failed pull, never built) is not offered
                        // as everyone's default; going back is always offered.
                        disabled={!env.current && serverImage.data.environment?.id !== env.id}
                        title={
                          !env.current && serverImage.data.environment?.id !== env.id
                            ? `It has no image yet: ${env.kind === 'image' ? 'pull' : 'build'} it first`
                            : undefined
                        }
                        onClick={async () => {
                          setDefaultError(undefined);
                          const mine = serverImage.data?.environment?.id === env.id;
                          try {
                            await api.setDefaultEnvironment(mine ? null : env.id);
                            serverImage.reload();
                          } catch (e) {
                            setDefaultError(messageOf(e));
                            if (answerLost(e)) serverImage.reload();
                          }
                        }}
                      >
                        {serverImage.data.environment?.id === env.id
                          ? 'Go back to AFS_EE_IMAGE'
                          : "Make it the server's default"}
                      </button>
                    </div>
                  )}
                  {defaultError && (
                    <p className="bad-text" role="alert">
                      {defaultError}
                    </p>
                  )}
                </dd>
              </>
            )}
          </dl>
          {env.catalog &&
            (() => {
              const entries = Object.entries(env.catalog.collections).sort(([a], [b]) =>
                a.localeCompare(b),
              );
              const list = (
                <ul className="tight">
                  {entries.map(([name, version]) => (
                    <li key={name}>
                      <code>{name}</code> {version}
                    </li>
                  ))}
                </ul>
              );
              return entries.length === 0 ? (
                <>
                  <h3>Collections in the image</h3>
                  <p className="muted">None besides ansible.builtin.</p>
                </>
              ) : entries.length > 6 ? (
                <Fold summary={`Collections in the image (${entries.length})`}>{list}</Fold>
              ) : (
                <>
                  <h3>Collections in the image</h3>
                  {list}
                </>
              );
            })()}
        </section>
        {env.kind === 'spec' && env.spec && (
          <section className="panel env-spec" aria-labelledby="spec">
            <h2 id="spec">Spec</h2>
            {mayManage ? (
              <SpecForm
                key={env.id}
                env={env}
                onSaved={setEnv}
                onDraft={onDraft}
                build={{
                  label: going
                    ? 'Building…'
                    : unsaved
                      ? 'Save and build'
                      : newest
                        ? 'Build again'
                        : 'Build now',
                  disabled: !!going,
                  run: async () => {
                    await api.buildEnvironment(env.id);
                    reload();
                  },
                }}
              />
            ) : (
              <dl className="facts">
                <dt>ansible-core</dt>
                <dd>{env.spec.ansibleCore}</dd>
                <dt>Collections</dt>
                <dd>
                  {env.spec.collections.map((c) => `${c.name} ${c.version}`).join(', ') || 'none'}
                </dd>
                <dt>Python</dt>
                <dd>{env.spec.python.join(', ') || 'none'}</dd>
                <dt>Debian</dt>
                <dd>{env.spec.system.join(', ') || 'none'}</dd>
              </dl>
            )}
          </section>
        )}
      </div>
      <section aria-labelledby="builds">
        <h2 id="builds">{env.kind === 'image' ? 'Pulls' : 'Builds'}</h2>
        <Loading state={builds} />
        {builds.data && <Builds env={env} builds={builds.data} poll={poll} />}
      </section>
      {/* AFS-94: what cannot be undone is last on the page, away from Build. */}
      {mayManage && (
        <section className="panel danger-zone" aria-labelledby="delete">
          <h2 id="delete">Delete the environment</h2>
          <p className="muted">
            {/* AFS-575: an image somebody else made is only named here: it is not deleted. */}
            {env.kind === 'image'
              ? 'Its settings and its pulls go with it; the image stays where it is.'
              : 'Its builds and their images go with it.'}
            {env.usedBy
              ? ` ${env.usedBy} operation${env.usedBy === 1 ? ' uses' : 's use'} it (named under Used by): give ${env.usedBy === 1 ? 'it' : 'them'} another environment on ${env.usedBy === 1 ? 'its' : 'their'} Settings first.`
              : ''}
          </p>
          <button
            type="button"
            className="danger"
            // AFS-140: refused while in use, with the reason beside it, not at the top of the page.
            disabled={!!env.usedBy}
            onClick={async () => {
              if (
                !(await ask(
                  env.kind === 'image'
                    ? `Delete the environment ${env.name}? The image ${env.image ?? ''} itself stays.`.replace(
                        '  ',
                        ' ',
                      )
                    : `Delete the environment ${env.name}, its builds and their images?`,
                  {
                    yes: 'Delete',
                    danger: true,
                  },
                ))
              )
                return;
              setDeleteError(undefined);
              try {
                await api.deleteEnvironment(env.id);
                // AFS-134: back to the list it was on, not the workspace's projects.
                navigate(`/w/${workspace}/-/environments`);
              } catch (e) {
                setDeleteError(messageOf(e));
              }
            }}
          >
            Delete the environment
          </button>
          {deleteError && (
            <p className="notice error" role="alert">
              {deleteError}
            </p>
          )}
        </section>
      )}
    </>
  );
}

/**
 * Collections on the collection server (AFS-33), to add to a spec. When it cannot be reached, it
 * says so: a name and version can still be typed.
 */
function CollectionSearch({
  added,
  onAdd,
  onBlank,
}: {
  /** AFS-161: the spec's collections: not offered again; one removed is offered again. */
  added: string[];
  onAdd(name: string): void;
  onBlank(): void;
}) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState<{ name: string; version: string; description?: string }[]>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const id = useId();
  const offered = (found ?? []).filter((c) => !added.includes(c.name));
  const search = async () => {
    if (q.trim().length < 2 || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      setFound(await api.galaxySearch(q.trim()));
    } catch (e) {
      setFound(undefined);
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="field">
      <label htmlFor={id}>Add a collection</label>
      <div className="spec-add">
        <input
          id={id}
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void search();
            }
          }}
          placeholder="Find on the collection server: ios, netcommon, aws"
        />
        <button type="button" onClick={() => void search()} disabled={busy}>
          {busy ? 'Looking…' : 'Search'}
        </button>
        <button type="button" onClick={onBlank}>
          Add an empty row
        </button>
      </div>
      {error && (
        <p className="bad-text" role="status">
          {error}
        </p>
      )}
      {found && found.length === 0 && <p className="muted">Nothing found.</p>}
      {found && found.length > 0 && offered.length === 0 && (
        <p className="muted">Every collection found is in the spec already.</p>
      )}
      {/* AFS-289: the results in a box of their own, counted, that closes; a long list no longer
          pushes the spec down the page. */}
      {offered.length > 0 && (
        <div className="found-box" data-collections-found>
          <p className="found-head">
            <span role="status">
              {offered.length} {offered.length === 1 ? 'collection' : 'collections'} found
            </span>
            <button
              type="button"
              className="quiet icon-button"
              aria-label="Close the collections found"
              title="Close the collections found"
              onClick={() => setFound(undefined)}
            >
              <Icon name="close" />
            </button>
          </p>
          <ul className="found" aria-label="Collections found">
            {offered.map((c) => (
              <li key={c.name}>
                <button type="button" onClick={() => onAdd(c.name)} aria-label={`Add ${c.name}`}>
                  Add
                </button>{' '}
                <code>{c.name}</code> {c.version}
                {c.description && <span className="muted"> · {c.description}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/**
 * What an operation's flow needs, against its environment (AFS-33): each collection with
 * where the need comes from, what the image has, and why not; and an environment made for the flow.
 */
export function EnvironmentCheck({
  config,
  workspace,
  mayManage,
}: {
  config: string;
  workspace: string;
  mayManage: boolean;
}) {
  const check = useLoad(() => api.environmentCheck(config), [config]);
  const [name, setName] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const c = check.data;
  return (
    <section className="panel" aria-labelledby="needs">
      <h2 id="needs">What the flow needs</h2>
      <Loading state={check} />
      {c && (
        <>
          <p className="muted">
            {c.lines.length === 0 ? (
              'Only ansible-core.'
            ) : c.environment ? (
              c.ok ? (
                <>
                  All {c.lines.length} {c.lines.length === 1 ? 'collection' : 'collections'} present
                  in{' '}
                  <Link to={environmentAddress(workspace, c.environment.id)}>
                    {c.environment.name}
                  </Link>
                  {c.environment.ansibleCore ? ` (ansible-core ${c.environment.ansibleCore})` : ''}.
                </>
              ) : (
                <>
                  Against{' '}
                  <Link to={environmentAddress(workspace, c.environment.id)}>
                    {c.environment.name}
                  </Link>
                  {c.environment.ansibleCore ? ` (ansible-core ${c.environment.ansibleCore})` : ''}{' '}
                  at <code>{c.commit.slice(0, 12)}</code>.
                </>
              )
            ) : (
              <>
                {c.lines.length} {c.lines.length === 1 ? 'collection' : 'collections'} needed; runs
                use the server&apos;s default image (not checked here).
              </>
            )}
          </p>
          {c.lines.length > 0 &&
            (() => {
              const table = (
                <Scroll>
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Collection</th>
                        <th scope="col">Needs</th>
                        <th scope="col">Used by</th>
                        {c.environment && <th scope="col">In the image</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {c.lines.map((l) => (
                        <tr key={l.name}>
                          <td>
                            <code>{l.name}</code>
                          </td>
                          <td>
                            {/* AFS-194: "*" in words, and where the need comes from said as such. */}
                            {l.wants === '*' || !l.wants ? 'any version' : l.wants}
                            <div className="muted">
                              {l.from === 'flow'
                                ? 'steps'
                                : l.from === 'requirements'
                                  ? 'requirements.yml'
                                  : 'steps + requirements.yml'}
                            </div>
                            {l.conflict && <div className="bad-text">{l.conflict}</div>}
                          </td>
                          <td>
                            {l.nodes.join(', ') || <span className="muted">requirements.yml</span>}
                          </td>
                          {c.environment && (
                            <td>
                              <span className={`badge ${l.ok ? 'ok' : 'bad'}`}>
                                {l.ok ? l.has : (l.has ?? 'missing')}
                              </span>
                              {l.why && <div className="muted">{l.why}</div>}
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </Scroll>
              );
              const allPlain =
                (!c.environment || c.ok) &&
                c.lines.every((l) => !l.conflict && !l.why && (!c.environment || l.ok));
              return allPlain ? (
                <Fold summary={`Collections (${c.lines.length})`}>{table}</Fold>
              ) : (
                <>
                  {table}
                  {c.environment && !c.ok && (
                    <p className="notice error" role="status">
                      {`${c.lines.filter((l) => !l.ok).length} of ${c.lines.length} not as needed: the run may fail where they are used.`}
                    </p>
                  )}
                </>
              );
            })()}
          {mayManage && c.lines.length > 0 && !c.ok && (
            <form
              className="form"
              onSubmit={async (e) => {
                e.preventDefault();
                if (busy) return;
                setBusy(true);
                setError(undefined);
                try {
                  const made = await api.environmentForFlow(config, name.trim());
                  navigate(environmentAddress(workspace, made.id));
                } catch (err) {
                  setError(messageOf(err));
                  setBusy(false);
                }
              }}
            >
              <Field
                label="Make an environment for this flow"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                // AFS-194: a name made from this flow's file, not another project's.
                placeholder={`${(c.flow.file.split('/').at(-1) ?? 'flow').replace(/\.flow\.ya?ml$/, '').toLowerCase()}-ee`}
                hint="Its spec is what the flow needs; it is built right away. Then choose it in the operation."
              />
              {error && (
                <p className="notice error" role="alert">
                  {error}
                </p>
              )}
              <div className="actions">
                <button type="submit" disabled={busy}>
                  {busy ? 'Making…' : 'Make and build it'}
                </button>
              </div>
            </form>
          )}
        </>
      )}
    </section>
  );
}
