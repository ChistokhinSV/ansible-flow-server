// AFS-409: what a person reaches decides their menu and the page they land on. The menu follows
// rights only: Work in full for anyone with a workspace (or an approval to decide), Build only
// for who may edit something, Administration for who may manage it. The home is the person's
// choice among the homes they can reach; unchosen, Operations for someone who can run an
// operation and edit nothing, Inbox otherwise.
import type { Home, MyAccess } from './api';

export interface Reach {
  /** How many published operations they may run. */
  actions: number;
  /** AFS-620: the menu has Operations: they may launch one, published or not. */
  operations: boolean;
  /** Operations are all they have: Work shows only Operations. */
  actionOnly: boolean;
  /** They may edit something: Build is theirs. */
  edits: boolean;
  /** The keys of the workspaces they manage (an administrator manages all). */
  manages: string[];
  /** The homes they can reach, for the account menu's choice. */
  homes: Home[];
  /** The page they land on. */
  home: Home;
  /** What they chose, if anything (kept even while it cannot be reached). */
  chosen?: Home;
}

export function reachOf(input: {
  admin: boolean;
  /** How many workspaces they may see. */
  workspaces: number;
  access?: Pick<MyAccess, 'workspaces' | 'approves'> | undefined;
  actions: number;
  chosen?: Home | undefined;
}): Reach {
  const { admin, access, actions, chosen } = input;
  const rows = access?.workspaces ?? [];
  // Access that could not be read counts as reaching more, never less: the menu stays whole.
  const edits =
    admin ||
    !access ||
    rows.some((w) => w.level === 'rw' || w.manage || w.flows.some((f) => f.level === 'rw'));
  const launches =
    edits ||
    rows.some((w) => w.level === 'operator' || w.flows.some((f) => f.level === 'operator'));
  const inbox = admin || input.workspaces > 0 || !!access?.approves;
  const homes: Home[] = [
    ...(inbox || actions === 0 ? (['inbox'] as const) : []),
    ...(actions > 0 ? (['operations'] as const) : []),
  ];
  const suggested: Home = actions > 0 && !edits ? 'operations' : 'inbox';
  const fallback = homes.includes(suggested) ? suggested : (homes[0] ?? 'inbox');
  return {
    actions,
    operations: actions > 0 || launches,
    actionOnly: !inbox && actions > 0,
    edits,
    manages: rows.filter((w) => w.manage).map((w) => w.workspace.key),
    homes,
    home: chosen && homes.includes(chosen) ? chosen : fallback,
    ...(chosen ? { chosen } : {}),
  };
}
