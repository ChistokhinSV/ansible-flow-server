// Sign-in with an LDAP directory (AFS-31), against a directory the test plays: entries, passwords,
// and the filters the server builds (equality, AND, the AD in-chain rule). A person signs in with
// the password form; their groups follow the directory's mappings; the sync disables those who
// left (their open session stops) and enables them when they are back.
import type { FastifyInstance } from 'fastify';
import { EqualityFilter } from 'ldapts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/server/app';
import {
  BadCredentials,
  binaryEquality,
  type Connect,
  type DirectoryEntry,
  idFilter,
} from '../../src/server/auth/ldap/client';
import { groupName } from '../../src/server/auth/ldap/ldap';
import { createGroup, createUser, updateUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { createLogger } from '../../src/server/log';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';

const PASSWORD = 'correct horse battery staple';
const SERVICE = { dn: 'cn=svc-flows,ou=services,dc=example,dc=net', password: 'svc-s3cret' };

/** The directory: entries by DN, passwords by DN, and whether it answers at all. */
function directory() {
  const entries = new Map<string, Record<string, string[]>>();
  const passwords = new Map<string, string>([[SERVICE.dn, SERVICE.password]]);
  const state = {
    down: false,
    binds: [] as string[],
    missing: new Set<string>(),
    /** A filter with this in it fails, as a directory that stops in the middle does. */
    failing: undefined as string | undefined,
  };
  const decode = (v: string) =>
    v.replace(/\\([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(Number.parseInt(h, 16)));
  /** Every (attr=value) of the filter must hold (the filters this server builds are ANDs). */
  const matches = (attrs: Record<string, string[]>, dn: string, filter: string) => {
    const terms = [...filter.matchAll(/\(([A-Za-z][\w-]*)(:[\d.]+:)?=([^()]*)\)/g)];
    return (
      terms.every(([, name, rule, raw]) => {
        const attr = (name as string).toLowerCase();
        let value = decode(raw as string);
        if (attr === 'objectguid') value = Buffer.from(value, 'latin1').toString('hex');
        if (raw === '*') return attr in attrs || attr === 'objectclass';
        if (rule) return (attrs[attr] ?? []).some((v) => v.toLowerCase() === value.toLowerCase());
        return (attrs[attr] ?? []).some((v) => v.toLowerCase() === value.toLowerCase());
      }) && dn.length > 0
    );
  };
  const connect: Connect = async () => {
    if (state.down) throw new Error('connect ECONNREFUSED 192.0.2.10:636');
    return {
      async bind(dn, password) {
        state.binds.push(dn);
        if (!password || passwords.get(dn) !== password)
          throw new BadCredentials('Wrong DN or password');
      },
      async search(base, filter, attributes, options = {}) {
        // As ldapts says LDAP's noSuchObject.
        if (state.missing.has(base))
          throw Object.assign(new Error('Code: 0x20'), { code: 32, name: 'NoSuchObjectError' });
        if (state.failing && filter.includes(state.failing)) throw new Error('read ECONNRESET');
        const out: DirectoryEntry[] = [];
        for (const [dn, attrs] of entries) {
          const inBase =
            options.scope === 'base' ? dn === base : dn.toLowerCase().endsWith(base.toLowerCase());
          if (inBase && matches(attrs, dn, filter))
            out.push({
              dn,
              attrs: Object.fromEntries(
                Object.entries(attrs).filter(
                  ([k]) =>
                    attributes.map((a) => a.toLowerCase()).includes(k) || k === 'objectclass',
                ),
              ),
            });
        }
        // A base that is only a place in this directory (ou=people) is there too.
        if (options.scope === 'base' && !entries.has(base)) out.push({ dn: base, attrs: {} });
        return out;
      },
      async close() {},
    };
  };
  return { entries, passwords, state, connect };
}

describe('sign-in with an LDAP directory', () => {
  const ldap = directory();
  let database: Database;
  let app: FastifyInstance;
  let admin: string;
  let netops: string;
  let dirId: string;
  const bytes = newKey();
  const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
  const cookieOf = (setCookie: string | string[] | undefined) =>
    /afs_session=[^;]*/.exec([setCookie].flat().join(';'))?.[0] ?? '';
  const call = (
    method: string,
    url: string,
    cookie?: string,
    body?: unknown,
    remoteAddress = '127.0.0.1',
  ) =>
    app.inject({
      remoteAddress,
      method: method as 'GET',
      url,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
  const signIn = (login: string, password: string, from?: string) =>
    call('POST', '/api/v2/session', undefined, { login, password }, from);
  const MIA = 'uid=mia,ou=people,dc=example,dc=net';

  beforeAll(async () => {
    database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    await migrate(database.db as never);
    app = buildApp({
      log: createLogger({ level: 'error', format: 'json', write: () => undefined }),
      database,
      instance: 'test',
      masterKey: key,
      ldapConnect: ldap.connect,
    });
    await createUser(database.db, { login: 'dana', name: 'Dana', password: PASSWORD, admin: true });
    netops = (await createGroup(database.db, { name: 'netops' })).id;
    admin = cookieOf((await signIn('dana', PASSWORD)).headers['set-cookie']);
    ldap.entries.set(MIA, {
      objectclass: ['inetOrgPerson'],
      uid: ['mia'],
      cn: ['Mia Ortega'],
      mail: ['mia@example.net'],
      entryuuid: ['0b6c3e0e-1111-4c1e-9d55-2f6a1d4b8e90'],
    });
    ldap.passwords.set(MIA, 'mia-directory-pw');
    for (const g of ['netops', 'flows-admins'])
      ldap.entries.set(`cn=${g},ou=groups,dc=example,dc=net`, {
        objectclass: ['groupOfNames'],
        cn: [g],
        member: [MIA],
      });
  });
  afterAll(async () => {
    await app?.close();
    await database?.close();
  });

  it('an administrator adds a directory; a test finds a person and what they are here', async () => {
    const made = await call('POST', '/api/v2/admin/ldap-directories', admin, {
      key: 'corp',
      name: 'Corp LDAP',
      url: 'ldaps://ldap.example.net:636',
      bindDn: SERVICE.dn,
      bindPassword: SERVICE.password,
      userBase: 'ou=people,dc=example,dc=net',
      userFilter: '(&(objectClass=inetOrgPerson)(uid={login}))',
      groupMode: 'search',
      groupBase: 'ou=groups,dc=example,dc=net',
      groupFilter: '(&(objectClass=groupOfNames)(member={dn}))',
      mappings: [
        { value: 'netops', group: netops },
        { value: 'CN=flows-admins,OU=groups,DC=example,DC=net', admin: true },
      ],
    });
    expect(made.statusCode).toBe(201);
    expect(made.json()).toMatchObject({ key: 'corp', hasBindPassword: true, idAttr: 'entryUUID' });
    expect(made.body).not.toContain(SERVICE.password);
    dirId = made.json().id;
    // Passwords never in clear over the network: ldap:// needs StartTLS.
    const clear = await call('POST', '/api/v2/admin/ldap-directories', admin, {
      key: 'clear',
      name: 'Clear',
      url: 'ldap://ldap.example.net:389',
      userBase: 'dc=example,dc=net',
    });
    expect(clear.json()).toMatchObject({ error: 'invalid', field: 'url' });

    const test = await call('POST', `/api/v2/admin/ldap-directories/${dirId}/test`, admin, {
      login: 'mia',
    });
    expect(test.json()).toMatchObject({
      ok: true,
      person: { dn: MIA, name: 'Mia Ortega', disabled: false, mapped: ['netops', 'administrator'] },
    });
  });

  it('a person signs in with the password form; local accounts never ask the directory', async () => {
    expect((await signIn('mia', 'wrong')).statusCode).toBe(401);
    expect((await signIn('nobody', 'whatever')).statusCode).toBe(401);
    // A login that is a filter: escaped, so it finds nothing.
    expect((await signIn('*', 'mia-directory-pw')).statusCode).toBe(401);
    const ok = await signIn('Mia', 'mia-directory-pw');
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({
      login: 'mia',
      name: 'Mia Ortega',
      email: 'mia@example.net',
      admin: true,
      groups: ['netops'],
    });

    ldap.state.binds = [];
    expect((await signIn('dana', PASSWORD)).statusCode).toBe(200);
    expect(ldap.state.binds).toEqual([]);
    expect(groupName('CN=Net\\, Ops,OU=Groups,DC=example,DC=net')).toBe('Net, Ops');
  });

  it('the sync disables who left (their session stops), and enables them when they are back', async () => {
    const mia = cookieOf((await signIn('mia', 'mia-directory-pw')).headers['set-cookie']);
    expect((await call('GET', '/api/v2/session', mia)).statusCode).toBe(200);
    const kept = ldap.entries.get(MIA) as Record<string, string[]>;
    ldap.entries.delete(MIA);
    const sync = await call('POST', `/api/v2/admin/ldap-directories/${dirId}/sync`, admin);
    expect(sync.json()).toMatchObject({ checked: 1, disabled: 1 });
    // Signed in or not: the next request is refused.
    expect((await call('GET', '/api/v2/session', mia)).statusCode).toBe(401);

    ldap.entries.set(MIA, kept);
    await call('POST', `/api/v2/admin/ldap-directories/${dirId}/sync`, admin);
    const back = await signIn('mia', 'mia-directory-pw');
    expect(back.statusCode).toBe(200);

    // Disabled here by hand: neither the sync nor a sign-in undoes that.
    await updateUser(database.db, back.json().id, { disabled: true });
    await call('POST', `/api/v2/admin/ldap-directories/${dirId}/sync`, admin);
    expect((await signIn('mia', 'mia-directory-pw')).statusCode).toBe(401);
    await updateUser(database.db, back.json().id, { disabled: false });

    // A directory that does not answer disables nobody.
    ldap.state.down = true;
    const down = await call('POST', `/api/v2/admin/ldap-directories/${dirId}/sync`, admin);
    expect(down.json()).toMatchObject({
      disabled: 0,
      message: expect.stringMatching(/did not answer/),
    });
    ldap.state.down = false;
    expect((await signIn('mia', 'mia-directory-pw')).statusCode).toBe(200);
    const list = (await call('GET', '/api/v2/admin/ldap-directories', admin)).json();
    expect(list[0].lastSyncResult).toMatch(/did not answer/);
  });

  it('AFS-491: a person the user filter now excludes is disabled as one who left', async () => {
    const page = `/api/v2/admin/ldap-directories/${dirId}`;
    const sync = async () => (await call('POST', `${page}/sync`, admin)).json();
    const mia = cookieOf((await signIn('mia', 'mia-directory-pw')).headers['set-cookie']);
    const token = (await call('POST', '/api/v2/tokens', mia, { name: 'script' })).json().token;
    const withToken = () =>
      app.inject({ url: '/api/v2/session', headers: { authorization: `Bearer ${token}` } });
    expect((await withToken()).statusCode).toBe(200);
    const entry = ldap.entries.get(MIA) as Record<string, string[]>;
    // Still matched: nothing changes, whatever they are called there now.
    expect(await sync()).toMatchObject({ checked: 1, disabled: 0 });

    // The filter asks for a department she is not in, and somebody else is.
    const TOM = 'uid=tom,ou=people,dc=example,dc=net';
    ldap.entries.set(TOM, {
      objectclass: ['inetOrgPerson'],
      uid: ['tom'],
      departmentnumber: ['42'],
    });
    const filter = '(&(objectClass=inetOrgPerson)(uid={login})(departmentNumber=42))';
    const changed = await call('PATCH', page, admin, { userFilter: filter });
    expect(changed.statusCode).toBe(200);
    // The directory stops answering in the middle: nobody is locked out.
    ldap.state.failing = 'departmentNumber';
    expect(await sync()).toMatchObject({ checked: 0, disabled: 0 });
    expect((await call('GET', '/api/v2/session', mia)).statusCode).toBe(200);
    ldap.state.failing = undefined;

    expect(await sync()).toMatchObject({ checked: 1, disabled: 1 });
    expect((await call('GET', '/api/v2/session', mia)).statusCode).toBe(401);
    expect((await withToken()).statusCode).toBe(401);
    expect((await signIn('mia', 'mia-directory-pw')).statusCode).toBe(401);
    // An account of this server is not the directory's to disable.
    expect((await call('GET', '/api/v2/session', admin)).statusCode).toBe(200);

    // Matched again (she moved there): enabled again.
    entry.departmentnumber = ['42'];
    expect(await sync()).toMatchObject({ checked: 1, disabled: 0 });
    expect((await signIn('mia', 'mia-directory-pw')).statusCode).toBe(200);
    // Signing in by mail, which is not the login attribute, is a way in too: not excluded.
    await call('PATCH', page, admin, { userFilter: '(mail={login})' });
    expect(await sync()).toMatchObject({ checked: 1, disabled: 0 });
    await call('PATCH', page, admin, {
      userFilter: '(&(objectClass=inetOrgPerson)(uid={login}))',
    });
    ldap.entries.delete(TOM);
  });

  it('AFS-505: a filter that does not read is refused, one that matches nobody disables nobody', async () => {
    const page = `/api/v2/admin/ldap-directories/${dirId}`;
    const good = '(&(objectClass=inetOrgPerson)(uid={login}))';
    for (const userFilter of [
      '(&(objectClass=inetOrgPerson)(uid={login})',
      '(uid={login}))',
      '(uid {login})',
      '((uid={login}))',
    ]) {
      const refused = await call('PATCH', page, admin, { userFilter });
      expect(refused.statusCode, userFilter).toBe(400);
      expect(refused.json()).toMatchObject({
        field: 'userFilter',
        message: expect.stringContaining('does not read as an LDAP filter'),
      });
    }
    for (const userFilter of [
      'uid={login}',
      '(&(|(sAMAccountName={login})(mail={login}))(!(cn=a\\28b\\29))(memberOf:1.2.840.113556.1.4.1941:=cn=a,dc=b))',
    ])
      expect((await call('PATCH', page, admin, { userFilter })).statusCode, userFilter).toBe(200);

    await call('PATCH', page, admin, { userFilter: good });
    const mia = cookieOf((await signIn('mia', 'mia-directory-pw')).headers['set-cookie']);
    // A mistake in the filter, which reads.
    await call('PATCH', page, admin, {
      userFilter: '(&(objectClass=inetOrgPerson)(uid={login})(departmentNumber=4x))',
    });
    const sync = (await call('POST', `${page}/sync`, admin)).json();
    expect(sync).toMatchObject({ checked: 1, disabled: 0 });
    expect(sync.message).toMatch(/^The Person filter matches nobody in ou=people/);
    expect((await call('GET', '/api/v2/session', mia)).statusCode).toBe(200);
    // One the directory itself has disabled goes, whatever the filter says.
    const entry = ldap.entries.get(MIA) as Record<string, string[]>;
    const before = (await call('GET', page, admin)).json().adDisabled;
    await call('PATCH', page, admin, { adDisabled: true });
    ldap.entries.set(MIA, { ...entry, useraccountcontrol: ['514'] });
    expect((await call('POST', `${page}/sync`, admin)).json()).toMatchObject({ disabled: 1 });
    expect((await call('GET', '/api/v2/session', mia)).statusCode).toBe(401);
    ldap.entries.set(MIA, entry);
    await call('PATCH', page, admin, { userFilter: good, adDisabled: before ?? false });
    expect((await call('POST', `${page}/sync`, admin)).json()).toMatchObject({ disabled: 0 });
  });

  it('AFS-505: the sync does not disable the only administrator left', async () => {
    const page = `/api/v2/admin/ldap-directories/${dirId}`;
    const sync = async () => (await call('POST', `${page}/sync`, admin)).json();
    const mia = (await signIn('mia', 'mia-directory-pw')).json().id;
    await updateUser(database.db, mia, { admin: true });
    const dana = (await call('GET', '/api/v2/session', admin)).json();
    await updateUser(database.db, dana.id ?? dana.user.id, { admin: false });
    const kept = ldap.entries.get(MIA) as Record<string, string[]>;
    ldap.entries.delete(MIA);
    const { LdapSignIn } = await import('../../src/server/auth/ldap/ldap');
    const direct = new LdapSignIn({
      db: database.db,
      key,
      log: createLogger({ level: 'error', format: 'json', write: () => undefined }),
      connect: ldap.connect,
    });
    const alone = await direct.sync(dirId);
    expect(alone.disabled).toBe(0);
    expect(alone.message).toMatch(/Not disabled: mia, the only administrator left/);
    // Another one is there: disabled as anyone who left.
    await updateUser(database.db, dana.id ?? dana.user.id, { admin: true });
    expect(await sync()).toMatchObject({ disabled: 1 });
    ldap.entries.set(MIA, kept);
    expect(await sync()).toMatchObject({ disabled: 0 });
    await updateUser(database.db, mia, { admin: false });
  });

  it('AFS-307: a base that is not there is said so by Test and by a sync, which disables nobody', async () => {
    ldap.state.missing.add('ou=people,dc=example,dc=net');
    try {
      const test = await call('POST', `/api/v2/admin/ldap-directories/${dirId}/test`, admin, {});
      expect(test.json()).toEqual({
        ok: false,
        message: 'There is no ou=people,dc=example,dc=net: check Where people are',
      });
      const sync = await call('POST', `/api/v2/admin/ldap-directories/${dirId}/sync`, admin);
      expect(sync.json()).toEqual({
        checked: 0,
        disabled: 0,
        message:
          'Not synced, nobody disabled. There is no ou=people,dc=example,dc=net: check Where people are',
      });
    } finally {
      ldap.state.missing.clear();
    }
  });

  it('AFS-495: a directory that cannot be asked is not a wrong password, and locks nobody out', async () => {
    const page = `/api/v2/admin/ldap-directories/${dirId}`;
    const outage = async () => {
      // More tries than the lock allows.
      for (let i = 0; i < 7; i++) {
        const no = await signIn('mia', 'mia-directory-pw');
        expect(no.statusCode).toBe(503);
        expect(no.json()).toMatchObject({
          error: 'directory_unavailable',
          message: expect.stringMatching(/not signed in.*does not mean your password is wrong/),
        });
      }
    };
    ldap.state.down = true;
    await outage();
    // An account of this server needs no directory.
    expect((await signIn('dana', PASSWORD)).statusCode).toBe(200);
    ldap.state.down = false;
    // The server's own password for the directory is wrong.
    await call('PATCH', page, admin, { bindPassword: 'changed-there' });
    await outage();
    await call('PATCH', page, admin, { bindPassword: SERVICE.password });
    // It stops in the middle.
    ldap.state.failing = 'uid=mia';
    await outage();
    ldap.state.failing = undefined;
    expect((await signIn('mia', 'mia-directory-pw')).statusCode).toBe(200);

    // With the directory there, wrong passwords still lock.
    for (let i = 0; i < 5; i++) expect((await signIn('mia', 'wrong')).statusCode).toBe(401);
    expect((await signIn('mia', 'mia-directory-pw')).statusCode).toBe(429);
  });

  it('AFS-584: people waiting for a silent directory do not keep a local account out', async () => {
    const { LdapSignIn } = await import('../../src/server/auth/ldap/ldap');
    const at = '192.0.2.40';
    let answer = () => undefined as void;
    const silent = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const asked = vi.spyOn(LdapSignIn.prototype, 'authenticate').mockImplementation(async () => {
      await silent;
      return undefined as never;
    });
    try {
      const waiting = Array.from({ length: 30 }, (_, i) =>
        signIn(`person-${i}`, 'some password', at),
      );
      await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(30));
      expect((await signIn('person-31', 'some password', at)).statusCode).toBe(429);
      expect((await signIn('dana', PASSWORD, at)).statusCode).toBe(200);
      answer();
      await Promise.all(waiting);
    } finally {
      answer();
      asked.mockRestore();
    }
  });

  it('Active Directory: an account disabled there cannot sign in', async () => {
    const BOB = 'CN=Bob Lane,OU=Staff,DC=corp,DC=example,DC=net';
    ldap.entries.set(BOB, {
      objectclass: ['user'],
      objectcategory: ['person'],
      samaccountname: ['bob'],
      displayname: ['Bob Lane'],
      objectguid: ['4f2a0d0e9b1c4e5f8a7b6c5d4e3f2a1b'],
      useraccountcontrol: ['514'],
    });
    ldap.passwords.set(BOB, 'bob-pw');
    const ad = await call('POST', '/api/v2/admin/ldap-directories', admin, {
      key: 'ad',
      name: 'Corp AD',
      url: 'ldaps://dc1.corp.example.net',
      bindDn: SERVICE.dn,
      bindPassword: SERVICE.password,
      userBase: 'OU=Staff,DC=corp,DC=example,DC=net',
      userFilter: '(&(objectCategory=person)(objectClass=user)(sAMAccountName={login}))',
      idAttr: 'objectGUID',
      loginAttr: 'sAMAccountName',
      nameAttr: 'displayName',
      groupMode: 'memberof',
      adDisabled: true,
    });
    expect(ad.statusCode).toBe(201);
    expect((await signIn('bob', 'bob-pw')).statusCode).toBe(401);
    (ldap.entries.get(BOB) as Record<string, string[]>).useraccountcontrol = ['512'];
    const ok = await signIn('bob', 'bob-pw');
    expect(ok.json()).toMatchObject({ login: 'bob', name: 'Bob Lane' });
    // Found again by objectGUID (a binary id) at the next sync.
    const sync = await call('POST', `/api/v2/admin/ldap-directories/${ad.json().id}/sync`, admin);
    expect(sync.json()).toMatchObject({ checked: 1, disabled: 0 });
  });
});

describe('ids that are bytes', () => {
  it('an objectGUID filter goes to the directory as the bytes, not as UTF-8 text', () => {
    const guid = '0ab3c8aa0dc5534ab69ebf85d0a2c78b';
    const filter = binaryEquality(idFilter('objectGUID', guid, true), ['objectGUID']);
    expect(filter).toBeInstanceOf(EqualityFilter);
    expect(((filter as EqualityFilter).value as Buffer).toString('hex')).toBe(guid);
    // Text ids and other filters stay strings.
    expect(binaryEquality('(entryUUID=0b6c3e0e)', ['objectGUID'])).toBe('(entryUUID=0b6c3e0e)');
    expect(binaryEquality('(&(a=b)(objectGUID=\\0a))', ['objectGUID'])).toBeTypeOf('string');
  });
});
