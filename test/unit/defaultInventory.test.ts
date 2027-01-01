// AFS-601: a save in the inventory editor names the inventory in ansible.cfg when none is named
// there, and Settings (`makeDefault`) names another; nothing else of the file changes.
import { describe, expect, it } from 'vitest';
import { cfgNaming, inventoriesNamed } from '../../src/server/inventory/cfg';

describe('ansible.cfg that names an inventory', () => {
  const to = 'inventories/hosts.yml';
  it.each([
    ['no file', '', '[defaults]\ninventory = inventories/hosts.yml\n'],
    [
      'no such section',
      '[ssh_connection]\npipelining = true\n',
      '[defaults]\ninventory = inventories/hosts.yml\n\n[ssh_connection]\npipelining = true\n',
    ],
    [
      'other settings and comments',
      '# Ours\n[defaults]\nforks = 20\n\n[inventory]\nenable_plugins = yaml\n',
      '# Ours\n[defaults]\ninventory = inventories/hosts.yml\nforks = 20\n\n[inventory]\nenable_plugins = yaml\n',
    ],
    [
      'an empty value',
      '[defaults]\ninventory =\nforks = 5\n',
      '[defaults]\ninventory = inventories/hosts.yml\nforks = 5\n',
    ],
    [
      'a value over several lines, with Windows line ends',
      '[defaults]\r\ninventory = a.yml,\r\n  b.yml\r\nforks = 5\r\n',
      '[defaults]\r\ninventory = inventories/hosts.yml\r\nforks = 5\r\n',
    ],
    [
      'a comment behind the value',
      '[defaults]\ninventory: lab.yml ; the lab\n',
      '[defaults]\ninventory = inventories/hosts.yml ; the lab\n',
    ],
  ])('%s', (_what, before, after) => {
    expect(cfgNaming(before, to)).toBe(after);
  });

  it.each([
    ['below the key', '[defaults]\ninventory =\n    prod.yml\n'],
    ['with a capital', '[defaults]\nInventory = prod.yml\n'],
    ['for every section', '[DEFAULT]\ninventory = prod.yml\n[defaults]\nforks = 5\n'],
    ['indented', '[defaults]\n  forks = 5\n  inventory = prod.yml\n'],
    ['under an indented section', ' [defaults]\ninventory = prod.yml\n'],
  ])('AFS-605: is found %s, as Ansible finds it', (_what, text) => {
    expect(inventoriesNamed(text)).toEqual(['prod.yml']);
  });

  it('AFS-605: is not written where Ansible would read the settings otherwise', () => {
    for (const text of [
      '[defaults]\n  roles_path = shared/roles\n  any_errors_fatal = True\n',
      '[defaults]\n  inventory = prod.yml\n',
      ' [defaults]\nforks = 5\n',
      '[DEFAULT]\nroles_path = shared/roles\n',
      '[defaults]\nforks = 5\nforks = 6\n',
      '\uFEFF[defaults]\nforks = 5\n',
    ])
      expect(cfgNaming(text, to), text).toBeUndefined();
    // Behind a setting, an indented line is a part of that setting and stays one.
    expect(cfgNaming('[defaults]\nroles_path = a:\n  b\n', to)).toBe(
      `[defaults]\ninventory = ${to}\nroles_path = a:\n  b\n`,
    );
  });

  it('is not written for a path Ansible would read as something else', () => {
    for (const path of ['a,b.yml', '~/hosts.yml', '$HOME/hosts', 'lab ;1.yml'])
      expect(cfgNaming('', path), path).toBeUndefined();
  });
});
