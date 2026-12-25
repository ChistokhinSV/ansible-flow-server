// AFS-488: what looks like a secret in an inventory: the designer's names, and those it does not
// know (Ansible's own `ansible_ssh_pass`, SNMP communities, …). No server code here: the web pages
// use it too.
import { secretName } from '@ansible-flow/core/inventory/edit';

export const NAME_MASK = '(hidden: the name looks like a secret)';
export const VAULT_MASK = '(vaulted)';
export const VALUE_MASK = '(hidden: a value in it looks like a secret)';

const PARTS = new Set([
  'pass',
  'passes',
  'passphrase',
  'passphrases',
  'passcode',
  'pwd',
  'pw',
  'psk',
  'authorization',
  'bearer',
]);
/** Words that only end like a password. */
const NOT_PASS = new Set(['bypass', 'compass', 'encompass', 'surpass', 'trespass', 'underpass']);

/** Whether a variable of this name holds a secret, as far as a name says. */
export function secretLooking(name: string): boolean {
  if (secretName(name)) return true;
  const parts = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  return parts.some(
    (p, i) =>
      PARTS.has(p) ||
      // Not `creds`, a map whose own names say; nor `afs_credential`, which names one kept here.
      (/^(cred|credentials)$/.test(p) && i === parts.length - 1) ||
      (p.endsWith('pass') && !NOT_PASS.has(p)) ||
      // SNMP's, not BGP's.
      (/^communit(y|ies)$/.test(p) && !parts.includes('bgp')),
  );
}

/** `{name: password, value: …}`: the name in it that says its `value` is a secret. */
export const namedSecret = (map: object): string | undefined =>
  Object.entries(map).find(
    ([k, v]) => /^(name|key|var|variable)$/i.test(k) && typeof v === 'string' && secretLooking(v),
  )?.[1];

/** Narrower, for a name found inside a text: `StrictHostKeyChecking=no` is not a secret. */
const namesSecret = (name: string) =>
  /passw|passphrase|secret|token|(^|[_-])(pass|pwd|psk)$|(api|private|access|auth|encryption|shared)[_-]?key$/i.test(
    name,
  );

/** A pair of a name and its value, written as text. */
const PAIR =
  /\b(?:name|key|var|variable)["']?\s*[:=]\s*["']?([\w.-]+)["']?\s*,[^{}]{0,300}?\bvalue["']?\s*[:=]\s*(?=[^\s,}])/gi;

/** A secret written inside a text whose own name says nothing: its mask, or undefined. */
export function secretInText(text: string): string | undefined {
  if (text.includes('$ANSIBLE_VAULT') || /^\s*[0-9a-f]{20,}\s*$/im.test(text)) return VAULT_MASK;
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY/.test(text)) return VALUE_MASK;
  // A URL's user:password@.
  if (/\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]*:[^\s/@]+@/i.test(text)) return VALUE_MASK;
  if (/\bauthorization["']?\s*[:=]\s*["']?(bearer|basic|digest|token|apikey)\s+\S/i.test(text))
    return VALUE_MASK;
  // -u user:password; a URL there is none.
  if (
    /\bcurl\b[^|;&\n]{0,500}?\s(-u\s*|--(proxy-)?user[ =]\s*)["']?[^\s:"'-][^\s:"']*:(?!\/\/)\S/.test(
      text,
    )
  )
    return VALUE_MASK;
  if (/\bmysql\w*\b[^|;&\n]{0,500}?\s-p[^\s]/.test(text)) return VALUE_MASK;
  if (/\bsshpass\s+(-\S+\s+)*-p\s*\S/.test(text)) return VALUE_MASK;
  for (const [, name = ''] of text.matchAll(/(?:^|\s)--?([\w-]+)[ =]+(?=[^\s-])/g))
    if (namesSecret(name)) return VALUE_MASK;
  // name=value or name: value; not a comparison.
  for (const [, name = ''] of text.matchAll(/([\w.-]+)\s*(?::|=(?!=))\s*(?=[^\s=])/g))
    if (namesSecret(name)) return VALUE_MASK;
  // A dictionary written as text.
  for (const [, name = ''] of text.matchAll(/["']([\w.-]+)["']\s*:/g))
    if (secretLooking(name)) return VALUE_MASK;
  for (const [, name = ''] of text.matchAll(PAIR)) if (secretLooking(name)) return VALUE_MASK;
  return undefined;
}

/** A line of a comment or a script: any secret-looking name given a value counts. */
export function secretInLine(line: string): boolean {
  if (secretInText(line)) return true;
  // In prose: `root password is: …`, `the enable secret of the core switches: …`.
  if (
    /\b(password|passwd|passphrase|secret|token)(\s+(is|was|now|for|of|on)\b[^:=]{0,60})?\s*[:=]\s*\S/i.test(
      line,
    )
  )
    return true;
  for (const [, name = ''] of line.matchAll(/([\w.-]+)["']?\]?\s*(?::|=(?!=))\s*(?=[^\s=])/g))
    if (secretLooking(name)) return true;
  return false;
}
