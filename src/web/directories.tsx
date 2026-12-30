// LDAP and Active Directory directories on the Sign-in page (AFS-31): administrators add one from
// a preset (Active Directory, OpenLDAP), map its groups to server groups or administrator, test
// it (with a login: what is found for it), and sync its people now.

import { useState } from 'react';
import {
  type Directory,
  type DirectoryInput,
  type DirectoryTest,
  PRESETS,
} from '../server/auth/ldap/types';
import type { Group } from '../server/auth/users';
import { AGAIN_HINT, sameServer } from '../server/secrets/sameServer';
import { api } from './api';
import { useChangedSince, wasOf } from './changedSince';
import { ask } from './confirm';
import { followKey } from './flowFiles';
import { closeForm } from './router';
import { MappingRows, mappingWords } from './signin';
import { Field, Form, Labelled, Loading, messageOf, Time, useLoad, useOpenerLanding } from './ui';

type Draft = DirectoryInput & { id?: string; replacePassword: boolean };

const EMPTY: Draft = {
  key: '',
  name: '',
  url: 'ldaps://',
  startTls: false,
  bindDn: '',
  bindPassword: '',
  userBase: '',
  groupBase: '',
  syncMinutes: 60,
  enabled: true,
  mappings: [],
  replacePassword: true,
  ...PRESETS['active-directory'],
};

/** AFS-305: an Active Directory, by what its preset sets (an OpenLDAP one has none of it). */
export const isActiveDirectory = (d: Partial<Draft>): boolean =>
  !!d.adDisabled || d.idAttr === 'objectGUID' || /sAMAccountName/i.test(d.userFilter ?? '');

const draftOf = (d: Directory): Draft => ({
  id: d.id,
  key: d.key,
  name: d.name,
  url: d.url,
  startTls: d.startTls,
  bindDn: d.bindDn ?? '',
  bindPassword: '',
  userBase: d.userBase,
  userFilter: d.userFilter,
  idAttr: d.idAttr,
  loginAttr: d.loginAttr,
  nameAttr: d.nameAttr,
  emailAttr: d.emailAttr,
  groupMode: d.groupMode,
  groupBase: d.groupBase ?? '',
  groupFilter: d.groupFilter ?? '',
  adDisabled: d.adDisabled,
  syncMinutes: d.syncMinutes,
  enabled: d.enabled,
  mappings: d.mappings,
  replacePassword: !d.hasBindPassword,
});

const DIRECTORY_LABELS: Record<string, string> = {
  key: 'Key',
  name: 'Name',
  url: 'Address',
  startTls: 'StartTLS',
  bindDn: 'Service account',
  userBase: 'People under',
  userFilter: 'Person filter',
  idAttr: 'Id attribute',
  loginAttr: 'Login attribute',
  nameAttr: 'Name attribute',
  emailAttr: 'Email attribute',
  groupMode: 'How groups are found',
  groupBase: 'Groups under',
  groupFilter: 'Group filter',
  adDisabled: 'Accounts disabled in Active Directory',
  syncMinutes: 'Sync every (minutes)',
  enabled: 'Enabled',
  mappings: 'Groups and administrators',
};

function DirectoryForm({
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
  // AFS-574: the password was given for one server: another asks for it again. Left empty, the server
  // says so; only "Replace it" with nothing typed takes the password away.
  const moved = !!draft.id && !draft.replacePassword && !sameServer(draft.url, d.url);
  const body = (): Partial<DirectoryInput> => {
    const { id: _id, replacePassword, bindPassword, ...rest } = d;
    return {
      ...rest,
      bindDn: d.bindDn || null,
      groupBase: d.groupMode === 'search' ? d.groupBase || null : null,
      groupFilter: d.groupMode === 'search' ? d.groupFilter || null : null,
      mappings: d.mappings?.filter((m) => m.value.trim()),
      ...(replacePassword || (moved && bindPassword) ? { bindPassword: bindPassword || null } : {}),
    };
  };
  const [opened] = useState(() => ({ ...body(), bindPassword: null }));
  const changed = useChangedSince({
    body,
    opened,
    was: wasOf(draft, Object.keys(DIRECTORY_LABELS)),
    send: (b) => api.changeDirectory(d.id as string, b),
    done: onDone,
    drop: onDone,
    labels: DIRECTORY_LABELS,
    words: (field, value) => (field === 'mappings' ? mappingWords(value, groups) : undefined),
  });
  // AFS-305: what only Active Directory has (disabled accounts, nested groups in a search) is
  // offered for it only: an OpenLDAP directory showed AD's option and hint.
  const [ad, setAd] = useState(() => isActiveDirectory(draft));
  const text = (label: string, key: keyof Draft, hint?: string, required = true) => (
    <Field
      label={label}
      value={String(d[key] ?? '')}
      onChange={(e) => set({ [key]: e.target.value } as Partial<Draft>)}
      required={required}
      {...(hint ? { hint } : {})}
    />
  );
  // AFS-140: a filter is long (Active Directory's person filter): several lines, the whole width.
  const filter = (label: string, key: 'userFilter' | 'groupFilter', hint: string) => (
    <Labelled label={label} hint={hint} name={key}>
      {(props) => (
        <textarea
          {...props}
          name={key}
          className="mono filter-text"
          rows={3}
          spellCheck={false}
          value={String(d[key] ?? '')}
          onChange={(e) => set({ [key]: e.target.value } as Partial<Draft>)}
          required
        />
      )}
    </Labelled>
  );
  return (
    <section className="panel sheet" aria-label={d.id ? `Change ${d.name}` : 'Add a directory'}>
      <Form
        submit={d.id ? 'Save' : 'Add'}
        onCancel={onCancel}
        onSubmit={async () => {
          if (d.id) return changed.save();
          await api.addDirectory(body() as DirectoryInput);
          onDone();
        }}
      >
        {!d.id && (
          <div className="field">
            <label htmlFor="dir-preset">Kind</label>
            {/* AFS-156: the form takes the focus when it opens, as Give access now does. */}
            <select
              id="dir-preset"
              // biome-ignore lint/a11y/noAutofocus: the form was opened by its button just now
              autoFocus
              onChange={(e) => {
                set({ ...PRESETS[e.target.value as keyof typeof PRESETS] });
                setAd(e.target.value === 'active-directory');
              }}
              defaultValue="active-directory"
            >
              <option value="active-directory">Active Directory</option>
              <option value="openldap">OpenLDAP</option>
            </select>
          </div>
        )}
        <Field
          label="Name"
          autoFocus={!!d.id}
          value={d.name ?? ''}
          onChange={(e) =>
            set({
              name: e.target.value,
              // AFS-125: a new directory's key follows its name until typed.
              ...(d.id ? {} : { key: followKey(e.target.value, d.name ?? '', d.key ?? '', 40) }),
            })
          }
          required
          hint="Said where people see it"
        />
        <Field
          label="Key"
          value={d.key}
          onChange={(e) => set({ key: e.target.value.toLowerCase() })}
          required
          pattern="[a-z0-9][a-z0-9\-]{0,39}"
        />
        {text('Address', 'url', 'ldaps://dc1.example.net:636; ldap:// only with StartTLS')}
        <label className="choice">
          <input
            type="checkbox"
            checked={!!d.startTls}
            onChange={(e) => set({ startTls: e.target.checked })}
          />{' '}
          StartTLS (for an ldap:// address)
        </label>
        {text(
          'Service account DN',
          'bindDn',
          'The account that searches; empty: an anonymous search',
          false,
        )}
        {d.replacePassword || moved ? (
          <Field
            label="Service account password"
            name="bindPassword"
            type="password"
            autoComplete="off"
            value={d.bindPassword ?? ''}
            onChange={(e) => set({ bindPassword: e.target.value })}
            hint={moved ? AGAIN_HINT : 'Kept sealed and never shown again'}
          />
        ) : (
          <p>
            A service account password is kept.{' '}
            <button type="button" onClick={() => set({ replacePassword: true })}>
              Replace it
            </button>
          </p>
        )}
        {/* AFS-307: an example in the kind's own form (OpenLDAP's is lower case, ou=people). */}
        {text(
          'Where people are',
          'userBase',
          ad ? 'OU=Staff,DC=example,DC=net' : 'ou=people,dc=example,dc=net',
        )}
        {filter('Person filter', 'userFilter', '{login} is where the typed login goes')}
        {text(
          'Id attribute',
          'idAttr',
          'Stays the same when a person is renamed: objectGUID, entryUUID',
        )}
        {text('Login attribute', 'loginAttr')}
        {text('Name attribute', 'nameAttr')}
        {text('Email attribute', 'emailAttr')}
        <div className="field">
          <label htmlFor="dir-groups">Groups from</label>
          <select
            id="dir-groups"
            value={d.groupMode}
            onChange={(e) => set({ groupMode: e.target.value as 'memberof' | 'search' })}
          >
            <option value="search">
              {ad ? 'A search of the groups (nested groups too)' : 'A search of the groups'}
            </option>
            <option value="memberof">The person's memberOf</option>
          </select>
        </div>
        {d.groupMode === 'search' && (
          <>
            {text('Where groups are', 'groupBase')}
            {filter('Group filter', 'groupFilter', "{dn} is where the person's DN goes")}
          </>
        )}
        {(ad || d.adDisabled) && (
          <label className="choice">
            <input
              type="checkbox"
              checked={!!d.adDisabled}
              onChange={(e) => set({ adDisabled: e.target.checked })}
            />{' '}
            Accounts disabled in Active Directory cannot sign in
          </label>
        )}
        <Field
          label="Sync every (minutes)"
          type="number"
          min={0}
          max={10080}
          value={String(d.syncMinutes ?? 60)}
          onChange={(e) => set({ syncMinutes: Number(e.target.value) })}
          hint="Names, groups and administrator follow the directory; those it no longer has are disabled, signed in or not. 0: only at sign-in"
        />
        <label className="choice">
          <input
            type="checkbox"
            checked={!!d.enabled}
            onChange={(e) => set({ enabled: e.target.checked })}
          />{' '}
          People may sign in with it
        </label>
        <MappingRows
          mappings={d.mappings ?? []}
          groups={groups}
          onChange={(mappings) => set({ mappings })}
          legend="What the directory's groups are here"
          valueLabel="Directory group"
          help={
            <>
              Maps group names (<code>netops</code>) or DNs to a server group or administrator;
              synced on sign-in and schedule.
            </>
          }
        />
        {changed.notice}
      </Form>
    </section>
  );
}

function TestBox({ id }: { id: string }) {
  const [login, setLogin] = useState('');
  const [result, setResult] = useState<DirectoryTest>();
  const [busy, setBusy] = useState(false);
  return (
    <details className="test-box">
      <summary>Test the directory</summary>
      <Field
        label="Test with a login (optional)"
        value={login}
        onChange={(e) => setLogin(e.target.value)}
        hint="Shows the entry found and its groups; no password is asked"
      />
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setResult(
            await api
              .testDirectory(id, login.trim() || undefined)
              .catch((e) => ({ ok: false, message: messageOf(e) })),
          );
          setBusy(false);
        }}
      >
        {busy ? 'Asking…' : 'Test'}
      </button>
      {result && (
        <div aria-live="polite" className={result.ok ? '' : 'notice error'}>
          <p>{result.message}</p>
          {result.person && (
            <dl className="facts">
              <dt>Entry</dt>
              <dd>
                <code>{result.person.dn}</code>
                {result.person.disabled ? ' (disabled in the directory)' : ''}
              </dd>
              <dt>Name</dt>
              <dd>
                {result.person.name ?? '—'} {result.person.email ? `· ${result.person.email}` : ''}
              </dd>
              <dt>Groups</dt>
              <dd>{result.person.groups.length ? result.person.groups.join('; ') : 'none'}</dd>
              <dt>Here</dt>
              <dd>
                {result.person.mapped.length
                  ? result.person.mapped.join(', ')
                  : 'no group, not an administrator'}
              </dd>
            </dl>
          )}
        </div>
      )}
    </details>
  );
}

/** The directories, in the order sign-in tries them. */
export function DirectoriesSection({ groups }: { groups: Group[] }) {
  const list = useLoad(api.directories, []);
  const [editing, setEditing] = useState<Draft>();
  const [note, setNote] = useState<Record<string, string>>({});
  const [error, setError] = useState<string>();
  // AFS-312: after Add, Save, Cancel or Remove the focus goes back to a button of the section.
  const landing = useOpenerLanding<HTMLElement>();
  const groupName = (id?: string) => groups.find((g) => g.id === id)?.name ?? 'a removed group';
  return (
    <section className="panel" aria-labelledby="directories" ref={landing.ref}>
      {/* AFS-102: the section's action at its head, as Add a provider is at the page's. */}
      <div className="section-head">
        <h2 id="directories">Directories (LDAP, Active Directory)</h2>
        {!editing && (
          <button
            type="button"
            className="primary"
            data-opens="new"
            onClick={() => setEditing({ ...EMPTY })}
          >
            Add a directory
          </button>
        )}
      </div>
      <p className="muted">Tried in order when a login has no local password.</p>
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      {editing && (
        <DirectoryForm
          key={editing.id ?? 'new'}
          draft={editing}
          groups={groups}
          onCancel={() => {
            setEditing(undefined);
            landing.back(editing.id);
          }}
          onDone={() => {
            setEditing(undefined);
            list.reload();
            landing.back(editing.id);
          }}
        />
      )}
      <Loading state={list} />
      {list.data?.length === 0 && <p className="muted">None yet.</p>}
      {list.data?.map((d) => (
        <article key={d.id} className="provider" aria-label={d.name}>
          <div className="section-head">
            <h3>
              {d.name} {!d.enabled && <span className="tag">off</span>}
            </h3>
            <div className="actions">
              <button
                type="button"
                data-opens={d.id}
                aria-label={`Change ${d.name}`}
                onClick={() => {
                  if (editing?.id !== d.id) closeForm(editing, () => setEditing(draftOf(d)));
                }}
              >
                Change
              </button>
              <button
                type="button"
                aria-label={`Sync ${d.name} now`}
                onClick={async () => {
                  setNote((n) => ({ ...n, [d.id]: 'Syncing…' }));
                  const r = await api.syncDirectory(d.id).catch((e) => ({ message: messageOf(e) }));
                  setNote((n) => ({ ...n, [d.id]: r.message }));
                  list.reload();
                }}
              >
                Sync now
              </button>
              <button
                type="button"
                className="danger"
                onClick={async () => {
                  if (
                    !(await ask(
                      `Remove ${d.name}? Its people stay; the groups, rights and disabling it gave go.`,
                      { yes: 'Remove', danger: true },
                    ))
                  )
                    return;
                  try {
                    await api.deleteDirectory(d.id);
                    list.reload();
                    landing.back();
                  } catch (e) {
                    setError(messageOf(e));
                  }
                }}
                aria-label={`Remove ${d.name}`}
              >
                Remove
              </button>
            </div>
          </div>
          <dl className="facts">
            <dt>Address</dt>
            <dd>
              <code>{d.url}</code> {d.startTls ? '(StartTLS)' : ''}
            </dd>
            <dt>People</dt>
            <dd>
              <code>{d.userBase}</code>
            </dd>
            <dt>Groups</dt>
            <dd>
              {d.mappings.length
                ? d.mappings
                    .map((m) => `${m.value} → ${m.admin ? 'administrator' : groupName(m.group)}`)
                    .join('; ')
                : 'no group means anything here'}
            </dd>
            <dt>Last sync</dt>
            <dd>
              {d.lastSyncAt ? (
                <>
                  <Time at={d.lastSyncAt} />: {d.lastSyncResult}
                </>
              ) : d.syncMinutes ? (
                `every ${d.syncMinutes} minutes; not yet`
              ) : (
                'only at sign-in'
              )}
            </dd>
          </dl>
          <TestBox id={d.id} />
          {note[d.id] && <p aria-live="polite">{note[d.id]}</p>}
        </article>
      ))}
    </section>
  );
}
