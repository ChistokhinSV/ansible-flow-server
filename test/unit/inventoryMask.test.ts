// AFS-488, AFS-486: secrets in inventory text. What the pages show is made from the YAML as it
// reads, not from its lines; a hidden value sent back goes to the host or group and name it was
// hidden at, or the save is refused. Every made-up secret has "leak" in it.

import { inventoryTool } from '@ansible-flow/core/ai/inventory';
import { readInventory } from '@ansible-flow/core/inventory/files';
import { memoryFs } from '@ansible-flow/core/inventory/memoryFs';
import { buildVarIndex } from '@ansible-flow/core/inventory/varIndex';
import { describe, expect, it } from 'vitest';
import { modelOfText, restoreMasked, shownText } from '../../src/server/inventories/store';
import { deepMasked, lineDiff, maskText, modelOfFs } from '../../src/server/inventory/inventory';
import { maskListed } from '../../src/server/inventory/mcp';
import { secretLooking } from '../../src/server/inventory/secretNames';
import { withoutSecrets } from '../../src/server/projects/vars';

const NAME = '(hidden: the name looks like a secret)';
const VALUE = '(hidden: a value in it looks like a secret)';

/** Hosts under one group, each with its variable lines. */
const hosts = (of: Record<string, string[]>) =>
  [
    'all:',
    '  children:',
    '    edge:',
    '      hosts:',
    ...Object.entries(of).flatMap(([h, vars]) => [
      `        ${h}:`,
      ...vars.map((v) => `          ${v}`),
    ]),
    '',
  ].join('\n');

describe('what the text of an inventory shows (AFS-488)', () => {
  it.each([
    'ansible_password',
    'ansible_pass',
    'ansible_ssh_pass',
    'ansible_ssh_password',
    'ansible_become_pass',
    'ansible_become_password',
    'ansible_enable_pass',
    'ansible_sudo_pass',
    'ansible_ssh_private_key',
    'ansible_ssh_private_key_file',
    'ansible_httpapi_pass',
    'ansible_httpapi_session_key',
    'ansible_paramiko_pass',
    'ansible_winrm_pass',
    'ansible_psrp_password',
    'ansible_ssh_passphrase',
    'ansible_libssh_password',
    'enable_secret',
    'snmp_community',
    'snmp_communities',
    'wifi_psk',
    'api_token',
    'dbPass',
    'ADMIN_PWD',
    'cred',
    'fw_credentials',
  ])('hides %s', async (name) => {
    const text = hosts({ 'fw-01': [`${name}: leak-1`], 'fw-02': [`cfg: {a: 1, ${name}: leak-2}`] });
    expect(shownText(text)).not.toContain('leak');
    expect(shownText(text)).toContain(`${name}: ${NAME}`);
    expect(maskText(text).join('\n')).not.toContain('leak');
    expect(maskText(`[edge]\nfw-01 ${name}=leak-3\n`).join('\n')).not.toContain('leak');
    expect(JSON.stringify((await modelOfText(text)).model)).not.toContain('leak');
  });

  it('shows names that are not secrets', () => {
    for (const name of ['afs_credential', 'ansible_host', 'bypass', 'bgp_community', 'passive'])
      expect(secretLooking(name), name).toBe(false);
    // A group or a host may be named anything.
    const text =
      'all:\n  children:\n    keystone:\n      hosts:\n        token-ring-01:\n          vlan: 10\n';
    expect(shownText(text)).toBe(text);
  });

  it('hides them in one-line maps, lists, anchors, multi-line values and comments', async () => {
    const text = hosts({
      'fw-01': [
        'login: {user: dana, ansible_password: "leak-flow"}',
        'users: [{name: dana, password: leak-list}, {name: omar, password: leak-list-2}]',
        'other: &pw leak-anchor',
        'ansible_password: *pw',
        'base: &creds {passwd: leak-merge}',
        'ansible_become_pass: "leak-one',
        '  leak-two"',
        'enable_secret: leak-plain',
        '  leak-continued',
        'secret_list:',
        '- leak-item',
        '? token',
        ': leak-explicit',
        'url: https://dana:leak-url@example.com/x',
        'ansible_ssh_common_args: -o ProxyCommand="sshpass -p leak-arg ssh jump.example.com"',
        'note: "login with password=leak-text"',
        "legacy: \"{'user': 'dana', 'pass': 'leak-literal'}\"",
        'cert: |',
        '  -----BEGIN RSA PRIVATE KEY-----',
        '  leak-pem',
        '  -----END RSA PRIVATE KEY-----',
        'motd: !vault |',
        '  $ANSIBLE_VAULT;1.1;AES256',
        '  6c65616b6c65616b',
        '# ansible_password: leak-comment',
        '# vault_password: |',
        '#   leak-comment-block',
        'vlan: 10 # was password: leak-tail',
      ],
    });
    for (const shown of [shownText(text), maskText(text).join('\n')]) {
      expect(shown).not.toContain('leak');
      expect(shown).not.toContain('6c65616b');
      expect(shown).toContain('user: dana');
      expect(shown).toContain('vlan: 10');
    }
    // The diff keeps the file's lines, so its line numbers are the file's.
    expect(maskText(text)).toHaveLength(text.split('\n').length - 1);
    expect(JSON.stringify(lineDiff(text, `${text}# end\n`))).not.toContain('leak');
    const { model } = await modelOfText(text);
    expect(JSON.stringify(model)).not.toContain('leak');
    expect(model.hosts[0]?.vars?.find((v) => v.key === 'vlan')?.value).toBe(10);
  });

  it('hides them in commands, headers, prose comments and pairs of a name and a value', async () => {
    const secret = [
      '# root password is: leak-prose',
      '# the enable secret of the core switches: leak-prose-2',
      'header: "Authorization: Bearer leak-bearer"',
      'call: curl -s -u admin:leak-curl https://api.example.com/x',
      'call_2: "curl --user=admin:leak-curl-2 https://api.example.com/x"',
      'dump: mysqldump -u root -pleak-mysql netbox',
      'extra: [{name: password, value: leak-pair}, {key: snmp_community, value: leak-key}]',
      'extra_text: \'{"name": "api_token", "value": "leak-json"}\'',
    ];
    const plain = [
      '# password policy, see the wiki',
      '# is: fine',
      'aaa: authorization exec default',
      'get: curl -u https://api.example.com/x',
      'pairs: [{name: ntp, value: 192.0.2.1}]',
      'afs_credential: fw-login',
    ];
    const text = hosts({ 'fw-01': [...secret, ...plain] });
    for (const shown of [shownText(text), maskText(text).join('\n')]) {
      expect(shown).not.toContain('leak');
      for (const line of plain) expect(shown).toContain(line);
    }
    expect(JSON.stringify((await modelOfText(text)).model)).not.toContain('leak');
    expect(deepMasked([{ name: 'password', value: 'leak' }])).toEqual({
      value: [{ name: 'password', value: NAME }],
      changed: true,
    });
    expect(shownText('#!/bin/sh\ncurl -u dana:leak https://api.example.com\n')).not.toContain(
      'leak',
    );
    // Under another name it is not the hidden one: it would be shown.
    const pair = hosts({ 'fw-01': ['a: {name: password, value: leak}'] });
    expect(restoreMasked(shownText(pair).replace('all:', '# x\nall:'), pair)).toContain('leak');
    expect(() => restoreMasked(shownText(pair).replace('password', 'motd'), pair)).toThrow(
      /hidden/,
    );
  });

  it('shows nothing of a text that does not read', () => {
    for (const text of [
      'all:\n  hosts:\n    fw-01: {ansible_password: "leak\n',
      'all:\n  hosts:\n    fw-01:\n      ansible_password: a: leak\n   x: leak\n',
      'a: leak\n---\nb: leak\n',
      '{password: leak}: x\n',
    ]) {
      expect(shownText(text), text).not.toContain('leak');
      expect(maskText(text, 'group_vars/all.yml').join('\n'), text).not.toContain('leak');
    }
    expect(maskText('[edge\nfw-01 ansible_password="leak\n').join('\n')).not.toContain('leak');
  });

  it('hides them in INI files, spaces round the = and unquoted values too', () => {
    const shown = maskText(
      [
        '[edge]',
        'fw-01 ansible_host=192.0.2.1 ansible_ssh_pass="leak one" vlan=10',
        'fw-02 ansible_password = leak',
        '# ansible_password=leak',
        '[edge:vars]',
        'ansible_become_pass = leak with spaces',
        "login={'user': 'dana', 'password': 'leak'}",
        'ntp=192.0.2.123',
      ].join('\n'),
      'inventories/hosts',
    ).join('\n');
    expect(shown).not.toContain('leak');
    expect(shown).toContain(`fw-01 ansible_host=192.0.2.1 ansible_ssh_pass=${NAME} vlan=10`);
    expect(shown).toContain('ntp=192.0.2.123');
  });

  it('hides them in the values the page, MCP and the messages give', async () => {
    expect(deepMasked({ ansible_ssh_pass: 'leak' })).toEqual({
      value: { ansible_ssh_pass: NAME },
      changed: true,
    });
    expect(deepMasked(['https://dana:leak@example.com']).value).toEqual([VALUE]);
    const listed = maskListed(
      [
        '  - ansible_become_pass = leak  (hosts.yml:4)',
        '  - db = "postgres://dana:leak@example.com/x"  (hosts.yml:5)',
        '  - big = {"user":"dana","pass":"leak…  (hosts.yml:6)',
        '  - site = "lab-a"  (hosts.yml:7)',
      ].join('\n'),
    );
    expect(listed).not.toContain('leak');
    expect(listed).toContain('site = "lab-a"');
    // A password written one level too high is named by Ansible's refusal.
    const high = 'all:\n  hosts:\n    ansible_password: leak\n';
    expect(JSON.stringify((await modelOfText(high)).model)).not.toContain('leak');
    expect(JSON.stringify((await modelOfText(high)).data.problems)).not.toContain('leak');
    expect(shownText(high)).not.toContain('leak');
  });
});

describe('a text saved back with its hidden values (AFS-486)', () => {
  const TWO = hosts({
    'fw-01': ['ansible_host: 192.0.2.1', 'ansible_password: leak-1'],
    'fw-02': ['ansible_host: 192.0.2.2', 'ansible_password: leak-2'],
  });
  const passwords = async (text: string) => {
    const { data } = await modelOfText(text);
    return Object.fromEntries(
      (data.entries as { type: string; name: string; key?: string; value?: unknown }[]).flatMap(
        (e) => (e.type === 'hostVar' || e.key === 'ansible_password' ? [[e.name, e.value]] : []),
      ),
    );
  };
  /** The value written at a path of the YAML. */
  const at = async (text: string, ...path: string[]) => {
    const { parse } = await import('yaml');
    return path.reduce((v, k) => (v as Record<string, unknown>)?.[k], parse(text) as unknown);
  };
  const pw = (text: string, host: string, group = 'edge') =>
    at(text, 'all', 'children', group, 'hosts', host, 'ansible_password');

  it('gives each host its own, however the hosts are ordered', async () => {
    void passwords;
    const shown = shownText(TWO);
    expect(shown).not.toContain('leak');
    const lines = shown.trimEnd().split('\n');
    // The two hosts swapped, and one more before them.
    const swapped = [
      ...lines.slice(0, 4),
      '        fw-00: {}',
      ...lines.slice(7),
      ...lines.slice(4, 7),
      '',
    ].join('\n');
    const back = restoreMasked(swapped, TWO);
    expect(await pw(back, 'fw-01')).toBe('leak-1');
    expect(await pw(back, 'fw-02')).toBe('leak-2');
  });

  it('gives the rest their own when a host before them is taken out', async () => {
    const lines = shownText(TWO).split('\n');
    const back = restoreMasked([...lines.slice(0, 4), ...lines.slice(7)].join('\n'), TWO);
    expect(await pw(back, 'fw-02')).toBe('leak-2');
    expect(back).not.toContain('leak-1');
  });

  it('refuses a hidden value on another host or name, saying which', () => {
    const shown = shownText(TWO);
    const at7 = { code: 'invalid', field: 'text' };
    expect(() => restoreMasked(shown.replace('fw-01:', 'fw-09:'), TWO)).toThrow(
      expect.objectContaining({
        ...at7,
        message: expect.stringMatching(/ansible_password.*fw-09/),
      }),
    );
    expect(() =>
      restoreMasked(shown.replace('ansible_password', 'ansible_become_pass'), TWO),
    ).toThrow(/ansible_become_pass.*fw-01/);
    // Not in a comment or a name either.
    expect(() =>
      restoreMasked(shown.replace('          ansible_password', '#         ansible_password'), TWO),
    ).toThrow(/hidden/);
  });

  it('follows a host to another group, but not when it had several values', async () => {
    const shown = shownText(TWO);
    const lines = shown.trimEnd().split('\n');
    const moved = [...lines, '    core:', '      hosts:', ...lines.slice(4, 7), ''];
    moved.splice(4, 3);
    const back = restoreMasked(moved.join('\n'), TWO);
    expect(await pw(back, 'fw-01', 'core')).toBe('leak-1');
    expect(await pw(back, 'fw-02')).toBe('leak-2');

    const twice = [
      'all:',
      '  children:',
      '    a:',
      '      hosts:',
      '        fw-01: {ansible_password: leak-a}',
      '    b:',
      '      hosts:',
      '        fw-01: {ansible_password: leak-b}',
      '',
    ].join('\n');
    expect(restoreMasked(`# edited\n${shownText(twice)}`, twice)).toBe(`# edited\n${twice}`);
    expect(() => restoreMasked(shownText(twice).replace('    b:', '    c:'), twice)).toThrow(
      /ansible_password.*fw-01/,
    );
  });

  it('keeps items of a list by what they are, not by their place', async () => {
    const users = (...of: string[]) => hosts({ 'fw-01': ['users:', ...of.map((u) => `- ${u}`)] });
    const old = users('{name: dana, password: leak-d}', '{name: omar, password: leak-o}');
    const shown = shownText(old);
    const lines = shown.split('\n');
    const without = lines.filter((l) => !l.includes('dana')).join('\n');
    const back = restoreMasked(without, old);
    expect(back).toContain('{name: omar, password: leak-o}');
    expect(back).not.toContain('leak-d');
    expect(() => restoreMasked(shown.replace('name: dana', 'name: lina'), old)).toThrow(
      /password.*fw-01/,
    );
    const same = users('{password: leak-1}', '{password: leak-2}', '{a: 1}');
    expect(() => restoreMasked(shownText(same).replace('{a: 1}', '{a: 2}'), same)).toThrow(
      /hidden/,
    );
  });

  it('puts back blocks, tags, anchors, comments and quotes as they were written', () => {
    const old = [
      '# old one: password=leak-c',
      'all:',
      '  vars:',
      '    ansible_become_pass: !vault | # note',
      '      $ANSIBLE_VAULT;1.1;AES256',
      '      6c65616b',
      '    api_token: &tok "leak # one"',
      '    other: *tok',
      '    enable_secret:',
      '      level: 15',
      '      value: |+',
      '        leak',
      '',
      '    snmp: {community: leak, port: 161} # password: leak-t',
      '    last: 1',
      '',
    ].join('\n');
    const shown = shownText(old);
    expect(shown).not.toContain('leak');
    expect(restoreMasked(shown, old)).toBe(old);
    expect(restoreMasked(shown.replace(/\n/g, '\r\n'), old)).toBe(old);
    expect(restoreMasked(shown.replace('last: 1', 'last: 2'), old)).toBe(
      old.replace('last: 1', 'last: 2'),
    );
    // Moved to another depth: the block goes along.
    const deeper = 'all:\n  children:\n    edge:\n      vars:\n';
    const again = restoreMasked(
      `${deeper}${shown
        .split('\n')
        .slice(3, 6)
        .map((l) => (l ? `    ${l}` : l))
        .join('\n')}\n`,
      old
        .replace('all:\n  vars:', 'all:\n  children:\n    edge:\n      vars:')
        .replace(/^ {4}(?=ansible_become|api_token|other|enable|snmp|last)/gm, '        ')
        .replace(/^ {6}(?=\$ANS|6c65|level|value)/gm, '          ')
        .replace(/^ {8}leak$/gm, '            leak'),
    );
    expect(again).toContain('          $ANSIBLE_VAULT;1.1;AES256');
  });

  it('works for a plugin configuration, and for a script by its lines', () => {
    const plugin = 'plugin: netbox.netbox.nb_inventory\ntoken: leak\ncompose:\n  a: b\n';
    const shown = shownText(plugin);
    expect(shown).not.toContain('leak');
    expect(restoreMasked(shown.replace('a: b', 'a: c'), plugin)).toBe(
      plugin.replace('a: b', 'a: c'),
    );
    const script = '#!/usr/bin/env python3\nTOKEN = "leak"\nprint("{}")\n';
    expect(shownText(script)).not.toContain('leak');
    expect(restoreMasked(`${shownText(script)}# end\n`, script)).toBe(`${script}# end\n`);
  });
});

describe('AFS-505: a broken line of an INI inventory', () => {
  const INI = [
    '[edge]',
    'fw-01 ansible_password leak-1 site=a',
    'fw-02 psk=leak-2 leak-3',
    'fw-03 site=a b',
    '[edge:vars]',
    'passphrase: leak-4',
    'api_token leak-5',
    'ntp 192.0.2.5',
    'site=north',
    '',
  ].join('\n');
  const file = 'inventory/hosts.ini';

  it('shows its secret neither as a name, nor in what Ansible refuses, nor over MCP', async () => {
    const { data, model } = await modelOfFs(memoryFs({ [file]: INI }), file);
    expect(JSON.stringify([data.problems, model])).not.toContain('leak');
    expect(data.problems.map((p) => p.line + 1)).toEqual([2, 3, 4, 6, 7, 8]);
    // A line with no secret is still quoted.
    expect(data.problems.at(-1)?.message).toBe('ntp 192.0.2.5: a variable is written name=value');
    expect(data.problems[2]?.message).toContain('"b" is not name=value');
    expect(model.groups.find((g) => g.name === 'edge')?.vars.map((v) => v.key)).toEqual([
      VALUE,
      VALUE,
      'ntp 192.0.2.5',
      'site',
    ]);

    const tool = await inventoryTool(
      {
        read: async () => ({
          data: await readInventory(memoryFs({ [file]: INI }), file),
          label: 'x',
        }),
        write: async () => undefined,
      } as never,
      { action: 'list', group: 'edge' },
    );
    expect(tool.text).toContain('leak-4');
    expect(maskListed(tool.text)).not.toMatch(/leak-[45]/);
  });

  it('is not in the variables the editor offers', async () => {
    const index = await buildVarIndex(memoryFs({ [file]: INI }), { inventory: file });
    expect(JSON.stringify(withoutSecrets(index))).not.toContain('leak');
  });
});
