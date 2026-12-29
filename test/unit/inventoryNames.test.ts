// The names of an inventory are those Ansible gives (R2T5-2, R2T5-4): wherever a device is shown,
// offered, matched or held to a scope. The table is what Ansible 2.19, 2.20 and 2.21 answered.
import { type InventoryData, readInventory } from '@ansible-flow/core/inventory/files';
import { memoryFs } from '@ansible-flow/core/inventory/memoryFs';
import { expandRange } from '@ansible-flow/core/inventory/origins';
import type { InventoryChangeOp } from '@ansible-flow/core/inventory/plan';
import { describe, expect, it } from 'vitest';
import { groupHosts, hostsOf, outsideGroup } from '../../src/server/actions/store';
import { changedHosts, hostCredentials } from '../../src/server/inventories/credentials';
import { INVENTORY_FILE, inventoryFs, modelOfText } from '../../src/server/inventories/store';
import { asAnsible, namesIndex, planNamed } from '../../src/server/inventory/ansibleNames';
import { hostWord } from '../../src/server/inventory/hostName';
import { modelOfFs } from '../../src/server/inventory/inventory';

const WORDS: [string, string[], number | undefined][] = [
  ['bare:2222', ['bare'], 2222],
  ['[2001:db8::2]:22', ['2001:db8::2'], 22],
  ['2001:db8::2', ['2001:db8::2'], undefined],
  ['qh', ['qh'], undefined],
  ['q h', ['q h'], undefined],
  ['sw[1:3]:2022', ['sw1', 'sw2', 'sw3'], 2022],
  ['sw[1:3]', ['sw1', 'sw2', 'sw3'], undefined],
  ['10:22', ['10'], 22],
  ['a:22', ['a'], 22],
  ['[10.0.0.1]:22', ['10.0.0.1'], 22],
  ['1.2.3.4:22', ['1.2.3.4'], 22],
  ['-bad:22', ['-bad:22'], undefined],
  ['bad-:22', ['bad-:22'], undefined],
  ['Bad_:22', ['Bad_:22'], undefined],
  ['_ok:22', ['_ok'], 22],
  ['a..b:22', ['a..b:22'], undefined],
  ['ä1:22', ['ä1'], 22],
  ['core 01:22', ['core 01:22'], undefined],
  ['core/1:22', ['core/1:22'], undefined],
  ['h:x:22', ['h:x:22'], undefined],
  ['[abc]:22', ['abc'], 22],
  ['*x:22', ['*x:22'], undefined],
  ['!n:22', ['!n:22'], undefined],
  ['x:', ['x:'], undefined],
  ['a,b:22', ['a,b:22'], undefined],
  ['a@b:22', ['a@b:22'], undefined],
  ['h:70000', ['h'], 70000],
  ['h2:0', ['h2'], undefined],
  ['h3:007', ['h3'], 7],
  [':22', [':22'], undefined],
  ['[db[1:2]]:22', ['db1', 'db2'], 22],
  ['db[1:2].x[a:b]:23', ['db1.xa', 'db1.xb', 'db2.xa', 'db2.xb'], 23],
  ['999.1.1.1:22', ['999.1.1.1'], 22],
  ['[::1]:22', ['::1'], 22],
  ['::ffff:192.0.2.3', ['::ffff:192.0.2.3'], undefined],
  ['1:2:3:4:5:6:7:8:9', ['1:2:3:4:5:6:7:8:9'], undefined],
  ['ab:cd', ['ab:cd'], undefined],
  ['ab:12', ['ab'], 12],
  ['abcd:ef01::1:22', ['abcd:ef01::1:22'], undefined],
  ['[a:5]:22', ['a'], 5],
  [
    '[1:3]sw[1:2]:22',
    ['1sw1:22', '1sw2:22', '2sw1:22', '2sw2:22', '3sw1:22', '3sw2:22'],
    undefined,
  ],
  ['[2001:db8::[1:3]]:22', ['2001:db8::1', '2001:db8::2', '2001:db8::3'], 22],
  ['[::ffff:192.0.2.3]:22', ['::ffff:192.0.2.3'], 22],
  ['a.:22', ['a.:22'], undefined],
  ['.a:22', ['.a:22'], undefined],
  ['sw[a:c:2]:22', ['swa', 'swc'], 22],
  ['sw[A:C]:22', ['swA', 'swB', 'swC'], 22],
  ['fw-01.example.com:830', ['fw-01.example.com'], 830],
  [
    'sw[01:10:2]-x.example.com:22',
    [
      'sw01-x.example.com',
      'sw03-x.example.com',
      'sw05-x.example.com',
      'sw07-x.example.com',
      'sw09-x.example.com',
    ],
    22,
  ],
  ['日本:22', ['日本'], 22],
  ['a_:22', ['a_:22'], undefined],
  ['a-_b:22', ['a-_b'], 22],
  ['[1:2:3:4:5:6:7:8]:22', ['1:2:3:4:5:6:7:8'], 22],
  ['[1::8]:22', ['1::8'], 22],
  ['[2001:DB8::2]:22', ['2001:DB8::2'], 22],
  ['[1.2.3.[1:4]]:22', ['1.2.3.1', '1.2.3.2', '1.2.3.3', '1.2.3.4'], 22],
  ['²:22', ['²'], 22],
  ['é:22', ['é'], 22],
  ['a\u0301:22', ['a\u0301:22'], undefined],
  ['[::]:9', ['::'], 9],
  ['²a:22', ['²a'], 22],
  ['localhost:22', ['localhost'], 22],
  ['127.0.0.1:2222', ['127.0.0.1'], 2222],
];
const TEXT = ['y', '0891', '1e3', '"10"', '12:30:99', '!!str 10', '0o17', '1:60', 'bare:2222', '='];
const NO_TEXT = [
  '10',
  '1.5',
  'yes',
  'on',
  '~',
  '2024-01-01',
  '12:30',
  '10:20:30',
  '010',
  '1.0e+3',
  '1_000',
  '0x1f',
  '0b1',
  '.inf',
  'null',
  '2024-01-01 10:00:00',
  '1.',
  '+5',
  '-3',
  'No',
  '190:20:30.15',
  '2222:22',
  '10.0',
];

const INI = [
  '[edge]',
  'bare:2222 site=lab # the first',
  '[2001:db8::2]:22',
  '"sw-09"#spare',
  'sw[1:2]:2022',
  '[10.0.0.1]:22',
  '[spare]',
  "'fw-01'",
  '[all:vars]',
  'note=x:22',
].join('\r\n');
const YAML = [
  'edge:',
  '  hosts:',
  '    bare:2222: { site: lab }',
  '    "[2001:db8::2]:22":',
  '    "sw-09":',
  '    sw[1:2]:2022:',
  '    10.0.0.1:22:',
  'spare:',
  '  hosts:',
  '    fw-01:',
  '',
].join('\n');
const EDGE = ['10.0.0.1', '2001:db8::2', 'bare', 'sw-09', 'sw1', 'sw2'];
const files = [
  ['hosts', INI],
  ['hosts.yml', YAML],
  [
    'hosts.json',
    JSON.stringify({
      edge: {
        hosts: Object.fromEntries(
          ['bare:2222', '[2001:db8::2]:22', 'sw-09', 'sw[1:2]:2022', '10.0.0.1:22'].map((h) => [
            h,
            {},
          ]),
        ),
      },
      spare: { hosts: { 'fw-01': {} } },
    }),
  ],
] as const;

describe('the names of an inventory', () => {
  it('are what Ansible makes of the words', () => {
    for (const [word, hosts, port] of WORDS) {
      const got = hostWord(word);
      expect([word, expandRange(got.name)?.slice(0, 12), got.port]).toEqual([word, hosts, port]);
    }
  });

  it.each(files)('are offered, shown and held to a scope under those (%s)', async (path, text) => {
    const fs = memoryFs({ [path]: text });
    const index = await namesIndex(fs, { inventory: path });
    expect(index.refused).toBeUndefined();
    expect(index.hosts).toEqual([...EDGE, 'fw-01'].sort());
    const { model } = await modelOfFs(fs, path);
    expect(model.hosts.map((h) => h.name).sort()).toEqual([...EDGE, 'fw-01'].sort());
    expect(model.problems).toEqual([]);
    // Each spelling is the device or none: no other name for one passes a check.
    const allowed = groupHosts(index.groups, 'edge') ?? [];
    expect(allowed).toEqual(EDGE);
    const field = { name: 'device', label: 'Device', group: 'edge' };
    for (const h of EDGE) expect(outsideGroup(field, h, allowed)).toBeUndefined();
    for (const h of ['bare:2222', '"sw-09"', 'fw-01', "'fw-01'", 'sw1:2022'])
      expect(outsideGroup(field, h, allowed)?.message).toContain('is not in edge');
    expect(hostsOf('bare, 2001:db8::2, edge', index)).toEqual({
      hosts: EDGE,
      unknown: [],
      patterns: [],
    });
  });

  it('are one for a host written both ways', async () => {
    const text = 'a:\n  hosts:\n    bare:\n    bare:2222:\nb:\n  hosts:\n    bare:2222:\n';
    const index = await namesIndex(memoryFs({ 'h.yml': text }), { inventory: 'h.yml' });
    expect(index.hosts).toEqual(['bare']);
    expect(groupHosts(index.groups, 'a')).toEqual(['bare']);
    expect(groupHosts(index.groups, 'b')).toEqual(['bare']);
  });

  it('take nothing from files that are no inventory', async () => {
    const vars = 'edge:\n  hosts:\n    a:22: 1\n    10: 2\n';
    const fs = memoryFs({ 'inv/h.yml': YAML, 'inv/group_vars/edge.yml': vars, 'x.yml': vars });
    const seen: string[] = [];
    const read = {
      ...fs,
      read: async (p: string) => {
        const text = await fs.read(p);
        if (text === vars) seen.push(p);
        return text;
      },
    };
    const index = await namesIndex(read, { inventory: 'inv' });
    expect(seen).toContain('inv/group_vars/edge.yml');
    expect(index.refused).toBeUndefined();
    expect(index.hosts).toEqual([...EDGE, 'fw-01'].sort());
  });

  it('give each host the credential its line names', async () => {
    const text = 'edge:\n  hosts:\n    bare:2222: { afs_credential: lab }\n    sw-01:\n';
    const { model } = await modelOfText(text);
    expect([...hostCredentials(model, text)]).toEqual([['bare', ['lab']]]);
    const now = text.replace(':2222', ':830');
    const then = { model: (await modelOfText(now)).model, text: now };
    expect(changedHosts({ model, text }, then, ['bare'])).toEqual({ address: ['bare'], other: [] });
  });
});

describe('a name YAML does not read as text', () => {
  const file = (key: string) => `all:\n  hosts:\n    a1:\n    ${key}:\n`;
  it('is a problem with its line, for a workspace inventory and a launch', async () => {
    for (const key of TEXT)
      expect([key, (await modelOfText(file(key))).data.problems]).toEqual([key, []]);
    for (const key of NO_TEXT) {
      const [problem] = (await modelOfText(file(key))).data.problems;
      expect([key, problem?.line]).toEqual([key, 3]);
      expect(problem?.message).toContain(`Write it in quotes: "${key}"`);
      const index = await namesIndex(inventoryFs(file(key)), { inventory: INVENTORY_FILE });
      expect(index.refused).toContain('line 4');
      expect((await modelOfText(file(`"${key}"`))).data.problems).toEqual([]);
    }
    expect((await modelOfText('10:\n  hosts:\n    a1:\n')).data.problems[0]?.message).toContain(
      'The group 10',
    );
  });
});

describe('a change of an inventory with such names', () => {
  const plan = async (path: string, text: string, ...ops: InventoryChangeOp[]) => {
    const data: InventoryData = await readInventory(
      memoryFs({ [path]: text, 'host_vars/bare.yml': 'x: 1\n' }),
      path,
    );
    const made = planNamed(data, ops);
    if ('error' in made) return { error: made.error, text: '', renames: [] };
    return { ...made, text: made.writes.find((w) => w.path === path)?.text ?? text };
  };
  it('a removed group takes no group inside it along, a moved host keeps its address (CR-D9, CR-D10)', async () => {
    // Refused with a designer that cannot do it, done right with one that can.
    const nested =
      'all:\n  children:\n    edge:\n      children:\n        lab:\n          hosts:\n            h01:\n';
    const gone = await plan('h.yml', nested, { op: 'remove_group', group: 'edge' });
    if ('error' in gone) expect(gone.error).toMatch(/also remove what is inside it: lab/);
    else expect(gone.text).toMatch(/lab:\n\s+hosts:\n\s+h01:/);
    const three =
      '[a]\nfw-01 ansible_host=192.0.2.1\n\n[b]\nfw-01 ansible_host=192.0.2.2\n\n[c]\nx\n';
    const moved = await plan('h.ini', three, {
      op: 'move_host',
      host: 'fw-01',
      from: 'a',
      to: 'c',
    });
    if ('error' in moved) expect(moved.error).toMatch(/ansible_host of fw-01 would change/);
    else expect(moved.text).toContain('192.0.2.2');
    const plain = await plan('h.ini', three, { op: 'move_host', host: 'x', from: 'c', to: 'a' });
    expect(plain.text).toContain('[a]\nfw-01 ansible_host=192.0.2.1\nx\n');
  });

  it('a moved group changes no address and goes not into itself (R6T1-5, R6T1-6)', async () => {
    // Refused with a designer that cannot do it, done right with one that can.
    const two =
      'all:\n  children:\n    site_a:\n      hosts:\n        fw-01:\n          ansible_host: 192.0.2.10\n    dmz:\n      hosts:\n        fw-01:\n          ansible_host: 192.0.2.99\n';
    const moved = await plan('h.yml', two, { op: 'move_group', group: 'site_a', to: 'dmz' });
    if ('error' in moved) expect(moved.error).toMatch(/ansible_host of fw-01 would change/);
    else expect(moved.text).not.toContain('192.0.2.10');
    const plain = await plan('h.yml', two.replace('.99', '.10'), {
      op: 'move_group',
      group: 'site_a',
      to: 'dmz',
    });
    expect('error' in plain).toBe(false);
    const data = await readInventory(
      memoryFs({
        'inv/10-a.yml': 'all:\n  children:\n    firewalls:\n      children:\n        site_a:\n',
        'inv/20-b': '[switches]\nsw-edge-01\n\n[site_a]\nap-7\n\n[switches:children]\nfirewalls\n',
      }),
      'inv',
    );
    const loop = planNamed(data, [{ op: 'move_group', group: 'switches', to: 'site_a' }]);
    expect('error' in loop && loop.error).toMatch(/a group cannot hold itself/);
  });

  it.each([files[0], files[1]])('keeps each word as it is written (%s)', async (path, text) => {
    const renamed = await plan(path, text, { op: 'rename_host', host: 'bare', to: 'core-01' });
    // A designer from 2.0.0-rc.11 on puts a YAML name with a colon in quotes.
    expect(renamed.text.replace('"core-01:2222"', 'core-01:2222')).toBe(
      text.replace('bare:2222', 'core-01:2222'),
    );
    expect(renamed.renames).toEqual([['host_vars/bare.yml', 'host_vars/core-01.yml']]);
    const six = await plan(path, text, {
      op: 'rename_host',
      host: '2001:db8::2',
      to: '2001:db8::9',
    });
    expect(six.text).toBe(text.replace('::2]', '::9]'));
    const removed = await plan(path, text, { op: 'remove_host', host: 'bare' });
    expect(removed.text).not.toContain('bare');
    for (const word of ['[2001:db8::2]:22', 'sw-09"', 'sw[1:2]:2022', '10.0.0.1'])
      expect(removed.text).toContain(word);
    const moved = await plan(path, text, {
      op: 'move_host',
      host: 'bare',
      from: 'edge',
      to: 'spare',
    });
    // As it was written, or with its port as the variable it is.
    expect(moved.text).toMatch(/bare:2222|bare ansible_port=2222|bare:\n +ansible_port: 2222/);
    const model = (await modelOfFs(memoryFs({ [path]: moved.text }), path)).model;
    expect(model.hosts.find((h) => h.name === 'bare')?.groups).toEqual(['spare']);
    const set = await plan(path, text, {
      op: 'set_var',
      host: 'bare',
      key: 'site',
      value: 'dc',
      where: 'inventory',
    });
    expect(set.text).toBe(text.replace('lab', 'dc'));
  });

  it('keeps the port, or is refused, where the words of one host differ and the change moves them', async () => {
    const text = '[a]\nbare:22\n[b]\nbare\n[c]\n';
    const op: InventoryChangeOp = { op: 'move_host', host: 'bare', from: 'a', to: 'c' };
    // Refused with a designer that cannot do it, done right with one that can: Ansible has port 22
    // for it before and after.
    const made = await plan('hosts', text, op);
    if ('error' in made) expect(made.error).toMatch(/more than one way/);
    else expect(made.text).toBe('[a]\n[b]\nbare\n[c]\nbare ansible_port=22\n');
    const renamed = await plan('hosts', text, { op: 'rename_host', host: 'bare', to: 'core' });
    expect(renamed.text).toBe('[a]\ncore:22\n[b]\ncore\n[c]\n');
  });

  it('leaves an inventory without such names to the designer as it is', async () => {
    const data = await readInventory(memoryFs({ hosts: '[a]\nsw-01 x=1\n' }), 'hosts');
    expect(asAnsible(data).texts[0]).toBe(data.texts[0]);
  });
});
