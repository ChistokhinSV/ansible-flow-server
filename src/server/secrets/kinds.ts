// The kinds of credentials and what each holds: fields anyone with access may see, and fields
// that are secret. Values only, no server code, so the pages read the same list (AFS-63).

export const KINDS = [
  'ssh_key',
  'login',
  'become',
  'vault',
  'git_token',
  'registry',
  'env',
  'awx',
  'netbox',
  'zabbix',
] as const;
export type CredentialKind = (typeof KINDS)[number];

/** What each kind holds: fields anyone with access may see, and fields that are secret. */
export const SPEC: Record<
  CredentialKind,
  { fields: string[]; secret: string[]; required: string[] }
> = {
  // A private key to sign in to machines (or a git host) over SSH.
  ssh_key: { fields: ['username'], secret: ['privateKey', 'passphrase'], required: ['privateKey'] },
  // A login and its password, for machines and for a git host over HTTPS.
  login: { fields: ['username'], secret: ['password'], required: ['username', 'password'] },
  // The password to become another user on a machine (sudo and the like).
  become: { fields: ['method', 'username'], secret: ['password'], required: ['password'] },
  // The password of an Ansible vault.
  vault: { fields: ['vaultId'], secret: ['password'], required: ['password'] },
  // A token a git host gave out, used over HTTPS.
  git_token: { fields: ['username'], secret: ['token'], required: ['token'] },
  // The sign-in of a container registry.
  registry: {
    fields: ['host', 'username'],
    secret: ['password'],
    required: ['host', 'username', 'password'],
  },
  // Variables for a run's environment: the names are seen, the values are secret.
  env: { fields: [], secret: [], required: [] },
  // AFS-126: an AWX (or Automation Controller) address and a token, to import its templates.
  awx: { fields: ['url'], secret: ['token'], required: ['url', 'token'] },
  // AFS-176: a NetBox or Zabbix address and an API token, to tell it how a run from its link ended.
  netbox: { fields: ['address'], secret: ['token'], required: ['address', 'token'] },
  zabbix: { fields: ['address'], secret: ['token'], required: ['address', 'token'] },
};

/**
 * AFS-169: each kind's name, written one way on every page and in the server's messages: in
 * lower case, as it reads inside a sentence, but for the names SSH and AWX.
 */
export const KIND_NAME: Record<CredentialKind, string> = {
  ssh_key: 'SSH key',
  login: 'login and password',
  become: 'become password',
  vault: 'vault password',
  git_token: 'git token',
  registry: 'container registry',
  env: 'environment variables',
  awx: 'AWX token',
  netbox: 'NetBox token',
  zabbix: 'Zabbix token',
};

/** AFS-574: the field of a kind that says which server its secret is sent to. */
export const ADDRESS_FIELD: Partial<Record<CredentialKind, string>> = {
  registry: 'host',
  awx: 'url',
  netbox: 'address',
  zabbix: 'address',
};

/** The kinds a project's git source can sign in with over HTTPS. */
export const GIT_KINDS: CredentialKind[] = ['git_token', 'login'];

/** AFS-140: the become methods offered as choices; a collection's plugin is named in full. */
export const BECOME_METHODS = [
  'sudo',
  'su',
  'doas',
  'dzdo',
  'ksu',
  'machinectl',
  'pbrun',
  'pfexec',
  'pmrun',
  'runas',
  'sesu',
  'sudosu',
  'enable',
];

/**
 * AFS-153: a visible field's value as kept: a registry host typed as an address
 * (https://registry.example.net:5000/) is its host and port.
 */
export function fieldValue(name: string, value: string): string {
  const v = value.trim();
  return name === 'host' ? v.replace(/^https?:\/\//i, '').replace(/\/+$/, '') : v;
}

/**
 * AFS-140: what is wrong with a visible field's value, in words, or undefined. The pages check
 * with it before sending; the server checks with it again.
 */
export function fieldProblem(name: string, value: string): string | undefined {
  const v = fieldValue(name, value);
  if (!v) return undefined;
  switch (name) {
    case 'method':
      // A plugin's name, short (sudo) or in full (community.general.doas).
      return /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){0,2}$/.test(v)
        ? undefined
        : 'A become method is a name like sudo, su or doas.';
    case 'host':
      return /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:\d{1,5})?$/.test(v)
        ? undefined
        : 'A registry host is a name with a port if needed (registry.example.net:5000), without a path.';
    case 'url': {
      let url: URL | undefined;
      try {
        url = new URL(v);
      } catch {
        url = undefined;
      }
      return url && (url.protocol === 'https:' || url.protocol === 'http:') && url.hostname
        ? undefined
        : 'An AWX address starts with https:// or http:// (https://awx.example.net).';
    }
    case 'address': {
      let url: URL | undefined;
      try {
        url = new URL(v);
      } catch {
        url = undefined;
      }
      return url && (url.protocol === 'https:' || url.protocol === 'http:') && url.hostname
        ? undefined
        : 'An address starts with https:// or http:// (https://netbox.example.net).';
    }
    case 'vaultId':
      return /^[A-Za-z0-9_.-]{1,100}$/.test(v)
        ? undefined
        : 'A vault id is one word: letters, digits, dots, dashes and underscores.';
    default:
      return undefined;
  }
}

/**
 * The user name of an SSH key: it becomes a part of the ssh command git runs through a shell, where
 * these characters mean something. Other kinds' user names go into no command.
 */
export const sshUserProblem = (name: string): string | undefined =>
  /^-|[\s\p{C}"'`;|&<>(){}[\]*?]/u.test(name)
    ? 'The user name of an SSH key has no spaces, quotes or characters like ; & | < > ( ) * ?, and does not start with a dash. Give the plain name to sign in as, like git or deploy.'
    : undefined;

/** AFS-140: what is wrong with a private key's text, in words, or undefined. */
export const privateKeyProblem = (key: string): string | undefined =>
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]+-----END [A-Z0-9 ]*PRIVATE KEY-----/.test(key)
    ? undefined
    : 'This is not a private key. Paste the whole key, from -----BEGIN to the -----END line.';

/**
 * AFS-498: whether a private key's text says it is locked with a passphrase. OpenSSH's own form
 * names its cipher inside; the older PEM forms say it in a line of text.
 */
export function privateKeyLocked(key: string): boolean {
  if (/-----BEGIN ENCRYPTED PRIVATE KEY-----|^Proc-Type:\s*4,\s*ENCRYPTED/m.test(key)) return true;
  const body = /-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]+?)-----END/.exec(key)?.[1];
  if (!body) return false;
  try {
    const bytes = atob(body.replace(/\s+/g, ''));
    const magic = 'openssh-key-v1\0';
    if (!bytes.startsWith(magic)) return false;
    // The magic, then the cipher's name after its length (4 bytes, the largest first).
    const at = magic.length + 4;
    const length = bytes.charCodeAt(at - 1);
    return bytes.slice(at, at + length) !== 'none';
  } catch {
    return false;
  }
}

export const LOCKED_KEY =
  'This private key is locked with a passphrase, and without it nothing can sign in with the key. Give the passphrase too, or a key without one.';

/**
 * AFS-498: the variables a run sets itself, or that change which programs, code or files Ansible
 * and the server's helper take. A credential's variables come after the run's own, so one of these
 * would replace what the run needs. Ansible's other settings (ANSIBLE_TIMEOUT) are free to give.
 */
const RUN_VARIABLES = [
  /^(PATH|HOME|TMPDIR|ENV|BASH_ENV|IFS|SSH_AUTH_SOCK)$/,
  /^LD_/,
  /^AF[SD]_/,
  /^PYTHON(PATH|HOME|STARTUP|INSPECT|USERBASE|PLATLIBDIR|SAFEPATH|EXECUTABLE)$/,
  /^ANSIBLE_(CONFIG|HOME|LIBRARY|MODULE_UTILS|LOCAL_TEMP|CALLBACKS_ENABLED|VARS_ENABLED|STRATEGY|HOST_PATTERN_MISMATCH)$/,
  /^ANSIBLE_(ROLES_PATH|COLLECTIONS_PATHS?|VAULT_PASSWORD_FILE|VAULT_IDENTITY_LIST)$/,
  /^ANSIBLE_\w+_PLUGINS$/,
  /^ANSIBLE_INVENTORY(_ENABLED)?$/,
];

/**
 * AFS-574: names the docker and podman clients read for themselves, the programs they start read (ssh
 * for an engine reached over it, netavark), and what the loader, the C library and Go take at any
 * program's start. A credential's variable of such a name goes to the container only. No more than
 * these: they go by a file with one line for each, and a team's own SSH_PRIVATE_KEY has many.
 */
const CLIENT_READS = [
  /^_?(DOCKER|CONTAINERS?|PODMAN|NETAVARK|OTEL)_/i,
  /^(REGISTRY_AUTH_FILE|STORAGE_(DRIVER|OPTS|CONF))$/i,
  /^(HTTPS?|ALL|FTP|NO)_PROXY$/i,
  /^SSH_(AUTH_SOCK|ASKPASS|ASKPASS_REQUIRE|SK_PROVIDER|SK_HELPER|PKCS11_HELPER)$/i,
  /^(SSL_CERT_(FILE|DIR)|DBUS_SESSION_BUS_ADDRESS|NOTIFY_SOCKET|LISTEN_(FDS|PID|FDNAMES))$/i,
  /^(LD|DYLD|XDG)_/i,
  /^(BASH_ENV|GLIBC_TUNABLES|GCONV_PATH|HOSTALIASES|LOCALDOMAIN|RES_OPTIONS)$/i,
  /^GO(DEBUG|TRACEBACK|MAXPROCS|GC|MEMLIMIT|COVERDIR)$/i,
  /^(PATH|HOME|TMP|TEMP|TMPDIR|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|SYSTEMROOT|PATHEXT)$/i,
];
export const steersClient = (name: string): boolean => CLIENT_READS.some((r) => r.test(name));
/** Why a variable cannot be given to a run with this value, or undefined. */
export const envValueProblem = (name: string, value: string): string | undefined =>
  steersClient(name) && /[\r\n\0]/.test(value)
    ? `${name} has a value of more than one line. The container engine reads this name too, so a run can be given it only on one line: write the value on one line, or give the variable another name.`
    : undefined;
export const changesRun = (name: string): boolean => RUN_VARIABLES.some((r) => r.test(name));
export const envNameProblem = (name: string): string | undefined =>
  changesRun(name)
    ? `${name} cannot be given to a run: it changes how Ansible or the server starts and follows the run, so the run could fail or be reported wrongly. Set it in the execution environment image or in the project's ansible.cfg, or choose another name.`
    : undefined;
