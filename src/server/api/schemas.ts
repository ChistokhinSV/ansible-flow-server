// AFS-245: what the API answers, as JSON Schema (2020-12, as OpenAPI 3.1 writes it). The main
// resources are named here and go into the OpenAPI document's components; a route says what it
// answers with `returns` in api/catalog.ts. Written by hand from the types the routes answer
// with; the route tests check every answer against them (test/unit/setup.ts), so a field added,
// renamed or dropped without its schema fails a test.
//
// These are not Fastify response schemas: those drop the fields they do not name, without a word.

export type JsonSchema = Record<string, unknown>;

/** What a route answers when it answers. */
export type Answer =
  /**
   * JSON, with the status it answers with (200 unless said); `also`: another 2xx it may answer
   * with (204: nothing; another: the same schema).
   */
  | {
      json: JsonSchema;
      status?: 200 | 201 | 202;
      description?: string;
      also?: 200 | 201 | 202 | 204;
    }
  /** Nothing: 204. */
  | { empty: true; description?: string }
  /** Text, of this media type. */
  | { text: string; description: string }
  /** Server-sent events. */
  | { events: string }
  /** AFS-245: a redirect (302) of a browser's sign-in, to where it says. */
  | { redirect: string };

const ref = (name: string): JsonSchema => ({ $ref: `#/components/schemas/${name}` });

/** One of the named resources. */
export const one = (name: keyof typeof SCHEMAS, status?: 201 | 202): Answer => ({
  json: ref(name),
  ...(status ? { status } : {}),
});
/** A list of the named resources. */
export const list = (name: keyof typeof SCHEMAS): Answer => ({
  json: { type: 'array', items: ref(name) },
});
/** An answer of its own shape. */
export const json = (schema: JsonSchema, status?: 201 | 202): Answer => ({
  json: schema,
  ...(status ? { status } : {}),
});
export const EMPTY: Answer = { empty: true };
export const EVENTS = (what: string): Answer => ({ events: what });

// The pieces the schemas are made of.
const str = { type: 'string' } as const;
const time = { type: 'string', format: 'date-time' } as const;
const int = { type: 'integer' } as const;
const bool = { type: 'boolean' } as const;
const strings = { type: 'array', items: str } as const;
const anything = {} as const;
const values = { type: 'object', additionalProperties: true } as const;
const textMap = { type: 'object', additionalProperties: str } as const;
const of = (...items: string[]) => ({ type: 'string', enum: items });
const listOf = (items: JsonSchema) => ({ type: 'array', items });
const PLACE = obj({ id: str, key: str, name: str });
/** AFS-46: an AWX import or its preview (its items as they are kept, open). */
const AWX_IMPORT = obj(
  {
    id: str,
    project: str,
    workspace: str,
    by: obj({ id: str, login: str }),
    at: time,
    state: of('preview', 'imported'),
    source: obj({ kind: of('credential', 'file'), label: str }),
    items: listOf({ type: 'object', required: ['kind', 'name'] }),
  },
  {
    host: str,
    branch: str,
    commit: str,
    notRead: strings,
    // A new preview's answer: the branch it is made from, what failed to read, and the
    // workspace's credentials a mapping may name.
    base: obj({ branch: str, commit: str }),
    failed: strings,
    credentialsOfWorkspace: listOf(obj({ id: str, name: str, kind: str })),
  },
  'An AWX import or its preview',
);
/** AFS-412: how one thing of an earlier check run compares with the run an approval is of. */
const comparison = obj(
  { is: of('same', 'differs', 'not verified') },
  { how: str },
  'How one thing compares: same, differs (and how; a secret input only that it differs) or not verified',
);
/** AFS-493: someone besides the launcher who decided what a run does. */
const SCHEDULE_NAME = {
  ...str,
  description: 'The schedule that started its run, by name; empty when it is deleted since',
};
const RUN_CHANGER = obj({ id: str, login: str, what: of('schedule', 'operation') }, { name: str });
/** AFS-407: how many of a run's hosts ended in one place. */
const OUTCOME_COUNT = obj(
  { key: str, label: str, count: int },
  { failed: { const: true } },
  'How many hosts ended in one place: an end of the flow (end:<key>, by its result label or title), else rolled back, recovery failed, failed, unreachable, stopped, not reached or unknown',
);
/** AFS-213: how one host of a run that ended went. */
const HOST_OUTCOME = obj(
  {
    name: str,
    outcome: of(
      'changed',
      'not changed',
      'went well',
      'failed',
      'unreachable',
      'stopped',
      'not reached',
    ),
    ok: bool,
  },
  {
    step: obj({ key: str, title: str }),
    stoppedWhere: of('before', 'after', 'at', 'in'),
    // AFS-407: the end it reached (label: its result label, else its title), a rollback that
    // ran for it and what is known of the device afterwards.
    end: obj({ key: str, title: str, label: str, failed: bool }),
    rolledBack: { const: true },
    recovery: of('verified', 'failed', 'not verified'),
    error: str,
    notApproved: of('rejected', 'timed out'),
    // AFS-439: what is known of the effect on the device, apart from what Ansible reported.
    effect: of('verified', 'none expected', 'unknown'),
    // AFS-438: one masked line: what the task reported, or the generic line to the output.
    reason: obj({ kind: of('reported', 'generic'), text: str }),
    // AFS-509: a check run skipped every task its playbook has for it.
    notChecked: { const: true },
  },
  'How one host of the run went: `outcome` is a stable code (what its steps reported to Ansible); `effect` is what is known of the device (verified, none expected, unknown); `rolledBack`, `recovery` and `notApproved` are separate facts; `reason` is one masked line (never stderr)',
);
const INBOX_KINDS = [
  'approval',
  'paused',
  'failed',
  'draft',
  'certificate',
  'request',
  'setting',
  // AFS-332: a run out of contact; hosts changed by a lost run and its run again.
  'contact',
  'twice',
  // AFS-426: a dynamic workspace inventory whose newest read failed.
  'inventory',
  // AFS-572: a schedule or a signed link that launched nothing.
  'not-launched',
  // AFS-568: commits a project's source no longer has.
  'commits-lost',
];

/** An object: the fields it always has, and those it may have. */
export function obj(
  always: Record<string, JsonSchema>,
  maybe: Record<string, JsonSchema> = {},
  description?: string,
): JsonSchema {
  return {
    type: 'object',
    ...(description ? { description } : {}),
    required: Object.keys(always),
    properties: { ...always, ...maybe },
  };
}
const COMMITS_LOST = obj(
  {
    id: str,
    branch: str,
    at: time,
    from: str,
    count: int,
    commits: listOf(obj({ commit: str, subject: str, author: str, at: time }, { savedBy: str })),
  },
  {
    to: str,
    readdressedBy: str,
    runs: obj({}, { project: { const: true }, operations: strings }),
    seen: obj({ by: str, at: time }),
    waits: obj(
      {},
      {
        runs: listOf(obj({ id: str, number: int, flow: str }, { waiting: { const: true } })),
        drafts: strings,
        pinned: strings,
      },
    ),
  },
  'Commits a branch had and its source no longer has: `from` is where the branch was (a branch made from it has them again), `to` where it is since (absent: the branch is gone), `waits` what still hangs on them',
);

/** A named resource with more fields (written out: a closed check needs them in one object). */
function withFields(
  name: 'TokenInfo' | 'PublicationToken',
  more: Record<string, JsonSchema>,
  description: string,
): JsonSchema {
  const base = BASES[name];
  return {
    ...base,
    description,
    required: [...(base.required as string[]), ...Object.keys(more)],
    properties: { ...(base.properties as object), ...more },
  };
}
const open = (schema: JsonSchema): JsonSchema => ({ ...schema, additionalProperties: true });
// AFS-45: a flow's scenario verdict at a commit, and where its check stands.
const VERDICT = of('passed', 'failed', 'simulated', 'not-checked');
const CHECK_STATE = of('queued', 'running', 'passed', 'failed', 'error', 'dropped');

const mode = of('check', 'real');
const MISSING_FILES = {
  ...str,
  description:
    'Why runs of this commit are refused: submodules or Git LFS files, whose content the server does not have (absent: it has every file)',
};
const runState = of('queued', 'running', 'waiting', 'succeeded', 'failed', 'cancelled', 'lost');
const flowError = open(
  obj({ message: str }, { node: str, step: str, path: str, level: str, code: str }),
);
const lastRun = obj(
  { id: str, number: int, state: str, createdAt: time },
  { endedAt: time },
  'The newest run, of the runs the person asking may see',
);
const person = obj({ id: str, login: str }, { name: str });

// AFS-245 (round 2): pieces of the answers of drafts, files, history, access, sign-in, the
// certificate, notifications, the audit log and search.
const nullable = (schema: JsonSchema): JsonSchema => ({ oneOf: [schema, { type: 'null' }] });
const level = of('ro', 'operator', 'rw');
const editor = obj({ id: str, login: str, name: str });
const WORKSPACE_NAME = obj({ id: str, key: str, name: str }, {}, 'A workspace, by its name');
/** What one person reaches in one workspace (access/types.ts Reach). */
const levelOnWorkspace = {
  ...nullable(level),
  description: 'The level on the workspace; null: none',
};
const MANAGE = {
  ...bool,
  description: 'AFS-397: may add, change and delete the projects and credentials',
};
const REACH = {
  approve: bool,
  flows: listOf(
    obj(
      { project: str, projectId: str, file: str, level: nullable(level) },
      {},
      'A flow with a grant of its own',
    ),
  ),
  published: listOf(
    obj(
      { operation: str, title: str, projectKey: str, through: str },
      {},
      'A published operation a run grant lets them run',
    ),
  ),
  through: { ...strings, description: 'Whose grants gave it: user:dana, group:netops' },
};
const USER_REACH = {
  always: {
    admin: bool,
    workspaces: listOf(
      obj({ workspace: WORKSPACE_NAME, level: levelOnWorkspace, ...REACH }, { manage: MANAGE }),
    ),
  },
  maybe: { approves: bool },
};
/** A host of a run that ended, where it stopped (runs/hostSets.ts HostAt). */
const HOST_AT = obj(
  { host: str },
  {
    node: str,
    title: str,
    task: str,
    msg: str,
    after: { const: true },
    waiting: { const: true },
    inside: { const: true },
    notApproved: of('rejected', 'timed out'),
  },
);
/** What one edit of a draft did, in words (drafts/drafts.ts EditChange). */
const EDIT_CHANGE = {
  always: { kind: of('added', 'removed', 'changed'), fields: strings },
  maybe: { step: str, note: str, was: str },
};
const COMMIT_SUMMARY = {
  commit: str,
  parents: strings,
  author: str,
  at: time,
  subject: str,
};
const fileChange = of('added', 'changed', 'removed', 'renamed');
const CERTIFICATE_INFO = obj(
  {
    subject: str,
    issuer: str,
    names: strings,
    notBefore: time,
    notAfter: time,
    daysLeft: int,
    selfSigned: bool,
    fingerprint: { ...str, description: 'SHA-256, as browsers show it' },
    chain: { ...int, description: 'Certificates that follow it in the file' },
  },
  {},
  'A certificate',
);
const mapping = obj({ value: str }, { group: str, admin: bool });
const okMessage = obj({ ok: bool, message: str }, {}, 'Whether it worked, in words');
const AWX_TEMPLATE = obj(
  { kind: of('job', 'workflow'), id: int, name: str, survey: bool, schedules: int },
  { description: str, playbook: str, steps: int, before: str },
);
const LIBRARY_PLAN = obj(
  {
    library: str,
    workspace: str,
    file: str,
    key: str,
    name: str,
    version: int,
    subflow: obj({ key: str, title: str }),
    contract: obj({ inputs: strings, outputs: strings }),
    needs: listOf(open(obj({ missing: bool }))),
    reads: listOf(open(obj({}))),
    message: str,
  },
  { taken: open(obj({})), copy: obj({ files: int, bytes: int }) },
  'What saving a subflow to a library would do (preview): nothing is saved',
);
const LIBRARY_SAVED = obj(
  {
    library: obj(
      { project: str, file: str, commit: str, from: str, version: int },
      { copied: int },
    ),
    linked: bool,
  },
  { notLinked: str, adopt: obj({ design: str, source: open(obj({})) }) },
  'The subflow saved to the library',
);
/** AFS-569: what still uses a name that a change of an inventory takes away. */
const STILL_NAMED = listOf(
  obj(
    {
      name: str,
      kind: of('group', 'host'),
      by: listOf(
        obj(
          { operation: obj({ id: str, name: str, project: str, workspace: str }), where: str },
          { schedule: obj({ id: str, name: str }), form: bool, pinned: bool },
        ),
      ),
    },
    { now: str },
  ),
);
const SAVED_FILES = {
  always: { branch: str, files: strings },
  maybe: { commit: str, unchanged: { const: true } },
};

/** AFS-571: why a kept value is of no use: no such input, a secret one now, or not one any more. */
const UNUSED_WHY = of('gone', 'secret', 'plain');
/** What a save leaves behind (AFS-571, AFS-575). */
const LEFT_BEHIND = {
  stillOn: {
    ...listOf(obj({ name: str, commit: str })),
    description:
      'The published operations that read what was saved and go on with an older commit, without it',
  },
  unusedValues: {
    ...listOf(
      obj(
        { operation: str, operationName: str, name: str, why: UNUSED_WHY },
        { stored: { const: true }, schedule: str, form: { const: true } },
      ),
    ),
    description:
      'Values kept for inputs the saved flows no longer have (of an operation, its schedule or its form): its runs do not start until each is removed or moved',
  },
};

/** Resources other answers add to. */
// AFS-330 (ADR-0041 §2): where runs go.
const condition = of('offline', 'busy', 'draining', 'update-needed');
const TARGET_RULE = {
  when: { ...listOf(condition), description: 'A fallback: the conditions of the target before it' },
  waitMinutes: { ...int, description: 'A fallback: how long a condition holds before the move' },
};
const RUN_TARGET = obj(
  {},
  {
    worker: { ...str, description: 'A worker, by id' },
    name: { ...str, description: "The worker's name at launch" },
    tags: { ...strings, description: 'Every worker with all these tags' },
    ...TARGET_RULE,
    lastResort: { const: true },
  },
  'A target of a run: a worker or a set of tags',
);
const MOVE = obj(
  { from: int, to: int, condition, minutes: int, at: time },
  {},
  'A run moved to its next target: from and to (indexes), the condition that held, for how long',
);
/** AFS-332: where a host of a lost run was (or ended, in a late report). */
const HOST_PLACE = obj(
  {
    host: str,
    place: of('in', 'not-reached', 'changed', 'ran', 'failed'),
    finished: bool,
  },
  { step: str, at: time, changeUnknown: { const: true } },
  'Where a host was: in a step (may be part-way), not reached (when contact was lost: nothing was heard of it, so it may be changed too), changed at, through, or failed at a step; finished only when it failed or was at an end of the flow; changeUnknown: whether it was changed is not known',
);
const TARGET_WORKER = obj(
  {
    id: str,
    name: str,
    builtIn: bool,
    tags: strings,
    state: of('online', 'offline', 'draining', 'update-needed'),
    slots: int,
    free: int,
  },
  {
    off: { ...bool, description: 'The built-in worker, turned off (AFS_BUILTIN_WORKER=off)' },
    notReady: {
      ...str,
      description:
        'Offline to the queue though it is heard from: why it can run nothing (its container engine does not answer, its disk is full)',
    },
  },
  'A worker, with its free slots',
);

// AFS-338: a run a worker holds or held, as its page lists it.
const WORKER_JOB = obj(
  { id: str, number: int, flow: str, mode: str, state: str },
  {
    kind: {
      ...of('scenarios'),
      description: 'A scenario check, not a run: its number (below zero) is not shown',
    },
    operation: str,
    preparing: { ...bool, description: 'Claimed and not started yet' },
    pausedAt: { ...str, description: 'A step-by-step or debug run paused at this step' },
    debug: bool,
    outOfContactSince: time,
    claimedAt: time,
    startedAt: time,
    endedAt: time,
    error: str,
    lateReport: { ...bool, description: 'Lost, and the worker reported afterwards' },
    hosts: int,
    failedHosts: int,
  },
  'A run on a worker',
);

const BASES = {
  TokenInfo: obj(
    {
      id: str,
      name: str,
      hint: { ...str, description: 'Its last four characters' },
      readOnly: bool,
      mcpApprovals: bool,
      mcpRunControl: bool,
      createdAt: time,
    },
    {
      workspace: { ...str, description: 'The one workspace it reaches' },
      expiresAt: time,
      lastUsedAt: time,
    },
    'An access token, never the token itself',
  ),
  PublicationToken: obj(
    { id: str, name: str, hint: str, createdAt: time, createdBy: str },
    { lastUsedAt: time },
    "A signed link's token (never the token itself)",
  ),
};

/** The named resources: components.schemas of the OpenAPI document. */
export const SCHEMAS = {
  Ok: obj({ ok: { const: true } }, {}, 'Done'),
  Meta: obj(
    {
      name: str,
      version: str,
      designer: obj(
        { version: str, format: int, formats: listOf(int) },
        { bundle: str },
        'The designer the pages carry',
      ),
      features: strings,
      api: { const: 'v1' },
      instance: str,
      summaryHtml: { type: 'string', enum: ['safe', 'trusted'] },
    },
    {},
    'What the server is',
  ),
  ApiMeta: obj(
    {
      name: str,
      version: str,
      designer: obj(
        { version: str, format: int, formats: listOf(int) },
        { bundle: str },
        'The designer the pages carry',
      ),
      apis: obj(
        {
          v2: obj({ features: strings }, {}, 'What a v2 client may rely on'),
          v1: obj(
            { features: strings },
            { deprecated: bool, routes: strings },
            'What a v1 client may rely on: its 1.3 facade, deprecated, with its routes',
          ),
        },
        {},
        'The API versions served, newest first',
      ),
      instance: str,
    },
    // AFS-454: how much HTML a summary may use (AFS_SUMMARY_HTML), for the pages.
    { summaryHtml: { type: 'string', enum: ['safe', 'trusted'] } },
    'Which API versions the server speaks',
  ),
  User: obj(
    {
      id: str,
      login: str,
      name: str,
      admin: bool,
      disabled: bool,
      service: bool,
      createdAt: time,
      groups: strings,
    },
    { email: str, webhookUrl: str, lastLoginAt: time, source: str, sources: strings },
    'A person, or a service account (a program that signs in with tokens only)',
  ),
  Group: obj(
    { id: str, name: str, members: { ...strings, description: 'The logins of its members' } },
    { email: str, webhookUrl: str, source: str },
    'A group of people',
  ),
  Credential: obj(
    {
      id: str,
      workspace: str,
      name: str,
      kind: str,
      fields: { ...textMap, description: 'The part that is not secret (a user name, a host)' },
      has: {
        ...strings,
        description: 'The names of the secret parts it holds, never their values',
      },
      usedBy: int,
      createdAt: time,
      updatedAt: time,
    },
    {
      description: str,
      servers: {
        ...strings,
        description:
          "The Git servers a git token or a login is sent to as a project's sign-in, each like https://git.example.net. Left out: a login is sent to none, and for a token the first repository it opens decides. One more needs the secret again",
      },
      uses: listOf(
        obj(
          {
            kind: of('project', 'launch', 'environment'),
            project: { ...str, description: "The project's key; empty for an environment" },
            name: str,
          },
          { id: str },
        ),
      ),
      refs: {
        ...values,
        description:
          'The secret parts taken from a secret provider, by name: the provider, and the path for those who may see it',
      },
    },
    'A credential of a workspace: its secret parts are never shown',
  ),
  EnvironmentBuild: obj(
    {
      id: str,
      environment: str,
      number: int,
      state: of('queued', 'building', 'done', 'failed'),
      pruned: bool,
      by: str,
      createdAt: time,
    },
    {
      image: str,
      lock: obj({ baseImage: str, ansibleCore: str, collections: textMap }),
      catalog: obj({ ansibleCore: str, collections: textMap }),
      error: str,
      startedAt: time,
      endedAt: time,
      pushedImage: {
        ...str,
        description: 'AFS-71: the name the image was pushed as, `<registry>/<repo>:<hash>`',
      },
      pushedDigest: { ...str, description: "AFS-71: the pushed image's digest, `sha256:…`" },
      pushError: {
        ...str,
        description:
          "AFS-71: why the push failed, in the registry's words; the local image stays usable",
      },
    },
    "A build of an environment's image",
  ),
  // AFS-424: an inventory kept on the server for a workspace.
  WorkspaceInventory: obj(
    {
      id: str,
      workspace: str,
      name: str,
      kind: of('static', 'dynamic'),
      version: int,
      hosts: int,
      groups: int,
      createdBy: str,
      createdAt: time,
      updatedBy: str,
      updatedAt: time,
      usedBy: listOf(obj({ id: str, name: str, project: str })),
    },
    {
      description: str,
      dynamic: obj(
        { credentials: strings, everyMinutes: int },
        {
          environment: str,
          nextReadAt: time,
          lastRead: obj({ number: int, firstAt: time, lastAt: time, version: int }),
          failedAt: time,
          readError: str,
          reading: bool,
        },
        'AFS-426: how a dynamic inventory is read, its newest good answer, and a failed read',
      ),
    },
    'An inventory of a workspace, kept on the server: its hosts and groups counted, and the operations that run with it',
  ),
  Environment: obj(
    {
      id: str,
      workspace: str,
      name: str,
      kind: of('spec', 'image'),
      keep: int,
      usedBy: int,
      createdBy: str,
      createdAt: time,
      updatedAt: time,
    },
    {
      description: str,
      image: str,
      spec: open(obj({}, {}, 'What the image is built from')),
      current: str,
      pull: obj(
        {},
        { image: str, why: str },
        'AFS-396: the image as another machine pulls it, or why it cannot',
      ),
      latest: ref('EnvironmentBuild'),
      catalog: obj({ ansibleCore: str, collections: textMap }),
      usedByOperations: listOf(
        obj({ id: str, name: str, projectKey: str }, {}, 'An operation that runs in it'),
      ),
      registry: {
        ...str,
        description: 'AFS-71: where good builds are pushed, as `registry.example.com/net`',
      },
      registryCredential: {
        ...str,
        description: 'AFS-71: the registry credential of the workspace that signs in there',
      },
    },
    'An execution environment of a workspace: an image built from a spec, or one registered',
  ),
  Workspace: obj(
    { id: str, key: str, name: str, projects: int, selfApprove: bool },
    {
      operatorsDebug: { ...bool, description: 'AFS-179: operators may start debug runs' },
      requireScenarios: {
        ...bool,
        description: 'AFS-45: new operations start with "Real runs need passing scenarios" on',
      },
      description: str,
      level: {
        description: 'Read by its id: your own access level on it (admin: an administrator)',
        oneOf: [of('ro', 'operator', 'rw', 'admin'), { type: 'null' }],
      },
      manage: MANAGE,
    },
    'A workspace: projects, credentials and access of one team',
  ),
  Project: obj(
    {
      id: str,
      workspace: str,
      key: str,
      name: str,
      hosted: bool,
      gitPath: str,
      gitRef: str,
      sync: obj({ state: of('never', 'ok', 'error') }, { at: time, error: str }),
      pollSeconds: int,
      hook: bool,
      hookSigned: bool,
      library: bool,
    },
    {
      gitUrl: str,
      gitCredential: str,
      commit: str,
      description: str,
      missingFiles: MISSING_FILES,
    },
    'A project: a git repository of flows',
  ),
  TokenInfo: BASES.TokenInfo,
  NewToken: withFields(
    'TokenInfo',
    { token: { ...str, description: 'afs_...: shown once' } },
    'A token just made: the token itself is in this answer only',
  ),
  Run: obj(
    {
      id: str,
      number: { ...int, description: "Counts the project's runs: 1, 2, 3..." },
      project: str,
      commit: str,
      flow: obj({ file: str, key: str, name: str, version: int }),
      mode,
      inputs: { ...values, description: 'The inputs, secret-looking values as ***' },
      targets: strings,
      credentials: strings,
      state: runState,
      requestedBy: person,
      createdAt: time,
      attempts: int,
      cancelRequested: bool,
    },
    {
      operation: obj({ id: str, name: str }),
      ref: str,
      inventory: str,
      workspaceInventory: obj({ id: str, name: str, version: int }, { read: int }),
      typedHosts: obj({ hosts: strings }, { group: str }),
      eeImage: str,
      limit: str,
      claimedAt: time,
      startedAt: time,
      endedAt: time,
      cancelledBy: str,
      worker: str,
      error: str,
      hosts: obj({ total: int, failed: int }, { unreachable: int }),
      counts: listOf(OUTCOME_COUNT),
      dev: { const: true },
      draft: { const: true },
      schedule: str,
      published: str,
      changedBy: listOf(RUN_CHANGER),
      signedLink: str,
      decidedAgainst: of('rejected', 'timed out'),
      credentialNames: strings,
      environment: obj({ id: str, name: str, workspace: str }),
      skippedTargets: strings,
      serverDefault: { const: true },
      step: obj(
        { every: bool, points: { type: 'array' }, timeoutS: int },
        {
          pointsBy: str,
          pointsByName: str,
          debug: bool,
          pauseOnFailure: bool,
          failures: obj({}, { failed: bool, unreachable: bool }),
        },
      ),
      relaunchOf: obj(
        {
          id: str,
          number: int,
          hosts: of(
            'all',
            'not-ok',
            'failed',
            'unreachable',
            'stopped',
            'chosen',
            'not-finished',
            'reasons',
          ),
        },
        { count: int, avoidWorker: obj({ id: str, name: str }), reasons: strings },
      ),
      hostLimit: obj({ count: int, hosts: strings }),
      controllerSteps: bool,
      pausedBefore: {
        ...str,
        description: 'A step-by-step run paused before this step (its title)',
      },
      pausedBy: {
        ...obj({ login: str }, { name: str }),
        description:
          'Who pressed Pause of a step-by-step run, until someone lets it go on; absent when it paused by itself',
      },
      pausedAfter: {
        ...str,
        description:
          'A debug run paused after this step, because hosts failed it (its title); pausedBefore is absent then',
      },
      sent: {
        ...of('step', 'continue', 'pause', 'stop', 'retry'),
        description: 'The command just sent',
      },
      workerTargets: {
        ...listOf(RUN_TARGET),
        description:
          'Where it may go, as launched: the main target, the fallbacks, the last resort',
      },
      targetReached: { ...int, description: 'The index of the target it reached' },
      targetReachedAt: time,
      waits: {
        ...obj({ reason: str, since: time }),
        description:
          "A queued run (one run's answer): why it waits for a worker, in the queue's words, and since when",
      },
      moves: listOf(MOVE),
      ranOn: { ...obj({ id: str, name: str }), description: 'The worker that took it last' },
      kind: {
        ...of('scenarios'),
        description: "A scenario check's job, not a run of the flow (never listed as a run)",
      },
      segmentWorkers: {
        ...listOf(obj({ segment: str, worker: str })),
        description:
          'A run with approvals whose segments ran on different workers: each segment and its worker',
      },
      contact: {
        ...obj({ lostAt: time, limit: time, worker: str }, { step: str }),
        description:
          'Out of contact: its worker was last heard at lostAt; lost at limit if nothing comes',
      },
      engineAway: {
        ...obj({ since: time }),
        description:
          'The container engine its worker runs it with has not answered since then: whether Ansible still runs is not known, and the run is held until the engine says how it ended',
      },
      lost: {
        ...obj(
          { reason: of('limit', 'given-up', 'revoked', 'stopped'), at: time },
          {
            by: str,
            lastContact: time,
            limit: time,
            worker: str,
            engine: bool,
            paused: obj({ step: str }, { after: bool }),
          },
        ),
        description:
          'Lost with its worker: why (stopped: the server itself stopped while it ran the run), when, who gave up on it; paused: a step-by-step or debug run waited at that step then',
      },
      lostReport: {
        ...obj({ hosts: listOf(HOST_PLACE) }, { step: str }),
        description:
          'How far a lost or out-of-contact run got: per host its last known place, those that may be part-way first',
      },
      lateReport: {
        ...obj(
          { worker: str, receivedAt: time, events: int },
          {
            endedAt: time,
            outcome: of('succeeded', 'failed', 'cancelled'),
            error: str,
            hosts: listOf(HOST_PLACE),
            counts: obj({ total: int, changed: int, failed: int }),
            afterRunAgain: obj({ id: str, number: int, at: time }, { worker: str }),
          },
        ),
        description: 'What its worker reported after the run was lost',
      },
      changedTwice: {
        ...listOf(
          obj({
            run: obj({ id: str, number: int }),
            late: of('here', 'there'),
            hosts: listOf(obj({ host: str }, { here: time, there: time })),
          }),
        ),
        description: 'Hosts this run and another both changed: check these devices',
      },
    },
    'A run of a flow',
  ),
  Gate: obj(
    {
      id: str,
      run: str,
      node: obj({ id: str, key: str, title: str }),
      segment: str,
      status: of('waiting', 'approved', 'rejected', 'timed out', 'cancelled'),
      approvers: strings,
      notify: strings,
      createdAt: time,
    },
    {
      changedBy: listOf(RUN_CHANGER),
      signedLink: str,
      schedule: SCHEDULE_NAME,
      deadline: time,
      message: str,
      intent: str,
      summary: str,
      decidedBy: str,
      decidedAt: time,
      comment: str,
      hosts: strings,
      notHere: listOf(obj({ name: str, words: str }, { reason: str })),
      decidedByName: str,
      deciders: strings,
      administrators: {
        const: true,
        description: 'An administrator who is none of `deciders` can decide it too',
      },
      nobodyDecides: obj({}, { accessPage: str }),
      next: obj({}, { approved: str, rejected: str, timeout: str }),
      after: strings,
      rejectedAfter: strings,
      rejectedEnds: bool,
      evidence: obj(
        {},
        {
          checkRun: obj(
            { id: str, number: int, state: str, sameCommit: bool },
            {
              endedAt: time,
              compared: obj({
                commit: comparison,
                inputs: comparison,
                selection: comparison,
                devices: comparison,
                inventory: comparison,
              }),
            },
          ),
          state: of('recorded', 'none', 'unverifiable', 'legacy', 'current'),
          recordedAt: time,
          readAt: time,
          version: str,
          why: str,
        },
      ),
      mayDecide: bool,
      why: str,
    },
    "An approval of a run: a step where the run waits for someone's decision",
  ),
  // AFS-212: Home's inbox (inbox/inbox.ts).
  Inbox: obj(
    {
      count: {
        ...int,
        description:
          "How many items need you: every item but your runs that wait for someone else's decision",
      },
      items: listOf(
        obj(
          {
            kind: of(...INBOX_KINDS),
            id: {
              ...str,
              description:
                "The item's id within its kind (a run's, a draft's, an approval's gate, the certificate's end): with the kind, what POST /inbox/read takes",
            },
            title: str,
            since: time,
            verbs: {
              ...listOf(
                of('review', 'open', 'step', 'continue', 'runAgain', 'openDraft', 'replace'),
              ),
              description:
                "What you may do from here, in the workspace's access; the first is the main one",
            },
          },
          {
            read: { ...bool, description: 'Marked read (listed only with ?read=1)' },
            workspace: { ...PLACE, description: 'Absent: about the whole server' },
            project: PLACE,
            run: obj(
              {
                id: str,
                number: int,
                flow: obj({ file: str, name: str }),
                mode: of('check', 'real'),
              },
              {
                operation: str,
                debug: bool,
                asRunner: {
                  ...bool,
                  description:
                    "You reach it only as a published operation's runner: it opens as its progress",
                },
              },
            ),
            approval: obj({ gate: str, step: str, requestedBy: str }, { deciders: strings }),
            pause: obj(
              { before: str },
              {
                after: bool,
                stopsAt: time,
                id: {
                  ...str,
                  description: 'The pause, for the `pause` of POST /runs/:id/step',
                },
              },
            ),
            failure: obj(
              {},
              {
                error: str,
                hosts: obj({ total: int, failed: int }),
                lost: bool,
                why: of('limit', 'given-up', 'revoked', 'stopped'),
                worker: str,
                partWay: strings,
                later: bool,
              },
            ),
            contact: obj({ worker: str, lastContact: time }),
            twice: obj({ hosts: strings, runs: listOf(obj({ id: str, number: int })) }),
            draft: obj({ id: str, file: str, flow: str, others: strings, behind: bool }),
            certificate: obj({ notAfter: time, daysLeft: int, names: strings }),
            setting: obj({ refused: listOf(obj({ name: str, label: str, why: str })) }, {}),
            inventory: obj({ id: str, name: str, error: str }, { lastGood: time }),
            notLaunched: obj(
              {
                by: of('schedule', 'link'),
                id: str,
                name: str,
                operation: obj({ id: str, name: str }),
                why: str,
                times: int,
              },
              { off: { const: true } },
            ),
            commitsLost: COMMITS_LOST,
          },
        ),
      ),
      today: obj(
        Object.fromEntries(
          [
            'runs',
            'real',
            'check',
            'succeeded',
            'failed',
            'rejected',
            'cancelled',
            'going',
            'waiting',
            'paused',
            'pausedDebug',
          ].map((k) => [k, int]),
        ),
        // AFS-356: when the day began that these count from.
        { since: time },
      ),
      week: obj({ ended: int, succeeded: int }),
      runners: obj({ busy: int, slots: int, queued: int }),
      counts: {
        ...obj({}, Object.fromEntries(INBOX_KINDS.map((k) => [k, int]))),
        description: 'AFS-226: the unread items by kind',
      },
      newest: {
        ...obj({}, Object.fromEntries(INBOX_KINDS.map((k) => [k, time]))),
        description: 'AFS-226: when the newest unread item of each kind began to wait',
      },
    },
    {
      unlisted: {
        ...obj({}, Object.fromEntries(INBOX_KINDS.map((k) => [k, int]))),
        description:
          'How many unread items of a kind are not in `items` (absent: all are there). At most 100 of approval, request, paused and contact are listed, those that wait longest; of every other kind the newest 20',
      },
    },
    "What needs you now, across the workspaces you may see, and the day's numbers",
  ),
  // AFS-299: what POST /inbox/read did.
  InboxRead: obj(
    {
      read: { ...int, description: 'How many items are marked read' },
      ignored: {
        ...int,
        description: 'How many were left as they are: not yours, or not an item that may be read',
      },
    },
    {},
    'Inbox items marked read',
  ),
  // AFS-305: what POST /inbox/unread did.
  InboxUnread: obj(
    { unread: { ...int, description: 'How many of your items are unread again' } },
    {},
    'Inbox items unread again',
  ),
  WaitingApproval: obj(
    {
      run: obj(
        {
          id: str,
          number: int,
          project: str,
          flow: obj({ file: str, name: str }),
        },
        {
          projectName: str,
          workspaceName: str,
          workspace: obj({ key: str, name: str }),
          mode,
          inputs: values,
        },
      ),
      requestedBy: str,
      gate: ref('Gate'),
      mayDecide: bool,
    },
    {
      requestedByName: str,
      why: str,
      changedBy: listOf(RUN_CHANGER),
      signedLink: str,
      schedule: SCHEDULE_NAME,
    },
    'An approval as the inbox lists it',
  ),
  FlowSummary: obj(
    { file: str, ok: bool, errors: int, warnings: int },
    {
      problem: str,
      key: str,
      name: str,
      version: int,
      format: int,
      steps: int,
      lastRun,
    },
    'A flow file of a project: what it is, and whether it can run',
  ),
  FlowList: obj(
    { flows: listOf(ref('FlowSummary')) },
    { commit: str, more: bool },
    "A project's flows at a commit",
  ),
  Operation: obj(
    {
      id: str,
      project: str,
      name: str,
      flowFile: str,
      mode,
      inputs: { ...values, description: 'Values the inputs start with; never a secret' },
      credentials: strings,
      createdAt: time,
      updatedAt: time,
    },
    {
      description: str,
      gitRef: str,
      commit: str,
      inventory: str,
      inventoryId: str,
      inventoryName: str,
      eeImage: str,
      environment: str,
      limit: str,
      notify: obj({ when: of('failed', 'ended'), to: strings }),
      lastRun,
      credentialNames: strings,
      environmentInfo: obj({ name: str }, { image: str, why: str }),
      flowGone: str,
      formGoesOn: {
        ...str,
        description:
          'With `flowGone`: the commit its published form goes on with, which has the flow',
      },
      noMail: {
        const: true,
        description: 'This server has no mail server: nobody is told by mail',
      },
      untold: {
        ...listOf(obj({ name: str, why: str })),
        description:
          'Those of `notify` nobody is told through now, and why. When it is all of them, whose the run is, the operators of the flow or the administrators are told instead',
      },
      where: {
        ...obj(
          {
            targets: listOf(RUN_TARGET),
            states: listOf(
              obj({ workers: int, online: int, slots: int, free: int }, { off: bool }),
            ),
          },
          {
            reader: {
              ...str,
              description: 'The remote worker a launch would read its inventory on',
            },
            refused: {
              ...str,
              description:
                'A launch now would be refused (422), and why: no target, the last resort included, has a worker that may run the workspace',
            },
            lastResort: {
              ...RUN_TARGET,
              description:
                "The server's last resort with its condition and wait, also when it is one of the targets already; absent: none",
            },
          },
        ),
        description:
          "Where its runs go now (one operation's answer): its targets resolved, each with its workers that may run the workspace, how many take jobs now, and their free slots",
      },
      targets: {
        ...listOf(
          obj(
            {},
            {
              worker: { ...str, description: 'A worker, by id' },
              workerName: { ...str, description: 'Its name now (absent: removed)' },
              tags: strings,
              ...TARGET_RULE,
            },
          ),
        ),
        description: 'Where its runs go: the main target, then up to four fallbacks',
      },
      lastResort: { const: 'none', description: "Its runs never go to the server's last resort" },
      requireScenarios: {
        const: true,
        description:
          "AFS-45: a real launch is refused (409) unless the commit's scenarios passed in Ansible",
      },
      controllerPlays: {
        const: true,
        description:
          'AFS-422: its wrapped playbooks may run plays on the controller (localhost); else such a launch is refused',
      },
    },
    'An operation: a flow of a project with what its runs start with',
  ),
  LaunchForm: obj(
    {
      commit: str,
      flow: obj({ file: str, key: str, name: str, version: int }),
      mode,
      fields: listOf(
        obj(
          { name: str, required: bool, secret: bool, text: str },
          { type: str, targets: bool, description: str, flowDefault: str, stored: bool },
        ),
      ),
    },
    {
      ref: str,
      // AFS-568: the branch's source lost commits, and nobody has read that yet.
      commitsLost: obj({ branch: str, count: int }),
      inventory: str,
      workspaceInventory: obj({ id: str, name: str, version: int }, { read: int }),
      eeImage: str,
      limit: str,
      origins: textMap,
      steps: strings,
      approvals: listOf(
        obj({ title: str, approvers: strings }, { nobodyDecides: obj({}, { accessPage: str }) }),
      ),
      happens: obj(
        {
          contact: { type: 'string', enum: ['yes', 'no', 'unknown'] },
          realInCheck: strings,
          unknowable: strings,
        },
        {
          // AFS-505: steps that change devices in a check by what they run, and those not known.
          inside: obj({ steps: strings, unknown: strings }),
          // AFS-611: where Ansible can end a real run with work left undone.
          cutShort: strings,
          // AFS-439: the designer's impact codes and words, for a check run and a real one.
          codes: obj({ check: strings, real: strings }),
          lines: obj({ check: strings, real: strings }),
        },
      ),
      dynamic: bool,
      inventoryProblem: str,
      // AFS-422: a flow that wraps a playbook: the devices it runs on, and the picked names that do not.
      devices: obj({ run: strings, dropped: listOf(obj({ name: str, why: str })) }),
      launchForm: obj({
        fields: listOf(
          obj(
            { name: str, label: str, required: bool, text: str },
            { help: str, type: str, choices: strings, hosts: bool, group: str, max: int },
          ),
        ),
        limited: bool,
      }),
      // AFS-570: the commit its publication is pinned to: who may not change the flow runs that.
      published: obj({ title: str, commit: str }),
      unused: {
        ...listOf(obj({ name: str, why: UNUSED_WHY }, { stored: { const: true } })),
        description:
          'Values the operation keeps that the flow has no input for: a launch is refused',
      },
      schedulesUnused: {
        ...listOf(obj({ id: str, name: str, inputs: strings })),
        description:
          'Its schedules that are on and keep a value for an input their flow no longer takes: they launch nothing',
      },
    },
    'What a launch would run, as a form: the inputs with the values they start with',
  ),
  Schedule: obj(
    {
      id: str,
      operation: str,
      name: str,
      kind: of('cron', 'once'),
      timezone: str,
      enabled: bool,
      inputs: textMap,
      missed: of('once', 'skip'),
      overlap: of('skip', 'queue'),
      owner: obj(
        { id: str, login: str },
        { name: str, gone: of('disabled', 'deleted') },
        'Whose grants it runs with; `gone`: they cannot sign in, so every fire is refused',
      ),
      upcoming: listOf(time),
      createdBy: str,
      createdAt: time,
      updatedAt: time,
    },
    {
      cron: str,
      onceAt: time,
      offWhy: str,
      mode,
      commit: str,
      unused: {
        ...listOf(obj({ name: str, why: UNUSED_WHY }, { stored: { const: true } })),
        description:
          'Values it keeps that its flow has no input for (in the list of schedules): it launches nothing until each is removed or moved',
      },
      operationUnused: {
        ...listOf(obj({ name: str, why: UNUSED_WHY }, { stored: { const: true } })),
        description:
          'The same of values its operation keeps (in the list of schedules): it launches nothing until they are settled on the operation',
      },
      next: time,
      last: obj(
        { at: time, result: of('ok', 'skipped', 'refused', 'failed') },
        {
          detail: str,
          errors: listOf(flowError),
          run: str,
          runNumber: int,
          runState: str,
        },
      ),
    },
    'A schedule of an operation',
  ),
  Publication: obj(
    {
      id: str,
      title: str,
      summary: str,
      asked: listOf(
        obj(
          { name: str, label: str },
          { help: str, choices: strings, group: str, start: str, max: int },
        ),
      ),
      mode,
      confirm: bool,
      enabled: bool,
      updatedAt: time,
    },
    {
      runOnOpen: bool,
      reply: {
        oneOf: [
          { type: 'null' },
          obj({ system: of('netbox', 'zabbix'), credential: str, when: of('ended', 'failed') }),
        ],
      },
      owner: obj({ login: str, name: str }),
      commit: str,
      follow: bool,
      scope: {
        oneOf: [{ type: 'null' }, obj({ allow: strings, max: int })],
      },
    },
    "A published operation: an operation offered in plain words to the people who may run it; `commit`: the commit it runs when pinned, `follow`: it runs its branch's newest by choice; `scope`: the devices any run of the operation may touch (groups, hosts or patterns, and the most at once), null: none; `runOnOpen` is always false (opening a link never runs)",
  ),
  PublishedOperation: obj(
    {
      id: str,
      title: str,
      summary: str,
      mode,
      workspace: obj({ key: str, name: str }),
      project: obj({ key: str, name: str }),
    },
    {
      inventory: str,
      approval: { const: true },
      favourite: { const: true },
      lastRun: obj(
        { id: str, number: int, state: str, createdAt: time, words: str },
        { endedAt: time },
      ),
      off: str,
    },
    'A published operation on the Operations page',
  ),
  LaunchableOperation: obj(
    {
      published: bool,
      id: str,
      title: str,
      summary: str,
      mode,
      workspace: obj({ key: str, name: str }),
      project: obj({ key: str, name: str }),
    },
    {
      inventory: str,
      approval: { const: true },
      favourite: { const: true },
      lastRun: obj(
        { id: str, number: int, state: str, createdAt: time, words: str },
        { endedAt: time },
      ),
      off: str,
      flowGone: str,
    },
    'An operation you may launch: a published one, or another of a flow you may launch',
  ),
  PublishedForm: obj(
    {
      id: str,
      title: str,
      summary: str,
      mode,
      confirm: bool,
      fields: listOf(
        obj(
          { name: str, label: str, required: bool, text: str },
          { help: str, type: str, choices: strings, hosts: bool, group: str, max: int },
        ),
      ),
      happens: strings,
      ask: strings,
    },
    {
      blocked: str,
      operationPage: str,
      editPage: str,
      runOnOpen: bool,
      replies: of('netbox', 'zabbix'),
      commit: str,
      inventory: str,
      commitsLost: obj({ branch: str, count: int }),
      seen: str,
    },
    "A published operation's form: the inputs it asks, and what will happen; `commit` and `inventory`: what it runs with; `seen`: the fingerprint of all of it, to send back with a run",
  ),
  OperationGrant: obj(
    {
      id: str,
      operation: str,
      principal: obj({ type: of('user', 'group'), id: str, name: str }),
      createdAt: time,
      createdBy: str,
    },
    {
      published: obj(
        { title: str, operation: str, project: str, projectKey: str },
        { workspaceKey: str },
      ),
    },
    'Someone who may run a published operation: a person or a group',
  ),
  PublicationToken: BASES.PublicationToken,
  PublishedProgress: obj(
    {
      published: obj({ id: str, title: str }),
      run: obj(
        {
          id: str,
          number: int,
          state: str,
          createdAt: time,
          words: str,
          mode,
          startedBy: str,
        },
        { endedAt: time, startedAt: time },
      ),
      headline: str,
      steps: listOf(
        obj({
          id: str,
          title: str,
          state: of('done', 'running', 'waiting', 'failed', 'not run', 'to do'),
        }),
      ),
      done: int,
      total: int,
      ask: strings,
      inputs: listOf(obj({ label: str, value: str })),
    },
    {
      waiting: obj({ step: str, by: strings, since: time }, { deadline: time, timeout: str }),
      stepAt: obj({ at: int, of: int, title: str }),
      devices: int,
      failed: str,
      runPage: str,
      again: str,
      hosts: listOf(HOST_OUTCOME),
      hostsMore: int,
      counts: listOf(OUTCOME_COUNT),
    },
    'How a run of a published operation goes, in words',
  ),
  // AFS-328 (ADR-0041 §1): a worker, as administrators see it; never its token.
  Worker: obj(
    {
      id: str,
      name: str,
      builtIn: bool,
      state: of('waiting', 'online', 'offline', 'update-needed', 'draining', 'drained', 'revoked'),
      draining: bool,
      tags: strings,
      allWorkspaces: bool,
      workspaces: listOf(PLACE),
      slots: int,
      used: int,
      createdAt: time,
    },
    {
      off: { ...bool, description: 'The built-in worker, turned off (AFS_BUILTIN_WORKER=off)' },
      createdBy: str,
      version: str,
      engine: str,
      os: str,
      registeredAt: time,
      lastSeenAt: time,
      address: { ...str, description: 'Where its last call came from' },
      diskFreeMb: int,
      tokenAt: { ...time, description: 'When its token was last made' },
      rotationDue: { ...bool, description: 'A new token waits for its next heartbeat' },
      registrationExpiresAt: time,
      imageCount: int,
      images: listOf(obj({ name: str }, { digest: str })),
      health: {
        ...obj(
          { unsent: int, spoolMb: int, spoolMaxMb: int, cacheMb: int, cacheMaxMb: int },
          { notReady: str },
        ),
        description:
          'Its run reports not sent yet and its spool, and its snapshot cache; `notReady`: why an online worker can run nothing now (its container engine does not answer, its disk is full, two processes use its identity): it takes no job',
      },
    },
    'A worker that runs jobs (never its token)',
  ),
  WorkerRegistration: obj(
    {
      worker: ref('Worker'),
      registration: obj(
        {
          token: { ...str, description: 'afsr_…: shown this once, works once, for an hour' },
          expiresAt: time,
        },
        {},
      ),
    },
    {
      server: obj(
        { url: { ...str, description: "The server's public address (AFS_PUBLIC_URL)" } },
        {
          runUrl: {
            ...str,
            description: 'The address runs call for the Ansible collection (AFS_RUN_URL)',
          },
        },
        'The addresses the worker uses; absent when the server has no public address set',
      ),
    },
    'A worker registered, and the registration token its first start spends',
  ),
  // AFS-200 (ADR-0041 §4): the server's settings, for administrators.
  Settings: obj(
    {
      settings: listOf(
        obj(
          {
            name: str,
            label: str,
            group: str,
            help: str,
            kind: of('now', 'restart', 'environment', 'secret'),
            type: of('number', 'text', 'choice', 'choices', 'list'),
            source: of('environment', 'page', 'default'),
          },
          {
            unit: str,
            min: int,
            max: int,
            choices: strings,
            default: str,
            defaultWords: str,
            running: str,
            pending: { type: ['string', 'null'] },
            fixed: { const: true },
            refused: str,
            changed: obj({ by: str, at: time }),
          },
          'A setting: its value in use, where it comes from, and a value waiting for a restart',
        ),
      ),
      restartNeeded: strings,
    },
    {},
    "The server's settings, and those saved for the next start",
  ),
  // AFS-245 (round 2): access, drafts, history, sign-in, the certificate, notifications, the audit
  // log, search.
  Grant: obj(
    {
      id: str,
      principal: obj({ type: of('user', 'group'), id: str, name: str }),
      level: of('ro', 'operator', 'rw', 'approve', 'manage'),
      workspace: str,
      createdAt: time,
      createdBy: str,
    },
    { flow: obj({ project: str, projectKey: str, file: str }, {}, 'A grant on one flow') },
    'A grant: an access level in a workspace (or on one flow) for a person or a group',
  ),
  UserReach: obj(
    USER_REACH.always,
    {
      ...USER_REACH.maybe,
      leaving: obj(
        {},
        { tells: strings, schedules: strings, links: strings, approvals: strings },
        'What depends on them, by name: operations that tell them, their schedules and signed links, approvals waiting for them',
      ),
    },
    'What one person reaches, workspace by workspace; an administrator reaches all, without rows',
  ),
  Draft: obj(
    {
      id: str,
      project: str,
      file: str,
      baseCommit: str,
      revision: int,
      createdAt: time,
      updatedAt: time,
      editors: { ...listOf(editor), description: 'Everyone who changed it, the first first' },
    },
    {
      role: {
        ...str,
        description: 'A role edited as a flow: its folder (also `file`); Save writes its files',
      },
      notes: {
        ...listOf(str),
        description: 'A role just opened: what the reading says (keys kept but not shown)',
      },
    },
    'A draft: a flow edited on the server, not saved yet',
  ),
  DraftPerson: obj(
    { login: str, name: str, at: { ...int, description: 'When they last said so (ms)' } },
    { node: str, tabs: int, saving: bool, discarding: bool },
    'Someone in a draft',
  ),
  Branch: obj(
    { name: str, commit: str, author: str, at: time, subject: str, ahead: int },
    { project: { const: true }, operations: strings },
    'A branch of a project, with its newest commit',
  ),
  Push: obj(
    { id: str, ref: str, login: str, at: time },
    {
      from: str,
      to: str,
      name: str,
      kind: of('push', 'save', 'files', 'branch', 'start'),
      message: str,
    },
    'A branch changed by a push or on the pages: who, from which commit to which',
  ),
  Delivery: obj(
    {
      id: str,
      event: str,
      channel: str,
      recipient: str,
      target: { ...str, description: "The address (a webhook's without its path)" },
      subject: str,
      status: of('pending', 'sent', 'failed'),
      attempts: int,
      createdAt: time,
    },
    {
      why: { ...str, description: 'Why this one is told, when nobody it was for can be' },
      run: str,
      nextAt: time,
      lastError: str,
      sentAt: time,
    },
    'One message to one place, as the delivery log shows it',
  ),
  NotifySettings: obj(
    { webhookKey: { ...bool, description: 'Webhooks are signed: whether there is a key' } },
    {
      smtp: obj(
        {
          host: str,
          port: int,
          security: of('tls', 'starttls', 'none'),
          from: str,
          hasPassword: bool,
        },
        { user: str },
        'The mail server; its password is never shown',
      ),
      publicUrl: str,
    },
    'How the server sends notifications',
  ),
  AuditEntry: obj(
    {
      id: str,
      at: time,
      actor: nullable(obj({ id: nullable(str), login: str })),
      source: str,
      action: { ...str, description: '<object>.<verb>: run.launch, user.change' },
      object: obj({ type: str }, { id: str, name: str }),
      result: str,
    },
    { token: str, status: int, ip: str, request: str, detail: values },
    'An entry of the audit log',
  ),
  OidcProvider: obj(
    {
      id: str,
      key: str,
      name: str,
      issuer: str,
      clientId: str,
      hasSecret: { ...bool, description: 'Whether a client secret is kept (never shown)' },
      scopes: str,
      groupsClaim: str,
      loginClaim: str,
      enabled: bool,
      mappings: listOf(mapping),
      createdAt: time,
      updatedAt: time,
    },
    { redirectUri: { ...str, description: 'Where the provider sends people back' } },
    'An OIDC sign-in provider',
  ),
  LdapDirectory: obj(
    {
      id: str,
      key: str,
      name: str,
      position: int,
      url: str,
      startTls: bool,
      hasBindPassword: { ...bool, description: 'Whether a bind password is kept (never shown)' },
      userBase: str,
      userFilter: str,
      idAttr: str,
      loginAttr: str,
      nameAttr: str,
      emailAttr: str,
      groupMode: of('memberof', 'search'),
      adDisabled: bool,
      syncMinutes: int,
      enabled: bool,
      mappings: listOf(mapping),
      createdAt: time,
      updatedAt: time,
    },
    { bindDn: str, groupBase: str, groupFilter: str, lastSyncAt: time, lastSyncResult: str },
    'An LDAP or Active Directory directory people sign in with',
  ),
  SecretProvider: obj(
    {
      id: str,
      key: str,
      name: str,
      kind: of('vault', 'conjur', 'ccp', 'aws'),
      settings: obj(
        {},
        {
          address: str,
          ca: str,
          timeoutS: int,
          auth: of('approle', 'token'),
          authMount: str,
          namespace: str,
          kvMount: str,
          account: str,
          login: str,
          appId: str,
          clientCert: str,
          region: str,
        },
      ),
      has: { ...strings, description: 'The names of the secret parts it keeps, never values' },
      workspaces: { ...strings, description: 'The workspaces whose credentials may read from it' },
      createdAt: time,
      updatedAt: time,
    },
    {
      uses: listOf(
        obj({ id: str, name: str, workspace: str, workspaceKey: str }, {}, 'A credential'),
      ),
    },
    'An external secret provider credentials read from',
  ),
  EventStream: obj(
    {
      id: str,
      name: str,
      type: of('syslog', 'otlp'),
      enabled: bool,
      audit: bool,
      runs: bool,
      maxBacklog: int,
      maxAgeDays: int,
      status: obj(
        { backlog: int, dropped: int },
        {
          oldestAt: time,
          lastSuccessAt: time,
          lastError: str,
          lastErrorAt: time,
          failingSince: time,
          nextTryAt: time,
        },
      ),
      createdAt: time,
      updatedAt: time,
    },
    {
      syslog: obj(
        {
          host: str,
          port: int,
          transport: of('tls', 'tcp', 'udp'),
          facility: int,
          enterprise: int,
          bom: bool,
          framing: of('octet', 'lf'),
          windowSeconds: int,
        },
        { ca: str, hostname: str },
      ),
      otlp: obj(
        {
          endpoint: str,
          gzip: bool,
          timeoutSeconds: int,
          hostNames: bool,
          maxHostEvents: int,
          headers: { ...strings, description: "The headers' names; their values are never shown" },
        },
        { ca: str, environment: str },
      ),
    },
    'An event streaming destination: syslog or OpenTelemetry',
  ),
  CertificateState: obj(
    { tls: of('on', 'off'), defaultNames: strings },
    {
      current: obj({ source: of('self-signed', 'installed'), info: CERTIFICATE_INFO }),
      previous: CERTIFICATE_INFO,
      request: { ...str, description: 'A request waits for its signed certificate (PEM)' },
      host: str,
    },
    "The server's certificate: the one in use, the one before, a request that waits",
  ),
  // AFS-45 (ADR-0041 §5): one flow's scenarios checked at one commit.
  ScenarioCheck: obj(
    {
      id: str,
      project: str,
      commit: str,
      flow: str,
      key: { ...str, description: 'The scenario key: equal keys share a verdict' },
      state: CHECK_STATE,
      verdict: VERDICT,
      passed: int,
      total: int,
      reason: of('push', 'demand'),
      at: time,
      scenarios: listOf(
        obj(
          {
            name: str,
            state: of('passed', 'failed', 'queued', 'running', 'error'),
            engine: of('ansible', 'simulated'),
            simulated: bool,
            hosts: listOf(obj({ host: str, expected: str, actual: str })),
            result: open(obj({}, {}, 'The result to show on the canvas')),
          },
          { needsAnsible: listOf(str), failedHosts: listOf(str), error: str },
        ),
      ),
    },
    {
      ref: str,
      sameAs: { ...str, description: 'The commit whose verdict this one reuses' },
      image: str,
      by: str,
      endedAt: time,
      error: str,
      job: str,
    },
    "A flow's scenarios checked at a commit",
  ),
  SearchHit: obj(
    {
      kind: of(
        'workspace',
        'project',
        'flow',
        'operation',
        'published-operation',
        'run',
        'environment',
        'user',
        'group',
        'setting',
        'page',
      ),
      title: str,
      detail: str,
      to: { ...str, description: 'The page it opens' },
    },
    { at: time },
    'Something a search found',
  ),
} satisfies Record<string, JsonSchema>;

export type SchemaName = keyof typeof SCHEMAS;

// Answers of one route each, kept here with the resources they are made of.
export const ANSWERS = {
  // AFS-328: what revoking a worker loses (with `preview`, would lose).
  workerRevoke: obj(
    {
      worker: ref('Worker'),
      runs: listOf(
        obj(
          { id: str, number: int, flow: str },
          {
            started: { ...bool, description: 'Started: lost at a revoke; else back to the queue' },
          },
        ),
      ),
    },
    {},
    'The worker, and the runs it held: lost at a revoke',
  ),
  // AFS-338: a worker's runs now and its last ones, as its page lists them.
  workerJobs: obj(
    {
      running: listOf(WORKER_JOB),
      recent: listOf(WORKER_JOB),
    },
    {
      operations: {
        ...listOf(obj({ id: str, name: str, project: str, only: bool })),
        description: 'Operations that name it; `only`: it is their one place, last resort included',
      },
    },
    'The runs a worker holds now, and the last ones it ended',
  ),
  workerRegistered: obj(
    {
      id: str,
      name: str,
      token: { ...str, description: 'afsw_…: the worker token, kept by the worker alone' },
      heartbeatSec: int,
      leaseSec: int,
    },
    {},
    'The worker, its token and its timings',
  ),
  workerHeartbeat: obj(
    {
      drain: bool,
      jobs: listOf(obj({ id: str, ok: bool, cancel: bool })),
      serverVersion: str,
      settings: obj({ heartbeatSec: int, leaseSec: int }, { runTimeoutMinutes: int }),
    },
    {
      token: { ...str, description: 'A new worker token (rotation): send it from now on' },
      slots: { ...int, description: 'AFS-331: the slots the worker has now (1 to 32)' },
      fingerprints: {
        ...listOf(str),
        description:
          "AFS-331: the server certificates' SHA-256 fingerprints a pinned worker may trust now",
      },
      name: { ...str, description: "The worker's name now" },
      features: {
        ...listOf(str),
        description:
          'What this server takes besides the first protocol: `not-ready` (`health.notReady`: why the worker can run nothing now)',
      },
    },
    'What the worker is to do',
  ),
  // AFS-331 (ADR-0041 §1.5): the job protocol.
  workerJob: obj(
    {
      protocol: int,
      kind: of('flow', 'scenarios'),
      run: ref('Run'),
      token: { ...str, description: "The job's lease token: send it as x-afs-lease" },
      leaseUntil: str,
      image: str,
      serverDefault: bool,
      inputs: open(obj({})),
      timeoutMinutes: int,
      recordInputs: bool,
    },
    {
      limitHosts: listOf(str),
      wanted: {
        ...listOf(str),
        description: 'The names it is started for: those its inventory lacks did not run',
      },
      alsoRead: {
        ...listOf(str),
        description:
          'Devices the server read of the inventory for those names: one Ansible does not have is said, and is no failure',
      },
      atMost: {
        ...listOf(obj({ label: str, names: listOf(str), max: int })),
        description:
          'How many hosts these names of an input may come to on the inventory Ansible reads: more of them, and nothing runs',
      },
      scope: {
        ...listOf(str),
        description:
          'The groups, hosts and patterns of its device scope: a step that would connect elsewhere fails before it does',
      },
      inventoryText: { ...str, description: "AFS-424: the run's workspace inventory (YAML)" },
      inventoryProblem: { ...str, description: 'AFS-489: why the run cannot have its inventory' },
      gate: open(obj({})),
      approvals: open(obj({})),
      earlierEvents: listOf(str),
      ranIn: listOf(str),
      step: open(obj({})),
    },
    'A job the worker takes: the run, its lease and what it needs but its secrets',
  ),
  workerSecrets: obj(
    {
      credentials: listOf(open(obj({}))),
      external: listOf(str),
      inputs: open(obj({})),
    },
    {
      server: obj({ url: str, verifyTls: bool, token: str }),
      bound: {
        ...listOf(open(obj({}))),
        description: 'AFS-425: the credentials its workspace inventory names on groups and hosts',
      },
    },
    "The job's secrets: sent once per attempt, never kept on the worker's disk",
  ),
  workerEvents: obj({ kept: int }, {}, 'The last batch the server kept'),
  workerPiece: obj(
    {},
    { ok: bool, kept: int },
    'The piece is kept; the last one: as the report itself',
  ),
  // AFS-333: what a launch's inventory needs of its credentials, for a probe on a worker.
  workerProbeSecrets: obj(
    { vars: obj({ options: listOf(str), processEnv: open(obj({})) }) },
    { signIn: open(obj({})) },
    "What the inventory needs of the launch's credentials: sent once, never kept on the worker's disk",
  ),
  workerCommands: obj(
    {
      commands: listOf(
        obj({ id: str, run: str, kind: str }, { body: open(obj({})) }, 'One command, given once'),
      ),
    },
    {},
    'What the server asks of the jobs',
  ),
  workerOk: obj({ ok: bool }, {}, 'Done'),
  hostOutput: obj({ entries: listOf(open(obj({}))) }, {}, "One host's output in one step"),
  hostSteps: obj(
    { steps: listOf(obj({ node: str, step: str, entries: listOf(open(obj({}))) })) },
    {},
    "One host's results, step by step",
  ),
  runView: open(obj({}, {}, "The run as the canvas shows it (the designer's run view)")),
  watches: obj({ exprs: listOf(str) }, {}, "Your watch expressions on a flow (the web debugger's)"),
  awxTemplates: obj(
    {
      templates: listOf(
        obj(
          { kind: of('job', 'workflow'), name: str, survey: bool, schedules: int },
          { id: int, description: str, playbook: str, steps: int, before: str },
        ),
      ),
      count: int,
      page: int,
    },
    { next: int, awx: obj({ host: str, base: str }, { version: str }) },
    'Job and workflow templates of AWX or an export file',
  ),
  awxImport: AWX_IMPORT,
  awxImports: obj({ imports: listOf(AWX_IMPORT) }, {}, "A project's AWX imports"),
  awxImported: obj(
    {
      id: str,
      branch: str,
      commit: str,
      flows: listOf(obj({ name: str, file: str, key: str })),
      operations: listOf(obj({ id: str, name: str, flow: str })),
      schedules: listOf(obj({ id: str, name: str, operation: str })),
      left: strings,
    },
    {},
    'What an AWX import made, and what is left to do',
  ),
  firstCheckOffer: obj(
    {
      branch: str,
      commit: str,
      playbooks: strings,
      inventories: strings,
      credentials: listOf(obj({ id: str, name: str, kind: str })),
      environments: listOf(obj({ id: str, name: str })),
      defaultImage: str,
      flows: strings,
    },
    { cfgInventory: str, operations: strings, scripts: strings },
    'What a first check run of a playbook offers',
  ),
  scriptFields: obj(
    {
      path: str,
      fields: listOf(
        obj(
          { name: str, type: str, from: of('argument', 'input') },
          {
            flag: str,
            noFlag: str,
            switch: bool,
            whenFalse: bool,
            many: bool,
            repeat: bool,
            required: bool,
            default: anything,
            description: str,
            choices: listOf(anything),
          },
        ),
      ),
    },
    { tooLarge: bool },
    'The fields a script takes, as far as its text says',
  ),
  firstCheck: obj(
    {
      flow: obj({ file: str, key: str, name: str, steps: int, notes: strings }),
      commit: str,
      branch: str,
    },
    {
      operation: obj({ id: str, name: str }),
      run: obj({ id: str, number: int }),
      left: strings,
      noCredential: bool,
    },
    'What a first check made, and what it left',
  ),
  runHosts: obj(
    { hosts: listOf(HOST_OUTCOME), total: int, page: int },
    {
      counts: listOf(OUTCOME_COUNT),
      next: int,
      going: bool,
      ends: listOf(
        obj({ id: str, key: str, title: str, label: str, count: int }, { failed: bool }),
      ),
      outputs: values,
    },
    'How each host of a run went, one line per host',
  ),
  runStatus: obj(
    { state: str },
    {
      stepAt: obj({ at: int, of: int, title: str }),
      devices: int,
      waiting: obj(
        { step: str, by: strings, since: time },
        { deadline: time, timeout: str, gate: str },
      ),
    },
    'Where a run is now: the step it runs of how many, its devices, the approval it waits at',
  ),
  pausePoints: obj(
    {
      points: {
        type: 'array',
        items: {
          anyOf: [
            str,
            obj({ node: str }, { condition: str, hits: int, log: str }, 'A point with settings'),
          ],
        },
      },
    },
    {
      every: bool,
      failures: obj({}, { failed: bool, unreachable: bool }, 'Which failures pause a debug run'),
    },
    "A flow's pause points: node ids, or (debug runs) points with a condition, a hit count or a log message",
  ),
  // AFS-179: a paused debug run's answer (ADR-0040 section 2): open, as the engine writes it.
  inspect: open(
    obj(
      {},
      {
        ms: int,
        error: str,
        refused: bool,
        timeout: bool,
        host: str,
        scopes: listOf(open(obj({ id: str, name: str }, { expensive: bool }))),
        children: listOf(open(obj({ name: anything, type: str }))),
        total: int,
        more: bool,
        value: anything,
        masked: of('vault', 'no_log', 'credential', 'external', 'name'),
        results: listOf(open(obj({ host: str, expr: str }))),
      },
      "A paused debug run's answer: scopes, variables, an evaluate's or watch's result, masked by the run (masked values say why, never their size)",
    ),
  ),
  debugKept: obj(
    {
      pauses: listOf(
        obj(
          {
            pause: str,
            node: str,
            entries: listOf(
              obj(
                { op: of('scopes', 'watch', 'vars'), answer: open(obj({})), at: time },
                { host: str, exprs: strings, scope: of('inputs', 'host', 'flow', 'facts') },
              ),
            ),
          },
          { play: str },
        ),
      ),
    },
    {},
    "What a debug run's pauses showed (scopes, scopes opened and watches, masked), kept with the run",
  ),
  // AFS-436: a plan (launch/plan.ts) and its fingerprint.
  planCheck: obj({ plan: values, expect: str }, {}, 'What it would run; nothing runs'),
  relaunchCheck: obj(
    { plan: values, expect: str },
    { devices: strings, added: strings },
    'What it would run, on which devices; nothing runs',
  ),
  publicationUpdate: obj(
    {
      commits: listOf(obj({ commit: str, subject: str, author: str, date: str })),
      files: listOf(obj({ file: str, change: of('added', 'changed', 'removed') })),
    },
    {
      pinned: str,
      follows: bool,
      branch: str,
      latest: str,
      onBranch: bool,
      more: bool,
      moreFiles: int,
      // AFS-575
      gone: listOf(obj({ name: str, label: str })),
      added: strings,
      unused: strings,
      unread: str,
    },
    'What "Update to latest" brings: the commits since the pinned one (at most 50) and the files they change; `gone`: fields the form asks for that the flow has no input for there (they go off the form); `added`: inputs the flow takes there and not now; `unused`: start values it has no input for there; `unread`: why the flow cannot be read there',
  ),
  upgradeReport: obj(
    {
      publications: listOf(values),
      schedules: listOf(values),
    },
    {
      unscoped: listOf(values),
      unusedValues: listOf(values),
      v1Use: listOf(obj({ route: str, caller: str, count: int, lastAt: time })),
    },
    'Publications and schedules with real runs that follow a branch, each with the commit it runs now (`runs`); `unscoped`: publications with no device scope, with their owners; `unusedValues`: values operations, their schedules and their forms keep for inputs their flows no longer have, which stop their runs; `v1Use`: calls to /api/v1 by route and caller (a token by its name and owner), newest first',
  ),
  launchCheck: obj(
    {
      launch: open(obj({ commit: str, flow: anything, mode, inputs: values, targets: strings })),
      form: ref('LaunchForm'),
    },
    {
      // AFS-436: the facts it would run with (launch/plan.ts) and their fingerprint.
      plan: values,
      expect: str,
    },
    'What a launch would run; nothing runs',
  ),
  facts: obj(
    { environment: str, commit: str },
    {
      facts: values,
      factsError: str,
      groups: strings,
      groupHosts: {
        type: 'object',
        additionalProperties: obj({ count: int, hosts: strings }),
      },
      limited: obj({ pattern: str, hosts: strings, count: int }),
      inventory: str,
      workspaceInventory: obj({ id: str, name: str, version: int }, { read: int }),
      connections: listOf(obj({ via: strings, count: int, hosts: strings })),
      field: str,
      groupsError: str,
      readAt: {
        ...time,
        description:
          'AFS-402: when the inventory said this, for an answer kept from an earlier ask',
      },
      worker: { ...str, description: 'AFS-333: the remote worker that read it (none: the server)' },
    },
    'The hosts a launch would touch, read from its inventory',
  ),
  environmentCheck: open(obj({}, {}, "Whether the operation's image has what the flow needs")),
  scheduleTimes: obj(
    { times: listOf(time) },
    { problems: listOf(obj({ message: str }, { field: str })) },
    'The next times a schedule would fire; with check=1, also what is wrong with the cron or zone',
  ),
  publishedLink: obj(
    {
      form: ref('PublishedForm'),
      values: textMap,
      given: strings,
      missing: strings,
      problems: listOf(obj({ field: str, message: str })),
      ready: bool,
    },
    {
      refused: str,
      reply: str,
      replyNote: str,
      counts: { type: 'object', additionalProperties: int },
    },
    'What a link to a published operation gives',
  ),
  publishedHosts: obj(
    { hosts: strings, groups: strings },
    {
      dynamic: bool,
      inGroup: { type: 'object', additionalProperties: strings },
      sizes: { type: 'object', additionalProperties: int },
      why: str,
      unread: {
        ...str,
        description:
          'Why a part of the inventory could not be read here: a name it does not list may be given, and is checked when the run starts',
      },
      stops: {
        ...str,
        description:
          'The file and line at which Ansible stops reading the inventory: a run will not start',
      },
      scope: obj({ allow: strings, max: int }, {}, 'AFS-447: the scope the names are cut to'),
    },
    'The inventory names a host list of a published operation offers',
  ),
  publishedRunStarted: obj(
    {
      id: str,
      number: int,
      state: str,
      progress: { ...str, description: "The run's progress page" },
    },
    {},
    'The run the published operation started',
  ),
  newPublicationToken: withFields(
    'PublicationToken',
    { token: str },
    "A signed link's token just made: the token itself is in this answer only",
  ),
  publication: obj(
    { publication: { oneOf: [{ type: 'null' }, ref('Publication')] }, mayManage: bool },
    {
      grants: listOf(ref('OperationGrant')),
      people: obj({
        users: listOf(obj({ id: str, login: str, name: str })),
        groups: listOf(obj({ id: str, name: str })),
      }),
      tokens: listOf(ref('PublicationToken')),
      standing: obj(
        { runners: int },
        {
          byRole: int,
          branch: str,
          commit: str,
          pinned: str,
          unsaved: bool,
          // AFS-575: fields it asks for that the flow it runs has no input for: not on the form.
          gone: listOf(obj({ name: str, label: str })),
        },
      ),
      place: obj({
        workspaceKey: str,
        workspaceName: str,
        projectKey: str,
        operationName: str,
        flowFile: str,
      }),
    },
    "An operation's publication: none (null) or its settings, and for who may change it, who may run it",
  ),
  workspacePublished: obj({
    operation: str,
    title: str,
    enabled: bool,
    operationName: str,
    file: str,
    project: str,
    projectKey: str,
    projectName: str,
    grants: listOf(ref('OperationGrant')),
  }),
  flowHistory: listOf(open(obj({}, {}, 'A commit that changed the flow'))),
  // AFS-45: a flow's scenario checks (ADR-0041 §5).
  scenarios: obj(
    {
      flow: str,
      commit: str,
      hasScenarios: bool,
      verdict: VERDICT,
      words: { ...str, description: '"3 of 4 passed", "simulated only", "not checked yet"' },
    },
    {
      branch: str,
      check: ref('ScenarioCheck'),
      names: { ...listOf(str), description: 'The scenarios of a flow not checked at this commit' },
      text: {
        ...str,
        description: 'With ?text=true: the scenarios file as written at this commit',
      },
    },
    "A flow's scenarios at a commit and their verdict",
  ),
  scenarioHistory: obj(
    {
      branch: str,
      commits: listOf(
        open(
          obj(
            { commit: str, verdict: VERDICT },
            {
              head: bool,
              author: str,
              at: time,
              subject: str,
              files: listOf(str),
              state: CHECK_STATE,
              passed: int,
              total: int,
              sameAs: str,
            },
            'A commit of the flow or its scenarios, with its verdict',
          ),
        ),
      ),
    },
    { next: int },
  ),
  scenarioVerdicts: obj({
    commits: {
      type: 'object',
      description: 'Per commit, the verdicts of the flows checked there',
      additionalProperties: listOf(
        obj(
          { flow: str, verdict: VERDICT, state: CHECK_STATE, passed: int, total: int },
          { sameAs: str },
        ),
      ),
    },
  }),
  scenarioCheckMade: obj(
    {
      check: ref('ScenarioCheck'),
      simulated: listOf(obj({ name: str, passed: bool }, { needsAnsible: listOf(str) })),
      words: str,
    },
    { job: { ...str, description: 'The job that verifies it in Ansible' } },
    'A check of the scenarios: simulated now, verified in Ansible by a job',
  ),
  flowAtCommit: open(obj({ commit: str }, {}, 'A flow as a commit left it')),
  flowView: open(
    obj({ commit: str, file: str, snapshot: anything }, {}, 'One flow as the designer shows it'),
  ),
  catalog: open(obj({}, {}, "The modules and roles a flow's steps may use")),
  librarySubflows: obj(
    { subflows: listOf(open(obj({}))) },
    { projects: listOf(obj({ workspace: str, project: str, name: str }, { mayWrite: bool })) },
    "The library projects' subflows the person may read, and those projects (with no subflow too)",
  ),
  librarySubflow: open(obj({})),
  // AFS-245 (round 2): answers of one route each.
  openApi: obj(
    {
      openapi: str,
      info: open(obj({ title: str, version: str })),
      servers: listOf(open(obj({ url: str }))),
      components: open(obj({})),
      security: listOf(open(obj({}))),
      paths: open(obj({})),
    },
    { tags: listOf(open(obj({ name: str }))) },
    'This API as an OpenAPI 3.1 document',
  ),
  setupNeeded: obj({ needed: bool }, {}, 'Whether the first administrator is still to be made'),
  // AFS-409: what a person chose for themselves.
  preferences: obj(
    { favourites: strings },
    { home: of('inbox', 'operations') },
    'Your home page (unset: as your rights suggest) and the operations you starred, by id',
  ),
  myAccess: obj(
    { ...USER_REACH.always, administrators: strings },
    USER_REACH.maybe,
    'Your own access, workspace by workspace, and the administrators who give access',
  ),
  groupGrants: listOf(
    obj(
      {
        id: str,
        level: of('ro', 'operator', 'rw', 'approve', 'manage'),
        workspace: WORKSPACE_NAME,
        createdAt: time,
        createdBy: str,
      },
      { flow: obj({ project: str, projectKey: str, file: str }) },
      'A grant that names the group, with its workspace',
    ),
  ),
  whoCan: listOf(
    obj(
      {
        user: obj({ id: str, login: str, name: str }),
        admin: bool,
        disabled: bool,
        service: bool,
        workspace: levelOnWorkspace,
        ...REACH,
      },
      { manage: MANAGE },
      'Who can do what in the workspace: one person',
    ),
  ),
  recipients: listOf(
    obj(
      { name: str, kind: of('group', 'user') },
      { label: str },
      'Someone an operation may tell: a login or a group name',
    ),
  ),
  projectAccess: obj(
    {
      admin: bool,
      workspace: nullable(level),
      approve: bool,
      flows: {
        type: 'object',
        additionalProperties: nullable(level),
        description: 'Your level on each flow, by file',
      },
      flowOnly: { ...bool, description: 'You have grants on some flows only: these are they' },
      operatorsDebug: bool,
    },
    { manage: MANAGE },
    'What you may do in this project',
  ),
  approvers: obj(
    { approvers: strings, selfApprove: bool },
    {},
    "Who may decide a flow's approvals, and whether who launches may decide too",
  ),
  relaunchOffer: obj(
    { risks: strings, approvals: strings },
    {
      sets: obj(
        {
          total: int,
          failed: listOf(HOST_AT),
          unreachable: listOf(HOST_AT),
          stopped: listOf(HOST_AT),
          handled: listOf(HOST_AT),
          notOk: strings,
        },
        { notReached: listOf(HOST_AT) },
      ),
      line: str,
      reasons: listOf(obj({ code: str, hosts: listOf(HOST_AT), preselected: bool })),
      may: obj(
        { again: bool, change: bool, debug: bool },
        { commit: bool, failed: bool, real: bool, why: str },
      ),
    },
    'What Run again offers for a run: how its hosts went, what a host limit changes, its approvals; `reasons`: its hosts by why they are offered (one reason a host), `preselected` ones ticked to start with; `sets.notOk` (1.x) also holds rollbacks, missing approvals, stops and hosts not reached; `may.failed`: not the whole run, but its hosts that did not go well, in the mode it had; `may.real` false: a check run they may not run for real',
  ),
  repositoryCheck: obj(
    { ok: bool },
    { branches: strings, message: str },
    'Whether the repository answers, and its branches',
  ),
  hostKey: obj(
    { keys: strings },
    { host: str },
    "The SSH host keys trusted for the project's source",
  ),
  samples: listOf(obj({ key: str, name: str, description: str }, {}, 'A sample project')),
  branches: obj(
    { branches: strings },
    { details: listOf(ref('Branch')) },
    "A project's branches (with their newest commits, for who may see the repository)",
  ),
  branchChanged: obj({ name: str, commit: str }, {}, 'The branch, and its commit'),
  commitsLost: listOf(COMMITS_LOST),
  commitsLostOne: COMMITS_LOST,
  flowChanges: obj(
    {
      from: str,
      to: str,
      flows: listOf(
        obj(
          { file: str, change: of('added', 'changed', 'removed'), authors: strings },
          { at: time, commit: str, movedTo: str },
          'A flow changed in between, and who changed it',
        ),
      ),
    },
    {},
    'The flows changed between two commits',
  ),
  commits: obj(
    {
      branch: str,
      commits: listOf(
        obj(COMMIT_SUMMARY, {
          files: listOf(obj({ file: str, change: of('added', 'changed', 'removed') })),
        }),
      ),
    },
    { commit: str, next: { ...int, description: 'The skip of the next page' } },
    'Commits, newest first, a page at a time',
  ),
  commit: obj(
    {
      ...COMMIT_SUMMARY,
      body: str,
      files: listOf(
        obj({ file: str, change: fileChange }, { from: str, flow: { const: true }, title: str }),
      ),
    },
    { more: { ...int, description: 'Files changed past the list' } },
    'One commit: who, when, its message and the files it changed',
  ),
  pushHook: obj(
    { token: { ...str, description: 'Shown this once' }, url: str, headers: strings },
    { signature: str },
    'The push hook: its address and token',
  ),
  hookHeard: obj({ status: of('accepted', 'pong') }, {}, 'Heard: the server looks at the source'),
  files: obj(
    {
      branch: str,
      files: listOf(
        obj({ path: str, size: int }, { executable: { const: true }, link: { const: true } }),
      ),
    },
    { commit: str, missingFiles: MISSING_FILES },
    "A branch's files",
  ),
  fileHistory: listOf(
    obj({ commit: str, author: str, at: time, subject: str }, {}, 'A commit that changed it'),
  ),
  varIndex: obj(
    { commit: str, index: open(obj({}, {}, "The designer's variable index")) },
    {},
    'Where the values of a commit come from',
  ),
  vaulted: obj({ text: str }, {}, 'The vaulted text: `$ANSIBLE_VAULT;…` and its lines'),
  filesSaved: obj(
    SAVED_FILES.always,
    {
      ...SAVED_FILES.maybe,
      repointed: listOf(obj({ id: str, name: str, from: str, to: str })),
      turnedOff: listOf(obj({ id: str, name: str, why: str })),
      ...LEFT_BEHIND,
    },
    'The commit made (201), or nothing to change (200)',
  ),
  inventory: obj(
    {
      branch: str,
      commit: str,
      inventories: listOf(obj({ path: str }, { named: bool, all: strings, usedBy: strings })),
      mayChange: bool,
    },
    {
      inventory: str,
      namedOutside: strings,
      model: open(obj({}, {}, 'The inventory: groups, hosts and their variables')),
      hostVarsLeftOut: bool,
    },
    "A project's inventory as its files have it",
  ),
  workspaceInventory: obj(
    { inventory: ref('WorkspaceInventory'), text: str, model: open(obj({})), mayChange: bool },
    { hostVarsLeftOut: bool },
    'The inventory, its YAML text with secret-looking values masked, and its model',
  ),
  workspaceInventoryRead: obj(
    { inventory: ref('WorkspaceInventory') },
    {
      outcome: open(
        obj({ ok: bool }, { number: int, changed: bool, hosts: int, groups: int, error: str }),
      ),
      reading: bool,
    },
    'AFS-426: the inventory after Read now, with how the read went, or `reading` while it goes on',
  ),
  workspaceInventoryChanged: {
    anyOf: [
      obj(
        {
          base: int,
          lines: strings,
          text: str,
          model: open(obj({})),
          files: listOf(
            obj(
              {
                path: str,
                lines: listOf(obj({ type: of(' ', '-', '+'), text: str }, { line: int })),
              },
              { from: str, added: bool },
            ),
          ),
        },
        { stillNamed: STILL_NAMED },
        'What the change would make (preview)',
      ),
      obj(
        { inventory: ref('WorkspaceInventory') },
        { lines: strings, unchanged: bool, stillNamed: STILL_NAMED },
        'The version saved (201), or nothing to change (200)',
      ),
    ],
  },
  inventoryVersions: listOf(obj({ version: int, note: str, by: str, at: time })),
  inventoryVersion: obj(
    { version: int, note: str, by: str, at: time, text: str },
    {},
    'One version: its YAML text, secret-looking values masked',
  ),
  inventoryChanged: {
    anyOf: [
      obj(
        {
          base: str,
          lines: strings,
          files: listOf(
            obj(
              {
                path: str,
                lines: listOf(obj({ type: of(' ', '-', '+'), text: str }, { line: int })),
              },
              { from: str, added: bool },
            ),
          ),
        },
        { model: open(obj({})), hostVarsLeftOut: bool, stillNamed: STILL_NAMED },
        'What the change would write (preview)',
      ),
      obj(
        SAVED_FILES.always,
        {
          ...SAVED_FILES.maybe,
          lines: strings,
          stillNamed: STILL_NAMED,
          stillOn: LEFT_BEHIND.stillOn,
        },
        'The commit made',
      ),
    ],
  },
  librarySaved: { anyOf: [LIBRARY_PLAN, LIBRARY_SAVED] },
  draftShown: obj(
    {
      draft: ref('Draft'),
      snapshot: open(obj({}, {}, 'The flow as the canvas shows it')),
      changed: bool,
    },
    {},
    'A draft and its flow',
  ),
  draftEdited: obj(
    { revision: int },
    { created: str, pasted: strings, notes: strings },
    "The draft's revision",
  ),
  draftUndone: obj(
    { revision: int, steps: strings },
    {
      nothing: { const: true },
      message: str,
      started: obj({ what: str, steps: int }),
      changes: listOf(obj(EDIT_CHANGE.always, EDIT_CHANGE.maybe)),
      wires: int,
      formatStays: { const: true },
    },
    'What was taken back (or done again)',
  ),
  draftPeople: obj({ people: listOf(ref('DraftPerson')) }, {}, 'Who is in the draft'),
  draftSaved: {
    anyOf: [
      obj(
        { commit: str },
        {
          unchanged: { const: true },
          coAuthors: strings,
          added: strings,
          leftOut: strings,
          ...LEFT_BEHIND,
        },
        'The commit made',
      ),
      obj(
        {
          saved: { const: false },
          message: str,
          conflicts: listOf(
            obj({ id: str, label: str, draft: nullable(str), branch: nullable(str) }),
          ),
        },
        { revision: int },
        'Not saved: the places both changed (with answerConflicts)',
      ),
    ],
  },
  draftRestored: obj(
    {
      id: str,
      project: str,
      file: str,
      baseCommit: str,
      revision: int,
      createdAt: time,
      updatedAt: time,
      editors: listOf(editor),
    },
    { merged: bool, kept: strings },
    'The draft brought back (or the one it was merged into)',
  ),
  draftSummary: obj(
    {
      changed: bool,
      changes: listOf(obj({ ...EDIT_CHANGE.always, by: strings }, EDIT_CHANGE.maybe)),
      wires: int,
    },
    {
      moves: obj({ steps: int, by: strings }),
      files: strings,
      rewired: int,
      wiresBy: strings,
      opened: listOf(obj({ step: str, port: str, fail: bool })),
      oldValues: obj(
        {},
        {
          back: listOf(obj({ at: str, field: str, had: str, file: str }, { step: str })),
          ask: listOf(obj({ at: str, field: str, had: str, file: str }, { step: str })),
          unchecked: bool,
        },
      ),
    },
    'What the draft changes against its commit, and who changed each',
  ),
  draftLeft: obj({ dropped: bool }, {}, 'Whether the draft was dropped (it changed nothing)'),
  startChoices: obj(
    {
      samples: listOf(obj({ key: str, name: str, description: str })),
      playbooks: strings,
      awx: listOf(obj({ id: str, name: str, url: str })),
    },
    { closed: strings },
    'What a new flow may start from; `closed`: what the caller may not see (`playbooks` needs ro on the workspace, `awx` rw)',
  ),
  startAwx: obj({ templates: listOf(AWX_TEMPLATE) }, {}, 'The templates of an AWX'),
  started: obj(
    { revision: int, steps: int, notes: strings },
    {},
    'The draft, started from a sample, a playbook or a template',
  ),
  roleExpanded: obj(
    { revision: int, notes: strings },
    {},
    "The draft, with the step made the subflow of its role's tasks",
  ),
  roleOpened: obj({ path: str }, {}, "The role's folder in the repository (roles/<name>)"),
  secretProviderChoices: listOf(
    obj({ key: str, name: str, kind: str }, {}, 'A secret provider the workspace may use'),
  ),
  tested: okMessage,
  audit: obj(
    {
      entries: listOf(ref('AuditEntry')),
      refs: {
        type: 'object',
        description: 'What the page names by id: its name and page, while it exists',
        additionalProperties: obj({
          type: of('workspace', 'project', 'operation', 'run'),
          name: str,
          path: str,
        }),
      },
      people: { ...textMap, description: 'The names of the people on the page, by id' },
    },
    { next: { ...str, description: 'The cursor of the next page' } },
    'A page of the audit log, newest first',
  ),
  webhookKey: obj({ key: { ...str, description: 'Shown this once' } }, {}, 'The new webhook key'),
  devBundle: obj(
    {
      id: str,
      project: str,
      commit: str,
      size: int,
      createdBy: str,
      createdAt: time,
      expiresAt: time,
    },
    {},
    'A dev bundle taken: work not pushed, for check runs',
  ),
  draftCheck: obj(
    {
      id: str,
      project: str,
      commit: str,
      size: int,
      createdBy: str,
      createdAt: time,
      expiresAt: time,
      file: str,
      base: str,
    },
    {
      flowFile: {
        ...str,
        description:
          "A role's draft: the flow of one step that runs the role, which its check runs run in place of the operation's (also `file`)",
      },
    },
    "AFS-403: a flow's draft kept as a commit for a check run: `id` is what a launch names as `dev`, `base` the commit the draft began from",
  ),
  serverDefault: obj(
    { image: str, configured: str },
    {
      environment: obj({ id: str, name: str, workspace: str }, { workspaceKey: str }),
      why: str,
    },
    "The server's default image, and the environment picked for it",
  ),
  collections: listOf(
    obj({ name: str, version: str }, { description: str, requiresAnsible: str }, 'A collection'),
  ),
  environmentCatalog: obj(
    { state: of('ready', 'loading', 'error') },
    { image: str, error: str, collections: listOf(obj({ name: str, version: str })) },
    "The collections whose plugin docs were read from an environment's image",
  ),
  collectionDocs: open(
    obj({}, {}, "A collection's plugin docs, as the designer's catalog reads them"),
  ),
  signInMethods: obj(
    { local: of('all', 'admins'), providers: listOf(obj({ key: str, name: str })) },
    {},
    'How people may sign in',
  ),
  localSignIn: obj({ local: of('all', 'admins') }, {}, 'Who may sign in with a password'),
  oidcTest: obj(
    { ok: bool },
    { message: str, issuer: str, authorizationEndpoint: str, userinfo: bool, pkce: bool },
    'Whether the provider answers as one should',
  ),
  ldapTest: obj(
    { ok: bool, message: str },
    {
      person: obj(
        { dn: str, disabled: bool, groups: strings, mapped: strings },
        { login: str, name: str, email: str },
      ),
    },
    'Whether the directory answers, and with a login, the entry found',
  ),
  ldapSync: obj(
    { checked: int, disabled: int, message: str },
    {},
    'The people of the directory checked',
  ),
  // AFS-330: the queue view, and what a configuration's targets are chosen from.
  queue: obj(
    {
      runs: listOf(
        obj(
          {
            run: ref('Run'),
            targets: listOf({
              ...RUN_TARGET,
              required: ['reached'],
              properties: { ...(RUN_TARGET.properties as object), reached: bool },
            }),
            reached: int,
            reason: { ...str, description: 'Why it waits, in words' },
            waitingSince: time,
          },
          { mayStop: { ...bool, description: 'Whether you may stop it' } },
        ),
      ),
    },
    {
      more: { ...int, description: 'How many more wait: the oldest 500 are listed' },
      workers: { ...listOf(TARGET_WORKER), description: 'For administrators' },
    },
    'The queued runs you may see, oldest first',
  ),
  workerTargets: obj(
    {
      workers: listOf(TARGET_WORKER),
      tags: listOf(obj({ tag: str, workers: int, online: int })),
      defaultTags: strings,
    },
    { lastResort: obj({ target: RUN_TARGET, label: str }) },
    "The workers that may run the workspace's jobs, the tags in use, the defaults",
  ),
  certificateHistory: listOf(
    obj(
      { at: time, action: str, by: str },
      { subject: str, fingerprint: str, notAfter: time },
      'A change of the certificate',
    ),
  ),
} satisfies Record<string, JsonSchema>;
