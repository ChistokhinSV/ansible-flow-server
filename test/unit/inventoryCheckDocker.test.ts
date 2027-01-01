// AFS-569: a run whose inventory Ansible cannot read to its end does not start, and one for a device
// Ansible does not have is no success, in the real engine with the designer's probe as installed.
// AFS_TEST_STEP_IMAGE=afd-ee:2.19 npx vitest run test/unit/inventoryCheckDocker.test.ts (and
// 2.20, 2.21). Skipped otherwise.
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunView } from '@ansible-flow/core/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { wrappedFlowText } from '../../src/server/firstCheck/wrap';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { planOf } from '../../src/server/launch/plan';
import { prepareLaunch, withoutSecrets } from '../../src/server/launch/prepare';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace, type Project } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { VarIndexes } from '../../src/server/projects/vars';
import { Executor } from '../../src/server/runs/executor';
import { RunQueue } from '../../src/server/runs/queue';
import { runWanted } from '../../src/server/runs/runDevices';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { type TestRepo, testRepo } from './helpers/repo';

const image = process.env.AFS_TEST_STEP_IMAGE;
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const LOCAL = '{ansible_connection: local}';
const hosts = (...names: string[]) =>
  `all:\n  children:\n    access:\n      hosts:\n${names.map((n) => `        ${n}: ${LOCAL}\n`).join('')}`;
/** Files beside an inventory that are none, as Ansible tries to read them. */
const PAPERS: Record<string, string> = {
  README: 'Inventory of the Oslo site\n\nEdit hosts.yml and push. Ask Dana.\n',
  LICENSE: 'MIT License\n\nPermission is hereby granted, free of charge\n',
  Makefile: 'all:\n\tansible-inventory -i . --graph\n',
  'hosts.j2': '[access]\n{% for h in access %}\n{{ h }}\n{% endfor %}\n',
  'export.csv': 'name;address;rack one\nsw-edge-01;192.0.2.1;row two\n',
  'hosts.example': '[access]\nsw-old-01 here goes the address\n',
  'hosts.yml.orig': 'all: [unclosed\n',
  'hosts.yml~': 'all: [unclosed\n',
  'last.retry': 'sw old 01\n',
  '.gitkeep': '',
  '.notes/hosts': 'one two three\n',
  keep: '',
  notes: 'Racks in Oslo\nAsk Dana for the key of room two.\n',
};
const HELLO = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');

const delegated = (key: string, to: string) =>
  HELLO.replace('key: hello', `key: ${key}`)
    .replace(
      'id: 01M6GPM95NZM7QW2BDFB073CNN',
      `id: 01M6GPM95NZM7QW2BDFB073C${key === 'far' ? 'FR' : 'NR'}`,
    )
    .replace(
      'ref: ansible.builtin.ping',
      `ref: ansible.builtin.ping\n    keywords: {delegate_to: ${to}}`,
    );
/** AFS-591: a playbook of these tasks each, and the flow that wraps it. */
const scoped = async (books: Record<string, string>) =>
  Object.fromEntries(
    (
      await Promise.all(
        Object.entries(books).map(async ([key, tasks]) => [
          [
            `${key}.yml`,
            `- hosts: sw-edge-01\n  gather_facts: false\n  tasks:\n${tasks.replace(/^/gm, '    ')}\n`,
          ],
          [`flows/${key}.flow.yaml`, await wrappedFlowText({ playbook: `${key}.yml` }, key, key)],
        ]),
      )
    ).flat(),
  ) as Record<string, string>;

describe.skipIf(!image)('the inventory of a run in the engine (AFS-569)', () => {
  const root = mkdtempSync(join(tmpdir(), 'afs-inventory-docker-'));
  let database: Database;
  let sync: ProjectSync;
  let queue: RunQueue;
  let source: TestRepo;
  let ex: Executor;
  let git: Git;
  let project: Project;
  let count = 0;

  beforeAll(async () => {
    database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    await migrate(database.db as never);
    const db = database.db;
    const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
    git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
    sync = new ProjectSync(db, git, log);
    queue = new RunQueue(db, 'sqlite', key, { maxRuns: 2, perProject: 2 });
    source = testRepo({
      'typo.yml': hosts('sw-edge-01', 'sw-[01-04]', 'sw-edge-03'),
      // AFS-569: a comment INI does not have behind a host: the group's variables are after it.
      'half.ini':
        '[web]\nsw-edge-01 ansible_connection=local\nsw-edge-02 ansible_connection=local ; spare\n\n[web:vars]\nchange=safe\n',
      // AFS-569: groups without a host in them, and one that holds only such.
      'empty.yml': `${hosts('sw-edge-01')}    spare:\n    later:\n      children:\n        spare:\n`,
      'lab/a.yml': hosts('sw-edge-01', 'sw-[01:02]'),
      'lab/README.md': 'Our lab: the hosts live here\n',
      'lab/requirements.yml': '- name: community.general\n',
      'flows/hello.flow.yaml': HELLO,
      // AFS-569: a folder as teams keep it. The server's reader takes words of these for hosts.
      'site/hosts.yml': hosts('sw-edge-01', 'sw-edge-02'),
      ...Object.fromEntries(Object.entries(PAPERS).map(([name, text]) => [`site/${name}`, text])),
      // A program that is no inventory: run by Ansible, and its answer is none.
      'half/refresh.tool': '#!/bin/sh\necho done\n',
      'flat/00_vars.yml': 'all: {vars: {ansible_connection: local}}\n',
      'flat/switches': 'sw-01 rack=A1\nsw-02 rack A2\nsw-03 rack=A3\n',
      'named/hosts': 'sw-01\nsw-02 ; spare\n',
      'named/hosts.tmpl': 'sw-03 rack A3\n',
      'tool/hosts.yml': hosts('sw-edge-01'),
      'tool/cmdb.py': '#!/bin/sh\n# --list\necho "no answer"\nexit 1\n',
      'half/hosts.yml': hosts('sw-edge-01'),
      'half/hosts.j2': '[core]\n{% for h in core %}\n{{ h }}\n{% endfor %}\n',
      'flows/all.flow.yaml': await wrappedFlowText({ playbook: 'pb/all.yml' }, 'All', 'all'),
      'pb/all.yml':
        '- hosts: all\n  gather_facts: false\n  tasks:\n    - ansible.builtin.debug: {msg: hi}\n',
      'ign/hosts.yml': hosts('sw-edge-01'),
      // AFS-573: groups only Ansible finds.
      'grown/hosts.yml': hosts('sw-edge-01', 'sw-edge-02', 'sw-edge-03'),
      'grown/more.yml':
        'plugin: ansible.builtin.constructed\ngroups:\n  found: "true"\n  lone: inventory_hostname == "sw-edge-02"\n',
      'ign/broken.yml': 'all: [unclosed\n',
      // AFS-591: nothing listens on the port: a step that is let through is refused there.
      'scoped.yml': `all:
  children:
    edge: {hosts: {sw-edge-01: {mgmt_ip: 127.0.0.1}, sw-edge-02: {mgmt_ip: 127.0.0.2}}}
    core: {hosts: {sw-core-01: {mgmt_ip: 127.0.0.3}}}
  vars: {ansible_host: "{{ mgmt_ip }}", ansible_port: 1, ansible_ssh_common_args: "-o ConnectTimeout={{ wait | default(3) }}"}
`,
      // The same said beside the playbook, with a way that is another text at every task.
      'beside.yml':
        'all: {children: {beside: {hosts: {sw-edge-01: {mgmt_ip: 127.0.0.1, jump: ""}}}}}\n',
      'plain.yml':
        'all: {children: {plain: {hosts: {sw-edge-01: {ansible_host: 127.0.0.1, conn: ssh}, sw-edge-02: {ansible_host: 127.0.0.2}}}}}\n',
      'group_vars/plain.yml': 'ansible_connection: "{{ conn | default(\'ssh\') }}"\n',
      'group_vars/joined.yml': 'ansible_ssh_extra_args: "-o ConnectTimeout=4"\n',
      'group_vars/elsewhere.yml': `ansible_ssh_extra_args: "-o Host''Name=127.0.0.3"\n`,
      // AFS-607: a platform's port by its group, a device named by its own plugin's variable, a
      // daemon by a variable that a run can turn.
      'group_vars/api.yml': 'ansible_httpapi_port: 8080\nansible_winrm_transport: ntlm\n',
      'plugin.yml':
        'all: {children: {own: {hosts: {sw-edge-01: {ansible_connection: paramiko_ssh, ansible_paramiko_host: 127.0.0.1, ansible_port: 1}}}}}\n',
      'docked.yml':
        'all: {children: {daemon: {hosts: {sw-edge-01: {ansible_host: 127.0.0.1, node: 127.0.0.1, ansible_docker_docker_host: "tcp://{{ node }}:1"}}}}}\n',
      'roles/taken/vars/main.yml': 'ansible_port: 2\n',
      'roles/taken/tasks/main.yml': '- debug: {msg: hi}\n',
      'roles/notes/tasks/main.yml': '- debug: {msg: hi}\n  changed_when: true\n  notify: Port\n',
      'roles/notes/handlers/main.yml': '- name: Port\n  set_fact: {ansible_port: 2}\n',
      'jumped.yml': 'all: {children: {jumped: {hosts: {sw-edge-01: {ansible_host: 127.0.0.1}}}}}\n',
      'group_vars/jumped.yml': 'ansible_ssh_extra_args: "-J sw-core-01"\n',
      'group_vars/zone.yml': 'ansible_ssh_extra_args: "-o ConnectTimeout=4"\n',
      'group_vars/zone_here.yml': 'ansible_connection: local\n',
      'group_vars/beside.yml': `ansible_host: "{{ mgmt_ip }}"
ansible_port: 1
ansible_ssh_extra_args: "-o UserKnownHostsFile={{ playbook_dir }}/known -o ServerAliveInterval={{ 9999 | random(start=2) }} {{ jump }}"
`,
      'library/address_book.py':
        'from ansible.module_utils.basic import AnsibleModule\nm = AnsibleModule({"facts": {"type": "dict"}})\nm.exit_json(ansible_facts=m.params["facts"])\n',
      // A step of a flow: a playbook that delegates is not held to picked devices at all.
      'flows/near.flow.yaml': delegated('near', 'sw-edge-02'),
      'flows/far.flow.yaml': delegated('far', 'sw-core-01'),
      ...(await scoped({
        own: '- raw: "true"',
        turned: '- {address_book: {facts: {mgmt_ip: 127.0.0.3}}, connection: local}\n- raw: "true"',
        // One of the scope too, but not the device the step is for.
        other: '- {address_book: {facts: {mgmt_ip: 127.0.0.2}}, connection: local}\n- raw: "true"',
        way: '- {address_book: {facts: {wait: "3 -J sw-core-01"}}, connection: local}\n- raw: "true"',
        jump: '- {address_book: {facts: {jump: "-J sw-core-01"}}, connection: local}\n- raw: "true"',
        local: '- {address_book: {facts: {conn: local}}, delegate_to: localhost}\n- raw: "true"',
        joined: '- {group_by: {key: joined}, changed_when: false}\n- raw: "true"',
        elsewhere: '- {group_by: {key: elsewhere}, changed_when: false}\n- raw: "true"',
        zone: '- {group_by: {key: zone}, changed_when: false}\n- raw: "true"',
        here: '- {group_by: {key: zone_here}, changed_when: false}\n- raw: "true"',
        port: '- {set_fact: {ansible_port: 2}}\n- raw: "true"',
        api: '- {group_by: {key: api}, changed_when: false}\n- raw: "true"',
        taken: '- include_role: {name: taken, public: true}\n- raw: "true"',
        handled: '- import_role: {name: notes}\n- meta: flush_handlers\n- raw: "true"',
        made: `- set_fact: {ansible_port: "{{ 2 if mgmt_ip == '127.0.0.1' else 3 }}"}\n- raw: "true"`,
        // The same, of what the run turned.
        unmade: `- {address_book: {facts: {rack: 2}}, connection: local}\n- set_fact: {ansible_port: "{{ rack }}"}\n- raw: "true"`,
        daemon: '- {address_book: {facts: {node: 127.0.0.3}}, connection: local}\n- raw: "true"',
        // What a run does otherwise goes on, on the device and beside it.
        calm: `- {setup: {gather_subset: min}, connection: local}
- {address_book: {facts: {site: oslo}}, connection: local}
- {command: "echo {{ item }} {{ site }}", loop: [a, b], connection: local, register: said}
- {command: "echo {{ ansible_host }} {{ said.results | length }}", delegate_to: localhost}
- {command: sleep 1, async: 20, poll: 1, connection: local}
- {command: "true", delegate_to: localhost, run_once: true}`,
        // On the controller it may still take the address as a parameter.
        controller:
          '- {address_book: {facts: {mgmt_ip: 127.0.0.3}}, connection: local}\n- {command: "echo {{ ansible_host }}", delegate_to: localhost, changed_when: false}',
      })),
    });
    for (const program of ['tool/cmdb.py', 'half/refresh.tool'])
      chmodSync(join(source.dir, program), 0o755);
    source.commit({});
    const vars = new VarIndexes(git);
    queue.wantedOf = (r, limitHosts) => runWanted({ db, vars }, r, limitHosts);
    const workspace = (await createWorkspace(db, { key: 'net', name: 'Network' })).id;
    project = (await sync.sync(
      (
        await createProject(
          db,
          workspace,
          { key: 'edge', name: 'Edge', gitUrl: source.dir, pollSeconds: 0 },
          true,
        )
      ).id,
    )) as Project;
    ex = new Executor(
      { db, git, sync, queue, key, log },
      {
        dataDir: join(root, 'data'),
        engine: 'docker',
        image: image as string,
        worker: 'inventory-test',
        slots: 1,
        timeoutMs: 10 * 60_000,
        heartbeatMs: 1000,
        pollMs: 200,
        collectionDir: join(root, 'no-collection'),
      },
    );
    await ex.start();
  });
  afterAll(async () => {
    await ex?.stop();
    await sync?.stop();
    await database?.close();
    source?.remove();
    rmSync(root, { recursive: true, force: true });
  });

  const run = async (
    inventory: string,
    devices: string,
    limit?: string,
    flowFile = 'flows/hello.flow.yaml',
    max?: number,
    scope?: string[],
    mode: 'check' | 'real' = 'check',
  ) => {
    const c = await new LaunchConfigs(database.db, git).create(project.id, {
      name: `${inventory} ${devices} ${limit ?? ''} ${flowFile} ${++count}`,
      flowFile,
      inventory,
      inputs: { devices },
      ...(mode === 'real' ? { controllerPlays: true } : {}),
      ...(limit ? { limit } : {}),
    });
    const prepared = await prepareLaunch({ db: database.db, git, sync }, c, { mode });
    if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
    if (max) prepared.launch.atMost = [{ label: 'Switch', names: devices.split(/, */), max }];
    if (scope) prepared.launch.scope = scope;
    const queued = await queue.enqueue(
      prepared.launch,
      withoutSecrets(prepared.launch, prepared.form.fields).inputs,
      { id: 'u1', login: 'mia' },
      'Edge',
      new Date(),
      undefined,
      planOf(prepared.launch, prepared.form),
    );
    await ex.fill();
    const end = Date.now() + 240_000;
    while (Date.now() < end) {
      const r = await queue.get(queued.id);
      if (r && r.state !== 'queued' && r.state !== 'running') {
        const view = (await queue.view(queued.id)) as RunView | undefined;
        const said = readFileSync(ex.outputFile(queued.id), 'utf8');
        return { run: r, summary: view?.summary, said };
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error('The run did not end');
  };

  it('does not start when a range stops Ansible half-way, whatever was picked', async () => {
    for (const devices of ['access', 'sw-edge-01']) {
      const { run: r, summary } = await run('typo.yml', devices);
      expect(r.state).toBe('failed');
      expect(r.error).toMatch(
        /^Not started: Ansible could not read the inventory typo\.yml to its/,
      );
      expect(summary?.hosts ?? []).toEqual([]);
    }
  }, 300_000);

  it('does not start on a group whose INI file is read half-way, its variables lost', async () => {
    for (const devices of ['web', 'sw-edge-01']) {
      const { run: r, summary } = await run('half.ini', devices);
      expect(r.state).toBe('failed');
      expect(r.error).toMatch(
        /^Not started: Ansible could not read the inventory half\.ini to its end.*after a host only # starts a comment, not ;/,
      );
      expect(summary?.hosts ?? []).toEqual([]);
    }
  }, 300_000);

  it('runs on a folder with a README and a requirements file, and on a limit', async () => {
    const all = await run('lab', 'access');
    expect(all.run.state, all.run.error ?? '').toBe('succeeded');
    expect([...(all.summary?.hosts ?? [])].sort()).toEqual(['sw-01', 'sw-02', 'sw-edge-01']);
    const one = await run('lab', 'access', 'sw-01');
    expect(one.run.state, one.run.error ?? '').toBe('succeeded');
  }, 300_000);

  it('counts the hosts of an input that takes a number of them, and starts nothing (AFS-573)', async () => {
    const counted = (devices: string, max: number) =>
      run('grown', devices, undefined, undefined, max);
    for (const [devices, max, why] of [
      ['found', 1, 'Switch takes one host, and found is a group of 3'],
      ['lone', 1, 'Switch takes one host, and lone is a group of 1'],
      ['found', 2, 'Switch takes at most 2 hosts, and this is 3'],
      ['sw-edge-01, sw-edge-03, lone', 2, 'Switch takes at most 2 hosts, and this is 3'],
    ] as const) {
      const { run: r, summary } = await counted(devices, max);
      expect(r.error, devices).toBe(`Not started: ${why}`);
      expect(summary?.hosts ?? []).toEqual([]);
    }
    for (const [devices, max, hosts] of [
      ['found', 3, 3],
      ['lone, sw-edge-02', 2, 1],
      ['sw-edge-01', 1, 1],
    ] as const) {
      const { run: r, summary } = await counted(devices, max);
      expect(r.state, `${devices}: ${r.error}`).toBe('succeeded');
      expect(summary?.hosts).toHaveLength(hosts);
    }
  }, 300_000);

  it('connects to the devices of its scope only, where they were at its start (AFS-591)', async () => {
    const TURNED =
      'Not run: the address of sw-edge-01 is not the one its inventory and the code give, the run changed it';
    for (const [book, scope, why, inventory] of [
      ['own', ['edge'], 'port 1: Connection refused'],
      ['own', ['sw-edge-*'], 'port 1: Connection refused'],
      ['near', ['edge'], 'port 1: Connection refused'],
      ['near', ['sw-edge-01'], 'Not run: sw-edge-02 is outside the device scope'],
      ['far', ['edge'], 'Not run: sw-core-01 is outside the device scope'],
      ['turned', ['edge'], `${TURNED} (to 127.0.0.3)`],
      ['other', ['edge'], `${TURNED} (to 127.0.0.2)`],
      ['controller', ['edge'], `${TURNED} (to 127.0.0.3)`],
      ['way', ['edge'], 'Not run: ansible_ssh_common_args of sw-edge-01 is not what its inventory'],
      ['port', ['edge'], 'port 2: Connection refused'],
      ['taken', ['edge'], 'port 2: Connection refused'],
      ['handled', ['edge'], 'port 2: Connection refused'],
      ['made', ['edge'], 'port 2: Connection refused'],
      ['unmade', ['edge'], 'ansible_port of sw-edge-01 is not what'],
      ['api', ['plain'], 'port 22: Connection refused', 'plain.yml'],
      ['daemon', ['daemon'], 'ansible_docker_docker_host of sw-edge-01 is not', 'docked.yml'],
      ['near', ['plain'], 'port 22: Connection refused', 'plain.yml'],
      ['joined', ['plain'], 'port 22: Connection refused', 'plain.yml'],
      ['elsewhere', ['plain'], 'ansible_ssh_extra_args of sw-edge-01 is not what', 'plain.yml'],
      ['zone', ['plain'], 'port 22: Connection refused', 'plain.yml'],
      ['zone', ['jumped'], 'ansible_ssh_extra_args of sw-edge-01 is not what', 'jumped.yml'],
      ['here', ['plain'], 'ansible_connection of sw-edge-01 is not what', 'plain.yml'],
      [
        'local',
        ['plain'],
        'ansible_connection of sw-edge-01 is not what its inventory',
        'plain.yml',
      ],
      ['own', ['beside'], 'port 1: Connection refused', 'beside.yml'],
      ['turned', ['beside'], `${TURNED} (to 127.0.0.3)`, 'beside.yml'],
      [
        'jump',
        ['beside'],
        'ansible_ssh_extra_args of sw-edge-01 is not what its inventory',
        'beside.yml',
      ],
    ] as const) {
      const { run: r, said } = await run(
        inventory ?? 'scoped.yml',
        'sw-edge-01',
        undefined,
        `flows/${book}.flow.yaml`,
        undefined,
        [...scope],
        // In a check Ansible leaves `raw` out.
        'real',
      );
      expect(r.state, book).toBe('failed');
      expect(said.replace(/\s+/g, ' '), `${book} ${scope}: ${said}`).toContain(why);
    }
    // Whatever else the engine's image lacks for it.
    const own = await run(
      'plugin.yml',
      'sw-edge-01',
      undefined,
      'flows/own.flow.yaml',
      undefined,
      ['own'],
      'real',
    );
    expect(own.run.state).toBe('failed');
    expect(own.said).not.toContain('Not run:');
    // Without a scope a run may turn the address of a device, as before.
    for (const [book, scope] of [
      ['controller', undefined],
      ['calm', ['edge']],
    ] as const) {
      const { run: r, said } = await run(
        'scoped.yml',
        'sw-edge-01',
        undefined,
        `flows/${book}.flow.yaml`,
        undefined,
        scope && [...scope],
        'real',
      );
      expect(r.state, said).toBe('succeeded');
    }
  }, 900_000);

  it('is no success when a device it was for is not there, and names it', async () => {
    const { run: r, summary } = await run('lab', 'sw-01, sw-07');
    expect(summary?.hosts).toEqual(['sw-01']);
    expect(r.state).toBe('failed');
    expect(r.error).toBe('Not in the inventory Ansible read, so nothing ran there: sw-07');
  }, 300_000);

  it('goes well beside a group without hosts, and not on one alone (AFS-569)', async () => {
    for (const devices of ['access, spare', 'access, later', 'access:spare', 'access:!spare']) {
      const { run: r, summary } = await run('empty.yml', devices);
      expect(r.state, `${devices}: ${r.error}`).toBe('succeeded');
      expect(summary?.hosts).toEqual(['sw-edge-01']);
    }
    for (const alone of ['spare', 'later']) {
      const { run: r } = await run('empty.yml', alone);
      expect(r.state).toBe('failed');
      expect(r.error).toBe(`No host ran: ${alone} has no hosts in the inventory empty.yml`);
    }
    for (const devices of ['access, spare, sw-ghost', 'access:sw-ghost']) {
      const { run: r } = await run('empty.yml', devices);
      expect(r.state, devices).toBe('failed');
      expect(r.error).toBe('Not in the inventory Ansible read, so nothing ran there: sw-ghost');
    }
  }, 900_000);

  it('goes well beside files that are no inventory, on all, a group and a playbook (AFS-569)', async () => {
    for (const [devices, flow] of [
      ['all', undefined],
      ['access', undefined],
      ['all', 'flows/all.flow.yaml'],
    ] as const) {
      const { run: r, summary } = await run('site', devices, undefined, flow);
      expect(r.state, `${devices}: ${r.error}`).toBe('succeeded');
      expect([...(summary?.hosts ?? [])].sort()).toEqual(['sw-edge-01', 'sw-edge-02']);
    }
    // A name of a person's own is another matter, whatever the server read.
    const { run: r } = await run('site', 'sw-edge-01, Inventory');
    expect(r.error).toBe('Not in the inventory Ansible read, so nothing ran there: Inventory');
    // With a template beside it that Ansible reads the first line of, and a tool it runs.
    const { run: t } = await run('half', 'all');
    expect(t.state, t.error ?? '').toBe('succeeded');
  }, 600_000);

  it('does not start beside a flat list with a mistake, or a program that fails', async () => {
    for (const [inventory, file] of [
      ['flat', 'flat/switches'],
      ['tool', 'tool/cmdb.py'],
      ['ign', 'ign/broken.yml'],
    ] as const) {
      const { run: r } = await run(inventory, 'all');
      expect(r.state).toBe('failed');
      expect(r.error).toContain(`Not started: Ansible could not read the inventory ${file}`);
      // The way out, as the server's check or the designer's says it.
      expect(r.error).toMatch(/inventory_ignore_patterns|an ending Ansible skips/);
    }
  }, 600_000);

  it('says why of the file itself, not of one beside it whose name begins the same', async () => {
    const { run: r } = await run('named', 'all');
    expect(r.error).toContain('after a host only # starts a comment, not ;');
  }, 600_000);

  it('follows what ansible.cfg says of files to pass over', async () => {
    source.commit({
      'ansible.cfg':
        '[defaults]\ninventory_ignore_extensions = .pyc\ninventory_ignore_patterns = ^broken\n',
      'site/README.md': 'Inventory of the Oslo site\n',
    });
    await sync.sync(project.id);
    for (const inventory of ['site', 'ign']) {
      const { run: r } = await run(inventory, 'all');
      expect(r.state, `${inventory}: ${r.error}`).toBe('succeeded');
    }
  }, 600_000);
});
