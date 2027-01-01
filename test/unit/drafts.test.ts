// Editing a flow in the pages, together (AFS-76), against a real repository: two people edit one
// draft (different steps both apply, the same field: the later wins), the live stream tells each
// of the other's edits, undo takes back one's own edit and refuses when the other changed the same
// place, Save is one commit by the saver with the other as co-author, a Save after the branch
// moved merges first (conflicts refuse it unless forced), and someone with read access edits
// nothing.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type FlowCommand, planCommand } from '@ansible-flow/core/flow/commands';
import { parseFlow } from '@ansible-flow/core/flow/document';
import { createIdFactory } from '@ansible-flow/core/flow/ids';
import type { MergeConflict } from '@ansible-flow/core/flow/merge';
import type { FlowDocument, FlowNode } from '@ansible-flow/core/flow/types';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parse, stringify } from 'yaml';
import { buildApp } from '../../src/server/app';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { fieldWords, openedPorts, rewiredPairs } from '../../src/server/drafts/drafts';
import { wiresLeftOut } from '../../src/server/drafts/mergeCheck';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace, type Project } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { grant } from './helpers/grant';
import { type TestRepo, testRepo } from './helpers/repo';

const FILE = 'hello.flow.yaml';
const PING = '01M6GPM979RJPCDJ0XFF22GBSV';
const HELLO = '01M6GPM9B1D563X8PKD5041JHV';
const fixture = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');
const root = mkdtempSync(join(tmpdir(), 'afs-drafts-'));

let database: Database;
let app: FastifyInstance;
let sync: ProjectSync;
let source: TestRepo;
let bare: string;
let project: Project;
/** JSON as the server answers it: the test reads the fields it checks. */
type Loose = ReturnType<typeof JSON.parse>;
const tokens: Record<string, string> = {};

beforeAll(async () => {
  source = testRepo({ [FILE]: fixture });
  // The project's source is a bare repository, as a git host's is.
  bare = join(root, 'source.git');
  execFileSync('git', ['clone', '--quiet', '--bare', source.dir, bare]);
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
  const git = new Git({
    reposDir: join(root, 'repos'),
    allowLocal: true,
    notChanging: async () => notChanging,
  });
  sync = new ProjectSync(database.db, git, log);
  app = buildApp({ log, database, instance: 'test', projects: { git, sync, allowLocal: true } });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const workspace = await createWorkspace(database.db, { key: 'net', name: 'Network' });
  const made = await createProject(
    database.db,
    workspace.id,
    { key: 'core', name: 'Core', gitUrl: bare, pollSeconds: 0 },
    true,
  );
  project = (await sync.sync(made.id)) as Project;
  for (const [login, name, level] of [
    ['mia', 'Mia Ortega', 'rw'],
    ['omar', 'Omar Haddad', 'rw'],
    ['lena', 'Lena Park', 'ro'],
  ] as const) {
    const u = await createUser(database.db, { login, name, email: `${login}@example.net` });
    await grant(database.db, 'net', login, level);
    tokens[login] = (await createToken(database.db, u.id, { name: 't' })).token;
  }
});
afterAll(async () => {
  await sync.stop();
  await app.close();
  await database.close();
  source.remove();
  rmSync(root, { recursive: true, force: true });
});

const api = () => `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/v2`;
const call = async (who: string, method: string, path: string, body?: unknown) => {
  const reply = await fetch(`${api()}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${tokens[who]}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: reply.status, json: (await reply.json().catch(() => undefined)) as Loose };
};
const titleIn = (text: string, id: string) =>
  (parse(text).nodes as { id: string; title: string }[]).find((n) => n.id === id)?.title;
/** Why the server may change no repository; undefined: it may. */
let notChanging: string | undefined;
const versionIn = (text: string) => Number(parse(text).flow.version);
const retitle = (id: string, title: string) => ({
  command: { kind: 'updateNode', id, patch: { title } },
});

describe('editing a flow together', () => {
  let draft = '';

  it('two people edit one draft; each sees the other; the same field: the later wins', async () => {
    const opened = await call('mia', 'POST', `/projects/${project.id}/drafts?path=${FILE}`);
    expect(opened.status).toBe(201);
    draft = opened.json.id;
    // Omar opens the same flow: the same draft.
    expect(
      (await call('omar', 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json.id,
    ).toBe(draft);

    // Omar watches the draft while Mia edits.
    const reply = await fetch(`${api()}/drafts/${draft}/events`, {
      headers: { authorization: `Bearer ${tokens.omar}` },
    });
    const reader = (reply.body as ReadableStream<Uint8Array>).getReader();
    const events: { event: string; data: Loose }[] = [];
    const read = async (until: () => boolean) => {
      let buffer = '';
      while (!until()) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += new TextDecoder().decode(value);
        for (let at = buffer.indexOf('\n\n'); at >= 0; at = buffer.indexOf('\n\n')) {
          const block = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          const event = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (event && data) events.push({ event, data: JSON.parse(data) });
        }
      }
    };
    await read(() => events.some((e) => e.event === 'draft'));
    expect(
      (await call('mia', 'POST', `/drafts/${draft}/commands`, retitle(PING, 'Ping it'))).status,
    ).toBe(200);
    await read(() => events.some((e) => e.event === 'edit'));
    const edit = events.find((e) => e.event === 'edit')?.data;
    expect(edit).toMatchObject({
      revision: 1,
      by: { login: 'mia', name: 'Mia Ortega' },
      nodes: [PING],
    });
    expect(edit.snapshot.doc.nodes.find((n: { id: string }) => n.id === PING).title).toBe(
      'Ping it',
    );
    await reader.cancel();

    // Different steps both apply; the same field twice: the later one.
    await call('omar', 'POST', `/drafts/${draft}/commands`, retitle(HELLO, 'Greet'));
    await call('omar', 'POST', `/drafts/${draft}/commands`, retitle(PING, 'Check it answers'));
    const now = (await call('mia', 'GET', `/drafts/${draft}`)).json;
    expect(now.draft).toMatchObject({
      revision: 3,
      editors: [{ login: 'mia' }, { login: 'omar' }],
    });
    const titles = Object.fromEntries(
      now.snapshot.doc.nodes.map((n: { id: string; title: string }) => [n.id, n.title]),
    );
    expect(titles[HELLO]).toBe('Greet');
    expect(titles[PING]).toBe('Check it answers');
  });

  it("undo takes back one's own last edit, and refuses when the other changed it since", async () => {
    // Mia's last edit is the Ping title, which Omar changed after her: refused.
    const refused = await call('mia', 'POST', `/drafts/${draft}/undo`);
    expect(refused.status).toBe(422);
    expect(refused.json.message).toMatch(/Someone changed the same place since/);
    // Omar's own last edit goes back to Mia's title; his other edit stays.
    const undone = await call('omar', 'POST', `/drafts/${draft}/undo`);
    expect(undone.status).toBe(200);
    // AFS-136: it says what it took back.
    expect(undone.json.steps).toEqual(['Ping it']);
    const doc = (await call('omar', 'GET', `/drafts/${draft}`)).json.snapshot.doc;
    const titleOf = (id: string) => doc.nodes.find((n: { id: string }) => n.id === id).title;
    expect(titleOf(PING)).toBe('Ping it');
    expect(titleOf(HELLO)).toBe('Greet');
  });

  it('someone with read access sees the draft and edits nothing', async () => {
    expect((await call('lena', 'GET', `/drafts/${draft}`)).status).toBe(200);
    expect(
      (await call('lena', 'POST', `/drafts/${draft}/commands`, retitle(PING, 'x'))).status,
    ).toBe(403);
    expect((await call('lena', 'POST', `/drafts/${draft}/save`, {})).status).toBe(403);
  });

  it('AFS-568: Save is refused while another server has the work, and the draft stays', async () => {
    const head = async () =>
      (await call('mia', 'GET', `/projects/${project.id}/files`)).json.commit;
    const before = await head();
    notChanging = 'Nothing was changed: another server works on the database of this one';
    try {
      const refused = await call('mia', 'POST', `/drafts/${draft}/save`, {});
      expect([refused.status, refused.json.message]).toEqual([503, notChanging]);
    } finally {
      notChanging = undefined;
    }
    expect(await head()).toBe(before);
    expect((await call('mia', 'GET', `/drafts/${draft}`)).status).toBe(200);
  });

  it('Save is one commit on the branch by the saver, with the other as co-author', async () => {
    // AFS-136: Omar is in the draft: he hears "saving" before the commit is made, so his page
    // sends what he is typing.
    await call('omar', 'POST', `/drafts/${draft}/here`, {});
    await call('mia', 'POST', `/drafts/${draft}/here`, {});
    const stream = await fetch(`${api()}/drafts/${draft}/events`, {
      headers: { authorization: `Bearer ${tokens.omar}` },
    });
    const reader = (stream.body as ReadableStream<Uint8Array>).getReader();
    const heard: string[] = [];
    const listening = (async () => {
      let buffer = '';
      while (!heard.includes('saved')) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += new TextDecoder().decode(value);
        const cut = buffer.lastIndexOf('\n\n');
        if (cut < 0) continue;
        for (const m of buffer.slice(0, cut).matchAll(/^event: (.*)$/gm))
          if (m[1]) heard.push(m[1]);
        buffer = buffer.slice(cut + 2);
      }
    })();
    const saved = await call('mia', 'POST', `/drafts/${draft}/save`, {
      message: 'Friendlier titles',
    });
    await Promise.race([listening, new Promise((r) => setTimeout(r, 3000))]);
    await reader.cancel().catch(() => undefined);
    expect(heard.indexOf('saving')).toBeGreaterThan(-1);
    expect(heard.indexOf('saving')).toBeLessThan(heard.indexOf('saved'));
    expect(saved.status).toBe(200);
    const commit = saved.json.commit as string;
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: bare, encoding: 'utf8' }).trim();
    expect(git('rev-parse', 'refs/heads/main')).toBe(commit);
    // AFS-136: listed with the pushes through this server, by the saver.
    const pushes = (await call('mia', 'GET', `/projects/${project.id}/pushes`)).json;
    expect(JSON.stringify(pushes)).toContain(commit);
    expect(JSON.stringify(pushes)).toContain('mia');
    expect(git('log', '-1', '--format=%an <%ae>%n%B', commit)).toBe(
      'Mia Ortega <mia@example.net>\nFriendlier titles\n\nCo-authored-by: Omar Haddad <omar@example.net>',
    );
    const text = git('show', `${commit}:${FILE}`);
    expect(titleIn(text, PING)).toBe('Ping it');
    expect(titleIn(text, HELLO)).toBe('Greet');
    // AFS-171: the flow changed: its version moves on once from the branch's.
    expect(versionIn(text)).toBe(versionIn(git('show', `${commit}~1:${FILE}`)) + 1);
    expect((await call('mia', 'GET', `/drafts/${draft}`)).status).toBe(404);
    expect((await call('mia', 'GET', `/projects/${project.id}`)).json.commit).toBe(commit);
  });

  it('a Save after the branch moved merges first; a conflict refuses it unless forced', async () => {
    const opened = (await call('mia', 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json
      .id;
    await call('mia', 'POST', `/drafts/${opened}/commands`, retitle(HELLO, 'Say hi'));
    // Someone pushes straight to the source: another step, and the same step differently.
    const clone = join(root, 'other');
    execFileSync('git', ['clone', '--quiet', bare, clone]);
    const g = (...args: string[]) => execFileSync('git', args, { cwd: clone, encoding: 'utf8' });
    const path = join(clone, FILE);
    const text = readFileSync(path, 'utf8');
    execFileSync(process.execPath, [
      '-e',
      `require('fs').writeFileSync(${JSON.stringify(path)}, ${JSON.stringify(
        text
          .replace('title: Ping it', 'title: Ping each host')
          .replace('title: Greet', 'title: Hello there'),
      )})`,
    ]);
    g('-c', 'user.name=Dana', '-c', 'user.email=dana@example.net', 'commit', '-qam', 'Elsewhere');
    g('push', '--quiet', 'origin', 'HEAD:main');
    const refused = await call('mia', 'POST', `/drafts/${opened}/save`, {});
    expect(refused.status).toBe(409);
    expect(refused.json.conflicts.map((c: { label: string }) => c.label)).toEqual([
      'Say hi: Title',
    ]);
    const forced = await call('mia', 'POST', `/drafts/${opened}/save`, { force: true });
    expect(forced.status).toBe(200);
    const saved = execFileSync('git', ['show', `${forced.json.commit}:${FILE}`], {
      cwd: bare,
      encoding: 'utf8',
    });
    // The branch's other change is kept; the draft's side of the conflict is taken.
    expect(titleIn(saved, PING)).toBe('Ping each host');
    expect(titleIn(saved, HELLO)).toBe('Say hi');
  });

  /** `change` pushed to the source by a colleague, past the server. */
  const colleague = (change: (text: string) => string) => {
    const clone = mkdtempSync(join(root, 'colleague-'));
    execFileSync('git', ['clone', '--quiet', bare, clone]);
    const path = join(clone, FILE);
    const before = readFileSync(path, 'utf8');
    const text = change(before);
    expect(text).not.toBe(before);
    writeFileSync(path, text);
    const g = (...args: string[]) => execFileSync('git', args, { cwd: clone });
    g('-c', 'user.name=Dana', '-c', 'user.email=dana@example.net', 'commit', '-qam', 'Elsewhere');
    g('push', '--quiet', 'origin', 'HEAD:main');
  };
  const blob = (commit: string) =>
    execFileSync('git', ['show', `${commit}:${FILE}`], { cwd: bare, encoding: 'utf8' });
  const open = async (who = 'mia') =>
    (await call(who, 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json.id as string;
  const textOf = async (id: string) =>
    (
      await database.db
        .selectFrom('flow_draft')
        .select('text')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).text;

  it('comments pushed while a draft is open stay after Save; one without a place is named (AFD-561)', async () => {
    let id = await open();
    await call('mia', 'POST', `/drafts/${id}/commands`, retitle(HELLO, 'Say hi again'));
    colleague((t) =>
      `# CHG0012: do not raise any timeout\n${t}`.replace(
        /^( *)title: .*(?=\r?\n *status: implemented\r?\n *intent: 'Ping each)/m,
        '$1# asked for by the NOC\n$1title: Ping every host # was: each',
      ),
    );
    const saved = await call('mia', 'POST', `/drafts/${id}/save`, {});
    expect(saved.status).toBe(200);
    expect(saved.json.leftOut).toBeUndefined();
    const text = blob(saved.json.commit);
    for (const c of ['# CHG0012: do not', '# asked for by the NOC', 'every host # was: each'])
      expect(text).toContain(c);
    expect(titleIn(text, HELLO)).toBe('Say hi again');

    id = await open();
    const added = await call('mia', 'POST', `/drafts/${id}/commands`, {
      command: { kind: 'addNode', type: 'task', title: 'For a moment' },
    });
    expect(added.status).toBe(200);
    expect((await call('mia', 'POST', `/drafts/${id}/save`, {})).status).toBe(200);
    id = await open();
    const extra = (parse(await textOf(id)).nodes as { id: string; title: string }[]).find(
      (n) => n.title === 'For a moment',
    )?.id;
    await call('mia', 'POST', `/drafts/${id}/commands`, {
      command: { kind: 'deleteNodes', ids: [extra] },
    });
    colleague((t) =>
      t.replace(/^( *)title: For a moment$/m, '$1# keep until March\n$1title: For a moment'),
    );
    const named = await call('mia', 'POST', `/drafts/${id}/save`, {});
    expect(named.status).toBe(200);
    expect(named.json.leftOut).toEqual(['# keep until March']);
    expect(titleIn(blob(named.json.commit), extra as string)).toBeUndefined();
  });

  it('a merge that would break the flow is refused, the branch and the draft stay (AFD-561)', async () => {
    const id = await open();
    await call('mia', 'POST', `/drafts/${id}/commands`, {
      command: { kind: 'updateNode', id: HELLO, patch: { key: 'same-key' } },
    });
    colleague((t) => {
      const doc = parse(t);
      doc.nodes.find((n: { id: string }) => n.id === PING).key = 'same-key';
      return stringify(doc);
    });
    const mine = await textOf(id);
    const head = () => execFileSync('git', ['rev-parse', 'main'], { cwd: bare, encoding: 'utf8' });
    const before = head();
    for (const how of [{}, { force: true }]) {
      const refused = await call('mia', 'POST', `/drafts/${id}/save`, how);
      expect(refused.json).toMatchObject({ error: 'refused' });
      expect(refused.json.message).toMatch(
        /Nothing is saved.*Duplicate key "same-key".*Your draft is kept/,
      );
    }
    expect(head()).toBe(before);
    expect(await textOf(id)).toBe(mine);
    // Undone in the draft, it saves.
    expect((await call('mia', 'POST', `/drafts/${id}/undo`, {})).status).toBe(200);
    expect((await call('mia', 'POST', `/drafts/${id}/save`, {})).status).toBe(200);
  });

  it('a step someone tested on the branch and the draft changed is not tested after Save (AFD-561)', async () => {
    const id = await open();
    await call('mia', 'POST', `/drafts/${id}/commands`, {
      command: { kind: 'updateNode', id: HELLO, patch: { settings: { retries: 2 } } },
    });
    colleague(
      (t) =>
        planCommand(
          t,
          { kind: 'markTested', id: HELLO, reason: 'Ran in the lab' },
          { newId: createIdFactory() },
        ).text,
    );
    const saved = await call('mia', 'POST', `/drafts/${id}/save`, {});
    expect(saved.status).toBe(200);
    const text = execFileSync('git', ['show', `main:${FILE}`], { cwd: bare, encoding: 'utf8' });
    const step = parse(text).nodes.find((n: { id: string }) => n.id === HELLO);
    expect(step).toMatchObject({ status: 'implemented', settings: { retries: 2 } });
    expect(step.tested).toBeUndefined();
  });

  it('an undo that takes away a value someone reads since is refused, with the name (AFD-561)', async () => {
    const id = await open();
    const FACTS = '01M6GPM99KC9TX091MCH61REQV';
    const set = (target: string, side: string, name: string, field: object) => ({
      command: { kind: 'setContractField', target, side, name, field },
    });
    const given = set(FACTS, 'outputs', 'answer', { type: 'string' });
    expect((await call('mia', 'POST', `/drafts/${id}/commands`, given)).status).toBe(200);
    const read = set(HELLO, 'inputs', 'word', { type: 'string', from: 'facts.answer' });
    expect((await call('omar', 'POST', `/drafts/${id}/commands`, read)).status).toBe(200);
    const mine = await textOf(id);
    const undone = await call('mia', 'POST', `/drafts/${id}/undo`, {});
    expect(undone.json.message).toMatch(/reads since then.*facts\.answer/);
    expect(await textOf(id)).toBe(mine);
  });

  it('steps grouped by one and wired by the other: every wire is in the result, or nothing is saved (AFD-561)', async () => {
    const FACTS = '01M6GPM99KC9TX091MCH61REQV';
    const made = createIdFactory();
    const between = (text: string): FlowCommand => ({
      kind: 'addNode',
      type: 'task',
      title: 'Wait a moment',
      insertOn: parse(text).edges.find(
        (e: { from: { node: string; port: string } }) =>
          e.from.node === PING && e.from.port === 'ok_hosts',
      ).id,
    });
    const group: FlowCommand = {
      kind: 'extractSubflow',
      nodes: [PING, FACTS],
      title: 'Look first',
    };
    const cases = [
      [() => group, between],
      [between, () => group],
    ] as const;
    // Save, after a colleague's push.
    const original = blob('main');
    for (const [mine, theirs] of cases) {
      const id = await open();
      const base = await textOf(id);
      await call('mia', 'POST', `/drafts/${id}/commands`, { command: mine(base) });
      const draftText = await textOf(id);
      colleague((t) => planCommand(t, theirs(t), { newId: made }).text);
      const branch = blob('main');
      const save = (body: unknown) => call('mia', 'POST', `/drafts/${id}/save`, body);
      let saved = await save({});
      let about: MergeConflict[] = [];
      if (saved.json.error === 'conflict') {
        // Asked in words, and no answer saves a flow whose main line is cut.
        const { conflicts } = saved.json;
        for (const c of conflicts)
          expect(`${c.label} ${c.draft} ${c.branch}`).not.toMatch(/[0-9A-HJKMNP-TV-Z]{26}|[{}]/);
        about = [PING, FACTS].map((node) => ({ id: node, kind: 'wire', label: '', node }));
        saved = await save({
          choices: Object.fromEntries(conflicts.map((c: { id: string }) => [c.id, 'branch'])),
        });
      }
      if (saved.status === 200)
        expect(wiresLeftOut(base, draftText, branch, blob(saved.json.commit), about)).toEqual([]);
      else {
        // The designer that merges here has no place for the wire: refused, with the reason.
        expect(saved.json).toMatchObject({ error: 'refused' });
        expect(saved.json.message).toMatch(/Nothing is saved.*(the wire from|the main line)/);
        expect(await textOf(id)).toBe(draftText);
      }
      await call('mia', 'DELETE', `/drafts/${id}`);
      colleague(() => original);
      // Drafts open on what the server fetched last.
      const { status } = await call('mia', 'POST', `/projects/${project.id}/sync`);
      expect(status).toBeLessThan(300);
    }
    // Bring back, into the draft someone began since.
    for (const [first, second] of cases) {
      const old = await open();
      const base = await textOf(old);
      await call('mia', 'POST', `/drafts/${old}/commands`, { command: first(base) });
      const kept = await textOf(old);
      await call('omar', 'DELETE', `/drafts/${old}`);
      const fresh = await open('omar');
      await call('omar', 'POST', `/drafts/${fresh}/commands`, { command: second(base) });
      const now = await textOf(fresh);
      const back = await call(
        'mia',
        'POST',
        `/projects/${project.id}/drafts/restore?path=${FILE}`,
        { draft: old },
      );
      const text = await textOf(fresh);
      if (back.status === 200 && !back.json.kept?.length)
        expect(wiresLeftOut(base, now, kept, text)).toEqual([]);
      else if (back.status !== 200) expect(text).toBe(now);
      await call('omar', 'DELETE', `/drafts/${fresh}`);
    }
  }, 90_000);

  it('one library copy updated by two people is saved once, or not at all (AFD-561)', async () => {
    const made = createIdFactory();
    const [first, second, at] = [made(), made(), made()];
    const version = (v: number) => {
      const step = (id: string, key: string) => ({
        id,
        key,
        type: 'task',
        title: key,
        status: 'implemented',
        impl: { kind: 'module', ref: 'ansible.builtin.command', params: { cmd: `echo v${v}` } },
      });
      const nodes = [step(first, 'w'), ...(v > 1 ? [step(second, 'w2')] : [])];
      return {
        id: at,
        key: 'mark',
        type: 'subflow',
        title: 'Mark',
        subflow: {
          nodes,
          edges:
            v > 1
              ? [
                  {
                    id: made(),
                    from: { node: first, port: 'ok_hosts' },
                    to: { node: second, port: 'in' },
                  },
                ]
              : [],
          boundary: {
            in: first,
            outputs: {
              ok_hosts: [{ node: nodes.at(-1)?.id, port: 'ok_hosts' }],
              failed_hosts: nodes.map((n) => ({ node: n.id, port: 'failed_hosts' })),
            },
          },
        },
      } as unknown as FlowNode;
    };
    const from = 'afs://net/library/shared.flow.yaml#mark';
    const markIn = (text: string) =>
      (parse(text).nodes as FlowNode[]).find((n) => n.key === 'mark') as FlowNode;
    const update = (text: string, v: number): FlowCommand => ({
      kind: 'updateReference',
      id: markIn(text).id,
      version: v,
      source: version(v),
    });
    let id = await open();
    if (parse(await textOf(id)).schema_version < 2)
      await call('mia', 'POST', `/drafts/${id}/commands`, { command: { kind: 'upgradeFormat' } });
    const put = await call('mia', 'POST', `/drafts/${id}/commands`, {
      command: { kind: 'addReference', from, version: 1, source: version(1) },
    });
    expect(put.status).toBe(200);
    expect((await call('mia', 'POST', `/drafts/${id}/save`, {})).status).toBe(200);

    // Both take version 2.
    id = await open();
    await call('mia', 'POST', `/drafts/${id}/commands`, {
      command: update(await textOf(id), 2),
    });
    colleague((t) => planCommand(t, update(t, 2), { newId: made }).text);
    let saved = await call('mia', 'POST', `/drafts/${id}/save`, {});
    if (saved.status !== 200) {
      // A designer that gives each Update steps of its own: said at once, not asked.
      expect(saved.json).toMatchObject({ error: 'refused' });
      expect(saved.json.message).toMatch(/Nothing is saved.*undo your change/);
      expect((await call('mia', 'POST', `/drafts/${id}/undo`, {})).status).toBe(200);
      saved = await call('mia', 'POST', `/drafts/${id}/save`, {});
    }
    expect(saved.status).toBe(200);
    expect(markIn(blob(saved.json.commit)).subflow?.nodes?.map((n) => n.key)).toEqual(['w', 'w2']);

    // Two versions: never both in one copy.
    id = await open();
    await call('mia', 'POST', `/drafts/${id}/commands`, {
      command: update(await textOf(id), 3),
    });
    colleague((t) => planCommand(t, update(t, 4), { newId: made }).text);
    const asked = await call('mia', 'POST', `/drafts/${id}/save`, {});
    if (asked.json.error === 'conflict') {
      expect(asked.json.conflicts).toEqual([
        expect.objectContaining({ draft: 'version 3', branch: 'version 4' }),
      ]);
      const chosen = await call('mia', 'POST', `/drafts/${id}/save`, {
        choices: { [asked.json.conflicts[0].id]: 'branch' },
      });
      expect(chosen.status).toBe(200);
      expect(markIn(blob(chosen.json.commit)).ref?.version).toBe(4);
    } else {
      expect(asked.json).toMatchObject({ error: 'refused' });
      expect((await call('mia', 'DELETE', `/drafts/${id}`)).status).toBeLessThan(300);
    }
  });

  it('a flow with the marks of a git merge says so, with the line, where it is opened', async () => {
    const lines = fixture.split('\n');
    const at = lines.findIndex((l) => l.startsWith('  name:'));
    const both = ['<<<<<<< HEAD', '  name: One', '=======', '  name: Two', '>>>>>>> side'];
    const clone = join(root, 'conflicted');
    execFileSync('git', ['clone', '--quiet', bare, clone]);
    const g = (...args: string[]) => execFileSync('git', args, { cwd: clone });
    writeFileSync(join(clone, 'both.flow.yaml'), lines.toSpliced(at, 1, ...both).join('\n'));
    g('add', 'both.flow.yaml');
    g('-c', 'user.name=Sam', '-c', 'user.email=sam@example.net', 'commit', '-q', '-m', 'Merge');
    g('push', '--quiet', 'origin', 'HEAD:main');
    project = (await sync.sync(project.id)) as Project;
    const where = new RegExp(`git merge left both versions .*line ${at + 1}, from "<<<<<<<"`);
    const opened = await call('mia', 'POST', `/projects/${project.id}/drafts?path=both.flow.yaml`);
    expect(opened.status).toBe(422);
    expect(opened.json.message).toMatch(where);
    const seen = await call('mia', 'GET', `/projects/${project.id}/flows/view?path=both.flow.yaml`);
    expect(seen.json.message).toMatch(where);
  });

  it('Discard drops a draft', async () => {
    const opened = (await call('omar', 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json
      .id;
    expect(
      (await call('omar', 'GET', `/projects/${project.id}/drafts`)).json.map(
        (d: { id: string }) => d.id,
      ),
    ).toEqual([opened]);
    expect((await call('omar', 'DELETE', `/drafts/${opened}`)).status).toBe(204);
    expect((await call('omar', 'GET', `/projects/${project.id}/drafts`)).json).toEqual([]);
  });
});

/** AFS-149: a draft's stream, as a page (tab) follows it. */
function follow(who: string, draft: string, tab?: string) {
  const events: { event: string; data: Loose }[] = [];
  const controller = new AbortController();
  const waiters: (() => void)[] = [];
  const done = (async () => {
    const reply = await fetch(`${api()}/drafts/${draft}/events${tab ? `?tab=${tab}` : ''}`, {
      headers: { authorization: `Bearer ${tokens[who]}` },
      signal: controller.signal,
    });
    const reader = (reply.body as ReadableStream<Uint8Array>).getReader();
    let buffer = '';
    for (;;) {
      const { value, done: ended } = await reader.read();
      if (ended) break;
      buffer += new TextDecoder().decode(value);
      for (let at = buffer.indexOf('\n\n'); at >= 0; at = buffer.indexOf('\n\n')) {
        const block = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        const event = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (event && data) events.push({ event, data: JSON.parse(data) });
        for (const w of waiters.splice(0)) w();
      }
    }
  })().catch(() => undefined);
  const until = async (seen: () => boolean, ms = 5000) => {
    const end = Date.now() + ms;
    while (!seen() && Date.now() < end)
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    return seen();
  };
  return {
    events,
    until,
    close: async () => {
      controller.abort();
      await done;
    },
  };
}

describe('saving a draft open in several tabs (AFS-149)', () => {
  it("asks the saver's other tab for its typing, saves it, and spares the saver's own tab", async () => {
    const draft = (await call('mia', 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json
      .id as string;
    await call('mia', 'POST', `/drafts/${draft}/commands`, retitle(HELLO, 'Hello from tab A'));
    // Mia has the draft open in two tabs; she is "here" once, with two pages.
    await call('mia', 'POST', `/drafts/${draft}/here`, { tab: 'tab-a' });
    const here = await call('mia', 'POST', `/drafts/${draft}/here`, { tab: 'tab-b' });
    expect(here.json.people).toEqual([expect.objectContaining({ login: 'mia', tabs: 2 })]);
    // AFS-171: a page that opens Save says so (the others are told); the frame's next "I am here"
    // keeps it; closing Save takes it back.
    await call('mia', 'POST', `/drafts/${draft}/here`, { tab: 'tab-a', saving: true });
    const still = await call('mia', 'POST', `/drafts/${draft}/here`, { tab: 'tab-a' });
    expect(still.json.people).toEqual([
      expect.objectContaining({ login: 'mia', tabs: 2, saving: true }),
    ]);
    const off = await call('mia', 'POST', `/drafts/${draft}/here`, { tab: 'tab-a', saving: false });
    expect(off.json.people[0].saving).toBeUndefined();
    const a = follow('mia', draft, 'tab-a');
    const b = follow('mia', draft, 'tab-b');
    await a.until(() => a.events.some((e) => e.event === 'draft'));
    await b.until(() => b.events.some((e) => e.event === 'draft'));
    // Tab B, told of the save, sends what it was typing, then says so.
    const typed = (async () => {
      await b.until(() => b.events.some((e) => e.event === 'saving'));
      const saving = b.events.find((e) => e.event === 'saving')?.data;
      expect(saving.by).toMatchObject({ login: 'mia', name: 'Mia Ortega' });
      await call('mia', 'POST', `/drafts/${draft}/commands`, retitle(PING, 'Typed in tab B'));
      expect(
        (
          await call('mia', 'POST', `/drafts/${draft}/flushed`, {
            flush: saving.flush,
            stream: saving.stream,
          })
        ).status,
      ).toBe(204);
    })();
    // The longest a page may take (3 s): it must not run out, tab B says it is done. The time of the
    // whole save would count git too, which is slow on some machines.
    const ranOut = vi.fn();
    const real = globalThis.setTimeout;
    const timers = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((run: (_?: unknown) => void, ms?: number) =>
        real(ms === 3000 ? () => run(ranOut()) : run, ms)) as typeof setTimeout);
    const saved = await call('mia', 'POST', `/drafts/${draft}/save`, { tab: 'tab-a' });
    timers.mockRestore();
    await typed;
    expect(saved.status).toBe(200);
    expect(ranOut).not.toHaveBeenCalled();
    const text = execFileSync('git', ['show', `${saved.json.commit}:${FILE}`], {
      cwd: bare,
      encoding: 'utf8',
    });
    expect(titleIn(text, PING)).toBe('Typed in tab B');
    expect(titleIn(text, HELLO)).toBe('Hello from tab A');
    await a.until(() => a.events.some((e) => e.event === 'saved'));
    expect(a.events.some((e) => e.event === 'saving')).toBe(false);
    expect(a.events.find((e) => e.event === 'saved')?.data).toMatchObject({
      by: { login: 'mia' },
      coAuthors: [],
    });
    await a.close();
    await b.close();
  });

  it('says what each edit did: a step removed, the fields of a step changed', async () => {
    const draft = (await call('omar', 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json
      .id as string;
    const watch = follow('mia', draft);
    await watch.until(() => watch.events.some((e) => e.event === 'draft'));
    await call('omar', 'POST', `/drafts/${draft}/commands`, retitle(HELLO, 'Greet them'));
    await call('omar', 'POST', `/drafts/${draft}/commands`, {
      command: { kind: 'deleteNodes', ids: [PING] },
    });
    await watch.until(() => watch.events.filter((e) => e.event === 'edit').length >= 2);
    const [changed, removed] = watch.events.filter((e) => e.event === 'edit').map((e) => e.data);
    expect(changed.changes).toEqual([
      { step: 'Greet them', kind: 'changed', fields: ['title'], was: 'Hello from tab A' },
    ]);
    expect(removed.changes).toContainEqual(expect.objectContaining({ kind: 'removed' }));
    await watch.close();
    await call('omar', 'DELETE', `/drafts/${draft}`);
  });

  it('undo gives a flow kept as JSON back as it was written (AFD-508)', async () => {
    const file = 'flows/kept.flow.yaml';
    const written = `${JSON.stringify(parse(fixture), null, 2)}\n`;
    const saved = await call('omar', 'POST', `/projects/${project.id}/files`, {
      changes: [{ op: 'write', path: file, text: written }],
    });
    expect(saved.status).toBe(201);
    const id = (await call('omar', 'POST', `/projects/${project.id}/drafts?path=${file}`)).json.id;
    const text = async () =>
      (
        await database.db
          .selectFrom('flow_draft')
          .select('text')
          .where('id', '=', id)
          .executeTakeFirstOrThrow()
      ).text;
    const before = await text();
    const removed = await call('omar', 'POST', `/drafts/${id}/commands`, {
      command: { kind: 'deleteNodes', ids: [PING] },
    });
    expect(removed.status, JSON.stringify(removed.json)).toBe(200);
    const after = await text();
    expect(after).not.toBe(before);
    expect((await call('omar', 'POST', `/drafts/${id}/undo`)).status).toBe(200);
    expect(await text()).toBe(before);
    expect((await call('omar', 'POST', `/drafts/${id}/redo`)).status).toBe(200);
    expect(await text()).toBe(after);
    await call('omar', 'DELETE', `/drafts/${id}`);
  });

  it('answers "nothing to undo" without a refusal', async () => {
    const draft = (await call('lena', 'GET', `/projects/${project.id}/drafts`)).json;
    expect(draft).toEqual([]);
    const opened = (await call('omar', 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json
      .id as string;
    const undo = await call('omar', 'POST', `/drafts/${opened}/undo`);
    expect(undo.status).toBe(200);
    expect(undo.json).toMatchObject({ nothing: true, steps: [] });
    await call('omar', 'DELETE', `/drafts/${opened}`);
  });

  it('after Undo of the first Tidy Up, steps move again (AFS-203)', async () => {
    const id = (await call('omar', 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json
      .id as string;
    const send = (command: unknown) => call('omar', 'POST', `/drafts/${id}/commands`, { command });
    const tidied = await send({
      kind: 'tidyUp',
      positions: { [HELLO]: { x: 10, y: 20 }, [PING]: { x: 30, y: 40 } },
    });
    expect(tidied.status, JSON.stringify(tidied.json)).toBe(200);
    expect((await call('omar', 'POST', `/drafts/${id}/undo`)).status).toBe(200);
    const again = await send({
      kind: 'tidyUp',
      positions: { [HELLO]: { x: 50, y: 60 }, [PING]: { x: 70, y: 80 } },
    });
    expect(again.status, JSON.stringify(again.json)).toBe(200);
    const moved = await send({
      kind: 'moveNodes',
      positions: { [HELLO]: { x: 90, y: 100 }, [PING]: { x: 110, y: 120 } },
    });
    expect(moved.status, JSON.stringify(moved.json)).toBe(200);
    await call('omar', 'POST', `/drafts/${id}/discard`);
  });

  it('redo brings back what undo took, in order; a new edit ends it; a clash refuses it (AFS-172)', async () => {
    const id = (await call('omar', 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json
      .id as string;
    const titles = async () => {
      const doc = (await call('omar', 'GET', `/drafts/${id}`)).json.snapshot.doc;
      const of = (n: string) => doc.nodes.find((x: { id: string }) => x.id === n).title;
      return [of(HELLO), of(PING)];
    };
    const [hello, ping] = await titles();
    expect((await call('omar', 'POST', `/drafts/${id}/redo`)).json).toMatchObject({
      nothing: true,
      steps: [],
    });
    await call('omar', 'POST', `/drafts/${id}/commands`, retitle(HELLO, 'Greet'));
    await call('omar', 'POST', `/drafts/${id}/commands`, retitle(PING, 'Ping it'));
    await call('omar', 'POST', `/drafts/${id}/undo`);
    await call('omar', 'POST', `/drafts/${id}/undo`);
    expect(await titles()).toEqual([hello, ping]);
    // Mia's redo is hers: she undid nothing.
    expect((await call('mia', 'POST', `/drafts/${id}/redo`)).json.nothing).toBe(true);
    const first = await call('omar', 'POST', `/drafts/${id}/redo`);
    expect(first.status).toBe(200);
    expect(first.json.steps).toEqual(['Greet']);
    expect(await titles()).toEqual(['Greet', ping]);
    expect((await call('omar', 'POST', `/drafts/${id}/redo`)).json.steps).toEqual(['Ping it']);
    expect(await titles()).toEqual(['Greet', 'Ping it']);
    expect((await call('omar', 'POST', `/drafts/${id}/redo`)).json.nothing).toBe(true);
    // A redo is an edit like the others: Ctrl+Z takes it back.
    expect((await call('omar', 'POST', `/drafts/${id}/undo`)).json.steps).toEqual([ping]);
    expect(await titles()).toEqual(['Greet', ping]);
    // Someone else changed the same place since the undo: the redo is refused.
    await call('mia', 'POST', `/drafts/${id}/commands`, retitle(PING, 'Mia ping'));
    const refused = await call('omar', 'POST', `/drafts/${id}/redo`);
    expect(refused.status).toBe(422);
    expect(refused.json.message).toMatch(/Someone changed the same place since/);
    // A new edit of one's own ends what there was to redo.
    await call('omar', 'POST', `/drafts/${id}/undo`);
    await call('omar', 'POST', `/drafts/${id}/commands`, retitle(HELLO, 'Hi'));
    expect((await call('omar', 'POST', `/drafts/${id}/redo`)).json.nothing).toBe(true);
    await call('omar', 'DELETE', `/drafts/${id}`);
  });

  it("undo takes a flow's new format back, or says that it does not (AFS-596)", async () => {
    const id = (await call('omar', 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json
      .id as string;
    const text = async () =>
      (
        await database.db
          .selectFrom('flow_draft')
          .select('text')
          .where('id', '=', id)
          .executeTakeFirstOrThrow()
      ).text;
    const format = async () => parseFlow(await text()).doc?.schema_version;
    const upgrade = { command: { kind: 'upgradeFormat' } };
    // The flow as an earlier designer wrote it.
    const before = (await text()).replace(/^schema_version: 2$/m, 'schema_version: 1');
    await database.db
      .updateTable('flow_draft')
      .set({ text: before })
      .where('id', '=', id)
      .execute();
    expect(await format()).toBe(1);
    expect((await call('omar', 'POST', `/drafts/${id}/commands`, upgrade)).status).toBe(200);
    expect(await format()).toBe(2);
    expect((await call('omar', 'POST', `/drafts/${id}/undo`)).status).toBe(200);
    expect(await text()).toBe(before);
    expect((await call('omar', 'POST', `/drafts/${id}/redo`)).status).toBe(200);
    expect(await format()).toBe(2);
    // Somebody went on in the new format: it stays, and the undo is not said to be done.
    await call('mia', 'POST', `/drafts/${id}/commands`, retitle(PING, 'Mia ping'));
    const held = await text();
    const { revision: refusedAt } = await database.db
      .selectFrom('flow_draft')
      .select('revision')
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    const refused = await call('omar', 'POST', `/drafts/${id}/undo`);
    expect(refused.status).toBe(422);
    expect(refused.json.message).toMatch(/changed the flow's format/);
    expect(await text()).toBe(held);
    // AFS-604: nor is it in the way of what was done before it.
    await database.db
      .updateTable('flow_draft')
      .set({ text: before })
      .where('id', '=', id)
      .execute();
    await call('omar', 'POST', `/drafts/${id}/commands`, retitle(HELLO, 'Omar hello'));
    await call('omar', 'POST', `/drafts/${id}/commands`, upgrade);
    await call('mia', 'POST', `/drafts/${id}/commands`, retitle(PING, 'Mia again'));
    const passed = await call('omar', 'POST', `/drafts/${id}/undo`);
    expect(passed.json).toMatchObject({ formatStays: true, steps: [expect.any(String)] });
    expect(await text()).not.toContain('Omar hello');
    expect(await text()).toContain('Mia again');
    expect(await format()).toBe(2);
    await database.db
      .deleteFrom('flow_draft_edit')
      .where('draft_id', '=', id)
      .where('revision', '>', refusedAt)
      .execute();
    await database.db.updateTable('flow_draft').set({ text: held }).where('id', '=', id).execute();
    // Theirs goes back alone, then the format can.
    expect((await call('mia', 'POST', `/drafts/${id}/undo`)).json.steps).toHaveLength(1);
    expect((await call('omar', 'POST', `/drafts/${id}/undo`)).status).toBe(200);
    expect(await text()).toBe(before);
    await call('omar', 'DELETE', `/drafts/${id}`);
  });

  it('shows both sides of a clash and keeps the side picked at each place; saves are listed as such', async () => {
    const opened = (await call('mia', 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json
      .id as string;
    await call('mia', 'POST', `/drafts/${opened}/commands`, retitle(HELLO, 'Draft hello'));
    await call('mia', 'POST', `/drafts/${opened}/commands`, retitle(PING, 'Draft ping'));
    const clone = join(root, 'other2');
    execFileSync('git', ['clone', '--quiet', bare, clone]);
    const path = join(clone, FILE);
    const doc = parse(readFileSync(path, 'utf8'));
    for (const n of doc.nodes as { id: string; title: string }[]) {
      if (n.id === HELLO) n.title = 'Branch hello';
      if (n.id === PING) n.title = 'Branch ping';
    }
    execFileSync(process.execPath, [
      '-e',
      `require('fs').writeFileSync(${JSON.stringify(path)}, ${JSON.stringify(stringify(doc))})`,
    ]);
    const g = (...args: string[]) => execFileSync('git', args, { cwd: clone, encoding: 'utf8' });
    g('-c', 'user.name=Dana', '-c', 'user.email=dana@example.net', 'commit', '-qam', 'Both');
    g('push', '--quiet', 'origin', 'HEAD:main');
    // The pages ask for clashes as an answer: no 409.
    const asked = await call('mia', 'POST', `/drafts/${opened}/save`, { answerConflicts: true });
    expect(asked.status).toBe(200);
    expect(asked.json.saved).toBe(false);
    const clashes = asked.json.conflicts as {
      id: string;
      label: string;
      draft: string;
      branch: string;
    }[];
    expect(clashes.map((c) => [c.draft, c.branch]).sort()).toEqual([
      ['Draft hello', 'Branch hello'],
      ['Draft ping', 'Branch ping'],
    ]);
    // One place picked only: still refused (over the API, a 409).
    const hello = clashes.find((c) => c.draft === 'Draft hello')?.id as string;
    const ping = clashes.find((c) => c.draft === 'Draft ping')?.id as string;
    expect(
      (await call('mia', 'POST', `/drafts/${opened}/save`, { choices: { [hello]: 'branch' } }))
        .status,
    ).toBe(409);
    const saved = await call('mia', 'POST', `/drafts/${opened}/save`, {
      choices: { [hello]: 'branch', [ping]: 'draft' },
      message: 'Picked per place',
    });
    expect(saved.status).toBe(200);
    const text = execFileSync('git', ['show', `${saved.json.commit}:${FILE}`], {
      cwd: bare,
      encoding: 'utf8',
    });
    expect(titleIn(text, HELLO)).toBe('Branch hello');
    expect(titleIn(text, PING)).toBe('Draft ping');
    // The Pushes list: the saver's name, how it came, and the commit's message.
    const pushes = (await call('mia', 'GET', `/projects/${project.id}/pushes`)).json as Loose[];
    expect(pushes.find((p) => p.to === saved.json.commit)).toMatchObject({
      login: 'mia',
      name: 'Mia Ortega',
      kind: 'save',
      message: 'Picked per place',
    });
  });
});

describe('a draft that changes nothing, what a draft changes, and a discard (AFS-186)', () => {
  /** Someone pushes titles straight to the branch: the draft's base is behind. */
  const push = (dir: string, titles: Record<string, string>) => {
    const clone = join(root, dir);
    execFileSync('git', ['clone', '--quiet', bare, clone]);
    const path = join(clone, FILE);
    const doc = parse(readFileSync(path, 'utf8'));
    for (const n of doc.nodes as { id: string; title: string }[])
      if (titles[n.id]) n.title = titles[n.id] as string;
    execFileSync(process.execPath, [
      '-e',
      `require('fs').writeFileSync(${JSON.stringify(path)}, ${JSON.stringify(stringify(doc))})`,
    ]);
    const g = (...args: string[]) => execFileSync('git', args, { cwd: clone, encoding: 'utf8' });
    g('-c', 'user.name=Dana', '-c', 'user.email=dana@example.net', 'commit', '-qam', dir);
    g('push', '--quiet', 'origin', 'HEAD:main');
  };

  it('an edit and its undo change nothing: Stop editing drops the draft', async () => {
    const id = (await call('omar', 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json
      .id as string;
    expect((await call('omar', 'GET', `/drafts/${id}`)).json.changed).toBe(false);
    await call('omar', 'POST', `/drafts/${id}/commands`, retitle(HELLO, 'For a moment'));
    expect((await call('omar', 'GET', `/drafts/${id}`)).json.changed).toBe(true);
    const undone = await call('omar', 'POST', `/drafts/${id}/undo`);
    // What was taken back, in the activity's words.
    expect(undone.json.changes).toEqual([
      expect.objectContaining({ kind: 'changed', fields: ['title'] }),
    ]);
    expect((await call('omar', 'GET', `/drafts/${id}`)).json.changed).toBe(false);
    // Someone else is in it: leaving keeps it for them.
    await call('mia', 'POST', `/drafts/${id}/here`, { tab: 'm1' });
    expect((await call('omar', 'POST', `/drafts/${id}/leave`, { tab: 'o1' })).json).toEqual({
      dropped: false,
    });
    expect((await call('mia', 'POST', `/drafts/${id}/leave`, { tab: 'm1' })).json).toEqual({
      dropped: true,
    });
    expect((await call('omar', 'GET', `/drafts/${id}`)).status).toBe(404);
  });

  it('says what the draft changes and who changed each place', async () => {
    const id = (await call('omar', 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json
      .id as string;
    await call('omar', 'POST', `/drafts/${id}/commands`, retitle(HELLO, 'Omar hello'));
    await call('mia', 'POST', `/drafts/${id}/commands`, retitle(PING, 'Mia ping'));
    const summary = (await call('omar', 'GET', `/drafts/${id}/summary`)).json;
    expect(summary.changed).toBe(true);
    expect(summary.changes).toEqual(
      expect.arrayContaining([
        {
          step: 'Omar hello',
          kind: 'changed',
          fields: ['title'],
          was: 'Branch hello',
          by: ['Omar Haddad'],
        },
        {
          step: 'Mia ping',
          kind: 'changed',
          fields: ['title'],
          was: 'Draft ping',
          by: ['Mia Ortega'],
        },
      ]),
    );
    await call('omar', 'DELETE', `/drafts/${id}`);
  });

  it('asks again when the draft changed while the clashes were chosen', async () => {
    const id = (await call('mia', 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json
      .id as string;
    await call('mia', 'POST', `/drafts/${id}/commands`, retitle(HELLO, 'Draft a3'));
    push('other3', { [HELLO]: 'Pushed a3' });
    const asked = await call('mia', 'POST', `/drafts/${id}/save`, { answerConflicts: true });
    expect(asked.json.conflicts).toEqual([
      expect.objectContaining({ draft: 'Draft a3', branch: 'Pushed a3' }),
    ]);
    const place = asked.json.conflicts[0].id as string;
    // Omar renames the same step while Mia chooses: her choice was made on the old value.
    await call('omar', 'POST', `/drafts/${id}/commands`, retitle(HELLO, 'Draft a2'));
    const again = await call('mia', 'POST', `/drafts/${id}/save`, {
      choices: { [place]: 'draft' },
      seen: asked.json.revision,
      answerConflicts: true,
    });
    expect(again.json).toMatchObject({
      saved: false,
      message: 'The draft changed while you chose: check the values again',
      conflicts: [expect.objectContaining({ draft: 'Draft a2', branch: 'Pushed a3' })],
    });
    expect(again.json.revision).toBeGreaterThan(asked.json.revision);
    const saved = await call('mia', 'POST', `/drafts/${id}/save`, {
      choices: { [again.json.conflicts[0].id]: 'draft' },
      seen: again.json.revision,
      answerConflicts: true,
    });
    expect(saved.json.commit).toMatch(/^[0-9a-f]{40}$/);
    const text = execFileSync('git', ['show', `${saved.json.commit}:${FILE}`], {
      cwd: bare,
      encoding: 'utf8',
    });
    expect(titleIn(text, HELLO)).toBe('Draft a2');
  });

  it('tells the others a discard is coming, and brings a discarded draft back', async () => {
    const id = (await call('mia', 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json
      .id as string;
    await call('mia', 'POST', `/drafts/${id}/commands`, retitle(PING, 'Mia was here'));
    // Omar asks whether to discard: Mia's page hears it.
    const asking = await call('omar', 'POST', `/drafts/${id}/here`, {
      tab: 'o1',
      discarding: true,
    });
    expect(asking.json.people).toContainEqual(
      expect.objectContaining({ login: 'omar', discarding: true }),
    );
    const mia = follow('mia', id, 'm1');
    await mia.until(() => mia.events.some((e) => e.event === 'draft'));
    // Mia's page sends what she typed when told, before the draft goes.
    const typed = (async () => {
      await mia.until(() => mia.events.some((e) => e.event === 'saving'));
      const news = mia.events.find((e) => e.event === 'saving')?.data;
      expect(news).toMatchObject({ by: { login: 'omar' }, what: 'discard' });
      await call('mia', 'POST', `/drafts/${id}/commands`, retitle(HELLO, 'Typed by Mia'));
      await call('mia', 'POST', `/drafts/${id}/flushed`, {
        flush: news.flush,
        stream: news.stream,
      });
    })();
    expect((await call('omar', 'DELETE', `/drafts/${id}?tab=o1`)).status).toBe(204);
    await typed;
    await mia.until(() => mia.events.some((e) => e.event === 'discarded'));
    // AFS-232: the news names the tab whose Discard it was: that page says its own words.
    expect(mia.events.find((e) => e.event === 'discarded')?.data).toMatchObject({
      by: { login: 'omar' },
      tab: 'o1',
    });
    await mia.close();
    // Mia brings it back: a new draft with her edits, typing included.
    const restore = (who: string) =>
      call(who, 'POST', `/projects/${project.id}/drafts/restore?path=${FILE}`, { draft: id });
    // Not for someone who may only read the flow.
    expect((await restore('lena')).status).toBe(403);
    const back = await restore('mia');
    expect(back.status).toBe(200);
    expect(back.json.id).not.toBe(id);
    const doc = (await call('mia', 'GET', `/drafts/${back.json.id}`)).json.snapshot.doc;
    const titleOf = (n: string) => doc.nodes.find((x: { id: string }) => x.id === n).title;
    expect([titleOf(PING), titleOf(HELLO)]).toEqual(['Mia was here', 'Typed by Mia']);
    // AFS-209: once; asked again (another tab, another person), it answers the draft it became.
    const again = await restore('omar');
    expect(again.status).toBe(200);
    expect(again.json.id).toBe(back.json.id);
    await call('mia', 'DELETE', `/drafts/${back.json.id}`);
  });

  it('brings a discarded draft back with who made each edit (AFS-209)', async () => {
    const id = (await call('mia', 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json
      .id as string;
    await call('mia', 'POST', `/drafts/${id}/commands`, retitle(PING, 'Ping by Mia'));
    await call('omar', 'POST', `/drafts/${id}/commands`, retitle(HELLO, 'Hello by Omar'));
    await call('omar', 'DELETE', `/drafts/${id}`);
    const back = await call('omar', 'POST', `/projects/${project.id}/drafts/restore?path=${FILE}`, {
      draft: id,
    });
    expect(back.status).toBe(200);
    // Both are editors again (co-authors on Save), not only the one who brought it back.
    expect(back.json.editors.map((e: { login: string }) => e.login)).toEqual(['mia', 'omar']);
    // Mia's own edit is hers to take back.
    const undone = await call('mia', 'POST', `/drafts/${back.json.id}/undo`);
    expect(undone.json.nothing).toBeUndefined();
    const doc = (await call('mia', 'GET', `/drafts/${back.json.id}`)).json.snapshot.doc;
    const titleOf = (n: string) => doc.nodes.find((x: { id: string }) => x.id === n).title;
    expect(titleOf(PING)).not.toBe('Ping by Mia');
    expect(titleOf(HELLO)).toBe('Hello by Omar');
    await call('mia', 'DELETE', `/drafts/${back.json.id}`);
  });

  it('brings back into the new draft someone began after discarding: merged, not lost (AFS-209)', async () => {
    const old = (await call('mia', 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json
      .id as string;
    await call('mia', 'POST', `/drafts/${old}/commands`, retitle(PING, 'Ping by Mia'));
    await call('mia', 'POST', `/drafts/${old}/commands`, retitle(HELLO, 'Hello by Mia'));
    // Omar discards and begins again at once, changing one of the same places.
    await call('omar', 'DELETE', `/drafts/${old}`);
    const fresh = (await call('omar', 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json
      .id as string;
    expect(fresh).not.toBe(old);
    await call('omar', 'POST', `/drafts/${fresh}/commands`, retitle(HELLO, 'Hello by Omar'));
    // Mia's Bring back: her edits go into Omar's draft; his value stays where both changed.
    const restore = (who: string) =>
      call(who, 'POST', `/projects/${project.id}/drafts/restore?path=${FILE}`, { draft: old });
    const back = await restore('mia');
    expect(back.status).toBe(200);
    expect(back.json).toMatchObject({ id: fresh, merged: true });
    expect(back.json.kept).toHaveLength(1);
    expect(back.json.kept[0]).toContain('Title');
    const doc = (await call('mia', 'GET', `/drafts/${fresh}`)).json.snapshot.doc;
    const titleOf = (n: string) => doc.nodes.find((x: { id: string }) => x.id === n).title;
    expect([titleOf(PING), titleOf(HELLO)]).toEqual(['Ping by Mia', 'Hello by Omar']);
    // Mia is an editor of the new draft; a second Bring back opens it, nothing twice.
    const summary = (await call('mia', 'GET', `/drafts/${fresh}/summary`)).json;
    expect(summary.changes).toContainEqual(
      expect.objectContaining({ step: 'Ping by Mia', by: ['Mia Ortega'] }),
    );
    const again = await restore('mia');
    expect(again.json.id).toBe(fresh);
    expect((await call('mia', 'GET', `/drafts/${fresh}`)).json.draft.revision).toBe(
      back.json.revision,
    );
    await call('omar', 'DELETE', `/drafts/${fresh}`);
  });

  it('lists the steps moved on the canvas, by whom, and the files Save adds (AFS-209)', async () => {
    const id = (await call('omar', 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json
      .id as string;
    const move = (who: string, node: string, x: number) =>
      call(who, 'POST', `/drafts/${id}/commands`, {
        command: { kind: 'moveNodes', positions: { [node]: { x, y: 300 } } },
      });
    await move('mia', PING, 100);
    await move('mia', HELLO, 400);
    await move('omar', HELLO, 500);
    const summary = (await call('omar', 'GET', `/drafts/${id}/summary`)).json;
    // A move only: something to save, though no step's fields changed.
    expect(summary).toMatchObject({
      changed: true,
      changes: [],
      moves: { steps: 2, by: ['Mia Ortega', 'Omar Haddad'] },
    });
    expect(summary.files).toBeUndefined();
    await call('omar', 'DELETE', `/drafts/${id}`);
  });

  it('does not count the steps the canvas placed itself as moved when an edit writes where it drew them (AFS-285)', async () => {
    const id = (await call('omar', 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json
      .id as string;
    // The fixture stores no positions: the canvas draws every step where the snapshot says.
    const shown = (await call('omar', 'GET', `/drafts/${id}`)).json.snapshot
      .autoPositions as Record<string, { x: number; y: number }>;
    expect(Object.keys(shown).length).toBeGreaterThan(2);
    // Adding one step writes the others where they were drawn (sub-pixel, as a zoomed canvas).
    const freeze = Object.fromEntries(
      Object.entries(shown).map(([n, at]) => [n, { x: at.x + 0.4, y: at.y }]),
    );
    const added = await call('omar', 'POST', `/drafts/${id}/commands`, {
      command: {
        kind: 'addNode',
        type: 'task',
        title: 'Check uplinks',
        position: { x: 900, y: 900 },
        freeze,
      },
    });
    expect(added.status).toBe(200);
    // Dragging one step away writes the rest as drawn too: one step moved, not all.
    const { [PING]: ping = { x: 0, y: 0 }, ...rest } = shown;
    await call('omar', 'POST', `/drafts/${id}/commands`, {
      command: {
        kind: 'moveNodes',
        positions: { ...rest, [PING]: { x: ping.x + 200, y: ping.y } },
      },
    });
    const summary = (await call('omar', 'GET', `/drafts/${id}/summary`)).json;
    expect(summary.changes).toContainEqual(
      expect.objectContaining({ step: 'Check uplinks', kind: 'added' }),
    );
    expect(summary.moves).toEqual({ steps: 1, by: ['Omar Haddad'] });
    await call('omar', 'DELETE', `/drafts/${id}`);
  });

  it("forgets a tab whose stream ended: the others' pages stop counting it (AFS-209)", async () => {
    const id = (await call('omar', 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json
      .id as string;
    const tab = follow('mia', id, 'm9');
    await tab.until(() => tab.events.some((e) => e.event === 'draft'));
    await call('mia', 'POST', `/drafts/${id}/here`, { tab: 'm9' });
    const seen = await call('omar', 'POST', `/drafts/${id}/here`, { tab: 'o9' });
    expect(seen.json.people.map((p: { login: string }) => p.login)).toContain('mia');
    await tab.close();
    let people: { login: string }[] = [];
    for (let i = 0; i < 40; i += 1) {
      people = (await call('omar', 'POST', `/drafts/${id}/here`, { tab: 'o9' })).json.people;
      if (!people.some((p) => p.login === 'mia')) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(people.map((p) => p.login)).toEqual(['omar']);
    await call('omar', 'DELETE', `/drafts/${id}`);
  });
});

describe('a draft whose flow is deleted or renamed on the branch (AFS-506)', () => {
  it('is still offered, says so on Save, and puts the flow back once told to', async () => {
    const draft = (await call('mia', 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json
      .id as string;
    await call('mia', 'POST', `/drafts/${draft}/commands`, retitle(PING, 'Kept edit'));
    const from = (await call('mia', 'GET', `/drafts/${draft}`)).json.draft.baseCommit;
    const moved = await call('omar', 'POST', `/projects/${project.id}/files`, {
      changes: [{ op: 'move', from: FILE, to: 'renamed.flow.yaml' }],
    });
    expect(moved.status).toBe(201);
    // The page is told where it went, and that the draft's flow may still be edited.
    const news = await call('mia', 'GET', `/projects/${project.id}/changes?from=${from}`);
    expect(news.json.flows.find((f: Loose) => f.file === FILE)).toMatchObject({
      change: 'removed',
      movedTo: 'renamed.flow.yaml',
    });
    expect((await call('mia', 'GET', `/projects/${project.id}/access`)).json.flows[FILE]).toBe(
      'rw',
    );
    expect((await call('mia', 'POST', `/projects/${project.id}/drafts?path=${FILE}`)).json.id).toBe(
      draft,
    );

    const told = await call('mia', 'POST', `/drafts/${draft}/save`, {});
    expect(told).toMatchObject({ status: 409, json: { error: 'gone' } });
    expect(told.json.message).toContain('put it back');
    expect((await call('mia', 'GET', `/drafts/${draft}`)).status).toBe(200);

    const saved = await call('mia', 'POST', `/drafts/${draft}/save`, { putBack: true });
    expect(saved.status).toBe(200);
    const git = (path: string) =>
      execFileSync('git', ['-C', bare, 'show', `${saved.json.commit}:${path}`]).toString();
    expect(titleIn(git(FILE), PING)).toBe('Kept edit');
    // The renamed one is as it was.
    expect(titleIn(git('renamed.flow.yaml'), PING)).not.toBe('Kept edit');
    await call('omar', 'POST', `/projects/${project.id}/files`, {
      changes: [{ op: 'delete', path: 'renamed.flow.yaml' }],
    });
    // Four commits: slow on a busy machine.
  }, 90_000);
});

describe("the module catalog of the flow's image", () => {
  it('says while it is first read, then answers search and docs', async () => {
    const { CatalogIndex } = await import('@ansible-flow/node/catalog/catalogIndex');
    const index = CatalogIndex.build(':memory:', [
      {
        format: 1,
        collection: 'ansible.builtin',
        version: '2.19.0',
        core: '2.19.0',
        plugins: [
          {
            type: 'module',
            fqcn: 'ansible.builtin.ping',
            collection: 'ansible.builtin',
            name: 'ping',
            short_description: 'Try to connect to host, verify a usable python and return pong',
            description: 'A trivial test module.',
          },
        ],
        routing: {},
        errors: [],
      },
    ]);
    let ready = false;
    const asked: (string | undefined)[] = [];
    // AFS-393: the roles of the image's collections, as the probe lists them in it.
    let imageRoles: () => Promise<unknown[]> = async () => [
      {
        name: 'acme.network.baseline',
        path: '/usr/share/ansible/collections/ansible_collections/acme/network/roles/baseline',
        entry_points: {},
        tasks: ['main'],
        collection: 'acme.network',
        version: '1.2.0',
      },
    ];
    const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
    const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
    const app2 = buildApp({
      log,
      database,
      instance: 'test',
      projects: { git, sync, allowLocal: true },
      catalog: {
        get: (image) => {
          asked.push(image);
          return ready
            ? { state: 'ready', index, image: image ?? 'afd-ee:2.19' }
            : { state: 'loading', image: image ?? 'afd-ee:2.19' };
        },
        retry: () => undefined,
        roles: (image) => {
          asked.push(image);
          return imageRoles() as never;
        },
      },
    });
    await app2.listen({ port: 0, host: '127.0.0.1' });
    try {
      const url = `http://127.0.0.1:${(app2.server.address() as AddressInfo).port}/api/v2`;
      const post = async (path: string, body?: unknown) => {
        const reply = await fetch(`${url}${path}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${tokens.mia}`,
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        return { status: reply.status, json: (await reply.json()) as Loose };
      };
      // AFS-451: a script step's text, read from the commit the draft is at.
      const saved = await post(`/projects/${project.id}/files`, {
        changes: [{ op: 'write', path: 'scripts/check.sh', text: '#!/bin/sh\necho "$1"\n' }],
      });
      expect(saved.status, JSON.stringify(saved.json)).toBe(201);
      const draft = (await post(`/projects/${project.id}/drafts?path=${FILE}`)).json.id;
      const script = (path: string) =>
        post(`/drafts/${draft}/catalog`, { request: { op: 'script', path } });
      // It does not wait for the catalog either.
      expect((await script('./scripts/check.sh')).json).toEqual({
        result: { path: 'scripts/check.sh', text: '#!/bin/sh\necho "$1"\n' },
      });
      for (const nothing of ['scripts/gone.sh', '../etc/passwd', 'README.md'])
        expect((await script(nothing)).json, nothing).toEqual({ result: null });
      const search = { request: { op: 'search', query: 'connect python' } };
      const loading = await post(`/drafts/${draft}/catalog`, search);
      expect(loading.status).toBe(202);
      expect(loading.json.status).toMatchObject({ state: 'loading', environment: 'afd-ee:2.19' });
      // AFD-351: the repository's own roles come from git: they do not wait for the catalog.
      const roles = await post(`/drafts/${draft}/catalog`, { request: { op: 'roles' } });
      expect(roles.status).toBe(200);
      // AFS-393: and the roles of the collections in the flow's image, by full name.
      expect(roles.json.result).toEqual([
        expect.objectContaining({ name: 'acme.network.baseline', collection: 'acme.network' }),
      ]);
      // An image that cannot be read leaves the repository's roles, without an error.
      imageRoles = () => Promise.reject(new Error('No container engine answers on this server'));
      const without = await post(`/drafts/${draft}/catalog`, { request: { op: 'roles' } });
      expect(without.status).toBe(200);
      expect(without.json.result).toEqual([]);
      ready = true;
      const found = await post(`/drafts/${draft}/catalog`, search);
      expect(found.json.result.map((h: { fqcn: string }) => h.fqcn)).toEqual([
        'ansible.builtin.ping',
      ]);
      const doc = await post(`/drafts/${draft}/catalog`, {
        request: { op: 'doc', fqcn: 'ping' },
      });
      expect(doc.json.result).toMatchObject({
        fqcn: 'ansible.builtin.ping',
        collection_version: '2.19.0',
      });
      expect(
        (await post(`/drafts/${draft}/catalog`, { request: { op: 'status' } })).json.status,
      ).toMatchObject({
        state: 'ready',
        modules: 1,
      });
      // AFS-118: a flow shown (a run's page) reads the same docs, without a draft; no Rebuild.
      const shown = `/projects/${project.id}/flows/catalog?path=${FILE}`;
      expect(
        (await post(shown, { request: { op: 'doc', fqcn: 'ping' } })).json.result,
      ).toMatchObject({ fqcn: 'ansible.builtin.ping' });
      expect((await post(shown, { request: { op: 'rebuild' } })).status).toBe(403);
      // No operation names an image: the server's default.
      expect(asked.every((a) => a === undefined)).toBe(true);
      await post(`/drafts/${draft}/save`, {});
      // AFS-600: the same rule as the scenario checks. A new flow reads the workspace's only
      // environment; with operations, the newest one's is read, whatever order the rows are in.
      const { db } = database;
      const { workspace_id } = await db
        .selectFrom('project')
        .select('workspace_id')
        .where('id', '=', project.id)
        .executeTakeFirstOrThrow();
      const at = (minute: number) => `2026-01-05T10:0${minute}:00.000Z`;
      const environment = (name: string) => ({
        id: `env-${name}`,
        workspace_id,
        name,
        description: null,
        kind: 'image' as const,
        image: `registry.example.com/ee/${name}:3`,
        spec_json: null,
        keep: 3,
        registry: null,
        registry_credential_id: null,
        created_by: 'dana',
        created_at: at(0),
        updated_at: at(0),
      });
      const operation = (name: string, minute: number, environment_id: string | null) => ({
        id: `op-${name}`,
        project_id: project.id,
        name,
        description: null,
        flow_file: FILE,
        git_ref: null,
        commit_id: null,
        inventory: null,
        ee_image: null,
        environment_id,
        mode: 'check' as const,
        run_limit: null,
        inputs_json: '{}',
        notify_json: null,
        created_at: at(minute),
        updated_at: at(minute),
      });
      const read = async () =>
        (await post(shown, { request: { op: 'status' } })).json.status.environment;
      try {
        await db.insertInto('environment').values(environment('network')).execute();
        expect(await read()).toBe('registry.example.com/ee/network:3');
        // Two environments and no operation: nothing says which, so the server's default.
        await db.insertInto('environment').values(environment('linux')).execute();
        expect(await read()).toBe('afd-ee:2.19');
        for (const row of [
          operation('a-older', 1, 'env-linux'),
          operation('b-newest', 3, 'env-network'),
          operation('c-between', 2, 'env-linux'),
        ])
          await db.insertInto('launch_config').values(row).execute();
        expect(await read()).toBe('registry.example.com/ee/network:3');
        // The newest one names none: the default its runs get, not an older operation's.
        await db
          .insertInto('launch_config')
          .values(operation('d-plain', 4, null))
          .execute();
        expect(await read()).toBe('afd-ee:2.19');
      } finally {
        await db.deleteFrom('launch_config').where('id', 'like', 'op-%').execute();
        await db.deleteFrom('environment').where('id', 'like', 'env-%').execute();
      }
    } finally {
      index.close();
      await app2.close();
    }
  });
});

describe('AFS-232: a merge names a field as the panel does', () => {
  it('description, not intent; other places as they are', () => {
    expect(fieldWords('Ping: intent')).toBe('Ping: description');
    expect(fieldWords('Ping: title')).toBe('Ping: title');
    expect(fieldWords('The flow')).toBe('The flow');
  });
});

// AFS-359 R1E4-5: one wire sent elsewhere (removed and added from the same port) is one change.
describe("a draft's wire changes", () => {
  const wire = (kind: 'added' | 'removed', node: string, port: string, to: string) => ({
    kind,
    level: 'root',
    from: { node, port },
    to: { node: to, port: 'in' },
  });
  it('pair a removed and an added wire of one port as a rewire', () => {
    expect(
      rewiredPairs([wire('removed', 'a', 'ok_hosts', 'b'), wire('added', 'a', 'ok_hosts', 'c')]),
    ).toBe(1);
    // Wires of different ports, or only added, are no rewire.
    expect(
      rewiredPairs([
        wire('removed', 'a', 'ok_hosts', 'b'),
        wire('added', 'a', 'failed_hosts', 'b'),
        wire('added', 'd', 'ok_hosts', 'e'),
      ]),
    ).toBe(0);
  });

  // AFS-369: a Disconnect was "changed 1 wire", and the open failure port it left went unsaid.
  it('name the port a Disconnect leaves without a wire, and whether it is a failure port', () => {
    const base = parseFlow(fixture).doc as FlowDocument;
    const cut = (id: string) => ({
      ...base,
      edges: (base.edges ?? []).filter((e) => e.id !== id),
    });
    const failWire = {
      kind: 'removed' as const,
      from: { node: PING, port: 'failed_hosts' },
    };
    expect(openedPorts([failWire], cut('01M6GPM9CA039FX7GVNYTH6JEQ'))).toEqual([
      { step: 'Check the host answers', port: 'failed_hosts', fail: true },
    ]);
    // A rewire leaves the port wired, and a step taken out takes its wires: neither is opened.
    expect(openedPorts([failWire], base)).toEqual([]);
    expect(
      openedPorts([{ kind: 'removed', from: { node: 'gone', port: 'ok_hosts' } }], base),
    ).toEqual([]);
  });
});

describe('who may read one flow only', () => {
  it('gets the scripts and roles it names, and no other file through its catalog', async () => {
    const one = 'flows/one.flow.yaml';
    const id = (n: number) => `01K7XH2V3SAMPLEFLWSCRPT00${n}`;
    const step = (n: number, impl: string) =>
      `  - id: ${id(n)}\n    key: s${n}\n    type: task\n    title: Step ${n}\n    impl: ${impl}\n`;
    const write = (path: string, text: string) => ({ op: 'write', path, text });
    const saved = await call('mia', 'POST', `/projects/${project.id}/files`, {
      changes: [
        write(
          one,
          `schema_version: 2\nflow:\n  key: one\n  id: ${id(0)}\n  name: One\n  version: 1\nnodes:\n${step(1, '{ kind: script, ref: ./scripts/named.sh }')}${step(2, '{ kind: role, ref: base }')}wires: []\n`,
        ),
        write('scripts/named.sh', 'echo named\n'),
        write('scripts/other.sh', 'echo other\n'),
        write('group_vars/all.yml', 'community: made-up\n'),
        write('roles/base/tasks/main.yml', '[]\n'),
        write('roles/hidden/tasks/main.yml', '[]\n'),
      ],
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(201);
    for (const [login, level] of [
      ['rosa', 'ro'],
      ['ivan', 'rw'],
    ] as const) {
      const u = await createUser(database.db, { login, name: login });
      await grant(database.db, 'net', login, level, { project: project.id, file: one });
      tokens[login] = (await createToken(database.db, u.id, { name: 't' })).token;
    }
    const draft = (await call('ivan', 'POST', `/projects/${project.id}/drafts?path=${one}`)).json;
    const ways = [
      `/projects/${project.id}/flows/catalog?path=${one}`,
      `/drafts/${draft.id}/catalog`,
    ];
    const script = async (who: string, way: string, path: string) =>
      (await call(who, 'POST', way, { request: { op: 'script', path } })).json.result?.text ?? null;
    const roles = async (who: string, way: string) =>
      (await call(who, 'POST', way, { request: { op: 'roles' } })).json.result
        .map((r: { name: string }) => r.name)
        .filter((n: string) => ['base', 'hidden'].includes(n));

    // A draft made to name another file does not open it.
    const named = {
      kind: 'setBinding',
      id: id(1),
      impl: { kind: 'script', ref: 'group_vars/all.yml' },
    };
    const changed = await call('ivan', 'POST', `/drafts/${draft.id}/commands`, { command: named });
    expect(changed.status, JSON.stringify(changed.json)).toBe(200);
    for (const way of ways) {
      for (const who of ['rosa', 'ivan']) {
        expect(await script(who, way, './scripts/named.sh'), way).toBe('echo named\n');
        for (const path of ['group_vars/all.yml', 'scripts/other.sh', './group_vars/all.yml'])
          expect(await script(who, way, path), `${who} ${path}`).toBeNull();
      }
      // Who edits the flow picks from the roles there are; who reads it sees those it uses.
      expect(await roles('rosa', way)).toEqual(['base']);
      expect(await roles('ivan', way)).toEqual(['base', 'hidden']);
      // Who reads the workspace reads its files anyway.
      expect(await script('lena', way, 'group_vars/all.yml')).toBe('community: made-up\n');
      expect(await roles('lena', way)).toEqual(['base', 'hidden']);
    }
  });
});
