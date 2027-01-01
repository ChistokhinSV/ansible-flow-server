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
import { deepMasked, lineDiff, maskText } from '../../src/server/inventory/inventory';
import { listInventory, maskListed } from '../../src/server/inventory/mcp';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { ProjectSync } from '../../src/server/projects/sync';
import { VarIndexes } from '../../src/server/projects/vars';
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
      url: '/api/v2/session',
      payload: { login, password: PASSWORD },
    });
    return /afs_session=[^;]*/.exec([reply.headers['set-cookie']].flat().join(';'))?.[0] ?? '';
  };
  dana = await signIn('dana', true);
  omar = await signIn('omar', false);
  lina = await signIn('lina', false);
  await call(dana, 'POST', '/api/v2/workspaces', { key: 'net', name: 'Network' });
  await grant(database.db, 'net', 'omar', 'rw');
  await grant(database.db, 'net', 'lina', 'ro');
  const made = (
    await call(dana, 'POST', '/api/v2/workspaces/net/projects', {
      key: 'edge',
      name: 'Edge',
      sample: 'hello',
    })
  ).json();
  const saved = await call(dana, 'POST', `/api/v2/projects/${made.id}/files`, {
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
  call(who, 'GET', `/api/v2/projects/${project.id}/inventory${query}`);
const change = (who: string, body: Record<string, unknown>) =>
  call(who, 'POST', `/api/v2/projects/${project.id}/inventory/changes`, {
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

  it('refuses to change a file that is not UTF-8, and leaves its bytes (AFS-503)', async () => {
    const path = 'inventories/old.yml';
    const bytes = Buffer.from('# caf\u00e9\nall:\n  hosts:\n    fw-01:\n', 'latin1');
    const made = await call(dana, 'POST', `/api/v2/projects/${project.id}/files`, {
      message: 'Add an old inventory',
      changes: [{ op: 'write', path, base64: bytes.toString('base64') }],
    });
    expect(made.statusCode).toBe(201);
    const reply = await change(omar, {
      inventory: path,
      ops: [{ op: 'add_host', group: 'all', host: 'fw-02' }],
    });
    expect(reply.statusCode).toBe(422);
    expect(reply.json().message).toMatch(/old\.yml is not UTF-8 text/);
    const now = await git.read(project.id, made.json().commit, path);
    expect(now?.equals(bytes)).toBe(true);
    await call(dana, 'POST', `/api/v2/projects/${project.id}/files`, {
      message: 'Remove it',
      changes: [{ op: 'delete', path }],
    });
  });

  it('changes a variable in the file asked for, or says no: never in another', async () => {
    const at = { host: 'fw-01', key: 'mtu' };
    const lab = 'two/lab.yml';
    const vars = 'two/host_vars/fw-01.yml';
    const made = await call(dana, 'POST', `/api/v2/projects/${project.id}/files`, {
      message: 'Add an MTU written twice',
      changes: [
        { op: 'write', path: lab, text: 'all:\n  hosts:\n    fw-01:\n      mtu: 1500\n' },
        { op: 'write', path: vars, text: 'mtu: 9216\nntp: 192.0.2.5\n' },
      ],
    });
    expect(made.statusCode).toBe(201);
    const ask = (op: Record<string, unknown>) =>
      change(omar, { inventory: lab, preview: true, ops: [{ ...at, ...op }] });
    for (const file of [lab, vars]) {
      const set = await ask({ op: 'set_var', value: 1400, file });
      expect(set.statusCode).toBe(200);
      expect(set.json().files.map((f: { path: string }) => f.path)).toEqual([file]);
      const removed = await ask({ op: 'remove_var', file });
      // The designer packages before `file` know one place only: refused, not done elsewhere.
      if (removed.statusCode === 200)
        expect(removed.json().files.map((f: { path: string }) => f.path)).toEqual([file]);
      else {
        expect(removed.statusCode).toBe(422);
        expect(removed.json().message).toMatch(/not to two\/.*: change it on the Files tab/);
      }
    }
    // The same place again in one change set, also when the first op makes it.
    const twice = await change(omar, {
      inventory: lab,
      preview: true,
      ops: [
        { op: 'set_var', group: 'all', key: 'x', value: 1, where: 'file' },
        { op: 'set_var', group: 'all', key: 'x', value: 2, file: 'two/group_vars/all.yml' },
      ],
    });
    expect([twice.statusCode, twice.json().message]).toEqual([200, undefined]);
  });

  it('never writes over a variables file it did not read', async () => {
    const dir = 'big/host_vars/';
    const big = `${dir}fw-01.yml`;
    const made = await call(dana, 'POST', `/api/v2/projects/${project.id}/files`, {
      message: 'Add a large variables file',
      changes: [
        { op: 'write', path: 'big/lab.yml', text: 'all:\n  hosts:\n    fw-01:\n    fw-02:\n' },
        { op: 'write', path: `${dir}fw-02/README.md`, text: 'notes\n' },
      ],
    });
    expect(made.statusCode).toBe(201);
    // Larger than the Files tab takes: it came with a push.
    const base = made.json().commit;
    const pushed = await git.commitFile(project.id, {
      parent: base,
      path: big,
      text: `mtu: 9216\n${'# notes\n'.repeat(140_000)}`,
      author: { name: 'Lina', email: 'lina@example.net' },
      message: 'Add notes',
    });
    await git.publish(project.id, 'main', base, pushed);
    for (const host of ['fw-01', 'fw-02']) {
      const reply = await change(omar, {
        inventory: 'big/lab.yml',
        ops: [{ op: 'set_var', host, key: 'ntp', value: '192.0.2.5', where: 'file' }],
      });
      // Where Ansible reads the folder fw-02, a new fw-02.yml beside it is not the place.
      if (reply.statusCode === 201 && host === 'fw-02') {
        expect(reply.json().files).toEqual([`${dir}fw-02/vars.yml`]);
        continue;
      }
      expect(reply.statusCode).toBe(422);
      expect(reply.json().message).toMatch(/was not read|Ansible reads/);
    }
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

describe("the project's default inventory (AFS-601)", () => {
  let id: string;
  const cfg = async (commit: string) => String((await git.read(id, commit, 'ansible.cfg')) ?? '');
  const post = (who: string, body: Record<string, unknown>) =>
    call(who, 'POST', `/api/v2/projects/${id}/inventory/changes`, { ops: [], ...body });
  const view = async () => (await call(lina, 'GET', `/api/v2/projects/${id}/inventory`)).json();

  beforeAll(async () => {
    const made = (
      await call(dana, 'POST', '/api/v2/workspaces/net/projects', {
        key: 'bare',
        name: 'Bare',
        sample: 'hello',
      })
    ).json();
    id = made.id;
    // Whatever the sample brings: this project begins without an inventory named.
    await call(dana, 'POST', `/api/v2/projects/${id}/files`, {
      base: made.commit,
      message: 'Start',
      changes: [
        { op: 'write', path: 'ansible.cfg', text: '[defaults]\nforks = 20\n' },
        { op: 'write', path: 'NOTES.md', text: 'fw-01\n' },
      ],
    });
  });

  it('the first inventory saved in the editor is named in the same commit, a later one is not', async () => {
    const first = await post(omar, { inventory: 'inventories/hosts.yml', create: true });
    expect(first.statusCode, first.body).toBe(201);
    expect(first.json().files.sort()).toEqual(['ansible.cfg', 'inventories/hosts.yml']);
    expect(await cfg(first.json().commit)).toBe(
      '[defaults]\ninventory = inventories/hosts.yml\nforks = 20\n',
    );
    expect(await view()).toMatchObject({ inventory: 'inventories/hosts.yml' });
    const second = await post(omar, { inventory: 'inventories/lab.yml', create: true });
    expect(second.json().files).toEqual(['inventories/lab.yml']);
  });

  it('Settings names another: for who may write, and only one that is there', async () => {
    const body = { inventory: 'inventories/lab.yml', makeDefault: true };
    const flow = await post(omar, { ...body, inventory: 'NOTES.md' });
    expect(flow.statusCode).toBe(422);
    expect(flow.json().message).toMatch(/is not an inventory/);
    expect((await post(lina, body)).statusCode).toBe(403);
    const gone = await post(omar, { ...body, inventory: 'inventories/gone.yml' });
    expect(gone.statusCode).toBe(422);
    expect(gone.json().message).toContain('There is no inventory inventories/gone.yml');
    const saved = await post(omar, body);
    expect(saved.statusCode, saved.body).toBe(201);
    expect(await cfg(saved.json().commit)).toBe(
      '[defaults]\ninventory = inventories/lab.yml\nforks = 20\n',
    );
    // Asked again, there is nothing to write.
    expect((await post(omar, body)).json()).toMatchObject({ unchanged: true });
  });

  it('a change to an inventory that was there names it too, and the preview says so', async () => {
    const now = (await view()).commit;
    const base = (
      await call(dana, 'POST', `/api/v2/projects/${id}/files`, {
        base: now,
        message: 'No ansible.cfg',
        changes: [{ op: 'delete', path: 'ansible.cfg' }],
      })
    ).json().commit;
    const change = {
      base,
      inventory: 'inventories/lab.yml',
      ops: [{ op: 'add_group', group: 'core' }],
    };
    const preview = (await post(omar, { ...change, preview: true })).json();
    expect(preview.message, JSON.stringify([base, preview])).toBeUndefined();
    expect(preview.lines.slice(-2)).toEqual([
      'Named inventories/lab.yml in ansible.cfg, for runs that name none.',
      "Runs no longer read an ansible.cfg or hosts file of the image's own /etc/ansible.",
    ]);
    expect(preview.files.map((f: { path: string }) => f.path)).toContain('ansible.cfg');
    const saved = await post(omar, change);
    expect(await cfg(saved.json().commit)).toBe('[defaults]\ninventory = inventories/lab.yml\n');
  });

  it('AFS-605: one named in another way than on one line is kept', async () => {
    const text = '[defaults]\ninventory =\n    inventories/prod.yml\n';
    await call(dana, 'POST', `/api/v2/projects/${id}/files`, {
      base: (await view()).commit,
      message: 'The inventory below its key',
      changes: [{ op: 'write', path: 'ansible.cfg', text }],
    });
    const saved = await post(omar, {
      inventory: 'inventories/lab.yml',
      ops: [{ op: 'add_group', group: 'spare' }],
      base: (await view()).commit,
    });
    expect(saved.statusCode, saved.body).toBe(201);
    expect(await cfg(saved.json().commit)).toBe(text);
  });

  it('one outside the repository is kept and told', async () => {
    const text = '[defaults]\ninventory = /etc/ansible/hosts\n';
    await call(dana, 'POST', `/api/v2/projects/${id}/files`, {
      base: (await view()).commit,
      message: 'The machine inventory',
      changes: [{ op: 'write', path: 'ansible.cfg', text }],
    });
    expect(await view()).toMatchObject({ namedOutside: ['/etc/ansible/hosts'] });
    const saved = await post(omar, {
      inventory: 'inventories/lab.yml',
      ops: [{ op: 'add_group', group: 'access' }],
    });
    expect(await cfg(saved.json().commit)).toBe(text);
  });
});

describe('masking a diff', () => {
  const maskLine = (line: string) => maskText(line)[0];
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

// AFS-225 review: a value goes on over the lines under its key. Made-up values, all with "leak" in
// them: none may come out of the masking.
const HIDDEN = '(hidden: the name looks like a secret)';
const leaks = (lines: string[]) => lines.filter((l) => l.includes('leak'));

describe('masking a whole file', () => {
  it('hides every line of a block scalar under a secret name, whatever its indicators', () => {
    for (const indicator of ['|', '>', '|-', '>+', '|2', '>-2', '|+']) {
      const text = [
        `vault_password: ${indicator}`,
        '  leak-line-one',
        '',
        '    leak-line-two',
        'ntp_server: 192.0.2.1',
      ].join('\n');
      const shown = maskText(text);
      expect(leaks(shown), indicator).toEqual([]);
      expect(shown[0]).toBe(`vault_password: ${HIDDEN}`);
      expect(shown[1]).toBe(`  ${HIDDEN}`);
      expect(shown[2]).toBe('');
      // Back at the key's level: shown again.
      expect(shown[4]).toBe('ntp_server: 192.0.2.1');
    }
  });

  it('hides block scalars under hosts and group vars of an inventory, and in a host_vars file', () => {
    const inventory = [
      'all:',
      '  children:',
      '    edge:',
      '      hosts:',
      '        sw-edge-01:',
      '          ansible_password: >-',
      '            leak-host-folded',
      '            leak-host-more',
      '          ansible_host: 192.0.2.11',
      '      vars:',
      '        api_token: |',
      '          leak-group-literal',
      '        ntp_server: 192.0.2.1',
    ].join('\n');
    const shown = maskText(inventory);
    expect(leaks(shown)).toEqual([]);
    expect(shown).toContain('          ansible_host: 192.0.2.11');
    expect(shown).toContain('        ntp_server: 192.0.2.1');
    const hostVars = 'vlan_id: 120\nenable_secret: |+\n  leak-in-host-vars\n\nsite: lab-a\n';
    const vars = maskText(hostVars);
    expect(leaks(vars)).toEqual([]);
    expect(vars.at(-1)).toBe('site: lab-a');
  });

  it('hides a mapping or list under a secret name, a quoted value over lines, a vaulted block', () => {
    const text = [
      'password:',
      '  user: leak-user',
      '  value: leak-nested',
      'secret_list:',
      '- leak-item-one',
      '- leak-item-two',
      'snmp_token: "leak-quoted',
      '  leak-quoted-tail"',
      'note: !vault |',
      '  $ANSIBLE_VAULT;1.1;AES256',
      '  6c65616b6c65616b6c65616b6c65616b',
      'motd: |',
      '  Welcome to the lab',
      'creds:',
      '  user: dana',
      '  password: leak-under-plain-key',
    ].join('\n');
    const shown = maskText(text);
    expect(leaks(shown)).toEqual([]);
    expect(shown.join('\n')).not.toContain('6c65616b');
    expect(shown[8]).toBe('note: (vaulted)');
    // A block under a name that is not a secret is shown as it is.
    expect(shown.slice(11, 15)).toEqual([
      'motd: |',
      '  Welcome to the lab',
      'creds:',
      '  user: dana',
    ]);
  });

  it('shows a diff next to a secret block masked, context lines too', () => {
    const before = 'admin_password: |\n  leak-context\nsite: lab-a\n';
    const after = 'admin_password: |\n  leak-context\nsite: lab-b\n';
    const diff = lineDiff(before, after);
    expect(diff.map((l) => l.text).filter((t) => t.includes('leak'))).toEqual([]);
    expect(diff).toContainEqual({ type: ' ', text: `  ${HIDDEN}`, line: 2 });
    expect(diff).toContainEqual({ type: '+', text: 'site: lab-b', line: 3 });
    // A change inside the block says a line changed, never what.
    const inside = lineDiff(before, 'admin_password: |\n  leak-new-value\nsite: lab-a\n');
    expect(inside.map((l) => l.text).filter((t) => t.includes('leak'))).toEqual([]);
  });

  it("masks secrets inside a value whose own name is not a secret (the model's values)", () => {
    expect(deepMasked({ user: 'dana', password: 'leak', items: [{ api_key: 'leak' }] })).toEqual({
      value: { user: 'dana', password: HIDDEN, items: [{ api_key: HIDDEN }] },
      changed: true,
    });
    expect(deepMasked(['$ANSIBLE_VAULT;1.1;AES256 leak'])).toEqual({
      value: ['(vaulted)'],
      changed: true,
    });
    expect(deepMasked({ ntp: '192.0.2.1' }).changed).toBe(false);
  });
});

describe('secrets over several lines through the routes', () => {
  it('never answers them: not in the model, not in a preview', async () => {
    const head = (await read(lina)).json().commit;
    const written = await call(dana, 'POST', `/api/v2/projects/${project.id}/files`, {
      base: head,
      message: 'fw-01 variables',
      changes: [
        {
          op: 'write',
          path: 'inventories/host_vars/fw-01.yml',
          text: [
            'enable_password: |',
            '  leak-block-host-vars',
            'creds:',
            '  user: admin',
            '  password: leak-nested-model',
            'site: lab-a',
            '',
          ].join('\n'),
        },
      ],
    });
    expect(written.statusCode).toBe(201);
    const model = await read(lina, '?inventory=inventories/hosts.yml');
    const view = await read(lina);
    for (const reply of [model, view]) expect(reply.body).not.toContain('leak');
    const fw = view.json().model.hosts.find((h: { name: string }) => h.name === 'fw-01');
    expect(fw.vars.find((v: { key: string }) => v.key === 'creds')).toMatchObject({
      masked: '(hidden: a value in it looks like a secret)',
    });
    const preview = await change(omar, {
      preview: true,
      ops: [{ op: 'set_var', host: 'fw-01', key: 'site', value: 'lab-b' }],
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.body).not.toContain('leak');
    expect(JSON.stringify(preview.json().files)).toContain('site: lab-b');
  });
});

describe("the MCP list's values", () => {
  it('masks secrets inside a listed value and vault text', () => {
    const text = [
      'Variables written for it:',
      '  - creds = {"user":"dana","password":"leak-mcp"}  (hosts.yml:4)',
      '  - site = "lab-a"  (hosts.yml:6)',
      '  - blob = $ANSIBLE_VAULT;1.1;AES256 leak',
    ].join('\n');
    const shown = maskListed(text);
    expect(shown).not.toContain('leak');
    expect(shown).toContain(`  - creds = {"user":"dana","password":"${HIDDEN}"}  (hosts.yml:4)`);
    expect(shown).toContain('  - site = "lab-a"  (hosts.yml:6)');
  });
});

// AFS-319: the server's tool is read-only: it neither points to an edit it lacks nor ignores one.
describe("the MCP tool's answer", () => {
  // MCP asks the server's own routes at /api/v1 from inside it (mark.ts); a test asks /api/v2.
  const get = async (url: string) => {
    const r = await call(lina, 'GET', url.replace(/^\/api\/v1\//, '/api/v2/'));
    return { status: r.statusCode, json: r.json(), text: r.body };
  };

  it('shows no secret of a name the designer does not know, nor one behind an anchor', async () => {
    const head = (await read(lina)).json().commit;
    const written = await call(dana, 'POST', `/api/v2/projects/${project.id}/files`, {
      base: head,
      message: 'More secrets',
      changes: [
        {
          op: 'write',
          path: 'inventories/more.yml',
          text: [
            'all:',
            '  hosts:',
            '    fw-01:',
            '      lab: &pw leak-anchor',
            '      ansible_password: *pw',
            '      ansible_ssh_pass: leak-own-name',
            '      db: {pass: leak-inside, user: dana}',
            '      site: lab-a',
            '',
          ].join('\n'),
        },
      ],
    });
    expect(written.statusCode).toBe(201);
    const inventory = 'inventories/more.yml';
    const listed = await listInventory(git, get, project.id, {
      project: 'net/edge',
      inventory,
      host: 'fw-01',
    });
    expect(listed.text).toContain('site');
    expect(listed.text).not.toContain('leak');
    const view = await read(lina, `?inventory=${inventory}`);
    expect(view.body).not.toContain('leak');
    expect(view.body).toContain('lab-a');
    const vars = await new VarIndexes(git).index(project.id, written.json().commit, { inventory });
    expect(vars.defs.site?.[0]?.value).toBe('lab-a');
    expect(JSON.stringify(vars)).not.toContain('leak');
    const preview = await change(omar, {
      inventory,
      preview: true,
      ops: [{ op: 'set_var', host: 'fw-01', key: 'site', value: 'lab-b', where: 'inventory' }],
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.body).not.toContain('leak');
  });

  it('says where inventories change, and refuses an argument it does not take', async () => {
    const listed = await listInventory(git, get, project.id, { project: 'net/edge' });
    expect(listed.isError).toBeUndefined();
    expect(listed.text).not.toContain('action edit');
    expect(listed.text).toContain("Changes: on the project's Inventory tab, or in git.");
    const edit = await listInventory(git, get, project.id, {
      project: 'net/edge',
      action: 'edit',
      ops: [{ op: 'add_host', host: 'sw-edge-03', group: 'edge' }],
    });
    expect(edit.isError).toBe(true);
    expect(edit.text).toMatch(/^Unknown argument action: it takes project, inventory, host, group/);
  });
});

describe('inventories not named like one (AFS-308)', () => {
  it('lists root INI and YAML inventories and those operations use, not playbooks', async () => {
    const head = (await read(lina)).json().commit;
    const written = await call(dana, 'POST', `/api/v2/projects/${project.id}/files`, {
      base: head,
      message: 'Root files',
      changes: [
        { op: 'write', path: 'lab.ini', text: '[edge]\nsw-edge-01 ansible_host=192.0.2.21\n' },
        {
          op: 'write',
          path: 'staging.yml',
          text: 'core:\n  hosts:\n    fw-01:\n      ansible_host: 192.0.2.31\n',
        },
        { op: 'write', path: 'site.yml', text: '- hosts: all\n  tasks: []\n' },
        { op: 'write', path: 'tox.ini', text: '[tox]\nenvlist = py3\n' },
      ],
    });
    expect(written.statusCode).toBe(201);
    const now = new Date().toISOString();
    await database.db
      .insertInto('launch_config')
      .values({
        id: 'cfg-afs-308',
        project_id: project.id,
        name: 'Edge lab hosts',
        description: null,
        flow_file: 'flows/hello/hello.flow.yaml',
        git_ref: null,
        commit_id: null,
        inventory: 'lab.ini',
        ee_image: null,
        environment_id: null,
        mode: 'check',
        run_limit: null,
        inputs_json: '{}',
        notify_json: null,
        created_at: now,
        updated_at: now,
      } as never)
      .execute();
    const view = (await read(lina)).json();
    const paths = view.inventories.map((c: { path: string }) => c.path);
    expect(view.inventories[0]).toEqual({ path: 'inventories/lab.yml', named: true });
    expect(view.inventories[1]).toEqual({ path: 'lab.ini', usedBy: ['Edge lab hosts'] });
    expect(paths).toContain('staging.yml');
    expect(paths).not.toContain('site.yml');
    expect(paths).not.toContain('tox.ini');
    const lab = (await read(lina, '?inventory=lab.ini')).json();
    expect(lab.model.hosts.map((h: { name: string }) => h.name)).toEqual(['sw-edge-01']);
  });
});

describe('ansible.cfg with several inventories (AFS-569)', () => {
  it('shows them together first, as a run reads them, and changes the file a thing is in', async () => {
    const made = (
      await call(dana, 'POST', '/api/v2/workspaces/net/projects', {
        key: 'several',
        name: 'Several',
        sample: 'hello',
      })
    ).json();
    const saved = await call(dana, 'POST', `/api/v2/projects/${made.id}/files`, {
      base: made.commit,
      message: 'Two inventories',
      changes: [
        {
          op: 'write',
          path: 'ansible.cfg',
          text: '[defaults]\ninventory = inv/a.yml, inv/b.ini\n',
        },
        {
          op: 'write',
          path: 'inv/a.yml',
          text: 'lab:\n  hosts:\n    sw-01:\n      site: a\n',
        },
        { op: 'write', path: 'inv/b.ini', text: '[lab]\nsw-01 site=b\nsw-02\n' },
      ],
    });
    expect(saved.statusCode).toBe(201);
    const url = `/api/v2/projects/${made.id}/inventory`;
    const view = (await call(omar, 'GET', url)).json();
    expect(view.inventory).toBe('ansible.cfg');
    expect(view.inventories.slice(0, 3)).toEqual([
      { path: 'ansible.cfg', named: true, all: ['inv/a.yml', 'inv/b.ini'] },
      { path: 'inv/a.yml', named: true },
      { path: 'inv/b.ini', named: true },
    ]);
    expect(view.model.hosts.map((h: { name: string }) => h.name)).toEqual(['sw-01', 'sw-02']);
    // Of a variable written in both, the last is the one a run uses.
    const vars = view.model.hosts[0].vars.map((v: { value: unknown }) => v.value);
    expect(vars).toEqual(['b']);
    const changed = await call(omar, 'POST', `${url}/changes`, {
      inventory: 'ansible.cfg',
      ops: [{ op: 'remove_host', host: 'sw-02' }],
      preview: true,
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.json().files.map((f: { path: string }) => f.path)).toEqual(['inv/b.ini']);
    const one = (await call(omar, 'GET', `${url}?inventory=inv/a.yml`)).json();
    expect(one.model.hosts).toHaveLength(1);
  });
});
