// AFS-331 (ADR-0041 §1.4): how a worker speaks to its server. HTTPS with the certificate checked
// against the system's authorities and AFS_CA_FILE, always. A pinned fingerprint
// (AFS_SERVER_FINGERPRINT, and those the heartbeat names) also lets a self-signed certificate
// through: the pin adds trust, it never turns the check off. Nothing is sent on a connection
// before its certificate passed. Plain HTTP only to localhost (tests), no redirects, the worker
// token only in the Authorization header.
import { createWriteStream } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { Agent, request as httpsRequest, type RequestOptions } from 'node:https';
import type { Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { checkServerIdentity, connect, type TLSSocket } from 'node:tls';
import { normalFingerprint } from './config';

/** The server could not be reached (network, TLS, a timeout): the worker is out of contact. */
export class Unreachable extends Error {}

/**
 * AFS-499: the server answered, with a certificate this worker does not trust (it was replaced, or
 * something else answers at the address): nothing was sent.
 */
export class CertificateRefused extends Unreachable {}

export interface Reply<T> {
  status: number;
  body: T | undefined;
}

export interface ClientOptions {
  base: URL;
  /** The fingerprints a certificate may also be trusted by (normalized). */
  pins: () => ReadonlySet<string>;
  /** The worker token now (it rotates). */
  token: () => string | undefined;
  timeoutMs?: number;
}

/** Whether a server's certificate is trusted: by the authorities and its name, or by a pin. */
export function trusted(
  socket: Pick<TLSSocket, 'authorized' | 'getPeerCertificate'>,
  host: string,
  pins: ReadonlySet<string>,
): { ok: boolean; why?: string } {
  const cert = socket.getPeerCertificate();
  if (!cert?.raw) return { ok: false, why: 'The server showed no certificate' };
  if (socket.authorized && !checkServerIdentity(host, cert)) return { ok: true };
  const fp = cert.fingerprint256 ? normalFingerprint(cert.fingerprint256) : undefined;
  if (fp && pins.has(fp)) return { ok: true };
  return {
    ok: false,
    why: pins.size
      ? `The server's certificate did not match: it is neither trusted nor the pinned one (AFS_SERVER_FINGERPRINT)${fp ? `, and its SHA-256 is ${fp}. Compare it with the one on the Server certificate page before you pin it` : ''}`
      : "The server's certificate did not match an authority this worker trusts: give its authority (AFS_CA_FILE) or pin it (AFS_SERVER_FINGERPRINT)",
  };
}

/** An agent whose connections are handed over only once their certificate passed. */
class CheckedAgent extends Agent {
  constructor(private readonly pins: () => ReadonlySet<string>) {
    super({ keepAlive: true, maxSockets: 64 });
  }

  override createConnection(
    options: RequestOptions,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const o = options as RequestOptions & { servername?: string };
    const host = String(o.servername ?? o.hostname ?? o.host ?? '');
    // The check is ours (below), with the same authorities: only so that a pinned self-signed
    // certificate can be taken at all.
    const socket = connect({ ...(options as object), rejectUnauthorized: false } as never);
    let done = false;
    const end = (err: Error | null) => {
      if (done) return;
      done = true;
      if (err) {
        socket.destroy();
        callback?.(err, socket);
      } else callback?.(null, socket);
    };
    socket.once('secureConnect', () => {
      const verdict = trusted(socket, host, this.pins());
      end(verdict.ok ? null : new CertificateRefused(verdict.why));
    });
    socket.once('error', (e) => end(e));
    return undefined;
  }
}

export class ServerClient {
  private readonly agent: CheckedAgent | undefined;
  readonly base: URL;

  constructor(private readonly options: ClientOptions) {
    this.base = options.base;
    this.agent = options.base.protocol === 'https:' ? new CheckedAgent(options.pins) : undefined;
  }

  private open(
    method: string,
    path: string,
    headers: Record<string, string>,
    timeoutMs: number,
    body?: string,
  ): Promise<IncomingMessage> {
    const url = new URL(path, this.base);
    // A path is the worker's own; it never takes the worker anywhere else.
    if (url.origin !== this.base.origin) throw new Error(`Not the server's address: ${path}`);
    const token = this.options.token();
    const all: Record<string, string> = {
      accept: 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined
        ? {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(body)),
          }
        : {}),
      ...headers,
    };
    return new Promise((resolve, reject) => {
      const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
      const req = send(
        url,
        { method, headers: all, ...(this.agent ? { agent: this.agent } : {}) },
        resolve,
      );
      req.setTimeout(timeoutMs, () =>
        req.destroy(new Unreachable('The server did not answer in time')),
      );
      req.on('error', (e) =>
        reject(
          e instanceof Unreachable
            ? e
            : new Unreachable(`The server cannot be reached: ${e.message}`),
        ),
      );
      req.end(body);
    });
  }

  /** A JSON call. Throws Unreachable when the server cannot be reached; a status is an answer. */
  async call<T>(
    method: 'GET' | 'POST',
    path: string,
    options: { body?: unknown; lease?: string; timeoutMs?: number } = {},
  ): Promise<Reply<T>> {
    const timeoutMs = options.timeoutMs ?? this.options.timeoutMs ?? 60_000;
    const reply = await this.open(
      method,
      path,
      options.lease ? { 'x-afs-lease': options.lease } : {},
      timeoutMs,
      options.body === undefined ? undefined : JSON.stringify(options.body),
    );
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of reply) chunks.push(chunk as Buffer);
    } catch (e) {
      throw new Unreachable(`The server's answer broke off: ${(e as Error).message}`);
    }
    const status = reply.statusCode ?? 0;
    // A redirect is not followed: it would take the token elsewhere.
    if (status >= 300 && status < 400)
      throw new Unreachable(
        `The server answered with a redirect (${status}): check AFS_SERVER_URL`,
      );
    const text = Buffer.concat(chunks).toString('utf8');
    let body: T | undefined;
    if (text && /json/.test(String(reply.headers['content-type'] ?? ''))) {
      try {
        body = JSON.parse(text) as T;
      } catch {
        body = undefined;
      }
    }
    // A proxy's own error page is an outage, not the server's answer.
    if (status === 502 || status === 503 || status === 504) {
      const said = (body as { message?: string } | undefined)?.message;
      if (!said) throw new Unreachable(`The server is not reachable (${status})`);
    }
    return { status, body };
  }

  /** A file from the server into `file`; the status when it is not 200. */
  async download(path: string, lease: string, file: string, timeoutMs = 600_000): Promise<number> {
    const reply = await this.open('GET', path, { 'x-afs-lease': lease, accept: '*/*' }, timeoutMs);
    const status = reply.statusCode ?? 0;
    if (status !== 200) {
      reply.resume();
      return status;
    }
    try {
      await pipeline(reply, createWriteStream(file, { mode: 0o600 }));
    } catch (e) {
      throw new Unreachable(`The download broke off: ${(e as Error).message}`);
    }
    return 200;
  }

  close(): void {
    this.agent?.destroy();
  }
}
