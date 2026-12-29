// R3T6-1, R3T2-4: an inventory Ansible reads is read here too, or it is said why not; and what
// Ansible refuses is not called an inventory with no hosts.
import { describe, expect, it } from 'vitest';
import { hostsAnswer, inventoryOf, problemsOf } from '../../src/server/actions/form';
import { scopeProblem } from '../../src/server/actions/scope';
import {
  asShown,
  commentedSources,
  planNamed,
  readNamed,
  stopsAt,
} from '../../src/server/inventory/ansibleNames';
import { Overlay, planAt, refusedInventory } from '../../src/server/inventory/inventory';
import type { LaunchConfig } from '../../src/server/launch/configs';
import type { LaunchForm } from '../../src/server/launch/prepare';
import type { Git, TreeEntry } from '../../src/server/projects/git';
import { VarIndexes } from '../../src/server/projects/vars';

const VAULT = '$ANSIBLE_VAULT;1.1;AES256\n6162636465\n';
const HOSTS = '[edge]\nfw-01\nfw-02\n';
/** A repository of texts; `->path` is a link. */
function repo(files: Record<string, string>) {
  const tree = Object.entries(files).map(([path, text]) => ({
    path,
    mode: text.startsWith('->') ? '120000' : '100644',
    size: Buffer.byteLength(text),
  })) as unknown as TreeEntry[];
  const git = {
    tree: async () => tree,
    read: async (_p: string, _c: string, path: string) =>
      files[path] === undefined ? undefined : Buffer.from(files[path].replace(/^->/, '')),
  } as unknown as Git;
  return { git, tree, overlay: new Overlay(git, 'p', 'c', tree) };
}
const FORM = {
  commit: 'c',
  fields: [{ name: 'devices', type: 'host_list', text: '' }],
} as unknown as LaunchForm;
const CONFIG = { project: 'p' } as LaunchConfig;
async function read(files: Record<string, string>, inventory = 'hosts.ini') {
  const r = repo(files);
  const deps = { vars: new VarIndexes(r.git) };
  const form = { ...FORM, inventory };
  return {
    index: await inventoryOf(deps, CONFIG, form),
    answer: await hostsAnswer(deps, CONFIG, form, undefined, false),
    refused: await refusedInventory(r.overlay.fs(), inventory),
    overlay: r.overlay,
  };
}
const FIELD = { name: 'devices', label: 'Switches', type: 'host_list', required: true };
const typed = (index: Awaited<ReturnType<typeof read>>['index'], more = {}) =>
  problemsOf([{ ...FIELD, ...more }] as never, { devices: 'fw-09' }, index);
const scope = (index: Awaited<ReturnType<typeof read>>['index']) =>
  scopeProblem(
    { allow: ['fw-01'], max: 1 },
    { targets: ['fw-01'], inputs: { devices: ['fw-01'] } },
    [{ name: 'devices', type: 'host_list' }],
    index,
  )?.body.message;

describe('an inventory that writes a name twice', () => {
  const TWICE =
    'all:\n  children:\n    edge:\n      hosts:\n        fw-01: {a: 1}\n        fw-01: {a: 2}\n    core:\n      hosts:\n        sw-01:\n    core:\n      hosts:\n        sw-02:\n';

  it('has the hosts of the last one, with a note that is no refusal', async () => {
    const { index, answer, refused, overlay } = await read({ 'hosts.yml': TWICE }, 'hosts.yml');
    expect(index?.hosts).toEqual(['fw-01', 'sw-02']);
    expect(answer).toMatchObject({ hosts: ['fw-01', 'sw-02'], groups: ['core', 'edge'] });
    expect(answer.why).toBeUndefined();
    expect(refused).toBeUndefined();
    const { read: data, strict } = await readNamed(overlay.fs(), 'hosts.yml');
    const problems = asShown(data, strict).problems;
    // In the order the designer finds them.
    expect(problems.map((p) => [p.line, p.goesOn]).sort()).toEqual([
      [5, true],
      [9, true],
    ]);
    expect(problems.find((p) => p.line === 9)?.message).toMatch(
      /^core is written more than once here \(also on line 7\)/,
    );
  });

  it('is refused where ansible.cfg asks for that', async () => {
    const { overlay } = await read({
      'hosts.yml': TWICE,
      'ansible.cfg': '[defaults]\nduplicate_dict_key = error ; strict\n',
    });
    expect(stopsAt(await readNamed(overlay.fs(), 'hosts.yml'))?.message).toContain(
      'duplicate_dict_key = error',
    );
  });

  it('is not changed here, since the one before would count again', async () => {
    const { overlay } = await read({ 'hosts.yml': TWICE }, 'hosts.yml');
    const { read: data } = await readNamed(overlay.fs(), 'hosts.yml');
    const plan = planNamed(data, [{ op: 'remove_host', host: 'sw-02' } as never]);
    expect('error' in plan && plan.error).toMatch(/hosts\.yml writes .+ more than once/);
  });

  it('counts for a variables file as well', async () => {
    const { index } = await read({
      'hosts.ini': HOSTS,
      'group_vars/edge.yml': 'ntp: 192.0.2.1\nntp: 192.0.2.2\n',
    });
    expect(index?.defs?.ntp?.map((d) => d.value)).toEqual(['192.0.2.2']);
  });
});

describe('an inventory Ansible reads and this server did not', () => {
  it('is read through a link that stays in the repository, and changed only at its file', async () => {
    const files = {
      'hosts.ini': '->lab/real.ini',
      'lab/real.ini': HOSTS,
      group_vars: '->lab/vars',
      'lab/vars/edge.yml': 'ntp: 192.0.2.1\n',
    };
    const { index, answer } = await read(files);
    expect(index?.hosts).toEqual(['fw-01', 'fw-02']);
    expect(index?.defs?.ntp).toHaveLength(1);
    expect(answer.unread).toBeUndefined();
    await expect(
      planAt(
        { overlay: async () => new Overlay(repo(files).git, 'p', 'c', repo(files).tree) } as never,
        'p',
        'c',
        'hosts.ini',
        [{ op: 'add_host', host: 'fw-03', group: 'edge' } as never],
      ),
    ).rejects.toThrow(/hosts\.ini is a link to lab\/real\.ini/);
  });

  it('is read when it is larger than 256 KB', async () => {
    const rows = Array.from({ length: 9000 }, (_, i) => `sw-${i} ansible_host=192.0.2.1`);
    const { index } = await read({ 'hosts.ini': `[edge]\n${rows.join('\n')}\n` });
    expect(index?.hosts).toHaveLength(9000);
    expect(index?.unread).toBeUndefined();
  });

  it('is the one ansible.cfg names before a comment', async () => {
    const cfg = '[defaults]\ninventory = hosts.ini ; the lab\n';
    const { index } = await read({ 'ansible.cfg': cfg, 'hosts.ini': HOSTS }, '');
    expect(index?.hosts).toEqual(['fw-01', 'fw-02']);
    expect(commentedSources(cfg) ?? ['hosts.ini']).toEqual(['hosts.ini']);
  });

  it.each([
    ['encrypted', { 'hosts.ini': VAULT }, 'hosts.ini is encrypted with Ansible Vault'],
    ['linked outside', { 'hosts.ini': '->../x' }, 'hosts.ini is a link that leads out of the'],
    ['too large', { 'hosts.ini': '#'.repeat(1024 * 1024 + 1) }, 'hosts.ini is too large'],
  ])('that is %s says so, lets names be typed and keeps a scope strict', async (_, files, why) => {
    const { index, answer, refused } = await read(files);
    expect(answer.unread).toContain(why);
    expect(answer.why).toContain(`could not be read here: ${why}`);
    // The run may well read it: nobody says that it will not start.
    expect(refused).toBeUndefined();
    expect(typed(index)).toEqual([]);
    expect(typed(index, { group: 'edge' })[0]?.message).toContain(why);
    expect(scope(index)).toContain(why);
  });
});

it('an inventory Ansible refuses is not said to name no hosts', async () => {
  const { answer } = await read({ 'hosts.ini': '[edge\nfw-01\n' });
  expect(answer.stops).toBe('hosts.ini, line 1');
  expect(answer.why).toBe(
    'A run will not start: Ansible stops reading the inventory at hosts.ini, line 1',
  );
});

describe('files beside the inventories of a folder', () => {
  const HOSTS_YML = 'all:\n  children:\n    edge:\n      hosts:\n        fw-01:\n        fw-02:\n';
  /** The ones the run's own check passes over (inventoryCheckDocker.test.ts). */
  const PAPERS = {
    README: 'Inventory of the Oslo site\n\nEdit hosts.yml and push. Ask Dana.\n',
    LICENSE: 'MIT License\n\nPermission is hereby granted, free of charge\n',
    Makefile: 'all:\n\tansible-inventory -i . --graph\n',
    'hosts.j2': '[access]\n{% for h in access %}\n{{ h }}\n{% endfor %}\n',
    'export.csv': 'name;address;rack one\nsw-edge-01;192.0.2.1;row two\n',
    'hosts.example': '[access]\nsw-old-01 here goes the address\n',
    'hosts.yml.orig': 'all: [unclosed\n',
    'requirements.yml': '- name: community.general\n',
    keep: '',
    notes: 'Racks in Oslo\nAsk Dana for the key of room two.\n',
  };
  const at = (files: Record<string, string>) =>
    Object.fromEntries(Object.entries(files).map(([name, text]) => [`site/${name}`, text]));

  it('that are no inventory stop nothing before the launch either, and give no hosts (R3T2-1)', async () => {
    const { index, answer, refused, overlay } = await read(
      at({ 'hosts.yml': HOSTS_YML, ...PAPERS }),
      'site',
    );
    expect(refused).toBeUndefined();
    expect(answer.stops).toBeUndefined();
    expect(index?.hosts).toEqual(['fw-01', 'fw-02']);
    // The Inventory tab names them as notes, not as lines Ansible refuses.
    const { read: data, strict } = await readNamed(overlay.fs(), 'site');
    const shown = asShown(data, strict);
    expect(shown.problems.filter((p) => !p.goesOn)).toEqual([]);
    expect(shown.problems.map((p) => p.file)).toContain('site/Makefile');
  });

  it('count as far as Ansible reads them, as on a run', async () => {
    // Compared with ansible-inventory 2.19 and 2.21: one, two and sw-old-00 are hosts there.
    const { index, refused } = await read(
      at({
        'hosts.yml': HOSTS_YML,
        notes: 'one\ntwo\nthree four\nfive\nsix seven\neight nine\n',
        'hosts.example': '[access]\nsw-old-00\nsw-old-01 here goes the address\nsw-old-02\n',
      }),
      'site',
    );
    expect(refused).toBeUndefined();
    expect([...(index?.hosts ?? [])].sort()).toEqual(['fw-01', 'fw-02', 'one', 'sw-old-00', 'two']);
  });

  it.each([
    ['another YAML file', { 'more.yml': 'all: [unclosed\n' }, 'site/more.yml, line 2'],
    [
      'a flat list',
      { switches: 'sw-01 rack=A1\nsw-02 rack A2\nsw-03 rack=A3\n' },
      'site/switches, line 2',
    ],
    ['an INI file without an ending', { more: '[edge]\nfw-03\nfw-04:\n' }, 'site/more, line 3'],
  ])('that may hold hosts still stop it: %s', async (_, more, where) => {
    const { answer, refused } = await read(at({ 'hosts.yml': HOSTS_YML, ...more }), 'site');
    expect(refused).toContain(where);
    expect(answer.stops).toBe(where);
  });

  it('is an inventory when it is the one that was chosen', async () => {
    const { refused } = await read({ Makefile: 'all:\n\tone two\n' }, 'Makefile');
    expect(refused).toContain('Makefile, line');
  });
});
