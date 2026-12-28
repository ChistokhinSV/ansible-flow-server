// AFS-461: a canvas that is no longer followed says so: in a page's frame the page does, on its own
// the bar over the canvas.
import { BEHIND_MESSAGE, behindSince, onBehind } from './behind';
import { onRefused, REFUSED_MESSAGE, type Refusal, refusedNow, sayRefused } from './refused';

export function watchRefused(): void {
  const framed = window.parent !== window;
  onRefused(() => {
    const said = refusedNow();
    if (!said) return;
    if (framed) {
      window.parent.postMessage({ type: REFUSED_MESSAGE, ...said }, window.location.origin);
      return;
    }
    document.querySelector('.viewer-refused')?.remove();
    const bar = document.createElement('div');
    bar.className = 'viewer-bar viewer-refused';
    bar.setAttribute('role', 'alert');
    const words = document.createElement('span');
    words.textContent = said.message;
    const reload = document.createElement('button');
    reload.type = 'button';
    reload.textContent = 'Reload';
    reload.addEventListener('click', () => window.location.reload());
    bar.append(words, reload);
    document.body.prepend(bar);
  });
  onBehind(() => {
    const since = behindSince();
    if (framed) {
      window.parent.postMessage(
        { type: BEHIND_MESSAGE, ...(since ? { since } : {}) },
        window.location.origin,
      );
      return;
    }
    document.querySelector('.viewer-behind')?.remove();
    if (!since) return;
    const bar = document.createElement('div');
    bar.className = 'viewer-bar viewer-refused viewer-behind';
    bar.setAttribute('role', 'alert');
    bar.textContent = `Not up to date: the server was last heard at ${new Date(since).toLocaleTimeString()}. The canvas tries again by itself.`;
    document.body.prepend(bar);
  });
  if (!framed) return;
  window.addEventListener('message', (event) => {
    if (event.origin !== window.location.origin || event.source !== window.parent) return;
    const data = event.data as ({ type?: string } & Refusal) | null;
    if (data?.type === BEHIND_MESSAGE)
      document.documentElement.classList.toggle('behind', 'since' in data);
    if (data?.type === REFUSED_MESSAGE) sayRefused({ error: data.error, message: data.message });
  });
}
