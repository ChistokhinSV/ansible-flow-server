// Schedules on an operation's page (AFS-34), with the server played by the test: a
// schedule with its next times and last fire; adding one (the cron's next times shown as it is
// typed, secret inputs not offered, empty inputs left out), a refusal at its field, pausing; an
// administrator hands one to a service account; an operator only reads them.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../../src/web/api';
import { LaunchConfigPage } from '../../src/web/launch';
import { zonedInput, zonedToIso } from '../../src/web/schedules';

const dana = { id: 'u1', login: 'dana', name: 'Dana Whitfield', admin: true, groups: [] };
const omar = { id: 'u2', login: 'omar', name: 'Omar Haddad', admin: false, groups: [] };
const ci = {
  id: 'u3',
  login: 'ci',
  name: 'CI',
  admin: false,
  service: true,
  disabled: false,
  groups: [],
};
const COMMIT = '9f2c1e7ab3d45c60e8a1f2b3c4d5e6f708192a3b';
const project = {
  id: 'p1',
  workspace: 'w1',
  key: 'core',
  name: 'Core',
  hosted: true,
  gitPath: '/git/net/core.git',
  gitRef: 'main',
  commit: COMMIT,
  sync: { state: 'ok' },
};
const config = {
  id: 'c1',
  project: 'p1',
  name: 'Nightly check',
  flowFile: 'flows/upgrade.flow.yaml',
  mode: 'check',
  inputs: { devices: ['fw-edge-01'] },
  credentials: [],
  createdAt: '2026-11-13T10:00:00.000Z',
  updatedAt: '2026-11-13T10:00:00.000Z',
};
const form = {
  commit: COMMIT,
  ref: 'main',
  flow: { file: 'flows/upgrade.flow.yaml', key: 'upgrade', name: 'Firewall upgrade', version: 3 },
  mode: 'check',
  fields: [
    { name: 'devices', type: 'host_list', required: true, secret: false, text: 'fw-edge-01' },
    { name: 'api_password', type: 'string', required: false, secret: true, text: '' },
    { name: 'retries', type: 'integer', required: false, secret: false, text: '3' },
    { name: 'dry_run', type: 'boolean', required: false, secret: false, text: 'true' },
  ],
};
const weekdays = {
  id: 's1',
  operation: 'c1',
  name: 'Weekdays at three',
  kind: 'cron',
  cron: '0 3 * * 1-5',
  timezone: 'Europe/Berlin',
  enabled: true,
  inputs: {},
  missed: 'once',
  overlap: 'skip',
  owner: { id: 'u1', login: 'dana' },
  next: '2026-11-16T02:00:00.000Z',
  upcoming: ['2026-11-16T02:00:00.000Z', '2026-11-17T02:00:00.000Z', '2026-11-18T02:00:00.000Z'],
  last: { at: '2026-11-13T02:00:00.000Z', result: 'skipped', detail: 'Run 41 has not ended' },
  createdBy: 'dana',
  createdAt: '2026-11-10T10:00:00.000Z',
  updatedAt: '2026-11-10T10:00:00.000Z',
};

let asked: { key: string; body?: unknown }[];
let routes: Record<string, (body?: unknown) => { status?: number; body?: unknown }>;
beforeEach(() => {
  asked = [];
  window.scrollTo = () => undefined;
  vi.stubGlobal('confirm', () => true);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url.replace('/api/v2', '')}`;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    asked.push({ key, body });
    const answer =
      routes[key]?.(body) ??
      (key.startsWith('GET /schedule-times?')
        ? { body: { times: ['2026-11-16T05:30:00.000Z', '2026-11-17T05:30:00.000Z'] } }
        : { status: 404, body: { error: 'not_found', message: key } });
    const status = answer.status ?? 200;
    return { ok: status < 300, status, json: async () => answer.body } as Response;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const sent = (key: string) => asked.filter((a) => a.key === key).map((a) => a.body);
const page = (me: object, schedules: () => unknown[]) => ({
  'GET /session': () => ({ body: me }),
  'GET /workspaces/net/projects': () => ({ body: [project] }),
  'GET /projects/p1/branches': () => ({ body: { branches: ['main'] } }),
  'GET /operations/c1': () => ({ body: config }),
  'GET /operations/c1/form?': () => ({ body: form }),
  'GET /operations/c1/schedules': () => ({ body: schedules() }),
  'GET /users': () => ({ body: [dana, ci] }),
});
/** AFS-85: the schedules are a tab of the configuration's page. */
const show = (me: object, tab: 'schedules' | 'launch' = 'schedules') =>
  render(<LaunchConfigPage me={me as User} workspace="net" project="core" id="c1" tab={tab} />);
const section = async () =>
  (await screen.findByRole('heading', { name: 'Schedules' })).closest('section') as HTMLElement;

describe('schedules of an operation', () => {
  it('AFS-572: a paused one-time schedule reads paused and resumes; done and off take a new time', async () => {
    const once = (id: string, name: string, extra: object) => ({
      ...weekdays,
      id,
      name,
      kind: 'once',
      cron: undefined,
      enabled: false,
      next: undefined,
      upcoming: [],
      last: undefined,
      onceAt: '2099-11-20T02:00:00.000Z',
      ...extra,
    });
    const past = '2026-11-12T02:00:00.000Z';
    routes = {
      ...page(dana, () => [
        once('s1', 'Core upgrade', {}),
        once('s2', 'Edge upgrade', {
          onceAt: past,
          last: { at: '2026-11-12T02:00:04.000Z', result: 'launched' },
        }),
        once('s3', 'Lab upgrade', { onceAt: past }),
        // Fired once, then given a new time.
        once('s4', 'Site upgrade', { last: { at: past, result: 'launched' } }),
      ]),
      'PATCH /operations/c1/schedules/s1': () => ({ body: {} }),
      'PATCH /operations/c1/schedules/s2': () => ({ body: {} }),
    };
    show(dana);
    const box = await section();
    const card = (name: string) => within(box).findByRole('article', { name });
    const said = async (name: string) => {
      const c = await card(name);
      return [c.querySelector('h3 .badge')?.textContent, !!within(c).queryByText('Resume')];
    };
    expect(await said('Core upgrade')).toEqual(['paused', true]);
    expect(await said('Edge upgrade')).toEqual(['done', false]);
    expect(await said('Lab upgrade')).toEqual(['off', false]);
    expect(await said('Site upgrade')).toEqual(['paused', true]);
    expect((await card('Lab upgrade')).textContent).toContain('this time has passed');
    fireEvent.click(within(await card('Core upgrade')).getByText('Resume'));
    await waitFor(() =>
      expect(sent('PATCH /operations/c1/schedules/s1')).toEqual([{ enabled: true }]),
    );
    // A new time for one that is done turns it on: that is what it is given for.
    fireEvent.click(within(await card('Edge upgrade')).getByText('Change'));
    fireEvent.change(within(await card('Edge upgrade')).getByLabelText(/^At/), {
      target: { value: '2099-12-01T03:00' },
    });
    fireEvent.click(within(await card('Edge upgrade')).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(sent('PATCH /operations/c1/schedules/s2').at(-1)).toMatchObject({
        kind: 'once',
        enabled: true,
      }),
    );
  });

  it('shows one, adds one with its next times, refuses at a field, pauses, hands over', async () => {
    let list: Record<string, unknown>[] = [weekdays];
    let tries = 0;
    routes = {
      ...page(dana, () => list),
      'POST /operations/c1/schedules': (body) => {
        if (tries++ === 0)
          return {
            status: 400,
            body: {
              error: 'invalid',
              message: 'A schedule fires at most once a minute',
              field: 'cron',
            },
          };
        list = [
          ...list,
          { ...weekdays, id: 's2', ...(body as object), upcoming: [], last: undefined },
        ];
        return { status: 201, body: list.at(-1) };
      },
      'PATCH /operations/c1/schedules/s1': (body) => {
        list = list.map((s) => (s.id === 's1' ? { ...s, ...(body as object) } : s));
        return { body: list[0] };
      },
    };
    show(dana);
    const box = await section();
    const one = await within(box).findByRole('article', { name: 'Weekdays at three' });
    expect(within(one).getByText('0 3 * * 1-5')).toBeTruthy();
    expect(within(one).getByText('Run 41 has not ended')).toBeTruthy();
    expect(within(one).getByText('skipped')).toBeTruthy();

    fireEvent.click(within(box).getByRole('button', { name: 'Add schedule' }));
    // AFS-169: no cron is chosen for you: the box is empty, with an example in it.
    expect((within(box).getByLabelText('Cron') as HTMLInputElement).value).toBe('');
    expect(within(box).getByLabelText('Cron').getAttribute('placeholder')).toBe('like 0 3 * * 1-5');
    fireEvent.change(within(box).getByLabelText('Name'), { target: { value: 'Mornings' } });
    fireEvent.change(within(box).getByLabelText('Cron'), { target: { value: '30 6 * * *' } });
    fireEvent.change(within(box).getByLabelText('Time zone'), { target: { value: 'UTC' } });
    expect(await within(box).findByText(/^Next, in your time:/)).toBeTruthy();
    // Secret inputs are not offered: a schedule keeps none.
    expect(within(box).queryByLabelText('api_password')).toBeNull();
    fireEvent.change(within(box).getByLabelText('retries'), { target: { value: '5' } });
    // AFS-153: true or false is picked, as on the launch form.
    const dry = within(box).getByLabelText('dry_run') as HTMLSelectElement;
    expect(dry.tagName).toBe('SELECT');
    expect(dry.options[0]?.textContent).toBe('the start value (true)');
    fireEvent.change(dry, { target: { value: 'false' } });
    fireEvent.click(within(box).getByRole('button', { name: 'Add schedule' }));
    // AFS-140: said once, at the field it is about, which is marked.
    const cron = within(box).getByLabelText('Cron');
    await waitFor(() => expect(cron.getAttribute('aria-invalid')).toBe('true'));
    expect(within(box).getAllByText(/at most once a minute/)).toHaveLength(1);
    expect(within(box).queryByRole('alert')).toBeNull();
    fireEvent.click(within(box).getByRole('button', { name: 'Add schedule' }));
    await within(box).findByRole('article', { name: 'Mornings' });
    expect(sent('POST /operations/c1/schedules').at(-1)).toEqual({
      name: 'Mornings',
      kind: 'cron',
      cron: '30 6 * * *',
      timezone: 'UTC',
      mode: null,
      commit: null,
      missed: 'once',
      overlap: 'skip',
      inputs: { retries: '5', dry_run: 'false' },
    });

    const first = within(box).getByRole('article', { name: 'Weekdays at three' });
    // AFS-142: each button says which schedule it acts on.
    expect(within(first).getByRole('button', { name: 'Change Weekdays at three' })).toBeTruthy();
    expect(within(first).getByRole('button', { name: 'Delete Weekdays at three' })).toBeTruthy();
    fireEvent.click(within(first).getByRole('button', { name: 'Pause Weekdays at three' }));
    await waitFor(() =>
      expect(sent('PATCH /operations/c1/schedules/s1')).toEqual([{ enabled: false }]),
    );
    fireEvent.change(await within(first).findByLabelText('Hand to a service account'), {
      target: { value: 'u3' },
    });
    fireEvent.click(within(first).getByRole('button', { name: 'Hand over' }));
    await waitFor(() =>
      expect(sent('PATCH /operations/c1/schedules/s1').at(-1)).toEqual({ owner: 'u3' }),
    );
  });

  it('renaming one keeps an input it gives empty; the row says the values', async () => {
    const mine = { ...weekdays, inputs: { devices: 'fw-edge-01', retries: '' } };
    routes = {
      ...page(dana, () => [mine]),
      'PATCH /operations/c1/schedules/s1': (body) => ({ body: { ...mine, ...(body as object) } }),
    };
    show(dana);
    const box = await section();
    const one = await within(box).findByRole('article', { name: 'Weekdays at three' });
    expect(one.querySelector('[data-schedule-inputs]')?.textContent).toBe(
      'with devices: fw-edge-01; retries: (empty)',
    );
    const rename = async (typed?: string) => {
      const at = await within(box).findByRole('button', { name: 'Change Weekdays at three' });
      fireEvent.click(at);
      fireEvent.change(await within(box).findByLabelText('Name'), { target: { value: 'Nightly' } });
      for (const value of typed === undefined ? [] : [typed, ''])
        fireEvent.change(within(box).getByLabelText('retries'), { target: { value } });
      const before = sent('PATCH /operations/c1/schedules/s1').length;
      fireEvent.click(within(box).getByRole('button', { name: 'Save' }));
      await waitFor(() =>
        expect(sent('PATCH /operations/c1/schedules/s1').length).toBeGreaterThan(before),
      );
      return sent('PATCH /operations/c1/schedules/s1').at(-1);
    };
    expect(await rename()).toMatchObject({ inputs: { devices: 'fw-edge-01', retries: '' } });
    // Typed in and cleared: the start value, as the field says.
    expect(((await rename('4')) as { inputs: object }).inputs).toEqual({ devices: 'fw-edge-01' });
  });

  it('a value for an input the flow lost is said, and moved or removed in the form (AFS-572)', async () => {
    const mine = {
      ...weekdays,
      inputs: { devices: 'fw-edge-01', site: 'production' },
      unused: [{ name: 'site', why: 'gone' }],
    };
    routes = {
      ...page(dana, () => [mine]),
      'PATCH /operations/c1/schedules/s1': (body) => ({ body: { ...mine, ...(body as object) } }),
    };
    show(dana);
    const box = await section();
    const one = await within(box).findByRole('article', { name: 'Weekdays at three' });
    expect(one.querySelector('[data-schedule-unused]')?.textContent).toBe(
      'It keeps a value for site, and its flow has no such input.It launches nothing at its next time until this is settled: Change removes the value or moves it to another input.',
    );
    const saved = async (press: string) => {
      fireEvent.click(await within(box).findByRole('button', { name: /^Change Weekdays/ }));
      expect(box.querySelector('[data-unused="site"]')?.textContent).toContain('(production)');
      const before = sent('PATCH /operations/c1/schedules/s1').length;
      fireEvent.click(within(box).getByRole('button', { name: press }));
      expect(box.querySelector('[data-unused="site"]')).toBeNull();
      fireEvent.click(within(box).getByRole('button', { name: 'Save' }));
      await waitFor(() =>
        expect(sent('PATCH /operations/c1/schedules/s1').length).toBeGreaterThan(before),
      );
      return (sent('PATCH /operations/c1/schedules/s1').at(-1) as { inputs: object }).inputs;
    };
    expect(await saved('Move it to retries')).toEqual({
      devices: 'fw-edge-01',
      retries: 'production',
    });
    expect(await saved('Remove site')).toEqual({ devices: 'fw-edge-01' });
  });

  it('a value its operation keeps for an input the flow lost is said there too', async () => {
    routes = page(dana, () => [{ ...weekdays, operationUnused: [{ name: 'site', why: 'gone' }] }]);
    show(dana);
    const one = await within(await section()).findByRole('article', { name: 'Weekdays at three' });
    expect(one.querySelector('[data-schedule-unused]')?.textContent).toBe(
      "Its operation keeps a start value for site, and its flow has no such input.It launches nothing at its next time until this is settled: the operation's Launch tab removes its value or moves it to another input.",
    );
  });

  it('the Launch tab names the schedules that would launch nothing (AFS-572)', async () => {
    const schedulesUnused = [{ id: 's1', name: 'Weekdays at three', inputs: ['site'] }];
    routes = {
      ...page(dana, () => []),
      'GET /operations/c1/form?': () => ({ body: { ...form, schedulesUnused } }),
    };
    show(dana, 'launch');
    const link = await screen.findByRole('link', { name: 'Schedules tab' });
    expect(link.getAttribute('href')).toBe('/w/net/core/launch/c1/schedules');
    expect(link.closest('[data-schedules-unused]')?.textContent).toContain(
      'Its schedule Weekdays at three (site) keeps a value',
    );
  });

  it('Delete gives the focus to the heading and says so (AFS-309)', async () => {
    let list: Record<string, unknown>[] = [weekdays];
    routes = {
      ...page(dana, () => list),
      'DELETE /operations/c1/schedules/s1': () => {
        list = [];
        return { status: 204 };
      },
    };
    show(dana);
    const box = await section();
    const del = await within(box).findByRole('button', { name: 'Delete Weekdays at three' });
    del.focus();
    fireEvent.click(del);
    await waitFor(() => expect(within(box).queryByRole('article')).toBeNull());
    expect(document.activeElement).toBe(within(box).getByRole('heading', { name: 'Schedules' }));
    expect(within(box).getByRole('status').textContent).toBe(
      'Deleted the schedule "Weekdays at three"',
    );
  });

  it('AFS-575: an add with no answer says it is not known, shows the list, and asks before a second', async () => {
    let list: Record<string, unknown>[] = [];
    const questions: string[] = [];
    let yes = false;
    vi.stubGlobal('confirm', (question: string) => {
      questions.push(question);
      return yes;
    });
    routes = page(dana, () => list);
    const answering = globalThis.fetch;
    let made = 0;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      if (init.method !== 'POST') return answering(url, init);
      made += 1;
      list = [...list, { ...weekdays, id: `n${made}`, name: 'Nightly check', upcoming: [] }];
      throw new TypeError('Failed to fetch');
    });
    show(dana);
    const box = await section();
    fireEvent.click(await within(box).findByRole('button', { name: 'Add schedule' }));
    fireEvent.change(within(box).getByLabelText('Name'), { target: { value: 'Nightly check' } });
    fireEvent.change(within(box).getByLabelText('Cron'), { target: { value: '0 3 * * *' } });
    fireEvent.click(within(box).getByRole('button', { name: 'Add schedule' }));
    expect(await within(box).findByText(/not known whether this was added/)).toBeTruthy();
    expect(await within(box).findByRole('article', { name: 'Nightly check' })).toBeTruthy();
    expect(questions).toEqual([]);
    fireEvent.click(within(box).getByRole('button', { name: 'Add schedule' }));
    expect(await within(box).findByText('Not added again.')).toBeTruthy();
    expect(questions).toEqual([expect.stringMatching(/may have been added already/)]);
    expect(made).toBe(1);
    yes = true;
    fireEvent.click(within(box).getByRole('button', { name: 'Add schedule' }));
    await waitFor(() => expect(made).toBe(2));
  });

  it('a one-time At is on the clocks of the time zone given (AFS-139)', async () => {
    let list: Record<string, unknown>[] = [];
    routes = {
      ...page(dana, () => list),
      'POST /operations/c1/schedules': (body) => {
        list = [{ ...weekdays, id: 's3', ...(body as object), kind: 'once', upcoming: [] }];
        return { status: 201, body: list[0] };
      },
    };
    show(dana);
    const box = await section();
    fireEvent.click(await within(box).findByRole('button', { name: 'Add schedule' }));
    fireEvent.change(within(box).getByLabelText('Name'), { target: { value: 'Once' } });
    fireEvent.change(within(box).getByLabelText('Runs'), { target: { value: 'once' } });
    fireEvent.change(within(box).getByLabelText('Time zone'), { target: { value: 'UTC' } });
    expect(within(box).getByText('In UTC.')).toBeTruthy();
    fireEvent.change(within(box).getByLabelText('At'), { target: { value: '2026-12-01T04:00' } });
    fireEvent.click(within(box).getByRole('button', { name: 'Add schedule' }));
    await within(box).findByRole('article', { name: 'Once' });
    expect(sent('POST /operations/c1/schedules').at(-1)).toMatchObject({
      kind: 'once',
      timezone: 'UTC',
      onceAt: '2026-12-01T04:00:00.000Z',
    });
  });

  it('AFS-150: the pin it follows, every problem at its field, At in your time', async () => {
    routes = {
      ...page(dana, () => [weekdays]),
      'GET /operations/c1': () => ({ body: { ...config, commit: COMMIT } }),
      [`GET /schedule-times?${new URLSearchParams({ cron: '61 * * * *', timezone: 'Mars/Base', check: '1' })}`]:
        () => ({
          body: {
            times: [],
            problems: [
              { field: 'timezone', message: 'There is no time zone "Mars/Base"' },
              { field: 'cron', message: 'The minute part is out of range' },
            ],
          },
        }),
      'POST /operations/c1/schedules': () => ({
        status: 400,
        body: { error: 'invalid', message: 'devices is required', field: 'inputs.devices' },
      }),
    };
    show(dana);
    const box = await section();
    // A schedule with no commit of its own runs the configuration's pinned one, and says so.
    const one = await within(box).findByRole('article', { name: 'Weekdays at three' });
    expect(one.textContent).toContain("the operation's pinned commit 9f2c1e7ab3d4");
    expect(one.textContent).not.toContain('newest commit');

    fireEvent.click(within(box).getByRole('button', { name: 'Add schedule' }));
    expect(
      within(box).getByText(/Empty: the operation's pinned commit \(9f2c1e7ab3d4\)/),
    ).toBeTruthy();
    fireEvent.change(within(box).getByLabelText('Name'), { target: { value: 'Bad' } });
    fireEvent.change(within(box).getByLabelText('Time zone'), { target: { value: 'Mars/Base' } });
    fireEvent.change(within(box).getByLabelText('Cron'), { target: { value: '61 * * * *' } });
    // Both wrong: both said at once, each at its field; the cron's hint does not repeat the zone.
    await waitFor(() =>
      expect(within(box).getByLabelText('Cron').getAttribute('aria-invalid')).toBe('true'),
    );
    expect(within(box).getByLabelText('Time zone').getAttribute('aria-invalid')).toBe('true');
    expect(within(box).getByText(/in the time zone above/)).toBeTruthy();

    // A refusal about an input is said at that input.
    fireEvent.change(within(box).getByLabelText('Time zone'), { target: { value: 'UTC' } });
    fireEvent.change(within(box).getByLabelText('Cron'), { target: { value: '0 3 * * *' } });
    fireEvent.click(within(box).getByRole('button', { name: 'Add schedule' }));
    const devices = within(box).getByLabelText('devices');
    await waitFor(() => expect(devices.getAttribute('aria-invalid')).toBe('true'));
    expect(within(box).queryByRole('alert')).toBeNull();

    // A one-time At shows the moment in this browser's time.
    fireEvent.change(within(box).getByLabelText('Runs'), { target: { value: 'once' } });
    fireEvent.change(within(box).getByLabelText('At'), { target: { value: '2026-12-01T04:00' } });
    expect(within(box).getByText(/^In your time:/)).toBeTruthy();
  });

  it("works a zone's wall time out to the moment, summer time included (AFS-139)", () => {
    expect(zonedToIso('2026-12-01T04:00', 'UTC')).toBe('2026-12-01T04:00:00.000Z');
    expect(zonedToIso('2026-12-01T04:00', 'Europe/Berlin')).toBe('2026-12-01T03:00:00.000Z');
    expect(zonedToIso('2026-07-01T04:00', 'Europe/Berlin')).toBe('2026-07-01T02:00:00.000Z');
    expect(zonedToIso('2026-07-01T04:00', 'America/New_York')).toBe('2026-07-01T08:00:00.000Z');
    expect(zonedToIso('', 'UTC')).toBe('');
    expect(zonedInput('2026-07-01T02:00:00.000Z', 'Europe/Berlin')).toBe('2026-07-01T04:00');
    expect(zonedInput('2026-12-01T04:00:00.000Z', 'UTC')).toBe('2026-12-01T04:00');
  });

  it("the last fire's run as it stands now, not as it was queued (AFS-139)", async () => {
    routes = page(omar, () => [
      {
        ...weekdays,
        last: {
          at: '2026-11-13T02:00:00.000Z',
          result: 'ok',
          detail: 'Run 4 queued',
          run: 'r4',
          runNumber: 4,
          runState: 'succeeded',
        },
      },
    ]);
    show(omar);
    const box = await section();
    const one = await within(box).findByRole('article', { name: 'Weekdays at three' });
    expect(within(one).getByRole('link', { name: '#4' }).getAttribute('href')).toBe('/runs/r4');
    expect(within(one).queryByText('Run 4 queued')).toBeNull();
    expect(within(one).getByText('went well')).toBeTruthy();
  });

  it('a fire whose flow could not run links each error to its step (AFS-170)', async () => {
    routes = page(omar, () => [
      {
        ...weekdays,
        last: {
          at: '2026-11-13T02:00:00.000Z',
          result: 'failed',
          detail:
            'The flow has 1 error, so it cannot run until it is fixed: Backup: no module is bound.',
          errors: [{ node: 'n-backup', step: 'Backup', message: 'no module is bound' }],
        },
      },
    ]);
    show(omar);
    const box = await section();
    const one = await within(box).findByRole('article', { name: 'Weekdays at three' });
    expect(within(one).getByText(/The flow has 1 error/)).toBeTruthy();
    expect(within(one).getByRole('link', { name: 'Backup' }).getAttribute('href')).toBe(
      '/w/net/core/flow/flows/upgrade.flow.yaml?step=n-backup',
    );
  });

  it('AFS-210: one the server turned off says why; a refusal goes once a change is saved', async () => {
    const off = {
      ...weekdays,
      enabled: false,
      next: undefined,
      upcoming: [],
      offWhy: 'Its flow flows/upgrade.flow.yaml was moved to flows/up.flow.yaml',
    };
    routes = {
      ...page(dana, () => [off]),
      'PATCH /operations/c1/schedules/s1': (body) =>
        (body as { enabled?: boolean }).enabled
          ? {
              status: 400,
              body: { error: 'invalid', message: 'There is no flow flows/upgrade.flow.yaml' },
            }
          : { body: off },
    };
    show(dana);
    const box = await section();
    const one = await within(box).findByRole('article', { name: 'Weekdays at three' });
    expect(within(one).getByText(/Turned off by the server: its flow flows\/upgrade/)).toBeTruthy();
    fireEvent.click(within(one).getByRole('button', { name: 'Resume Weekdays at three' }));
    expect((await within(box).findByRole('alert')).textContent).toContain('There is no flow');
    fireEvent.click(within(one).getByRole('button', { name: 'Change Weekdays at three' }));
    await waitFor(() => expect(within(box).queryByRole('alert')).toBeNull());
  });

  it('one whose owner cannot sign in does not run: why, and the way on (AFS-572)', async () => {
    const gone = (how: string) => ({ ...weekdays, owner: { id: 'u9', login: 'rita', gone: how } });
    routes = { ...page(dana, () => [gone('deleted')]), 'GET /users': () => ({ body: [dana] }) };
    show(dana);
    const one = await within(await section()).findByRole('article', { name: 'Weekdays at three' });
    expect(within(one).getByRole('status').textContent).toBe(
      'It does not run: its owner rita no longer exists. Hand it to a service account or yourself below.',
    );
    expect(within(one).getByText('Next').nextElementSibling?.textContent).toBe('does not run');
    // No service account on this server: it is theirs to take.
    routes['PATCH /operations/c1/schedules/s1'] = () => ({ body: weekdays });
    fireEvent.change(await within(one).findByLabelText('Hand to a service account or yourself'), {
      target: { value: dana.id },
    });
    fireEvent.click(within(one).getByRole('button', { name: 'Hand over' }));
    await waitFor(() =>
      expect(sent('PATCH /operations/c1/schedules/s1')).toEqual([{ owner: dana.id }]),
    );
    cleanup();
    routes = page(omar, () => [gone('disabled')]);
    show(omar);
    expect((await screen.findByText(/It does not run/)).textContent).toContain(
      'rita is disabled. An administrator can hand it to a service account, or enable them again.',
    );
  });

  it('an operator reads them and changes nothing', async () => {
    routes = page(omar, () => [weekdays]);
    show(omar);
    const box = await section();
    const one = await within(box).findByRole('article', { name: 'Weekdays at three' });
    expect(within(box).queryByRole('button', { name: 'Add schedule' })).toBeNull();
    expect(within(one).queryByRole('button')).toBeNull();
  });
});
