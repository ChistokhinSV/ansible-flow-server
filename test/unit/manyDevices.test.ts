// AFS-569: a launch reads a repository with a variables file per device in a few git processes. One
// process per device took seconds for every check, and more after every commit.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/server/app';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { createLogger } from '../../src/server/log';
import { Git, type TreeEntry } from '../../src/server/projects/git';
import { ProjectSync } from '../../src/server/projects/sync';
import { KEPT_BYTES, treeReader } from '../../src/server/projects/treeReader';
import { RunQueue } from '../../src/server/runs/queue';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';

const root = mkdtempSync(join(tmpdir(), 'afs-many-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const PASSWORD = 'correct horse battery staple';
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const FLOW = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8').replace(
  '  key: hello',
  '  key: plain',
);
const FILE = 'flows/plain/plain.flow.yaml';
const SITE = `- name: Say hello
  hosts: "{{ afd_hosts }}"
  gather_facts: false
  tasks:
    - ansible.builtin.debug:
        msg: "{{ vlan }}"
`;
/** A larger number to time it by hand. */
const MANY = Number(process.env.AFS_TEST_DEVICES ?? 60);
const device = (i: number) => `sw-edge-${String(i).padStart(4, '0')}`;

let database: Database;
let app: FastifyInstance;
let dana: string;
/** The git processes started since it was emptied. */
let started: string[] = [];

const call = async (method: 'POST' | 'GET', url: string, body?: unknown) => {
  const reply = await app.inject({
    method,
    url: `/api/v2${url}`,
    headers: { cookie: dana, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { payload: JSON.stringify(body) } : {}),
  });
  expect(reply.statusCode, `${url}: ${reply.body.slice(0, 400)}`).toBeLessThan(300);
  return reply.json();
};

beforeAll(async () => {
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
  const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  const run = vi.spyOn(git as unknown as { run(args: string[]): Promise<Buffer> }, 'run');
  const plain = Object.getPrototypeOf(git).run as (...a: unknown[]) => Promise<Buffer>;
  run.mockImplementation(function (this: unknown, ...a: unknown[]) {
    started.push((a[0] as string[]).slice(0, 2).join(' '));
    return plain.apply(git, a);
  } as never);
  const sync = new ProjectSync(database.db, git, log);
  app = buildApp({
    log,
    database,
    instance: 'test',
    masterKey: key,
    runs: new RunQueue(database.db, database.kind, key, { maxRuns: 50, perProject: 50 }),
    projects: { git, sync, allowLocal: true },
  });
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
}, 60_000);

afterAll(async () => {
  await app?.close();
  await database?.close();
});

/** What each question about a launch starts, in a project with that many devices. */
async function asked(devices: number) {
  const project = (
    await call('POST', '/workspaces/net/projects', {
      key: `edge${devices}`,
      name: `Edge ${devices}`,
      sample: 'hello',
    })
  ).id;
  const names = Array.from({ length: devices }, (_, i) => device(i));
  const files = [
    { path: FILE, text: FLOW },
    { path: 'site.yml', text: SITE },
    {
      path: 'hosts.yml',
      text: `all:\n  children:\n    edge:\n      hosts:\n${names.map((n) => `        ${n}:\n`).join('')}`,
    },
    ...names.map((n, i) => ({
      path: `host_vars/${n}/main.yml`,
      text: `vlan: ${i}\nansible_host: 192.0.2.${i % 250}\n`,
    })),
  ].map((f) => ({ op: 'write', ...f }));
  for (let i = 0; i < files.length; i += 450)
    await call('POST', `/projects/${project}/files`, { changes: files.slice(i, i + 450) });
  const plain = await call('POST', `/projects/${project}/operations`, {
    name: 'Plain',
    flowFile: FILE,
    mode: 'real',
    inventory: 'hosts.yml',
    inputs: { devices: ['edge'] },
  });
  const wraps = await call('POST', `/projects/${project}/make-operation`, {
    playbook: 'site.yml',
    inventory: 'hosts.yml',
  });
  const wrapped = wraps.operation.id;
  const counts: Record<string, number> = {};
  const answers: Record<string, unknown> = {};
  const count = async (what: string, ask: () => Promise<unknown>) => {
    started = [];
    const at = performance.now();
    answers[what] = await ask();
    if (process.env.AFS_TEST_DEVICES)
      console.log(devices, what, `${Math.round(performance.now() - at)} ms`, started.length);
    counts[what] = started.length;
  };
  const check = (id: string) => () =>
    call('POST', `/operations/${id}/check`, {
      mode: 'check',
      inputs: { devices: 'edge' },
      devices: [device(1)],
    });
  const save = (text: string) =>
    call('POST', `/projects/${project}/files`, {
      changes: [{ op: 'write', path: `host_vars/${device(2)}/main.yml`, text }],
    });
  await count('first check', check(plain.id));
  await count('check again', check(plain.id));
  await count('first check, wrapped', check(wrapped));
  await count('check again, wrapped', check(wrapped));
  await save('vlan: 7\n');
  await count('check after a commit', check(plain.id));
  await count('check after a commit, wrapped', check(wrapped));
  await save('vlan: 8\n');
  await count('form', () => call('GET', `/operations/${plain.id}/form`));
  await count('launch', () =>
    call('POST', `/operations/${plain.id}/launch`, {
      mode: 'check',
      inputs: { devices: 'edge' },
      devices: [device(1)],
    }),
  );
  return { counts, answers };
}

describe('a launch in a repository with a variables file per device', () => {
  it('starts as many git processes for many devices as for a few', async () => {
    const few = await asked(5);
    const many = await asked(MANY);
    expect(many.counts).toEqual(few.counts);
    for (const n of Object.values(many.counts)) expect(n).toBeLessThan(30);
  }, 300_000);
});

describe('treeReader', () => {
  const entry = (path: string, object: string, size: number, mode = '100644'): TreeEntry => ({
    path,
    object,
    size,
    mode,
  });
  /** A git of texts by object, that counts. */
  const fake = (texts: Record<string, string>, tree: TreeEntry[]) => ({
    blobs: vi.fn(async (project: string, objects: readonly string[]) => {
      if (objects.some((o) => texts[o] === undefined)) throw new Error('missing');
      return new Map(objects.map((o) => [o, Buffer.from(`${project}:${texts[o]}`)]));
    }),
    read: vi.fn(async (project: string, _c: string, path: string) => {
      const text = texts[tree.find((e) => e.path === path)?.object ?? ''];
      return text === undefined ? undefined : Buffer.from(`${project}:${text}`);
    }),
  });

  it('never gives one project what it read for another', async () => {
    const tree = [entry('a.yml', 'o1', 1)];
    const git = fake({ o1: 'x' }, tree);
    expect(String(await treeReader(git, 'p', 'c', tree)('a.yml'))).toBe('p:x');
    expect(String(await treeReader(git, 'q', 'c', tree)('a.yml'))).toBe('q:x');
    expect(String(await treeReader(git, 'p', 'd', tree)('a.yml'))).toBe('p:x');
    expect(git.blobs).toHaveBeenCalledTimes(2);
  });

  it('reads the others though one of them cannot be read', async () => {
    const tree = [entry('d/a.yml', 'o1', 1), entry('d/b.yml', 'gone', 1)];
    const read = treeReader(fake({ o1: 'x' }, tree), 'p', 'c', tree);
    expect(String(await read('d/a.yml'))).toBe('p:x');
    expect(await read('d/b.yml')).toBeUndefined();
    expect(await read('d/none.yml')).toBeUndefined();
  });

  it('keeps no more than its measure, and still reads all', async () => {
    const size = 200 * 1024;
    const n = Math.ceil(KEPT_BYTES / size) + 50;
    const texts = Object.fromEntries(
      Array.from({ length: n }, (_, i) => [`o${i}`, String(i % 10).repeat(size)]),
    );
    const tree = Object.keys(texts).map((o) => entry(`d/${o}`, o, size));
    const git = fake(texts, tree);
    const read = treeReader(git, 'p', 'c', tree);
    for (const e of tree) expect((await read(e.path))?.length).toBe(size + 2);
    expect(git.read).not.toHaveBeenCalled();
    expect(git.blobs.mock.calls.length).toBeLessThan(15);
    // Not all of it was kept, and what went is read again.
    git.blobs.mockClear();
    for (const e of tree) expect((await read(e.path))?.length).toBe(size + 2);
    expect(git.blobs).toHaveBeenCalled();
    expect(git.blobs.mock.calls.length).toBeLessThan(20);
  });
});
