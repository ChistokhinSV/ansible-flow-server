// AFS-202: the Save to Library dialog with the server played by the test: the library projects you
// may write, the preview's file, contract and needs, a key taken asking Replace (the next version)
// or Rename, and what the page says once it is saved. Nobody who may write any library: the dialog
// says so and offers nothing else.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SaveToLibrary } from '../../src/web/saveToLibrary';

const draft = {
  id: 'd1',
  project: 'p1',
  file: 'flows/edge/edge.flow.yaml',
  baseCommit: 'c'.repeat(40),
  revision: 3,
  createdAt: '2026-11-29T10:00:00.000Z',
  updatedAt: '2026-11-29T10:00:00.000Z',
  editors: [],
};
const preview = (key = 'backup-verify', taken?: { version: number; by: string; at: string }) => ({
  library: 'shared/net-library',
  workspace: 'shared',
  file: `flows/${key}/${key}.flow.yaml`,
  key,
  name: 'Backup and verify',
  version: taken ? taken.version + 1 : 1,
  ...(taken ? { taken: { file: `flows/${key}/${key}.flow.yaml`, ...taken } } : {}),
  subflow: { key: 'backup-verify', title: 'Backup and verify' },
  contract: { inputs: ['backup_path', 'targets'], outputs: ['backup_file'] },
  needs: [
    {
      step: 'backup-verify/copy',
      title: 'Copy running config',
      kind: 'playbook',
      path: 'playbooks/backup.yml',
      missing: true,
    },
  ],
  reads: [],
  message: 'Library: add Backup and verify (from network/edge/Edge baseline)',
});

let asked: { key: string; body?: Record<string, unknown> }[];
let routes: Record<string, (body?: Record<string, unknown>) => { status?: number; body?: unknown }>;
beforeEach(() => {
  asked = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url.replace('/api/v1', '')}`;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    asked.push({ key, body });
    const answer = routes[key]?.(body) ?? { status: 404, body: { message: key } };
    const status = answer.status ?? 200;
    return { ok: status < 300, status, json: async () => answer.body } as Response;
  });
  routes = {
    'GET /library/subflows': () => ({
      body: {
        subflows: [],
        projects: [
          { workspace: 'shared', project: 'net-library', name: 'Net library', mayWrite: true },
          { workspace: 'platform', project: 'patterns', name: 'Patterns', mayWrite: false },
        ],
      },
    }),
    'POST /drafts/d1/save-to-library': (body) => {
      if (body?.preview)
        return {
          body: preview(
            String(body.key ?? 'backup-verify'),
            body.key === 'edge-backup' || !body.key
              ? undefined
              : { version: 3, by: 'Dana Whitfield', at: '2026-11-02T09:00:00Z' },
          ),
        };
      if (body?.key === 'backup-verify' && !body.replace)
        return { status: 409, body: { error: 'conflict', message: 'taken' } };
      return {
        status: 201,
        body: {
          library: {
            project: 'shared/net-library',
            file: `flows/${body?.key}/${body?.key}.flow.yaml`,
            commit: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
            from: 'afs://shared/net-library/x#backup-verify',
            version: body?.replace ? 4 : 1,
          },
          linked: body?.link === true,
        },
      };
    },
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const saves = () =>
  asked.filter((a) => a.key === 'POST /drafts/d1/save-to-library' && !a.body?.preview);

describe('Save to Library', () => {
  it('previews what it writes, asks before replacing a key taken, and says what it did', async () => {
    let done: ReactNode;
    render(<SaveToLibrary draft={draft} node="n4" onDone={(w) => (done = w)} />);
    // Only the library projects you may write.
    const library = (await screen.findByLabelText('Library project')) as HTMLSelectElement;
    expect([...library.options].map((o) => o.value)).toEqual(['shared/net-library']);
    expect(await screen.findByText(/which net-library does not have/)).toBeTruthy();
    expect((screen.getByLabelText('Key') as HTMLInputElement).value).toBe('backup-verify');
    expect((screen.getByLabelText('Message') as HTMLInputElement).value).toBe(
      'Library: add Backup and verify (from network/edge/Edge baseline)',
    );
    // The key is taken in that library: Save asks first.
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Backup and verify!' } });
    await waitFor(() => expect(screen.getByText(/net-library has version 3/)).toBeTruthy());
    const saveButton = screen.getByRole('button', { name: 'Save to library' });
    saveButton.focus();
    fireEvent.click(saveButton);
    expect(await screen.findByText('net-library already has backup-verify')).toBeTruthy();
    expect(screen.getByText(/saved by Dana Whitfield on 2026-11-02/)).toBeTruthy();
    // AFS-313: the screen changed under the focus: it lands on Rename, not on the page's body.
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Rename' })),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Key')));
    fireEvent.click(screen.getByRole('button', { name: 'Save to library' }));
    expect(await screen.findByText('net-library already has backup-verify')).toBeTruthy();
    expect(saves()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Replace (version 4)' }));
    await waitFor(() => expect(done).toBeTruthy());
    expect(saves()[0]?.body).toMatchObject({
      node: 'n4',
      library: 'shared/net-library',
      key: 'backup-verify',
      replace: true,
      link: true,
    });
    render(<p>{done}</p>);
    expect(screen.getByText(/as version 4/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open in Library' }).getAttribute('href')).toBe(
      '/library',
    );
  });

  it("shows no file for a key the server refuses, not the last good key's (AFS-308)", async () => {
    const answer = routes['POST /drafts/d1/save-to-library'] as NonNullable<
      (typeof routes)[string]
    >;
    routes['POST /drafts/d1/save-to-library'] = (body) =>
      body?.key === 'Bad Key!'
        ? { status: 422, body: { error: 'invalid', message: 'A key is lowercase letters' } }
        : answer(body);
    render(<SaveToLibrary draft={draft} node="n4" onDone={() => undefined} />);
    expect(await screen.findByText('flows/backup-verify/backup-verify.flow.yaml')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Key'), { target: { value: 'Bad Key!' } });
    expect(await screen.findByText('A key is lowercase letters')).toBeTruthy();
    expect(screen.queryByText('flows/backup-verify/backup-verify.flow.yaml')).toBeNull();
    expect(screen.queryByText(/pinned to version/)).toBeNull();
    expect(
      (screen.getByRole('button', { name: 'Save to library' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('says plainly when you may not write to any library project', async () => {
    routes['GET /library/subflows'] = () => ({
      body: {
        subflows: [],
        projects: [{ workspace: 'platform', project: 'patterns', mayWrite: false }],
      },
    });
    const onDone = vi.fn();
    render(<SaveToLibrary draft={draft} node="n4" onDone={onDone} />);
    expect(await screen.findByText(/You may not write to any library project/)).toBeTruthy();
    expect(screen.queryByLabelText('Library project')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onDone).toHaveBeenCalledWith();
  });

  it('AFS-394: offers to copy what the steps run, and sends it with the save', async () => {
    const plain = routes['POST /drafts/d1/save-to-library'];
    routes['POST /drafts/d1/save-to-library'] = (body) => {
      const answer = plain?.(body) ?? {};
      if (!body?.preview) return answer;
      const p = answer.body as ReturnType<typeof preview>;
      return {
        body: {
          ...p,
          taken: undefined,
          needs: p.needs.map((n) => ({ ...n, files: 1 })),
          copy: { files: 1, bytes: 120 },
        },
      };
    };
    render(<SaveToLibrary draft={draft} node="n4" onDone={() => undefined} />);
    const tick = (await screen.findByLabelText(
      /Copy what the steps run to net-library \(1 file,/,
    )) as HTMLInputElement;
    expect(tick.checked).toBe(false);
    expect(screen.getByText(/That step will be a draft there/)).toBeTruthy();
    fireEvent.click(tick);
    expect(screen.getByText(/Copied there \(1 file\)/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Key'), { target: { value: 'edge-backup' } });
    await waitFor(() =>
      expect(asked.at(-1)?.body).toMatchObject({ preview: true, key: 'edge-backup' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save to library' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0]?.body).toMatchObject({ copy: true, key: 'edge-backup' });
  });
});
