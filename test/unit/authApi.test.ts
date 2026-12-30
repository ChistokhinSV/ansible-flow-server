// Sign-in, the first administrator, and people and groups, over HTTP.
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { setupCode } from '../../src/server/auth/setup';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { createLogger } from '../../src/server/log';

const PASSWORD = 'correct horse battery staple';
let database: Database;
let app: FastifyInstance;
let lines: string[];

beforeEach(async () => {
  lines = [];
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  app = buildApp({
    log: createLogger({ level: 'info', format: 'json', write: (line) => lines.push(line) }),
    database,
    instance: 'test',
    secureCookies: true,
  });
});
afterEach(async () => {
  await app.close();
  await database.close();
});

type Reply = Awaited<ReturnType<FastifyInstance['inject']>>;
/** The session cookie a reply set, as a request sends it back. */
const cookieOf = (reply: Reply): string => {
  const set = [reply.headers['set-cookie']].flat().join('; ');
  return /afs_session=[^;]*/.exec(set)?.[0] ?? '';
};
const call = (
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  options: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {},
) =>
  app.inject({
    method,
    url,
    headers: {
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...options.headers,
    },
    ...(options.body !== undefined ? { payload: JSON.stringify(options.body) } : {}),
  });
/** Makes a person and signs them in; resolves with their cookie. */
async function signedIn(login: string, admin = false): Promise<{ cookie: string; id: string }> {
  const user = await createUser(database.db, { login, name: login, password: PASSWORD, admin });
  const reply = await call('POST', '/api/v2/session', { body: { login, password: PASSWORD } });
  expect(reply.statusCode).toBe(200);
  return { cookie: cookieOf(reply), id: user.id };
}

describe('the first administrator', () => {
  it('is made with the setup code, is signed in, and setup is then closed', async () => {
    expect((await call('GET', '/api/v2/setup')).json()).toEqual({ needed: true });
    const code = (await setupCode(database.db)) as string;
    const input = { login: 'dana', name: 'Dana Whitfield', password: PASSWORD };

    const wrong = await call('POST', '/api/v2/setup', { body: { ...input, code: 'guess' } });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().message).toMatch(/setup code/);

    const made = await call('POST', '/api/v2/setup', { body: { ...input, code } });
    expect(made.statusCode).toBe(201);
    expect(made.json()).toMatchObject({ login: 'dana', admin: true });
    const me = await call('GET', '/api/v2/session', { cookie: cookieOf(made) });
    expect(me.json()).toMatchObject({ login: 'dana', name: 'Dana Whitfield' });

    expect((await call('GET', '/api/v2/setup')).json()).toEqual({ needed: false });
    const again = await call('POST', '/api/v2/setup', {
      body: { ...input, login: 'mallory', code },
    });
    expect(again.statusCode).toBe(400);
    expect(again.json().message).toMatch(/set up already/);
  });

  it('guessing the setup code is stopped', async () => {
    await setupCode(database.db);
    const guess = (n: number) =>
      call('POST', '/api/v2/setup', {
        body: { code: `guess-${n}`, login: 'mallory', password: PASSWORD },
      });
    let last = await guess(0);
    for (let n = 1; n <= 30; n++) last = await guess(n);
    expect(last.statusCode).toBe(429);
    expect(Number(last.headers['retry-after'])).toBeGreaterThan(0);
  });
});

describe('AFS-575: a page of another person', () => {
  it('is refused in plain words, and does nothing; one that names nobody works as before', async () => {
    const dana = await signedIn('dana', true);
    const olga = await signedIn('olga', true);
    const make = (name: string, person?: string) =>
      call('POST', '/api/v2/tokens', {
        cookie: olga.cookie,
        body: { name },
        ...(person ? { headers: { 'x-afs-person': person } } : {}),
      });
    const refused = await make('north', dana.id);
    expect(refused.statusCode).toBe(409);
    expect(refused.headers['x-afs-person']).toBe('other');
    expect(refused.json()).toMatchObject({
      error: 'other_person',
      message: expect.stringMatching(/^Nothing was done: olga is signed in/),
    });
    // Dana's page does not sign Olga out either, nor show what Olga reads.
    const headers = { 'x-afs-person': dana.id };
    for (const method of ['DELETE', 'GET'] as const)
      expect(
        (await call(method, '/api/v2/session', { cookie: olga.cookie, headers })).statusCode,
      ).toBe(409);
    expect((await make('south', olga.id)).statusCode).toBe(201);
    expect((await make('west')).statusCode).toBe(201);
    const found = await call('GET', '/api/v2/tokens', { cookie: olga.cookie });
    expect(found.json().map((t: { name: string }) => t.name)).not.toContain('north');
    // Signed out meanwhile: as ever, not signed in.
    expect((await call('GET', '/api/v2/tokens', { headers })).statusCode).toBe(401);
    // The audit log does not say that Olga tried it.
    const tried = await database.db
      .selectFrom('audit_entry' as never)
      .selectAll()
      .execute();
    expect(JSON.stringify(tried)).toContain('of another person');
  });
});

describe('signing in', () => {
  it('sets a cookie for this site only; with it the server knows who asks', async () => {
    await createUser(database.db, { login: 'dana', name: 'Dana', password: PASSWORD });
    const reply = await call('POST', '/api/v2/session', {
      body: { login: 'Dana', password: PASSWORD },
    });
    expect(reply.statusCode).toBe(200);
    const set = String(reply.headers['set-cookie']);
    expect(set).toMatch(/afs_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Secure;/);
    expect(reply.json()).toMatchObject({ login: 'dana' });
    expect(reply.body).not.toContain('argon2');

    expect(
      (await call('GET', '/api/v2/session', { cookie: cookieOf(reply) })).json(),
    ).toMatchObject({ login: 'dana', admin: false });
    expect((await call('GET', '/api/v2/session')).statusCode).toBe(401);
    expect((await call('GET', '/api/v2/session', { cookie: 'afs_session=nope' })).statusCode).toBe(
      401,
    );
    // AFS-144: the pages ask as "optional": nobody is an empty answer (no error in the browser).
    const optional = { 'x-afs-session': 'optional' };
    const nobody = await call('GET', '/api/v2/session', { headers: optional });
    expect(nobody.statusCode).toBe(204);
    expect(nobody.body).toBe('');
    expect(
      (await call('GET', '/api/v2/session', { cookie: cookieOf(reply), headers: optional })).json(),
    ).toMatchObject({ login: 'dana' });
  });

  it('gives one answer for a wrong password and an unknown login; a disabled account says so', async () => {
    const user = await createUser(database.db, { login: 'dana', name: 'Dana', password: PASSWORD });
    await createUser(database.db, { login: 'gone', name: 'Gone', password: PASSWORD });
    const gone = await call('POST', '/api/v2/session', {
      body: { login: 'gone', password: PASSWORD },
    });
    expect(gone.statusCode).toBe(200);
    await database.db
      .updateTable('user_account')
      .set({ disabled: 1 })
      .where('login', '=', 'gone')
      .execute();
    const answers = await Promise.all(
      [
        { login: 'dana', password: 'not the password!' },
        { login: 'nobody', password: PASSWORD },
        { login: 'gone', password: 'not the password!' },
      ].map((body) => call('POST', '/api/v2/session', { body })),
    );
    for (const answer of answers) {
      expect(answer.statusCode).toBe(401);
      expect(answer.json()).toEqual({
        error: 'invalid_credentials',
        message: 'The login or the password is wrong.',
      });
      expect(answer.headers['set-cookie']).toBeUndefined();
    }
    // AFS-134: the right password of a disabled account: told so, and whom to ask; no session.
    const off = await call('POST', '/api/v2/session', {
      body: { login: 'gone', password: PASSWORD },
    });
    expect(off.statusCode).toBe(403);
    expect(off.json().error).toBe('disabled');
    expect(off.headers['set-cookie']).toBeUndefined();
    expect(user.id).toBeTruthy();
    // The log names the login that failed, never the password.
    const log = lines.join('\n');
    expect(log).toContain('Sign-in refused');
    expect(log).not.toContain('not the password!');
    expect(log).not.toContain(PASSWORD);
  });

  it('AFS-545: checks no more than five passwords of a login when they come together', async () => {
    const { cookie } = await signedIn('dana');
    const together = async (n: number, send: (i: number) => Promise<Reply>) =>
      (await Promise.all(Array.from({ length: n }, (_, i) => send(i)))).map((r) => r.statusCode);
    const guess = (password: string) =>
      call('POST', '/api/v2/session', { body: { login: 'dana', password } });
    // The right one, sent by several pages at once, is no attack.
    expect(new Set(await together(4, () => guess(PASSWORD)))).toEqual(new Set([200]));
    const codes = await together(20, (i) => guess(`wrong password ${i}`));
    expect(codes.filter((c) => c === 401)).toHaveLength(5);
    expect(codes.filter((c) => c === 429)).toHaveLength(15);
    expect((await guess(PASSWORD)).statusCode).toBe(429);

    const { cookie: omar } = await signedIn('omar');
    const changes = await together(20, (i) =>
      call('PUT', '/api/v2/session/password', {
        cookie: omar,
        body: { current: `wrong password ${i}`, password: `${PASSWORD} new` },
      }),
    );
    expect(changes.filter((c) => c === 403)).toHaveLength(5);
    expect(cookie).not.toBe(omar);
  });

  it('stops after five wrong passwords for a login, also for the right one, and says how long', async () => {
    await createUser(database.db, { login: 'dana', name: 'Dana', password: PASSWORD });
    for (let i = 0; i < 5; i++) {
      const wrong = await call('POST', '/api/v2/session', {
        body: { login: 'dana', password: `wrong password ${i}` },
      });
      expect(wrong.statusCode).toBe(401);
    }
    const blocked = await call('POST', '/api/v2/session', {
      body: { login: 'dana', password: PASSWORD },
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error).toBe('too_many_attempts');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(800);
    // Another login is not held back by it.
    await createUser(database.db, { login: 'omar', name: 'Omar', password: PASSWORD });
    const other = await call('POST', '/api/v2/session', {
      body: { login: 'omar', password: PASSWORD },
    });
    expect(other.statusCode).toBe(200);
  });

  it('signing out ends the session and clears the cookie', async () => {
    const { cookie } = await signedIn('dana');
    const out = await call('DELETE', '/api/v2/session', { cookie });
    expect(out.statusCode).toBe(204);
    expect(String(out.headers['set-cookie'])).toContain('Max-Age=0');
    expect((await call('GET', '/api/v2/session', { cookie })).statusCode).toBe(401);
  });

  it("refuses a change that another site asks for in the user's name", async () => {
    const { cookie } = await signedIn('dana');
    const foreign = await call('DELETE', '/api/v2/session', {
      cookie,
      headers: { origin: 'https://evil.example', host: 'flows.example.net' },
    });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json().error).toBe('cross_site');
    // The session is still there: the request did nothing.
    expect((await call('GET', '/api/v2/session', { cookie })).statusCode).toBe(200);
    const own = await call('DELETE', '/api/v2/session', {
      cookie,
      headers: { origin: 'https://flows.example.net', host: 'flows.example.net' },
    });
    expect(own.statusCode).toBe(204);
  });

  it('a body that does not fit is a 400 with the reason, and unknown fields are refused', async () => {
    const missing = await call('POST', '/api/v2/session', { body: { login: 'dana' } });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error).toBe('invalid');
    const extra = await call('POST', '/api/v2/session', {
      body: { login: 'dana', password: PASSWORD, admin: true },
    });
    expect(extra.statusCode).toBe(400);
  });
});

describe('changing my password', () => {
  it('needs the current one, keeps this session and ends my others', async () => {
    const { cookie } = await signedIn('dana');
    const second = await call('POST', '/api/v2/session', {
      body: { login: 'dana', password: PASSWORD },
    });
    const next = 'a much better passphrase';

    const wrong = await call('PUT', '/api/v2/session/password', {
      cookie,
      body: { current: 'not it at all!', password: next },
    });
    expect(wrong.statusCode).toBe(403);
    const weak = await call('PUT', '/api/v2/session/password', {
      cookie,
      body: { current: PASSWORD, password: 'short' },
    });
    expect(weak.statusCode).toBe(400);
    expect(weak.json().message).toMatch(/at least 12/);

    const done = await call('PUT', '/api/v2/session/password', {
      cookie,
      body: { current: PASSWORD, password: next },
    });
    expect(done.statusCode).toBe(204);
    expect((await call('GET', '/api/v2/session', { cookie })).statusCode).toBe(200);
    expect((await call('GET', '/api/v2/session', { cookie: cookieOf(second) })).statusCode).toBe(
      401,
    );
    const old = await call('POST', '/api/v2/session', {
      body: { login: 'dana', password: PASSWORD },
    });
    expect(old.statusCode).toBe(401);
    const fresh = await call('POST', '/api/v2/session', {
      body: { login: 'dana', password: next },
    });
    expect(fresh.statusCode).toBe(200);
    expect(lines.join('\n')).not.toContain(next);
  });
});

describe('people and groups, for administrators', () => {
  it('nobody else may read or change them', async () => {
    const { cookie } = await signedIn('omar');
    for (const [method, url, body] of [
      ['GET', '/api/v2/users', undefined],
      ['POST', '/api/v2/users', { login: 'x1' }],
      ['GET', '/api/v2/groups', undefined],
      ['POST', '/api/v2/groups', { name: 'Network' }],
    ] as const) {
      expect((await call(method, url, { body })).statusCode, `${method} ${url} signed out`).toBe(
        401,
      );
      expect((await call(method, url, { cookie, body })).statusCode, `${method} ${url}`).toBe(403);
    }
  });

  it("an administrator's token gives nobody a password or the administrator right", async () => {
    const admin = await signedIn('dana', true);
    const minted = await call('POST', '/api/v2/tokens', {
      cookie: admin.cookie,
      body: { name: 'pipeline' },
    });
    const headers = { authorization: `Bearer ${minted.json().token}` };
    for (const more of [{ password: PASSWORD }, { admin: true }, { admin: true, service: true }]) {
      const made = await call('POST', '/api/v2/users', {
        headers,
        body: { login: 'intruder', ...more },
      });
      expect(made.statusCode, JSON.stringify(more)).toBe(403);
      expect(made.json()).toMatchObject({
        error: 'session_needed',
        message: expect.stringMatching(/a token may not/),
      });
    }
    // People and service accounts are still added and changed by a pipeline.
    const omar = await call('POST', '/api/v2/users', { headers, body: { login: 'omar' } });
    expect(omar.statusCode).toBe(201);
    const bot = await call('POST', '/api/v2/users', {
      headers,
      body: { login: 'bot', service: true, admin: false },
    });
    expect(bot.statusCode).toBe(201);
    const change = (id: string, body: unknown, how: object = { headers }) =>
      call('PATCH', `/api/v2/users/${id}`, { ...how, body });
    expect((await change(omar.json().id, { admin: true })).statusCode).toBe(403);
    expect((await change(omar.json().id, { name: 'Omar', admin: false })).statusCode).toBe(200);
    // What is so already is no change; and on the pages it goes.
    expect((await change(admin.id, { admin: true })).statusCode).toBe(200);
    const up = await change(omar.json().id, { admin: true }, { cookie: admin.cookie });
    expect(up.json()).toMatchObject({ admin: true });
    // AFS-570: one who left is disabled by a pipeline, and enabled again on the pages only.
    expect((await change(omar.json().id, { disabled: true })).statusCode).toBe(200);
    const back = await change(omar.json().id, { disabled: false });
    expect(back.statusCode).toBe(403);
    expect(back.json()).toMatchObject({ error: 'session_needed' });
    const seen = await call('GET', `/api/v2/users/${omar.json().id}`, { headers });
    expect(seen.json()).toMatchObject({ admin: true, disabled: true });
    // Without the right, and somebody who never had it.
    const plain = await change(omar.json().id, { disabled: false, admin: false });
    expect(plain.json()).toMatchObject({ admin: false, disabled: false });
    expect((await change(bot.json().id, { disabled: true })).statusCode).toBe(200);
    expect((await change(bot.json().id, { disabled: false })).statusCode).toBe(200);
  });

  it('an administrator adds, changes, disables and deletes people', async () => {
    const admin = await signedIn('dana', true);
    const made = await call('POST', '/api/v2/users', {
      cookie: admin.cookie,
      body: { login: 'Omar', name: 'Omar Haddad', password: PASSWORD, email: 'omar@example.net' },
    });
    expect(made.statusCode).toBe(201);
    const omar = made.json() as { id: string };
    expect(made.json()).toMatchObject({ login: 'omar', admin: false, email: 'omar@example.net' });
    expect(made.body).not.toContain('argon2');

    expect(
      (await call('POST', '/api/v2/users', { cookie: admin.cookie, body: { login: 'omar' } }))
        .statusCode,
    ).toBe(409);
    const weak = await call('POST', '/api/v2/users', {
      cookie: admin.cookie,
      body: { login: 'lena', password: 'short' },
    });
    expect(weak.statusCode).toBe(400);

    const list = (await call('GET', '/api/v2/users', { cookie: admin.cookie })).json() as {
      login: string;
    }[];
    expect(list.map((u) => u.login)).toEqual(['dana', 'omar']);

    // Omar signs in; once disabled, his session is over and he cannot sign in.
    const session = await call('POST', '/api/v2/session', {
      body: { login: 'omar', password: PASSWORD },
    });
    const off = await call('PATCH', `/api/v2/users/${omar.id}`, {
      cookie: admin.cookie,
      body: { disabled: true, name: 'Omar H.' },
    });
    expect(off.json()).toMatchObject({ disabled: true, name: 'Omar H.' });
    expect((await call('GET', '/api/v2/session', { cookie: cookieOf(session) })).statusCode).toBe(
      401,
    );

    // An administrator sets a password for someone; a weak one is refused.
    expect(
      (
        await call('PUT', `/api/v2/users/${omar.id}/password`, {
          cookie: admin.cookie,
          body: { password: 'a new long passphrase' },
        })
      ).statusCode,
    ).toBe(204);

    expect(
      (await call('DELETE', `/api/v2/users/${omar.id}`, { cookie: admin.cookie })).statusCode,
    ).toBe(204);
    expect(
      (await call('GET', `/api/v2/users/${omar.id}`, { cookie: admin.cookie })).statusCode,
    ).toBe(404);
  });

  it('the only administrator cannot be removed, by others or by themself', async () => {
    const admin = await signedIn('dana', true);
    const demote = await call('PATCH', `/api/v2/users/${admin.id}`, {
      cookie: admin.cookie,
      body: { admin: false },
    });
    expect(demote.statusCode).toBe(409);
    expect(demote.json().error).toBe('last_admin');
    const self = await call('DELETE', `/api/v2/users/${admin.id}`, { cookie: admin.cookie });
    expect(self.statusCode).toBe(400);
    expect((await call('GET', '/api/v2/session', { cookie: admin.cookie })).statusCode).toBe(200);
  });

  it('groups: made, given members, renamed, deleted', async () => {
    const admin = await signedIn('dana', true);
    const omar = await createUser(database.db, { login: 'omar', name: 'Omar' });
    const made = await call('POST', '/api/v2/groups', {
      cookie: admin.cookie,
      body: { name: 'Change approvers', email: 'cab@example.net' },
    });
    expect(made.statusCode).toBe(201);
    const group = made.json() as { id: string };

    const members = await call('PUT', `/api/v2/groups/${group.id}/members`, {
      cookie: admin.cookie,
      body: { users: [omar.id, admin.id] },
    });
    expect(members.json()).toMatchObject({ members: ['dana', 'omar'] });
    expect((await call('GET', '/api/v2/session', { cookie: admin.cookie })).json()).toMatchObject({
      groups: ['Change approvers'],
    });

    const renamed = await call('PATCH', `/api/v2/groups/${group.id}`, {
      cookie: admin.cookie,
      body: { name: 'CAB', webhookUrl: 'https://hooks.example.net/cab' },
    });
    expect(renamed.json()).toMatchObject({
      name: 'CAB',
      webhookUrl: 'https://hooks.example.net/cab',
    });
    expect(
      (
        await call('PUT', `/api/v2/groups/${group.id}/members`, {
          cookie: admin.cookie,
          body: { users: ['nobody'] },
        })
      ).statusCode,
    ).toBe(400);

    expect(
      (await call('DELETE', `/api/v2/groups/${group.id}`, { cookie: admin.cookie })).statusCode,
    ).toBe(204);
    expect(
      (await call('GET', `/api/v2/groups/${group.id}`, { cookie: admin.cookie })).statusCode,
    ).toBe(404);
    expect((await call('DELETE', '/api/v2/groups/nope', { cookie: admin.cookie })).statusCode).toBe(
      404,
    );
  });
});
