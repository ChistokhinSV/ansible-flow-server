// AFS-466: the server adds localhost to a run's limit where plays of the run work on the
// controller (AFS-444 the host sets a run with approvals carries, AFS-422 a wrapped playbook's
// controller plays). An inventory may have a device of that name (or 127.0.0.1, or a group named
// localhost), and the limit then lets that device into every play of the run, although nobody
// picked it. So the run asks its inventory first, in its own container, with its own inventory,
// variables and vault password, and starts Ansible only when nothing but the controller comes in.
//
// Ansible itself says what the names match. A run is refused when a play of it would reach a host
// that comes in only by the added localhost, or when the inventory cannot be read.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { effectiveTargets, resolvePattern } from '@ansible-flow/core/engine/targets';
import { modelOf } from '@ansible-flow/core/flow/model';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { CONTAINER } from '@ansible-flow/core/run/command';
import { itemPattern, patternWords } from '../launch/hostNames';
import { playbookSteps } from '../launch/wrapped';
import { LIMIT_FILE, LIMIT_WAY } from './limit';

export const GUARD_FILE = 'limit_guard.py';
export const GUARD_FACTS = 'limit_guard.json';
/** What a refusal's line begins with: the line is then the run's error. */
export const GUARD_REFUSED = 'Not started: ';

/** What the check reads beside the inventory. */
export interface GuardFacts {
  /** The run's `-i`; without it Ansible's own setting (ANSIBLE_INVENTORY) names the inventory. */
  inventory?: string;
  /** The limit before localhost was added; absent when it is a list of names without it. */
  limit?: string;
  /** AFS-571: the whole limit the run gets, when it may leave localhost out again. */
  keep?: string;
  /**
   * AFS-612: the lines of the limit file with localhost in it. The check then refuses nothing: it
   * writes them where localhost would be the controller and in no play of its own, and leaves the
   * run its limit otherwise.
   */
  keeper?: string[];
  /** What the run's plays name as their hosts. */
  hosts: string[];
  /** A play may name localhost itself, or hosts nobody knows before it runs. */
  anywhere?: true;
  /** Tests: the commands to run in place of `ansible` and `ansible-inventory`. */
  tools?: Record<string, string[]>;
}

/**
 * What the run's plays take as their hosts: its targets, and the hosts of steps that have their
 * own. `anywhere`: a play may work on localhost itself whatever these say (a wrapped playbook, a
 * step whose hosts are known only as it runs).
 */
export function guardHosts(
  doc: FlowDocument,
  targets: readonly string[],
  inputs: Record<string, unknown>,
): Pick<GuardFacts, 'hosts' | 'anywhere'> {
  const own = [...effectiveTargets(modelOf(doc)).values()].map((t) => resolvePattern(t, inputs));
  return {
    hosts: [...new Set([...targets.map(itemPattern), ...own.filter((t): t is string => !!t)])],
    ...(own.includes(undefined) || playbookSteps(doc).length ? { anywhere: true } : {}),
  };
}

/** In the code the designer makes: localhost is in the step's play, so the run outlives its hosts. */
const KEEPER_TASK = 'the run goes on when the step loses all its hosts';

/**
 * AFS-612: whether a limited run needs localhost in its limit to outlive a role step that loses all
 * its hosts, and can have it. Without it Ansible ends the run there, and hosts of other branches
 * miss their rollback. Not where a play may name localhost itself (inside a playbook, or as a
 * step's own target): the limit kept that play from running, and has to go on doing so.
 */
export function needsKeeper(
  files: readonly { text: string }[],
  facts: Pick<GuardFacts, 'hosts' | 'anywhere'>,
): boolean {
  return (
    !facts.anywhere &&
    !facts.hosts.some((h) => patternWords(h).some((w) => NAMES.includes(w))) &&
    files.some((f) => f.text.includes(KEEPER_TASK))
  );
}

const NAMES = ['localhost', '127.0.0.1', '::1'];

/** Python 3, standard library only: the image has Ansible, so it has this. */
export const GUARD_SCRIPT = `import json, os, subprocess, sys

NAMES = ("localhost", "127.0.0.1", "::1")
LOCAL = ("local", "ansible.builtin.local")
HERE = os.path.dirname(os.path.abspath(__file__))


def refuse(why):
    if facts.get("keeper"):
        sys.exit(0)
    print("${GUARD_REFUSED}" + why, flush=True)
    sys.exit(5)


with open(os.path.join(HERE, "${GUARD_FACTS}")) as f:
    facts = json.load(f)
vault = [a for a in sys.argv[1:] if a]
source = ["-i", facts["inventory"]] if facts.get("inventory") else []
source += ["--vault-password-file", vault[0]] if vault else []
tools = facts.get("tools") or {}
env = dict(os.environ, ANSIBLE_NOCOLOR="1", ANSIBLE_FORCE_COLOR="0")


def run(tool, args, may_fail=False):
    got = subprocess.run((tools.get(tool) or [tool]) + args, env=env, text=True,
                         stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    if got.returncode and not may_fail:
        refuse("the inventory could not be read to check that the added localhost is only the controller")
    return got.stdout


def matched(pattern, limit=None):
    """The hosts Ansible matches: its --list-hosts lines after the count."""
    out = run("ansible", source + ["--list-hosts"] + (["--limit", limit] if limit else []) + ["--", pattern], bool(limit))
    lines = out.splitlines()
    at = [i for i, l in enumerate(lines) if l.strip().startswith("hosts (")]
    # A limit that matches nothing is an error to Ansible: it takes no host.
    if not at and limit:
        return set()
    if not at:
        refuse("the inventory could not be read to check that the added localhost is only the controller")
    return set(l.strip() for l in lines[at[0] + 1:] if l.strip())


text = run("ansible-inventory", source + ["--list"])
try:
    listing = json.loads(text[text.index("{"):])
except ValueError:
    refuse("the inventory could not be read to check that the added localhost is only the controller")
hostvars = (listing.get("_meta") or {}).get("hostvars") or {}
known = set(hostvars)
for name, group in listing.items():
    if name != "_meta" and isinstance(group, dict):
        known.update(group.get("hosts") or [])

if facts.get("keeper"):
    path = os.path.join(HERE, "${LIMIT_FILE}")
    # A limit that matches nothing must still end the run as Ansible ends it.
    if "localhost" in listing or not matched("all", "@" + path):
        sys.exit(0)
    here = matched("localhost") & known
    if here and any(here & matched(p + "," if p in known else p) for p in facts["hosts"]):
        sys.exit(0)
    try:
        # The folder is the container user's, the file may not be.
        with open(path + ".new", "w", encoding="utf-8", newline="\\n") as f:
            f.write("".join(l + "\\n" for l in facts["keeper"]))
        os.replace(path + ".new", path)
    except OSError:
        pass
    sys.exit(0)

if facts.get("keep") and not matched("localhost", facts["keep"]):
    refuse("the limit " + (facts.get("limit") or facts["keep"]) + " leaves out localhost, where this run passes "
           + "its devices on to its approval: ${LIMIT_WAY}")

# Ansible's own localhost is in no listing: with none of the names there, only it comes in.
if any(n in known for n in NAMES) or "localhost" in listing:
    added = matched("localhost") & known
    if added and facts.get("limit"):
        added -= matched("all", facts["limit"])
    local = set(h for h in added if (hostvars.get(h) or {}).get("ansible_connection") in LOCAL)
    away = sorted(added - local)
    # Plays that only keep the run's host sets connect to nothing: a device matters where a play
    # of the flow takes it. The controller's own entry may be in a play that names localhost.
    taken = away if facts.get("anywhere") else []
    for pattern in facts["hosts"]:
        if taken or not added:
            break
        taken = sorted((set(away) if pattern.strip() in NAMES else added) & matched(pattern + "," if pattern in known else pattern))
    if taken:
        host = taken[0]
        refuse("part of this run works on the controller, so its limit also takes localhost, and the inventory has "
               + host + " as a host this run would reach, outside the limit it was given. Add " + host
               + " to the limit, or take it out of these hosts in the inventory (the controller itself needs "
               + "ansible_connection: local)")
`;

/** Writes the check into the run's folder, which the container sees at /afd-run. */
export async function writeGuard(dir: string, facts: GuardFacts): Promise<void> {
  await writeFile(join(dir, GUARD_FILE), GUARD_SCRIPT);
  await writeFile(join(dir, GUARD_FACTS), JSON.stringify(facts));
}

/** The image's Python: `python3`, or the one its Ansible runs with (a pipx or venv install). */
const PYTHON =
  '$(command -v python3 || sed -n "1s/^#! *//p" "$(command -v ansible-playbook)" 2>/dev/null)';

/**
 * The run's command with the check before its ansible-playbook, which starts only if it passes;
 * `soft`: whatever it comes to (AFS-612: it only adds to the limit).
 */
export function withGuard(args: readonly string[], soft = false): string[] {
  const script = args.at(-1) ?? '';
  // After what the designer puts before it: its traps and, when it has one, the setup of its secret
  // files (a vaulted inventory needs the password).
  const start = /(?:^|&& |; )(?=ansible-playbook )/.exec(script);
  if (args.at(-3) !== 'sh' || args.at(-2) !== '-c' || !start)
    throw new Error('The run command has no ansible-playbook to check the limit of');
  const at = start.index + start[0].length;
  const vault = script.includes('--vault-password-file "$vp"') ? ' "$vp"' : '';
  const check = `${PYTHON} ${CONTAINER.run}/${GUARD_FILE}${vault}`;
  const first = soft ? `{ ${check} || true; }` : check;
  return [...args.slice(0, -1), `${script.slice(0, at)}${first} && ${script.slice(at)}`];
}
