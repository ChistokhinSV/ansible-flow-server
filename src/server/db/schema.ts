// The database's tables, as the query builder knows them. One schema for SQLite and PostgreSQL
// (ADR-0005): times are ISO 8601 text in UTC, truth values are 0 or 1, structured values are JSON
// text, ids are text. Nothing here depends on a type only one of the two databases has.
import type { ColumnType, Generated } from 'kysely';

/** A time as text: `2026-11-13T08:44:37.512Z`. Sorts as it reads. */
export type IsoTime = string;

/** What the server knows about itself: one row per name. */
export interface SettingTable {
  name: string;
  value: string;
  updated_at: IsoTime;
}

/** 0 or 1. */
export type Flag = number;

/**
 * AFS-200 (ADR-0041 §4): a setting given in the Settings page. `value_json`: the value in use, as
 * its variable would say it (JSON text; a secret's sealed); null: none (the default). `pending`:
 * a value of a setting that needs a restart, saved and applied at the next start (JSON; `null` in
 * it: back to the default then); null: none waits. `refused`: why the pending value was not
 * applied at the last start.
 */
export interface ServerSettingTable {
  name: string;
  value_json: string | null;
  pending: string | null;
  refused: string | null;
  changed_by: string | null;
  changed_at: IsoTime | null;
}

/** A person who signs in, or (later) a service account. */
export interface UserAccountTable {
  id: string;
  /** What they sign in with; lower case, unique. */
  login: string;
  name: string;
  /** Where a notification for this person goes. */
  email: string | null;
  webhook_url: string | null;
  /** An argon2id hash; null for an account that cannot sign in with a password. */
  password_hash: string | null;
  is_admin: Flag;
  disabled: Flag;
  /** A service account: a program's identity, signed in only with tokens, never a password. */
  service: Flag;
  created_at: IsoTime;
  updated_at: IsoTime;
  last_login_at: IsoTime | null;
  /** AFS-30: the OIDC provider that made them an administrator; null: by hand (or not one). */
  admin_source: string | null;
  /** AFS-31: the directory whose sync disabled them (they left it); null: by hand (or not). */
  disabled_source: string | null;
}

/** AFS-31: an LDAP or Active Directory directory people sign in with. */
export interface LdapDirectoryTable {
  id: string;
  key: string;
  name: string;
  /** Directories are tried in this order. */
  position: number;
  /** ldaps://host:636, or ldap://host:389 with StartTLS. */
  url: string;
  start_tls: Flag;
  /** The service account that searches; null: an anonymous search. */
  bind_dn: string | null;
  bind_password_enc: string | null;
  user_base: string;
  /** With {login} where the typed login goes (escaped). */
  user_filter: string;
  /** What stays the same when a person is renamed: entryUUID, objectGUID. */
  id_attr: string;
  login_attr: string;
  name_attr: string;
  email_attr: string;
  group_mode: 'memberof' | 'search';
  group_base: string | null;
  /** With {dn} where the person's DN goes. */
  group_filter: string | null;
  ad_disabled: Flag;
  sync_minutes: number;
  enabled: Flag;
  last_sync_at: IsoTime | null;
  last_sync_result: string | null;
  created_at: IsoTime;
  updated_at: IsoTime;
}

/** AFS-31: a directory group (DN or name) and the server group (or administrator) it is. */
export interface LdapMappingTable {
  id: string;
  directory_id: string;
  group_value: string;
  group_id: string | null;
  admin: Flag;
}

/** AFS-31: a person as a directory knows them. */
export interface LdapIdentityTable {
  directory_id: string;
  object_id: string;
  dn: string;
  user_id: string;
  created_at: IsoTime;
  last_at: IsoTime;
}

/** People who are given access together, and notified together. */
export interface UserGroupTable {
  id: string;
  name: string;
  email: string | null;
  webhook_url: string | null;
  created_at: IsoTime;
  updated_at: IsoTime;
}

export interface GroupMemberTable {
  group_id: string;
  user_id: string;
  /** AFS-30: the OIDC provider whose claim made it; null: by hand. */
  source: string | null;
}

/** AFS-241: a secret provider credentials may read their secret fields from. */
export interface SecretProviderTable {
  id: string;
  /** Unique; what a credential's reference names. */
  key: string;
  name: string;
  /** vault, conjur, ccp or aws. */
  kind: string;
  /** Address, CA, timeout and the kind's own fields, as JSON. */
  settings_json: string;
  /** The names of the secret parts it holds, as JSON. */
  has_json: string;
  /** The secret part (a token, an API key, a client key): JSON, sealed under secret-provider:<id>. */
  secret_enc: string | null;
  /** The ids of the workspaces whose credentials may use it, as JSON. */
  workspaces_json: string;
  created_at: IsoTime;
  updated_at: IsoTime;
}

/** AFS-30: an OIDC provider people sign in with. */
export interface OidcProviderTable {
  id: string;
  /** In the sign-in address: /api/v1/auth/oidc/<key>/start. */
  key: string;
  name: string;
  issuer: string;
  client_id: string;
  /** The client secret, sealed; null for a public client (PKCE only). */
  secret_enc: string | null;
  scopes: string;
  /** The claim that lists a person's groups (`groups`). */
  groups_claim: string;
  /** The claim a new person's login comes from (`preferred_username`). */
  login_claim: string;
  enabled: Flag;
  created_at: IsoTime;
  updated_at: IsoTime;
}

/** AFS-30: a value of a provider's groups claim, and the server group (or administrator) it is. */
export interface OidcMappingTable {
  id: string;
  provider_id: string;
  claim_value: string;
  group_id: string | null;
  admin: Flag;
}

/** AFS-30: a person as a provider knows them. */
export interface UserIdentityTable {
  provider_id: string;
  subject: string;
  user_id: string;
  created_at: IsoTime;
  last_at: IsoTime;
}

/** AFS-30: a sign-in under way, until the provider sends the person back. */
export interface OidcLoginTable {
  state: string;
  provider_id: string;
  verifier: string;
  nonce: string;
  return_to: string;
  expires_at: IsoTime;
}

/** A sign-in that is still good. The cookie holds a token; this holds its hash. */
export interface SessionTable {
  /** SHA-256 of the token, in hex: reading the table gives nobody a session. */
  id: string;
  user_id: string;
  created_at: IsoTime;
  last_seen_at: IsoTime;
  /** The end of the session whatever happens. */
  expires_at: IsoTime;
  ip: string | null;
  user_agent: string | null;
}

/** A team's space: its projects, and later its credentials and who may do what in it. */
export interface WorkspaceTable {
  id: string;
  /** Its short name in addresses; lower case, unique. */
  key: string;
  name: string;
  description: string | null;
  /** AFS-28: who launched a run may decide its approvals too. Default no. */
  self_approve: Flag;
  /** AFS-179: operators may start debug runs (else rw on the flow). Default no. */
  operators_debug: Flag;
  /** AFS-45: new operations refuse real runs without passing scenarios. Default no. */
  require_scenarios: Generated<Flag>;
  created_at: IsoTime;
  updated_at: IsoTime;
}

/** How a project's mirror stands against its source. */
export type SyncState = 'never' | 'ok' | 'error';

/** A git repository whose flows the server runs. */
export interface ProjectTable {
  id: string;
  workspace_id: string;
  /** Its short name in addresses; unique in its workspace. */
  key: string;
  name: string;
  /**
   * Where the repository is fetched from. Never holds a password. Empty: the server hosts the
   * repository itself.
   */
  git_url: string;
  /** The branch whose commits may run. */
  git_ref: string;
  /** The commit that branch was at when the mirror was last brought up to date. */
  commit_id: string | null;
  sync_state: SyncState;
  /** Why the last attempt failed, in words for the project's page. */
  sync_error: string | null;
  /** When the source was last asked, whether it answered or not. */
  synced_at: IsoTime | null;
  /** Ask the source this often, in seconds; 0: only when told to. */
  poll_seconds: number;
  /** The credential the server signs in to the source with; null: none. */
  git_credential_id: string | null;
  /** SHA-256 of the token a push hook must show; null: no hook. */
  hook_token_hash: string | null;
  /** AFS-61: the same token sealed with the master key, to check GitHub's signature; null: none. */
  hook_secret_enc: string | null;
  /** AFS-79: 1 when the project is a library: its flows' subflows are offered to every project. */
  library: number;
  /** AFS-150: what the project is for, in a line; null: none. */
  description: string | null;
  created_at: IsoTime;
  updated_at: IsoTime;
}

/** A personal access token: a program acts as its owner with it. */
export interface ApiTokenTable {
  id: string;
  user_id: string;
  name: string;
  /** SHA-256 of the token, in hex. */
  token_hash: string;
  /** The token's last four characters, to tell one from another. */
  hint: string;
  read_only: Flag;
  /** The one workspace the token may reach; null: all its owner may. */
  workspace_id: string | null;
  /** AFS-24: an agent with this token may decide approvals over MCP (off unless asked for). */
  mcp_approve: Flag;
  /** AFS-177: an agent with this token may drive step-by-step runs over MCP (run_step). */
  mcp_run_control: Flag;
  /** AFS-116: the run this token was made for; it ends with the run and decides no approval. */
  run_id: string | null;
  created_at: IsoTime;
  last_used_at: IsoTime | null;
  expires_at: IsoTime | null;
}

/** One branch changed by one push through the server. */
export interface GitPushTable {
  id: string;
  project_id: string;
  /** Who pushed; kept as text too, for when the person is gone. */
  user_id: string;
  login: string;
  /** The branch, without refs/heads/. */
  ref: string;
  /** The commit before; null: the branch was made by this push. */
  old_commit: string | null;
  /** The commit after; null: the branch was deleted by this push. */
  new_commit: string | null;
  /** AFS-149: how it came (store.ts PushKind); null for pushes written down before. */
  kind: string | null;
  created_at: IsoTime;
}

/** A credential of a workspace; its secret part is sealed with the master key. */
export interface CredentialTable {
  id: string;
  workspace_id: string;
  /** Unique in its workspace. */
  name: string;
  /** What it holds (secrets/credentials.ts). */
  kind: string;
  description: string | null;
  /** The part that is not secret, as JSON. */
  fields_json: string;
  /** The names of the secret parts it holds, as JSON. */
  has_json: string;
  /** The secret part: JSON, sealed (secrets/crypto.ts). */
  secret_enc: string;
  /**
   * AFS-241: secret fields taken from a secret provider, by field name, as JSON: where each is
   * read when a run starts. Not secret, but shown only to the workspace's administrators.
   */
  refs_json: string | null;
  created_at: IsoTime;
  updated_at: IsoTime;
}

/** A flow of a project with what a run of it needs, saved under a name. */
export interface LaunchConfigTable {
  id: string;
  project_id: string;
  /** Unique in its project. */
  name: string;
  description: string | null;
  flow_file: string;
  /** Another branch than the project's; null: the project's. */
  git_ref: string | null;
  /** A pinned commit; null: the newest of the branch. */
  commit_id: string | null;
  inventory: string | null;
  /** AFS-424: a workspace inventory it runs with, in place of `inventory`. */
  inventory_id: string | null;
  ee_image: string | null;
  /** AFS-32: runs in this environment's newest good build. */
  environment_id: string | null;
  /** check or real. */
  mode: string;
  run_limit: string | null;
  /** Start values of the flow's inputs, as JSON. */
  inputs_json: string;
  /** AFS-29: who its runs tell, and when ({when, to}), as JSON; null: nobody. */
  notify_json: string | null;
  /** AFS-330: where its runs go, as a JSON list of targets; null: the default worker tags. */
  targets_json: string | null;
  /** AFS-330: `none`: no last resort; null: the server's setting. */
  last_resort: string | null;
  /** AFS-45: 1: a real run needs the commit's scenarios passed in Ansible. */
  require_scenarios: Generated<Flag>;
  /** AFS-422: 1: its wrapped playbooks may run plays on the controller (localhost). */
  controller_plays: Generated<Flag>;
  created_at: IsoTime;
  updated_at: IsoTime;
  /**
   * AFS-401 (ADR-0042): its launch form, what was an action's row (AFS-175). `form_title` null:
   * it has none. The inputs it asks ([{name, label, help?, choices?, group?, start?, max?}]) as
   * JSON; the mode a run from the form has; 1: Run asks to confirm first; 0: turned off (its
   * words and grants are kept); who set it last, whom its runners ask.
   */
  form_title: string | null;
  form_summary: string | null;
  form_asked_json: string | null;
  form_mode: string | null;
  form_confirm: Generated<Flag>;
  form_enabled: Generated<Flag>;
  /** AFS-176: 1: a link with every value runs as its page opens. */
  form_run_on_open: Generated<Flag>;
  /** AFS-176: where a run started from a link tells how it ended ({system, credential, when}). */
  form_reply_json: string | null;
  /** AFS-436: the commit it runs; null: its operation's (a pin, or the branch's newest). */
  form_commit: string | null;
  /** AFS-436: 1: it follows the branch by choice (null form_commit). */
  form_follow: Generated<Flag>;
  /** AFS-437: the publication's hard scope, as JSON; null: none. */
  form_scope: string | null;
  form_owner_id: string | null;
  form_owner_login: string | null;
  form_created_at: IsoTime | null;
  form_updated_at: IsoTime | null;
}

/** A credential an operation's runs get. */
export interface LaunchConfigCredentialTable {
  config_id: string;
  credential_id: string;
  /** The order they were named in. */
  position: number;
}

/** AFS-400: a secret input an operation's runs get: sealed, never read back. */
export interface LaunchConfigInputTable {
  config_id: string;
  /** The flow input's name. */
  name: string;
  /** The value, sealed with the server's key and bound to the configuration and the name. */
  sealed: string;
  updated_at: string;
}

/** A run of a flow: what it is of, where it is in the queue, and how it ended. */
export interface RunTable {
  id: string;
  /** Counts the project's runs. */
  number: number;
  project_id: string;
  /** The operation it came from; kept as text, the configuration may go. */
  config_id: string | null;
  config_name: string | null;
  commit_id: string;
  git_ref: string | null;
  flow_file: string;
  flow_key: string;
  flow_name: string;
  flow_version: number;
  mode: string;
  inventory: string | null;
  /** AFS-424: the workspace inventory it ran with: its id, its name then and the version. */
  inventory_id: string | null;
  inventory_name: string | null;
  inventory_version: number | null;
  /** AFS-426: of a plugin inventory, the read it ran with (`workspace_inventory_read.number`). */
  inventory_read: number | null;
  /** AFS-427: hosts typed at launch for this check run, JSON `{ hosts, group? }`. */
  typed_hosts: string | null;
  /** AFS-436: the run plan it was launched with (launch/plan.ts), JSON; null before 2.0. */
  plan_json: string | null;
  ee_image: string | null;
  /** AFS-170: 1 when ee_image was the server's default as the run started, 0 its own, null unknown. */
  ee_default: Flag | null;
  run_limit: string | null;
  /** The inputs in full, as JSON, sealed with the master key (secrets/crypto.ts). */
  inputs_enc: string;
  /** The inputs with secret-looking values as ***, as JSON. */
  inputs_shown_json: string;
  targets_json: string;
  credentials_json: string;
  /** queued, running, waiting, succeeded, failed, cancelled, lost (runs/queue.ts). */
  state: string;
  requested_by: string;
  requested_login: string;
  created_at: IsoTime;
  updated_at: IsoTime;
  claimed_at: IsoTime | null;
  started_at: IsoTime | null;
  ended_at: IsoTime | null;
  /** How many times a worker took it. */
  attempts: number;
  /** The worker that has it, its lease's token, and until when. */
  lease_owner: string | null;
  lease_token: string | null;
  lease_until: IsoTime | null;
  cancel_requested: Flag;
  cancelled_by: string | null;
  error: string | null;
  /** How the run went, as the designer shows it (its RunView), as JSON. */
  view_json: string | null;
  /** AFS-105: the hosts it ran on and those that failed, from its view (lists read no views). */
  host_count: number | null;
  failed_count: number | null;
  /** AFS-407: its hosts counted by where they ended (OutcomeCount[]), as JSON; null: not yet. */
  outcome_counts_json: string | null;
  /** The designer's folder of the run: its events. */
  run_dir: string | null;
  /** AFS-28: a run of a flow with approvals: the segments it ran ([{name, dir}]), as JSON. */
  segments_json: string | null;
  /** AFS-26: a dev run: the bundle of someone's work it ran (a check run of unpushed work). */
  dev_bundle: string | null;
  /** AFS-34: the schedule that launched it. */
  schedule_id: string | null;
  /**
   * AFS-493: who else decided what it does, and the signed link it came by
   * (approvals/shapers.ts LaunchedThrough), as JSON; null: its launcher alone.
   */
  shaped_by_json: string | null;
  /** AFS-175: started through an action: the action's title then; null: not through one. */
  action_title: string | null;
  /**
   * AFS-177: a step-by-step run: {every, points, timeoutS, control?} as JSON (control: what the
   * run's driver said last, carried into the segment after an approval); null: a normal run.
   */
  step_json: string | null;
  /** AFS-177: the step it is paused before now (its title); null while it is not paused. */
  step_paused: string | null;
  /** AFS-310: 1 when it is paused after that step (a debug run's failure pause). */
  step_paused_after: number | null;
  /**
   * AFS-214: a run of another run again: {id, number, hosts, count} as JSON (hosts: the set it
   * took, `all`, `not-ok`, `failed`, `unreachable`, `stopped` or `chosen`); null: launched.
   */
  relaunch_of_json: string | null;
  /** AFS-240: the hosts it runs on (a subset of the run it is again), as a JSON list; null: all. */
  limit_hosts_json: string | null;
  /** AFS-330 (ADR-0041): `flow`, `scenarios` or `probe`; flow runs only so far. */
  kind: string;
  /**
   * AFS-330: the worker targets it was launched with, the last resort resolved, as a JSON list
   * (runs/targets.ts); null: a run from before targets, which only the built-in worker takes.
   */
  worker_targets_json: string | null;
  /** The index of the target it reached (0: the main one), and when. */
  target_reached: number | null;
  target_since: string | null;
  /** Since when the next target's condition holds about the reached one; null: it does not. */
  target_held_since: string | null;
  /** When it last joined the queue (launch, or back from an approval): the queue wait counts. */
  queued_at: string | null;
  /**
   * AFS-571: from when a queued run's wait for a worker counts (the queue wait); null: from
   * `queued_at`; `held`: not now, it waits for its project's place alone (runs/queue.ts advance).
   */
  worker_wait_from: string | null;
  /** Its moves along the targets, as a JSON list (runs/targets.ts Move). */
  moves_json: string | null;
  /** The worker that took it last, by id and by its name then. */
  worker_id: string | null;
  worker_name: string | null;
  /** The job protocol's (AFS-331): the last event batch kept, contact lost, the reports. */
  events_seq: number | null;
  contact_lost_at: string | null;
  lost_reason: string | null;
  late_report_json: string | null;
}

/** AFS-175: "may run this action", given to a user or a group; nothing else of the workspace. */
export interface ActionGrantTable {
  id: string;
  config_id: string;
  principal_type: string;
  principal_id: string;
  created_at: IsoTime;
  created_by: string;
}

/**
 * AFS-176: a signed link's token: lets a system with no person (a Zabbix action, a NetBox
 * webhook) run one action, as whoever made it. Kept as a hash; shown once.
 */
export interface ActionTokenTable {
  id: string;
  config_id: string;
  name: string;
  token_hash: string;
  hint: string;
  created_by: string;
  created_login: string;
  created_at: IsoTime;
  last_used_at: IsoTime | null;
}

/** AFS-176: a run started from a link that tells a system how it ended (a NetBox object, a Zabbix event). */
export interface ActionReplyTable {
  run_id: string;
  config_id: string;
  system: string;
  object: string;
  created_at: IsoTime;
}

/**
 * AFS-28: an approval a run reached. The run waits until someone decides it or its time is up,
 * then goes on with the segment the decision picks.
 */
export interface RunGateTable {
  id: string;
  run_id: string;
  /** The approval node (its id and key) and the segment that waits at it. */
  node_id: string;
  node_key: string;
  title: string;
  segment: string;
  /** waiting, approved, rejected, timed out, cancelled. */
  status: string;
  /** The host sets the segment carried, as JSON: what the next segment starts with. */
  carried_json: string;
  /** When it times out (the node's settings.timeout), or null. */
  deadline: IsoTime | null;
  /** The node's approvers, notify and message when the run reached it, as JSON. */
  approval_json: string | null;
  decided_by: string | null;
  decided_at: IsoTime | null;
  comment: string | null;
  created_at: IsoTime;
  /**
   * AFS-431: what the deciders were shown, kept once when the gate opened (JSON of
   * `GateEvidence`). JSON `null`: a run of no operation, nothing to weigh. SQL null: a gate opened
   * before this was kept (legacy), never worked out again once decided.
   */
  evidence_json: string | null;
}

/** One thing someone did (or tried), as the audit log keeps it. Rows are only added. */
export interface AuditEntryTable {
  id: string;
  at: IsoTime;
  /** Who: the user, when known (a refused sign-in may name only the login tried). */
  actor_id: string | null;
  actor_login: string | null;
  /** The personal access token the request was signed in with. */
  token_id: string | null;
  /** ui, api, git, cli, server. */
  source: string;
  action: string;
  object_type: string;
  object_id: string | null;
  object_name: string | null;
  /** ok, refused, failed. */
  result: string;
  status: number | null;
  ip: string | null;
  request_id: string | null;
  /** What else is worth knowing, as JSON; never a secret value. */
  detail_json: string | null;
}

/**
 * Who may do what where: a user or a group, a level, on a whole workspace or on one flow (a
 * project's flow file). A flow grant replaces the workspace grant for that flow.
 */
export interface AccessGrantTable {
  id: string;
  /** user or group. */
  principal_type: string;
  principal_id: string;
  /** ro, operator, rw, approve. */
  level: string;
  workspace_id: string;
  /** Both set for a grant on one flow; both null for the whole workspace. */
  project_id: string | null;
  flow_file: string | null;
  created_at: IsoTime;
  created_by: string;
}

/**
 * AFS-29: one message to one place (an email address or a webhook), kept until it is sent or
 * given up on, and then as the delivery log. One event makes as many as it has recipients.
 */
export interface NotificationTable {
  id: string;
  /** The event it tells of; deliveries of one event share it. */
  event_id: string;
  /** approval.waiting, approval.decided, run.ended, certificate.expiring, test. */
  event: string;
  /** email or webhook. */
  channel: string;
  /** Who it is for: a login, a group's name, or the address itself. */
  recipient: string;
  /** The email address or the webhook's URL. A URL can hold a secret: never shown in full. */
  target: string;
  /** What is sent ({subject, text, payload}), as JSON; never a secret value. */
  message_json: string;
  run_id: string | null;
  /** Set for an event that must be told once only (a certificate's warning); unique. */
  dedupe: string | null;
  /** pending, sent, failed (given up). */
  status: string;
  attempts: number;
  /** When it is tried next; while one is being tried, until when it is that server's. */
  next_at: IsoTime;
  last_error: string | null;
  created_at: IsoTime;
  sent_at: IsoTime | null;
}

/**
 * AFS-26: someone's unpushed work, taken in as a git bundle: its commit is kept under
 * refs/afs/dev/<id> of the project's repository until it expires. Only check runs take it.
 */
/** AFS-424: an inventory of a workspace, kept on the server (static: its YAML text). */
export interface WorkspaceInventoryTable {
  id: string;
  workspace_id: string;
  /** Unique in its workspace. */
  name: string;
  description: string | null;
  /** static, or dynamic (AFS-426: `text` is an inventory plugin's configuration, or a script). */
  kind: string;
  text: string;
  /** Counts its saves: 1, 2, 3… */
  version: number;
  created_by: string;
  created_at: IsoTime;
  updated_by: string;
  updated_at: IsoTime;
  /** AFS-426, dynamic: the environment whose image reads it (null: the server's default image). */
  environment_id: string | null;
  /** AFS-426, dynamic: the credentials it is read with (ids, JSON). */
  credentials_json: string | null;
  /** AFS-426, dynamic: minutes between reads (0: only on Read now). */
  every_minutes: number | null;
  /** AFS-426, dynamic: when it is read next. */
  next_read_at: IsoTime | null;
  /** AFS-426, dynamic: the newest good read (`workspace_inventory_read.number`). */
  last_read: number | null;
  /** AFS-426, dynamic: when the newest read failed, and why; null once one is good again. */
  failed_at: IsoTime | null;
  read_error: string | null;
}

/**
 * AFS-426: an answer of a dynamic inventory, as YAML. A read that answers the same as the newest
 * one only moves its `last_at`; another answer is a new number. A run keeps the number it ran with.
 */
export interface WorkspaceInventoryReadTable {
  inventory_id: string;
  number: number;
  text: string;
  hosts: number;
  groups: number;
  /** The version of the configuration it was read with. */
  version: number;
  first_at: IsoTime;
  last_at: IsoTime;
}

/** AFS-424: one saved version of a workspace inventory. */
export interface WorkspaceInventoryVersionTable {
  inventory_id: string;
  version: number;
  text: string;
  /** What the save did, in words ("Added sw-edge-03 to edge."). */
  note: string;
  by_login: string;
  at: IsoTime;
}

/** AFS-32: an execution environment of a workspace: a spec to build, or a registered image. */
export interface EnvironmentTable {
  id: string;
  workspace_id: string;
  name: string;
  description: string | null;
  /** spec or image. */
  kind: string;
  image: string | null;
  spec_json: string | null;
  keep: number;
  /** AFS-71: where good builds are pushed (`registry.example.com/net`), and who signs in there. */
  registry: string | null;
  registry_credential_id: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

/** AFS-32: one build of an environment (or, for a registered image, one look at it). */
export interface EnvironmentBuildTable {
  id: string;
  environment_id: string;
  number: number;
  /** queued, building, done, failed. */
  state: string;
  image: string | null;
  lock_json: string | null;
  catalog_json: string | null;
  error: string | null;
  pruned: number;
  /** AFS-71: the name and digest pushed to the environment's registry, or why the push failed. */
  pushed_image: string | null;
  pushed_digest: string | null;
  push_error: string | null;
  by_id: string;
  by_login: string;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
}

/** AFS-34: an operation run on a cron, or once at a set time. */
export interface ScheduleTable {
  id: string;
  config_id: string;
  name: string;
  /** `cron` or `once`. */
  kind: string;
  cron: string | null;
  timezone: string;
  /** For `once`: when, as an ISO time. */
  once_at: string | null;
  enabled: number;
  /** check or real; null: the configuration's. */
  mode: string | null;
  /** Non-secret input values over the configuration's start values. */
  inputs_json: string;
  /** A pinned commit; null: the newest on the configuration's branch at fire time. */
  commit_id: string | null;
  /** After downtime: `once` (one catch-up run) or `skip`. */
  missed: string;
  /** While its last run has not ended: `skip` or `queue`. */
  overlap: string;
  owner_id: string;
  owner_login: string;
  next_at: string | null;
  last_at: string | null;
  /** ok, skipped, refused, failed. */
  last_result: string | null;
  last_detail: string | null;
  last_run_id: string | null;
  /** AFS-170: the last fire's flow errors (FlowError[]), as JSON, when its flow could not run. */
  last_errors_json: string | null;
  /** AFS-210: why the server turned it off (its flow moved or deleted); null otherwise. */
  off_why: string | null;
  /** AFS-478: the fire under way (schedules.ts, `Firing`); null: none. */
  firing_json: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

/** AFS-493: who last changed each setting that decides what a schedule or an operation runs. */
export interface SettingChangeTable {
  /** `schedule` or `operation`. */
  kind: string;
  object_id: string;
  /** A setting's name; a start value is `inputs.<name>`; `made`: who made the schedule. */
  setting: string;
  user_id: string;
  login: string;
  at: IsoTime;
}

export interface DevBundleTable {
  id: string;
  project_id: string;
  commit_id: string;
  /** Bytes of the bundle as it came. */
  size: number;
  created_by: string;
  created_login: string;
  created_at: IsoTime;
  expires_at: IsoTime;
  /**
   * AFS-404: the flow a check run of it runs in place of the operation's (a role draft's: one
   * step that runs the role). Null or absent: the operation's own.
   */
  flow_file?: string | null;
}

/** AFS-177: a person's pause points on one flow (kept by the server, not in the flow file). */
export interface PausePointTable {
  user_id: string;
  project_id: string;
  flow_file: string;
  /** The steps' node ids, as JSON; AFS-179: or points with settings ({node, condition, ...}). */
  points_json: string;
  /** AFS-179: the debugger's failure filters ({failed, unreachable}) as JSON; null: not set. */
  failures_json: string | null;
  updated_at: IsoTime;
}

/** AFS-250: a person's watch expressions on a flow (the web debugger), kept by the server. */
export interface DebugWatchTable {
  user_id: string;
  project_id: string;
  flow_file: string;
  /** The expressions, as a JSON list of strings. */
  exprs_json: string;
  updated_at: IsoTime;
}

/** AFS-299: an inbox item a person marked read (ADR-0040 §8). */
/**
 * AFS-46: an AWX import: a preview kept for a day (`preview`), then what it made (`imported`).
 * `items_json` holds each template's kind, id, name, flow, configuration and schedules; no secret.
 */
export interface AwxImportTable {
  id: string;
  project_id: string;
  workspace_id: string;
  by_id: string;
  by_login: string;
  at: IsoTime;
  /** preview or imported. */
  state: string;
  /** credential or file. */
  source_kind: string;
  /** The credential's name, or "export file". */
  source_label: string;
  /** AWX's host, never its path or a token. */
  awx_host: string | null;
  branch: string | null;
  commit_id: string | null;
  items_json: string;
}

export interface InboxReadTable {
  user_id: string;
  /** The item's kind: failed (a lost run too), draft or certificate. */
  kind: string;
  /** A run's or a draft's id; the certificate's end (notAfter), so a new certificate is new. */
  item_id: string;
  read_at: IsoTime;
}

/** AFS-179: an answer a debug run's pause gave the debugger (scopes, watch), masked, kept. */
export interface RunDebugTable {
  id: string;
  run_id: string;
  pause_id: string;
  node: string;
  play: string | null;
  /** op, host and expressions: one row per key and pause. */
  entry_key: string;
  op: string;
  host: string | null;
  exprs_json: string | null;
  answer_json: string;
  /** Bytes of answer_json (at most 1 MB per run). */
  size: number;
  created_at: IsoTime;
}

/** AFS-53: a destination of event streaming: a syslog receiver or an OpenTelemetry collector. */
export interface StreamSinkTable {
  id: string;
  name: string;
  /** syslog or otlp. */
  type: string;
  enabled: Flag;
  /** Sends audit entries. */
  audit: Flag;
  /** Sends runs (syslog: start and end lines; otlp: a trace at the end). */
  runs: Flag;
  /** Its settings ({syslog} or {otlp}, stream/store.ts), as JSON; never a secret. */
  config_json: string;
  /** OTLP headers ({name: value}, as JSON), sealed with the master key. */
  headers_enc: string | null;
  max_backlog: number;
  max_age_days: number;
  last_success_at: IsoTime | null;
  last_error: string | null;
  last_error_at: IsoTime | null;
  /** Nothing sent since: set at the first failure after a success. */
  failing_since: IsoTime | null;
  /** 1: administrators were told of this failing spell (stream.failing). */
  failing_told: Flag;
  /** Rows dropped over the backlog's bounds or refused, counted since it was made. */
  dropped: number;
  /** When drops were last put in the audit log (once an hour at most). */
  dropped_told_at: IsoTime | null;
  /** AFS-248: a failing destination is tried again from then (null: now). */
  retry_at: IsoTime | null;
  /** AFS-248: tries that failed in a row, for the wait before the next one. */
  retries: number;
  created_at: IsoTime;
  updated_at: IsoTime;
}

/** AFS-53: the outbox of event streaming: one row per sink, kind and audit entry or run. */
export interface StreamDeliveryTable {
  sink_id: string;
  /** audit, run-start or run-end. */
  kind: string;
  /** The audit entry's id or the run's id. */
  ref_id: string;
  /** pending, inflight (written to a syslog socket, not yet counted sent), sent, dropped. */
  status: string;
  attempts: number;
  /** When it is tried next; while taken, until when it is that server's; inflight: when written. */
  next_at: IsoTime;
  /** The token of the server that took it. */
  taken_by: string | null;
  last_error: string | null;
  created_at: IsoTime;
  sent_at: IsoTime | null;
}

/**
 * AFS-328 (ADR-0041 §1): a worker that runs jobs. The built-in worker (`server`, the server's own
 * executor) is a row too, with no token and no slots of its own (AFS_MAX_RUNS).
 */
export interface WorkerTable {
  id: string;
  /** Unique; `server` is the built-in worker's. */
  name: string;
  built_in: Flag;
  tags_json: string;
  /** The workspace ids it may run, as JSON; null: every workspace. */
  workspaces_json: string | null;
  /** Jobs at once, 1 to 32; null for the built-in worker. */
  slots: number | null;
  /** waiting (registration not spent), active, draining or revoked. */
  state: string;
  /** SHA-256 of the worker token; null until registered, and once revoked. */
  token_hash: string | null;
  /** The token before the last rotation, good until `prev_until` (null: the new one is unused). */
  prev_token_hash: string | null;
  prev_until: IsoTime | null;
  rotated_at: IsoTime | null;
  /** 1: an administrator asked for a new token: the next heartbeat carries it. */
  rotate_due: Flag;
  version: string | null;
  engine: string | null;
  os: string | null;
  /** The address its registration and last heartbeat came from. */
  address: string | null;
  registered_at: IsoTime | null;
  last_seen_at: IsoTime | null;
  free_slots: number | null;
  disk_free_mb: number | null;
  /** The images it holds ([{name, digest}], at most 200), as JSON. */
  images_json: string | null;
  /** AFS-338: its spool and snapshot cache as it last said (WorkerHealth), as JSON. */
  health_json: string | null;
  /** When administrators were told it went offline (once per outage). */
  offline_told_at: IsoTime | null;
  created_by: string | null;
  created_at: IsoTime;
  updated_at: IsoTime;
}

/** AFS-328: a one-time registration token (`afsr_`), as a hash, good for an hour. */
export interface WorkerRegistrationTable {
  id: string;
  token_hash: string;
  worker_id: string;
  expires_at: IsoTime;
  used_at: IsoTime | null;
  created_by: string | null;
  created_at: IsoTime;
}

/** AFS-328: what the server asks of a worker's job, kept until the worker answers it. */
export interface WorkerCommandTable {
  id: string;
  worker_id: string;
  run_id: string | null;
  /** stop, step, inspect, points. */
  kind: string;
  body_json: string | null;
  at: IsoTime;
  answered_at: IsoTime | null;
}

/**
 * AFS-45 (ADR-0041 §5): a check of one flow's scenarios at one commit: simulated at once on the
 * server, verified in Ansible by a job of kind `scenarios` (a `run` row), or reused from an
 * earlier check with the same scenario key.
 */
export interface ScenarioCheckTable {
  id: string;
  project_id: string;
  commit_id: string;
  /** The branch the commit was the newest of, when the check was for a branch. */
  git_ref: string | null;
  flow_file: string;
  /** scenarioKey(doc, file, image): equal keys, equal verdicts. */
  scenario_key: string;
  /** queued, running, passed, failed, error, dropped (a newer commit's check took its place). */
  state: string;
  /** How many scenarios the file has. */
  total: number;
  /** The simulation's ScenarioResults, as JSON. */
  simulated_json: string | null;
  /** Ansible's ScenarioResults (masked), as JSON, each as it ended. */
  results_json: string | null;
  /** The job (a run of kind `scenarios`) that verifies it; null when reused or not queued. */
  job_id: string | null;
  image: string | null;
  /** The commit whose verdict it reused (same scenario key). */
  same_as: string | null;
  /** push or demand. */
  reason: string;
  requested_by: string | null;
  requested_login: string | null;
  error: string | null;
  created_at: IsoTime;
  updated_at: IsoTime;
  ended_at: IsoTime | null;
}

/** AFS-409: one person's choices: their home page and starred operations. */
export interface UserPreferenceTable {
  user_id: string;
  /** `inbox` or `operations`; null: the default their rights suggest. */
  home: string | null;
  /** The ids of the operations they starred, as JSON. */
  favourites_json: string;
  updated_at: string;
}

/** AFS-435: a run start's Idempotency-Key and the answer a resend gets. */
export interface IdempotencyKeyTable {
  /** sha256 of caller, endpoint and key: the key itself is not kept. */
  id: string;
  body_hash: string;
  /** Null while the first request is being answered. */
  status: number | null;
  answer: string | null;
  created_at: IsoTime;
}

/** AFS-435: calls to /api/v1 by route ("GET /api/v1/runs/:id") and caller. */
export interface ApiV1UseTable {
  route: string;
  /** `token:<id>`, `user:<id>`, `link:<hash>` or `anonymous`. */
  caller: string;
  count: number;
  last_at: IsoTime;
}

export interface Schema {
  api_v1_use: ApiV1UseTable;
  idempotency_key: IdempotencyKeyTable;
  user_preference: UserPreferenceTable;
  scenario_check: ScenarioCheckTable;
  worker: WorkerTable;
  worker_registration: WorkerRegistrationTable;
  worker_command: WorkerCommandTable;
  server_setting: ServerSettingTable;
  stream_sink: StreamSinkTable;
  stream_delivery: StreamDeliveryTable;
  pause_point: PausePointTable;
  run_debug: RunDebugTable;
  debug_watch: DebugWatchTable;
  inbox_read: InboxReadTable;
  awx_import: AwxImportTable;
  flow_draft: FlowDraftTable;
  flow_draft_edit: FlowDraftEditTable;
  dev_bundle: DevBundleTable;
  schedule: ScheduleTable;
  setting_change: SettingChangeTable;
  environment: EnvironmentTable;
  workspace_inventory: WorkspaceInventoryTable;
  workspace_inventory_version: WorkspaceInventoryVersionTable;
  workspace_inventory_read: WorkspaceInventoryReadTable;
  environment_build: EnvironmentBuildTable;
  notification: NotificationTable;
  run_gate: RunGateTable;
  access_grant: AccessGrantTable;
  audit_entry: AuditEntryTable;
  run: RunTable;
  launch_config: LaunchConfigTable;
  launch_config_credential: LaunchConfigCredentialTable;
  launch_config_input: LaunchConfigInputTable;
  /** AFS-401: `launch_grant`, `launch_token` and `launch_reply` before 0052. */
  launch_grant: ActionGrantTable;
  launch_token: ActionTokenTable;
  launch_reply: ActionReplyTable;
  credential: CredentialTable;
  git_push: GitPushTable;
  setting: SettingTable;
  api_token: ApiTokenTable;
  workspace: WorkspaceTable;
  project: ProjectTable;
  user_account: UserAccountTable;
  user_group: UserGroupTable;
  group_member: GroupMemberTable;
  session: SessionTable;
  oidc_provider: OidcProviderTable;
  secret_provider: SecretProviderTable;
  oidc_mapping: OidcMappingTable;
  user_identity: UserIdentityTable;
  oidc_login: OidcLoginTable;
  ldap_directory: LdapDirectoryTable;
  ldap_mapping: LdapMappingTable;
  ldap_identity: LdapIdentityTable;
}

/** AFS-76: a flow edited in the pages, shared by everyone editing it, until saved or discarded. */
export interface FlowDraftTable {
  id: string;
  project_id: string;
  file: string;
  /** The commit of the project's branch the draft started from. */
  base_commit: string;
  text: string;
  revision: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  /**
   * AFS-404: a role edited as a flow (`file` is then the role's folder): its folder, how each step
   * maps to its task, and the flow as first read (JSON). Null for a flow's draft.
   */
  role_json: string | null;
  /**
   * AFS-513: null: begun by a version that read YAML another way than Ansible, and not looked at
   * yet. Else what the look found (OldValues, JSON; `{}` for a draft of this version).
   */
  reads_json: ColumnType<string | null, string | null | undefined, string | null>;
}

/** AFS-76: one edit of a draft: who made it and the text before and after (undo, marks). */
export interface FlowDraftEditTable {
  id: string;
  draft_id: string;
  revision: number;
  user_id: string | null;
  /**
   * AFS-151: start: the flow made from a sample, a playbook or an AWX template. AFS-172: redo, and
   * undo-start (an undo of a start, so its redo is a start again).
   */
  kind: 'command' | 'undo' | 'undo-start' | 'redo' | 'layout' | 'start';
  before_text: string;
  after_text: string;
  /** AFS-173: a start from a sample: the files it adds with the flow ({path, base64}[], JSON). */
  files_json: string | null;
  undone: number;
  at: string;
}
