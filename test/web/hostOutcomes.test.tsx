// AFS-213: one plain line per host: put back said in bold, the first error with Show in the
// output, grouped by outcome past 20 hosts; after a good check run, what Check did not test.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AfterCheck,
  errorLineOf,
  type HostOutcomeLine,
  HostOutcomes,
  outcomeText,
} from '../../src/web/hostOutcomes';

afterEach(cleanup);

const APPLY = { key: 'apply', title: 'Apply config' };
const LINES: HostOutcomeLine[] = [
  { name: 'sw-edge-01', outcome: 'changed', ok: true, putBack: false },
  {
    name: 'sw-edge-04',
    outcome: 'failed',
    ok: false,
    putBack: true,
    step: APPLY,
    error: 'VLAN 120 is used by port-channel 4',
  },
  { name: 'fw-01', outcome: 'unreachable', ok: false, putBack: false },
];

describe('host outcome lines', () => {
  it('says each host, put back in bold, and opens the output at the error', () => {
    const onOutput = vi.fn();
    render(<HostOutcomes data={{ hosts: LINES, total: 3, page: 1 }} onOutput={onOutput} />);
    expect(screen.getByText('sw-edge-01')).toBeTruthy();
    expect(screen.getByText('put back as it was').tagName).toBe('STRONG');
    expect(screen.getByText(/failed at Apply config/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show in the output' }));
    expect(onOutput).toHaveBeenCalledWith('sw-edge-04');
  });

  it('groups past 20 hosts by outcome, with counts, failures first', () => {
    const many: HostOutcomeLine[] = [
      ...Array.from({ length: 20 }, (_, i) => ({
        name: `sw-edge-${String(i + 10)}`,
        outcome: 'changed' as const,
        ok: true,
        putBack: false,
      })),
      { name: 'fw-01', outcome: 'unreachable', ok: false, putBack: false },
      { name: 'fw-02', outcome: 'not reached', ok: false, putBack: false },
    ];
    const { container } = render(<HostOutcomes data={{ hosts: many, total: 22, page: 1 }} />);
    const groups = [...container.querySelectorAll('details.oc-group > summary')].map(
      (s) => s.textContent,
    );
    expect(groups).toEqual(['unreachable · 1', 'not reached · 1', 'changed · 20']);
    // The first group (what needs a look) is open; the changed ones are not.
    expect(container.querySelector('details.oc-group')?.hasAttribute('open')).toBe(true);
  });

  it('words a line without the host, and finds the error line in coloured output', () => {
    expect(outcomeText(LINES[1] as HostOutcomeLine)).toBe('failed at Apply config');
    expect(outcomeText(LINES[0] as HostOutcomeLine)).toBe('changed');
    // AFS-362: a stopped host in the run header's words, not "stopped at" a step it never ran.
    const stopped = (stoppedWhere: 'before' | 'after' | 'at') =>
      outcomeText({
        name: 'sw-edge-01',
        outcome: 'stopped',
        ok: false,
        putBack: false,
        step: { key: 'hold', title: 'Hold the host' },
        stoppedWhere,
      });
    expect(stopped('before')).toBe('stopped before Hold the host');
    expect(stopped('after')).toBe('stopped after Hold the host');
    expect(stopped('at')).toBe('stopped at Hold the host');
    const output = [
      'TASK [apply] ***',
      'ok: [sw-edge-01]',
      '\u001b[0;31mfatal: [sw-edge-04]: FAILED! => {"msg": "VLAN 120"}\u001b[0m',
    ].join('\n');
    expect(errorLineOf(output, 'sw-edge-04')).toBe(2);
    expect(errorLineOf(output, 'sw-edge-0')).toBe(-1);
  });

  it('after a good check run offers only what the person may do', () => {
    const onReal = vi.fn();
    const { rerender } = render(
      <AfterCheck onReal={onReal} schedule="/w/net/edge/launch/c1/schedules" />,
    );
    expect(screen.getByText(/check_mode: false/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Launch for real' }));
    expect(onReal).toHaveBeenCalled();
    expect(screen.getByRole('link', { name: 'Schedule' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Make it an action' })).toBeNull();
    // AFS-309: a configuration that is an action already: its action, not Make it an action.
    rerender(<AfterCheck action="/operations/c1/edit" isAction />);
    expect(screen.getByRole('link', { name: 'Open the action' }).getAttribute('href')).toBe(
      '/operations/c1/edit',
    );
    expect(screen.queryByRole('link', { name: 'Make it an action' })).toBeNull();
    rerender(<AfterCheck />);
    expect(screen.queryByRole('button', { name: 'Launch for real' })).toBeNull();
  });
});
