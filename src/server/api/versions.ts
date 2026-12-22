// AFS-435 (ADR-0044 §1): the REST API's versions. /api/v2 is the API 2.0 clients speak; until
// the web app, the designer and the collection have moved to it, /api/v1 keeps answering in full,
// and both reach the same routes: a v2 address is read as its v1 twin before the router sees it.
// Rights, scope and audit are those of the route, so neither version reaches more than the other.
// When v1 shrinks to its 1.3.1 facade, the routes move to v2 and this turns around.
import { FEATURES, type ServerMeta, serverMeta } from '../meta';

export const API_VERSIONS = ['v2', 'v1'] as const;
export type ApiVersion = (typeof API_VERSIONS)[number];

const V2 = /^\/api\/v2(?=\/|\?|$)/;

/**
 * The address the router looks up: a v2 address as its v1 twin. `/api/v2/meta` is not one: what
 * a server speaks is read at the version-free /api/meta, and v1's meta says only v1.
 */
export function routedUrl(url: string): string {
  if (!V2.test(url) || /^\/api\/v2\/meta(?=\?|$)/.test(url)) return url;
  return url.replace(V2, '/api/v1');
}

/** The version a request was made to, by the address it sent (before any rewrite). */
export function versionOf(originalUrl: string): ApiVersion | undefined {
  if (V2.test(originalUrl)) return 'v2';
  if (/^\/api\/v1(?=\/|\?|$)/.test(originalUrl)) return 'v1';
  return undefined;
}

export interface ApiMeta extends Omit<ServerMeta, 'features'> {
  /**
   * The versions this server serves, newest first, with what a client may rely on in each. A
   * client made for v2 reads this before its first write and refuses to write when v2 is missing.
   */
  apis: {
    v2: { features: string[] };
    // Gains `deprecated` and the routes of its 1.3.1 facade when v1 shrinks to it (ADR-0044 §2).
    v1: { features: string[] };
  };
}

/** What `GET /api/meta` answers: the server, and each API version it serves. */
export function apiMeta(): ApiMeta {
  const { features: _features, ...server } = serverMeta();
  return {
    ...server,
    apis: {
      v2: { features: [...FEATURES] },
      v1: { features: [...FEATURES] },
    },
  };
}
