// AFS-571: one batch of what a remote job says, kept whole or sent again. Its number moves last
// (jobs.ts), so a batch that was kept half-way (a full disk, a server that was killed) comes again:
// a note beside the output says where in it that batch begins, and what is there already is not
// written twice. The server writes lines of its own in the same file (out of contact, back again),
// so nothing is cut off or written over: the rest goes at the end.
import { appendFile, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Which batch it is, and what has to be the same when it comes again. */
interface Note {
  /** The job's attempt: a run given to a worker again counts its batches anew. */
  attempt: string;
  seq: number;
  /** The output's size as the batch came first. */
  size: number;
  /** A line of the server's own before it (a late report's). */
  head?: string;
}

const noteOf = (output: string) => `${output}.batch`;
const lockOf = (output: string) => `${output}.lock`;
/** Keeping a batch takes moments: a lock this old is of a server that was killed in it. */
const LEFT_MS = 60_000;

/** The files kept beside a run's output while its batches come. */
export const besideOutput = (output: string): string[] => [noteOf(output), lockOf(output)];

const codeOf = (e: unknown) => (e as NodeJS.ErrnoException).code;
const orNone = (e: unknown) => {
  if (codeOf(e) === 'ENOENT') return undefined;
  throw e;
};

/**
 * Does `work` unless this batch or another of the run is being kept right now, here or by another
 * server on the same folder: a worker that waited too long for the answer sends it again while the
 * first one is still at it. Undefined then, and nothing was done.
 */
export async function alone<T>(output: string, work: () => Promise<T>): Promise<T | undefined> {
  const lock = lockOf(output);
  const take = () =>
    writeFile(lock, '', { flag: 'wx', mode: 0o600 }).then(
      () => true,
      (e) => {
        if (codeOf(e) === 'EEXIST') return false;
        throw e;
      },
    );
  await mkdir(dirname(output), { recursive: true });
  if (!(await take())) {
    const had = await stat(lock).catch(orNone);
    if (had && Date.now() - had.mtimeMs < LEFT_MS) return undefined;
    await rm(lock, { force: true });
    if (!(await take())) return undefined;
  }
  try {
    return await work();
  } finally {
    await rm(lock, { force: true }).catch(() => undefined);
  }
}

/** The output of one batch, written in order. */
export class BatchOutput {
  private constructor(
    private readonly output: string,
    /** What of the file may be this batch's from before; what matched so far is cut off. */
    private before: Buffer,
    readonly head: string | undefined,
  ) {}

  /** `head`: made for a batch that comes the first time; one that comes again has its own. */
  static async begin(
    output: string,
    attempt: string,
    seq: number,
    head?: () => Promise<string | undefined>,
  ): Promise<BatchOutput> {
    const file = noteOf(output);
    const text = await readFile(file, 'utf8').catch(orNone);
    let note: Note | undefined;
    try {
      note = text ? (JSON.parse(text) as Note) : undefined;
    } catch {}
    if (note?.attempt === attempt && note.seq === seq)
      return new BatchOutput(output, await from(output, note.size), note.head);
    const size = (await stat(output).catch(orNone))?.size ?? 0;
    const line = await head?.();
    const next: Note = { attempt, seq, size, ...(line === undefined ? {} : { head: line }) };
    await writeFile(`${file}.new`, JSON.stringify(next), { mode: 0o600 });
    await rename(`${file}.new`, file);
    return new BatchOutput(output, Buffer.alloc(0), line);
  }

  /** Writes what is not there yet; false when all of it was. */
  async write(text: string): Promise<boolean> {
    const bytes = Buffer.from(text, 'utf8');
    const max = Math.min(bytes.length, this.before.length);
    let same = 0;
    while (same < max && bytes[same] === this.before[same]) same++;
    // Cut off in it: whatever follows in the file is not this batch's.
    this.before = same === bytes.length ? this.before.subarray(same) : Buffer.alloc(0);
    if (same === bytes.length) return false;
    await appendFile(this.output, bytes.subarray(same), { mode: 0o600 });
    return true;
  }
}

async function from(file: string, at: number): Promise<Buffer> {
  const handle = await open(file, 'r').catch(orNone);
  if (!handle) return Buffer.alloc(0);
  try {
    const size = Math.max(0, (await handle.stat()).size - at);
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(size), 0, size, at);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}
