// AFS-503: a file that is not UTF-8 text decodes with a replacement character for each byte that
// does not fit. Whatever the server writes from text it read (a flow's draft, a role edited as a
// flow, a flow made of a playbook, a library copy) must never carry that: it refuses, names the
// file and leaves the bytes in git as they are.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jobTemplateFromExport, playbooksOf } from '@ansible-flow/core/awx/workflow';
import { createIdFactory } from '@ansible-flow/core/flow/ids';
import { newFlowText } from '@ansible-flow/core/flow/template';
import type { FlowDocument, FlowNode } from '@ansible-flow/core/flow/types';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { createUser } from '../../src/server/auth/users';
import { previewItems } from '../../src/server/awx/imports';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { wrappedFlowText } from '../../src/server/firstCheck/wrap';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { ProjectSync } from '../../src/server/projects/sync';

const root = mkdtempSync(join(tmpdir(), 'afs-not-utf8-'));
const PASSWORD = 'correct horse battery staple';
const HELLO = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');
const NOT_UTF8 = /is not UTF-8 text/;
const latin1 = (text: string) => Buffer.from(text, 'latin1');
const TASKS = `- name: Push the banner
  ansible.builtin.debug:
    msg: "{{ banner_text }}"
- name: Users
  ansible.builtin.include_tasks: users.yml
`;
const PLAY = `- name: Site
  hosts: all
  tasks:
    - name: Caf\u00e9 uplink
      ansible.builtin.debug:
        msg: ready
`;

let database: Database;
let app: FastifyInstance;
let git: Git;
let dana = '';
let project: { id: string; key: string };
type Loose = ReturnType<typeof JSON.parse>;

async function call(method: 'GET' | 'POST' | 'PATCH', url: string, body?: unknown) {
  const reply = await app.inject({
    method,
    url: `/api/v2${url}`,
    headers: {
      cookie: dana,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
  return {
    status: reply.statusCode,
    body: reply.body,
    json: (reply.body ? reply.json() : {}) as Loose,
  };
}
async function put(files: Record<string, string | Buffer>, id = project.id): Promise<void> {
  const saved = await call('POST', `/projects/${id}/files`, {
    changes: Object.entries(files).map(([path, f]) => ({
      op: 'write',
      path,
      base64: Buffer.from(f as Buffer).toString('base64'),
    })),
  });
  expect(saved.status, saved.body).toBe(201);
}
const head = () => git.resolve(project.id, 'main');
const bytesOf = async (path: string) => git.read(project.id, await head(), path);
const refused = (r: { status: number; json: Loose; body: string }, file: string) => {
  expect(r.status, r.body).toBe(422);
  expect(r.json.message).toMatch(NOT_UTF8);
  expect(r.json.message).toContain(file);
};
const newProject = async (key: string) =>
  (await call('POST', '/workspaces/net/projects', { key, name: key, sample: 'hello' })).json;
const nodesOf = async (draft: string): Promise<FlowNode[]> => {
  const doc = (await call('GET', `/drafts/${draft}`)).json.snapshot.doc as FlowDocument;
  const all = (nodes: FlowNode[]): FlowNode[] =>
    nodes.flatMap((n) => [n, ...all((n.subflow?.nodes ?? []) as FlowNode[])]);
  return all(doc.nodes);
};
const retitle = (draft: string, id: string | undefined, title: string) =>
  call('POST', `/drafts/${draft}/commands`, {
    command: { kind: 'updateNode', id, patch: { title } },
  });

/** A draft as the server made one of such a file before it refused to. */
async function oldDraft(of: string, file: string, commit: string | undefined, bytes: Buffer) {
  const id = randomUUID();
  const at = new Date().toISOString();
  const user = await database.db.selectFrom('user_account').select('id').executeTakeFirstOrThrow();
  await database.db
    .insertInto('flow_draft')
    .values({
      id,
      project_id: of,
      file,
      base_commit: commit as string,
      text: bytes.toString('utf8'),
      revision: 0,
      created_by: user.id,
      created_at: at,
      updated_at: at,
      role_json: null,
    })
    .execute();
  return id;
}

beforeAll(async () => {
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
  git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  const sync = new ProjectSync(database.db, git, log);
  app = buildApp({ log, database, instance: 'test', projects: { git, sync, allowLocal: true } });
  await createUser(database.db, {
    login: 'dana',
    name: 'Dana Whitfield',
    password: PASSWORD,
    admin: true,
  });
  const reply = await app.inject({
    method: 'POST',
    url: '/api/v2/session',
    payload: { login: 'dana', password: PASSWORD },
  });
  dana = /afs_session=[^;]*/.exec([reply.headers['set-cookie']].flat().join(';'))?.[0] ?? '';
  await call('POST', '/workspaces', { key: 'net', name: 'Network' });
  project = await newProject('edge');
});
afterAll(async () => {
  await app.close();
  await database.close();
  rmSync(root, { recursive: true, force: true });
});

describe('a flow that is not UTF-8 (AFS-503)', () => {
  const old = latin1(`# Caf\u00e9 uplinks\n${HELLO}`);

  it('is not opened as a draft', async () => {
    await put({ 'flows/a.flow.yaml': old });
    refused(
      await call('POST', `/projects/${project.id}/drafts?path=flows/a.flow.yaml`),
      'flows/a.flow.yaml',
    );
  });

  it('is not written by a draft opened before this check, nor kept for a check run', async () => {
    await put({ 'flows/b.flow.yaml': old });
    const id = await oldDraft(project.id, 'flows/b.flow.yaml', await head(), old);
    const step = (await nodesOf(id)).find((n) => n.type === 'task');
    expect((await retitle(id, step?.id, 'Ping it')).status).toBe(200);
    refused(await call('POST', `/drafts/${id}/save`, {}), 'flows/b.flow.yaml');
    refused(await call('POST', `/drafts/${id}/dev-bundle`, {}), 'flows/b.flow.yaml');
    expect(await bytesOf('flows/b.flow.yaml')).toEqual(old);
  });

  it('is not merged over when the branch got such a file since', async () => {
    await put({ 'flows/c.flow.yaml': HELLO });
    const opened = await call('POST', `/projects/${project.id}/drafts?path=flows/c.flow.yaml`);
    expect(opened.status, opened.body).toBe(201);
    const step = (await nodesOf(opened.json.id)).find((n) => n.type === 'task');
    await retitle(opened.json.id, step?.id, 'Ping it');
    await put({ 'flows/c.flow.yaml': old });
    refused(await call('POST', `/drafts/${opened.json.id}/save`, {}), 'flows/c.flow.yaml');
    expect(await bytesOf('flows/c.flow.yaml')).toEqual(old);
  });
});

describe('a role with a file that is not UTF-8 (AFS-503)', () => {
  const users = latin1(
    '# Andr\u00e9 keeps this list\n- name: Add the admin\n  ansible.builtin.debug: {}\n',
  );
  const openRole = async (role: string) => {
    await put({
      [`roles/${role}/tasks/main.yml`]: TASKS,
      [`roles/${role}/tasks/users.yml`]: users,
    });
    return call('POST', `/projects/${project.id}/role-drafts?path=roles/${role}`);
  };

  it('opens, says so, and saves the files that are', async () => {
    const opened = await openRole('one');
    expect(opened.status, opened.body).toBe(201);
    expect(opened.json.notes.join(' ')).toMatch(NOT_UTF8);
    expect(opened.json.notes.join(' ')).toContain('roles/one/tasks/users.yml');
    const step = (await nodesOf(opened.json.id)).find((n) => n.title === 'Push the banner');
    await retitle(opened.json.id, step?.id, 'Push the login banner');
    const saved = await call('POST', `/drafts/${opened.json.id}/save`, {});
    expect(saved.status, saved.body).toBe(200);
    expect(String(await bytesOf('roles/one/tasks/main.yml'))).toContain('Push the login banner');
    expect(await bytesOf('roles/one/tasks/users.yml')).toEqual(users);
  });

  it('refuses a change to that file, at Save and for a check run', async () => {
    const opened = await openRole('two');
    const step = (await nodesOf(opened.json.id)).find((n) => n.title === 'Add the admin');
    expect((await retitle(opened.json.id, step?.id, 'Add the local admin')).status).toBe(200);
    refused(await call('POST', `/drafts/${opened.json.id}/save`, {}), 'roles/two/tasks/users.yml');
    refused(
      await call('POST', `/drafts/${opened.json.id}/dev-bundle`, {}),
      'roles/two/tasks/users.yml',
    );
    expect(await bytesOf('roles/two/tasks/users.yml')).toEqual(users);
  });

  it('refuses when the branch made the file so since', async () => {
    await put({
      'roles/three/tasks/main.yml': TASKS,
      'roles/three/tasks/users.yml': '- name: Add the admin\n  ansible.builtin.debug: {}\n',
    });
    const opened = await call('POST', `/projects/${project.id}/role-drafts?path=roles/three`);
    const step = (await nodesOf(opened.json.id)).find((n) => n.title === 'Push the banner');
    await retitle(opened.json.id, step?.id, 'Push the login banner');
    const now = latin1(`${TASKS}# Andr\u00e9 keeps this list\n`);
    await put({ 'roles/three/tasks/main.yml': now });
    refused(await call('POST', `/drafts/${opened.json.id}/save`, {}), 'roles/three/tasks/main.yml');
    expect(await bytesOf('roles/three/tasks/main.yml')).toEqual(now);
  });
});

describe('a flow made of files that are not UTF-8 (AFS-503)', () => {
  const role = latin1('- name: Caf\u00e9 uplink\n  ansible.builtin.debug: {}\n');

  it('is refused from a playbook: in a draft, and as a first check run', async () => {
    await put({
      'old.yml': latin1(PLAY),
      // Only a comment: nothing of it reaches the flow.
      'fine.yml': latin1(
        PLAY.replace('Caf\u00e9', 'Main').replace('- name: Site', '# Caf\u00e9\n- name: Site'),
      ),
      'flows/new.flow.yaml': newFlowText('New', 'new', createIdFactory()),
    });
    const id = (await call('POST', `/projects/${project.id}/drafts?path=flows/new.flow.yaml`)).json
      .id;
    refused(await call('POST', `/drafts/${id}/start-from`, { playbook: 'old.yml' }), 'old.yml');
    const before = await head();
    refused(
      await call('POST', `/projects/${project.id}/first-check`, { playbook: 'old.yml' }),
      'old.yml',
    );
    expect(await head()).toBe(before);
    const fine = await call('POST', `/drafts/${id}/start-from`, { playbook: 'fine.yml' });
    expect(fine.status, fine.body).toBe(200);
  });

  it('is refused when a role step expands', async () => {
    await put({
      'roles/uplink/tasks/main.yml': role,
      'flows/site.flow.yaml': await wrappedFlowText({ role: 'uplink' }, 'Site', 'site'),
    });
    const id = (await call('POST', `/projects/${project.id}/drafts?path=flows/site.flow.yaml`)).json
      .id;
    const step = (await nodesOf(id)).find((n) => n.impl?.kind === 'role');
    refused(
      await call('POST', `/drafts/${id}/expand-role`, { node: step?.id }),
      'roles/uplink/tasks/main.yml',
    );
  });

  it('is not made by the AWX import, which names the template and the file', async () => {
    const exported = JSON.parse(
      readFileSync(join(__dirname, '../fixtures/awx/export.json'), 'utf8'),
    );
    const src = jobTemplateFromExport(exported, 'Firewall baseline');
    const book = playbooksOf(src)[0] as string;
    await put({ [book]: latin1(PLAY) });
    const read = await previewItems({
      git,
      projectId: project.id,
      commit: (await head()) as string,
      from: { file: exported },
      templates: [{ kind: 'job', name: 'Firewall baseline' }],
      credentials: [],
      environments: [],
      earlier: new Map(),
      until: Date.now() + 60_000,
    });
    expect(read.items).toEqual([]);
    expect(read.failed.join()).toMatch(NOT_UTF8);
    expect(read.failed.join()).toContain(book);
  });
});

describe('the library (AFS-503)', () => {
  it('gives no copy of a subflow whose text is damaged, and says why', async () => {
    const library = await newProject('patterns');
    await call('PATCH', `/projects/${library.id}`, { library: true });
    const made = await call('POST', '/workspaces/net/projects', {
      key: 'fw',
      name: 'fw',
      sample: 'firewall-upgrade',
    });
    const file = 'flows/firewall-upgrade/firewall-upgrade.flow.yaml';
    const text = String(await git.read(made.json.id, made.json.commit, file));
    await put({ 'flows/good.flow.yaml': text }, library.id);
    await put(
      {
        'flows/old.flow.yaml': latin1(text.replace('title: Pre-checks', 'title: Pr\u00e9-checks')),
      },
      library.id,
    );
    const offered = (await call('GET', '/library/subflows')).json.subflows as {
      from: string;
      file: string;
      title: string;
    }[];
    const old = offered.find((s) => s.file === 'flows/old.flow.yaml' && s.title.startsWith('Pr'));
    const good = offered.find((s) => s.file === 'flows/good.flow.yaml');
    refused(
      await call('GET', `/library/subflow?from=${encodeURIComponent(old?.from ?? '')}`),
      'flows/old.flow.yaml',
    );
    expect(
      (await call('GET', `/library/subflow?from=${encodeURIComponent(good?.from ?? '')}`)).status,
    ).toBe(200);

    // Nor does a draft of such a file give the library a subflow with the characters lost.
    const bytes = latin1(text.replace('title: Pre-checks', 'title: Pr\u00e9-checks'));
    await put({ [file]: bytes }, made.json.id);
    const commit = await git.resolve(made.json.id, 'main');
    const draft = await oldDraft(made.json.id, file, commit, bytes);
    const step = (await nodesOf(draft)).find((n) => n.subflow && n.title.startsWith('Pr'));
    refused(
      await call('POST', `/drafts/${draft}/save-to-library`, {
        node: step?.id,
        library: 'net/patterns',
        key: 'pre',
      }),
      file,
    );
  });
});
