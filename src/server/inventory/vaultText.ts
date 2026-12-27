// AFS-520: what is a whole vaulted value. No server code, so the pages tell it the same way.
const VAULTED = /^\$ANSIBLE_VAULT;1\.[12];AES256(;[\w.-]+)?\r?\n[0-9a-f]+(\r?\n[0-9a-f]+)*\s*$/;

/** The text `ansible-vault encrypt_string` makes, header and body, and nothing else. */
export const isVaultText = (value: unknown): value is string =>
  typeof value === 'string' && VAULTED.test(value);
