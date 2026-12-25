// AFS-501: picking a branch switches the tree, the text and the changes not saved together. Text
// typed on one branch never shows or lands on another. The code editor is played by a text box.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/web/app';
import { forgetFileChanges } from '../../src/web/fileChanges';
import { holdUnsaved } from '../../src/web/router';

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
let slow: Promise<void> | undefined;
beforeEach(() => {
  posts = [];
  slow = undefined;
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
      await slow;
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
const pick = async (branch: string) => {
  const list = (await screen.findByLabelText('Branch')) as HTMLSelectElement;
  await waitFor(() => expect([...list.options].map((o) => o.value)).toContain(branch));
  list.focus();
  fireEvent.change(list, { target: { value: branch } });
};
const kept = (branch: string) =>
  JSON.parse(window.localStorage.getItem(`afs.files.p1.${branch}`) ?? '{"changes":[]}').changes;

describe('the Branch picker of Files (AFS-501)', () => {
  it('switches the tree and the text, keeps the focus, and Back goes to the branch before', async () => {
    window.history.replaceState(null, '', '/w/net/core/files?path=a.yml');
    render(<App />);
    await shows('a.yml', 'a: main\n');
    await pick('dev');
    await screen.findByRole('button', { name: 'only-dev.yml' });
    expect(screen.queryByRole('button', { name: 'only-main.yml' })).toBeNull();
    await shows('a.yml', 'a: dev\n');
    expect(window.location.search).toBe('?branch=dev');
    expect(document.activeElement).toBe(screen.getByLabelText('Branch'));
    act(() => window.history.back());
    await screen.findByRole('button', { name: 'only-main.yml' });
    await shows('a.yml', 'a: main\n');
  });

  it('text not saved stays on its branch, whichever file is open, and is saved there', async () => {
    window.history.replaceState(null, '', '/w/net/core/files?path=a.yml&branch=dev');
    render(<App />);
    await shows('a.yml', 'a: dev\n');
    fireEvent.input(await box('a.yml'), { target: { value: 'DEV TEXT' } });
    await pick('main');
    await screen.findByRole('button', { name: 'only-main.yml' });
    await shows('a.yml', 'a: main\n');
    expect(screen.queryByText(/Changes not saved/)).toBeNull();
    fireEvent.input(await box('a.yml'), { target: { value: 'MAIN TEXT' } });
    await pick('dev');
    await screen.findByRole('button', { name: 'only-dev.yml' });
    await shows('a.yml', 'DEV TEXT');
    fireEvent.input(await box('a.yml'), { target: { value: 'DEV TEXT 2' } });
    expect(kept('dev')).toEqual([{ op: 'write', path: 'a.yml', text: 'DEV TEXT 2' }]);
    expect(kept('main')).toEqual([{ op: 'write', path: 'a.yml', text: 'MAIN TEXT' }]);
    fireEvent.click(screen.getByRole('button', { name: 'Save to dev' }));
    await screen.findByText(/Saved 1 change/);
    expect(posts).toMatchObject([
      { branch: 'dev', changes: [{ op: 'write', path: 'a.yml', text: 'DEV TEXT 2' }] },
    ]);
    expect(kept('main')).toEqual([{ op: 'write', path: 'a.yml', text: 'MAIN TEXT' }]);
  });

  it('while the new branch is read, the old text cannot be typed into', async () => {
    window.history.replaceState(null, '', '/w/net/core/files?path=c.yml');
    render(<App />);
    await shows('c.yml', 'c: main\n');
    let go: () => void = () => undefined;
    slow = new Promise((r) => {
      go = r;
    });
    await pick('dev');
    await waitFor(() => expect(screen.queryByRole('textbox', { name: /^Text of/ })).toBeNull());
    go();
    await shows('a.yml', 'a: dev\n');
  });

  it('an upload read slowly lands on the branch it was picked on', async () => {
    window.history.replaceState(null, '', '/w/net/core/files?path=a.yml');
    render(<App />);
    await shows('a.yml', 'a: main\n');
    let give: (b: ArrayBuffer) => void = () => undefined;
    const file = new File(['x'], 'big.bin');
    file.arrayBuffer = () =>
      new Promise((r) => {
        give = r;
      });
    fireEvent.change(screen.getByLabelText('Files to upload'), { target: { files: [file] } });
    await pick('dev');
    await shows('a.yml', 'a: dev\n');
    await act(async () => give(new Uint8Array([120]).buffer));
    await waitFor(() =>
      expect(kept('main')).toEqual([{ op: 'write', path: 'big.bin', base64: 'eA==' }]),
    );
    expect(kept('dev')).toEqual([]);
    expect(screen.queryByText('Upload big.bin')).toBeNull();
    expect(window.location.search).toBe('?branch=dev');
  });

  it('Stay after Back keeps the branch in the address', async () => {
    window.history.replaceState(null, '', '/w/net/core');
    window.history.pushState(null, '', '/w/net/core/files?branch=dev');
    render(<App />);
    await shows('a.yml', 'a: dev\n');
    const form = {};
    holdUnsaved(form, true);
    const asks = vi.fn(() => false);
    vi.stubGlobal('confirm', asks);
    act(() => window.history.back());
    await waitFor(() => expect(asks).toHaveBeenCalled());
    await waitFor(() =>
      expect(`${window.location.pathname}${window.location.search}`).toBe(
        '/w/net/core/files?branch=dev',
      ),
    );
    holdUnsaved(form, false);
    expect(await screen.findByRole('button', { name: 'only-dev.yml' })).toBeTruthy();
  });
});
