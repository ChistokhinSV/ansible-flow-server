// AFS-202 (ADR-0040 §2): Save to Library…, the page's dialog for a subflow of the flow being
// edited. The canvas asks (designer config.saveToLibrary, message saveToLibrary); the server makes
// the library flow with the designer's code, previews it (file, version, contract, needs, a key
// taken) and saves it as one commit in the library project; with "Use the library's copy here" the
// draft's subflow becomes that copy, an edit of the draft that Ctrl+Z takes back.
import { Fragment, type ReactNode, useEffect, useRef, useState } from 'react';
import type { Planned, SavedToLibrary } from '../server/library/save';
import { ApiError, api, apiCall, type Draft } from './api';
import { Link } from './router';
import { Loading, messageOf, useFocusLanding, useLoad } from './ui';

export const saveToLibraryApi = {
  preview: (draft: string, body: { node: string; library: string; key?: string; name?: string }) =>
    apiCall<Planned>('POST', `/drafts/${encodeURIComponent(draft)}/save-to-library`, {
      ...body,
      preview: true,
    }),
  save: (
    draft: string,
    body: {
      node: string;
      library: string;
      key: string;
      name: string;
      message?: string;
      replace?: boolean;
      link: boolean;
      copy?: boolean;
    },
  ) =>
    apiCall<SavedToLibrary>('POST', `/drafts/${encodeURIComponent(draft)}/save-to-library`, body),
};

/** A modal dialog of the page's own: Escape closes it, the focus goes back where it was. */
function Dialog({
  label,
  onClose,
  children,
}: {
  label: string;
  onClose(): void;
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
      className="confirm lib-dialog"
      aria-label={label}
      aria-modal="true"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      {children}
    </dialog>
  );
}

/** Names in code, separated by commas; a dash for none. */
function Names({ names }: { names: string[] }) {
  if (!names.length) return <>—</>;
  return (
    <>
      {names.map((n, i) => (
        <Fragment key={n}>
          {i ? ', ' : ''}
          <code>{n}</code>
        </Fragment>
      ))}
    </>
  );
}

export function SaveToLibrary({
  draft,
  node,
  onDone,
}: {
  draft: Draft;
  node: string;
  onDone(words?: ReactNode): void;
}) {
  const libraries = useLoad(() => api.library(), []);
  const writable = (libraries.data?.projects ?? []).filter((p) => p.mayWrite);
  const [library, setLibrary] = useState('');
  const [name, setName] = useState('');
  const [key, setKey] = useState('');
  const [message, setMessage] = useState('');
  const [typedMessage, setTypedMessage] = useState(false);
  const [link, setLink] = useState(true);
  // AFS-394: the roles and files the steps run go with it, where the library lacks them.
  const [copy, setCopy] = useState(false);
  const [preview, setPreview] = useState<Planned>();
  const [refused, setRefused] = useState<string>();
  const [taken, setTaken] = useState(false);
  const [busy, setBusy] = useState(false);
  const keyField = useRef<HTMLInputElement>(null);
  // AFS-313: the dialog stays open while its screen changes (the form, "already has"): the
  // button pressed goes with the screen, so the focus lands on the new screen's first choice.
  const renameButton = useRef<HTMLButtonElement>(null);
  const land = useFocusLanding();
  const showTaken = () => {
    setTaken(true);
    land(() => renameButton.current);
  };
  const backToForm = () => {
    setTaken(false);
    land(() => keyField.current);
  };
  const first = writable[0];
  useEffect(() => {
    if (!library && first) setLibrary(`${first.workspace}/${first.project}`);
  }, [library, first]);

  // What the save would be, read again as the library, name or key change.
  useEffect(() => {
    if (!library) return;
    let live = true;
    const wait = setTimeout(
      () =>
        void saveToLibraryApi
          .preview(draft.id, {
            node,
            library,
            ...(key.trim() ? { key: key.trim() } : {}),
            ...(name.trim() ? { name: name.trim() } : {}),
          })
          .then(
            (p) => {
              if (!live) return;
              setPreview(p);
              setRefused(undefined);
              // The subflow's title and key to start with.
              if (!name) setName(p.name);
              if (!key) setKey(p.key);
              if (!typedMessage) setMessage(p.message);
            },
            (e) => live && setRefused(messageOf(e)),
          ),
      key || name ? 250 : 0,
    );
    return () => {
      live = false;
      clearTimeout(wait);
    };
  }, [draft.id, node, library, key, name, typedMessage]);

  const save = async (replace: boolean) => {
    if (!preview) return;
    setBusy(true);
    setRefused(undefined);
    try {
      const done = await saveToLibraryApi.save(draft.id, {
        node,
        library,
        key: preview.key,
        name: preview.name,
        ...(message.trim() ? { message: message.trim() } : {}),
        ...(replace ? { replace: true } : {}),
        link,
        ...(copy && preview.copy ? { copy: true } : {}),
      });
      onDone(
        <>
          Saved {preview.name} to {done.library.project} as version {done.library.version} (commit{' '}
          <code>{done.library.commit.slice(0, 12)}</code>)
          {done.library.copied
            ? `, with ${done.library.copied} file${done.library.copied === 1 ? '' : 's'} its steps run`
            : ''}
          .{' '}
          {done.linked
            ? "The step here is now the library's copy: save the draft to keep it (Ctrl+Z takes it back)."
            : done.notLinked
              ? `The step here stays as it is: ${done.notLinked}`
              : ''}{' '}
          <Link to="/library">Open in Library</Link>
        </>,
      );
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) showTaken();
      else setRefused(messageOf(e));
      setBusy(false);
    }
  };

  const title = `Save “${preview?.subflow.title ?? 'the subflow'}” to the library`;
  if (libraries.data && !writable.length)
    return (
      <Dialog label="Save to the library" onClose={() => onDone()}>
        <h2>Save to the library</h2>
        <p className="lib-none">
          You may not write to any library project. An administrator of a workspace can make a
          project a library, or give you read and write where one is.
        </p>
        <p className="confirm-actions">
          <button type="button" onClick={() => onDone()}>
            Close
          </button>
        </p>
      </Dialog>
    );
  if (taken && preview?.taken)
    return (
      <Dialog label={`${preview.library} already has ${preview.key}`} onClose={backToForm}>
        <h2>
          {preview.library.split('/')[1]} already has {preview.key}
        </h2>
        <p className="muted">
          Version {preview.taken.version}
          {preview.taken.by ? `, saved by ${preview.taken.by}` : ''}
          {preview.taken.at ? ` on ${preview.taken.at.slice(0, 10)}` : ''}.
        </p>
        <p className="lib-note">
          <strong>Replace</strong> makes version {preview.taken.version + 1}. Flows with a copy see{' '}
          <strong>Update</strong>; nothing changes in them until someone updates.
        </p>
        {refused && (
          <p className="notice error" role="alert">
            {refused}
          </p>
        )}
        <p className="confirm-actions lib-actions">
          <button type="button" onClick={backToForm} disabled={busy}>
            Back
          </button>
          <button type="button" ref={renameButton} onClick={backToForm} disabled={busy}>
            Rename
          </button>
          <button type="button" className="primary" onClick={() => void save(true)} disabled={busy}>
            {busy ? 'Saving…' : `Replace (version ${preview.taken.version + 1})`}
          </button>
        </p>
      </Dialog>
    );
  const missing = preview?.needs.filter((n) => n.missing) ?? [];
  const libraryName = library.split('/')[1] ?? library;
  return (
    <Dialog label={title} onClose={() => onDone()}>
      <form
        className="lib-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (preview?.taken) showTaken();
          else void save(false);
        }}
      >
        <h2>{title}</h2>
        <Loading state={libraries} />
        {writable.length > 0 && (
          <>
            <label className="lib-field">
              Library project
              <select
                value={library}
                aria-describedby="lib-where"
                onChange={(e) => setLibrary(e.target.value)}
              >
                {writable.map((p) => (
                  <option key={`${p.workspace}/${p.project}`} value={`${p.workspace}/${p.project}`}>
                    {p.workspace} › {p.project}
                  </option>
                ))}
              </select>
            </label>
            <span className="muted small lib-hint" id="lib-where">
              Library projects where you may write (read and write on their workspace).
            </span>
            <div className="lib-row">
              <label className="lib-field lib-name">
                Name
                <input value={name} onChange={(e) => setName(e.target.value)} />
              </label>
              <label className="lib-field lib-key">
                Key
                <input
                  ref={keyField}
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                  spellCheck={false}
                />
              </label>
            </div>
            {/* AFS-308: a key the server refuses has no file: the last good key's is not shown. */}
            {preview && !refused && (
              <p className="muted small lib-file">
                File: <code>{preview.file}</code>, version {preview.version}
                {preview.taken ? ` (${libraryName} has version ${preview.taken.version})` : ''}
              </p>
            )}
            {preview && (
              <>
                <h3 className="lib-sub">Takes and gives</h3>
                <p className="lib-contract">
                  Inputs: <Names names={preview.contract.inputs} /> · Outputs:{' '}
                  <Names names={preview.contract.outputs} />
                </p>
                {missing.length > 0 && (
                  <div className="notice warn lib-needs">
                    {missing.map((n) => (
                      <p key={`${n.step}:${n.path}`}>
                        Needs: <strong>{n.title}</strong> runs <code>{n.path}</code>, which{' '}
                        {libraryName} does not have.{' '}
                        {copy && n.files
                          ? `Copied there (${n.files} file${n.files === 1 ? '' : 's'}).`
                          : 'That step will be a draft there.'}
                      </p>
                    ))}
                    {preview.copy ? (
                      <label className="lib-check">
                        <input
                          type="checkbox"
                          checked={copy}
                          onChange={(e) => setCopy(e.target.checked)}
                        />{' '}
                        Copy what the steps run to {libraryName} ({preview.copy.files} file
                        {preview.copy.files === 1 ? '' : 's'}, as of the commit this draft started
                        from)
                      </label>
                    ) : null}
                  </div>
                )}
                {preview.reads.length > 0 && (
                  <div className="notice lib-reads">
                    {preview.reads.map((r) => (
                      <p key={`${r.step}:${r.name}`}>
                        <strong>{r.title}</strong> reads <code>{r.name}</code> from the flow: add it
                        as an input first, or that step is incomplete in the library.
                      </p>
                    ))}
                  </div>
                )}
              </>
            )}
            <label className="lib-check">
              <input type="checkbox" checked={link} onChange={(e) => setLink(e.target.checked)} />{' '}
              Use the library's copy in this flow
              {preview && !refused ? ` (pinned to version ${preview.version})` : ''}
            </label>
            <label className="lib-field">
              Message
              <input
                value={message}
                onChange={(e) => {
                  setMessage(e.target.value);
                  setTypedMessage(true);
                }}
              />
            </label>
          </>
        )}
        {refused && (
          <p className="notice error" role="alert">
            {refused}
          </p>
        )}
        <p className="confirm-actions lib-actions">
          <button type="button" onClick={() => onDone()} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy || !preview || !!refused}>
            {busy ? 'Saving…' : 'Save to library'}
          </button>
        </p>
      </form>
    </Dialog>
  );
}
