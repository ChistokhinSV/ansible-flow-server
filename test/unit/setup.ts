// AFS-245: the server's tests check every answer a route gives against the schema the catalog
// says it answers with (helpers/answers.ts). Each app the tests build gets the check; a test whose
// requests had a wrong answer fails with what was wrong.
import { randomUUID } from 'node:crypto';
import { afterEach, expect, vi } from 'vitest';
import { IDEMPOTENT_ROUTES } from '../../src/server/api/idempotency';
import { checkAnswers, problems } from './helpers/answers';

vi.mock('../../src/server/app', async (real) => {
  const app = await real<typeof import('../../src/server/app')>();
  return {
    ...app,
    buildApp: (...args: Parameters<typeof app.buildApp>) => {
      const built = app.buildApp(...args);
      checkAnswers(built);
      // AFS-435: a run start by a program at /api/v2 sends an Idempotency-Key, as a real client
      // does: one is added where a test sends none. Tests of the key itself send theirs, or
      // `x-test-keyless` to be refused without one.
      built.addHook('onRequest', async (request) => {
        const h = request.headers;
        if (h['idempotency-key'] !== undefined || h['x-test-keyless'] !== undefined) return;
        if (IDEMPOTENT_ROUTES.has(`${request.method} ${request.routeOptions.url}`))
          h['idempotency-key'] = randomUUID();
      });
      return built;
    },
  };
});

afterEach(() => {
  const found = problems.splice(0);
  expect(found, 'answers that are not what api/catalog.ts says').toEqual([]);
});
