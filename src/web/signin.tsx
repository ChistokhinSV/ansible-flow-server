// Sign-in with OIDC providers in the pages (AFS-30): the providers' buttons on the sign-in page,
// and the administrators' page that sets them up, with what their groups claim means here and
// who may still sign in with a password.

import { type ReactNode, useState } from 'react';
import type { Mapping, Provider, ProviderInput, SignInMethods } from '../server/auth/oidc/types';
import type { Group } from '../server/auth/users';
import { AGAIN_HINT, sameServer } from '../server/secrets/sameServer';
import { answerLost, api } from './api';
import { useChangedSince, wasOf } from './changedSince';
import { ask } from './confirm';
import { DirectoriesSection } from './directories';
import { followKey } from './flowFiles';
import { closeForm } from './router';
import {
  Copyable,
  Field,
  Form,
  Loading,
  messageOf,
  PageHead,
  Time,
  useLoad,
  useOpenerLanding,
} from './ui';

/** The sign-in page's provider buttons, and why the last sign-in failed (?error=). */
export function ProviderButtons({ methods }: { methods: { data?: SignInMethods } }) {
  const error = new URLSearchParams(window.location.search).get('error');
  // AFS-176: back to the page asked for with its query (a link to an action carries its values).
  const back =
    window.location.pathname === '/signin'
      ? '/'
      : `${window.location.pathname}${window.location.search}`;
  const providers = methods.data?.providers ?? [];
  return (
    <>
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      {providers.length > 0 && (
        <div className="providers">
          {providers.map((p) => (
            <a
              key={p.key}
              className="button primary"
              href={`/api/v2/auth/oidc/${encodeURIComponent(p.key)}/start?return=${encodeURIComponent(back)}`}
            >
              Sign in with {p.name}
            </a>
          ))}
        </div>
      )}
      {methods.data?.local === 'admins' && (
        <p className="muted">A password is for administrators only on this server.</p>
      )}
    </>
  );
}

type Draft = ProviderInput & { id?: string; secretNew: string; replaceSecret: boolean };

const EMPTY: Draft = {
  key: '',
  name: '',
  issuer: '',
  clientId: '',
  scopes: 'openid profile email',
  groupsClaim: 'groups',
  loginClaim: 'preferred_username',
  enabled: true,
  mappings: [],
  secretNew: '',
  replaceSecret: true,
};

const draftOf = (p: Provider): Draft => ({
  id: p.id,
  key: p.key,
  name: p.name,
  issuer: p.issuer,
  clientId: p.clientId,
  scopes: p.scopes,
  groupsClaim: p.groupsClaim,
  loginClaim: p.loginClaim,
  enabled: p.enabled,
  mappings: p.mappings,
  secretNew: '',
  replaceSecret: !p.hasSecret,
});

const PROVIDER_LABELS: Record<string, string> = {
  key: 'Key',
  name: 'Name',
  issuer: 'Issuer',
  clientId: 'Client ID',
  scopes: 'Scopes',
  groupsClaim: 'Groups claim',
  loginClaim: 'Login claim',
  enabled: 'Enabled',
  mappings: 'Groups and administrators',
};

/** AFS-575: what the groups of a sign-in mean here, in words: "net-admins: administrator". */
export const mappingWords = (value: unknown, groups: readonly Group[]): string =>
  ((value ?? []) as { value: string; group?: string; admin?: boolean }[])
    .map(
      (m) =>
        `${m.value}: ${[
          ...(m.admin ? ['administrator'] : []),
          ...(m.group ? [groups.find((g) => g.id === m.group)?.name ?? m.group] : []),
        ].join(' and ')}`,
    )
    .join('; ') || 'none';

export function MappingRows({
  mappings,
  groups,
  onChange,
  legend = 'What the groups claim means here',
  help,
  valueLabel = 'Claim value',
}: {
  mappings: Mapping[];
  groups: Group[];
  onChange: (m: Mapping[]) => void;
  legend?: string;
  help?: ReactNode;
  valueLabel?: string;
}) {
  const set = (i: number, m: Mapping) => onChange(mappings.map((x, j) => (j === i ? m : x)));
  return (
    <fieldset className="mappings">
      <legend>{legend}</legend>
      <p className="muted">
        {help ?? (
          <>
            Maps claim values (e.g. <code>/netops</code>) to a server group or administrator; other
            values are ignored.
          </>
        )}
      </p>
      {mappings.map((m, i) => (
        // The value is the row's name; two rows may be typed with the same one while editing.
        // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity of their own
        <div className="mapping" key={i}>
          <Field
            label={valueLabel}
            value={m.value}
            onChange={(e) => set(i, { ...m, value: e.target.value })}
            required
          />
          <div className="field">
            <label htmlFor={`map-${i}`}>Here</label>
            <select
              id={`map-${i}`}
              value={m.admin ? '__admin' : (m.group ?? '')}
              onChange={(e) =>
                set(
                  i,
                  e.target.value === '__admin'
                    ? { value: m.value, admin: true }
                    : { value: m.value, group: e.target.value },
                )
              }
              required
            >
              <option value="" disabled>
                Choose…
              </option>
              <option value="__admin">Administrator</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  Group {g.name}
                </option>
              ))}
            </select>
          </div>
          <button
            type="button"
            onClick={() => onChange(mappings.filter((_, j) => j !== i))}
            aria-label={`Remove ${m.value || 'this value'}`}
          >
            Remove
          </button>
        </div>
      ))}
      <button type="button" onClick={() => onChange([...mappings, { value: '', group: '' }])}>
        Add a value
      </button>
    </fieldset>
  );
}

function ProviderForm({
  draft,
  groups,
  onDone,
  onCancel,
}: {
  draft: Draft;
  groups: Group[];
  onDone: () => void;
  onCancel: () => void;
}) {
  const [d, setD] = useState(draft);
  const set = (change: Partial<Draft>) => setD((x) => ({ ...x, ...change }));
  // AFS-574: the client secret was given for one issuer: another asks for it again.
  const moved = !!draft.id && !draft.replaceSecret && !sameServer(draft.issuer, d.issuer);
  const body = (): Partial<ProviderInput> => ({
    key: d.key,
    name: d.name,
    issuer: d.issuer,
    clientId: d.clientId,
    scopes: d.scopes,
    groupsClaim: d.groupsClaim,
    loginClaim: d.loginClaim,
    enabled: d.enabled,
    mappings: d.mappings?.filter((m) => m.value.trim()),
    ...(d.replaceSecret || (moved && d.secretNew) ? { clientSecret: d.secretNew || null } : {}),
  });
  const [opened] = useState(() => ({ ...body(), clientSecret: null }));
  const changed = useChangedSince({
    body,
    opened,
    was: wasOf(draft, Object.keys(PROVIDER_LABELS)),
    send: (b) => api.changeOidcProvider(d.id as string, b),
    done: onDone,
    drop: onDone,
    labels: PROVIDER_LABELS,
    words: (field, value) => (field === 'mappings' ? mappingWords(value, groups) : undefined),
  });
  return (
    <section className="panel sheet" aria-label={d.id ? `Change ${d.name}` : 'Add a provider'}>
      <Form
        submit={d.id ? 'Save' : 'Add'}
        onCancel={onCancel}
        onSubmit={async () => {
          if (d.id) return changed.save();
          await api.addOidcProvider(body() as ProviderInput);
          onDone();
        }}
      >
        <Field
          label="Name"
          // AFS-195: the form takes the focus when it opens, as Add a directory does.
          autoFocus
          value={d.name}
          onChange={(e) =>
            set({
              name: e.target.value,
              // AFS-125: a new provider's key follows its name until typed.
              ...(d.id ? {} : { key: followKey(e.target.value, d.name ?? '', d.key ?? '', 40) }),
            })
          }
          required
          hint="On the sign-in button"
        />
        <Field
          label="Key"
          value={d.key}
          onChange={(e) => set({ key: e.target.value.toLowerCase() })}
          required
          pattern="[a-z0-9][a-z0-9\-]{0,39}"
          title="Lower-case letters, digits and dashes, up to 40"
          hint="In the sign-in address; lower-case letters, digits and dashes"
        />
        {/* AFS-140: the address the provider is told about, while it is added (it follows the key). */}
        {!d.id && /^[a-z0-9][a-z0-9-]{0,39}$/.test(d.key ?? '') && (
          <div className="field">
            <span>Redirect address</span>
            <Copyable
              text={`${window.location.origin}/api/v2/auth/oidc/${encodeURIComponent(d.key ?? '')}/callback`}
              label="the redirect address"
            />
            <small className="muted">
              Give it to the provider as the redirect (callback) address. A server set up with
              another public address shows that one once the provider is added.
            </small>
          </div>
        )}
        <Field
          label="Issuer"
          value={d.issuer}
          onChange={(e) => set({ issuer: e.target.value })}
          required
          type="url"
          hint="e.g. https://login.example.net/realms/net, or https://login.microsoftonline.com/<tenant>/v2.0"
        />
        <Field
          label="Client id"
          value={d.clientId}
          onChange={(e) => set({ clientId: e.target.value })}
          required
        />
        {d.replaceSecret || moved ? (
          <Field
            label="Client secret"
            name="clientSecret"
            type="password"
            autoComplete="off"
            value={d.secretNew}
            onChange={(e) => set({ secretNew: e.target.value })}
            hint={
              moved ? AGAIN_HINT : 'Kept sealed and never shown again; empty for a public client'
            }
          />
        ) : (
          <p>
            A client secret is kept.{' '}
            <button type="button" onClick={() => set({ replaceSecret: true })}>
              Replace it
            </button>
          </p>
        )}
        <Field
          label="Scopes"
          value={d.scopes}
          onChange={(e) => set({ scopes: e.target.value })}
          required
          hint="openid and what the claims need (e.g. groups)"
        />
        <Field
          label="Groups claim"
          value={d.groupsClaim}
          onChange={(e) => set({ groupsClaim: e.target.value })}
          required
        />
        <Field
          label="Login claim"
          value={d.loginClaim}
          onChange={(e) => set({ loginClaim: e.target.value })}
          required
          hint="A new person's login comes from it (else the email, else the subject)"
        />
        <label className="choice">
          <input
            type="checkbox"
            checked={!!d.enabled}
            onChange={(e) => set({ enabled: e.target.checked })}
          />{' '}
          {/* AFS-305: what unticking does: the provider is off, not only left off the page. */}
          People may sign in with it
          <small className="muted">
            {' '}
            · off: nobody signs in with it, and it is not on the sign-in page
          </small>
        </label>
        <MappingRows
          mappings={d.mappings ?? []}
          groups={groups}
          onChange={(mappings) => set({ mappings })}
        />
        {changed.notice}
      </Form>
    </section>
  );
}

/** The administrators' page: providers, and who signs in with a password. */
export function SignInPage() {
  const providers = useLoad(api.oidcProviders, []);
  const groups = useLoad(api.groups, []);
  const local = useLoad(api.localSignIn, []);
  const [editing, setEditing] = useState<Draft>();
  const [note, setNote] = useState<Record<string, string>>({});
  const [error, setError] = useState<string>();
  // AFS-307: why Administrators only was not set, said in the Passwords section.
  const [passwordsSaid, setPasswordsSaid] = useState<string>();
  // AFS-312: after Add, Save, Cancel or Remove the focus goes back to a button of the section.
  const landing = useOpenerLanding<HTMLElement>();
  const groupName = (id?: string) =>
    groups.data?.find((g) => g.id === id)?.name ?? 'a removed group';
  return (
    <>
      <PageHead help="people-and-sign-in.md" title="Sign-in" />
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      <section className="panel" aria-labelledby="providers" ref={landing.ref}>
        {/* AFS-144: each section's add button at its head, the same as Add a directory. */}
        <div className="section-head">
          <h2 id="providers">Providers</h2>
          {!editing && (
            <button
              type="button"
              className="primary"
              data-opens="new"
              onClick={() => setEditing({ ...EMPTY })}
            >
              Add a provider
            </button>
          )}
        </div>
        {editing && (
          <ProviderForm
            key={editing.id ?? 'new'}
            draft={editing}
            groups={groups.data ?? []}
            onCancel={() => {
              setEditing(undefined);
              landing.back(editing.id);
            }}
            onDone={() => {
              setEditing(undefined);
              providers.reload();
              landing.back(editing.id);
            }}
          />
        )}
        <Loading state={providers} />
        {providers.data?.length === 0 && (
          <p className="muted">None yet: people sign in with a password.</p>
        )}
        {providers.data?.map((p) => (
          <article key={p.id} className="provider" aria-label={p.name}>
            <div className="section-head">
              <h3>
                {p.name} {!p.enabled && <span className="tag">off</span>}
              </h3>
              <div className="actions">
                <button
                  type="button"
                  data-opens={p.id}
                  aria-label={`Change ${p.name}`}
                  onClick={() => {
                    if (editing?.id !== p.id) closeForm(editing, () => setEditing(draftOf(p)));
                  }}
                >
                  Change
                </button>
                <button
                  type="button"
                  aria-label={`Test ${p.name}`}
                  onClick={async () => {
                    setNote((n) => ({ ...n, [p.id]: 'Asking the provider…' }));
                    const t = await api
                      .testOidcProvider(p.id)
                      .catch((e) => ({ ok: false, message: messageOf(e) }));
                    setNote((n) => ({
                      ...n,
                      // AFS-307: Test reads the issuer's discovery only: it says so, and does not
                      // pass a wrong client id or secret as working.
                      [p.id]: t.ok
                        ? `The issuer answers: ${'issuer' in t ? t.issuer : ''}${'pkce' in t && !t.pkce ? ' (it does not say it supports PKCE)' : ''}. Only its discovery was read: the client ID and secret are first checked when someone signs in.`
                        : (t.message ?? 'It does not answer'),
                    }));
                  }}
                >
                  Test
                </button>
                <button
                  type="button"
                  className="danger"
                  onClick={async () => {
                    if (
                      !(await ask(
                        `Remove ${p.name}? Its people stay; the groups and administrator rights it gave go.`,
                        { yes: 'Remove', danger: true },
                      ))
                    )
                      return;
                    try {
                      await api.deleteOidcProvider(p.id);
                      providers.reload();
                      landing.back();
                    } catch (e) {
                      setError(messageOf(e));
                    }
                  }}
                  aria-label={`Remove ${p.name}`}
                >
                  Remove
                </button>
              </div>
            </div>
            <dl className="facts">
              <dt>Issuer</dt>
              <dd>
                <code>{p.issuer}</code>
              </dd>
              <dt>Client</dt>
              <dd>
                <code>{p.clientId}</code> {p.hasSecret ? '(with a secret)' : '(public, PKCE only)'}
              </dd>
              <dt>Register this</dt>
              <dd>
                {p.redirectUri && <Copyable text={p.redirectUri} label="the redirect address" />}
              </dd>
              <dt>Groups claim</dt>
              <dd>
                <code>{p.groupsClaim}</code>:{' '}
                {p.mappings.length
                  ? p.mappings
                      .map((m) => `${m.value} → ${m.admin ? 'administrator' : groupName(m.group)}`)
                      .join('; ')
                  : 'no values mean anything here'}
              </dd>
              <dt>Changed</dt>
              <dd>
                <Time at={p.updatedAt} />
              </dd>
            </dl>
            {note[p.id] && <p aria-live="polite">{note[p.id]}</p>}
          </article>
        ))}
      </section>
      <DirectoriesSection groups={groups.data ?? []} />
      <section className="panel" aria-labelledby="passwords">
        <h2 id="passwords">Passwords</h2>
        <Loading state={local} />
        {local.data && (
          <fieldset>
            <legend>Who may sign in with a password</legend>
            {(['all', 'admins'] as const).map((v) => (
              <label key={v} className="choice">
                <input
                  type="radio"
                  name="local"
                  checked={local.data?.local === v}
                  onChange={async () => {
                    setPasswordsSaid(undefined);
                    if (v === 'admins') {
                      // AFS-307: with no provider and no directory on, nobody else could sign in:
                      // refused here, before it is asked (the server refuses it too). Read now: one
                      // may have been added or turned on below since the page was read.
                      const ways = await Promise.all([api.oidcProviders(), api.directories()])
                        .then(([p, d]) => [...p, ...d].filter((x) => x.enabled).map((x) => x.name))
                        .catch(() => undefined);
                      if (ways && !ways.length) {
                        setPasswordsSaid(
                          'Not set: no sign-in provider or directory is on, so nobody but administrators could sign in. Add one above, or turn one on, first.',
                        );
                        return;
                      }
                      // AFS-134: this one signs people out of their passwords: asked first.
                      if (
                        !(await ask(
                          `Only administrators keep signing in with a password. Everyone else must sign in with ${ways ? ways.join(' or ') : 'a provider or a directory'} from now on. Go on?`,
                          { yes: 'Administrators only', danger: true },
                        ))
                      )
                        return;
                    }
                    try {
                      await api.setLocalSignIn(v);
                      local.reload();
                    } catch (e) {
                      setPasswordsSaid(messageOf(e));
                      if (answerLost(e)) local.reload();
                    }
                  }}
                />{' '}
                {v === 'all'
                  ? 'Everyone with one'
                  : 'Administrators only (everyone else signs in with a provider or a directory)'}
              </label>
            ))}
          </fieldset>
        )}
        {passwordsSaid && (
          <p className="notice error" role="alert" data-passwords-said>
            {passwordsSaid}
          </p>
        )}
      </section>
    </>
  );
}
