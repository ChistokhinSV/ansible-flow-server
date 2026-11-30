// AFS-312: `useFocusLanding` waits for a target that is still disabled (Run on an action's page
// while it works) and puts the focus on it once it is enabled, instead of giving up at once and
// leaving the focus on the page's body.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { useFocusLanding } from '../../src/web/ui';

function Busy() {
  const [busy, setBusy] = useState(false);
  const land = useFocusLanding();
  const run = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button type="button" ref={run} disabled={busy}>
        Run
      </button>
      <button
        type="button"
        onClick={() => {
          setBusy(true);
          (document.activeElement as HTMLElement | null)?.blur();
          land(() => run.current);
        }}
      >
        Ask
      </button>
      <button type="button" onClick={() => setBusy(false)}>
        Done
      </button>
    </>
  );
}

afterEach(cleanup);

describe('useFocusLanding', () => {
  it('lands on a disabled target once it is enabled again', () => {
    render(<Busy />);
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    expect(document.activeElement).toBe(document.body);
    act(() => {
      // Done is pressed by the page itself (the answer came), not by the keyboard.
      screen.getByRole('button', { name: 'Done' }).click();
    });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Run' }));
  });
});
