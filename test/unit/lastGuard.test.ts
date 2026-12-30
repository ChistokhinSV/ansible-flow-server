// AFS-568: errors of streams, sockets and processes that nobody listened to ended the server and
// every run on it. Each place found is tried here (Vitest fails a run with an unhandled error), and
// the guard for the ones nobody has found yet.
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import Fastify, { type FastifyRequest } from 'fastify';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { watchStream } from '../../src/server/api/streams';
import { type Ending, lastGuard } from '../../src/server/lastGuard';
import { Git, GitError } from '../../src/server/projects/git';
import { sendUdp } from '../../src/server/stream/syslog';

const root = mkdtempSync(join(tmpdir(), 'afs-guard-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('the last guard', () => {
  const setUp = (stop: () => Promise<unknown> | undefined, withinMs = 1000) => {
    const proc = Object.assign(new EventEmitter(), { exit: vi.fn() });
    const log = { fatal: vi.fn(), error: vi.fn() };
    lastGuard(proc as unknown as Ending, log as never, 'server', stop, withinMs);
    return { proc, log };
  };

  it('says the error, stops in order once, and ends as failed', async () => {
    let stopped = () => {};
    const stop = vi.fn(() => new Promise<void>((done) => (stopped = done)));
    const { proc, log } = setUp(stop);
    const e = new Error('nobody listened');
    proc.emit('uncaughtException', e);
    proc.emit('uncaughtException', new Error('and another'));
    expect(log.fatal).toHaveBeenCalledTimes(1);
    expect(log.fatal.mock.calls[0]?.[0]).toEqual({ err: e });
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(proc.exit).not.toHaveBeenCalled();
    stopped();
    await vi.waitFor(() => expect(proc.exit).toHaveBeenCalledWith(1));
  });

  it('ends all the same when stopping hangs or fails, or there is nothing to stop', async () => {
    const hangs = setUp(() => new Promise(() => undefined), 20);
    hangs.proc.emit('uncaughtException', new Error('x'));
    await vi.waitFor(() => expect(hangs.proc.exit).toHaveBeenCalledWith(1));
    const fails = setUp(() => Promise.reject(new Error('no')));
    fails.proc.emit('uncaughtException', new Error('x'));
    await vi.waitFor(() => expect(fails.proc.exit).toHaveBeenCalledWith(1));
    const early = setUp(() => undefined);
    early.proc.emit('uncaughtException', new Error('x'));
    expect(early.proc.exit).toHaveBeenCalledWith(1);
  });
});

describe('errors that somebody listens to now', () => {
  const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  const made = async () => {
    if ((await git.branches('p1').catch(() => [])).length) return git.resolve('p1', 'main');
    await git.ensure('p1', 'main');
    return git.commitFirst('p1', 'main', new Map([['a.txt', { bytes: Buffer.from('a\n') }]]), {
      author: { name: 'Dana Whitfield', email: 'dana@example.com' },
      message: 'Start',
    });
  };

  it('a snapshot of a commit that is not there fails, and is not an empty archive', async () => {
    const commit = await made();
    expect((await text(git.archive('p1', commit) as never)).length).toBeGreaterThan(20);
    await expect(text(git.archive('p1', 'b'.repeat(40)) as never)).rejects.toThrow(GitError);
    // Over HTTP the worker must not get a whole answer either: it would keep it for the commit.
    const app = Fastify();
    app.get('/snapshot', (_request, reply) => reply.send(git.archive('p1', 'b'.repeat(40))));
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    const got = await fetch(`${url}/snapshot`).then(
      async (r) =>
        r.ok &&
        (await r.arrayBuffer().then(
          () => true,
          () => false,
        )),
      () => false,
    );
    expect(got).toBe(false);
    await app.close();
  });

  it('a git that cannot be started is an error of the snapshot', async () => {
    const commit = await made();
    const path = process.env.PATH;
    try {
      process.env.PATH = join(root, 'nowhere');
      await expect(text(git.archive('p1', commit) as never)).rejects.toThrow(
        /Git could not be started/,
      );
    } finally {
      process.env.PATH = path;
    }
    expect(execFileSync('git', ['--version']).length).toBeGreaterThan(0);
  });

  it('something written on an event stream after its end', async () => {
    const server = createServer((_request, raw) => {
      watchStream({} as never, {} as FastifyRequest, raw, async () => true);
      raw.writeHead(200, { 'content-type': 'text/event-stream' });
      raw.write('data: 1\n\n');
      raw.end();
      raw.write('data: 2\n\n');
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe('data: 1\n\n');
    await new Promise((done) => server.close(done));
  });

  it('a UDP receiver at an address this machine cannot send from', async () => {
    const dgram = await import('node:dgram');
    const failing = vi.spyOn(dgram.default.Socket.prototype, 'send').mockImplementation(function (
      this: EventEmitter,
    ) {
      process.nextTick(() => this.emit('error', new Error('bind EAFNOSUPPORT')));
    } as never);
    try {
      await expect(
        sendUdp({ host: '2001:db8::1', port: 514, transport: 'udp' } as never, ['x']),
      ).rejects.toThrow('EAFNOSUPPORT');
    } finally {
      failing.mockRestore();
    }
  });
});
