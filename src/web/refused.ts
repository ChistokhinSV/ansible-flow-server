// AFS-461: what a page follows live ends when this person's access, sign-in or account does. The
// server says so with the stream's last event, `refused`; a server before that only answers the
// next request with 401, 403 or 404. Either way the page asks no more, says so with a Reload
// button (RefusedNotice in the app, viewerRefused.ts on a canvas), and nothing on it moves on as
// if it were followed.

export interface Refusal {
  error: string;
  message: string;
}

/** Answers that asking again does not change. */
export const isRefusal = (status: number | undefined): status is number =>
  status !== undefined && [401, 403, 404, 410].includes(status);

/** What such an answer means, when no `refused` event said it. */
export function refusalOf(status: number): Refusal {
  if (status === 401)
    return {
      error: 'unauthorized',
      message:
        'You are signed out, so you no longer follow this here. What runs goes on. Reload the page to sign in again.',
    };
  if (status === 403)
    return {
      error: 'forbidden',
      message:
        'You may no longer see this, so you no longer follow it here. What runs goes on. Reload the page to see what you may see now.',
    };
  return {
    error: 'not_found',
    message:
      'This is gone, or no longer shared with you, so you no longer follow it here. What runs goes on. Reload the page to see what is there now.',
  };
}

let refused: Refusal | undefined;
const listeners = new Set<() => void>();
const tell = () => {
  // styles.css and viewer.css: what turns or ripples stands still.
  document.documentElement.classList.toggle('not-live', !!refused);
  for (const listener of [...listeners]) listener();
};

/** What this page was refused, until it is left or loaded again. */
export const refusedNow = (): Refusal | undefined => refused;

/** The page (or a part of it) is no longer followed. */
export function sayRefused(said: Refusal): void {
  // Signed out says more than one thing taken away.
  if (refused && (refused.error === 'unauthorized' || said.error !== 'unauthorized')) return;
  refused = said;
  tell();
}

/** Another page is shown. */
export function clearRefused(): void {
  if (!refused) return;
  refused = undefined;
  tell();
}

export function onRefused(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Canvas to page: refused there. Page to canvas: refused here, so nothing moves on there either. */
export const REFUSED_MESSAGE = 'afs-refused';
