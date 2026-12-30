// AFS-575: a page that follows something live and has had no word of it for a while says so, until
// the server is heard again: "running" is then how it was, not how it is. Each thing followed (a
// stream, a list read again and again) says for itself when it was heard last.
import { useSyncExternalStore } from 'react';

const last = new Map<string, number>();
const listeners = new Set<() => void>();
let since: number | undefined;

/** When what is behind was heard last; undefined: the page is up to date. */
export const behindSince = (): number | undefined => since;

function changed(): void {
  const now = last.size ? Math.min(...last.values()) : undefined;
  if (now === since) return;
  since = now;
  // styles.css and viewer.css: what turns or ripples stands still.
  document.documentElement.classList.toggle('behind', since !== undefined);
  for (const listener of [...listeners]) listener();
}

/** Nothing was heard of `id` since `heard`. */
export function sayBehind(id: string, heard: number): void {
  last.set(id, heard);
  changed();
}

/** `id` was heard again, or is not followed any more. */
export function sayUpToDate(id: string): void {
  if (last.delete(id)) changed();
}

export function onBehind(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const useBehind = (): number | undefined => useSyncExternalStore(onBehind, behindSince);

/** A canvas to its page: it is behind (`since`), or no longer (no `since`). */
export const BEHIND_MESSAGE = 'afs-behind';
