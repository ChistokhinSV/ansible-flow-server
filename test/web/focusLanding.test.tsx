// AFS-312: `useFocusLanding` waits for a target that is still disabled (Run on an action's page
// while it works) and puts the focus on it once it is enabled, instead of giving up at once and
// leaving the focus on the page's body.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

function Later() {
  const land = useFocusLanding();
  const tree = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button type="button" ref={tree}>
        Tree
      </button>
      <button type="button" onClick={() => land(() => tree.current)}>
        Discard
      </button>
    </>
  );
}

// AFS-336: Discard draws the page twice: first still with the preview's row (selected, so the focus
// lands on it), then without it. The focus must not stay on the body when that row goes.
function TwoDraws() {
  const land = useFocusLanding();
  const [stage, setStage] = useState<'changed' | 'first' | 'done'>('changed');
  return (
    <>
      <div className="tree">
        {stage !== 'done' && (
          <button type="button" className="row selected">
            sw-edge-03
          </button>
        )}
        <button type="button" className="row">
          fw-01
        </button>
      </div>
      {stage === 'changed' && (
        <button
          type="button"
          onClick={() => {
            setStage('first');
            land(
              () =>
                document.querySelector<HTMLElement>('.tree .row.selected') ??
                document.querySelector<HTMLElement>('.tree .row'),
            );
          }}
        >
          Discard
        </button>
      )}
      <button type="button" onClick={() => setStage('done')}>
        Preview gone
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

  // The inventory's Discard (AFS-313 test, flaky on CI): the pressed control still held the focus
  // when the page drew, and it went away later with no render of this component after it.
  it('lands when the focus is lost after the last render', async () => {
    render(<Later />);
    const discard = screen.getByRole('button', { name: 'Discard' });
    discard.focus();
    fireEvent.click(discard);
    // Still on Discard after the render: nothing to do yet. Then it is lost, outside React.
    expect(document.activeElement).toBe(discard);
    discard.blur();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Tree' })),
    );
  });

  it('lands again when the page takes the landed target away right after (AFS-336)', async () => {
    render(<TwoDraws />);
    const discard = screen.getByRole('button', { name: 'Discard' });
    discard.focus();
    fireEvent.click(discard);
    await waitFor(() => expect(document.activeElement?.textContent).toBe('sw-edge-03'));
    act(() => {
      screen.getByRole('button', { name: 'Preview gone' }).click();
    });
    await waitFor(() => expect(document.activeElement?.textContent).toBe('fw-01'));
  });
});
