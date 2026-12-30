// AFS-569: renaming a group or host in an inventory names the operations, forms and schedules that
// still use the old name; its variables are still there in the preview. On SQLite, and PostgreSQL
// when AFS_TEST_POSTGRES_URL is set.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/server/app';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import type { Config } from '../../src/server/config';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import type { NamedBy, StillNamed } from '../../src/server/inventory/stillNamedTypes';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { type TestRepo, testRepo } from './helpers/repo';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const FLOW = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');
const FILE = 'flows/hello.flow.yaml';
const PROD = 'inventories/prod/hosts.yml';
const HOSTS =
  'all:\n  children:\n    firewalls:\n      hosts:\n        fw-01:\n        fw-02:\n    edge:\n      hosts:\n        sw-edge-01:\n';
const root = mkdtempSync(join(tmpdir(), 'afs-still-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const postgres = process.env.AFS_TEST_POSTGRES_URL;
const databases: [string, Config['database'] | undefined][] = [
  ['SQLite', { kind: 'sqlite', file: ':memory:' }],
  ['PostgreSQL', postgres ? { kind: 'postgres', url: postgres } : undefined],
];

for (const [name, config] of databases)
  describe.skipIf(!config)(`what still uses a renamed group, on ${name}`, () => {
    let database: Database;
    let app: FastifyInstance;
    let sync: ProjectSync;
    let source: TestRepo;
    let token = '';
    let workspace = '';
    let project = '';
    const db = () => database.db;
    const post = async (url: string, body: object) =>
      (
        await app.inject({
          method: 'POST',
          url: `/api/v2${url}`,
          headers: { authorization: `Bearer ${token}` },
          payload: body,
        })
      ).json();
    const operation = async (input: object) => {
      const made = await post(`/projects/${project}/operations`, { flowFile: FILE, ...input });
      expect(made.id, JSON.stringify(made)).toBeTruthy();
      return made.id as string;
    };
    const set = (id: string, values: object) =>
      db().updateTable('launch_config').set(values).where('id', '=', id).execute();
    const said = (still: StillNamed[] | undefined) =>
      (still ?? []).map((s) => ({
        name: s.name,
        ...(s.now ? { now: s.now } : {}),
        by: s.by.map(
          (b: NamedBy) =>
            `${b.schedule ? `${b.schedule.name} of ` : ''}${b.operation.name}: ${b.where}${b.pinned ? ' (pinned)' : ''}`,
        ),
      }));

    beforeAll(async () => {
      database = openDatabase(config as Config['database']);
      await migrate(db() as never);
      await emptyWorkspaces(db());
      await emptyPeople(db());
      const log = createLogger({ level: 'silent', format: 'json', write: () => undefined });
      const git = new Git({ reposDir: join(root, `${name}-repos`), allowLocal: true });
      sync = new ProjectSync(db(), git, log);
      source = testRepo({
        [FILE]: FLOW,
        [PROD]: HOSTS,
        'inventories/prod/group_vars/firewalls.yml': 'ntp: 192.0.2.1\n',
        'inventories/lab/hosts.yml': HOSTS,
      });
      execFileSync('git', ['config', 'receive.denyCurrentBranch', 'updateInstead'], {
        cwd: source.dir,
      });
      workspace = (await createWorkspace(db(), { key: 'network', name: 'Network' })).id;
      const made = await createProject(
        db(),
        workspace,
        { key: 'edge', name: 'Edge', gitUrl: source.dir, pollSeconds: 0 },
        true,
      );
      project = made.id;
      await sync.sync(project);
      const dana = await createUser(db(), {
        login: 'dana',
        name: 'Dana Whitfield',
        password: 'x'.repeat(12),
        admin: true,
      });
      token = (await createToken(db(), dana.id, { name: 't' })).token;
      app = buildApp({
        log,
        database,
        instance: 'test',
        projects: { git, sync, allowLocal: true },
      });
      await app.ready();
    });
    afterAll(async () => {
      await app?.close();
      await sync?.stop();
      await database?.close();
      source?.remove();
    });

    it('names them before and at the save, and nothing that runs elsewhere', async () => {
      const rules = await operation({
        name: 'Monthly rules',
        inventory: PROD,
        inputs: { devices: 'firewalls' },
        limit: 'firewalls:!fw-02',
      });
      await set(rules, {
        form_title: 'Firewall rules',
        form_commit: 'a'.repeat(40),
        form_enabled: 1,
        form_asked_json: JSON.stringify([
          { name: 'devices', label: 'Firewalls', group: 'firewalls' },
        ]),
        form_scope: JSON.stringify({ allow: ['firewalls'], max: 2 }),
      });
      const now = new Date().toISOString();
      for (const [n, devices] of [
        ['Nightly', 'edge, firewalls'],
        ['Weekly', 'edge'],
      ])
        await db()
          .insertInto('schedule')
          .values({
            id: `s-${n}`,
            config_id: rules,
            name: n as string,
            kind: 'cron',
            cron: '0 1 * * *',
            timezone: 'UTC',
            once_at: null,
            enabled: 1,
            mode: null,
            inputs_json: JSON.stringify({ devices }),
            commit_id: null,
            missed: 'skip',
            overlap: 'skip',
            owner_id: 'u',
            owner_login: 'dana',
            next_at: null,
            last_at: null,
            last_result: null,
            last_detail: null,
            last_run_id: null,
            last_errors_json: null,
            off_why: null,
            firing_json: null,
            created_by: 'dana',
            created_at: now,
            updated_at: now,
          })
          .execute();
      // The same names of another inventory, and a value that only looks like the name.
      await operation({
        name: 'Lab',
        inventory: 'inventories/lab/hosts.yml',
        inputs: { devices: 'firewalls' },
      });
      await operation({ name: 'Edge', inventory: PROD, inputs: { devices: 'edge' } });
      const change = {
        inventory: PROD,
        ops: [{ op: 'rename_group', group: 'firewalls', to: 'fw_prod' }],
      };
      const expected = [
        {
          name: 'firewalls',
          now: 'fw_prod',
          by: [
            // AFS-569: its form runs the older commit with these: they wait for its next update.
            'Monthly rules: its limit (pinned)',
            'Monthly rules: its start value of devices (pinned)',
            'Monthly rules: its form offers the hosts of it for Firewalls (pinned)',
            'Monthly rules: the devices its runs may touch (pinned)',
            // A schedule is not held to the published commit.
            'Nightly of Monthly rules: its value of devices',
          ],
        },
      ];
      const preview = await post(`/projects/${project}/inventory/changes`, {
        ...change,
        preview: true,
      });
      expect(said(preview.stillNamed)).toEqual(expected);
      const group = preview.model.groups.find((g: { name: string }) => g.name === 'fw_prod');
      expect(group.vars.map((v: { key: string }) => v.key)).toEqual(['ntp']);
      expect(preview.model.problems).toEqual([]);

      const other = await post(`/projects/${project}/inventory/changes`, {
        inventory: PROD,
        preview: true,
        ops: [{ op: 'set_var', group: 'firewalls', key: 'ntp', value: '192.0.2.2' }],
      });
      expect(other).not.toHaveProperty('stillNamed');

      const saved = await post(`/projects/${project}/inventory/changes`, change);
      expect(saved.commit, JSON.stringify(saved)).toBeTruthy();
      expect(said(saved.stillNamed)).toEqual(expected);
    });

    it("names them for a workspace's inventory, changed by ops or as text", async () => {
      const made = await post(`/workspaces/${workspace}/inventories`, {
        name: 'Production',
        text: HOSTS,
      });
      const backup = await operation({
        name: 'Backup',
        inventoryId: made.id,
        inputs: { devices: 'firewalls' },
      });
      await set(backup, { commit_id: null });
      const by = ['Backup: its start value of devices'];
      const removed = await post(`/inventories/${made.id}/changes`, {
        base: 1,
        preview: true,
        text: HOSTS.replace('firewalls', 'fw_prod'),
      });
      expect(said(removed.stillNamed)).toEqual([{ name: 'firewalls', by }]);
      expect(removed).not.toHaveProperty('gone');
      const saved = await post(`/inventories/${made.id}/changes`, {
        base: 1,
        ops: [{ op: 'rename_group', group: 'firewalls', to: 'fw_prod' }],
      });
      expect(saved.inventory.version).toBe(2);
      expect(said(saved.stillNamed)).toEqual([{ name: 'firewalls', now: 'fw_prod', by }]);
    });
  });
