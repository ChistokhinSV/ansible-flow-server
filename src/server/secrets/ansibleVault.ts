// AFS-520: text encrypted as `ansible-vault encrypt_string` does it (format 1.1, or 1.2 with a
// vault id). Only this way round: the server has no code that decrypts one, so no answer can show
// what a vaulted value holds. Ansible decrypts it in the run's container.
import { createCipheriv, createHmac, pbkdf2, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(pbkdf2);
/** Ansible's own numbers (parsing/vault, VaultAES256): another one could not be decrypted. */
const ITERATIONS = 10_000;
const LINE = 80;

/**
 * The password as Ansible has it: a run gives it through a script, whose output Ansible takes
 * without the line ends around it, and with every space.
 */
export const vaultPasswordOf = (password: string): string =>
  password.replace(/^[\r\n]+|[\r\n]+$/g, '');

/** `text` encrypted with `password`; `salt` is given by tests only. */
export async function encryptVault(
  text: string,
  password: string,
  vaultId?: string,
  salt: Buffer = randomBytes(32),
): Promise<string> {
  const keys = await derive(vaultPasswordOf(password), salt, ITERATIONS, 80, 'sha256');
  const cipher = createCipheriv('aes-256-ctr', keys.subarray(0, 32), keys.subarray(64, 80));
  // Ansible pads to the block although CTR needs none, and takes the padding off again.
  const plain = Buffer.from(text, 'utf8');
  const pad = 16 - (plain.length % 16);
  const sealed = Buffer.concat([
    cipher.update(Buffer.concat([plain, Buffer.alloc(pad, pad)])),
    cipher.final(),
  ]);
  const hmac = createHmac('sha256', keys.subarray(32, 64)).update(sealed).digest();
  const body = Buffer.from([salt, hmac, sealed].map((b) => b.toString('hex')).join('\n')).toString(
    'hex',
  );
  // Ansible names the id only when it is not its default one.
  const header =
    vaultId && vaultId !== 'default'
      ? `$ANSIBLE_VAULT;1.2;AES256;${vaultId}`
      : '$ANSIBLE_VAULT;1.1;AES256';
  return [header, ...(body.match(new RegExp(`.{1,${LINE}}`, 'g')) ?? [])].join('\n');
}
