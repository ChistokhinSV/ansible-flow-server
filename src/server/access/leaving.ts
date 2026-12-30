// AFS-572: what stops or goes unheard when a person can no longer sign in, for the question before
// they are disabled or deleted: nothing else says it until a night without a message.
import type { Kysely } from 'kysely';
import { wouldDecide } from '../approvals/gates';
import type { Schema } from '../db/schema';
import type { RunNotify } from '../notify/types';
import type { Leaving } from './types';

type Db = Kysely<Schema>;

export async function leavingOf(db: Db, user: string): Promise<Leaving> {
  const person = await db
    .selectFrom('user_account')
    .select('login')
    .where('id', '=', user)
    .executeTakeFirst();
  if (!person) return {};
  // Their name in a list, or a group nobody else is in and that has no address of its own.
  const names = new Set([person.login]);
  const groups = await db
    .selectFrom('group_member')
    .innerJoin('user_group', 'user_group.id', 'group_member.group_id')
    .select(['user_group.id', 'user_group.name', 'user_group.email', 'user_group.webhook_url'])
    .where('group_member.user_id', '=', user)
    .execute();
  for (const g of groups) {
    if (g.email || g.webhook_url) continue;
    const other = await db
      .selectFrom('group_member')
      .innerJoin('user_account', 'user_account.id', 'group_member.user_id')
      .select('user_account.id')
      .where('group_member.group_id', '=', g.id)
      .where('user_account.id', '!=', user)
      .where('user_account.disabled', '=', 0)
      .executeTakeFirst();
    if (!other) names.add(g.name.toLowerCase());
  }
  const tells = (
    await db
      .selectFrom('launch_config')
      .select(['name', 'notify_json'])
      .where('notify_json', 'is not', null)
      .orderBy('name')
      .execute()
  )
    .filter((c) =>
      (JSON.parse(c.notify_json as string) as RunNotify).to.some((n) => names.has(n.toLowerCase())),
    )
    .map((c) => c.name);
  const schedules = await db
    .selectFrom('schedule')
    .select('name')
    .where('owner_id', '=', user)
    .where('enabled', '=', 1)
    .orderBy('name')
    .execute();
  const links = await db
    .selectFrom('launch_token')
    .select('name')
    .where('created_by', '=', user)
    .orderBy('name')
    .execute();
  const waiting = await db
    .selectFrom('run_gate')
    .innerJoin('run', 'run.id', 'run_gate.run_id')
    .innerJoin('project', 'project.id', 'run.project_id')
    .select([
      'run_gate.title',
      'run_gate.approval_json',
      'run.number',
      'run.flow_name',
      'run.flow_file',
      'run.project_id',
      'project.workspace_id',
    ])
    .where('run_gate.status', '=', 'waiting')
    .where('run.state', '=', 'waiting')
    .orderBy('run_gate.created_at')
    .execute();
  const approvals: string[] = [];
  for (const g of waiting) {
    const { approvers = [] } = (g.approval_json ? JSON.parse(g.approval_json) : {}) as {
      approvers?: string[];
    };
    const place = { workspace: g.workspace_id, project: g.project_id, flowFile: g.flow_file };
    if (await wouldDecide(db, approvers, place, user))
      approvals.push(`${g.title} of ${g.flow_name} #${g.number}`);
  }
  return {
    ...(tells.length ? { tells } : {}),
    ...(schedules.length ? { schedules: schedules.map((s) => s.name) } : {}),
    ...(links.length ? { links: links.map((l) => l.name) } : {}),
    ...(approvals.length ? { approvals } : {}),
  };
}
