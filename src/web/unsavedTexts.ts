// AFD-505: what is typed on the draft's canvas and not in the draft yet, as the designer's frame
// tells it: which fields, never their text. The page asks before it takes the canvas away, and a
// Save waits for the ones on their way and refuses while one is held back. A designer that does
// not send the list (2.0.0-rc.4 and older) leaves it empty, and the page does as it did before.
import { useSyncExternalStore } from 'react';
import { holdUnsaved } from './router';

export interface UnsavedText {
  /** The field's label ("What it does"). */
  field: string;
  /** Its step's title; none for the flow's own fields. */
  step?: string;
  /** Not sent (held back: its value changed elsewhere), sent and not answered, or refused. */
  state: 'typed' | 'saving' | 'refused';
}

/** What the frame of a draft tells the page around it, each time the list changes. */
export interface TypingNotice {
  type: 'afs-draft-typing';
  texts: UnsavedText[];
}

/** How long an answer of the server is waited for: a little longer than the designer waits. */
const ANSWER_MS = 12_000;
/** A field left has this long to be sent (as before the list was known). */
const SENT_MS = 400;

const NONE: UnsavedText[] = [];
let texts = NONE;
const listeners = new Set<() => void>();
const self = {};

const isText = (t: unknown): t is UnsavedText =>
  !!t &&
  typeof (t as UnsavedText).field === 'string' &&
  typeof (t as UnsavedText).state === 'string';

function set(next: UnsavedText[]): void {
  if (!next.length && !texts.length) return;
  texts = next.length ? next : NONE;
  // Leaving the page sends what is being typed first, and asks for what is left then.
  holdUnsaved(self, texts.length > 0, undefined, () => sendTyping(draftFrame()));
  for (const listener of listeners) listener();
}

/** The canvas of a draft on this page. */
const draftFrame = () => document.querySelector<HTMLIFrameElement>('iframe.flow-frame');

if (typeof window !== 'undefined')
  window.addEventListener('message', (event) => {
    if (event.origin !== window.location.origin) return;
    const notice = event.data as Partial<TypingNotice> | null;
    if (notice?.type !== 'afs-draft-typing' || !Array.isArray(notice.texts)) return;
    set(notice.texts.filter(isText));
  });

/** The canvas is another one, or gone: nothing of the list is there any more. */
export const forgetUnsavedTexts = (): void => set(NONE);

export const unsavedTexts = (): UnsavedText[] => texts;

/** The fields of the canvas that hold text the draft does not. */
export function useUnsavedTexts(): UnsavedText[] {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, unsavedTexts);
}

/**
 * AFS-136: what is being typed in the designer (a field commits when it is left) is sent: the field
 * is left, and the edit has a moment to reach the server. AFD-505: the server's answers are waited
 * for, and what is still not in the draft then is given back.
 */
export async function sendTyping(frame: HTMLIFrameElement | null): Promise<UnsavedText[]> {
  const inFrame = frame?.contentDocument;
  const typing = inFrame?.activeElement as HTMLElement | null | undefined;
  const left = !!typing && typing !== inFrame?.body;
  if (left) typing.blur();
  if (left || texts.length) await new Promise((resolve) => setTimeout(resolve, SENT_MS));
  for (const end = Date.now() + ANSWER_MS; Date.now() < end; ) {
    if (!texts.some((t) => t.state === 'saving')) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return texts;
}

/** "What it does of Read the version": a field by its label and its step's title. */
export const unsavedName = (t: UnsavedText) => (t.step ? `${t.field} of ${t.step}` : t.field);

/** The fields by name, three at most. */
export function unsavedNames(list: readonly UnsavedText[]): string {
  const names = [...new Set(list.map(unsavedName))];
  const more = names.length - 3;
  const shown = more > 0 ? [...names.slice(0, 3), `${more} more`] : names;
  const last = shown.pop() ?? '';
  return shown.length ? `${shown.join(', ')} and ${last}` : last;
}

/** Why a Save (or a check) of the draft does not go on, and what to do. */
export function heldBackWords(list: readonly UnsavedText[], doing: 'save' | 'check'): string {
  const said = doing === 'save' ? 'The draft is not saved' : 'The draft is not checked';
  const names = unsavedNames(list);
  return list.some((t) => t.state === 'saving')
    ? `${said}: the server has not answered yet for what you typed in ${names}. Nothing is lost here: wait for the answer, then ${doing} again.`
    : `${said}: what you typed in ${names} is not in it. The canvas says why at the field: save the text or drop it there, then ${doing} again.`;
}
