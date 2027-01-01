// Serves the web application: the files Vite built (dist/web), and the same page for every
// address that is a page of the application, so a link to a project opens the project. The
// files are few and small: they are read once, at start.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { SummaryHtml } from './config';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * What a page of the application may load and do: its own files and its own server, nothing
 * else; nobody may put it in a frame.
 * AFS-419: with trusted summaries, a summary's style attributes and https pictures too. Still no
 * <style> element and no script: `style-src-attr` opens attributes only.
 */
const policyOf = (summaries: SummaryHtml) =>
  [
    "default-src 'self'",
    summaries === 'trusted' ? "img-src 'self' data: https:" : "img-src 'self' data:",
    "style-src 'self'",
    ...(summaries === 'trusted' ? ["style-src-attr 'unsafe-inline'"] : []),
    "script-src 'self'",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ');

/**
 * The page that is only the designer (viewer.html): shown in a frame of the application, so
 * this server's own pages may frame it; its icons are a font, its exported picture a blob.
 * AFS-420: its Run panel renders summaries too, so trusted opens them there as on the pages.
 */
const viewerPolicyOf = (summaries: SummaryHtml) =>
  [
    "default-src 'self'",
    summaries === 'trusted' ? "img-src 'self' data: blob: https:" : "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "style-src 'self'",
    ...(summaries === 'trusted' ? ["style-src-attr 'unsafe-inline'"] : []),
    "script-src 'self'",
    "connect-src 'self'",
    "frame-ancestors 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');

/**
 * AFS-199: the API reference (apidocs.html, Scalar): shown in a frame of the application, and
 * its styles are partly set by its script, so inline styles are allowed there. Nothing else
 * differs from the application's pages: scripts, requests and fonts stay this server's.
 */
const APIDOCS_POLICY = [
  "default-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self'",
  "frame-ancestors 'self'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

/** Addresses that are the server's own, never a page: an unknown one is a JSON 404. */
const NOT_PAGES = /^\/(api|git|healthz|readyz)(\/|$)/;

interface WebFile {
  body: Buffer;
  type: string;
  etag: string;
  /** Its name carries a hash of its content: it never changes, a browser may keep it. */
  immutable: boolean;
}

export type WebHandler = (request: FastifyRequest, reply: FastifyReply) => FastifyReply | undefined;

/**
 * Reads the built application from `dir`. Gives a handler that answers a request when it is for
 * a file or a page of the application and gives undefined when it is not; or undefined when
 * there is no built application (a server run from source without `just build`).
 */
export function webHandler(
  dir: string,
  /** AFS-419: the summary HTML level in use, read at each page (a setting that changes at once). */
  summaries: () => SummaryHtml = () => 'safe',
): WebHandler | undefined {
  if (!existsSync(join(dir, 'index.html'))) return undefined;
  const files = new Map<string, WebFile>();
  const walk = (folder: string, prefix: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(folder, entry.name), `${prefix}${entry.name}/`);
      else if (entry.isFile()) {
        const body = readFileSync(join(folder, entry.name));
        files.set(`${prefix}${entry.name}`, {
          body,
          type: TYPES[extname(entry.name).toLowerCase()] ?? 'application/octet-stream',
          etag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`,
          immutable: prefix === '/assets/',
        });
      }
    }
  };
  walk(dir, '/');
  const index = files.get('/index.html') as WebFile;

  return (request, reply) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return undefined;
    const path = request.url.split('?')[0] ?? '/';
    if (NOT_PAGES.test(path)) return undefined;
    // AFS-588: 1.3 wrote these addresses into NetBox's journal and into mails.
    if (/^\/actions(\/|$)/.test(path))
      return reply.redirect(request.url.replace(/^\/actions/, '/operations'), 301);
    // Only what was read at start is served: an address cannot name a file outside the folder.
    let file = files.get(path);
    if (!file) {
      // Something that looks like one of the application's files and is not there is missing,
      // not a page. A page's address may end like a file too (a flow's is its file's path), so
      // only where the application's files are: at the top and in /assets.
      if (/^\/(assets\/.*|[^/]+\.[A-Za-z0-9]{1,12})$/.test(path)) return undefined;
      file = index;
    }
    reply
      .header('content-type', file.type)
      .header('etag', file.etag)
      .header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'same-origin')
      .header('cache-control', file.immutable ? 'public, max-age=31536000, immutable' : 'no-cache');
    if (path === '/viewer.html' || path === '/apidocs.html')
      reply
        .header(
          'content-security-policy',
          path === '/viewer.html' ? viewerPolicyOf(summaries()) : APIDOCS_POLICY,
        )
        .header('x-frame-options', 'SAMEORIGIN');
    else if (file === index || file.type.startsWith('text/html'))
      reply
        .header('content-security-policy', policyOf(summaries()))
        .header('x-frame-options', 'DENY');
    if (request.headers['if-none-match'] === file.etag) return reply.code(304).send();
    return reply.send(file.body);
  };
}
