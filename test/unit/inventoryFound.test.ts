// AFS-308: inventories that are not named hosts* or inventory*: a root lab.ini or a YAML
// inventory reads as one; a playbook, a tool's INI settings or a variables file does not.
import { describe, expect, it, vi } from 'vitest';
import { inventoryFor } from '../../src/server/awx/imports';
import { looksLikeInventory, rootInventories } from '../../src/server/inventory/found';

describe('a root file that reads as an inventory', () => {
  it('takes INI host lines and Ansible sections, not tool settings', () => {
    expect(looksLikeInventory('lab.ini', '[edge]\nsw-edge-01 ansible_host=192.0.2.21\n')).toBe(
      true,
    );
    expect(looksLikeInventory('lab.ini', 'fw-01:2222\n')).toBe(true);
    expect(looksLikeInventory('lab.ini', '[edge:children]\ncore\n')).toBe(true);
    expect(looksLikeInventory('tox.ini', '[tox]\nenvlist = py3\n\n[testenv]\ndeps =\n  x\n')).toBe(
      false,
    );
    expect(looksLikeInventory('empty.ini', '# nothing\n')).toBe(false);
  });

  it('takes YAML groups and inventory plugins, not playbooks or variables', () => {
    expect(looksLikeInventory('lab.yml', 'all:\n  children:\n    edge:\n      hosts:\n')).toBe(
      true,
    );
    expect(looksLikeInventory('lab.yml', 'core:\n  hosts:\n    fw-01:\n')).toBe(true);
    expect(looksLikeInventory('nb.yml', 'plugin: netbox.netbox.nb_inventory\n')).toBe(true);
    expect(looksLikeInventory('site.yml', '- hosts: all\n  tasks: []\n')).toBe(false);
    expect(looksLikeInventory('vars.yml', 'ntp_server: 192.0.2.1\n')).toBe(false);
    expect(looksLikeInventory('compose.yml', 'services:\n  web:\n    image: x\n')).toBe(false);
    expect(looksLikeInventory('bad.yml', 'a: [\n')).toBe(false);
  });

  it('prints no line of the file, whatever its tags', () => {
    const warned = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    const text = 'all:\n  vars:\n    ansible_password: !unsafe "Fict-Pass-1"\n';
    expect(looksLikeInventory('lab.yml', text)).toBe(true);
    expect(warned).not.toHaveBeenCalled();
    warned.mockRestore();
  });

  it('reads only root INI and YAML files', async () => {
    const files: Record<string, string> = {
      'lab.ini': '[edge]\nsw-edge-01\n',
      'site.yml': '- hosts: all\n',
      'roles/x/hosts.ini': '[edge]\nsw-edge-01\n',
      'README.md': 'sw-edge-01\n',
    };
    const read: string[] = [];
    const found = await rootInventories(Object.keys(files), async (p) => {
      read.push(p);
      return files[p];
    });
    expect(found).toEqual(['lab.ini']);
    expect(read.sort()).toEqual(['lab.ini', 'site.yml']);
  });
});

describe("AWX import's inventory suggestion", () => {
  it('says "the only inventory" only when it is, and else offers what configurations use', () => {
    expect(inventoryFor('Edge', ['inventory.ini', 'lab.ini'])).toEqual({ why: 'pick one' });
    expect(inventoryFor('Edge', ['inventory.ini', 'lab.ini'], undefined, ['lab.ini'])).toEqual({
      suggested: 'lab.ini',
      why: 'the operations use it',
    });
  });
});
