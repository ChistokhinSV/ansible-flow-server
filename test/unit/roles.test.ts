// AFD-351: the repository's own roles for the designer: a role with meta/argument_specs.yml is
// read as such (its options and required ones), so Binding lists them and About opens.
import { describe, expect, it } from 'vitest';
import type { TreeEntry } from '../../src/server/projects/git';
import { entryPoints, rolesOf } from '../../src/server/projects/roles';

const SPECS = `---
argument_specs:
  main:
    short_description: Push the baseline
    description:
      - Writes NTP and AAA.
      - Then saves.
    options:
      ntp_servers:
        type: list
        elements: str
        required: true
        description: NTP servers to set.
      backup_keep:
        type: int
        default: 3
        description: Backups kept.
`;

const files: Record<string, string> = {
  'roles/push_baseline/meta/argument_specs.yml': SPECS,
  'roles/push_baseline/tasks/main.yml': '- debug: msg=hi\n',
  'roles/push_baseline/tasks/ntp.yaml': '- debug: msg=ntp\n',
  'roles/netops_backup/tasks/main.yml': '- debug: msg=backup\n',
  'roles/empty/README.md': 'nothing here',
  'playbooks/site.yml': '- hosts: all\n',
};
const tree: TreeEntry[] = Object.entries(files).map(([path, text]) => ({
  path,
  mode: '100644',
  object: '0'.repeat(40),
  size: text.length,
}));
const read = async (p: string) => files[p];

describe('the repository roles (AFD-351)', () => {
  it('reads each role under roles/ with its task files and argument_specs', async () => {
    const roles = await rolesOf(tree, read);
    expect(roles.map((r) => r.name)).toEqual(['netops_backup', 'push_baseline']);
    const push = roles.find((r) => r.name === 'push_baseline');
    expect(push?.path).toBe('roles/push_baseline');
    expect(push?.tasks).toEqual(['main', 'ntp']);
    const main = push?.entry_points.main;
    expect(main?.short_description).toBe('Push the baseline');
    expect(main?.description).toBe('Writes NTP and AAA.\nThen saves.');
    expect(main?.options.ntp_servers).toMatchObject({
      type: 'list',
      required: true,
      elements: 'str',
    });
    expect(main?.options.backup_keep).toMatchObject({ type: 'int', default: 3 });
    // A role without argument_specs is a role still: free-form variables.
    expect(roles.find((r) => r.name === 'netops_backup')?.entry_points).toEqual({});
  });

  it('an argument_specs file that does not parse gives no entry points', () => {
    expect(entryPoints('argument_specs: [not closed')).toEqual({});
    expect(entryPoints('just: text')).toEqual({});
  });
});

// AFS-393: beside roles/, the roles of collections kept in the repository (by full name, with the
// collection's version) and the roles/ folder beside the flow, as the missing-role check finds them.
describe('collection roles and roles beside the flow (AFS-393)', () => {
  const more: Record<string, string> = {
    ...files,
    'collections/ansible_collections/acme/network/galaxy.yml': 'namespace: acme\nversion: 1.4.0\n',
    'collections/ansible_collections/acme/network/roles/baseline/tasks/main.yml': '- debug:\n',
    'collections/ansible_collections/acme/network/roles/baseline/meta/argument_specs.yml': SPECS,
    'collections/ansible_collections/acme/tools/MANIFEST.json':
      '{"collection_info": {"version": "0.3.1"}}',
    'collections/ansible_collections/acme/tools/roles/probe/tasks/main.yml': '- debug:\n',
    'flows/edge/roles/edge_check/tasks/main.yml': '- debug:\n',
    // The same name as a role of the top roles/: that one wins, as the run finds it first.
    'flows/edge/roles/netops_backup/tasks/main.yml': '- debug: msg=other\n',
    'flows/other/roles/elsewhere/tasks/main.yml': '- debug:\n',
  };
  const moreTree: TreeEntry[] = Object.entries(more).map(([path, text]) => ({
    path,
    mode: '100644',
    object: '0'.repeat(40),
    size: text.length,
  }));
  const readMore = async (p: string) => more[p];

  it('lists the roles of the flow folder and of the collections in the repository', async () => {
    const roles = await rolesOf(moreTree, readMore, 'flows/edge');
    expect(roles.map((r) => [r.name, r.path, r.collection, r.version])).toEqual([
      ['edge_check', 'flows/edge/roles/edge_check', undefined, undefined],
      ['netops_backup', 'roles/netops_backup', undefined, undefined],
      ['push_baseline', 'roles/push_baseline', undefined, undefined],
      [
        'acme.network.baseline',
        'collections/ansible_collections/acme/network/roles/baseline',
        'acme.network',
        '1.4.0',
      ],
      [
        'acme.tools.probe',
        'collections/ansible_collections/acme/tools/roles/probe',
        'acme.tools',
        '0.3.1',
      ],
    ]);
    const baseline = roles.find((r) => r.name === 'acme.network.baseline');
    expect(baseline?.entry_points.main?.options.ntp_servers).toMatchObject({ required: true });
  });

  it('without a flow folder, only the top roles/ and the collections', async () => {
    const names = (await rolesOf(moreTree, readMore)).map((r) => r.name);
    expect(names).not.toContain('edge_check');
    expect(names).not.toContain('elsewhere');
    expect(names).toContain('acme.tools.probe');
  });
});
