// AFS-457: two tabs of one branch with the same file open. Tab A types its text, tab B types
// another; a Save in A must never send B's text while A shows its own. The code editor is played
// by a plain text box so the test can type.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/web/app';

vi.mock('../../src/web/codeEditor', () => ({
  createEditor: (
    box: HTMLElement,
    o: { text: string; label: string; onChange(t: string): void },
  ) => {
    const ta = document.createElement('textarea');
    ta.value = o.text;
    ta.setAttribute('aria-label', o.label);
    ta.addEventListener('input', () => o.onChange(ta.value));
    box.append(ta);
    return { focus: () => undefined, destroy: () => ta.remove() };
  },
}));

const omar = { id: 'u2', login: 'omar', name: 'Omar Haddad', admin: false, groups: [] };
const COMMIT = '9f2c1e7ab3d45c60e8a1f2b3c4d5e6f708192a3b';
const PATH = 'templates/web.conf.j2';
const KEY = 'afs.files.p1.main';
const project = {
  id: 'p1',
  workspace: 'w1',
  key: 'core',
  name: 'Core',
  hosted: true,
  gitRef: 'main',
  commit: COMMIT,
  sync: { state: 'ok' },
};

let asked: { key: string; body?: unknown }[];
let routes: Record<
  string,
  (body?: unknown) => { status?: number; body?: unknown; text?: string; bytes?: Uint8Array }
>;
beforeEach(() => {
  asked = [];
  window.scrollTo = () => undefined;
  try {
    window.localStorage.clear();
  } catch {}
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url.replace('/api/v2', '')}`;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    asked.push({ key, body });
    const answer = routes[key]?.(body) ?? { status: 404, body: { error: 'not_found' } };
    const status = answer.status ?? 200;
    return {
      ok: status < 300,
      status,
      headers: new Headers({
        'content-type':
          answer.text !== undefined || answer.bytes
            ? 'text/plain; charset=utf-8'
            : 'application/json',
      }),
      json: async () => answer.body,
      text: async () => answer.text ?? '',
      arrayBuffer: async () => (answer.bytes ?? new TextEncoder().encode(answer.text ?? '')).buffer,
    } as Response;
  });
  routes = {
    'GET /session': () => ({ body: omar }),
    'GET /workspaces/net/projects': () => ({ body: [project] }),
    'GET /projects/p1/access': () => ({
      body: { admin: false, workspace: 'rw', approve: false, flows: {} },
    }),
    'GET /projects/p1/branches': () => ({ body: { branches: ['main'] } }),
    'GET /projects/p1/files?branch=main': () => ({
      body: {
        branch: 'main',
        commit: COMMIT,
        files: [
          { path: PATH, size: 24 },
          { path: 'notes.txt', size: 5 },
        ],
      },
    }),
    [`GET /projects/p1/files/content?commit=${COMMIT}&path=templates%2Fweb.conf.j2`]: () => ({
      text: 'listen 80;\n',
    }),
    [`GET /projects/p1/files/content?commit=${COMMIT}&path=notes.txt`]: () => ({ text: 'old\n' }),
    'POST /projects/p1/files': () => ({
      status: 201,
      body: { branch: 'main', commit: 'c'.repeat(40), files: [PATH] },
    }),
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const saves = () =>
  asked
    .filter((a) => a.key === 'POST /projects/p1/files')
    .map((a) => (a.body as { changes: { path: string; text?: string }[] }).changes);
const box = (path: string) =>
  screen.findByRole('textbox', { name: `Text of ${path}` }) as Promise<HTMLTextAreaElement>;
/** What the other tab does: it types into a file, so the shared set now writes its text there. */
const otherTabWrites = (path: string, text: string) => {
  const value = JSON.stringify({ base: COMMIT, changes: [{ op: 'write', path, text }] });
  window.localStorage.setItem(KEY, value);
  window.dispatchEvent(new StorageEvent('storage', { key: KEY, newValue: value }));
};
const typeInto = async (path: string, text: string) =>
  fireEvent.input(await box(path), { target: { value: text } });

describe('two tabs with the same file (AFS-457)', () => {
  it('does not save the other tab’s text while this one shows its own; Keep this tab’s text saves it', async () => {
    window.history.replaceState(null, '', `/w/net/core/files?path=${encodeURIComponent(PATH)}`);
    render(<App />);
    await typeInto(PATH, 'A editor one-path');
    otherTabWrites(PATH, 'B editor one-path');
    // This tab still shows A, and says the other tab changed the file too.
    expect(await screen.findByText(/Another tab changed this file too/)).toBeTruthy();
    expect((await box(PATH)).value).toBe('A editor one-path');
    const saveButton = screen.getByRole('button', { name: 'Save to main' }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(true);
    fireEvent.click(saveButton);
    expect(saves()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: "Keep this tab's text" }));
    await waitFor(() => expect(saveButton.disabled).toBe(false));
    // The other tab is told in turn: the shared set now writes A.
    expect(JSON.parse(window.localStorage.getItem(KEY) ?? '{}').changes).toEqual([
      { op: 'write', path: PATH, text: 'A editor one-path' },
    ]);
    fireEvent.click(saveButton);
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0]).toEqual([{ op: 'write', path: PATH, text: 'A editor one-path' }]);
  });

  it('Show the other tab’s text puts it in the editor, and that is what Save sends', async () => {
    window.history.replaceState(null, '', `/w/net/core/files?path=${encodeURIComponent(PATH)}`);
    render(<App />);
    await typeInto(PATH, 'A text');
    otherTabWrites(PATH, 'B text');
    fireEvent.click(await screen.findByRole('button', { name: "Show the other tab's text" }));
    await waitFor(async () => expect((await box(PATH)).value).toBe('B text'));
    fireEvent.click(screen.getByRole('button', { name: 'Save to main' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0]).toEqual([{ op: 'write', path: PATH, text: 'B text' }]);
  });

  it('after the other tab saved, this one still shows and saves its own text (AFS-457, rc.3)', async () => {
    window.history.replaceState(null, '', `/w/net/core/files?path=${encodeURIComponent(PATH)}`);
    render(<App />);
    await typeInto(PATH, 'B text');
    otherTabWrites(PATH, 'A text');
    await screen.findByText(/Another tab changed this file too/);
    // The other tab saves A: the branch moves, and the shared set is empty again.
    const NEXT = 'd'.repeat(40);
    routes['GET /projects/p1/files?branch=main'] = () => ({
      body: { branch: 'main', commit: NEXT, files: [{ path: PATH, size: 7 }] },
    });
    routes[`GET /projects/p1/files/content?commit=${NEXT}&path=templates%2Fweb.conf.j2`] = () => ({
      text: 'A text',
    });
    routes[`GET /projects/p1/files/history?commit=${NEXT}&path=templates%2Fweb.conf.j2&limit=5`] =
      () => ({ body: [] });
    const value = JSON.stringify({ changes: [] });
    window.localStorage.setItem(KEY, value);
    window.dispatchEvent(new StorageEvent('storage', { key: KEY, newValue: value }));
    await waitFor(() =>
      expect(asked.filter((a) => a.key.includes(NEXT)).length).toBeGreaterThan(0),
    );
    await new Promise((r) => setTimeout(r, 50));
    expect((await box(PATH)).value).toBe('B text');
    fireEvent.click(screen.getByRole('button', { name: "Keep this tab's text" }));
    expect((await box(PATH)).value).toBe('B text');
    fireEvent.click(screen.getByRole('button', { name: 'Save to main' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0]).toEqual([{ op: 'write', path: PATH, text: 'B text' }]);
  });

  it('a file this tab did not type into shows the other tab’s text at once', async () => {
    window.history.replaceState(null, '', '/w/net/core/files?path=notes.txt');
    render(<App />);
    expect((await box('notes.txt')).value).toBe('old\n');
    otherTabWrites('notes.txt', 'Dana Whitfield\n');
    await waitFor(async () => expect((await box('notes.txt')).value).toBe('Dana Whitfield\n'));
    expect(screen.queryByText(/Another tab changed this file too/)).toBeNull();
  });
});
