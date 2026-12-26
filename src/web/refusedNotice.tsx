// AFS-461: the page over which it stands is no longer followed live, why, and the way on.
import { useEffect, useRef, useSyncExternalStore } from 'react';
import {
  clearRefused,
  onRefused,
  REFUSED_MESSAGE,
  type Refusal,
  refusedNow,
  sayRefused,
} from './refused';

/** What this page was refused, if it is no longer followed. */
export const useRefused = (): Refusal | undefined => useSyncExternalStore(onRefused, refusedNow);

export function RefusedNotice({ path }: { path: string }) {
  const refused = useRefused();
  // Said of the page it came on: another page is followed again.
  const on = useRef(path);
  useEffect(() => {
    if (on.current !== path) clearRefused();
    on.current = path;
  }, [path]);
  useEffect(() => () => clearRefused(), []);
  useEffect(() => {
    const heard = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as ({ type?: string } & Refusal) | null;
      if (data?.type !== REFUSED_MESSAGE || typeof data.message !== 'string') return;
      // From a canvas on this page, not one of a page left.
      const frames = [...document.querySelectorAll('iframe')];
      if (frames.some((f) => f.contentWindow === event.source))
        sayRefused({ error: data.error, message: data.message });
    };
    window.addEventListener('message', heard);
    return () => window.removeEventListener('message', heard);
  }, []);
  useEffect(() => {
    if (!refused) return;
    for (const frame of document.querySelectorAll('iframe'))
      frame.contentWindow?.postMessage(
        { type: REFUSED_MESSAGE, ...refused },
        window.location.origin,
      );
  }, [refused]);
  if (!refused) return null;
  return (
    <p className="notice warn refused-note" role="alert" data-refused={refused.error}>
      <span>{refused.message}</span>{' '}
      <button type="button" onClick={() => window.location.reload()}>
        Reload
      </button>
    </p>
  );
}
