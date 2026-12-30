// AFS-572: a message whose every recipient is gone, disabled or without an address is told to
// somebody else, never to nobody in silence: whose the run is, else the flow's operators, else the
// administrators. The message says why they get it, and so does the delivery log; when nobody at
// all can be told, that is in the log too.
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import type { Message } from './channels';
import {
  adminContacts,
  type Contact,
  type FlowPlace,
  operatorContacts,
  placesOf,
  usersById,
} from './recipients';
import { smtpSettings } from './settings';
import { enqueue, type Outgoing } from './store';
import type { EventKind, Untold } from './types';

type Db = Kysely<Schema>;
type Event = { kind: EventKind; message: Message; run?: string; dedupe?: string };

/** "ed2 no longer exists, NOC has nobody in it who can be told". */
export const untoldWords = (untold: readonly Untold[]): string =>
  `${untold
    .slice(0, 5)
    .map((u) => `${u.name} ${u.why}`)
    .join(', ')}${untold.length > 5 ? ` and ${untold.length - 5} more` : ''}`;

/** The message with why this person gets it: at its end, for programs, and for the log. */
export const saidWhy = (message: Message, why: string): Message => ({
  ...message,
  text: `${message.text}\n\n${why}`,
  payload: { ...message.payload, toldInstead: why },
  why,
});

/** The first of these who can be told, and what they are to the flow. */
export async function insteadOf(
  db: Db,
  place: FlowPlace,
  /** Whose the run is (their id). */
  owner?: string,
): Promise<{ to: Outgoing[]; as: string }> {
  const steps: [string, () => Promise<Contact[]>][] = [
    ...(owner
      ? [['it is yours', () => usersById(db, [owner], place)] as [string, () => Promise<Contact[]>]]
      : []),
    ['you operate this flow', () => operatorContacts(db, place)],
    ['you administer this server', () => adminContacts(db)],
  ];
  for (const [as, who] of steps) {
    const to = placesOf(await who());
    if (to.length) return { to, as };
  }
  return { to: [], as: '' };
}

/**
 * Writes an event for these places; with none, for who is told instead. `missing`: who should have
 * been told and cannot be. `named`: somebody chose them (an operation, an approval); without that
 * a server that sends no mail is not reminded of it at every event.
 */
export async function tell(
  db: Db,
  event: Event,
  to: Outgoing[],
  or: {
    place: FlowPlace;
    owner?: string;
    missing: string;
    named: boolean;
    /** Nobody chose to hear of it: with no mail set, "told to nobody" is nothing to keep. */
    unasked?: true;
  },
): Promise<void> {
  if (to.length) {
    await enqueue(db, event, to);
    return;
  }
  const mail = !!(await smtpSettings(db));
  const quiet = !or.named && !mail;
  const found = await insteadOf(db, or.place, or.owner);
  const instead = quiet ? found.to.filter((p) => p.channel !== 'email') : found.to;
  if (instead.length)
    await enqueue(
      db,
      {
        ...event,
        message: saidWhy(
          event.message,
          `You get this because nobody it was for can be told (${or.missing}), and ${found.as}.`,
        ),
      },
      instead,
    );
  else if (!quiet && (mail || !or.unasked))
    await enqueue(
      db,
      {
        ...event,
        untold: `Told to nobody: ${or.missing}, and no operator or administrator has an address`,
      },
      [{ channel: 'email', recipient: 'nobody', target: '' }],
    );
}

/** The administrators' own events (certificate, streams, workers): none can be told is in the log. */
export async function tellAdministrators(db: Db, event: Event): Promise<void> {
  const to = placesOf(await adminContacts(db));
  if (to.length || !(await smtpSettings(db))) await enqueue(db, event, to);
  else
    await enqueue(
      db,
      { ...event, untold: 'Told to nobody: no administrator has an email address or webhook' },
      [{ channel: 'email', recipient: 'nobody', target: '' }],
    );
}
