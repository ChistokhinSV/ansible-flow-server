// Operations and what a launch would run. The project is a real repository in a
// folder of this machine; the rules run on both databases the server supports (PostgreSQL when
// AFS_TEST_POSTGRES_URL is set).

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { engineFor } from '@ansible-flow/core/engine/engines';
import { parseFlow } from '@ansible-flow/core/flow/document';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import type { LaunchField } from '@ansible-flow/core/run/launch';
import { parseInput } from '@ansible-flow/core/run/launch';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { listAudit } from '../../src/server/audit/store';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import type { Config } from '../../src/server/config';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { approvalProblem, cannotWait } from '../../src/server/launch/approvalPlaces';
import { LaunchConfigs, LaunchError } from '../../src/server/launch/configs';
import { FactsCache } from '../../src/server/launch/factsCache';
import { wholeLimit } from '../../src/server/launch/hostNames';
import {
  approvalsOf,
  markTargets,
  prepareLaunch,
  readHostLists,
  STEPS_SHOWN,
  stepsOf,
  withoutSecrets,
} from '../../src/server/launch/prepare';
import type { InventoryReader } from '../../src/server/launch/routes';
import { losesSpaces } from '../../src/server/launch/values';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import {
  createProject,
  createWorkspace,
  deleteProject,
  type Project,
} from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { withController } from '../../src/server/runs/limit';
import { namedTargets } from '../../src/server/runs/probes';
import { wholeNames } from '../../src/server/runs/startPattern';
import {
  createCredential,
  deleteCredential,
  getCredential,
} from '../../src/server/secrets/credentials';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { grant } from './helpers/grant';
import { type TestRepo, testRepo } from './helpers/repo';

const PASSWORD = 'correct horse battery staple';
const fixture = (name: string) => readFileSync(join(__dirname, '../fixtures', name), 'utf8');
// The smallest flow, with two more inputs: a number, and one whose name looks like a secret.
const PING = fixture('hello.flow.yaml').replace(
  '    devices:',
  '    api_password:\n      type: string\n    retries:\n      type: integer\n      default: 1\n    devices:',
);
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const root = mkdtempSync(join(tmpdir(), 'afs-launch-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const postgres = process.env.AFS_TEST_POSTGRES_URL;
const databases: [string, Config['database'] | undefined][] = [
  ['SQLite', { kind: 'sqlite', file: ':memory:' }],
  ['PostgreSQL', postgres ? { kind: 'postgres', url: postgres } : undefined],
];

for (const [name, config] of databases) {
  describe.skipIf(!config)(`operations on ${name}`, () => {
    let database: Database;
    let app: FastifyInstance;
    let git: Git;
    let sync: ProjectSync;
    let source: TestRepo;
    let project: Project;
    let configs: LaunchConfigs;
    let first: string;
    let workspace: string;
    let ssh: string;
    let vault: string;
    let token: string;
    let admin: string;
    let member: string;
    let readOnly: string;
    const db = () => database.db;
    const deps = () => ({ db: db(), git, sync });
    const asked: Parameters<InventoryReader>[0][] = [];

    beforeAll(async () => {
      if (!config) return;
      database = openDatabase(config);
      await migrate(database.db as never);
      await emptyWorkspaces(db());
      await emptyPeople(db());
      source = testRepo({
        'ping.flow.yaml': PING,
        'flows/firewall-upgrade.flow.yaml': fixture('firewall-upgrade.flow.yaml'),
        'broken.flow.yaml': 'flow: [this is not\n',
        'inventory/prod/hosts.yaml': 'all:\n  hosts:\n    fw-edge-01: {}\n',
        // AFS-569: Ansible stops at the semicolon, before the group's variables.
        'inventory/half.ini':
          '[web]\nfw-edge-01\nfw-edge-02 ansible_host=192.0.2.2 ; spare\n\n[web:vars]\nchange=safe\n',
        'README.md': 'Flows\n',
      });
      const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
      git = new Git({ reposDir: join(root, `repos-${name}`), allowLocal: true });
      sync = new ProjectSync(db(), git, log);
      app = buildApp({
        log,
        database,
        instance: 'test',
        masterKey: key,
        projects: { git, sync, allowLocal: true },
        // AFS-67: the inventory as a probe in the image would read it, played by the test.
        inventory: async (q) => {
          asked.push(q);
          const targets = (q.inputs.devices as string[] | undefined) ?? [];
          const known: string[] = targets.filter((t) => t === 'fw-edge-01');
          return {
            ...(targets.length === 0
              ? { factsError: 'No target hosts: the targets input is empty' }
              : {
                  facts: {
                    sources: [q.inventory ?? 'ansible.cfg'],
                    count: known.length,
                    hosts: known,
                    unknown: targets.filter((t) => !known.includes(t)),
                    uses: [],
                    prod: [],
                    vault: false,
                    environment: `${q.image ?? 'default'} (docker)`,
                  },
                }),
            ...(q.groups
              ? { groups: ['edge'], groupHosts: { edge: { count: 1, hosts: known } } }
              : {}),
            environment: `${q.image ?? 'default'} (docker)`,
          };
        },
      });
      configs = new LaunchConfigs(db(), git);
      workspace = (await createWorkspace(db(), { key: 'net', name: 'Network' })).id;
      const made = await createProject(
        db(),
        workspace,
        { key: 'core', name: 'Core', gitUrl: source.dir, pollSeconds: 0 },
        true,
      );
      project = (await sync.sync(made.id)) as Project;
      first = project.commit as string;
      const credential = (
        kind: 'ssh_key' | 'vault' | 'git_token',
        secret: Record<string, string>,
      ) => createCredential(db(), key, workspace, { name: kind, kind, secret }).then((c) => c.id);
      ssh = await credential('ssh_key', {
        privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${'QUFB'.repeat(12)}\n-----END OPENSSH PRIVATE KEY-----`,
      });
      vault = await credential('vault', { password: 'p' });
      token = await credential('git_token', { token: 't' });

      const signIn = async (login: string, isAdmin: boolean) => {
        const user = await createUser(db(), {
          login,
          name: login,
          password: PASSWORD,
          admin: isAdmin,
        });
        const reply = await app.inject({
          method: 'POST',
          url: '/api/v2/session',
          payload: { login, password: PASSWORD },
        });
        return {
          id: user.id,
          cookie:
            /afs_session=[^;]*/.exec([reply.headers['set-cookie']].flat().join(';'))?.[0] ?? '',
        };
      };
      const dana = await signIn('dana', true);
      admin = dana.cookie;
      member = (await signIn('omar', false)).cookie;
      await grant(db(), 'net', 'omar');
      readOnly = (await createToken(db(), dana.id, { name: 'ro', readOnly: true })).token;
    });
    afterAll(async () => {
      await sync?.stop();
      await app?.close();
      await database?.close();
      source?.remove();
    });
    const refused = (run: () => Promise<unknown>) =>
      run().then(
        () => 'done',
        (e) =>
          e instanceof LaunchError ? `${e.code}/${e.field ?? '-'}: ${e.message}` : `other: ${e}`,
      );

    it('names a flow and what a run of it needs', async () => {
      const made = await configs.create(project.id, {
        name: ' Nightly check ',
        description: 'Every edge firewall',
        flowFile: 'ping.flow.yaml',
        inventory: 'inventory/prod',
        eeImage: 'registry.example.net/ee/network:2.19',
        mode: 'check',
        limit: 'edge',
        inputs: { devices: ['fw-edge-01', 'fw-edge-02'], retries: 3 },
        credentials: [ssh, vault],
      });
      expect(made).toMatchObject({
        project: project.id,
        name: 'Nightly check',
        flowFile: 'ping.flow.yaml',
        inventory: 'inventory/prod',
        mode: 'check',
        limit: 'edge',
        inputs: { devices: ['fw-edge-01', 'fw-edge-02'], retries: 3 },
        credentials: [ssh, vault],
      });
      expect(made.gitRef).toBeUndefined();
      expect(made.commit).toBeUndefined();
      expect(await configs.list(project.id)).toEqual([made]);
      expect(await configs.get(made.id)).toEqual(made);
      // The credentials it names are in use: counted, and not deleted from under it.
      expect((await getCredential(db(), ssh))?.usedBy).toBe(1);
      await expect(deleteCredential(db(), ssh)).rejects.toMatchObject({
        code: 'in_use',
        message: expect.stringMatching(/operation "Nightly check"/),
      });
    });

    it('refuses what could not run, and says which setting it is about', async () => {
      const base = { name: 'x', flowFile: 'ping.flow.yaml' };
      const make = (input: object) =>
        refused(() => configs.create(project.id, { ...base, ...input } as never));
      expect(await make({ name: 'Nightly check' })).toMatch(/^taken\/name/);
      expect(await make({ name: ' ' })).toMatch(/^invalid\/name/);
      expect(await make({ flowFile: 'nothing.flow.yaml' })).toMatch(
        /^invalid\/flowFile: There is no flow/,
      );
      expect(await make({ flowFile: 'README.md' })).toMatch(/^invalid\/flowFile: A flow is a file/);
      expect(await make({ flowFile: 'broken.flow.yaml' })).toMatch(/^invalid\/flowFile/);
      expect(await make({ flowFile: '../ping.flow.yaml' })).toMatch(/^invalid\/flowFile/);
      expect(await make({ inventory: 'inventory/nowhere' })).toMatch(
        /^invalid\/inventory: The repository has no/,
      );
      expect(await make({ inventory: '/etc/ansible/hosts' })).toMatch(
        /^invalid\/inventory: Not a path/,
      );
      expect(await make({ gitRef: 'no-such-branch' })).toMatch(
        /^invalid\/gitRef: The repository has no branch/,
      );
      expect(await make({ commit: 'abc12' })).toMatch(/^invalid\/commit: A commit is its id/);
      expect(await make({ commit: 'f'.repeat(12) })).toMatch(
        /^invalid\/commit: The repository has no commit/,
      );
      expect(await make({ commit: 'f'.repeat(40) })).toMatch(
        /^invalid\/commit: The repository has no commit/,
      );
      expect(await make({ gitRef: 'main', commit: first })).toMatch(
        /^invalid\/commit: Name a branch or pin/,
      );
      expect(await make({ mode: 'dry' })).toMatch(/^invalid\/mode/);
      expect(await make({ limit: 'a\nb' })).toMatch(/^invalid\/limit/);
      // AFS-573: what no launch takes is not saved.
      expect(await make({ limit: 'edge,@limits.txt' })).toMatch(/^invalid\/limit: .* from a file/);
      const inventory = 'inventory/prod';
      expect(await make({ inventory, limit: 'core 01' })).toMatch(/^invalid\/limit: .* may be one/);
      expect(await make({ eeImage: 'not an image; rm -rf' })).toMatch(/^invalid\/eeImage/);
      // Inputs: only the flow's own, of their kind, and never one that looks like a secret.
      expect(await make({ inputs: { colour: 'red' } })).toMatch(
        /^invalid\/colour: The flow has no input/,
      );
      expect(await make({ inputs: { retries: 'many' } })).toMatch(/^invalid\/retries/);
      const secret = await make({ inputs: { api_password: 'hunter2-not-kept' } });
      expect(secret).toMatch(/^invalid\/api_password: api_password is a secret input/);
      expect(secret).not.toContain('hunter2');
      // Credentials: of this workspace, of a kind a run takes, one way to sign in.
      expect(await make({ credentials: [token] })).toMatch(
        /^invalid\/credentials: .*not for a run/,
      );
      expect(await make({ credentials: ['nothing'] })).toMatch(
        /^invalid\/credentials: The workspace has no such/,
      );
      const second = await createCredential(db(), key, workspace, {
        name: 'second key',
        kind: 'ssh_key',
        secret: { privateKey: '-----BEGIN PRIVATE KEY-----\nQUFB\n-----END PRIVATE KEY-----' },
      });
      expect(await make({ credentials: [ssh, second.id] })).toMatch(/A run takes one SSH key$/);
      // AFS-498: two vault passwords are refused here, whatever their ids, not as the run begins.
      const vaults: string[] = [];
      for (const vaultId of ['dev', 'prod'])
        vaults.push(
          (
            await createCredential(db(), key, workspace, {
              name: `vault ${vaultId}`,
              kind: 'vault',
              fields: { vaultId },
              secret: { password: `${vaultId}-pw` },
            })
          ).id,
        );
      expect(await make({ credentials: vaults })).toMatch(/A run takes one vault password$/);
      // An operation saved with two before is refused at its launch.
      const older = await prepareLaunch(deps(), {
        ...(await configs.list(project.id))[0],
        credentials: vaults,
      } as never);
      expect(older.ok ? [] : older.problems).toEqual([
        expect.objectContaining({
          field: 'credentials',
          message: expect.stringMatching(/more than one vault password.*Nothing was started/),
        }),
      ]);
      // AFS-145: a run's message goes only to who may see the flow's runs.
      await createUser(db(), { login: 'eve', name: 'eve', password: PASSWORD });
      expect(await make({ notify: { when: 'ended', to: ['dana', 'omar', 'eve'] } })).toBe(
        'invalid/notify: eve has no access to this flow: give a grant first, or leave them out',
      );
      expect(await refused(() => configs.create('nothing', base))).toMatch(/^not_found/);
      expect(await configs.list(project.id)).toHaveLength(1);
    });

    it('AFS-140: pins a commit given as the pages show it (12 digits), keeping its full id', async () => {
      const pinned = await configs.create(project.id, {
        name: 'Pinned short',
        flowFile: 'ping.flow.yaml',
        commit: first.slice(0, 12).toUpperCase(),
      } as never);
      expect(pinned.commit).toBe(first);
      await configs.delete(pinned.id);
    });

    it('a limit no launch takes stays on an older operation until it is changed (AFS-573)', async () => {
      const made = await configs.create(project.id, {
        name: 'Old limit',
        flowFile: 'ping.flow.yaml',
      });
      await db()
        .updateTable('launch_config')
        .set({ run_limit: '@limits.txt' })
        .where('id', '=', made.id)
        .execute();
      expect(await configs.update(made.id, { name: 'Older limit' })).toMatchObject({
        name: 'Older limit',
        limit: '@limits.txt',
      });
      expect(await refused(() => configs.update(made.id, { limit: '@other.txt' }))).toMatch(
        /^invalid\/limit/,
      );
      expect((await configs.update(made.id, { limit: 'edge' })).limit).toBe('edge');
      await configs.delete(made.id);
    });

    it('changes one thing and checks the whole again', async () => {
      const [config] = await configs.list(project.id);
      const id = config?.id as string;
      const changed = await configs.update(id, { mode: 'real', limit: null, credentials: [vault] });
      expect(changed).toMatchObject({
        mode: 'real',
        credentials: [vault],
        inventory: 'inventory/prod',
      });
      expect(changed.limit).toBeUndefined();
      expect((await getCredential(db(), ssh))?.usedBy).toBe(0);
      // Another flow has other inputs: the start values that no longer fit are refused, not dropped.
      expect(
        await refused(() => configs.update(id, { flowFile: 'flows/firewall-upgrade.flow.yaml' })),
      ).toMatch(/^invalid\/retries: The flow has no input retries/);
      const moved = await configs.update(id, {
        flowFile: 'flows/firewall-upgrade.flow.yaml',
        inputs: { target_version: '7.4.1' },
      });
      expect(moved).toMatchObject({ flowFile: 'flows/firewall-upgrade.flow.yaml', mode: 'real' });
      await configs.update(id, {
        flowFile: 'ping.flow.yaml',
        limit: 'edge',
        mode: 'check',
        inputs: { devices: ['fw-edge-01', 'fw-edge-02'], retries: 3 },
        credentials: [ssh, vault],
      });
      expect(await refused(() => configs.update('nothing', { mode: 'real' }))).toMatch(
        /^not_found/,
      );
    });

    it('a launch is settled: the commit, the inputs as the flow reads them, the hosts', async () => {
      const [config] = await configs.list(project.id);
      const prepared = await prepareLaunch(deps(), config as never, {
        inputs: { retries: ' 5 ', api_password: 'typed-at-launch' },
      });
      if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
      expect(prepared.launch).toMatchObject({
        project: project.id,
        commit: first,
        ref: 'main',
        flow: { file: 'ping.flow.yaml', key: 'hello', version: 1 },
        mode: 'check',
        inventory: 'inventory/prod',
        limit: 'edge',
        inputs: {
          devices: ['fw-edge-01', 'fw-edge-02'],
          retries: 5,
          api_password: 'typed-at-launch',
        },
        targets: ['fw-edge-01', 'fw-edge-02'],
        credentials: [ssh, vault],
      });
      // The form starts with the configuration's values; a secret-looking field starts empty.
      const fields = Object.fromEntries(prepared.form.fields.map((f) => [f.name, f]));
      expect(fields.devices).toMatchObject({ required: true, text: 'fw-edge-01, fw-edge-02' });
      expect(fields.retries).toMatchObject({ type: 'integer', text: '3' });
      expect(fields.api_password).toMatchObject({ secret: true, text: '' });

      // What a launch says wins over what the configuration says.
      const real = await prepareLaunch(deps(), config as never, {
        mode: 'real',
        limit: 'fw-edge-01',
        inputs: { devices: 'fw-edge-09' },
      });
      expect(real.ok && real.launch).toMatchObject({
        mode: 'real',
        limit: 'fw-edge-01',
        targets: ['fw-edge-09'],
      });

      // AFS-573: Ansible adds the hosts of the file, which nothing here reads.
      for (const at of ['@hosts.ini', 'fw-edge-01,@hosts.ini', 'fw-edge-01:@hosts.ini'])
        expect(await prepareLaunch(deps(), config as never, { limit: at }), at).toMatchObject({
          ok: false,
          problems: [{ field: 'limit', message: expect.stringMatching(/from a file/) }],
        });
      // AFS-191: a limit emptied at launch runs without one, not with the configuration's.
      const unlimited = await prepareLaunch(deps(), config as never, { limit: '  ' });
      expect(unlimited.ok && unlimited.launch.limit).toBeUndefined();
      expect(unlimited.ok && unlimited.form.limit).toBeUndefined();
      // A host list typed as a JSON list is its names; a broken one is refused at its field.
      const json = await prepareLaunch(deps(), config as never, {
        inputs: { devices: '["fw-edge-01", "fw-edge-02"]' },
      });
      expect(json.ok && json.launch.targets).toEqual(['fw-edge-01', 'fw-edge-02']);
      const broken = await prepareLaunch(deps(), config as never, {
        inputs: { devices: '["fw-edge-01",' },
      });
      expect(broken.ok ? [] : broken.problems).toEqual([
        {
          field: 'devices',
          message: expect.stringMatching(/^devices is not a JSON list of names/),
        },
      ]);
    });

    it('AFS-504: a value nobody edited runs as it is; an edited one keeps its kind', async () => {
      const values = {
        vlans: [
          { id: 10, name: 'users' },
          { id: 20, name: 'voice' },
        ],
        words: ['a, b', 'c'],
        flags: [false],
        nothing: null,
        ratio: 1.5,
      };
      const type = (v: unknown) => (Array.isArray(v) ? 'list' : 'any');
      const inputs = Object.entries(values)
        .map(([n, v]) => `    ${n}:\n      type: ${type(v)}\n      default: ${JSON.stringify(v)}\n`)
        .join('');
      source.commit(
        {
          'values.flow.yaml': fixture('hello.flow.yaml').replace(
            '    devices:',
            `${inputs}    devices:`,
          ),
        },
        'Values',
      );
      await sync.sync(project.id);
      const made = await configs.create(project.id, {
        name: 'Values',
        flowFile: 'values.flow.yaml',
        inputs: { devices: ['fw-edge-01'] },
      });
      const run = async (request: Parameters<typeof prepareLaunch>[2]) => {
        const got = await prepareLaunch(deps(), made, request);
        if (!got.ok) throw new Error(JSON.stringify(got.problems));
        const { devices: _, ...rest } = got.launch.inputs;
        return { rest, form: got.form };
      };
      const { rest, form } = await run({});
      expect(rest).toEqual(values);
      // As the pages send it: every field's text.
      const texts = Object.fromEntries(form.fields.map((f) => [f.name, f.text]));
      expect((await run({ inputs: texts })).rest).toEqual(values);
      const edited = {
        ...texts,
        vlans: `${texts.vlans?.replace('voice', 'phones')}`,
        ratio: '2.5',
      };
      expect((await run({ inputs: edited })).rest).toMatchObject({
        vlans: [{ id: 10 }, { id: 20, name: 'phones' }],
        ratio: 2.5,
      });
      // A run again: the values it had, whatever the default is now.
      const had = { ratio: '1.5', nothing: [1] };
      expect(
        (await run({ inputs: { ratio: '1.5', nothing: '[1]' }, values: had })).rest,
      ).toMatchObject(had);
      // Saved as texts, as a client of the API may: each is of its input's own type.
      source.commit(
        {
          'texts.flow.yaml': fixture('hello.flow.yaml').replace(
            '    devices:',
            '    on: {type: boolean, default: true}\n    num: {type: integer, default: 1}\n    vlans: {type: list, default: []}\n    devices:',
          ),
        },
        'Texts',
      );
      await sync.sync(project.id);
      const saved = await configs.create(project.id, {
        name: 'Texts',
        flowFile: 'texts.flow.yaml',
        inputs: { devices: ['fw-edge-01'], on: 'no', num: '5', vlans: '[{"id": 1}]' },
      });
      const got = await prepareLaunch(deps(), saved, {});
      if (!got.ok) throw new Error(JSON.stringify(got.problems));
      expect(got.launch.inputs).toMatchObject({ on: false, num: 5, vlans: [{ id: 1 }] });
      // AFD-560: numbers JavaScript has not are kept as they were typed, and shown so.
      const id = '664280945037056789';
      const long = await prepareLaunch(deps(), saved, {
        inputs: { num: id, vlans: '[17.0, 3]' },
      });
      if (!long.ok) throw new Error(JSON.stringify(long.problems));
      expect(long.launch.inputs).toMatchObject({ num: `\u0000${id}`, vlans: ['\u000017.0', 3] });
      expect(withoutSecrets(long.launch, long.form.fields).inputs).toMatchObject({
        num: id,
        vlans: ['17.0', 3],
      });
      await expect(
        configs.create(project.id, {
          name: 'Rounded',
          flowFile: 'texts.flow.yaml',
          inputs: { devices: ['fw-edge-01'], num: JSON.parse(id) },
        }),
      ).rejects.toThrow(/send it as a text/);
    });

    it('an input given empty reaches the run empty; one not given takes its start value (AFD-560)', async () => {
      source.commit(
        {
          'empty.flow.yaml': fixture('hello.flow.yaml').replace(
            '    devices:',
            [
              '    backup_ip: {type: string, default: 192.0.2.7}',
              '    servers: {type: list, default: [192.0.2.7]}',
              "    note: {type: string, default: ''}",
              '    comment: {type: string}',
              '    count: {type: integer, default: 4}',
              '    devices:',
            ].join('\n'),
          ),
        },
        'Empty values',
      );
      await sync.sync(project.id);
      const config = await configs.create(project.id, {
        name: 'With empty values',
        flowFile: 'empty.flow.yaml',
        inputs: { devices: ['fw-edge-01'], servers: ['192.0.2.8'] },
      });
      const inputs = async (request: Parameters<typeof prepareLaunch>[2]) => {
        const got = await prepareLaunch(deps(), config, request);
        if (!got.ok) throw new Error(JSON.stringify(got.problems));
        return got.launch.inputs;
      };
      expect(await inputs({})).toEqual({
        devices: ['fw-edge-01'],
        backup_ip: '192.0.2.7',
        servers: ['192.0.2.8'],
        note: '',
        count: 4,
      });
      // A number has no empty value: emptied, it runs with its default, as the form says (AFS-571).
      expect(
        await inputs({ inputs: { backup_ip: '', servers: '', comment: '', count: '' } }),
      ).toEqual({
        devices: ['fw-edge-01'],
        backup_ip: '',
        servers: [],
        note: '',
        comment: '',
        count: 4,
      });
      expect(await inputs({ inputs: { servers: '[]' } })).toMatchObject({ servers: [] });
      // A run again: what the first one did not have is not filled in from today's start values.
      expect(await inputs({ inputs: { devices: 'fw-edge-02' }, exact: true })).toEqual({
        devices: ['fw-edge-02'],
      });
      const list = await prepareLaunch(deps(), config, { inputs: { devices: '[]' } });
      expect(!list.ok && list.problems).toEqual([
        { field: 'devices', message: 'devices is required' },
      ]);
    });

    it('an emptied number or yes or no runs with its start value; a secret given empty is empty (AFS-571)', async () => {
      source.commit(
        {
          'numbers.flow.yaml': fixture('hello.flow.yaml').replace(
            '    devices:',
            [
              '    count: {type: integer, default: 4}',
              '    dry: {type: boolean, default: true}',
              '    bare: {type: integer}',
              '    api_password: {type: string}',
              '    devices:',
            ].join('\n'),
          ),
        },
        'Numbers',
      );
      await sync.sync(project.id);
      const config = await configs.create(project.id, {
        name: 'With numbers',
        flowFile: 'numbers.flow.yaml',
        inputs: { devices: ['fw-edge-01'], count: 7 },
      });
      const got = await prepareLaunch(deps(), config, {
        inputs: { count: '', dry: ' ', bare: '', api_password: '' },
      });
      if (!got.ok) throw new Error(JSON.stringify(got.problems));
      expect(got.launch.inputs).toEqual({
        devices: ['fw-edge-01'],
        count: 7,
        dry: true,
        api_password: '',
      });
    });

    it('the plan reads the values the run gets, not a default that does not run (AFS-573)', async () => {
      source.commit(
        {
          'own.ini': '[edge]\nfw-edge-01\nfw-edge-02\nfw-edge-05\n\n[edge:vars]\nn=5\n',
          'own.flow.yaml': fixture('hello.flow.yaml')
            .replace('    devices:', '    n: {type: integer, default: 2}\n    devices:')
            .replace(
              '    ref: ansible.builtin.ping\n',
              '    ref: ansible.builtin.ping\n    keywords:\n      delegate_to: "fw-edge-0{{ n }}"\n',
            ),
        },
        'A step with a device of its own',
      );
      await sync.sync(project.id);
      const config = await configs.create(project.id, {
        name: 'With an own device',
        flowFile: 'own.flow.yaml',
        inventory: 'own.ini',
        inputs: { devices: ['fw-edge-01'] },
      });
      const plan = async (request: Parameters<typeof prepareLaunch>[2]) => {
        const got = await prepareLaunch(deps(), config, request);
        if (!got.ok) throw new Error(JSON.stringify(got.problems));
        return { n: got.launch.inputs.n, steps: got.launch.stepDevices };
      };
      // Emptied: the default runs, and is what the plan names.
      for (const n of [undefined, ''])
        expect(await plan({ inputs: n === undefined ? {} : { n } })).toMatchObject({
          n: 2,
          steps: [{ hosts: ['fw-edge-02'] }],
        });
      // Run again of a run without it: the inventory's n=5 counts, so no device is promised.
      expect(await plan({ inputs: { devices: 'fw-edge-01' }, exact: true })).toMatchObject({
        n: undefined,
        steps: [{ hosts: [], unknown: 'its value is known only when it runs' }],
      });
    });

    it('lists everything that stands in the way of a launch', async () => {
      const [config] = await configs.list(project.id);
      const why = async (request: Parameters<typeof prepareLaunch>[2]) => {
        const prepared = await prepareLaunch(deps(), config as never, request);
        return prepared.ok ? [] : prepared.problems.map((p) => `${p.field ?? '-'}: ${p.message}`);
      };
      expect(await why({ inputs: { devices: '  ', retries: 'many', colour: 'red' } })).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^colour: The flow has no input/),
          'devices: devices is required',
        ]),
      );
      expect(await why({ inputs: { retries: 'many' } })).toEqual([
        expect.stringMatching(/^retries: /),
      ]);
      expect(await why({ ref: 'nowhere' })).toEqual([
        expect.stringMatching(/^ref: The repository has no branch nowhere/),
      ]);
      expect(await why({ commit: 'f'.repeat(40) })).toEqual([
        expect.stringMatching(/^commit: The repository has no commit/),
      ]);
      expect(await why({ ref: 'main', commit: first })).toEqual([
        expect.stringMatching(/not both/),
      ]);
    });

    it('runs the newest commit unless told otherwise: a branch, a commit, a pin', async () => {
      const [config] = await configs.list(project.id);
      // The source moves on: main gets a commit, and a branch has the flow changed.
      const second = source.commit({ 'notes.txt': 'a change\n' }, 'Second');
      source.branch('try/idea');
      const idea = source.commit(
        { 'ping.flow.yaml': PING.replace('version: 1', 'version: 2') },
        'Idea',
      );
      source.checkout('main');

      // A launch looks at the source first: it runs what main is at now.
      const newest = await prepareLaunch(deps(), config as never);
      expect(newest.ok && newest.launch).toMatchObject({ commit: second, ref: 'main' });
      const branch = await prepareLaunch(deps(), config as never, { ref: 'try/idea' });
      expect(branch.ok && branch.launch).toMatchObject({
        commit: idea,
        ref: 'try/idea',
        flow: { version: 2 },
      });
      const old = await prepareLaunch(deps(), config as never, { commit: first });
      expect(old.ok && old.launch).toMatchObject({ commit: first, flow: { version: 1 } });
      expect(old.ok && old.launch.ref).toBeUndefined();

      // A configuration can name a branch, or be pinned; a launch still may say otherwise.
      const onBranch = await configs.create(project.id, {
        name: 'Idea',
        flowFile: 'ping.flow.yaml',
        gitRef: 'try/idea',
        inputs: { devices: ['localhost'] },
      });
      expect((await prepareLaunch(deps(), onBranch)).ok).toBe(true);
      const pinned = await configs.create(project.id, {
        name: 'Pinned',
        flowFile: 'ping.flow.yaml',
        commit: first,
        inputs: { devices: ['localhost'] },
      });
      const third = source.commit({ 'notes.txt': 'more\n' }, 'Third');
      const stays = await prepareLaunch(deps(), pinned);
      expect(stays.ok && stays.launch).toMatchObject({ commit: first });
      const other = await prepareLaunch(deps(), pinned, { ref: 'main' });
      expect(other.ok && other.launch).toMatchObject({ commit: third, ref: 'main' });

      // A source that cannot be read is said: the run would not be of what the person thinks.
      source.deleteBranch('try/idea');
      const gone = await prepareLaunch(deps(), onBranch);
      expect(gone.ok).toBe(false);
      expect(!gone.ok && gone.problems[0]?.message).toMatch(/no branch try\/idea/);
    });

    it('over the API: administrators change, everyone signed in reads and asks', async () => {
      const call = (
        method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
        url: string,
        options: { cookie?: string; auth?: string; body?: unknown } = {},
      ) =>
        app.inject({
          method,
          url,
          headers: {
            ...(options.cookie ? { cookie: options.cookie } : {}),
            ...(options.auth ? { authorization: options.auth } : {}),
            ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          ...(options.body !== undefined ? { payload: JSON.stringify(options.body) } : {}),
        });
      const list = `/api/v2/projects/${project.id}/operations`;
      const body = { name: 'From the API', flowFile: 'ping.flow.yaml', inputs: { retries: 2 } };
      expect((await call('GET', list)).statusCode).toBe(401);
      expect((await call('POST', list, { cookie: member, body })).statusCode).toBe(403);
      // AFS-145: a read-only token is told so before anything about the body.
      for (const [url, sent] of [
        [list, {}],
        ['/api/v2/workspaces/net/credentials', {}],
        ['/api/v2/workspaces/net/credentials', { name: 'k', kind: 'ssh_key' }],
        ['/api/v2/workspaces/net/projects', {}],
      ] as const) {
        const reply = await call('POST', url, { auth: `Bearer ${readOnly}`, body: sent });
        expect(reply.statusCode, url).toBe(403);
        expect(reply.json().error).toBe('read_only_token');
      }
      const made = await call('POST', list, { cookie: admin, body });
      expect(made.statusCode).toBe(201);
      const id = made.json().id;
      expect(
        (await call('GET', list, { cookie: member })).json().map((c: { name: string }) => c.name),
      ).toContain('From the API');
      const bad = await call('POST', list, {
        cookie: admin,
        body: { ...body, name: 'b', inventory: 'nowhere' },
      });
      expect(bad.statusCode).toBe(400);
      expect(bad.json()).toMatchObject({ error: 'invalid', field: 'inventory' });
      expect((await call('POST', list, { cookie: admin, body })).statusCode).toBe(409);
      expect(
        (await call('POST', list, { cookie: admin, body: { ...body, name: 'c', surprise: 1 } }))
          .statusCode,
      ).toBe(400);
      expect(
        (await call('GET', '/api/v2/projects/nothing/operations', { cookie: admin })).statusCode,
      ).toBe(404);

      // The form: the flow's inputs with the start values; nothing is refused for being empty.
      const form = await call('GET', `/api/v2/operations/${id}/form?mode=real`, {
        cookie: member,
      });
      expect(form.statusCode).toBe(200);
      expect(form.json()).toMatchObject({ mode: 'real', flow: { key: 'hello' }, ref: 'main' });
      // AFS-272: the steps a run goes through when all goes well, for What will run.
      expect(form.json().steps).toEqual([
        'Check the host answers',
        'Read a few facts',
        'Say hello',
      ]);
      expect(form.json().approvals).toBeUndefined();
      // AFS-410: what it does to the devices passes the route's schema.
      expect(form.json().happens).toMatchObject({ contact: 'yes', realInCheck: [] });
      expect(form.json().fields.map((f: { name: string }) => f.name)).toEqual(
        expect.arrayContaining(['devices', 'retries', 'api_password']),
      );
      // AFS-305: the flow's own default beside the configuration's start value: what an emptied
      // value runs with, not the value it starts with.
      expect(form.json().fields.find((f: { name: string }) => f.name === 'retries')).toMatchObject({
        text: '2',
        flowDefault: '1',
      });

      // Asking what would run: with a read-only token too, since nothing changes.
      const check = `/api/v2/operations/${id}/check`;
      const notReady = await call('POST', check, { cookie: member, body: {} });
      expect(notReady.statusCode).toBe(422);
      expect(notReady.json()).toMatchObject({
        error: 'not_ready',
        problems: [{ field: 'devices', message: 'devices is required' }],
      });
      expect(notReady.json().form.fields.length).toBeGreaterThan(0);
      const ready = await call('POST', check, {
        auth: `Bearer ${readOnly}`,
        body: { inputs: { devices: 'fw-edge-01,fw-edge-02', api_password: 'S3CR3T-typed' } },
      });
      expect(ready.statusCode).toBe(200);
      expect(ready.json().launch).toMatchObject({
        targets: ['fw-edge-01', 'fw-edge-02'],
        inputs: { retries: 2, api_password: '***' },
      });
      // What was typed as a secret is not sent back.
      expect(ready.body).not.toContain('S3CR3T-typed');
      // AFS-254: a host list may come as a JSON list, as the field's help says.
      const asList = await call('POST', check, {
        cookie: member,
        body: { inputs: { devices: ['fw-edge-01', 'fw-edge-02'] } },
      });
      expect(asList.statusCode).toBe(200);
      expect(asList.json().launch.targets).toEqual(['fw-edge-01', 'fw-edge-02']);
      // AFS-569: an inventory Ansible reads half of is said before a run, on a group too.
      expect(ready.json().form.inventoryProblem).toBeUndefined();
      const op = await call('POST', list, {
        cookie: admin,
        body: {
          ...body,
          name: 'half',
          inventory: 'inventory/half.ini',
          inputs: { devices: 'web' },
        },
      });
      expect(op.statusCode).toBe(201);
      const at = `/api/v2/operations/${op.json().id}`;
      const why = /^inventory\/half\.ini, line 3: fw-edge-02: ";" is not name=value/;
      const half = await call('POST', `${at}/check`, {
        cookie: member,
        body: { inputs: { devices: 'web', api_password: 'S3CR3T-typed' } },
      });
      expect(half.statusCode, half.body).toBe(200);
      expect(half.json().form.inventoryProblem).toMatch(why);
      const page = await call('GET', `${at}/form`, { cookie: member });
      expect(page.json().inventoryProblem).toMatch(why);
      expect((await call('DELETE', at, { cookie: admin })).statusCode).toBeLessThan(300);
      expect((await call('POST', check, { body: {} })).statusCode).toBe(401);
      expect(
        (await call('POST', check, { cookie: member, body: { mode: 'dry' } })).statusCode,
      ).toBe(400);

      expect(
        (
          await call('PATCH', `/api/v2/operations/${id}`, {
            cookie: member,
            body: { mode: 'real' },
          })
        ).statusCode,
      ).toBe(403);
      const changed = await call('PATCH', `/api/v2/operations/${id}`, {
        cookie: admin,
        body: { mode: 'real' },
      });
      expect(changed.json()).toMatchObject({ mode: 'real', inputs: { retries: 2 } });
      // AFS-201: start values changed (an action's Values save here): the audit names the inputs
      // changed, never their values.
      const values = await call('PATCH', `/api/v2/operations/${id}`, {
        cookie: admin,
        body: { inputs: { retries: '7', devices: 'fw-edge-01' } },
      });
      expect(values.statusCode, values.body).toBe(200);
      const entry = (await listAudit(database.db, { action: 'operation.change' })).entries[0];
      expect(entry?.detail).toEqual({ changed: ['inputs'], inputs: ['devices', 'retries'] });
      expect(JSON.stringify(entry)).not.toContain('fw-edge-01');
      expect(
        (await call('DELETE', `/api/v2/operations/${id}`, { cookie: member })).statusCode,
      ).toBe(403);
      expect((await call('DELETE', `/api/v2/operations/${id}`, { cookie: admin })).statusCode).toBe(
        204,
      );
      expect((await call('GET', `/api/v2/operations/${id}`, { cookie: admin })).statusCode).toBe(
        404,
      );
      expect(
        (await call('GET', `/api/v2/operations/${id}/form`, { cookie: admin })).statusCode,
      ).toBe(404);
    });

    it('the hosts as the inventory has them: for who may launch, inputs that read only', async () => {
      const made = await configs.create(project.id, {
        name: 'Facts',
        flowFile: 'ping.flow.yaml',
        inventory: 'inventory/prod/hosts.yaml',
        eeImage: 'registry.example.net/ee/net:1',
        credentials: [vault],
      });
      const facts = `/api/v2/operations/${made.id}/facts`;
      const post = (body: unknown, headers: Record<string, string>) =>
        app.inject({
          method: 'POST',
          url: facts,
          headers: { ...headers, 'content-type': 'application/json' },
          payload: JSON.stringify(body),
        });
      // It starts a container: ro on the flow (omar, a read-only token) may not.
      expect((await post({}, { cookie: member })).statusCode).toBe(403);
      expect((await post({}, { authorization: `Bearer ${readOnly}` })).statusCode).toBe(403);

      asked.length = 0;
      const opening = await post(
        { groups: true, inputs: { devices: 'fw-edge-01, fw-edge-99', retries: 'many' } },
        { cookie: admin },
      );
      expect(opening.statusCode).toBe(200);
      expect(opening.json()).toMatchObject({
        facts: { count: 1, hosts: ['fw-edge-01'], unknown: ['fw-edge-99'] },
        groups: ['edge'],
        inventory: 'inventory/prod/hosts.yaml',
        commit: expect.stringMatching(/^[0-9a-f]{40}$/),
        environment: 'registry.example.net/ee/net:1 (docker)',
      });
      // What the reader was asked: the commit, the image, the credentials; `retries` does not
      // read yet, so it is left out rather than holding the hosts back.
      expect(asked[0]).toMatchObject({
        project: project.id,
        commit: opening.json().commit,
        image: 'registry.example.net/ee/net:1',
        inventory: 'inventory/prod/hosts.yaml',
        credentials: [vault],
        groups: true,
        inputs: { devices: ['fw-edge-01', 'fw-edge-99'] },
      });
      expect(asked[0]?.doc.flow.key).toBe('hello');

      // No hosts typed: no facts, and which input says why (as the designer words it).
      const empty = await post({ inputs: { devices: '' } }, { cookie: admin });
      expect(empty.json()).toMatchObject({ factsError: 'devices is required', field: 'devices' });
      expect(empty.json().facts).toBeUndefined();
      // AFS-191: a broken JSON list is said at its field, not read as a host name.
      asked.length = 0;
      const broken = await post({ inputs: { devices: '["fw-edge-01",' } }, { cookie: admin });
      expect(broken.json()).toMatchObject({
        factsError: expect.stringMatching(/^devices is not a JSON list of names/),
        field: 'devices',
      });
      expect(asked[0]?.inputs).toEqual({});

      // AFS-402: the same question again is answered from what was kept: no container. It says
      // when the inventory said so.
      asked.length = 0;
      const same = { groups: true, inputs: { devices: 'fw-edge-01, fw-edge-99' } };
      // (Asked once with these inputs: the opening question had one more, typed wrong.)
      await post(same, { cookie: admin });
      asked.length = 0;
      const again = await post(same, { cookie: admin });
      expect(asked).toHaveLength(0);
      expect(again.json()).toMatchObject({
        facts: { count: 1, hosts: ['fw-edge-01'] },
        groups: ['edge'],
        readAt: expect.stringMatching(/^\d{4}-/),
      });
      // Other targets: only those are read, the groups are the kept ones.
      const other = await post(
        { groups: true, inputs: { devices: 'fw-edge-01' } },
        { cookie: admin },
      );
      expect(asked).toHaveLength(1);
      expect(asked[0]?.groups).toBeUndefined();
      asked.length = 0;
      expect(other.json()).toMatchObject({ facts: { unknown: [] }, groups: ['edge'] });
      expect(other.json().readAt).toBeUndefined();
      // Read again: everything kept of this inventory is forgotten first.
      asked.length = 0;
      const fresh = await post({ ...same, fresh: true }, { cookie: admin });
      expect(asked).toHaveLength(1);
      expect(asked[0]?.groups).toBe(true);
      expect(fresh.json().readAt).toBeUndefined();
      await post({ groups: true, inputs: { devices: 'fw-edge-01' } }, { cookie: admin });
      expect(asked).toHaveLength(2);
      await configs.delete(made.id);
    });

    it('goes with its project, and frees the credentials it named', async () => {
      expect((await getCredential(db(), ssh))?.usedBy).toBe(1);
      await deleteProject(db(), project.id);
      expect(await db().selectFrom('launch_config').selectAll().execute()).toEqual([]);
      expect(await db().selectFrom('launch_config_credential').selectAll().execute()).toEqual([]);
      expect((await getCredential(db(), ssh))?.usedBy).toBe(0);
      await deleteCredential(db(), ssh);
    });
  });
}

describe('what an inventory said is kept (AFS-402)', () => {
  const place = ['c1', 'p1', 'a'.repeat(40), 'inventory/hosts.ini', 'ee:1'];
  const facts = (hosts: string[]) => ({
    facts: {
      sources: ['inventory/hosts.ini'],
      count: hosts.length,
      hosts,
      unknown: [],
      uses: [],
      prod: [],
      vault: false,
      environment: 'ee:1',
    },
    environment: 'ee:1',
  });
  it('for a while; a refusal is not kept; another commit is another place', () => {
    let now = 1_000;
    const cache = new FactsCache(60_000, () => now);
    const ask = { place, typed: [{ devices: ['fw-01'] }, ''], groups: true };
    expect(cache.get(ask)).toEqual({});
    cache.put(ask, { ...facts(['fw-01']), groups: ['edge'], groupHosts: {} });
    now += 30_000;
    expect(cache.get(ask)).toMatchObject({ at: 1_000, answer: { groups: ['edge'] } });
    // Other targets: the groups are there, the hosts are not.
    const other = { ...ask, typed: [{ devices: ['sw-edge-01'] }, ''] };
    expect(cache.get(other)).toEqual({ groups: { groups: ['edge'], groupHosts: {} } });
    // The groups could not be read, the hosts could: the hosts are kept, the refusal is not.
    cache.put(other, { ...facts(['sw-edge-01']), groups: [], groupsError: 'No credential' });
    expect(cache.get({ ...other, groups: false })).toMatchObject({
      answer: { facts: { hosts: ['sw-edge-01'] } },
    });
    expect(cache.get(other)).toMatchObject({ answer: { groups: ['edge'] } });
    cache.put(
      { ...ask, typed: ['x'] },
      { factsError: 'The image did not answer', environment: '' },
    );
    expect(cache.get({ ...ask, typed: ['x'], groups: false })).not.toHaveProperty('answer');
    expect(cache.get({ ...ask, place: [...place.slice(0, 2), 'b'.repeat(40)] })).toEqual({});
    // Its time is up.
    now += 31_000;
    expect(cache.get(ask)).not.toHaveProperty('answer');
    cache.forget(place);
    expect(cache.get(other)).toEqual({});
  });
});

describe('a host list typed as JSON (AFS-191)', () => {
  const fields: LaunchField[] = [
    { name: 'devices', required: true, secret: false, text: '', type: 'host_list' },
    { name: 'note', required: false, secret: false, text: '', type: 'string' },
  ];
  const inventory = async () => ({
    hosts: ['core 01', '!odd', 'web-01', 'web-02'],
    groups: { core: { parents: [], hosts: ['sw-core-01'] } },
  });
  const read = (devices: string, inv: typeof inventory | (() => Promise<undefined>) = inventory) =>
    readHostLists(fields, { devices, note: '[x' }, inv);
  it('says when the spaces round a text go (AFD-564)', () => {
    const typed = { type: 'string', text: '' };
    expect(losesSpaces(typed, ' a ')).toBe(true);
    expect(parseInput('string', ' a ')).toEqual({ value: 'a' });
    for (const [field, text] of [
      [typed, 'a b'],
      [typed, ' '],
      [typed, ' a\nb '],
      [{ type: 'string', text: ' a' }, ' b '],
      [{ type: 'integer', text: '' }, ' 1 '],
    ] as const)
      expect(losesSpaces(field, text), text).toBe(false);
  });

  it('reads as its names; commas and other inputs are left as typed', async () => {
    expect(await read(' ["a", "b", 7] ')).toMatchObject({
      inputs: { devices: ['a', 'b', '7'] },
      texts: { note: '[x' },
      problems: [],
    });
    expect((await read('a, b')).inputs).toEqual({ devices: ['a', 'b'] });
  });
  it('broken, not a list, or a name that is not one: refused at its field', async () => {
    for (const text of ['["sw-edge-01",', '[["a"]]', '["a, b"]', '[""]'])
      expect((await read(text)).problems[0]).toMatchObject({ field: 'devices' });
  });
  it('a device whose name has a blank is never cut into other names (AFD-564)', async () => {
    const core = { devices: ['core 01'] };
    expect((await read('["core 01"]')).inputs).toEqual(core);
    expect((await read('["core 01"]', async () => undefined)).inputs).toEqual(core);
    // Typed: the device the inventory has; two names it has; else nobody knows which was meant.
    expect((await read('core 01')).inputs).toEqual(core);
    expect((await read('web-01 web-02')).inputs).toEqual({ devices: ['web-01', 'web-02'] });
    expect((await read('core 02')).problems[0]?.message).toMatch(/one device or 2 names/);
    expect((await read('core 01', async () => undefined)).problems).toHaveLength(1);
    // Ansible reads the mark before this name as "all but": it would run on every other device.
    expect((await read('["!odd"]')).problems[0]?.message).toMatch(/rename the device/);
    expect((await read('core:!web-01')).inputs).toEqual({ devices: ['core:!web-01'] });
  });
  it('a limit of one name with a blank keeps it whole (AFD-564)', async () => {
    const inv = await inventory();
    expect(wholeLimit('core 01', inv)).toEqual({ limit: 'core 01,' });
    expect(wholeLimit('core 01', undefined)).toHaveProperty('error');
    expect(wholeLimit('core 02', inv)).toHaveProperty('error');
    for (const same of ['web-01', 'core:&web-01', 'web-0[1:2]', '@hosts.txt', 'core, core 01'])
      expect(wholeLimit(same, inv)).toEqual({ limit: same });
    expect(withController('web-01:core')).toBe('web-01,core,localhost');
  });
  it('the plays a run starts on keep a lone name whole, whatever designer wrote them', () => {
    const doc = parseFlow(fixture('approval.flow.yaml')).doc;
    if (!doc) throw new Error('fixture');
    const files = wholeNames(engineFor(doc).generate(doc, { source: 'x.flow.yaml' }).files);
    const text = files.map((f) => f.text).join('');
    expect(text).toContain("join(',') ~ (',' if devices | length == 1");
    expect(text).not.toContain("else devices | join(',') }}");
    expect(text).not.toContain("| join(',') or 'afd_no_hosts'");
  });
  it('the probe is asked for each item as the run reads it', async () => {
    const asked: unknown[] = [];
    const client = namedTargets({
      call: async (_m: string, p: { targets: string[] }) => {
        if (_m === 'inventory_tree') return { groups: [{ name: 'spare' }] };
        asked.push(p.targets);
        return { unknown: p.targets.slice(0, 1) };
      },
    });
    expect(await client.call('inventory', { targets: ['core 01', 'web-01'] })).toEqual({
      unknown: ['core 01'],
    });
    expect(asked).toEqual([['core 01,', 'web-01']]);
  });
  it('the probe calls a group without hosts no unknown name (AFS-569)', async () => {
    const noHosts = new Set<string>();
    const client = namedTargets(
      {
        call: async (method: string, p: { targets: string[] }) =>
          method === 'inventory_tree'
            ? { groups: [{ name: 'all' }, { name: 'spare' }, { name: 'edge' }] }
            : { unknown: p.targets },
      },
      noHosts,
    );
    const targets = ['spare', 'ghost', 'spa*', 'edge:!fw-01', 'x*'];
    expect(await client.call('inventory', { targets })).toEqual({
      unknown: ['ghost', 'edge:!fw-01', 'x*'],
    });
    expect([...noHosts]).toEqual(['spare', 'spa*']);
    // On its own a pattern is cut at its colons, and only then.
    for (const alone of ['edge:!fw-01', 'edge:&spare', 'edge:&ghost'])
      await client.call('inventory', { targets: [alone] });
    expect([...noHosts].slice(2)).toEqual(['edge:!fw-01', 'edge:&spare']);
  });
});

describe('the targets field (AFS-170)', () => {
  const doc = (inputs: Record<string, unknown>) => ({ flow: { inputs } }) as never;
  const field = (name: string, targets?: true): LaunchField => ({
    name,
    required: true,
    secret: false,
    text: '',
    type: 'host_list',
    ...(targets ? { targets } : {}),
  });
  it('a flow that marks none runs on its first host list: that field offers the groups', () => {
    const fields = [field('site'), field('devices'), field('spares')];
    markTargets(
      doc({
        site: { type: 'string' },
        devices: { type: 'host_list' },
        spares: { type: 'host_list' },
      }),
      fields,
    );
    expect(fields.filter((f) => 'targets' in f).map((f) => f.name)).toEqual(['devices']);
  });
  it('one that marks an input keeps it; one with no host list has none', () => {
    const marked = [field('devices'), field('spares', true)];
    markTargets(
      doc({ devices: { type: 'host_list' }, spares: { type: 'host_list', targets: true } }),
      marked,
    );
    expect(marked.filter((f) => 'targets' in f).map((f) => f.name)).toEqual(['spares']);
    const none = [field('site')];
    markTargets(doc({ site: { type: 'string' } }), none);
    expect(none.some((f) => 'targets' in f)).toBe(false);
  });
});

// ADR-0039 §8: what will run, said beside the launch form.
describe('AFS-499: approvals a real run cannot wait at', () => {
  const doc = parseFlow(fixture('approval.flow.yaml')).doc as FlowDocument;
  const gate = doc.nodes.find((n) => n.type === 'approval') as FlowDocument['nodes'][number];

  it('are said at the launch, wherever they are; a flow that can wait goes', () => {
    expect(approvalProblem(doc, 'flows/a.flow.yaml')).toBeUndefined();
    const twoGates = parseFlow(fixture('two-gates.flow.yaml')).doc as FlowDocument;
    expect(approvalProblem(twoGates, 'a.flow.yaml')).toMatch(
      /^The flow's approvals cannot wait for a person: .*at the same time/,
    );
    const inner = {
      nodes: [{ ...gate, id: 'S', type: 'subflow', title: 'Change', subflow: { nodes: [gate] } }],
    } as unknown as FlowDocument;
    expect(approvalsOf(inner)).toEqual([
      { title: 'Change › Approve the change', approvers: ['change-board'] },
    ]);
  });
});

// A host waiting at an approval on one branch of a parallel is on the other branch too. Designer
// packages without `held` on their segments ran what follows the join too early, twice or never.
describe('an approval beside another branch that meets it again', () => {
  const id = (n: number) => `01JCRBQ${String(n).padStart(19, '0')}`;
  const node = (n: number, key: string, type: string, more = {}) =>
    ({ id: id(n), key, type, title: key, ...more }) as FlowDocument['nodes'][number];
  const flow = (wires: [number, string, number][], mode = 'all'): FlowDocument => ({
    schema_version: 1,
    flow: {
      id: id(90),
      key: 'beside',
      name: 'Beside',
      version: 1,
      inputs: { devices: { type: 'host_list', required: true, targets: true } },
    } as FlowDocument['flow'],
    nodes: [
      node(1, 'start', 'start'),
      node(2, 'both-ways', 'parallel', { branches: 2 }),
      node(3, 'approve', 'approval'),
      node(4, 'drain', 'task'),
      node(5, 'both', 'join', { join_mode: mode }),
      node(6, 'upgrade', 'task'),
      node(7, 'done', 'end', { outcome: 'success' }),
      node(8, 'failed', 'end', { outcome: 'failed' }),
    ],
    edges: wires.map(([from, port, to], i) => ({
      id: id(100 + i),
      from: { node: id(from), port },
      to: { node: id(to), port: 'in' },
    })),
  });
  const joined: [number, string, number][] = [
    [1, 'ok_hosts', 2],
    [2, 'branch_1', 3],
    [2, 'branch_2', 4],
    [3, 'approved', 5],
    [3, 'rejected', 8],
    [4, 'ok_hosts', 5],
    [4, 'failed_hosts', 8],
    [5, 'ok_hosts', 6],
    [6, 'ok_hosts', 7],
  ];
  const [parallel, approve, drain, both, upgrade] = [2, 3, 4, 5, 6];

  it('is refused at the launch, unless the packages hold those steps', () => {
    for (const mode of ['all', 'any']) {
      const doc = flow(joined, mode);
      const code = engineFor(doc).generate(doc, { source: 'a.flow.yaml', root: '..' });
      const older = {
        ...code,
        segments: code.segments?.map(({ name, file, gate }) => ({ name, file, gate })),
      };
      expect(
        older.segments?.some((s) => s.gate),
        mode,
      ).toBe(true);
      expect(cannotWait(doc, older), mode).toMatch(
        /^The flow's approvals cannot wait for a person: "both" is reached past "approve" and by a branch beside it/,
      );
      const newer = { ...older, segments: older.segments?.map((s) => ({ ...s, held: [] })) };
      expect(cannotWait(doc, newer), mode).toBeUndefined();
    }
  });

  it('is no matter where the branches only share an end, or the approval is before or after', () => {
    const older = (doc: FlowDocument) => {
      const code = engineFor(doc).generate(doc, { source: 'a.flow.yaml', root: '..' });
      return {
        ...code,
        segments: code.segments?.map(({ name, file, gate }) => ({ name, file, gate })),
      };
    };
    const ends = flow([
      [1, 'ok_hosts', parallel],
      [parallel, 'branch_1', approve],
      [parallel, 'branch_2', drain],
      [approve, 'approved', upgrade],
      [approve, 'rejected', 8],
      [drain, 'ok_hosts', 7],
      [drain, 'failed_hosts', 8],
      [upgrade, 'ok_hosts', 7],
    ]);
    expect(cannotWait(ends, older(ends))).toBeUndefined();
    const before = flow([
      [1, 'ok_hosts', approve],
      [approve, 'approved', parallel],
      [approve, 'rejected', 8],
      [parallel, 'branch_1', drain],
      [parallel, 'branch_2', both],
      [drain, 'ok_hosts', both],
      [both, 'ok_hosts', upgrade],
      [upgrade, 'ok_hosts', 7],
    ]);
    expect(cannotWait(before, older(before))).toBeUndefined();
    const after = flow([
      [1, 'ok_hosts', parallel],
      [parallel, 'branch_1', drain],
      [parallel, 'branch_2', both],
      [drain, 'ok_hosts', both],
      [both, 'ok_hosts', approve],
      [approve, 'approved', upgrade],
      [approve, 'rejected', 8],
      [upgrade, 'ok_hosts', 7],
    ]);
    expect(cannotWait(after, older(after))).toBeUndefined();
    // Hosts take one way out of a step: the failed ones do not wait at the approval.
    const doc = parseFlow(fixture('approval.flow.yaml')).doc as FlowDocument;
    expect(cannotWait(doc, older(doc))).toBeUndefined();
  });
});

describe('AFS-272: the steps and approvals of a flow, for What will run', () => {
  const node = (id: string, type = 'task') => ({ id, title: id.toUpperCase(), type });
  const edge = (from: string, port: string, to: string) => ({
    from: { node: from, port },
    to: { node: to, port: 'in' },
  });
  type Doc = Parameters<typeof stepsOf>[0];

  it('goes from the start by the ok ports and through approvals, to an end', () => {
    const doc = {
      nodes: [
        node('start', 'start'),
        node('a'),
        { ...node('g', 'approval'), approval: { approvers: ['change-board'] } },
        node('b', 'subflow'),
        node('done', 'end'),
        node('no', 'end'),
      ],
      edges: [
        edge('start', 'ok_hosts', 'a'),
        edge('a', 'ok_hosts', 'g'),
        edge('a', 'failed_hosts', 'no'),
        edge('g', 'approved', 'b'),
        edge('g', 'rejected', 'no'),
        edge('b', 'ok_hosts', 'done'),
      ],
    } as unknown as Doc;
    expect(stepsOf(doc)).toEqual(['A', 'G', 'B']);
    expect(approvalsOf(doc)).toEqual([{ title: 'G', approvers: ['change-board'] }]);
  });

  it('names a step with no title by its key', () => {
    const doc = {
      nodes: [node('start', 'start'), node('a'), { ...node('b'), key: 'b', title: ' ' }, node('c')],
      edges: [
        edge('start', 'ok_hosts', 'a'),
        edge('a', 'ok_hosts', 'b'),
        edge('b', 'ok_hosts', 'c'),
      ],
    } as unknown as Doc;
    expect(stepsOf(doc)).toEqual(['A', 'b', 'C']);
  });

  it('stops at a step that branches, at a loop, and after a few steps', () => {
    const branching = {
      nodes: [node('start', 'start'), node('a'), node('d', 'decision'), node('x')],
      edges: [edge('start', 'ok_hosts', 'a'), edge('a', 'ok_hosts', 'd'), edge('d', 'true', 'x')],
    } as unknown as Doc;
    expect(stepsOf(branching)).toEqual(['A', 'D']);
    const loop = {
      nodes: [node('start', 'start'), node('a'), node('b')],
      edges: [
        edge('start', 'ok_hosts', 'a'),
        edge('a', 'ok_hosts', 'b'),
        edge('b', 'ok_hosts', 'a'),
      ],
    } as unknown as Doc;
    expect(stepsOf(loop)).toEqual(['A', 'B']);
    const ids = Array.from({ length: 30 }, (_, i) => `s${i}`);
    const long = {
      nodes: [node('start', 'start'), ...ids.map((id) => node(id))],
      edges: [
        edge('start', 'ok_hosts', 's0'),
        ...ids.slice(1).map((id, i) => edge(`s${i}`, 'ok_hosts', id)),
      ],
    } as unknown as Doc;
    expect(stepsOf(long)).toHaveLength(STEPS_SHOWN);
    expect(stepsOf({ nodes: [], edges: [] } as unknown as Doc)).toEqual([]);
  });
});
