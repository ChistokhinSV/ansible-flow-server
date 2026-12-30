// The designer's automatic layout, beside the main thread. The engine works without a break: a big
// level held the whole server for seconds at every open, edit and read of its flow, and everyone's
// pages, the workers' signs of life and the runs' leases waited with it.
//
// Asked for the same level again, the answer is the kept one, so a flow stands still between two
// reads whatever happened in between.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { nodeSize } from '@ansible-flow/core/flow/geometry';
import { portOffsets } from '@ansible-flow/core/flow/levelView';
import type { FlowModel, Level } from '@ansible-flow/core/flow/model';
import type { Layout, Position, Ulid } from '@ansible-flow/core/flow/types';
import { shownLayout } from '@ansible-flow/node/autoLayout';
import { lighterLevel } from './lighter';

export { shownLayout };

type Positions = Record<Ulid, Position>;

/** A level that takes longer has something wrong with it: lighterLevel keeps them near a second. */
const LIMIT_MS = 30_000;
/** Levels whose positions are kept. */
const KEEP = 500;
/** The thread ends when nothing was laid out for this long: the engine takes some 50 MB. */
const IDLE_MS = 5 * 60_000;

interface Job {
  kind: 'auto' | 'level';
  level: Level;
  layout?: Layout;
}

/** The built server's file, or the source when it runs from there (tests). */
function script(): string {
  const built = fileURLToPath(new URL('./layoutWorker.js', import.meta.url));
  return existsSync(built) ? built : fileURLToPath(new URL('./worker.ts', import.meta.url));
}

export class LayoutThread {
  private worker?: Worker;
  private idle?: NodeJS.Timeout;
  /** One level at a time: a second thread would only take a core from the runs. */
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly file: () => string = script,
    private readonly limitMs = LIMIT_MS,
  ) {}

  run(job: Job): Promise<Positions> {
    const mine = this.last.then(() => this.one(job));
    this.last = mine.catch(() => undefined);
    return mine;
  }

  private started(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(this.file());
    const gone = () => {
      if (this.worker === worker) this.worker = undefined;
    };
    // Listened to for as long as it is there: an error no one hears would end the server.
    worker.on('error', gone);
    worker.on('exit', gone);
    this.worker = worker;
    return worker;
  }

  private drop(): void {
    const worker = this.worker;
    this.worker = undefined;
    void worker?.terminate();
  }

  private one(job: Job): Promise<Positions> {
    clearTimeout(this.idle);
    return new Promise<Positions>((resolve, reject) => {
      const worker = this.started();
      worker.ref();
      const done = () => {
        clearTimeout(timer);
        worker.off('message', answered).off('error', failed).off('exit', ended);
      };
      const answered = (r: { positions?: Positions; error?: string }) => {
        done();
        // A thread with nothing to do keeps no process alive.
        worker.unref();
        this.idle = setTimeout(() => this.drop(), IDLE_MS);
        this.idle.unref();
        if (r.positions) resolve(r.positions);
        else reject(new Error(r.error ?? 'The layout gave no answer'));
      };
      const failed = (e: Error) => {
        done();
        this.drop();
        reject(e);
      };
      const ended = (code: number) => failed(new Error(`The layout ended with code ${code}`));
      const timer = setTimeout(
        () => failed(new Error(`The layout took longer than ${this.limitMs / 1000} seconds`)),
        this.limitMs,
      );
      worker.on('message', answered).on('error', failed).on('exit', ended);
      worker.postMessage(job);
    });
  }
}

/** What the positions are made of: a new title or parameter leaves them as they are. */
function keyOf({ kind, level, layout }: Job): string {
  const nodes = level.nodes.filter((n) => n?.id);
  const parts = [
    kind,
    nodes.map((n) => [n.id, nodeSize(n.type), portOffsets(n), layout?.[n.id]]),
    level.edges.map((e) => [e?.from?.node, e?.from?.port, e?.to?.node, e?.to?.port]),
    level.annotations,
  ];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** One column below what is placed: for a level the engine has no positions for. */
function column(level: Level, layout: Layout | undefined): Positions {
  const at = (id: Ulid) => layout?.[id];
  const nodes = level.nodes.filter((n) => n?.id);
  const placed = nodes.flatMap((n) => {
    const p = at(n.id);
    return p ? [{ x: p.x, y: p.y + nodeSize(n.type).height }] : [];
  });
  const x = placed.length ? Math.min(...placed.map((p) => p.x)) : 0;
  let y = placed.length ? Math.max(...placed.map((p) => p.y)) + 56 : 0;
  const out: Positions = {};
  for (const n of nodes) {
    if (at(n.id)) continue;
    out[n.id] = { x, y };
    y += nodeSize(n.type).height + 56;
  }
  return out;
}

export class AutoLayout {
  private readonly kept = new Map<string, Promise<Positions>>();
  /** Told when steps are shown in one column because the engine had no positions. */
  onFailure?: (e: Error) => void;

  constructor(private readonly thread: Pick<LayoutThread, 'run'> = new LayoutThread()) {}

  private ask(job: Job, fallback?: () => Positions): Promise<Positions> {
    const key = keyOf(job);
    const had = this.kept.get(key);
    if (had) {
      // The newest last: what is asked for stays.
      this.kept.delete(key);
      this.kept.set(key, had);
      return had;
    }
    const made = this.thread.run(job).catch((e: Error) => {
      if (!fallback) throw e;
      this.onFailure?.(e);
      return fallback();
    });
    this.kept.set(key, made);
    // Kept with the fallback too: a later try that goes well would move the steps under people.
    made.catch(() => this.kept.delete(key));
    if (this.kept.size > KEEP) this.kept.delete(this.kept.keys().next().value as string);
    return made;
  }

  /** Positions for every step of a level, to be written. Rejects when there are none. */
  layoutLevel(level: Level): Promise<Positions> {
    return this.ask({ kind: 'level', level: lighterLevel(level) });
  }

  /** Positions for the steps the flow does not place. */
  async autoPositions(level: Level, layout: Layout | undefined): Promise<Positions> {
    const stored = (id: Ulid) => {
      const p = layout?.[id];
      return typeof p?.x === 'number' && typeof p.y === 'number' ? p : undefined;
    };
    const nodes = level.nodes.filter((n) => n?.id);
    if (nodes.every((n) => stored(n.id))) return {};
    const own: Layout = {};
    for (const n of nodes) {
      const p = stored(n.id);
      if (p) own[n.id] = p;
    }
    return this.ask({ kind: 'auto', level: lighterLevel(level), layout: own }, () =>
      column(level, own),
    );
  }

  /** Where the canvas shows every step of a flow: what is stored, and the positions of the rest. */
  async shownPositions(model: FlowModel): Promise<{ stored: Layout; auto: Positions }> {
    const stored = shownLayout(model) ?? {};
    const levels = await Promise.all(
      [...model.levels.values()].map((level) => this.autoPositions(level, stored)),
    );
    return { stored, auto: Object.assign({}, ...levels) };
  }
}

/** The server's own: its thread and what it keeps are for all projects. */
export const layouts = new AutoLayout();
export const layoutLevel = (level: Level) => layouts.layoutLevel(level);
export const autoPositions = (level: Level, layout: Layout | undefined) =>
  layouts.autoPositions(level, layout);
export const shownPositions = (model: FlowModel) => layouts.shownPositions(model);
