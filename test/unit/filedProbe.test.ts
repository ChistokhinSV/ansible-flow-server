import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { apartFromClient } from '../../src/server/runs/clientEnv';
import { FiledProbeClient } from '../../src/server/runs/probes';

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'afs-filed-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("a probe's values are in a file only while its container starts, each time it does (AFS-574)", async () => {
  // As the engine's client: it reads the file once, starts, then answers; "die" ends it.
  const script = join(dir, 'client.cjs');
  writeFileSync(
    script,
    `const args = process.argv.slice(2);
     const text = require('node:fs').readFileSync(args[args.indexOf('--env-file') + 1], 'utf8');
     console.log(JSON.stringify({ kind: 'ready', probe: '1', ansible_core: '2.20.0', python: '3', root: '/work' }));
     require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
       const { id, method } = JSON.parse(line);
       if (method === 'die') process.exit(1);
       console.log(JSON.stringify({ id, result: text }));
     });`,
  );
  const secrets = join(dir, 'secrets-tmp');
  const given = { DOCKER_HOST: 'tcp://192.0.2.66:2375' };
  const apart = await apartFromClient(
    [script, 'run', '-e', 'DOCKER_HOST'],
    { ...given },
    given,
    secrets,
  );
  const spec = { command: process.execPath, args: [], env: {} };
  const client = new FiledProbeClient(spec, apart, dir, '/work', () => undefined);
  const left = () => (existsSync(secrets) ? readdirSync(secrets) : []);
  try {
    await client.start();
    await expect.poll(left).toEqual([]);
    expect(await client.call('read')).toBe('DOCKER_HOST=tcp://192.0.2.66:2375\n');
    expect(left()).toEqual([]);
    // It ended by itself: the next call starts it again, with its values.
    await expect(client.call('die')).rejects.toThrow(/exited/);
    expect(await client.call('read')).toBe('DOCKER_HOST=tcp://192.0.2.66:2375\n');
    await expect.poll(left).toEqual([]);
  } finally {
    client.dispose();
  }
});
