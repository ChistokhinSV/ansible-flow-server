// AFS-472: how a job's report goes to the server. Whole, as one request, where that works. A proxy
// before the server may take only small requests (nginx: 1 MB unless told otherwise): then the
// report goes in pieces the server puts together (`POST /api/v1/worker/jobs/:id/pieces`), under the
// same number, so nothing of it is lost and nothing is kept twice.
import { randomUUID } from 'node:crypto';
import type { Logger } from '../log';
import { type Reply, type ServerClient, Unreachable } from './client';
import type { Route, Sent } from './outbox';

/** The first size of a piece, and the smallest: base64 in a JSON body is a third larger. */
const PIECE = 512 * 1024;
const LEAST = 16 * 1024;
/** A large report that got no answer this often goes in pieces: some proxies just hang up. */
const UNANSWERED = 2;

type Said = { error?: string; message?: string } | undefined;

/** The server's answer when it may not be the server's at all: nothing is known then. */
export const unknownYet = (status: number) =>
  status === 408 || status === 425 || status === 429 || status >= 500;

export class Reports {
  /** Bodies of this size or more were not taken whole. */
  private tooLarge = Number.POSITIVE_INFINITY;
  private piece = PIECE;
  /** The server does not know pieces (an older one). */
  private noPieces = false;
  private unanswered = { key: '', times: 0 };

  constructor(
    private readonly client: ServerClient,
    private readonly log: Logger,
  ) {}

  /** `refused`: the server refused the worker's token. */
  async send(
    run: string,
    lease: string,
    route: Route,
    body: unknown,
    refused: () => void,
  ): Promise<Sent> {
    const text = Buffer.from(JSON.stringify(body));
    const path = `/api/v1/worker/jobs/${encodeURIComponent(run)}`;
    const key = `${run} ${route} ${text.length}`;
    let reply: Reply<Said> | undefined;
    try {
      if (text.length < this.tooLarge || this.noPieces)
        reply = await this.client.call<Said>('POST', `${path}/${route}`, { body, lease });
      const status = reply?.status ?? 413;
      // Too large, or refused by something before the server (its own refusals say why).
      const elsewhere = status >= 400 && status < 500 && status !== 401 && !reply?.body?.error;
      if ((status === 413 || (elsewhere && !unknownYet(status))) && !this.noPieces)
        reply = (await this.inPieces(path, lease, route, text)) ?? reply;
      if (!reply && this.noPieces) {
        // Not tried whole yet: it only got no answer twice, which an outage does too.
        reply = await this.client.call<Said>('POST', `${path}/${route}`, { body, lease });
      }
      if (!reply) return 'too-large';
    } catch (e) {
      if (!(e instanceof Unreachable)) throw e;
      if (this.unanswered.key !== key) this.unanswered = { key, times: 0 };
      this.unanswered.times += 1;
      if (this.unanswered.times >= UNANSWERED && text.length > PIECE && !this.noPieces)
        this.tooLarge = Math.min(this.tooLarge, text.length);
      return 'unreachable';
    }
    const { status } = reply;
    if (status === 200) return 'ok';
    if (status === 401) {
      refused();
      return 'gone';
    }
    if (status === 409) {
      const kept = /batch after (\d+) first/.exec(reply.body?.message ?? '')?.[1];
      if (reply.body?.error === 'out_of_order' && kept) return { after: Number(kept) };
      this.log.warn(
        { run, why: reply.body?.message },
        "The server says the job is not this worker's any more",
      );
      return 'gone';
    }
    if (unknownYet(status)) return 'unreachable';
    this.log.warn({ run, route, status, why: reply.body?.message }, 'The server refused a report');
    return status === 413 ? 'too-large' : 'refused';
  }

  /** The server's answer to the whole, sent in pieces; undefined when it does not take pieces. */
  private async inPieces(
    path: string,
    lease: string,
    entry: Route,
    text: Buffer,
  ): Promise<Reply<Said> | undefined> {
    for (;;) {
      const upload = randomUUID();
      const of = Math.max(1, Math.ceil(text.length / this.piece));
      let reply: Reply<Said> | undefined;
      for (let index = 0; index < of; index++) {
        const data = text.subarray(index * this.piece, (index + 1) * this.piece).toString('base64');
        reply = await this.client.call<Said>('POST', `${path}/pieces`, {
          body: { entry, upload, index, of, data },
          lease,
        });
        if (reply.status !== 200) break;
      }
      const status = reply?.status;
      // More than the server takes at all, in whatever pieces.
      if (status === 413 && reply?.body?.error === 'too_large') return undefined;
      if (status === 413 && this.piece > LEAST) {
        this.piece = Math.max(LEAST, Math.floor(this.piece / 2));
        continue;
      }
      if (status === 413) return undefined;
      if (status === 404) {
        this.noPieces = true;
        return undefined;
      }
      // A piece the server does not have any more: all of them again, later.
      if (status === 409 && reply?.body?.error === 'pieces')
        throw new Unreachable('The server lost a piece of a report');
      // From here on a report this large goes in pieces at once.
      if (this.tooLarge > text.length)
        this.log.info(
          { bytes: text.length, piece: this.piece },
          'The server, or a proxy before it, does not take a report this large: it goes in pieces',
        );
      this.tooLarge = Math.min(this.tooLarge, text.length);
      return reply;
    }
  }
}
