// A role edited as a flow on the server (AFS-404), against a real repository: roles/<name> opens as
// a draft (tasks as steps, handlers after them, an included file as a subflow, defaults as inputs);
// Save writes only what changed into the role's files, keeping comments; a Save after the branch
// changed the role merges the two line by line, and refuses where both changed the same lines;
// what a role cannot hold is refused at Save and nothing is written.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { wrappedFlowText } from '../../src/server/firstCheck/wrap';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace, type Project } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { grant } from './helpers/grant';
import { type TestRepo, testRepo } from './helpers/repo';

const ROLE = 'roles/edge_baseline';
const TASKS = `---
# Baseline for the edge switches.
- name: Set the NTP servers
  cisco.ios.ios_ntp_global:
    config:
      servers: "{{ ntp_servers }}"
  tags: [ntp] # kept as written
  notify: Save config

- name: Push the banner
  cisco.ios.ios_banner:
    banner: login
    text: "{{ banner_text }}"

- name: Users
  ansible.builtin.include_tasks: users.yml
`;
const USERS = `- name: Add the local admin
  cisco.ios.ios_user:
    name: netops
`;
const HANDLERS = `- name: Save config
  cisco.ios.ios_config:
    save_when: modified
`;
const DEFAULTS = `# Site values.
ntp_servers:
  - 192.0.2.10
banner_text: Authorized use only
`;

const root = mkdtempSync(join(tmpdir(), 'afs-role-drafts-'));
let database: Database;
let app: FastifyInstance;
let sync: ProjectSync;
let source: TestRepo;
let bare: string;
let project: Project;
let git: Git;
let operation = '';
type Loose = ReturnType<typeof JSON.parse>;
const tokens: Record<string, string> = {};

beforeAll(async () => {
  source = testRepo({
    [`${ROLE}/tasks/main.yml`]: TASKS,
    [`${ROLE}/tasks/users.yml`]: USERS,
    [`${ROLE}/handlers/main.yml`]: HANDLERS,
    [`${ROLE}/defaults/main.yml`]: DEFAULTS,
    'roles/plain/tasks/main.yml': USERS,
    'hello.flow.yaml': readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8'),
    'site.flow.yaml': await wrappedFlowText({ role: 'edge_baseline' }, 'Site', 'site'),
    'inventory/hosts.yaml': 'all:\n  hosts:\n    sw-edge-01:\n      ansible_host: 192.0.2.21\n',
  });
  bare = join(root, 'source.git');
  execFileSync('git', ['clone', '--quiet', '--bare', source.dir, bare]);
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
  git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  sync = new ProjectSync(database.db, git, log);
  app = buildApp({ log, database, instance: 'test', projects: { git, sync, allowLocal: true } });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const workspace = await createWorkspace(database.db, { key: 'net', name: 'Network' });
  const made = await createProject(
    database.db,
    workspace.id,
    { key: 'edge', name: 'Edge', gitUrl: bare, pollSeconds: 0 },
    true,
  );
  project = (await sync.sync(made.id)) as Project;
  const u = await createUser(database.db, {
    login: 'dana',
    name: 'Dana Whitfield',
    email: 'dana@example.net',
  });
  await grant(database.db, 'net', 'dana', 'rw');
  tokens.dana = (await createToken(database.db, u.id, { name: 't' })).token;
  operation = (
    await new LaunchConfigs(database.db, git).create(project.id, {
      name: 'Hello',
      flowFile: 'hello.flow.yaml',
      inventory: 'inventory/hosts.yaml',
    })
  ).id;
});
afterAll(async () => {
  await sync.stop();
  await app.close();
  await database.close();
  source.remove();
  rmSync(root, { recursive: true, force: true });
});

const api = () => `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/v2`;
const call = async (method: string, path: string, body?: unknown) => {
  const reply = await fetch(`${api()}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${tokens.dana}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: reply.status, json: (await reply.json().catch(() => undefined)) as Loose };
};
const show = (commit: string, path: string) =>
  execFileSync('git', ['show', `${commit}:${path}`], { cwd: bare, encoding: 'utf8' });

/** A push straight to the source, as someone outside the server would. */
function pushElsewhere(path: string, edit: (text: string) => string): void {
  const clone = mkdtempSync(join(root, 'other-'));
  execFileSync('git', ['clone', '--quiet', bare, clone]);
  const g = (...args: string[]) => execFileSync('git', args, { cwd: clone, encoding: 'utf8' });
  const file = join(clone, path);
  writeFileSync(file, edit(g('show', `HEAD:${path}`)));
  g('-c', 'user.name=Dana', '-c', 'user.email=dana@example.net', 'commit', '-qam', 'Elsewhere');
  g('push', '--quiet', 'origin', 'HEAD:main');
}

async function openRole(): Promise<{ id: string; ids: Map<string, string> }> {
  const opened = await call('POST', `/projects/${project.id}/role-drafts?path=${ROLE}`);
  expect([200, 201]).toContain(opened.status);
  expect(opened.json.role).toBe(ROLE);
  const shown = await call('GET', `/drafts/${opened.json.id}`);
  expect(shown.status, JSON.stringify(shown.json)).toBe(200);
  const nodes = (shown.json.snapshot.doc as FlowDocument).nodes;
  const ids = new Map(nodes.map((n) => [n.key, n.id] as const));
  return { id: opened.json.id, ids };
}

const retitle = (id: string | undefined, title: string) => ({
  command: { kind: 'updateNode', id, patch: { title } },
});

describe('a role edited as a flow (AFS-404)', () => {
  it('opens as a draft of steps, and Save writes only what changed', async () => {
    const { id, ids } = await openRole();
    expect([...ids.keys()]).toEqual(
      expect.arrayContaining(['set-the-ntp-servers', 'push-the-banner', 'users', 'save-config']),
    );
    const edit = await call('POST', `/drafts/${id}/commands`, {
      ...retitle(ids.get('push-the-banner'), 'Push the login banner'),
    });
    expect(edit.status).toBe(200);
    const summary = (await call('GET', `/drafts/${id}/summary`)).json;
    expect(summary.changed).toBe(true);
    const saved = await call('POST', `/drafts/${id}/save`, {});
    expect(saved.status).toBe(200);
    expect(show(saved.json.commit, `${ROLE}/tasks/main.yml`)).toBe(
      TASKS.replace('- name: Push the banner', '- name: Push the login banner'),
    );
    // Only the file that changed is in the commit.
    const files = execFileSync(
      'git',
      ['diff', '--name-only', `${saved.json.commit}~1`, saved.json.commit],
      { cwd: bare, encoding: 'utf8' },
    ).trim();
    expect(files).toBe(`${ROLE}/tasks/main.yml`);
    expect((await call('GET', `/drafts/${id}`)).status).toBe(404);
  });

  it('merges a change the branch made since, line by line', async () => {
    const { id, ids } = await openRole();
    await call('POST', `/drafts/${id}/commands`, retitle(ids.get('set-the-ntp-servers'), 'NTP'));
    pushElsewhere(`${ROLE}/tasks/main.yml`, (t) => t.replace('banner: login', 'banner: motd'));
    const saved = await call('POST', `/drafts/${id}/save`, {});
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    const text = show(saved.json.commit, `${ROLE}/tasks/main.yml`);
    expect(text).toContain('- name: NTP\n');
    expect(text).toContain('banner: motd');
    expect(text).toContain('# kept as written');
  });

  it('refuses where the branch changed the same lines, and what a role cannot hold', async () => {
    const { id, ids } = await openRole();
    await call('POST', `/drafts/${id}/commands`, retitle(ids.get('users'), 'Local users'));
    pushElsewhere(`${ROLE}/tasks/main.yml`, (t) => t.replace('- name: Users', '- name: Accounts'));
    const clash = await call('POST', `/drafts/${id}/save`, {});
    expect(clash.status, JSON.stringify(clash.json)).toBe(422);
    expect(clash.json.message).toContain(`${ROLE}/tasks/main.yml was changed on the branch`);
    await call('DELETE', `/drafts/${id}`);

    const next = await openRole();
    const added = await call('POST', `/drafts/${next.id}/commands`, {
      command: { kind: 'addNode', type: 'decision', title: 'Which model' },
    });
    expect(added.status).toBe(200);
    const head = (await call('GET', `/projects/${project.id}`)).json.commit;
    const refused = await call('POST', `/drafts/${next.id}/save`, {});
    expect(refused.status).toBe(422);
    expect(refused.json.message).toContain('"Which model" is a decision: a role has tasks only');
    expect((await call('GET', `/projects/${project.id}`)).json.commit).toBe(head);
    await call('DELETE', `/drafts/${next.id}`);
  });

  it('refuses where both gave the same task the same key, at other lines (AFS-585)', async () => {
    const { id, ids } = await openRole();
    // Written after the task's own keys by the draft, before them by the branch: the lines merge.
    const edit = await call('POST', `/drafts/${id}/commands`, {
      command: {
        kind: 'updateNode',
        id: ids.get('push-the-login-banner'),
        patch: { keywords: { when: "inventory_hostname in groups['edge']" } },
      },
    });
    expect(edit.status, JSON.stringify(edit.json)).toBe(200);
    const main = `${ROLE}/tasks/main.yml`;
    const name = /- name: Push the .*\n/;
    pushElsewhere(main, (t) => t.replace(name, (l) => `${l}  when: not frozen | bool\n`));
    const theirs = execFileSync('git', ['rev-parse', 'main'], { cwd: bare, encoding: 'utf8' });
    const saved = await call('POST', `/drafts/${id}/save`, {});
    expect(saved.status, JSON.stringify(saved.json)).toBe(422);
    expect(saved.json.message).toContain(`${main} was changed on the branch in the same places`);
    expect(execFileSync('git', ['rev-parse', 'main'], { cwd: bare, encoding: 'utf8' })).toBe(
      theirs,
    );
    // The edits are still in the draft.
    expect((await call('GET', `/drafts/${id}/summary`)).json.changed).toBe(true);
    await call('DELETE', `/drafts/${id}`);
    pushElsewhere(main, (t) => t.replace('  when: not frozen | bool\n', ''));
  });

  it('AFS-597: refuses a new double key, also where the file had another; and a second loop', async () => {
    const main = `${ROLE}/tasks/main.yml`;
    const original = show('main', main);
    const name = /- name: Push the .*\n/;
    const ntp = /- name: NTP\n/;
    for (const [theirs, mine] of [
      ['  when: not frozen | bool\n', { when: "inventory_hostname in groups['edge']" }],
      ['  with_items: [a]\n', { loop: ['b'] }],
    ] as const) {
      // An old double key in another task.
      pushElsewhere(main, (t) => t.replace(ntp, (l) => `${l}  when: one\n  when: two\n`));
      await sync.sync(project.id);
      const { id, ids } = await openRole();
      const edit = await call('POST', `/drafts/${id}/commands`, {
        command: {
          kind: 'updateNode',
          id: ids.get('push-the-login-banner'),
          patch: { keywords: mine },
        },
      });
      expect(edit.status, JSON.stringify(edit.json)).toBe(200);
      pushElsewhere(main, (t) => t.replace(name, (l) => `${l}${theirs}`));
      const saved = await call('POST', `/drafts/${id}/save`, {});
      expect(saved.status, JSON.stringify(saved.json)).toBe(422);
      expect(saved.json.message).toContain(`${main} was changed on the branch in the same places`);
      await call('DELETE', `/drafts/${id}`);
      pushElsewhere(main, () => original);
      await sync.sync(project.id);
    }
  });

  it('AFS-597: does not add a file the branch has got under another ending', async () => {
    const opened = await call('POST', `/projects/${project.id}/role-drafts?path=roles/plain`);
    const added = await call('POST', `/drafts/${opened.json.id}/commands`, {
      command: {
        kind: 'setContractField',
        target: 'flow',
        side: 'inputs',
        name: 'netops_shell',
        field: { type: 'string', default: 'sh' },
      },
    });
    expect(added.status, JSON.stringify(added.json)).toBe(200);
    const clone = mkdtempSync(join(root, 'twin-'));
    execFileSync('git', ['clone', '--quiet', bare, clone]);
    mkdirSync(join(clone, 'roles/plain/defaults'));
    writeFileSync(join(clone, 'roles/plain/defaults/main.yaml'), 'netops_shell: bash\n');
    const as = ['-c', 'user.name=Dana', '-c', 'user.email=dana@example.net'];
    execFileSync('git', ['add', '.'], { cwd: clone });
    execFileSync('git', [...as, 'commit', '-qm', 'Defaults'], { cwd: clone });
    execFileSync('git', ['push', '--quiet', 'origin', 'HEAD:main'], { cwd: clone });
    const saved = await call('POST', `/drafts/${opened.json.id}/save`, {});
    expect(saved.status, JSON.stringify(saved.json)).toBe(422);
    expect(saved.json.message).toContain(
      'roles/plain/defaults/main.yaml was added on the branch since the draft began',
    );
    await call('DELETE', `/drafts/${opened.json.id}`);
  });

  it("says why the Git host refused the save, in the host's words (AFS-586)", async () => {
    const { id, ids } = await openRole();
    await call('POST', `/drafts/${id}/commands`, retitle(ids.get('accounts'), 'Local users'));
    const hook = join(bare, 'hooks', 'pre-receive');
    mkdirSync(join(bare, 'hooks'), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\necho "main is protected: open a pull request" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    try {
      const saved = await call('POST', `/drafts/${id}/save`, {});
      expect(saved.status, JSON.stringify(saved.json)).toBe(400);
      expect(saved.json.error).toBe('source_refused');
      expect(saved.json.message).toContain('main is protected: open a pull request');
    } finally {
      rmSync(hook);
    }
    expect((await call('GET', `/drafts/${id}/summary`)).json.changed).toBe(true);
    await call('DELETE', `/drafts/${id}`);
  });

  it("Check… runs the draft's role through a flow of one step, with an operation's settings", async () => {
    const { id, ids } = await openRole();
    await call(
      'POST',
      `/drafts/${id}/commands`,
      retitle(ids.get('push-the-login-banner'), 'Banner'),
    );
    const kept = await call('POST', `/drafts/${id}/dev-bundle`, {});
    expect(kept.status, JSON.stringify(kept.json)).toBe(201);
    expect(kept.json.file).toBe('check-role-edge-baseline.flow.yaml');
    // The check's commit has the role as Save would write it, and the flow that runs it.
    const at = (path: string) => git.read(project.id, kept.json.commit, path);
    expect((await at(`${ROLE}/tasks/main.yml`))?.toString('utf8')).toContain('- name: Banner\n');
    expect((await at(kept.json.file))?.toString('utf8')).toContain('ref: edge_baseline');
    const form = await call('GET', `/operations/${operation}/form?dev=${kept.json.id}`);
    expect(form.status, JSON.stringify(form.json)).toBe(200);
    expect(form.json.commit).toBe(kept.json.commit);
    const check = await call('POST', `/operations/${operation}/check`, {
      dev: kept.json.id,
      inputs: { devices: 'sw-edge-01' },
    });
    expect(check.status, JSON.stringify(check.json)).toBe(200);
    expect(check.json.launch).toMatchObject({
      commit: kept.json.commit,
      mode: 'check',
      flow: { name: 'Check role edge_baseline' },
    });
    // The operation itself still runs its own flow (ready or not, the answer has its form).
    const own = await call('POST', `/operations/${operation}/check`, {});
    expect(own.json.form.flow.file).toBe('hello.flow.yaml');
    await call('DELETE', `/drafts/${id}`);
  });

  it("a flow's role step opens its role (Edit Role as Flow)", async () => {
    const flow = await call('POST', `/projects/${project.id}/drafts?path=site.flow.yaml`);
    const shown = await call('GET', `/drafts/${flow.json.id}`);
    const step = (shown.json.snapshot.doc as FlowDocument).nodes.find((n) => n.key === 'run');
    const found = await call('POST', `/drafts/${flow.json.id}/open-role`, { node: step?.id });
    expect(found.status, JSON.stringify(found.json)).toBe(200);
    expect(found.json).toEqual({ path: ROLE });
    const start = (shown.json.snapshot.doc as FlowDocument).nodes.find((n) => n.type === 'start');
    const refused = await call('POST', `/drafts/${flow.json.id}/open-role`, { node: start?.id });
    expect(refused.status).toBe(422);
    await call('DELETE', `/drafts/${flow.json.id}`);
  });

  it('refuses a folder that is not a role', async () => {
    const opened = await call('POST', `/projects/${project.id}/role-drafts?path=roles/nothing`);
    expect(opened.status).toBe(422);
    expect(opened.json.message).toContain('has no tasks/main.yml');
  });
});
