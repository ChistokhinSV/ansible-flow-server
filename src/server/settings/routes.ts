// AFS-200 (ADR-0041 §4): the server's settings over HTTP, for administrators:
//   GET   /api/v1/admin/settings   every setting: its value, where it comes from, what waits
//   PATCH /api/v1/admin/settings   {values}: set (a string), reset (null), drop a pending value
//                                  ({discard: true}); all or none, 409 or 422 with a problem each
import type { FastifyInstance, FastifyReply } from 'fastify';
import { administrator } from '../auth/guards';
import { viaMcp } from '../mcp/mark';
import type { ServerSettings } from './settings';
import type { SettingChange } from './types';

// The routes are always there, so the catalog and the audit list hold them; an app built without
// the settings (in tests, without serve.ts) answers 503 instead of guessing a config.
export function registerSettings(app: FastifyInstance, settings: ServerSettings | undefined): void {
  const unavailable = (reply: FastifyReply) =>
    reply.code(503).send({ error: 'unavailable', message: 'The server settings are not loaded' });

  app.get('/api/v1/admin/settings', async (request, reply) => {
    if (!administrator(request, reply)) return reply;
    if (!settings) return unavailable(reply);
    return settings.view();
  });

  app.patch<{ Body: { values: Record<string, SettingChange> } }>(
    '/api/v1/admin/settings',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['values'],
          properties: {
            values: {
              type: 'object',
              minProperties: 1,
              maxProperties: 100,
              additionalProperties: {
                // AFS-345: null first, as a const: Fastify's Ajv coerces types, and a string
                // branch tried first turned a reset (null) into an empty value set here.
                anyOf: [
                  { const: null },
                  { type: 'string', maxLength: 4000 },
                  {
                    type: 'object',
                    additionalProperties: false,
                    required: ['discard'],
                    properties: { discard: { const: true } },
                  },
                ],
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const me = administrator(request, reply);
      if (!me) return reply;
      if (!settings) return unavailable(reply);
      const result = await settings.change(request.body.values, {
        id: me.id,
        login: me.login,
        name: me.name,
        source: viaMcp(request) ? 'mcp' : me.token ? 'api' : 'ui',
        request: request.id,
        ip: request.ip,
      });
      if (result.ok) return result.view;
      const first = result.problems[0];
      return reply.code(result.status).send({
        error: result.status === 409 ? 'conflict' : 'invalid',
        message:
          result.problems.length === 1
            ? (first?.message ?? 'Not saved')
            : `Not saved: ${result.problems.length} problems`,
        ...(first?.field ? { field: first.field } : {}),
        problems: result.problems,
      });
    },
  );
}
