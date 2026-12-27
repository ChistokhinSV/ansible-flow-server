// AFS-489: a dynamic inventory's answer, through real Ansible: what a run's Ansible reads from the
// kept file is what the source said, type for type. A YAML library cannot say this: Ansible reads
// an `!unsafe` text its own way. Needs a container engine and an image with ansible-core:
// AFS_TEST_STEP_IMAGE=afd-ee:2.19 npx vitest run test/unit/inventoryAnswerDocker.test.ts.
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { answerText } from '../../src/server/inventories/answer';
import { runInventory } from '../../src/server/inventories/credentials';
import { modelOfText } from '../../src/server/inventories/store';

const image = process.env.AFS_TEST_STEP_IMAGE;

/** Runs a command in the image with this file in its folder; nothing is mounted. */
function inImage(name: string, text: string, command: string): string {
  const r = spawnSync(
    process.env.AFS_ENGINE ?? 'docker',
    [
      'run',
      '--rm',
      '-i',
      '--network',
      'none',
      '--entrypoint',
      'sh',
      image as string,
      '-c',
      `mkdir /tmp/i && cd /tmp/i && cat > ${name} && chmod ${name.endsWith('.sh') ? 755 : 600} ${name} && ${command}`,
    ],
    { input: text, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
  );
  if (r.status !== 0) throw new Error(`${command}: ${r.stderr}${r.stdout}`);
  return r.stdout;
}

const TEXTS = [
  'no',
  'on',
  'Yes',
  'n',
  '0600',
  '0123',
  '12:30',
  '12:30:45',
  '10:20:30:40:50:10',
  '1_000',
  '1.10',
  '1e3',
  '0x1F',
  '5',
  '-1',
  '.inf',
  '.nan',
  '',
  ' ',
  '~',
  'null',
  '2026-12-25',
  '=',
  '<<',
  '!vault x',
  'a: b # c',
  '# note',
  '{a',
  '{"__ansible_unsafe": "x"}',
  'two\nlines\n',
  `"quoted" and \\slash`,
  `a${String.fromCharCode(0x2028)}b${String.fromCharCode(0x85)}c${String.fromCodePoint(0x1f4a1)}`,
  "{{ lookup('pipe', 'id') }}",
];
const unsafe = (v: string) => ({ __ansible_unsafe: v });
const NUMBERS =
  '"long": 12345678901234567890123, "neg": -9007199254740993, "f": 1.0, "small": 1e-05, "big": 1e+22, "pi": 3.141592653589793';

/** The source: an inventory script, as `netbox.netbox.nb_inventory` it marks its texts unsafe. */
const vars = JSON.stringify({
  ansible_host: unsafe('192.0.2.10'),
  marked: TEXTS.map(unsafe),
  plain: TEXTS.filter((t) => !t.includes('{{')),
  nested: { on: { no: unsafe('no'), '0600': [unsafe('0600'), { '=': unsafe('=') }] }, '': 'no' },
  '=': 'equals',
  '<<': 'merge',
  yes: true,
  off: false,
  nothing: null,
  none: [],
  empty: {},
  serial: 5,
}).replace(/}$/, `, ${NUMBERS}}`);
const SOURCE = `{"_meta": {"hostvars": {"fw-01": ${vars}, "no": {"a": 1}, "0600": {}}},
  "all": {"children": ["on", "sites", "ungrouped"]},
  "on": {"hosts": ["0600", "no"], "vars": {"country": {"__ansible_unsafe": "no"}, "mode": "0600"}},
  "sites": {"children": ["branch", "on"], "vars": {"ntp": "192.0.2.1"}},
  "branch": {"hosts": ["fw-01"]}}`;
const SCRIPT = `#!/bin/sh\necho ${Buffer.from(SOURCE).toString('base64')} | base64 -d\n`;
const LIST = 'ansible-inventory --list --export -i';

describe.skipIf(!image)('a dynamic inventory answer read by Ansible itself', () => {
  it('is what the source said, type for type, with its unsafe marks', { timeout: 180_000 }, () => {
    const listed = inImage('source.sh', SCRIPT, `${LIST} source.sh`);
    const { text } = answerText(listed);
    const kept = inImage('inventory.yml', text, `${LIST} inventory.yml`);
    expect(JSON.parse(kept)).toEqual(JSON.parse(listed));
    // Numbers as they are written too: JavaScript would round the long ones.
    expect(answerText(kept).text).toBe(text);
    expect(text).toContain('"long": 12345678901234567890123');
    expect(JSON.parse(kept)._meta.hostvars['fw-01']).toEqual(JSON.parse(vars));
  });

  it('stays so in a run that writes named credentials into it, and is never rendered', {
    timeout: 180_000,
  }, async () => {
    const { text } = answerText(
      SOURCE.replace('"ansible_host"', '"afs_credential": "fw-login", "ansible_host"'),
    );
    const run = await runInventory(
      modelOfText,
      text,
      [
        {
          id: 'c1',
          name: 'fw-login',
          kind: 'login',
          fields: { username: 'netops' },
          secret: { password: '0600' },
        } as never,
      ],
      { vars: { ansible_password: 'no' } },
      '/tmp/none',
      '/tmp/none',
      undefined,
    );
    const kept = JSON.parse(inImage('inventory.yml', run?.text as string, `${LIST} inventory.yml`));
    expect(kept._meta.hostvars['fw-01']).toEqual({
      ...JSON.parse(vars),
      ansible_user: 'netops',
      ansible_password: '0600',
    });
    expect(kept.all.vars).toEqual({ ansible_password: 'no' });
    const said = inImage(
      'inventory.yml',
      run?.text as string,
      `ANSIBLE_STDOUT_CALLBACK=default ansible -i inventory.yml fw-01 -m debug -a "msg='{{ marked | to_json | b64encode }}@@'"`,
    );
    const seen = /"msg": "(.*?)@@"/.exec(said)?.[1] ?? '';
    expect(JSON.parse(Buffer.from(seen, 'base64').toString('utf8'))).toEqual(TEXTS);
  });

  it('AFS-498: a password with braces reaches Ansible as it is, from YAML and from an answer', {
    timeout: 180_000,
  }, async () => {
    const braces = 'a{{ 7 * 7 }}b{% c';
    const login = (name: string, password: string) =>
      ({
        id: name,
        name,
        kind: 'login',
        fields: { username: 'netops' },
        secret: { password },
      }) as never;
    const texts = [
      'all:\n  hosts:\n    fw-01:\n      afs_credential: braces\n    sw-edge-01:\n      afs_credential: digits\n    sw-edge-02:\n',
      answerText(
        '{"_meta": {"hostvars": {"fw-01": {"afs_credential": "braces"}, "sw-edge-01": {"afs_credential": "digits"}, "sw-edge-02": {}}}, "all": {"children": ["ungrouped"]}}',
      ).text,
    ];
    for (const text of texts) {
      const run = await runInventory(
        modelOfText,
        text,
        [login('braces', braces), login('digits', '0600')],
        { vars: { ansible_password: `op-${braces}` } },
        '/tmp/none',
        '/tmp/none',
        undefined,
      );
      const said = inImage(
        'inventory.yml',
        run?.text as string,
        `ANSIBLE_STDOUT_CALLBACK=default ansible -i inventory.yml all -c local -m debug -a "msg='@{{ inventory_hostname }}={{ ansible_password | b64encode }}@'"`,
      );
      const seen = Object.fromEntries(
        [...said.matchAll(/@([\w-]+)=([\w+/=]*)@/g)].map((m) => [
          m[1],
          Buffer.from(m[2] ?? '', 'base64').toString('utf8'),
        ]),
      );
      expect(seen).toEqual({ 'fw-01': braces, 'sw-edge-01': '0600', 'sw-edge-02': `op-${braces}` });
    }
  });
});
