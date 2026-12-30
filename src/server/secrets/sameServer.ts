// AFS-574: a kept secret was given for one server. When the address it goes to becomes another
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

/**
 * The server of a repository's address as a git credential is bound to it (scheme, host and port);
 * undefined for what is no such address. A bare host name is meant as https.
 */
export function gitServer(address: string): string | undefined {
  const text = address.trim();
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    return /^https?:$/.test(url.protocol) && url.hostname && !url.password ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/** The servers typed or sent, each once; `wrong`: the first that is none. */
export function gitServers(given: string[]): { servers: string[]; wrong?: string } {
  const servers = new Set<string>();
  for (const one of given.map((s) => s.trim()).filter(Boolean)) {
    const server = gitServer(one);
    if (!server) return { servers: [], wrong: one };
    servers.add(server);
  }
  return { servers: [...servers].sort() };
}

export const notGitServer = (what: string): string =>
  `"${what.slice(0, 60)}" is not the address of a Git server: write it like https://git.example.net`;

/** What a change of the Git servers without the secret is refused with, and what the form says. */
export const serverAgain = (what: string, none = false): string =>
  none
    ? `The ${what} kept here was given for no Git server yet: give the ${what} again to have it sent to one`
    : `The ${what} kept here was given for the Git servers before: give the ${what} again to have it sent to another`;
