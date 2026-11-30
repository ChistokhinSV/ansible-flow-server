// A route that also previews (ADR-0040: inventory changes, save to library) records its entry
// itself, only when it changed something: a preview asked at each keystroke is not an action.
// Its refusals are still recorded by the audit hook (routes.ts, `self`).
import type { FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import { viaMcp } from '../mcp/mark';
import { recordAudit } from './store';

export async function recordOwnAudit(
  db: Kysely<Schema>,
  request: FastifyRequest,
  entry: {
    action: string;
    object: { type: string; id?: string; name?: string };
    detail: Record<string, unknown>;
    status?: number;
  },
): Promise<void> {
  const user = request.user;
  await recordAudit(db, {
    actor: user ? { id: user.id, login: user.login } : null,
    ...(user?.token ? { token: user.token.id } : {}),
    source: viaMcp(request) ? 'mcp' : user?.token ? 'api' : 'ui',
    action: entry.action,
    object: entry.object,
    result: 'ok',
    status: entry.status ?? 201,
    ip: request.ip,
    request: request.id,
    detail: { ...entry.detail, ...(user?.token ? { token: user.token.name } : {}) },
  });
}
