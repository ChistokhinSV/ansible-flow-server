// AFS-422: a launch of a flow that wraps a playbook, held to the devices that remain of the pick.
import { ApiError } from './api';
import { ask } from './confirm';

const names = (list: readonly string[]) =>
  list.length > 10
    ? `${list.slice(0, 10).join(', ')} and ${list.length - 10} more`
    : list.join(', ');

/**
 * AFS-422: a launch of a flow that wraps a playbook whose pick only partly survives the inventory
 * and the limit: the person is asked whether it runs on the devices that remain, and it is
 * launched again with exactly those. Declined: the refusal stands, and the page says it.
 */
export async function launchHeld<B extends { devices?: string[] }, T>(
  id: string,
  body: B,
  launch: (id: string, body: B) => Promise<T>,
): Promise<T> {
  try {
    return await launch(id, body);
  } catch (e) {
    const devices =
      e instanceof ApiError && e.code === 'confirm_devices' ? e.details.form?.devices : undefined;
    if (!devices) throw e;
    const not = devices.dropped.map((d) => `${d.name} (${d.why})`).join(', ');
    const yes = await ask(
      `Run on ${devices.run.length === 1 ? '1 device' : `${devices.run.length} devices`}: ${names(devices.run)}? Not on ${not}.`,
      { yes: 'Run on these' },
    );
    if (!yes) throw e;
    return await launch(id, { ...body, devices: devices.run });
  }
}
