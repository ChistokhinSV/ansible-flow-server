// AFS-479: the file a run's output is kept in, on a disk that may fill up while it is written. A
// stream whose error nobody hears ends the process, and with it every run going on this server; so
// what cannot be written is left out, said once in the log, and marked in the file once it takes
// lines again.
import { createWriteStream, type WriteStream } from 'node:fs';

/** How long a file that failed is left alone before it is tried again. */
const AGAIN_MS = 5_000;

const why = (e: NodeJS.ErrnoException) =>
  e.code === 'ENOSPC' ? 'the disk of the data folder is full' : (e.code ?? e.message);

export class OutputFile {
  private out?: WriteStream;
  private failed?: string;
  private failedAt = 0;

  constructor(
    private readonly file: string,
    private readonly options: {
      flags?: string;
      mode?: number;
      onFailed?: (e: Error) => void;
      againMs?: number;
      /** Tests: a file that cannot be written. */
      open?: typeof createWriteStream;
    } = {},
  ) {
    this.open(options.flags ?? 'a');
  }

  private open(flags: string): WriteStream {
    const { mode = 0o600, open = createWriteStream } = this.options;
    const out = open(this.file, { flags, mode });
    this.out = out;
    out.on('error', (e: NodeJS.ErrnoException) => {
      if (this.out !== out) return;
      this.out = undefined;
      this.failedAt = Date.now();
      const first = !this.failed;
      this.failed = why(e);
      if (first) this.options.onFailed?.(e);
    });
    return out;
  }

  write(text: string): void {
    if (!this.out && Date.now() - this.failedAt >= (this.options.againMs ?? AGAIN_MS)) {
      this.open('a').write(
        `\n-- output is missing here: it could not be written (${this.failed}) --\n`,
      );
    }
    this.out?.write(text);
  }

  /** Why what was written so far is not in the file; undefined when it is. */
  async problem(): Promise<string | undefined> {
    const out = this.out;
    // A write's callback has the failure first; the stream says it a moment later (above).
    if (out)
      await new Promise<void>((done) =>
        out.write('', (e) => {
          if (e && this.out === out) out.once('error', () => done());
          else done();
        }),
      );
    return this.out ? undefined : this.failed;
  }

  /** Closes the file; never fails. */
  end(): Promise<void> {
    const out = this.out;
    return new Promise((done) => (out ? out.end(() => done()) : done()));
  }
}
