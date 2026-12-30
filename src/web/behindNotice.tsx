// AFS-575: said over the page while what it follows is not heard of; goes away by itself.
import { useEffect } from 'react';
import { BEHIND_MESSAGE, sayBehind, sayUpToDate, useBehind } from './behind';
import { useRefused } from './refusedNotice';

const FRAME = 'canvas';

export function BehindNotice() {
  const since = useBehind();
  const refused = useRefused();
  useEffect(() => {
    let from: MessageEventSource | null = null;
    const frames = () => [...document.querySelectorAll('iframe')];
    const heard = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as { type?: string; since?: number } | null;
      if (data?.type !== BEHIND_MESSAGE) return;
      if (!frames().some((f) => f.contentWindow === event.source)) return;
      from = event.source;
      if (typeof data.since === 'number') sayBehind(FRAME, data.since);
      else sayUpToDate(FRAME);
    };
    // A canvas that is gone says nothing more.
    const gone = setInterval(() => {
      if (from && !frames().some((f) => f.contentWindow === from)) sayUpToDate(FRAME);
    }, 2000);
    window.addEventListener('message', heard);
    return () => {
      window.removeEventListener('message', heard);
      clearInterval(gone);
      sayUpToDate(FRAME);
    };
  }, []);
  // What the page follows for a canvas (a run) stands still there too.
  useEffect(() => {
    for (const frame of document.querySelectorAll('iframe'))
      frame.contentWindow?.postMessage(
        { type: BEHIND_MESSAGE, ...(since ? { since } : {}) },
        window.location.origin,
      );
  }, [since]);
  if (!since || refused) return null;
  return (
    <p className="notice warn refused-note" role="alert" data-behind>
      <span>
        Not up to date: the server was last heard at {new Date(since).toLocaleTimeString()}. What is
        shown is from then; a run may have gone on or ended. The page tries again by itself.
      </span>
    </p>
  );
}
