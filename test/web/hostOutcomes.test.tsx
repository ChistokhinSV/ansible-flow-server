// AFS-213: one plain line per host: the first error with Show in the output, grouped past 20
// hosts; after a good check run, what Check did not test. AFS-407: a rollback says what is known
// of the device in bold (never "put back as it was"), the hosts are counted by where they ended
// over the lines, and the groups are those counts.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AfterCheck,
  countOf,
  errorLineOf,
  type HostOutcomeLine,
  HostOutcomes,
  outcomeText,
} from '../../src/web/hostOutcomes';
import { DeviceTable } from '../../src/web/runReport';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const APPLY = { key: 'apply', title: 'Apply config' };
const LINES: HostOutcomeLine[] = [
  { name: 'sw-edge-01', outcome: 'changed', ok: true },
  {
    name: 'sw-edge-04',
    outcome: 'failed',
    ok: false,
    step: APPLY,
    end: { key: 'failed', title: 'Failed', label: 'Failed', failed: true },
    rolledBack: true,
    recovery: 'not verified',
    error: 'VLAN 120 is used by port-channel 4',
  },
  { name: 'fw-01', outcome: 'unreachable', ok: false },
];

// 503 devices: the first page has 500 of them, none of the three that failed.
describe('AFS-485: a run of more devices than a page', () => {
  const DONE = { key: 'done', title: 'Done', label: 'Done', failed: false };
  const page: HostOutcomeLine[] = Array.from({ length: 500 }, (_, i) => ({
    name: `sw-${i + 1}`,
    outcome: 'changed',
    ok: true,
    end: DONE,
  }));
  const failed: HostOutcomeLine[] = ['sw-501', 'sw-502', 'sw-503'].map((name) => ({
    name,
    outcome: 'failed',
    ok: false,
  }));
  const counts = [
    { key: 'end:done', label: 'Done', count: 500 },
    { key: 'failed', label: 'failed', count: 3 },
  ];
  const answers = (ok: boolean) => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      asked.push(url);
      const body = ok
        ? { hosts: failed, counts, total: 3, page: 1, outputs: { 'sw-502': { vlan: 210 } } }
        : { error: 'internal', message: 'The server could not read it' };
      return { ok, status: ok ? 200 : 500, json: async () => body } as Response;
    });
    return asked;
  };

  it('the Report filter shows the failed ones, with their outputs', async () => {
    const asked = answers(true);
    const { container } = render(
      <DeviceTable run="r1" lines={page} counts={counts} outputs={{}} total={503} exportable />,
    );
    expect(container.textContent).toContain('And 3 more: the CSV lists them all.');
    fireEvent.change(screen.getByLabelText(/Show/), { target: { value: 'failed' } });
    await waitFor(() =>
      expect(
        [...container.querySelectorAll('[data-device]')].map((r) => r.getAttribute('data-device')),
      ).toEqual(['sw-501', 'sw-502', 'sw-503']),
    );
    expect(container.textContent).not.toContain('more: the CSV');
    expect(screen.getByText('210')).toBeTruthy();
    expect(asked).toEqual([expect.stringContaining('/runs/r1/hosts?count=failed')]);
  });

  it('says so when they cannot be read, never an empty list alone', async () => {
    answers(false);
    render(
      <DeviceTable run="r1" lines={page} counts={counts} outputs={{}} total={503} exportable />,
    );
    fireEvent.change(screen.getByLabelText(/Show/), { target: { value: 'failed' } });
    expect((await screen.findByRole('alert')).textContent).toBe('The server could not read it');
    expect(screen.getByText('And 3 more: the CSV lists them all.')).toBeTruthy();
  });

  it('the workbench list has their group, open, and reads them', async () => {
    answers(true);
    const { container } = render(
      <HostOutcomes run="r1" data={{ hosts: page, counts, total: 503, page: 1, next: 2 }} />,
    );
    const open = container.querySelector('details.oc-group[open]') as HTMLElement;
    expect(open.querySelector('summary')?.textContent).toBe('failed · 3');
    expect(await within(open).findByText('sw-503')).toBeTruthy();
    expect(container.textContent).not.toMatch(/more: the run's output/);
  });
});

describe('host outcome lines', () => {
  it('says each host, its recovery in bold, the counts over them, and opens the output at the error', () => {
    const onOutput = vi.fn();
    const counts = [
      { key: 'end:done', label: 'upgraded', count: 1 },
      { key: 'rolled back', label: 'rolled back', count: 1 },
      { key: 'unreachable', label: 'unreachable', count: 1 },
    ];
    const { container } = render(
      <HostOutcomes data={{ hosts: LINES, counts, total: 3, page: 1 }} onOutput={onOutput} />,
    );
    expect(screen.getByText('sw-edge-01')).toBeTruthy();
    expect(screen.getByText('rollback ran · recovery not verified').tagName).toBe('STRONG');
    expect(container.textContent).not.toMatch(/put back/);
    expect(container.querySelector('[data-run-counts]')?.textContent).toBe(
      '3 hosts: 1 upgraded · 1 rolled back · 1 unreachable',
    );
    expect(screen.getByText(/failed at Apply config/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show in the output' }));
    expect(onOutput).toHaveBeenCalledWith('sw-edge-04');
  });

  it('AFD-559: a host whose rollback failed is in the count of failed recoveries', () => {
    const line = { name: 'fw-03', outcome: 'failed', ok: false, rolledBack: true } as const;
    expect(countOf({ ...line, recovery: 'failed' }).key).toBe('recovery failed');
    expect(countOf({ ...line, recovery: 'verified' }).key).toBe('rolled back');
    expect(countOf({ ...line, outcome: 'unreachable', recovery: 'failed' }).key).toBe(
      'unreachable',
    );
  });

  it('AFS-439: says the effect on the device apart from the change Ansible reported', () => {
    const lines: HostOutcomeLine[] = [
      { name: 'sw-edge-01', outcome: 'changed', ok: true, effect: 'unknown' },
      { name: 'sw-edge-02', outcome: 'changed', ok: true, effect: 'none expected' },
    ];
    const { container } = render(<HostOutcomes data={{ hosts: lines, total: 2, page: 1 }} />);
    const said = (host: string) =>
      [...container.querySelectorAll('.oc-line')]
        .find((l) => l.textContent?.startsWith(host))
        ?.textContent?.replace(host, '');
    expect(said('sw-edge-01')).toBe('change reported · effect unknown');
    expect(said('sw-edge-02')).toBe('change reported · no effect expected');
  });

  it('AFS-438: says the reason line; a generic one points at the output, never quoted as an error', () => {
    const onOutput = vi.fn();
    const lines: HostOutcomeLine[] = [
      {
        name: 'sw-01',
        outcome: 'failed',
        ok: false,
        step: APPLY,
        error: 'non-zero return code',
        reason: { kind: 'generic', text: 'The step failed; see its output' },
      },
      {
        name: 'fw-01',
        outcome: 'unreachable',
        ok: false,
        reason: { kind: 'reported', text: 'Connection refused on 192.0.2.30:22' },
      },
    ];
    const { container } = render(
      <HostOutcomes data={{ hosts: lines, total: 2, page: 1 }} onOutput={onOutput} />,
    );
    expect(container.textContent).not.toContain('non-zero return code');
    expect(container.querySelector('[data-reason="generic"]')?.textContent).toBe(
      'The step failed; see its outputShow in the output',
    );
    expect(container.querySelector('[data-reason="reported"] q')?.textContent).toBe(
      'Connection refused on 192.0.2.30:22',
    );
    fireEvent.click(
      screen.getAllByRole('button', { name: 'Show in the output' })[0] as HTMLElement,
    );
    expect(onOutput).toHaveBeenCalledWith('sw-01');
  });

  it('groups past 20 hosts as they are counted, by where they ended, the first that needs a look open', () => {
    const DONE = { key: 'done', title: 'Done', label: 'upgraded', failed: false };
    const SKIP = { key: 'skip', title: 'Nothing to do', label: 'skipped', failed: false };
    const many: HostOutcomeLine[] = [
      ...Array.from({ length: 18 }, (_, i) => ({
        name: `sw-edge-${String(i + 10)}`,
        outcome: 'changed' as const,
        ok: true,
        end: DONE,
      })),
      { name: 'sw-edge-40', outcome: 'not changed', ok: true, end: SKIP },
      // A rollback ran for it: counted rolled back, although it went on to a good end.
      {
        name: 'sw-edge-41',
        outcome: 'failed',
        ok: false,
        end: DONE,
        rolledBack: true,
        recovery: 'verified',
      },
      { name: 'fw-01', outcome: 'unreachable', ok: false },
      { name: 'fw-02', outcome: 'not reached', ok: false },
    ];
    const counts = [
      { key: 'end:done', label: 'upgraded', count: 18 },
      { key: 'end:skip', label: 'skipped', count: 1 },
      { key: 'rolled back', label: 'rolled back', count: 1 },
      { key: 'unreachable', label: 'unreachable', count: 1 },
      { key: 'not reached', label: 'not reached', count: 1 },
    ];
    const { container } = render(
      <HostOutcomes data={{ hosts: many, counts, total: 22, page: 1 }} />,
    );
    const groups = [...container.querySelectorAll('details.oc-group > summary')].map(
      (s) => s.textContent,
    );
    expect(groups).toEqual([
      'upgraded · 18',
      'skipped · 1',
      'rolled back · 1',
      'unreachable · 1',
      'not reached · 1',
    ]);
    const open = [...container.querySelectorAll('details.oc-group[open] > summary')].map(
      (s) => s.textContent,
    );
    expect(open).toEqual(['rolled back · 1']);
  });

  it('words a line without the host, and finds the error line in coloured output', () => {
    expect(outcomeText(LINES[1] as HostOutcomeLine)).toBe('failed at Apply config');
    // AFS-439: what the steps reported, not an effect checked on the device.
    expect(outcomeText(LINES[0] as HostOutcomeLine)).toBe('change reported');
    expect(outcomeText({ name: 'fw-01', outcome: 'not changed', ok: true })).toBe(
      'no change reported',
    );
    // AFS-362: a stopped host in the run header's words, not "stopped at" a step it never ran.
    const stopped = (stoppedWhere: 'before' | 'after' | 'at' | 'in') =>
      outcomeText({
        name: 'sw-edge-01',
        outcome: 'stopped',
        ok: false,
        step: { key: 'hold', title: 'Hold the host' },
        stoppedWhere,
      });
    expect(stopped('before')).toBe('stopped before Hold the host');
    expect(stopped('after')).toBe('stopped after Hold the host');
    expect(stopped('at')).toBe('stopped at Hold the host');
    expect(stopped('in')).toBe('stopped in Hold the host');
    const output = [
      'TASK [apply] ***',
      'ok: [sw-edge-01]',
      '\u001b[0;31mfatal: [sw-edge-04]: FAILED! => {"msg": "VLAN 120"}\u001b[0m',
    ].join('\n');
    expect(errorLineOf(output, 'sw-edge-04')).toBe(2);
    expect(errorLineOf(output, 'sw-edge-0')).toBe(-1);
  });

  it('AFS-509: a host a check learned nothing about never reads as fine', () => {
    const line: HostOutcomeLine = {
      name: 'fw-01',
      outcome: 'went well',
      ok: true,
      notChecked: true,
    };
    expect(outcomeText(line)).toBe('not checked: a check run skips its tasks');
    const { container } = render(<AfterCheck notChecked={1} />);
    expect(container.querySelector('h2')?.textContent).not.toContain('went well');
    expect(container.textContent).toContain('It says nothing about 1 host.');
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
    expect(screen.queryByRole('link', { name: 'Publish it' })).toBeNull();
    // AFS-309: a configuration that is an action already: its action, not Make it an action.
    rerender(<AfterCheck action="/operations/c1/edit" isAction />);
    expect(
      screen.getByRole('link', { name: 'Open the published operation' }).getAttribute('href'),
    ).toBe('/operations/c1/edit');
    expect(screen.queryByRole('link', { name: 'Publish it' })).toBeNull();
    rerender(<AfterCheck />);
    expect(screen.queryByRole('button', { name: 'Launch for real' })).toBeNull();
  });
});
