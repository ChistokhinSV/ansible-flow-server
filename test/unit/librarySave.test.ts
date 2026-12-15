// AFS-202 (ADR-0040 §2): Save to Library from a draft. A preview says the file, version, contract
// and what the steps read around it, writing nothing; a save is one commit in the library project
// by the person (rw on its workspace), offered at once, and the draft's subflow becomes the
// library's copy pinned to that version and commit. A key taken is refused unless replaced, which
// makes the next version. Recorded in the audit log once, as the save.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseFlow } from '@ansible-flow/core/flow/document';
import { subflowsOf } from '@ansible-flow/core/flow/refs';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { listAudit } from '../../src/server/audit/store';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { withVersion } from '../../src/server/library/save';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { ProjectSync } from '../../src/server/projects/sync';
import { grant } from './helpers/grant';

const root = mkdtempSync(join(tmpdir(), 'afs-library-save-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const PASSWORD = 'correct horse battery staple';
const FILE = 'flows/firewall-upgrade/firewall-upgrade.flow.yaml';
const SAVED = 'flows/pre-checks/pre-checks.flow.yaml';

let database: Database;
let app: FastifyInstance;
let git: Git;
let dana: string;
let omar: string;
let lina: string;
let library: { id: string };
let edge: { id: string; commit: string };
let draft: string;
const ids: Record<string, string> = {};

function call(cookie: string, method: 'GET' | 'POST' | 'PATCH', url: string, body?: unknown) {
  return app.inject({
    method,
    url,
    headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
}
const save = (body: Record<string, unknown>, who = omar) =>
  call(who, 'POST', `/api/v1/drafts/${draft}/save-to-library`, {
    library: 'platform/patterns',
    ...body,
  });

beforeAll(async () => {
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
  git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  const sync = new ProjectSync(database.db, git, log);
  app = buildApp({ log, database, instance: 'test', projects: { git, sync, allowLocal: true } });
  const signIn = async (login: string, admin: boolean) => {
    await createUser(database.db, { login, name: login, password: PASSWORD, admin });
    const reply = await app.inject({
      method: 'POST',
      url: '/api/v1/session',
      payload: { login, password: PASSWORD },
    });
    return /afs_session=[^;]*/.exec([reply.headers['set-cookie']].flat().join(';'))?.[0] ?? '';
  };
  dana = await signIn('dana', true);
  omar = await signIn('omar', false);
  lina = await signIn('lina', false);
  await call(dana, 'POST', '/api/v1/workspaces', { key: 'platform', name: 'Platform' });
  await call(dana, 'POST', '/api/v1/workspaces', { key: 'net', name: 'Network' });
  await grant(database.db, 'net', 'omar', 'rw');
  await grant(database.db, 'platform', 'omar', 'rw');
  await grant(database.db, 'net', 'lina', 'rw');
  await grant(database.db, 'platform', 'lina', 'ro');
  library = (
    await call(dana, 'POST', '/api/v1/workspaces/platform/projects', {
      key: 'patterns',
      name: 'Patterns',
      sample: 'hello',
    })
  ).json();
  await call(dana, 'PATCH', `/api/v1/projects/${library.id}`, { library: true });
  edge = (
    await call(dana, 'POST', '/api/v1/workspaces/net/projects', {
      key: 'edge',
      name: 'Edge',
      sample: 'firewall-upgrade',
    })
  ).json();
  const text = (await git.read(edge.id, edge.commit, FILE))?.toString('utf8') ?? '';
  const doc = parseFlow(text).doc;
  for (const s of subflowsOf(doc as never)) ids[s.path] = s.node.id;
  draft = (await call(omar, 'POST', `/api/v1/projects/${edge.id}/drafts?path=${FILE}`)).json().id;
});
afterAll(async () => {
  await app.close();
  await database.close();
});

describe('save a subflow to the library', () => {
  it('lists where you may write, and refuses a library you may only read', async () => {
    const listed = (await call(lina, 'GET', '/api/v1/library/subflows')).json();
    expect(listed.projects).toEqual([
      { workspace: 'platform', project: 'patterns', name: 'Patterns', mayWrite: false },
    ]);
    const refused = await save({ node: ids.precheck, preview: true }, lina);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().message).toBe('Saving to platform/patterns needs rw on its workspace');
    expect((await save({ node: ids.precheck, library: 'platform/nothing' })).statusCode).toBe(404);
  });

  it('previews the library flow, writing nothing', async () => {
    const reply = await save({ node: ids.precheck, preview: true });
    expect(reply.statusCode).toBe(200);
    const preview = reply.json();
    expect(preview).toMatchObject({
      library: 'platform/patterns',
      key: 'precheck',
      name: 'Pre-checks',
      file: 'flows/precheck/precheck.flow.yaml',
      version: 1,
      subflow: { key: 'precheck', title: 'Pre-checks' },
      message: 'Library: add Pre-checks (from net/edge/Firewall firmware upgrade)',
    });
    expect(preview.taken).toBeUndefined();
    expect(preview.contract.inputs).toContain('devices');
    expect(preview.reads.map((r: { name: string }) => r.name)).toContain('target_version');
    expect((await call(omar, 'GET', '/api/v1/library/subflows')).json().subflows).toEqual([]);
    expect((await save({ node: ids.precheck, key: 'Not A Key', preview: true })).statusCode).toBe(
      422,
    );
  });

  it("saves one commit in the library and makes the draft's step the library's copy", async () => {
    const reply = await save({ node: ids.precheck, key: 'pre-checks', name: 'Pre checks' });
    expect(reply.statusCode).toBe(201);
    const saved = reply.json();
    const from = `afs://platform/patterns/${SAVED}#precheck`;
    expect(saved).toMatchObject({
      library: { project: 'platform/patterns', file: SAVED, version: 1, from },
      linked: true,
    });
    const commit = saved.library.commit;
    expect(await git.commitInfo(library.id, commit)).toMatchObject({
      subject: 'Library: add Pre checks (from net/edge/Firewall firmware upgrade)',
      author: 'omar',
    });
    const text = (await git.read(library.id, commit, SAVED))?.toString('utf8') ?? '';
    expect(parseFlow(text).doc?.flow).toMatchObject({ key: 'pre-checks', version: 1 });
    // The library offers it at once.
    const offered = (await call(omar, 'GET', '/api/v1/library/subflows')).json().subflows;
    expect(offered.map((s: { from: string }) => s.from)).toContain(from);
    // AFS-313: listed by the Name given, not the subflow's title in the flow it came from.
    expect(offered.find((s: { from: string }) => s.from === from)?.title).toBe('Pre checks');
    // The draft's step is the copy, pinned to that version and commit; the draft is not saved.
    const shown = (await call(omar, 'GET', `/api/v1/drafts/${draft}`)).json();
    expect(JSON.stringify(shown)).toContain(from);
    expect(JSON.stringify(shown)).toContain(commit);
    const audit = await listAudit(database.db, { action: 'library.save' });
    expect(audit.entries.filter((e) => e.result === 'ok')).toHaveLength(1);
    expect(audit.entries[0]).toMatchObject({
      actor: { login: 'omar' },
      object: { type: 'library', name: 'platform/patterns' },
      detail: { file: SAVED, version: 1, commit, linked: true, node: 'precheck' },
    });
    // A copy is not saved again.
    const again = await save({ node: ids.precheck, key: 'other', preview: true });
    expect(again.statusCode).toBe(422);
  });

  it('asks to replace a key taken, and a replace is the next version', async () => {
    const taken = await save({ node: ids.backup, key: 'pre-checks', link: false });
    expect(taken.statusCode).toBe(409);
    expect(taken.json()).toMatchObject({
      error: 'conflict',
      taken: { file: SAVED, version: 1, by: 'omar' },
    });
    const replaced = await save({
      node: ids.backup,
      key: 'pre-checks',
      link: false,
      replace: true,
    });
    expect(replaced.statusCode).toBe(201);
    expect(replaced.json()).toMatchObject({ library: { version: 2 }, linked: false });
    const text =
      (await git.read(library.id, replaced.json().library.commit, SAVED))?.toString('utf8') ?? '';
    expect(parseFlow(text).doc?.flow?.version).toBe(2);
  });

  it('sets the version of the flow block only', () => {
    const text = 'schema_version: 2\nflow:\n  key: a\n  version: 1\nnodes:\n- version: 1\n';
    expect(withVersion(text, 4)).toBe(
      'schema_version: 2\nflow:\n  key: a\n  version: 4\nnodes:\n- version: 1\n',
    );
  });
});

// AFS-394: a subflow whose steps run a role and a file of this repository (an expanded role, say):
// saved with what it needs, the library gets them in the same commit and the steps are no drafts.
describe('save a subflow with the roles and files it needs', () => {
  const id = (n: number) => `01JQ3940000000000000000${String(n).padStart(3, '0')}`;
  const wire = (n: number, from: number, to: number) =>
    `- { id: ${id(n)}, from: { node: ${id(from)}, port: ok_hosts }, to: { node: ${id(to)}, port: in } }`;
  const NEEDS = 'flows/banner/banner.flow.yaml';
  const FLOW = [
    'schema_version: 2',
    'flow:',
    `  id: ${id(1)}`,
    '  key: banner',
    '  name: Banner',
    '  version: 1',
    '  inputs:',
    '    devices: { type: host_list, required: true, targets: true }',
    'nodes:',
    `- { id: ${id(2)}, key: start, type: start, title: Start }`,
    `- id: ${id(3)}`,
    '  key: set-banner',
    '  type: subflow',
    '  title: Set banner',
    '  status: implemented',
    '  subflow:',
    '    nodes:',
    `    - { id: ${id(4)}, key: backup, type: task, title: Backup, status: implemented, impl: { kind: role, ref: backup } }`,
    `    - id: ${id(5)}`,
    '      key: motd',
    '      type: task',
    '      title: Message of the day',
    '      status: implemented',
    '      impl:',
    '        kind: module',
    '        ref: ansible.builtin.copy',
    '        params: { src: files/motd.txt, dest: /etc/motd }',
    '    edges:',
    `    ${wire(10, 4, 5)}`,
    '    boundary:',
    `      in: ${id(4)}`,
    '      outputs:',
    `        ok_hosts: [{ node: ${id(5)}, port: ok_hosts }]`,
    `- { id: ${id(6)}, key: done, type: end, title: Done, outcome: success }`,
    'edges:',
    wire(11, 2, 3),
    wire(12, 3, 6),
    '',
  ].join('\n');
  let own: string;
  const ask = (body: Record<string, unknown>) =>
    call(omar, 'POST', `/api/v1/drafts/${own}/save-to-library`, {
      library: 'platform/patterns',
      node: id(3),
      link: false,
      ...body,
    });

  beforeAll(async () => {
    const wrote = await call(omar, 'POST', `/api/v1/projects/${edge.id}/files`, {
      message: 'Banner flow with its role',
      changes: [
        { op: 'write', path: NEEDS, text: FLOW },
        { op: 'write', path: 'roles/backup/tasks/main.yml', text: '- ansible.builtin.ping:\n' },
        {
          op: 'write',
          path: 'roles/backup/templates/note.j2',
          text: 'by {{ inventory_hostname }}\n',
        },
        { op: 'write', path: 'files/motd.txt', text: 'Maintained by the network team\n' },
      ],
    });
    expect(wrote.statusCode, wrote.body).toBe(201);
    const opened = await call(omar, 'POST', `/api/v1/projects/${edge.id}/drafts?path=${NEEDS}`);
    expect(opened.statusCode, opened.body).toBeLessThan(300);
    own = opened.json().id;
  });

  it('the preview says what a copy takes; a save without it leaves the steps drafts', async () => {
    const preview = (await ask({ preview: true })).json();
    expect(preview.needs).toEqual([
      expect.objectContaining({
        step: 'backup',
        kind: 'role',
        path: 'backup',
        missing: true,
        files: 2,
      }),
      expect.objectContaining({
        step: 'motd',
        kind: 'file',
        path: 'files/motd.txt',
        missing: true,
        files: 1,
      }),
    ]);
    expect(preview.copy).toMatchObject({ files: 3 });
    const plain = await ask({ key: 'banner-plain' });
    expect(plain.statusCode).toBe(201);
    expect(plain.json().library.copied).toBeUndefined();
    const commit = plain.json().library.commit;
    expect(await git.files(library.id, commit)).not.toContain('files/motd.txt');
    const text = (
      await git.read(library.id, commit, 'flows/banner-plain/banner-plain.flow.yaml')
    )?.toString('utf8');
    const steps = subflowsOf(parseFlow(text ?? '').doc as never)[0]?.node.subflow?.nodes ?? [];
    expect(steps.map((s) => s.status)).toEqual(['draft', 'draft']);
  });

  it('with copy: the role and the file go in the same commit, and the steps keep their status', async () => {
    const saved = await ask({ key: 'banner', copy: true });
    expect(saved.statusCode, saved.body).toBe(201);
    expect(saved.json().library).toMatchObject({ copied: 3, version: 1 });
    const commit = saved.json().library.commit;
    const files = await git.files(library.id, commit);
    expect(files).toEqual(
      expect.arrayContaining([
        'flows/banner/banner.flow.yaml',
        'roles/backup/tasks/main.yml',
        'roles/backup/templates/note.j2',
        'files/motd.txt',
      ]),
    );
    expect((await git.read(library.id, commit, 'files/motd.txt'))?.toString('utf8')).toBe(
      'Maintained by the network team\n',
    );
    const text = (await git.read(library.id, commit, 'flows/banner/banner.flow.yaml'))?.toString(
      'utf8',
    );
    const sub = subflowsOf(parseFlow(text ?? '').doc as never)[0]?.node;
    expect(sub?.status).toBe('implemented');
    expect(sub?.subflow?.nodes?.map((s) => s.status)).toEqual(['implemented', 'implemented']);
    const audit = await listAudit(database.db, { action: 'library.save' });
    expect(audit.entries[0]?.detail).toMatchObject({ copied: 3 });
    // The library has them now: nothing is missing, and nothing is copied over its files.
    const again = (await ask({ key: 'banner-again', preview: true })).json();
    expect(again.needs.map((n: { missing: boolean }) => n.missing)).toEqual([false, false]);
    expect(again.copy).toBeUndefined();
  });

  // AFS-405: the same save from a client that edits the flow outside the server (VS Code).
  describe('from a flow a client sends', () => {
    const b64 = (text: string) => Buffer.from(text).toString('base64');
    const sendFlow = (body: Record<string, unknown>, who = omar) =>
      call(who, 'POST', '/api/v1/library/save', {
        library: 'platform/patterns',
        flow: FLOW,
        file: NEEDS,
        source: 'edge-repo',
        node: id(3),
        ...body,
      });
    const files = [
      { path: 'roles/backup/tasks/main.yml', base64: b64('- ansible.builtin.debug:\n') },
      { path: 'files/motd.txt', base64: b64('From the working copy\n') },
      { path: 'secrets/vault.yml', base64: b64('not needed by any step\n') },
    ];

    it('the server says it takes them, and the preview says what to send', async () => {
      const meta = (await call(omar, 'GET', '/api/v1/meta')).json();
      expect(meta.features).toContain('library-save');
      const preview = await sendFlow({ key: 'sent-banner', preview: true });
      expect(preview.statusCode, preview.body).toBe(200);
      expect(
        preview.json().needs.map((n: { path: string; missing: boolean }) => [n.path, n.missing]),
      ).toEqual([
        ['backup', false],
        ['files/motd.txt', false],
      ]);
      expect(preview.json().adopt).toBeUndefined();
    });

    it('saves with the files sent for what the library lacks, and nothing else', async () => {
      // A library of its own, without the role and the file.
      const fresh = (
        await call(dana, 'POST', '/api/v1/workspaces/platform/projects', {
          key: 'fresh',
          name: 'Fresh',
          sample: 'hello',
        })
      ).json();
      await call(dana, 'PATCH', `/api/v1/projects/${fresh.id}`, { library: true });
      const preview = (
        await sendFlow({ library: 'platform/fresh', key: 'sent', preview: true, files })
      ).json();
      expect(preview.needs.map((n: { missing: boolean; files?: number }) => n.files)).toEqual([
        1, 1,
      ]);
      expect(preview.copy).toMatchObject({ files: 2 });
      const saved = await sendFlow({ library: 'platform/fresh', key: 'sent', copy: true, files });
      expect(saved.statusCode, saved.body).toBe(201);
      const answer = saved.json();
      expect(answer.library).toMatchObject({ copied: 2, version: 1 });
      expect(answer.linked).toBe(false);
      expect(answer.library.from).toBe('afs://platform/fresh/flows/sent/sent.flow.yaml#set-banner');
      expect(answer.adopt.design).toEqual(expect.any(String));
      expect(answer.adopt.source.id).toBe(id(3));
      const tree = await git.files(fresh.id, answer.library.commit);
      expect(tree).toEqual(
        expect.arrayContaining([
          'flows/sent/sent.flow.yaml',
          'roles/backup/tasks/main.yml',
          'files/motd.txt',
        ]),
      );
      expect(tree).not.toContain('secrets/vault.yml');
      expect(
        (await git.read(fresh.id, answer.library.commit, 'files/motd.txt'))?.toString('utf8'),
      ).toBe('From the working copy\n');
      const audit = await listAudit(database.db, { action: 'library.save' });
      expect(audit.entries[0]?.detail).toMatchObject({
        source: `edge-repo/${NEEDS}`,
        client: true,
        copied: 2,
        linked: false,
      });
    });

    it('refuses a path out of the repository, a flow that does not read, and who may not write', async () => {
      const out = await sendFlow({
        key: 'sent-out',
        copy: true,
        files: [{ path: '../outside.txt', base64: b64('x') }],
      });
      expect(out.statusCode).toBe(422);
      expect(out.json().message).toMatch(/not a path in a repository/);
      const broken = await sendFlow({ key: 'sent-broken', flow: 'nodes: [' });
      expect(broken.statusCode).toBe(422);
      const taken = await sendFlow({ library: 'platform/fresh', key: 'sent' });
      expect(taken.statusCode).toBe(409);
      expect(taken.json().taken).toMatchObject({ version: 1 });
      const readOnly = await sendFlow({ key: 'sent-lina' }, lina);
      expect(readOnly.statusCode).toBe(403);
    });
  });
});
