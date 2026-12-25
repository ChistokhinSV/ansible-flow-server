// AFS-457: two tabs of one branch with the same file open. Tab A types its text, tab B types
// another; a Save in A must never send B's text while A shows its own. The code editor is played
// by a plain text box so the test can type.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/web/app';
import { branchChanges, forgetFileChanges } from '../../src/web/fileChanges';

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
  forgetFileChanges();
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

  /** What the other tab leaves in storage: nothing, once it saved or discarded. */
  const otherTabEmpties = () => {
    window.localStorage.removeItem(KEY);
    window.dispatchEvent(new StorageEvent('storage', { key: KEY, newValue: null }));
  };
  const branchMoves = (text: string) => {
    const NEXT = 'd'.repeat(40);
    routes['GET /projects/p1/files?branch=main'] = () => ({
      body: {
        branch: 'main',
        commit: NEXT,
        files: [
          { path: PATH, size: text.length },
          { path: 'notes.txt', size: 5 },
        ],
      },
    });
    routes[`GET /projects/p1/files/content?commit=${NEXT}&path=templates%2Fweb.conf.j2`] = () => ({
      text,
    });
    routes[`GET /projects/p1/files/content?commit=${NEXT}&path=notes.txt`] = () => ({
      text: 'old\n',
    });
  };
  const reloadAsks = () => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const lose = async () => {
    window.history.replaceState(null, '', `/w/net/core/files?path=${encodeURIComponent(PATH)}`);
    render(<App />);
    await typeInto(PATH, 'B text');
    expect(reloadAsks()).toBe(false);
    otherTabWrites(PATH, 'A text');
    await screen.findByText(/Another tab changed this file too/);
    // The losing tab is on another file when the other one finishes.
    fireEvent.click(screen.getByRole('button', { name: 'notes.txt' }));
    await box('notes.txt');
  };

  it.each([
    ['saves', 'A text'],
    ['discards all', 'listen 80;\n'],
  ])(
    'the losing tab keeps its text, warning and leave question when the other %s (AFS-502)',
    async (_, onBranch) => {
      await lose();
      branchMoves(onBranch);
      otherTabEmpties();
      await waitFor(() =>
        expect(asked.filter((a) => a.key.includes('d'.repeat(40))).length).toBeGreaterThan(1),
      );
      await new Promise((r) => setTimeout(r, 50));
      expect(screen.getByText(/Changed in another tab too/).textContent).toContain(PATH);
      expect(screen.getByText('Changes not saved (1)')).toBeTruthy();
      expect(reloadAsks()).toBe(true);
      const asks = vi.fn(() => false);
      vi.stubGlobal('confirm', asks);
      fireEvent.click(screen.getByRole('link', { name: 'Overview' }));
      await waitFor(() => expect(asks).toHaveBeenCalled());
      expect(window.location.pathname).toBe('/w/net/core/files');
      // Another key does not decide it: the text goes on, and so does the question.
      fireEvent.click(screen.getByRole('button', { name: `Open ${PATH}` }));
      await waitFor(async () => expect((await box(PATH)).value).toBe('B text'));
      await typeInto(PATH, 'B text more');
      expect(screen.getByText(/only this tab has it/)).toBeTruthy();
      expect(window.localStorage.getItem(KEY)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: "Keep this tab's text" }));
      fireEvent.click(await screen.findByRole('button', { name: 'Save to main' }));
      await waitFor(() => expect(saves()).toHaveLength(1));
      expect(saves()[0]).toEqual([{ op: 'write', path: PATH, text: 'B text more' }]);
      await screen.findByText(/Saved 1 change/);
      expect(reloadAsks()).toBe(false);
    },
  );

  it('giving the text up shows the file as saved and asks no more (AFS-502)', async () => {
    await lose();
    branchMoves('A text');
    otherTabEmpties();
    fireEvent.click(await screen.findByRole('button', { name: `Open ${PATH}` }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show the file as on main' }));
    await waitFor(async () => expect((await box(PATH)).value).toBe('A text'));
    expect(screen.queryByText(/Changes not saved/)).toBeNull();
    expect(reloadAsks()).toBe(false);
  });

  it('the text this tab typed, saved as it is by the other tab, needs no choice (AFS-502)', async () => {
    window.history.replaceState(null, '', `/w/net/core/files?path=${encodeURIComponent(PATH)}`);
    render(<App />);
    await typeInto(PATH, 'B text');
    branchMoves('B text');
    otherTabEmpties();
    await waitFor(() => expect(screen.queryByText(/Changes not saved/)).toBeNull());
    await waitFor(async () => expect((await box(PATH)).value).toBe('B text'));
    expect(screen.queryByRole('button', { name: "Keep this tab's text" })).toBeNull();
    expect(reloadAsks()).toBe(false);
  });

  it('a file the other tab saved away still shows the text typed here (AFS-502)', async () => {
    await lose();
    branchMoves('x');
    routes['GET /projects/p1/files?branch=main'] = () => ({
      body: { branch: 'main', commit: 'd'.repeat(40), files: [{ path: 'notes.txt', size: 5 }] },
    });
    otherTabEmpties();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'web.conf.j2' })).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: `Open ${PATH}` }));
    expect((await box(PATH)).value).toBe('B text');
    fireEvent.click(screen.getByRole('button', { name: "Keep this tab's text" }));
    expect(await screen.findByText(`Add ${PATH}`)).toBeTruthy();
  });

  it('a file typed into and renamed in this tab is saved, not called another tab’s', async () => {
    window.history.replaceState(null, '', '/w/net/core/files?path=notes.txt');
    render(<App />);
    await box('notes.txt');
    fireEvent.click(screen.getByRole('button', { name: 'New file' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'New file' }), {
      target: { value: 'one.yml' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    await typeInto('one.yml', 'x: 1\n');
    fireEvent.click(screen.getByRole('button', { name: 'Rename or move' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'New path' }), {
      target: { value: 'two.yml' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    await waitFor(async () => expect((await box('two.yml')).value).toBe('x: 1\n'));
    fireEvent.click(screen.getByRole('button', { name: 'Save to main' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0]).toEqual([{ op: 'write', path: 'two.yml', text: 'x: 1\n' }]);
  });

  it('a file made and deleted here does not hold up the Save of another (AFS-506)', async () => {
    window.history.replaceState(null, '', '/w/net/core/files?path=notes.txt');
    render(<App />);
    await box('notes.txt');
    fireEvent.click(screen.getByRole('button', { name: 'New file' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'New file' }), {
      target: { value: 'one.yml' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    await typeInto('one.yml', 'x: 1\n');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'notes.txt' }));
    await typeInto('notes.txt', 'new\n');
    fireEvent.click(screen.getByRole('button', { name: 'Save to main' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0]).toEqual([{ op: 'write', path: 'notes.txt', text: 'new\n' }]);
  });

  it('text typed and undone is no change, and the editor stays (AFS-513)', async () => {
    window.history.replaceState(null, '', `/w/net/core/files?path=${encodeURIComponent(PATH)}`);
    render(<App />);
    const editor = await box(PATH);
    await typeInto(PATH, 'listen 80;\nABC');
    expect(await screen.findByText('Changes not saved (1)')).toBeTruthy();
    await typeInto(PATH, 'listen 80;\n');
    await waitFor(() => expect(screen.queryByText('Changes not saved (1)')).toBeNull());
    // The same editor, with its undo history.
    expect(await box(PATH)).toBe(editor);
    await typeInto(PATH, 'listen 81;\n');
    expect(await screen.findByText('Changes not saved (1)')).toBeTruthy();
  });

  it('text typed while a save is under way is saved next on that save’s commit (AFS-506)', async () => {
    window.history.replaceState(null, '', `/w/net/core/files?path=${encodeURIComponent(PATH)}`);
    render(<App />);
    await typeInto(PATH, 'ONE');
    let answer = () => undefined as void;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const quick = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      if (init.method === 'POST' && url.endsWith('/projects/p1/files') && !saves().length) {
        const reply = await quick(url, init);
        await answered;
        return reply;
      }
      return quick(url, init);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save to main' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    await typeInto(PATH, 'ONETWO');
    answer();
    await screen.findByText(/Saved 1 change/);
    await typeInto(PATH, 'ONETWOTHREE');
    fireEvent.click(screen.getByRole('button', { name: 'Save to main' }));
    await waitFor(() => expect(saves()).toHaveLength(2));
    expect(saves()[1]).toEqual([
      { op: 'write', path: PATH, text: 'ONETWOTHREE', base: 'c'.repeat(40) },
    ]);
  });

  it('a clash in a file renamed here since can still be decided (AFS-506)', async () => {
    window.history.replaceState(null, '', `/w/net/core/files?path=${encodeURIComponent(PATH)}`);
    render(<App />);
    await typeInto(PATH, 'A text');
    otherTabWrites(PATH, 'B text');
    await screen.findByText(/Another tab changed this file too/);
    fireEvent.click(screen.getByRole('button', { name: 'Rename or move' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'New path' }), {
      target: { value: 'templates/new.conf.j2' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    fireEvent.click(await screen.findByRole('button', { name: `Open ${PATH}` }));
    expect((await box(PATH)).value).toBe('A text');
    fireEvent.click(screen.getByRole('button', { name: "Show the other tab's text" }));
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: 'Save to main' }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
  });

  it('a new file in the place of one moved away leaves the moved text alone (AFS-506)', () => {
    const kept = branchChanges('p9', 'main');
    kept.type('b.yml', 'moved text', COMMIT);
    kept.edit((set) => ({
      ...set,
      changes: [
        ...set.changes,
        { op: 'move', from: 'b.yml', to: 'c.yml' },
        { op: 'write', path: 'b.yml', text: '' },
      ],
    }));
    kept.type('b.yml', 'new text', COMMIT);
    expect(kept.set.changes).toEqual([
      { op: 'write', path: 'b.yml', text: 'moved text' },
      { op: 'move', from: 'b.yml', to: 'c.yml' },
      { op: 'write', path: 'b.yml', text: 'new text' },
    ]);
  });
});
