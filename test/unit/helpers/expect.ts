// AFS-436: a real run started by a token at /api/v2 says which plan it runs: a v2 client asks the
// check with the same body first and sends its `expect`. Tests of other things start runs that way.

/** The check that answers for a run start's address, or undefined for any other address. */
export function checkUrlOf(url: string): string | undefined {
  const [path = '', query] = url.split('?');
  const checked = /\/(launch|run)$/.test(path)
    ? path.replace(/\/(launch|run)$/, '/check')
    : /\/relaunch$/.test(path)
      ? `${path}/check`
      : undefined;
  return checked && (query ? `${checked}?${query}` : checked);
}

/**
 * The body with the check's `expect`, when the address starts a run and the check answers one;
 * otherwise the body as it was (the start then says what is wrong itself).
 */
export async function withExpect(
  ask: (url: string, payload: object) => Promise<{ status: number; body: unknown }>,
  url: string,
  payload: object | undefined,
): Promise<object | undefined> {
  const check = checkUrlOf(url);
  if (!check || (payload && 'expect' in payload)) return payload;
  const answer = await ask(check, payload ?? {});
  const expect = (answer.body as { expect?: unknown } | undefined)?.expect;
  return answer.status === 200 && typeof expect === 'string' ? { ...payload, expect } : payload;
}
