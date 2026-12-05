// The container's health check (AFS-35): /healthz of the server in this container, over HTTPS
// with its own certificate (self-signed at first start, so not checked here: this is the server's
// own address), or plain HTTP behind a proxy (AFS_TLS=off).
// AFS-331: a worker (`worker`, with AFS_SERVER_URL) answers no port: it is healthy while it goes
// round its heartbeat, which touches `health` in its data folder every 15 s.
import { statSync } from 'node:fs';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { join } from 'node:path';

if (process.env.AFS_SERVER_URL) {
  let age = Number.POSITIVE_INFINITY;
  try {
    age = Date.now() - statSync(join(process.env.AFS_WORKER_DATA_DIR ?? '/data', 'health')).mtimeMs;
  } catch {}
  process.exit(age < 90_000 ? 0 : 1);
}

const tls = (process.env.AFS_TLS ?? 'on').toLowerCase() !== 'off';
const port = Number(process.env.AFS_PORT ?? (tls ? 8443 : 8080));
const ask = tls ? https : http;
const req = ask(
  { host: '127.0.0.1', port, path: '/healthz', timeout: 4000, rejectUnauthorized: false },
  (reply) => process.exit(reply.statusCode === 200 ? 0 : 1),
);
req.on('error', () => process.exit(1));
req.on('timeout', () => req.destroy(new Error('timeout')));
req.end();
