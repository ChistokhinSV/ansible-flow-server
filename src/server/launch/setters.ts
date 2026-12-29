// R6T2-1: what gives a device a variable that the code does not name as one. Lists of the ways to
// set a variable have been too short time and again, so a module nothing is known of counts as one
// that can: any module may answer with `ansible_facts`, and each of those is a variable then, over
// the inventory's own. It counts only where a value of the run goes into it: what it makes of
// anything else is the device's own, as a fact is.
import posix from 'node:path/posix';
import type { Reader } from './wrapped';

/** A task by its module, with every text it is given. */
export interface ModuleTask {
  module: string;
  texts: string[];
}

/** What a run can set besides the names its code has. */
export interface OpenNames {
  /** A module of the repository that answers with facts: any variable, in words. */
  any?: string;
  /** A module that cannot be read here: only variables the inventory leaves out. */
  missing?: string;
  /** Whether the inventory gives every device of the run this variable. */
  covers: (name: string) => boolean;
}

/** Collections everybody can read: their modules keep to facts of their own names. */
const PUBLIC =
  /^(amazon|ansible|arista|awx|azure|brocade|check_?point|chocolatey|cisco|ciscodevnet|cloud|cloudscale_ch|commscope|community|containers|cyberark|dellemc|dellos\w*|devsec|extreme|f5networks|f5_?devcentral|fortinet|frr|gluster|google|grafana|hashicorp|hetzner|hitachivantage|hpe|ibm|ieisystem|infinidat|infoblox|inspur|junipernetworks|kaytus|kubernetes|kubevirt|lowlydba|mellanox|microsoft|netapp|netapp_eseries|netbox|ngine_io|nokia|nvidia|openstack|openvswitch|ovirt|oxlorg|paloaltonetworks|pfsensible|prometheus|purestorage|redhat|sensu|servicenow|sophos|splunk|t_systems_mms|telekom_mms|theforeman|vmware|vultr|vyos|wti|zabbix)\./;

/** Keywords of a task: any other key is its module. */
const KEYWORD =
  /^(name|action|local_action|any_errors_fatal|args|async|become(_\w+)?|changed_when|check_mode|collections|connection|debugger|delay|delegate_facts|delegate_to|diff|environment|failed_when|ignore_errors|ignore_unreachable|listen|loop|loop_control|module_defaults|no_log|notify|poll|port|register|remote_user|retries|run_once|tags|throttle|timeout|until|vars|when|with_\w+|block|rescue|always)$/;

/** The modules a task names, one as a rule. */
export function modulesOf(task: Record<string, unknown>): string[] {
  const out = Object.keys(task).filter((k) => !KEYWORD.test(k));
  for (const given of [task.action, task.local_action]) {
    const line =
      given && typeof given === 'object' ? (given as { module?: unknown }).module : given;
    if (typeof line === 'string') out.push(line.trim().split(/\s/)[0] ?? '');
  }
  return out.filter((m) => m && !m.startsWith('ansible.builtin.'));
}

/** The names a parameter of a module gives a variable: `set_fact` of `ansible.utils.cli_parse`. */
export function namedVariables(value: unknown): string[] {
  if (typeof value === 'string')
    return [...value.matchAll(/(?:^|\s)set_fact=(['"]?)([^\s'"=]+)\1(?=\s|$)/g)].map(
      (m) => m[2] ?? '',
    );
  if (Array.isArray(value)) return value.flatMap(namedVariables);
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, v]) =>
    k === 'set_fact' && typeof v === 'string' && !/[=\s]/.test(v.replace(/\{\{.*\}\}/s, ''))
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
): Promise<Omit<OpenNames, 'covers'>> {
  const out: Omit<OpenNames, 'covers'> = {};
  const stem = (f: string) => posix.basename(f).replace(/\.\w+$/, '');
  const facts = async (f: string) => {
    const text = await read(f);
    return typeof text === 'string' ? { text, says: /ansible_facts/.test(text) } : { says: true };
  };
  const answers = new Map<string, Promise<string | undefined>>();
  /** The file of the repository that can answer with facts; empty: none of its files does. */
  const own = async (name: string) => {
    const found = files.filter((f) => stem(f) === name && !NO_CODE.test(f));
    for (const f of found) {
      const { text, says } = await facts(f);
      if (says) return f;
      // The code its modules share.
      for (const shared of files)
        if (
          /(^|\/)module_utils\//.test(shared) &&
          text?.includes('module_utils') &&
          text.includes(stem(shared)) &&
          !NO_CODE.test(shared) &&
          (await facts(shared)).says
        )
          return f;
    }
    return found.length ? '' : undefined;
  };
  for (const { module, texts } of tasks) {
    if (out.any) break;
    const name = module.split('.').at(-1) ?? '';
    if (!answers.has(name)) answers.set(name, own(name));
    const file = await answers.get(name);
    // It gives the variables of a file, by default all of them.
    const any = !!file || /(^|\.)load_vars$/.test(module);
    const missing = file === undefined && /\..+\./.test(module) && !PUBLIC.test(module);
    if (!any && !missing) continue;
    const from = await by(texts);
    if (!from) continue;
    const why = `which the module ${module} can set from ${from}`;
    if (any) out.any = why;
    else out.missing ??= why;
  }
  return out;
}

/** Names Ansible itself gives, over everything a run sets, and the words of a template. */
const NOT_SET =
  /^(inventory_(hostname(_short)?|dir|file)|group_names|groups|hostvars|vars|playbook_dir|role_(path|name)|play_hosts|ansible_(version|play_\w+|role_name|(parent_|dependent_)?role_(names|paths)|check_mode|diff_mode|run_tags|skip_tags|forks|limit|loop|verbosity|config_file|search_path|inventory_sources)|omit|loop|lookup|query|range|dict|namespace|now|undef|and|or|not|is|in|if|elif|else|endif|for|endfor|recursive|set|endset|do|with|endwith|[Tt]rue|[Ff]alse|[Nn]one)$/;

/** How a run can set this name, which nothing in its code gives a value to. */
export function opened(name: string, open: OpenNames | undefined, set: boolean) {
  if (!open || NOT_SET.test(name)) return undefined;
  if (open.any) return open.any;
  // What is named as a fact is the device's own.
  if (!open.missing || set || /^ansible_/.test(name) || open.covers(name)) return undefined;
  return open.missing;
}
