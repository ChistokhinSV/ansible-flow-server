// The canvas's Stop on a flow's or a run's page (designer message `stopRun`): it asks first, or
// says why it does not stop, on every click.

import { canvasStopQuestion, type RunRecord } from './viewerRuns';

type Me = { login: string; admin?: boolean } | undefined;

export interface CanvasStopDeps {
  /** The run shown as last heard: its events' record, else the run list's copy. */
  record(id: string): RunRecord | undefined;
  /** The run's record read from the server, for a run nothing was heard of yet. */
  read(id: string): Promise<RunRecord | undefined>;
  /** Who signed in (the flow's page), for whose run it is. */
  me(): Promise<Me>;
  /** Where the canvas is, for the question's words. */
  at(): { runPage: boolean; drives: boolean; step?: string | undefined };
  /** Asks; true to stop. */
  ask(question: string): Promise<boolean>;
  /** A question already open: it gets the focus again. */
  focusAsked(): void;
  /** Stops the run: the server's reason when it refuses. */
  cancel(id: string): Promise<{ ok: boolean; why?: string | undefined }>;
  notify(level: 'info' | 'error', text: string): void;
  /** How long a read may take before the click says so (ms). */
  wait?: number;
}

/** Settles to undefined when `p` takes longer than `ms`, so a slow server never eats a click. */
const within = <T>(p: Promise<T>, ms: number): Promise<T | undefined> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });

/**
 * AFS-314: Stop on the canvas. It used to read the run from the server before it asked: on a slow
 * server, or with the browser's connections held by the page's streams, that read took seconds and
 * the click looked dead (no question, no word, no request). Now it asks at once from the record the
 * run's events keep fresh, reads only for a run nothing was heard of (and says so when that read
 * does not come), and a click while it asks brings the open question back.
 */
export function canvasStopper(deps: CanvasStopDeps): (id: string | undefined) => Promise<void> {
  const wait = deps.wait ?? 4000;
  let asking = false;
  return async (id) => {
    if (!id) {
      deps.notify('info', 'No run is shown here to stop.');
      return;
    }
    if (asking) {
      deps.focusAsked();
      return;
    }
    asking = true;
    try {
      let record = deps.record(id);
      if (!record) {
        record = await within(deps.read(id), wait);
        if (!record) {
          deps.notify(
            'error',
            'The run could not be read, so it was not stopped: the server does not answer. Try again.',
          );
          return;
        }
      }
      const question = canvasStopQuestion(record, {
        me: deps.at().runPage ? undefined : await within(deps.me(), wait),
        ...deps.at(),
      });
      if (question && !(await deps.ask(question))) return;
      const reply = await deps.cancel(id).catch(() => ({
        ok: false,
        why: 'The server does not answer: the run was not stopped.',
      }));
      if (!reply.ok) deps.notify('error', reply.why ?? 'You may not stop this run');
    } catch {
      deps.notify('error', 'The run was not stopped: try again.');
    } finally {
      asking = false;
    }
  };
}
