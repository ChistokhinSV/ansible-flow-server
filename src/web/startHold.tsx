// AFS-575: a run was asked for and the server has not answered yet. Leaving the page then ends the
// sending (startOnce.ts), so it asks first, and the next page says that it is not known whether the
// run started.
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { holdLeaving, Link, usePath } from './router';
import { endStarts, onStarting, onStartLeft, sayStartLeft, startLeft } from './startOnce';

/** Canvas to page: a run asked for there waits for its answer (`going`), or no longer. */
export const STARTING = 'afs-starting';

const LEAVE_START =
  'Leave this page? The server has not answered yet, so it is not known whether the run started. Leaving ends the asking: look in Runs.';

/**
 * The signal of what is asked for on this page now: ended when the component goes or the address is
 * another. Take it when the person says yes, and give it to the start.
 */
export function useHere(): () => AbortSignal {
  const path = usePath();
  const [here] = useState(() => ({ now: new AbortController() }));
  // biome-ignore lint/correctness/useExhaustiveDependencies: another address is another place
  useEffect(() => {
    if (here.now.signal.aborted) here.now = new AbortController();
    return () => here.now.abort();
  }, [here, path]);
  return useCallback(() => here.now.signal, [here]);
}

/** In the frame around every page: the question on leaving, and what is said after. */
export function StartHold({ path }: { path: string }) {
  const left = useSyncExternalStore(onStartLeft, startLeft);
  useEffect(() => {
    const self = {};
    const from = { page: false, canvas: false };
    // Not through a render: a start that was answered moves on to its run at once, unasked.
    const hold = () =>
      holdLeaving(
        self,
        from.page || from.canvas
          ? {
              words: LEAVE_START,
              left: () => {
                from.canvas = false;
                endStarts();
                sayStartLeft(true);
              },
            }
          : undefined,
      );
    const end = onStarting((going) => {
      from.page = going;
      hold();
    });
    const heard = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.data?.type !== STARTING) return;
      from.canvas = event.data.going === true;
      hold();
    };
    window.addEventListener('message', heard);
    return () => {
      end();
      window.removeEventListener('message', heard);
      holdLeaving(self, undefined);
    };
  }, []);
  useEffect(() => {
    if (path === '/runs') sayStartLeft(false);
  }, [path]);
  if (!left) return null;
  return (
    <p className="notice warn refused-note" role="alert" data-start-left>
      <span>
        You left before the server answered: it is not known whether the run started. Nothing more
        is sent. <Link to="/runs">Look in Runs</Link>
      </span>{' '}
      <button type="button" onClick={() => sayStartLeft(false)}>
        Close
      </button>
    </p>
  );
}
