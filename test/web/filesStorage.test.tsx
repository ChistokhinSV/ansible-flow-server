// AFS-500: a change set that does not fit in the browser's storage is kept whole and saved whole,
// and the page says a reload would lose it. The code editor is played by a text box.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/web/app';
import { forgetFileChanges } from '../../src/web/fileChanges';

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

const TIPS: Record<string, string> = { main: 'a'.repeat(40), dev: 'b'.repeat(40) };
const TREES: Record<string, Record<string, string>> = {
  main: { 'a.yml': 'a: main\n', 'c.yml': 'c: main\n', 'only-main.yml': 'x\n' },
  dev: { 'a.yml': 'a: dev\n', 'c.yml': 'c: dev\n', 'only-dev.yml': 'y\n' },
};
let posts: { branch: string; changes: unknown[] }[];
beforeEach(() => {
  posts = [];
  window.scrollTo = () => undefined;
  window.localStorage.clear();
  forgetFileChanges();
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const at = new URL(url, 'http://afs.example.com');
    const path = at.pathname.replace('/api/v2', '');
    const q = at.searchParams;
    if (init.method === 'POST' && path === '/projects/p1/files') {
      const body = JSON.parse(String(init.body));
      posts.push(body);
      return Response.json(
        { branch: body.branch, commit: 'c'.repeat(40), files: [] },
        { status: 201 },
      );
    }
    if (path === '/projects/p1/files') {
      const branch = q.get('branch') ?? 'main';
      return Response.json({
        branch,
        commit: TIPS[branch],
        files: Object.entries(TREES[branch] ?? {}).map(([p, t]) => ({ path: p, size: t.length })),
      });
    }
    if (path === '/projects/p1/files/content') {
      const branch = q.get('commit') === TIPS.dev ? 'dev' : 'main';
      return new Response(TREES[branch]?.[q.get('path') ?? ''] ?? '', {
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
    const answers: Record<string, unknown> = {
      '/session': { id: 'u2', login: 'omar', name: 'Omar Haddad', admin: false, groups: [] },
      '/workspaces/net/projects': [
        {
          id: 'p1',
          workspace: 'w1',
          key: 'core',
          name: 'Core',
          hosted: true,
          gitRef: 'main',
          commit: TIPS.main,
          sync: { state: 'ok' },
        },
      ],
      '/projects/p1/access': { admin: false, workspace: 'rw', approve: false, flows: {} },
      '/projects/p1/branches': { branches: ['main', 'dev'] },
      '/projects/p1/files/history': [],
    };
    return answers[path]
      ? Response.json(answers[path])
      : Response.json({ error: 'not_found', message: path }, { status: 404 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const box = (path: string) =>
  screen.findByRole('textbox', { name: `Text of ${path}` }) as Promise<HTMLTextAreaElement>;
const shows = (path: string, text: string) =>
  waitFor(async () => expect((await box(path)).value).toBe(text));
const KEY = 'afs.files.p1.main';
/** Storage takes `limit` characters for a value, as a full one does; 0: it is blocked. */
const smallStorage = (limit: number) => {
  const set = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k, v) {
    if (k.startsWith('afs.files.') && v.length > limit)
      throw new DOMException('full', 'QuotaExceededError');
    set.call(this, k, v);
  });
};
afterEach(() => vi.restoreAllMocks());
const open = async (path: string) => {
  window.history.replaceState(null, '', `/w/net/core/files?path=${path}`);
  render(<App />);
  await box(path);
};
const upload = (...names: string[]) =>
  fireEvent.change(screen.getByLabelText('Files to upload'), {
    target: { files: names.map((n) => new File(['z'.repeat(600)], n)) },
  });
const typeInto = async (path: string, text: string) =>
  fireEvent.input(await box(path), { target: { value: text } });
const sentPaths = () => posts[0]?.changes.map((c) => (c as { path: string }).path);
const reloadAsks = () => {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};
const WARNS = /This browser cannot keep these changes/;

describe('changes larger than the browser keeps (AFS-500)', () => {
  it('uploads past the limit stay in the list, are said to be at risk, and are all saved', async () => {
    smallStorage(2000);
    await open('a.yml');
    upload('one.bin');
    await screen.findByText('Upload one.bin');
    expect(screen.queryByText(WARNS)).toBeNull();
    expect(reloadAsks()).toBe(false);
    upload('two.bin', 'three.bin');
    expect(await screen.findByText('Upload three.bin')).toBeTruthy();
    expect(screen.getByText(WARNS)).toBeTruthy();
    expect(reloadAsks()).toBe(true);
    // The next change is made on the whole set, not on the stored part of it.
    fireEvent.click(screen.getByRole('button', { name: 'a.yml' }));
    await typeInto('a.yml', 'x');
    expect(await screen.findByText('Changes not saved (4)')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save to main' }));
    await screen.findByText(/Saved 4 changes/);
    expect(sentPaths()).toEqual(['one.bin', 'two.bin', 'three.bin', 'a.yml']);
    // Nothing older is left to come back.
    expect(window.localStorage.getItem(KEY)).toBeNull();
    expect(reloadAsks()).toBe(false);
  });

  it.each([
    ['full', 300],
    ['blocked', 0],
  ])('typed text with storage %s is saved, with no word of another tab', async (_, limit) => {
    smallStorage(limit);
    await open('a.yml');
    await typeInto('a.yml', 'big '.repeat(200));
    expect(await screen.findByText(WARNS)).toBeTruthy();
    await typeInto('a.yml', 'big '.repeat(201));
    fireEvent.click(screen.getByRole('button', { name: 'c.yml' }));
    await typeInto('c.yml', 'small');
    fireEvent.click(screen.getByRole('button', { name: 'a.yml' }));
    await waitFor(async () => expect((await box('a.yml')).value).toBe('big '.repeat(201)));
    expect(screen.queryByText(/nother tab/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save to main' }));
    await screen.findByText(/Saved 2 changes/);
    expect(posts[0]?.changes).toEqual([
      { op: 'write', path: 'a.yml', text: 'big '.repeat(201) },
      { op: 'write', path: 'c.yml', text: 'small' },
    ]);
  });

  it('leaving asks; the changes are still there for who comes back, on each branch', async () => {
    smallStorage(100);
    await open('a.yml');
    upload('one.bin');
    await screen.findByText(WARNS);
    const list = screen.getByLabelText('Branch');
    await waitFor(() => expect(list.querySelectorAll('option')).toHaveLength(2));
    fireEvent.change(list, { target: { value: 'dev' } });
    await screen.findByRole('button', { name: 'only-dev.yml' });
    expect(screen.queryByText('Upload one.bin')).toBeNull();
    // The other branch is shown, and a reload would still lose the upload.
    expect(reloadAsks()).toBe(true);
    fireEvent.change(screen.getByLabelText('Branch'), { target: { value: 'main' } });
    expect(await screen.findByText('Upload one.bin')).toBeTruthy();
    const asks = vi.fn(() => true);
    vi.stubGlobal('confirm', asks);
    fireEvent.click(screen.getByRole('link', { name: 'Overview' }));
    await waitFor(() => expect(window.location.pathname).toBe('/w/net/core'));
    expect(asks).toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('link', { name: 'Files' }));
    expect(await screen.findByText('Upload one.bin')).toBeTruthy();
  });

  it('AFS-505: a reload that brings back an older copy says so, until it is saved or looked at', async () => {
    smallStorage(700);
    await open('a.yml');
    await typeInto('a.yml', 'first');
    await waitFor(() => expect(window.localStorage.getItem(KEY)).toContain('first'));
    await typeInto('a.yml', 'second '.repeat(200));
    expect(await screen.findByText(WARNS)).toBeTruthy();
    // The page is loaded anew: this tab's memory is gone, its storage is not.
    const reload = async () => {
      cleanup();
      const kept = Object.entries(window.sessionStorage);
      forgetFileChanges();
      for (const [k, v] of kept) window.sessionStorage.setItem(k, v);
      await open('a.yml');
      // The page says it once the branch's files are read.
      await screen.findByRole('button', { name: 'c.yml' });
    };
    const OLDER = /did not fit in this browser's storage/;
    await reload();
    await shows('a.yml', 'first');
    expect(screen.getByText(OLDER).textContent).toContain('is an older copy');
    // Small changes on it are kept, and the copy is still an older one after another reload.
    fireEvent.click(screen.getByRole('button', { name: 'c.yml' }));
    await typeInto('c.yml', 'small');
    await reload();
    expect(screen.getByText(OLDER)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'I have checked' }));
    expect(screen.queryByText(OLDER)).toBeNull();
    await reload();
    await shows('a.yml', 'first');
    expect(screen.queryByText(OLDER)).toBeNull();
    // Changes that came to fit again, or were saved, leave no such word behind.
    await typeInto('a.yml', 'third '.repeat(200));
    await screen.findByText(WARNS);
    fireEvent.click(screen.getByRole('button', { name: 'Save to main' }));
    await screen.findByText(/Saved 2 changes/);
    await reload();
    expect(screen.queryByText(OLDER)).toBeNull();
  });

  it('what another tab adds or saves meanwhile is taken in, and nothing here goes', async () => {
    smallStorage(1200);
    await open('a.yml');
    upload('one.bin', 'two.bin');
    await screen.findByText(WARNS);
    // Storage has only the first upload; the other tab adds a text to that.
    const stored = JSON.parse(window.localStorage.getItem(KEY) ?? '{}');
    expect(stored.changes).toHaveLength(1);
    const other = (changes: unknown[]) => {
      const value = JSON.stringify({ ...stored, changes });
      if (changes.length) window.localStorage.setItem(KEY, value);
      else window.localStorage.removeItem(KEY);
      window.dispatchEvent(new StorageEvent('storage', { key: KEY }));
    };
    other([...stored.changes, { op: 'write', path: 'c.yml', text: 'theirs' }]);
    expect(await screen.findByText('Changes not saved (3)')).toBeTruthy();
    // It saves its two: the second upload is still here, and now fits.
    other([]);
    expect(await screen.findByText('Changes not saved (1)')).toBeTruthy();
    expect(screen.getByText('Upload two.bin')).toBeTruthy();
    expect(screen.queryByText(WARNS)).toBeNull();
    expect(JSON.parse(window.localStorage.getItem(KEY) ?? '{}').changes).toHaveLength(1);
  });
});
