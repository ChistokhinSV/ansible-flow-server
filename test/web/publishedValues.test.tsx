// AFS-575: the start values of a published operation, whose published commit takes `site` and whose
// newest one takes `location`: each tab says when they fit only one, and nothing goes back and forth.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { unusedValues } from '../../src/server/launch/unused';
import { OperationValues } from '../../src/web/publishedValues';

const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);
const flows: Record<string, { name: string }[]> = {
  [OLD]: [{ name: 'devices' }, { name: 'site' }],
  [NEW]: [{ name: 'devices' }, { name: 'location' }],
};
let kept: Record<string, unknown>;
let pinned: string;
let unread: string | undefined;
let down: boolean;
let questions: string[];
let yes: boolean;
const formAt = (commit: string) => ({
  commit,
  fields: flows[commit] as { name: string }[],
  unused: unusedValues(flows[commit] ?? [], kept, []),
});
beforeEach(() => {
  kept = { devices: ['fw-01'], site: 'production' };
  pinned = OLD;
  unread = undefined;
  down = false;
  questions = [];
  yes = true;
  vi.stubGlobal('confirm', (q: string) => {
    questions.push(q);
    return yes;
  });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    if (down) throw new TypeError('Failed to fetch');
    const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (init.method === 'PATCH') {
      kept = JSON.parse(String(init.body)).inputs;
      return answer({});
    }
    if (url.endsWith('/publication/update'))
      return answer({ pinned, latest: NEW, commits: [], files: [] });
    const commit = new URL(url, 'http://localhost').searchParams.get('commit') as string;
    return commit === unread
      ? answer({ error: 'invalid', message: 'The flow cannot be read' }, 422)
      : answer(formAt(commit));
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** A tab that shows the flow at `commit`, read again after a change. */
function Tab({ commit, mayChange = true }: { commit: string; mayChange?: boolean }) {
  const [, again] = useState(0);
  return (
    <OperationValues
      config="c1"
      name="Firewall rules"
      inputs={kept}
      form={formAt(commit)}
      published={pinned}
      settings="/w/net/fw/launch/c1/settings"
      mayChange={mayChange}
      onChanged={() => again((n) => n + 1)}
    />
  );
}
const buttons = () => screen.queryAllByRole('button').map((b) => b.textContent);
const update = () => screen.queryByRole('link', { name: 'Update to latest' })?.getAttribute('href');

it.each([
  ['newest', NEW],
  ['published', OLD],
])(
  'asks before the published form would stop, then says that it is (the %s commit shown)',
  async (_, shown) => {
    render(<Tab commit={shown} />);
    // The values fit the published commit only: said on both tabs, whichever commit they show.
    const move = await screen.findByRole('button', { name: 'Move it to location' });
    expect(document.querySelector('[data-published-waits]')?.textContent).toMatch(
      /^Its published form still runs, at commit aaaaaaaaaaaa/,
    );
    expect(update()).toBe('/w/net/fw/launch/c1/settings#update-latest');
    yes = false;
    fireEvent.click(move);
    await waitFor(() => expect(questions).toHaveLength(1));
    expect(questions[0]).toContain('Its published form then waits for Update to latest');
    expect(kept).toHaveProperty('site');
    yes = true;
    fireEvent.click(move);
    // Now they fit the newest only. No press takes the value back: only the update goes on.
    await waitFor(() =>
      expect(document.querySelector('[data-published-stopped]')?.textContent).toMatch(
        /^Its published form does not run: .* the value kept for location\. They fit the newest commit bbbbbbbbbbbb/,
      ),
    );
    expect(kept).toEqual({ devices: ['fw-01'], location: 'production' });
    expect(buttons()).toEqual([]);
    expect(update()).toBeTruthy();
  },
);

it('removing a value the published form runs with asks too; one it cannot run with does not', async () => {
  render(<Tab commit={NEW} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Remove site' }));
  await waitFor(() => expect(questions).toHaveLength(1));
  expect(questions[0]).toContain('it would run without this value');
  cleanup();
  // Neither commit takes it: the form is stopped already, so there is nothing to ask.
  kept = { zone: 'dmz' };
  render(<Tab commit={NEW} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Remove zone' }));
  await waitFor(() => expect(kept).toEqual({}));
  expect(questions).toHaveLength(1);
  await waitFor(() => expect(document.querySelector('[data-published-stopped]')).toBeNull());
});

it('what cannot be read is not known: no press is offered, or the press says so', async () => {
  down = true;
  render(<Tab commit={NEW} />);
  expect(
    await screen.findByText(/^Whether the start values fit its published form is not known/),
  ).toBeTruthy();
  expect(buttons()).toEqual(['Read again']);
  down = false;
  unread = OLD;
  fireEvent.click(screen.getByRole('button', { name: 'Read again' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Move it to location' }));
  await waitFor(() =>
    expect(questions[0]).toContain('it is not known whether the form still runs'),
  );
});

it('the flow gone from the branch: the published commit is the one the values are settled for', async () => {
  kept = { location: 'production' };
  unread = NEW;
  render(<Tab commit={OLD} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Move it to site' }));
  await waitFor(() => expect(kept).toEqual({ site: 'production' }));
  expect(questions).toEqual([]);
});

it('says nothing when they fit both or it is published at the newest', async () => {
  kept = { devices: ['fw-01'] };
  render(<Tab commit={NEW} />);
  await new Promise((r) => setTimeout(r, 50));
  expect(document.body.textContent).toBe('');
  cleanup();
  pinned = NEW;
  kept = { site: 'production' };
  render(<Tab commit={NEW} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Move it to location' }));
  await waitFor(() => expect(kept).toEqual({ location: 'production' }));
  expect(questions).toEqual([]);
});
