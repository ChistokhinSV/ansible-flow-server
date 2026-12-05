// AFS-337 (ADR-0041 §2): where runs go, in the pages. The targets editor keeps a named worker by
// its id, sends a fallback's condition and wait, warns of a target no registered worker matches
// and offers No last resort; Runs › Queue says why each run waits, with Stop only for who may
// stop it; a run's page says its targets, moves and the worker it ran on.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigTarget } from '../../src/server/launch/configs';
import type { WorkerTargets } from '../../src/server/runs/queue';
import type { RunTarget } from '../../src/server/runs/targets';
import { App } from '../../src/web/app';
import {
  draftsOf,
  inputsOf,
  RunWhereFacts,
  type TargetDraft,
  TargetsEditor,
} from '../../src/web/targets';

const dana = { id: 'u1', login: 'dana', name: 'Dana Whitfield', admin: true, groups: [] };
const NOW = new Date().toISOString();
const AGO = (ms: number) => new Date(Date.now() - ms).toISOString();

const CHOICES: WorkerTargets = {
  workers: [
    {
      id: 'server',
      name: 'server',
      builtIn: true,
      tags: ['server'],
      state: 'online',
      slots: 4,
      free: 3,
    },
    {
      id: 'w1',
      name: 'fw-01',
      builtIn: false,
      tags: ['site-a'],
      state: 'online',
      slots: 2,
      free: 0,
    },
    {
      id: 'w2',
      name: 'sw-edge-01',
      builtIn: false,
      tags: ['site-a'],
      state: 'offline',
      slots: 2,
      free: 2,
    },
  ],
  tags: [
    { tag: 'server', workers: 1, online: 1 },
    { tag: 'site-a', workers: 2, online: 1 },
  ],
  defaultTags: ['server'],
  lastResort: {
    target: {
      worker: 'server',
      name: 'server',
      lastResort: true,
      when: ['offline'],
      waitMinutes: 5,
    },
    label: 'server',
  },
};

let asked: { key: string; body?: unknown }[];
let routes: Record<string, (body?: unknown) => { status?: number; body?: unknown }>;
beforeEach(() => {
  asked = [];
  window.scrollTo = () => undefined;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url.replace('/api/v1', '')}`;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    asked.push({ key, body });
    const answer = routes[key]?.(body) ?? {
      status: 404,
      body: { error: 'not_found', message: key },
    };
    const status = answer.status ?? 200;
    return { ok: status < 300, status, json: async () => answer.body } as Response;
  });
  routes = {
    'GET /session': () => ({ body: dana }),
    'GET /workspaces': () => ({
      body: [{ id: 's1', key: 'network', name: 'Network', projects: 0, selfApprove: false }],
    }),
    'GET /meta': () => ({ body: { name: 'ansible-flow-server', version: '1.4.1' } }),
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Editor({ first, onSent }: { first?: ConfigTarget[]; onSent(v: unknown): void }) {
  const [drafts, setDrafts] = useState<TargetDraft[]>(() => draftsOf(first));
  const [none, setNone] = useState(false);
  return (
    <>
      <TargetsEditor
        drafts={drafts}
        noLastResort={none}
        choices={CHOICES}
        workspace="network"
        onChange={(d, n) => {
          setDrafts(d);
          setNone(n);
        }}
      />
      <button type="button" onClick={() => onSent({ targets: inputsOf(drafts), none })}>
        Send
      </button>
    </>
  );
}

describe('the targets editor', () => {
  it('keeps a named worker by its id until it is changed, and sends a fallback’s condition and wait', () => {
    let sent: unknown;
    render(
      <Editor
        first={[{ worker: 'w1', workerName: 'fw-01' }]}
        onSent={(v) => {
          sent = v;
        }}
      />,
    );
    expect(screen.getByText('fw-01', { selector: 'small' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '+ Add fallback' }));
    const row = document.querySelector('[data-target="1"]') as HTMLElement;
    fireEvent.change(within(row).getByLabelText('Fallback 1: a worker or tags'), {
      target: { value: 'tags' },
    });
    const tags = within(row).getByLabelText('Fallback 1: tags a worker must all have');
    fireEvent.change(tags, { target: { value: 'site-a' } });
    fireEvent.keyDown(tags, { key: 'Enter' });
    fireEvent.click(within(row).getByLabelText('busy'));
    fireEvent.change(within(row).getByLabelText('Fallback 1: minutes the condition holds first'), {
      target: { value: '10' },
    });
    // The pool's members are named under it; the summary says where runs go.
    expect(within(row).getByText('fw-01, sw-edge-01')).toBeTruthy();
    expect(document.querySelector('[data-where]')?.textContent).toBe(
      'Runs go to fw-01. If it is offline or busy for 10 minutes: a worker tagged site-a. Last: server, if the one before is offline for 5 minutes.',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(sent).toEqual({
      targets: [{ worker: 'w1' }, { tags: ['site-a'], when: ['offline', 'busy'], waitMinutes: 10 }],
      none: false,
    });
  });

  it('warns of a target no registered worker matches, moves a fallback up, and turns the last resort off', () => {
    let sent: unknown;
    render(
      <Editor
        first={[{ tags: ['site-a'] }, { worker: 'w9', when: ['offline'], waitMinutes: 5 }]}
        onSent={(v) => {
          sent = v;
        }}
      />,
    );
    // w9 is no worker of the workspace any more: said under it and in a warning.
    expect(screen.getByRole('status').textContent).toMatch(/No registered worker matches w9/);
    fireEvent.click(screen.getByRole('button', { name: 'Move fallback 1 up' }));
    fireEvent.click(screen.getByLabelText('No last resort'));
    expect(document.querySelector('[data-where]')?.textContent).toContain(
      'No last resort: runs that no target takes only wait.',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    // The places swapped; the condition stays with the second place.
    expect(sent).toEqual({
      targets: [{ worker: 'w9' }, { tags: ['site-a'], when: ['offline'], waitMinutes: 5 }],
      none: true,
    });
  });

  it('with no targets says the default tags, and removing the only target goes back to them', () => {
    let sent: unknown;
    render(
      <Editor
        onSent={(v) => {
          sent = v;
        }}
      />,
    );
    expect(
      screen.getByText(/No targets: runs go to a worker tagged/, { selector: 'p' }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '+ Choose a main target' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove main' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(sent).toEqual({ targets: null, none: false });
  });
});

const TARGETS: RunTarget[] = [
  { worker: 'w1', name: 'fw-01' },
  { tags: ['site-a'], when: ['busy'], waitMinutes: 5 },
  { worker: 'server', name: 'server', lastResort: true, when: ['offline'], waitMinutes: 5 },
];

describe('a run’s page', () => {
  it('says its targets with the one reached, its moves and the worker it ran on', () => {
    render(
      <dl>
        <RunWhereFacts
          run={{
            id: 'r1',
            state: 'succeeded',
            workerTargets: TARGETS,
            targetReached: 1,
            targetReachedAt: NOW,
            moves: [{ from: 0, to: 1, condition: 'busy', minutes: 5, at: NOW }],
            ranOn: { id: 'w2', name: 'sw-edge-01' },
          }}
        />
      </dl>,
    );
    expect(document.querySelector('[data-run-targets]')?.textContent).toMatch(
      /^fw-01→site-a \(reached\)→server last resort/,
    );
    expect(document.querySelector('[data-run-moves]')?.textContent).toMatch(
      /^Moved to site-a .*: fw-01 was busy for 5 minutes$/,
    );
    expect(document.querySelector('[data-ran-on]')?.textContent).toBe(
      'sw-edge-01 (a worker tagged site-a)',
    );
  });
});

describe('Runs › Queue', () => {
  const run = (id: string, number: number, mode: 'check' | 'real') => ({
    id,
    number,
    mode,
    state: 'queued',
    project: 'p1',
    flow: { file: 'edge.flow.yaml', key: 'edge', name: 'Edge VLAN change', version: '1.0.0' },
    config: { id: 'c1', name: 'Edge baseline (real)' },
    requestedBy: { id: 'u1', login: 'dana', name: 'Dana Whitfield' },
    createdAt: AGO(120_000),
    targets: [],
    inputs: {},
    credentials: [],
  });

  it('lists the waiting runs with why each waits, the workers for administrators, and Stop only for who may', async () => {
    routes['GET /queue'] = () => ({
      body: {
        runs: [
          {
            run: run('r1', 413, 'check'),
            targets: TARGETS.map((t, i) => ({ ...t, reached: i === 0 })),
            reached: 0,
            reason:
              'waiting for a slot: fw-01 runs 2 of 2; moves to `site-a` in 3 minutes if it stays busy',
            waitingSince: AGO(120_000),
            mayStop: true,
          },
          {
            run: run('r2', 414, 'check'),
            targets: [{ ...TARGETS[0], reached: true }],
            reached: 0,
            reason: 'the project network/core runs 1 of 1 at once (AFS_MAX_RUNS_PER_PROJECT)',
            waitingSince: AGO(60_000),
            mayStop: false,
          },
        ],
        workers: CHOICES.workers,
      },
    });
    routes['POST /runs/r1/cancel'] = () => ({ status: 202, body: run('r1', 413, 'check') });
    window.history.replaceState(null, '', '/runs/queue');
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    const first = (await waitFor(() => {
      const row = document.querySelector('[data-queued="413"]');
      expect(row).toBeTruthy();
      return row;
    })) as HTMLElement;
    expect(screen.getByRole('link', { name: 'Queue' }).getAttribute('aria-current')).toBe('page');
    expect(first.textContent).toContain(
      'Waiting for a slot: fw-01 runs 2 of 2; moves to site-a in 3 minutes if it stays busy.',
    );
    expect(first.querySelector('code')?.textContent).toBe('site-a');
    const strip = screen.getByRole('list', { name: 'Workers and their free slots' });
    expect(within(strip).getByText('full')).toBeTruthy();
    expect(within(strip).getByText('offline')).toBeTruthy();
    const second = document.querySelector('[data-queued="414"]') as HTMLElement;
    expect(within(second).queryByRole('button', { name: /Stop/ })).toBeNull();
    fireEvent.click(within(first).getByRole('button', { name: 'Stop run #413' }));
    await screen.findByText('Stopped #413 of Edge VLAN change.');
    expect(asked.some((a) => a.key === 'POST /runs/r1/cancel')).toBe(true);
  });
});
