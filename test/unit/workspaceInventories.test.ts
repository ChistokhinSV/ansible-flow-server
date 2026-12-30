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
import {
  modelOfText,
  restoreMasked,
  WorkspaceInventories,
} from '../../src/server/inventories/store';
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

  it('AFS-569: a text over a colleague’s version: Check and the note say what it undoes', async () => {
    const lab = (address: string) => `all:\n  hosts:\n    fw-01: { ansible_host: ${address} }\n`;
    const made = await call('POST', `/workspaces/${workspace}/inventories`, {
      name: 'Undone',
      text: lab('192.0.2.10'),
    });
    const at = `/inventories/${made.json.id}`;
    const theirs = await call('POST', `${at}/changes`, { base: 1, text: lab('192.0.2.77') });
    expect(theirs.json.lines).toEqual([
      'Change ansible_host of fw-01 from 192.0.2.10 to 192.0.2.77.',
    ]);
    const mine = { base: 2, begun: 1, text: `${lab('192.0.2.10')}    fw-02: {}\n` };
    const undoes =
      'Change ansible_host of fw-01 from 192.0.2.77 to 192.0.2.10: this undoes what was saved after version 1.';
    const checked = await call('POST', `${at}/changes`, { ...mine, preview: true });
    expect(checked.json.lines).toEqual([undoes, 'Add host fw-02.']);
    const saved = await call('POST', `${at}/changes`, mine);
    expect(saved.json.lines).toEqual([undoes, 'Add host fw-02.']);
    expect((await call('GET', `${at}/versions`)).json[0].note).toBe(`${undoes} Add host fw-02.`);
  });

  it('AFS-575: the same change once more, its answer lost, is saved; another one is refused', async () => {
    const lab = 'all:\n  hosts:\n    fw-01: { ansible_password: fictional-one }\n';
    const made = await call('POST', `/workspaces/${workspace}/inventories`, {
      name: 'Lost answer',
      text: lab,
    });
    const at = `/inventories/${made.json.id}`;
    // With a hidden value kept, and one typed.
    const shown = (await call('GET', at)).json.text as string;
    const text = `${shown}    fw-02: { ansible_password: fictional-two }\n`;
    expect((await call('POST', `${at}/changes`, { base: 1, text })).status).toBe(201);
    const again = await call('POST', `${at}/changes`, { base: 1, text });
    expect([again.status, again.json.unchanged, again.json.inventory?.version]).toEqual([
      200,
      true,
      2,
    ]);
    const asked = await call('POST', `${at}/changes`, { base: 1, text, preview: true });
    expect([asked.status, asked.json.base, asked.json.lines]).toEqual([200, 2, []]);
    const other = text.replace('fictional-two', 'fictional-three');
    expect((await call('POST', `${at}/changes`, { base: 1, text: other })).status).toBe(409);

    const ops = [{ op: 'add_host', host: 'fw-03', group: 'edge' }];
    const grown = [{ op: 'add_group', group: 'edge' }, ...ops];
    expect((await call('POST', `${at}/changes`, { base: 2, ops: grown })).status).toBe(201);
    const once = await call('POST', `${at}/changes`, { base: 2, ops: grown });
    expect([once.status, once.json.inventory?.version]).toEqual([200, 3]);
    expect((await call('POST', `${at}/changes`, { base: 2, ops })).status).toBe(409);

    const { updatedAt } = (await call('GET', at)).json.inventory;
    const name = { name: 'Lost answers', updatedAt };
    expect((await call('PATCH', at, name)).status).toBe(200);
    expect((await call('PATCH', at, name)).status).toBe(200);
    expect((await call('PATCH', at, { ...name, description: 'Mine' })).status).toBe(409);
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

  it('gives back hidden values by host over the API, and answers none in any way', async () => {
    const host = (name: string, n: number) =>
      `    ${name}:\n      ansible_ssh_pass: leak-${n}\n      login: {user: dana, password: leak-in-${n}}\n`;
    const text = `all:\n  hosts:\n${host('fw-01', 1)}${host('fw-02', 2)}`;
    const made = await call('POST', '/workspaces/net/inventories', { name: 'Secrets', text });
    const id = made.json.id as string;
    const stored = async () =>
      (
        await db()
          .selectFrom('workspace_inventory')
          .select('text')
          .where('id', '=', id)
          .executeTakeFirstOrThrow()
      ).text;
    const said: string[] = [];
    const ask = async (method: string, path: string, body?: unknown, who?: string) => {
      const reply = await call(method, path, body, who);
      said.push(JSON.stringify(reply.json));
      return reply;
    };
    for (let round = 0; round < 2; round++) {
      const read = (await ask('GET', `/inventories/${id}`)).json;
      const base = read.inventory.version as number;
      const lines = (read.text as string).split('\n');
      // The first host after the second, by hand.
      const turned = [...lines.slice(0, 2), ...lines.slice(5, 8), ...lines.slice(2, 5), ''].join(
        '\n',
      );
      const change = { base, text: turned };
      const planned = await ask('POST', `/inventories/${id}/changes`, {
        ...change,
        preview: true,
      });
      expect(planned.status).toBe(200);
      expect((await ask('POST', `/inventories/${id}/changes`, change)).status).toBe(201);
      const now = await stored();
      expect(now).toContain(host('fw-01', 1));
      expect(now).toContain(host('fw-02', 2));
      // On another host: refused, naming it.
      const other = await ask('POST', `/inventories/${id}/changes`, {
        base: base + 1,
        text: turned.replace('fw-02:', 'fw-03:'),
      });
      expect(other.status).toBe(422);
      expect(other.json).toMatchObject({ field: 'text' });
      expect(other.json.message).toMatch(/ansible_ssh_pass of host fw-03/);
      expect(await stored()).toBe(now);
    }
    await ask('GET', `/inventories/${id}/versions/1`);
    await ask('GET', `/inventories/${id}`, undefined, 'omar');
    const high = 'all:\n  hosts:\n    ansible_ssh_pass: leak\n';
    expect((await ask('POST', `/inventories/${id}/changes`, { base: 3, text: high })).status).toBe(
      422,
    );
    const audit = await db().selectFrom('audit_entry').selectAll().execute();
    said.push(JSON.stringify(audit));
    expect(said.filter((t) => t.includes('leak'))).toEqual([]);
    expect((await call('DELETE', `/inventories/${id}`)).status).toBe(200);
  });

  it('AFS-569: a large inventory is read once per version, not for each request', async () => {
    const text = (n: number) =>
      `all:\n  hosts:\n${Array.from({ length: n }, (_, i) => `    sw-${i}:\n      site: a\n`).join('')}`;
    const store = new WorkspaceInventories(db());
    const made = await store.create(workspace, { name: 'Large', text: text(3000) }, 'dana');
    const time = async () => {
      const from = performance.now();
      const read = await store.read(made.id);
      return { ms: performance.now() - from, hosts: read.model.hosts.length, of: read.inventory };
    };
    const reads = [await time(), await time(), await time()];
    expect(reads.map((r) => [r.hosts, r.of.hosts])).toEqual(Array(3).fill([3000, 3000]));
    const from = performance.now();
    await modelOfText(text(3000));
    expect(Math.min(...reads.map((r) => r.ms))).toBeLessThan((performance.now() - from) / 2);
    await store.save(made.id, { base: 1, text: text(5) }, 'dana');
    expect((await time()).hosts).toBe(5);
    await store.delete(made.id);
  });

  it('shows a script only to who may change it', async () => {
    const script = '#!/usr/bin/env python3\nurl = open_it("leak")\nTOKEN = "leak"\n';
    const made = await call('POST', '/workspaces/net/inventories', {
      name: 'Script',
      kind: 'dynamic',
      text: script,
    });
    const id = made.json.id as string;
    expect((await call('GET', `/inventories/${id}`)).json.text).toContain('open_it');
    for (const path of [`/inventories/${id}`, `/inventories/${id}/versions/1`]) {
      const read = await call('GET', path, undefined, 'omar');
      expect(read.status).toBe(200);
      expect(JSON.stringify(read.json)).not.toContain('leak');
    }
    const broken = await call('POST', `/inventories/${id}/changes`, {
      base: 1,
      text: 'plugin: amazon.aws.aws_ec2\nsecret_key: "leak\n',
    });
    expect(broken.status).toBe(422);
    expect(broken.json.message).toMatch(/does not read as YAML at line/);
    expect((await call('DELETE', `/inventories/${id}`)).status).toBe(200);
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
