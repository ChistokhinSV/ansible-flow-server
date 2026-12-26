// AFS-464: a container engine played by the test: it keeps one container's output and state, and
// its connection can be cut, silent or restarted.
import type { EngineCli, EngineProcess } from '../../../src/server/runs/container';

const EOF = 'error during connect: unexpected EOF\n';

export class FakeEngine implements EngineCli {
  status: 'none' | 'created' | 'running' | 'exited' = 'none';
  exitCode = 0;
  away = false;
  readsLogs = true;
  asked: string[] = [];
  ran: string[] = [];
  private kept: { to: 'out' | 'err'; text: string }[] = [];
  private wires = new Set<{
    on: { out(c: Buffer): void; err(c: Buffer): void };
    end: (code: number | undefined) => void;
  }>();

  start(args: string[], on: { out(c: Buffer): void; err(c: Buffer): void }): EngineProcess {
    let end: (code: number | undefined) => void = () => undefined;
    const wire = { on, end: (code: number | undefined) => end(code) };
    const exit = new Promise<number | undefined>((resolve) => {
      end = (code) => {
        this.wires.delete(wire);
        resolve(code);
      };
    });
    if (args[0] === 'run') {
      this.ran = args;
      this.wires.add(wire);
    } else {
      this.asked.push(args.join(' '));
      setImmediate(() => {
        if (this.away || !this.readsLogs) {
          on.err(Buffer.from('cannot read\n'));
          return end(1);
        }
        for (const k of this.kept) on[k.to](Buffer.from(k.text));
        if (args.includes('--follow') && this.status === 'running') this.wires.add(wire);
        else end(0);
      });
    }
    return { exit, kill: () => wire.end(undefined) };
  }

  async ask(args: string[]): Promise<string> {
    this.asked.push(args.join(' '));
    if (this.away) throw new Error('Cannot connect to the Docker daemon');
    if (args[0] === 'ps') return this.status === 'none' ? '' : 'c0ffee';
    // What a start asks of the containers it finds: whose each is (AFS-477).
    if (args[0] === 'inspect' && args[2]?.includes('"mounts"'))
      return args
        .slice(3)
        .map((id) => JSON.stringify({ id, labels: {}, mounts: [] }))
        .join('\n');
    if (args[0] === 'inspect')
      return JSON.stringify({ Status: this.status, ExitCode: this.exitCode });
    if (args[0] === 'rm') this.gone();
    return '';
  }

  private gone() {
    this.status = 'none';
    for (const w of [...this.wires]) w.end(137);
  }
  /** The container prints; `unheard`: with nobody on the wire. */
  print(text: string, to: 'out' | 'err' = 'out') {
    this.kept.push({ to, text });
    for (const w of this.wires) w.on[to](Buffer.from(text));
  }
  /** The connection to the engine breaks: the clients end, the container goes on. */
  cut(code: number | undefined = 125, words = EOF) {
    for (const w of [...this.wires]) {
      if (code !== undefined) w.on.err(Buffer.from(words));
      w.end(code);
    }
  }
  exits(code: number) {
    this.status = 'exited';
    this.exitCode = code;
    for (const w of [...this.wires]) w.end(code);
  }
}
