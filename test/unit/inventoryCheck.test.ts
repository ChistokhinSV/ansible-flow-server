// R2T6-1: which names a run is started for, and what its check said of them.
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
  it('are its devices, those of its groups as the server read them, and what nobody has', () => {
    expect(wantedNames(run(['edge', 'ghost']), undefined, inventory)).toEqual([
      'ghost',
      'fw-01',
      'fw-02',
    ]);
    expect(wantedNames(run(['core 01', 'sw-*']), undefined, inventory)).toEqual([
      'core 01',
      'sw-01',
    ]);
    // Without an inventory of its own only the names are known: Ansible has the groups.
    expect(wantedNames(run(['edge', 'fw-01']), undefined)).toEqual(['edge', 'fw-01']);
  });

  it('ask nothing for an empty group, the controller, all, or a pattern of Ansible', () => {
    for (const target of ['empty', 'localhost', 'edge:!fw-01'])
      expect(wantedNames(run([target]), undefined, inventory)).toEqual([]);
    expect(wantedNames(run(['all']), undefined)).toEqual([]);
  });

  it('are narrowed by the limit, whose own names count too', () => {
    expect(
      wantedNames(run(['edge', 'ghost'], { limit: 'fw-01,typo' }), undefined, inventory),
    ).toEqual(['fw-01', 'typo']);
    // What such a limit leaves of a group only Ansible knows.
    expect(wantedNames(run(['edge'], { limit: 'edge:!fw-02' }), undefined, inventory)).toEqual([]);
  });

  it('are the picked devices only when a run is held to them, or run again for some', () => {
    expect(wantedNames(run(['all']), ['fw-01', 'localhost'], inventory)).toEqual(['fw-01']);
    const relaunchOf = { id: 'r1', number: 1 } as never;
    expect(wantedNames(run(['fw-01', 'ghost'], { relaunchOf }), ['fw-01'], inventory)).toEqual([
      'fw-01',
    ]);
  });
});

it('a name the run added itself is not missing at its end', () => {
  const said = (missing: string[]) => JSON.stringify({ event: 'inventory', missing });
  const lines = [said(['new-vm', 'ghost'])];
  expect(missingSaid(lines.join('\n'))).toEqual({ missing: ['new-vm', 'ghost'], added: [] });
  lines.push(said(['ghost']));
  expect(missingSaid(lines.join('\n'))).toEqual({ missing: ['ghost'], added: ['new-vm'] });
  expect(missingSaid('{"event":"inventory","missi')).toEqual({ missing: [], added: [] });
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
