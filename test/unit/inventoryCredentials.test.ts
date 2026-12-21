// Credentials on the groups and hosts of a workspace inventory (AFS-425): named by `afs_credential`,
// checked against the workspace when saved, won as Ansible wins a variable, and in the run's
// inventory as their connection variables, with the operation's moved to `all` beneath them.
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { bindingsOf, hostCredentials } from '../../src/server/inventories/credentials';
import {
  boundCredentials,
  inventoryConnections,
  modelOfText,
  WorkspaceInventories,
} from '../../src/server/inventories/store';
import { createWorkspace } from '../../src/server/projects/store';
import { CREDENTIAL_DIR, credentialsFor } from '../../src/server/runs/credentials';
import {
  createCredential,
  deleteCredential,
  type Revealed,
  updateCredential,
} from '../../src/server/secrets/credentials';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { emptyWorkspaces } from './helpers/clean';

const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const SSH = `-----BEGIN OPENSSH PRIVATE KEY-----\n${'QUFB'.repeat(12)}\n-----END OPENSSH PRIVATE KEY-----`;
const TEXT = `all:
  children:
    branch:
      vars:
        afs_credential: [lab-ssh, lab-become]
      children:
        branch_fw:
          vars:
            afs_credential: fw-login
          hosts:
            fw-01: {}
      hosts:
        sw-edge-01: {}
        sw-edge-02:
          afs_credential: fw-login
    core:
      hosts:
        sw-core-01: {}
`;

describe('credentials on inventory groups and hosts', () => {
  const root = mkdtempSync(join(tmpdir(), 'afs-inv-cred-'));
  let database: Database;
  let workspace: string;
  let inventories: WorkspaceInventories;
  const ids: Record<string, string> = {};
  const db = () => database.db;

  beforeAll(async () => {
    database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    await migrate(database.db as never);
    await emptyWorkspaces(db());
    workspace = (await createWorkspace(db(), { key: 'net', name: 'Network' })).id;
    const make = async (name: string, kind: string, fields: object, secret: object) =>
      (ids[name] = (
        await createCredential(db(), key, workspace, { name, kind, fields, secret } as never)
      ).id);
    await make('lab-ssh', 'ssh_key', { username: 'netops' }, { privateKey: SSH });
    await make('lab-become', 'become', { method: 'enable' }, { password: 'b3come-lab' });
    await make('fw-login', 'login', { username: 'fwadmin' }, { password: 'f1rewall-lab' });
    await make('api', 'env', {}, { NETBOX_TOKEN: 'n0t-a-token' });
    inventories = new WorkspaceInventories(db());
  });
  afterAll(async () => {
    await database?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('each host gets what Ansible would give it: its own, else its deepest group', async () => {
    const { model } = await modelOfText(TEXT);
    const of = hostCredentials(model, bindingsOf(model));
    expect(of.get('fw-01')).toEqual(['fw-login']);
    expect(of.get('sw-edge-01')).toEqual(['lab-ssh', 'lab-become']);
    expect(of.get('sw-edge-02')).toEqual(['fw-login']);
    expect(of.has('sw-core-01')).toBe(false);
    expect(
      await inventoryConnections(TEXT, ['fw-01', 'sw-edge-01', 'sw-edge-02', 'sw-core-01']),
    ).toEqual([
      { via: ['fw-login'], count: 2, hosts: ['fw-01', 'sw-edge-02'] },
      { via: ['lab-ssh', 'lab-become'], count: 1, hosts: ['sw-edge-01'] },
      { via: [], count: 1, hosts: ['sw-core-01'] },
    ]);
  });

  it('a save names only credentials of the workspace, of a connection kind, one of each', async () => {
    const made = await inventories.create(workspace, { name: 'Lab', text: TEXT }, 'dana');
    const save = (text: string) => inventories.save(made.id, { base: made.version, text }, 'dana');
    await expect(save(TEXT.replace('fw-login', 'nobody'))).rejects.toThrow(
      /No credential "nobody" in this workspace \(group branch_fw\)/,
    );
    await expect(
      save(TEXT.replace('afs_credential: fw-login', 'afs_credential: api')),
    ).rejects.toThrow(/a group or host names an SSH key, a login or a become password/);
    await expect(
      save(TEXT.replace('[lab-ssh, lab-become]', '[lab-ssh, fw-login]')),
    ).rejects.toThrow(/names two credentials to connect with/);
    // Named by the inventory: not deleted or renamed from under it.
    await expect(deleteCredential(db(), ids['fw-login'] as string)).rejects.toThrow(
      /The inventory Lab names it on group branch_fw/,
    );
    await expect(
      updateCredential(db(), key, ids['lab-ssh'] as string, { name: 'lab-ssh-2' }),
    ).rejects.toThrow(/names it on group branch/);
  });

  it("the run's inventory has their variables, the operation's beneath them on all", async () => {
    const bound = await boundCredentials(db(), key, workspace, TEXT);
    expect(bound.map((c) => c.name).sort()).toEqual(['fw-login', 'lab-become', 'lab-ssh']);
    const operation: Revealed = {
      kind: 'login',
      name: 'ops-login',
      fields: { username: 'ops' },
      secret: { password: 'op3rator-pw' },
    };
    const dir = join(root, 'cred');
    const creds = await credentialsFor([operation], dir, undefined, [], { text: TEXT, bound });
    expect(creds.inventoryFile).toBe(`${CREDENTIAL_DIR}/inventory.yml`);
    // Extra variables would win over every group: the operation's connection is not one now.
    expect(creds.vars.ansible_user).toBeUndefined();
    expect(creds.vars.ansible_password).toBeUndefined();
    const file = join(dir, 'inventory.yml');
    // Windows keeps no Unix modes.
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    const run = parse(readFileSync(file, 'utf8'));
    expect(run.all.vars).toEqual({ ansible_user: 'ops', ansible_password: 'op3rator-pw' });
    const branch = run.all.children.branch;
    expect(branch.vars).toEqual({
      ansible_ssh_private_key_file: `${CREDENTIAL_DIR}/inventory-key-1`,
      ansible_user: 'netops',
      ansible_become_password: 'b3come-lab',
      ansible_become_method: 'enable',
    });
    expect(branch.children.branch_fw.vars).toEqual({
      ansible_user: 'fwadmin',
      ansible_password: 'f1rewall-lab',
    });
    expect(branch.hosts['sw-edge-02'].afs_credential).toBeUndefined();
    expect(readFileSync(join(dir, 'inventory-key-1'), 'utf8')).toBe(`${SSH}\n`);
    expect(creds.secrets).toEqual(
      expect.arrayContaining(['b3come-lab', 'f1rewall-lab', 'op3rator-pw']),
    );
    expect(creds.notes).toContain('inventory: "fw-login" for 2 hosts of the inventory');
    await creds.cleanup();
  });

  it('a key with a passphrase is refused on a group, by name', async () => {
    const bound: Revealed[] = [
      {
        kind: 'ssh_key',
        name: 'lab-ssh',
        fields: {},
        secret: { privateKey: SSH, passphrase: 'unl0ck-me' },
      },
    ];
    await expect(
      credentialsFor([], join(root, 'p'), undefined, [], {
        text: 'all:\n  vars:\n    afs_credential: lab-ssh\n  hosts:\n    fw-01: {}\n',
        bound,
      }),
    ).rejects.toThrow(/The SSH key "lab-ssh" has a passphrase/);
  });
});
