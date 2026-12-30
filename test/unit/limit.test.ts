import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  limitWithoutController,
  runLimit,
  withController,
  withLimit,
} from '../../src/server/runs/limit';

const run = [
  'run',
  '--rm',
  '-e',
  'A=1',
  'afd-ee:2.19',
  'sh',
  '-c',
  "ansible-playbook -i 'inv.ini' 'site.yml'",
];

describe('the launch limit (AFS-130)', () => {
  it('goes to ansible-playbook as --limit, quoted', () => {
    const out = withLimit(run, 'sw-edge-02,web:&prod');
    expect(out.slice(0, -1)).toEqual(run.slice(0, -1));
    expect(out.at(-1)).toBe(
      "ansible-playbook -i 'inv.ini' 'site.yml' --limit 'sw-edge-02,web:&prod'",
    );
  });

  it('cannot break out of its quotes', () => {
    expect(withLimit(run, "a'; rm -rf /").at(-1)).toBe(`${run.at(-1)} --limit 'a'"'"'; rm -rf /'`);
  });

  it('changes nothing without a limit', () => {
    expect(withLimit(run, undefined)).toEqual(run);
    expect(withLimit(run, '  ')).toEqual(run);
  });

  it('refuses a command it cannot limit, rather than run on every host', () => {
    expect(() => withLimit(['run', 'img', 'ansible-playbook', 'x.yml'], 'h1')).toThrow();
  });
});

describe('the limit file of a run again of some hosts (AFS-240)', () => {
  it("is written in the run's folder and given as @file, in place of the old limit", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'afs-limit-'));
    try {
      expect(await runLimit('edge', undefined, dir)).toBe('edge');
      expect(await runLimit('edge', ['fw-a', '!odd'], dir)).toBe('@/afd-run/limit.txt');
      expect(readFileSync(join(dir, 'limit.txt'), 'utf8').split('\n')).toEqual([
        'fw-a',
        '~^\\!odd$',
        '',
      ]);
      expect(withLimit(run, '@/afd-run/limit.txt').at(-1)).toBe(
        `${run.at(-1)} --limit @/afd-run/limit.txt`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// AFS-444: a run with approvals carries its host sets in plays on localhost: its limit lets it in.
describe('the controller in the limit of a run with approvals', () => {
  it('is added to the limit file, once, and never as a device the file did not have', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'afs-limit-'));
    try {
      await runLimit(undefined, ['fw-01', 'sw-edge-01'], dir, { controller: true });
      expect(readFileSync(join(dir, 'limit.txt'), 'utf8')).toBe('fw-01\nsw-edge-01\nlocalhost\n');
      await runLimit(undefined, ['fw-01', 'localhost'], dir, { controller: true });
      expect(readFileSync(join(dir, 'limit.txt'), 'utf8')).toBe('fw-01\nlocalhost\n');
      await runLimit(undefined, ['fw-01'], dir);
      expect(readFileSync(join(dir, 'limit.txt'), 'utf8')).toBe('fw-01\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is added to a pattern, one that leaves devices out as well (AFS-571)', async () => {
    expect(await runLimit('fw-01,edge', undefined, '.', { controller: true })).toBe(
      'fw-01,edge,localhost',
    );
    expect(await runLimit('fw-01', undefined, '.')).toBe('fw-01');
    expect(withController('all,!fw-01')).toBe('all,!fw-01,localhost');
    expect(withController('edge:!fw-01')).toBe('edge,!fw-01,localhost');
    // Alone it means all but that one: another name beside it would take the all away.
    expect(withController('!fw-01')).toBe('all,!fw-01,localhost');
    expect(withController('fw-01,localhost')).toBe('fw-01,localhost');
    expect(withController(undefined)).toBeUndefined();
  });

  it('cannot stay in a limit that cuts down to others: said where the inventory tells it (AFS-571)', () => {
    const inventory = (hosts: string[]) => ({
      hosts,
      groups: { edge: { hosts, parents: [] }, lab: { hosts: ['fw-01'], parents: [] } },
    });
    const plain = inventory(['fw-01', 'fw-02']);
    const own = inventory(['fw-01', 'localhost']);
    const why = (limit: string, inv?: Parameters<typeof limitWithoutController>[1]) =>
      limitWithoutController(limit, inv);
    expect(why('edge:&lab', plain)).toBe(
      'The limit edge:&lab leaves out localhost (&lab), where this run passes its devices on to its approval: name the devices or groups it is for, with commas between them, and leave devices out with ! only',
    );
    expect(why('edge,&fw-*', plain)).toContain('&fw-*');
    expect(why('edge:!localhost', plain)).toContain('!localhost');
    expect(why('all,&lab', own)).toContain('&lab');
    for (const [limit, inv] of [
      ['edge:!fw-01', plain],
      ['fw-01,localhost', plain],
      // It may stay in here: Ansible is asked before the first step.
      ['fw-01,&edge', own],
      ['edge,&fw-*', own],
      ['edge:&lab', undefined],
      ['edge:&lab', { ...plain, dynamic: true }],
    ] as const)
      expect(why(limit, inv), limit).toBeUndefined();
  });
});
