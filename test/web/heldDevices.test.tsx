// AFS-422: a launch whose pick only partly survives asks, names the devices it runs on and those it
// does not, and launches again with exactly those; declined, the refusal stands.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../src/web/api';
import { launchHeld } from '../../src/web/heldDevices';

const refusal = () =>
  new ApiError(422, 'confirm_devices', 'Confirm the devices', {
    form: {
      devices: { run: ['fw-01'], dropped: [{ name: 'fw-07', why: 'not in hosts.yml' }] },
    } as never,
  });

afterEach(() => vi.restoreAllMocks());

describe('launchHeld', () => {
  it('asks, then launches with exactly the devices that remain', async () => {
    const asked: string[] = [];
    vi.spyOn(window, 'confirm').mockImplementation((text) => {
      asked.push(String(text));
      return true;
    });
    const bodies: { devices?: string[] }[] = [];
    const launch = vi.fn(async (_id: string, body: { devices?: string[] }) => {
      bodies.push(body);
      if (!body.devices) throw refusal();
      return 'run-1';
    });
    expect(await launchHeld('op-1', {}, launch)).toBe('run-1');
    expect(asked[0]).toMatch(/^Run on 1 device: fw-01\? Not on fw-07 \(not in hosts\.yml\)\./);
    expect(bodies).toEqual([{}, { devices: ['fw-01'] }]);
  });

  it('declined: the refusal stands and nothing runs', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    const launch = vi.fn(async () => {
      throw refusal();
    });
    await expect(launchHeld('op-1', {}, launch)).rejects.toThrow('Confirm the devices');
    expect(launch).toHaveBeenCalledTimes(1);
  });
});
