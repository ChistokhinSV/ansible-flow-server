// Approvals on the pages, with the server played by the test: the inbox (yours to decide and
// waiting for others, with why), deciding with a comment, and a run's approvals on its page.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/web/app';

const omar = { id: 'u2', login: 'omar', name: 'Omar Haddad', admin: false, groups: [] };
const gate = (extra: object = {}) => ({
  id: 'g1',
  run: 'r1',
  node: { id: 'N1', key: 'change-approval', title: 'Approve the change' },
  segment: 'start',
  status: 'waiting',
  deadline: '2026-11-13T14:00:00.000Z',
  approvers: ['change-board'],
  notify: [],
  message: 'Check the change ticket first',
  createdAt: '2026-11-13T10:00:00.000Z',
  ...extra,
});
const waiting = (id: string, mayDecide: boolean, why?: string) => ({
  run: {
    id,
    number: 7,
    project: 'p1',
    flow: { file: 'flows/upgrade.flow.yaml', name: 'Firewall upgrade' },
  },
  requestedBy: 'dana',
  gate: gate({ id: `g-${id}`, run: id }),
  mayDecide,
  ...(why ? { why } : {}),
});

let asked: { key: string; body?: unknown }[];
// What the pages asked before a decision (setup.ts plays the dialog through confirm), and the answer.
let questions: string[];
let answer: boolean;
let routes: Record<string, (body?: unknown) => { status?: number; body?: unknown }>;
beforeEach(() => {
  asked = [];
  questions = [];
  answer = true;
  vi.stubGlobal('confirm', (question: string) => {
    questions.push(question);
    return answer;
  });
  window.scrollTo = () => undefined;
  vi.stubGlobal(
    'EventSource',
    class {
      addEventListener() {}
      close() {}
    },
  );
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url.replace('/api/v2', '')}`;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    asked.push({ key, body });
    const answer = routes[key]?.(body) ?? {
      status: 404,
      body: { error: 'not_found', message: key },
    };
    const status = answer.status ?? 200;
    return { ok: status < 300, status, json: async () => answer.body } as Response;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('approvals', () => {
  it('AFS-274: names each one’s workspace, decided ones too, and narrows to one in the address', async () => {
    const inWs = (id: string, mayDecide: boolean, key: string, name: string) => {
      const w = waiting(id, mayDecide);
      return {
        ...w,
        run: { ...w.run, projectName: 'Edge', workspaceName: name, workspace: { key, name } },
      };
    };
    const all = [inWs('r1', true, 'net', 'Network team'), inWs('r2', true, 'lab', 'Lab')];
    const decided = {
      ...inWs('r3', false, 'lab', 'Lab'),
      gate: gate({ id: 'g-r3', run: 'r3', status: 'approved', decidedBy: 'omar' }),
    };
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /workspaces': () => ({
        body: [
          { id: 'w1', key: 'net', name: 'Network team', projects: 1 },
          { id: 'w2', key: 'lab', name: 'Lab', projects: 1 },
        ],
      }),
      'GET /approvals': () => ({ body: all }),
      'GET /approvals?workspace=lab': () => ({ body: all.slice(1) }),
      'GET /approvals?decided=1': () => ({ body: [decided] }),
      'GET /approvals?decided=1&workspace=lab': () => ({ body: [decided] }),
    };
    window.history.replaceState(null, '', '/approvals');
    render(<App />);
    const yours = (await screen.findByRole('heading', { name: 'Yours to decide' })).closest(
      'section',
    ) as HTMLElement;
    expect(yours.textContent).toContain('Network team / Edge');
    expect(yours.textContent).toContain('Lab / Edge');
    const history = (await screen.findByRole('heading', { name: 'Decided lately' })).closest(
      'section',
    ) as HTMLElement;
    expect(history.textContent).toContain('Approve the change · Lab');
    fireEvent.change(screen.getByRole('combobox', { name: 'Workspace' }), {
      target: { value: 'lab' },
    });
    expect(window.location.pathname + window.location.search).toBe('/approvals?workspace=lab');
    await waitFor(() => expect(yours.textContent).not.toContain('Network team'));
    expect(asked.map((a) => a.key)).toEqual(
      expect.arrayContaining([
        'GET /approvals?workspace=lab',
        'GET /approvals?decided=1&workspace=lab',
      ]),
    );
    // The menu's count is of every workspace: it never asks for one.
    const menu = screen.getByRole('navigation', { name: 'Work' });
    expect(within(menu).getByRole('link', { name: /^Approvals/ }).textContent).toBe('Approvals2');
  });

  it('AFS-274: a workspace no longer seen (a bookmark) is let go, not said as an error', async () => {
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /workspaces': () => ({ body: [] }),
      'GET /approvals': () => ({ body: [waiting('r1', true)] }),
      'GET /approvals?decided=1': () => ({ body: [] }),
      'GET /approvals?workspace=gone': () => ({
        status: 404,
        body: { error: 'not_found', message: 'There is no workspace gone' },
      }),
      'GET /approvals?decided=1&workspace=gone': () => ({
        status: 404,
        body: { error: 'not_found', message: 'There is no workspace gone' },
      }),
    };
    window.history.replaceState(null, '', '/approvals?workspace=gone');
    render(<App />);
    await screen.findByRole('heading', { name: 'Yours to decide' });
    expect(window.location.pathname + window.location.search).toBe('/approvals');
    expect(document.body.textContent).not.toContain('There is no workspace gone');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('AFS-274: the filter offers the approvals’ own workspaces, also to who sees none in /workspaces', async () => {
    const inWs = (id: string, key: string, name: string) => {
      const w = waiting(id, true);
      return { ...w, run: { ...w.run, projectName: 'Edge', workspace: { key, name } } };
    };
    const all = [inWs('r1', 'net', 'Network team'), inWs('r2', 'lab', 'Lab')];
    routes = {
      'GET /session': () => ({ body: omar }),
      // An approver with no grant on either workspace: `/workspaces` lists neither.
      'GET /workspaces': () => ({ body: [] }),
      'GET /approvals': () => ({ body: all }),
      'GET /approvals?workspace=lab': () => ({ body: all.slice(1) }),
      'GET /approvals?decided=1': () => ({ body: [] }),
      'GET /approvals?decided=1&workspace=lab': () => ({ body: [] }),
    };
    window.history.replaceState(null, '', '/approvals');
    render(<App />);
    const filter = await screen.findByRole('combobox', { name: 'Workspace' });
    const offered = () =>
      within(filter)
        .getAllByRole('option')
        .map((o) => o.textContent);
    expect(offered()).toEqual(['All workspaces', 'Lab', 'Network team']);
    fireEvent.change(filter, { target: { value: 'lab' } });
    const yours = (await screen.findByRole('heading', { name: 'Yours to decide' })).closest(
      'section',
    ) as HTMLElement;
    await waitFor(() => expect(yours.textContent).not.toContain('Network team'));
    // Narrowed to Lab, the other is still a choice.
    expect(offered()).toEqual(['All workspaces', 'Lab', 'Network team']);
  });

  it('the inbox: yours to decide with a comment, and others with why not', async () => {
    const first = waiting('r1', true);
    let list = [
      // AFS-395: with what the flow found for the approvers, as the run rendered it.
      {
        ...first,
        gate: {
          ...first.gate,
          summary:
            '**2 hosts** will reboot:\n\n- fw-01\n- sw-edge-01\n\n<img src="https://example.com/t.png">',
        },
      },
      waiting('r2', false, 'Only change-board may decide this approval'),
    ];
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /approvals': () => ({ body: list }),
      'POST /runs/r1/approvals/N1': (body) => {
        list = list.slice(1);
        return { body: gate({ status: (body as { decision: string }).decision }) };
      },
    };
    window.history.replaceState(null, '', '/approvals');
    render(<App />);
    const yours = (await screen.findByRole('heading', { name: 'Yours to decide' })).closest(
      'section',
    ) as HTMLElement;
    expect(within(yours).getByText('Check the change ticket first')).toBeTruthy();
    const found = yours.querySelector('[data-summary="change-approval"]') as HTMLElement;
    expect(found.querySelector('strong')?.textContent).toBe('2 hosts');
    expect(
      within(found)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['fw-01', 'sw-edge-01']);
    expect(found.querySelector('img')).toBeNull();
    expect(within(yours).getByRole('link', { name: 'Firewall upgrade #7' })).toBeTruthy();
    const others = screen
      .getByRole('heading', { name: 'Waiting for others' })
      .closest('section') as HTMLElement;
    // AFS-193: why not, without repeating Who decides from the line above.
    expect(within(others).getByText('Only change-board may decide this approval.')).toBeTruthy();
    // And how long it has waited.
    expect(within(yours).getByText(/Waiting since.*\(\d+ h( \d+ min)?\)/)).toBeTruthy();
    expect(within(others).queryByRole('button', { name: /^Approve…/ })).toBeNull();

    // AFS-312: each run's controls are named with the run, for a screen reader's lists.
    expect(
      within(yours).getByRole('button', { name: 'Approve… for Firewall upgrade #7' }),
    ).toBeTruthy();
    fireEvent.change(within(yours).getByLabelText(/^Comment/), {
      target: { value: 'Window confirmed' },
    });
    // AFS-575: a look at the run asks before the comment goes.
    answer = false;
    fireEvent.click(within(yours).getByRole('link', { name: 'Firewall upgrade #7' }));
    await waitFor(() => expect(questions).toHaveLength(1));
    expect(questions.pop()).toMatch(/^Leave this page\?/);
    expect(window.location.pathname).toBe('/approvals');
    // AFS-133: Approve… asks once more, naming the run and what happens next. Keep waiting decides
    // nothing.
    answer = false;
    fireEvent.click(within(yours).getByRole('button', { name: /^Approve…/ }));
    await waitFor(() => expect(questions).toHaveLength(1));
    expect(questions[0]).toMatch(
      /^Approve "Approve the change" of Firewall upgrade #7.*\? .*waiting here goe?s? on to /,
    );
    expect(questions[0]).toContain('Your comment: "Window confirmed"');
    expect(asked.some((a) => a.key.startsWith('POST'))).toBe(false);
    answer = true;
    fireEvent.click(within(yours).getByRole('button', { name: /^Approve…/ }));
    await waitFor(() =>
      expect(asked.find((a) => a.key === 'POST /runs/r1/approvals/N1')?.body).toEqual({
        decision: 'approved',
        comment: 'Window confirmed',
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole('heading', { name: 'Yours to decide' })).toBeNull(),
    );
    expect(screen.getByRole('link', { name: /^Approvals/ }).getAttribute('aria-current')).toBe(
      'page',
    );
  });

  it('AFS-271, AFS-412: the card says both ways out, what this run found and the earlier check compared', async () => {
    const one = {
      ...waiting('r1', true),
      gate: gate({
        next: { approved: 'Upgrade', rejected: 'Not approved' },
        after: ['Upgrade', 'Post-checks', 'Done'],
        rejectedAfter: ['Not approved', 'Tell the board'],
        rejectedEnds: true,
        summary: 'Backups saved on **3** devices',
        hosts: ['fw-01', 'sw-edge-01', 'sw-edge-02'],
        notHere: [
          { name: 'sw-edge-04', words: 'unreachable at Precheck', reason: 'No route to host' },
        ],
        evidence: {
          checkRun: {
            id: 'r0',
            number: 6,
            state: 'succeeded',
            endedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
            sameCommit: true,
            compared: {
              commit: { is: 'same' },
              inputs: { is: 'differs', how: 'a protected input differs' },
              selection: { is: 'same', how: 'all hosts of the inventory' },
              devices: { is: 'differs', how: '\u2212sw-edge-03' },
              inventory: { is: 'same', how: 'same file: inventory/hosts.yml' },
            },
          },
        },
      }),
    };
    const old = {
      ...waiting('r2', false, 'Only change-board may decide this approval'),
      // A gate opened before the steps were kept: the next step alone; no check run yet.
      gate: gate({
        id: 'g-r2',
        run: 'r2',
        notHere: [{ name: 'sw-edge-05', words: 'unreachable at Precheck' }],
        next: { approved: 'Upgrade' },
        evidence: {},
        deciders: [],
        nobodyDecides: { accessPage: '/w/net/-/access' },
      }),
    };
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /approvals': () => ({ body: [one, old] }),
    };
    window.history.replaceState(null, '', '/approvals');
    render(<App />);
    const yours = (await screen.findByRole('heading', { name: 'Yours to decide' })).closest(
      'section',
    ) as HTMLElement;
    const list = within(yours).getByText('Approve').closest('dl') as HTMLElement;
    expect(within(list).getByText('The run continues now with Upgrade')).toBeTruthy();
    expect(
      within(list).getByText(
        'The run takes its rejected path: Not approved › Tell the board, then ends',
      ),
    ).toBeTruthy();
    // No timeout port: a gate that times out takes the rejected one.
    expect(within(list).getByText(/it times out and the hosts go to "Not approved"/)).toBeTruthy();
    // Two labelled parts: what this run found, and the earlier check.
    const found = yours.querySelector('[data-gate-found]') as HTMLElement;
    expect(found.textContent).toMatch(/^This run found/);
    expect(found.textContent).toMatch(/Backups saved on 3 devices/);
    // AFS-571: who fell out before it is said where the decision is made, and in its question.
    expect(found.textContent).toContain(
      '1 host did not get here: your decision is not about it.sw-edge-04: unreachable at Precheck (No route to host)',
    );
    // AFS-571: who only reads it has no decision to give.
    expect(
      screen.getByText('sw-edge-05: unreachable at Precheck').closest('div')?.textContent,
    ).toMatch(/1 host did not get here: the decision is not about it/);
    answer = false;
    fireEvent.click(within(yours).getByRole('button', { name: /^Approve…/ }));
    await waitFor(() => expect(questions).toHaveLength(1));
    expect(questions[0]).toContain('1 other host did not get here and does not go on.');
    const earlier = yours.querySelector('[data-gate-evidence]') as HTMLElement;
    expect(earlier.textContent).toMatch(/^Earlier check/);
    const evidence = within(earlier).getByRole('link', { name: 'Check run #6' });
    expect(evidence.getAttribute('href')).toBe('/runs/r0');
    expect(evidence.parentElement?.textContent).toBe('Check run #6 went well, 5 min ago');
    expect(
      within(earlier)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([
      'Commit: same',
      'Inputs: differ: a protected input differs',
      'Limit filter: same (all hosts of the inventory)',
      'Devices: differ: \u2212sw-edge-03',
      'Inventory: same file: inventory/hosts.yml',
    ]);
    // Said before anyone decides, also to who may not decide it.
    const others = screen
      .getByRole('heading', { name: 'Waiting for others' })
      .closest('section') as HTMLElement;
    expect(within(others).getByText('The run continues now with Upgrade')).toBeTruthy();
    // A gate opened before the rejected path was kept says its rejected step, or that the hosts
    // stop.
    expect(within(others).getByText('The hosts do not go on')).toBeTruthy();
    // AFS-571: nobody can decide it: said, with the setting and the way to it.
    expect(others.textContent).toContain('Who decides: nobody can now');
    expect(others.querySelector('[data-nobody-decides]')?.textContent).toMatch(
      /it waits without an answer\..*"Who launched a run may decide its approvals": Govern › Access\./,
    );
    expect(within(others).getByRole('link', { name: 'Govern › Access' }).getAttribute('href')).toBe(
      '/w/net/-/access',
    );
    expect(within(others).getByText('No earlier check of this operation')).toBeTruthy();
  });

  it('AFS-431: says whether the evidence was kept or read now, and decides on the one shown', async () => {
    const check = {
      id: 'r0',
      number: 6,
      state: 'succeeded',
      sameCommit: true,
      compared: {
        commit: { is: 'same' },
        inputs: { is: 'same' },
        selection: { is: 'same', how: 'none, all hosts of the inventory' },
        devices: { is: 'differs', how: '+sw-edge-08 \u2212sw-edge-07' },
        inventory: { is: 'same', how: 'same file: inventory/hosts.yml' },
      },
    };
    const shown = {
      checkRun: check,
      state: 'current',
      readAt: '2026-11-13T10:05:00.000Z',
      version: 'v-then',
    };
    const now = {
      ...shown,
      checkRun: {
        ...check,
        compared: { ...check.compared, devices: { is: 'same', how: '2 devices' } },
      },
      version: 'v-now',
    };
    let evidence = shown;
    const item = () => ({
      ...waiting('r1', true),
      gate: gate({ id: 'g-r1', run: 'r1', evidence }),
    });
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /approvals': () => ({ body: [item()] }),
      'POST /runs/r1/approvals/N1': (body) => {
        // The facts changed after they were read: the decision of the old ones is refused.
        if ((body as { evidenceVersion?: string }).evidenceVersion !== now.version) {
          evidence = now;
          return {
            status: 409,
            body: {
              error: 'evidence_changed',
              message: 'The evidence of this approval is not what you were shown',
              evidence: now,
            },
          };
        }
        return { body: gate({ status: 'approved' }) };
      },
    };
    window.history.replaceState(null, '', '/approvals');
    render(<App />);
    const yours = (await screen.findByRole('heading', { name: 'Yours to decide' })).closest(
      'section',
    ) as HTMLElement;
    const earlier = yours.querySelector('[data-gate-evidence]') as HTMLElement;
    expect(earlier.getAttribute('data-evidence-state')).toBe('current');
    expect(within(earlier).getByText(/^Read now/)).toBeTruthy();
    expect(within(earlier).getByText('Devices: differ: +sw-edge-08 \u2212sw-edge-07')).toBeTruthy();

    fireEvent.click(within(yours).getByRole('button', { name: /^Approve…/ }));
    await waitFor(() =>
      expect(asked.find((a) => a.key === 'POST /runs/r1/approvals/N1')?.body).toEqual({
        decision: 'approved',
        evidenceVersion: 'v-then',
      }),
    );
    // Refused: it says so, and the card shows the facts as they are now, to decide again.
    expect(await within(yours).findByRole('alert')).toBeTruthy();
    await waitFor(() =>
      expect(
        within(yours.querySelector('[data-gate-evidence]') as HTMLElement).getByText(
          'Devices: same (2 devices)',
        ),
      ).toBeTruthy(),
    );
  });

  it('AFS-431: a decided approval shows the evidence kept, or says it was not recorded', async () => {
    const run = {
      id: 'r1',
      number: 7,
      project: 'p1',
      commit: '9f2c1e7ab3d45c60e8a1f2b3c4d5e6f708192a3b',
      flow: {
        file: 'flows/upgrade.flow.yaml',
        key: 'upgrade',
        name: 'Firewall upgrade',
        version: 1,
      },
      mode: 'real',
      inputs: {},
      targets: [],
      credentials: [],
      state: 'succeeded',
      requestedBy: { id: 'u1', login: 'dana' },
      createdAt: '2026-11-13T10:00:00.000Z',
      attempts: 3,
      cancelRequested: false,
    };
    const decided = (id: string, key: string, evidence: object) => ({
      ...gate({
        id,
        node: { id: `N-${key}`, key, title: `Approve ${key}` },
        status: 'approved',
        decidedBy: 'omar',
        decidedAt: '2026-11-13T10:20:00.000Z',
        evidence,
      }),
      mayDecide: false,
    });
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /runs/r1': () => ({ body: run }),
      'GET /runs/r1/approvals': () => ({
        body: [
          decided('g1', 'first', {
            state: 'recorded',
            recordedAt: '2026-11-13T10:01:00.000Z',
            version: 'v1',
            checkRun: {
              id: 'r0',
              number: 6,
              state: 'succeeded',
              sameCommit: true,
              compared: {
                commit: { is: 'same' },
                inputs: { is: 'same' },
                selection: { is: 'same', how: 'none, all hosts of the inventory' },
                devices: { is: 'differs', how: '+sw-edge-08 \u2212sw-edge-07' },
                inventory: { is: 'same', how: 'same file: inventory/hosts.yml' },
              },
            },
          }),
          decided('g2', 'second', { state: 'legacy' }),
        ],
      }),
    };
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    const section = (await screen.findByRole('heading', { name: 'Approvals' })).closest(
      'section',
    ) as HTMLElement;
    const first = section.querySelector('[data-gate="first"] [data-gate-evidence]') as HTMLElement;
    expect(within(first).getByText(/^Kept when the approval opened/)).toBeTruthy();
    expect(within(first).getByRole('link', { name: 'Check run #6' })).toBeTruthy();
    // The basis it was decided on, as it was then.
    expect(within(first).getByText('Devices: differ: +sw-edge-08 \u2212sw-edge-07')).toBeTruthy();
    const second = section.querySelector(
      '[data-gate="second"] [data-gate-evidence]',
    ) as HTMLElement;
    expect(
      within(second).getByText(/^Evidence not recorded: this approval was decided/),
    ).toBeTruthy();
    expect(within(second).queryByText('No earlier check of this operation')).toBeNull();
  });

  it('AFS-211: with nothing waiting, one sentence says so', async () => {
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /approvals': () => ({ body: [] }),
    };
    window.history.replaceState(null, '', '/approvals');
    render(<App />);
    expect(await screen.findByText('No run waits for a decision.')).toBeTruthy();
    expect(screen.queryByText('Nothing waits for you.')).toBeNull();
  });

  it('AFS-421: the message shows as the run rendered it: Markdown and HTML, sanitised', async () => {
    const one = waiting('r1', true);
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /approvals': () => ({
        body: [
          {
            ...one,
            gate: {
              ...one.gate,
              message: 'Check **2** hosts: <b>fw-01</b>, sw-edge-01<script>window.hit = 1</script>',
            },
          },
        ],
      }),
    };
    window.history.replaceState(null, '', '/approvals');
    render(<App />);
    await screen.findByText('2');
    const shown = document.querySelector('[data-gate-message]') as HTMLElement;
    expect(shown.textContent?.trim()).toBe('Check 2 hosts: fw-01, sw-edge-01');
    expect(shown.querySelector('strong')?.textContent).toBe('2');
    expect(shown.querySelector('b')?.textContent).toBe('fw-01');
    expect(shown.querySelector('script')).toBeNull();
  });

  it("an approval without a message shows its step's intent (AFS-193)", async () => {
    const one = waiting('r1', true);
    const { message: _, ...rest } = one.gate as ReturnType<typeof gate> & { message?: string };
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /approvals': () => ({
        body: [{ ...one, gate: { ...rest, intent: 'The engineer on duty confirms the window.' } }],
      }),
    };
    window.history.replaceState(null, '', '/approvals');
    render(<App />);
    expect(await screen.findByText('The engineer on duty confirms the window.')).toBeTruthy();
  });

  it('rejecting needs a reason and asks once more; then it is said and counted (AFS-133)', async () => {
    let list = [waiting('r1', true)];
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /approvals': () => ({ body: list }),
      'POST /runs/r1/approvals/N1': (body) => {
        list = [];
        return { body: gate({ status: (body as { decision: string }).decision }) };
      },
    };
    window.history.replaceState(null, '', '/approvals');
    render(<App />);
    const yours = (await screen.findByRole('heading', { name: 'Yours to decide' })).closest(
      'section',
    ) as HTMLElement;
    fireEvent.click(within(yours).getByRole('button', { name: /^Reject…/ }));
    expect(within(yours).getByRole('alert').textContent).toMatch(/Say why you reject it/);
    fireEvent.change(within(yours).getByLabelText(/^Comment/), {
      target: { value: 'No change ticket' },
    });
    expect(questions).toEqual([]);
    answer = false;
    fireEvent.click(within(yours).getByRole('button', { name: /^Reject…/ }));
    await waitFor(() => expect(questions).toHaveLength(1));
    expect(questions[0]).toMatch(/take the rejected path and do not go on/);
    expect(asked.some((x) => x.key.startsWith('POST'))).toBe(false);
    answer = true;
    fireEvent.click(within(yours).getByRole('button', { name: /^Reject…/ }));
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toMatch(/You rejected .Approve the change/),
    );
    expect(asked.find((x) => x.key === 'POST /runs/r1/approvals/N1')?.body).toEqual({
      decision: 'rejected',
      comment: 'No change ticket',
    });
  });

  it('the card names who decides, the inputs and people by name; the confirmation keeps the comment and names where the hosts go (AFS-146)', async () => {
    const list = [
      {
        ...waiting('r1', true),
        requestedByName: 'Dana Ruiz',
        schedule: 'Nightly upgrade',
        run: {
          ...waiting('r1', true).run,
          projectName: 'Edge',
          workspaceName: 'Network',
          mode: 'real',
          inputs: { target_version: '7.4.2', password: '***' },
        },
        gate: gate({
          deciders: ['Change Board', 'Omar Haddad'],
          administrators: true,
          next: { approved: 'Upgrade', rejected: 'Not approved' },
        }),
      },
    ];
    let counted = 0;
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /approvals': () => {
        counted += 1;
        return { body: list };
      },
    };
    window.history.replaceState(null, '', '/approvals');
    render(<App />);
    const yours = (await screen.findByRole('heading', { name: 'Yours to decide' })).closest(
      'section',
    ) as HTMLElement;
    expect(within(yours).getByText('Dana Ruiz')).toBeTruthy();
    expect(
      within(yours).getByText(/Who decides: Change Board, Omar Haddad or an administrator/),
    ).toBeTruthy();
    expect(within(yours).getByText('The schedule "Nightly upgrade" started it.')).toBeTruthy();
    expect(within(yours).getByText(/Inputs:/).textContent).toMatch(/target_version = 7\.4\.2/);
    expect(within(yours).getByText(/real run/)).toBeTruthy();
    // The badge reads again once the page has its list: both say the same.
    await waitFor(() => expect(counted).toBeGreaterThanOrEqual(3));

    fireEvent.change(within(yours).getByLabelText(/^Comment/), {
      target: { value: 'No NOC slot' },
    });
    answer = false;
    fireEvent.click(within(yours).getByRole('button', { name: /^Reject…/ }));
    await waitFor(() => expect(questions).toHaveLength(1));
    // The run and that it is a real one are in the question itself (AFS-575).
    expect(questions[0]).toBe(
      'Reject "Approve the change" of Firewall upgrade #7, a real run? The hosts waiting here go to "Not approved" and do not go on. Your comment: "No NOC slot"',
    );
  });

  it('R6T6: a comment begun on one somebody else decides first is said not sent, and kept to copy', async () => {
    let list = [waiting('r1', true), waiting('r2', true)];
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /approvals': () => ({ body: list }),
      'GET /approvals?decided=1': () => ({ body: [] }),
      'POST /runs/r1/approvals/N1': () => {
        list = list.slice(1);
        return { status: 409, body: { error: 'conflict', message: 'Dana approved it already' } };
      },
    };
    window.history.replaceState(null, '', '/approvals');
    render(<App />);
    const [comment] = await screen.findAllByLabelText(/^Comment/);
    fireEvent.change(comment as HTMLElement, { target: { value: 'Ticket 41 is still open' } });
    fireEvent.click(screen.getAllByRole('button', { name: /^Approve…/ })[0] as HTMLElement);
    const said = await waitFor(() => {
      const at = document.querySelector('[data-unsent]');
      if (!at) throw new Error('not said yet');
      return at.textContent;
    });
    expect(said).toBe(
      '"Approve the change" of Firewall upgrade #7 no longer waits for your decision: your comment was not sent. You had written: Ticket 41 is still open',
    );
  });

  it("a run's page shows its approvals: decided ones with who and why", async () => {
    const run = {
      id: 'r1',
      number: 7,
      project: 'p1',
      commit: '9f2c1e7ab3d45c60e8a1f2b3c4d5e6f708192a3b',
      flow: {
        file: 'flows/upgrade.flow.yaml',
        key: 'upgrade',
        name: 'Firewall upgrade',
        version: 1,
      },
      mode: 'real',
      inputs: {},
      targets: [],
      credentials: [],
      state: 'succeeded',
      requestedBy: { id: 'u1', login: 'dana' },
      createdAt: '2026-11-13T10:00:00.000Z',
      attempts: 2,
      cancelRequested: false,
    };
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /runs/r1': () => ({ body: run }),
      'GET /runs/r1/approvals': () => ({
        body: [
          {
            ...gate({
              status: 'rejected',
              decidedBy: 'omar',
              decidedByName: 'Omar Haddad',
              decidedAt: '2026-11-13T10:20:00.000Z',
              comment: 'Not during the freeze',
            }),
            mayDecide: false,
          },
        ],
      }),
    };
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    const section = (await screen.findByRole('heading', { name: 'Approvals' })).closest(
      'section',
    ) as HTMLElement;
    expect(within(section).getByText('rejected', { selector: '.badge' })).toBeTruthy();
    expect(within(section).getByText('Not during the freeze')).toBeTruthy();
    // AFS-146: people by name.
    expect(within(section).getByText('Omar Haddad')).toBeTruthy();
    expect(within(section).queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it("AFS-289: a run's page says the inputs on a waiting card, and that it has no time limit", async () => {
    const run = {
      id: 'r1',
      number: 7,
      project: 'p1',
      commit: '9f2c1e7ab3d45c60e8a1f2b3c4d5e6f708192a3b',
      flow: {
        file: 'flows/upgrade.flow.yaml',
        key: 'upgrade',
        name: 'Firewall upgrade',
        version: 1,
      },
      mode: 'real',
      inputs: { target_version: '7.4.2', password: '***' },
      targets: [],
      credentials: [],
      state: 'running',
      requestedBy: { id: 'u1', login: 'dana' },
      createdAt: '2026-11-13T10:00:00.000Z',
      attempts: 1,
      cancelRequested: false,
    };
    const { deadline: _, ...open } = gate();
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /runs/r1': () => ({ body: run }),
      'GET /runs/r1/approvals': () => ({ body: [{ ...open, mayDecide: true }] }),
    };
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    const section = (await screen.findByRole('heading', { name: 'Your approval' })).closest(
      'section',
    ) as HTMLElement;
    expect(within(section).getByText(/Inputs:/).textContent).toBe(
      'Inputs: target_version = 7.4.2, password = ***',
    );
    expect(within(section).getByText('If nobody decides')).toBeTruthy();
    expect(within(section).getByText(/it has no time limit/)).toBeTruthy();
  });
});
