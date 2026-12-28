// R2T6-1: Ansible only warns when it cannot read an inventory to its end: it keeps what came before
// the mistake, leaves the rest out and ends with success, so a run said "it went well" and the
// devices after the mistake were not in it. So the server's own callback, beside the designer's,
// refuses such a run before its first play, and says which of the devices it was started for are not
// in the inventory Ansible read.
//
// The designer has this check from 2.0.0 (probe/callback_plugins/afd_inventory.py, the same text):
// its own is then used.
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hostsOf, type InventoryNames } from '../actions/store';
import { CONTROLLERS, type Run } from './queue';

/** The file of a run's folder with the names it was started for (the designer's name for it). */
export const WANTED_FILE = 'wanted.json';

/** Python of the image's Ansible. It needs no enabling: it works beside the project's callbacks. */
const PLUGIN = String.raw`"""Ansible Flow Server: stops a run whose inventory Ansible could not read to its end, before its first play, and says
which hosts and groups the run was started for that the inventory does not have.

Ansible itself only warns: it keeps what it read of a file up to the mistake, leaves the rest out
and ends with success. ANSIBLE_INVENTORY_ANY_UNPARSED_IS_FAILED is no way out: it also refuses an
inventory folder for a README or a requirements.yml in it.

What it says goes to the run's output and, as one event, to the run's events: unread (the files,
each with the reason) or missing (names of AFD_WANTED, a JSON list in a file, that are neither a
host, a group nor a pattern that takes a host). missing is said again at the end: a name the run
itself added (add_host, group_by) is no longer in it.
"""

from __future__ import annotations

import json
import os
import re
import sys
import time

from ansible import constants as C
from ansible.plugins.callback import CallbackBase
from ansible.utils.path import unfrackpath

DOCUMENTATION = """
    name: afs_inventory
    type: aggregate
    short_description: Refuses an inventory that was not read to its end
    description:
        - Ends the run before its first play when a source of the inventory could not be read.
"""

REFUSED = "Not started: "
# The same exit code as Ansible's own for an inventory or a playbook it cannot read.
EXIT_CODE = 4
CONTROLLER = ("localhost", "127.0.0.1", "::1")

# Beside inventories in a folder: these never list hosts, though Ansible tries to read them.
PAPERS = re.compile(
    r"^(readme|licen[cs]e|copying|notice|authors|changelog|changes|codeowners|contributing|todo|"
    r"makefile|justfile|dockerfile|vagrantfile|jenkinsfile|requirements|galaxy)\b",
    re.IGNORECASE,
)
OTHER = re.compile(
    r"\.(py|sh|bash|ps1|js|ts|rb|go|j2|jinja2?|csv|tsv|xlsx?|docx?|pdf|html?|xml|sql|tf|tfvars|"
    r"tfstate|log|lock|pem|key|crt|cer|csr|pub|p12|png|jpe?g|gif|svg|drawio|zip|gz|tgz|tar|env|"
    r"example|sample|dist|disabled|tmp|old|save|sha256|sig|asc)$",
    re.IGNORECASE,
)
DATA = (".yml", ".yaml", ".json")
# A line only an INI inventory has: a [section], a host range, a connection variable.
INVENTORY_LINE = re.compile(r"^\s*[\w.-]*\[[^\]\s]+\]|\bansible_\w+\s*=", re.MULTILINE)
INVENTORY_NAME = re.compile(r"host|invent", re.IGNORECASE)


def _starts(path: str) -> str:
    try:
        with open(path, "rb") as f:
            return f.read(200_000).decode("utf-8", "replace")
    except OSError:
        return ""


def _is_other(path: str, loader) -> bool:
    """A file of an inventory folder that is no inventory: that Ansible cannot read it loses no
    host. In doubt it counts as one."""
    name = os.path.basename(path)
    text = _starts(path)
    if text.startswith("#!") and os.access(path, os.X_OK):
        return False
    if PAPERS.search(name) or OTHER.search(name):
        return True
    ending = os.path.splitext(name)[1].lower()
    if ending in DATA or not ending:
        try:
            data = loader.load_from_file(path, cache="none")
        except TypeError:
            data = loader.load_from_file(path)
        except Exception:  # noqa: BLE001 - does not read: as data it may have held hosts
            if ending:
                return False
        else:
            if isinstance(data, dict):
                return False
            if ending:
                # A list (requirements.yml) or a text: never hosts.
                return True
    if ending in (".ini", ".toml"):
        return False
    return not (INVENTORY_LINE.search(text) or INVENTORY_NAME.search(name))


def _ignored(name: str) -> bool:
    try:
        from ansible.inventory.manager import IGNORED

        return bool(IGNORED.search(name)) if isinstance(IGNORED.pattern, str) else bool(
            IGNORED.search(name.encode("utf-8", "surrogateescape"))
        )
    except ImportError:
        return name.startswith(".") or name in ("host_vars", "group_vars", "vars_plugins")


def _files(folder: str, depth: int = 0) -> list[str]:
    out: list[str] = []
    for name in sorted(os.listdir(folder)):
        path = os.path.join(folder, name)
        if _ignored(name):
            continue
        if not os.path.isdir(path):
            out.append(path)
        elif depth < 20:
            out.extend(_files(path, depth + 1))
    return out


def unread_sources(manager, loader) -> list[str]:
    """The sources that were there and that no inventory plugin could read to the end."""
    read = {str(s) for s in manager._inventory.processed_sources if s}
    out: list[str] = []
    for source in manager._sources or []:
        source = str(source)
        if not source:
            continue
        path = source if "," in source else unfrackpath(source, follow=False)
        if path in read:
            continue
        if "," in source:
            out.append(source)
        elif os.path.isdir(path):
            out.extend(f for f in _files(path) if f not in read and not _is_other(f, loader))
        # One that is not there holds nothing that was left out of it.
        elif os.path.exists(path):
            out.append(path)
    return out


def _shown(path: str) -> str:
    here = os.path.join(os.getcwd(), "")
    return path[len(here) :] if path.startswith(here) else path


def _plugin_for(path: str) -> str:
    """The inventory plugin whose complaint is the one that matters for this file."""
    ending = os.path.splitext(path)[1].lower()
    text = _starts(path)
    if text.startswith("#!"):
        return "script"
    if ending in DATA:
        return "auto" if re.search(r"^plugin\s*:", text, re.MULTILINE) else "yaml"
    if ending == ".toml":
        return "toml"
    return "yaml" if re.match(r"\s*(---|#[^\n]*\n|\s)*\s*[\w-]+:\s*(\n|$)", text) else "ini"


def reason_of(path: str, said) -> str:
    """Why, out of the warnings Ansible gave as it read the inventory."""
    found: dict[str, str] = {}
    # 2.19 and later: "Failed to parse inventory with 'yaml' plugin: <reason>", an empty line, the
    # same once more with the path. Before: "* Failed to parse <path> with yaml plugin: <reason>",
    # cut into lines of 79.
    for text in map(str, said):
        if path not in "".join(text.split("\n")) and path not in " ".join(text.split()):
            continue
        first = " ".join(text.strip().split("\n\n")[0].split())
        m = re.search(r"Failed to parse \S+ with '?([\w.]+)'? (?:inventory )?plugin: *(.*)", first)
        if m:
            why = re.sub(r"^Failed to parse inventory: ", "", m.group(2))
            found[m.group(1).rsplit(".", 1)[-1]] = why.strip()
    why = found.get(_plugin_for(path)) or next(reversed(list(found.values())), "")
    if len(why) > 400:
        why = why[:400].rstrip() + "..."
    return why or "Ansible could not parse it"


class CallbackModule(CallbackBase):
    CALLBACK_VERSION = 2.0
    CALLBACK_TYPE = "aggregate"
    CALLBACK_NAME = "afs_inventory"
    CALLBACK_NEEDS_ENABLED = False
    _manager = None

    def _say(self, **event: object) -> None:
        """One line in the run's events, through the masks of the callback that writes them."""
        path = os.environ.get("AFD_EVENTS")
        if not path:
            return
        scrub = getattr(self._display, "_afd_scrub", None)
        if callable(scrub) and "unread" in event:
            event["unread"] = [{**u, "reason": scrub(u["reason"])} for u in event["unread"]]
        line = json.dumps({"event": "inventory", **event, "ts": round(time.time(), 3)})
        try:
            with open(path, "a", encoding="utf-8") as f:
                f.write(line + "\n")
        except OSError:
            pass

    def _wanted(self) -> list[str]:
        try:
            with open(os.environ["AFD_WANTED"], encoding="utf-8") as f:
                names = json.load(f)
        except (KeyError, OSError, ValueError):
            return []
        return [n for n in names if isinstance(n, str) and n and n not in CONTROLLER]

    @staticmethod
    def _takes(manager, pattern: str) -> bool:
        try:
            return bool(manager.get_hosts(pattern, ignore_limits=True, ignore_restrictions=True))
        except Exception:  # noqa: BLE001 - not a pattern Ansible reads: it takes no host
            return False

    def _missing(self, manager) -> list[str]:
        out = []
        for name in self._wanted():
            if name in manager.hosts or name in manager.groups:
                continue
            # With a comma a name is one pattern, whatever blanks or colons it has; without one,
            # web:!db is what it says.
            forms = [name + ","]
            if re.search(r"[:&!]", name) and " " not in name:
                forms.append(name)
            if any(self._takes(manager, form) for form in forms):
                continue
            # A text of several names with blanks between them, as Ansible reads one.
            words = name.split()
            if len(words) > 1 and all(self._takes(manager, w) for w in words):
                continue
            out.append(name)
        return out

    def v2_playbook_on_start(self, playbook) -> None:
        try:
            plays = playbook.get_plays()
            manager = plays[0].get_variable_manager()._inventory
            unread = unread_sources(manager, playbook._loader)
        except (AttributeError, IndexError):
            # Another Ansible than these names are of: it goes on as it would without this check.
            return
        if not unread:
            missing = self._missing(manager)
            if missing:
                self._manager = manager
                self._say(missing=missing)
            return
        # What Ansible has warned of so far: it keeps it, to say each thing once.
        said = list(getattr(self._display, "_warns", None) or [])
        found = [{"file": _shown(p), "reason": reason_of(p, said)} for p in unread[:5]]
        self._say(unread=found)
        more = f" ({len(unread) - 1} more could not be read)" if len(unread) > 1 else ""
        first = found[0]
        line = (
            f"{REFUSED}Ansible could not read the inventory {first['file']} to its end, so hosts "
            f"may be missing from it{more}: {first['reason']}"
        )
        sys.stdout.flush()
        self._display.display(line)
        sys.stdout.flush()
        raise SystemExit(EXIT_CODE)

    def v2_playbook_on_stats(self, stats) -> None:
        if self._manager is not None:
            self._say(missing=self._missing(self._manager))
`;

/** Puts the callback into the server's copy of the designer's probe, when that has none. */
export async function addInventoryCheck(probeDir: string): Promise<void> {
  const dir = join(probeDir, 'callback_plugins');
  if (existsSync(join(dir, 'afd_inventory.py'))) return;
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'afs_inventory.py'), PLUGIN);
}

/**
 * The names the inventory did not have, as the check said last, and those the run then added itself
 * (add_host, group_by): Ansible warns of these too as it starts.
 */
export function missingSaid(events: string): { missing: string[]; added: string[] } {
  let out: string[] = [];
  const ever = new Set<string>();
  for (const line of events.split('\n')) {
    if (!/"event": ?"inventory"/.test(line)) continue;
    try {
      const e = JSON.parse(line) as { event?: string; missing?: unknown };
      if (e.event === 'inventory' && Array.isArray(e.missing))
        out = [...new Set(e.missing.filter((n): n is string => typeof n === 'string' && !!n))];
      for (const name of out) ever.add(name);
    } catch {
      // A line cut short says nothing.
    }
  }
  return { missing: out, added: [...ever].filter((n) => !out.includes(n)) };
}

/** "Not in the inventory Ansible read, so nothing ran there: fw-09, sw-edge-07". */
export const missingWords = (names: readonly string[]): string =>
  `Not in the inventory Ansible read, so nothing ran there: ${names.slice(0, 20).join(', ')}${names.length > 20 ? ` and ${names.length - 20} more` : ''}`;

/** Whether a host pattern of only names, * and ? takes this host. */
export const globbed = (pattern: string, host: string) =>
  /^[\w.*?-]+$/.test(pattern) &&
  new RegExp(`^${pattern.replace(/[.-]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`).test(
    host,
  );

/**
 * What a run is started for: the names of its targets and its limit, and the devices its groups
 * have as the server reads them. A run held to some devices is for those, and one again of some
 * hosts for nothing else.
 */
export function wantedNames(
  run: Pick<Run, 'targets' | 'limit' | 'typedHosts' | 'relaunchOf'>,
  limitHosts: readonly string[] | undefined,
  names: InventoryNames = { hosts: [], groups: {} },
): string[] {
  const device = (n: string) => !CONTROLLERS.has(n) && n !== 'all';
  const held = (limitHosts ?? []).filter(device);
  if (held.length && run.relaunchOf) return [...new Set(held)];
  const read = (text: string) => {
    const got = hostsOf(text, names);
    const globs = got.patterns.flatMap((p) => names.hosts.filter((h) => globbed(p, h)));
    return {
      hosts: [...got.hosts, ...globs],
      unknown: got.unknown,
      whole: got.patterns.every((p) => /^[\w.*?-]+$/.test(p)),
    };
  };
  const targets = read(run.targets.join(','));
  const limit = run.limit && !run.limit.startsWith('@') ? read(run.limit) : undefined;
  // A limit that only Ansible can read may leave any of a group out: only what is named counts.
  const inside = held.length
    ? new Set(held)
    : limit && (limit.whole ? new Set([...limit.hosts, ...limit.unknown]) : new Set<string>());
  const devices = inside ? targets.hosts.filter((h) => inside.has(h)) : targets.hosts;
  // Named, and left out by the limit of the same launch: nobody meant it to run.
  const meant = (named: readonly string[]) =>
    !held.length && limit?.whole ? named.filter((n) => inside?.has(n)) : named;
  // A group only Ansible knows (a dynamic inventory) is a name here too: Ansible has it then.
  return [
    ...new Set(
      [
        ...meant(targets.unknown),
        ...devices,
        ...(limit?.unknown ?? []),
        ...held,
        ...meant(run.typedHosts?.hosts ?? []),
      ].filter(device),
    ),
  ];
}
