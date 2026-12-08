// The server certificate, for administrators (AFS-54): the one in use, the one before it and a
// waiting request; make a request and download it, install the signed certificate (or replace
// with a certificate and key), make a new self-signed one, roll back; the history. A refused
// certificate is shown with every reason. And the banner every administrator sees while the
// certificate has 30 days or fewer left.
// AFS-88: what is, then what happened, then what can be done: the certificate in use, the history,
// and the ways to replace it, one form at a time.
import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { WorkerInfo } from '../server/workers/types';
import { ApiError, api, apiCall, type CertificateInfo, type CertificateState } from './api';
import { ask } from './confirm';
import { Link } from './router';
import { Field, Loading, messageOf, PageHead, Scroll, Time, useLoad } from './ui';

/** Days left at which administrators are warned, on every page. */
const WARN_DAYS = 30;

const left = (info: CertificateInfo) =>
  info.daysLeft < 0
    ? `expired ${-info.daysLeft} day${info.daysLeft === -1 ? '' : 's'} ago`
    : `${info.daysLeft} day${info.daysLeft === 1 ? '' : 's'} left`;

/**
 * AFS-360: an IPv6 address as people write it (::1, not 0:0:0:0:0:0:0:1, as the certificate
 * reader gives it): leading zeros dropped and the longest run of zero groups said as "::".
 */
export function shortIp(name: string): string {
  const groups = name.split(':');
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return name;
  const plain = groups.map((g) => g.replace(/^0+(?=.)/, '').toLowerCase());
  let best = { at: -1, length: 0 };
  for (let i = 0; i < 8; ) {
    let j = i;
    while (j < 8 && plain[j] === '0') j++;
    if (j - i > best.length) best = { at: i, length: j - i };
    i = j > i ? j : i + 1;
  }
  if (best.length < 2) return plain.join(':');
  return `${plain.slice(0, best.at).join(':')}::${plain.slice(best.at + best.length).join(':')}`;
}

function Details({ info, source }: { info: CertificateInfo; source?: string }) {
  return (
    <dl className="facts">
      <dt>Subject</dt>
      <dd>{info.subject}</dd>
      <dt>Names</dt>
      <dd>{info.names.map(shortIp).join(', ') || 'none'}</dd>
      <dt>Issuer</dt>
      <dd>{info.selfSigned ? 'itself (self-signed)' : info.issuer}</dd>
      <dt>Valid</dt>
      <dd>
        <Time at={info.notBefore} /> to <Time at={info.notAfter} />{' '}
        <span className={`badge ${info.daysLeft <= WARN_DAYS ? 'bad' : 'ok'}`}>{left(info)}</span>
      </dd>
      <dt>Fingerprint</dt>
      <dd>
        <code className="wrap">{info.fingerprint}</code>
      </dd>
      {info.chain > 0 && (
        <>
          <dt>Chain</dt>
          <dd>
            {info.chain} more certificate{info.chain === 1 ? '' : 's'}
          </dd>
        </>
      )}
      {source && (
        <>
          <dt>Source</dt>
          <dd>{source === 'self-signed' ? 'made by the server (self-signed)' : 'installed'}</dd>
        </>
      )}
    </dl>
  );
}

/** AFS-315: the server's reasons are bare clauses (its log joins them): here each is a sentence. */
const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/** A refusal: the server's sentence and, for a certificate, every reason. */
function Refusal({ error }: { error?: unknown }) {
  if (!error) return null;
  const problems = error instanceof ApiError ? (error.details.problems as unknown) : undefined;
  return (
    <div className="notice error" role="alert">
      <p>{messageOf(error)}</p>
      {Array.isArray(problems) && problems.length > 0 && (
        <ul>
          {problems.map((p) => (
            <li key={String(p)}>{sentence(String(p))}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** One action: a button or form that sends once and shows its refusal. */
function useAction(onDone: (state: CertificateState) => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const run = async (action: () => Promise<CertificateState>) => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      onDone(await action());
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

/** A file read into text, for a field that takes PEM. */
const readFile = (file: File | undefined, set: (text: string) => void) => {
  if (file) void file.text().then(set);
};

function PemField({
  label,
  value,
  onChange,
  hint,
  required,
}: {
  label: string;
  value: string;
  onChange(text: string): void;
  hint: string;
  required?: boolean;
}) {
  const id = label.toLowerCase().replace(/\W+/g, '-');
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <textarea
        id={id}
        rows={6}
        className="mono"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        required={required}
        spellCheck={false}
        aria-describedby={`${id}-hint`}
        placeholder="-----BEGIN …-----"
      />
      <small id={`${id}-hint`} className="muted">
        {hint} {/* AFS-305: on a phone the file button goes under its words, which stay whole. */}
        <label className="inline file-or">
          <span>Or a file:</span>{' '}
          <input
            type="file"
            accept=".pem,.crt,.cer,.key,text/plain"
            aria-label={`${label} from a file`}
            onChange={(e) => readFile(e.target.files?.[0], onChange)}
          />
        </label>
      </small>
    </div>
  );
}

function RequestForm({
  state,
  onDone,
  onCancel,
}: {
  state: CertificateState;
  onDone(s: CertificateState): void;
  onCancel(): void;
}) {
  const [names, setNames] = useState(state.host ?? state.defaultNames[0] ?? '');
  const [organization, setOrganization] = useState('');
  const action = useAction(onDone);
  return (
    <>
      <p className="muted">
        Generates a private key (kept on the server) and a CSR for your CA to sign.
        {state.request ? ' Replaces the waiting request.' : ''}
      </p>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          void action.run(() =>
            api.certificateRequest(
              names.split(/[\s,]+/).filter(Boolean),
              organization.trim() || undefined,
            ),
          );
        }}
      >
        <Field
          label="Names"
          value={names}
          onChange={(e) => setNames(e.target.value)}
          required
          hint="DNS names or IP addresses, separated by commas; the first is the common name."
        />
        <Field
          label="Organization"
          value={organization}
          onChange={(e) => setOrganization(e.target.value)}
        />
        <Refusal error={action.error} />
        <div className="actions">
          <button type="submit" className="primary" disabled={action.busy}>
            {state.request ? 'Make a new request' : 'Make the request'}
          </button>
          <button type="button" onClick={onCancel} disabled={action.busy}>
            Cancel
          </button>
        </div>
      </form>
    </>
  );
}

/** A file's bytes as base64. */
async function base64Of(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** AFS-55: a PFX (PKCS#12) file, as Windows certificate authorities and appliances export them. */
function PfxForm({ onDone, onCancel }: { onDone(s: CertificateState): void; onCancel(): void }) {
  const [file, setFile] = useState<File>();
  const [passphrase, setPassphrase] = useState('');
  const [turn, setTurn] = useState(0);
  const action = useAction((s) => {
    setFile(undefined);
    setPassphrase('');
    setTurn((t) => t + 1);
    onDone(s);
  });
  return (
    <>
      <p className="muted">
        Uploads certificate, chain and key (.pfx or .p12); the passphrase is not stored.
      </p>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          const chosen = file;
          if (!chosen) return;
          void action.run(async () => api.installPfx(await base64Of(chosen), passphrase));
        }}
      >
        <div className="field">
          <label htmlFor="pfx-file">PFX file</label>
          <input
            key={turn}
            id="pfx-file"
            type="file"
            accept=".pfx,.p12,application/x-pkcs12"
            onChange={(e) => setFile(e.target.files?.[0])}
          />
        </div>
        <Field
          label="Passphrase"
          type="password"
          autoComplete="off"
          value={passphrase}
          onChange={(e) => setPassphrase(e.target.value)}
          hint="Empty when the file has none."
        />
        <Refusal error={action.error} />
        <div className="actions">
          <button type="submit" className="primary" disabled={action.busy || !file}>
            Install
          </button>
          <button type="button" onClick={onCancel} disabled={action.busy}>
            Cancel
          </button>
        </div>
      </form>
    </>
  );
}

function InstallForm({
  state,
  onDone,
  onCancel,
}: {
  state: CertificateState;
  onDone(s: CertificateState): void;
  onCancel(): void;
}) {
  const [certificate, setCertificate] = useState('');
  const [key, setKey] = useState('');
  const action = useAction((s) => {
    setCertificate('');
    setKey('');
    onDone(s);
  });
  return (
    <>
      <p className="muted">
        Signed certificate and chain. Leave the private key empty to pair with the waiting request
        {state.current ? ' or current key' : ''}. Nothing changes unless every check passes
        {state.host ? ` (including ${state.host})` : ''}.
      </p>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          void action.run(() => api.installCertificate(certificate, key.trim() ? key : undefined));
        }}
      >
        <PemField
          label="Certificate"
          value={certificate}
          onChange={setCertificate}
          required
          hint="PEM: BEGIN CERTIFICATE, then its chain."
        />
        <PemField
          label="Private key"
          value={key}
          onChange={setKey}
          hint="Only when replacing with a certificate made elsewhere: unencrypted PEM."
        />
        <Refusal error={action.error} />
        <div className="actions">
          <button type="submit" className="primary" disabled={action.busy}>
            Install
          </button>
          <button type="button" onClick={onCancel} disabled={action.busy}>
            Cancel
          </button>
        </div>
      </form>
    </>
  );
}

function History({ turn }: { turn: number }) {
  const list = useLoad(api.certificateHistory, [turn]);
  return (
    <section aria-labelledby="history">
      <h2 id="history">History</h2>
      <Loading state={list} />
      {list.data?.length === 0 && <p className="empty">No change yet.</p>}
      {!!list.data?.length && (
        <Scroll>
          <table>
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">What</th>
                <th scope="col">By</th>
                <th scope="col">Certificate</th>
              </tr>
            </thead>
            <tbody>
              {list.data.map((h) => (
                <tr key={`${h.at}-${h.action}`}>
                  <td>
                    <Time at={h.at} />
                  </td>
                  <td>{h.action}</td>
                  <td>{h.by === 'cli' ? 'a command on the server' : h.by}</td>
                  <td>
                    {h.subject}
                    {h.notAfter && (
                      <div className="muted">
                        until <Time at={h.notAfter} />
                      </div>
                    )}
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

/**
 * AFS-351 (ADR-0041 §1.4, "Renewal under a pin"): the remote workers that may trust this
 * certificate by its fingerprint. The register command pins a self-signed certificate, and the
 * server is not told which workers were started that way: with a self-signed certificate in use,
 * every remote worker that is not revoked is named. Online ones learn a new certificate from their
 * next heartbeat; one that does not call in for 7 days after the change is refused at its start.
 */
export function pinnedWorkers(
  workers: WorkerInfo[] | undefined,
  selfSigned: boolean,
): { online: string[]; away: string[] } | undefined {
  if (!selfSigned || !workers) return undefined;
  const remote = workers.filter((w) => !w.builtIn && w.state !== 'revoked');
  if (!remote.length) return undefined;
  const away = remote.filter((w) => w.state === 'offline' || w.state === 'waiting');
  return {
    online: remote.filter((w) => !away.includes(w)).map((w) => w.name),
    away: away.map((w) => w.name),
  };
}

/** The pinned workers in words, for the question and the note. */
export function pinWords(pinned: { online: string[]; away: string[] }): string {
  const list = (names: string[]) =>
    names.length > 6
      ? `${names.slice(0, 6).join(', ')} and ${names.length - 6} more`
      : names.join(', ');
  const parts = [];
  if (pinned.online.length)
    parts.push(
      `Workers that pin this certificate learn the new one from their next heartbeat: ${list(pinned.online)}.`,
    );
  if (pinned.away.length)
    parts.push(
      `Not calling in now: ${list(pinned.away)}. One that does not call in within 7 days of the change is refused at its next start, until it is given the new fingerprint.`,
    );
  return parts.join(' ');
}

function PinnedNote({ pinned }: { pinned?: { online: string[]; away: string[] } | undefined }) {
  if (!pinned) return null;
  return (
    <p className={`notice${pinned.away.length ? ' warn' : ''}`} data-pinned-workers>
      {pinWords(pinned)}{' '}
      <a href="/help/guide/workers.md#the-servers-certificate">
        A pinned worker offline through a certificate change
      </a>
    </p>
  );
}

type Way = 'request' | 'install' | 'pfx';
const WAYS: [Way, string][] = [
  ['request', 'Request one from your certificate authority'],
  ['install', 'Install a certificate (PEM)'],
  ['pfx', 'Install a PFX file'],
];

/**
 * The ways to replace the certificate: none chosen at first, so the page ends with three short
 * choices and not three forms; the chosen one shows its form.
 */
function Replace({
  way,
  onWay,
  children,
  note,
}: {
  way?: Way;
  onWay(way: Way): void;
  children: ReactNode;
  /** AFS-351: what a change does to the workers that pin the certificate. */
  note?: ReactNode;
}) {
  const label = WAYS.find(([key]) => key === way)?.[1];
  return (
    <section aria-labelledby="replace">
      <h2 id="replace">Replace the certificate</h2>
      <fieldset className="chips inset">
        <legend className="sr-only">How</legend>
        {WAYS.map(([key, text]) => (
          <label key={key} className={way === key ? 'chip on' : 'chip'}>
            <input
              type="radio"
              name="replace-way"
              value={key}
              checked={way === key}
              onChange={() => onWay(key)}
            />
            {text}
          </label>
        ))}
      </fieldset>
      {label ? (
        <section className="panel sheet" aria-label={label}>
          {note}
          {children}
        </section>
      ) : (
        <p className="muted">Nothing changes unless every check passes.</p>
      )}
    </section>
  );
}

/**
 * AFS-200: settings of the address and TLS saved for the next start, said where they matter: the
 * certificate is served on that address. Nothing when none waits (or Settings cannot be read).
 */
function RestartLine() {
  const settings = useLoad(api.settings, []);
  const waiting = (settings.data?.settings ?? []).filter(
    (s) => s.group === 'Address and TLS' && s.pending !== undefined && !s.fixed,
  );
  if (!waiting.length) return null;
  return (
    <p className="notice warn" data-restart-line>
      {waiting.length === 1 ? '1 saved setting waits' : `${waiting.length} saved settings wait`} for
      a restart: {waiting.map((s) => s.label).join(', ')}.{' '}
      <Link to="/admin/settings#address-and-tls">Settings</Link>
    </p>
  );
}

export function CertificatePage() {
  const load = useLoad(api.certificate, []);
  const [state, setState] = useState<CertificateState>();
  const [turn, setTurn] = useState(0);
  const [done, setDone] = useState<string>();
  useEffect(() => setState(load.data), [load.data]);
  const [way, setWay] = useState<Way>();
  const replace = useRef<HTMLDivElement>(null);
  const changed = (what: string) => (next: CertificateState) => {
    setState(next);
    setTurn((n) => n + 1);
    setDone(what);
  };
  const other = useAction(changed('Done. New connections get the certificate now.'));
  // A form that did its work closes, and the page is shown from its top: what was done and the
  // certificate in use are there.
  const replaced = (what: string) => (next: CertificateState) => {
    changed(what)(next);
    setWay(undefined);
    window.scrollTo?.(0, 0);
  };
  const cancel = () => setWay(undefined);
  const workers = useLoad(
    () => apiCall<WorkerInfo[]>('GET', '/admin/workers').catch(() => undefined),
    [],
  );
  const pinned = pinnedWorkers(
    workers.data,
    state?.tls === 'on' && !!state.current?.info.selfSigned,
  );
  return (
    <>
      <PageHead help="certificates.md" title="Server certificate" />
      <RestartLine />
      <Loading state={load} />
      {state && (
        <>
          {state.tls === 'off' && (
            <p className="notice">
              AFS_TLS is off: the server speaks plain HTTP behind a proxy, which holds the
              certificate people see. What is kept here is not served.
            </p>
          )}
          {done && (
            <p className="notice ok" role="status">
              {done}
            </p>
          )}
          <div className="columns">
            <section className="panel" aria-labelledby="in-use">
              <h2 id="in-use">In use</h2>
              {state.current ? (
                <>
                  <Details info={state.current.info} source={state.current.source} />
                  {/* AFS-305: the certificate in use, as a file (for clients to trust it). */}
                  {state.tls === 'on' && (
                    <p>
                      <a
                        href="/api/v1/certificate.pem"
                        download="server-certificate.pem"
                        data-current-pem
                      >
                        Download the certificate
                      </a>{' '}
                      <span className="muted small">(its private key stays on the server)</span>
                    </p>
                  )}
                </>
              ) : (
                <p className="muted">
                  None yet: the server makes a self-signed one when it starts.
                </p>
              )}
              <Refusal error={other.error} />
              <div className="actions">
                <button
                  type="button"
                  disabled={other.busy}
                  onClick={async () => {
                    if (
                      await ask(
                        `Replace the certificate with a new self-signed one for ${state.defaultNames.join(', ')}? Browsers will warn until people trust it.${pinned ? ` ${pinWords(pinned)}` : ''}`,
                        { yes: 'Make a new one', danger: true },
                      )
                    )
                      void other.run(() => api.selfSignedCertificate());
                  }}
                >
                  New self-signed
                </button>
              </div>
              {/* AFS-194: what the button replaces, said before it is pressed. */}
              <p className="muted small">
                New self-signed replaces the certificate in use with one the server makes for{' '}
                {state.defaultNames.join(', ')}. The one in use is kept under Before it, to roll
                back to.
              </p>
              <PinnedNote pinned={pinned} />
            </section>
            {state.previous && (
              <section className="panel" aria-labelledby="before">
                <h2 id="before">Before it</h2>
                <Details info={state.previous} />
                <div className="actions">
                  <button
                    type="button"
                    disabled={other.busy}
                    onClick={async () => {
                      if (await ask('Go back to this certificate?', { yes: 'Roll back' }))
                        void other.run(() => api.rollbackCertificate());
                    }}
                  >
                    Roll back to it
                  </button>
                </div>
              </section>
            )}
          </div>
          {state.request && (
            <div className="notice" role="status">
              <p>
                A request waits for its signed certificate.{' '}
                <a href="/api/v1/admin/certificate/request.pem" download>
                  Download the request
                </a>
              </p>
              <p>
                <button
                  type="button"
                  onClick={() => {
                    setWay('install');
                    replace.current?.scrollIntoView?.();
                  }}
                >
                  Install the signed certificate
                </button>
              </p>
            </div>
          )}
          <History turn={turn} />
          {/* AFS-144: a section of its own, ruled off from the history above it. */}
          <div ref={replace} className="panel">
            <Replace way={way} onWay={setWay} note={way ? <PinnedNote pinned={pinned} /> : null}>
              {way === 'request' && (
                <RequestForm
                  state={state}
                  onCancel={cancel}
                  onDone={replaced(
                    'The request is made. Download it for your certificate authority.',
                  )}
                />
              )}
              {way === 'install' && (
                <InstallForm
                  state={state}
                  onCancel={cancel}
                  onDone={replaced('Installed. New connections get the certificate now.')}
                />
              )}
              {way === 'pfx' && (
                <PfxForm
                  onCancel={cancel}
                  onDone={replaced('Installed. New connections get the certificate now.')}
                />
              )}
            </Replace>
          </div>
        </>
      )}
    </>
  );
}

/**
 * Shown to administrators on every page while the certificate has 30 days or fewer left. `path`:
 * looked at again on every page, so a replacement is seen at once.
 */
export function CertificateBanner({ path }: { path: string }) {
  const [info, setInfo] = useState<CertificateInfo>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: read again whenever the page changes
  useEffect(() => {
    let current = true;
    api.certificate().then(
      (s) => current && setInfo(s.tls === 'on' ? s.current?.info : undefined),
      () => current && setInfo(undefined),
    );
    return () => {
      current = false;
    };
  }, [path]);
  if (!info || info.daysLeft > WARN_DAYS || path === '/admin/certificate') return null;
  return (
    <p className={`notice ${info.daysLeft < 7 ? 'error' : ''}`} role="status">
      The server certificate{' '}
      {info.daysLeft < 0 ? 'has expired' : `ends in ${left(info).replace(' left', '')}`}.{' '}
      <Link to="/admin/certificate">Replace it</Link>
    </p>
  );
}
