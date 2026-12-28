// R1T2-10: a JSON list of devices, taken by a launch, was refused by schedules and published runs.
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { INPUT_VALUE, listInputs } from '../../src/server/launch/listInputs';

it('a list of an input is read as its JSON text, of one item too; other kinds are refused', async () => {
  const app = Fastify();
  app.post(
    '/run',
    {
      preValidation: listInputs,
      schema: {
        body: {
          type: 'object',
          properties: { inputs: { type: 'object', additionalProperties: INPUT_VALUE(100) } },
        },
      },
    },
    async (request) => request.body,
  );
  const send = (inputs: unknown) =>
    app.inject({ method: 'POST', url: '/run', payload: { inputs } as object });
  const got = await send({
    two: ['fw-01', 'core 01'],
    one: ['core 01'],
    none: [],
    text: 'fw-01',
    unset: null,
  });
  expect(got.json().inputs).toEqual({
    two: '["fw-01","core 01"]',
    one: '["core 01"]',
    // Given empty, whatever its kind; null is not given (R2T2-8, R2T2-11).
    none: '',
    text: 'fw-01',
  });
  expect((await send({ map: { a: 1 } })).statusCode).toBe(400);
  await app.close();
});
