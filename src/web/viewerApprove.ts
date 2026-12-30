// A decision made on the canvas's approval card, sent to the server for the run the card showed. The
// card hears whether it was taken: it said "Sent: approved" after a refusal, and when the server did
// not answer at all.
import type { HostMessage, WebviewMessage } from '@ansible-flow/core/protocol';
import { personFetch } from './person';

/** `reqId` and `run` are of a designer after the pinned one: an older canvas sends neither. */
export type Decision = Extract<WebviewMessage, { type: 'approve' }> & {
  reqId?: number;
  run?: string;
};

export async function decideShown(
  asked: Decision,
  shown: string | undefined,
  send: (message: HostMessage) => void,
  decided: () => void,
): Promise<void> {
  // One that takes no answer hears a refusal as a notice.
  const answer = (error?: string) => {
    const { reqId } = asked;
    if (reqId !== undefined)
      send({ type: 'ack', reqId, ok: !error, ...(error ? { error } : {}) } as HostMessage);
    else if (error) send({ type: 'notify', level: 'error', text: error });
  };
  if (!shown || (asked.run !== undefined && asked.run !== shown))
    return answer('Another run is shown by now: nothing was decided');
  const { node, decision, comment, evidenceVersion } = asked;
  let reply: Response;
  try {
    reply = await personFetch(
      `/api/v2/runs/${encodeURIComponent(shown)}/approvals/${encodeURIComponent(node)}`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          decision,
          ...(comment ? { comment } : {}),
          ...(evidenceVersion ? { evidenceVersion } : {}),
        }),
      },
    );
  } catch {
    // It may have got there: not said to be refused.
    return answer(
      'The server does not answer: the decision may not have been taken. Look at the run before you decide again.',
    );
  }
  if (reply.ok) {
    answer();
    decided();
    return;
  }
  const said = (await reply.json().catch(() => undefined)) as { message?: string } | undefined;
  answer(said?.message ?? 'The decision was not taken');
}
