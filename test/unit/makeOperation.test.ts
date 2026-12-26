// AFS-413: an operation made without the canvas, from a playbook, a script or a flow: one commit of
// a flow of one step bound to the file (none for a flow), the operation "<name>" (no "(check)"),
// no run started; a script's fields are read from its text and only those confirmed are asked;
// where it runs is one of three; ro may not. Published, it says what it runs and who may run it.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { publishedWords, runnersWords } from '../../src/server/actions/types';
import { buildApp } from '../../src/server/app';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { freeOperationName } from '../../src/server/firstCheck/names';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { grant } from './helpers/grant';

const root = mkdtempSync(join(tmpdir(), 'afs-make-operation-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const PASSWORD = 'correct horse battery staple';
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const SITE = `- name: Edge baseline
  hosts: edge
  gather_facts: false
  tasks:
    - name: Say hello
      ansible.builtin.debug:
        msg: hello
`;
const CHECK_BGP = `import argparse
p = argparse.ArgumentParser()
p.add_argument('--site', required=True, help='Site code')
p.add_argument('--peer-count', type=int, default=2)
p.add_argument('--strict', action='store_true')
p.parse_args()
`;

const COLOUR = `import argparse
p = argparse.ArgumentParser()
p.add_argument('--color', action=argparse.BooleanOptionalAction)
p.parse_args()
`;

let database: Database;
let app: FastifyInstance;
let git: Git;
let dana: string;
let omar: string;
let lina: string;
let project: { id: string };

function call(cookie: string, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown) {
  return app.inject({
    method,
    url,
    headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
}

/** The flow file at the branch's newest commit, parsed. */
async function flowOf(file: string) {
  const commit = await git.resolve(project.id, 'main');
  return parse((await git.read(project.id, commit, file))?.toString('utf8') ?? '');
}

beforeAll(async () => {
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
  git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  const sync = new ProjectSync(database.db, git, log);
  const queue = new RunQueue(database.db, database.kind, key, { maxRuns: 5, perProject: 5 });
  app = buildApp({
    log,
    database,
    instance: 'test',
    masterKey: key,
    runs: queue,
    projects: { git, sync, allowLocal: true },
  });
  const signIn = async (login: string, admin: boolean) => {
    await createUser(database.db, { login, name: `${login} Whitfield`, password: PASSWORD, admin });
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
  await signIn('mia', false);
  await call(dana, 'POST', '/api/v2/workspaces', { key: 'net', name: 'Network' });
  await grant(database.db, 'net', 'omar', 'rw');
  await grant(database.db, 'net', 'lina', 'ro');
  await grant(database.db, 'net', 'mia', 'ro');
  project = (
    await call(dana, 'POST', '/api/v2/workspaces/net/projects', {
      key: 'edge',
      name: 'Edge',
      sample: 'hello',
    })
  ).json();
  const saved = await call(omar, 'POST', `/api/v2/projects/${project.id}/files`, {
    changes: [
      { op: 'write', path: 'site.yml', text: SITE },
      { op: 'write', path: 'scripts/check_bgp.py', text: CHECK_BGP },
      { op: 'write', path: 'scripts/plain.sh', text: 'echo hello\n' },
      { op: 'write', path: 'scripts/colour.py', text: COLOUR },
    ],
  });
  expect(saved.statusCode).toBe(201);
});
afterAll(async () => {
  await app.close();
  await database.close();
});

describe('an operation made without the canvas (AFS-413)', () => {
  it('offers the branch scripts, and reads a script fields from its text', async () => {
    const offer = (await call(omar, 'GET', `/api/v2/projects/${project.id}/first-check`)).json();
    expect(offer.scripts).toEqual([
      'scripts/check_bgp.py',
      'scripts/colour.py',
      'scripts/plain.sh',
    ]);
    // AFD-503: an option with a no: both ways to write it reach the page.
    const colour = await call(
      omar,
      'GET',
      `/api/v2/projects/${project.id}/script-fields?path=scripts/colour.py`,
    );
    expect(colour.json().fields).toEqual([
      expect.objectContaining({ name: 'color', flag: '--color', noFlag: '--no-color' }),
    ]);
    const r = await call(
      omar,
      'GET',
      `/api/v2/projects/${project.id}/script-fields?path=scripts/check_bgp.py`,
    );
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().fields.map((f: { name: string }) => f.name)).toEqual([
      'site',
      'peer_count',
      'strict',
    ]);
    const none = await call(
      omar,
      'GET',
      `/api/v2/projects/${project.id}/script-fields?path=scripts/plain.sh`,
    );
    expect(none.json().fields).toEqual([]);
    expect(
      (
        await call(
          lina,
          'GET',
          `/api/v2/projects/${project.id}/script-fields?path=scripts/plain.sh`,
        )
      ).statusCode,
    ).toBe(403);
  });

  it('from a playbook: one commit of a flow of one step bound to it, the operation, no run', async () => {
    const r = await call(omar, 'POST', `/api/v2/projects/${project.id}/make-operation`, {
      playbook: 'site.yml',
      inventory: 'inventory.ini',
    });
    expect(r.statusCode, r.body).toBe(201);
    const done = r.json();
    expect(done.flow.file).toBe('flows/site/site.flow.yaml');
    expect(done.operation.name).toBe('Site');
    expect(done.run).toBeUndefined();
    const flow = await flowOf(done.flow.file);
    const steps = flow.nodes.filter((n: { type: string }) => n.type === 'task');
    expect(steps).toHaveLength(1);
    expect(steps[0].impl).toEqual({ kind: 'playbook', ref: 'site.yml' });
    const runs = await database.db.selectFrom('run').select('id').execute();
    expect(runs).toEqual([]);
    // Again: the name and the key are free ones.
    const again = (
      await call(omar, 'POST', `/api/v2/projects/${project.id}/make-operation`, {
        playbook: 'site.yml',
      })
    ).json();
    expect(again.operation.name).toBe('Site 2');
    expect(again.flow.file).toBe('flows/site-2/site-2.flow.yaml');
  });

  it('from a script: only the confirmed fields are asked; once on the controller with the list', async () => {
    const r = await call(omar, 'POST', `/api/v2/projects/${project.id}/make-operation`, {
      script: 'scripts/check_bgp.py',
      name: 'Check BGP',
      fields: ['site', 'strict'],
      runs: 'once',
    });
    expect(r.statusCode, r.body).toBe(201);
    const flow = await flowOf(r.json().flow.file);
    expect(Object.keys(flow.flow.inputs)).toEqual(['devices', 'site', 'strict']);
    // A switch starts unticked, not empty.
    expect(flow.flow.inputs.strict.default).toBe(false);
    const step = flow.nodes.find((n: { type: string }) => n.type === 'task');
    expect(step.impl.params.run_on).toBe('controller');
    expect(step.impl.keywords).toEqual({ run_once: true });
    expect(step.impl.params.args).toContain('--site');
    expect(step.impl.params.args).not.toContain('--peer-count');
    // The step is handed the devices it runs for.
    expect(step.inputs.run_hosts.default).toBe('{{ ansible_play_hosts_all }}');
    expect(step.inputs.site.from).toBe('flow.site');
    // On each device: the script is copied there; no list of devices.
    const each = await call(omar, 'POST', `/api/v2/projects/${project.id}/make-operation`, {
      script: 'scripts/check_bgp.py',
      name: 'Check BGP each',
      fields: [],
      runs: 'targets',
    });
    const one = (await flowOf(each.json().flow.file)).nodes.find(
      (n: { type: string }) => n.type === 'task',
    );
    expect(one.impl.params.run_on).toBe('targets');
    expect(one.impl.keywords).toBeUndefined();
    expect(one.inputs).toBeUndefined();
  });

  it('refuses a field the script does not take, two sources, and ro', async () => {
    const wrong = await call(omar, 'POST', `/api/v2/projects/${project.id}/make-operation`, {
      script: 'scripts/check_bgp.py',
      fields: ['vrf'],
    });
    expect(wrong.statusCode).toBe(422);
    expect(wrong.json().message).toContain('does not take vrf');
    const both = await call(omar, 'POST', `/api/v2/projects/${project.id}/make-operation`, {
      playbook: 'site.yml',
      script: 'scripts/plain.sh',
    });
    expect(both.statusCode).toBe(422);
    expect(
      (
        await call(lina, 'POST', `/api/v2/projects/${project.id}/make-operation`, {
          playbook: 'site.yml',
        })
      ).statusCode,
    ).toBe(403);
  });

  it('from a flow: no commit, the operation only', async () => {
    const before = await git.resolve(project.id, 'main');
    const r = await call(omar, 'POST', `/api/v2/projects/${project.id}/make-operation`, {
      flow: 'flows/site/site.flow.yaml',
      name: 'Site nightly',
    });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().operation.name).toBe('Site nightly');
    expect(await git.resolve(project.id, 'main')).toBe(before);
  });

  it('published, it says what it runs and how many may run it', async () => {
    const op = (
      await call(omar, 'POST', `/api/v2/projects/${project.id}/make-operation`, {
        flow: 'flows/site/site.flow.yaml',
        name: 'Site published',
      })
    ).json().operation.id;
    const put = await call(dana, 'PUT', `/api/v2/operations/${op}/publication`, {
      title: 'Edge baseline',
      summary: 'Sets the edge baseline.',
      asked: [],
      mode: 'check',
      confirm: false,
      enabled: true,
    });
    expect(put.statusCode, put.body).toBe(200);
    const read = async () =>
      (await call(dana, 'GET', `/api/v2/operations/${op}/publication`)).json().standing;
    let standing = await read();
    expect(standing.runners).toBe(0);
    expect(standing.byRole).toBe(0);
    expect(runnersWords(standing.runners, standing.byRole)).toBe(
      'Nobody but editors can run this yet',
    );
    // AFS-448: an operator of the workspace runs it without a grant here: said apart.
    const linaId = (
      await database.db
        .selectFrom('user_account')
        .select('id')
        .where('login', '=', 'lina')
        .executeTakeFirstOrThrow()
    ).id;
    await database.db
      .updateTable('access_grant')
      .set({ level: 'operator' })
      .where('principal_id', '=', linaId)
      .execute();
    standing = await read();
    expect(standing.byRole).toBe(1);
    expect(runnersWords(standing.runners, standing.byRole)).toBe(
      '1 person can run this through their role; nobody is given it here',
    );
    expect(standing.branch).toBe('main');
    expect(standing.commit).toBe(await git.resolve(project.id, 'main'));
    expect(publishedWords(standing)).toBe(
      `Published · follows main, now at ${standing.commit.slice(0, 12)}`,
    );
    // A person and a group with them in it: each person once.
    await call(dana, 'POST', `/api/v2/operations/${op}/publication/grants`, { user: 'lina' });
    const group = (await call(dana, 'POST', '/api/v2/groups', { name: 'nightshift' })).json();
    const ids = (
      await database.db
        .selectFrom('user_account')
        .select('id')
        .where('login', 'in', ['lina', 'mia'])
        .execute()
    ).map((u) => u.id);
    expect(
      (await call(dana, 'PUT', `/api/v2/groups/${group.id}/members`, { users: ids })).statusCode,
    ).toBe(200);
    await call(dana, 'POST', `/api/v2/operations/${op}/publication/grants`, {
      group: 'nightshift',
    });
    standing = await read();
    expect(standing.runners).toBe(2);
    // Lina is given it now: counted once, among those given it.
    expect(standing.byRole).toBe(0);
    expect(runnersWords(standing.runners, standing.byRole)).toBe('2 people can run this now');
    expect(runnersWords(2, 3)).toBe('2 people can run this now, and 3 more through their role');
    // Who may not change it is not told.
    expect(
      (await call(lina, 'GET', `/api/v2/operations/${op}/publication`)).json().standing,
    ).toBeUndefined();
  });

  it('names a pinned operation by its commit, and a free name by number', () => {
    expect(publishedWords({ runners: 1, pinned: 'c300821e56a6ffee' })).toBe(
      'Published · pinned to c300821e56a6',
    );
    expect(runnersWords(1)).toBe('1 person can run this now');
    expect(freeOperationName('Site', ['Site', 'Site 2'])).toBe('Site 3');
  });
});
