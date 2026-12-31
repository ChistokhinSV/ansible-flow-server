// AFS-573: what gives a device a variable that the code does not name as one. Lists of the ways to
// set a variable have been too short time and again, so a module nothing is known of counts as one
// that can: any module may answer with `ansible_facts`, and each of those is a variable then, over
// the inventory's own. It counts only where a value of the run goes into it: what it makes of
// anything else is the device's own, as a fact is.
import posix from 'node:path/posix';
import { factNames } from './factNames';
import type { Reader } from './wrapped';

/** A task by its module, with every text it is given; without a name: one that sets no variable. */
export interface ModuleTask {
  module: string;
  texts: string[];
  /** AFS-591: it writes no file of its choice on the device. */
  harmless?: true;
}

/** What a run can set besides the names its code has. */
export interface OpenNames {
  /** A module that can answer with facts of any name: any variable, in words. */
  any?: string;
  /** AFS-573: the facts whose names the code of a module of the repository has. */
  names?: ReadonlyMap<string, string>;
  /** A module that cannot be read here: only variables the inventory leaves out. */
  missing?: string;
  /** AFS-591: a published module nobody read here: only variables no device of the run has. */
  unread?: string;
  /** AFS-582: the facts modules of Ansible itself give in this run, over the inventory's own. */
  facts?: ReadonlySet<string>;
  /** Whether the inventory gives every device of the run this variable. */
  covers: (name: string) => boolean;
  /** Whether the inventory gives any device this variable. */
  has: (name: string) => boolean;
}

/**
 * AFS-582: the modules of Ansible itself that answer with facts of names without `ansible_`: those
 * are variables of that very name, over the inventory's own.
 */
const FACTS_OF: Record<string, readonly string[]> = {
  getent: [
    'ahosts',
    'ahostsv4',
    'ahostsv6',
    'aliases',
    'ethers',
    'group',
    'gshadow',
    'hosts',
    'initgroups',
    'netgroup',
    'networks',
    'passwd',
    'protocols',
    'rpc',
    'services',
    'shadow',
    'subgid',
    'subuid',
  ].map((database) => `getent_${database}`),
  service_facts: ['services'],
  package_facts: ['packages'],
  mount_facts: ['mount_points', 'aggregate_mounts'],
  // AFS-591: of community.general, also by the names Ansible still takes for it.
  deploy_helper: ['deploy_helper'],
};
/** Their names, and those of the fact tools that `setup` asks on a device. */
const BARE_FACT =
  /^(getent_\w+|services|packages|mount_points|aggregate_mounts|(facter|ohai)_\w+)$/;
const OWN_PREFIX = /^ansible\.(builtin|legacy)\./;
/** What a module of Ansible itself gives besides `ansible_` facts, by any way to write its name. */
const factsOf = (module: string): readonly string[] => {
  const name = module.replace(OWN_PREFIX, '').replace(/^community\.general\./, '');
  return Object.hasOwn(FACTS_OF, name) ? (FACTS_OF[name] ?? []) : [];
};
/**
 * AFS-591: the modules of Ansible itself (ansible-core 2.15 to 2.20). Any other `ansible.builtin.`
 * name leads to a collection.
 */
const BUILTIN = new Set(
  'add_host apt apt_key apt_repository assemble assert async_status blockinfile command copy cron deb822_repository debconf debug dnf dnf5 dpkg_selections expect fail fetch file find gather_facts get_url getent git group group_by hostname import_playbook import_role import_tasks include include_role include_tasks include_vars iptables known_hosts lineinfile meta mount_facts package package_facts pause ping pip raw reboot replace rpm_key script service service_facts set_fact set_stats setup shell slurp stat subversion systemd systemd_service sysvinit tempfile template unarchive uri user validate_argument_spec wait_for wait_for_connection yum yum_repository'.split(
    ' ',
  ),
);
const PACKAGES =
  'apk apt apt_rpm dnf dnf5 homebrew installp macports nix openbsd_pkg opkg pacman pkg5 pkgin pkgng portage slackpkg sorcery svr4pkg swdepot swupd urpmi xbps yum zypper'.split(
    ' ',
  );
/**
 * AFS-591: the modules that these run on the device, also when they are named in full: one of the
 * repository by that name stands in for Ansible's own there.
 */
const RUNS: Record<string, readonly string[]> = {
  assemble: ['assemble', 'copy', 'file', 'stat'],
  async_status: ['async_status'],
  command: ['command'],
  copy: ['copy', 'file', 'stat'],
  dnf: ['dnf', 'dnf4', 'dnf5', 'setup'],
  fetch: ['slurp', 'stat'],
  gather_facts: ['setup'],
  package: [...PACKAGES, 'setup'],
  reboot: ['command', 'find', 'setup'],
  service: ['service', 'systemd', 'sysvinit', 'openwrt_init', 'setup'],
  shell: ['command'],
  template: ['copy', 'file', 'stat'],
  unarchive: ['unarchive', 'copy', 'stat'],
  uri: ['uri', 'copy', 'stat'],
  wait_for_connection: ['ping'],
};
/** Modules that answer with no facts of their own, whatever collection has them. */
const PLAIN = new Set([...BUILTIN, ...PACKAGES, 'dnf4', 'openwrt_init']);
/** A module whose name only the run knows. */
const UNKNOWN = '{{';
/** The module that `use` of `package` and `service` names, and the variable that does. */
const usedBy = (args: unknown): string | undefined => {
  if (typeof args === 'string') return /(?:^|\s)use=(['"]?)([^\s'"]+)\1/.exec(args)?.[2];
  const use = (args as { use?: unknown } | null | undefined)?.use;
  return typeof use === 'string' ? use.trim() : undefined;
};

/** The id of a job as the task that began it gave it. */
const JOB = /^\s*\{\{\s*([A-Za-z_]\w*)(?:\.\w+|\[\d+\])*\.ansible_job_id\s*\}\}\s*$/;

/** The modules that run for one a task names, but for those of Ansible that set no variable. */
export function ranBy(module: string, args: readonly unknown[]): string[] {
  const name = module.replace(OWN_PREFIX, '');
  if (name === module && module.includes('.')) return [module];
  if (!BUILTIN.has(name)) return [name];
  const runs = Object.hasOwn(RUNS, name) ? (RUNS[name] ?? []) : [];
  const use = /^(package|service)$/.test(name) ? args.map(usedBy).find((u) => u) : undefined;
  return [
    // Named in full, it is Ansible's own, whatever the repository has.
    ...(module.startsWith('ansible.builtin.') && !factsOf(name).length ? [] : [module]),
    ...(use && use !== 'auto'
      ? [use.includes('{') ? UNKNOWN : /\./.test(use) ? use : `ansible.legacy.${use}`]
      : runs.map((n) => `ansible.legacy.${n}`)),
  ];
}

/** Modules of Ansible that write no file a task names or fills. */
const NO_FILES =
  /^(add_host|assert|async_status|debug|fail|file|find|gather_facts|getent|group|group_by|hostname|import_\w+|include\w*|meta|mount_facts|package(_facts)?|pause|ping|reboot|service(_facts)?|set_fact|set_stats|setup|slurp|stat|systemd(_service)?|sysvinit|user|validate_argument_spec|wait_for(_connection)?)$/;
/** AFS-591: whether nothing it is given lands in a file of its choice on the device. */
export const harmless = (module: string): boolean => {
  const name = module.replace(OWN_PREFIX, '');
  return name === module && module.includes('.')
    ? PUBLIC.test(module) &&
        !/^(ansible\.(posix|windows)|community|containers|cloud)\./.test(module)
    : NO_FILES.test(name);
};

/** Collections everybody can read: their modules keep to facts of their own names. */
const PUBLIC =
  /^(amazon|ansible|arista|awx|azure|brocade|check_?point|chocolatey|cisco|ciscodevnet|cloud|cloudscale_ch|commscope|community|containers|cyberark|dellemc|dellos\w*|devsec|extreme|f5networks|f5_?devcentral|fortinet|frr|gluster|google|grafana|hashicorp|hetzner|hitachivantage|hpe|ibm|ieisystem|infinidat|infoblox|inspur|junipernetworks|kaytus|kubernetes|kubevirt|lowlydba|mellanox|microsoft|netapp|netapp_eseries|netbox|ngine_io|nokia|nvidia|openstack|openvswitch|ovirt|oxlorg|paloaltonetworks|pfsensible|prometheus|purestorage|redhat|sensu|servicenow|sophos|splunk|t_systems_mms|telekom_mms|theforeman|vmware|vultr|vyos|wti|zabbix)\./;

/** AFS-591: collections whose code was read for this: no module there sets what is not named here. */
const READ = /^(ansible\.(netcommon|utils)|cisco\.ios)\./;

/** Files of those collections, kept in the repository. */
const IN_PUBLIC = new RegExp(
  `(^|/)ansible_collections/${PUBLIC.source.slice(1).replace(/\\\.$/, '')}/`,
);

/** Keywords of a task: any other key is its module. */
const KEYWORD =
  /^(name|action|local_action|any_errors_fatal|args|async|become(_\w+)?|changed_when|check_mode|collections|connection|debugger|delay|delegate_facts|delegate_to|diff|environment|failed_when|ignore_errors|ignore_unreachable|listen|loop|loop_control|module_defaults|no_log|notify|poll|port|register|remote_user|retries|run_once|tags|throttle|timeout|until|vars|when|with_\w+|block|rescue|always)$/;

/** The modules a task names, one as a rule. */
export function modulesOf(task: Record<string, unknown>): string[] {
  return namedIn(task).flatMap((m) =>
    ranBy(m, [task[m], task.args, task.action, task.local_action]),
  );
}

/** The modules a task names, as it names them. */
export function namedIn(task: Record<string, unknown>): string[] {
  const out = Object.keys(task).filter((k) => !KEYWORD.test(k));
  for (const given of [task.action, task.local_action]) {
    const line =
      given && typeof given === 'object' ? (given as { module?: unknown }).module : given;
    if (typeof line === 'string') out.push(line.trim().split(/\s/)[0] ?? '');
  }
  return out.filter(Boolean);
}

/** The variable a path of `ansible.utils.update_fact` begins with: `net` of `net['addr'].v4`. */
const rootOf = (path: string) =>
  /^\s*[^\s.[]*\{\{/.test(path) ? path : (/^\s*(\w+)/.exec(path)?.[1] ?? path);

/**
 * The names a parameter of a module gives a variable: `set_fact` of `ansible.utils.cli_parse`, and
 * AFS-591: each `path` in the `updates` of `ansible.utils.update_fact`.
 */
export function namedVariables(value: unknown): string[] {
  if (typeof value === 'string')
    return [...value.matchAll(/(?:^|\s)set_fact=(['"]?)([^\s'"=]+)\1(?=\s|$)/g)].map(
      (m) => m[2] ?? '',
    );
  if (Array.isArray(value)) return value.flatMap(namedVariables);
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, v]) =>
    k === 'updates' && typeof v === 'string' && v.trim().startsWith('{{')
      ? [v]
      : k === 'updates' && Array.isArray(v) && v.some((u) => (u as { path?: unknown } | null)?.path)
        ? v.flatMap((u) => {
            const path = (u as { path?: unknown } | null)?.path;
            return typeof path === 'string' ? [rootOf(path)] : [];
          })
        : k === 'set_fact' && typeof v === 'string' && !/[=\s]/.test(v.replace(/\{\{.*\}\}/s, ''))
          ? [v]
          : namedVariables(v),
  );
}

/** What is no module or part of one, whatever its name. */
const NO_CODE = /\.(ya?ml|json|md|rst|txt|j2|jinja2?|html?|css|ini|cfg|conf|toml|csv|pyc)$/i;

/** What the modules of these tasks can set besides what the code names; `by`: the input in one. */
export async function openNames(
  tasks: readonly ModuleTask[],
  by: (texts: string[]) => Promise<string | undefined>,
  read: Reader,
  files: readonly string[],
  /** Whether only a step's result can have this name: no input, and nothing the code sets. */
  kept: (name: string) => boolean = () => false,
): Promise<Omit<OpenNames, 'covers' | 'has'>> {
  const names = new Map<string, string>();
  const built = new Set<string>();
  const out: Omit<OpenNames, 'covers' | 'has'> = { names, facts: built };
  const stem = (f: string) => posix.basename(f).replace(/\.\w+$/, '');
  /** The facts a file can answer with: a name each, undefined: any. */
  const facts = async (f: string) => {
    const text = await read(f);
    if (typeof text !== 'string') return { says: true };
    return { text, says: /ansible_facts|exit_json\s*\(\s*\*\*/.test(text), names: factNames(text) };
  };
  type Own = { names?: string[]; public: boolean };
  const answers = new Map<string, Promise<Own | undefined>>();
  /** What the module of the repository can answer with; undefined: it has none of that name. */
  const own = async (name: string): Promise<Own | undefined> => {
    const found = files.filter((f) => stem(f) === name && !NO_CODE.test(f));
    if (!found.length) return undefined;
    const all = new Set<string>();
    let published = true;
    let any = false;
    const take = async (f: string) => {
      const { text, says, names: given } = await facts(f);
      if (says && !given?.length) any ||= !given;
      for (const n of (says && given) || []) all.add(n);
      if (says && (!given || given.length)) published &&= IN_PUBLIC.test(f);
      return text;
    };
    for (const f of found) {
      const text = await take(f);
      if (!text?.includes('module_utils')) continue;
      // The code its modules share.
      for (const shared of files)
        if (/(^|\/)module_utils\//.test(shared) && !NO_CODE.test(shared))
          if (text.includes(stem(shared))) await take(shared);
    }
    return { ...(any ? {} : { names: [...all] }), public: published };
  };
  let anywhere: Promise<string | undefined> | undefined;
  let written: Promise<string | undefined> | undefined;
  for (const { module } of tasks) for (const n of factsOf(module)) built.add(n);
  for (const { module, texts } of tasks) {
    if (out.any) break;
    if (!module) continue;
    const name = module.split('.').at(-1) ?? '';
    const mine = factsOf(module);
    // A module of the repository stands in for Ansible's own, but for one named in full.
    if (!answers.has(name)) answers.set(name, own(name));
    const found = module.startsWith('ansible.builtin.') ? undefined : await answers.get(name);
    const code: Own | undefined =
      found ?? (mine.length ? { names: [...mine], public: false } : undefined);
    // It gives the variables of a file, by default all of them.
    const loads = /(^|\.)load_vars$/.test(module);
    // AFS-591: it answers with what a file of the device says, but for a job the run began: that
    // file has a name nobody knows before, and what its module answered in it.
    const job = name === 'async_status' && !texts.some((t) => kept(JOB.exec(t)?.[1] ?? ''));
    const any = loads || job || module === UNKNOWN || (code && !code.names);
    const missing = !code && /\..+\./.test(module) && !PUBLIC.test(module);
    const unread = !code && !missing && !PLAIN.has(name) && !READ.test(module);
    if (!any && !missing && !unread && !code?.names?.length) continue;
    const from = await by(texts);
    const said = module === UNKNOWN ? 'its `use` names' : module;
    let why = `which the module ${said} can set from ${from}`;
    if (!from && job) {
      written ??= by(tasks.filter((t) => !t.harmless).flatMap((t) => t.texts));
      const input = await written;
      if (!input) continue;
      why = `which the module ${said} can set after a step that writes ${input}`;
    } else if (!from) {
      // AFS-573: what it reads on the device, a step may have written there with an input.
      if (!code || code.public || loads) continue;
      anywhere ??= by(tasks.flatMap((t) => t.texts));
      const input = await anywhere;
      if (!input) continue;
      why = `which the module ${said} can set after a step that gets ${input}`;
    }
    if (any) out.any = why;
    else if (missing) out.missing ??= why;
    else if (unread) out.unread ??= why;
    for (const n of code?.names ?? []) if (!names.has(n)) names.set(n, why);
  }
  return out;
}

/** Gathered facts a step writes: files of the device, its environment, its name. */
const WRITTEN = /^ansible_(local|env|hostname|nodename|fqdn|domain)$/;
/** Facts of what a device is, which no step writes. */
const OF_DEVICE =
  /^ansible_(system|architecture|machine|kernel\w*|pkg_mgr|service_mgr|python\w*|virtualization_\w+|network_os)$/;
/** Variables of a connection: undefined where nobody sets them, and no facts. */
const CONNECTING =
  /^ansible_(connection|become\w*|(\w+_)?(user|pass(word)?|port|host|timeout|private_key_file|executable|transport|scheme|args|path|proxy\w*|control_path\w*|validate_certs|pipelining))$/;

/**
 * AFS-573: a fact that a step of the run can have written on the device before it was gathered, by
 * its name. `own`: only what is surely written there (its fact files, environment and name).
 * `given`: the inventory has a variable of that name, which is no fact unless it is one of those.
 */
export function writtenFact(name: string, own: boolean, given: boolean): boolean {
  if (WRITTEN.test(name)) return true;
  if (own || given || name === 'ansible_facts') return false;
  if (BARE_FACT.test(name)) return true;
  if (!/^ansible_\w/.test(name)) return false;
  return !NOT_SET.test(name) && !OF_DEVICE.test(name) && !CONNECTING.test(name);
}
/** The same for a name in `ansible_facts`, where all but `ansible_local` lose their prefix. */
export const inFacts = (name: string) => (name.startsWith('ansible_') ? name : `ansible_${name}`);
/** Whether a name put together when it runs can be a fact that a step writes. */
export const canBeFact = (name: RegExp) =>
  [
    'ansible_facts',
    'ansible_local',
    'ansible_env',
    'ansible_hostname',
    'ansible_fqdn',
    'getent_ahosts',
    'getent_hosts',
  ].some((n) => name.test(n));

/** Names Ansible itself gives, over everything a run sets, and the words of a template. */
const NOT_SET =
  /^(inventory_(hostname(_short)?|dir|file)|group_names|groups|hostvars|vars|playbook_dir|role_(path|name)|play_hosts|ansible_(version|play_\w+|role_name|(parent_|dependent_)?role_(names|paths)|check_mode|diff_mode|run_tags|skip_tags|forks|limit|loop|verbosity|config_file|search_path|inventory_sources)|omit|loop|lookup|query|range|dict|namespace|now|undef|and|or|not|is|in|if|elif|else|endif|for|endfor|recursive|set|endset|do|with|endwith|[Tt]rue|[Ff]alse|[Nn]one)$/;

/** How a run can set this name, which nothing in its code gives a value to. */
export function opened(name: string, open: OpenNames | undefined, set: boolean) {
  if (!open || NOT_SET.test(name)) return undefined;
  const named = open.any ?? open.names?.get(name);
  if (named) return named;
  // What is named as a fact is the device's own.
  if (set || /^ansible_/.test(name)) return undefined;
  if (open.missing && !open.covers(name)) return open.missing;
  return open.unread && !open.has(name) ? open.unread : undefined;
}
