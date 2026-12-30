// Credentials: what a run or a look at a repository needs to prove who it is. Each belongs to a
// workspace, has a kind that says what it holds, and keeps its secret part sealed with the
// master key. The secret part goes in and never comes out through the API: `reveal` is for the
// server's own use (handing it to git, later to a run).
import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import { resealDirectories } from '../auth/ldap/directories';
import { resealProviders } from '../auth/oidc/providers';
import type { Schema } from '../db/schema';
import { inventoryNaming } from '../inventories/store';
import { resealStoredInputs } from '../launch/storedInputs';
import { SEALED_SETTINGS, settingContext } from '../notify/settings';
import { resealHookSecrets } from '../projects/store';
import { resealSettings } from '../settings/settings';
import { resealSinks } from '../stream/store';
import { open, seal } from './crypto';
import { closeFields, openFields } from './gitBinding';
import {
  ADDRESS_FIELD,
  type CredentialKind,
  envNameProblem,
  envValueProblem,
  fieldProblem,
  fieldValue,
  GIT_KINDS,
  KINDS,
  LOCKED_KEY,
  privateKeyLocked,
  privateKeyProblem,
  SPEC,
  sshUserProblem,
  steersClient,
} from './kinds';
import type { MasterKey } from './masterKey';
import { SecretReadError } from './providers/http';
import { SecretResolver } from './providers/resolver';
import { getSecretProvider, listSecretProviders, resealSecretProviders } from './providers/store';
import {
  PROVIDER_KIND_NAME,
  providerWords,
  type RefShown,
  refProblem,
  type SecretRef,
} from './providers/types';
import { gitServers, notGitServer, sameServer, secretAgain, serverAgain } from './sameServer';

export type { CredentialKind } from './kinds';
export { GIT_KINDS, KINDS } from './kinds';

/** The most one secret value may be: a private key with room to spare. */
const MAX_VALUE = 64 * 1024;
const MAX_VARIABLES = 100;

export interface Credential {
  id: string;
  workspace: string;
  name: string;
  kind: CredentialKind;
  description?: string;
  /** The part that is not secret (a user name, a registry's host). */
  fields: Record<string, string>;
  /**
   * The Git servers a git token or a login is sent to as a project's sign-in, each like
   * https://git.example.net. Absent: none yet, the first repository it opens decides.
   */
  servers?: string[];
  /** The names of the secret parts it holds; for `env`, the names of its variables. */
  has: string[];
  /**
   * AFS-241: the secret parts taken from a secret provider, by name. The path is given only to
   * the workspace's administrators; others see which provider.
   */
  refs?: Record<string, RefShown>;
  /** How many projects (for their repository) and operations use it. */
  usedBy: number;
  /**
   * AFS-150: what uses it, by name (given to administrators, who may delete it): a project's
   * repository, or an operation (with its project's key, for a link).
   */
  uses?: CredentialUse[];
  createdAt: string;
  updatedAt: string;
}

/** A credential with its secret part, for the server's own use only. */
export interface Revealed {
  kind: CredentialKind;
  name: string;
  fields: Record<string, string>;
  secret: Record<string, string>;
  /** AFS-241: the secret parts read from a provider: the provider in words, by part. */
  from?: Record<string, string>;
}

export class CredentialError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'taken' | 'in_use',
    message: string,
    /** AFS-140: the field the problem is about, so a page shows it there. */
    readonly field?: string,
  ) {
    super(message);
    this.name = 'CredentialError';
  }
}

export interface CredentialUse {
  /** AFS-360 (R1E5-1): `environment`, an environment that pushes its images with it. */
  kind: 'project' | 'launch' | 'environment';
  /** The project's key; for an operation, the key of its project; empty for an environment. */
  project: string;
  /** The operation's or the environment's id. */
  id?: string;
  name: string;
}

export interface CredentialInput {
  name: string;
  kind: CredentialKind;
  description?: string;
  fields?: Record<string, string>;
  secret: Record<string, string>;
  /** The Git servers it is for (a git token or a login). */
  servers?: string[];
  /** AFS-241: secret parts taken from a secret provider, by name (they are not in `secret`). */
  refs?: Record<string, SecretRef>;
}

type Db = Kysely<Schema>;
type Row = Schema['credential'];
const now = () => new Date().toISOString();
const context = (id: string) => `credential:${id}`;
const invalid = (message: string, field?: string) => new CredentialError('invalid', message, field);
/** AFS-140: a field's name as the form labels it. */
const LABEL: Record<string, string> = {
  username: 'a user name',
  password: 'a password',
  privateKey: 'a private key',
  token: 'a token',
  host: 'a registry host',
  url: 'an AWX address',
};

function checkedName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > 100)
    throw invalid('A name of 1 to 100 characters is needed.', 'name');
  return trimmed;
}

/** The public and secret parts as the kind allows them; throws what is wrong, in words. */
function checked(
  kind: CredentialKind,
  fields: Record<string, string> = {},
  secret: Record<string, string>,
  /** AFS-241: the secret parts taken from a provider: they count as given. */
  fromProvider: string[] = [],
  /**
   * AFS-498: what a saved credential has already: the names of its variables (kept, whatever they
   * are), and whether its secret stays as it is (a locked key saved before can still be renamed; `valuesKept`: its values, whatever its references).
   */
  saved: { names?: string[]; secretKept?: boolean; valuesKept?: boolean; username?: string } = {},
): { fields: Record<string, string>; secret: Record<string, string> } {
  const spec = SPEC[kind];
  if (!spec) throw invalid(`There is no kind ${kind}: use one of ${KINDS.join(', ')}`);
  const text = (value: unknown, what: string, max: number) => {
    if (typeof value !== 'string') throw invalid(`${what} must be text`);
    if (value.length > max) throw invalid(`${what} is too long`, what);
    return value;
  };
  if (kind === 'env') {
    const names = Object.keys(secret);
    if (Object.keys(fields).length) throw invalid('Variables have no other fields');
    for (const name of fromProvider)
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,99}$/.test(name))
        throw invalid(`"${name.slice(0, 40)}" is not a variable name`);
    if (!names.length && !fromProvider.length) throw invalid('Give at least one variable');
    if (names.length + fromProvider.length > MAX_VARIABLES)
      throw invalid(`At most ${MAX_VARIABLES} variables`);
    for (const name of [...names, ...fromProvider]) {
      const problem = saved.names?.includes(name) ? undefined : envNameProblem(name);
      if (problem) throw invalid(problem);
    }
    for (const name of names) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,99}$/.test(name))
        throw invalid(`"${name.slice(0, 40)}" is not a variable name`);
      text(secret[name], `The value of ${name}`, MAX_VALUE);
      // AFS-150: a variable set to nothing is most likely a value forgotten.
      if (secret[name] === '') throw invalid(`${name} has no value: give one, or remove it`);
      const problem = saved.valuesKept ? undefined : envValueProblem(name, secret[name] ?? '');
      if (problem) throw invalid(problem);
    }
    return { fields: {}, secret };
  }
  const cleanFields: Record<string, string> = {};
  for (const [name, value] of Object.entries(fields)) {
    if (!spec.fields.includes(name))
      throw invalid(`A ${kind} credential has no field "${name.slice(0, 40)}"`);
    const trimmed = fieldValue(name, text(value, name, 500));
    const problem = fieldProblem(name, trimmed);
    if (problem) throw invalid(problem, name);
    if (trimmed) cleanFields[name] = trimmed;
  }
  const cleanSecret: Record<string, string> = {};
  for (const [name, value] of Object.entries(secret)) {
    if (!spec.secret.includes(name))
      throw invalid(`A ${kind} credential has no secret "${name.slice(0, 40)}"`);
    if (text(value, name, MAX_VALUE)) cleanSecret[name] = value;
  }
  for (const name of fromProvider)
    if (!spec.secret.includes(name))
      throw invalid(`A ${kind} credential has no secret "${name.slice(0, 40)}"`, name);
  for (const name of spec.required)
    if (!(cleanFields[name] ?? cleanSecret[name]) && !fromProvider.includes(name))
      throw invalid(`This credential needs ${LABEL[name] ?? name}.`, name);
  const keyProblem = cleanSecret.privateKey ? privateKeyProblem(cleanSecret.privateKey) : undefined;
  if (keyProblem) throw invalid(keyProblem, 'privateKey');
  // One saved before may stay: a run signs in with it as before, only git refuses it.
  const user = kind === 'ssh_key' ? cleanFields.username : undefined;
  const userProblem = user && user !== saved.username ? sshUserProblem(user) : undefined;
  if (userProblem) throw invalid(userProblem, 'username');
  if (
    !saved.secretKept &&
    cleanSecret.privateKey &&
    !cleanSecret.passphrase &&
    !fromProvider.includes('passphrase') &&
    privateKeyLocked(cleanSecret.privateKey)
  )
    throw invalid(LOCKED_KEY, 'passphrase');
  return { fields: cleanFields, secret: cleanSecret };
}

/** The Git servers a credential is given for, as kept. */
function checkedServers(kind: CredentialKind, given: string[]): string[] {
  const { servers, wrong } = gitServers(given);
  if (wrong !== undefined) throw invalid(notGitServer(wrong), 'servers');
  if (servers.length && !GIT_KINDS.includes(kind))
    throw invalid('Only a git token or a login is given for Git servers', 'servers');
  return servers;
}

const refsOf = (row: Pick<Row, 'refs_json'>): Record<string, SecretRef> =>
  row.refs_json ? (JSON.parse(row.refs_json) as Record<string, SecretRef>) : {};

const credentialOf = (row: Row, usedBy = 0): Credential => {
  const refs = refsOf(row);
  const { fields, servers } = openFields(row.fields_json);
  return {
    id: row.id,
    workspace: row.workspace_id,
    name: row.name,
    kind: row.kind as CredentialKind,
    ...(row.description ? { description: row.description } : {}),
    fields,
    ...(servers.length ? { servers } : {}),
    has: JSON.parse(row.has_json) as string[],
    ...(Object.keys(refs).length
      ? {
          refs: Object.fromEntries(
            Object.entries(refs).map(([name, { provider, ...path }]) => [name, { provider, path }]),
          ),
        }
      : {}),
    usedBy,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

/**
 * AFS-241: credentials as one person may see them: each reference names its provider (name and
 * kind); its path only when `paths` (the workspace's administrators, who fix a broken one).
 */
export async function shownRefs(db: Db, list: Credential[], paths: boolean): Promise<Credential[]> {
  if (!list.some((c) => c.refs)) return list;
  const providers = new Map((await listSecretProviders(db)).map((p) => [p.key, p]));
  return list.map((c) =>
    c.refs
      ? {
          ...c,
          refs: Object.fromEntries(
            Object.entries(c.refs).map(([name, r]) => {
              const p = providers.get(r.provider);
              const shown: RefShown = {
                provider: r.provider,
                ...(p ? { providerName: p.name, kind: p.kind } : {}),
                ...(paths && r.path ? { path: r.path } : {}),
              };
              return [name, shown];
            }),
          ),
        }
      : c,
  );
}

/**
 * AFS-241: the references as kept: each to a provider that exists and is open to the workspace,
 * in the shape its kind takes. Checked when saved; read only when a run starts.
 */
async function checkedRefs(
  db: Db,
  workspaceId: string,
  refs: Record<string, SecretRef> | undefined,
): Promise<Record<string, SecretRef>> {
  const out: Record<string, SecretRef> = {};
  for (const [name, ref] of Object.entries(refs ?? {})) {
    if (!ref || typeof ref !== 'object' || typeof ref.provider !== 'string')
      throw invalid(`${name}: name the secret provider it is read from`, name);
    const provider = await getSecretProvider(db, ref.provider);
    if (!provider?.workspaces.includes(workspaceId))
      throw invalid(
        `${name}: there is no secret provider "${String(ref.provider).slice(0, 40)}" open to this workspace`,
        name,
      );
    const problem = refProblem(provider.kind, ref);
    if (problem) throw invalid(`${name}: ${problem}`, name);
    const clean: SecretRef = { provider: provider.key };
    for (const [part, v] of Object.entries(ref))
      if (part !== 'provider' && typeof v === 'string' && v.trim()) clean[part] = v.trim();
    out[name] = clean;
  }
  return out;
}

/** A credential's stored part without what is taken from a provider. */
const withoutRefs = (secret: Record<string, string>, refs: Record<string, SecretRef>) =>
  Object.fromEntries(Object.entries(secret).filter(([n]) => !(n in refs)));

async function uses(db: Db): Promise<Map<string, number>> {
  const rows = await db
    .selectFrom('project')
    .select(['git_credential_id', (eb) => eb.fn.countAll().as('n')])
    .where('git_credential_id', 'is not', null)
    .groupBy('git_credential_id')
    .execute();
  const used = new Map(rows.map((row) => [row.git_credential_id as string, Number(row.n)]));
  const launches = await db
    .selectFrom('launch_config_credential')
    .select(['credential_id', (eb) => eb.fn.countAll().as('n')])
    .groupBy('credential_id')
    .execute();
  for (const row of launches)
    used.set(row.credential_id, (used.get(row.credential_id) ?? 0) + Number(row.n));
  // AFS-360 (R1E5-1): an environment's pushes are a use too: its delete is refused for them.
  const pushes = await db
    .selectFrom('environment')
    .select(['registry_credential_id', (eb) => eb.fn.countAll().as('n')])
    .where('registry_credential_id', 'is not', null)
    .groupBy('registry_credential_id')
    .execute();
  for (const row of pushes) {
    const id = row.registry_credential_id as string;
    used.set(id, (used.get(id) ?? 0) + Number(row.n));
  }
  return used;
}

export async function listCredentials(db: Db, workspaceId: string): Promise<Credential[]> {
  const rows = await db
    .selectFrom('credential')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .orderBy('name')
    .execute();
  const used = await uses(db);
  return rows.map((row) => credentialOf(row, used.get(row.id) ?? 0));
}

/** AFS-150: what uses each credential of a workspace, by name. */
export async function credentialUses(
  db: Db,
  workspaceId: string,
): Promise<Map<string, CredentialUse[]>> {
  const out = new Map<string, CredentialUse[]>();
  const add = (credential: string, use: CredentialUse) =>
    out.set(credential, [...(out.get(credential) ?? []), use]);
  const projects = await db
    .selectFrom('project')
    .select(['git_credential_id', 'key', 'name'])
    .where('workspace_id', '=', workspaceId)
    .where('git_credential_id', 'is not', null)
    .orderBy('name')
    .execute();
  for (const p of projects)
    add(p.git_credential_id as string, { kind: 'project', project: p.key, name: p.name });
  const configs = await db
    .selectFrom('launch_config_credential as u')
    .innerJoin('launch_config as c', 'c.id', 'u.config_id')
    .innerJoin('project as p', 'p.id', 'c.project_id')
    .select(['u.credential_id', 'c.id', 'c.name', 'p.key'])
    .where('p.workspace_id', '=', workspaceId)
    .orderBy('c.name')
    .execute();
  for (const c of configs)
    add(c.credential_id, { kind: 'launch', project: c.key, id: c.id, name: c.name });
  const environments = await db
    .selectFrom('environment')
    .select(['registry_credential_id', 'id', 'name'])
    .where('workspace_id', '=', workspaceId)
    .where('registry_credential_id', 'is not', null)
    .orderBy('name')
    .execute();
  for (const e of environments)
    add(e.registry_credential_id as string, {
      kind: 'environment',
      project: '',
      id: e.id,
      name: e.name,
    });
  return out;
}

export async function getCredential(db: Db, id: string): Promise<Credential | undefined> {
  const row = await db.selectFrom('credential').selectAll().where('id', '=', id).executeTakeFirst();
  return row ? credentialOf(row, (await uses(db)).get(row.id) ?? 0) : undefined;
}

export async function createCredential(
  db: Db,
  key: MasterKey,
  workspaceId: string,
  input: CredentialInput,
): Promise<Credential> {
  const name = checkedName(input.name);
  const refs = await checkedRefs(db, workspaceId, input.refs);
  const { fields, secret } = checked(
    input.kind,
    input.fields,
    withoutRefs(input.secret, refs),
    Object.keys(refs),
  );
  const servers = checkedServers(input.kind, input.servers ?? []);
  if (
    !(await db
      .selectFrom('workspace')
      .select('id')
      .where('id', '=', workspaceId)
      .executeTakeFirst())
  )
    throw new CredentialError('not_found', 'No such workspace');
  const id = randomUUID();
  const at = now();
  const row: Row = {
    id,
    workspace_id: workspaceId,
    name,
    kind: input.kind,
    description: input.description?.trim() || null,
    fields_json: closeFields(fields, servers),
    has_json: JSON.stringify([...new Set([...Object.keys(secret), ...Object.keys(refs)])].sort()),
    secret_enc: seal(key, JSON.stringify(secret), context(id)),
    refs_json: Object.keys(refs).length ? JSON.stringify(refs) : null,
    created_at: at,
    updated_at: at,
  };
  const done = await db
    .insertInto('credential')
    .values(row)
    .onConflict((c) => c.columns(['workspace_id', 'name']).doNothing())
    .executeTakeFirst();
  if (!done.numInsertedOrUpdatedRows)
    throw new CredentialError('taken', `The workspace has a credential "${name}" already`, 'name');
  return credentialOf(row);
}

export interface CredentialChange {
  name?: string;
  description?: string | null;
  /** Replaces the part that is not secret. */
  fields?: Record<string, string>;
  /** Replaces the secret part, whole: what is there cannot be read to be kept. */
  secret?: Record<string, string>;
  /** Replaces the Git servers it is for: one more needs the secret with it. */
  servers?: string[];
  /** AFS-241: replaces the parts taken from a secret provider, whole; null: none. */
  refs?: Record<string, SecretRef> | null;
}

export async function updateCredential(
  db: Db,
  key: MasterKey,
  id: string,
  change: CredentialChange,
): Promise<Credential> {
  const row = await db.selectFrom('credential').selectAll().where('id', '=', id).executeTakeFirst();
  if (!row) throw new CredentialError('not_found', 'No such credential');
  const kind = row.kind as CredentialKind;
  const set: Partial<Row> = { updated_at: now() };
  if (change.name !== undefined) set.name = checkedName(change.name);
  // AFS-425: a workspace inventory names it by its name.
  if (set.name !== undefined && set.name !== row.name) {
    const named = await inventoryNaming(db, row.workspace_id, row.name);
    if (named)
      throw new CredentialError(
        'in_use',
        `The inventory ${named.inventory} names it on ${named.where}: take it out there, rename it, then name it again`,
        'name',
      );
  }
  if (change.description !== undefined) set.description = change.description?.trim() || null;
  const before = openFields(row.fields_json);
  if (
    change.fields !== undefined ||
    change.servers !== undefined ||
    change.secret !== undefined ||
    change.refs !== undefined
  ) {
    // The parts are checked together: what one needs may be in another.
    const refs =
      change.refs !== undefined
        ? await checkedRefs(db, row.workspace_id, change.refs ?? {})
        : refsOf(row);
    const secret = withoutRefs(
      change.secret ??
        (JSON.parse(open(key, row.secret_enc, context(id))) as Record<string, string>),
      refs,
    );
    const fields = change.fields ?? before.fields;
    const good = checked(kind, fields, secret, Object.keys(refs), {
      names: JSON.parse(row.has_json) as string[],
      secretKept: change.secret === undefined && change.refs === undefined,
      valuesKept: change.secret === undefined,
      username: before.fields.username,
    });
    const at = ADDRESS_FIELD[kind];
    const kept = change.secret === undefined ? Object.keys(good.secret)[0] : undefined;
    if (at && kept && !sameServer(before.fields[at], good.fields[at]))
      throw invalid(secretAgain(kept), kept);
    const servers =
      change.servers === undefined ? before.servers : checkedServers(kind, change.servers);
    // Bound to none it would go to the next server a project names.
    const wider = !servers.length || servers.some((s) => !before.servers.includes(s));
    // A login without one is for devices, and goes to no Git server.
    const none = kind === 'login' && !before.servers.length && servers.length > 0;
    if (kept && (none || (before.servers.length && wider)))
      throw invalid(serverAgain(kept, none), kept);
    set.fields_json = closeFields(good.fields, servers);
    if (change.secret !== undefined || change.refs !== undefined) {
      set.has_json = JSON.stringify(
        [...new Set([...Object.keys(good.secret), ...Object.keys(refs)])].sort(),
      );
      set.secret_enc = seal(key, JSON.stringify(good.secret), context(id));
      set.refs_json = Object.keys(refs).length ? JSON.stringify(refs) : null;
    }
  }
  try {
    await db.updateTable('credential').set(set).where('id', '=', id).execute();
  } catch (e) {
    if (/unique|duplicate/i.test(String((e as Error).message)))
      throw new CredentialError(
        'taken',
        `The workspace has a credential "${set.name}" already`,
        'name',
      );
    throw e;
  }
  return (await getCredential(db, id)) as Credential;
}

/** Deletes a credential nothing uses. One a project signs in with is not taken from under it. */
export async function deleteCredential(db: Db, id: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const user = await trx
      .selectFrom('project')
      .select('key')
      .where('git_credential_id', '=', id)
      .executeTakeFirst();
    if (user)
      throw new CredentialError(
        'in_use',
        `The project ${user.key} signs in to its repository with it: give the project another first`,
      );
    const launch = await trx
      .selectFrom('launch_config_credential')
      .innerJoin('launch_config', 'launch_config.id', 'launch_config_credential.config_id')
      .select('launch_config.name')
      .where('launch_config_credential.credential_id', '=', id)
      .executeTakeFirst();
    if (launch)
      throw new CredentialError(
        'in_use',
        `The operation "${launch.name}" gives it to its runs: take it out there first`,
      );
    // AFS-71: an environment's pushes sign in with it.
    const environment = await trx
      .selectFrom('environment')
      .select('name')
      .where('registry_credential_id', '=', id)
      .executeTakeFirst();
    if (environment)
      throw new CredentialError(
        'in_use',
        `The environment ${environment.name} pushes its images with it: take it out there first`,
      );
    // AFS-425: a workspace inventory names it on a group or host.
    const row = await trx
      .selectFrom('credential')
      .select(['workspace_id', 'name'])
      .where('id', '=', id)
      .executeTakeFirst();
    const named = row && (await inventoryNaming(trx, row.workspace_id, row.name));
    if (named)
      throw new CredentialError(
        'in_use',
        `The inventory ${named.inventory} names it on ${named.where}: take it out there first`,
      );
    const done = await trx.deleteFrom('credential').where('id', '=', id).executeTakeFirst();
    if (!done.numDeletedRows) throw new CredentialError('not_found', 'No such credential');
  });
}

/**
 * A credential with its secret part. For the server's own use: never an answer to a request.
 * AFS-241: the parts taken from a provider are read through `resolver` (a run's, which reads each
 * once per run); without one, through a resolver of this call only, closed before it returns. A
 * read that fails throws a SecretReadError whose words name no path.
 */
export async function reveal(
  db: Db,
  key: MasterKey,
  id: string,
  resolver?: SecretResolver,
): Promise<Revealed | undefined> {
  const row = await db.selectFrom('credential').selectAll().where('id', '=', id).executeTakeFirst();
  if (!row) return undefined;
  const secret = JSON.parse(open(key, row.secret_enc, context(id))) as Record<string, string>;
  const refs = refsOf(row);
  const from: Record<string, string> = {};
  if (Object.keys(refs).length) {
    const own = resolver ? undefined : new SecretResolver(db, key);
    const reading = (resolver ?? own) as SecretResolver;
    try {
      for (const [name, ref] of Object.entries(refs)) {
        secret[name] = await reading.value(
          { id: row.id, name: row.name, workspace: row.workspace_id },
          name,
          ref,
        );
        const provider = await getSecretProvider(db, ref.provider);
        from[name] = provider ? providerWords(provider.kind, provider.name) : ref.provider;
      }
    } finally {
      await own?.close();
    }
  }
  return {
    kind: row.kind as CredentialKind,
    name: row.name,
    fields: openFields(row.fields_json).fields,
    secret,
    ...(Object.keys(from).length ? { from } : {}),
  };
}

/**
 * Why a run cannot be given the variables of these credentials: one saved before its value was
 * refused. What a provider holds is read only when the run starts, and said then.
 */
export async function variablesProblem(
  db: Db,
  key: MasterKey,
  ids: readonly string[],
): Promise<string | undefined> {
  if (!ids.length) return undefined;
  const rows = await db
    .selectFrom('credential')
    .select(['id', 'name', 'has_json', 'secret_enc'])
    .where('id', 'in', ids)
    .where('kind', '=', 'env')
    .execute();
  for (const row of rows) {
    if (!(JSON.parse(row.has_json) as string[]).some(steersClient)) continue;
    let values: Record<string, string>;
    try {
      values = JSON.parse(open(key, row.secret_enc, context(row.id)));
    } catch {
      // It does not open: the run says so itself.
      continue;
    }
    for (const [name, value] of Object.entries(values)) {
      const problem = envValueProblem(name, value);
      if (problem) return `The credential "${row.name}": ${problem}`;
    }
  }
  return undefined;
}

/**
 * AFS-241: reads a reference not saved yet (a credential form's Test read) through a resolver of
 * its own. Says whether it could be read, never the value.
 */
export async function testRef(
  db: Db,
  key: MasterKey,
  workspaceId: string,
  ref: SecretRef,
  log?: { warn(o: Record<string, unknown>, m: string): void },
): Promise<{ ok: boolean; message: string; outcome?: string }> {
  const resolver = new SecretResolver(db, key, log ? { log } : {});
  try {
    const provider = await getSecretProvider(db, String(ref?.provider ?? ''));
    if (!provider?.workspaces.includes(workspaceId))
      return {
        ok: false,
        message: 'There is no such secret provider open to this workspace',
        outcome: 'bad_reference',
      };
    const problem = refProblem(provider.kind, ref);
    if (problem) return { ok: false, message: problem, outcome: 'bad_reference' };
    await resolver.value({ id: 'test', name: 'tested', workspace: workspaceId }, 'test', ref);
    return {
      ok: true,
      message: `Read from ${PROVIDER_KIND_NAME[provider.kind]} "${provider.name}" (the value is not shown)`,
    };
  } catch (e) {
    if (e instanceof SecretReadError)
      return {
        ok: false,
        message: e.message.split('Cannot read the credential "tested" (test): ').join(''),
        outcome: e.code,
      };
    throw e;
  } finally {
    await resolver.close();
  }
}

/** What git sends as HTTP Basic sign-in for a credential a project may use for its source. */
export function gitAuthOf(
  revealed: Revealed,
):
  | { username: string; password: string }
  | { privateKey: string; passphrase?: string; username?: string }
  | undefined {
  if (revealed.kind === 'git_token' && revealed.secret.token)
    // A token needs a user name on the wire; most hosts accept any.
    return { username: revealed.fields.username ?? 'git', password: revealed.secret.token };
  if (revealed.kind === 'login' && revealed.fields.username && revealed.secret.password)
    return { username: revealed.fields.username, password: revealed.secret.password };
  // AFS-60: an ssh source signs in with a key (its user from the address, else this one).
  if (revealed.kind === 'ssh_key' && revealed.secret.privateKey)
    return {
      privateKey: revealed.secret.privateKey,
      ...(revealed.secret.passphrase ? { passphrase: revealed.secret.passphrase } : {}),
      ...(revealed.fields.username ? { username: revealed.fields.username } : {}),
    };
  return undefined;
}

// --- the key itself

const CHECK = 'secrets.check';
const CHECK_TEXT = 'ansible-flow-server';

/** Looks at the key as checkKey does, and writes nothing. `new`: the database knows no key yet. */
export async function keyIsRight(
  db: Db,
  key: MasterKey | undefined,
): Promise<'new' | 'same' | 'no key'> {
  const row = await db
    .selectFrom('setting')
    .select('value')
    .where('name', '=', CHECK)
    .executeTakeFirst();
  if (!row) return 'new';
  if (!key) return 'no key';
  open(key, row.value, CHECK);
  return 'same';
}

/**
 * Makes sure the key is the one the stored secrets were sealed with. A new database remembers
 * the key (a sealed word, not the key). Throws a SealError when the key is another one: better
 * to refuse at start than to find out when a run needs a password.
 */
export async function checkKey(db: Db, key: MasterKey): Promise<'new' | 'same'> {
  if ((await keyIsRight(db, key)) === 'same') return 'same';
  await db
    .insertInto('setting')
    .values({ name: CHECK, value: seal(key, CHECK_TEXT, CHECK), updated_at: now() })
    .onConflict((c) => c.column('name').doNothing())
    .execute();
  return 'new';
}

/**
 * Seals everything again with another key, all or nothing: credentials, runs' inputs (AFS-19) and
 * sealed settings (AFS-29). Resolves with how many secrets.
 */
export async function rotate(db: Db, from: MasterKey, to: MasterKey): Promise<number> {
  return db.transaction().execute(async (trx) => {
    const again = (sealed: string, where: string) => seal(to, open(from, sealed, where), where);
    const rows = await trx.selectFrom('credential').select(['id', 'secret_enc']).execute();
    for (const row of rows)
      await trx
        .updateTable('credential')
        .set({ secret_enc: again(row.secret_enc, context(row.id)) })
        .where('id', '=', row.id)
        .execute();
    // A run's inputs can hold secrets; a run relaunched later opens them again.
    const runs = await trx.selectFrom('run').select(['id', 'inputs_enc']).execute();
    for (const run of runs)
      await trx
        .updateTable('run')
        .set({ inputs_enc: again(run.inputs_enc, `run:${run.id}`) })
        .where('id', '=', run.id)
        .execute();
    const settings = await trx
      .selectFrom('setting')
      .select(['name', 'value'])
      .where('name', 'in', SEALED_SETTINGS)
      .execute();
    for (const s of settings)
      await trx
        .updateTable('setting')
        .set({ value: again(s.value, settingContext(s.name)) })
        .where('name', '=', s.name)
        .execute();
    // AFS-30: the OIDC providers' client secrets.
    const providers = await resealProviders(trx, again);
    // AFS-31: the LDAP directories' bind passwords.
    const directories = await resealDirectories(trx, again);
    // AFS-61: the push hooks' secrets.
    const hooks = await resealHookSecrets(trx, again);
    // AFS-241: the secret providers' tokens and keys.
    const secretProviders = await resealSecretProviders(trx, again);
    // AFS-53: the event streams' OTLP headers.
    const streams = await resealSinks(trx, again);
    // AFS-200: secret settings saved in the Settings page (the metrics token).
    const serverSettings = await resealSettings(trx, again);
    // AFS-400: the operations' stored secret inputs.
    const storedInputs = await resealStoredInputs(trx, again);
    await trx.deleteFrom('setting').where('name', '=', CHECK).execute();
    await trx
      .insertInto('setting')
      .values({ name: CHECK, value: seal(to, CHECK_TEXT, CHECK), updated_at: now() })
      .execute();
    return (
      rows.length +
      runs.length +
      settings.length +
      providers +
      directories +
      hooks +
      secretProviders +
      streams +
      serverSettings +
      storedInputs
    );
  });
}
