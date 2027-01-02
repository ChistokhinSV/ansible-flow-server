// AFS-175: the words of actions, shared with the pages (which must not load the server's code).
// An action is an operation marked as one: a plain title, a sentence, the inputs it
// asks in its runners' words, and who may run it. ADR-0036.

export type ActionMode = 'check' | 'real';

/** AFS-176: the systems a run started from a link can tell how it ended (ADR-0037). */
export const ACTION_SYSTEMS = ['netbox', 'zabbix'] as const;
export type ActionSystem = (typeof ACTION_SYSTEMS)[number];
export const SYSTEM_NAME: Record<ActionSystem, string> = { netbox: 'NetBox', zabbix: 'Zabbix' };

/**
 * AFS-176: the query name of a link that says where a run's result goes back to (a NetBox object,
 * a Zabbix problem). Not an input: it never reaches the flow.
 */
export const REPLY_PARAM = '_reply';
/**
 * The query name of a link that says which inputs are empty on purpose, by their names between
 * commas. `count=` alone is NetBox's for a field without a value, and leaves the start value.
 */
export const EMPTY_PARAM = '_empty';

/**
 * AFS-176: what a link's `_reply` names, by system: a NetBox object (`dcim.device:1`) or a Zabbix
 * event (`event:2048`). Undefined when it is not one.
 */
export function replyObject(
  system: ActionSystem,
  value: string,
): { type: string; id: string } | undefined {
  const m =
    system === 'netbox'
      ? /^([a-z][a-z0-9_]{0,40}\.[a-z][a-z0-9_]{0,40}):(\d{1,12})$/.exec(value.trim())
      : /^(event):(\d{1,20})$/.exec(value.trim());
  return m?.[1] && m[2] ? { type: m[1], id: m[2] } : undefined;
}

/** AFS-176: where a run started from a link tells how it ended: a system, its credential, when. */
export interface ActionReply {
  system: ActionSystem;
  /** A credential of the workspace, of the system's kind (its address and token). */
  credential: string;
  /** failed: only when a run did not succeed; ended: every run that ends. */
  when: 'ended' | 'failed';
}

/** AFS-176: a signed link's token, as its action's Settings list it (never the token itself). */
export interface ActionToken {
  id: string;
  name: string;
  /** Its last four characters, to tell one from another. */
  hint: string;
  createdAt: string;
  createdBy: string;
  lastUsedAt?: string;
}

/** One input an action asks, in its runners' words. */
export interface ActionInput {
  /** The flow's input it fills. */
  name: string;
  /** What the form calls it ("Switch", not "devices"). */
  label: string;
  /** One line under the field, in plain words. */
  help?: string;
  /** Only these values; a host list: only these names (one or more). */
  choices?: string[];
  /** AFS-176: a host list without choices: only the hosts of this inventory group. */
  group?: string;
  /**
   * AFS-207: a host list: the value the form starts with. None: it starts empty and the runner
   * picks (never the configuration's value, which may be a whole group).
   */
  start?: string;
  /** AFS-207: a host list: at most this many hosts (1: one host), a group counted by its hosts. */
  max?: number;
}

/** AFS-437: a publication's hard scope: the devices any run of its operation may touch. */
export interface PublicationScope {
  /** Groups, host names or host patterns (`sw-*`, `fw-0?`): a device must match one. */
  allow: string[];
  /** At most this many devices in one run. */
  max: number;
}

/**
 * AFS-573: a count of devices only the run can check: its inventory is a dynamic one (or was not read
 * whole), so a name given may be a group. It is counted on the inventory Ansible has read.
 */
export interface AtMost {
  /** The input, as its form calls it. */
  label: string;
  names: string[];
  max: number;
}

export const SCOPE_ENTRIES_MAX = 20;
export const SCOPE_COUNT_MAX = 1000;
/**
 * AFS-573: a name as an inventory may have it ("Zabbix servers", "Lab/F5"), or one with `*` and `?`.
 * Not what Ansible reads as more than a name: a union, an exclusion, a range, a regular expression.
 */
const ENTRY = /^[\p{L}\p{N}_.*?](?:[\p{L}\p{M}\p{N}_.*?@+()#%/' -]{0,199})$/u;
/** An IPv6 address as a host's name; `edge:core` is a union. */
const isEntry = (a: string) => ENTRY.test(a) || (/^[\da-f:.]{3,60}$/i.test(a) && /:.*:/.test(a));

/** A scope as given to the settings: checked; null clears it. */
export function readScope(
  given: unknown,
): { scope: PublicationScope | null } | { error: string; field: string } {
  if (given === null || given === undefined) return { scope: null };
  if (typeof given !== 'object' || Array.isArray(given))
    return { error: 'A scope names allowed devices and a count', field: 'scope' };
  const { allow, max } = given as { allow?: unknown; max?: unknown };
  const list = Array.isArray(allow)
    ? [...new Set(allow.map((a) => (typeof a === 'string' ? a.trim() : '')).filter(Boolean))]
    : [];
  // An empty scope would read as "all" somewhere: it is refused, never stored.
  if (!list.length)
    return { error: 'Name at least one group or host the operation may run on', field: 'scope' };
  if (list.length > SCOPE_ENTRIES_MAX)
    return { error: `At most ${SCOPE_ENTRIES_MAX} groups or hosts in a scope`, field: 'scope' };
  const bad = list.find((a) => !isEntry(a) || a === 'all' || /^\*+$/.test(a));
  if (bad !== undefined)
    return {
      error: `${bad.slice(0, 60)} is not a group, host or pattern a scope can hold (not all, not *)`,
      field: 'scope',
    };
  if (typeof max !== 'number' || !Number.isInteger(max) || max < 1 || max > SCOPE_COUNT_MAX)
    return { error: `The most devices is a whole number, 1 to ${SCOPE_COUNT_MAX}`, field: 'scope' };
  return { scope: { allow: list, max } };
}

export const scopeOfText = (text: string | null | undefined): PublicationScope | undefined => {
  if (!text) return undefined;
  try {
    const read = readScope(JSON.parse(text));
    return 'scope' in read && read.scope ? read.scope : undefined;
  } catch {
    return undefined;
  }
};

/** An action's settings, as its own page sets them (AFS-201: `/operations/<id>/edit`). */
export interface ActionSettings {
  title: string;
  summary: string;
  asked: ActionInput[];
  mode: ActionMode;
  confirm: boolean;
  enabled: boolean;
  /**
   * AFS-176: retired by AFS-437: opening a link never starts a run. Always false when read; a
   * value given is ignored.
   */
  runOnOpen?: boolean;
  /** AFS-176: where a run started from a link tells how it ended; none when absent. */
  reply?: ActionReply | null;
  /**
   * AFS-436: true: it runs the branch's newest commit; false: it runs one commit (the one it
   * runs now, when it ran the newest) until "Update to latest". Absent: as it was (a new
   * publication with real runs is pinned).
   */
  follow?: boolean;
  /**
   * AFS-437: the devices any run of its operation may touch; null: none. Absent when set: as it
   * was (a page that does not know scopes never clears one).
   */
  scope?: PublicationScope | null;
}

/** An action's settings as read: with its owner (who set it last) and when. */
export interface Action extends ActionSettings {
  /** The operation's id: one configuration, one action. */
  id: string;
  /** AFS-436: the commit it runs, when pinned; absent: its operation's. */
  commit?: string;
  owner?: { login: string; name: string };
  updatedAt: string;
}

/** Someone who may run an action: a person or a group. */
export interface ActionGrant {
  id: string;
  operation: string;
  principal: { type: 'user' | 'group'; id: string; name: string };
  createdAt: string;
  createdBy: string;
}

/** An action grant as the workspace's Access tab lists it: with the action's title. */
export interface WorkspaceActionGrant extends ActionGrant {
  published: {
    title: string;
    operation: string;
    project: string;
    projectKey: string;
    /** AFS-207: on a group's page, which lists them across workspaces. */
    workspaceKey?: string;
  };
}

/** AFS-206: an action of a workspace as its Access tab lists it: with who may run it. */
export interface WorkspaceAction {
  /** The published operation's id: its operation's. */
  operation: string;
  title: string;
  enabled: boolean;
  operationName: string;
  /** The flow it runs (its file). */
  file: string;
  project: string;
  projectKey: string;
  projectName: string;
  /** Who may run it through a grant; operators of the flow and administrators may too. */
  grants: ActionGrant[];
}

/** A run of an action, as a card or the progress view says it. */
export interface ActionRunLine {
  id: string;
  number: number;
  state: string;
  createdAt: string;
  endedAt?: string;
  /** The state in words: "went well", "failed", "waiting for approval". */
  words: string;
}

/** An action on the Actions page. */
export interface ActionCard {
  id: string;
  title: string;
  summary: string;
  mode: ActionMode;
  workspace: { key: string; name: string };
  /** AFS-409: its project, for the catalog's groups and to tell same-named ones apart. */
  project: { key: string; name: string };
  /** AFS-409: its inventory, as the operation names it (tells same-named ones apart). */
  inventory?: string;
  /** AFS-409: a real run of it waits at an approval (its flow has one). */
  approval?: true;
  /** AFS-409: I starred it. */
  favourite?: true;
  /** The newest run of it that I started. */
  lastRun?: ActionRunLine;
  /** AFS-260: it is switched off: the words, with whom to ask. */
  off?: string;
}

/**
 * AFS-620: an operation this person may launch: a published one (its card, which opens its form) or
 * another (by its name; it opens the Launch page).
 */
export type LaunchableOperation = ActionCard & {
  published: boolean;
  /** AFS-147: its flow is not on the project's branch any more: it cannot be launched. */
  flowGone?: string;
};

/** One field of an action's form. */
export interface ActionField {
  name: string;
  label: string;
  help?: string;
  /** The flow's type of the input: host_list, string, integer, boolean, list, dict. */
  type?: string;
  required: boolean;
  choices?: string[];
  /** A host list without choices: its names can be picked from the inventory (hosts route). */
  hosts?: boolean;
  /** AFS-176: the inventory group its hosts are picked from. */
  group?: string;
  /** AFS-207: a host list takes at most this many hosts (1: one host). */
  max?: number;
  /** The value it starts with: the configuration's; a host list's, the action's own (AFS-207). */
  text: string;
}

/** An action's form: only the asked inputs, and what will happen in words. */
export interface ActionForm {
  id: string;
  title: string;
  summary: string;
  mode: ActionMode;
  confirm: boolean;
  fields: ActionField[];
  /** What will happen, a sentence each: the mode, the fixed values, the approvals on the way. */
  happens: string[];
  /** Whom to ask about it: its owner, then the administrators. */
  ask: string[];
  /** Why it cannot run now (its flow is gone, has errors): said instead of a form that fails. */
  blocked?: string;
  /** Who may also open its configuration (ro on the flow): the address of its page. */
  operationPage?: string;
  /** AFS-201: who may change it (rw on its workspace): the address of its own settings page. */
  editPage?: string;
  /** AFS-176: a link with every value runs as its page opens. */
  runOnOpen?: boolean;
  /** AFS-176: the system a run started from a link tells how it ended. */
  replies?: ActionSystem;
  /** AFS-481: for who may read the flow: the commit it runs, and its inventory. */
  commit?: string;
  inventory?: string;
  /** AFS-568: it follows a branch that lost commits nobody has read of yet: it runs the older state. */
  commitsLost?: { branch: string; count: number };
  /**
   * AFS-481: the fingerprint of what this form shows and would run (mode, commit, inventory,
   * fields, fixed values): a page sends it back with the run, which is refused when it moved.
   */
  seen?: string;
}

/**
 * AFS-176: what a link to an action gives (`/a/<action>?<input>=<value>`): its form, the values,
 * and whether it is ready to run (every asked value there and right) or a short form is needed.
 */
export interface ActionLink {
  form: ActionForm;
  /** Every asked input's value: the link's, else its start value. */
  values: Record<string, string>;
  /** The names the link gave a value for. */
  given: string[];
  /** Required inputs still empty. */
  missing: string[];
  /** Values that are not right, at their names, in the form's words. */
  problems: { field: string; message: string }[];
  /** Ready: every asked value is there and right; the page only confirms. */
  ready: boolean;
  /** The link names something the action does not ask: said in words, nothing to fill. */
  refused?: string;
  /** Where the result goes back (`_reply`), when the action tells a system and the link says it. */
  reply?: string;
  /** Why the result does not go back, when the link tried to say where and could not. */
  replyNote?: string;
  /** AFS-207: how many hosts each host list's value names (a group by its hosts), when known. */
  counts?: Record<string, number>;
}

/** The inventory's names a host list of an action offers. */
export interface ActionHosts {
  hosts: string[];
  groups: string[];
  /** The inventory has a dynamic source: its hosts are known only when it runs. */
  dynamic?: boolean;
  /** AFS-176: the hosts of each group the action narrows a host list to. */
  inGroup?: Record<string, string[]>;
  /** AFS-207: how many hosts each group offered has (its children's too). */
  sizes?: Record<string, number>;
  /** Why there are no names to pick. */
  why?: string;
  /** Why a part of the inventory could not be read here: other names may be typed, the run checks them. */
  unread?: string;
  /** The file and line at which Ansible stops reading the inventory: a run will not start. */
  stops?: string;
  /** AFS-447: the publication's scope; who is held to it is offered only names inside it. */
  scope?: { allow: string[]; max: number };
}

export type StepState = 'done' | 'running' | 'waiting' | 'failed' | 'not run' | 'to do';

/** How a run of an action goes, in words: what the progress view shows. */
export interface ActionProgress {
  published: { id: string; title: string };
  run: ActionRunLine & { mode: ActionMode; startedBy: string; startedAt?: string };
  /** One sentence: where it is now. */
  headline: string;
  /** `id`: the step's id, for a list's key only (never shown). */
  steps: { id: string; title: string; state: StepState }[];
  done: number;
  total: number;
  /**
   * An approval it waits at: the step, and who may decide it. AFS-411: until when it waits
   * (`deadline`) and the step its hosts go to when nobody decides by then (`timeout`).
   */
  waiting?: { step: string; by: string[]; since: string; deadline?: string; timeout?: string };
  /** AFS-411: the step it runs now, counted on the way a run that goes well takes. */
  stepAt?: { at: number; of: number; title: string };
  /** AFS-411: how many devices the run has, once it reached them. */
  devices?: number;
  /** Why it failed, in words. */
  failed?: string;
  /** Whom to ask: the action's owner, then the administrators. */
  ask: string[];
  /** The values it was asked for, by their labels; a secret-looking one as ***. */
  inputs: { label: string; value: string }[];
  /** The full run page, only for who may see the run. */
  runPage?: string;
  /** May run the action again (the form's address). */
  again?: string;
  /** AFS-213: once it ended, how each host went (the first 200), and how many more there are. */
  hosts?: {
    name: string;
    outcome: string;
    ok: boolean;
    step?: { key: string; title: string };
    /** AFS-407: the end it reached, by the word its count shows. */
    end?: { key: string; title: string; label: string; failed: boolean };
    rolledBack?: true;
    recovery?: 'verified' | 'failed' | 'not verified';
    /** AFS-439: what is known of the effect on the device. */
    effect?: 'verified' | 'none expected' | 'unknown';
    error?: string;
  }[];
  hostsMore?: number;
  /** AFS-407: all its hosts counted by where they ended. */
  counts?: { key: string; label: string; count: number; failed?: true }[];
}

/**
 * AFS-201: where an action's settings page is: its configuration, flow, project and workspace,
 * for the page's crumbs and its line back to the configuration.
 */
export interface ActionPlaceWords {
  workspaceKey: string;
  workspaceName: string;
  projectKey: string;
  operationName: string;
  flowFile: string;
}

/** AFS-201: an action's own settings page: where its settings are changed. */
export const actionEditAddress = (id: string) => `/operations/${encodeURIComponent(id)}/edit`;

/**
 * AFS-413: what a published operation runs and who may run it, for who may change it: the branch
 * it follows and its newest commit, or its pin; whether the flow has changes not saved yet; how
 * many people may run it through its grants.
 */
export interface PublishedStanding {
  runners: number;
  /** AFS-448: people not given it here who may run it through their operator role. */
  byRole?: number;
  branch?: string;
  commit?: string;
  pinned?: string;
  unsaved?: boolean;
  /** AFS-575: fields it asks for that the flow it runs has no input for: not on the form. */
  gone?: { name: string; label: string }[];
}

/** "Published · follows main, now at 3f2a…" or "Published · pinned to 3f2a…". No version counter. */
export function publishedWords(s: PublishedStanding): string {
  if (s.pinned) return `Published · pinned to ${s.pinned.slice(0, 12)}`;
  return `Published · follows ${s.branch ?? 'its branch'}${s.commit ? `, now at ${s.commit.slice(0, 12)}` : ''}`;
}

export const UNSAVED_WORDS = 'Unsaved changes to the flow are not in this operation';

const people = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`;

/**
 * "3 people can run this now", or "Nobody but editors can run this yet". AFS-448: `byRole`, the
 * people who may run it through their operator role without being given it here, said apart.
 */
export function runnersWords(count: number, byRole = 0): string {
  if (count <= 0 && byRole <= 0) return 'Nobody but editors can run this yet';
  if (byRole <= 0) return `${people(count)} can run this now`;
  if (count <= 0)
    return `${people(byRole)} can run this through their role; nobody is given it here`;
  return `${people(count)} can run this now, and ${byRole} more through their role`;
}
