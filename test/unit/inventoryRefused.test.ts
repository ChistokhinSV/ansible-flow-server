// R2T6-1, R2T5-11: the launch page and the check say what will stop a run, and only that. What
// Ansible 2.19 to 2.21 does with each file was recorded from it: true where it stops reading.
import { memoryFs } from '@ansible-flow/core/inventory/memoryFs';
import { describe, expect, it } from 'vitest';
import { refusedInventory } from '../../src/server/inventory/inventory';

const ANSIBLE: Record<string, [text: string, stops: boolean]> = {
  'semicolon.ini': [
    '[web]\nfw-01 ansible_host=192.0.2.1\nfw-02 ansible_host=192.0.2.2 ; spare\n\n[web:vars]\nchange=safe\n',
    true,
  ],
  'hash.ini': ['[web]\nfw-01\nfw-02 ansible_host=192.0.2.2 # spare\n[web:vars]\na=1\n', false],
  'line.ini': ['[web]\nfw-01\n[web:vars]\nnovalue\nchange=safe\n', true],
  'open.ini': ['[web\nfw-01\n', true],
  'space.ini': ['[my web]\nfw-01\n', true],
  'kind.ini': ['[web:hosts]\nfw-01\n', false],
  'quote.ini': ['[web]\nfw-01 a="x\nfw-02\n', true],
  'range.ini': ['[web]\nfw-01\nsw-[01-04]\nfw-02\n', true],
  'range.yml': ['web:\n  hosts:\n    fw-01:\n    sw-[01-04]:\n', true],
  'colon.yml': ['web:\n  hosts:\n    fw-01:\n      a: b : c\n', true],
  'value.yml': ['web:\n  hosts:\n    fw-01: 192.0.2.1\n  vars:\n    a: 1\n', true],
  'list.yml': ['web:\n  hosts:\n    fw-01: [a]\n', true],
  'hostlist.yml': ['web:\n  hosts: [fw-01, fw-02]\n', true],
  'top.yml': ['- fw-01\n', true],
  'group.yml': ['web:\n  hosts:\n    fw-01:\ndb: x\n', false],
  'under.yml': ['web:\n  hosts:\n    fw-01:\n  fw-02:\n    a: 1\n', false],
  'hostvalue.yml': ['web:\n  hosts: fw-01\n', false],
  'vars.yml': ['web:\n  hosts:\n    fw-01:\n  vars: x\n', false],
  'children.yml': ['web:\n  hosts:\n    fw-01:\ndc:\n  children: web\n', false],
};

describe('an inventory of the repository Ansible stops reading', () => {
  it('is named where Ansible stops, and nowhere else', async () => {
    const said: Record<string, boolean> = {};
    for (const [name, [text]] of Object.entries(ANSIBLE))
      said[name] = !!(await refusedInventory(memoryFs({ [name]: text }), name));
    expect(said).toEqual(
      Object.fromEntries(Object.entries(ANSIBLE).map(([name, [, stops]]) => [name, stops])),
    );
  });

  it('says the file and the line, also for the one ansible.cfg names', async () => {
    const files = {
      'ansible.cfg': '[defaults]\ninventory = lab/hosts\n',
      'lab/hosts': ANSIBLE['semicolon.ini']?.[0] as string,
    };
    expect(await refusedInventory(memoryFs(files), '')).toMatch(
      /^lab\/hosts, line 3: fw-02: ";" is not name=value/,
    );
  });

  it('is not a folder with papers beside its hosts, but one with a file cut short', async () => {
    const good = {
      'lab/a.yml': 'web:\n  hosts:\n    fw-01:\n',
      'lab/README.md': 'Our lab: the hosts live here\n',
      'lab/README': 'Our lab: the hosts live here\n',
      'lab/requirements.yml': '- name: community.general\n',
      'lab/group_vars/web.yml': 'change: safe\n',
    };
    expect(await refusedInventory(memoryFs(good), 'lab')).toBeUndefined();
    const cut = { ...good, 'lab/dc2': ANSIBLE['semicolon.ini']?.[0] as string };
    expect(await refusedInventory(memoryFs(cut), 'lab/')).toMatch(/^lab\/dc2, line 3: /);
  });

  it('shows no secret of the line', async () => {
    const text = '[web]\nfw-01 ansible_password=hunter2 ; hunter2\nfw-02 password hunter2\n';
    const said = await refusedInventory(memoryFs({ 'hosts.ini': text }), 'hosts.ini');
    expect(said).toMatch(/^hosts\.ini, line 2: /);
    expect(said).not.toContain('hunter2');
  });
});
