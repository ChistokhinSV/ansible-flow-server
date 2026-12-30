// A git token or a login is sent only to the servers it was given for. The address a project reads
// from is set by whoever manages the workspace, who was never told the secret: without this, a
// project pointed at a server of their own had it sent there. The servers are named when the
// credential is made, or learned from the first repository it opens; another one needs the secret
// again. A login is most often for devices, and nobody thinks of Git when saving one: it goes to no
// Git server until one is named on it, with the password. An SSH key is not bound: signing in with one gives nothing away.
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import { GIT_KINDS } from './kinds';
import { gitServer } from './sameServer';

type Db = Kysely<Schema>;
/** Kept with the fields that are not secret, and given out beside them (`servers`). */
const SERVERS = 'servers';

/** A stored row's visible fields, and the servers a git credential is sent to. */
export function openFields(json: string): { fields: Record<string, string>; servers: string[] } {
  const { [SERVERS]: servers, ...fields } = JSON.parse(json) as Record<string, string>;
  return { fields, servers: servers ? servers.split(' ') : [] };
}
export const closeFields = (fields: Record<string, string>, servers: string[]): string =>
  JSON.stringify(servers.length ? { ...fields, [SERVERS]: servers.join(' ') } : fields);

const isGitKind = (kind: string) => (GIT_KINDS as string[]).includes(kind);

const rowOf = (db: Db, id: string) =>
  db
    .selectFrom('credential')
    .select(['id', 'name', 'kind', 'fields_json'])
    .where('id', '=', id)
    .executeTakeFirst();

/** Why a credential is not sent to the server of `gitUrl`; undefined when it may be. */
export async function elsewhereProblem(
  db: Db,
  credentialId: string,
  gitUrl: string,
): Promise<string | undefined> {
  const to = /^https?:\/\//i.test(gitUrl) ? gitServer(gitUrl) : undefined;
  const row = to ? await rowOf(db, credentialId) : undefined;
  if (!row || !to || !isGitKind(row.kind)) return undefined;
  const { servers } = openFields(row.fields_json);
  if (servers.includes(to)) return undefined;
  if (!servers.length)
    return row.kind === 'login'
      ? `The login "${row.name}" names no Git server, so it is not sent to ${to}. Change "${row.name}": add ${to} to its Git servers and give its password again`
      : undefined;
  const secret = row.kind === 'git_token' ? 'token' : 'password';
  return `The credential "${row.name}" was given for ${servers.join(' and ')}, so it is not sent to ${to}. Choose a credential made for ${to}, or change "${row.name}": add ${to} to its Git servers and give its ${secret} again`;
}

/** Remembers the server a credential opened a repository on, when it is bound to none yet. */
export async function bindFirst(db: Db, credentialId: string, gitUrl: string): Promise<void> {
  const to = /^https?:\/\//i.test(gitUrl) ? gitServer(gitUrl) : undefined;
  const row = to ? await rowOf(db, credentialId) : undefined;
  if (!row || !to || !isGitKind(row.kind)) return;
  const { fields, servers } = openFields(row.fields_json);
  if (servers.length) return;
  await db
    .updateTable('credential')
    .set({ fields_json: closeFields(fields, [to]) })
    .where('id', '=', row.id)
    // Saved by someone meanwhile: theirs stays.
    .where('fields_json', '=', row.fields_json)
    .execute();
}

/**
 * At each start: the credentials an earlier version left are bound to the servers of all projects
 * that sign in with them, so that these go on. A token no project ever read with is left open; a
 * login is not sent without a server, so what a project of that version names for it counts.
 */
export async function bindUsed(db: Db): Promise<number> {
  const rows = await db
    .selectFrom('project as p')
    .innerJoin('credential as c', 'c.id', 'p.git_credential_id')
    .select(['c.id', 'c.kind', 'c.fields_json', 'p.git_url', 'p.commit_id'])
    .where('c.kind', 'in', GIT_KINDS)
    .execute();
  let bound = 0;
  for (const id of new Set(rows.map((r) => r.id))) {
    const uses = rows.filter((r) => r.id === id);
    const json = uses[0]?.fields_json as string;
    const { fields, servers } = openFields(json);
    if (servers.length || !uses.some((u) => u.commit_id || u.kind === 'login')) continue;
    const to = uses.map((u) => gitServer(u.git_url)).filter((s) => s !== undefined);
    if (!to.length) continue;
    await db
      .updateTable('credential')
      .set({ fields_json: closeFields(fields, [...new Set(to)].sort()) })
      .where('id', '=', id)
      .where('fields_json', '=', json)
      .execute();
    bound++;
  }
  return bound;
}
