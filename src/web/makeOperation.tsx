// AFS-413: an operation made without the canvas. A playbook's view on the Files tab offers Create
// operation from playbook, a script's (.py, .sh) Make an operation, and a flow's page one button,
// Operations: none opens this sheet, one is that operation, several a list with Create another.
// The sheet asks the name, a script's fields (read from its text, for the author to confirm) and
// where and how often it runs, and what runs use; one press makes the flow of one step (one commit)
// and the operation, and the page goes to the operation. No run is started.
import { SCRIPT_RUNS_TEXT, type ScriptField } from '@ansible-flow/core/flow/scriptFields';
import { useId, useState } from 'react';
import { freeOperationName } from '../server/firstCheck/names';
import { call, type LaunchConfig, type Project } from './api';
import {
  type FirstCheckDone,
  type FirstCheckOffer,
  freeFlowFile,
  nameOfPlaybook,
  RunWithFields,
  runWithBlocked,
  runWithBody,
  runWithStart,
  Sheet,
} from './firstCheck';
import { Link, navigate } from './router';
import { messageOf, useLoad } from './ui';

export type MadeFrom = { playbook: string } | { script: string } | { flow: string; name: string };
type Runs = 'targets' | 'controller' | 'once';

/** The three places a script runs, in the core's words; `once` hands it the list of devices. */
export const RUNS: { value: Runs; words: string }[] = [
  { value: 'targets', words: SCRIPT_RUNS_TEXT.targets },
  { value: 'controller', words: SCRIPT_RUNS_TEXT.controller },
  { value: 'once', words: `${SCRIPT_RUNS_TEXT.once} It is handed the list of devices.` },
];

const isScript = (path: string) => /\.(py|sh)$/.test(path);

/** "check_bgp.py" → "Check bgp", as the server names it. */
export const nameOfFile = (path: string) => nameOfPlaybook(path.replace(/\.(py|sh)$/, '.yml'));

/** A field as the sheet lists it: its name, its flag and type, required, its help. */
export function fieldWords(f: ScriptField): string {
  const how = f.switch ? 'on or off' : f.many ? `${f.type}, several` : f.type;
  return [
    f.flag
      ? `${f.flag} (${how})`
      : `${f.name} (${how}${f.from === 'input' ? ', from its input' : ''})`,
    f.required ? 'required' : f.default !== undefined ? `default ${JSON.stringify(f.default)}` : '',
    f.description ?? '',
  ]
    .filter(Boolean)
    .join(' · ');
}

export function MakeOperationSheet({
  workspace,
  project,
  from,
  offer,
  onClose,
}: {
  workspace: string;
  project: Pick<Project, 'id' | 'key' | 'gitRef'>;
  from: MadeFrom;
  offer: FirstCheckOffer;
  onClose: () => void;
}) {
  const id = useId();
  const path = 'playbook' in from ? from.playbook : 'script' in from ? from.script : from.flow;
  const [name, setName] = useState(() => ('flow' in from ? from.name : nameOfFile(path)));
  const [runWith, setRunWith] = useState(() => runWithStart(offer));
  const [runs, setRuns] = useState<Runs>('targets');
  const [dropped, setDropped] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [done, setDone] = useState<FirstCheckDone>();
  const read = useLoad(
    async () =>
      'script' in from
        ? call<{ fields: ScriptField[]; tooLarge?: true }>(
            'GET',
            `/projects/${encodeURIComponent(project.id)}/script-fields?path=${encodeURIComponent(from.script)}${offer.branch !== project.gitRef ? `&branch=${encodeURIComponent(offer.branch)}` : ''}`,
          )
        : undefined,
    [project.id, path, offer.branch],
  );
  const fields = read.data?.fields ?? [];
  const named = name.trim() || nameOfFile(path);
  const file = freeFlowFile(named, offer.flows);
  const opName = freeOperationName(named, offer.operations ?? []);
  const base = `/w/${encodeURIComponent(workspace)}/${encodeURIComponent(project.key)}`;
  const blocked = runWithBlocked(offer, runWith) || ('script' in from && !read.data);
  const what = 'playbook' in from ? 'playbook' : 'script' in from ? 'script' : ('flow' as const);
  const title = 'flow' in from ? `New operation of ${from.name}` : `Make an operation of ${path}`;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || blocked) return;
    setBusy(true);
    setProblem(undefined);
    try {
      const made = await call<FirstCheckDone>(
        'POST',
        `/projects/${encodeURIComponent(project.id)}/make-operation`,
        {
          ...('flow' in from ? { flow: from.flow } : { [what]: path, name: named }),
          ...('script' in from
            ? { fields: fields.filter((f) => !dropped.has(f.name)).map((f) => f.name), runs }
            : {}),
          ...runWithBody(runWith),
          ...(offer.branch !== project.gitRef ? { branch: offer.branch } : {}),
        },
      );
      if (made.operation && !made.left?.length)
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
    <Sheet label={title} onClose={onClose}>
      <form
        className="fc-form"
        onSubmit={submit}
        aria-labelledby={`${id}-head`}
        data-make-operation={what}
      >
        <h2 id={`${id}-head`}>
          {'flow' in from ? (
            title
          ) : (
            <>
              Make an operation of <code>{path}</code>
            </>
          )}
        </h2>
        {done ? (
          <div className="fc-done" role="status" data-make-operation-left>
            <p>
              Made <Link to={flowPage(done.flow.file)}>{done.flow.file}</Link>
              {done.operation && (
                <>
                  {' '}
                  and the operation{' '}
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
            </div>
          </div>
        ) : (
          <>
            <div className="field">
              <label htmlFor={`${id}-name`}>Operation name</label>
              <input
                id={`${id}-name`}
                value={name}
                maxLength={120}
                required
                aria-describedby={`${id}-file`}
                onChange={(e) => setName(e.target.value)}
              />
              <small id={`${id}-file`} className="muted">
                Named <strong data-make-operation-name>{opName}</strong>
                {'flow' in from ? null : (
                  <>
                    ; its flow of one step: <code data-make-operation-file>{file}</code>
                  </>
                )}
              </small>
            </div>
            {'script' in from && (
              <fieldset className="field mo-fields" data-script-fields>
                <legend>Fields found in the script</legend>
                {read.error ? (
                  <p className="notice error" role="alert">
                    {read.error}
                  </p>
                ) : !read.data ? (
                  <p className="muted">Reading the script…</p>
                ) : read.data.tooLarge ? (
                  <p className="muted">
                    The script is too large to read: add its fields on the flow's canvas.
                  </p>
                ) : fields.length === 0 ? (
                  <p className="muted" data-no-script-fields>
                    Its text shows no fields: no <code>argparse</code> arguments, no keys of its
                    input. Add them on the flow's canvas if it takes some.
                  </p>
                ) : (
                  <>
                    <small className="muted">
                      Each one ticked is asked on the operation's form and handed to the script.
                    </small>
                    {fields.map((f) => (
                      <label key={f.name} className="mo-field">
                        <input
                          type="checkbox"
                          checked={!dropped.has(f.name)}
                          onChange={(e) => {
                            const next = new Set(dropped);
                            if (e.target.checked) next.delete(f.name);
                            else next.add(f.name);
                            setDropped(next);
                          }}
                        />{' '}
                        <strong>{f.name}</strong> <span className="muted">{fieldWords(f)}</span>
                      </label>
                    ))}
                  </>
                )}
              </fieldset>
            )}
            {'script' in from && (
              <fieldset className="field mo-fields" data-script-runs>
                <legend>Where and how often it runs</legend>
                {RUNS.map((r) => (
                  <label key={r.value} className="mo-field">
                    <input
                      type="radio"
                      name={`${id}-runs`}
                      value={r.value}
                      checked={runs === r.value}
                      onChange={() => setRuns(r.value)}
                    />{' '}
                    {r.words}
                  </label>
                ))}
              </fieldset>
            )}
            <RunWithFields
              id={id}
              offer={offer}
              base={base}
              value={runWith}
              onChange={setRunWith}
            />
            <p className="fc-note">
              {'flow' in from ? (
                <>
                  Makes the operation <strong>{opName}</strong>. No run starts: its page opens.
                </>
              ) : (
                <>
                  Makes one commit on <strong>{offer.branch}</strong> with a flow of one step that
                  runs <code>{path}</code>, and the operation <strong>{opName}</strong>. No run
                  starts: its page opens, where a check run is one press.
                </>
              )}
            </p>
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
                data-make-operation-go
              >
                {busy ? 'Making it…' : 'Make the operation'}
              </button>
            </div>
          </>
        )}
      </form>
    </Sheet>
  );
}

/**
 * Create operation from playbook, or Make an operation for a script: a button that opens the
 * sheet. Nothing when the file is neither, or the person may not make one.
 */
export function MakeOperationButton({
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
  if (!offer) return null;
  const playbook = offer.playbooks.includes(path);
  if (!playbook && !(isScript(path) && (offer.scripts ?? []).includes(path))) return null;
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} data-make-operation-open>
        {playbook ? 'Create operation from playbook' : 'Make an operation'}
      </button>{' '}
      {open && (
        <MakeOperationSheet
          workspace={workspace}
          project={project}
          from={playbook ? { playbook: path } : { script: path }}
          offer={offer}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

/**
 * A flow's one Operations button: none opens the sheet, one is that operation, several a list with
 * Create another. Never the most recent one by default. Who may not make one (no offer) is sent to
 * the operation's full form instead of the sheet.
 */
export function OperationsButton({
  workspace,
  project,
  flow,
  configs,
  offer,
  newAddress,
}: {
  workspace: string;
  project: Pick<Project, 'id' | 'key' | 'gitRef'>;
  flow: { file: string; name: string };
  configs: readonly Pick<LaunchConfig, 'id' | 'name'>[];
  offer: FirstCheckOffer | undefined;
  /** The full form of a new operation of the flow. */
  newAddress: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  const base = `/w/${encodeURIComponent(workspace)}/${encodeURIComponent(project.key)}`;
  const opPage = (c: string) => `${base}/launch/${encodeURIComponent(c)}`;
  const create = offer?.flows.includes(flow.file) ? () => setOpen(true) : undefined;
  const sheet = open && offer && (
    <MakeOperationSheet
      workspace={workspace}
      project={project}
      from={{ flow: flow.file, name: flow.name }}
      offer={offer}
      onClose={() => setOpen(false)}
    />
  );
  if (configs.length === 1 && configs[0])
    return (
      <Link className="button" to={opPage(configs[0].id)} data-operations="one">
        Operations: {configs[0].name}
      </Link>
    );
  if (configs.length > 1)
    return (
      <details className="ops-menu" data-operations="several">
        <summary className="button">Operations ({configs.length})</summary>
        <ul>
          {configs.map((c) => (
            <li key={c.id}>
              <Link to={opPage(c.id)}>{c.name}</Link>
            </li>
          ))}
          {(create || newAddress) && (
            <li>
              {create ? (
                <button type="button" className="link" onClick={create}>
                  Create another
                </button>
              ) : (
                <Link to={newAddress ?? ''}>Create another</Link>
              )}
            </li>
          )}
        </ul>
        {sheet}
      </details>
    );
  if (create)
    return (
      <>
        <button type="button" onClick={create} data-operations="none">
          Operations
        </button>
        {sheet}
      </>
    );
  return newAddress ? (
    <Link className="button" to={newAddress} data-operations="none">
      Operations
    </Link>
  ) : (
    <span className="muted">No operation</span>
  );
}
