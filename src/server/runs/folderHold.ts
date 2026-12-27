// AFS-477: whether another server (or worker) runs on this data folder now. As it starts, a server
// removes the containers and run folders "a stopped server left"; beside a server that still runs
// on the same folder they are that one's, with runs in the middle of a change. A socket in the
// folder tells: it answers as long as the process that made it lives, also from another container
// on the same volume, and stops with it however it ends. A file with a time in it would read as
// left while a busy server does not get to write it.
// AFS-521: `restore` takes the hold too, so it never changes the data under a running server.
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { connect, createServer, type Server } from 'node:net';
import { join, resolve } from 'node:path';

const NAME = 'server.sock';
const ASK_MS = 3_000;

function addressOf(dir: string): string {
  if (process.platform !== 'win32') return join(dir, NAME);
  const real = realpathSync(resolve(dir)).toLowerCase();
  return `\\\\.\\pipe\\afs-${createHash('sha256').update(real).digest('hex').slice(0, 24)}`;
}

const codeOf = (e: unknown) => (e as NodeJS.ErrnoException).code ?? (e as Error).message;

export class FolderHold {
  private server?: Server;

  constructor(private readonly dir: string) {}

  /**
   * Holds the folder for this process. `taken`: another one that still runs holds it. `unknown`,
   * with why: the file system has no sockets, or its path is too long for one.
   */
  async take(): Promise<{ state: 'held' | 'taken' } | { state: 'unknown'; why: string }> {
    if (this.server) return { state: 'held' };
    const address = addressOf(this.dir);
    // Again once a socket that nobody answers any more is out of the way.
    for (let i = 0; i < 3; i++) {
      const refused = await this.listen(address);
      if (!refused) return { state: 'held' };
      if (refused !== 'EADDRINUSE') return { state: 'unknown', why: refused };
      const answer = await ask(address);
      if (answer === 'yes') return { state: 'taken' };
      if (answer !== 'ECONNREFUSED' && answer !== 'ENOENT')
        return { state: 'unknown', why: answer };
      await rm(address, { force: true }).catch(() => undefined);
    }
    return { state: 'unknown', why: 'EADDRINUSE' };
  }

  private listen(address: string): Promise<string | undefined> {
    return new Promise((done) => {
      const server = createServer((socket) => socket.destroy());
      server.once('error', (e) => done(codeOf(e)));
      server.listen(address, () => {
        server.on('error', () => undefined);
        // It keeps no process alive by itself.
        server.unref();
        this.server = server;
        done(undefined);
      });
    });
  }

  async release(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (server) await new Promise<void>((done) => server.close(() => done()));
  }
}

/** `yes` when a process answers at the socket, else why not. One that is slow to answer lives. */
function ask(address: string): Promise<string> {
  return new Promise((done) => {
    const socket = connect(address);
    const say = (answer: string) => {
      clearTimeout(timer);
      socket.destroy();
      done(answer);
    };
    const timer = setTimeout(() => say('yes'), ASK_MS);
    socket.once('connect', () => say('yes'));
    socket.once('error', (e) => say(codeOf(e)));
  });
}
