// AFS-296: the workspace a page outside /w/<key>/ belongs to (a run's page, an action's settings),
// said by the page once it knows it: the menu's workspace switcher follows it, as it follows the
// address on a workspace's own pages.
import { useEffect, useSyncExternalStore } from 'react';

let said: string | undefined;
const listeners = new Set<() => void>();
const tell = () => {
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** Says the page's workspace (by key) while the page is open; undefined says nothing yet. */
export function usePageWorkspace(key: string | undefined): void {
  useEffect(() => {
    if (!key) return;
    said = key;
    tell();
    return () => {
      // The next page may have said its own already: only this page's word goes.
      if (said !== key) return;
      said = undefined;
      tell();
    };
  }, [key]);
}

/** The workspace the open page said it belongs to, if any. */
export function useSaidWorkspace(): string | undefined {
  return useSyncExternalStore(
    subscribe,
    () => said,
    () => undefined,
  );
}
