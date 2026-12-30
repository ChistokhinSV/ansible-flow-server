// AFS-568: a project's source no longer has commits it had: told to who may change the
// workspace (they release what is held), and to an administrator who saved one of them; when none of them can be told, to the administrators.
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import { type CommitsLost, KEPT_DAYS, type LostWaits, lostWords } from '../projects/lostTypes';
import type { Message } from './channels';
import { tellAdministrators } from './instead';
import { editorContacts, editorsOf, placesOf } from './recipients';
import { enqueue } from './store';
import type { EventKind } from './types';

/** What still hangs on them, a line each. */
export const waitLines = (waits: LostWaits): string[] => [
  ...(waits.runs ?? []).map(
    (r) =>
      `${r.flow} #${r.number} ${r.waiting ? 'waits for a decision' : 'goes on'} with one of these commits.`,
  ),
  ...(waits.drafts?.length ? [`Drafts that began from them: ${waits.drafts.join(', ')}.`] : []),
  ...(waits.pinned?.length
    ? [`Set to one of them, and still running it: ${waits.pinned.join(', ')}.`]
    : []),
];

export async function tellCommitsLost(
  db: Kysely<Schema>,
  project: string,
  lost: CommitsLost,
  waits: LostWaits,
  page: (path: string) => string | undefined,
  envelope: (kind: EventKind, extra: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  const place = await db
    .selectFrom('project')
    .innerJoin('workspace', 'workspace.id', 'project.workspace_id')
    .select([
      'project.key as key',
      'project.name as name',
      'workspace.id as workspace',
      'workspace.key as workspaceKey',
      'workspace.name as workspaceName',
    ])
    .where('project.id', '=', project)
    .executeTakeFirst();
  if (!place) return;
  const link = page(
    `/w/${encodeURIComponent(place.workspaceKey)}/${encodeURIComponent(place.key)}`,
  );
  const from = lost.from.slice(0, 12);
  const message: Message = {
    subject: `${place.name}: ${lostWords(lost)}`,
    text: [
      `${lostWords(lost)} of ${place.workspaceName} / ${place.name}.`,
      lost.to
        ? `${lost.branch} was at ${from} and is at ${lost.to.slice(0, 12)} now.`
        : `${lost.branch} was at ${from}, and the source has no such branch now.`,
      lost.readdressedBy
        ? `${lost.readdressedBy} changed the project's address or its credential just before.`
        : 'Somebody forced a push there, or the git server was put back to an older copy.',
      '',
      'Gone:',
      ...lost.commits.map(
        (c) =>
          `  ${c.commit.slice(0, 8)} ${c.subject}, by ${c.author}${c.savedBy ? ` (saved here by ${c.savedBy})` : ''}`,
      ),
      ...(lost.count > lost.commits.length
        ? [`  and ${lost.count - lost.commits.length} more`]
        : []),
      '',
      ...waitLines(waits),
      ...(lost.runs && lost.to && !lost.seen
        ? [
            `Runs take the older state of ${lost.branch} now. Schedules, signed links and service accounts start no real run of it until somebody has read this on the project's page.`,
          ]
        : []),
      `The server keeps the commits for ${KEPT_DAYS} days: to get them back, make a branch from ${from} on the project's page.`,
      ...(link ? [link] : []),
    ].join('\n'),
    payload: envelope('project.commits-lost', {
      workspace: { key: place.workspaceKey, name: place.workspaceName },
      project: { key: place.key, name: place.name },
      lost,
      ...(Object.keys(waits).length ? { waits } : {}),
      ...(link ? { link } : {}),
    }),
  };
  const event = {
    kind: 'project.commits-lost' as const,
    message,
    dedupe: `project.commits-lost:${project}:${lost.branch}:${lost.from}:${lost.to ?? ''}`,
  };
  const savers = [...new Set(lost.commits.flatMap((c) => (c.savedBy ? [c.savedBy] : [])))];
  const to = placesOf([
    ...(await editorContacts(db, place.workspace)),
    ...(await editorsOf(db, savers, place.workspace)),
  ]);
  if (to.length) await enqueue(db, event, to);
  else await tellAdministrators(db, event);
}
