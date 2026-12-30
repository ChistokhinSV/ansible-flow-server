// AFS-422: a flow that wraps a playbook is held to the devices the launch picked.
import { describe, expect, it } from 'vitest';
import type { InventoryNames } from '../../src/server/actions/store';
import {
  failUnserved,
  NOTHING_RAN,
  readPlaybook,
  servedDevices,
  wrappedDevices,
} from '../../src/server/launch/wrapped';

const repo =
  (files: Record<string, string>) =>
  async (path: string): Promise<string | undefined> =>
    files[path];

const inventory: InventoryNames = {
  hosts: ['fw-01', 'fw-02', 'sw-edge-01', 'localhost'],
  groups: {
    firewalls: { parents: [], hosts: ['fw-01', 'fw-02'] },
    edge: { parents: [], hosts: ['sw-edge-01'] },
  },
};

describe('readPlaybook', () => {
  it('AFS-463: reads what Ansible would take beside the playbook, and every way to set an address', async () => {
    const held = async (files: Record<string, string>) =>
      (await readPlaybook(repo(files), 'pb/site.yml', async () => Object.keys(files))).refused;
    const play = (more: string) => `- hosts: edge\n${more}`;
    const ADDRESS = "{ansible_host: '{{ where }}'}";
    const roles = play('  roles: [app]\n');
    const near = '- ping:\n';
    for (const files of [
      {
        'pb/site.yml': `- import_playbook: two.yml\n  vars: ${ADDRESS}\n`,
        'pb/two.yml': play('  tasks: [{ping: }]\n'),
      },
      { 'pb/site.yml': play("  vars_prompt: [{name: ansible_host, default: '{{ where }}'}]\n") },
      {
        'pb/site.yml': roles,
        'pb/roles/app/meta/main.yml': 'dependencies: [base]\n',
        'pb/roles/base/tasks/main.yml': '- ping:\n  delegate_to: sw-core-01\n',
        'roles/base/tasks/main.yml': near,
      },
      {
        'pb/site.yml': roles,
        'pb/roles/app/tasks/main.yml': "- include_vars: '{{ ansible_os_family }}.yml'\n",
        'pb/vars/Debian.yml': "ansible_host: '{{ where }}'\n",
      },
    ] as Record<string, string>[])
      expect((await held(files)).length, JSON.stringify(files)).toBeGreaterThan(0);
    expect(
      await held({
        'pb/site.yml': `${roles}  tasks: [{include_vars: 'vars/{{ ansible_os_family }}.yml'}]\n`,
        'pb/roles/app/meta/main.yml': 'dependencies: [base]\n',
        'pb/roles/base/tasks/main.yml': near,
        'pb/vars/Debian.yml': 'package: x\n',
      }),
    ).toEqual([]);
  });

  it('follows imports and roles, and finds controller work, delegation and added hosts', async () => {
    const read = repo({
      'site.yml':
        '- import_playbook: plays/fw.yml\n- hosts: localhost\n  tasks:\n    - debug: {}\n',
      'plays/fw.yml':
        '- hosts: firewalls\n  roles: [backup]\n  tasks:\n    - command: x\n      delegate_to: sw-edge-01\n',
      'roles/backup/tasks/main.yml': '- include_tasks: save.yml\n- add_host: {name: fw-09}\n',
      'roles/backup/tasks/save.yml': '- command: y\n  delegate_to: localhost\n',
    });
    const r = await readPlaybook(read, 'site.yml');
    expect(r.plays.map((p) => p.hosts)).toEqual(['firewalls', 'localhost']);
    expect(r.controller).toEqual([
      'roles/backup/tasks/save.yml:1: a task delegated to localhost',
      'site.yml:2: a play on localhost',
    ]);
    expect(r.refused).toEqual([
      'plays/fw.yml:4: a task delegated to sw-edge-01',
      'roles/backup/tasks/main.yml:2: add_host adds hosts while it runs',
    ]);
  });

  it('reads a key written twice as Ansible does: the last one counts (AFS-573)', async () => {
    const of = (files: Record<string, string>) =>
      readPlaybook(repo(files), 'site.yml', async () => Object.keys(files));
    const task = (more: string) =>
      `- hosts: fw-01\n  become: false\n  become: true\n  tasks:\n${more}`;
    const roles = {
      'site.yml': '- hosts: all\n  hosts: fw-02\n  roles: [app]\n',
      'roles/app/tasks/main.yml': '- ping:\n  tags: a\n  tags: b\n',
      'roles/app/defaults/main.yml': 'ntp: 192.0.2.1\nntp: 192.0.2.2\n',
    };
    const fine = await of(roles);
    expect(fine.refused).toEqual([]);
    expect(fine.plays.map((p) => p.hosts)).toEqual(['fw-02']);
    expect(fine.sets?.get('ntp')).toEqual(['192.0.2.2']);
    const refused = async (more: string) => (await of({ 'site.yml': task(more) })).refused.join();
    for (const more of [
      '    - ping:\n      changed_when: true\n      changed_when: false\n',
      '    - ping:\n      delegate_to: sw-01\n      delegate_to: "{{ inventory_hostname }}"\n',
    ])
      expect(await refused(more)).toBe('');
    for (const more of [
      '    - ping:\n      delegate_to: "{{ inventory_hostname }}"\n      delegate_to: sw-01\n',
      // Of two merges the last one wins.
      '    - &a {ping: , name: a}\n    - &b {delegate_to: sw-01, ping: }\n    - <<: *a\n      <<: *b\n',
      // What is written over is still there for its alias.
      '    - ping:\n      vars: &v {ansible_host: 192.0.2.9}\n      vars: {}\n    - ping:\n      vars: *v\n',
    ])
      expect(await refused(more), more).toMatch(/delegated to sw-01|sets ansible_host/);
    // Ansible takes one document from a file: what is under a second one would go unseen.
    for (const more of ['    - ping: [\n', '    - ping:\n---\n- hosts: sw-01\n'])
      expect(await refused(more), more).toMatch(/is not YAML that can be read/);
  });

  it('names the prompts nobody can answer, in an imported playbook too (AFD-560)', async () => {
    const read = repo({
      'site.yml': '- import_playbook: plays/snmp.yml\n',
      'plays/snmp.yml':
        "- hosts: all\n  vars_prompt:\n    - {name: snmp_community, prompt: Community}\n    - {name: mode, default: ro}\n    - {name: note, default: ''}\n    - {name: site, default: null}\n",
    });
    expect((await readPlaybook(read, 'site.yml')).prompts).toEqual([
      { name: 'snmp_community', at: 'plays/snmp.yml:3' },
      { name: 'site', at: 'plays/snmp.yml:6' },
    ]);
  });

  it('finds an applied delegation, and in a device scope an address that is set (AFS-463)', async () => {
    const files: Record<string, string> = {
      'site.yml':
        '- hosts: all\n  vars_files: [net.yml]\n  tasks:\n    - include_tasks:\n        file: two.yml\n        apply: {delegate_to: sw-edge-01}\n',
      'two.yml': '- set_fact: {ansible_host: 192.0.2.9}\n',
      'net.yml': 'ansible_host: 192.0.2.8\n',
    };
    const applied = 'site.yml:4: a task delegated to sw-edge-01';
    expect((await readPlaybook(repo(files), 'site.yml')).refused).toEqual([applied]);
    const held = await readPlaybook(repo(files), 'site.yml', async () => Object.keys(files));
    expect(held.refused).toContain(applied);
    expect(held.refused.join()).toMatch(/net\.yml:1: it sets ansible_host.*two\.yml:1: it sets/);
  });

  it('refuses what it cannot read now', async () => {
    const read = repo({
      'site.yml':
        '- hosts: all\n  roles: [cisco.ios.backup]\n  tasks:\n    - include_tasks: "{{ which }}.yml"\n',
    });
    const r = await readPlaybook(read, 'site.yml');
    expect(r.refused).toEqual([
      'site.yml:4: include_tasks names its file only when it runs',
      'site.yml:2: the role cisco.ios.backup is not in the repository',
    ]);
  });
});

const plain = {
  plays: [{ hosts: '{{ afd_hosts }}', at: 'site.yml:1' }],
  controller: [],
  refused: [],
};

describe('wrappedDevices', () => {
  it('runs on the pick within the limit, and names what it drops', () => {
    const got = wrappedDevices({
      pick: ['firewalls', 'fw-07'],
      limit: 'fw-02,sw-edge-01',
      inventory,
      inventoryName: 'hosts.yml',
      readings: [plain],
      controllerPlays: false,
    });
    expect(got).toEqual({
      ok: true,
      devices: ['fw-02'],
      limit: ['fw-02'],
      dropped: [
        { name: 'fw-07', why: 'not in hosts.yml' },
        { name: 'fw-01', why: "outside the operation's limit" },
      ],
    });
  });

  it('refuses an empty result', () => {
    const got = wrappedDevices({
      pick: ['fw-07'],
      inventory,
      readings: [plain],
      controllerPlays: false,
    });
    expect(got.ok).toBe(false);
  });

  it('refuses controller work the operation does not allow, and lets it run when it does', () => {
    const controller = { ...plain, controller: ['site.yml:2: a play on localhost'] };
    const denied = wrappedDevices({
      pick: ['fw-01'],
      inventory: { ...inventory, hosts: ['fw-01'] },
      readings: [controller],
      controllerPlays: false,
    });
    expect(denied).toMatchObject({ ok: false });
    const allowed = wrappedDevices({
      pick: ['fw-01'],
      inventory: { ...inventory, hosts: ['fw-01'] },
      readings: [controller],
      controllerPlays: true,
    });
    expect(allowed).toMatchObject({ ok: true, devices: ['fw-01'], limit: ['fw-01', 'localhost'] });
  });

  it('refuses a play on all when localhost is in the inventory and in the limit', () => {
    const got = wrappedDevices({
      pick: ['fw-01'],
      inventory,
      readings: [
        {
          plays: [
            { hosts: 'all', at: 'site.yml:1' },
            { hosts: 'localhost', at: 'site.yml:5' },
          ],
          controller: ['site.yml:5: a play on localhost'],
          refused: [],
        },
      ],
      controllerPlays: true,
    });
    expect(got).toMatchObject({ ok: false });
    expect((got as { message: string }).message).toContain('site.yml:1');
  });

  it('takes only names when the inventory finds its hosts when it runs', () => {
    const dynamic = { hosts: [], groups: {}, dynamic: true };
    expect(
      wrappedDevices({
        pick: ['fw-01'],
        inventory: dynamic,
        readings: [plain],
        controllerPlays: false,
      }),
    ).toMatchObject({ ok: true, devices: ['fw-01'] });
    expect(
      wrappedDevices({
        pick: ['firewalls,sw-*'],
        inventory: dynamic,
        readings: [plain],
        controllerPlays: false,
      }),
    ).toMatchObject({ ok: false });
  });
});

describe('servedDevices and failUnserved', () => {
  it('counts only tasks of the playbook’s own plays, never skipped ones', () => {
    const events = [
      { event: 'play', name: 'Back up firewalls' },
      { event: 'result', status: 'ok', host: 'fw-01', task: 'Gathering Facts' },
      { event: 'result', status: 'ok', host: 'fw-01', task: 'save' },
      { event: 'result', status: 'skipped', host: 'fw-02', task: 'save' },
      { event: 'play', name: '[run] Run site.yml: route' },
      { event: 'result', status: 'ok', host: 'fw-02', task: '[run] route ok_hosts' },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');
    const { served } = servedDevices([events], new Set(['[run] Run site.yml: route']));
    expect([...served]).toEqual(['fw-01']);
  });

  it('fails a device nothing ran for at the playbook step and off the way after it', () => {
    const doc = {
      nodes: [
        { id: 'run', type: 'task', key: 'run', title: 'Run site.yml' },
        { id: 'done', type: 'end', key: 'done', title: 'Done' },
      ],
      edges: [
        { id: 'e', from: { node: 'run', port: 'ok_hosts' }, to: { node: 'done', port: 'in' } },
      ],
    } as never;
    const s = failUnserved(
      {
        nodes: { run: { ok_hosts: ['fw-01', 'fw-02'] }, done: { done: ['fw-01', 'fw-02'] } },
        outcome: {},
        failures: [],
        unreachable: [],
        hosts: ['fw-01', 'fw-02'],
        stoppedEarly: false,
      },
      ['fw-02'],
      doc,
      'run',
      'Run site.yml',
    );
    expect(s.nodes).toEqual({
      run: { ok_hosts: ['fw-01'], failed: ['fw-02'] },
      done: { done: ['fw-01'] },
    });
    expect(s.outcome).toEqual({ 'fw-02': NOTHING_RAN });
  });
});
