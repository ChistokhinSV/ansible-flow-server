// AFS-520: a value encrypted with a stored vault password and written into an inventory. The
// format is Ansible's own (the fixed text below was decrypted by `ansible-vault` when this was
// written), the tag is there wherever the value goes, and the route is no way to read a secret.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type InventoryFs, readInventory } from '@ansible-flow/core/inventory/files';
import type { InventoryChangeOp } from '@ansible-flow/core/inventory/plan';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseDocument } from 'yaml';
import { buildApp } from '../../src/server/app';
import { listAudit } from '../../src/server/audit/store';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { planWithVaulted } from '../../src/server/inventory/vaulted';
import { isVaultText } from '../../src/server/inventory/vaultText';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { ProjectSync } from '../../src/server/projects/sync';
import { encryptVault } from '../../src/server/secrets/ansibleVault';
import { keyId, newKey } from '../../src/server/secrets/masterKey';
import { grant } from './helpers/grant';

const PASSWORD = 'correct horse battery staple';
const VAULT_PASSWORD = 'fictional-vault-pass-41';
const VALUE = 'fictional-token-8842';
const SALT = Buffer.alloc(32, 7);

describe('the encrypted text', () => {
  it('is what ansible-vault reads, with the vault id only when there is one', async () => {
    const text = await encryptVault(VALUE, VAULT_PASSWORD, undefined, SALT);
    expect(text).toMatchInlineSnapshot(`
      "$ANSIBLE_VAULT;1.1;AES256
      30373037303730373037303730373037303730373037303730373037303730373037303730373037
      3037303730373037303730373037303730373037303730370a653330336163646430396163643835
      63316565326261636531323963663766623430613133313238363262303733623236316164646333
      3462376666343062380a643266643132643439666436646166663238346530613263353632646262
      32646639366433393531633265663162386531386532313863616637643963646162"
    `);
    expect((await encryptVault(VALUE, VAULT_PASSWORD, 'network')).split('\n')[0]).toBe(
      '$ANSIBLE_VAULT;1.2;AES256;network',
    );
    expect(await encryptVault(VALUE, VAULT_PASSWORD, 'default', SALT)).toBe(text);
    // The line ends around a stored password are not part of it, as in a run.
    expect(await encryptVault(VALUE, `${VAULT_PASSWORD}\n`, undefined, SALT)).toBe(text);
    // A salt of its own each time: two equal values do not look equal.
    expect(await encryptVault(VALUE, VAULT_PASSWORD)).not.toBe(
      await encryptVault(VALUE, VAULT_PASSWORD),
    );
  });
});

describe('writing it into an inventory', () => {
  const planned = async (
    files: Record<string, string>,
    inventory: string,
    op: Omit<Extract<InventoryChangeOp, { op: 'set_var' }>, 'op' | 'value'>,
  ) => {
    const text = await encryptVault(VALUE, VAULT_PASSWORD, 'network');
    // One inventory file in an otherwise empty repository.
    const fs: InventoryFs = {
      kind: async (p) => (p in files ? 'file' : undefined),
      read: async (p) => files[p],
      list: async () => undefined,
    };
    const data = await readInventory(fs, inventory);
    return { text, plan: planWithVaulted(data, [{ op: 'set_var', ...op, value: text }]) };
  };
  const vaultedAt = (yaml: string, path: string[]) => {
    const node = parseDocument(yaml, { logLevel: 'error' }).getIn(path, true) as {
      tag?: string;
      value?: string;
    };
    return { tag: node?.tag, value: node?.value?.trimEnd() };
  };

  it('is tagged in a YAML inventory: a new value, one replaced beside a comment, a flow map', async () => {
    const yaml = [
      'all:',
      '  hosts:',
      '    fw-01:',
      '      api_token: "old" # rotate yearly',
      '      vlan_id: 10',
      '    sw-edge-01: { vlan_id: 20, api_token: old }',
      '',
    ].join('\n');
    for (const [host, key] of [
      ['fw-01', 'api_token'],
      ['fw-01', 'snmp_key'],
      ['sw-edge-01', 'api_token'],
    ] as const) {
      const { text, plan } = await planned({ 'hosts.yml': yaml }, 'hosts.yml', { host, key });
      if ('error' in plan) throw new Error(plan.error);
      const out = plan.writes[0]?.text ?? '';
      expect(vaultedAt(out, ['all', 'hosts', host, key])).toEqual({ tag: '!vault', value: text });
      expect(out).toContain('vlan_id: 10');
      if (host === 'fw-01' && key === 'api_token')
        expect(out).toContain('api_token: !vault | # rotate yearly\n        $ANSIBLE_VAULT;1.2');
    }
  });

  it('goes to a variables file for an INI inventory, never on its line', async () => {
    const files = { 'hosts.ini': '[edge]\nsw-edge-01 vlan_id=10\n' };
    const target = { host: 'sw-edge-01', key: 'api_token' };
    const inline = await planned(files, 'hosts.ini', { ...target, where: 'inventory' });
    expect(inline.plan).toEqual({
      error: expect.stringMatching(/An INI inventory line cannot hold an encrypted value/),
    });
    const { text, plan } = await planned(files, 'hosts.ini', { ...target, where: 'file' });
    if ('error' in plan) throw new Error(plan.error);
    expect(plan.writes.map((w) => w.path)).toEqual(['host_vars/sw-edge-01.yml']);
    expect(vaultedAt(plan.writes[0]?.text ?? '', ['api_token'])).toEqual({
      tag: '!vault',
      value: text,
    });
  });

  it('takes only a whole vaulted text for one', () => {
    expect(isVaultText('$ANSIBLE_VAULT;1.1;AES256\n6162\n')).toBe(true);
    expect(isVaultText('$ANSIBLE_VAULT;1.1;AES256 leak')).toBe(false);
    expect(isVaultText('$ANSIBLE_VAULT;1.1;AES256\n6162\napi_token: leak')).toBe(false);
  });
});

describe('over the API', () => {
  const root = mkdtempSync(join(tmpdir(), 'afs-vaulted-'));
  const lines: string[] = [];
  let database: Database;
  let app: FastifyInstance;
  let dana: string;
  let omar: string;
  let lina: string;
  let vault: string;
  let login: string;
  const call = async (cookie: string, method: 'GET' | 'POST', url: string, body?: unknown) => {
    const r = await app.inject({
      method,
      url: `/api/v2${url}`,
      headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { payload: JSON.stringify(body) } : {}),
    });
    return {
      status: r.statusCode,
      body: /json/.test(String(r.headers['content-type'])) ? r.json() : undefined,
      text: r.body,
    };
  };
  beforeAll(async () => {
    database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    await migrate(database.db as never);
    const log = createLogger({ level: 'debug', format: 'json', write: (l) => lines.push(l) });
    const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
    const sync = new ProjectSync(database.db, git, log);
    const bytes = newKey();
    app = buildApp({
      log,
      database,
      instance: 'test',
      projects: { git, sync, allowLocal: true },
      masterKey: { key: bytes, id: keyId(bytes), source: 'env' },
    });
    const signIn = async (name: string, admin: boolean) => {
      await createUser(database.db, { login: name, name, password: PASSWORD, admin });
      const reply = await app.inject({
        method: 'POST',
        url: '/api/v2/session',
        payload: { login: name, password: PASSWORD },
      });
      return /afs_session=[^;]*/.exec([reply.headers['set-cookie']].flat().join(';'))?.[0] ?? '';
    };
    dana = await signIn('dana', true);
    omar = await signIn('omar', false);
    lina = await signIn('lina', false);
    await call(dana, 'POST', '/workspaces', { key: 'net', name: 'Network' });
    await grant(database.db, 'net', 'omar', 'rw');
    await grant(database.db, 'net', 'lina', 'ro');
    const add = async (body: object) =>
      (await call(dana, 'POST', '/workspaces/net/credentials', body)).body.id as string;
    vault = await add({
      name: 'Network vault',
      kind: 'vault',
      fields: { vaultId: 'network' },
      secret: { password: VAULT_PASSWORD },
    });
    login = await add({
      name: 'Switches',
      kind: 'login',
      fields: { username: 'netops' },
      secret: { password: 'fictional-login-pass' },
    });
  });
  afterAll(async () => {
    await app.close();
    await database.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('encrypts for who may change the workspace, and logs neither value nor password', async () => {
    const ok = await call(omar, 'POST', `/credentials/${vault}/encrypt`, { value: VALUE });
    expect(ok.status).toBe(200);
    expect(ok.body.text).toMatch(/^\$ANSIBLE_VAULT;1\.2;AES256;network\n[0-9a-f\n]+$/);
    expect(
      (await call(lina, 'POST', `/credentials/${vault}/encrypt`, { value: VALUE })).status,
    ).toBe(403);
    // Another kind's password is not to be guessed at with this.
    const other = await call(omar, 'POST', `/credentials/${login}/encrypt`, { value: VALUE });
    expect(other).toMatchObject({ status: 400, body: { error: 'invalid' } });
    const { entries } = await listAudit(database.db, { action: 'credential.encrypt' });
    expect(entries.length).toBeGreaterThan(0);
    for (const secret of [VALUE, VAULT_PASSWORD, 'fictional-login-pass']) {
      expect(lines.join('\n')).not.toContain(secret);
      expect(JSON.stringify(entries)).not.toContain(secret);
      expect(ok.text + other.text).not.toContain(secret);
    }
  });

  it("is saved tagged in a project's and a workspace's inventory, and never shown", async () => {
    const { text } = (await call(omar, 'POST', `/credentials/${vault}/encrypt`, { value: VALUE }))
      .body;
    const cipher = (text as string).split('\n')[1] as string;
    const ops = [{ op: 'set_var', host: 'fw-01', key: 'api_token', value: text }];
    const yaml = 'all:\n  hosts:\n    fw-01:\n      vlan_id: 10\n';

    const made = (
      await call(dana, 'POST', '/workspaces/net/projects', {
        key: 'edge',
        name: 'Edge',
        sample: 'hello',
      })
    ).body;
    const base = (
      await call(dana, 'POST', `/projects/${made.id}/files`, {
        base: made.commit,
        message: 'Add the inventory',
        changes: [{ op: 'write', path: 'hosts.yml', text: yaml }],
      })
    ).body.commit;
    const change = { inventory: 'hosts.yml', base, ops };
    const preview = await call(omar, 'POST', `/projects/${made.id}/inventory/changes`, {
      ...change,
      preview: true,
    });
    expect(preview.status).toBe(200);
    expect(preview.text).not.toContain(cipher);
    const done = await call(omar, 'POST', `/projects/${made.id}/inventory/changes`, change);
    expect(done.status).toBe(201);
    const file = await call(
      omar,
      'GET',
      `/projects/${made.id}/files/content?commit=${done.body.commit}&path=hosts.yml`,
    );
    expect(file.text).toContain('api_token: !vault |\n        $ANSIBLE_VAULT;1.2;AES256');

    const inv = (
      await call(dana, 'POST', '/workspaces/net/inventories', { name: 'Offices', text: yaml })
    ).body;
    const saved = await call(omar, 'POST', `/inventories/${inv.id}/changes`, {
      base: inv.version,
      ops,
    });
    expect(saved.status).toBe(201);
    const read = await call(omar, 'GET', `/inventories/${inv.id}`);
    expect(read.text).not.toContain(cipher);
    expect(
      read.body.model.hosts[0].vars.find((v: { key: string }) => v.key === 'api_token').masked,
    ).toBe('(vaulted)');
    const kept = await database.db
      .selectFrom('workspace_inventory')
      .select('text')
      .where('id', '=', inv.id)
      .executeTakeFirstOrThrow();
    expect(kept.text).toContain('api_token: !vault |');
  });
});
