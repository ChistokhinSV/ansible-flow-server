// AFS-78: a project's files in the pages: the tree of a branch, a file's bytes and history, and
// Save, one commit with a change set (write, upload, unpack, move, delete), refused only when the
// branch changed the same files since the change set began; recorded like a push and audited.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { strToU8, zipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/server/app';
import { listAudit } from '../../src/server/audit/store';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { createLogger } from '../../src/server/log';
import { Notifier } from '../../src/server/notify/notifier';
import { Git } from '../../src/server/projects/git';
import { deleteProject, getProject, listPushes } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { grant } from './helpers/grant';

const root = mkdtempSync(join(tmpdir(), 'afs-files-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const PASSWORD = 'correct horse battery staple';

let database: Database;
let app: FastifyInstance;
let notifier: Notifier;
let git: Git;
/** Why the server may change no repository; undefined: it may. */
let notChanging: string | undefined;
let dana: string;
let omar: string;
let lina: string;
let project: { id: string; commit: string };

beforeAll(async () => {
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
  git = new Git({
    reposDir: join(root, 'repos'),
    allowLocal: true,
    notChanging: async () => notChanging,
  });
  const sync = new ProjectSync(database.db, git, log);
  notifier = new Notifier(database.db, [], log, { keepDays: 30 });
  app = buildApp({
    log,
    database,
    instance: 'test',
    projects: { git, sync, allowLocal: true },
    notifier,
  });
  const signIn = async (login: string, admin: boolean) => {
    await createUser(database.db, { login, name: login, password: PASSWORD, admin });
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
      key: 'flows',
      name: 'Flows',
      sample: 'hello',
    })
  ).json();
});
afterAll(async () => {
  await app.close();
  await database.close();
});

function call(cookie: string, method: 'GET' | 'POST' | 'DELETE', url: string, body?: unknown) {
  return app.inject({
    method,
    url,
    headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
}

const files = (branch?: string) =>
  call(lina, 'GET', `/api/v2/projects/${project.id}/files${branch ? `?branch=${branch}` : ''}`);
const save = (who: string, body: unknown) =>
  call(who, 'POST', `/api/v2/projects/${project.id}/files`, body);
const content = (commit: string, path: string, download = false) =>
  call(
    lina,
    'GET',
    `/api/v2/projects/${project.id}/files/content?commit=${commit}&path=${encodeURIComponent(path)}${download ? '&download=true' : ''}`,
  );

describe('the files of a project', () => {
  it('lists the branch, saves a change set as one commit by the person, and records it', async () => {
    const before = (await files()).json();
    expect(before.branch).toBe('main');
    expect(before.commit).toBe(project.commit);
    expect(before.files.length).toBeGreaterThan(0);
    const flow = before.files.find((f: { path: string }) => f.path.endsWith('.flow.yaml'));
    expect(flow.size).toBeGreaterThan(0);

    // ro may look, not save.
    expect(
      (await save(lina, { changes: [{ op: 'write', path: 'x.txt', text: 'x' }] })).statusCode,
    ).toBe(403);

    const zip = Buffer.from(
      zipSync({
        'web/tasks/main.yml': strToU8('- ansible.builtin.ping:\n'),
        'web/defaults/main.yml': strToU8('web_port: 8080\n'),
      }),
    ).toString('base64');
    const saved = await save(omar, {
      base: project.commit,
      message: 'Add the web role and its template',
      changes: [
        { op: 'write', path: 'templates/web.conf.j2', text: 'listen {{ web_port }};\n' },
        {
          op: 'write',
          path: 'files/run.sh',
          base64: Buffer.from('#!/bin/sh\n').toString('base64'),
          executable: true,
        },
        {
          op: 'write',
          path: 'files/blob.bin',
          base64: Buffer.from([0, 1, 2, 255]).toString('base64'),
        },
        { op: 'write', path: 'files/план №2 (итог).md', text: 'итог\n' },
        { op: 'unpack', path: 'roles', base64: zip },
        { op: 'move', from: 'templates', to: 'roles/web/templates' },
      ],
    });
    expect(saved.statusCode).toBe(201);
    const { commit, files: touched } = saved.json();
    expect(touched).toEqual([
      'files/blob.bin',
      'files/run.sh',
      'files/план №2 (итог).md',
      'roles/web/defaults/main.yml',
      'roles/web/tasks/main.yml',
      'roles/web/templates/web.conf.j2',
    ]);
    const after = (await files()).json();
    expect(after.commit).toBe(commit);
    const paths = after.files.map((f: { path: string }) => f.path);
    expect(paths).not.toContain('templates/web.conf.j2');
    expect(after.files.find((f: { path: string }) => f.path === 'files/run.sh').executable).toBe(
      true,
    );
    const info = await git.commitInfo(project.id, commit);
    expect(info).toMatchObject({ subject: 'Add the web role and its template' });

    // Text reads as text; anything else, or a download, as an attachment that is never a page.
    const text = await content(commit, 'roles/web/templates/web.conf.j2');
    expect(text.headers['content-type']).toMatch(/^text\/plain/);
    expect(text.body).toBe('listen {{ web_port }};\n');
    const blob = await content(commit, 'files/blob.bin');
    expect(blob.headers['content-disposition']).toMatch(/^attachment; filename="blob.bin"/);
    expect(blob.rawPayload).toEqual(Buffer.from([0, 1, 2, 255]));
    // AFS-453: a name outside ASCII downloads under its own name, with an ASCII fallback.
    const named = await content(commit, 'files/план №2 (итог).md', true);
    expect(named.statusCode).toBe(200);
    expect(named.headers['content-disposition']).toBe(
      `attachment; filename="____ _2 (____).md"; filename*=UTF-8''${encodeURIComponent('план №2 ').replace(/[()]/g, '')}%28${encodeURIComponent('итог')}%29.md`,
    );
    expect(named.rawPayload.toString('utf8')).toBe('итог\n');
    expect((await content(commit, '../etc/passwd')).statusCode).toBe(422);
    const history = (
      await call(
        lina,
        'GET',
        `/api/v2/projects/${project.id}/files/history?commit=${commit}&path=roles/web`,
      )
    ).json();
    expect(history[0]).toMatchObject({ commit, author: 'omar' });

    const pushes = await listPushes(database.db, project.id);
    expect(pushes[0]).toMatchObject({
      ref: 'main',
      from: project.commit,
      to: commit,
      login: 'omar',
    });
    const audit = await listAudit(database.db, { action: 'project.files-save' });
    expect(audit.entries[0]).toMatchObject({
      actor: { login: 'omar' },
      detail: { branch: 'main' },
    });
    project.commit = commit;
  });

  it('AFS-593: keeps to its branch, its turn and its project while others change them', async () => {
    const change = (path: string) => ({ changes: [{ op: 'write', path, text: 'x\n' }] });
    const main = (await git.refs(project.id)).get('main') as string;
    await git.setBranch(project.id, 'other', { commit: main });
    const ref = (git_ref: string) =>
      database.db.updateTable('project').set({ git_ref }).where('id', '=', project.id).execute();
    const real = ProjectSync.prototype.changingNow;
    const waits = vi
      .spyOn(ProjectSync.prototype, 'changingNow')
      .mockImplementationOnce(async function (this: ProjectSync, id, work) {
        await ref('other');
        return real.call(this, id, work) as never;
      });
    const saved = await save(omar, change('late.txt'));
    waits.mockRestore();
    await ref('main');
    expect(saved.json()).toMatchObject({ branch: 'main' });
    expect((await git.refs(project.id)).get('other')).toBe(main);

    // A conflict is looked at again in turn, never beside another change.
    const outside = vi.spyOn(ProjectSync.prototype, 'sync');
    const clash = await save(omar, {
      base: main,
      changes: [{ op: 'write', path: 'late.txt', text: 'y\n' }],
    });
    expect(clash.statusCode).toBe(409);
    expect(outside).toHaveBeenCalledWith(project.id);
    outside.mockRestore();

    // Deleted while its save goes on.
    const gone = (
      await call(dana, 'POST', '/api/v2/workspaces/net/projects', {
        key: 'gone',
        name: 'Gone',
        sample: 'hello',
      })
    ).json();
    const landed = ProjectSync.prototype.landed;
    const deleting = vi
      .spyOn(ProjectSync.prototype, 'landed')
      .mockImplementationOnce(async function (this: ProjectSync, ...args) {
        await deleteProject(database.db, gone.id);
        return landed.apply(this, args);
      });
    const late = await call(omar, 'POST', `/api/v2/projects/${gone.id}/files`, change('late.txt'));
    deleting.mockRestore();
    expect([late.statusCode, late.json().error]).toEqual([404, 'not_found']);
    project.commit = (await git.refs(project.id)).get('main') as string;
  });

  it('goes on top of a branch that moved, and refuses where the branch changed the same files', async () => {
    const base = project.commit;
    // Someone else changes the template meanwhile.
    const moved = await git.commitFile(project.id, {
      parent: base,
      path: 'roles/web/templates/web.conf.j2',
      text: 'listen 80;\n',
      author: { name: 'Lina', email: 'lina@example.net' },
      message: 'Port 80',
    });
    await git.publish(project.id, 'main', base, moved);

    const clash = await save(omar, {
      base,
      changes: [{ op: 'write', path: 'roles/web/templates/web.conf.j2', text: 'listen 443;\n' }],
    });
    expect(clash.statusCode).toBe(409);
    expect(clash.json()).toMatchObject({
      error: 'conflict',
      files: ['roles/web/templates/web.conf.j2'],
      // AFS-232: where the branch is now, where a change set without those files begins.
      head: moved,
    });
    // AFS-232: the project is read again at once: its header shows where the branch is now.
    expect((await getProject(database.db, project.id))?.commit).toBe(moved);
    // A folder move over a file the branch changed clashes too.
    expect(
      (await save(omar, { base, changes: [{ op: 'move', from: 'roles/web', to: 'roles/www' }] }))
        .statusCode,
    ).toBe(409);

    const ok = await save(omar, {
      base,
      changes: [{ op: 'write', path: 'roles/web/defaults/main.yml', text: 'web_port: 9090\n' }],
    });
    expect(ok.statusCode).toBe(201);
    const commit = ok.json().commit;
    // On top of the moved branch: the template's last change is the other person's.
    const last = await git.fileHistory(project.id, commit, 'roles/web/templates/web.conf.j2', {
      limit: 1,
    });
    expect(last[0]?.commit).toBe(moved);
    expect((await content(commit, 'roles/web/templates/web.conf.j2')).body).toBe('listen 80;\n');
    project.commit = commit;
  });

  it('refuses paths outside the project, .git, a file over a folder, and nothing to save', async () => {
    const refused = async (changes: unknown[]) => {
      const r = await save(omar, { changes });
      return [r.statusCode, r.json().message];
    };
    expect((await refused([{ op: 'write', path: '../x', text: '' }]))[0]).toBe(422);
    expect((await refused([{ op: 'write', path: 'a/.git/config', text: '' }]))[0]).toBe(422);
    expect((await refused([{ op: 'write', path: 'roles/web', text: '' }]))[1]).toMatch(
      /a file and a folder/,
    );
    expect((await refused([{ op: 'delete', path: 'nothing/here' }]))[0]).toBe(404);
    expect((await refused([{ op: 'move', from: 'roles', to: 'roles/inner' }]))[1]).toMatch(
      /into itself/,
    );
    // A change that changes nothing makes no commit.
    const same = await save(omar, {
      changes: [{ op: 'write', path: 'roles/web/defaults/main.yml', text: 'web_port: 9090\n' }],
    });
    expect(same.json()).toMatchObject({ unchanged: true, commit: project.commit });
  });

  it('saves on another branch, and deletes folders', async () => {
    await call(omar, 'POST', `/api/v2/projects/${project.id}/branches`, {
      name: 'try/files',
      from: 'main',
    });
    const r = await save(omar, {
      branch: 'try/files',
      changes: [{ op: 'delete', path: 'roles' }],
    });
    expect(r.statusCode, r.body).toBe(201);
    // AFS-232: saved without a message, more changes than the subject names: each in the body.
    const four = await save(omar, {
      branch: 'try/files',
      changes: ['a', 'b', 'c', 'd'].map((n) => ({ op: 'write', path: `${n}.txt`, text: n })),
    });
    expect(four.statusCode, four.body).toBe(201);
    const shown = (
      await call(lina, 'GET', `/api/v2/projects/${project.id}/commits/${four.json().commit}`)
    ).json();
    expect(JSON.stringify(shown)).toContain('Add a.txt and 3 more changes');
    expect(JSON.stringify(shown)).toContain('- Add d.txt');
    const there = (await files('try/files')).json();
    expect(there.files.some((f: { path: string }) => f.path.startsWith('roles/'))).toBe(false);
    // main is as it was.
    expect((await files()).json().commit).toBe(project.commit);
    expect((await files('nope')).statusCode).toBe(404);
  });

  it('AFS-150: an archive replaces a file that is there only when the save says it may', async () => {
    const hosted = (
      await call(dana, 'POST', '/api/v2/workspaces/net/projects', { key: 'zips', name: 'Zips' })
    ).json();
    const at = (body: unknown) => call(omar, 'POST', `/api/v2/projects/${hosted.id}/files`, body);
    expect(
      (await at({ changes: [{ op: 'write', path: 'README.md', text: '# Zips\n' }] })).statusCode,
    ).toBe(201);
    const zipOf = (files: Record<string, string>) =>
      Buffer.from(
        zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)]))),
      ).toString('base64');
    // The same bytes, or a new file, replace nothing: saved at once.
    const same = await at({
      changes: [
        { op: 'unpack', path: '', base64: zipOf({ 'README.md': '# Zips\n', 'a.txt': 'a' }) },
      ],
    });
    expect(same.statusCode, same.body).toBe(201);
    expect(same.json().files).toEqual(['a.txt']);
    // Other bytes for README.md: refused with the files named, nothing saved.
    const other = { op: 'unpack', path: '', base64: zipOf({ 'README.md': 'other', 'b.txt': 'b' }) };
    const refused = await at({ changes: [other] });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: 'replaces', files: ['README.md'] });
    const before = (await call(lina, 'GET', `/api/v2/projects/${hosted.id}/files`)).json();
    expect(before.files.map((f: { path: string }) => f.path)).not.toContain('b.txt');
    // Said it may: saved.
    const replaced = await at({ changes: [{ ...other, replace: true }] });
    expect(replaced.statusCode, replaced.body).toBe(201);
    expect(replaced.json().files).toEqual(['README.md', 'b.txt']);
  });

  it('makes the first commit of an empty hosted project (AFS-113)', async () => {
    const empty = (
      await call(dana, 'POST', '/api/v2/workspaces/net/projects', { key: 'empty', name: 'Empty' })
    ).json();
    expect(empty.commit ?? null).toBeNull();
    const r = await call(omar, 'POST', `/api/v2/projects/${empty.id}/files`, {
      branch: 'main',
      message: 'Add the flow First',
      changes: [{ op: 'write', path: 'flows/first.flow.yaml', text: 'flow: {}\n' }],
    });
    expect(r.statusCode, r.body).toBe(201);
    const saved = r.json();
    expect(saved.files).toEqual(['flows/first.flow.yaml']);
    const there = (await call(lina, 'GET', `/api/v2/projects/${empty.id}/files`)).json();
    expect(there.commit).toBe(saved.commit);
    expect(there.files.map((f: { path: string }) => f.path)).toEqual(['flows/first.flow.yaml']);
    const pushes = await listPushes(database.db, empty.id);
    expect(pushes[0]).toMatchObject({ ref: 'main', to: saved.commit });
    // From then on it is an ordinary save on top.
    const next = await call(omar, 'POST', `/api/v2/projects/${empty.id}/files`, {
      changes: [{ op: 'write', path: 'README.md', text: '# Empty\n' }],
    });
    expect(next.statusCode, next.body).toBe(201);
  });

  it('takes playbooks, uploaded or unpacked, as the first commit of an empty project (AFS-159)', async () => {
    const empty = (
      await call(dana, 'POST', '/api/v2/workspaces/net/projects', { key: 'books', name: 'Books' })
    ).json();
    // The Files page of an empty project lists nothing, without an error.
    const none = await call(lina, 'GET', `/api/v2/projects/${empty.id}/files`);
    expect(none.statusCode, none.body).toBe(200);
    expect(none.json()).toEqual({ branch: 'main', files: [] });
    const zip = Buffer.from(
      zipSync({
        'site.yml': strToU8('- hosts: all\n  tasks: []\n'),
        'roles/ntp/tasks/main.yml': strToU8('- debug: msg=ntp\n'),
      }),
    ).toString('base64');
    const r = await call(omar, 'POST', `/api/v2/projects/${empty.id}/files`, {
      branch: 'main',
      changes: [
        { op: 'unpack', path: 'playbooks', base64: zip },
        { op: 'write', path: 'README.md', text: '# Books\n' },
      ],
    });
    expect(r.statusCode, r.body).toBe(201);
    const there = (await call(lina, 'GET', `/api/v2/projects/${empty.id}/files`)).json();
    expect(there.files.map((f: { path: string }) => f.path).sort()).toEqual([
      'README.md',
      'playbooks/roles/ntp/tasks/main.yml',
      'playbooks/site.yml',
    ]);
  });

  it('AFS-187: deleting a flow turns off the schedules that fire it from that branch', async () => {
    const listed = (await files()).json();
    const flow = listed.files.find((f: { path: string }) => f.path.endsWith('.flow.yaml')).path;
    const now = new Date().toISOString();
    const config = (id: string, commit: string | null) => ({
      id,
      project_id: project.id,
      name: id,
      description: null,
      flow_file: flow,
      git_ref: null,
      commit_id: commit,
      inventory: null,
      ee_image: null,
      environment_id: null,
      mode: 'check',
      run_limit: null,
      inputs_json: '{}',
      notify_json: null,
      created_at: now,
      updated_at: now,
    });
    await database.db
      .insertInto('launch_config')
      .values([config('follows', null), config('pinned', listed.commit)])
      .execute();
    const owner = await database.db
      .selectFrom('user_account')
      .select(['id', 'login'])
      .where('login', '=', 'omar')
      .executeTakeFirstOrThrow();
    const schedule = (id: string, configId: string) => ({
      id,
      config_id: configId,
      name: id,
      kind: 'cron',
      cron: '0 3 * * *',
      timezone: 'UTC',
      once_at: null,
      enabled: 1,
      mode: null,
      inputs_json: '{}',
      commit_id: null,
      missed: 'once',
      overlap: 'skip',
      owner_id: owner.id,
      owner_login: owner.login,
      next_at: now,
      last_at: null,
      last_result: null,
      last_detail: null,
      last_run_id: null,
      last_errors_json: null,
      created_by: owner.login,
      created_at: now,
      updated_at: now,
    });
    await database.db
      .insertInto('schedule')
      .values([schedule('nightly', 'follows'), schedule('kept', 'pinned')])
      .execute();
    const r = await save(omar, { changes: [{ op: 'delete', path: flow }] });
    expect(r.statusCode, r.body).toBe(201);
    const rows = await database.db
      .selectFrom('schedule')
      .select(['name', 'enabled', 'next_at'])
      .orderBy('name')
      .execute();
    // The pinned configuration still has the flow at its commit: its schedule stays on.
    expect(rows).toEqual([
      { name: 'kept', enabled: 1, next_at: now },
      { name: 'nightly', enabled: 0, next_at: null },
    ]);
    const audit = await listAudit(database.db, { action: 'schedule.change' });
    expect(audit.entries[0]).toMatchObject({
      actor: { login: 'omar' },
      object: { type: 'schedule', name: 'nightly' },
      result: 'ok',
      detail: { changed: ['enabled'] },
    });
  });
  it('AFS-210: a moved flow takes its configurations along when asked; else their schedules say why', async () => {
    const flowText = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');
    const made = await save(omar, {
      changes: [{ op: 'write', path: 'flows/motd/motd.flow.yaml', text: flowText }],
    });
    expect(made.statusCode, made.body).toBe(201);
    const now = new Date().toISOString();
    await database.db
      .insertInto('launch_config')
      .values({
        id: 'motd-config',
        project_id: project.id,
        name: 'motd nightly',
        description: null,
        flow_file: 'flows/motd/motd.flow.yaml',
        git_ref: null,
        commit_id: null,
        inventory: null,
        ee_image: null,
        environment_id: null,
        mode: 'check',
        run_limit: null,
        inputs_json: '{}',
        notify_json: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const owner = await database.db
      .selectFrom('user_account')
      .select(['id', 'login'])
      .where('login', '=', 'omar')
      .executeTakeFirstOrThrow();
    await database.db
      .insertInto('schedule')
      .values({
        id: 'motd-schedule',
        config_id: 'motd-config',
        name: 'motd at three',
        kind: 'cron',
        cron: '0 3 * * *',
        timezone: 'UTC',
        once_at: null,
        enabled: 1,
        mode: null,
        inputs_json: '{}',
        commit_id: null,
        missed: 'once',
        overlap: 'skip',
        owner_id: owner.id,
        owner_login: owner.login,
        next_at: now,
        last_at: null,
        last_result: null,
        last_detail: null,
        last_run_id: null,
        last_errors_json: null,
        off_why: null,
        created_by: owner.login,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const state = async () => ({
      flow: (
        await database.db
          .selectFrom('launch_config')
          .select('flow_file')
          .where('id', '=', 'motd-config')
          .executeTakeFirstOrThrow()
      ).flow_file,
      schedule: await database.db
        .selectFrom('schedule')
        .select(['enabled', 'off_why'])
        .where('id', '=', 'motd-schedule')
        .executeTakeFirstOrThrow(),
    });

    // The folder moved, with repoint: the configuration runs the flow from its new file, and its
    // schedule stays on; in the same save, audited.
    const followed = await save(omar, {
      repoint: true,
      changes: [{ op: 'move', from: 'flows/motd', to: 'flows/motd-x' }],
    });
    expect(followed.statusCode, followed.body).toBe(201);
    expect(followed.json().repointed).toEqual([
      {
        id: 'motd-config',
        name: 'motd nightly',
        from: 'flows/motd/motd.flow.yaml',
        to: 'flows/motd-x/motd.flow.yaml',
      },
    ]);
    expect(followed.json().turnedOff).toBeUndefined();
    expect(await state()).toEqual({
      flow: 'flows/motd-x/motd.flow.yaml',
      schedule: { enabled: 1, off_why: null },
    });
    const changed = await listAudit(database.db, { action: 'operation.change' });
    expect(changed.entries[0]).toMatchObject({
      actor: { login: 'omar' },
      object: { type: 'operation', name: 'motd nightly' },
      detail: { changed: ['flowFile'] },
    });

    // Renamed without repoint: the configuration stays, its schedule is turned off and says why.
    await database.db.updateTable('user_account').set({ email: 'team@example.com' }).execute();
    const left = await save(omar, {
      changes: [
        { op: 'move', from: 'flows/motd-x/motd.flow.yaml', to: 'flows/motd-x/b.flow.yaml' },
      ],
    });
    expect(left.statusCode, left.body).toBe(201);
    const why = 'Its flow flows/motd-x/motd.flow.yaml was moved to flows/motd-x/b.flow.yaml';
    // AFS-572: who saved reads it in the answer; the schedule's people are told.
    await notifier.idle();
    const told = await database.db.selectFrom('notification').select('message_json').execute();
    expect(told.map((t) => JSON.parse(t.message_json).subject)).toEqual([
      'Schedule "motd at three" is turned off',
    ]);
    await database.db.updateTable('user_account').set({ email: null }).execute();
    expect(left.json().turnedOff).toEqual([{ id: 'motd-schedule', name: 'motd at three', why }]);
    expect(await state()).toEqual({
      flow: 'flows/motd-x/motd.flow.yaml',
      schedule: { enabled: 0, off_why: why },
    });

    // A move to a file that is not a flow is not followed, repoint or not.
    await database.db
      .updateTable('launch_config')
      .set({ flow_file: 'flows/motd-x/b.flow.yaml' })
      .where('id', '=', 'motd-config')
      .execute();
    const notFlow = await save(omar, {
      repoint: true,
      changes: [{ op: 'move', from: 'flows/motd-x/b.flow.yaml', to: 'flows/motd-x/b.txt' }],
    });
    expect(notFlow.statusCode, notFlow.body).toBe(201);
    expect(notFlow.json().repointed).toBeUndefined();
    expect((await state()).flow).toBe('flows/motd-x/b.flow.yaml');
  });

  it('holds a change against the commit it says it was made on, not the change set’s (AFS-506)', async () => {
    const base = project.commit;
    const path = 'roles/web/defaults/main.yml';
    const first = await save(omar, { base, changes: [{ op: 'write', path, text: 'one\n' }] });
    expect(first.statusCode).toBe(201);
    const own = first.json().commit as string;
    // Typed on while that save was under way: made on its commit, in a set that began before it.
    const second = await save(omar, {
      base,
      changes: [{ op: 'write', path, text: 'two\n', base: own }],
    });
    expect(second.statusCode).toBe(201);
    // Another file of the set is still held against the set's own base.
    const template = 'roles/web/templates/web.conf.j2';
    const head = second.json().commit as string;
    const third = (
      await save(omar, { base: head, changes: [{ op: 'write', path: template, text: 'x\n' }] })
    ).json().commit as string;
    const clash = await save(omar, {
      base: head,
      changes: [
        { op: 'write', path: template, text: 'y\n' },
        { op: 'write', path, text: 'three\n', base: third },
      ],
    });
    expect(clash.statusCode).toBe(409);
    expect(clash.json().files).toEqual([template]);
    // And a file changed after the commit the change names clashes too.
    const late = await save(omar, {
      base: third,
      changes: [{ op: 'write', path, text: 'four\n', base }],
    });
    expect(late.statusCode).toBe(409);
    expect((await save(omar, { changes: [{ op: 'delete', path, base: 'x' }] })).statusCode).toBe(
      422,
    );
    project.commit = third;
  });
});

describe('a repository this server may not use', () => {
  const at = async () => (await getProject(database.db, project.id))?.commit;
  const url = (rest: string) => `/api/v2/projects/${project.id}${rest}`;

  it('AFS-568: refuses every change while another server has the work, and leaves nothing behind', async () => {
    const before = { commit: await at(), refs: await git.refs(project.id) };
    const change = { changes: [{ op: 'write', path: 'late.txt', text: 'x' }] };
    const empty = (
      await call(dana, 'POST', '/api/v2/workspaces/net/projects', { key: 'fresh', name: 'Fresh' })
    ).json();
    notChanging = 'Nothing was changed: another server works on the database of this one';
    try {
      for (const reply of [
        await save(omar, change),
        await save(omar, { ...change, branch: 'main' }),
        await call(omar, 'POST', url('/branches'), { name: 'mine', from: 'main' }),
        await call(omar, 'POST', `/api/v2/projects/${empty.id}/start`, { sample: 'hello' }),
      ]) {
        expect([reply.statusCode, reply.json()]).toEqual([
          503,
          expect.objectContaining({ error: 'unavailable', message: notChanging }),
        ]);
        expect(reply.headers['retry-after']).toBe('30');
      }
      // Reading goes on; and where a project is at is not written down from this folder.
      expect((await files()).statusCode).toBe(200);
      await database.db
        .updateTable('project')
        .set({ commit_id: 'd'.repeat(40) })
        .where('id', '=', project.id)
        .execute();
      await call(dana, 'POST', `/api/v1/projects/${project.id}/sync`);
      expect(await at()).toBe('d'.repeat(40));
    } finally {
      notChanging = undefined;
      await database.db
        .updateTable('project')
        .set({ commit_id: before.commit ?? null })
        .where('id', '=', project.id)
        .execute();
    }
    expect(await git.refs(project.id)).toEqual(before.refs);
    expect(await git.branches(empty.id)).toEqual([]);
    expect(
      (await call(omar, 'POST', url('/branches'), { name: 'mine', from: 'main' })).statusCode,
    ).toBe(201);
    expect((await call(omar, 'DELETE', url('/branches?name=mine'))).statusCode).toBeLessThan(300);
  });

  it('AFS-568: files of another account are an error that says what to do, not an empty project', async () => {
    const before = await git.refs(project.id);
    // Git's own switch for its tests: every repository then belongs to somebody else.
    const plain = (git as unknown as { env: (x?: object) => object }).env.bind(git);
    const others = vi
      .spyOn(git as unknown as { env: (x?: object) => object }, 'env')
      .mockImplementation((x) => ({ ...plain(x), GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' }));
    try {
      const file = before.get('main');
      for (const reply of [
        await files(),
        await call(lina, 'GET', url('/commits')),
        await call(lina, 'GET', url('/branches')),
        await content(file as string, 'inventory.ini'),
        await save(omar, { changes: [{ op: 'write', path: 'late.txt', text: 'x' }] }),
      ]) {
        const { message } = reply.json();
        expect([reply.statusCode, message]).toEqual([
          503,
          expect.stringMatching(/belongs? to another account.*repos.*chown/),
        ]);
        expect(message).not.toContain('safe.directory');
      }
    } finally {
      others.mockRestore();
    }
    expect(await git.refs(project.id)).toEqual(before);
    expect((await files()).json().files.length).toBeGreaterThan(0);
  });
});
