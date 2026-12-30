// AFS-46 (ADR-0040 §3): import AWX or AAP templates, against AWX's recorded answers (the
// designer's test/fixtures/awx, an AAP 2.5 at /api/controller/v2/) served over HTTP, so the
// server's reader, its time limits and its address check are the ones that run: the templates a
// page at a time with earlier imports, an export file, a kept preview (flow file, inventory
// matched by name, credentials mapped or left for later, secret-looking variables left out,
// schedules turned off or listed), and the import: a new branch with one commit, a Check
// configuration on it and its schedule turned off, refused twice and for an existing branch, rw
// only, audited. On both databases (PostgreSQL when AFS_TEST_POSTGRES_URL is set).
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { listAudit } from '../../src/server/audit/store';
import { createUser } from '../../src/server/auth/users';
import {
  credentialFor,
  cronWords,
  inventoryFor,
  prunePreviews,
} from '../../src/server/awx/imports';
import { zonedToUtc } from '../../src/server/awx/routes';
import { keepingSchedules, withOwn } from '../../src/server/awx/scheduleOwn';
import type { Config } from '../../src/server/config';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { Schedules } from '../../src/server/schedules/schedules';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { grant } from './helpers/grant';

const root = mkdtempSync(join(tmpdir(), 'afs-awx-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const PASSWORD = 'correct horse battery staple';
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const FIXTURES = join(__dirname, '../fixtures/awx');
const TOKEN = 'recorded-answers-only-token';
const LIST = 'type=job_template%2Cworkflow_job_template&order_by=name';
const SITE = `- name: Firewall baseline
  hosts: all
  gather_facts: false
  tasks:
    - name: Say the NTP server
      ansible.builtin.debug:
        msg: "{{ ntp_server | default('none') }}"
`;

/** AWX as recorded, plus the first page of 25 the pick table asks for. */
function answers(): Record<string, unknown> {
  const a = JSON.parse(readFileSync(join(FIXTURES, 'aap-api.json'), 'utf8')) as Record<
    string,
    unknown
  >;
  const p1 = a[`/api/controller/v2/unified_job_templates/?${LIST}&page=1&page_size=2`] as {
    results: unknown[];
  };
  const p2 = a[`/api/controller/v2/unified_job_templates/?${LIST}&page=2&page_size=2`] as {
    results: unknown[];
  };
  a[`/api/controller/v2/unified_job_templates/?${LIST}&page=1&page_size=25`] = {
    count: 3,
    next: null,
    previous: null,
    results: [...p1.results, ...p2.results],
  };
  a['/api/controller/v2/schedules/?unified_job_template__in=31,7,9'] =
    a['/api/controller/v2/schedules/?unified_job_template__in=31,7'];
  return a;
}

/** Serves the answers; a list asked with page_size=200 (the reader's `all`) is one page. */
function fakeAwx(all: Record<string, unknown>, asked: string[], tokens: string[]): Server {
  return createServer((req, res) => {
    tokens.push(String(req.headers.authorization ?? ''));
    const url = req.url ?? '';
    asked.push(url);
    const plain = url.replace(/[?&]page_size=200$/, '');
    const found = url in all ? all[url] : plain in all ? all[plain] : undefined;
    if (found === undefined) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"detail":"Not found."}');
      return;
    }
    const body =
      Array.isArray(found) && !(url in all)
        ? { count: found.length, next: null, results: found }
        : found;
    if (typeof body === 'string') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(body);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
}

const postgres = process.env.AFS_TEST_POSTGRES_URL;
const databases: [string, Config['database'] | undefined][] = [
  ['SQLite', { kind: 'sqlite', file: ':memory:' }],
  ['PostgreSQL', postgres ? { kind: 'postgres', url: postgres } : undefined],
];

for (const [dbName, config] of databases)
  describe.skipIf(!config)(`AWX import on ${dbName} (AFS-46)`, () => {
    let database: Database;
    let app: FastifyInstance;
    let awx: Server;
    const asked: string[] = [];
    const tokens: string[] = [];
    let dana: string;
    let omar: string;
    let lina: string;
    let project: { id: string; commit: string };
    let awxCred: string;
    let sshCred: string;
    let previewId: string;

    const call = (cookie: string, method: 'GET' | 'POST', url: string, body?: unknown) =>
      app.inject({
        method,
        url,
        headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
      });

    beforeAll(async () => {
      if (!config) return;
      awx = fakeAwx(answers(), asked, tokens);
      await new Promise<void>((done) => awx.listen(0, '127.0.0.1', done));
      const awxUrl = `http://127.0.0.1:${(awx.address() as AddressInfo).port}`;
      database = openDatabase(config);
      await migrate(database.db as never);
      await emptyWorkspaces(database.db);
      await emptyPeople(database.db);
      const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
      const git = new Git({ reposDir: join(root, `repos-${dbName}`), allowLocal: true });
      const sync = new ProjectSync(database.db, git, log);
      const queue = new RunQueue(database.db, database.kind, key);
      app = buildApp({
        log,
        database,
        instance: 'test',
        masterKey: key,
        runs: queue,
        projects: { git, sync, allowLocal: true },
        schedules: new Schedules({ db: database.db, git, sync, queue, log }),
      });
      const signIn = async (login: string, admin: boolean) => {
        await createUser(database.db, {
          login,
          name: `${login} Whitfield`,
          password: PASSWORD,
          admin,
        });
        const reply = await app.inject({
          method: 'POST',
          url: '/api/v2/session',
          payload: { login, password: PASSWORD },
        });
        return /afs_session=[^;]*/.exec([reply.headers['set-cookie']].flat().join(';'))?.[0] ?? '';
      };
      dana = await signIn('dana', true);
      omar = await signIn('omar', false);
      lina = await signIn('lina', false);
      await call(dana, 'POST', '/api/v2/workspaces', { key: 'net', name: 'Network' });
      await grant(database.db, 'net', 'omar', 'rw');
      await grant(database.db, 'net', 'lina', 'ro');
      project = (
        await call(dana, 'POST', '/api/v2/workspaces/net/projects', {
          key: 'fw',
          name: 'Firewalls',
          sample: 'hello',
        })
      ).json();
      const saved = await call(omar, 'POST', `/api/v2/projects/${project.id}/files`, {
        changes: [
          { op: 'write', path: 'playbooks/fw-baseline.yml', text: SITE },
          {
            op: 'write',
            path: 'inventories/lab-firewalls.yml',
            text: 'all:\n  hosts:\n    fw-01: {}\n',
          },
        ],
      });
      expect(saved.statusCode).toBe(201);
      awxCred = (
        await call(dana, 'POST', '/api/v2/workspaces/net/credentials', {
          name: 'Lab AWX',
          kind: 'awx',
          fields: { url: awxUrl },
          secret: { token: TOKEN },
        })
      ).json().id;
      sshCred = (
        await call(dana, 'POST', '/api/v2/workspaces/net/credentials', {
          name: 'firewall-ssh',
          kind: 'ssh_key',
          secret: {
            privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${'QUFB'.repeat(12)}\n-----END OPENSSH PRIVATE KEY-----`,
          },
        })
      ).json().id;
    });
    afterAll(async () => {
      await app?.close();
      await database?.close();
      await new Promise((done) => awx?.close(done));
    });

    it('lists the templates the token reaches, on AAP 2.5, to rw only', async () => {
      const ro = await call(
        lina,
        'GET',
        `/api/v2/projects/${project.id}/awx/templates?credential=${awxCred}`,
      );
      expect(ro.statusCode).toBe(403);
      const r = await call(
        omar,
        'GET',
        `/api/v2/projects/${project.id}/awx/templates?credential=${awxCred}`,
      );
      expect(r.statusCode, r.body).toBe(200);
      const body = r.json();
      expect(body.awx).toMatchObject({ base: '/api/controller/v2/', version: '4.6.7' });
      expect(body.awx.host).toMatch(/^127\.0\.0\.1:\d+$/);
      expect(body.count).toBe(3);
      const fw = body.templates.find((t: { name: string }) => t.name === 'Firewall baseline');
      expect(fw).toMatchObject({
        kind: 'job',
        id: 7,
        playbook: 'playbooks/fw-baseline.yml',
        schedules: 2,
      });
      // The token goes to AWX in the header only, and never back to the page.
      expect(tokens.every((t) => t === `Bearer ${TOKEN}`)).toBe(true);
      expect(r.body).not.toContain(TOKEN);
      const read = await listAudit(database.db, { action: 'project.awx-read' });
      expect(read.entries[0]?.detail).toMatchObject({ source: 'Lab AWX', count: '3' });
    });

    it('keeps a preview: flow, inventory by name, credentials, start values, schedules', async () => {
      const r = await call(omar, 'POST', `/api/v2/projects/${project.id}/awx/previews`, {
        source: { credential: awxCred },
        templates: [{ kind: 'job', id: 7 }],
        branch: 'awx-import-2026-11-29',
      });
      expect(r.statusCode, r.body).toBe(201);
      const preview = r.json();
      previewId = preview.id;
      expect(preview.state).toBe('preview');
      expect(preview.branch).toBe('awx-import-2026-11-29');
      const [item] = preview.items;
      expect(item.flow.file).toBe('flows/firewall-baseline/firewall-baseline.flow.yaml');
      expect(item.flow.missing).toEqual([]);
      expect(item.inventory).toEqual({
        awx: 'Lab firewalls',
        suggested: 'inventories/lab-firewalls.yml',
        why: 'matched by name',
      });
      expect(item.credentials).toEqual([
        { name: 'Firewall SSH', type: 'ssh', suggested: sshCred, choices: [sshCred] },
        { name: 'Lab vault', type: 'vault', choices: [] },
      ]);
      expect(item.startValues).toEqual(['ntp_server', 'banner']);
      expect(item.secretVars.sort()).toEqual(['admin_password', 'snmp_token']);
      expect(item.image.awx).toBe('registry.example.com/ee/network:2.19');
      expect(item.schedules[0]).toMatchObject({
        name: 'Nightly',
        cron: '0 2 * * *',
        timezone: 'Europe/Berlin',
        limit: 'fw-01',
        vars: ['ntp_server'],
        notInputs: ['dry_run'],
        secretVars: ['enable_secret'],
      });
      expect(r.body).not.toContain('192.0.2.9');
      expect(item.schedules[1].unsupported).toBeTruthy();
      // Kept without the flow's text in the answer, and no secret.
      expect(r.body).not.toContain('text');
      expect(r.body).not.toContain(TOKEN);
      expect(r.body).not.toContain('snmp-secret-zq');
    });

    it('imports into a new branch: one commit, a Check configuration, its schedule off', async () => {
      const r = await call(omar, 'POST', `/api/v2/awx-imports/${previewId}/import`, {
        branch: 'awx-import-2026-11-29',
        inventories: { 'Lab firewalls': 'inventories/lab-firewalls.yml' },
        credentials: { 'Firewall SSH': sshCred },
      });
      expect(r.statusCode, r.body).toBe(201);
      const done = r.json();
      expect(done.branch).toBe('awx-import-2026-11-29');
      expect(done.flows).toEqual([
        {
          name: 'Firewall baseline',
          file: 'flows/firewall-baseline/firewall-baseline.flow.yaml',
          key: 'firewall-baseline',
        },
      ]);
      expect(done.operations.map((o: { name: string }) => o.name)).toEqual([
        'Firewall baseline',
        'Firewall baseline (Nightly)',
      ]);
      expect(done.schedules).toHaveLength(1);
      expect(done.left.join('\n')).toMatch(
        /"Nightly" had variables in AWX that are left out: enable_secret .*; dry_run/,
      );
      expect(done.left.join('\n')).toMatch(/Lab vault/);
      expect(done.left.join('\n')).toMatch(/Second Tuesday" is not imported/);
      expect(done.left.join('\n')).toMatch(/Schedules are off/);
      const config = (
        await call(omar, 'GET', `/api/v2/operations/${done.operations[0].id}`)
      ).json();
      expect(config).toMatchObject({
        name: 'Firewall baseline',
        gitRef: 'awx-import-2026-11-29',
        mode: 'check',
        inventory: 'inventories/lab-firewalls.yml',
        limit: 'fw-01,fw-02',
        eeImage: 'registry.example.com/ee/network:2.19',
        credentials: [sshCred],
      });
      // AFS-569: its limit and its variables, not the template's.
      const own = done.operations[1].id;
      expect((await call(omar, 'GET', `/api/v2/operations/${own}`)).json()).toMatchObject({
        limit: 'fw-01',
        mode: 'check',
        inventory: 'inventories/lab-firewalls.yml',
        credentials: [sshCred],
      });
      const schedules = (await call(omar, 'GET', `/api/v2/operations/${own}/schedules`)).json();
      const list = Array.isArray(schedules) ? schedules : schedules.schedules;
      expect(list[0]).toMatchObject({
        name: 'Nightly',
        enabled: false,
        cron: '0 2 * * *',
        inputs: { ntp_server: '192.0.2.9' },
      });
      // One commit on the new branch, by the person; the project's branch did not move.
      const commit = (
        await call(omar, 'GET', `/api/v2/projects/${project.id}/commits/${done.commit}`)
      ).json();
      expect(JSON.stringify(commit)).toContain('omar Whitfield');
      expect(JSON.stringify(commit)).toContain('Import from AWX: 1 template');
      const after = (await call(omar, 'GET', `/api/v2/projects/${project.id}/files`)).json();
      expect(after.files.map((f: { path: string }) => f.path)).not.toContain(
        'flows/firewall-baseline/firewall-baseline.flow.yaml',
      );
      const audit = await listAudit(database.db, { action: 'project.awx-import' });
      expect(audit.entries[0]?.detail).toMatchObject({
        source: 'Lab AWX',
        branch: 'awx-import-2026-11-29',
        commit: done.commit,
        configurations: '2',
        schedules: '1',
      });
      const made = await listAudit(database.db, { action: 'schedule.create' });
      expect(made.entries[0]?.detail).toMatchObject({ from: 'AWX import', enabled: false });
    });

    it('refuses a preview imported already and a branch that exists; lists it as imported', async () => {
      const again = await call(omar, 'POST', `/api/v2/awx-imports/${previewId}/import`, {
        branch: 'awx-import-other',
      });
      expect(again.statusCode).toBe(409);
      // AFS-308: today's import branch is taken: the preview offers the next free name.
      const today = `awx-import-${new Date().toISOString().slice(0, 10)}`;
      const made = await call(omar, 'POST', `/api/v2/projects/${project.id}/branches`, {
        name: today,
        from: 'main',
      });
      expect(made.statusCode, made.body).toBe(201);
      // AFS-408: an import kept before 1.4 names what it made `config` and `configId`. It is read
      // as today's: listed with `operation`, and its template still known as imported before.
      for (const row of await database.db
        .selectFrom('awx_import')
        .select(['id', 'items_json'])
        .execute()) {
        expect(row.items_json).toContain('"operationId":');
        await database.db
          .updateTable('awx_import')
          .set({
            items_json: row.items_json
              .replaceAll('"operation":', '"config":')
              .replaceAll('"operationId":', '"configId":'),
          })
          .where('id', '=', row.id)
          .execute();
      }
      const second = (
        await call(omar, 'POST', `/api/v2/projects/${project.id}/awx/previews`, {
          source: { credential: awxCred },
          templates: [{ kind: 'job', id: 7 }],
        })
      ).json();
      expect(second.branch).toBe(`${today}-2`);
      // The template was imported before: said, and its flow gets -2 only on the new branch's
      // base, which does not have it.
      expect(second.items[0].before).toBe('firewall-baseline');
      // AFS-313: the preview names the configuration as Import will, the name taken.
      expect(second.items[0].operation.name).toBe('Firewall baseline 2');
      // AFS-313: no inventory picked and no ansible.cfg that names one: refused, nothing made.
      const unpicked = await call(omar, 'POST', `/api/v2/awx-imports/${second.id}/import`, {
        branch: 'awx-import-no-pick',
        inventories: { 'Lab firewalls': '' },
      });
      expect(unpicked.statusCode, unpicked.body).toBe(422);
      expect(unpicked.json().message).toMatch(/Pick an inventory for Firewall baseline/);
      const branchesNow = (
        await call(omar, 'GET', `/api/v2/projects/${project.id}/branches`)
      ).json();
      expect(JSON.stringify(branchesNow)).not.toContain('awx-import-no-pick');
      const taken = await call(omar, 'POST', `/api/v2/awx-imports/${second.id}/import`, {
        branch: 'awx-import-2026-11-29',
      });
      expect(taken.statusCode).toBe(409);
      const own = await call(omar, 'POST', `/api/v2/awx-imports/${second.id}/import`, {
        branch: 'main',
      });
      expect(own.statusCode).toBe(422);
      const listed = (await call(lina, 'GET', `/api/v2/projects/${project.id}/awx/imports`)).json();
      expect(listed.imports.map((i: { state: string }) => i.state).sort()).toEqual([
        'imported',
        'preview',
      ]);
      const old = listed.imports.find((i: { state: string }) => i.state === 'imported').items[0];
      expect(old.operation.name).toBe('Firewall baseline');
      expect(old.operationId).toEqual(expect.any(String));
      expect(old.config).toBeUndefined();
      expect(old.configId).toBeUndefined();
      const looked = await call(
        lina,
        'GET',
        `/api/v2/projects/${project.id}/awx/templates?credential=${awxCred}`,
      );
      expect(looked.statusCode).toBe(403);
    });

    it('reads an export file the same way', async () => {
      const file = readFileSync(join(FIXTURES, 'export.json')).toString('base64');
      const r = await call(omar, 'POST', `/api/v2/projects/${project.id}/awx/templates`, { file });
      expect(r.statusCode, r.body).toBe(200);
      const names = r
        .json()
        .templates.map((t: { name: string; kind: string }) => `${t.kind}:${t.name}`);
      expect(names).toEqual(['workflow:Edge upgrade', 'job:Firewall baseline']);
      const preview = await call(omar, 'POST', `/api/v2/projects/${project.id}/awx/previews`, {
        source: { file },
        templates: [{ kind: 'job', name: 'Firewall baseline' }],
      });
      expect(preview.statusCode, preview.body).toBe(201);
      expect(preview.json().source).toEqual({ kind: 'file', label: 'export file' });
      const bad = await call(omar, 'POST', `/api/v2/projects/${project.id}/awx/templates`, {
        file: Buffer.from('not json').toString('base64'),
      });
      expect(bad.statusCode).toBe(422);
    });

    it('removes previews after a day, not imports', async () => {
      expect(await prunePreviews(database.db, Date.now() + 2 * 24 * 3600_000)).toBe(2);
      const left = (await call(lina, 'GET', `/api/v2/projects/${project.id}/awx/imports`)).json();
      expect(left.imports.map((i: { state: string }) => i.state)).toEqual(['imported']);
    });

    it('makes a template with no AWX inventory wait for a pick too (AFS-318)', async () => {
      const exported = JSON.parse(readFileSync(join(FIXTURES, 'export.json'), 'utf8'));
      for (const t of exported.job_templates) delete t.inventory;
      const file = Buffer.from(JSON.stringify(exported)).toString('base64');
      const r = await call(omar, 'POST', `/api/v2/projects/${project.id}/awx/previews`, {
        source: { file },
        templates: [{ kind: 'job', name: 'Firewall baseline' }],
        branch: 'awx-import-no-awx-inventory',
      });
      expect(r.statusCode, r.body).toBe(201);
      const preview = r.json();
      expect(preview.items[0].inventory).toMatchObject({ awx: '' });
      const refused = await call(omar, 'POST', `/api/v2/awx-imports/${preview.id}/import`, {
        branch: 'awx-import-no-awx-inventory',
        inventories: { '': '' },
      });
      expect(refused.statusCode, refused.body).toBe(422);
      expect(refused.json().message).toMatch(
        /Pick an inventory for Firewall baseline \(it has none/,
      );
      const picked = await call(omar, 'POST', `/api/v2/awx-imports/${preview.id}/import`, {
        branch: 'awx-import-no-awx-inventory',
        inventories: { '': 'inventories/lab-firewalls.yml' },
      });
      expect(picked.statusCode, picked.body).toBe(201);
      const config = (
        await call(omar, 'GET', `/api/v2/operations/${picked.json().operations[0].id}`)
      ).json();
      expect(config.inventory).toBe('inventories/lab-firewalls.yml');
    });

    it('AFS-569: a schedule AWX runs as a check, in part or elsewhere is no ordinary one', async () => {
      const exported = JSON.parse(readFileSync(join(FIXTURES, 'export.json'), 'utf8'));
      const schedule = (name: string, set: object) => ({
        name,
        rrule: 'DTSTART:20270101T020000Z RRULE:FREQ=DAILY;INTERVAL=1',
        unified_job_template: { name: 'Firewall baseline', type: 'job_template' },
        ...set,
      });
      const other = { name: 'Edge upgrade', type: 'workflow_job_template' };
      for (const t of exported.job_templates) delete t.related.schedules;
      exported.schedules = [
        schedule('Plain', { job_type: null, job_tags: '', inventory: null }),
        schedule('Plain', { job_type: 'check', unified_job_template: other }),
        schedule('Dry', { job_type: 'check', verbosity: 2 }),
        schedule('Pre', { job_tags: 'pre' }),
        schedule('Rest', { skip_tags: 'reload' }),
        schedule('Lab two', { inventory: { name: 'Lab two' } }),
        schedule('Same', { inventory: { name: 'Lab firewalls' } }),
      ];
      const file = Buffer.from(JSON.stringify(exported)).toString('base64');
      const r = await call(omar, 'POST', `/api/v2/projects/${project.id}/awx/previews`, {
        source: { file },
        templates: [{ kind: 'job', name: 'Firewall baseline' }],
        branch: 'awx-import-schedules',
      });
      expect(r.statusCode, r.body).toBe(201);
      type Item = { name: string; check?: boolean; unsupported?: string; leftSettings?: string[] };
      const items = r.json().items[0].schedules as Item[];
      const of = (name: string) => items.find((s) => s.name === name);
      expect(of('Dry')).toMatchObject({ check: true, leftSettings: ['verbosity 2'] });
      expect(of('Pre')?.unsupported).toMatch(/only the tasks tagged pre/);
      expect(of('Rest')?.unsupported).toMatch(/without the tasks tagged reload/);
      expect(of('Lab two')?.unsupported).toMatch(/on the inventory Lab two/);
      for (const name of ['Plain', 'Same'])
        expect([of(name)?.check, of(name)?.unsupported]).toEqual([undefined, undefined]);
      const made = await call(omar, 'POST', `/api/v2/awx-imports/${r.json().id}/import`, {
        branch: 'awx-import-schedules',
        inventories: { 'Lab firewalls': 'inventories/lab-firewalls.yml' },
      });
      expect(made.statusCode, made.body).toBe(201);
      const done = made.json();
      const [base, dry] = done.operations as { id: string; name: string }[];
      expect(dry?.name).toMatch(/\(Dry\)$/);
      const on = (name: string) =>
        done.schedules.find((s: { name: string }) => s.name === name)?.operation;
      expect([on('Plain'), on('Same'), on('Dry')]).toEqual([base?.id, base?.id, dry?.id]);
      expect([on('Pre'), on('Rest'), on('Lab two')]).toEqual([undefined, undefined, undefined]);
      const left = done.left.join('\n');
      expect(left).toMatch(/"Pre" is not imported .*tagged pre/);
      expect(left).toMatch(/runs the schedule "Dry" as a check: leave its operation/);
      expect((await call(omar, 'GET', `/api/v2/operations/${dry?.id}`)).json()).toMatchObject({
        mode: 'check',
        limit: 'fw-01,fw-02',
      });
    });
  });

describe('AWX mappings in words', () => {
  it('matches an inventory by name, else the only one, else none', () => {
    expect(
      inventoryFor('Lab firewalls', ['inventory.ini', 'inventories/lab-firewalls.yml']),
    ).toEqual({ suggested: 'inventories/lab-firewalls.yml', why: 'matched by name' });
    expect(inventoryFor('Edge', ['inventory.ini']).suggested).toBe('inventory.ini');
    expect(inventoryFor('Edge', ['a.ini', 'b.ini'])).toEqual({ why: 'pick one' });
  });

  it('suggests a credential of the right kind, never another kind', () => {
    const own = [
      { id: 'k1', name: 'edge-ssh', kind: 'ssh_key' },
      { id: 'v1', name: 'Lab vault', kind: 'vault' },
    ];
    expect(credentialFor({ name: 'Lab vault', type: 'vault' }, own).suggested).toBe('v1');
    expect(credentialFor({ name: 'AWS', type: 'aws' }, own)).toEqual({
      name: 'AWS',
      type: 'aws',
      choices: [],
    });
  });

  it("AFS-569: reads a schedule's own settings with a designer that does not, over the API", async () => {
    const row = { name: 'Dry', rrule: 'x', job_type: 'check', inventory: 5, diff_mode: true };
    const { reader, raw } = keepingSchedules({
      get: async <T>() => ({}) as T,
      all: async <T>() => [row] as T[],
    });
    await reader.all('/api/v2/job_templates/7/schedules/');
    const read = { name: 'Dry', rrule: 'x', enabled: true, when: { unsupported: 'x' } };
    const own = { jobType: 'check', inventory: '#5', other: ['diff mode on'] };
    expect(withOwn([read], raw)).toEqual([{ ...read, own }]);
    // A designer that reads it: as it says.
    const said = { ...read, own: { tags: 'pre' } };
    expect(withOwn([said], raw)).toEqual([said]);
  });

  it('says a schedule in words and a local time in UTC', () => {
    expect(cronWords('0 2 * * *')).toBe('every day at 02:00');
    expect(cronWords('30 22 * * 6')).toBe('every Saturday at 22:30');
    expect(zonedToUtc('2026-12-05T23:00:00', 'Europe/Berlin')).toBe('2026-12-05T22:00:00.000Z');
  });
});
