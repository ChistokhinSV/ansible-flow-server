import type { preValidationHookHandler } from 'fastify';

/**
 * AFS-254: inputs given as JSON lists (`["fw-01", "fw-02"]`) as the text a form's field holds for
 * them. Before the request is checked: the check turns a list of one item into its bare text, and
 * refused two where only texts were taken. An empty list is the input given empty, whatever its kind:
 * as `[]` it reached a text as those two characters. `null` is no value: the input is not given.
 */
export const listInputs: preValidationHookHandler = async (request) => {
  const inputs = (request.body as { inputs?: unknown } | null | undefined)?.inputs;
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) return;
  const given = inputs as Record<string, unknown>;
  for (const [name, value] of Object.entries(given))
    if (value === null) delete given[name];
    else if (
      Array.isArray(value) &&
      value.every((v) => typeof v === 'string' || typeof v === 'number')
    )
      given[name] = value.length ? JSON.stringify(value) : '';
};

/** What an input is given as: a text, or a JSON list of texts and numbers. */
export const INPUT_VALUE = (most: number) => ({
  anyOf: [
    { type: 'string', maxLength: most },
    { type: 'array', maxItems: 10_000, items: { type: ['string', 'number'] } },
  ],
});
