// AFS-503: an edit in the browser changes only what was typed. The real editor is used, as it is
// the one that forgets line ends; a file that is not UTF-8 is read and never edited.
import { undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/web/app';
import { createEditor } from '../../src/web/codeEditor';

beforeEach(() => {
  window.scrollTo = () => undefined;
  // jsdom has no layout; CodeMirror asks for the boxes of text ranges.
  const empty = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] });
  Range.prototype.getClientRects = empty as never;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const viewIn = (box: Element) =>
  EditorView.findFromDOM(box.shadowRoot?.querySelector('.cm-editor') as HTMLElement) as EditorView;
const open = (text: string) => {
  const box = document.createElement('div');
  document.body.append(box);
  const heard: string[] = [];
  const editor = createEditor(box, {
    path: 'hosts.ini',
    text,
    editable: true,
    dark: false,
    label: 'Text',
    onChange: (t) => heard.push(t),
  });
  const view = viewIn(box);
  const type = (from: number, insert: string, to = from) =>
    view.dispatch({ changes: { from, to, insert } });
  return { editor, view, type, last: () => heard.at(-1) };
};

describe('the text the editor gives back (AFS-503)', () => {
  it('keeps every line end and the byte order mark when a letter is typed', () => {
    for (const text of [
      '[web]\r\nfw-01\r\nsw-edge-01\r\n',
      'x\ry\rz\n',
      'one\r\ntwo\nthree\rfour',
      '\uFEFFhello\r\nthere\n',
      '\uFEFF',
      'no end',
      'a\n\r\n\rb',
    ]) {
      const e = open(text);
      expect(e.editor.text()).toBe(text);
      e.type(0, 'X');
      const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
      expect(e.last()).toBe(`${bom}X${text.slice(bom.length)}`);
      e.type(e.view.state.doc.length, 'Y');
      expect(e.last()).toBe(`${bom}X${text.slice(bom.length)}Y`);
    }
  });

  it('a new line ends as its line does; the others keep theirs; undo gives the file back', () => {
    const text = 'one\r\ntwo\nthree\rfour\r\n';
    const e = open(text);
    // Enter within "two" (which ends in LF), then within "one" (CRLF).
    e.type(5, '\n');
    expect(e.last()).toBe('one\r\nt\nwo\nthree\rfour\r\n');
    e.type(1, '\n');
    expect(e.last()).toBe('o\r\nne\r\nt\nwo\nthree\rfour\r\n');
    // "three" and the ends around it taken away: "wo" goes on into "four".
    const doc = e.view.state.doc.toString();
    e.type(doc.indexOf('\nthree'), '', doc.indexOf('four'));
    expect(e.last()).toBe('o\r\nne\r\nt\nwofour\r\n');
    while (undo(e.view));
    expect(e.last()).toBe(text);
  });

  it('several places changed at once keep the ends between them', () => {
    const e = open('a\r\nb\nc\rd\r\ne');
    e.view.dispatch({
      changes: [
        { from: 1, to: 2, insert: '' },
        { from: 5, insert: '\n\n' },
        { from: 8, insert: '!' },
      ],
    });
    // The end after "a" is gone; two lines are made after "c", with its end.
    expect(e.last()).toBe('ab\nc\r\r\rd\r\n!e');
  });
});

describe('a file that is not UTF-8 (AFS-503)', () => {
  const COMMIT = '9f2c1e7ab3d45c60e8a1f2b3c4d5e6f708192a3b';
  it('opens read-only with the reason; a UTF-8 one is edited', async () => {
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
          commit: COMMIT,
          sync: { state: 'ok' },
        },
      ],
      '/projects/p1/access': { admin: false, workspace: 'rw', approve: false, flows: {} },
      '/projects/p1/branches': { branches: ['main'] },
      '/projects/p1/files?branch=main': {
        branch: 'main',
        commit: COMMIT,
        files: [
          { path: 'latin1.txt', size: 5 },
          { path: 'utf8.txt', size: 6 },
        ],
      },
    };
    vi.stubGlobal('fetch', async (url: string) => {
      const key = url.replace('/api/v2', '');
      if (key.includes('/files/content?')) {
        const bytes = key.endsWith('latin1.txt')
          ? new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a])
          : new TextEncoder().encode('caf\u00e9\n');
        return new Response(bytes, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
      }
      return answers[key]
        ? Response.json(answers[key])
        : Response.json({ error: 'not_found', message: key }, { status: 404 });
    });
    window.history.replaceState(null, '', '/w/net/core/files?path=latin1.txt');
    render(<App />);
    expect(await screen.findByText(/This file is not UTF-8 text/)).toBeTruthy();
    const editor = async (path: string) => {
      const box = await screen.findByLabelText(`Text of ${path}`);
      await waitFor(() => expect(box.shadowRoot?.querySelector('.cm-editor')).toBeTruthy());
      return viewIn(box);
    };
    const latin = await editor('latin1.txt');
    expect(latin.state.readOnly).toBe(true);
    // The person reads the word, not a replacement character.
    expect(latin.state.doc.toString()).toBe('caf\u00e9\n');
    screen.getByRole('button', { name: 'utf8.txt' }).click();
    expect((await editor('utf8.txt')).state.readOnly).toBe(false);
    expect(screen.queryByText(/This file is not UTF-8 text/)).toBeNull();
  });
});
