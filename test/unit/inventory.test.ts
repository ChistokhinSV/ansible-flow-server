// AFS-225 (ADR-0040 §1): a project's inventory on the pages. Read with the designer's code at a
// commit, values of secret-looking names and vaulted values never sent; changed with the designer's
// ops, previewed with a masked diff, saved as one commit by the person, refused where the branch
// changed the same files; recorded in the audit by the op names only. MCP lists it, never edits.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { listAudit } from '../../src/server/audit/store';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { lineDiff, maskLine } from '../../src/server/inventory/inventory';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { ProjectSync } from '../../src/server/projects/sync';
import { grant } from './helpers/grant';

const root = mkdtempSync(join(tmpdir(), 'afs-inventory-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const PASSWORD = 'correct horse battery staple';
// A made-up value: it must never come back in an answer.
const SECRET = 'not-a-real-password-7731';

let database: Database;
let app: FastifyInstance;
let git: Git;
let dana: string;
let omar: string;
let lina: string;
let project: { id: string; commit: string };

function call(cookie: string, method: 'GET' | 'POST', url: string, body?: unknown) {
  return app.inject({
    method,
    url,
    headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
}

beforeAll(async () => {
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
  git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  const sync = new ProjectSync(database.db, git, log);
  app = buildApp({ log, database, instance: 'test', projects: { git, sync, allowLocal: true } });
  const signIn = async (login: string, admin: boolean) => {
    await createUser(database.db, { login, name: login, password: PASSWORD, admin });
    const reply = await app.inject({
      method: 'POST',
      url: '/api/v1/session',
      payload: { login, password: PASSWORD },
    });
    return /afs_session=[^;]*/.exec([reply.headers['set-cookie']].flat().join(';'))?.[0] ?? '';
  };
  dana = await signIn('dana', true);
  omar = await signIn('omar', false);
  lina = await signIn('lina', false);
  await call(dana, 'POST', '/api/v1/workspaces', { key: 'net', name: 'Network' });
  await grant(database.db, 'net', 'omar', 'rw');
  await grant(database.db, 'net', 'lina', 'ro');
  const made = (
    await call(dana, 'POST', '/api/v1/workspaces/net/projects', {
      key: 'edge',
      name: 'Edge',
      sample: 'hello',
    })
  ).json();
  const saved = await call(dana, 'POST', `/api/v1/projects/${made.id}/files`, {
    base: made.commit,
    message: 'Add the lab inventory',
    changes: [
      { op: 'write', path: 'ansible.cfg', text: '[defaults]\ninventory = inventories/lab.yml\n' },
      {
        op: 'write',
        path: 'inventories/lab.yml',
        text: [
          '# The lab',
          'all:',
          '  children:',
          '    edge:',
          '      hosts:',
          '        sw-edge-01:',
          '          ansible_host: 192.0.2.11',
          `          ansible_password: ${SECRET}`,
          '        sw-edge-02:',
          '    core:',
          '      hosts:',
          '        fw-01:',
          '',
        ].join('\n'),
      },
      { op: 'write', path: 'inventories/host_vars/sw-edge-01.yml', text: 'vlan_id: 10\n' },
      { op: 'write', path: 'inventories/netbox.yml', text: 'plugin: netbox.netbox.nb_inventory\n' },
    ],
  });
  expect(saved.statusCode).toBe(201);
  project = { id: made.id, commit: saved.json().commit };
});
afterAll(async () => {
  await app.close();
  await database.close();
});

const read = (who: string, query = '') =>
  call(who, 'GET', `/api/v1/projects/${project.id}/inventory${query}`);
const change = (who: string, body: Record<string, unknown>) =>
  call(who, 'POST', `/api/v1/projects/${project.id}/inventory/changes`, {
    inventory: 'inventories/lab.yml',
    ...body,
  });

describe("a project's inventory", () => {
  it('reads what ansible.cfg names, masked, with the files to choose from', async () => {
    const reply = await read(lina);
    expect(reply.statusCode).toBe(200);
    expect(reply.body).not.toContain(SECRET);
    const view = reply.json();
    expect(view).toMatchObject({
      commit: project.commit,
      inventory: 'inventories/lab.yml',
      mayChange: false,
    });
    expect(view.inventories[0]).toEqual({ path: 'inventories/lab.yml', named: true });
    const host = view.model.hosts.find((h: { name: string }) => h.name === 'sw-edge-01');
    expect(host.groups).toEqual(['edge']);
    const password = host.vars.find((v: { key: string }) => v.key === 'ansible_password');
    expect(password.masked).toMatch(/hidden/);
    expect(password.value).toBeUndefined();
    expect(host.vars.find((v: { key: string }) => v.key === 'vlan_id')).toMatchObject({
      value: 10,
      where: 'host_vars',
      file: 'inventories/host_vars/sw-edge-01.yml',
    });
    // The folder holds a dynamic source: read-only, said why.
    const folder = (await read(lina, '?inventory=inventories')).json();
    const netbox = folder.model.sources.find((s: { path: string }) =>
      s.path.endsWith('netbox.yml'),
    );
    expect(netbox).toMatchObject({ changeable: false });
    expect(netbox.reason).toMatch(/when a run starts/);
    expect((await read(omar)).json().mayChange).toBe(true);
  });

  it('previews a change set masked, and writes nothing', async () => {
    const reply = await change(omar, {
      preview: true,
      ops: [
        { op: 'add_host', host: 'sw-edge-03', group: 'edge' },
        { op: 'set_var', host: 'sw-edge-01', key: 'ansible_password', value: 'another-one-9' },
        { op: 'rename_host', host: 'sw-edge-01', to: 'sw-edge-11' },
      ],
    });
    expect(reply.statusCode).toBe(200);
    expect(reply.body).not.toContain(SECRET);
    expect(reply.body).not.toContain('another-one-9');
    const preview = reply.json();
    expect(preview.lines[0]).toBe('Added sw-edge-03 to edge.');
    const lab = preview.files.find((f: { path: string }) => f.path === 'inventories/lab.yml');
    expect(lab.lines).toContainEqual({ type: '+', text: '        sw-edge-03: {}', line: 10 });
    // The variables file goes with the renamed host.
    expect(preview.files).toContainEqual({
      path: 'inventories/host_vars/sw-edge-11.yml',
      from: 'inventories/host_vars/sw-edge-01.yml',
      lines: [],
    });
    expect(preview.model.hosts.map((h: { name: string }) => h.name)).toContain('sw-edge-11');
    expect((await read(lina)).json().commit).toBe(project.commit);
  });

  it('saves one commit by the person, audited by names, never values', async () => {
    // ro reads only.
    expect(
      (await change(lina, { ops: [{ op: 'add_host', host: 'sw-edge-04', group: 'edge' }] }))
        .statusCode,
    ).toBe(403);
    const reply = await change(omar, {
      base: project.commit,
      ops: [
        { op: 'add_host', host: 'sw-edge-03', group: 'edge' },
        { op: 'set_var', group: 'edge', key: 'ntp_server', value: '192.0.2.123' },
      ],
    });
    expect(reply.statusCode).toBe(201);
    const { commit, files } = reply.json();
    expect(files).toEqual(['inventories/lab.yml']);
    const info = await git.commitInfo(project.id, commit);
    expect(info).toMatchObject({
      subject: 'Inventory: added sw-edge-03 to edge and 1 more',
      author: 'omar',
    });
    const text = (await git.read(project.id, commit, 'inventories/lab.yml'))?.toString() ?? '';
    // Comments and the rest of the file stay.
    expect(text).toMatch(/^# The lab\n/);
    expect(text).toContain(SECRET);
    const audit = await listAudit(database.db, { action: 'project.inventory-change' });
    // The refusal above is recorded too; this commit once.
    expect(audit.entries.map((e) => e.result)).toEqual(['ok', 'refused']);
    expect(audit.entries[0]).toMatchObject({
      actor: { login: 'omar' },
      result: 'ok',
      detail: {
        inventory: 'inventories/lab.yml',
        commit,
        ops: ['add_host host=sw-edge-03 group=edge', 'set_var group=edge key=ntp_server'],
      },
    });
    expect(JSON.stringify(audit.entries[0])).not.toContain('192.0.2.123');
    const view = (await read(lina)).json();
    expect(view.commit).toBe(commit);
    expect(view.model.groups.find((g: { name: string }) => g.name === 'edge').hosts).toContain(
      'sw-edge-03',
    );
    project.commit = commit;
  });

  it("refuses an op with the designer's reason, and where the branch changed the same files", async () => {
    const bad = await change(omar, { ops: [{ op: 'add_host', host: 'bad name', group: 'edge' }] });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().message).toMatch(/^op 1 \(add_host\)/);
    const base = project.commit;
    const moved = await git.commitFile(project.id, {
      parent: base,
      path: 'inventories/lab.yml',
      text: 'all:\n  children: {}\n',
      author: { name: 'Lina', email: 'lina@example.net' },
      message: 'Empty the lab',
    });
    await git.publish(project.id, 'main', base, moved);
    const clash = await change(omar, {
      base,
      ops: [{ op: 'remove_host', host: 'fw-01' }],
    });
    expect(clash.statusCode).toBe(409);
    expect(clash.json()).toMatchObject({ error: 'conflict', files: ['inventories/lab.yml'] });
  });

  it('makes a new YAML inventory', async () => {
    expect(
      (await change(omar, { inventory: 'inventories/new.ini', create: true, ops: [] })).statusCode,
    ).toBe(422);
    const made = await change(omar, {
      inventory: 'inventories/hosts.yml',
      create: true,
      ops: [{ op: 'add_group', group: 'lab' }],
    });
    expect(made.statusCode).toBe(201);
    const view = (await read(lina, '?inventory=inventories/hosts.yml')).json();
    expect(view.model.groups.map((g: { name: string }) => g.name)).toContain('lab');
    expect(
      (await change(omar, { inventory: 'inventories/hosts.yml', create: true, ops: [] }))
        .statusCode,
    ).toBe(422);
  });
});

describe('masking a diff', () => {
  it('hides values of secret-looking names and vaulted lines', () => {
    expect(maskLine('  admin_password: x1')).toBe(
      '  admin_password: (hidden: the name looks like a secret)',
    );
    expect(maskLine('  api_token: !vault |')).toMatch(/api_token: \(/);
    expect(maskLine('          $ANSIBLE_VAULT;1.1;AES256')).toBe('          (vaulted)');
    expect(maskLine('fw-01 ansible_host=192.0.2.1 ansible_password=x1')).toBe(
      'fw-01 ansible_host=192.0.2.1 ansible_password=(hidden: the name looks like a secret)',
    );
    expect(maskLine('  ntp_server: 192.0.2.1')).toBe('  ntp_server: 192.0.2.1');
  });

  it('shows the changed lines with a little around them', () => {
    const before = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].join('\n');
    const after = ['a', 'b', 'c', 'D', 'e', 'f', 'g'].join('\n');
    expect(lineDiff(before, after)).toEqual([
      { type: ' ', text: 'b', line: 2 },
      { type: ' ', text: 'c', line: 3 },
      { type: '-', text: 'd' },
      { type: '+', text: 'D', line: 4 },
      { type: ' ', text: 'e', line: 5 },
      { type: ' ', text: 'f', line: 6 },
    ]);
  });
});
