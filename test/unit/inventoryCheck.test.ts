// AFS-569: which names a run is started for, and what its check said of them.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { addInventoryCheck, missingSaid, wantedNames } from '../../src/server/runs/inventoryCheck';

const inventory = {
  hosts: ['fw-01', 'fw-02', 'sw-01', 'core 01'],
  groups: {
    edge: { hosts: ['fw-01', 'fw-02'], parents: [] },
    empty: { hosts: [], parents: [] },
  },
};
const run = (targets: string[], more = {}) => ({ targets, ...more });

describe('the names a run is started for', () => {
  const wanted = (...args: Parameters<typeof wantedNames>) => wantedNames(...args);

  it('are those asked for; the hosts of a group are only what the server read (AFS-569)', () => {
    expect(wanted(run(['edge', 'ghost']), undefined, inventory)).toEqual({
      names: ['ghost', 'edge'],
      read: ['fw-01', 'fw-02'],
    });
    expect(wanted(run(['core 01', 'sw-*']), undefined, inventory)).toEqual({
      names: ['core 01'],
      read: ['sw-01'],
    });
    expect(wanted(run(['all']), undefined, inventory)).toEqual({
      names: [],
      read: [...inventory.hosts].sort(),
    });
    // Without an inventory of its own only the names are known: Ansible has the groups.
    expect(wanted(run(['edge', 'fw-01']), undefined).names).toEqual(['edge', 'fw-01']);
  });

  it('ask nothing for the controller, all, or a pattern of Ansible', () => {
    for (const target of ['localhost', 'edge:!fw-01'])
      expect(wanted(run([target]), undefined, inventory)).toEqual({ names: [], read: [] });
    expect(wanted(run(['all']), undefined)).toEqual({ names: [], read: [] });
  });

  it('are also those between the colons of a pattern, when the inventory lacks them (AFS-569)', () => {
    const names = (target: string) => wanted(run([target]), undefined, inventory).names;
    expect(names('fw-01:ghost')).toEqual(['ghost']);
    expect(names('edge:empty')).toEqual([]);
    expect(names('edge:!ghost')).toEqual([]);
    expect(names('fw-0[1:9]')).toEqual([]);
    // Among others Ansible takes such an item for one name, and ignores it.
    expect(wanted(run(['fw-01:fw-02', 'sw-01', '!fw-02']), undefined, inventory).names).toEqual([
      'fw-01:fw-02',
      'sw-01',
    ]);
    expect(wanted(run(['empty', 'edge']), undefined, inventory).names).toEqual(['empty', 'edge']);
  });

  it('are narrowed by the limit, whose own names count too', () => {
    expect(
      wanted(run(['edge', 'ghost'], { limit: 'fw-01,typo' }), undefined, inventory).names,
    ).toEqual(['edge', 'fw-01', 'typo']);
    // What such a limit leaves of a group only Ansible knows.
    expect(wanted(run(['edge'], { limit: 'edge:!fw-02' }), undefined, inventory)).toEqual({
      names: [],
      read: [],
    });
    // A device of a limit that no target has was not meant to run.
    expect(wanted(run(['edge'], { limit: 'fw-01,sw-01' }), undefined, inventory).names).toEqual([
      'edge',
      'fw-01',
    ]);
  });

  it('are the picked devices when a run is held to them, or run again for some', () => {
    expect(wanted(run(['all']), ['fw-01', 'localhost'], inventory).names).toEqual(['fw-01']);
    const relaunchOf = { id: 'r1', number: 1 } as never;
    expect(wanted(run(['fw-01', 'ghost'], { relaunchOf }), ['fw-01'], inventory)).toEqual({
      names: ['fw-01'],
      read: [],
    });
    // The limit file of a playbook launched on all: the server's reading, nobody's pick.
    expect(wanted(run(['all']), ['fw-01', 'Notes'], inventory, { named: false })).toEqual({
      names: [],
      read: ['fw-01', 'Notes'],
    });
    expect(wanted(run(['fw-01']), ['fw-01'], inventory, { named: false }).names).toEqual(['fw-01']);
  });
});

it('a name the run added itself is not missing at its end', () => {
  const said = (missing: string[], empty: string[] = []) =>
    JSON.stringify({ event: 'afs_inventory', missing, empty });
  const more = { empty: [], checked: true };
  const lines = [said(['new-vm', 'ghost'])];
  expect(missingSaid(lines.join('\n'))).toEqual({
    missing: ['new-vm', 'ghost'],
    added: [],
    ...more,
  });
  lines.push(said(['ghost']));
  expect(missingSaid(lines.join('\n'))).toEqual({ missing: ['ghost'], added: ['new-vm'], ...more });
  // AFS-571: what a designer's own check says is about the targets as they are, patterns too.
  const other = JSON.stringify({ event: 'inventory', missing: ['edge:!fw-01'] });
  expect(missingSaid([...lines, other].join('\n')).missing).toEqual(['ghost']);
  // AFS-569: nothing missing is an answer too; a line cut short is none.
  const none = { missing: [], added: [] };
  expect(missingSaid(said([], ['spare']))).toEqual({ ...none, empty: ['spare'], checked: true });
  expect(missingSaid('{"event":"afs_inventory","missi')).toEqual({
    ...none,
    empty: [],
    checked: false,
  });
});

it('puts its own check beside the one of a designer that has it: only a run that asks has that', async () => {
  const probe = await mkdtemp(join(tmpdir(), 'afs-probe-'));
  const plugins = join(probe, 'callback_plugins');
  try {
    await mkdir(plugins);
    await writeFile(join(plugins, 'afd_inventory.py'), 'CALLBACK_NEEDS_ENABLED = True\n');
    await addInventoryCheck(probe);
    expect(await readFile(join(plugins, 'afs_inventory.py'), 'utf8')).toContain(
      'CALLBACK_NEEDS_ENABLED = False',
    );
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
});
