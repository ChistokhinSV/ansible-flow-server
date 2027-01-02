// The audit log: every changing request leaves an entry (who, what, to what, how it ended),
// never a secret; administrators read it a page at a time or take it as CSV or JSON. On both
// databases the server supports (PostgreSQL when AFS_TEST_POSTGRES_URL is set).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { changedKeys } from '../../src/server/audit/changes';
import { auditCommand, changes } from '../../src/server/audit/cli';
import { AUDIT_ACTION_WORDS, AUDIT_KINDS } from '../../src/server/audit/kinds';
import { ACTIONS } from '../../src/server/audit/routes';
import {
  type AuditEntry,
  auditCsv,
  listAudit,
  pruneAudit,
  recordAudit,
} from '../../src/server/audit/store';
import { createUser } from '../../src/server/auth/users';
import type { Config } from '../../src/server/config';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { Environments } from '../../src/server/environments/environments';
import { createLogger } from '../../src/server/log';
import { Notifier } from '../../src/server/notify/notifier';
import { Git } from '../../src/server/projects/git';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { Schedules } from '../../src/server/schedules/schedules';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { CertificateStore } from '../../src/server/tls/store';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';

const PASSWORD = 'correct horse battery staple';
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const root = mkdtempSync(join(tmpdir(), 'afs-audit-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const postgres = process.env.AFS_TEST_POSTGRES_URL;
const databases: [string, Config['database'] | undefined][] = [
  ['SQLite', { kind: 'sqlite', file: ':memory:' }],
  ['PostgreSQL', postgres ? { kind: 'postgres', url: postgres } : undefined],
];

for (const [name, config] of databases) {
  describe.skipIf(!config)(`the audit log on ${name}`, () => {
    let database: Database;
    let app: FastifyInstance;
    let admin: string;
    let member: string;
    const db = () => database.db;
    const newest = async (action: string) => (await listAudit(db(), { action })).entries[0];

    beforeAll(async () => {
      if (!config) return;
      database = openDatabase(config);
      await migrate(database.db as never);
      await emptyWorkspaces(db());
      await emptyPeople(db());
      const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
      const git = new Git({ reposDir: join(root, `repos-${name}`), allowLocal: true });
      app = buildApp({
        log,
        database,
        instance: 'test',
        masterKey: key,
        runs: new RunQueue(db(), database.kind, key),
        notifier: new Notifier(db(), [], log, { keepDays: 30 }),
        projects: { git, sync: new ProjectSync(db(), git, log), allowLocal: true },
        environments: new Environments({
          db: db(),
          log,
          galaxy: { versions: async () => [] },
          dir: join(root, `env-${name}`),
          engine: 'off',
          timeoutMs: 1000,
        }),
        schedules: new Schedules({
          db: db(),
          git,
          sync: new ProjectSync(db(), git, log),
          queue: new RunQueue(db(), database.kind, key),
          log,
        }),
        certificate: {
          store: new CertificateStore(join(root, `tls-${name}`)),
          tls: 'on',
          defaultNames: ['localhost'],
        },
        inventory: async () => ({ environment: 'test' }),
      });
      const signIn = async (login: string, isAdmin: boolean) => {
        await createUser(db(), { login, name: login, password: PASSWORD, admin: isAdmin });
        const reply = await app.inject({
          method: 'POST',
          url: '/api/v2/session',
          headers: { 'sec-fetch-site': 'same-origin' },
          payload: { login, password: PASSWORD },
        });
        return /afs_session=[^;]*/.exec([reply.headers['set-cookie']].flat().join(';'))?.[0] ?? '';
      };
      admin = await signIn('dana', true);
      member = await signIn('omar', false);
    });
    afterAll(async () => {
      await app?.close();
      await database?.close();
    });

    it('every changing route of the server is in the list of actions, and only those', async () => {
      // Building the app would have thrown for a changing route the list does not name.
      await app.ready();
      for (const route of Object.keys(ACTIONS)) {
        const [method, url] = route.split(' ') as [string, string];
        expect(app.hasRoute({ method: method as 'POST', url }), route).toBe(true);
      }
      // AFS-141: the page's About filter offers every kind of action.
      for (const { action } of Object.values(ACTIONS))
        expect(Object.keys(AUDIT_KINDS), action).toContain(action.slice(0, action.indexOf('.')));
      // AFS-206: and the page says each in words, not by its code.
      for (const { action } of Object.values(ACTIONS))
        expect(Object.keys(AUDIT_ACTION_WORDS), action).toContain(action);
      // AFS-360 (R1E5-10): and those the server's commands record, not by a route.
      for (const action of ['server.backup', 'server.restore'])
        expect(Object.keys(AUDIT_ACTION_WORDS), action).toContain(action);
    });

    it('records a sign-in, a refused one by the login tried, and never the password', async () => {
      const ok = await newest('session.sign-in');
      expect(ok).toMatchObject({
        actor: { login: 'omar' },
        source: 'ui',
        result: 'ok',
        status: 200,
        object: { type: 'session' },
      });
      await app.inject({
        method: 'POST',
        url: '/api/v2/session',
        payload: { login: 'Dana', password: 'not the password' },
      });
      const refused = await newest('session.sign-in');
      expect(refused).toMatchObject({
        actor: null,
        source: 'api',
        result: 'refused',
        status: 401,
        detail: { login: 'dana', error: 'invalid_credentials' },
      });
      const all = JSON.stringify((await listAudit(db(), { limit: 1000 })).entries);
      expect(all).not.toContain(PASSWORD);
      expect(all).not.toContain('not the password');
    });

    it('AFS-544: somebody who is not signed in cannot fill the log', async () => {
      const count = async () => (await listAudit(db(), { limit: 1000 })).entries.length;
      const before = await count();
      const send = (i: number, remoteAddress: string) =>
        i % 2
          ? app.inject({
              method: 'POST',
              url: '/api/v2/groups',
              remoteAddress,
              headers: { authorization: `Bearer nobody-${i}` },
              payload: { name: 'netops' },
            })
          : app.inject({
              method: 'POST',
              url: '/api/v2/session',
              remoteAddress,
              headers: { 'content-type': 'application/json' },
              payload: '{broken',
            });
      for (let i = 0; i < 60; i++)
        expect((await send(i, '192.0.2.77')).statusCode).toBeGreaterThanOrEqual(400);
      expect((await count()) - before).toBe(20);
      // One entry says it. Not by its place: entries of one millisecond have no order among them.
      const { entries } = await listAudit(db(), { limit: 20 });
      expect(entries.map((e) => e.detail?.notRecorded).filter(Boolean)).toEqual([
        expect.stringMatching(/more refusals like this/),
      ]);
      // Another address is still heard, and so is a person who is known.
      await send(1, '192.0.2.78');
      expect((await count()) - before).toBe(21);
      const known = await app.inject({
        method: 'POST',
        url: '/api/v2/groups',
        remoteAddress: '192.0.2.77',
        headers: { cookie: member },
        payload: { name: 'netops' },
      });
      expect(known.statusCode).toBe(403);
      expect((await count()) - before).toBe(22);
    });

    it('records changes with what they changed (fields, not values) and names what was deleted', async () => {
      const made = await app.inject({
        method: 'POST',
        url: '/api/v2/workspaces',
        headers: { cookie: admin },
        payload: { key: 'net', name: 'Network' },
      });
      const id = made.json().id as string;
      expect(await newest('workspace.create')).toMatchObject({
        actor: { login: 'dana' },
        object: { type: 'workspace', id, name: 'net' },
        result: 'ok',
        status: 201,
      });
      await app.inject({
        method: 'PATCH',
        url: `/api/v2/workspaces/${id}`,
        headers: { cookie: admin },
        payload: { description: 'Firewalls and routers' },
      });
      const change = await newest('workspace.change');
      expect(change?.detail).toEqual({ changed: ['description'] });
      expect(JSON.stringify(change)).not.toContain('Firewalls');

      // A member may not delete it: refused, and said so.
      await app.inject({
        method: 'DELETE',
        url: `/api/v2/workspaces/${id}`,
        headers: { cookie: member },
      });
      expect(await newest('workspace.delete')).toMatchObject({
        actor: { login: 'omar' },
        result: 'refused',
        status: 403,
        object: { type: 'workspace', id, name: 'net' },
        detail: { error: 'forbidden' },
      });
      await app.inject({
        method: 'DELETE',
        url: `/api/v2/workspaces/${id}`,
        headers: { cookie: admin },
      });
      // Gone from the database, still named in the log.
      expect(await newest('workspace.delete')).toMatchObject({
        actor: { login: 'dana' },
        result: 'ok',
        object: { name: 'net' },
      });
    });

    it('records a token made, and what is done with it as from the API, with the token', async () => {
      const made = await app.inject({
        method: 'POST',
        url: '/api/v2/tokens',
        headers: { cookie: admin },
        payload: { name: 'ci', expiresInDays: 30 },
      });
      const { id, token } = made.json() as { id: string; token: string };
      expect(await newest('token.create')).toMatchObject({
        object: { type: 'token', id, name: 'ci' },
        // AFS-145: what it reaches.
        detail: { expiresInDays: 30, reaches: 'every workspace' },
      });
      expect(JSON.stringify(await newest('token.create'))).not.toContain(token);
      await app.inject({
        method: 'POST',
        url: '/api/v2/groups',
        headers: { authorization: `Bearer ${token}` },
        payload: { name: 'operators' },
      });
      expect(await newest('group.create')).toMatchObject({
        actor: { login: 'dana' },
        token: id,
        source: 'api',
        object: { type: 'group', name: 'operators' },
        // AFS-145: and by its name, which stays when the token is revoked.
        detail: { token: 'ci' },
      });
    });

    it('a request with no credentials that is told to sign in leaves no entry', async () => {
      const before = (await listAudit(db(), { limit: 1000 })).entries.length;
      await app.inject({
        method: 'POST',
        url: '/api/v2/workspaces',
        payload: { key: 'x', name: 'X' },
      });
      expect((await listAudit(db(), { limit: 1000 })).entries.length).toBe(before);
    });

    it('administrators read it, filtered and a page at a time; others may not', async () => {
      expect(
        (await app.inject({ method: 'GET', url: '/api/v2/audit', headers: { cookie: member } }))
          .statusCode,
      ).toBe(403);
      const page = await app.inject({
        method: 'GET',
        url: '/api/v2/audit?actor=dana&limit=2',
        headers: { cookie: admin },
      });
      const first = page.json() as { entries: AuditEntry[]; next: string };
      expect(first.entries).toHaveLength(2);
      expect(first.entries.every((e) => e.actor?.login === 'dana')).toBe(true);
      const second = (
        await app.inject({
          method: 'GET',
          url: `/api/v2/audit?actor=dana&limit=2&before=${encodeURIComponent(first.next)}`,
          headers: { cookie: admin },
        })
      ).json() as { entries: AuditEntry[] };
      expect((second.entries[0]?.at as string) <= (first.entries[1]?.at as string)).toBe(true);
      expect(second.entries.map((e) => e.id)).not.toContain(first.entries[1]?.id);
      // AFS-566: a time pages too, and what is neither is refused: it answered the newest entries.
      const from = async (before: string) => {
        const url = `/api/v2/audit?limit=1000&before=${encodeURIComponent(before)}`;
        return app.inject({ method: 'GET', url, headers: { cookie: admin } });
      };
      const at = first.entries[1]?.at as string;
      const older = ((await from(at)).json() as { entries: AuditEntry[] }).entries;
      expect(older.every((e) => e.at < at)).toBe(true);
      expect((await from('garbage')).statusCode).toBe(400);

      const refused = (
        await app.inject({
          method: 'GET',
          url: '/api/v2/audit?result=refused&action=workspace',
          headers: { cookie: admin },
        })
      ).json() as { entries: AuditEntry[] };
      expect(refused.entries.map((e) => e.action)).toEqual(['workspace.delete']);
      expect(
        (
          await app.inject({
            method: 'GET',
            url: '/api/v2/audit?from=yesterday',
            headers: { cookie: admin },
          })
        ).statusCode,
      ).toBe(400);
    });

    it('Who matches part of a login or a name, any case, and the login a refused sign-in tried (AFS-153)', async () => {
      await db()
        .updateTable('user_account')
        .set({ name: 'Omar Haddad' })
        .where('login', '=', 'omar')
        .execute();
      const by = async (actor: string) => (await listAudit(db(), { actor, limit: 1000 })).entries;
      const part = await by('MA');
      expect(part.some((e) => e.actor?.login === 'omar')).toBe(true);
      expect(part.every((e) => e.actor?.login !== 'dana')).toBe(true);
      expect((await by('hadd')).some((e) => e.actor?.login === 'omar')).toBe(true);
      // Dana's refused sign-in: nobody, by the login tried.
      expect((await by('dan')).some((e) => !e.actor && e.detail?.login === 'dana')).toBe(true);
      // LIKE's own characters are only themselves.
      expect(await by('%')).toEqual([]);
      expect(await by('_')).toEqual([]);
    });

    it('exports as CSV and JSON, and the export is itself recorded', async () => {
      const csv = await app.inject({
        method: 'GET',
        url: '/api/v2/audit/export?format=csv&action=workspace',
        headers: { cookie: admin },
      });
      expect(csv.headers['content-type']).toMatch(/^text\/csv/);
      expect(csv.headers['content-disposition']).toMatch(/^attachment; filename="audit-.*\.csv"$/);
      const lines = csv.body.trimEnd().split('\r\n');
      expect(lines[0]).toBe(
        'at,actor,token,source,action,object_type,object_id,object_name,result,status,ip,request,detail',
      );
      expect(lines).toHaveLength(5);
      const json = await app.inject({
        method: 'GET',
        url: '/api/v2/audit/export?format=json&action=workspace.delete',
        headers: { cookie: admin },
      });
      expect((json.json() as AuditEntry[]).map((e) => e.result)).toEqual(['ok', 'refused']);
      expect(await newest('audit.export')).toMatchObject({
        actor: { login: 'dana' },
        detail: { format: 'json', entries: 2, action: 'workspace.delete' },
      });
    });

    it('an export cut at its limit says of how many, in its name, a header and the log', async () => {
      const all = await app.inject({
        method: 'GET',
        url: '/api/v2/audit/export?format=json&action=workspace',
        headers: { cookie: admin },
      });
      const total = (all.json() as AuditEntry[]).length;
      expect(total).toBeGreaterThan(1);
      expect(all.headers['content-disposition']).not.toContain('newest');
      expect(all.headers['x-total-count']).toBe(String(total));
      const cut = await app.inject({
        method: 'GET',
        url: '/api/v2/audit/export?format=json&action=workspace&limit=1',
        headers: { cookie: admin },
      });
      expect(cut.json()).toHaveLength(1);
      expect(cut.headers['content-disposition']).toContain(`-newest-1-of-${total}.json"`);
      expect(cut.headers['x-total-count']).toBe(String(total));
      // Both exports can be logged in one millisecond, and then either reads as the newest (AFS-614).
      const { entries } = await listAudit(db(), { action: 'audit.export' });
      expect(entries.map((e) => e.detail)).toContainEqual(
        expect.objectContaining({ entries: 1, of: total }),
      );
    });

    it('names what a page mentions by id while it exists (AFS-106)', async () => {
      const made = await app.inject({
        method: 'POST',
        url: '/api/v2/workspaces',
        headers: { cookie: admin },
        payload: { key: 'edge', name: 'Edge' },
      });
      const { id } = made.json() as { id: string };
      const page = (
        await app.inject({
          method: 'GET',
          url: '/api/v2/audit?action=workspace',
          headers: { cookie: admin },
        })
      ).json() as { refs: Record<string, { name: string }> };
      expect(page.refs[id]).toEqual({ type: 'workspace', name: 'edge', path: '/w/edge' });
      // The workspace deleted earlier is named by its entry only, not in refs.
      expect(Object.values(page.refs).map((r) => r.name)).not.toContain('net');
      await app.inject({
        method: 'DELETE',
        url: `/api/v2/workspaces/${id}`,
        headers: { cookie: admin },
      });
    });

    it('says who joined or left a group, a person not made and why, a grant with its workspace (AFS-141)', async () => {
      const users = (
        await app.inject({ method: 'GET', url: '/api/v2/users', headers: { cookie: admin } })
      ).json() as { id: string; login: string }[];
      const id = (login: string) => users.find((u) => u.login === login)?.id;
      const group = (
        await app.inject({
          method: 'POST',
          url: '/api/v2/groups',
          headers: { cookie: admin },
          payload: { name: 'change-board' },
        })
      ).json() as { id: string };
      const members = (logins: string[]) =>
        app.inject({
          method: 'PUT',
          url: `/api/v2/groups/${group.id}/members`,
          headers: { cookie: admin },
          payload: { users: logins.map(id) },
        });
      await members(['dana']);
      await members(['omar']);
      // By what it says, not as the newest: both can be logged in one millisecond (AFS-614).
      const changes = (await listAudit(db(), { action: 'group.members' })).entries;
      expect(changes.map((e) => e.detail)).toContainEqual(
        expect.objectContaining({ added: ['omar'], removed: ['dana'] }),
      );

      await app.inject({
        method: 'POST',
        url: '/api/v2/users',
        headers: { cookie: admin },
        payload: { login: 'Nora', password: 'short' },
      });
      const refused = await newest('user.create');
      expect(refused).toMatchObject({
        result: 'refused',
        object: { type: 'user', name: 'nora' },
        detail: { error: 'invalid', reason: expect.stringMatching(/password/i) },
      });
      expect(JSON.stringify(refused)).not.toContain('"short"');

      const ws = (
        await app.inject({
          method: 'POST',
          url: '/api/v2/workspaces',
          headers: { cookie: admin },
          payload: { key: 'ops', name: 'Operations' },
        })
      ).json() as { id: string };
      await app.inject({
        method: 'POST',
        url: `/api/v2/workspaces/${ws.id}/grants`,
        headers: { cookie: admin },
        payload: { group: 'change-board', level: 'ro' },
      });
      expect((await newest('grant.create'))?.object.name).toBe(
        'Read for group change-board on Operations',
      );

      // AFS-195: a grant taken back says its workspace; deleting the group ends its grants, and
      // each ended grant is in the log with why.
      const grants = (
        await app.inject({
          method: 'GET',
          url: `/api/v2/workspaces/${ws.id}/grants`,
          headers: { cookie: admin },
        })
      ).json() as { id: string }[];
      expect(grants).toHaveLength(1);
      await app.inject({
        method: 'POST',
        url: `/api/v2/workspaces/${ws.id}/grants`,
        headers: { cookie: admin },
        payload: { user: 'omar', level: 'operator' },
      });
      const omarGrant = (await newest('grant.create'))?.object.id as string;
      await app.inject({
        method: 'DELETE',
        url: `/api/v2/grants/${omarGrant}`,
        headers: { cookie: admin },
      });
      expect(await newest('grant.delete')).toMatchObject({
        object: { name: 'Operate for Omar Haddad on Operations' },
        detail: { workspace: ws.id },
      });

      // AFS-232: a grant given by the workspace's key (as the pages ask) keeps its id, as one
      // taken back does, and a flow is named by its title.
      const hello = (
        await app.inject({
          method: 'POST',
          url: '/api/v2/workspaces/ops/projects',
          headers: { cookie: admin },
          payload: { key: 'hello', name: 'Hello', sample: 'hello' },
        })
      ).json() as { id: string };
      const flows = (
        await app.inject({
          method: 'GET',
          url: `/api/v2/projects/${hello.id}/flows`,
          headers: { cookie: admin },
        })
      ).json() as { flows: { file: string; name?: string }[] };
      const flow = flows.flows[0] as { file: string; name?: string };
      expect(flow.name).toBeTruthy();
      const given = await app.inject({
        method: 'POST',
        url: '/api/v2/workspaces/ops/grants',
        headers: { cookie: admin },
        payload: { user: 'omar', level: 'ro', project: hello.id, flow: flow.file },
      });
      expect(given.statusCode, given.body).toBe(201);
      expect(await newest('grant.create')).toMatchObject({
        object: { name: `Read for Omar Haddad on the flow ${flow.name} in Hello` },
        detail: { workspace: ws.id },
      });
      await app.inject({
        method: 'DELETE',
        url: `/api/v2/grants/${given.json().id}`,
        headers: { cookie: admin },
      });
      expect(await newest('grant.delete')).toMatchObject({
        object: { name: `Read for Omar Haddad on the flow ${flow.name} in Hello` },
        detail: { workspace: ws.id },
      });
      await app.inject({
        method: 'DELETE',
        url: `/api/v2/groups/${group.id}`,
        headers: { cookie: admin },
      });
      expect((await newest('group.delete'))?.detail).toMatchObject({
        grants: ['Read for group change-board on Operations'],
      });
      expect(await newest('grant.delete')).toMatchObject({
        result: 'ok',
        object: { id: grants[0]?.id, name: 'Read for group change-board on Operations' },
        detail: { workspace: ws.id, why: 'the group was deleted' },
      });
    });

    it('a change lists the fields whose values changed, not every field sent (AFS-141)', () => {
      const before = { name: 'nightly', description: '', gitRef: null, inputs: { a: 1 } };
      const after = { name: 'nightly', description: undefined, gitRef: null, inputs: { a: 2 } };
      expect(changedKeys({ ...before, inputs: { a: 2 } }, before, after)).toEqual(['inputs']);
      expect(changedKeys({ name: 'x' }, undefined, { name: 'x' })).toEqual(['name']);
    });

    it('keeps entries for the days it is told, or all of them', async () => {
      const old = await recordAudit(db(), {
        at: '2020-01-01T00:00:00.000Z',
        actor: null,
        source: 'server',
        action: 'test.old',
        object: { type: 'test' },
        result: 'ok',
      });
      expect(await pruneAudit(db(), 0)).toBe(0);
      expect(await pruneAudit(db(), 365)).toBe(1);
      expect((await listAudit(db(), { action: 'test' })).entries.map((e) => e.id)).not.toContain(
        old.id,
      );
    });

    it('records what the server commands changed, as done on the server', async () => {
      expect(changes('user', ['list'])).toBe(false);
      expect(changes('user', ['add', 'lena'])).toBe(true);
      const entry = await auditCommand(
        db(),
        'user',
        ['token', '--name', 'ci', 'lena', '--days', '1'],
        0,
        'operator',
      );
      expect(entry).toMatchObject({
        actor: null,
        source: 'cli',
        action: 'token.create',
        object: { type: 'token', name: 'ci' },
        result: 'ok',
        detail: { command: 'user token --name ci lena --days 1', osUser: 'operator', user: 'lena' },
      });
      expect(
        await auditCommand(db(), 'cert', ['install', 'cert.pem'], 1, 'operator'),
      ).toMatchObject({ action: 'certificate.install', result: 'failed' });
      // A command that was not understood did nothing.
      expect(await auditCommand(db(), 'user', ['add'], 2, 'operator')).toBeUndefined();
    });
  });
}

describe('CSV', () => {
  it('quotes what needs it and never lets a spreadsheet run a value', () => {
    const csv = auditCsv([
      {
        id: '1',
        at: '2026-11-13T10:00:00.000Z',
        actor: { id: 'u', login: 'dana' },
        source: 'api',
        action: 'workspace.create',
        object: { type: 'workspace', name: '=HYPERLINK("http://example.net")' },
        result: 'ok',
        detail: { note: 'a, b' },
      },
    ]);
    const row = csv.split('\r\n')[1] as string;
    expect(row).toContain(`"'=HYPERLINK(""http://example.net"")"`);
    expect(row).toContain('"{""note"":""a, b""}"');
  });
});
