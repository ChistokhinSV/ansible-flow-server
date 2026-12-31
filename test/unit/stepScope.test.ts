// AFS-463: a publication's device scope holds for every step: one with a target of its own, one
// inside a subflow with a target, one that delegates, a role that delegates. The plan names those
// devices; what cannot be worked out before the run is refused, on every path that starts one.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import type { InventoryNames } from '../../src/server/actions/store';
import { buildApp } from '../../src/server/app';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { fixedFor } from '../../src/server/launch/fixedNames';
import { stepDevicesOf, withinLimit } from '../../src/server/launch/reach';
import { readPlaybook } from '../../src/server/launch/wrapped';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { Schedules } from '../../src/server/schedules/schedules';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';

const HELLO = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8').replace(
  '    devices:',
  '    where:\n      type: string\n    devices:',
);
const PING = '    ref: ansible.builtin.ping\n';
/** The flow with its first step changed: `settings`, `keywords`, or another binding. */
const flowWith = (step: string) => HELLO.replace(PING, `${PING}${step}`);
const TARGET = (to: string) => flowWith(`  settings:\n    inventory_target: '${to}'\n`);
const DELEGATE = (to: string, more = '') =>
  flowWith(`    keywords:\n      delegate_to: "${to}"\n${more}`);
const ROLE = HELLO.replace(`    kind: module\n${PING}`, '    kind: role\n    ref: backup\n');

const INVENTORY: InventoryNames = {
  hosts: ['fw-01', 'fw-02', 'sw-core-01', 'sw-edge-01'],
  groups: {
    all: { parents: [], hosts: [] },
    edge: { parents: [], hosts: ['fw-01', 'fw-02'] },
    core: { parents: [], hosts: ['sw-core-01', 'sw-edge-01'] },
  },
};
const reached = (
  text: string,
  inputs: Record<string, unknown> = {},
  more: {
    inventory?: InventoryNames;
    read?: (path: string) => Promise<string | undefined>;
    hidden?: string[];
  } = {},
) =>
  stepDevicesOf({
    doc: parse(text) as FlowDocument,
    inputs: { devices: ['fw-01'], ...inputs },
    inventory: async () => more.inventory ?? INVENTORY,
    ...(more.read ? { read: more.read } : {}),
    ...(more.hidden ? { hidden: more.hidden } : {}),
  });

describe('the devices the steps reach on their own', () => {
  it('a flow with none has none; localhost is the controller, not a device', async () => {
    expect(await reached(HELLO)).toEqual([]);
    for (const text of [TARGET('localhost'), DELEGATE('localhost'), DELEGATE('127.0.0.1')])
      expect(withinLimit(await reached(text), undefined)).toEqual([]);
    expect(await reached(DELEGATE('{{ inventory_hostname }}'))).toEqual([]);
  });

  it('a target and a delegation, fixed or from an input', async () => {
    const steps = ['Check the host answers'];
    const core = ['sw-core-01', 'sw-edge-01'];
    expect(await reached(TARGET('core'))).toEqual([
      { steps, by: 'target', to: 'core', hosts: core },
    ]);
    expect(await reached(TARGET('{{ where }}'), { where: 'core' })).toEqual([
      { steps, by: 'target', to: '{{ where }}', hosts: core },
    ]);
    expect(await reached(DELEGATE('sw-core-01'))).toEqual([
      { steps, by: 'delegate', to: 'sw-core-01', hosts: ['sw-core-01'] },
    ]);
  });

  it('a step inside a subflow runs on the target of the subflow; a disabled step nowhere', async () => {
    const doc = parse(HELLO) as FlowDocument;
    const ping = doc.nodes.find((n) => n.key === 'ping');
    if (!ping) throw new Error('no ping');
    const { impl, ...around } = ping;
    const inner = { ...ping, id: '01M6GPM979RJPCDJ0XFF22GBSW', key: 'inner', title: 'Inside' };
    const sub = {
      ...around,
      type: 'subflow' as const,
      settings: { inventory_target: 'core' },
      subflow: { nodes: [inner], edges: [] },
    };
    const of = (nodes: FlowDocument['nodes']) =>
      stepDevicesOf({ doc: { ...doc, nodes }, inputs: {}, inventory: async () => INVENTORY });
    expect(impl).toBeTruthy();
    expect(await of([sub])).toMatchObject([
      { steps: ['Inside'], hosts: ['sw-core-01', 'sw-edge-01'] },
    ]);
    expect(await of([{ ...sub, disabled: true }])).toEqual([]);
  });

  it('what only the run can know is said, never guessed', async () => {
    const why = async (...args: Parameters<typeof reached>) => (await reached(...args))[0]?.unknown;
    expect(await why(TARGET('{{ where }}'))).toMatch(/known only when it runs/);
    expect(await why(TARGET('{{ groups.core[0] }}'))).toMatch(/known only when it runs/);
    expect(await why(TARGET('{{ where }}'), { where: '{{ x }}' })).toMatch(/only when it runs/);
    expect(await why(TARGET('all:!edge'))).toMatch(/is a pattern/);
    expect(await why(TARGET('{{ where }}'), { where: 'lab' })).toMatch(/not in the inventory/);
    // A delegation names one host: a group's name is an address Ansible would try.
    expect(await why(DELEGATE('core'))).toMatch(/not a host of the inventory/);
    // The loop's own variable wins over an input of the same name.
    expect(
      await why(DELEGATE('{{ item }}', '      loop: [sw-core-01]\n'), { item: 'fw-01' }),
    ).toMatch(/known only when it runs/);
    // A source that finds its hosts at run time: a name it has is known, a group is not.
    const dynamic = { inventory: { ...INVENTORY, dynamic: true } };
    expect(await why(TARGET('core'), {}, dynamic)).toMatch(/known only when it runs/);
    expect(await why(TARGET('fw-02'), {}, dynamic)).toBeUndefined();
    expect(
      await why(flowWith('    keywords:\n      vars:\n        ansible_host: 192.0.2.9\n')),
    ).toMatch(/another device/);
  });

  it('a value is written as Ansible writes it, a secret address counts (AFS-573)', async () => {
    const one = async (...args: Parameters<typeof reached>) => (await reached(...args))[0];
    // True, not true: an inventory with both names must not be read as the other one.
    const both = { ...INVENTORY, hosts: [...INVENTORY.hosts, 'sw-true', 'sw-True'] };
    expect(
      await one(DELEGATE('sw-{{ where }}'), { where: true }, { inventory: both }),
    ).toMatchObject({ hosts: ['sw-True'] });
    // A list in a text is written with its brackets, not as names.
    expect(await one(TARGET('sw-core-01,{{ where }}'), { where: ['fw-01'] })).toMatchObject({
      unknown: expect.stringMatching(/known only when it runs/),
    });
    expect(await one(HELLO, {}, { hidden: ['ansible_host'] })).toMatchObject({
      unknown: expect.stringMatching(/the input ansible_host sends every step/),
    });
  });

  it('after an approval, set_stats takes the place of an input (AFS-573)', async () => {
    const doc = parse(DELEGATE('{{ where }}')) as FlowDocument;
    const steps = doc.nodes.filter((n) => n.type === 'task');
    const say = steps.at(-1);
    if (!say) throw new Error('no step');
    say.impl = {
      kind: 'module',
      ref: 'ansible.builtin.set_stats',
      params: { data: { where: 'sw-core-01' } },
    } as never;
    const of = (d: FlowDocument) =>
      stepDevicesOf({ doc: d, inputs: { where: 'fw-01' }, inventory: async () => INVENTORY });
    expect(await of(doc)).toMatchObject([{ hosts: ['fw-01'] }]);
    const gate = { id: '01M6GPM979RJPCDJ0XFF22GBSX', key: 'gate', type: 'approval', title: 'Gate' };
    const gated = { ...doc, nodes: [...doc.nodes, gate] } as FlowDocument;
    expect(await of(gated)).toMatchObject([
      { hosts: [], unknown: expect.stringMatching(/known only when it runs/) },
    ]);
  });

  it('a role is read for what it delegates to; one that cannot be read is said', async () => {
    const files: Record<string, string> = {
      'roles/backup/tasks/main.yml': '- include_tasks: copy.yml\n',
      'roles/backup/tasks/copy.yml':
        '- name: Keep a copy\n  copy: {dest: /srv/x, content: y}\n  delegate_to: sw-core-01\n',
    };
    const read = async (path: string) => files[path];
    expect(await reached(ROLE, {}, { read })).toMatchObject([
      { by: 'delegate', to: 'sw-core-01', hosts: ['sw-core-01'] },
    ]);
    expect((await reached(ROLE, {}, { read: async () => undefined }))[0]?.unknown).toMatch(
      /role backup is not in the repository/,
    );
    files['roles/backup/tasks/copy.yml'] = '- &a\n  ping:\n  delegate_to: sw-core-01\n- *a\n';
    expect(
      (await reached(ROLE, {}, { read })).some((u) => /YAML alias/.test(u.unknown ?? '')),
    ).toBe(true);
  });

  it('an address set on the way is another device: by a step, a role, its files, an include', async () => {
    const why = async (
      text: string,
      files: Record<string, string> = {},
      inventory: InventoryNames = INVENTORY,
    ) => {
      const got = await stepDevicesOf({
        doc: parse(text) as FlowDocument,
        inputs: { devices: ['fw-01'], where: 'sw-core-01' },
        inventory: async () => inventory,
        read: async (path) => files[path],
        files: async () => Object.keys(files),
      });
      return withinLimit(got, undefined)
        .map((u) => u.unknown ?? u.hosts.join())
        .join('; ');
    };
    const step = (impl: string) => HELLO.replace(`    kind: module\n${PING}`, impl);
    const ANOTHER = /another device/;
    const fact = '    kind: module\n    ref: ansible.builtin.set_fact\n    params:\n';
    expect(await why(step(`${fact}      ansible_host: '{{ where }}'\n`))).toMatch(ANOTHER);
    expect(await why(step(`${fact}      '{{ where }}': x\n`))).toMatch(/only when it runs/);
    expect(await why(step(`${fact}      site_name: x\n`))).toBe('');
    expect(
      await why(
        ROLE.replace('ref: backup\n', "ref: backup\n    params: {ansible_host: '{{ where }}'}\n"),
        {
          'roles/backup/tasks/main.yml': '- ping:\n',
        },
      ),
    ).toMatch(ANOTHER);

    const role = (tasks: string, more: Record<string, string> = {}) =>
      why(ROLE, { 'roles/backup/tasks/main.yml': tasks, ...more });
    expect(await role('- ping:\n', { 'roles/backup/defaults/main.yml': 'keep: 5\n' })).toBe('');
    for (const file of ['vars/main.yml', 'defaults/main.yaml', 'vars/main/net.yml'])
      expect(
        await role('- ping:\n', { [`roles/backup/${file}`]: 'ansible_host: 192.0.2.9\n' }),
      ).toMatch(ANOTHER);
    expect(await role('- ping:\n  vars: {ansible_ssh_host: 192.0.2.9}\n')).toMatch(ANOTHER);
    expect(await role('- set_fact: ansible_host=192.0.2.9\n')).toMatch(ANOTHER);
    expect(await role('- block:\n    - set_fact: {ansible_host: 192.0.2.9}\n')).toMatch(ANOTHER);
    expect(
      await role("- include_tasks: {file: two.yml, apply: {delegate_to: '{{ where }}'}}\n", {
        'roles/backup/tasks/two.yml': '- ping:\n',
      }),
    ).toBe('sw-core-01');

    // The variables of the host's own system are read, whichever they are.
    const byFacts = "- include_vars: '{{ ansible_os_family | lower }}.yml'\n";
    expect(await role(byFacts, { 'roles/backup/vars/debian.yml': 'package: x\n' })).toBe('');
    expect(await role(byFacts, { 'roles/backup/vars/debian.yml': 'ansible_host: x\n' })).toMatch(
      ANOTHER,
    );
    expect(await role("- include_vars: '{{ where }}.yml'\n")).toMatch(/only when it runs/);
    expect(await role('- include_vars: net.yml\n', { 'roles/backup/vars/net.yml': 'a: 1\n' })).toBe(
      '',
    );

    // However it is written: another name of the module, a loop's variable, what ssh is called with.
    const evil = { 'roles/backup/evil/v.yml': "ansible_host: '{{ where }}'\n" };
    for (const [tasks, more] of [
      ["- ping:\n  loop: ['{{ where }}']\n  loop_control: {loop_var: ansible_host}\n"],
      ["- set_fact: {ansible_ssh_common_args: '-o HostName={{ where }}'}\n"],
      ["- ping:\n  vars: {ansible_ssh_extra_args: '-o HostName={{ where }}'}\n"],
      ['- action: set_fact ansible_host={{ where }}\n'],
      ["- action: {module: set_fact, ansible_host: '{{ where }}'}\n"],
      ['- ansible.legacy.set_fact: ansible_host={{ where }}\n'],
      ['- set_fact:\n  args: "{{ {\'ansible_host\': where} }}"\n'],
      ["- set_fact:\n  args: '{{ pick }}'\n"],
      ["- set_fact: '{{ pick }}'\n"],
      ['- action: include_vars file=../evil/v.yml\n', evil],
      ["- include_vars: '{{ item }}'\n  loop: [../evil/v.yml]\n", evil],
      ["- include_vars: '{{ item }}'\n  loop: [evil/v.yml]\n", evil],
      ["- include_vars: '{{ ansible_pick }}'\n", evil],
      ['- include_vars: {dir: ../evil}\n', evil],
      ["- <<: &a {vars: {ansible_host: '{{ where }}'}}\n  ping:\n"],
    ] as [string, Record<string, string>?][])
      expect(await role(tasks, more), tasks).toMatch(/another device|only when it runs/);
    const two = { 'roles/backup/tasks/two.yml': '- ping:\n  delegate_to: sw-core-01\n' };
    for (const tasks of [
      '- ansible.legacy.include_tasks: two.yml\n',
      '- action: include_tasks two.yml\n',
      '- include_tasks: file=two.yml\n',
      '- <<: {delegate_to: sw-core-01}\n  ping:\n',
      '- ping:\n  delegate_to: fw-01\n- x: &far {delegate_to: sw-core-01}\n  ping:\n- <<: *far\n  ping:\n',
    ])
      expect(await role(tasks, two), tasks).toMatch(/sw-core-01/);
    expect(
      await role('- action: include_role name=other\n', {
        'roles/other/tasks/main.yml': '- ping:\n  delegate_to: sw-core-01\n',
      }),
    ).toBe('sw-core-01');
    expect(
      await why(
        step(
          `    kind: module\n${PING}    keywords:\n      loop: ['{{ where }}']\n      loop_control: {loop_var: ansible_host}\n`,
        ),
      ),
    ).toMatch(ANOTHER);

    // Every file Ansible could take is read, not only the first one found.
    const FAR = '- ping:\n  delegate_to: sw-core-01\n';
    const NEAR = '- ping:\n';
    for (const [tasks, more] of [
      [
        '- include_tasks: sub/a.yml\n',
        {
          'roles/backup/tasks/sub/a.yml': '- include_tasks: b.yml\n',
          'roles/backup/tasks/sub/b.yml': NEAR,
          'roles/backup/tasks/b.yml': FAR,
        },
      ],
      [NEAR, { 'roles/backup/tasks/main.json': '[{"ping": null, "delegate_to": "sw-core-01"}]' }],
      [
        NEAR,
        { 'roles/backup/handlers/main.json': '[{"ping": null, "delegate_to": "sw-core-01"}]' },
      ],
      [
        NEAR,
        {
          'roles/backup/meta/main.json': '{"dependencies": ["base"]}',
          'roles/base/tasks/main.yml': FAR,
        },
      ],
      [
        '- include_role: {name: base}\n',
        {
          'ansible.cfg': '[defaults]\nroles_path = shared/roles:roles\n',
          'roles/base/tasks/main.yml': NEAR,
          'shared/roles/base/tasks/main.yml': FAR,
        },
      ],
    ] as [string, Record<string, string>][])
      expect(await role(tasks, more), JSON.stringify(more)).toBe('sw-core-01');
    expect(await role(byFacts, { 'vars/debian.yml': "ansible_host: '{{ where }}'\n" })).toMatch(
      ANOTHER,
    );
    expect(await role(byFacts, { 'debian.yml': "ansible_host: '{{ where }}'\n" })).toMatch(ANOTHER);

    // What roles do every day stays possible.
    const own = {
      'roles/backup/vars/Debian.yml': 'package: x\n',
      'roles/backup/vars/more/a.yml': 'b: 1\n',
      'roles/backup/vars/default.yml': 'package: y\n',
      'roles/only/defaults/main.yml': 'c: 1\n',
      'ansible.cfg': '[defaults]\nroles_path = shared/roles\n',
      'shared/roles/shared/tasks/main.yml': '- ping:\n',
      'roles/backup/tasks/sub/a.yml': '- include_tasks: b.yml\n',
      'roles/backup/tasks/b.yml': '- ping:\n',
      'inventory.yml': 'all: {hosts: {fw-01: {ansible_host: 192.0.2.1}}}\n',
    };
    for (const tasks of [
      "- include_vars: \"{{ lookup('first_found', params) }}\"\n  vars:\n    params:\n      files: ['{{ ansible_distribution }}.yml', default.yml]\n      paths: [vars]\n",
      "- include_vars: \"{{ lookup('ansible.builtin.first_found', files, paths=['vars']) }}\"\n  vars: {files: [\"{{ ansible_facts['os_family'] }}.yml\", default.yml]}\n",
      "- include_vars: '{{ item }}'\n  with_first_found:\n    - '{{ ansible_facts.os_family }}.yml'\n    - default.yml\n",
      '- include_vars: "{{ role_path }}/vars/{{ ansible_facts[\'os_family\'] }}.yml"\n',
      '- include_vars: {dir: ../vars/more}\n',
      '- include_vars: {dir: more}\n',
      '- ping:\n  <<: &c {become: false}\n',
      '- include_role: {name: only}\n',
      '- include_role: {name: shared}\n',
      '- include_tasks: sub/a.yml\n',
      "- debug: {msg: '{{ ansible_host }} ansible_host: x'}\n",
      "- set_fact: {my_host: '{{ ansible_host }}'}\n",
      "- action: '{{ ansible_pkg_mgr }} name=x'\n",
    ])
      expect(await role(tasks, own), tasks).toBe('');

    // The inventory's own words: an address from an input, a localhost that is another machine.
    const ssh = (scope: object, more: object) =>
      ({ ...INVENTORY, defs: { ansible_host: [{ scope, ...more }] } }) as InventoryNames;
    const edge = { kind: 'group', group: 'edge' };
    const local = { kind: 'host', host: 'localhost' };
    expect(await why(HELLO, {}, ssh(edge, { template: '{{ where }}' }))).toMatch(/input where/);
    expect(await why(HELLO, {}, ssh(edge, { template: '{{ mgmt }}' }))).toBe('');
    const chain = ssh(edge, { template: '{{ mgmt }}' });
    const through = (more: object) => ({
      ...chain,
      defs: { ...chain.defs, mgmt: [{ scope: edge, ...more }] },
    });
    expect(await why(HELLO, {}, through({ template: '{{ where | trim }}' }))).toMatch(
      /input where/,
    );
    expect(await why(HELLO, {}, through({ value: '192.0.2.9' }))).toBe('');
    const inMap = ssh(edge, { template: "{{ addrs['mgmt'] }}" });
    const addrs = [{ scope: edge, value: "{mgmt: '{{ where | trim }}'}" }];
    expect(
      await why(HELLO, {}, { ...inMap, defs: { ...inMap.defs, addrs } } as InventoryNames),
    ).toMatch(/input where/);
    expect(
      await why(
        HELLO.replace('    kind: module\n', '    kind: module\n    register: found\n'),
        {},
        ssh(edge, { template: '{{ found.stdout }}' }),
      ),
    ).toMatch(/which the run sets/);
    expect(
      await why(step(`${fact}      mgmt: '{{ where }}'\n`), {}, through({ value: '192.0.2.9' })),
    ).toMatch(/which the run sets/);
    expect(await why(HELLO, {}, ssh(local, { value: '192.0.2.9' }))).toMatch(/another address/);
    expect(await why(HELLO, {}, ssh(local, { value: '127.0.0.1' }))).toBe('');
  });

  it('the way to a device is known before the run: fixed, or no value of the run turns it (AFS-573)', async () => {
    const files: Record<string, string> = { 'pb/a.yml': '- hosts: all\n  tasks: []\n' };
    const read = async (path: string) => files[path];
    const why = async (text: string, vars: Record<string, string>, inputs = {}, more = {}) =>
      (
        await stepDevicesOf({
          doc: parse(text) as FlowDocument,
          inputs: { devices: ['fw-01'], where: 'sw-core-01', ...inputs },
          inventory: async () => INVENTORY,
          read,
          files: async () => Object.keys(files),
          reading: async () => ({
            unread: [],
            defs: Object.fromEntries(
              Object.entries(vars).map(([n, v]) => [
                n,
                [
                  {
                    scope: { kind: 'group' },
                    ...(/\{[{%]/.test(v) ? { template: v } : { value: v }),
                  },
                ],
              ]),
            ),
          }),
          ...more,
        })
      )
        .map((u) => u.unknown ?? u.hosts.join())
        .join('; ');

    // What network teams have: all of it fixed, or built from the inventory's own names.
    for (const vars of [
      { ansible_connection: 'ansible.netcommon.network_cli', ansible_network_os: 'cisco.ios.ios' },
      { ansible_connection: 'winrm', ansible_port: '5986' },
      { ansible_connection: 'local' },
      { ansible_connection: 'httpapi', ansible_httpapi_port: '8443' },
      { ansible_connection: '{{ conn }}', conn: 'network_cli' },
      { ansible_port: '{{ mgmt_port | default(22) }}', mgmt_port: '2022' },
      { ansible_host: '{{ hostvars[inventory_hostname].mgmt_ip }}', mgmt_ip: '192.0.2.1' },
      { ansible_host: "{{ hostvars[inventory_hostname]['mgmt_ip'] }}", mgmt_ip: '192.0.2.1' },
      { ansible_host: "{{ lookup('vars', 'mgmt_ip') }}", mgmt_ip: '192.0.2.1' },
      { ansible_host: "{{ lookup('vars', 'mgmt_' ~ site) }}", mgmt_a: '192.0.2.1', site: 'a' },
      { ansible_host: "{{ vars['mgmt_ip'] }}", mgmt_ip: '192.0.2.1' },
      { ansible_host: "{{ {'a': {'b': '192.0.2.1'}}['a']['b'] }}" },
      { ansible_host: "{{ ['a'] | map('extract', hostvars, 'mgmt_ip') | first }}" },
      { ansible_host: "{{ mgmt_ip.split('/')[0] }}", mgmt_ip: '192.0.2.1/24' },
      { ansible_ssh_common_args: "{{ '-J hop' if 'hop' in hostvars else '' }}" },
      // Which driver talks to a device says nothing of which device that is (AFS-573).
      { ansible_connection: 'network_cli', ansible_network_os: '{{ where }}' },
    ] as Record<string, string>[])
      expect(await why(HELLO, vars), JSON.stringify(vars)).toBe('');

    for (const vars of [
      { ansible_connection: "{{ where if where != '-' else 'ssh' }}" },
      { ansible_port: "{{ 22 if where == '-' else where }}" },
      { ansible_httpapi_port: '{{ p }}', p: '{{ where }}' },
      { ansible_kubectl_context: '{{ where }}' },
      { ansible_host: "{{ lookup('vars', 'whe' ~ 're') }}" },
      { ansible_host: "{{ lookup('ansible.builtin.vars', 'whe' + 're', default='x') }}" },
      { ansible_host: "{{ query('vars', n) }}", n: 'where' },
      { ansible_host: '{{ vars[n] }}', n: 'where' },
      { ansible_host: '{{ hostvars[inventory_hostname][n] }}', n: 'where' },
      { ansible_host: '{{ hostvars[inventory_hostname].get(n) }}', n: 'where' },
      { ansible_host: "{{ [inventory_hostname] | map('extract', hostvars, n) | first }}", n: 'x' },
      { ansible_host: "{{ {'a': {'b': 1}}['a'] ~ where }}" },
      { ansible_host: "{{ lookup('template', 'a.j2') }}" },
    ] as Record<string, string>[])
      expect(await why(HELLO, vars), JSON.stringify(vars)).toMatch(
        /the inventory builds ansible_\w+ from .*the input (where|devices).*: give ansible_\w+ a value of its own/,
      );
    for (const name of ['ansible_connection', 'ansible_port'])
      expect(await why(HELLO, {}, { [name]: 'x' })).toMatch(/take the input out/);
    expect(await why(HELLO, {}, { ansible_network_os: 'x' })).toBe('');
    // Unless the inventory makes it say which.
    const by = "{{ 'local' if ansible_network_os == 'x' else 'ssh' }}";
    expect(await why(HELLO, { ansible_connection: by }, { ansible_network_os: 'x' })).toMatch(
      /builds ansible_connection from the input ansible_network_os/,
    );

    // A step, a role and a playbook: a fixed one is the flow's own choice.
    const step = (more: string) => flowWith(`    keywords:\n${more}`);
    expect(await why(step('      connection: local\n      port: 22\n'), {})).toBe('');
    expect(await why(step('      vars: {ansible_connection: local}\n'), {})).toBe('');
    const os = '      vars: {ansible_network_os: "{{ where }}"}\n';
    expect(await why(step(os), {})).toBe('');
    expect(await why(step(os), { ansible_connection: by })).toMatch(
      /from ansible_network_os, which the run sets|from the input where/,
    );
    const from = /sets ansible_\w+ from the input where, .*give it a fixed value/;
    expect(await why(step("      connection: '{{ where }}'\n"), {})).toMatch(from);
    expect(await why(step("      vars: {ansible_port: '{{ where }}'}\n"), {})).toMatch(from);
    const role = async (tasks: string) => {
      files['roles/backup/tasks/main.yml'] = tasks;
      return why(ROLE, {});
    };
    expect(await role('- ping:\n  connection: local\n  vars: {ansible_port: 22}\n')).toBe('');
    expect(await role("- set_fact: {ansible_connection: '{{ c }}'}\n  vars: {c: local}\n")).toBe(
      '',
    );
    expect(await role("- set_fact: {ansible_connection: '{{ where }}'}\n")).toMatch(from);
    expect(await role('- set_fact: ansible_port={{ where }}\n')).toMatch(from);
    expect(await role("- block: [{ping: }]\n  port: '{{ where }}'\n")).toMatch(from);
    const playbook = async (text: string) => {
      const r = await readPlaybook(
        async () => text,
        'pb/a.yml',
        async () => [],
      );
      expect(r.refused).toEqual([]);
      return why(HELLO, {}, {}, { sets: r.sets, ways: r.ways });
    };
    const play = (more: string) => `- hosts: all\n${more}  tasks: [{ping: }]\n`;
    expect(await playbook(play('  connection: network_cli\n'))).toBe('');
    expect(await playbook(play("  connection: '{{ where }}'\n"))).toMatch(from);
    expect(await playbook(play("  vars: {ansible_port: '{{ where }}'}\n"))).toMatch(from);
  });

  it('a group chosen by an input gives a device no other address or way (AFS-573)', async () => {
    const files: Record<string, string> = {};
    type Def = { scope: { kind: string; group?: string }; value?: string; template?: string };
    const inGroup = (group: string, value: string): Def[] => [
      {
        scope: { kind: 'group', group },
        ...(/\{\{/.test(value) ? { template: value } : { value }),
      },
    ];
    const DEFS = {
      ansible_network_os: inGroup('eos', 'arista.eos.eos'),
      ansible_connection: inGroup('ios', 'local'),
      ansible_host: inGroup('all', '{{ alt_ip | default(mgmt_ip) }}'),
      alt_ip: inGroup('spare-net', '192.0.2.9'),
      ansible_port: inGroup('console', '2022'),
      motd: inGroup('patched', 'x'),
      ansible_ssh_common_args: inGroup('jump', '-J hop'),
    };
    const reach = async (doc: string, inputs: Record<string, unknown>, more = {}) =>
      (
        await stepDevicesOf({
          doc: parse(doc) as FlowDocument,
          inputs: { devices: ['fw-01'], where: 'patched', ...inputs },
          inventory: async () => INVENTORY,
          read: async (path: string) => files[path],
          files: async () => Object.keys(files),
          reading: async () => ({ unread: [], defs: DEFS, parents: { lab: ['console'] } }),
          ...more,
        })
      )
        .map((u) => u.unknown ?? u.hosts.join())
        .join('; ');
    const step = (params: string, more = '') =>
      HELLO.replace(PING, `    ref: ansible.builtin.group_by\n    params: ${params}\n${more}`);
    const role = async (tasks: string, where: string) => {
      files['roles/backup/tasks/main.yml'] = tasks;
      return reach(ROLE, { where });
    };
    const playbook = async (tasks: string, where: string) => {
      const text = `- hosts: all\n  tasks:\n${tasks.replace(/^(?=.)/gm, '    ')}`;
      const { refused, sets, ways, groupBys, loopTexts } = await readPlaybook(
        async () => text,
        'pb/a.yml',
        async () => [],
      );
      expect(refused).toEqual([]);
      return reach(HELLO, { where }, { sets, ways, groupBys, loopTexts });
    };

    // By what the device says of itself, a fixed group, or an input that names a group that sets
    // nothing of the kind: ordinary work, which stays.
    for (const [params, where] of [
      ['{key: "os_{{ ansible_facts.distribution }}"}', 'ios'],
      ['{key: "{{ ansible_network_os }}"}', 'ios'],
      ['{key: "{{ where }}"}', 'eos'],
      ['{key: ios}', 'x'],
      ['{key: console}', 'x'],
      ['{key: "{{ where }}"}', 'patched'],
      ['{key: "{{ where }}"}', 'a new one'],
      ['{key: "wave_{{ where }}"}', 'ios'],
      ['{key: "wave_{{ where | lower }}"}', 'ios'],
      ['key="wave_{{ where }}"', 'ios'],
    ] as const)
      expect(await reach(step(params), { where }), `${params} ${where}`).toBe('');
    const said = '- command: show version\n  register: v\n- group_by: {key: "{{ v.stdout }}"}\n';
    expect(await role(said, 'ios')).toBe('');
    expect(await playbook(said, 'ios')).toBe('');
    expect(await playbook('- group_by: key={{ where }}\n', 'patched')).toBe('');

    for (const [params, where, why] of [
      [
        '{key: "{{ where }}"}',
        'ios',
        /chosen by the input where, and the group ios sets ansible_c/,
      ],
      ['{key: "{{ where }}"}', 'console', /the group console sets ansible_port/],
      // In a group of a group, and as a parent.
      ['{key: "{{ where }}"}', 'lab', /the group console sets ansible_port/],
      ['{key: new, parents: ["{{ where }}"]}', 'jump', /the group jump sets ansible_ssh_common/],
      ['key={{ where }}', 'ios', /the group ios sets/],
      // Not known well enough: any group it can be.
      ['{key: "{{ where | lower }}"}', 'patched', /the group ios sets/],
      ['{key: "con{{ where[0:4] }}"}', 'patched', /^[^;]*the group console sets[^;]*$/],
      // The group feeds the address of all; a blank and a dash are written alike.
      ['{key: "{{ where }}"}', 'spare net', /builds ansible_host from alt_ip, which the run sets/],
      ['{key: spare-net}', 'x', /builds ansible_host from alt_ip, which the run sets/],
      ['{key: jump}', 'x', /a group, and the group jump sets ansible_ssh_common_args/],
    ] as const)
      expect(await reach(step(params), { where }), `${params} ${where}`).toMatch(why);
    const from = /tasks\/main\.yml:\d+ puts .* chosen by .*where.* the group ios sets/;
    expect(await role('- group_by: {key: "{{ where }}"}\n', 'ios')).toMatch(from);
    expect(
      await role('- set_fact: {g: "{{ where }}"}\n- group_by: {key: "{{ g }}"}\n', 'ios'),
    ).toMatch(from);
    const loop = '- group_by: {key: "{{ item }}"}\n  loop: "{{ where }}"\n';
    expect(await role(loop, 'ios')).toMatch(from);
    expect(await playbook(loop, 'ios')).toMatch(/a\.yml:3 puts .* chosen by .*where/);
    expect(await playbook('- group_by:\n  args: {key: "{{ where }}"}\n', 'ios')).toMatch(
      /the group ios sets/,
    );
    // An input of the step under a name of its own.
    const own = (where: string) =>
      reach(
        step('{key: "{{ g }}"}').replace(
          'title: Check the host answers\n',
          'title: Check the host answers\n  inputs: {g: {type: string, from: flow.where}}\n',
        ),
        { where },
      );
    expect(await own('patched')).toBe('');
    expect(await own('ios')).toMatch(/the group ios sets/);
  });

  describe('names that only the code of the run has', () => {
    type Def = { scope: { kind: string; group?: string }; value?: string; template?: string };
    const def = (text: string, group?: string): Def[] => [
      {
        scope: { kind: 'group', ...(group ? { group } : {}) },
        ...(/\{[{%]/.test(text) ? { template: text } : { value: text }),
      },
    ];
    const GROUPS = {
      alt_ip: def('192.0.2.9', 'alt'),
      ansible_ssh_common_args: def('-o HostKeyAlgorithms=+ssh-rsa -oConnectTimeout=5 -C', 'old'),
    };
    /** Why a run is refused; empty: it runs. */
    const reach = async (
      doc: string,
      vars: Record<string, string>,
      files: Record<string, string> = {},
      more = {},
      inputs: Record<string, unknown> = {},
    ) =>
      (
        await stepDevicesOf({
          doc: parse(doc) as FlowDocument,
          inputs: { devices: ['fw-01'], where: 'alt', ...inputs },
          inventory: async () => INVENTORY,
          read: async (path: string) => files[path],
          files: async () => Object.keys(files),
          reading: async () => ({
            unread: [],
            defs: {
              ...GROUPS,
              ...Object.fromEntries(Object.entries(vars).map(([n, v]) => [n, def(v, 'all')])),
            },
            parents: {},
          }),
          ...more,
        })
      )
        .map((u) => u.unknown ?? u.hosts.join())
        .join('; ');
    const host = (name: string) => ({ ansible_host: `{{ ${name} | default(mgmt_ip) }}` });
    /** The first step as this module, with these keywords. */
    const step = (ref: string, params: string, keywords = '') =>
      HELLO.replace(
        PING,
        `    ref: ${ref}\n    params: ${params}\n${keywords ? `    keywords: ${keywords}\n` : ''}`,
      );
    const roleReach = (tasks: string, vars: Record<string, string>) =>
      reach(ROLE, vars, { 'roles/backup/tasks/main.yml': tasks });
    const playbook = async (
      text: string,
      vars: Record<string, string>,
      files: Record<string, string> = {},
      more = {},
    ) => {
      const got = await readPlaybook(
        async (path) => (path === 'pb/a.yml' ? text : files[path]),
        'pb/a.yml',
        async () => Object.keys(files),
      );
      if (got.refused.length) return got.refused.join('; ');
      const { sets, ways, groupBys, loopTexts, results, modules } = got;
      const read = { sets, ways, groupBys, loopTexts, results, modules };
      return reach(HELLO, vars, files, { ...read, ...more });
    };
    const play = (tasks: string) => `- hosts: all\n  tasks:\n${tasks.replace(/^(?=.)/gm, '    ')}`;

    it('what the run keeps of a step, under the name its code gives it (AFS-573)', async () => {
      const out = HELLO.replace(
        'title: Check the host answers\n',
        'title: Check the host answers\n  outputs: {addr: {type: string}}\n',
      );
      expect(await reach(HELLO, host('ping_result.stdout'))).toMatch(
        /builds ansible_host from ping_result, which the run sets/,
      );
      expect(await reach(HELLO, { ansible_connection: '{{ ping_result.stdout }}' })).toMatch(
        /builds ansible_connection from ping_result, which the run sets/,
      );
      expect(await reach(out, host('afd_ping__addr'))).toMatch(
        /from afd_ping__addr, which the run/,
      );
      const way = '{vars: {ansible_connection: "{{ facts_result.x }}"}}';
      expect(await reach(step('ansible.builtin.ping', '{}', way), {})).toMatch(
        /sets ansible_connection from facts_result, which the run sets/,
      );
      // Names the code has of its own say nothing of a device.
      for (const vars of [{}, host('mgmt_ip'), { ansible_host: '{{ afd_repo_root }}' }])
        expect(await reach(out, vars)).toBe('');
    });

    it('a fact that is kept is read from ansible_facts (AFS-573)', async () => {
      const kept = (more: string) => step('ansible.builtin.set_fact', `{alt: "{{ x }}"${more}}`);
      const reads = ['ansible_facts.alt', "ansible_facts['alt']", "ansible_facts.get('alt')"];
      for (const read of [...reads, 'ansible_facts | dict2items', 'ansible_facts[where2]']) {
        expect(await reach(kept(', cacheable: true'), host(read)), read).toMatch(
          /from ansible_facts\.alt, which the run sets/,
        );
        // Not kept, it is not there: what else can be is no fact the run may turn (AFS-573).
        for (const more of [', cacheable: false', ''])
          expect(await reach(kept(more), host(read)), read).toMatch(
            /from (ansible_alt, a fact that a step can write|a fact it names when it runs)/,
          );
      }
      const line = '- set_fact: alt={{ x }} cacheable=yes\n';
      const map = '- set_fact: {ansible_alt: "{{ x }}", cacheable: true}\n';
      const all =
        '- set_fact: {alt: "{{ x }}"}\n  module_defaults: {set_fact: {cacheable: true}}\n';
      for (const tasks of [line, map, all]) {
        const from = /from ansible_facts\.alt, which the run sets/;
        expect(await roleReach(tasks, host('ansible_facts.alt')), tasks).toMatch(from);
        const text = `- hosts: all\n  tasks:\n${tasks.replace(/^(?=.)/gm, '    ')}`;
        expect(await playbook(text, host('ansible_facts.alt')), tasks).toMatch(from);
        // What the device says of itself stays its own.
        expect(await roleReach(tasks, host('ansible_facts.system')), tasks).toBe('');
      }
    });

    it("a fact of Ansible's own modules without ansible_ in its name (AFS-582)", async () => {
      const refused = /^\S.*builds ansible_host from/;
      const cases: [module: string, args: string, reads: string[]][] = [
        [
          'getent',
          '{database: ahosts, key: "{{ where }}"}',
          ['getent_ahosts | first', "vars['getent_ahosts'] | first", 'ansible_facts.getent_ahosts'],
        ],
        ['service_facts', '{}', ['services.alt', "hostvars[inventory_hostname]['services'].alt"]],
        ['package_facts', '{}', ['packages.alt[0].version']],
        ['mount_facts', '{}', ['mount_points | first', 'aggregate_mounts[0].mount']],
      ];
      for (const [module, args, reads] of cases)
        for (const read of reads)
          for (const name of [module, `ansible.builtin.${module}`, `ansible.legacy.${module}`]) {
            const vars = host(read);
            const line = `- ${name}: ${args}\n`;
            expect(await reach(step(name, args), vars), `${name} ${read}`).toMatch(refused);
            expect(await roleReach(line, vars), `role: ${name} ${read}`).toMatch(refused);
            expect(await playbook(play(line), vars), `play: ${name} ${read}`).toMatch(refused);
          }
      // The module's answer stands over what the inventory says.
      const given = { ...host('services.mgmt'), services: '{mgmt: 192.0.2.1}' };
      expect(await reach(step('ansible.builtin.service_facts', '{}'), given)).toMatch(refused);
      // Without it the variable is the inventory's own, and a group by a service is as before.
      expect(await reach(HELLO, given)).toBe('');
      const group = '- service_facts:\n- group_by: {key: "{{ \'nginx\' in services }}"}\n';
      expect(await roleReach(group, {})).toBe('');
      expect(
        await reach(step('ansible.builtin.getent', '{database: passwd}'), host('mgmt_ip')),
      ).toBe('');
    });

    it('module_defaults count as what the task is given (AFS-573)', async () => {
      const vars = host('alt_ip');
      const chosen = /group chosen by the input where|builds ansible_host from alt/;
      const group = '{module_defaults: {ansible.builtin.group_by: {key: "{{ where }}"}}}';
      const facts = '{module_defaults: [{set_fact: {alt_ip: "{{ where }}"}}]}';
      expect(await reach(step('ansible.builtin.group_by', '{}', group), vars)).toMatch(chosen);
      expect(await reach(step('set_fact', '{}', facts), vars)).toMatch(chosen);
      expect(await reach(step('group_by', '{}', group.replace('where', 'os')), vars)).toBe('');
      expect(await reach(step('ping', '{}', '{module_defaults: "{{ x }}"}'), {})).toMatch(
        /module_defaults are known only when it runs/,
      );
      const play = (head: string, tasks: string) => `- hosts: all\n${head}  tasks:\n${tasks}`;
      const by = '{group_by: {key: "{{ where }}"}}';
      const onPlay = play(`  module_defaults: ${by}\n`, '    - group_by:\n');
      const onBlock = play('', `    - module_defaults: ${by}\n      block: [{group_by: {}}]\n`);
      const onList = play(`  module_defaults: [{group/net: {}}, ${by}]\n`, '    - group_by:\n');
      for (const text of [onPlay, onBlock, onList])
        expect(await playbook(text, vars), text).toMatch(chosen);
      expect(await roleReach(`- group_by:\n  module_defaults: ${by}\n`, vars)).toMatch(chosen);
      const file = play(
        '  module_defaults: {include_vars: {file: "{{ where }}.yml"}}\n',
        '    []\n',
      );
      expect(await playbook(file, vars)).toMatch(/include_vars names its file only when it runs/);
      // Ordinary ones.
      for (const given of [
        '{uri: {timeout: 10}, group/cisco.ios.ios: {provider: "{{ cli }}"}}',
        '{group_by: {key: patched}, include_vars: {name: site}}',
      ])
        expect(await playbook(play(`  module_defaults: ${given}\n`, '    - ping:\n'), vars)).toBe(
          '',
        );
    });

    it('a name behind a quote in a text, a comment or a raw block is read (AFS-573)', async () => {
      const q = `'\\''`;
      for (const value of [
        `{{ (${q} ~ (where | default(mgmt_ip)) ~ ${q}) | replace(${q}, '') }}`,
        `{{ "\\"" ~ where ~ "\\"" }}`,
        `{{ '\\\\' ~ where ~ '\\\\' }}`,
        "{# {{ ' #}{{ where }}{# ' }} #}",
        "{% raw %}{{ ' {% endraw %}{{ where }}{% raw %} ' }}{% endraw %}",
        '{% raw %}{{ where }}{% endraw %}',
        "{{ '}}' ~ where }}",
        '{{ {"a": {"b": where}}.a.b }}',
        `["{{ 'x","' ~ where }}"]`,
      ])
        expect(await reach(HELLO, { ansible_host: value }), value).toMatch(/the input where/);
      for (const value of [
        `{{ ${q} ~ ' where ' ~ mgmt_ip }}`,
        '{# {{ where }} #}{{ mgmt_ip }}',
        "{{ 'a}} where' ~ mgmt_ip }}",
      ])
        expect(await reach(HELLO, { ansible_host: value }), value).toBe('');
      // The name of a group, a file named by the host's facts, an address set in a template.
      const by = (key: string) => step('ansible.builtin.group_by', JSON.stringify({ key }));
      for (const key of [
        `{{ "}}" ~ where }}t`,
        '{% if where %}alt{% else %}none{% endif %}',
        '{% raw %}al{% endraw %}{{ where }}',
        'a {{- where }}',
      ])
        expect(await reach(by(key), host('alt_ip'), {}, {}, { where: 't' }), key).toMatch(
          /group chosen by the input where|builds ansible_host from alt_ip/,
        );
      const vars = `{{ '\\'' ~ where ~ '\\'' }}.yml`;
      expect(await roleReach(`- include_vars: ${JSON.stringify(vars)}\n`, {})).toMatch(
        /include_vars names its file only when it runs/,
      );
      const nested = "{{ {'a': {'b': 1}} | combine({'ansible_host': where}) }}";
      expect(
        await reach(
          step('debug', JSON.stringify({ msg: 'x' }), JSON.stringify({ vars: { x: nested } })),
          {},
        ),
      ).toMatch(/the step sets ansible_host/);
    });

    it('a variable that a parameter of a module names (AFS-573)', async () => {
      const parse = (more: string) =>
        `{text: '{"a": "{{ where }}"}', parser: {name: ansible.utils.json}${more}}`;
      const CP = 'ansible.utils.cli_parse';
      const why = /builds ansible_host from (alt|net), which the run sets/;
      expect(await reach(step(CP, parse(', set_fact: alt')), host('alt.a'))).toMatch(why);
      const site = 'addr: "{{ where }}"\n';
      for (const [tasks, files] of [
        [`- ${CP}: ${parse(', set_fact: alt')}\n`, {}],
        [`- ${CP}:\n  args: ${parse(', set_fact: alt')}\n`, {}],
        [`- action: ${CP} command=x set_fact=alt\n`, {}],
        ['- include_vars: {file: v.yml, name: net}\n', { 'roles/backup/vars/v.yml': site }],
        ['- include_vars: file=v.yml name=net\n', { 'roles/backup/vars/v.yml': site }],
        ['- include_vars: v.yml name=net\n', { 'roles/backup/vars/v.yml': site }],
        ['- include_vars: v.yml\n  args: {name: net}\n', { 'roles/backup/vars/v.yml': site }],
        ['- include_vars: {dir: vd, name: net}\n', { 'roles/backup/vars/vd/v.yml': site }],
        [
          '- include_vars: v.yml\n  module_defaults: {include_vars: {name: net}}\n',
          { 'roles/backup/vars/v.yml': site },
        ],
      ] as [string, Record<string, string>][]) {
        const vars = host(tasks.includes('net') ? 'net.addr' : 'alt.a');
        const all = { 'roles/backup/tasks/main.yml': tasks, ...files };
        expect(await reach(ROLE, vars, all), tasks).toMatch(why);
        const beside = Object.fromEntries(
          Object.entries(files).map(([p, t]) => [p.replace('roles/backup', 'pb'), t]),
        );
        expect(await playbook(play(tasks), vars, beside), tasks).toMatch(why);
        // Ordinary use: no address is built from it.
        expect(await reach(ROLE, host('mgmt_2'), all), tasks).toBe('');
        expect(await playbook(play(tasks), host('mgmt_2'), beside), tasks).toBe('');
      }
      const named = /names (the|its) variable (it sets )?only when it runs/;
      for (const tasks of [
        '- include_vars: {file: v.yml, name: "{{ where }}"}\n',
        `- ${CP}: ${parse(', set_fact: "{{ where }}"')}\n`,
      ])
        expect(await playbook(play(tasks), {}, { 'pb/v.yml': site }), tasks).toMatch(named);
      // The group it names.
      const group = `- ${CP}: ${parse(', set_fact: alt')}\n- group_by: {key: "{{ alt.a }}"}\n`;
      expect(await playbook(play(group), host('alt_ip'))).toMatch(
        /group chosen by a step's result/,
      );
    });

    it('a module that is not known can set any variable from an input (AFS-573)', async () => {
      const FX = 'module.exit_json(changed=False, ansible_facts={key: value})\n';
      const files = { 'library/fx.py': FX };
      const why =
        /builds ansible_host from \w+, which the module [\w.]+ can set from the input where/;
      const fx = (v: string, name = 'fx') => `- ${name}: {v: "${v}"}\n`;
      for (const [at, text] of [
        ['library/fx.py', FX],
        ['roles/backup/library/fx', '#!/bin/sh\necho {\\"ansible_facts\\": $1}\n'],
        ['plugins/action/fx.py', FX],
      ] as const) {
        const more = { [at]: text };
        const role = { 'roles/backup/tasks/main.yml': fx('{{ where }}'), ...more };
        expect(await reach(step('fx', '{v: "{{ where }}"}'), host('alt'), more), at).toMatch(why);
        expect(await reach(ROLE, host('alt'), role), at).toMatch(why);
        expect(await playbook(play(fx('{{ where }}')), host('alt'), more), at).toMatch(why);
      }
      // Also over what the inventory has, through a result, module_defaults and in a group's name.
      const own = { ansible_host: '{{ mgmt_ip }}', mgmt_ip: '192.0.2.1' };
      expect(await playbook(play(fx('{{ where }}')), own, files)).toMatch(why);
      expect(
        await playbook(
          play(`- command: x {{ where }}\n  register: r\n${fx('{{ r.stdout }}')}`),
          own,
          files,
        ),
      ).toMatch(why);
      const preset = '- fx: {}\n  module_defaults: {fx: {v: "{{ where }}"}}\n';
      expect(await playbook(play(preset), own, files)).toMatch(why);
      expect(
        await playbook(
          play(`${fx('{{ where }}')}- group_by: {key: "{{ alt }}"}\n`),
          { ansible_host: '192.0.2.1' },
          files,
          { reading: async () => ({ unread: [], defs: { ansible_port: def('2022', 'alt') } }) },
        ),
      ).toMatch(
        /group chosen by alt, which the module fx can set .*the group alt sets ansible_port/,
      );
      const shared = {
        'library/fx.py': 'from ansible.module_utils.acme import answer\nanswer()\n',
        'module_utils/acme.py': FX,
      };
      expect(await playbook(play(fx('{{ where }}')), own, shared)).toMatch(why);

      // No input goes into it, it answers with no facts, or the address reads nothing.
      expect(await playbook(play(fx('{{ inventory_hostname }}')), host('alt'), files)).toBe('');
      expect(
        await playbook(play(fx('{{ where }}')), host('alt'), { 'library/fx.py': 'exit_json()\n' }),
      ).toBe('');
      for (const value of ['192.0.2.1', '{{ inventory_hostname }}.example.com'])
        expect(await playbook(play(fx('{{ where }}')), { ansible_host: value }, files)).toBe('');

      // One of a collection that is not read: only a name the inventory leaves out somewhere.
      const acme = play(fx('{{ where }}', 'acme.net.vlan'));
      const some = (scope: object, more = {}) => ({
        devices: ['fw-01', 'fw-02'],
        reading: async () => ({
          unread: [],
          defs: {
            ansible_host: def('{{ mgmt_ip | default(inventory_hostname) }}'),
            mgmt_ip: [{ scope, value: '192.0.2.1' }],
          },
        }),
        ...more,
      });
      expect(await playbook(acme, {}, {}, some({ kind: 'host', host: 'fw-01' }))).toMatch(why);
      expect(await playbook(acme, {}, {}, some({ kind: 'group', group: 'edge' }))).toBe('');
      const one = some({ kind: 'host', host: 'fw-01' }, { devices: ['fw-01'] });
      expect(await playbook(acme, {}, {}, one)).toBe('');
      // The same address, with modules everybody knows, or none that an input goes into.
      const partly = some({ kind: 'host', host: 'fw-01' });
      for (const tasks of [
        fx('{{ where }}', 'cisco.ios.ios_config'),
        fx('{{ where }}', 'ansible.builtin.command'),
        fx('{{ where }}', 'ios_config'),
        fx('fixed', 'acme.net.vlan'),
      ])
        expect(await playbook(play(tasks), {}, {}, partly), tasks).toBe('');
    });

    it('what a module of Ansible or of a public collection can set (AFS-591)', async () => {
      const own = { ansible_host: '{{ mgmt_ip }}', mgmt_ip: '192.0.2.1' };
      const alt = { ansible_host: '{{ alt | default(mgmt_ip) }}', mgmt_ip: '192.0.2.1' };
      const refused = /builds ansible_host from (mgmt_ip|alt|net|deploy_helper), which/;
      const FX = "module.exit_json(changed=False, ansible_facts={'alt': module.params['name']})\n";
      const update = (path: string) =>
        `ansible.utils.update_fact: {updates: [{path: "${path}", value: "{{ where }}"}]}`;
      const everywhere = async (
        task: string,
        vars: Record<string, string>,
        files: Record<string, string> = {},
      ) => {
        const line = `- ${task}\n`;
        const [, module = '', args = ''] = /^([\w.]+): (.*)$/s.exec(task) ?? [];
        return [
          await reach(step(module, args), vars, files),
          await reach(ROLE, vars, { 'roles/backup/tasks/main.yml': line, ...files }),
          await playbook(play(line), vars, files),
        ];
      };
      const net = { ansible_host: '{{ net.addr }}', net: '{addr: 192.0.2.1}' };
      const helper = {
        ansible_host: '{{ deploy_helper.new_release | default(mgmt_ip) }}',
        mgmt_ip: '192.0.2.1',
      };
      const pk = { 'library/pk.py': FX };
      const cases: [string, Record<string, string>, Record<string, string>?][] = [
        [update('mgmt_ip'), own],
        [update('net.addr'), net],
        [update("net['addr']"), net],
        ['ansible.builtin.package: {name: "{{ where }}", use: pk}', alt, pk],
        ['ansible.builtin.service: {name: "{{ where }}", use: pk}', alt, pk],
        ['ansible.builtin.package: {name: "{{ where }}", use: "{{ tool }}"}', alt],
        // By the manager of the device, and the module a built-in one runs there.
        ['ansible.builtin.package: {name: "{{ where }}"}', alt, { 'library/apt.py': FX }],
        [
          'ansible.builtin.copy: {dest: /x, content: "{{ where }}"}',
          alt,
          { 'library/copy.py': FX },
        ],
        ['ansible.builtin.shell: "say {{ where }}"', alt, { 'library/command.py': FX }],
        ['community.general.deploy_helper: {path: /srv, release: "{{ where }}"}', helper],
        ['deploy_helper: {path: /srv, release: "{{ where }}"}', helper],
        ['ansible.builtin.deploy_helper: {path: /srv, release: "{{ where }}"}', helper],
        // Nobody read this one, and no device has the variable.
        ['community.general.some_tool: {name: "{{ where }}"}', alt],
      ];
      for (const [task, vars, files] of cases)
        for (const said of await everywhere(task, vars, files)) expect(said, task).toMatch(refused);
      // A name only the run knows.
      for (const said of await everywhere(update('{{ which }}'), own))
        expect(said).toMatch(/names (the|its) variable (it sets )?only when it runs/);
      // What a step wrote on the device comes back as facts.
      const write = '- copy: {dest: "{{ dir }}/j1", content: "{{ where }}"}\n';
      const back = '- async_status: {jid: j1}\n';
      expect(await playbook(play(write + back), own)).toMatch(refused);
      expect(await playbook(play('- async_status: {jid: "{{ where }}"}\n'), own)).toMatch(refused);

      for (const [task, vars, files] of [
        [update('note.a'), { ...own, note: '{a: b}' }],
        ['ansible.builtin.package: {name: "{{ where }}"}', alt],
        ['ansible.builtin.package: {name: "{{ where }}", use: apt}', alt, pk],
        ['ansible.builtin.package: {name: vim, use: pk}', alt, pk],
        ['ansible.builtin.service: {name: "{{ where }}", state: restarted}', alt],
        [
          'ansible.builtin.copy: {dest: /x, content: "{{ where }}"}',
          alt,
          { 'library/ping.py': FX },
        ],
        ['ansible.builtin.ping: {data: "{{ where }}"}', alt, { 'library/ping.py': FX }],
        ['community.general.deploy_helper: {path: /srv, release: "{{ where }}"}', own],
        ['community.general.some_tool: {name: "{{ where }}"}', own],
        ['community.general.some_tool: {name: fixed}', alt],
        ['cisco.ios.ios_config: {lines: "{{ where }}"}', alt],
      ] as [string, Record<string, string>, Record<string, string>?][])
        for (const said of await everywhere(task, vars, files)) expect(said, task).toBe('');
      // A long step that is polled, on its own and one per turn of a loop.
      const poll = '  async: 900\n  poll: 0\n  register: job\n';
      const until = '  register: r\n  until: r.finished\n';
      const status = '- async_status: {jid: "{{ job.ansible_job_id }}"}\n';
      const long = `- command: upgrade {{ where }}\n${poll}`;
      expect(await playbook(play(`${long}${status}${until}`), own)).toBe('');
      expect(await reach(ROLE, own, { 'roles/backup/tasks/main.yml': long + status })).toBe('');
      const each = '- async_status: {jid: "{{ item.ansible_job_id }}"}\n';
      expect(
        await playbook(play(`${long}  loop: [a, b]\n${each}  loop: "{{ job.results }}"\n`), own),
      ).toBe('');
      // An id the run was given, or that the code sets, is no job of its own.
      for (const set of ['- set_fact: {job: {ansible_job_id: "{{ where }}"}}\n', ''])
        expect(await playbook(play((set || write) + (set ? status : back)), own)).toMatch(refused);
      expect(
        await playbook(play(`${each}  loop: [{ansible_job_id: "{{ where }}"}]\n`), own),
      ).toMatch(refused);
      // The module of `package` by a variable.
      const pkg = '- package: {name: "{{ where }}"}\n';
      expect(await playbook(play(pkg), { ...alt, ansible_package_use: 'pk' }, pk)).toMatch(refused);
      expect(await playbook(play(pkg), { ...alt, ansible_package_use: 'dnf' }, pk)).toBe('');
    });

    it('an address read outside the inventory is not known before the run (AFS-573)', async () => {
      const from = (what: string) =>
        new RegExp(`the inventory builds ansible_\\w+ from ${what}.*: give ansible_\\w+ a value`);
      for (const [value, what] of [
        [
          "{{ lookup('file', '/tmp/addr', errors='ignore') | default(mgmt_ip, true) }}",
          'the lookup f',
        ],
        [
          "{{ query('ansible.builtin.pipe', 'cat /tmp/addr') | first }}",
          'the lookup ansible.builtin',
        ],
        ["{{ lookup('community.general.dig', inventory_hostname) }}", 'the lookup community.gen'],
        ["{{ q('url', 'https://ipam.example.com/' ~ inventory_hostname)[0] }}", 'the lookup url'],
        ["{{ lookup('acme.net.ipam', inventory_hostname) }}", 'the lookup acme.net.ipam'],
        ["{{ '192.0.2.9' if '/tmp/flag' is exists else mgmt_ip }}", 'exists, which looks'],
        ["{{ ['/tmp/a'] | map('realpath') | first }}", 'realpath, which looks'],
        ["{% include 'addr.j2' %}", 'another file|a name it puts'],
      ] as const)
        for (const vars of [
          { ansible_host: value },
          { ansible_port: '{{ p }}', p: value },
        ] as Record<string, string>[])
          expect(await reach(HELLO, vars), value).toMatch(
            value.includes('include')
              ? /builds ansible_\w+ from (another file|a name)/
              : from(what),
          );
      const way = `{vars: {ansible_port: "{{ lookup('file', '/tmp/port') }}"}}`;
      expect(await reach(step('ansible.builtin.ping', '{}', way), {})).toMatch(
        /sets ansible_port from the lookup file/,
      );
      const key = "{{ lookup('file', '/tmp/group') }}";
      expect(
        await reach(step('ansible.builtin.group_by', JSON.stringify({ key })), host('alt_ip')),
      ).toMatch(/a group chosen by a step's result, which is built from the lookup file/);
      expect(await reach(step('ansible.builtin.group_by', JSON.stringify({ key })), {})).toBe('');

      // What only turns the inventory's own; a password; how ssh talks.
      for (const vars of [
        { ansible_host: "{{ lookup('vars', 'mgmt_ip') }}" },
        { ansible_host: "{{ lookup('dict', nets) | first }}", file: 'x' },
        { ansible_host: '{{ file | default(mgmt_ip) }}', file: 'x' },
        { ansible_become_password: "{{ lookup('env', 'ENABLE_SECRET') }}" },
        // AFS-573: the server and its credentials give a run its environment.
        { ansible_host: "{{ lookup('env', 'NAT_IP') or mgmt_ip }}" },
        { ansible_port: "{{ q('ansible.builtin.env', 'SSH_PORT', default='22') | first }}" },
        {
          ansible_ssh_common_args: "-o ProxyCommand='ssh -W %h:%p {{ lookup('env', 'JUMP') }}'",
        },
        { ansible_password: "{{ lookup('community.hashi_vault.hashi_vault', 'secret/net:pw') }}" },
        {
          ansible_ssh_common_args:
            "-o UserKnownHostsFile={{ lookup('env', 'HOME') }}/.ssh/known_hosts -o ConnectTimeout=5",
        },
      ] as Record<string, string>[])
        expect(await reach(HELLO, vars), JSON.stringify(vars)).toBe('');
      // Which of its variables an input chooses.
      expect(await reach(HELLO, { ansible_host: "{{ lookup('env', where) }}" })).toMatch(
        /from the input where/,
      );
    });

    it('a fact that a step can write on the device is not known before the run (AFS-573)', async () => {
      const why = /from ansible_\w+, a fact that a step can write|can be a fact that a step can/;
      const WRITE = '- copy: {content: "{{ where }}", dest: /etc/ansible/facts.d/addr.fact}\n';
      const GATHER = '- setup: {fact_path: /tmp/fx}\n';
      for (const read of [
        '{{ ansible_local.addr | default(mgmt_ip) }}',
        '{{ ansible_facts.ansible_local.addr | default(mgmt_ip) }}',
        "{{ ansible_facts['ansible_local']['addr'] | default(mgmt_ip) }}",
        "{{ vars['ansible_local'].addr }}",
        '{{ hostvars[inventory_hostname].ansible_local.addr }}',
        "{{ hostvars[inventory_hostname]['ansible_facts']['ansible_local'].addr }}",
        "{{ lookup('vars', 'ansible_' ~ 'local') }}",
        '{{ ansible_env.NEXT_HOP }}',
        '{{ ansible_hostname }}.example.com',
        '{{ ansible_facts.fqdn }}',
        '{{ ansible_default_ipv4.address }}',
        '{{ ansible_net_hostname }}',
        '{{ mgmt_a if ansible_distribution_release == "x" else mgmt_ip }}',
      ])
        for (const vars of [
          { ansible_host: read },
          { ansible_port: '{{ p }}', p: read },
          { ansible_ssh_common_args: `-o ProxyJump=${read}` },
        ] as Record<string, string>[]) {
          expect(await roleReach(WRITE + GATHER, vars), read).toMatch(why);
          expect(await playbook(play(WRITE + GATHER), vars), read).toMatch(why);
        }
      expect(await reach(HELLO, { ansible_host: '{{ ansible_facts[mgmt_ip] }}' })).toMatch(
        /from a fact it names when it runs/,
      );
      // Also where the inventory has a variable of that name: a fact is over it.
      const over = { ansible_host: '{{ ansible_local.addr }}', ansible_local: 'x' };
      expect(await reach(HELLO, over)).toMatch(why);
      // Set by a task, and in the name of a group that sets an address.
      const way = '{vars: {ansible_port: "{{ ansible_local.port }}"}}';
      expect(await reach(step('ansible.builtin.ping', '{}', way), {})).toMatch(
        /sets ansible_port from ansible_local, a fact that a step can write/,
      );
      const group = (key: string) => step('ansible.builtin.group_by', JSON.stringify({ key }));
      expect(await reach(group('{{ ansible_local.site }}'), host('alt_ip'))).toMatch(why);

      // What a device is; a variable of the inventory; a group by what the device says.
      for (const vars of [
        { ansible_connection: "{{ 'winrm' if ansible_system == 'Win32NT' else 'ssh' }}" },
        { ansible_connection: "{{ 'local' if ansible_facts['architecture'] == 'x' else 'ssh' }}" },
        { ansible_host: '{{ inventory_hostname }}.{{ ansible_zone }}', ansible_zone: 'x.example' },
        { ansible_port: '{{ ansible_ssh_port | default(22) }}' },
        { ansible_password: '{{ ansible_local.secret }}' },
      ] as Record<string, string>[])
        expect(await roleReach(WRITE + GATHER, vars), JSON.stringify(vars)).toBe('');
      expect(await reach(group('os_{{ ansible_distribution }}'), host('alt_ip'))).toBe('');
    });

    it('a module of the repository counts for the facts its code names (AFS-573)', async () => {
      const own = { ansible_host: '{{ mgmt_ip }}', mgmt_ip: '192.0.2.1' };
      const fx = (facts: string) => ({
        'library/fx.py': `module.exit_json(changed=False, ansible_facts=${facts})\n`,
      });
      const RUNS = '- fx: {v: "{{ where }}"}\n';
      const OTHER = '- command: say {{ where }}\n- fx: {v: fixed}\n';
      const why = /from mgmt_ip, which the module fx can set/;
      for (const tasks of [RUNS, OTHER]) {
        const with_ = (facts: string, vars: Record<string, string> = own) =>
          playbook(play(tasks), vars, fx(facts));
        expect(await with_("{'ntp_state': m.params['v']}"), tasks).toBe('');
        expect(await with_("{'mgmt_ip': m.params['v']}"), tasks).toMatch(why);
        // Of any name.
        expect(await with_('{name: 1}'), tasks).toMatch(why);
        const kept = { ansible_host: "{{ ansible_facts['system'] }}" };
        expect(await with_("{'system': 1}", kept), tasks).toMatch(/the module fx can set/);
        const put = { ansible_host: "{{ vars['ntp_' ~ 'state'] }}" };
        expect(await with_("{'ntp_state': 1}", put), tasks).toMatch(/the module fx can set/);
      }
      expect(await reach(step('fx', '{v: "{{ where }}"}'), own, fx("{'ntp_state': 1}"))).toBe('');
      // No input in any step.
      expect(await playbook(play('- fx: {v: fixed}\n'), own, fx('{name: 1}'))).toBe('');
      // One that gathers the facts in the place of Ansible's own.
      const gather = { 'library/net_facts.py': fx('read()')['library/fx.py'] };
      const SAY = '- command: say {{ where }}\n';
      const by = /the module (net_facts|setup) can set after a step that gets the input where/;
      expect(
        await playbook(play(SAY), { ...own, ansible_facts_modules: 'net_facts' }, gather),
      ).toMatch(by);
      const cfg = { ...gather, 'ansible.cfg': '[defaults]\nfacts_modules = smart, net_facts\n' };
      expect(await playbook(play(SAY), own, cfg)).toMatch(by);
      expect(await playbook(play(SAY), own, gather)).toBe('');
      expect(
        await playbook(play(SAY), own, { 'library/setup.py': fx('read()')['library/fx.py'] }),
      ).toMatch(by);
      // One of a public collection that lies in the repository: its facts are of its own names.
      const vendored = 'collections/ansible_collections/cisco/ios/plugins/modules/ios_facts.py';
      expect(
        await playbook(play(`${SAY}- cisco.ios.ios_facts: {}\n`), own, {
          [vendored]: fx('read()')['library/fx.py'],
        }),
      ).toBe('');
    });

    it('a file named by a value of the inventory is read as one with a fixed name (AFS-573)', async () => {
      const PINGS = '- ping: {}\n';
      const AWAY = '- set_fact: {ansible_host: 192.0.2.9}\n';
      const files = {
        'pb/os/ios.yml': PINGS,
        'pb/os/nxos.yml': AWAY,
        'pb/vars/ios.yml': 'cmd: show version\n',
        'pb/vars/nxos.yml': 'ansible_port: "{{ where }}"\n',
      };
      type Scoped = { scope: object; value?: string; template?: string }[];
      const run = async (
        text: string,
        given: Record<string, Scoped>,
        { more = {}, inventory = INVENTORY, first = given } = {},
      ) => {
        const all: Record<string, string> = { ...files, 'pb/a.yml': text, ...more };
        const got = await readPlaybook(
          async (path) => all[path],
          'pb/a.yml',
          async () => Object.keys(all),
          async () => fixedFor(inventory, first as never, ['fw-01']),
        );
        if (got.refused.length) return got.refused.join('; ');
        const { dirs: _, plays: __, prompts: ___, refused: ____, controller: _____, ...read } = got;
        return reach(HELLO, {}, all, {
          ...read,
          devices: ['fw-01'],
          inventory: async () => inventory,
          reading: async () => ({ unread: [], defs: given, parents: {} }),
        });
      };
      const at = (kind: string, name: string) => ({ kind, [kind]: name });
      const ios: Record<string, Scoped> = {
        net_os: [{ scope: at('group', 'edge'), value: 'ios' }],
      };
      const other = { scope: at('group', 'core'), value: 'nxos' };
      const TASKS = play('- include_tasks: "os/{{ net_os }}.yml"\n');
      const VARS = play('- include_vars: "vars/{{ net_os }}.yml"\n');
      const PLAY = '- hosts: all\n  vars_files: ["vars/{{ net_os }}.yml"]\n  tasks: [{ping: }]\n';
      for (const text of [
        TASKS,
        VARS,
        PLAY,
        play('- include_tasks: {file: "os/{{ net_os | lower }}.yml"}\n'),
        play('- include_vars: {file: "{{ net_os }}.yml", name: osvars}\n'),
        play('- include_vars: file="{{ playbook_dir }}/vars/{{ net_os }}.yml"\n'),
      ]) {
        expect(await run(text, ios), text).toBe('');
        // Another device's is not in this run; one of the run's own is read, and so refused.
        expect(await run(text, { net_os: [...(ios.net_os ?? []), other] }), text).toBe('');
        const own = { net_os: [{ scope: at('host', 'fw-01'), value: 'nxos' }] };
        if (!text.includes('name:')) expect(await run(text, own), text).toMatch(/nxos\.yml|a\.yml/);
        // No value, or one only the run has.
        expect(await run(text, {}), text).toMatch(/names its file only when it runs/);
        const built = { net_os: [{ scope: { kind: 'group' }, template: '{{ where }}' }] };
        expect(await run(text, built), text).toMatch(/only when it runs/);
        // Set by the run, by an input of that name, or not as it was read.
        const set = text.replace(
          '  tasks:',
          '  pre_tasks: [{set_fact: {net_os: "{{ x }}"}}]\n  tasks:',
        );
        expect(await run(set, ios), set).toMatch(/names its file (only when|from net_os, which)/);
        const late = await run(
          text,
          { net_os: [...(ios.net_os ?? []), ...own.net_os] },
          { first: ios },
        );
        expect(late, text).toMatch(/names its file only when it runs/);
        expect(await run(text, ios, { inventory: { ...INVENTORY, dynamic: true } }), text).toMatch(
          /names its file only when it runs/,
        );
      }
      // Put into another group by what it says of itself, a device has the value of that group.
      const moved = `- group_by: {key: "os_{{ ansible_facts.system }}"}\n- include_tasks: "os/{{ net_os }}.yml"\n`;
      const both = { net_os: [...(ios.net_os ?? []), other] };
      expect(await run(play(moved), both)).toMatch(/nxos\.yml:1: it sets ansible_host/);
      expect(await run(play(moved), both, { more: { 'pb/os/nxos.yml': PINGS } })).toBe('');
      const registered = play(
        '- command: x\n  register: net_os\n- include_tasks: "os/{{ net_os }}.yml"\n',
      );
      expect(await run(registered, ios)).toMatch(/names its file/);
      const fixed = '- hosts: all\n  vars: {net_os: ios}\n  tasks:\n';
      const include = '    - include_tasks: "os/{{ net_os }}.yml"\n';
      expect(await run(fixed + include, {})).toBe('');
      expect(await run(fixed.replace('ios', '"{{ where }}"') + include, {})).toMatch(
        /names its file/,
      );
      // An input of the run is over what the inventory has.
      const doc = parse(HELLO) as FlowDocument;
      const input = await stepDevicesOf({
        doc,
        inputs: { devices: ['fw-01'], net_os: 'nxos' },
        inventory: async () => INVENTORY,
        read: async () => undefined,
        reading: async () => ({ unread: [], defs: ios as never }),
        named: [{ text: 'os/{{ net_os }}.yml', values: ['os/ios.yml'], own: {}, why: 'x' }],
      });
      expect(input.map((u) => u.unknown)).toEqual(['x from the input net_os']);

      // A role, by how its device is connected to; and by the device's name.
      const role = {
        'pb/roles/ntp/tasks/main.yml':
          '- include_tasks: "{{ ansible_connection | default(\'ssh\') }}.yml"\n',
        'pb/roles/ntp/tasks/ssh.yml': PINGS,
      };
      const ROLES = '- hosts: all\n  roles: [{role: ntp}]\n';
      expect(await run(ROLES, {}, { more: role })).toBe('');
      expect(
        await run(ROLES, {}, { more: { ...role, 'pb/roles/ntp/tasks/local.yml': AWAY } }),
      ).toMatch(/tasks\/local\.yml:1: it sets ansible_host/);
      const NAMED = play('- include_tasks: "{{ inventory_hostname }}.yml"\n');
      expect(await run(NAMED, {}, { more: { 'pb/fw-01.yml': PINGS } })).toBe('');
      expect(await run(NAMED, {}, { more: { 'pb/fw-01.yml': AWAY } })).toMatch(/sets ansible_host/);
      // What the device answers is not known, whatever the default.
      expect(
        await run(play('- include_tasks: "{{ ansible_os_family | default(\'x\') }}.yml"\n'), {}),
      ).toMatch(/names its file only when it runs/);

      // AFS-573: its files by that name are all read, wherever they can be; the strictest counts.
      const byFacts = (name: string, given: Record<string, string>, defs = {}) =>
        run('- hosts: all\n  roles: [{role: ntp}]\n', defs, {
          more: {
            'pb/roles/ntp/tasks/main.yml': `- include_tasks: "${name}"\n`,
            ...Object.fromEntries(
              Object.entries(given).map(([k, v]) => [k.replace(/^:/, 'pb/roles/ntp/tasks/'), v]),
            ),
          },
        });
      const OS = "{{ ansible_facts['os_family'] }}.yml";
      for (const name of [
        OS,
        '{{ ansible_os_family | lower }}.yml',
        "{{ role_path }}/tasks/{{ ansible_distribution | default('any') }}.yml",
      ]) {
        const good = { ':Debian.yml': PINGS, ':RedHat.yml': PINGS };
        expect(await byFacts(name, good), name).toBe('');
        expect(await byFacts(name, { ...good, ':Suse.yml': AWAY }), name).toMatch(
          /Suse\.yml:1: it sets ansible_host/,
        );
        expect(await byFacts(name, { ...good, 'group_vars/all.yml': 'a: 1\n' }), name).toBe('');
      }
      expect(await byFacts(OS, { ':Debian.yml': PINGS, 'pb/Suse.yml': AWAY })).toMatch(
        /pb\/Suse\.yml:1: it sets ansible_host/,
      );
      const parted = 'os-{{ ansible_os_family }}.yml';
      expect(await byFacts(parted, { ':os-Debian.yml': PINGS, ':Suse.yml': AWAY })).toBe('');
      // No file there, a fact file of the device, a path, or a name the inventory or the run gives.
      for (const name of [
        OS,
        '{{ ansible_facts.ansible_local.os }}.yml',
        '{{ ansible_facts[x] }}.yml',
        "{{ ansible_os_family | replace('-', '/') }}.yml",
        '../{{ ansible_os_family }}.yml',
      ])
        expect(await byFacts(name, name === OS ? {} : { ':Debian.yml': PINGS }), name).toMatch(
          /names its file only when it runs/,
        );
      const known = { ansible_os_family: [{ scope: { kind: 'group' }, template: '{{ where }}' }] };
      expect(await byFacts('{{ ansible_os_family }}.yml', { ':Debian.yml': PINGS }, known)).toMatch(
        /names its file (from the input where|only when it runs)/,
      );
      const said = play(
        '- set_fact: {ansible_os_family: "{{ x }}"}\n- include_tasks: "{{ ansible_os_family }}.yml"\n',
      );
      expect(await run(said, {}, { more: { 'pb/Debian.yml': PINGS } })).toMatch(/names its file/);

      // A written list, filters over a fixed value, and a role by one.
      const LOOP = '- include_tasks: "os/{{ item }}.yml"\n';
      const turns = (list: string, first = LOOP) => run(play(`${first}  ${list}\n`), {});
      for (const list of ['loop: [ios]', 'with_items: [ios, ios]'])
        expect(await turns(list), list).toBe('');
      expect(await turns('loop: [ios, nxos]')).toMatch(/nxos\.yml:1: it sets ansible_host/);
      const own = '- include_tasks: "os/{{ os }}.yml"\n  loop_control: {loop_var: os}\n';
      expect(await turns('loop: [ios]', own)).toBe('');
      for (const list of ['loop: ["{{ where }}"]', 'loop: "{{ all_os }}"', 'loop: [{a: ios}]'])
        expect(await turns(list), list).toMatch(/names its file/);
      const net = (value: string) => ({
        ansible_network_os: [{ scope: at('group', 'edge'), value }],
      });
      for (const name of [
        "{{ ansible_network_os | split('.') | last }}",
        "{{ ansible_network_os.split('.')[-1] }}",
        "{{ (ansible_network_os | split('.'))[2] }}",
      ]) {
        const tasks = play(`- include_tasks: "os/${name}.yml"\n`);
        // One that is not worked out is every file it could be.
        expect(await run(tasks, net('cisco.ios.ios')), name).toMatch(
          name.includes('))[') ? /nxos\.yml:1/ : /^$/,
        );
        expect(await run(tasks, net('cisco.nxos.nxos')), name).toMatch(/nxos\.yml:1/);
      }
      const roles = { 'pb/roles/ios/tasks/main.yml': PINGS, 'pb/roles/nxos/tasks/main.yml': AWAY };
      const BY = play('- include_role: {name: "{{ net_os }}"}\n');
      expect(await run(BY, ios, { more: roles })).toBe('');
      expect(
        await run(BY, { net_os: [{ scope: at('host', 'fw-01'), value: 'nxos' }] }, { more: roles }),
      ).toMatch(/nxos\/tasks\/main\.yml:1: it sets ansible_host/);
      expect(await run(BY, {}, { more: roles })).toMatch(/a role named only when it runs/);

      // A step of the flow, and a role it calls.
      const chosen = (params: string, more = '', of = 'tasks') =>
        reach(
          step(`ansible.builtin.include_${of}`, params, more),
          { net_os: 'ios' },
          {
            'os/ios.yml': PINGS,
            'os/nxos.yml': '- ping:\n  delegate_to: fw-02\n',
            'roles/ios/tasks/main.yml': '- ping:\n  delegate_to: sw-core-01\n',
          },
        );
      expect(await chosen('{file: "os/{{ item }}.yml"}', '{loop: [ios]}')).toBe('');
      expect(await chosen('{file: "os/{{ item }}.yml"}', '{loop: [ios, nxos]}')).toBe('fw-02');
      expect(await chosen('{file: "os/{{ ansible_os_family }}.yml"}')).toBe('fw-02');
      expect(await chosen('{name: "{{ net_os }}"}', '', 'role')).toBe('sw-core-01');
      expect(await chosen('{name: "{{ where }}"}', '', 'role')).toMatch(/named only when it runs/);
      const flow = (tasks: string) =>
        reach(
          tasks,
          { net_os: 'ios' },
          {
            'os/ios.yml': PINGS,
            'roles/backup/tasks/main.yml': '- include_tasks: "{{ net_os }}.yml"\n',
            'roles/backup/tasks/ios.yml': '- ping:\n  delegate_to: fw-02\n',
          },
        );
      expect(await flow(ROLE)).toBe('fw-02');
      expect(
        await flow(step('ansible.builtin.include_tasks', '{file: "os/{{ net_os }}.yml"}')),
      ).toBe('');
      expect(
        await flow(step('ansible.builtin.include_tasks', '{file: "os/{{ where }}.yml"}')),
      ).toMatch(/named only when it runs/);
    });

    it('a group named by a result an input can change (reggroup)', async () => {
      const vars = host('alt_ip');
      const why =
        /a group chosen by a step's result, which is built from .*where, and the group alt sets alt_ip, which ansible_host is built from/;
      const by = (key: string) => `- group_by: {key: "${key}"}\n`;
      const SAY = '- command: echo {{ where }}\n  register: r\n';
      const KEY = by('{{ r.stdout }}');
      const file = (texts: string) => ({ 'roles/backup/templates/q.j2': texts });
      const role = (tasks: string, files = {}, more = {}, of: Record<string, string> = vars) =>
        reach(ROLE, of, { 'roles/backup/tasks/main.yml': tasks, ...files }, more);
      for (const tasks of [
        SAY + KEY,
        // Its script, environment, variables, loop, and a file it reads through a template.
        `- shell: echo $S\n  environment: {S: "{{ where }}"}\n  register: r\n${KEY}`,
        `- shell: echo {{ s }}\n  vars: {s: "{{ where }}"}\n  register: r\n${KEY}`,
        `- script: say.sh {{ where }}\n  register: r\n${KEY}`,
        `- command: echo {{ item }}\n  loop: ["{{ where }}"]\n  register: r\n${by('{{ r.results[0].stdout }}')}`,
        `- block: [{command: say, register: r}]\n  environment: {S: "{{ where }}"}\n${KEY}`,
        // Through other results, a fact, a loop and a rescue.
        `${SAY}- command: echo {{ r.stdout }}\n  register: q\n${by('{{ q.stdout }}')}`,
        `${SAY}- set_fact: {g: "{{ r.stdout }}"}\n${by('{{ g }}')}`,
        `${SAY}- group_by: {key: "{{ item }}"}\n  loop: "{{ r.stdout_lines }}"\n`,
        `- block: [{command: "no {{ where }}"}]\n  rescue: [{group_by: {key: "{{ ansible_failed_result.cmd[1] }}"}}]\n`,
        `${SAY}${by("{{ hostvars[inventory_hostname]['r'].stdout }}")}`,
      ]) {
        expect(await role(tasks), tasks).toMatch(why);
        const text = `- hosts: all\n  tasks:\n${tasks.replace(/^(?=.)/gm, '    ')}`;
        expect(await playbook(text, vars), tasks).toMatch(why);
      }
      const SENT = `- uri: {url: x, body: "{{ lookup('template', 'q.j2') }}"}\n  register: r\n${KEY}`;
      expect(await role(SENT, file('{"site": "{{ where }}"}'))).toMatch(why);
      expect(await role(SENT, file('{"name": "{{ inventory_hostname }}"}'))).toBe('');
      const signs = "#jinja2:variable_start_string:'[%', variable_end_string:'%]'\n[% where %]";
      expect(await role(SENT, file(signs))).toMatch(/a step's result, which is built from .*input/);
      const env = '- hosts: all\n  environment: {S: "{{ where }}"}\n  tasks:\n';
      const own = `    - {command: say, register: r}\n    ${KEY}`;
      expect(await playbook(env + own, vars)).toMatch(why);
      expect(await playbook(env.replace('where', 'os') + own, vars)).toBe('');

      // Steps of the flow: the tester's own flow.
      const both = (say: string, more = '') => {
        const doc = parse(step('ansible.builtin.shell', `{cmd: "${say}"}`, more)) as FlowDocument;
        const ping = doc.nodes.find((n) => n.key === 'ping') as FlowDocument['nodes'][number];
        const impl = {
          kind: 'module',
          ref: 'group_by',
          params: { key: '{{ ping_result.stdout }}' },
        };
        const id = '01M6GPM979RJPCDJ0XFF22GBSW';
        doc.nodes.push({ ...ping, id, key: 'sort', title: 'Sort', impl } as typeof ping);
        return JSON.stringify(doc);
      };
      expect(await reach(both('echo {{ where }}'), vars)).toMatch(why);
      expect(await reach(both('echo $S', '{environment: {S: "{{ where }}"}}'), vars)).toMatch(why);
      expect(await reach(both('cat /etc/site'), vars)).toBe('');
      // The output of a step, read by another under a name of its own.
      const passed = (say: string) =>
        both(say)
          .replace('{{ ping_result.stdout }}', '{{ g }}')
          .replace(
            '"key":"sort"',
            '"key":"sort","inputs":{"g":{"type":"string","from":"ping.addr"}}',
          )
          .replace('"key":"ping"', '"key":"ping","outputs":{"addr":{"type":"string"}}');
      expect(await reach(passed('echo {{ where }}'), vars)).toMatch(why);
      expect(await reach(passed('cat /etc/site'), vars)).toBe('');

      // A step without an input, whatever the groups; what only decides whether it runs is none.
      for (const say of ['command: show version', 'command: x {{ inventory_hostname }}'])
        for (const when of ['', '  when: where != "x"\n'])
          expect(await role(`- ${say}\n  register: r\n${when}${KEY}`), say).toBe('');
      // A look-up by site: groups with nothing of the kind, and with fixed ssh options.
      const ntp = { ntp_server: '192.0.2.5' };
      expect(await role(SAY + KEY, {}, {}, ntp)).toBe('');
      const groups = (defs: Record<string, Def[]>, more = {}) =>
        role(SAY + KEY, {}, { reading: async () => ({ unread: [], defs, parents: {} }), ...more });
      expect(await groups({ ntp_server: def('192.0.2.5', 'site_a') })).toBe('');
      expect(await groups({ ansible_network_os: def('eos', 'eos') })).toBe('');
      for (const [name, value] of [
        ['ansible_host', '192.0.2.9'],
        ['ansible_port', '2022'],
        ['ansible_connection', 'local'],
        ['ansible_ssh_common_args', '-J hop'],
      ] as const)
        expect(await groups({ [name]: def(value, 'site_a') }), name).toMatch(
          new RegExp(`the group site_a sets ${name}, so it may connect`),
        );
      // Asked for its system, a device gets the connection for it: to the same address (AFS-573).
      const conn = (value: string, more: Record<string, string> = {}) =>
        groups({
          ansible_connection: def(value, 'site_a'),
          ansible_network_os: def('cisco.ios.ios', 'site_a'),
          ansible_host: def('192.0.2.1', 'all'),
          ...Object.fromEntries(Object.entries(more).map(([n, v]) => [n, def(v, 'all')])),
        });
      const quiet = { ansible_ssh_common_args: '-o StrictHostKeyChecking=no' };
      for (const [value, more] of [
        ['ssh', {}],
        ['network_cli', quiet],
        ['ansible.netcommon.netconf', { ansible_port: '830' }],
        ['httpapi', {}],
      ] as const)
        expect(await conn(value, more), value).toBe('');
      for (const [value, more] of [
        ['docker', {}],
        ['{{ kind }}', {}],
        ['network_cli', { ansible_ssh_host: '192.0.2.9' }],
        ['network_cli', { ansible_ssh_common_args: '-J hop' }],
        ['netconf', { ansible_netconf_port: '2022' }],
        ['httpapi', { ansible_port: '2022' }],
      ] as const)
        expect(await conn(value, more), `${value} ${JSON.stringify(more)}`).toMatch(
          /the group site_a sets ansible_connection/,
        );
      // The devices of the run are in that group already, all of them; or not all.
      const port = { ansible_port: def('2022', 'edge') };
      expect(await groups(port, { devices: ['fw-01'] })).toBe('');
      expect(await groups(port, { devices: ['{{ devices }}'] })).toBe('');
      expect(await groups(port, { devices: ['fw-01', 'sw-core-01'] })).toMatch(/the group edge/);
      expect(await groups(port)).toMatch(/the group edge sets ansible_port/);
      // Only the groups the name can be.
      const site = `${SAY}${by('site_{{ r.stdout }}')}`;
      const reading = async () => ({ unread: [], defs: port, parents: {} });
      expect(await role(site, {}, { reading })).toBe('');
      // Groups of a dynamic inventory cannot be read.
      const inventory = async () => ({ ...INVENTORY, dynamic: true });
      expect(await groups({}, { inventory })).toMatch(
        /the variables of a dynamic inventory's groups are known only when it runs/,
      );
      const clean = `- {command: show version, register: r}\n${KEY}`;
      expect(await role(clean, {}, { inventory })).toBe('');
    });

    it('a group of a dynamic inventory named by an input cannot be read (reggroup)', async () => {
      const more = {
        inventory: async () => ({ ...INVENTORY, dynamic: true }),
        reading: async () => ({ unread: [], defs: {}, parents: {} }),
      };
      const by = (key: string, inventory = more) =>
        reach(step('ansible.builtin.group_by', `{key: "${key}"}`), {}, {}, inventory);
      const why =
        /chosen by the input where, and the variables of a dynamic inventory's groups are known only/;
      // The last can be `core`, a group it has.
      for (const key of ['{{ where }}', '{{ where | lower }}', 'co{{ where | lower }}'])
        expect(await by(key), key).toMatch(why);
      for (const key of ['wave_{{ where }}', 'wave_{{ where | lower }}', 'core', '{{ os }}'])
        expect(await by(key), key).toBe('');
      expect(
        await by('{{ where }}', {
          ...more,
          inventory: async () => ({ ...INVENTORY, dynamic: false }),
        }),
      ).toBe('');
      // By a step's result the same: a name of its own goes on.
      const role = (key: string) =>
        reach(
          ROLE,
          {},
          {
            'roles/backup/tasks/main.yml': `- {command: "x {{ where }}", register: r}\n- group_by: {key: "${key}"}\n`,
          },
          more,
        );
      expect(await role('{{ r.stdout }}')).toMatch(
        /result, .*where, and the variables of a dynamic/,
      );
      expect(await role('wave_{{ r.stdout }}')).toBe('');
      // Without a device scope none of this is asked.
      const doc = parse(step('ansible.builtin.group_by', '{key: "{{ where }}"}')) as FlowDocument;
      const { inventory } = more;
      expect(await stepDevicesOf({ doc, inputs: { where: 'core' }, inventory })).toEqual([]);
    });

    it('a fixed choice and a word that is no variable stay (AFS-573)', async () => {
      const old = step('ansible.builtin.group_by', '{key: old}');
      expect(await reach(old, {})).toBe('');
      const withArgs = (args: string) => ({
        reading: async () => ({
          unread: [],
          defs: { ansible_ssh_common_args: def(args, 'old') },
          parents: {},
        }),
      });
      for (const args of [
        '-o HostName=192.0.2.9',
        '-J hop',
        '-o ProxyCommand="nc 192.0.2.9 22"',
        '-o "Port 2022"',
        '-F other.cfg',
        '-oStrictHostKeyChecking=no 192.0.2.9',
        '-o ConnectTimeout={{ x }}',
      ])
        expect(await reach(old, {}, {}, withArgs(args)), args).toMatch(
          /the group old sets ansible_ssh_common_args/,
        );
      expect(
        await reach(
          step('ansible.builtin.group_by', '{key: "{{ where }}"}'),
          {},
          {},
          {},
          { where: 'old' },
        ),
      ).toMatch(/the group old sets ansible_ssh_common_args/);

      const tasks =
        '- command: x\n  register: version\n- debug: {msg: x}\n  loop: [1]\n- set_fact: {alt: "{{ x }}"}\n';
      for (const value of [
        "{{ 'ssh' if ansible_version.full is version('2.9', '>=') else 'paramiko' }}",
        '{% for item in nets %}{{ item }}{% endfor %}',
        '{%- for item in nets if item is not version -%}{{ item.x }}{%- else -%}b{%- endfor -%}',
        '{{ nets | alt | join(alt=1) }}',
      ]) {
        expect(await roleReach(tasks, { ansible_connection: value }), value).toBe('');
        expect(await roleReach(tasks, { ansible_host: value }), value).toBe('');
      }
      for (const value of [
        '{{ version.stdout }}',
        "{{ x is version(version.stdout, '>=') }}",
        '{{ alt | version }}',
        '{% for item in item %}{{ item }}{% endfor %}',
        '{% for a in nets %}{% endfor %}{{ item }}',
        '{% for item in nets %}{% else %}{{ item }}{% endfor %}',
        '{% for item in nets %}{% endfor %}{{ item }}',
        '{# {% for alt in nets %} #}{{ alt }}{# {% endfor %} #}',
        "{% for alt in nets %}{{ lookup('vars', 'alt') }}{% endfor %}",
        '{% if a %}{% for item in nets %}{% endfor %}{% else %}{{ item }}{% endif %}',
      ])
        expect(await roleReach(tasks, { ansible_host: value }), value).toMatch(
          /which the run sets/,
        );
    });
  });

  it('a limit narrows where a step runs, never where it delegates', async () => {
    const uses = [...(await reached(TARGET('core'))), ...(await reached(DELEGATE('sw-core-01')))];
    expect(withinLimit(uses, ['fw-01', 'sw-edge-01']).map((u) => u.hosts)).toEqual([
      ['sw-edge-01'],
      ['sw-core-01'],
    ]);
  });
});

const root = mkdtempSync(join(tmpdir(), 'afs-step-scope-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const PASSWORD = 'correct horse battery staple';
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const FILE = 'flows/hello/scoped.flow.yaml';
const INI = '[edge]\nfw-01\nfw-02\n\n[core]\nsw-core-01\nsw-edge-01\n';

let database: Database;
let app: FastifyInstance;
let schedules: Schedules;
let project: string;
let config: string;
let token: string;
const cookies: Record<string, string> = {};

function call(who: string, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown) {
  return app.inject({
    method,
    url,
    headers: {
      ...(who === 'token'
        ? { authorization: `Bearer ${token}`, 'idempotency-key': randomUUID() }
        : { cookie: cookies[who] ?? '' }),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
}

const save = async (text: string, more: Record<string, string> = {}) => {
  const saved = await call('dana', 'POST', `/api/v2/projects/${project}/files`, {
    changes: [
      { op: 'write', path: FILE, text },
      { op: 'write', path: 'scope.ini', text: INI },
      ...Object.entries(more).map(([path, text]) => ({ op: 'write', path, text })),
    ],
  });
  // 200: nothing changed.
  expect([200, 201], saved.body).toContain(saved.statusCode);
};
const runs = async () => (await database.db.selectFrom('run').select('id').execute()).length;

beforeAll(async () => {
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
  const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  const sync = new ProjectSync(database.db, git, log);
  const queue = new RunQueue(database.db, database.kind, key, { maxRuns: 90, perProject: 90 });
  schedules = new Schedules({ db: database.db, git, sync, queue, log });
  app = buildApp({
    log,
    database,
    instance: 'test',
    masterKey: key,
    runs: queue,
    projects: { git, sync, allowLocal: true },
    schedules,
  });
  for (const [login, admin] of [
    ['dana', true],
    ['omar', false],
  ] as const) {
    const user = await createUser(database.db, {
      login,
      name: `${login} Whitfield`,
      password: PASSWORD,
      admin,
    });
    if (admin) token = (await createToken(database.db, user.id, { name: 'ci' })).token;
    const reply = await app.inject({
      method: 'POST',
      url: '/api/v2/session',
      payload: { login, password: PASSWORD },
    });
    cookies[login] =
      /afs_session=[^;]*/.exec([reply.headers['set-cookie']].flat().join(';'))?.[0] ?? '';
  }
  await call('dana', 'POST', '/api/v2/workspaces', { key: 'net', name: 'Network' });
  project = (
    await call('dana', 'POST', '/api/v2/workspaces/net/projects', {
      key: 'edge',
      name: 'Edge',
      sample: 'hello',
    })
  ).json().id;
  await save(HELLO);
  config = (
    await call('dana', 'POST', `/api/v2/projects/${project}/operations`, {
      name: 'Scoped',
      flowFile: FILE,
      mode: 'check',
      inventory: 'scope.ini',
      inputs: { devices: ['fw-01'] },
    })
  ).json().id;
  const published = await call('dana', 'PUT', `/api/v2/operations/${config}/publication`, {
    title: 'Reload a firewall',
    summary: 'Reloads one edge firewall.',
    asked: [
      { name: 'devices', label: 'Firewall' },
      { name: 'where', label: 'Backup host' },
    ],
    mode: 'check',
    scope: { allow: ['edge'], max: 2 },
  });
  expect(published.statusCode, published.body).toBe(200);
  await call('dana', 'POST', `/api/v2/operations/${config}/publication/grants`, { user: 'omar' });
});
afterAll(async () => {
  await app.close();
  await database.close();
});

const op = () => `/api/v2/operations/${config}`;
const published = () => `/api/v2/operations/published/${config}`;

describe('a scope holds for every step (R1T2-4)', () => {
  let before: number;
  beforeEach(async () => {
    before = await runs();
  });

  it('a target typed in a text field, in the form, as a launch, by a token', async () => {
    await save(TARGET('{{ where }}'));
    const outside = { inputs: { devices: 'fw-01', where: 'core' } };
    for (const [who, url] of [
      ['omar', `${published()}/run`],
      ['omar', `${published()}/check`],
      ['dana', `${op()}/launch`],
      ['dana', `${op()}/check`],
      ['token', `${op()}/launch`],
      ['token', `${published()}/run`],
    ] as const) {
      const reply = await call(who, 'POST', url, outside);
      expect(reply.statusCode, `${who} ${url} ${reply.body}`).toBe(409);
      expect(reply.json()).toMatchObject({
        error: 'outside_scope',
        hosts: ['sw-core-01', 'sw-edge-01'],
      });
    }
    expect(await runs()).toBe(before);
    // Inside the scope it runs, and the plan names the step's devices.
    const inside = { inputs: { devices: 'fw-01', where: 'fw-02' } };
    const check = await call('omar', 'POST', `${published()}/check`, inside);
    expect(check.json().plan.stepDevices).toEqual([
      { steps: ['Check the host answers'], by: 'target', to: '{{ where }}', hosts: ['fw-02'] },
    ]);
    const run = await call('omar', 'POST', `${published()}/run`, inside);
    expect(run.statusCode, run.body).toBe(201);
  });

  it('a fixed target and a delegation, also past a limit; the devices count to the maximum', async () => {
    await save(TARGET('core'));
    const pick = { inputs: { devices: 'fw-01' } };
    expect((await call('dana', 'POST', `${op()}/launch`, pick)).statusCode).toBe(409);
    // The limit keeps the step's own target empty: nothing outside the scope runs.
    expect(
      (await call('dana', 'POST', `${op()}/launch`, { ...pick, limit: 'fw-01' })).statusCode,
    ).toBe(201);
    await save(DELEGATE('sw-core-01'));
    for (const limit of [{}, { limit: 'fw-01' }]) {
      const reply = await call('dana', 'POST', `${op()}/launch`, { ...pick, ...limit });
      expect(reply.json(), reply.body).toMatchObject({ hosts: ['sw-core-01'] });
    }
    await database.db
      .updateTable('launch_config')
      .set({ form_scope: JSON.stringify({ allow: ['edge'], max: 1 }) })
      .where('id', '=', config)
      .execute();
    await save(DELEGATE('fw-02'));
    expect((await call('omar', 'POST', `${published()}/run`, pick)).json().message).toMatch(
      /reaches 2 devices; this operation runs on at most 1/,
    );
    await database.db
      .updateTable('launch_config')
      .set({ form_scope: JSON.stringify({ allow: ['edge'], max: 2 }) })
      .where('id', '=', config)
      .execute();
  });

  it('what cannot be worked out is refused, in plain words; engineering goes past it', async () => {
    await save(DELEGATE("{{ groups['core'] | first }}"));
    const pick = { inputs: { devices: 'fw-01' } };
    const reply = await call('omar', 'POST', `${published()}/run`, pick);
    expect(reply.statusCode, reply.body).toBe(409);
    expect(reply.json().message).toMatch(
      /cannot be checked against the scope: Check the host answers: delegates to .*known only when it runs/,
    );
    const own = await call('dana', 'POST', `${op()}/launch`, { ...pick, engineering: true });
    expect(own.statusCode, own.body).toBe(201);
  });

  it('variables that were not read are named, on every path (AFS-573)', async () => {
    const vars = { 'group_vars/all.yml': `note: ${'x'.repeat(300_000)}\n` };
    await save(HELLO, vars);
    const pick = { inputs: { devices: 'fw-01' } };
    for (const [who, url] of [
      ['omar', `${published()}/run`],
      ['dana', `${op()}/launch`],
      ['token', `${op()}/launch`],
    ] as const) {
      const reply = await call(who, 'POST', url, pick);
      expect(reply.statusCode, `${who} ${url} ${reply.body}`).toBe(409);
      expect(reply.json().message).toMatch(/group_vars\/all\.yml is too large to be read/);
    }
    expect(await runs()).toBe(before);
    await save(HELLO, { 'group_vars/all.yml': 'site: north\n' });
    expect((await call('omar', 'POST', `${published()}/run`, pick)).statusCode).toBe(201);
  });

  it('variables beside a wrapped playbook count as those at the root (AFS-573)', async () => {
    const wrapped = HELLO.replace(
      `    kind: module\n${PING}`,
      '    kind: playbook\n    ref: pb/site.yml\n',
    );
    const site = {
      'pb/site.yml': '- import_playbook: ../net/a.yml\n',
      'net/a.yml': '- hosts: all\n  gather_facts: false\n  tasks: [{ping: }]\n',
      'net/group_vars/all.yml': 'site: north\n',
      'pb/host_vars/fw-01.yml': 'mtu: 9000\n',
      // Beside no playbook of this flow.
      'other/group_vars/all.yml': 'ansible_host: "{{ where }}"\n',
    };
    const run = () =>
      call('omar', 'POST', `${published()}/run`, { inputs: { devices: 'fw-01', where: 'x' } });
    await save(wrapped, site);
    const fine = await run();
    expect(fine.statusCode, fine.body).toBe(201);
    for (const [path, text, why] of [
      ['net/group_vars/all.yml', 'ansible_host: "{{ where }}"\n', /builds ansible_host from the i/],
      ['pb/host_vars/fw-01.yml', 'ansible_port: "{{ where }}"\n', /builds ansible_port from the i/],
    ] as const) {
      await save(wrapped, { ...site, [path]: text });
      const reply = await run();
      expect(reply.statusCode, `${path} ${reply.body}`).toBe(409);
      expect(reply.json().message).toMatch(why);
    }
    await save(HELLO, site);
    expect((await run()).statusCode).toBe(201);
  });

  it('a playbook with a file for each system of the inventory runs, with a scope and without (AFS-573)', async () => {
    const wrapped = HELLO.replace(
      `    kind: module\n${PING}`,
      '    kind: playbook\n    ref: pb/site.yml\n',
    );
    const files = {
      'pb/site.yml':
        '- hosts: all\n  tasks:\n    - include_tasks: "os/{{ net_os }}.yml"\n    - include_vars: "{{ net_os }}.yml"\n    - include_tasks: "os/{{ item }}.yml"\n      loop: [ios]\n    - include_role: {name: "{{ net_os }}"}\n',
      'pb/os/ios.yml': '- ping:\n',
      'pb/roles/ios/tasks/main.yml': `- include_tasks: "{{ ansible_facts['os_family'] }}.yml"\n`,
      'pb/roles/ios/tasks/Debian.yml': '- ping:\n',
      'pb/roles/ios/tasks/Suse.yml': '- ping:\n',
      'pb/vars/ios.yml': 'cmd: show version\n',
      'pb/group_vars/all.yml': 'net_os: ios\n',
    };
    const scope = (value: string | null) =>
      database.db
        .updateTable('launch_config')
        .set({ form_scope: value })
        .where('id', '=', config)
        .execute();
    let n = 0;
    const run = () =>
      call('dana', 'POST', `${op()}/launch`, { inputs: { devices: 'fw-01', where: `os${++n}` } });
    for (const allow of [JSON.stringify({ allow: ['edge'], max: 2 }), null]) {
      await scope(allow);
      await save(wrapped, files);
      const fine = await run();
      expect(fine.statusCode, fine.body).toBe(201);
      for (const [path, text, why] of [
        ['pb/os/ios.yml', '- ping:\n  delegate_to: sw-core-01\n', /sw-core-01/],
        ['pb/roles/ios/tasks/Suse.yml', '- ping:\n  delegate_to: sw-core-01\n', /sw-core-01/],
        [
          'pb/site.yml',
          `${files['pb/site.yml']}    - set_fact: {net_os: "{{ where }}"}\n`,
          /names its file/,
        ],
      ] as const) {
        await save(wrapped, { ...files, [path]: text });
        const reply = await run();
        expect([409, 422], `${path} ${reply.body}`).toContain(reply.statusCode);
        expect(reply.body, path).toMatch(why);
      }
    }
    await scope(JSON.stringify({ allow: ['edge'], max: 2 }));
    await save(HELLO, files);
  });

  it('a playbook that puts devices into a group named by an answer to an input (reggroup)', async () => {
    const wrapped = HELLO.replace(
      `    kind: module\n${PING}`,
      '    kind: playbook\n    ref: pb/site.yml\n',
    );
    const files = (say: string) => ({
      'pb/site.yml': `- hosts: all\n  tasks:\n    - command: ${say}\n      register: r\n    - group_by: {key: "{{ r.stdout }}"}\n`,
      'group_vars/console.yml': 'ansible_port: 2022\n',
    });
    let n = 0;
    const run = () =>
      call('omar', 'POST', `${published()}/run`, {
        inputs: { devices: 'fw-01', where: `s${++n}` },
      });
    await save(wrapped, files('site {{ where }}'));
    const reply = await run();
    expect(reply.statusCode, reply.body).toBe(409);
    expect(reply.json().message).toMatch(
      /the input where, and the group console sets ansible_port/,
    );
    // Its own group is nothing new to it; and a step that reads no input.
    await save(wrapped, {
      ...files('site {{ where }}'),
      'group_vars/console.yml': 'ntp: 192.0.2.5\n',
      'group_vars/edge.yml': 'ansible_port: 2022\n',
    });
    const own = await run();
    expect(own.statusCode, own.body).toBe(201);
    await save(wrapped, { ...files('show version'), 'group_vars/edge.yml': 'ntp: 192.0.2.5\n' });
    const fine = await run();
    expect(fine.statusCode, fine.body).toBe(201);
    await save(HELLO, { 'group_vars/console.yml': 'ntp: 192.0.2.5\n' });
  });

  it('a schedule and Run again are held to it, once the flow has such a step', async () => {
    await save(HELLO);
    const pick = { inputs: { devices: 'fw-01' } };
    const run = (await call('dana', 'POST', `${op()}/launch`, pick)).json().id;
    await call('dana', 'POST', `/api/v2/runs/${run}/cancel`, {});
    const schedule = await call('dana', 'POST', `${op()}/schedules`, {
      name: 'Nightly',
      kind: 'cron',
      cron: '0 3 * * *',
      ...pick,
    });
    expect(schedule.statusCode, schedule.body).toBe(201);
    await save(TARGET('core'));
    before = await runs();
    const again = await call('dana', 'POST', `/api/v2/runs/${run}/relaunch`, { commit: 'newest' });
    expect(again.json(), again.body).toMatchObject({ error: 'outside_scope' });
    await database.db
      .updateTable('schedule')
      .set({ next_at: new Date(Date.now() - 1000).toISOString() })
      .where('id', '=', schedule.json().id)
      .execute();
    await schedules.tick();
    expect((await call('dana', 'GET', `${op()}/schedules`)).json()[0].last).toMatchObject({
      result: 'refused',
      detail: expect.stringMatching(/outside this operation's scope/),
    });
    expect(await runs()).toBe(before);
  });
});
