import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runLimit, withController, withLimit } from '../../src/server/runs/limit';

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

  it('is added to a plain pattern, not to one with & or ! parts', async () => {
    expect(await runLimit('fw-01,edge', undefined, '.', { controller: true })).toBe(
      'fw-01,edge,localhost',
    );
    expect(await runLimit('fw-01', undefined, '.')).toBe('fw-01');
    expect(withController('web:&prod')).toBe('web:&prod');
    expect(withController('all,!fw-01')).toBe('all,!fw-01');
    expect(withController('fw-01,localhost')).toBe('fw-01,localhost');
    expect(withController(undefined)).toBeUndefined();
  });
});
