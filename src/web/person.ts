// R6T6-1, R6T6-5: whose page this is. A browser has one sign-in for all its tabs: somebody else
// signing in in one tab makes every other tab send as them, though it still shows the person
// before. So the pages name the person they show with each request (x-afs-person), and the server
// refuses one of another person's page (server/auth/routes.ts): nothing is done in a wrong name.

export const PERSON_HEADER = 'x-afs-person';
/** The other tabs hear of a sign-in through this (localStorage); a canvas asks its tab's. */
const KEPT = 'afs.person';
/** Canvas to page: the server said that somebody else is signed in. */
export const OTHER_PERSON = 'afs-other-person';

let shown: string | undefined;
let onOther: () => void = () => undefined;
const leaving = new Set<() => void>();

/** Who this page shows (their id); undefined: nobody, so nobody is named. */
export const personShown = (): string | undefined => shown;

/** The page shows this person from now on, or nobody. */
export function showPerson(id: string | undefined): void {
  if (shown !== undefined && shown !== id) for (const left of [...leaving]) left();
  shown = id;
  try {
    if (id) {
      window.sessionStorage.setItem(KEPT, id);
      window.localStorage.setItem(KEPT, id);
    } else window.sessionStorage.removeItem(KEPT);
  } catch {
    // Blocked: the server's answer still says it.
  }
}

/** `left` is called when the page stops showing the person it shows. */
export function onPersonLeft(left: () => void): () => void {
  leaving.add(left);
  return () => {
    leaving.delete(left);
  };
}

/** A canvas in a page is that page's person's. On its own it has no page to say who. */
export function personOfFrame(): void {
  if (window.parent === window) return;
  try {
    shown = window.sessionStorage.getItem(KEPT) ?? undefined;
  } catch {
    // Blocked: nobody is named, as before.
  }
  onOther = () => window.parent.postMessage({ type: OTHER_PERSON }, window.location.origin);
}

/** fetch, naming the person this page shows. */
export async function personFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const person = shown;
  const reply = await fetch(
    url,
    person ? { ...init, headers: { ...(init.headers as object), [PERSON_HEADER]: person } } : init,
  );
  if (person && person === shown && reply.headers?.get(PERSON_HEADER) === 'other') onOther();
  return reply;
}

/** Calls `other` when somebody else is signed in than this page shows; until the end returned. */
export function watchPerson(other: () => void): () => void {
  onOther = other;
  const signedIn = (event: StorageEvent) => {
    if (event.key !== KEPT || !event.newValue || !shown || event.newValue === shown) return;
    // The server knows: the browser's word may be old.
    void personFetch('/api/v2/session', {
      credentials: 'same-origin',
      headers: { 'x-afs-session': 'optional' },
    }).catch(() => undefined);
  };
  const said = (event: MessageEvent) => {
    if (event.origin !== window.location.origin || event.data?.type !== OTHER_PERSON) return;
    const frames = [...document.querySelectorAll('iframe')];
    if (frames.some((f) => f.contentWindow === event.source)) other();
  };
  window.addEventListener('storage', signedIn);
  window.addEventListener('message', said);
  return () => {
    onOther = () => undefined;
    window.removeEventListener('storage', signedIn);
    window.removeEventListener('message', said);
  };
}
