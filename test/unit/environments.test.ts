// Execution environments (AFS-32), on both databases the server supports (PostgreSQL when
// AFS_TEST_POSTGRES_URL is set), with the container engine and the collection server played by
// the test: who may set one up; what a spec may hold (nothing that becomes a command); a build
// settles `latest` and ranges into a lock, writes a Dockerfile shaped like afd-ee, tags the image
// by its inputs and reads what it holds; an operation in the environment gets the newest
// good build's image; old images go; a registered image is pulled and read; a collection server
// out of reach fails a build that needs it; the ansible-builder file; delete refused while in use.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { createGrant } from '../../src/server/access/grants';
import { buildApp } from '../../src/server/app';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import type { Config } from '../../src/server/config';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { Environments, type Runner } from '../../src/server/environments/environments';
import type { Galaxy } from '../../src/server/environments/galaxy';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { type TestRepo, testRepo } from './helpers/repo';

const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const HELLO = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');
const root = mkdtempSync(join(tmpdir(), 'afs-env-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const postgres = process.env.AFS_TEST_POSTGRES_URL;
const databases: [string, Config['database'] | undefined][] = [
  ['SQLite', { kind: 'sqlite', file: ':memory:' }],
  ['PostgreSQL', postgres ? { kind: 'postgres', url: postgres } : undefined],
];

/** Galaxy as the test has it: newest first; `offline` makes it unreachable. */
const VERSIONS: Record<string, string[]> = {
  'cisco.ios': ['12.0.0-beta1', '11.7.0', '11.6.0', '10.2.0'],
  'ansible.netcommon': ['8.8.0', '8.7.1'],
};
let offline = false;
const galaxy: Galaxy = {
  async versions(name) {
    if (offline) throw new Error('fetch failed');
    return VERSIONS[name] ?? [];
  },
};

/** The engine as the test has it: what it was asked, and the Dockerfile each build got. */
const asked: string[][] = [];
const dockerfiles: string[] = [];
let failBuild = false;
/** Images a container still holds. */
const busy = new Set<string>();
const runner: Runner = async (_command, args, { log }) => {
  asked.push(args);
  if (args[0] === 'build') {
    dockerfiles.push(readFileSync(join(args.at(-1) as string, 'Dockerfile'), 'utf8'));
    log?.('Step 1/4 : FROM python\n');
    // As BuildKit says a pip install that found no such version (AFS-307).
    if (failBuild)
      log?.(
        [
          '#7 3.21 ERROR: Could not find a version that satisfies the requirement ansible-core==2.99.* (from versions: 2.18.1, 2.19.4)',
          '#7 3.22 ERROR: No matching distribution found for ansible-core==2.99.*',
          '#7 ERROR: process "/bin/sh -c pip install" did not complete successfully: exit code: 1',
          'ERROR: failed to solve: process "/bin/sh -c pip install" did not complete successfully: exit code: 1',
          '',
        ].join('\n'),
      );
    return { code: failBuild ? 1 : 0, stdout: '' };
  }
  if (args[0] === 'rmi' && busy.has(args[1] as string)) {
    log?.('Error response from daemon: conflict: image is being used by running container 0123\n');
    return { code: 1, stdout: '' };
  }
  if (args[0] === 'run')
    return {
      code: 0,
      stdout:
        '2.19.4\n{"/usr/share/ansible/collections/ansible_collections": {"cisco.ios": {"version": "11.7.0"}, "ansible.netcommon": {"version": "8.7.1"}}}\n',
    };
  return { code: 0, stdout: '' };
};

for (const [name, config] of databases) {
  describe.skipIf(!config)(`execution environments on ${name}`, () => {
    let database: Database;
    let app: FastifyInstance;
    let environments: Environments;
    let source: TestRepo;
    let configs: LaunchConfigs;
    let configId: string;
    let docsFile: string;
    const READ_IMAGE = 'registry.example.com/net/read:1';
    const tokens: Record<string, string> = {};
    const db = () => database.db;
    const call = (
      who: string,
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
      url: string,
      body?: object,
    ) =>
      app.inject({
        method,
        url: `/api/v2${url}`,
        headers: {
          authorization: `Bearer ${tokens[who]}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { payload: JSON.stringify(body) } : {}),
      });
    const build = async (id: string) => {
      const queued = await call('rita', 'POST', `/environments/${id}/builds`);
      expect(queued.statusCode).toBe(201);
      await environments.idle();
      return (await call('omar', 'GET', `/environments/${id}/builds`)).json()[0];
    };

    beforeAll(async () => {
      if (!config) return;
      database = openDatabase(config);
      await migrate(database.db as never);
      await emptyWorkspaces(db());
      await emptyPeople(db());
      const log = createLogger({ level: 'silent', format: 'json', write: () => undefined });
      const git = new Git({ reposDir: join(root, `repos-${name}`), allowLocal: true });
      const sync = new ProjectSync(db(), git, log);
      source = testRepo({ 'flows/hello.flow.yaml': HELLO });
      const ws = await createWorkspace(db(), { key: 'net', name: 'Network' });
      const project = (
        await createProject(
          db(),
          ws.id,
          { key: 'edge', name: 'Edge', gitUrl: source.dir, pollSeconds: 0 },
          true,
        )
      ).id;
      await sync.sync(project);
      configs = new LaunchConfigs(db(), git);
      configId = (
        await configs.create(project, {
          name: 'Hello',
          flowFile: 'flows/hello.flow.yaml',
          inputs: { devices: ['fw-edge-01'] },
        })
      ).id;
      for (const login of ['rita', 'omar'])
        await createUser(db(), { login, name: login, password: 'x'.repeat(12) });
      await createGrant(db(), ws.id, { user: 'rita', level: 'rw' }, 'test');
      await createGrant(db(), ws.id, { user: 'omar', level: 'operator' }, 'test');
      for (const u of await db().selectFrom('user_account').select(['id', 'login']).execute())
        tokens[u.login] = (await createToken(db(), u.id, { name: 't' })).token;
      environments = new Environments({
        db: db(),
        log,
        galaxy,
        dir: join(root, `env-${name}`),
        engine: 'docker',
        timeoutMs: 60_000,
        runner,
      });
      await environments.start();
      app = buildApp({
        log,
        database,
        instance: 'test',
        masterKey: key,
        runs: new RunQueue(db(), database.kind, key),
        projects: { git, sync, allowLocal: true },
        environments,
        // AFS-396: the module catalogs as the test has them: one image read, one being read.
        catalog: {
          get: (image) =>
            image === READ_IMAGE
              ? { state: 'ready', index: undefined as never, image }
              : { state: 'loading', image: image ?? '' },
          retry: () => undefined,
          docs: (image) =>
            image === READ_IMAGE
              ? [{ name: 'cisco.ios', version: '11.7.0', path: docsFile }]
              : undefined,
        },
      });
      docsFile = join(root, `cisco.ios-${name}.json`);
      writeFileSync(
        docsFile,
        JSON.stringify({ format: 1, collection: 'cisco.ios', version: '11.7.0', plugins: [] }),
      );
    });
    afterAll(async () => {
      await environments?.stop();
      await app?.close();
      await database?.close();
      source?.remove();
    });

    it('rw on the workspace sets one up; nothing in a spec becomes a command', async () => {
      const spec = { collections: [{ name: 'cisco.ios', version: 'latest' }] };
      expect(
        (
          await call('omar', 'POST', '/workspaces/net/environments', {
            name: 'net',
            kind: 'spec',
            spec,
          })
        ).statusCode,
      ).toBe(403);
      const refused = async (body: object) =>
        (
          await call('rita', 'POST', '/workspaces/net/environments', {
            name: 'net',
            kind: 'spec',
            ...body,
          })
        ).json();
      expect(
        await refused({ spec: { collections: [{ name: 'cisco.ios; rm -rf /', version: '1' }] } }),
      ).toMatchObject({ field: 'collections' });
      expect(await refused({ spec: { python: ['netaddr; curl evil.example'] } })).toMatchObject({
        field: 'python',
      });
      expect(await refused({ spec: { system: ['vim && id'] } })).toMatchObject({ field: 'system' });
      expect(await refused({ spec: { ansibleCore: 'latest' } })).toMatchObject({
        field: 'ansibleCore',
      });
      expect(await refused({ name: 'Net Tools', spec })).toMatchObject({ field: 'name' });

      const made = await call('rita', 'POST', '/workspaces/net/environments', {
        name: 'net-tools',
        kind: 'spec',
        keep: 1,
        spec: {
          ansibleCore: '2.19',
          collections: [
            { name: 'cisco.ios', version: 'latest' },
            { name: 'ansible.netcommon', version: '>=8.0.0,<8.8.0' },
          ],
          python: ['netaddr>=1.3'],
          system: ['iputils-ping'],
        },
      });
      expect(made.statusCode).toBe(201);
      expect(made.json()).toMatchObject({ name: 'net-tools', kind: 'spec', usedBy: 0 });
      expect(made.json().current).toBeUndefined();
      expect((await call('omar', 'GET', '/workspaces/net/environments')).json()).toHaveLength(1);
    });

    it('an operation in it waits for a build, then gets the newest good image', async () => {
      const env = (await call('omar', 'GET', '/workspaces/net/environments')).json()[0];
      // AFS-170: not picked while it has no image and no build going: refused at the field.
      const unbuilt = await call('rita', 'PATCH', `/operations/${configId}`, {
        environment: env.id,
      });
      expect(unbuilt.statusCode).toBe(400);
      expect(unbuilt.json()).toMatchObject({
        field: 'environment',
        message: expect.stringMatching(/no successful build yet: build it first/),
      });
      // One picked before that was refused, or whose builds failed since: the launch says why.
      await db()
        .updateTable('launch_config')
        .set({ environment_id: env.id })
        .where('id', '=', configId)
        .execute();
      // Kept as it is, it does not stop another change.
      expect((await configs.update(configId, { limit: 'fw-edge-01' })).environment).toBe(env.id);
      await configs.update(configId, { limit: null });
      const before = await call('rita', 'POST', `/operations/${configId}/check`, {});
      expect(before.statusCode).toBe(422);
      expect(before.json().problems[0]).toMatchObject({
        field: 'environment',
        message: expect.stringMatching(/no successful build/),
      });

      // AFS-170: while a build of it is going it may be picked: it will have an image.
      await configs.update(configId, { environment: null });
      expect((await call('rita', 'POST', `/environments/${env.id}/builds`)).statusCode).toBe(201);
      const picked = await call('rita', 'PATCH', `/operations/${configId}`, {
        environment: env.id,
      });
      expect(picked.statusCode).toBe(200);
      await environments.idle();
      const b = (await call('omar', 'GET', `/environments/${env.id}/builds`)).json()[0];
      expect(b.state).toBe('done');
      // Settled: latest is the newest stable, the range its newest match.
      expect(b.lock.collections).toEqual({ 'cisco.ios': '11.7.0', 'ansible.netcommon': '8.7.1' });
      expect(b.lock.ansibleCore).toBe('2.19.4');
      expect(b.image).toMatch(/^afs-ee\/net-net-tools:[0-9a-f]{16}$/);
      expect(b.catalog.collections['cisco.ios']).toBe('11.7.0');
      const file = dockerfiles.at(-1) as string;
      expect(file).toContain('pip install --no-cache-dir "ansible-core==2.19.*" "netaddr>=1.3"');
      expect(file).toContain('cisco.ios:==11.7.0 ansible.netcommon:==8.7.1');
      expect(file).toContain('iputils-ping');
      expect(file).toContain('useradd --create-home --uid 1000 ansible');
      const log = (await call('omar', 'GET', `/environments/${env.id}/builds/${b.id}/log`)).body;
      expect(log).toMatch(/cisco\.ios latest -> 11\.7\.0/);

      const check = await call('rita', 'POST', `/operations/${configId}/check`, {});
      expect(check.json().launch.eeImage).toBe(b.image);
      expect((await call('omar', 'GET', `/environments/${env.id}`)).json()).toMatchObject({
        current: b.image,
        usedBy: 1,
        // AFS-305: named, with its project, so it can be given another one before a delete.
        usedByOperations: [
          expect.objectContaining({ id: configId, projectKey: expect.any(String) }),
        ],
      });
    });

    it('a changed spec builds a new image; beyond keep the old one goes', async () => {
      const env = (await call('omar', 'GET', '/workspaces/net/environments')).json()[0];
      const first = env.current;
      await call('rita', 'PATCH', `/environments/${env.id}`, {
        spec: { ...env.spec, python: ['netaddr>=1.3', 'jmespath'] },
      });
      const b = await build(env.id);
      expect(b.image).not.toBe(first);
      expect(asked.some((a) => a[0] === 'rmi' && a[1] === first)).toBe(true);
      const all = (await call('omar', 'GET', `/environments/${env.id}/builds`)).json();
      expect(all[1]).toMatchObject({ pruned: true });
      expect(
        (await call('rita', 'POST', `/operations/${configId}/check`, {})).json().launch.eeImage,
      ).toBe(b.image);
    });

    it('installs from the collection server the versions came from, and from Galaxy by default', async () => {
      const env = (await call('omar', 'GET', '/workspaces/net/environments')).json()[0];
      const usual = (await build(env.id)).image;
      expect(dockerfiles.at(-1)).toContain('ansible-galaxy collection install --collections-path');
      galaxy.server = 'https://hub.example.com/api/galaxy/';
      try {
        const b = await build(env.id);
        expect(b.state).toBe('done');
        expect(dockerfiles.at(-1)).toContain(
          "ansible-galaxy collection install --server 'https://hub.example.com/api/galaxy/' --collections-path",
        );
        // Another server is another image: its collections may be others under the same versions.
        expect(b.image).not.toBe(usual);
        const yml = await call('omar', 'GET', `/environments/${env.id}/execution-environment.yml`);
        expect(parse(yml.body).dependencies.galaxy.collections).toContainEqual({
          name: 'cisco.ios',
          version: '11.7.0',
          source: 'https://hub.example.com/api/galaxy/',
        });
      } finally {
        delete galaxy.server;
        await build(env.id);
      }
    });

    it('fails what it cannot do, with why', async () => {
      const env = (await call('omar', 'GET', '/workspaces/net/environments')).json()[0];
      offline = true;
      const b = await build(env.id);
      offline = false;
      expect(b).toMatchObject({
        state: 'failed',
        error: expect.stringMatching(/Pin an exact version, or set AFS_GALAXY_URL/),
      });
      failBuild = true;
      const c = await build(env.id);
      failBuild = false;
      // AFS-307: why, in pip's words, not only "see its log".
      expect(c).toMatchObject({
        state: 'failed',
        error:
          'The build failed (exit 1): No matching distribution found for ansible-core==2.99.*. See its log for the rest',
      });
      // A failed build leaves the last good image in use.
      expect((await call('omar', 'GET', `/environments/${env.id}`)).json().current).toMatch(
        /^afs-ee\//,
      );
    });

    it('a registered image is pulled and read; the ansible-builder file; delete refused while in use', async () => {
      const made = (
        await call('rita', 'POST', '/workspaces/net/environments', {
          name: 'awx-default',
          kind: 'image',
          image: 'quay.io/ansible/awx-ee:24.6.1',
        })
      ).json();
      expect(made.current).toBe('quay.io/ansible/awx-ee:24.6.1');
      const b = await build(made.id);
      expect(asked.some((a) => a[0] === 'pull' && a[1] === 'quay.io/ansible/awx-ee:24.6.1')).toBe(
        true,
      );
      expect(b).toMatchObject({ state: 'done', catalog: { ansibleCore: '2.19.4' } });

      const env = (await call('omar', 'GET', '/workspaces/net/environments'))
        .json()
        .find((e: { name: string }) => e.name === 'net-tools');
      const yml = await call('omar', 'GET', `/environments/${env.id}/execution-environment.yml`);
      const doc = parse(yml.body);
      expect(doc).toMatchObject({
        version: 3,
        images: { base_image: { name: 'quay.io/centos/centos:stream9' } },
        dependencies: {
          ansible_core: { package_pip: 'ansible-core==2.19.4' },
          ansible_runner: { package_pip: 'ansible-runner' },
          python: ['netaddr>=1.3', 'jmespath'],
        },
      });
      expect(doc.dependencies.galaxy.collections).toContainEqual({
        name: 'cisco.ios',
        version: '11.7.0',
      });
      expect(yml.body).toMatch(/Debian packages in the environment: iputils-ping/);

      // The saved spec is what the file says, not the build's list: a collection added since is
      // there as written, one whose wish moved past the build is no longer pinned to it.
      await call('rita', 'PATCH', `/environments/${env.id}`, {
        spec: {
          ...env.spec,
          collections: [
            { name: 'cisco.ios', version: '>=12.0.0' },
            { name: 'fortinet.fortios', version: '>=2.4' },
          ],
        },
      });
      const after = parse(
        (await call('omar', 'GET', `/environments/${env.id}/execution-environment.yml`)).body,
      );
      expect(after.dependencies.galaxy.collections).toEqual(
        expect.arrayContaining([
          { name: 'cisco.ios', version: '>=12.0.0' },
          { name: 'fortinet.fortios', version: '>=2.4' },
        ]),
      );

      const refused = await call('rita', 'DELETE', `/environments/${env.id}`);
      expect(refused.statusCode).toBe(409);
      expect(refused.json().message).toMatch(/operation runs in it/);
      await configs.update(configId, { environment: null });
      const image = env.current;
      expect((await call('rita', 'DELETE', `/environments/${env.id}`)).statusCode).toBe(204);
      expect(asked.filter((a) => a[0] === 'rmi').map((a) => a[1])).toContain(image);
    });

    /** A run of the operation's flow in this image, which has not ended. */
    const runIn = async (image: string): Promise<{ id: string; number: number }> => {
      const run = (await call('rita', 'POST', `/operations/${configId}/launch`, {})).json();
      await db().updateTable('run').set({ ee_image: image }).where('id', '=', run.id).execute();
      return run;
    };
    const stop = async (run: { id: string }) =>
      expect((await call('rita', 'POST', `/runs/${run.id}/cancel`)).statusCode).toBe(202);
    const removed = (image: string) => asked.filter((a) => a[0] === 'rmi' && a[1] === image).length;
    const own = async (name: string): Promise<{ id: string; spec: object }> => {
      // The same tags as on the other database.
      asked.length = 0;
      return (
        await call('rita', 'POST', '/workspaces/net/environments', {
          name,
          kind: 'spec',
          keep: 1,
          spec: { python: ['netaddr'] },
        })
      ).json();
    };
    const rebuilt = async (env: { id: string; spec: object }, python: string[]) => {
      await call('rita', 'PATCH', `/environments/${env.id}`, { spec: { ...env.spec, python } });
      return (await build(env.id)).image as string;
    };

    it('an image a run still needs is kept, and goes once it has ended (AFS-571)', async () => {
      const env = await own('kept-for-a-run');
      const first = (await build(env.id)).image;
      const run = await runIn(first);
      await rebuilt(env, ['netaddr', 'paramiko']);
      expect(removed(first)).toBe(0);
      await stop(run);
      await environments.tidy();
      expect(removed(first)).toBe(1);
      await environments.tidy();
      expect(removed(first)).toBe(1);
    });

    it('is not deleted while a run needs its image, and says which (AFS-571)', async () => {
      const { id } = await own('for-a-run');
      const { image } = await build(id);
      const run = await runIn(image);
      const refused = await call('rita', 'DELETE', `/environments/${id}`);
      expect(refused.statusCode).toBe(409);
      expect(refused.json().message).toContain(`Run #${run.number} of`);
      await stop(run);
      // AFS-571: a container that is on its way out still holds it: it is removed later.
      busy.add(image);
      expect((await call('rita', 'DELETE', `/environments/${id}`)).statusCode).toBe(204);
      expect(removed(image)).toBe(1);
      busy.clear();
      await environments.tidy();
      expect(removed(image)).toBe(2);
      await environments.tidy();
      expect(removed(image)).toBe(2);
    });

    it('an old image that was in use when it was its turn is removed later (AFS-571)', async () => {
      const env = await own('in-use');
      const first = await rebuilt(env, ['netaddr', 'textfsm']);
      busy.add(first);
      await rebuilt(env, ['netaddr', 'ttp']);
      expect(removed(first)).toBe(1);
      busy.clear();
      await environments.tidy();
      expect(removed(first)).toBe(2);
    });

    it("AFS-163: an administrator picks the server's default image from an environment", async () => {
      const ada = await createUser(db(), {
        login: 'ada',
        name: 'Ada',
        password: 'x'.repeat(12),
        admin: true,
      });
      tokens.ada = (await createToken(db(), ada.id, { name: 't' })).token;
      const put = (who: string, environment: string | null) =>
        app.inject({
          method: 'PUT',
          url: '/api/v2/default-environment',
          headers: { authorization: `Bearer ${tokens[who]}`, 'content-type': 'application/json' },
          payload: JSON.stringify({ environment }),
        });
      // Nothing picked: AFS_EE_IMAGE (its default here).
      const AFS_EE = 'ghcr.io/ansible/community-ansible-dev-tools:latest';
      expect((await call('omar', 'GET', '/default-environment')).json()).toEqual({
        image: AFS_EE,
        configured: AFS_EE,
      });
      const awx = (await call('omar', 'GET', '/workspaces/net/environments'))
        .json()
        .find((e: { name: string }) => e.name === 'awx-default');
      expect((await put('rita', awx.id)).statusCode).toBe(403);
      expect((await put('ada', 'no-such-env')).statusCode).toBe(404);
      const picked = await put('ada', awx.id);
      expect(picked.statusCode).toBe(200);
      expect(picked.json()).toMatchObject({
        image: 'quay.io/ansible/awx-ee:24.6.1',
        environment: { id: awx.id, name: 'awx-default', workspaceKey: 'net' },
      });
      expect((await call('omar', 'GET', '/default-environment')).json().image).toBe(
        'quay.io/ansible/awx-ee:24.6.1',
      );
      // While it is the default, it is not deleted.
      const refused = await call('rita', 'DELETE', `/environments/${awx.id}`);
      expect(refused.statusCode).toBe(409);
      expect(refused.json().message).toMatch(/server's default image/);

      // A spec with no build yet: picked, but AFS_EE_IMAGE until it is built.
      const fresh = (
        await call('rita', 'POST', '/workspaces/net/environments', {
          name: 'team-default',
          kind: 'spec',
          spec: { collections: [{ name: 'cisco.ios', version: 'latest' }] },
        })
      ).json();
      const unbuilt = (await put('ada', fresh.id)).json();
      expect(unbuilt).toMatchObject({ image: AFS_EE, environment: { name: 'team-default' } });
      expect(unbuilt.why).toMatch(/no successful build/);
      const b = await build(fresh.id);
      const now = (await call('omar', 'GET', '/default-environment')).json();
      expect(now.image).toBe(b.image);
      expect(now.why).toBeUndefined();

      expect((await put('ada', null)).json()).toEqual({ image: AFS_EE, configured: AFS_EE });
      expect((await call('rita', 'DELETE', `/environments/${awx.id}`)).statusCode).toBe(204);
    });

    it('AFS-396: says whether another machine can pull the image, and serves the docs read from it', async () => {
      const make = async (body: object) =>
        (await call('rita', 'POST', '/workspaces/net/environments', body)).json() as {
          id: string;
        };
      // A registered image is pulled by its name; a build that is not pushed stays on the server.
      const registered = await make({ name: 'read-ee', kind: 'image', image: READ_IMAGE });
      const built = await make({
        name: 'built-ee',
        kind: 'spec',
        spec: { collections: [{ name: 'cisco.ios', version: '11.7.0' }], python: ['netaddr'] },
      });
      const of = async (id: string) => (await call('omar', 'GET', `/environments/${id}`)).json();
      expect((await of(registered.id)).pull).toEqual({ image: READ_IMAGE });
      expect((await of(built.id)).pull.why).toMatch(/no successful build/);
      await build(built.id);
      const after = await of(built.id);
      expect(after.pull.image).toBeUndefined();
      expect(after.pull.why).toMatch(/not pushed to a registry/);

      // Its docs: the collections, then each one's file as the designer's catalog reads it.
      const catalog = await call('omar', 'GET', `/environments/${registered.id}/catalog`);
      expect(catalog.json()).toEqual({
        state: 'ready',
        image: READ_IMAGE,
        collections: [{ name: 'cisco.ios', version: '11.7.0' }],
      });
      const docs = await call(
        'omar',
        'GET',
        `/environments/${registered.id}/catalog/collections/cisco.ios`,
      );
      expect(docs.statusCode).toBe(200);
      expect(docs.json()).toMatchObject({ collection: 'cisco.ios', version: '11.7.0' });
      expect(
        (await call('omar', 'GET', `/environments/${registered.id}/catalog/collections/no.such`))
          .statusCode,
      ).toBe(404);
      // Still being read: no docs yet. Someone outside the workspace sees none of it.
      expect((await call('omar', 'GET', `/environments/${built.id}/catalog`)).json()).toMatchObject(
        {
          state: 'loading',
        },
      );
      await createUser(db(), { login: 'eve', name: 'eve', password: 'x'.repeat(12) });
      const eve = await db()
        .selectFrom('user_account')
        .select('id')
        .where('login', '=', 'eve')
        .executeTakeFirstOrThrow();
      tokens.eve = (await createToken(db(), eve.id, { name: 't' })).token;
      expect((await call('eve', 'GET', `/environments/${registered.id}/catalog`)).statusCode).toBe(
        404,
      );
    });
  });
}
