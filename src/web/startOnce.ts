// R5T8-2: a run start whose answer is lost (the connection broke, the server restarted) may have
// started a run. Every start from the pages carries an Idempotency-Key (server/api/idempotency.ts):
// it is sent again with the same key, and the server answers with the run it made, never a second
// one. With no answer at all the page says that it does not know, and the key is kept: the next
// press asks with it first, so a run that did start is shown before another is.
import { type AskOptions, ask } from './confirm';

/** What a request came back with; undefined where a caller has none: the answer was lost. */
export interface StartAnswer {
  ok: boolean;
  status: number;
  data: unknown;
  /** The server answered with what an earlier request with this key made. */
  replayed?: boolean;
}

type Send = (body: unknown, key: string) => Promise<StartAnswer | undefined>;

export const START_UNKNOWN =
  'The server did not answer: it is not known whether the run started. Look in Runs, or press again: a run that did start is shown, not started a second time.';

/** How long the page waits before each resend (ms). */
export const RESEND_MS = [1000, 3000, 10_000];

const KEPT = 'afs-unanswered-starts';
/** The server keeps a key a day; one near its end no longer says anything. */
const KEPT_MS = 23 * 60 * 60 * 1000;

type Kept = Record<string, { key: string; at: number }>;
// Beside the storage: a browser may refuse it, and this page must still remember.
let here: Kept = {};

function kept(): Kept {
  let stored: Kept = {};
  try {
    stored = JSON.parse(sessionStorage.getItem(KEPT) ?? '{}') as Kept;
  } catch {
    // Refused or damaged: what this page remembers is all there is.
  }
  return Object.fromEntries(
    Object.entries({ ...here, ...stored }).filter(([, v]) => Date.now() - v.at < KEPT_MS),
  );
}

function keep(path: string, key: string | undefined): void {
  const all = kept();
  if (key) all[path] = { key, at: all[path]?.key === key ? all[path].at : Date.now() };
  else delete all[path];
  here = all;
  try {
    sessionStorage.setItem(KEPT, JSON.stringify(all));
  } catch {
    // This page remembers it.
  }
}

/** Not crypto.randomUUID: a page served over plain HTTP does not have it. */
const newKey = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');

const errorOf = (a: StartAnswer) => (a.data as { error?: string } | undefined)?.error;
/** No answer of the server itself: none at all, or a proxy's for a server it did not reach. */
const lost = (a: StartAnswer | undefined) =>
  !a || (a.status >= 500 && !errorOf(a)) || errorOf(a) === 'idempotency_in_progress';

async function sent(
  send: Send,
  body: unknown,
  key: string,
): Promise<{ answer?: StartAnswer; resent: boolean }> {
  for (let i = 0; ; i++) {
    const answer = await send(body, key);
    if (!lost(answer)) return { answer, resent: i > 0 };
    const wait = RESEND_MS[i];
    if (wait === undefined) return { resent: true };
    await new Promise((go) => setTimeout(go, wait));
  }
}

/**
 * Starts a run at `path`, once. undefined: no answer came, and whether it started is not known
 * (START_UNKNOWN). A start before this one that got no answer and did make a run is asked about:
 * no opens that run, yes starts another (`again`: its body, when it differs).
 */
export async function startOnce(
  path: string,
  body: unknown,
  send: Send,
  options: {
    ask?: (question: string, options: AskOptions) => Promise<boolean>;
    again?: unknown;
  } = {},
): Promise<StartAnswer | undefined> {
  const before = kept()[path]?.key;
  const key = before ?? newKey();
  // Kept from the start: a page closed while it waits has not heard the answer either.
  keep(path, key);
  const { answer, resent } = await sent(send, body, key);
  if (!answer) return undefined;
  const other = errorOf(answer) === 'idempotency_mismatch';
  if (before && (answer.replayed || other)) {
    const run = answer.data as { number?: number; mode?: string } | undefined;
    const yes = await (options.ask ?? ask)(
      other
        ? 'The start before this one did reach the server, though its answer was lost: look in Runs for its run. Start another run?'
        : `The start before this one got no answer here, but it did start a run${run?.number ? ` (run #${run.number})` : ''}. Start another run${run?.mode === 'real' ? ', for real' : ''}?`,
      { yes: 'Start another', no: other ? 'Cancel' : 'Open that run', cancelFirst: true },
    );
    if (!yes) {
      if (!other) {
        keep(path, undefined);
        return answer;
      }
      return {
        ok: false,
        status: 409,
        data: {
          error: 'not_started',
          message: 'Nothing more was started. Look in Runs for the run before.',
        },
      };
    }
    keep(path, undefined);
    return startOnce(path, options.again ?? body, send, options);
  }
  // A refusal says nothing of an earlier try (a sign-in that ended is said before the key is looked
  // at), and a failure of the server may have come after the run was made: the key still knows.
  if (answer.ok || (!before && !resent && answer.status < 500)) keep(path, undefined);
  return answer;
}
