// AFS-601: a save in the inventory editor names the inventory in ansible.cfg when none is named
// there, and Settings (`makeDefault`) names another; nothing else of the file changes.
import { describe, expect, it } from 'vitest';
import { cfgNaming } from '../../src/server/inventory/cfg';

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

  it('is not written for a path Ansible would read as something else', () => {
    for (const path of ['a,b.yml', '~/hosts.yml', '$HOME/hosts', 'lab ;1.yml'])
      expect(cfgNaming('', path), path).toBeUndefined();
  });
});
