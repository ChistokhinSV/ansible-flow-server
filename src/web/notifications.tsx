// Notifications, for administrators (AFS-29): the delivery log (each message, where it went, and
// how it went, with a retry for those given up on) and, on a second tab, how the server sends (the
// mail server, the key webhooks are signed with) and a test message. The log comes first: it is
// what is looked at day to day; the settings are made once (AFS-88).
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { deliveryCursor, smtpAddress } from '../server/notify/types';
import { AGAIN_HINT, sameServer } from '../server/secrets/sameServer';
import { api, type Delivery, type NotifySettings, type SmtpSecurity } from './api';
import { ask } from './confirm';
import { Link } from './router';
import {
  Copyable,
  Field,
  Form,
  Loading,
  messageOf,
  PageHead,
  Scroll,
  Tabs,
  Time,
  useFocusLanding,
  useLoad,
} from './ui';

const EVENT_LABEL: Record<string, string> = {
  'approval.waiting': 'approval waits',
  'approval.decided': 'approval decided',
  'run.ended': 'run ended',
  'run.out-of-contact': 'run out of contact',
  'schedule.refused': 'schedule did not run',
  'link.refused': 'signed link did not run',
  'project.commits-lost': 'commits gone from the source',
  'certificate.expiring': 'certificate',
  'stream.failing': 'event stream failing',
  'worker.offline': 'worker offline',
  test: 'test',
};
const TONE: Record<string, string> = { sent: 'ok', failed: 'bad', pending: 'busy' };

function SmtpForm({
  settings,
  onSaved,
  more,
}: {
  settings: NotifySettings;
  onSaved(): void;
  /** AFS-101: Turn email off, in the same row as Save. */
  more?: ReactNode;
}) {
  const smtp = settings.smtp;
  const [host, setHost] = useState(smtp?.host ?? '');
  const [security, setSecurity] = useState<SmtpSecurity>(smtp?.security ?? 'starttls');
  const [port, setPort] = useState(String(smtp?.port ?? ''));
  const [user, setUser] = useState(smtp?.user ?? '');
  const [password, setPassword] = useState('');
  const [from, setFrom] = useState(smtp?.from ?? '');
  const securityId = useId();
  // R2T4-7: the password was given for one mail server: another asks for it again.
  const moved =
    !!smtp?.hasPassword &&
    !sameServer(
      smtpAddress(smtp),
      smtpAddress({ host, security, port: port.trim() ? Number(port) : undefined }),
    );
  const kept = smtp?.hasPassword ? 'Kept. Type a new one to replace it.' : undefined;
  return (
    <Form
      more={more}
      submit="Save the mail server"
      onSubmit={async () => {
        await api.setSmtp({
          host,
          security,
          ...(port.trim() ? { port: Number(port) } : {}),
          user: user.trim() || null,
          // Left empty: the password stays as it is.
          ...(password ? { password } : {}),
          from,
        });
        setPassword('');
        onSaved();
      }}
    >
      <Field label="Mail server" value={host} onChange={(e) => setHost(e.target.value)} required />
      <div className="field">
        <label htmlFor={securityId}>Security</label>
        <select
          id={securityId}
          value={security}
          onChange={(e) => setSecurity(e.target.value as SmtpSecurity)}
        >
          <option value="starttls">STARTTLS, required (port 587)</option>
          <option value="tls">TLS from the start (port 465)</option>
          <option value="none">As the server allows (a relay on the network)</option>
        </select>
      </div>
      <Field
        label="Port"
        inputMode="numeric"
        value={port}
        onChange={(e) => setPort(e.target.value)}
        placeholder={security === 'tls' ? '465' : '587'}
      />
      <Field label="User" value={user} onChange={(e) => setUser(e.target.value)} />
      <Field
        label="Password"
        name="password"
        type="password"
        autoComplete="new-password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        hint={moved && user.trim() ? AGAIN_HINT : moved ? undefined : kept}
      />
      <Field
        label="Sender"
        value={from}
        onChange={(e) => setFrom(e.target.value)}
        placeholder="Flow Server <flows@example.net>"
        required
      />
    </Form>
  );
}

function TestForm({ onSent }: { onSent(): void }) {
  const [channel, setChannel] = useState<'email' | 'webhook'>('email');
  const [to, setTo] = useState('');
  const [result, setResult] = useState<Delivery>();
  const channelId = useId();
  return (
    <Form
      submit="Send a test"
      keeps={false}
      onSubmit={async () => {
        setResult(undefined);
        setResult(await api.testNotification(channel, to.trim() || undefined));
        onSent();
      }}
    >
      <div className="field">
        <label htmlFor={channelId}>By</label>
        <select
          id={channelId}
          value={channel}
          onChange={(e) => {
            setChannel(e.target.value as 'email' | 'webhook');
            // AFS-305: a result is of the test that was sent, not of what is picked now.
            setResult(undefined);
          }}
        >
          <option value="email">email</option>
          <option value="webhook">webhook</option>
        </select>
      </div>
      <Field
        label="To"
        value={to}
        onChange={(e) => {
          setTo(e.target.value);
          setResult(undefined);
        }}
        hint={`Empty: your own ${channel === 'email' ? 'email address' : 'webhook'}`}
      />
      {result && (
        <p className={`notice ${result.status === 'sent' ? 'ok' : 'error'}`} role="status">
          {result.status === 'sent'
            ? `Sent to ${result.target}.`
            : // AFS-194: two sentences: "Not sent: Not reachable: …" said "not" twice in a row.
              // AFS-307: a shortened address ends in "…": no full stop after it ("…. Not").
              `Not sent to ${result.target}${/[.…]$/.test(result.target) ? '' : '.'} ${(result.lastError ?? 'No answer yet').replace(/[^.]$/, '$&.')}`}
        </p>
      )}
    </Form>
  );
}

function WebhookKey({ has, onMade }: { has: boolean; onMade(): void }) {
  const [made, setMade] = useState<string>();
  const [error, setError] = useState<string>();
  return (
    <>
      <p>
        {has
          ? 'Webhooks are signed: receivers check the X-AFS-Signature header with the key.'
          : 'Webhooks go unsigned until there is a key.'}
      </p>
      {made && (
        <p className="notice" role="status">
          The new key, shown this once: <Copyable text={made} label="the key" />
        </p>
      )}
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      <button
        type="button"
        onClick={async () => {
          if (
            has &&
            !(await ask('Make a new key? Receivers checking the old one will refuse.', {
              yes: 'Make a new key',
              danger: true,
            }))
          )
            return;
          try {
            setMade(await api.newWebhookKey());
            onMade();
          } catch (e) {
            setError(messageOf(e));
          }
        }}
      >
        {has ? 'Make a new key' : 'Make a key'}
      </button>
    </>
  );
}

const BASE = '/admin/notifications';
/** AFS-305: how many messages the server gives at once (its default). */
const LOG_PAGE = 50;
/** A given-up message marks the Delivery log's tab for a day. */
const DAY_MS = 86_400_000;
const SETTINGS = `${BASE}/settings`;

/** In a few words: can the server send at all, and can a receiver trust what it gets. */
function Standing({ settings }: { settings: NotifySettings }) {
  return (
    <p className="statusline">
      {settings.smtp ? (
        <span>Email goes through {settings.smtp.host}</span>
      ) : (
        <span>
          Email is not set up: no email is sent. <Link to={SETTINGS}>Set it up</Link>
        </span>
      )}
      <span>{settings.webhookKey ? 'Webhooks are signed' : 'Webhooks are not signed'}</span>
      {!settings.publicUrl && <span>Messages carry no links</span>}
    </p>
  );
}

/** What the log says when no message has the status chosen. */
const EMPTY_BY_STATUS: Record<string, string> = {
  pending: 'No message is being tried.',
  sent: 'No message was sent.',
  failed: 'No message was given up.',
};

function DeliveryLog({
  list: newest,
  status,
  onStatus,
  onChanged,
}: {
  list?: Delivery[];
  status: string;
  onStatus(status: string): void;
  onChanged(): void;
}) {
  const statusId = useId();
  // AFS-305: the server gives the newest LOG_PAGE; older ones come a page at a time.
  const [older, setOlder] = useState<Delivery[]>([]);
  const [more, setMore] = useState(true);
  const [olderError, setOlderError] = useState<string>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new filter starts from the newest
  useEffect(() => {
    setOlder([]);
    setMore(true);
  }, [status]);
  // The newest page is read again on a timer: what new messages push off its end stays shown, once
  // older ones are. It would be on neither page.
  const shown = useRef<Delivery[]>([]);
  useEffect(() => {
    const before = shown.current;
    shown.current = newest ?? [];
    setOlder((kept) =>
      kept.length
        ? [
            ...before.filter((b) => ![...(newest ?? []), ...kept].some((n) => n.id === b.id)),
            ...kept,
          ]
        : kept,
    );
  }, [newest]);
  const list = newest && [...newest, ...older.filter((o) => !newest.some((n) => n.id === o.id))];
  const last = list?.at(-1);
  // AFS-485: Show older goes with the last page: the focus stays on the line it was in.
  const land = useFocusLanding();
  const count = useRef<HTMLParagraphElement>(null);
  const showOlder = async () => {
    if (!last) return;
    setOlderError(undefined);
    try {
      const page = await api.deliveries({
        ...(status ? { status } : {}),
        before: deliveryCursor(last),
      });
      setOlder([...older, ...page]);
      setMore(page.length >= LOG_PAGE);
    } catch (e) {
      setOlderError(messageOf(e));
    }
  };
  return (
    <section aria-labelledby="log">
      <h2 id="log" className="sr-only">
        Delivery log
      </h2>
      <div className="filters">
        <label className="inline" htmlFor={statusId}>
          Status{' '}
          <select id={statusId} value={status} onChange={(e) => onStatus(e.target.value)}>
            <option value="">all</option>
            <option value="pending">being tried</option>
            <option value="sent">sent</option>
            <option value="failed">given up</option>
          </select>
        </label>
      </div>
      {list?.length === 0 && (
        // AFS-370: said in the words of the status chosen.
        <p className="empty">{EMPTY_BY_STATUS[status] ?? 'No message yet.'}</p>
      )}
      {!!list?.length && (
        <Scroll>
          <table>
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">What</th>
                <th scope="col">To</th>
                <th scope="col">Status</th>
                <th scope="col">Why</th>
              </tr>
            </thead>
            <tbody>
              {list.map((d) => (
                <tr key={d.id}>
                  <td>
                    <Time at={d.createdAt} />
                  </td>
                  <td>
                    {EVENT_LABEL[d.event] ?? d.event}
                    <div className="muted">
                      {d.run ? <Link to={`/runs/${d.run}`}>{d.subject}</Link> : d.subject}
                    </div>
                  </td>
                  <td>
                    {d.recipient}
                    {/* AFS-144: a test is sent to an address, not a person: said once. */}
                    <div className="muted">
                      {!d.target
                        ? ''
                        : d.target === d.recipient
                          ? d.channel
                          : `${d.channel}: ${d.target}`}
                    </div>
                    {/* R4T6-1: told in place of others: why. */}
                    {d.why && <div className="muted">{d.why}</div>}
                  </td>
                  <td>
                    <span className={`badge ${TONE[d.status] ?? ''}`}>
                      {d.status === 'pending'
                        ? 'being tried'
                        : d.status === 'failed'
                          ? d.target
                            ? 'given up'
                            : 'told to nobody'
                          : 'sent'}
                    </span>
                    {d.attempts > 1 && <div className="muted">{d.attempts} tries</div>}
                  </td>
                  <td className="detail">
                    {d.lastError ?? (d.status === 'sent' ? <span className="muted">—</span> : null)}
                    {d.status === 'pending' && d.nextAt && d.attempts > 0 && (
                      <div className="muted">
                        Next try <Time at={d.nextAt} />
                      </div>
                    )}
                    {d.status === 'failed' && d.target && (
                      <div>
                        <button
                          type="button"
                          onClick={async () => {
                            await api.retryDelivery(d.id).catch(() => undefined);
                            onChanged();
                          }}
                        >
                          Try again
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroll>
      )}
      {!!list?.length && (
        <p className="muted small" data-log-count ref={count} tabIndex={-1}>
          {list.length >= LOG_PAGE && more
            ? `The newest ${list.length} messages, newest first.`
            : `${list.length === 1 ? '1 message' : `${list.length} messages`}, newest first: all there are${status ? ' with this status' : ''}.`}{' '}
          {list.length >= LOG_PAGE && more && (
            <button
              type="button"
              className="link"
              onClick={() =>
                void showOlder().then(() =>
                  land(() => count.current?.querySelector('button') ?? count.current),
                )
              }
            >
              Show older
            </button>
          )}
        </p>
      )}
      {olderError && (
        <p className="notice error" role="alert">
          {olderError}
        </p>
      )}
    </section>
  );
}

function Settings({
  settings,
  onChanged,
  onSent,
}: {
  settings: NotifySettings;
  onChanged(): void;
  onSent(): void;
}) {
  return (
    <>
      {!settings.publicUrl && (
        <p className="notice">
          Messages carry no links: set AFS_PUBLIC_URL to the address people open the server at.
        </p>
      )}
      <div className="columns">
        <section className="panel" aria-labelledby="mail">
          <h2 id="mail">Email</h2>
          {!settings.smtp && (
            <p className="muted">No mail server yet: the server sends no email.</p>
          )}
          <SmtpForm
            settings={settings}
            onSaved={onChanged}
            more={
              settings.smtp && (
                // AFS-153: what it does said on it, in its hint and in its question.
                <button
                  type="button"
                  title="Forget the mail server: the server sends no email to anyone until one is saved again. Webhooks still go."
                  onClick={async () => {
                    if (
                      !(await ask(
                        'Turn email off for the whole server? The mail server settings are removed, and nobody gets email until a mail server is saved again. Webhooks still go.',
                        { yes: 'Turn email off', danger: true },
                      ))
                    )
                      return;
                    await api.clearSmtp().catch(() => undefined);
                    onChanged();
                  }}
                >
                  Turn email off
                </button>
              )
            }
          />
          {settings.smtp && (
            // AFS-194: what Turn email off does, said beside it and not only in its tooltip.
            <p className="muted small">
              Turn email off forgets the mail server: nobody gets email until one is saved again.
              Webhooks still go.
            </p>
          )}
        </section>
        <section className="panel" aria-labelledby="hooks">
          <h2 id="hooks">Webhooks</h2>
          <p className="muted">
            A webhook gets the event as JSON, with a <code>text</code> line chat tools show.
          </p>
          <WebhookKey has={settings.webhookKey} onMade={onChanged} />
        </section>
        <section className="panel" aria-labelledby="test">
          <h2 id="test">Test</h2>
          <p className="muted">
            How it went is in the <Link to={BASE}>delivery log</Link>.
          </p>
          <TestForm onSent={onSent} />
        </section>
      </div>
    </>
  );
}

export function NotificationsPage({ tab }: { tab: 'log' | 'settings' }) {
  const settings = useLoad(() => api.notifySettings(), []);
  // The log is read on both tabs: its tab is marked while a message was given up on.
  const [status, setStatus] = useState('');
  const list = useLoad(() => api.deliveries({ ...(status ? { status } : {}) }), [status]);
  // Messages go out in the background: the log is looked at again now and then.
  useEffect(() => {
    const timer = setInterval(list.poll, 15_000);
    return () => clearInterval(timer);
  }, [list.poll]);
  // A filter that leaves the given-up ones out says nothing about them: the mark stays as it was.
  // AFS-305: only a message given up on in the last day marks it, not one long past.
  const [gaveUp, setGaveUp] = useState(false);
  useEffect(() => {
    if (list.data && (status === '' || status === 'failed'))
      setGaveUp(
        list.data.some(
          (d) =>
            d.status === 'failed' &&
            // AFS-307: a test the administrator sent was said where it was sent: not a mark.
            d.event !== 'test' &&
            Date.now() - Date.parse(d.createdAt) < DAY_MS,
        ),
      );
  }, [list.data, status]);
  const s = settings.data;
  return (
    <>
      <PageHead help="notifications.md" title="Notifications" />
      <Tabs
        label="Notifications"
        base={BASE}
        current={tab === 'settings' ? 'settings' : ''}
        tabs={[
          { key: '', label: 'Delivery log', alert: gaveUp },
          { key: 'settings', label: 'Settings' },
        ]}
      />
      <Loading state={settings} />
      {tab === 'settings' ? (
        s && <Settings settings={s} onChanged={settings.reload} onSent={list.reload} />
      ) : (
        <>
          {s && <Standing settings={s} />}
          <DeliveryLog
            list={list.data}
            status={status}
            onStatus={setStatus}
            onChanged={list.reload}
          />
          <Loading state={list} />
        </>
      )}
    </>
  );
}
