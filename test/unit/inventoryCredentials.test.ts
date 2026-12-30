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
import { answerText } from '../../src/server/inventories/answer';
import { hostCredentials } from '../../src/server/inventories/credentials';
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
    const of = hostCredentials(model, TEXT);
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
    const run = parse(readFileSync(file, 'utf8'), { logLevel: 'error' });
    expect(run.all.vars).toEqual({ ansible_user: 'ops', ansible_password: 'op3rator-pw' });
    const branch = run.all.children.branch;
    expect(branch.vars).toEqual({
      ansible_private_key_file: `${CREDENTIAL_DIR}/inventory-key-1`,
      ansible_ssh_private_key_file: `${CREDENTIAL_DIR}/inventory-key-1`,
      ansible_user: 'netops',
      ansible_become_password: 'b3come-lab',
      ansible_become_method: 'enable',
      // AFS-494: the operation's login is not theirs.
      ansible_password: '',
    });
    expect(branch.children.branch_fw.vars).toEqual({
      ansible_user: 'fwadmin',
      ansible_password: 'f1rewall-lab',
      // AFS-494: nor the outer group's key and become password.
      ansible_private_key_file: '',
      ansible_ssh_private_key_file: '',
      ansible_become_password: '',
      ansible_become_method: null,
    });
    expect(branch.hosts['sw-edge-02'].afs_credential).toBeUndefined();
    expect(readFileSync(join(dir, 'inventory-key-1'), 'utf8')).toBe(`${SSH}\n`);
    expect(creds.secrets).toEqual(
      expect.arrayContaining(['b3come-lab', 'f1rewall-lab', 'op3rator-pw']),
    );
    expect(creds.notes).toContain('inventory: "fw-login" for 2 hosts of the inventory');
    await creds.cleanup();
  });

  /** The run's inventory as Ansible reads it: the variables each host ends with. */
  const runOf = async (text: string, operation: Revealed[] = []) => {
    const dir = join(root, `r${Math.random()}`);
    const bound = await boundCredentials(db(), key, workspace, text);
    const creds = await credentialsFor(operation, dir, undefined, [], { text, bound });
    const written = readFileSync(join(dir, 'inventory.yml'), 'utf8');
    return { notes: creds.notes, written, all: parse(written, { logLevel: 'error' }).all };
  };
  const OPERATION: Revealed[] = [
    { kind: 'ssh_key', name: 'ops-key', fields: { username: 'ops' }, secret: { privateKey: SSH } },
    { kind: 'become', name: 'ops-sudo', fields: {}, secret: { password: 'op3rator-sudo' } },
  ];

  it('AFS-494: a host with its own credential is not offered the key or password of another', async () => {
    const text = `all:
  children:
    edge:
      vars: {afs_credential: [lab-ssh, lab-become]}
      hosts:
        sw-01: {}
        sw-02: {afs_credential: fw-login} # by password
`;
    const { all, written, notes } = await runOf(text);
    expect(all.children.edge.hosts['sw-02']).toEqual({
      ansible_user: 'fwadmin',
      ansible_password: 'f1rewall-lab',
      ansible_private_key_file: '',
      ansible_ssh_private_key_file: '',
      ansible_become_password: '',
      ansible_become_method: null,
    });
    // The host that has them keeps them, and the rest of the text is as it was.
    expect(all.children.edge.vars.ansible_become_password).toBe('b3come-lab');
    expect(all.children.edge.hosts['sw-01']).toEqual({});
    expect(written).toContain('} # by password');
    expect(notes).toContain(
      "inventory: no become password for 1 host: the credentials named for them have none, and another's is not used",
    );
    // Nor the operation's.
    const own = await runOf(
      'all:\n  hosts:\n    sw-01: {}\n    sw-02:\n      afs_credential: fw-login\n',
      OPERATION,
    );
    expect(own.all.vars).toEqual({ ansible_user: 'ops', ansible_become_password: 'op3rator-sudo' });
    expect(own.all.hosts['sw-02']).toEqual({
      ansible_user: 'fwadmin',
      ansible_password: 'f1rewall-lab',
      ansible_private_key_file: '',
      ansible_ssh_private_key_file: '',
      ansible_become_password: '',
    });
    // An empty list is the operation's own, also beneath a group that names others.
    const back = await runOf(text.replace('fw-login', '[]'), OPERATION);
    expect(back.all.children.edge.hosts['sw-02']).toEqual({
      ansible_user: 'ops',
      ansible_become_password: 'op3rator-sudo',
      ansible_become_method: null,
      ansible_private_key_file: `${CREDENTIAL_DIR}/ssh_key`,
      ansible_ssh_private_key_file: `${CREDENTIAL_DIR}/ssh_key`,
    });
  });

  it('AFS-494: a host that names only a become password still connects as it would without it', async () => {
    const login: Revealed[] = [
      {
        kind: 'login',
        name: 'ops-login',
        fields: { username: 'ops' },
        secret: { password: 'op3' },
      },
    ];
    const only = 'all:\n  hosts:\n    sw-01:\n      afs_credential: lab-become\n';
    const become = { ansible_become_password: 'b3come-lab', ansible_become_method: 'enable' };
    // Not emptied: the operation's key (given to every host) and its login reach the host.
    expect((await runOf(only, OPERATION)).all.hosts['sw-01']).toEqual(become);
    const byLogin = await runOf(only, login);
    expect(byLogin.all.hosts['sw-01']).toEqual(become);
    expect(byLogin.all.vars).toEqual({ ansible_user: 'ops', ansible_password: 'op3' });
    // The same named on all.
    const onAll = await runOf(
      'all:\n  vars:\n    afs_credential: lab-become\n  hosts:\n    sw-01: {}\n',
      login,
    );
    expect(onAll.all.vars).toEqual({ ansible_user: 'ops', ansible_password: 'op3', ...become });
    // Beneath a group with a key: that group's key, and still not the operation's login.
    const nested = await runOf(
      `all:
  children:
    edge:
      vars: {afs_credential: lab-ssh}
      hosts:
        sw-01: {afs_credential: lab-become}
`,
      login,
    );
    expect(nested.all.children.edge.hosts['sw-01']).toEqual(become);
    expect(nested.all.children.edge.vars).toMatchObject({
      ansible_user: 'netops',
      ansible_private_key_file: `${CREDENTIAL_DIR}/inventory-key-1`,
      ansible_password: '',
    });
  });

  it('AFS-494: what is written in the inventory itself wins, and is never emptied', async () => {
    const { all } = await runOf(`all:
  vars:
    ansible_become_password: written-by-hand
  children:
    edge:
      hosts:
        sw-01:
          ansible_user: netadmin
          afs_credential: fw-login
        sw-02:
          ansible_ssh_user: netadmin
          afs_credential: lab-ssh
`);
    expect(all.children.edge.hosts['sw-01']).toEqual({
      ansible_user: 'netadmin',
      ansible_password: 'f1rewall-lab',
    });
    expect(all.children.edge.hosts['sw-02']).toEqual({
      ansible_ssh_user: 'netadmin',
      ansible_private_key_file: `${CREDENTIAL_DIR}/inventory-key-1`,
      ansible_ssh_private_key_file: `${CREDENTIAL_DIR}/inventory-key-1`,
    });
    expect(all.vars).toEqual({ ansible_become_password: 'written-by-hand' });
    // Named on all: they are every host's, not the operation's.
    const onAll = await runOf(
      'all:\n  vars:\n    afs_credential: fw-login\n  hosts:\n    sw-01: {}\n',
      OPERATION,
    );
    expect(onAll.all.vars).toMatchObject({
      ansible_user: 'fwadmin',
      ansible_become_password: '',
    });
  });

  it('AFS-494: of groups as deep, the one Ansible takes is named', async () => {
    const two = (a: string, b: string, more = '') => `all:
  children:
    ${a}:
      vars: {afs_credential: lab-ssh${more}}
      hosts: {sw-01: {}}
    ${b}:
      vars: {afs_credential: fw-login}
      hosts: {sw-01: {}}
`;
    const via = async (text: string) => (await inventoryConnections(text, ['sw-01']))?.[0]?.via;
    // Capital letters come first in Ansible's order, so the small letter wins.
    expect(await via(two('Branch', 'access'))).toEqual(['fw-login']);
    expect(await via(two('access', 'Branch'))).toEqual(['lab-ssh']);
    expect(await via(two('access', 'branch', ', ansible_group_priority: 10'))).toEqual(['lab-ssh']);
    // The one that loses gives it nothing.
    const { all } = await runOf(two('Branch', 'access'));
    expect(all.children.access.vars.ansible_ssh_private_key_file).toBe('');
    expect(
      await via(
        'all:\n  children:\n    ungrouped:\n      vars: {afs_credential: fw-login}\n  hosts:\n    sw-01: {}\n',
      ),
    ).toEqual(['fw-login']);
  });

  it('AFS-494: a range of hosts, a merged block and a large inventory can name one', async () => {
    const { all, notes } = await runOf(`all:
  children:
    edge:
      hosts:
        sw-[01:03]:
          afs_credential:
            - fw-login # theirs
          rack: 7
`);
    expect(all.children.edge.hosts).toEqual({
      'sw-[01:03]': { ansible_user: 'fwadmin', ansible_password: 'f1rewall-lab', rack: 7 },
    });
    expect(notes).toContain('inventory: "fw-login" for 3 hosts of the inventory');

    const shared = await runOf(`all:
  children:
    a: {hosts: {sw-01: {}}, vars: &access {afs_credential: fw-login, rack: 7}}
    b: {hosts: {sw-02: {}}, vars: *access}
`);
    expect(shared.all.children.b.vars).toMatchObject({ ansible_user: 'fwadmin', rack: 7 });
    expect(shared.written).not.toContain('afs_credential');

    // Past 2000 hosts the pages leave the hosts' variables out: a run and its form do not.
    const many = `all:\n  hosts:\n    sw-[1:2000]: {}\n    fw-01: {}\n    fw-02: {afs_credential: fw-login}\n`;
    expect(await inventoryConnections(many, ['fw-02'])).toEqual([
      { via: ['fw-login'], count: 1, hosts: ['fw-02'] },
    ]);
    expect((await runOf(many)).all.hosts['fw-02'].ansible_user).toBe('fwadmin');
  });

  describe('becoming is one credential, whole: password, method and user', () => {
    const SVC = { password: 'svc-pw-1', method: 'su', user: 'svc-backup' };
    const ROOT = { password: 'root-pw-1' };
    const OPS = { password: 'ops-pw-1', method: 'doas', user: 'ops-admin' };
    type Become = { password?: string; method?: string; user?: string };
    beforeAll(async () => {
      for (const [name, b] of Object.entries({ 'as-svc': SVC, 'as-root': ROOT } as const))
        await createCredential(db(), key, workspace, {
          name,
          kind: 'become',
          fields: 'user' in b ? { method: b.method, username: b.user } : {},
          secret: { password: b.password },
        } as never);
    });
    const operationWith = (b: Become): Revealed[] => [
      {
        kind: 'become',
        name: 'ops-become',
        fields: {
          ...(b.method ? { method: b.method } : {}),
          ...(b.user ? { username: b.user } : {}),
        },
        secret: { password: b.password as string },
      },
    ];
    /** What Ansible takes: a null is as if it was not set, and '' is no password. */
    const becomeOf = (...layers: (Record<string, unknown> | undefined)[]): Become => {
      const v = Object.assign({}, ...layers);
      return {
        ...(v.ansible_become_password ? { password: v.ansible_become_password } : {}),
        ...(v.ansible_become_method ? { method: v.ansible_become_method } : {}),
        ...(v.ansible_become_user ? { user: v.ansible_become_user } : {}),
      };
    };

    it('in every combination of the host, its group and the operation', async () => {
      const named: [string | undefined, Become | 'operation' | undefined][] = [
        [undefined, undefined],
        ['[]', 'operation'],
        ['as-svc', SVC],
        ['as-root', ROOT],
        ['fw-login', {}],
        ['[fw-login, as-root]', ROOT],
        ['[lab-ssh, as-svc]', SVC],
      ];
      for (const ofOperation of [undefined, ROOT, OPS])
        for (const [onAll, all] of [named[0], named[2], named[3], named[4]] as typeof named) {
          // One inventory with a group for each way to name one, and in it a host for each.
          const at = (n?: string) => `{${n ? `afs_credential: ${n}` : 'rack: 7'}}`;
          const text = `all:\n  vars: ${at(onAll)}\n  children:\n${named
            .map(
              ([onGroup], g) =>
                `    g${g}:\n      vars: ${at(onGroup)}\n      hosts:\n${named
                  .map(([onHost], h) => `        fw-${g}${h}: ${at(onHost)}\n`)
                  .join('')}`,
            )
            .join('')}`;
          const { all: run } = await runOf(text, ofOperation ? operationWith(ofOperation) : []);
          named.forEach(([onGroup, group], g) => {
            named.forEach(([onHost, host], h) => {
              const { vars, hosts } = run.children[`g${g}`];
              const want = host ?? group ?? all ?? 'operation';
              expect(
                becomeOf(run.vars, vars, hosts[`fw-${g}${h}`]),
                `all ${onAll}, group ${onGroup}, host ${onHost}, operation ${JSON.stringify(ofOperation)}`,
              ).toEqual(want === 'operation' ? (ofOperation ?? {}) : want);
            });
          });
        }
    });

    it("leaves what the inventory's author wrote, and the step's own become_user", async () => {
      // Written by hand: under every credential that says none.
      const own = await runOf(
        'all:\n  vars: {ansible_become_user: netadmin}\n  hosts:\n    fw-01: {afs_credential: as-root}\n',
        operationWith(ROOT),
      );
      expect(own.all.hosts['fw-01']).toEqual({ ansible_become_password: 'root-pw-1' });
      expect(own.all.vars.ansible_become_user).toBe('netadmin');

      // Also when an operation's or a nearer group's credential would have hidden it.
      const under = await runOf(
        `all:
  vars: {ansible_become_user: "{{ admin }}"}
  children:
    edge:
      vars: {afs_credential: as-svc}
      hosts:
        fw-01: {afs_credential: as-root}
        fw-02: {}
`,
        operationWith(OPS),
      );
      expect(becomeOf(under.all.children.edge.hosts['fw-01'])).toEqual({
        password: 'root-pw-1',
        user: '{{ admin }}',
      });
      expect(under.written).not.toContain('!unsafe');
      expect(under.all.children.edge.vars.ansible_become_user).toBe('svc-backup');

      // null, never '': an empty text would win over a step's own become_user.
      const text = (more = '') => `all:
  children:
    db:
      vars: {ansible_become_user: oracle}
      hosts: {fw-01: {}${more}}
    prod:
      vars: {afs_credential: as-root}
      hosts:
        fw-01:
        fw-02:
          rack: 7
`;
      const { all, notes, written } = await runOf(text(), operationWith(OPS));
      const { db: hand, prod } = all.children;
      // fw-01 has a user of another group of its own, which stays; fw-02 would get the operation's.
      expect(prod.vars).toEqual({
        ansible_become_password: 'root-pw-1',
        ansible_become_method: null,
      });
      expect(becomeOf(all.vars, hand.vars, prod.vars, prod.hosts['fw-01'])).toEqual({
        password: 'root-pw-1',
        user: 'oracle',
      });
      expect(prod.hosts['fw-02']).toEqual({ rack: 7, ansible_become_user: null });
      expect(written).toMatch(/ansible_become_user: null/);
      expect(notes).toContain(
        "inventory: no become user for 1 host: the credentials named for them have none, and another's is not used",
      );
      // Hosts of one line cannot be told apart: refused, with what to do.
      await expect(
        runOf(
          text().replace('fw-01:\n        fw-02:\n          rack: 7', 'fw-[01:02]:'),
          operationWith(OPS),
        ),
      ).rejects.toThrow(/credentials named for fw-02 say no become user.*give one of them/);
    });

    it("in a dynamic inventory's answer too", async () => {
      const answer = answerText(
        JSON.stringify({
          _meta: { hostvars: { 'fw-01': { afs_credential: 'as-root' }, 'fw-02': {} } },
          all: { children: ['edge'] },
          edge: { hosts: ['fw-01', 'fw-02'], vars: { afs_credential: 'as-svc' } },
        }),
      ).text;
      const { all } = await runOf(answer, operationWith(OPS));
      expect(all.hosts['fw-01']).toEqual({
        ansible_become_password: 'root-pw-1',
        ansible_become_method: null,
        ansible_become_user: null,
      });
      expect(becomeOf(all.vars, all.children.edge.vars, all.hosts['fw-02'])).toEqual(SVC);
    });
  });

  it('AFS-498: a credential with a template sign in it is data, and only that value is marked', async () => {
    const password = 'x{{ lookup("env", "HOME") }}{%#"y';
    const operation: Revealed[] = [
      { kind: 'login', name: 'ops', fields: { username: 'ops{{ 1 }}' }, secret: { password } },
    ];
    await createCredential(db(), key, workspace, {
      name: 'braces',
      kind: 'login',
      fields: { username: 'dana' },
      secret: { password },
    });
    const text = 'all:\n  hosts:\n    fw-01:\n      afs_credential: braces\n    sw-edge-01:\n';
    const { written, all } = await runOf(text, operation);
    // The same text, with Ansible's mark for one it never renders; the others stay as they were, as
    // Ansible 2.19 reads a marked `0600` as a number.
    expect(written).toContain(`ansible_password: !unsafe ${JSON.stringify(password)}`);
    expect(written).toContain('ansible_user: "dana"');
    expect(written.match(/!unsafe/g)).toHaveLength(3);
    expect(all.vars).toEqual({ ansible_user: 'ops{{ 1 }}', ansible_password: password });
    expect(all.hosts['fw-01']).toEqual({ ansible_user: 'dana', ansible_password: password });

    // A dynamic inventory's answer is JSON, with the mark JSON has.
    const answer = answerText(
      JSON.stringify({
        _meta: { hostvars: { 'fw-01': { afs_credential: 'braces' }, 'sw-edge-01': {} } },
        all: { children: ['ungrouped'] },
      }),
    ).text;
    const answered = (await runOf(answer, operation)).all;
    expect(answered.vars.ansible_password).toEqual({ __ansible_unsafe: password });
    expect(answered.hosts['fw-01']).toEqual({
      ansible_user: 'dana',
      ansible_password: { __ansible_unsafe: password },
    });
  });

  it('an inventory that does not write the group all has the operation beneath its own too', async () => {
    const operation: Revealed[] = [
      { kind: 'login', name: 'ops', fields: { username: 'ops' }, secret: { password: 'op3' } },
    ];
    const vars = { ansible_user: 'ops', ansible_password: 'op3' };
    const edge = { ansible_user: 'fwadmin', ansible_password: 'f1rewall-lab' };
    for (const text of [
      'edge:\n  vars: {afs_credential: fw-login}\n  hosts: {fw-01: {}}\ncore: {hosts: {sw-01: {}}}\n',
      '---\n# The edge\nedge: # ours\n    vars:\n        afs_credential: fw-login\n    hosts:\n        fw-01:\ncore:\n    hosts:\n        sw-01:\n...\n',
      '  "edge":\n    vars: {afs_credential: fw-login}\n    hosts: {fw-01: }\n  core: {hosts: {sw-01: }}',
      '# c {\n{edge: {vars: {afs_credential: fw-login}, hosts: {fw-01: {}}}, core: {hosts: {sw-01: {}}}}\n',
      '{"edge": {"vars": {"afs_credential": "fw-login"}, "hosts": {"fw-01": {}}},\n "core": {"hosts": {"sw-01": {}}}}',
    ]) {
      const { written, all } = await runOf(text, operation);
      const run = parse(written, { logLevel: 'error' });
      expect(Object.keys(run), text).toEqual(['all', 'edge', 'core']);
      expect(all, text).toEqual({ vars });
      expect(run.edge.vars, text).toEqual(edge);
      expect(Object.keys(run.edge.hosts), text).toEqual(['fw-01']);
      expect(Object.keys(run.core.hosts), text).toEqual(['sw-01']);
    }
    // `all` written with nothing in it, or not first.
    const last = await runOf('edge:\n  vars: {afs_credential: fw-login}\nall:\n', operation);
    expect(last.all.vars).toEqual(vars);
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
