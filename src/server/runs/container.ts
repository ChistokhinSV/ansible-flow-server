// AFS-464: a run's container, followed to its real end. The `docker run` client is only a wire to
// the engine: a restarted Docker service, a dropped socket or a killed client ends the wire while
// Ansible goes on changing devices in the container. So the client's end is never taken for the
// run's: the engine is asked for the container (by a label of this run alone), its output is joined
// where it broke off, and the exit code is the container's own. While the engine does not answer
// nothing is concluded: the run goes on being held, which keeps other runs off its devices.
import { execFile, spawn } from 'node:child_process';
import { createHash, type Hash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { ProcessSpec } from '@ansible-flow/core/run/command';
import { type Execution, endTree } from '@ansible-flow/node/run/exec';

/** A client of the engine that was started, and what it says as it comes. */
export interface EngineProcess {
  /** The exit code; undefined when it was killed; 'missing' when the program is not there. */
  exit: Promise<number | undefined | 'missing'>;
  kill(): void;
}

/** The engine's command line; tests give one of their own. */
export interface EngineCli {
  start(
    args: string[],
    on: { out(chunk: Buffer): void; err(chunk: Buffer): void },
    /** The run's own client: its environment, folder and input. */
    spec?: { env: Record<string, string>; cwd?: string; input?: string[]; temp?: string },
  ): EngineProcess;
  /** A short command's output; rejects when it fails. */
  ask(args: string[]): Promise<string>;
}

export const engineCli = (command: string): EngineCli => ({
  start(args, on, spec) {
    // A group of its own, so a stop ends all it started (as the designer's startProcess does).
    const group = process.platform !== 'win32';
    const child = spawn(command, args, {
      cwd: spec?.cwd,
      env: { ...process.env, ...spec?.env },
      stdio: [spec?.input?.length ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: group,
    });
    if (spec?.input?.length && child.stdin) {
      child.stdin.on('error', () => undefined);
      for (const name of spec.input)
        child.stdin.write(`${Buffer.from(spec.env[name] ?? '', 'utf8').toString('base64')}\n`);
      child.stdin.end();
    }
    child.stdout?.on('data', on.out);
    child.stderr?.on('data', on.err);
    return {
      exit: new Promise((resolve) => {
        child.on('error', (e) => {
          on.err(Buffer.from(`${e.message}\n`));
          resolve('missing');
        });
        child.on('close', (code) => resolve(code ?? undefined));
      }),
      kill() {
        if (child.pid) void endTree(child.pid, { group, temp: spec?.temp });
        else child.kill();
      },
    };
  },
  ask: (args) =>
    new Promise((resolve, reject) =>
      execFile(
        command,
        args,
        { timeout: 15_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout, stderr) =>
          error
            ? reject(new Error(String(stderr).trim().split('\n').pop() || error.message))
            : resolve(stdout.trim()),
      ),
    ),
});

export interface OutputOptions {
  env: Record<string, string>;
  timeoutMs: number;
  maxBytes: number;
  /** Removes the container, running or not. */
  remove(): Promise<unknown>;
  /** The waits between tries to remove it (tests). */
  waits?: number[];
}

/**
 * What a short container (`docker run --rm`) prints; rejects with its error output when it fails,
 * takes too long or prints too much. Ending the client does not end the container: what runs in it
 * is its process 1, which a signal that it does not handle does not end, and the client waits for
 * it. So the client is killed and the engine removes the container, before this settles.
 */
export function containerOutput(command: string, args: string[], o: OutputOptions) {
  return new Promise<string>((resolve, reject) => {
    execFile(
      command,
      args,
      {
        env: { ...process.env, ...o.env },
        maxBuffer: o.maxBytes,
        timeout: o.timeoutMs,
        killSignal: 'SIGKILL',
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (!err) return resolve(String(stdout));
        const over = (err as { code?: unknown }).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        const why = over
          ? `The answer is larger than ${Math.floor(o.maxBytes / 1024 / 1024)} MiB`
          : err.killed
            ? `The read took longer than ${Math.round(o.timeoutMs / 60_000)} minutes and was stopped`
            : undefined;
        const said = [why, String(stderr).trim()].filter(Boolean).join('\n') || err.message;
        void removed(o).then((left) =>
          reject(new Error(left ? `${said}\nIts container could not be removed: ${left}` : said)),
        );
      },
    );
  });
}

/** Removes a container that may be gone already; why not, when the engine could not. */
async function removed({ remove, waits = [1_000, 5_000] }: OutputOptions) {
  for (let i = 0; ; i++) {
    try {
      await remove();
      return undefined;
    } catch (e) {
      const why = (e as Error).message.trim().split('\n').at(-1) ?? '';
      if (/no such container|no container with/i.test(why)) return undefined;
      if (waits[i] === undefined) return why;
      await new Promise((r) => setTimeout(r, waits[i]));
    }
  }
}

/** The places kept where one stream of the output may be joined again. */
const MARKS = 200;

/**
 * One stream (standard output or error) as it was shown, line by line, with marks at the ends of
 * its last lines: how many bytes came before, and their hash. The engine's own copy of the output
 * is joined at the last mark it agrees with: the wire's own last words ("unexpected EOF") are in
 * no copy, so the newest mark may not be one of the container's.
 */
class Stream {
  private hash: Hash = createHash('sha256');
  private bytes = 0;
  private marks = [{ bytes: 0, hash: this.hash.copy().digest('hex') }];
  /** What came after the last whole line. */
  private rest: Buffer = Buffer.alloc(0);
  /** Bytes of a followed copy still to pass over: shown already. */
  private skip = 0;

  constructor(
    private readonly line: (text: string) => void,
    /**
     * The wire writes here too (standard error): when nothing shown is in the copy, only its words
     * were shown, and the copy joins at its start.
     */
    private readonly wire: boolean,
  ) {}

  feed(chunk: Buffer): void {
    let data = chunk;
    if (this.skip) {
      const passed = Math.min(this.skip, data.length);
      this.skip -= passed;
      data = data.subarray(passed);
    }
    data = this.rest.length ? Buffer.concat([this.rest, data]) : data;
    let at = 0;
    for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, at)) {
      const whole = data.subarray(at, end + 1);
      at = end + 1;
      this.hash.update(whole);
      this.bytes += whole.length;
      this.marks.push({ bytes: this.bytes, hash: this.hash.copy().digest('hex') });
      if (this.marks.length > MARKS) this.marks.shift();
      this.say(whole);
    }
    this.rest = Buffer.from(data.subarray(at));
  }

  /** The end of the stream: a last line without its end is shown too. */
  end(): void {
    if (this.rest.length) this.say(this.rest);
    this.rest = Buffer.alloc(0);
  }

  private say(bytes: Buffer): void {
    const text = new StringDecoder('utf8').end(bytes).replace(/\r?\n$/, '');
    if (text.trim()) this.line(text);
  }

  /** Whether `copy` (the stream from its start) goes on from what was shown, and from where. */
  private joinAt(copy: Buffer): number | undefined {
    for (const mark of [...this.marks].reverse())
      if (
        mark.bytes <= copy.length &&
        (mark.bytes > 0 || this.wire || this.marks.length === 1) &&
        createHash('sha256').update(copy.subarray(0, mark.bytes)).digest('hex') === mark.hash
      )
        return mark.bytes;
    return undefined;
  }

  /**
   * Shows what `copy` has beyond what was shown. False: it does not join, and all of it is shown
   * (`only`: nothing of it).
   */
  join(copy: Buffer, only = false): boolean {
    const at = this.joinAt(copy);
    if (at === undefined && only) return false;
    this.rest = Buffer.alloc(0);
    this.skip = 0;
    this.hash = createHash('sha256').update(copy.subarray(0, at ?? 0));
    this.bytes = at ?? 0;
    this.marks = [{ bytes: this.bytes, hash: this.hash.copy().digest('hex') }];
    this.feed(copy.subarray(at ?? 0));
    return at !== undefined;
  }

  /** The copy is followed from its start: what was shown of it is passed over. */
  follow(): void {
    this.rest = Buffer.alloc(0);
    this.skip = this.bytes;
  }
}

export interface FollowOptions {
  /** This run's alone: finds its container whatever its name or the engine's memory of it. */
  label: string;
  /** Since when the engine has not answered, and its words; null: it answers again. */
  engine?(away: { since: string; why: string } | null): void;
  /** Tests: the engine, and the waits between asking it. */
  cli?: EngineCli;
  waits?: number[];
}

export interface Following extends Execution {
  /**
   * The server stops while the engine is away: the container is left as it is, `exit` settles, and
   * nothing may be said of the run's end (`left`). The next start removes the container.
   */
  leave(): void;
  readonly left: boolean;
  /**
   * The engine broke off before it started the container, and shows now that it never did: nothing
   * ran. False when that is not certain, and when the container did not start for a reason of its
   * own (no such image, a bad mount).
   */
  readonly notStarted: boolean;
}

/** The client's words when no connection was made: what it asked never got to the engine. */
const NO_ENGINE = /cannot connect to (?:the docker daemon|podman)|unable to connect to podman/i;
const HELP = /^(?:See|Run) '(?:docker|podman) run --help'/;

const WAITS = [1_000, 2_000, 5_000, 10_000];
/** A larger copy of the output is not read again (the run keeps 20 MB of it). */
const MAX_COPY = 128 * 1024 * 1024;
/** The states of a container whose command has not begun. */
const NOT_STARTED = new Set(['created', 'configured', 'initialized']);
const ENDED = new Set(['exited', 'stopped', 'dead']);

/**
 * Runs `spec` (a `docker run`) and follows its container to its end, whatever happens to the client
 * or the engine in between. In place of the designer's startProcess, with the same result.
 */
export function followContainer(
  spec: ProcessSpec,
  env: Record<string, string>,
  log: (line: string) => void,
  options: FollowOptions,
): Following {
  const cli = options.cli ?? engineCli(spec.command);
  const waits = options.waits ?? WAITS;
  const out = new Stream(log, false);
  const err = new Stream(log, true);
  let ending = false;
  let left = false;
  let notStarted = false;
  /** The engine was out of reach as the client ended. */
  let broke = false;
  /** What the client said by itself, when that is all there is (kept short). */
  let words = '';
  let printed = false;
  let wake: (() => void) | undefined;
  let following: EngineProcess | undefined;

  // Without --rm: the engine would throw the container away with its exit code and its output while
  // nobody listens. It is removed here once both are known.
  const at = spec.args.indexOf('run');
  const contained = at >= 0;
  const args = !contained
    ? spec.args
    : [
        ...spec.args.slice(0, at + 1),
        '--label',
        options.label,
        ...spec.args.slice(at + 1).filter((a, i, all) => a !== '--rm' || all.indexOf(a) !== i),
      ];
  const client = cli.start(
    args,
    {
      out: (c) => {
        printed = true;
        out.feed(c);
      },
      err: (c) => {
        if (words.length < 4_000) words += c.toString();
        err.feed(c);
      },
    },
    { env, cwd: spec.cwd, input: spec.input, temp: spec.temp },
  );

  /** The client got no word to the engine, and nothing else was printed. */
  const neverAsked = () => {
    const lines = words
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !HELP.test(l));
    return !printed && lines.length > 0 && lines.every((l) => NO_ENGINE.test(l));
  };

  let away: string | undefined;
  let tries = 0;
  const noAnswer = async (e: unknown) => {
    broke = true;
    if (!away) {
      away = new Date().toISOString();
      const why = e instanceof Error ? e.message : 'no answer';
      log(
        `The container engine does not answer (${why}): Ansible may still be running and changing devices. The run is held until the engine says how it ended`,
      );
      options.engine?.({ since: away, why });
    }
    await pause();
  };
  const answers = () => {
    if (away) {
      log('The container engine answers again');
      options.engine?.(null);
    }
    away = undefined;
    tries = 0;
  };
  const pause = () =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, waits[Math.min(tries++, waits.length - 1)]);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  const remove = (ids: string[]) => cli.ask(['rm', '-f', '-v', ...ids]);

  let unread = false;
  /** Shows what the engine kept of the output beyond what was shown. */
  const catchUp = async (id: string, quiet: boolean) => {
    const kept = { out: [] as Buffer[], err: [] as Buffer[], size: 0 };
    const take = (to: Buffer[]) => (c: Buffer) => {
      kept.size += c.length;
      if (kept.size <= MAX_COPY) to.push(c);
    };
    const got = await cli.start(['logs', id], { out: take(kept.out), err: take(kept.err) }).exit;
    if (got !== 0 || kept.size > MAX_COPY) {
      // Whether the engine is away is asked next; if it is not, it keeps no output that can be read.
      await cli.ask(['ps', '-q']);
      if (!unread && !quiet)
        log("What Ansible printed since cannot be read from the engine: see the run's steps");
      unread = true;
      return false;
    }
    const joined = [
      out.join(Buffer.concat(kept.out), quiet),
      err.join(Buffer.concat(kept.err), quiet),
    ];
    if (joined.includes(false) && !quiet)
      log('The output above may repeat lines or miss some: the engine kept only a part of it');
    return true;
  };

  /** What became of the container once the client ended with `code`. */
  const settle = async (code: number | undefined): Promise<number | undefined> => {
    let seen = false;
    let said = false;
    for (;;) {
      if (left) return undefined;
      try {
        const ids = (
          await cli.ask(['ps', '-aq', '--no-trunc', '--filter', `label=${options.label}`])
        )
          .split(/\s+/)
          .filter(Boolean);
        if (!ids.length) {
          answers();
          // Never made (the client says why), or removed: by this run's stop, or by someone. That it
          // was never made is certain only when the client could not ask for it.
          notStarted = !seen && !ending && neverAsked();
          return seen ? 137 : code;
        }
        const id = ids[0] as string;
        const state = JSON.parse(await cli.ask(['inspect', '--format', '{{json .State}}', id])) as {
          Status?: string;
          ExitCode?: number;
        };
        const status = state.Status ?? '';
        if (NOT_STARTED.has(status)) {
          answers();
          await remove(ids);
          notStarted = !ending && (broke || neverAsked());
          return code || 125;
        }
        seen = true;
        if (ENDED.has(status)) {
          const exit = state.ExitCode ?? 137;
          // The client saw the same end: it showed all of it, unless it broke off just before.
          await catchUp(id, !said && exit === code);
          answers();
          await remove(ids).catch(() => undefined);
          return exit;
        }
        if (ending) {
          // Asked again until the engine shows no container: a stop that did not arrive is no stop.
          await remove(ids);
          continue;
        }
        answers();
        if (!said)
          log(
            'The connection to the container broke off, Ansible goes on in it: following it again',
          );
        said = true;
        if (await catchUp(id, false)) {
          out.follow();
          err.follow();
          following = cli.start(['logs', '--follow', id], {
            out: (c) => out.feed(c),
            err: (c) => err.feed(c),
          });
          if (ending || left) following.kill();
          await following.exit;
          following = undefined;
        }
        // Removing, or a follow that ended at once: not asked in a tight loop.
        await pause();
      } catch (e) {
        // A container that went between two questions is no engine that is away.
        const there = await cli.ask(['ps', '-q']).then(
          () => true,
          () => false,
        );
        if (there) await pause();
        else await noAnswer(e);
      }
    }
  };

  const exit = client.exit
    .then(async (code) => {
      if (code === 'missing') return undefined;
      // A command that is no container ends with its process.
      if (!contained) return code;
      // Only the container's own success gives 0; every other end is asked about.
      if (code === 0 && !ending) {
        void cli
          .ask(['ps', '-aq', '--no-trunc', '--filter', `label=${options.label}`])
          .then((ids) => (ids ? remove(ids.split(/\s+/)) : undefined))
          .catch(() => undefined);
        return 0;
      }
      return await settle(code);
    })
    .finally(() => {
      out.end();
      err.end();
      if (away && !left) options.engine?.(null);
    });
  return {
    exit,
    terminate() {
      ending = true;
      client.kill();
      following?.kill();
      wake?.();
    },
    leave() {
      left = true;
      client.kill();
      following?.kill();
      wake?.();
    },
    get left() {
      return left;
    },
    get notStarted() {
      return notStarted;
    },
  };
}
