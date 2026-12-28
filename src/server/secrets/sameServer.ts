// R2T4-7: a kept secret was given for one server. When the address it goes to becomes another
// server, whoever changes it gives the secret again: otherwise someone who may change the address,
// but was never told the secret, could have it sent to a server of their own. No server code here:
// the pages ask with the same rule.

const PORTS: Record<string, string> = { 'ldap:': '389', 'ldaps:': '636' };

function serverOf(address: string | undefined): string {
  const text = (address ?? '').trim().toLowerCase();
  if (!text) return '';
  try {
    // A registry is named by its host alone.
    const url = new URL(text.includes('://') ? text : `https://${text}`);
    return `${url.protocol}//${url.hostname}:${url.port || PORTS[url.protocol] || ''}`;
  } catch {
    return text;
  }
}

/** Whether two addresses are one server: the scheme, the host and the port; a path is not asked. */
export const sameServer = (before: string | undefined, after: string | undefined): boolean =>
  serverOf(before) === serverOf(after);

/** The hint at the secret's box; the refusal itself is said there too, so this one is short. */
export const AGAIN_HINT = 'The address is another server now: give it again.';

/** What a change of the address without the secret is refused with, and what the forms say. */
export const secretAgain = (what: string): string =>
  `The address is another server now, and the ${what} kept here was given for the one before: give the ${what} again`;
