// AFS-513: a draft begun by a version that read YAML another way than Ansible, opened by this one:
// `mode: 0600` it wrote as 600 goes back to what the file says, a value the person may have typed
// is refused at Save until it was shown, and is never changed. Flows and roles, on a real repository.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { Drafts, type Editor } from '../../src/server/drafts/drafts';
import { putBackOldValues, stillThere } from '../../src/server/drafts/oldValues';
import type { RoleDraft } from '../../src/server/drafts/roleDraft';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace, type Project } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { type TestRepo, testRepo } from './helpers/repo';

const FLOW = `schema_version: 2
flow:
  id: 01K00000000000000000000001
  key: files
  name: Files
  version: 1
  inputs:
    devices: { type: host_list, required: true, targets: true }
nodes:
  - { id: 01K00000000000000000000002, key: start, type: start, title: Start }
  - id: 01K00000000000000000000003
    key: one
    type: task
    title: One
    status: implemented
    impl:
      kind: module
      ref: ansible.builtin.file
      params:
        path: /tmp/x
        state: touch
        mode: 0600   # octal
        force: yes
  - { id: 01K00000000000000000000004, key: done, type: end, outcome: success, title: Done }
edges:
  - id: 01K00000000000000000000005
    from: { node: 01K00000000000000000000002, port: ok_hosts }
    to: { node: 01K00000000000000000000003, port: in }
  - id: 01K00000000000000000000006
    from: { node: 01K00000000000000000000003, port: ok_hosts }
    to: { node: 01K00000000000000000000004, port: in }
`;
/** What 1.4 and 2.0.0-rc.5 made of it when only `path` was changed. */
const OLD = FLOW.replace('path: /tmp/x', 'path: /tmp/xy')
  .replace('mode: 0600   # octal', 'mode: 600')
  .replace('force: yes', "force: 'yes'\n      register: one_result");
const FILE = 'files.flow.yaml';
const ROLE = 'roles/edge_files';
const TASKS = `---
- name: Write the key
  ansible.builtin.copy:
    src: key.pem
    dest: /etc/edge/key.pem
    mode: 0600 # octal
    force: yes
`;

const root = mkdtempSync(join(tmpdir(), 'afs-old-values-'));
let database: Database;
let sync: ProjectSync;
let source: TestRepo;
let bare: string;
let project: Project;
let drafts: Drafts;
let by: Editor;

beforeAll(async () => {
  source = testRepo({ [FILE]: FLOW, [`${ROLE}/tasks/main.yml`]: TASKS });
  bare = join(root, 'source.git');
  execFileSync('git', ['clone', '--quiet', '--bare', source.dir, bare]);
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
  const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  sync = new ProjectSync(database.db, git, log);
  drafts = new Drafts({ db: database.db, git, sync, log });
  const workspace = await createWorkspace(database.db, { key: 'net', name: 'Network' });
  const made = await createProject(
    database.db,
    workspace.id,
    { key: 'edge', name: 'Edge', gitUrl: bare, pollSeconds: 0 },
    true,
  );
  project = (await sync.sync(made.id)) as Project;
  by = await createUser(database.db, {
    login: 'dana',
    name: 'Dana Whitfield',
    email: 'dana@example.net',
  });
});
afterAll(async () => {
  await sync.stop();
  await database.close();
  source.remove();
  rmSync(root, { recursive: true, force: true });
});

/** The draft as the older version left it: its text, one edit, and never looked at. */
async function leftBy(id: string, text: string, role?: RoleDraft): Promise<void> {
  const row = await database.db
    .selectFrom('flow_draft')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  await database.db
    .insertInto('flow_draft_edit')
    .values({
      id: randomUUID(),
      draft_id: id,
      revision: 1,
      user_id: by.id,
      kind: 'command',
      before_text: role?.base ?? row.text,
      after_text: text,
      files_json: null,
      undone: 0,
      at: new Date().toISOString(),
    })
    .execute();
  await database.db
    .updateTable('flow_draft')
    .set({
      text,
      revision: 1,
      reads_json: null,
      ...(role ? { role_json: JSON.stringify(role) } : {}),
    })
    .where('id', '=', id)
    .execute();
}
const show = (commit: string, path: string) =>
  execFileSync('git', ['show', `${commit}:${path}`], { cwd: bare, encoding: 'utf8' });

describe('a draft begun by an earlier version (AFS-513)', () => {
  it('has the values nobody changed as the file says them, and says so', async () => {
    const { id } = await drafts.open(project, FILE, by);
    await leftBy(id, OLD);
    const summary = await drafts.summary(id);
    expect(summary?.oldValues).toEqual({
      back: [
        expect.objectContaining({ step: 'One', field: 'mode', had: '600', file: '0600' }),
        expect.objectContaining({ step: 'One', field: 'force', had: "'yes'", file: 'yes' }),
      ],
    });
    // The person's own edit can still be taken back.
    await drafts.undo(id, by);
    expect((await drafts.text(id))?.text).toContain('path: /tmp/x\n');
    await drafts.redo(id, by);
    const { commit } = await drafts.save(id, by);
    const saved = show(commit, FILE);
    expect(saved).toContain('path: /tmp/xy');
    expect(saved).toMatch(/mode: 0600$/m);
    expect(saved).toMatch(/force: yes$/m);
    await sync.sync(project.id);
  }, 60_000);

  it('leaves what may have been typed, and saves it only once it was shown', async () => {
    const { id } = await drafts.open((await sync.sync(project.id)) as Project, FILE, by);
    const text = (await drafts.text(id))?.text ?? '';
    // 0640 typed in the older version became 640.
    await leftBy(id, text.replace(/mode: .*/, 'mode: 640'));
    expect((await drafts.summary(id))?.oldValues).toEqual({
      ask: [expect.objectContaining({ step: 'One', field: 'mode', had: '640', file: '0640' })],
    });
    await expect(drafts.save(id, by)).rejects.toMatchObject({
      code: 'values',
      message: expect.stringContaining('mode: 640 in One (0640 may be meant)'),
    });
    const { commit } = await drafts.save(id, by, { seenValues: true });
    expect(show(commit, FILE)).toContain('mode: 640');
  }, 60_000);

  it('puts back a role’s values too, and leaves its task as it was written', async () => {
    const { id } = await drafts.openRole((await sync.sync(project.id)) as Project, ROLE, by);
    const row = await database.db
      .selectFrom('flow_draft')
      .select('role_json')
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    const now = JSON.parse(row.role_json as string) as RoleDraft;
    const old: RoleDraft = {
      ...now,
      base: now.base.replace("mode: '0600'", 'mode: 600').replace('force: true', "force: 'yes'"),
      map: JSON.parse(
        JSON.stringify(now.map)
          .replaceAll('"mode":"0600"', '"mode":600')
          .replaceAll('"force":true', '"force":"yes"'),
      ),
    };
    expect(old.base).not.toBe(now.base);
    await leftBy(id, old.base.replace('dest: /etc/edge/key.pem', 'dest: /etc/edge/new.pem'), old);
    expect((await drafts.summary(id))?.oldValues?.back).toHaveLength(2);
    const { commit } = await drafts.save(id, by);
    const saved = show(commit, `${ROLE}/tasks/main.yml`);
    expect(saved).toContain('dest: /etc/edge/new.pem');
    expect(saved).toMatch(/mode: (0600|384)\b/);
    expect(saved).toMatch(/force: (yes|true)$/m);
  }, 60_000);

  it('does not touch a draft of this version, nor a value the file never misread', async () => {
    const { id } = await drafts.open((await sync.sync(project.id)) as Project, FILE, by);
    const typed = ((await drafts.text(id))?.text ?? '').replace(/mode: .*/, 'mode: 600');
    await database.db
      .updateTable('flow_draft')
      .set({ text: typed, revision: 1 })
      .where('id', '=', id)
      .execute();
    expect((await drafts.text(id))?.text).toBe(typed);
    expect((await drafts.summary(id))?.oldValues).toBeUndefined();
    await drafts.discard(id, by);

    const plain = FLOW.replace('mode: 0600   # octal', "mode: '0600'").replace('yes', 'true');
    expect(putBackOldValues(plain.replace("'0600'", "'0644'"), plain)).toEqual({
      text: plain.replace("'0600'", "'0644'"),
      found: {},
    });
  }, 60_000);

  it('names a copy of a step to look at, until the person writes it again', () => {
    const copy = OLD.replace(
      '  - { id: 01K00000000000000000000004,',
      `  - id: 01K00000000000000000000009
    key: two
    type: task
    title: Two
    impl: { kind: module, ref: ansible.builtin.file, params: { path: /tmp/z, mode: 600 } }
  - { id: 01K00000000000000000000004,`,
    );
    const { text, found } = putBackOldValues(copy, FLOW);
    expect(text).toContain('mode: 0600');
    expect(text).toContain('mode: 600 }');
    expect(found.ask).toEqual([
      expect.objectContaining({ step: 'Two', field: 'mode', had: '600', file: '0600' }),
    ]);
    expect(stillThere(found, text.replace('mode: 600 }', "mode: '0600' }")).ask).toBeUndefined();
  });
});
