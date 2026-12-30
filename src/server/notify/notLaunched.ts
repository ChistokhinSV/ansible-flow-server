// AFS-572: a schedule or a signed link that did not launch has nobody in front of it. Those who are
// told of a failed run of the operation are told, with who the runs are of; when none of them can
// be reached, the flow's operators, then the administrators. Once for each reason, until it
// launches again or somebody changes the schedule.
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import { causeOf, standingOf } from '../launch/standing';
import type { Message } from './channels';
import { tell, untoldWords } from './instead';
import { contactsOfNames, placesOf, untoldNames } from './recipients';
import type { EventKind, RunNotify } from './types';

type Db = Kysely<Schema>;

export interface NotLaunched {
  schedule?: string;
  /** A signed link's id. */
  link?: string;
  why: string;
  /** What makes a refusal the same as the one before, where its words do not say it. */
  cause?: string;
  /** The commit whose scenarios did not pass: each one is told of (AFS-45). */
  commit?: string;
  /** The schedule was turned off with it. */
  off?: true;
}

export async function tellNotLaunched(
  db: Db,
  told: NotLaunched,
  page: (path: string) => string | undefined,
  envelope: (kind: EventKind, extra: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  const by = await launcherOf(db, told);
  if (!by) return;
  const place = await db
    .selectFrom('launch_config')
    .innerJoin('project', 'project.id', 'launch_config.project_id')
    .innerJoin('workspace', 'workspace.id', 'project.workspace_id')
    .select([
      'launch_config.name as operation',
      'launch_config.flow_file as flowFile',
      'launch_config.notify_json as notify',
      'project.id as project',
      'project.key as projectKey',
      'project.name as projectName',
      'workspace.id as workspace',
      'workspace.key as workspaceKey',
      'workspace.name as workspaceName',
    ])
    .where('launch_config.id', '=', by.config)
    .executeTakeFirst();
  if (!place) return;
  const names = place.notify ? (JSON.parse(place.notify) as RunNotify).to : [];
  const flow = { workspace: place.workspace, project: place.project, flowFile: place.flowFile };
  const all = [...(by.owner ? [by.owner] : []), ...names];
  const to = placesOf(await contactsOfNames(db, all, flow));
  const missing = untoldWords([
    ...(by.owner ? [] : [{ name: by.ownerLogin, why: 'no longer exists' }]),
    ...(to.length ? [] : await untoldNames(db, all, flow)),
  ]);

  const kind = by.kind === 'schedule' ? 'schedule.refused' : 'link.refused';
  const where = `${place.workspaceName} / ${place.projectName}`;
  const link = page(
    `/w/${encodeURIComponent(place.workspaceKey)}/${encodeURIComponent(place.projectKey)}/launch/${encodeURIComponent(by.config)}/${by.kind === 'schedule' ? 'schedules' : 'settings'}`,
  );
  const why = told.why.replace(/[.\s]+$/, '');
  const message: Message = {
    subject:
      by.kind === 'schedule'
        ? told.off
          ? `Schedule "${by.name}" is turned off`
          : `Schedule "${by.name}" did not run`
        : `Signed link "${by.name}" did not run "${place.operation}"`,
    text: [
      `Operation: ${place.operation} (${where}).`,
      `Why: ${why}.`,
      told.off
        ? 'It does not run until somebody turns it on again.'
        : 'Nothing ran. You are not told again for the same reason until it has run.',
      ...(link ? [link] : []),
    ].join('\n'),
    payload: envelope(kind, {
      [by.kind === 'schedule' ? 'schedule' : 'signedLink']: { id: by.id, name: by.name },
      operation: { id: by.config, name: place.operation },
      workspace: { key: place.workspaceKey, name: place.workspaceName },
      project: { key: place.projectKey, name: place.projectName },
      why: told.why,
      ...(told.commit ? { commit: told.commit } : {}),
      ...(link ? { link } : {}),
    }),
  };
  const standing = await standingOf(db, by);
  const cause =
    told.cause || told.commit
      ? causeOf(
          `${told.cause ?? told.why} ${told.commit ? `at ${told.commit.split('').join(' ')}` : ''}`,
        )
      : told.off || !standing
        ? causeOf(told.why)
        : standing.cause;
  await tell(
    db,
    { kind, message, dedupe: `${kind}:${by.id}:${by.changed}:${told.off ? 'off:' : ''}${cause}` },
    to,
    { place: flow, missing, named: true, unasked: true },
  );
}

async function launcherOf(db: Db, told: NotLaunched) {
  if (told.schedule) {
    const s = await db
      .selectFrom('schedule')
      .select(['id', 'name', 'config_id', 'owner_id', 'owner_login', 'updated_at'])
      .where('id', '=', told.schedule)
      .executeTakeFirst();
    return s
      ? {
          kind: 'schedule' as const,
          id: s.id,
          name: s.name,
          config: s.config_id,
          owner: await loginOf(db, s.owner_id),
          ownerLogin: s.owner_login,
          changed: s.updated_at,
        }
      : undefined;
  }
  if (!told.link) return undefined;
  const t = await db
    .selectFrom('launch_token')
    .select(['id', 'name', 'config_id', 'created_by'])
    .where('id', '=', told.link)
    .executeTakeFirst();
  return t
    ? {
        kind: 'link' as const,
        id: t.id,
        name: t.name,
        config: t.config_id,
        owner: await loginOf(db, t.created_by),
        ownerLogin: 'who made the link',
        changed: '',
      }
    : undefined;
}

const loginOf = async (db: Db, id: string): Promise<string | undefined> =>
  (await db.selectFrom('user_account').select('login').where('id', '=', id).executeTakeFirst())
    ?.login;
