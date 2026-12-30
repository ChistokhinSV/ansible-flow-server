// AFS-526: a hosted project's Settings move it to an external repository: asked about first, a
// refusal said at the address, and the page shows the source once it has moved.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../../src/web/app';

const TARGET = 'https://git.example.net/network/edge.git';
let project: Record<string, unknown>;
let manages: boolean;
let refusal: string | undefined;
let sent: { key: string; body?: Record<string, unknown> }[];
beforeEach(() => {
  sent = [];
  manages = true;
  refusal = undefined;
  project = {
    id: 'p1',
    workspace: 'w1',
    key: 'edge',
    name: 'Edge',
    hosted: true,
    gitRef: 'main',
    commit: 'a'.repeat(40),
    sync: { state: 'ok' },
  };
  window.scrollTo = () => undefined;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url.replace('/api/v2', '')}`;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (init.method && init.method !== 'GET') sent.push({ key, body });
    const answer = (status: number, of: unknown) =>
      ({ ok: status < 300, status, json: async () => of }) as Response;
    if (key === 'GET /session')
      return answer(200, {
        id: 'u1',
        login: 'dana',
        name: 'Dana Whitfield',
        admin: manages,
        groups: [],
      });
    if (key === 'GET /workspaces/network/projects') return answer(200, [project]);
    if (key === 'GET /workspaces/network/credentials')
      return answer(200, [{ id: 'c1', name: 'Git host token', kind: 'git_token' }]);
    if (key === 'POST /projects/p1/move-to-source') {
      if (refusal) return answer(409, { error: 'taken', message: refusal, field: 'gitUrl' });
      project = { ...project, hosted: false, gitUrl: body.gitUrl, gitCredential: 'c1' };
      return answer(200, project);
    }
    return answer(404, { error: 'not_found', message: key });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const open = () => {
  window.history.replaceState(null, '', '/w/network/edge/settings');
  render(<App />);
};

it('asks first, says a refusal at the address, then moves and shows the source', async () => {
  let yes = false;
  const asked = vi.fn((_: string) => yes);
  vi.stubGlobal('confirm', asked);
  open();
  await screen.findByRole('heading', { name: 'Move to an external repository' });
  const address = screen.getByLabelText<HTMLInputElement>('Repository address');
  fireEvent.change(address, { target: { value: ` ${TARGET} ` } });
  await screen.findByRole('option', { name: /Git host token/ });
  fireEvent.change(screen.getByLabelText('Signs in with'), { target: { value: 'c1' } });
  const button = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Push and move…' });

  fireEvent.click(button());
  await waitFor(() => expect(asked).toHaveBeenCalledOnce());
  expect(asked.mock.calls[0]?.[0]).toContain(`Push every branch of Edge to ${TARGET}`);
  await waitFor(() => expect(button().disabled).toBe(false));
  expect(sent).toEqual([]);

  yes = true;
  refusal = 'The repository at that address has other content: main is not the same';
  fireEvent.click(button());
  await screen.findByText(/has other content: main/);
  expect(address.getAttribute('aria-invalid')).toBe('true');

  refusal = undefined;
  fireEvent.click(button());
  const note = await screen.findByText('Moved. The project follows this repository now.');
  await waitFor(() => expect(document.activeElement).toBe(note));
  expect(sent.at(-1)).toEqual({
    key: 'POST /projects/p1/move-to-source',
    body: { gitUrl: TARGET, gitCredential: 'c1' },
  });
  expect(screen.queryByRole('heading', { name: 'Move to an external repository' })).toBeNull();
  screen.getByRole('heading', { name: 'Source' });
});

it('is not offered to who does not manage the workspace', async () => {
  manages = false;
  open();
  await screen.findByRole('heading', { name: 'Library' });
  expect(screen.queryByRole('heading', { name: 'Move to an external repository' })).toBeNull();
});
