// Who a notification goes to, and where (AFS-29). Names are logins and group names, as a flow's
// approval and an operation name them. A person is told at their email address and their
// webhook; a group at its own, or, when it has neither, through each of its members. Disabled
// accounts are told nothing; an address reached two ways is told once.
import type { Kysely } from 'kysely';
import { Access } from '../access/grants';
import type { Schema } from '../db/schema';
import type { Outgoing } from './store';
import type { Untold } from './types';

type Db = Kysely<Schema>;

/** A flow in a project of a workspace: what a run's message is about. */
export interface FlowPlace {
  workspace: string;
  project: string;
  flowFile: string;
}

/**
 * AFS-145: whether a person may see a flow's runs (any grant on the flow or its workspace, theirs or
 * a group's; an administrator always): only they are told of a run, whatever a list names.
 */
async function userSees(
  db: Db,
  user: { id: string; is_admin: number },
  place: FlowPlace,
): Promise<boolean> {
  const access = await Access.of(db, { id: user.id, admin: user.is_admin === 1 });
  return access.onFlow(place.workspace, place.project, place.flowFile) !== undefined;
}

/** AFS-145: whether a grant names the group itself, on the workspace or on the flow. */
async function groupHasGrant(db: Db, groupId: string, place: FlowPlace): Promise<boolean> {
  const row = await db
    .selectFrom('access_grant')
    .select('id')
    .where('principal_type', '=', 'group')
    .where('principal_id', '=', groupId)
    .where('workspace_id', '=', place.workspace)
    .where((eb) =>
      eb.or([
        eb('project_id', 'is', null),
        eb.and([eb('project_id', '=', place.project), eb('flow_file', '=', place.flowFile)]),
      ]),
    )
    .executeTakeFirst();
  return !!row;
}

export interface Contact {
  label: string;
  email: string | null;
  webhook_url: string | null;
}

/** The places of these contacts, each address once. */
export function placesOf(contacts: Contact[]): Outgoing[] {
  const out = new Map<string, Outgoing>();
  for (const c of contacts) {
    if (c.email) {
      const target = c.email.trim();
      out.set(`email|${target.toLowerCase()}`, { channel: 'email', recipient: c.label, target });
    }
    if (c.webhook_url) {
      const target = c.webhook_url.trim();
      out.set(`webhook|${target}`, { channel: 'webhook', recipient: c.label, target });
    }
  }
  return [...out.values()];
}

export async function usersById(db: Db, ids: string[], place?: FlowPlace): Promise<Contact[]> {
  if (!ids.length) return [];
  const rows = await db
    .selectFrom('user_account')
    .select(['id', 'is_admin', 'login', 'email', 'webhook_url'])
    .where('id', 'in', ids)
    .where('disabled', '=', 0)
    .execute();
  const out: Contact[] = [];
  for (const r of rows)
    if (!place || (await userSees(db, r, place)))
      out.push({ label: r.login, email: r.email, webhook_url: r.webhook_url });
  return out;
}

async function groupContacts(db: Db, groupIds: string[], place?: FlowPlace): Promise<Contact[]> {
  if (!groupIds.length) return [];
  const groups = await db
    .selectFrom('user_group')
    .select(['id', 'name', 'email', 'webhook_url'])
    .where('id', 'in', groupIds)
    .execute();
  const out: Contact[] = [];
  for (const g of groups) {
    if (g.email || g.webhook_url) {
      // AFS-145: a group's own address is told only when a grant names the group.
      if (!place || (await groupHasGrant(db, g.id, place)))
        out.push({ label: g.name, email: g.email, webhook_url: g.webhook_url });
      continue;
    }
    const members = await db
      .selectFrom('group_member')
      .select('user_id')
      .where('group_id', '=', g.id)
      .execute();
    out.push(
      ...(await usersById(
        db,
        members.map((m) => m.user_id),
        place,
      )),
    );
  }
  return out;
}

/**
 * Contacts of logins and group names; names that are neither are left out. With a place (AFS-145),
 * only who may see that flow: a list saved before a grant was taken back tells nobody without one.
 */
export async function contactsOfNames(
  db: Db,
  names: string[],
  place?: FlowPlace,
): Promise<Contact[]> {
  const wanted = [...new Set(names.map((n) => n.trim().toLowerCase()).filter(Boolean))];
  if (!wanted.length) return [];
  const users = await db
    .selectFrom('user_account')
    .select(['id', 'login'])
    .where('login', 'in', wanted)
    .execute();
  const groups = (await db.selectFrom('user_group').select(['id', 'name']).execute()).filter((g) =>
    wanted.includes(g.name.toLowerCase()),
  );
  return [
    ...(await usersById(
      db,
      users.map((u) => u.id),
      place,
    )),
    ...(await groupContacts(
      db,
      groups.map((g) => g.id),
      place,
    )),
  ];
}

/**
 * AFS-145: of these logins and group names, the ones without access to the flow: a person who
 * may not see its runs; a group no grant names, unless it has no address of its own and each of
 * its members may see them (then the members are told, each as themself).
 */
export async function namesWithoutAccess(
  db: Db,
  names: string[],
  place: FlowPlace,
): Promise<string[]> {
  const out: string[] = [];
  for (const name of names) {
    const lower = name.trim().toLowerCase();
    const user = await db
      .selectFrom('user_account')
      .select(['id', 'is_admin'])
      .where('login', '=', lower)
      .executeTakeFirst();
    if (user) {
      if (!(await userSees(db, user, place))) out.push(name);
      continue;
    }
    const group = (
      await db.selectFrom('user_group').select(['id', 'name', 'email', 'webhook_url']).execute()
    ).find((g) => g.name.toLowerCase() === lower);
    if (!group || (await groupHasGrant(db, group.id, place))) continue;
    if (group.email || group.webhook_url) {
      out.push(name);
      continue;
    }
    const members = await db
      .selectFrom('group_member')
      .innerJoin('user_account', 'user_account.id', 'group_member.user_id')
      .select(['user_account.id as id', 'user_account.is_admin as is_admin'])
      .where('group_member.group_id', '=', group.id)
      .where('user_account.disabled', '=', 0)
      .execute();
    let all = members.length > 0;
    for (const m of members) if (all && !(await userSees(db, m, place))) all = false;
    if (!all) out.push(name);
  }
  return out;
}

/** Each name once, as it is written first: a schedule's owner may be on the operation's list too. */
export const eachOnce = (names: readonly string[]): string[] => {
  const lower = names.map((n) => n.trim().toLowerCase());
  return names.filter((_, i) => lower.indexOf(lower[i] as string) === i);
};

/**
 * AFS-572: of these logins and group names, the ones nobody is told through now, and why: the same
 * rules as `contactsOfNames`, for the pages and for the message to who is told instead.
 */
export async function untoldNames(db: Db, names: string[], place: FlowPlace): Promise<Untold[]> {
  const out: Untold[] = [];
  const groups = names.length
    ? await db.selectFrom('user_group').select(['id', 'name', 'email', 'webhook_url']).execute()
    : [];
  for (const name of eachOnce(names)) {
    const lower = name.trim().toLowerCase();
    if (!lower || placesOf(await contactsOfNames(db, [lower], place)).length) continue;
    const user = await db
      .selectFrom('user_account')
      .select(['id', 'is_admin', 'disabled'])
      .where('login', '=', lower)
      .executeTakeFirst();
    const group = groups.find((g) => g.name.toLowerCase() === lower);
    const why = user
      ? user.disabled === 1
        ? 'is disabled'
        : (await userSees(db, user, place))
          ? 'has no email address or webhook'
          : 'has no access to this flow'
      : !group
        ? 'no longer exists'
        : group.email || group.webhook_url
          ? 'has no access to this flow'
          : 'has nobody in it who can be told';
    out.push({ name, why });
  }
  return out;
}

/** Of these names, the ones that are no login and no group's name. */
export async function unknownNames(db: Db, names: string[]): Promise<string[]> {
  const lower = names.map((n) => n.trim().toLowerCase());
  const users = new Set(
    (
      await db
        .selectFrom('user_account')
        .select('login')
        .where('login', 'in', lower.length ? lower : [''])
        .execute()
    ).map((u) => u.login),
  );
  const groups = new Set(
    (await db.selectFrom('user_group').select('name').execute()).map((g) => g.name.toLowerCase()),
  );
  return names.filter((_, i) => !users.has(lower[i] as string) && !groups.has(lower[i] as string));
}

/**
 * Who holds the approve grant on a flow, or on its workspace: whoever may decide its approvals
 * when the approval names nobody. Administrators are not among them unless a grant names them:
 * they may decide everything, and would be told of everything.
 */
export async function approverContacts(
  db: Db,
  place: { workspace: string; project: string; flowFile: string },
  except: readonly string[] = [],
): Promise<Contact[]> {
  const grants = await db
    .selectFrom('access_grant')
    .select(['principal_type', 'principal_id'])
    .where('level', '=', 'approve')
    .where('workspace_id', '=', place.workspace)
    .where((eb) =>
      eb.or([
        eb('project_id', 'is', null),
        eb.and([eb('project_id', '=', place.project), eb('flow_file', '=', place.flowFile)]),
      ]),
    )
    .execute();
  const users = grants.filter((g) => g.principal_type === 'user').map((g) => g.principal_id);
  const groups = grants.filter((g) => g.principal_type === 'group').map((g) => g.principal_id);
  const out = new Set(
    except.length
      ? (
          await db.selectFrom('user_account').select('login').where('id', 'in', except).execute()
        ).map((u) => u.login)
      : [],
  );
  return [
    ...(await usersById(
      db,
      users.filter((u) => !except.includes(u)),
    )),
    ...(await groupContacts(db, groups)),
  ].filter((c) => !out.has(c.label));
}

/** The administrators: told of what concerns the server (its certificate). */
export async function adminContacts(db: Db): Promise<Contact[]> {
  const rows = await db
    .selectFrom('user_account')
    .select(['login', 'email', 'webhook_url'])
    .where('is_admin', '=', 1)
    .where('disabled', '=', 0)
    .execute();
  return rows.map((r) => ({ label: r.login, email: r.email, webhook_url: r.webhook_url }));
}

/** AFS-568: who may change a workspace (the Edit or Manage grant on it, theirs or a group's). */
export async function editorContacts(db: Db, workspace: string): Promise<Contact[]> {
  const grants = await db
    .selectFrom('access_grant')
    .select(['principal_type', 'principal_id'])
    .where('level', 'in', ['rw', 'manage'])
    .where('workspace_id', '=', workspace)
    // Edit on one flow is not edit on the workspace.
    .where('project_id', 'is', null)
    .execute();
  const of = (type: string) =>
    grants.filter((g) => g.principal_type === type).map((g) => g.principal_id);
  return [...(await usersById(db, of('user'))), ...(await groupContacts(db, of('group')))];
}

/** AFS-568: of these people (by login), who may change the workspace, administrators too. */
export async function editorsOf(db: Db, logins: string[], workspace: string): Promise<Contact[]> {
  if (!logins.length) return [];
  const users = await db
    .selectFrom('user_account')
    .select(['id', 'is_admin'])
    .where('login', 'in', logins)
    .execute();
  const ids: string[] = [];
  for (const u of users)
    if (
      (await Access.of(db, { id: u.id, admin: u.is_admin === 1 })).onWorkspace(workspace) === 'rw'
    )
      ids.push(u.id);
  return usersById(db, ids);
}

/** Who launched a run, when they are still there. */
export async function launcherContacts(db: Db, userId: string): Promise<Contact[]> {
  return usersById(db, [userId]);
}

/**
 * AFS-332: who operates a flow (operator or edit grants on it or its workspace, theirs or a
 * group's): told that a run of it is out of contact. Administrators only when a grant names them.
 */
export async function operatorContacts(
  db: Db,
  place: { workspace: string; project: string; flowFile: string },
): Promise<Contact[]> {
  const grants = await db
    .selectFrom('access_grant')
    .select(['principal_type', 'principal_id'])
    .where('level', 'in', ['operator', 'rw'])
    .where('workspace_id', '=', place.workspace)
    .where((eb) =>
      eb.or([
        eb('project_id', 'is', null),
        eb.and([eb('project_id', '=', place.project), eb('flow_file', '=', place.flowFile)]),
      ]),
    )
    .execute();
  const users = grants.filter((g) => g.principal_type === 'user').map((g) => g.principal_id);
  const groups = grants.filter((g) => g.principal_type === 'group').map((g) => g.principal_id);
  return [...(await usersById(db, users)), ...(await groupContacts(db, groups, place))];
}
