# Credentials

[The guide](README.md)

Credentials hold the secrets that runs, Git mirrors and integrations sign in with. Administrators
and people with [**Manage**](people-and-sign-in.md) on the workspace manage them per workspace
under **Administration › Credentials**. Taking a secret from a [secret provider](secret-providers.md) stays
an administrator's: someone with Manage stores the secret on the server, and cannot change a
credential that reads from a provider (they can delete it).

Secrets are write-only — once saved, neither the pages nor the API ever return a secret value (to
change a stored secret, send the whole secret again). Each secret field can be **Stored here**
(encrypted with the server's master key) or fetched at run start from an external
[secret provider](secret-providers.md) (Vault, CyberArk or AWS Secrets Manager).

A kept secret stays with the server it was given for. When the address of a registry, AWX, NetBox or
Zabbix credential becomes another server (its scheme, host or port), the change has to carry the
secret again; the form asks for it. Another path on the same server does not. The same goes for a
secret provider, an OpenID Connect provider, a directory, a stream's headers and the mail server.

## Credential kinds

| Kind                | Visible fields       | Secret fields              | Used for                                                                                                        |
| ------------------- | -------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `ssh_key`           | `username`           | `privateKey`, `passphrase` | Target hosts over SSH, or SSH Git mirrors                                                                       |
| `login`             | `username`           | `password`                 | Target hosts, or HTTPS Git mirrors                                                                              |
| `become`            | `method`, `username` | `password`                 | Privilege escalation (`sudo`, `su`, `doas`, …)                                                                  |
| `vault`             | `vaultId`            | `password`                 | Decrypting Ansible Vault files and variables                                                                    |
| `env`               | Variable names       | Variable values            | Environment variables injected into runs and dynamic inventories                                                |
| `registry`          | `host`, `username`   | `password`                 | Pulling execution environment images from private registries, and pushing built environments to one             |
| `git_token`         | `username`           | `token`                    | Reading and pushing to private HTTPS Git repositories                                                           |
| `awx`               | `url`                | `token`                    | [Importing AWX templates](import-playbooks.md#import-from-awx-or-automation-controller) (never exposed to runs) |
| `netbox` / `zabbix` | `address`            | `token`                    | Posting [published operation](actions.md) results back to NetBox or Zabbix                                      |

- **One vault password per run.** An operation takes one `vault` credential. The run tries it on every
  vaulted value, whatever its vault id: `vaultId` is a label for people. Values locked with different
  passwords cannot be used in one run; re-key them to one password.
- **Names the container engine reads too** (`DOCKER_…`, `CONTAINER_…`, `PODMAN_…`, `HTTPS_PROXY`,
  `REGISTRY_AUTH_FILE`, `SSL_CERT_FILE`, `SSH_AUTH_SOCK` and the like) reach the run only: they do not
  change which engine the server uses, or how. Such a value must be on one line: one with more is
  refused when you save it, and at the launch when it was saved before. Other names, like
  `SSH_PRIVATE_KEY`, take a value of many lines.
- **Names an `env` credential cannot have.** Variables that change how Ansible or the server runs are
  refused: `PATH`, `HOME`, `LD_…`, `AFS_…`, `AFD_…`, `PYTHONPATH`, `ANSIBLE_CONFIG`,
  `ANSIBLE_INVENTORY`, `ANSIBLE_ROLES_PATH`, the `ANSIBLE_…_PLUGINS` folders and a few more. Set
  those in the execution environment image or in the project's `ansible.cfg`. A credential saved with
  such a name before stays as it is and can be changed; the run's output warns of it.
- **A registry that cannot be reached** ends a run before it starts, since a `registry` credential
  signs in and pulls the image first. The part after an approval goes on all the same when the very
  image the first part ran in is still on that machine; its output says so. A registry that refuses
  the sign-in or the image ends the run there too.
- **A Git credential stays with its servers.** As a project's sign-in, a `git_token` or a `login` is
  sent only to its **Git servers** (`servers` in the API: the scheme, host and port, like
  `https://git.example.net`), also when a server
  [redirects](workspaces-and-projects.md#hosted-vs-mirrored-projects). Name them when you add the
  credential. A `git_token` left without them is bound by the first repository it opens, also by the
  check of a new project's address. A `login` without them is for devices and is sent to no Git
  server: to use it for a project, add the server to it and give the password again. A project on another server is
  refused with it. Choose another credential there, or add the server and give the secret again.
  Credentials saved by an earlier version go on with every server their projects read from.
- **Passwords are data.** A password or a user name with `{{` in it is given to Ansible as it is and is
  never read as a template.

A `vault` credential also [encrypts a value](inventory.md#encrypting-a-value) on the inventory
pages, for everyone with `rw` on the workspace; nothing on the pages decrypts one. Its vault id is
the label written into what it encrypts. A run takes one vault password.

## SSH keys and host keys

- **SSH keys with a passphrase**: during a run, passphrase-protected SSH keys are unlocked into an
  `ssh-agent` inside the container, so the execution environment image **must include
  `openssh-client`**. A wrong passphrase fails the run with `"The SSH key could not be unlocked"`.
  A locked key is not saved without its passphrase.
- **SSH Git mirrors and host keys**: SSH host keys of external Git sources are **trusted on first
  use** (stored in `<data>/repos/known_hosts`, fingerprint shown on **Settings** and audited as
  `git.host-key-trusted`). If the remote host later presents a different key, syncing stops with an
  error until an administrator verifies why it changed and clicks **Accept the new host key**.
- **The user name of an SSH key** is a plain name: no spaces, quotes or characters like `;` or `$(`.
  A key saved with such a name by an earlier version still signs a run in to its hosts, but Git
  refuses it until the name is corrected.
- Credentials in active use by a project, an operation or an environment that pushes its
  images with them cannot be deleted until detached. **Used by** names each of them for
  administrators (in the API, `uses` with `kind` `project`, `launch` or `environment`).

### Host keys of the hosts a run manages

The trust on first use above is for Git sources only. A run connects to its hosts with Ansible's
own SSH, which **checks host keys** (Ansible's default, `host_key_checking = True`):

- Each run starts in a new container that is removed when it ends, and the repository is mounted
  read-only at `/work`. No `known_hosts` is kept from one run to the next, and the server's Git
  `known_hosts` is not given to runs.
- So a host whose key is not known fails with `Host key verification failed` (the run says it is
  unreachable), however many times you run it.

Give the run the keys it should trust. Any of these works for hosts reached with `ssh`. **Network
devices** reached through `ansible-pylibssh` (`ansible_connection: ansible.netcommon.network_cli`)
read none of the `ssh` arguments, so for them only the second one does:

- **A known hosts file in the repository**, named in the inventory (or in `group_vars/all.yml`):

  ```ini
  [all:vars]
  ansible_ssh_common_args='-o UserKnownHostsFile=/work/known_hosts -o StrictHostKeyChecking=yes'
  ```

  Fill the file from a machine you trust, for example `ssh-keyscan fw-01.example.com
  sw-edge-01.example.com >> known_hosts`, and check the fingerprints against the devices' own.
  `yes` refuses a host that is not in the file instead of asking: the file is read-only in the run.
- **The keys in the execution environment image**: add them to `/etc/ssh/ssh_known_hosts` when
  you build it, for example with `COPY known_hosts /etc/ssh/ssh_known_hosts`. Every run with that
  image trusts them, on both ways to connect, and a device that answers with another key is refused.
- **The project's `ansible.cfg`**: the run reads the `ansible.cfg` at the repository's root, so
  `ssh_args` under `[ssh_connection]` can name the file for every inventory of the project.

**Turning checks off** (`host_key_checking = False` in `ansible.cfg`, or
`ansible_host_key_checking=false` for an inventory or a group) lets a run connect to any host that
answers at the address, including one that pretends to be it, and hand it the run's credentials.
Keep it to labs and throwaway hosts, and give production inventories their known hosts instead.
Do not set `ANSIBLE_HOST_KEY_CHECKING` in an `env` (environment variables) credential: its values
are secrets, so the word `False` would be masked wherever it shows in the run's output.

## What a run hides

The secret values of a run (its credentials, its secret inputs, what it read from a secret provider)
read `********` in its output, on its page and in what its steps said, and so in the files the
server keeps of it. An input is secret when its flow says `secret: true`, whatever its name; one the
flow says nothing of is secret when its name looks it. Each variable of an environment credential is
a secret: an ordinary word in one is hidden in messages and values, while the devices, steps and
results of the run stay readable. The base64 of a value is hidden too, alone or inside a longer text
(a basic sign-in header `user:password`, a manifest), also in its URL form and wrapped over lines.
Values shorter than four characters are not hidden, as they stand in ordinary words. A value a task
changed in another way (reversed, hashed, one part of it, base64 made twice) is not recognised: use
`no_log: true` on a task that handles one.

What a program says outside a run (reading a dynamic inventory, fetching a repository, pushing an
environment, a directory's or a stream's test) is hidden the same way before it is shown or kept,
and so are single lines of a secret of several lines, such as a private key. Lines shorter than eight
characters of such a secret are left, as they stand in ordinary text too. Where a dynamic inventory
gives back a credential it reads with, the page shows that value as hidden; runs still get it.

## The master key

Stored secrets, sealed run inputs, the operations' stored secret inputs, TLS private
keys, SMTP passwords and webhook signing keys are
encrypted with a 32-byte **master key** kept outside the database:

- By default, first startup generates `<data>/master.key` and logs its key ID. **Back this key up
  separately** — without it, encrypted credentials cannot be read, and the server refuses to start
  with a mismatched key.
- Stronger: store the key outside the data directory via `AFS_MASTER_KEY_FILE` or pass base64 bytes
  in `AFS_MASTER_KEY` (`openssl rand -base64 32`).

| CLI command      | Purpose                                                                                   |
| ---------------- | ----------------------------------------------------------------------------------------- |
| `secrets status` | Verify which master key is active and that stored credentials decrypt cleanly             |
| `secrets rotate` | Generate a new master key and re-seal all stored secrets (stop the server before running) |

`secrets rotate` opens every stored certificate key before it changes anything, and says which one
stops it. With `AFS_MASTER_KEY` it prints the new key before the secrets are sealed with it, and
again at the end: keep both keys until it has ended. When it was cut off just before its last step,
the server does not start and says which file (`master.key.new`) to put in place.

The [API reference](/docs/api) lists every `/api/v2/workspaces/:id/credentials` and
`/credentials/:id` call and who may make it.
