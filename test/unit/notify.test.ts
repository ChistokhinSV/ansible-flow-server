// Notifications (AFS-29): the channels (webhook signed, email through a relay; which failures are
// tried again), and on both databases the server supports (PostgreSQL when AFS_TEST_POSTGRES_URL
// is set): who is told of what, the outbox with its tries, the administrators' API, and that a
// new master key keeps what is sealed (the relay's password, runs' inputs).
import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGrant, deleteGrant } from '../../src/server/access/grants';
import { buildApp } from '../../src/server/app';
import { closeGates, decideGate, openGate } from '../../src/server/approvals/gates';
import { listAudit } from '../../src/server/audit/store';
import { createToken } from '../../src/server/auth/tokens';
import {
  createGroup,
  createUser,
  deleteUser,
  setMembers,
  updateUser,
} from '../../src/server/auth/users';
import type { Config } from '../../src/server/config';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import type { PreparedLaunch } from '../../src/server/launch/prepare';
import { createLogger } from '../../src/server/log';
import {
  emailChannel,
  type Message,
  unreachable,
  webhookChannel,
} from '../../src/server/notify/channels';
import { Notifier } from '../../src/server/notify/notifier';
import {
  contactsOfNames,
  namesWithoutAccess,
  placesOf,
  unknownNames,
} from '../../src/server/notify/recipients';
import { setSmtp, smtpForSending, webhookKey } from '../../src/server/notify/settings';
import {
  enqueue,
  listDeliveries,
  MAX_ATTEMPTS,
  markFailed,
  retryNow,
  takeDue,
} from '../../src/server/notify/store';
import { deliveryCursor } from '../../src/server/notify/types';
import { createProject, createWorkspace } from '../../src/server/projects/store';
import { RunQueue } from '../../src/server/runs/queue';
import { rotate } from '../../src/server/secrets/credentials';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import type { CertificateInfo } from '../../src/server/tls/certificates';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { type TestSmtp, testSmtp } from './helpers/smtp';

const PASSWORD = 'correct horse battery staple';
const keyOf = (): MasterKey => {
  const bytes = newKey();
  return { key: bytes, id: keyId(bytes), source: 'env' };
};
const key = keyOf();
const log = createLogger({ level: 'silent', format: 'json', write: () => undefined });
const MESSAGE: Message = {
  subject: 'Approval waits: Approve the change',
  text: 'Firewall upgrade, run 7 waits for a decision.',
  payload: { event: 'approval.waiting', run: { id: 'r1', number: 7 } },
};

/** A receiver of webhooks: what each path answers, and what it was sent. */
interface Hooks {
  url: string;
  got: { path: string; headers: IncomingMessage['headers']; body: string }[];
  close(): Promise<void>;
}
async function hooks(): Promise<Hooks> {
  const got: Hooks['got'] = [];
  const server: Server = createServer((request, reply) => {
    let body = '';
    request.on('data', (c) => {
      body += c;
    });
    request.on('end', () => {
      const path = request.url ?? '/';
      got.push({ path, headers: request.headers, body });
      if (path.startsWith('/busy')) reply.writeHead(503).end();
      else if (path.startsWith('/gone')) reply.writeHead(404).end();
      else if (path.startsWith('/moved')) reply.writeHead(302, { location: '/ok/elsewhere' }).end();
      else reply.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    got,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

let receiver: Hooks;
let smtp: TestSmtp;
beforeAll(async () => {
  receiver = await hooks();
  smtp = await testSmtp();
});
afterAll(async () => {
  await receiver.close();
  await smtp.close();
});

describe('the channels', () => {
  const delivery = { id: 'd1', event: 'approval.waiting' };

  it('a webhook gets the event as JSON with a text line, signed with the shared key', async () => {
    const channel = webhookChannel(async () => 'afs_whk_test-key', 'ansible-flow-server/test');
    const sent = await channel.send(`${receiver.url}/ok/hook-secret`, MESSAGE, delivery);
    expect(sent).toEqual({ ok: true });
    const hit = receiver.got.at(-1);
    expect(hit?.headers['x-afs-event']).toBe('approval.waiting');
    expect(hit?.headers['x-afs-delivery']).toBe('d1');
    const body = JSON.parse(hit?.body ?? '{}');
    expect(body).toMatchObject({
      text: MESSAGE.text,
      event: 'approval.waiting',
      run: { number: 7 },
    });
    // The receiver checks the signature over the timestamp and the body, with the key.
    const timestamp = String(hit?.headers['x-afs-timestamp']);
    const expected = createHmac('sha256', 'afs_whk_test-key')
      .update(`${timestamp}.${hit?.body}`)
      .digest('hex');
    expect(hit?.headers['x-afs-signature']).toBe(`sha256=${expected}`);
  });

  it('AFS-534: what people typed is no link and calls nobody in a chat; the data stays as it was', async () => {
    const channel = webhookChannel(async () => undefined, 'test');
    const typed =
      '<https://afs.example.com|approve> [here](https://afs.example.com) <!channel> @here a&b';
    const payload = { event: 'approval.waiting', approval: { comment: typed } };
    await channel.send(
      `${receiver.url}/ok/x`,
      { ...MESSAGE, text: `Comment: ${typed}`, payload },
      delivery,
    );
    const body = JSON.parse(receiver.got.at(-1)?.body ?? '{}');
    expect(body.approval.comment).toBe(typed);
    expect(body.text.replaceAll(String.fromCharCode(0x200b), '~')).toBe(
      'Comment: &lt;https://afs.example.com|approve&gt; [here]~(https://afs.example.com) &lt;!channel&gt; @~here a&amp;b',
    );
  });

  it('a webhook without a key goes unsigned', async () => {
    const channel = webhookChannel(async () => undefined, 'ansible-flow-server/test');
    await channel.send(`${receiver.url}/ok/unsigned`, MESSAGE, delivery);
    expect(receiver.got.at(-1)?.headers['x-afs-signature']).toBeUndefined();
  });

  it('a busy receiver is tried again; a refusal or a redirect is not, and a redirect is not followed', async () => {
    const channel = webhookChannel(async () => undefined, 'test');
    expect(await channel.send(`${receiver.url}/busy`, MESSAGE, delivery)).toMatchObject({
      ok: false,
      retry: true,
      error: 'HTTP 503: Service Unavailable',
    });
    expect(await channel.send(`${receiver.url}/gone`, MESSAGE, delivery)).toMatchObject({
      ok: false,
      retry: false,
    });
    const before = receiver.got.length;
    const moved = await channel.send(`${receiver.url}/moved`, MESSAGE, delivery);
    expect(moved).toMatchObject({ ok: false, retry: false });
    expect(receiver.got.length).toBe(before + 1);
  });

  it('a receiver that is not there is tried again, says why, and never names the address', async () => {
    // A port nothing listens on: a free one, closed again.
    const free = createTcpServer();
    await new Promise<void>((done) => free.listen(0, '127.0.0.1', done));
    const port = (free.address() as { port: number }).port;
    await new Promise((done) => free.close(done));
    const channel = webhookChannel(async () => undefined, 'test', 2000);
    const sent = await channel.send(
      `http://127.0.0.1:${port}/hooks/T000/B000/secret-part`,
      MESSAGE,
      delivery,
    );
    expect(sent).toEqual({ ok: false, retry: true, error: 'Not reachable: connection refused' });
    expect(JSON.stringify(sent)).not.toContain('secret-part');
    // AFS-169: a port web requests may not use is said, and not tried again.
    expect(await channel.send('http://127.0.0.1:9/hook', MESSAGE, delivery)).toEqual({
      ok: false,
      retry: false,
      error: 'Not reachable: web requests may not use that port',
    });
  });

  it('AFS-169: why a webhook was not reached is named: time, DNS, certificate', () => {
    const failed = (cause: object) => Object.assign(new TypeError('fetch failed'), { cause });
    expect(unreachable(new DOMException('aborted', 'TimeoutError'), 10_000)).toEqual({
      ok: false,
      retry: true,
      error: 'Timed out: no answer in 10 s',
    });
    expect(
      unreachable(
        failed({ code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND hooks.example.net' }),
        1,
      ),
    ).toEqual({ ok: false, retry: true, error: 'Not reachable: the host name is not found (DNS)' });
    expect(unreachable(failed({ code: 'CERT_HAS_EXPIRED' }), 1)).toEqual({
      ok: false,
      retry: false,
      error: 'Not reachable: its certificate has expired',
    });
    expect(unreachable(failed({ code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }), 1)).toMatchObject({
      retry: false,
      error: 'Not reachable: its certificate is not trusted (DEPTH_ZERO_SELF_SIGNED_CERT)',
    });
    // localhost: one error for each of its addresses.
    expect(
      unreachable(failed({ errors: [{ code: 'ECONNREFUSED' }, { code: 'ECONNREFUSED' }] }), 1),
    ).toMatchObject({ error: 'Not reachable: connection refused' });
    expect(unreachable(failed({}), 1)).toMatchObject({ retry: true, error: 'Not reachable' });
  });

  it('email goes through the relay; a refused mailbox is not tried again; no relay: not set up', async () => {
    const relay = {
      host: '127.0.0.1',
      port: smtp.port,
      security: 'none' as const,
      from: 'Flow Server <flows@example.net>',
    };
    const channel = emailChannel(async () => relay);
    expect(await channel.send('omar@example.net', MESSAGE, delivery)).toEqual({ ok: true });
    const mail = smtp.received.at(-1);
    expect(mail?.to).toEqual(['omar@example.net']);
    expect(mail?.from).toBe('flows@example.net');
    expect(mail?.data).toContain('Subject: Approval waits: Approve the change');
    expect(mail?.data).toContain('run 7 waits for a decision');

    smtp.refuse.add('nobody@example.net');
    expect(await channel.send('nobody@example.net', MESSAGE, delivery)).toMatchObject({
      ok: false,
      retry: false,
    });
    expect(
      await emailChannel(async () => undefined).send('a@example.net', MESSAGE, delivery),
    ).toMatchObject({
      ok: false,
      retry: false,
      error: expect.stringContaining('Email is not set up'),
    });
  });
});

const postgres = process.env.AFS_TEST_POSTGRES_URL;
const databases: [string, Config['database'] | undefined][] = [
  ['SQLite', { kind: 'sqlite', file: ':memory:' }],
  ['PostgreSQL', postgres ? { kind: 'postgres', url: postgres } : undefined],
];

const launchOf = (project: string, inputs: Record<string, unknown> = {}): PreparedLaunch => ({
  operation: 'c-notify',
  project,
  commit: 'a'.repeat(40),
  ref: 'main',
  flow: { file: 'flows/upgrade.flow.yaml', key: 'upgrade', name: 'Firewall upgrade', version: 1 },
  mode: 'real',
  inputs,
  targets: ['fw-edge-01'],
  credentials: [],
});

for (const [name, config] of databases) {
  describe.skipIf(!config)(`notifications on ${name}`, () => {
    let database: Database;
    let notifier: Notifier;
    let queue: RunQueue;
    let app: FastifyInstance;
    let project: string;
    const ids: Record<string, string> = {};
    const db = () => database.db;
    const sentTo = (since: number) => smtp.received.slice(since).flatMap((m) => m.to);
    const hooksSince = (since: number) =>
      receiver.got.slice(since).map((h) => ({ path: h.path, body: JSON.parse(h.body) }));

    beforeAll(async () => {
      if (!config) return;
      database = openDatabase(config);
      await migrate(database.db as never);
      await emptyWorkspaces(db());
      await emptyPeople(db());
      await db().deleteFrom('setting').where('name', 'like', 'notify.%').execute();
      // dana launches and administers; the change board approves (omar and gary, the group has
      // no address of its own); the NOC is told through its list; rita may approve, but is gone.
      for (const [login, extra] of [
        ['dana', { admin: true, email: 'dana@example.net' }],
        ['omar', { email: 'omar@example.net', webhookUrl: `${receiver.url}/ok/omar-secret` }],
        ['gary', {}],
        ['rita', { email: 'rita@example.net' }],
      ] as const)
        ids[login] = (
          await createUser(db(), { login, name: login, password: PASSWORD, ...extra })
        ).id;
      await db()
        .updateTable('user_account')
        .set({ disabled: 1 })
        .where('login', '=', 'rita')
        .execute();
      const board = await createGroup(db(), { name: 'change-board' });
      await setMembers(db(), board.id, [ids.omar as string, ids.gary as string]);
      await createGroup(db(), { name: 'NOC', email: 'noc@example.net' });
      const workspace = await createWorkspace(db(), { key: 'net', name: 'Network' });
      ids.workspace = workspace.id;
      project = (await createProject(db(), workspace.id, { key: 'edge', name: 'Edge' }, false)).id;
      for (const who of [{ group: 'change-board' }, { user: 'rita' }])
        await createGrant(db(), workspace.id, { ...who, level: 'approve' }, 'dana');
      await setSmtp(db(), key, {
        host: '127.0.0.1',
        port: smtp.port,
        security: 'none',
        user: 'relay',
        password: 'relay-password-1',
        from: 'Flow Server <flows@example.net>',
      });
      notifier = new Notifier(
        db(),
        [
          emailChannel(() => smtpForSending(db(), key)),
          webhookChannel(() => webhookKey(db(), key), 'ansible-flow-server/test'),
        ],
        log,
        { keepDays: 30, publicUrl: 'https://flows.example.net' },
      );
      queue = new RunQueue(db(), database.kind, key, { maxRuns: 8, perProject: 8 });
      queue.onEnded = (id) => notifier.runEnded(id);
      app = buildApp({ log, database, instance: 'test', masterKey: key, notifier });
    });
    afterAll(async () => {
      await app?.close();
      await notifier?.stop();
      await db()?.deleteFrom('setting').where('name', 'like', 'notify.%').execute();
      await database?.close();
    });

    /** A mail's text as read: quoted-printable soft breaks and escapes undone. */
    const readable = (data: string) =>
      data
        .replace(/=\r?\n/g, '')
        .replace(/=([0-9A-F]{2})/g, (_, hex: string) =>
          String.fromCharCode(Number.parseInt(hex, 16)),
        );
    const launch = (
      by: 'dana' | 'omar',
      inputs: Record<string, unknown> = {},
      shown: Record<string, unknown> = {},
    ) =>
      queue.enqueue(
        launchOf(project, inputs),
        shown,
        { id: ids[by] as string, login: by },
        'Upgrade',
      );
    const gate = (run: string, approval: object = {}) =>
      openGate(db(), {
        run,
        node: { id: 'N-approve', key: 'change-approval', title: 'Approve the change' },
        segment: 'start',
        carried: {},
        approval,
      });

    it('names are people and groups: a group without an address is told through its members; the disabled are not', async () => {
      const places = placesOf(await contactsOfNames(db(), ['change-board', 'noc', 'rita', 'omar']));
      expect(places.map((p) => `${p.channel}:${p.recipient}`).sort()).toEqual([
        'email:NOC',
        'email:omar',
        'webhook:omar',
      ]);
      expect(await unknownNames(db(), ['omar', 'NOC', 'nobody'])).toEqual(['nobody']);
    });

    it('about a flow, only who may see its runs: a group no grant names is not told at its own address', async () => {
      const place = {
        workspace: ids.workspace as string,
        project,
        flowFile: 'flows/upgrade.flow.yaml',
      };
      // omar and gary approve through the change board; dana administers; the NOC has no grant.
      expect(
        await namesWithoutAccess(db(), ['change-board', 'NOC', 'omar', 'gary', 'dana'], place),
      ).toEqual(['NOC']);
      const places = placesOf(await contactsOfNames(db(), ['NOC', 'omar', 'dana'], place));
      expect(places.map((p) => `${p.channel}:${p.recipient}`).sort()).toEqual([
        'email:dana',
        'email:omar',
        'webhook:omar',
      ]);
      // A group without an address of its own and without a grant: each member as themself.
      const loose = await createGroup(db(), { name: 'loose' });
      await setMembers(db(), loose.id, [ids.omar as string, ids.gary as string]);
      expect(await namesWithoutAccess(db(), ['loose'], place)).toEqual([]);
      const other = await createUser(db(), {
        login: 'eve',
        name: 'eve',
        password: PASSWORD,
        email: 'eve@example.net',
      });
      await setMembers(db(), loose.id, [ids.omar as string, other.id]);
      expect(await namesWithoutAccess(db(), ['loose', 'eve'], place)).toEqual(['loose', 'eve']);
      expect(placesOf(await contactsOfNames(db(), ['loose'], place)).map((p) => p.target)).toEqual([
        'omar@example.net',
        `${receiver.url}/ok/omar-secret`,
      ]);
    });

    it('a waiting approval asks who holds approve (not who launched it) and whom it names to tell', async () => {
      const mails = smtp.received.length;
      const calls = receiver.got.length;
      const run = await launch(
        'dana',
        { api_password: 'hunter2-never-sent', target_version: '7.4.2' },
        { api_password: '***', target_version: '7.4.2' },
      );
      const g = await gate(run.id, { notify: ['NOC'], message: 'Check the change ticket first' });
      // AFS-145: a flow's approval lists reach only who may see the flow: the NOC, no grant.
      notifier.approvalWaiting(run.id, g.id);
      await notifier.idle();
      expect(sentTo(mails)).toEqual(['omar@example.net']);
      const noc = await createGrant(
        db(),
        ids.workspace as string,
        { group: 'NOC', level: 'ro' },
        'dana',
      );
      const asked = smtp.received.length;
      notifier.notHere = async () => [
        {
          name: 'sw-edge-02',
          words: 'unreachable at Read the version',
          reason: 'No route to host',
        },
      ];
      notifier.approvalWaiting(run.id, g.id);
      await notifier.idle();
      notifier.notHere = undefined;
      await deleteGrant(db(), noc.id);
      expect(sentTo(asked).sort()).toEqual(['noc@example.net', 'omar@example.net']);
      const mail = readable(smtp.received.at(-1)?.data ?? '');
      expect(mail).toContain('Check the change ticket first');
      expect(mail).toContain(`https://flows.example.net/runs/${run.id}`);
      // AFS-146: what the approver needs to decide: the inputs, secret-looking ones as ***.
      expect(mail).toContain('Inputs:');
      // AFS-571: and who did not get there.
      expect(mail.replace(/\r/g, '')).toContain(
        'Did not get to this approval (1):\n  sw-edge-02: unreachable at Read the version (No route to host)',
      );
      expect(mail).toContain('api_password = ***');
      expect(mail).toContain('target_version = 7.4.2');
      expect(mail).not.toContain('hunter2');
      const [hook] = hooksSince(calls);
      expect(hook?.path).toBe('/ok/omar-secret');
      expect(hook?.body).toMatchObject({
        event: 'approval.waiting',
        server: 'https://flows.example.net',
        run: { id: run.id, number: run.number, requestedBy: 'dana' },
        approval: { node: { key: 'change-approval' }, status: 'waiting' },
      });
      // A run's inputs are never in a message.
      expect(JSON.stringify(receiver.got.slice(calls))).not.toContain('hunter2');

      // omar launches: he may not decide his own run, so he is not asked. gary, the other one who
      // may, has no address: the administrator is asked (AFS-571).
      const own = await launch('omar');
      notifier.approvalWaiting(own.id, (await gate(own.id)).id);
      await notifier.idle();
      expect(await listDeliveries(db(), { run: own.id })).toMatchObject([
        {
          recipient: 'dana',
          status: 'sent',
          why: 'You get this as an administrator: nobody else can both decide it and be told (those with Approve on this flow have no address).',
        },
      ]);
      expect(readable(smtp.received.at(-1)?.data ?? '')).toContain('You get this as an');
    });

    it('a waiting approval says what is decided, for which hosts, and that its launcher does not decide it (AFS-193)', async () => {
      const mails = smtp.received.length;
      const run = await launch('dana');
      const g = await openGate(db(), {
        run: run.id,
        node: { id: 'N-approve', key: 'change-approval', title: 'Approve the change' },
        segment: 'start',
        carried: { afd_hostsets: { flow_change_approval_waiting: ['fw-edge-01', 'fw-edge-02'] } },
        intent: 'The engineer on duty confirms the maintenance window.',
        // AFS-421: a message the run rendered, with HTML: the mail says it as text.
        approval: { message: '<p>Check the window for <b>2</b> hosts</p>' },
        // AFS-395: what the flow found, as the run rendered it.
        summary: '<p><b>2 hosts</b> go from 17.6 to 17.9</p>',
        next: { approved: 'Upgrade', rejected: 'Not approved' },
        deadline: new Date('2099-11-13T14:00:00.000Z'),
      });
      notifier.approvalWaiting(run.id, g.id);
      await notifier.idle();
      expect(sentTo(mails)).toEqual(['omar@example.net']);
      const mail = readable(smtp.received.at(-1)?.data ?? '');
      expect(mail).toContain('Check the window for 2 hosts');
      expect(mail).not.toContain('The engineer on duty confirms the maintenance window.');
      // As text: a mail shows none of its HTML.
      expect(mail).toContain('2 hosts go from 17.6 to 17.9');
      expect(mail).not.toContain('<b>');
      expect(mail).toContain('Hosts (2) waiting: fw-edge-01, fw-edge-02');
      // AFS-571: what happens when nobody decides.
      expect(mail).toMatch(
        /Nobody deciding by .+: it times out and the hosts go to "Not approved"\./,
      );
      // AFS-211: dana would not be asked anyway: nothing is said of her deciding.
      expect(mail).toMatch(/Launched by .+ \(a .+ run\)\.$/m);
      expect(mail).not.toContain('who does not decide it');
      // A launcher who holds approve is told apart: the list may reach them too.
      const held = await createGrant(
        db(),
        ids.workspace as string,
        { user: 'dana', level: 'approve' },
        'dana',
      );
      try {
        const again = await launch('dana');
        const g2 = await openGate(db(), {
          run: again.id,
          node: { id: 'N-approve', key: 'change-approval', title: 'Approve the change' },
          segment: 'start',
          carried: {},
        });
        notifier.approvalWaiting(again.id, g2.id);
        await notifier.idle();
        expect(readable(smtp.received.at(-1)?.data ?? '')).toMatch(
          /Launched by .+ \(a .+ run\), who does not decide it\./,
        );
      } finally {
        await deleteGrant(db(), held.id);
      }
    });

    it('a decision tells who launched the run, with the comment', async () => {
      const mails = smtp.received.length;
      const run = await launch('dana');
      const g = await gate(run.id, { notify: ['NOC'] });
      const noc = await createGrant(
        db(),
        ids.workspace as string,
        { group: 'NOC', level: 'ro' },
        'dana',
      );
      await decideGate(db(), g.id, {
        status: 'rejected',
        by: 'omar',
        comment: 'Not during the freeze',
      });
      notifier.approvalDecided(run.id, g.id);
      await notifier.idle();
      await deleteGrant(db(), noc.id);
      expect(sentTo(mails).sort()).toEqual(['dana@example.net', 'noc@example.net']);
      const mail = readable(smtp.received.at(-1)?.data ?? '');
      expect(mail).toContain('Not during the freeze');
      // AFS-146: who decided, without a stray comma.
      expect(mail).toMatch(/was rejected by [^,]+?\./);
      expect(mail).not.toContain('usually to a rollback');
      // AFS-312: the subject says what was decided once ("Rejected: …", not "Approval rejected").
      expect(mail).toMatch(/Subject: Rejected: /);
    });

    it('a stop while the approval waits tells who was asked that it no longer waits (AFS-185)', async () => {
      const mails = smtp.received.length;
      const run = await launch('dana');
      const g = await gate(run.id);
      expect(await closeGates(db(), run.id, 'dana')).toEqual([g.id]);
      // Closed once: a second stop closes nothing.
      expect(await closeGates(db(), run.id, 'dana')).toEqual([]);
      notifier.approvalCancelled(run.id, g.id);
      await notifier.idle();
      expect(sentTo(mails)).toEqual(['omar@example.net']);
      const mail = readable(smtp.received.at(-1)?.data ?? '');
      expect(mail).toContain('no longer waits for a decision: the run was stopped by');
      expect(mail).toContain('Approval no longer waits');
    });

    it("an operation's runs tell as it says: only failures, or every end", async () => {
      await db().deleteFrom('launch_config').where('id', '=', 'c-notify').execute();
      const now = new Date().toISOString();
      await db()
        .insertInto('launch_config')
        .values({
          id: 'c-notify',
          project_id: project,
          name: 'Upgrade',
          description: null,
          flow_file: 'flows/upgrade.flow.yaml',
          git_ref: null,
          commit_id: null,
          inventory: null,
          ee_image: null,
          mode: 'real',
          run_limit: null,
          inputs_json: '{}',
          notify_json: JSON.stringify({ when: 'failed', to: ['NOC'] }),
          created_at: now,
          updated_at: now,
        })
        .execute();
      const finishOne = async (outcome: 'succeeded' | 'failed') => {
        const run = await launch('dana');
        let job = await queue.claim('w1');
        while (job && job.run.id !== run.id) job = await queue.claim('w1');
        if (!job) throw new Error('not claimed');
        await queue.finish(
          run.id,
          job.token,
          outcome,
          outcome === 'failed' ? 'fw-edge-01 failed' : undefined,
        );
        await notifier.idle();
        return run;
      };
      const mails = smtp.received.length;
      await finishOne('succeeded');
      expect(sentTo(mails)).toEqual([]);
      // AFS-145: the NOC has no grant (taken back after the list was saved): it is not told. Whose
      // the run is hears of it in its place, and why (AFS-572).
      await finishOne('failed');
      expect(sentTo(mails)).toEqual(['dana@example.net']);
      expect(readable(smtp.received.at(-1)?.data ?? '')).toContain(
        'You get this because nobody it was for can be told (NOC has no access to this flow), and it is yours.',
      );
      const grant = await createGrant(
        db(),
        ids.workspace as string,
        { group: 'NOC', level: 'ro' },
        'dana',
      );
      await finishOne('failed');
      await deleteGrant(db(), grant.id);
      expect(sentTo(mails)).toEqual(['dana@example.net', 'noc@example.net']);
      expect(smtp.received.at(-1)?.data).toContain('fw-edge-01 failed');
      expect(readable(smtp.received.at(-1)?.data ?? '')).not.toContain('You get this because');

      // Every end: a run stopped while queued tells too.
      await db()
        .updateTable('launch_config')
        .set({ notify_json: JSON.stringify({ when: 'ended', to: ['dana'] }) })
        .where('id', '=', 'c-notify')
        .execute();
      const stopped = await launch('dana');
      await queue.cancel(stopped.id, 'dana');
      await notifier.idle();
      expect(sentTo(mails)).toEqual(['dana@example.net', 'noc@example.net', 'dana@example.net']);
      expect(smtp.received.at(-1)?.data).toContain('stopped');

      // AFS-232: a run ended by a rejection reads rejected, as its page says, not failed.
      const rejected = await launch('dana');
      const g = await gate(rejected.id);
      await db()
        .updateTable('run_gate')
        .set({ status: 'rejected', decided_by: 'omar', decided_at: new Date().toISOString() })
        .where('id', '=', g.id)
        .execute();
      let job = await queue.claim('w1');
      while (job && job.run.id !== rejected.id) job = await queue.claim('w1');
      if (!job) throw new Error('not claimed');
      await queue.finish(rejected.id, job.token, 'failed', 'Rejected by omar');
      await notifier.idle();
      const said = readable(smtp.received.at(-1)?.data ?? '');
      expect(said).toContain(`Run rejected: ${rejected.flow.name} #${rejected.number}`);
      expect(said).not.toContain('Run failed');
    });

    describe('when nobody a message is for can be told (AFS-572, AFS-571)', () => {
      let robot: string;
      let before: string | null;
      let ed: string;
      const failed = async (to: string[]) => {
        await db()
          .updateTable('launch_config')
          .set({ notify_json: JSON.stringify({ when: 'failed', to }) })
          .where('id', '=', 'c-notify')
          .execute();
        const run = await queue.enqueue(launchOf(project), {}, { id: robot, login: 'robot' }, 'U');
        await db().updateTable('run').set({ state: 'failed' }).where('id', '=', run.id).execute();
        notifier.runEnded(run.id);
        await notifier.idle();
        return listDeliveries(db(), { run: run.id });
      };
      beforeAll(async () => {
        before = (
          await db()
            .selectFrom('launch_config')
            .select('notify_json')
            .where('id', '=', 'c-notify')
            .executeTakeFirstOrThrow()
        ).notify_json;
        robot = (await createUser(db(), { login: 'robot', name: 'robot', service: true })).id;
        ed = (await createUser(db(), { login: 'ed2', name: 'Ed Ruiz', email: 'ed2@example.net' }))
          .id;
        await createGrant(db(), ids.workspace as string, { user: 'ed2', level: 'ro' }, 'dana');
      });
      afterAll(async () => {
        await db()
          .updateTable('launch_config')
          .set({ notify_json: before })
          .where('id', '=', 'c-notify')
          .execute();
        await db()
          .deleteFrom('user_account')
          .where('login', 'in', ['robot', 'ed2', 'nina'])
          .execute();
        await db().deleteFrom('user_group').where('name', '=', 'night-shift').execute();
      });

      it('the operators are told of a failed run, else the administrators, and why', async () => {
        expect(await failed(['ed2'])).toMatchObject([{ recipient: 'ed2' }]);
        await updateUser(db(), ed, { disabled: true });
        // Named twice (a schedule's owner who is on the operation's list), said once.
        expect(await failed(['ed2', 'ED2'])).toMatchObject([
          {
            recipient: 'dana',
            status: 'sent',
            why: 'You get this because nobody it was for can be told (ed2 is disabled), and you administer this server.',
          },
        ]);
        const nina = await createUser(db(), {
          login: 'nina',
          name: 'nina',
          email: 'nina@example.net',
        });
        await createGrant(
          db(),
          ids.workspace as string,
          { user: 'nina', level: 'operator' },
          'dana',
        );
        const shift = await createGroup(db(), { name: 'night-shift' });
        await setMembers(db(), shift.id, [ed]);
        await deleteUser(db(), ed);
        const [one, ...more] = await failed(['ed2', 'night-shift']);
        expect(more).toEqual([]);
        expect(one).toMatchObject({
          recipient: 'nina',
          why: 'You get this because nobody it was for can be told (ed2 no longer exists, night-shift has nobody in it who can be told), and you operate this flow.',
        });
        // One who can be told is enough: nobody else hears of it.
        expect(await failed(['ed2', 'omar'])).toMatchObject([
          { recipient: 'omar' },
          { recipient: 'omar' },
        ]);
        await deleteUser(db(), nina.id);
      });

      it('when nobody at all has an address, the log says that it was told to nobody', async () => {
        const mail = async (email: string | null) =>
          db()
            .updateTable('user_account')
            .set({ email })
            .where('id', '=', ids.dana as string)
            .execute();
        await mail(null);
        try {
          const [line, ...more] = await failed(['ed2']);
          expect(more).toEqual([]);
          expect(line).toMatchObject({
            recipient: 'nobody',
            status: 'failed',
            attempts: 0,
            lastError: expect.stringContaining('Told to nobody: ed2 no longer exists'),
          });
          expect(await retryNow(db(), line?.id as string)).toBe(false);
        } finally {
          await mail('dana@example.net');
        }
      });

      it('an approval whose approvers are gone is asked of the administrators, and its end told them', async () => {
        const run = await launch('omar');
        const g = await gate(run.id, { approvers: ['ed2', 'rita'], notify: ['omar'] });
        notifier.approvalWaiting(run.id, g.id);
        await notifier.idle();
        const told = await listDeliveries(db(), { run: run.id });
        expect(told.map((d) => `${d.recipient}: ${d.why ?? ''}`).sort()).toEqual([
          'dana: You get this as an administrator: nobody else can both decide it and be told (ed2 no longer exists, rita is disabled).',
          'omar: ',
          'omar: ',
        ]);
        await closeGates(db(), run.id, 'omar');
        notifier.approvalCancelled(run.id, g.id);
        await notifier.idle();
        expect(
          (await listDeliveries(db(), { run: run.id, event: 'approval.decided' })).map(
            (d) => d.recipient,
          ),
        ).toContain('dana');
      });

      it('the approval mails name the operation, not the flow alone (AFS-571)', async () => {
        const run = await queue.enqueue(
          launchOf(project),
          {},
          { id: ids.omar as string, login: 'omar' },
          'Monthly firewall rules',
        );
        const g = await gate(run.id, { notify: ['omar'] });
        const said = async () => {
          await notifier.idle();
          return (await db().selectFrom('notification').selectAll().execute())
            .filter((n) => n.run_id === run.id)
            .map((n) => JSON.stringify(n));
        };
        notifier.approvalWaiting(run.id, g.id);
        for (const n of await said()) expect(n).toContain('Operation: Monthly firewall rules.');
        const before = (await said()).length;
        expect(before).toBeGreaterThan(0);
        await closeGates(db(), run.id, 'omar');
        notifier.approvalCancelled(run.id, g.id);
        const all = await said();
        expect(all.length).toBeGreaterThan(before);
        for (const n of all) expect(n).toContain('Operation: Monthly firewall rules.');
      });

      it('an approval of an administrator who launched it, with nobody else: the launcher hears it', async () => {
        const run = await launch('dana');
        const g = await gate(run.id, { approvers: ['ed2'] });
        notifier.approvalWaiting(run.id, g.id);
        await notifier.idle();
        expect(await listDeliveries(db(), { run: run.id })).toMatchObject([
          { recipient: 'dana', why: expect.stringContaining('and it is yours') },
        ]);
      });

      it('a decision against the run of a program is not lost', async () => {
        const run = await queue.enqueue(launchOf(project), {}, { id: robot, login: 'robot' }, 'U');
        const g = await gate(run.id);
        await decideGate(db(), g.id, { status: 'timed out', by: 'the server' });
        notifier.approvalDecided(run.id, g.id);
        await notifier.idle();
        expect(await listDeliveries(db(), { run: run.id })).toMatchObject([
          { recipient: 'dana', why: expect.stringContaining('robot has no') },
        ]);
      });
    });

    it('every message of a check run says it was one, however it ended (AFS-571)', async () => {
      const told = async (mode: 'check' | 'real', state: 'succeeded' | 'failed' | 'cancelled') => {
        const { id } = await launch('dana');
        await db()
          .updateTable('run')
          .set({
            mode,
            state,
            outcome_counts_json: JSON.stringify([{ key: 'end:done', label: 'upgraded', count: 2 }]),
            // A debug run is told as the others are.
            step_json: JSON.stringify({ debug: true }),
          })
          .where('id', '=', id)
          .execute();
        notifier.runEnded(id);
        await notifier.idle();
        return readable(smtp.received.at(-1)?.data ?? '');
      };
      for (const [state, how] of [
        ['succeeded', 'went well'],
        ['failed', 'failed'],
        ['cancelled', 'stopped'],
      ] as const) {
        const mail = await told('check', state);
        expect(mail).toContain(`Check run ${how}:`);
        expect(mail).toContain('it shows what would change');
        expect(mail).toContain('Hosts, in the check only: 2 hosts: 2 upgraded.');
      }
      const real = await told('real', 'succeeded');
      expect(real).toContain('Run went well:');
      expect(real).toContain('Hosts: 2 hosts: 2 upgraded.');
      expect(real).not.toMatch(/check run/i);

      const lost = await launch('dana');
      await db().updateTable('run').set({ mode: 'check' }).where('id', '=', lost.id).execute();
      notifier.runOutOfContact(lost.id, 'worker-1', new Date().toISOString());
      await notifier.idle();
      expect(readable(smtp.received.at(-1)?.data ?? '')).toContain('Out of contact: check run');
    });

    it('the certificate: administrators are told at each step once, whatever restarts between', async () => {
      const info = (daysLeft: number): CertificateInfo => ({
        subject: 'CN=flows.example.net',
        issuer: 'CN=flows.example.net',
        names: ['flows.example.net'],
        notBefore: '2026-01-01T00:00:00.000Z',
        notAfter: '2026-12-03T00:00:00.000Z',
        daysLeft,
        selfSigned: true,
        fingerprint: `AB:CD:${name}`,
        chain: 0,
      });
      const mails = smtp.received.length;
      notifier.certificate(info(45));
      notifier.certificate(info(20));
      notifier.certificate(info(19));
      await notifier.idle();
      expect(sentTo(mails)).toEqual(['dana@example.net']);
      notifier.certificate(info(6));
      await notifier.idle();
      expect(sentTo(mails)).toEqual(['dana@example.net', 'dana@example.net']);
      expect(smtp.received.at(-1)?.data).toContain('expires in 6 days');
    });

    it('the outbox: one server takes a message; failures are tried again later, then given up on', async () => {
      const [id] = await enqueue(db(), { kind: 'test', message: MESSAGE }, [
        { channel: 'webhook', recipient: 'x', target: `${receiver.url}/busy` },
      ]);
      const t0 = new Date(Date.now() + 1000);
      const [first, second] = await Promise.all([takeDue(db(), 20, t0), takeDue(db(), 20, t0)]);
      const takers = [first, second].filter((t) => t?.some((x) => x.id === id));
      expect(takers.length).toBe(1);
      const taken = takers[0]?.find((x) => x.id === id) as { id: string; attempts: number };
      expect(await markFailed(db(), taken, 'HTTP 503', true, t0)).toBe('retry');
      const pending = (await listDeliveries(db(), { status: 'pending' })).find((d) => d.id === id);
      expect(Date.parse(pending?.nextAt ?? '') - t0.getTime()).toBe(60_000);
      expect(
        await markFailed(db(), { id: taken.id, attempts: MAX_ATTEMPTS }, 'HTTP 503', true, t0),
      ).toBe('failed');
      expect(await retryNow(db(), id as string)).toBe(true);
      expect((await listDeliveries(db(), { status: 'pending' })).some((d) => d.id === id)).toBe(
        true,
      );
      await db()
        .deleteFrom('notification')
        .where('id', '=', id as string)
        .execute();
    });

    it('the delivery log read page by page shows every message, also many of one moment', async () => {
      const at = new Date('2026-11-02T08:00:00Z');
      const to = Array.from({ length: 25 }, (_, i) => ({
        channel: 'email' as const,
        recipient: `p${i}`,
        target: `p${i}@example.net`,
      }));
      const ids = await enqueue(db(), { kind: 'test', message: MESSAGE }, to, at);
      const seen: string[] = [];
      let before: string | undefined = new Date(at.getTime() + 1).toISOString();
      for (let page = 0; before && page < 10; page++) {
        const got = await listDeliveries(db(), { before, limit: 10 });
        seen.push(...got.map((d) => d.id));
        const last = got.at(-1);
        before = got.length === 10 && last ? deliveryCursor(last) : undefined;
      }
      expect(seen.filter((id) => ids.includes(id)).sort()).toEqual([...ids].sort());
      expect(new Set(seen).size).toBe(seen.length);
      // A time alone still asks for what was made before it.
      const older = await listDeliveries(db(), { before: at.toISOString(), limit: 200 });
      expect(older.some((d) => ids.includes(d.id))).toBe(false);
      await db().deleteFrom('notification').where('id', 'in', ids).execute();
    });

    it("AFS-498: a receiver that hangs holds up its own messages and nobody else's", async () => {
      const got: string[] = [];
      let letGo = () => {};
      const hung = new Promise<void>((resolve) => {
        letGo = resolve;
      });
      const own = new Notifier(
        db(),
        [
          {
            kind: 'webhook',
            async send(target, message) {
              if (target.endsWith('/hangs')) await hung;
              got.push(`${new URL(target).pathname} ${message.subject}`);
              return { ok: true };
            },
          },
        ],
        log,
        { keepDays: 30 },
      );
      // A millisecond apart: two that fall due in the same one go out in either order.
      let due = Date.now() - 1000;
      const put = (path: string, subject: string) =>
        enqueue(
          db(),
          { kind: 'run.ended', message: { ...MESSAGE, subject } },
          [{ channel: 'webhook', recipient: 'x', target: `https://hooks.example.net${path}` }],
          new Date(due++),
        );
      await put('/hangs', '1');
      await put('/hangs', '2');
      await put('/quick', '1');
      await put('/quick', '2');
      void own.deliver();
      await expect.poll(() => got, { timeout: 3000 }).toEqual(['/quick 1', '/quick 2']);
      // One told of later, while the first still hangs, goes out too; so does a test.
      await put('/later', '1');
      void own.deliver();
      await expect.poll(() => got.at(-1), { timeout: 3000 }).toBe('/later 1');
      expect((await own.test('webhook', 'https://hooks.example.net/tried', 'dana'))?.status).toBe(
        'sent',
      );
      got.length = 0;
      // What waits behind the hanging one is not taken yet: it would fall due again and go twice.
      const waiting = (await listDeliveries(db(), { status: 'pending' })).filter((d) =>
        d.target.startsWith('https://hooks.example.net'),
      );
      expect(waiting.map((d) => `${d.subject}: ${d.attempts}`).sort()).toEqual(['1: 1', '2: 0']);
      letGo();
      await own.idle();
      expect(got).toEqual(['/hangs 1', '/hangs 2']);
      await own.stop();
    });

    describe('over HTTP', () => {
      let admin: string;
      let member: string;
      let adminToken: string;
      beforeAll(async () => {
        const signIn = async (login: string) => {
          const reply = await app.inject({
            method: 'POST',
            url: '/api/v2/session',
            payload: { login, password: PASSWORD },
          });
          return (
            /afs_session=[^;]*/.exec([reply.headers['set-cookie']].flat().join(';'))?.[0] ?? ''
          );
        };
        admin = await signIn('dana');
        member = await signIn('omar');
        adminToken = (await createToken(db(), ids.dana as string, { name: 't' })).token;
      });

      it('administrators only: the settings never show the password; changing them needs a session', async () => {
        expect(
          (await app.inject({ url: '/api/v2/notifications', headers: { cookie: member } }))
            .statusCode,
        ).toBe(403);
        const set = await app.inject({
          method: 'PUT',
          url: '/api/v2/notifications/smtp',
          headers: { cookie: admin },
          payload: {
            host: '127.0.0.1',
            port: smtp.port,
            security: 'none',
            user: 'relay',
            password: 'relay-password-2',
            from: 'flows@example.net',
          },
        });
        expect(set.statusCode).toBe(200);
        expect(set.json().smtp).toMatchObject({ host: '127.0.0.1', hasPassword: true });
        expect(set.body).not.toContain('relay-password');
        const entry = (await listAudit(db(), { action: 'notification' })).entries[0];
        expect(entry?.action).toBe('notification.smtp-set');
        expect(JSON.stringify(entry)).not.toContain('relay-password');
        expect(
          (
            await app.inject({
              method: 'PUT',
              url: '/api/v2/notifications/smtp',
              headers: { authorization: `Bearer ${adminToken}` },
              payload: { host: 'mail.example.net', from: 'flows@example.net' },
            })
          ).statusCode,
        ).toBe(403);
        const bad = await app.inject({
          method: 'PUT',
          url: '/api/v2/notifications/smtp',
          headers: { cookie: admin },
          payload: { host: 'mail.example.net', from: 'not an address' },
        });
        expect(bad.json()).toMatchObject({ error: 'invalid', field: 'from' });
      });

      it('anyone changes their own email address; a webhook only an administrator; not with a token', async () => {
        const mine = await app.inject({
          method: 'PATCH',
          url: '/api/v2/session',
          headers: { cookie: member },
          payload: { email: 'omar.haddad@example.net' },
        });
        expect(mine.json()).toMatchObject({ login: 'omar', email: 'omar.haddad@example.net' });
        const hook = await app.inject({
          method: 'PATCH',
          url: '/api/v2/session',
          headers: { cookie: member },
          payload: { webhookUrl: 'https://hooks.example.net/mine' },
        });
        expect(hook.statusCode).toBe(403);
        expect(
          (
            await app.inject({
              method: 'PATCH',
              url: '/api/v2/session',
              headers: { authorization: `Bearer ${adminToken}` },
              payload: { email: 'elsewhere@example.net' },
            })
          ).statusCode,
        ).toBe(403);
        expect(
          (
            await app.inject({
              method: 'PATCH',
              url: '/api/v2/session',
              headers: { cookie: member },
              payload: { email: 'not an address' },
            })
          ).statusCode,
        ).toBe(400);
        const admins = await app.inject({
          method: 'PATCH',
          url: '/api/v2/session',
          headers: { cookie: admin },
          payload: { webhookUrl: `${receiver.url}/ok/dana-secret` },
        });
        expect(admins.json().webhookUrl).toBe(`${receiver.url}/ok/dana-secret`);
        // Entries of one millisecond have no order between them: the administrator's, by actor.
        const entry = (await listAudit(db(), { action: 'user.profile-change' })).entries.find(
          (e) => e.actor?.login === 'dana' && e.result === 'ok',
        );
        expect(entry?.detail).toMatchObject({ changed: ['webhookUrl'] });
        expect(JSON.stringify(entry)).not.toContain('dana-secret');
        // Put back as the other tests expect.
        await app.inject({
          method: 'PATCH',
          url: '/api/v2/session',
          headers: { cookie: member },
          payload: { email: 'omar@example.net' },
        });
        await app.inject({
          method: 'PATCH',
          url: '/api/v2/session',
          headers: { cookie: admin },
          payload: { webhookUrl: null },
        });
      });

      it('a webhook key is shown once; a test goes out at once and says how it went', async () => {
        const made = await app.inject({
          method: 'POST',
          url: '/api/v2/notifications/webhook-key',
          headers: { cookie: admin },
        });
        expect(made.statusCode).toBe(201);
        const shared = made.json().key as string;
        expect(shared).toMatch(/^afs_whk_/);
        const settings = await app.inject({
          url: '/api/v2/notifications/settings',
          headers: { cookie: admin },
        });
        expect(settings.json()).toMatchObject({ webhookKey: true });
        expect(settings.body).not.toContain(shared);

        const calls = receiver.got.length;
        const test = await app.inject({
          method: 'POST',
          url: '/api/v2/notifications/test',
          headers: { cookie: admin },
          payload: { channel: 'webhook', to: `${receiver.url}/ok/test-secret` },
        });
        expect(test.json()).toMatchObject({ status: 'sent', event: 'test' });
        // The log shows the address without its path: it can be the webhook's secret.
        expect(test.json().target).toBe(`${receiver.url}/…`);
        const hit = receiver.got[calls];
        const expected = createHmac('sha256', shared)
          .update(`${hit?.headers['x-afs-timestamp']}.${hit?.body}`)
          .digest('hex');
        expect(hit?.headers['x-afs-signature']).toBe(`sha256=${expected}`);

        // To the administrator's own address when none is given.
        const mails = smtp.received.length;
        const mine = await app.inject({
          method: 'POST',
          url: '/api/v2/notifications/test',
          headers: { cookie: admin },
          payload: { channel: 'email' },
        });
        expect(mine.json()).toMatchObject({ status: 'sent', target: 'dana@example.net' });
        expect(sentTo(mails)).toEqual(['dana@example.net']);

        const log = await app.inject({
          url: '/api/v2/notifications?event=test',
          headers: { cookie: admin },
        });
        expect(log.json().length).toBeGreaterThanOrEqual(2);
        expect(log.body).not.toContain('test-secret');
      });
    });

    it('a new master key seals again what was sealed: the relay password, runs, the webhook key', async () => {
      const run = await launch('dana', { api_password: 'hunter2-sealed' });
      const next = keyOf();
      const before = await webhookKey(db(), key);
      await rotate(db(), key, next);
      expect((await smtpForSending(db(), next))?.password).toBe('relay-password-2');
      expect(await webhookKey(db(), next)).toBe(before);
      const again = await new RunQueue(db(), database.kind, next).relaunch(run.id, {
        id: ids.dana as string,
        login: 'dana',
      });
      expect(again?.state).toBe('queued');
      await rotate(db(), next, key);
    });
  });
}
