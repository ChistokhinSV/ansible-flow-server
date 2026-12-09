// AFS-368 (R3E3-4): Change and run draws the launch page in two goes: a title while it loads, then
// the form's. The focus put on the first title went with it, to the page's body.
import { act, cleanup, render } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { useFocusOnNewPage } from '../../src/web/app';

let go: (path: string, loaded: boolean) => void = () => undefined;
function Page() {
  const [at, setAt] = useState({ path: '/runs/r1', loaded: true });
  go = (path, loaded) => setAt({ path, loaded });
  useFocusOnNewPage(at.path);
  return (
    <>
      <button type="button">Change and run</button>
      <main id="main">
        {at.loaded ? <h1 key="form">Launch Nightly check</h1> : <h1 key="wait">Loading…</h1>}
        <input aria-label="retries" />
      </main>
    </>
  );
}
const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));

describe('the focus on a new page', () => {
  afterEach(cleanup);

  it('goes to the title that stays, when the first one is drawn again', async () => {
    const { getByRole } = render(<Page />);
    getByRole('button').focus();
    act(() => go('/w/net/core/launch/c1', false));
    await settle();
    expect(document.activeElement?.textContent).toBe('Loading…');
    act(() => go('/w/net/core/launch/c1', true));
    await settle();
    expect(document.activeElement?.textContent).toBe('Launch Nightly check');
  });

  it('leaves the focus where the person put it', async () => {
    const { getByRole, getByLabelText } = render(<Page />);
    getByRole('button').focus();
    act(() => go('/w/net/core/launch/c1', false));
    await settle();
    (getByLabelText('retries') as HTMLInputElement).focus();
    act(() => go('/w/net/core/launch/c1', true));
    await settle();
    expect(document.activeElement).toBe(getByLabelText('retries'));
  });
});
