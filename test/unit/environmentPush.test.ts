// AFS-71: an environment pushes its good builds to a registry, with the container engine and the
// registry played by the test (no network, no Docker): a push records the pushed name and digest,
// and launches get that name; a refused push keeps the build good with the registry's answer, and
// launches keep the local image; the registry password goes to the engine on its input only and
// is in no output, log or record; the sign-in must be a registry credential for that host; pruning
// removes local copies only; a credential an environment pushes with is not deleted.
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { Environments, type Runner } from '../../src/server/environments/environments';
import { environmentImage } from '../../src/server/environments/image';
import { pushedName, registryProblem } from '../../src/server/environments/push';
import { createLogger } from '../../src/server/log';
import { createWorkspace } from '../../src/server/projects/store';
import {
  createCredential,
  credentialUses,
  deleteCredential,
  getCredential,
} from '../../src/server/secrets/credentials';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';

const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const PASSWORD = 'Wh1tfield-s3cret-pw';
const DIGEST = `sha256:${'ab12'.repeat(16)}`;
const root = mkdtempSync(join(tmpdir(), 'afs-push-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The engine and the registry as the test has them: what was asked, and what went on stdin. */
let asked: { args: string[]; input?: string }[] = [];
let registry: 'ok' | 'denied' | 'bad-login' = 'ok';
const runner: Runner = async (_command, args, { log, input }) => {
  asked.push({ args, ...(input !== undefined ? { input } : {}) });
  const verb = args[0] === '--config' ? args[2] : args[0];
  if (verb === 'run')
    return {
      code: 0,
      stdout: '2.19.4\n{"/usr/share/ansible/collections/ansible_collections": {}}\n',
    };
  if (verb === 'login') {
    if (registry === 'bad-login') {
      // A registry that repeats what it was given must not get it into the log.
      log?.(
        `Error response from daemon: Get "https://registry.example.com/v2/": unauthorized: ${input}\n`,
      );
      return { code: 1, stdout: '' };
    }
    log?.('Login Succeeded\n');
    return { code: 0, stdout: '' };
  }
  if (verb === 'push') {
    log?.('The push refers to repository [registry.example.com/net/net-edge]\n');
    if (registry === 'denied') {
      log?.('denied: requested access to the resource is denied\n');
      return { code: 1, stdout: '' };
    }
    log?.(`latest: digest: ${DIGEST} size: 1574\n`);
    return { code: 0, stdout: '' };
  }
  return { code: 0, stdout: '' };
};

describe('environment images pushed to a registry (AFS-71)', () => {
  let database: Database;
  let environments: Environments;
  let workspace: string;
  let signIn: string;
  const db = () => database.db;
  const by = { id: 'u-dana', login: 'dana' };
  const build = async (id: string) => {
    await environments.queue(id, by);
    await environments.idle();
    const [newest] = await environments.builds(id);
    if (!newest) throw new Error('no build');
    return newest;
  };
  const logs: string[] = [];

  beforeAll(async () => {
    database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    await migrate(database.db as never);
    workspace = (await createWorkspace(db(), { key: 'net', name: 'Network' })).id;
    signIn = (
      await createCredential(db(), key, workspace, {
        name: 'Edge registry',
        kind: 'registry',
        fields: { host: 'https://registry.example.com', username: 'dana.whitfield' },
        secret: { password: PASSWORD },
      })
    ).id;
    environments = new Environments({
      db: db(),
      log: createLogger({ level: 'info', format: 'json', write: (l) => logs.push(l) }),
      galaxy: { versions: async () => [] },
      dir: join(root, 'environments'),
      engine: 'docker',
      timeoutMs: 60_000,
      runner,
      key,
    });
    await environments.start();
  });
  afterAll(async () => {
    await environments?.stop();
    await database?.close();
  });
  beforeEach(() => {
    asked = [];
    registry = 'ok';
  });

  it('checks the registry and its sign-in when saved', async () => {
    expect(registryProblem('registry.example.com/net')).toBeUndefined();
    expect(registryProblem('registry.example.com:5000')).toBeUndefined();
    // AFS-360 (R1E5-9): a port out of range is refused, not saved.
    expect(registryProblem('registry.example.com:99999/net')).toMatch(/1 to 65535/);
    expect(registryProblem('registry.example.com:0')).toMatch(/1 to 65535/);
    expect(registryProblem('registry.example.com:65535')).toBeUndefined();
    expect(registryProblem('net')).toMatch(/host name/);
    expect(registryProblem('Registry.example.com/Net')).toMatch(/lower case/);
    expect(pushedName('registry.example.com/net', 'afs-ee/net-edge:abc')).toBe(
      'registry.example.com/net/net-edge:abc',
    );
    const other = await createCredential(db(), key, workspace, {
      name: 'Other registry',
      kind: 'registry',
      fields: { host: 'other.example.com', username: 'dana' },
      secret: { password: 'x' },
    });
    await expect(
      environments.create(
        workspace,
        {
          name: 'wrong-host',
          kind: 'spec',
          registry: 'registry.example.com/net',
          registryCredential: other.id,
        },
        'dana',
      ),
    ).rejects.toMatchObject({ field: 'registryCredential' });
    await expect(
      environments.create(
        workspace,
        {
          name: 'registered',
          kind: 'image',
          image: 'quay.example.com/ee:1',
          registry: 'registry.example.com/net',
        },
        'dana',
      ),
    ).rejects.toMatchObject({ field: 'registry' });
  });

  it('a good push records the name and digest, and launches get the pushed name', async () => {
    const env = await environments.create(
      workspace,
      {
        name: 'edge',
        kind: 'spec',
        registry: 'registry.example.com/net',
        registryCredential: signIn,
      },
      'dana',
    );
    const b = await build(env.id);
    expect(b.state).toBe('done');
    expect(b.image).toMatch(/^afs-ee\/net-edge:/);
    expect(b.pushedImage).toBe(pushedName('registry.example.com/net', b.image as string));
    expect(b.pushedDigest).toBe(DIGEST);
    expect(b.pushError).toBeUndefined();
    expect((await environments.get(env.id))?.current).toBe(b.pushedImage);
    expect((await environmentImage(db(), env.id)).image).toBe(b.pushedImage);
    expect((await environments.imageFor(env.id)).image).toBe(b.pushedImage);
    // Tagged, signed in with a folder of its own, pushed with it; the folder is gone after.
    const tag = asked.find((a) => a.args[0] === 'tag');
    expect(tag?.args).toEqual(['tag', b.image, b.pushedImage]);
    const login = asked.find((a) => a.args.includes('login'));
    expect(login?.args).toEqual([
      '--config',
      expect.stringContaining('registry'),
      'login',
      '--username',
      'dana.whitfield',
      '--password-stdin',
      'registry.example.com',
    ]);
    expect(login?.input).toBe(PASSWORD);
    const push = asked.find((a) => a.args.includes('push'));
    expect(push?.args.slice(2)).toEqual(['push', b.pushedImage]);
    expect(readdirSync(join(root, 'environments', 'builds', b.id))).not.toContain('registry');
    // The password went on the input only: never an argument, in the log, or the server's log.
    expect(asked.some((a) => a.args.some((arg) => arg.includes(PASSWORD)))).toBe(false);
    const text = environments.log(b.id);
    expect(text).toContain(`Pushed ${b.pushedImage} (${DIGEST})`);
    expect(text).not.toContain(PASSWORD);
    expect(logs.join('\n')).not.toContain(PASSWORD);
  });

  it('a refused push keeps the build good with the registry answer; launches keep the local image', async () => {
    const env = await environments.create(
      workspace,
      {
        name: 'core',
        kind: 'spec',
        registry: 'registry.example.com/net',
        registryCredential: signIn,
      },
      'dana',
    );
    registry = 'denied';
    const b = await build(env.id);
    expect(b.state).toBe('done');
    expect(b.pushedImage).toBeUndefined();
    expect(b.pushError).toBe(
      'The push to registry.example.com failed: denied: requested access to the resource is denied',
    );
    expect((await environmentImage(db(), env.id)).image).toBe(b.image);
    expect((await environments.get(env.id))?.current).toBe(b.image);
    expect(environments.log(b.id)).toContain('denied: requested access');
  });

  it('a sign-in that fails says so, with the password masked even where the registry echoes it', async () => {
    const env = await environments.create(
      workspace,
      {
        name: 'dc',
        kind: 'spec',
        registry: 'registry.example.com/net',
        registryCredential: signIn,
      },
      'dana',
    );
    registry = 'bad-login';
    const b = await build(env.id);
    expect(b.state).toBe('done');
    expect(b.pushError).toMatch(
      /^The push failed: signing in to registry.example.com as dana.whitfield failed: .*unauthorized: \*{8}$/,
    );
    expect(asked.some((a) => a.args.includes('push'))).toBe(false);
    expect(environments.log(b.id)).not.toContain(PASSWORD);
    expect(environments.log(b.id)).toContain('unauthorized: ********');
    expect(logs.join('\n')).not.toContain(PASSWORD);
  });

  it('pruning removes local copies only, and the credential is not deleted from under it', async () => {
    const env = await environments.create(
      workspace,
      {
        name: 'lab',
        kind: 'spec',
        keep: 1,
        registry: 'registry.example.com/net',
        registryCredential: signIn,
        spec: {
          baseImage: 'python:3.12-slim',
          ansibleCore: '2.19',
          collections: [],
          python: [],
          system: [],
        },
      },
      'dana',
    );
    const first = await build(env.id);
    await environments.update(env.id, {
      spec: {
        baseImage: 'python:3.12-slim',
        ansibleCore: '2.19',
        collections: [],
        python: ['netaddr'],
        system: [],
      },
    });
    asked = [];
    const second = await build(env.id);
    expect(second.image).not.toBe(first.image);
    const removed = asked.filter((a) => a.args[0] === 'rmi').map((a) => a.args[1]);
    expect(removed).toEqual([first.image, first.pushedImage]);
    // Nothing is asked of the registry to delete: only the engine's local tags go.
    expect(asked.filter((a) => a.args.includes('push') || a.args.includes('login'))).toHaveLength(
      2,
    );
    await expect(deleteCredential(db(), signIn)).rejects.toThrow(/pushes its images with it/);
    // AFS-360 (R1E5-1): and its Used by names that environment, as the refusal does.
    expect((await credentialUses(db(), workspace)).get(signIn)).toContainEqual({
      kind: 'environment',
      project: '',
      id: env.id,
      name: env.name,
    });
    expect((await getCredential(db(), signIn))?.usedBy).toBeGreaterThan(0);
  });
});
