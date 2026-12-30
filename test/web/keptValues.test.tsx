// AFS-571: a value an operation keeps for an input its flow no longer has is said, and one press
// removes it or moves it; a save says it too.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { unusedWords } from '../../src/web/afterSave';
import { UnusedValues } from '../../src/web/unusedValues';
import { UpgradeReportPage } from '../../src/web/upgradeReport';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const answers = (body: unknown) => {
  const sent: unknown[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit = {}) => {
    if (init.body) sent.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  return sent;
};
const inputs = { devices: ['fw-01'], site: 'production' };
const shown = (more: object = {}) => {
  const settled = vi.fn();
  render(
    <UnusedValues
      config="c1"
      name="Firewall rules"
      inputs={inputs}
      unused={[{ name: 'site', why: 'gone' }]}
      fields={[{ name: 'devices' }, { name: 'location' }, { name: 'token', secret: true }]}
      mayChange
      onChanged={settled}
      {...more}
    />,
  );
  return settled;
};

it('moves the value to an input that has none, or removes it, in one press', async () => {
  const sent = answers({});
  const settled = shown();
  expect(screen.getByRole('status').textContent).toContain(
    "Firewall rules keeps a start value for site (production), and its flow has no such input. It does not start until this is settled, so the flow's own default is not used in its place.",
  );
  // Neither an input that has a value nor a secret one takes it.
  expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([
    'Remove site',
    'Move it to location',
  ]);
  fireEvent.click(screen.getByRole('button', { name: 'Move it to location' }));
  await waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('button', { name: 'Remove site' }));
  await waitFor(() => expect(settled).toHaveBeenCalledTimes(2));
  expect(sent).toEqual([
    { inputs: { devices: ['fw-01'], location: 'production' }, was: { inputs } },
    { inputs: { devices: ['fw-01'] }, was: { inputs } },
  ]);
});

it('a stored secret is only forgotten, and who may not change the flow presses nothing', async () => {
  const sent = answers({});
  const settled = shown({ unused: [{ name: 'api_token', why: 'gone', stored: true }] });
  fireEvent.click(screen.getByRole('button', { name: 'Remove api_token' }));
  await waitFor(() => expect(settled).toHaveBeenCalled());
  expect(sent).toEqual([{ storedInputs: { api_token: null } }]);
  cleanup();
  shown({ mayChange: false });
  expect(screen.queryByRole('button')).toBeNull();
});

it('the save and the Upgrade report name the value and whose it is', async () => {
  const kept = { operation: 'c1', operationName: 'Firewall rules', why: 'gone' as const };
  expect(unusedWords(undefined)).toBe('');
  expect(
    unusedWords([
      { ...kept, name: 'site' },
      { ...kept, name: 'site', schedule: 'Nightly' },
    ]),
  ).toBe(
    ' The operation Firewall rules keeps values the flow takes no more: site (a start value) and site (its schedule Nightly). Its runs do not start until they are removed or moved to another input on its page.',
  );
  answers({
    publications: [],
    schedules: [],
    unusedValues: [{ ...kept, name: 'site', workspaceKey: 'net', projectKey: 'fw' }],
  });
  render(<UpgradeReportPage />);
  const link = await screen.findByRole('link', { name: 'net/fw · Firewall rules' });
  expect(link.getAttribute('href')).toBe('/w/net/fw/launch/c1');
  expect(link.closest('tr')?.textContent).toContain('sitea start value');
});
