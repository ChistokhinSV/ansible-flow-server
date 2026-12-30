// AFS-571: what a run does when its image does not say what the repository's Ansible config is.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createLogger } from '../../src/server/log';
import { pullMissing } from '../../src/server/runs/registry';
import { needsConfig, repositoryConfig } from '../../src/server/runs/repoConfig';

const root = mkdtempSync(join(tmpdir(), 'afs-repo-config-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const options = {
  engine: 'docker' as const,
  image: 'ee:1',
  root,
  probeDir: root,
  options: [],
  log: createLogger({ level: 'error', format: 'json', write: () => undefined }),
  name: 'afs-config-x',
};

describe("the repository's Ansible config", () => {
  it('is asked for again when a container did not answer, under another name', async () => {
    const names: string[] = [];
    const config = { enabled: ['audit'], paths: [] };
    const ask = async (o: { name: string }) => {
      names.push(o.name);
      if (names.length < 3) throw new Error('busy');
      return config;
    };
    await expect(repositoryConfig(options, ask, 1)).resolves.toBe(config);
    expect(new Set(names).size).toBe(3);
    const never = async () => {
      throw new Error('gone');
    };
    await expect(repositoryConfig(options, never, 1)).rejects.toThrow('gone');
  });

  it('is needed for what a run gets only through it', async () => {
    const put = (path: string, text = 'x\n') => {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    put('ansible.cfg', '[defaults]\nforks = 20\n# callbacks_enabled = audit\n');
    put('roles/requirements.yml');
    put('collections/requirements.yml');
    put('library/.gitkeep');
    put('inventory/group_vars/all.yml');
    expect(await needsConfig(root)).toEqual([]);
    put('ansible.cfg', '[defaults]\ncallback_plugins: ./audit\n');
    put('roles/base/tasks/main.yml');
    put('collections/ansible_collections/net/edge/galaxy.yml');
    put('library/set_vlan.py');
    expect(await needsConfig(root)).toEqual([
      'library/',
      'roles/',
      'collections/',
      'callback_plugins in ansible.cfg',
    ]);
  });

  it('is asked in an image that is there: a missing one is pulled first, by itself', async () => {
    const engine = (has: boolean, pull = 0) => {
      const asked: string[] = [];
      const cli = async (_: unknown, args: string[]) => {
        asked.push(args[0] as string);
        if (args[0] === 'pull') return { code: pull, said: 'Pulling\nno space left\n' };
        return { code: has ? 0 : 1, said: has ? `sha256:${'a'.repeat(64)}\n` : 'No such image' };
      };
      return { asked, cli };
    };
    const there = engine(true);
    expect(await pullMissing('docker', 'ee:1', undefined, there.cli)).toBeUndefined();
    expect(there.asked).toEqual(['image']);
    const missing = engine(false);
    expect(await pullMissing('docker', 'ee:1', undefined, missing.cli)).toBeUndefined();
    expect(missing.asked).toEqual(['image', 'pull']);
    expect(await pullMissing('docker', 'ee:1', undefined, engine(false, 1).cli)).toBe(
      'The image could not be pulled: no space left',
    );
  });
});
