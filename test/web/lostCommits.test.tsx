// AFS-568: commits the project's source no longer has: on the project's page until somebody has read
// it, with a branch to get them back; a new address without them is asked about first.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../../src/web/app';

const FIX = 'c'.repeat(40);
const OLD = 'a'.repeat(40);
const dana = { id: 'u1', login: 'dana', name: 'Dana Whitfield', admin: true, groups: [] };
const edge = {
  id: 'p1',
  workspace: 'w1',
  key: 'edge',
  name: 'Edge',
  hosted: false,
  gitUrl: 'https://git.example.net/network/edge.git',
  gitRef: 'main',
  commit: OLD,
  sync: { state: 'ok' },
};
const fix = { commit: FIX, subject: 'Night fix', author: 'Rita', at: '2026-11-13T01:00:00.000Z' };
let lost: Record<string, unknown>[];
let sent: { key: string; body?: Record<string, unknown> }[];
beforeEach(() => {
  sent = [];
  lost = [
    {
      id: 'l1',
      branch: 'main',
      at: '2026-11-13T09:00:00.000Z',
      from: FIX,
      to: OLD,
      count: 1,
      commits: [{ ...fix, savedBy: 'rita' }],
      runs: { project: true },
      waits: { runs: [{ id: 'r9', number: 9, flow: 'Rules', waiting: true }] },
    },
  ];
  window.scrollTo = () => undefined;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url.replace('/api/v2', '')}`;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (init.method && init.method !== 'GET') sent.push({ key, body });
    const answer = (status: number, of: unknown) =>
      ({ ok: status < 300, status, json: async () => of }) as Response;
    if (key === 'GET /session') return answer(200, dana);
    if (key === 'GET /workspaces/network/projects') return answer(200, [edge]);
    if (key === 'GET /projects/p1/lost-commits') return answer(200, lost);
    if (key === 'POST /projects/p1/lost-commits/l1/seen') {
      lost = lost.map((l) => ({ ...l, seen: { by: 'dana', at: '2026-11-13T10:00:00.000Z' } }));
      return answer(200, lost[0]);
    }
    if (key === 'POST /projects/p1/branches') return answer(201, { ...body, commit: FIX });
    if (key === 'PATCH /projects/p1')
      return body.acceptLostCommits
        ? answer(200, edge)
        : answer(409, {
            error: 'commits_lost',
            message: 'Not all the commits',
            lost: [{ branch: 'main', count: 1, commits: [fix], from: FIX, accept: 'that one' }],
          });
    return answer(404, { error: 'not_found', message: key });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const open = (path: string) => {
  window.history.replaceState(null, '', path);
  render(<App />);
};

it('says what is gone and what hangs on it, makes a branch of it, and is read once', async () => {
  open('/w/network/edge');
  const notice = within(
    await screen.findByRole('region', { name: 'Commits gone from the source' }),
  );
  notice.getByText('1 commit that main had is gone from the source.');
  notice.getByText('Night fix', { exact: false });
  notice.getByText(/saved here by rita/);
  expect(notice.getByRole('link', { name: 'Rules #9' }).getAttribute('href')).toBe('/runs/r9');
  fireEvent.click(notice.getByRole('button', { name: 'Make a branch from them' }));
  fireEvent.click(notice.getByRole('button', { name: 'Make the branch' }));
  await notice.findByText(/has them now/);
  expect(sent).toEqual([
    { key: 'POST /projects/p1/branches', body: { name: 'recovered-main-ccccccc', from: FIX } },
  ]);
  fireEvent.click(notice.getByRole('button', { name: 'I have read this' }));
  await waitFor(() =>
    expect(screen.queryByRole('region', { name: 'Commits gone from the source' })).toBeNull(),
  );
});

it('a new address without them is asked about, and taken only when that is wanted', async () => {
  lost = [];
  open('/w/network/edge/settings');
  const address = await screen.findByLabelText('Repository address');
  fireEvent.change(address, { target: { value: 'https://git.example.net/network/new.git' } });
  let yes = false;
  const asked = vi.fn((_: string) => yes);
  vi.stubGlobal('confirm', asked);
  const change = () =>
    fireEvent.click(screen.getByRole('button', { name: 'Change the address and look' }));
  change();
  await waitFor(() => expect(asked).toHaveBeenCalledOnce());
  expect(asked.mock.calls[0]?.[0]).toContain(
    'main would lose 1 (the newest is cccccccc, Night fix, by Rita)',
  );
  await waitFor(() =>
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Change the address and look' })
        .disabled,
    ).toBe(false),
  );
  expect(sent).toHaveLength(1);
  yes = true;
  change();
  await waitFor(() => expect(sent).toHaveLength(3));
  expect(sent[2]?.body).toEqual({
    gitUrl: 'https://git.example.net/network/new.git',
    acceptLostCommits: ['that one'],
  });
});
