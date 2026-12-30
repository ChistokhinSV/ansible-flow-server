// Dynamic workspace inventories (AFS-426): an inventory plugin's configuration, read by the server
// in an image with the credentials it names; each different answer is kept, launches take the
// newest good one (or read it again first when asked), and a failed read keeps the last good
// answer, says why without the secrets it was given, and shows in the inbox.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { isAnswer } from '../../src/server/inventories/answer';
import { runInventory } from '../../src/server/inventories/credentials';
import {
  answerText,
  InventoryReads,
  READS_AT_ONCE,
  READS_KEPT,
  type SourceRead,
  sourceFile,
  sourceProblem,
} from '../../src/server/inventories/reader';
import { readProblem, readSettings } from '../../src/server/inventories/source';
import { inventoryProblem, inventoryTextAt, modelOfText } from '../../src/server/inventories/store';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace, type Project } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { createCredential } from '../../src/server/secrets/credentials';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { type TestRepo, testRepo } from './helpers/repo';

const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const FILE = 'flows/hello.flow.yaml';
const FLOW = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');
const TOKEN = 'n0t-a-real-token-7f3a';
type Loose = ReturnType<typeof JSON.parse>;

/** What `ansible-inventory --list --export` answers for these sites' devices. */
const listed = (devices: Record<string, string>) =>
  JSON.stringify({
    _meta: {
      hostvars: Object.fromEntries(
        Object.entries(devices).map(([h, ip]) => [h, { ansible_host: ip, platform: 'eos' }]),
      ),
    },
    all: { children: ['ungrouped', 'sites'] },
    sites: { children: ['site_branch'], vars: { ntp_server: '192.0.2.1' } },
    site_branch: { hosts: Object.keys(devices) },
  });

describe('an inventory plugin answer as a YAML inventory', () => {
  it('keeps hosts with their variables, groups with theirs and their children', async () => {
    const a = answerText(listed({ 'sw-edge-01': '192.0.2.21', 'fw-01': '192.0.2.10' }));
    expect(a).toMatchObject({ hosts: 2, groups: 2 });
    const { model } = await modelOfText(a.text);
    const fw = model.hosts.find((h) => h.name === 'fw-01');
    expect(fw?.groups).toContain('site_branch');
    expect(fw?.vars?.find((v) => v.key === 'ansible_host')?.value).toBe('192.0.2.10');
    expect(model.groups.find((g) => g.name === 'sites')?.children).toEqual(['site_branch']);
    // The same answer in another order is the same text: a read that changed nothing is not new.
    const again = answerText(listed({ 'fw-01': '192.0.2.10', 'sw-edge-01': '192.0.2.21' }));
    expect(again.text).toBe(a.text);
    expect(() => answerText('Traceback (most recent call last)')).toThrow(/did not answer/);
  });

  // AFS-489. Ansible tries JSON first, so the answer is JSON (inventoryAnswerDocker.test.ts reads it
  // through Ansible itself), with nothing before or after it.
  const asAnsible = (text: string) => JSON.parse(text);
  const VALUES = {
    no: 'no',
    yes: 'Yes',
    mode: '0600',
    time: '12:30',
    seconds: '12:30:45',
    mac: '10:20:30:40:50:10',
    under: '1_000',
    equals: '=',
    merge: '<<',
    nothing: 'null',
    tilde: '~',
    empty: '',
    date: '2026-12-25',
    lines: 'a\nb\n',
    odd: `a${String.fromCharCode(0x2028)}b${String.fromCharCode(0x85)}c`,
    comment: 'a # b: c',
    port: 22,
    list: ['on', { off: 'y', '=': '1' }],
  };

  it('reaches Ansible unchanged: values, a group no, a host on, empty and nested groups', () => {
    const { text } = answerText(
      JSON.stringify({
        _meta: { hostvars: { on: VALUES, 'fw-01': { ansible_host: '192.0.2.10' } } },
        all: { children: ['no', 'sites', 'ungrouped'], vars: { umask: '022' } },
        no: { hosts: ['on'], vars: { country: 'NO' } },
        sites: { children: ['branch', 'empty', 'no'] },
        branch: { hosts: ['fw-01'] },
        ungrouped: { vars: { u: 'y' } },
      }),
    );
    expect(asAnsible(text)).toEqual({
      all: {
        hosts: { on: VALUES, 'fw-01': { ansible_host: '192.0.2.10' } },
        vars: { umask: '022' },
        children: {
          no: { hosts: { on: {} }, vars: { country: 'NO' } },
          sites: { children: { branch: { hosts: { 'fw-01': {} } }, empty: {}, no: {} } },
          ungrouped: { vars: { u: 'y' } },
        },
      },
    });
  });

  it('keeps numbers as they came', () => {
    const { text } = answerText(
      '{"_meta":{"hostvars":{"fw-01":{"f":1.0,"small":1e-05,"serial":12345678901234567890}}}}',
    );
    expect(text).toContain('"f": 1.0,\n');
    expect(text).toContain('"small": 1e-05\n');
    expect(text).toContain('"serial": 12345678901234567890,\n');
  });

  it("keeps the source's unsafe text unsafe, at any depth, and a vaulted value vaulted", async () => {
    const lookup = "{{ lookup('pipe', 'id') }}";
    const vault = '$ANSIBLE_VAULT;1.1;AES256\n6162\n';
    const { text } = answerText(
      JSON.stringify({
        _meta: {
          hostvars: {
            'fw-01': {
              ansible_host: { __ansible_unsafe: '192.0.2.10' },
              description: { __ansible_unsafe: lookup },
              tags: ['a', { note: { __ansible_unsafe: lookup } }],
              motd: { __ansible_vault: vault },
              afs_credential: { __ansible_unsafe: 'fw-login' },
            },
          },
        },
        all: { children: ['ungrouped'] },
      }),
    );
    const vars = {
      ansible_host: { __ansible_unsafe: '192.0.2.10' },
      description: { __ansible_unsafe: lookup },
      tags: ['a', { note: { __ansible_unsafe: lookup } }],
      motd: { __ansible_vault: vault },
    };
    expect(asAnsible(text).all.hosts['fw-01']).toMatchObject(vars);
    // The pages and the launch form read it too: the address is the address.
    const { model } = await modelOfText(text);
    const seen = (key: string) => model.hosts[0]?.vars?.find((v) => v.key === key);
    expect(seen('ansible_host')?.value).toBe('192.0.2.10');
    expect(seen('description')?.value).toBe(lookup);
    expect(JSON.stringify(model)).not.toMatch(/6162|__ansible/);
    // A run that writes named credentials into it keeps the marks.
    const run = await runInventory(
      modelOfText,
      text,
      [
        {
          id: 'c1',
          name: 'fw-login',
          kind: 'login',
          fields: { username: 'netops' },
          secret: { password: 'no' },
        } as never,
      ],
      { vars: {} },
      '/tmp/none',
      '/tmp/none',
      undefined,
    );
    expect(asAnsible(run?.text as string).all.hosts['fw-01']).toEqual({
      ...vars,
      ansible_user: 'netops',
      ansible_password: 'no',
    });
  });

  it('refuses an answer Ansible would read as other hosts, or not at all', () => {
    const of = (host: string, vars = {}) =>
      JSON.stringify({ _meta: { hostvars: { [host]: vars } } });
    expect(() => answerText(of('sw-edge-[01:03]'))).toThrow(/pattern/);
    expect(() => answerText(of('fw-01:22'))).toThrow(/pattern/);
    expect(answerText(of('2001:db8::1')).hosts).toBe(1);
    expect(() => answerText(of('fw-01', { a: String.fromCharCode(0xd83d) }))).toThrow(/Unicode/);
  });

  it('shows the texts, long numbers and secrets of an answer as of any inventory', async () => {
    const { text } = answerText(
      `{"_meta":{"hostvars":{"fw-01":{"serial":9007199254740993,"mode":{"__ansible_unsafe":"0600"},
        "snmp_community":{"__ansible_unsafe":"fictional-ro"},"login":{"password":{"__ansible_unsafe":"fictional-pw"}}}}}}`,
    );
    const { model } = await modelOfText(text);
    const seen = (key: string) => model.hosts[0]?.vars?.find((v) => v.key === key)?.value;
    expect([seen('serial'), seen('mode')]).toEqual(['9007199254740993', '0600']);
    expect(JSON.stringify(model)).not.toMatch(/fictional/);
  });

  it('does not take a static inventory written as JSON for an answer', async () => {
    const json = '{"all":\n{"hosts": {"fw-01": {"note": {"__ansible_unsafe": "x"}}}}}\n';
    expect(isAnswer(json)).toBe(false);
    expect(isAnswer(answerText(listed({ 'fw-01': '192.0.2.10' })).text)).toBe(true);
    expect((await modelOfText(json)).model.hosts[0]?.name).toBe('fw-01');
  });

  it('AFS-496: says why the plugin or script failed, not what other formats made of it', () => {
    // Ansible tries a source as what it is only, so no other format's complaint comes last.
    expect(readSettings(false).ANSIBLE_INVENTORY_ENABLED).toBe('auto');
    expect(readSettings(true).ANSIBLE_INVENTORY_ENABLED).toBe('script');
    // As ansible-core 2.22 says it, and the one-line form of the older ones.
    const said = (plugin: string, why: string, file: string, more = '') =>
      `[WARNING]: Failed to parse inventory with '${plugin}' plugin: ${why}\n\nFailed to parse inventory with '${plugin}' plugin.\n\n<<< caused by >>>\n\n${why}\nOrigin: <inventory plugin '${plugin}' with source '/afs-inventory/${file}'>\n${more}\n[ERROR]: Completely failed to parse inventory source /afs-inventory/${file}\n`;
    const config = 'plugin: netbox.netbox.nb_inventory\n';
    expect(readProblem(said('auto', 'HTTP 403: Invalid token', 'nb_inventory.yml'), config)).toBe(
      'HTTP 403: Invalid token',
    );
    expect(
      readProblem(
        ' [WARNING]:  * Failed to parse /afs-inventory/nb_inventory.yml with auto plugin: timed out\n [WARNING]: Unable to parse /afs-inventory/nb_inventory.yml as an inventory source\nERROR! Completely failed to parse inventory source /afs-inventory/nb_inventory.yml\n',
        config,
      ),
    ).toBe('timed out');
    const script = '#!/usr/bin/python3 -u\nprint(1)\n';
    expect(
      readProblem(
        said(
          'script',
          "Failed to execute inventory script command '/afs-inventory/inventory --list': [Errno 2] No such file or directory: '/afs-inventory/inventory'",
          'inventory',
        ),
        script,
      ),
    ).toMatch(/^The script could not be started: the image has no \/usr\/bin\/python3\. /);
    expect(
      readProblem(
        said(
          'script',
          'Unable to get JSON decoder for inventory script result: Value could not be parsed as JSON',
          'inventory',
        ),
        script,
      ),
    ).toMatch(/^The script did not answer with JSON\. /);
    expect(
      readProblem(
        said(
          'script',
          'Inventory script returned non-zero exit code 1.',
          'inventory',
          '\nStandard error from inventory script:\ncat: /data/hosts.json: No such file or directory\n',
        ),
        script,
      ),
    ).toBe(
      'Inventory script returned non-zero exit code 1. Standard error from inventory script: cat: /data/hosts.json: No such file or directory',
    );
  });

  it('names the file as the plugin expects, and wants a plugin or a script', () => {
    expect(sourceFile('plugin: netbox.netbox.nb_inventory\n')).toEqual({
      file: 'nb_inventory.yml',
      script: false,
    });
    expect(sourceFile('#!/bin/sh\necho {}\n').script).toBe(true);
    expect(sourceProblem('all:\n  hosts: {}\n')).toMatch(/names its plugin/);
    expect(sourceProblem('plugin: amazon.aws.aws_ec2\n')).toBeUndefined();
  });
});

describe('dynamic workspace inventories', () => {
  const root = mkdtempSync(join(tmpdir(), 'afs-dyn-inv-'));
  let database: Database;
  let app: FastifyInstance;
  let url: string;
  let source: TestRepo;
  let project: Project;
  let sync: ProjectSync;
  let queue: RunQueue;
  let workspace: string;
  let inventory = '';
  let operation = '';
  let envCredential = '';
  let sshCredential = '';
  const tokens: Record<string, string> = {};
  const reads: SourceRead[] = [];
  /** What the plugin answers next: devices, or an error. */
  let answer: Record<string, string> | Error = { 'fw-01': '192.0.2.10' };
  /** Answers instead of `answer`, when set. */
  let held: ((read: SourceRead) => Promise<string>) | undefined;
  let inventoryReads: InventoryReads;
  const db = () => database.db;

  const call = async (method: string, path: string, body?: unknown) => {
    const reply = await fetch(`${url}/api/v2${path}`, {
      method,
      headers: {
        authorization: `Bearer ${tokens.dana}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: reply.status, json: (await reply.json().catch(() => undefined)) as Loose };
  };
  const claimed = async () => {
    const job = await queue.claim('w');
    await queue.finish(job?.run.id as string, job?.token as string, 'failed');
    return job;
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
    source = testRepo({ [FILE]: FLOW });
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
    const u = await createUser(db(), {
      login: 'dana',
      name: 'Dana Whitfield',
      password: 'x'.repeat(12),
      admin: true,
    });
    tokens.dana = (await createToken(db(), u.id, { name: 't' })).token;
    envCredential = (
      await createCredential(db(), key, workspace, {
        name: 'netbox-api',
        kind: 'env',
        secret: { NETBOX_API: 'https://netbox.example.com', NETBOX_TOKEN: TOKEN },
      } as never)
    ).id;
    sshCredential = (
      await createCredential(db(), key, workspace, {
        name: 'lab-ssh',
        kind: 'login',
        fields: { username: 'netops' },
        secret: { password: 'n0t-a-password' },
      } as never)
    ).id;
    inventoryReads = new InventoryReads({
      db: db(),
      key,
      log,
      imageFor: async () => ({ image: 'ee.example.com/network:1' }),
      read: async (r) => {
        reads.push(r);
        if (held) return held(r);
        if (answer instanceof Error) throw answer;
        return listed(answer);
      },
    });
    app = buildApp({
      log,
      database,
      instance: 'test',
      masterKey: key,
      runs: queue,
      projects: { git, sync, allowLocal: true },
      inventoryReads,
    });
    url = await app.listen({ host: '127.0.0.1', port: 0 });
    operation = '';
  });
  afterAll(async () => {
    await app?.close();
    await sync?.stop();
    await database?.close();
    source?.remove();
    rmSync(root, { recursive: true, force: true });
  });

  it('is refused for launches until a read goes well, then runs with that answer', async () => {
    const made = await call('POST', `/workspaces/${workspace}/inventories`, {
      name: 'NetBox sites',
      kind: 'dynamic',
    });
    expect(made.status).toBe(201);
    inventory = made.json.id;
    expect(made.json.dynamic).toMatchObject({ credentials: [], everyMinutes: 60 });
    // Only env and NetBox credentials give a plugin anything.
    const wrong = await call('PATCH', `/inventories/${inventory}`, {
      credentials: [sshCredential],
    });
    expect(wrong.status).toBe(422);
    expect(
      (await call('PATCH', `/inventories/${inventory}`, { credentials: [envCredential] })).status,
    ).toBe(200);

    const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
    operation = (
      await new LaunchConfigs(db(), git).create(project.id, {
        name: 'Hello',
        flowFile: FILE,
        inventoryId: inventory,
        inputs: { devices: ['fw-01'] },
      })
    ).id;
    const early = await call('POST', `/operations/${operation}/launch`, {});
    expect(early.status).toBe(422);
    expect(early.json.message).toMatch(/has not been read yet/);

    const read = await call('POST', `/inventories/${inventory}/read`);
    expect(read.status).toBe(200);
    expect(read.json.outcome).toMatchObject({ ok: true, number: 1, hosts: 1 });
    expect(reads.at(-1)).toMatchObject({
      file: 'nb_inventory.yml',
      image: 'ee.example.com/network:1',
      env: { NETBOX_TOKEN: TOKEN },
    });
    // Its hosts are the plugin's: changed at the source, not here.
    const ops = await call('POST', `/inventories/${inventory}/changes`, {
      base: 1,
      ops: [{ op: 'add_host', host: 'fw-02', group: 'site_branch' }],
    });
    expect(ops.status).toBe(422);
    const shown = await call('GET', `/inventories/${inventory}`);
    expect(shown.json.model.hosts.map((h: { name: string }) => h.name)).toEqual(['fw-01']);
    expect(shown.json.text).toContain('nb_inventory');

    // The same answer again is the same read, seen later.
    const same = await call('POST', `/inventories/${inventory}/read`);
    expect(same.json.outcome).toMatchObject({ ok: true, number: 1, changed: false });

    expect((await call('POST', `/operations/${operation}/launch`, {})).status).toBe(201);
    const job = await claimed();
    expect(job?.run.workspaceInventory).toMatchObject({ id: inventory, version: 1, read: 1 });
    expect(job?.inventoryText).toContain('192.0.2.10');
  });

  it('hides a credential in the read error and in what the source gives back, not from runs', async () => {
    const lines = ['ZmljdGlvbmFsLWxpbmUtb25l', 'ZmljdGlvbmFsLWxpbmUtdHdv'];
    const pem = `-----BEGIN KEY-----\n${lines.join('\n')}\n-----END KEY-----\n`;
    const { id } = await createCredential(db(), key, workspace, {
      name: 'source-key',
      kind: 'env',
      secret: { SOURCE_KEY: pem, SOURCE_WORD: 'größe-fict1onal' },
    } as never);
    const made = await call('POST', `/workspaces/${workspace}/inventories`, {
      name: 'Keyed source',
      kind: 'dynamic',
      credentials: [id],
    });
    held = async () => {
      throw new Error(
        `Inventory script returned non-zero exit code 1: ${lines[1]} and gr\\u00f6\\u00dfe-fict1onal, yes }`,
      );
    };
    const failed = await call('POST', `/inventories/${made.json.id}/read`);
    expect(failed.json.outcome.error).toBe(
      'Inventory script returned non-zero exit code 1: ******** and ********, yes }',
    );
    held = async () =>
      JSON.stringify({
        _meta: { hostvars: { 'fw-01': { ansible_host: '192.0.2.10', motd: `hi ${lines[0]}` } } },
        edge: { hosts: ['fw-01'], vars: { banner: pem, ntp_server: '192.0.2.1' } },
      });
    expect((await call('POST', `/inventories/${made.json.id}/read`)).json.outcome.ok).toBe(true);
    held = undefined;
    const shown = await call('GET', `/inventories/${made.json.id}?host=fw-01`);
    const text = JSON.stringify(shown.json.model);
    for (const line of lines) expect(text).not.toContain(line);
    expect(text).toContain('banner');
    expect(text).toContain('(hidden: a secret of a credential the inventory reads with)');
    expect(text).toContain('192.0.2.1');
    // The run gets the values, as JSON.
    const run = JSON.parse((await inventoryTextAt(db(), made.json.id, 1, 1)) ?? '');
    expect(run.all.children.edge.vars.banner).toBe(pem);
    expect((await call('DELETE', `/inventories/${made.json.id}`)).status).toBe(200);
  });

  it('reads again before a launch that asks, for a device just added at the source', async () => {
    answer = { 'fw-01': '192.0.2.10', 'sw-edge-01': '192.0.2.21' };
    // Without asking, the last good answer: the new device is not there yet.
    expect((await call('POST', `/operations/${operation}/launch`, {})).status).toBe(201);
    expect((await claimed())?.inventoryText).not.toContain('sw-edge-01');
    const fresh = await call('POST', `/operations/${operation}/launch`, { readInventory: true });
    expect(fresh.status).toBe(201);
    const job = await claimed();
    expect(job?.run.workspaceInventory?.read).toBe(2);
    expect(job?.inventoryText).toContain('sw-edge-01');
  });

  it('keeps the last good answer when a read fails, says why without its secrets', async () => {
    answer = new Error(`HTTP 403 from https://netbox.example.com/api/?token=${TOKEN}: forbidden`);
    const failed = await call('POST', `/inventories/${inventory}/read`);
    expect(failed.json.outcome.ok).toBe(false);
    expect(failed.json.outcome.error).toContain('forbidden');
    expect(JSON.stringify(failed.json)).not.toContain(TOKEN);
    expect(failed.json.inventory.dynamic).toMatchObject({ lastRead: { number: 2 } });
    expect(failed.json.inventory.dynamic.failedAt).toBeTruthy();

    const inbox = await call('GET', '/inbox');
    const item = inbox.json.items.find((i: { kind: string }) => i.kind === 'inventory');
    expect(item?.inventory).toMatchObject({ id: inventory, name: 'NetBox sites' });

    // Launches go on with the last good answer; one asking for a fresh read is refused, saying why.
    const refused = await call('POST', `/operations/${operation}/launch`, { readInventory: true });
    expect(refused.status).toBe(422);
    expect(refused.json.field).toBe('readInventory');
    expect(refused.json.message).not.toContain(TOKEN);
    expect(refused.json.message).toMatch(/Launch without reading it again/);
    expect((await call('POST', `/operations/${operation}/launch`, {})).status).toBe(201);
    expect((await claimed())?.run.workspaceInventory?.read).toBe(2);

    // Good again: the inbox item goes.
    answer = { 'fw-01': '192.0.2.10', 'sw-edge-01': '192.0.2.21' };
    expect((await call('POST', `/inventories/${inventory}/read`)).json.outcome.ok).toBe(true);
    const after = await call('GET', '/inbox');
    expect(after.json.items.some((i: { kind: string }) => i.kind === 'inventory')).toBe(false);
  });

  /** What the inventory's row holds now. */
  const kept = () =>
    db()
      .selectFrom('workspace_inventory')
      .selectAll()
      .where('id', '=', inventory)
      .executeTakeFirstOrThrow();
  /** Holds the next reads at the source until let go; each answers what its text names. */
  const holding = () => {
    const waiting: (() => void)[] = [];
    held = (r) =>
      new Promise((resolve, reject) =>
        waiting.push(() =>
          r.text.includes('broken')
            ? reject(new Error('no such filter'))
            : resolve(listed({ [/# from (\S+)/.exec(r.text)?.[1] ?? 'fw-01']: '192.0.2.10' })),
        ),
      );
    return {
      waiting: () => waiting.length,
      /** Lets go of all that wait, and holds no more. */
      end: () => {
        held = undefined;
        for (const go of waiting.splice(0)) go();
      },
      next: async () => {
        await expect.poll(() => waiting.length).toBeGreaterThan(0);
        waiting.shift()?.();
      },
    };
  };
  const configure = async (words: string) => {
    const saved = await call('POST', `/inventories/${inventory}/changes`, {
      base: (await kept()).version,
      text: `plugin: netbox.netbox.nb_inventory\n# from ${words}\n`,
    });
    expect(saved.status).toBe(201);
    return saved.json.inventory.version as number;
  };

  it('runs with hosts read with the configuration it has, or is refused', async () => {
    // Only when asked: nothing reads it again later by itself.
    await call('PATCH', `/inventories/${inventory}`, { everyMinutes: 0 });
    const source = holding();
    try {
      await configure('sw-old-01');
      const reading = inventoryReads.read(inventory);
      await expect.poll(source.waiting).toBe(1);
      // Saved while it is read: what comes is of the old configuration.
      const version = await configure('sw-new-01');
      const early = await call('POST', `/operations/${operation}/launch`, {});
      expect(early.status).toBe(422);
      expect(early.json.message).toMatch(/changed and has not been read since/);
      await source.next();
      await expect.poll(source.waiting).toBe(1);
      expect((await call('POST', `/operations/${operation}/launch`, {})).status).toBe(422);
      expect((await kept()).next_read_at).toBeTruthy();
      await source.next();
      expect((await reading).ok).toBe(true);
      expect((await call('POST', `/operations/${operation}/launch`, {})).status).toBe(201);
      const job = await claimed();
      expect(job?.run.workspaceInventory).toMatchObject({
        version,
        read: (await kept()).last_read,
      });
      expect(job?.inventoryText).toContain('sw-new-01');
      expect(job?.inventoryText).not.toContain('sw-old-01');

      // One that cannot be read: refused, saying why, not run with the hosts of the one before.
      await configure('sw-new-01 broken');
      const failing = inventoryReads.read(inventory);
      await source.next();
      expect((await failing).ok).toBe(false);
      const refused = await call('POST', `/operations/${operation}/launch`, {});
      expect(refused.status).toBe(422);
      expect(refused.json.message).toMatch(/no such filter/);
      // Asked to read it again: the way out is not the launch just refused.
      const asked = call('POST', `/operations/${operation}/launch`, { readInventory: true });
      await source.next();
      expect((await asked).json.message).toMatch(/no such filter.*No launch can run with it until/);
      expect((await asked).json.message).not.toMatch(/Launch without reading/);

      // The same for other credentials; how often it is read changes no host.
      await configure('sw-new-01');
      const good = inventoryReads.read(inventory);
      await source.next();
      expect((await good).ok).toBe(true);
      await call('PATCH', `/inventories/${inventory}`, { everyMinutes: 30 });
      expect((await call('POST', `/operations/${operation}/launch`, {})).status).toBe(201);
      await claimed();
      await call('PATCH', `/inventories/${inventory}`, { credentials: [] });
      expect((await call('POST', `/operations/${operation}/launch`, {})).status).toBe(422);
    } finally {
      source.end();
      await call('PATCH', `/inventories/${inventory}`, {
        credentials: [envCredential],
        everyMinutes: 60,
      });
      await inventoryReads.readFresh(inventory);
    }
    // Several launches one after the other: long on a busy machine.
  }, 120_000);

  it('says why a read failed without the secrets of the configuration', async () => {
    const { version, text } = await kept();
    await call('POST', `/inventories/${inventory}/changes`, {
      base: version,
      text: 'plugin: netbox.netbox.nb_inventory\nlogin: {user: dana, pass: leak-in-config}\n',
    });
    // Long enough to be cut in the middle of it.
    answer = new Error(`no login with leak-in-config${' at 192.0.2.10'.repeat(71)}`.slice(0, 1016));
    try {
      expect((await inventoryReads.readFresh(inventory)).ok).toBe(false);
      const { read_error } = await kept();
      expect(read_error).toContain('192.0.2.10');
      expect(read_error).not.toMatch(/leak|in-config|onfig/);
    } finally {
      answer = { 'fw-01': '192.0.2.10' };
      await call('POST', `/inventories/${inventory}/changes`, { base: version + 1, text });
      await inventoryReads.readFresh(inventory);
    }
  });

  it('a read asked for before a launch begins after the asking', async () => {
    const source = holding();
    try {
      const going = inventoryReads.read(inventory);
      await expect.poll(source.waiting).toBe(1);
      const launch = call('POST', `/operations/${operation}/launch`, { readInventory: true });
      const other = inventoryReads.readFresh(inventory);
      await new Promise((r) => setTimeout(r, 200));
      expect(source.waiting()).toBe(1);
      const at = reads.length;
      await source.next();
      await going;
      // One more read, shared by the two who asked.
      await source.next();
      expect((await launch).status).toBe(201);
      expect((await other).ok).toBe(true);
      expect(reads.length).toBe(at + 1);
      await claimed();
    } finally {
      source.end();
    }
  });

  it('AFS-496: an answer a waiting run was launched with is kept however many follow', async () => {
    expect((await call('POST', `/operations/${operation}/launch`, {})).status).toBe(201);
    const job = await queue.claim('w');
    const run = job?.run.id as string;
    const read = job?.run.workspaceInventory?.read as number;
    await db().updateTable('run').set({ state: 'waiting' }).where('id', '=', run).execute();
    const { version } = await kept();
    const at = { id: inventory, name: 'NetBox sites', version, read };
    const launched = await inventoryTextAt(db(), inventory, version, read);
    expect(launched).toBeTruthy();
    for (let i = 0; i <= READS_KEPT; i++) {
      answer = { 'fw-01': `198.51.100.${i}` };
      expect((await inventoryReads.read(inventory)).ok).toBe(true);
    }
    expect(await inventoryTextAt(db(), inventory, version, read)).toBe(launched);
    // Ended: the next reads let it go, and what is said names the read.
    await db().updateTable('run').set({ state: 'failed' }).where('id', '=', run).execute();
    answer = { 'fw-01': '192.0.2.10' };
    await inventoryReads.read(inventory);
    expect(await inventoryTextAt(db(), inventory, version, read)).toBeUndefined();
    expect(await inventoryProblem(db(), at)).toBe(
      `Read ${read} of the inventory NetBox sites, which this run was launched with, is no longer kept: the run goes no further. See what it did so far, then launch it again`,
    );
  }, 120_000);

  it('AFS-496: a source with no hosts is a good answer', async () => {
    answer = {};
    try {
      expect(await inventoryReads.read(inventory)).toMatchObject({ ok: true, hosts: 0 });
    } finally {
      answer = { 'fw-01': '192.0.2.10' };
      await inventoryReads.read(inventory);
    }
  });

  it('refuses settings chosen on a page that someone changed since', async () => {
    const seen = (await call('GET', `/inventories/${inventory}`)).json.inventory;
    const mine = await call('PATCH', `/inventories/${inventory}`, {
      everyMinutes: 120,
      updatedAt: seen.updatedAt,
    });
    expect(mine.status).toBe(200);
    const late = await call('PATCH', `/inventories/${inventory}`, {
      credentials: [],
      updatedAt: seen.updatedAt,
    });
    expect(late.status).toBe(409);
    expect((await call('GET', `/inventories/${inventory}`)).json.inventory.dynamic).toMatchObject({
      credentials: [envCredential],
      everyMinutes: 120,
    });
    await call('PATCH', `/inventories/${inventory}`, { everyMinutes: 60 });
  });

  it('does not run with an answer an older server kept: it is read again at the start', async () => {
    const { last_read } = await kept();
    // A run launched before the upgrade, waiting for a free slot (or for an approval).
    expect((await call('POST', `/operations/${operation}/launch`, {})).status).toBe(201);
    // As the release before kept it: Ansible 2.19 to 2.21 reads its `no` as false.
    const old =
      '# ansible-flow-server inventory answer, form 2\nall:\n  hosts:\n    "fw-01":\n      "a": !unsafe "no"\n';
    await db()
      .updateTable('workspace_inventory_read')
      .set({ text: old })
      .where('inventory_id', '=', inventory)
      .where('number', '=', last_read as number)
      .execute();
    const refused = await call('POST', `/operations/${operation}/launch`, {});
    expect(refused.status).toBe(422);
    expect(refused.json.field ?? refused.json.problems?.[0]?.field).toBe('inventory');
    const queued = await claimed();
    expect(queued?.inventoryText).toBeUndefined();
    expect(queued?.inventoryProblem).toMatch(
      /^The answer of the inventory NetBox sites .* older version of this server.*Launch it again/,
    );
    const count = reads.length;
    inventoryReads.start();
    try {
      await expect.poll(() => reads.length).toBe(count + 1);
      await expect
        .poll(async () => (await call('GET', `/inventories/${inventory}`)).json.inventory.dynamic)
        .toMatchObject({ lastRead: { number: (last_read as number) + 1 } });
    } finally {
      inventoryReads.stop();
    }
    expect((await call('POST', `/operations/${operation}/launch`, {})).status).toBe(201);
    await claimed();
  });

  it('reads what is due on its schedule, and sets the next time', async () => {
    answer = { 'fw-01': '192.0.2.10', 'sw-edge-01': '192.0.2.21', 'sw-edge-02': '192.0.2.22' };
    const { last_read } = await kept();
    await db()
      .updateTable('workspace_inventory')
      .set({ next_read_at: '2000-01-01T00:00:00.000Z' })
      .where('id', '=', inventory)
      .execute();
    const before = Date.now();
    await inventoryReads.tick();
    const row = await db()
      .selectFrom('workspace_inventory')
      .select(['last_read', 'next_read_at'])
      .where('id', '=', inventory)
      .executeTakeFirstOrThrow();
    expect(row.last_read).toBeGreaterThan(last_read as number);
    // Hourly: the next read is an hour after this one.
    expect(new Date(row.next_read_at as string).getTime() - before).toBeGreaterThan(59 * 60_000);
    // Nothing else is due: another look reads nothing.
    const count = reads.length;
    await inventoryReads.tick();
    expect(reads.length).toBe(count);
  });
  it('a source that never answers holds up no other, also when more become due meanwhile', async () => {
    const setUp = async (name: string) => {
      const id = (
        await call('POST', `/workspaces/${workspace}/inventories`, { name, kind: 'dynamic' })
      ).json.id as string;
      const row = await db()
        .selectFrom('workspace_inventory')
        .select('text')
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      await db()
        .updateTable('workspace_inventory')
        .set({ text: `${row.text}\n# ${name}\n`, next_read_at: '2000-01-01T00:00:00.000Z' })
        .where('id', '=', id)
        .execute();
      return id;
    };
    const readOf = async (id: string) =>
      (
        await db()
          .selectFrom('workspace_inventory')
          .select('last_read')
          .where('id', '=', id)
          .executeTakeFirstOrThrow()
      ).last_read;
    let release = () => {};
    const hanging = new Promise<string>((_, reject) => {
      release = () => reject(new Error('The read took longer than 5 minutes and was stopped'));
    });
    let going = 0;
    let most = 0;
    held = async (r) => {
      most = Math.max(most, ++going);
      try {
        return await (r.text.includes('# silent') ? hanging : listed({ 'fw-01': '192.0.2.10' }));
      } finally {
        going--;
      }
    };
    const silent = await setUp('silent');
    const good = await setUp('good');
    const first = inventoryReads.tick();
    try {
      await expect.poll(() => readOf(good)).toBe(1);
      // Added while the first look still waits: the next look reads it, and not the silent one again.
      const later = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => setUp(`later ${n}`)));
      const before = reads.length;
      await inventoryReads.tick();
      expect(await Promise.all(later.map(readOf))).toEqual(later.map(() => 1));
      expect(reads.length - before).toBe(later.length);
      expect(most).toBeLessThanOrEqual(READS_AT_ONCE);
      expect(await readOf(silent)).toBeNull();
    } finally {
      release();
      await first;
      held = undefined;
    }
    const row = await db()
      .selectFrom('workspace_inventory')
      .select(['read_error', 'next_read_at'])
      .where('id', '=', silent)
      .executeTakeFirstOrThrow();
    expect(row.read_error).toContain('took longer than 5 minutes');
    expect(Date.parse(row.next_read_at as string)).toBeGreaterThan(Date.now());
  });
});
