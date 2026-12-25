// Workspace inventories (AFS-424): kept on the server, changed by ops or as text, each save a
// version; secret-looking values never reach a reader, and a text saved back keeps the values it
// was shown masked. An operation that names one runs with its newest version at launch, and the
// run's job gets that version's text even after later saves.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGrant } from '../../src/server/access/grants';
import { buildApp } from '../../src/server/app';
import { listAudit } from '../../src/server/audit/store';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { restoreMasked, WorkspaceInventories } from '../../src/server/inventories/store';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace, type Project } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { type TestRepo, testRepo } from './helpers/repo';

const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const FILE = 'flows/hello.flow.yaml';
const FLOW = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');
const TEXT = `all:
  children:
    edge:
      hosts:
        sw-edge-01:
          ansible_host: 192.0.2.21
          ansible_password: n0t-a-real-one
    fw:
      hosts:
        fw-01: {}
`;
const HIDDEN = 'n0t-a-real-one';
type Loose = ReturnType<typeof JSON.parse>;

describe('workspace inventories', () => {
  const root = mkdtempSync(join(tmpdir(), 'afs-ws-inv-'));
  let database: Database;
  let app: FastifyInstance;
  let url: string;
  let source: TestRepo;
  let project: Project;
  let sync: ProjectSync;
  let queue: RunQueue;
  let workspace: string;
  let inventory = '';
  const tokens: Record<string, string> = {};
  const db = () => database.db;

  const call = async (method: string, path: string, body?: unknown, who = 'dana') => {
    const reply = await fetch(`${url}/api/v2${path}`, {
      method,
      headers: {
        authorization: `Bearer ${tokens[who]}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: reply.status, json: (await reply.json().catch(() => undefined)) as Loose };
  };

  beforeAll(async () => {
    database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    await migrate(database.db as never);
    await emptyWorkspaces(db());
    await emptyPeople(db());
    const log = createLogger({ level: 'silent', format: 'json', write: () => undefined });
    const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
    sync = new ProjectSync(db(), git, log);
    queue = new RunQueue(db(), database.kind, key, { maxRuns: 50, perProject: 50 });
    source = testRepo({ [FILE]: FLOW, 'inventory/hosts.yaml': 'all:\n  hosts:\n    fw-01: {}\n' });
    workspace = (await createWorkspace(db(), { key: 'net', name: 'Network' })).id;
    project = (await sync.sync(
      (
        await createProject(
          db(),
          workspace,
          { key: 'edge', name: 'Edge', gitUrl: source.dir, pollSeconds: 0 },
          true,
        )
      ).id,
    )) as Project;
    for (const [login, admin] of [
      ['dana', true],
      ['omar', false],
    ] as const) {
      const u = await createUser(db(), { login, name: login, password: 'x'.repeat(12), admin });
      tokens[login] = (await createToken(db(), u.id, { name: 't' })).token;
    }
    await createGrant(db(), workspace, { user: 'omar', level: 'ro' }, 'dana');
    app = buildApp({
      log,
      database,
      instance: 'test',
      masterKey: key,
      runs: queue,
      projects: { git, sync, allowLocal: true },
    });
    url = await app.listen({ host: '127.0.0.1', port: 0 });
  });
  afterAll(async () => {
    await app?.close();
    await sync?.stop();
    await database?.close();
    source?.remove();
    rmSync(root, { recursive: true, force: true });
  });

  it('keeps an inventory: masked when read, refused when Ansible would refuse it', async () => {
    const made = await call('POST', `/workspaces/net/inventories`, { name: 'Lab', text: TEXT });
    expect(made.status).toBe(201);
    inventory = made.json.id;
    expect(made.json).toMatchObject({ name: 'Lab', version: 1, hosts: 2, groups: 2, usedBy: [] });
    const read = await call('GET', `/inventories/${inventory}`);
    expect(read.status).toBe(200);
    expect(read.json.mayChange).toBe(true);
    expect(read.json.text).toContain('ansible_host: 192.0.2.21');
    expect(JSON.stringify(read.json)).not.toContain(HIDDEN);
    expect((await call('POST', `/workspaces/net/inventories`, { name: 'Lab' })).status).toBe(409);
    const bad = await call('POST', `/workspaces/net/inventories`, {
      name: 'Bad',
      text: 'all:\n  hosts: [fw-01\n',
    });
    expect(bad.status).toBe(422);
    // Read-only on the workspace: read, not changed.
    expect((await call('GET', `/inventories/${inventory}`, undefined, 'omar')).json.mayChange).toBe(
      false,
    );
    expect(
      (await call('POST', `/inventories/${inventory}/changes`, { base: 1, ops: [] }, 'omar'))
        .status,
    ).toBe(403);
  });

  it('changes by ops as a new version; a preview writes nothing; an old base is refused', async () => {
    const ops = [{ op: 'add_host', host: 'sw-edge-02', group: 'edge' }];
    const preview = await call('POST', `/inventories/${inventory}/changes`, {
      base: 1,
      ops,
      preview: true,
    });
    expect(preview.status).toBe(200);
    expect(preview.json.lines[0]).toContain('sw-edge-02');
    expect(preview.json.text).toContain('sw-edge-02');
    expect(JSON.stringify(preview.json)).not.toContain(HIDDEN);
    expect((await call('GET', `/inventories/${inventory}`)).json.inventory.version).toBe(1);
    // A variable goes into the one file, never to host_vars/.
    const saved = await call('POST', `/inventories/${inventory}/changes`, {
      base: 1,
      ops: [...ops, { op: 'set_var', host: 'sw-edge-02', key: 'site', value: 'lab-a' }],
    });
    expect(saved.status).toBe(201);
    expect(saved.json.inventory.version).toBe(2);
    expect((await call('GET', `/inventories/${inventory}`)).json.text).toContain('site: lab-a');
    const stale = await call('POST', `/inventories/${inventory}/changes`, { base: 1, ops });
    expect(stale.status).toBe(409);
    const audit = await listAudit(db(), { action: 'inventory.change' });
    // The save is recorded once; the preview not at all; the refusals as refusals.
    expect(audit.entries.filter((e) => e.result === 'ok')).toHaveLength(1);
    expect(audit.entries.filter((e) => e.result !== 'ok').map((e) => e.status)).toEqual(
      expect.arrayContaining([403, 409]),
    );
  });

  it('saves text shown masked without losing the hidden value', async () => {
    const shown = (await call('GET', `/inventories/${inventory}`)).json.text as string;
    const edited = shown.replace('fw-01: {}', 'fw-01: {}\n        fw-02: {}');
    const checked = await call('POST', `/inventories/${inventory}/changes`, {
      base: 2,
      text: edited,
      preview: true,
    });
    expect(checked.json.lines).toEqual(['Add host fw-02.']);
    const saved = await call('POST', `/inventories/${inventory}/changes`, {
      base: 2,
      text: edited,
    });
    expect(saved.status).toBe(201);
    const v3 = await db()
      .selectFrom('workspace_inventory')
      .select('text')
      .where('id', '=', inventory)
      .executeTakeFirstOrThrow();
    expect(v3.text).toContain(`ansible_password: ${HIDDEN}`);
    expect(v3.text).toContain('fw-02');
    // A hidden value whose line was changed is refused, not saved as the mask.
    expect(() => restoreMasked(shown.replace('ansible_password:', 'ansible_pass:'), TEXT)).toThrow(
      /hidden value/,
    );
    const versions = await call('GET', `/inventories/${inventory}/versions`);
    expect(versions.json.map((v: Loose) => v.version)).toEqual([3, 2, 1]);
    const one = await call('GET', `/inventories/${inventory}/versions/1`);
    expect(one.json.text).not.toContain(HIDDEN);
  });

  it('takes one of several saves made at once against one version, whatever kind each is', async () => {
    const made = await call('POST', `/workspaces/net/inventories`, { name: 'Busy', text: TEXT });
    const id = made.json.id as string;
    const store = new WorkspaceInventories(db());
    const text = async () =>
      (
        await db()
          .selectFrom('workspace_inventory')
          .select('text')
          .where('id', '=', id)
          .executeTakeFirstOrThrow()
      ).text;
    for (let round = 0; round < 8; round++) {
      const { version: base } = await store.get(id);
      const was = await text();
      const host = (n: number) => `new-${round}-${n}`;
      const add = (n: number) => ({ op: 'add_host' as const, host: host(n), group: 'fw' });
      const saves = [
        store.save(id, { base, ops: [add(0)] }, 'dana'),
        store.save(
          id,
          { base, text: was.replace('fw-01: {}', `fw-01: {}\n        ${host(1)}: {}`) },
          'omar',
        ),
        store.save(id, { base, ops: [add(2)] }, 'dana'),
        ...(base > 1 ? [store.restore(id, 1, base, 'omar')] : []),
        store.save(id, { base, ops: [add(4)] }, 'omar'),
      ];
      const done = await Promise.allSettled(saves);
      const said = done.flatMap((r, n) => (r.status === 'fulfilled' ? [n] : []));
      expect(said, `round ${round}`).toHaveLength(1);
      for (const r of done)
        if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'conflict' });
      expect((await store.get(id)).version).toBe(base + 1);
      // What the one told "saved" made is there.
      const n = said[0] as number;
      if (base > 1 && n === 3) expect(await text()).toBe(TEXT);
      else expect(await text()).toContain(host(base > 1 ? n : n === 3 ? 4 : n));
    }
    expect((await call('DELETE', `/inventories/${id}`)).status).toBe(200);
  });

  it('runs an operation with its newest version, and the job gets the text it was launched with', async () => {
    const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
    const op = await new LaunchConfigs(db(), git).create(project.id, {
      name: 'Hello',
      flowFile: FILE,
      inventoryId: inventory,
      inputs: { devices: ['fw-01'] },
    });
    expect(op.inventoryId).toBe(inventory);
    // A file and a workspace inventory at once is refused.
    await expect(
      new LaunchConfigs(db(), git).create(project.id, {
        name: 'Both',
        flowFile: FILE,
        inventory: 'inventory/hosts.yaml',
        inventoryId: inventory,
      }),
    ).rejects.toThrow(/not both/);
    expect((await call('DELETE', `/inventories/${inventory}`)).status).toBe(409);

    const check = await call('POST', `/operations/${op.id}/check`, {});
    expect(check.json.form.workspaceInventory).toEqual({ id: inventory, name: 'Lab', version: 3 });
    expect(check.json.form.inventory).toBeUndefined();
    const launched = await call('POST', `/operations/${op.id}/launch`, {});
    expect(launched.status).toBe(201);
    // Saved again after the launch: the run keeps version 3.
    await call('POST', `/inventories/${inventory}/changes`, {
      base: 3,
      ops: [{ op: 'remove_host', host: 'fw-02' }],
    });
    const job = await queue.claim('w');
    expect(job?.run.workspaceInventory).toEqual({ id: inventory, name: 'Lab', version: 3 });
    expect(job?.inventoryText).toContain('fw-02');
    expect(job?.inventoryText).toContain(HIDDEN);
    await queue.finish(job?.run.id as string, job?.token as string, 'failed');

    // Picking a file lets go of the workspace inventory; then it can be deleted.
    const changed = await new LaunchConfigs(db(), git).update(op.id, {
      inventory: 'inventory/hosts.yaml',
    });
    expect(changed.inventoryId).toBeUndefined();
    const gone = await call('DELETE', `/inventories/${inventory}`);
    expect(gone.status).toBe(200);
    expect(
      await db()
        .selectFrom('workspace_inventory_version')
        .select('version')
        .where('inventory_id', '=', inventory)
        .execute(),
    ).toEqual([]);
  });
});
