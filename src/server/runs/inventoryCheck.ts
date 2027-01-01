// AFS-569: Ansible only warns when it cannot read an inventory to its end: it keeps what came before
// the mistake, leaves the rest out and ends with success, so a run said "it went well" and the
// devices after the mistake were not in it. So the server's own callback, beside the designer's,
// refuses such a run before its first play, and says which of the devices it was started for are not
// in the inventory Ansible read.
//
// The designer has the same check from 2.0.0 (probe/callback_plugins/afd_inventory.py), which works
// only where a run asks for it. The server does not: its own always works, whatever the designer.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hostsOf, type InventoryNames } from '../actions/store';
import { hostNames, patternWords } from '../launch/hostNames';
import { CONTROLLERS, type Run } from './queue';

/**
 * The file of a run's folder with the names it was started for. AFS-571: never the designer's name
 * for it (wanted.json) nor its AFD_WANTED: its runner writes the run's targets there as they are,
 * and a pattern (`edge:!sw-edge-01`) then counted as a device the inventory does not have.
 */
export const WANTED_FILE = 'afs-wanted.json';
/** What the server's own check says is an event of its own: the designer's says less of the names. */
const NAMES_EVENT = 'afs_inventory';
/** AFS-573: and the one with the counts its inputs are held to (AtMost). */
export const AT_MOST_FILE = 'at-most.json';
/** AFS-591: and the one with what its device scope allows (PublicationScope.allow). */
export const SCOPE_FILE = 'scope.json';

/** Python of the image's Ansible. It needs no enabling: it works beside the project's callbacks. */
const PLUGIN = String.raw`"""Ansible Flow Server: stops a run whose inventory Ansible could not read to its end, before its first play, and says
which hosts and groups the run was started for that the inventory does not have.

Ansible itself only warns: it keeps what it read of a file up to the mistake, leaves the rest out
and ends with success. ANSIBLE_INVENTORY_ANY_UNPARSED_IS_FAILED is no way out: it also refuses an
inventory folder for a README or a requirements.yml in it.

What it says goes to the run's output and, as one event, to the run's events: unread (the files,
each with the reason) or missing (names of AFS_WANTED, a JSON list in a file, that are neither a
host, a group nor a pattern that takes a host). missing is said also when it is empty: then every
name is there, and nobody has to ask another way. With it, empty: the names that are groups without
a host. Both are said again at the end: a name the run itself added (add_host, group_by) is no
longer missing.

It also counts the hosts of the inputs that take a number of them (AFS_AT_MOST, a JSON list in a
file), where the server could not: a name may be a group only this inventory has.

And it keeps a run to its device scope (AFS_SCOPE, a JSON list in a file). What turns a connection
elsewhere while a run goes on (a fact, a module's answer, a variable read late) cannot all be known
before it. So the address of each device is worked out before the first play, and a step that would
connect to another one fails before it does.
"""

from __future__ import annotations

import fnmatch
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
    r"^(readme|licen[cs]e|copying|notice|authors|changelog|changes|codeowners|contribut(ing|ors)|"
    r"maintainers|todo|makefile|gnumakefile|justfile|taskfile|dockerfile|containerfile|vagrantfile|"
    r"jenkinsfile|pyproject|pipfile|requirements|galaxy)\b",
    re.IGNORECASE,
)
# The endings Ansible passes over by itself are here too: ansible.cfg can set others in their place.
OTHER = re.compile(
    r"(\.(py|pyc|pyo|sh|bash|ps1|js|ts|rb|go|j2|jinja2?|md|rst|adoc|csv|tsv|xlsx?|docx?|pdf|html?|"
    r"xml|sql|tf|tfvars|tfstate|log|lock|pem|key|crt|cer|csr|pub|p12|png|jpe?g|gif|svg|drawio|vsdx?|"
    r"zip|gz|tgz|tar|rpm|env|example|sample|template|tmpl|tpl|dist|disabled|off|tmp|swp|swo|bak|"
    r"backup|old|orig|rej|retry|save|cfg|sha256|sig|asc)|~|\#)$",
    re.IGNORECASE,
)
DATA = (".yml", ".yaml", ".json")
# A line only an INI inventory has: a [section], a host range, a connection variable.
INVENTORY_LINE = re.compile(
    r"^\s*\[[^\]]+\]\s*([#;].*)?$|^\s*[\w.-]+\[[^\]\s]+\]|\bansible_\w+\s*=", re.MULTILINE
)
INVENTORY_NAME = re.compile(r"host|invent", re.IGNORECASE)
# A line of a flat list of hosts: a name and its variables, or a lone name that is no common word.
HOST_LINE = re.compile(
    r"(\w([\w.:-]*\w)?(\s+[\w.-]+=(\"[^\"]*\"|'[^']*'|\S*))+|(?=.*[\d.-])\w([\w.:-]*\w)?)\s*(#.*)?"
)
# A program that answers Ansible with hosts; another one beside the inventory is a tool.
GIVES_HOSTS = re.compile(
    r"--list\b|_meta\b|hostvars|\bhosts\b|inventory|json|argv|argparse|\$[@*1]", re.IGNORECASE
)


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
        return not GIVES_HOSTS.search(text)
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
    # A program that is no text may be the inventory's.
    if "\0" in text:
        return not os.access(path, os.X_OK)
    if INVENTORY_LINE.search(text) or INVENTORY_NAME.search(name):
        return False
    # A flat list with a mistake in it is mostly lines of hosts; a text for people is not.
    lines = [x for x in map(str.strip, text.splitlines()) if x and x[0] not in "#;"]
    return 2 * sum(1 for x in lines if HOST_LINE.fullmatch(x)) < len(lines) or not lines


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
    # The whole name: "hosts" is no part of "hosts.tmpl" beside it.
    named = re.compile(re.escape(path) + r"(?![\w~-]|\.\w)")
    # 2.19 and later: "Failed to parse inventory with 'yaml' plugin: <reason>", an empty line, the
    # same once more with the path. Before: "* Failed to parse <path> with yaml plugin: <reason>",
    # cut into lines of 79.
    for text in map(str, said):
        if not (named.search("".join(text.split("\n"))) or named.search(" ".join(text.split()))):
            continue
        first = " ".join(text.strip().split("\n\n")[0].split())
        m = re.search(r"Failed to parse \S+ with '?([\w.]+)'? (?:inventory )?plugin: *(.*)", first)
        if m:
            why = re.sub(r"^Failed to parse inventory: ", "", m.group(2))
            found[m.group(1).rsplit(".", 1)[-1]] = why.strip()
    why = found.get(_plugin_for(path)) or next(reversed(list(found.values())), "")
    # Ansible's words for a word after a host name, a ";" most often, tell nobody what to do. The word
    # is left out: it can be a password.
    why = re.sub(
        r"Expected key=value host variable assignment, got: (;?).*",
        lambda m: "after a host only # starts a comment, not ;"
        if m.group(1)
        else "a word after a host is not name=value",
        why,
    )
    if len(why) > 400:
        why = why[:400].rstrip() + "..."
    return why or "Ansible could not parse it"


# The variables connection plugins read an address from, beside the name of the host.
CONTAINERS = "docker|podman|buildah|kubectl|oc|lxc|lxd|incus|jail|zone|chroot|aws_ssm"
ADDRESSES = ("ansible_host",) + tuple(
    f"ansible_{p}_host" for p in ("ssh paramiko libssh winrm psrp " + CONTAINERS.replace("|", " ")).split()
)
# And those that choose the way there.
WAY = re.compile(
    r"^ansible_(port|connection|control_path\w*"
    r"|(ssh|scp|sftp|paramiko|libssh|persistent|httpapi|netconf|winrm|psrp)_"
    r"(\w*args|\w*executable|proxy\w*|port|config_file|ssh_config|kinit_cmd|control_path\w*|transport)"
    # AFS-607: the daemon, the pod or the instance, as launch/ways.ts has them.
    r"|(" + CONTAINERS + r"|vmware(_tools)?|libvirt_\w+?)_\w+)$"
)
# Of those, what says how to talk to a device and never where it is.
HOW = re.compile(r"^ansible_((ssh|paramiko|libssh|persistent|httpapi|netconf|winrm|psrp)_)?(port|transport)$")
# What Ansible itself says of the play a task is in: no run can set one of these.
OF_PLAY = ("ansible_play_hosts", "ansible_play_hosts_all", "ansible_play_batch", "play_hosts")
WORD = re.compile(r"[A-Za-z_]\w*")
# These give another text each time they are asked.
CHANGING = {"now", "strftime", "random", "random_mac", "shuffle"}
TEMPLATE = re.compile(r"\{\{.*?\}\}|\{%.*?%\}", re.DOTALL)
# What a group that the run picked may say: how to talk to the device, never where it is.
TO_DEVICES = {"ssh", "smart", "paramiko", "paramiko_ssh", "libssh", "network_cli", "netconf"}
TO_DEVICES |= {"httpapi", "winrm", "psrp"}
ELSEWHERE = re.compile(r"(?i:hostname|hostkeyalias|proxy|include)|(^|\s)-(?!o)\w*[JWF]")
# With one of these a template can read a variable it does not name.
ANY_NAME = {"vars", "hostvars", "groups", "lookup", "query", "q"}


def _same(value) -> str:
    return str(value).strip().lower()


def _leads(way, text) -> bool:
    """Can this say where a connection goes, and not only how?"""
    if way == "ansible_connection":
        return str(text).strip().rsplit(".", 1)[-1] not in TO_DEVICES
    if way.endswith("args"):
        # ssh reads Host''Name as HostName.
        return bool(ELSEWHERE.search(re.sub(r"['\"\\]", "", str(text))))
    return not HOW.match(way)


class _Nothing(dict):
    """A cache of facts without any."""

    def get(self, key, default=None):
        return {}

    def __missing__(self, key):
        return {}


class Scope:
    """The devices a run may connect to. Where each of them is follows from the inventory and the
    code: at every task its address and the way there are worked out once more without what the run
    itself set (facts, set_fact, results, add_host), and have to be the same."""

    def __init__(self, allow, manager, variables) -> None:
        from ansible.template import Templar

        self._templar = Templar
        self.globs = [a for a in allow if a not in manager.groups and ("*" in a or "?" in a)]
        names = {a for a in allow if a not in self.globs and a not in manager.groups}
        for group in (a for a in allow if a in manager.groups):
            names.update(h.name for h in manager.groups[group].get_hosts())
        self.names = {n for n in names if n not in CONTROLLER}
        self._variables = variables
        # As the inventory has them before anything runs: add_host and group_by write into these.
        self._hosts = {n: (h, dict(h.vars), list(h.groups)) for n, h in manager.hosts.items()}
        self._groups = [(g, dict(g.vars)) for g in manager.groups.values()]
        # A port or the like that the code sets as it is written there, by set_fact.
        self.written: dict[str, set[str]] = {}
        # And one made of what the inventory and the code give (AFS-607).
        self.made: dict[str, list] = {}
        # The play as it runs: a role taken in with public: true is added to this one alone.
        self.play = None

    def saw(self, task) -> None:
        if str(task.action).rsplit(".", 1)[-1] != "set_fact":
            return
        for name, value in (task.args or {}).items():
            if not WAY.match(str(name)):
                continue
            if "{{" not in str(value) and "{%" not in str(value):
                self.written.setdefault(str(name), set()).add(str(value))
            elif not set(WORD.findall(str(value))) & (ANY_NAME | CHANGING):
                # As it is: a copy by str() is no template to Ansible any more.
                self.made.setdefault(str(name), []).append(value)

    def text(self, value, variables, loader) -> str:
        try:
            return str(self._templar(loader=loader, variables=variables).template(value))
        except Exception:  # noqa: BLE001 - made of what is not there
            return ""

    def has(self, name: str) -> bool:
        return name in self.names or any(fnmatch.fnmatchcase(name, g) for g in self.globs)

    def _without_the_run(self, name, task, real, loader, ways) -> tuple[set[str], dict[str, str]]:
        """The addresses of a device and the ways in ways that the run turned, by name."""
        v = self._variables
        live = [(h, h.vars, h.groups) for h, _, _ in self._hosts.values()]
        live_groups = [(g, g.vars) for g, _ in self._groups]
        facts, set_facts, given = v._fact_cache, v._nonpersistent_fact_cache, v._extra_vars
        host = self._hosts[name][0]

        def read():
            out = v.get_vars(play=self.play or task.get_play(), host=host, task=task)
            out.update({k: real[k] for k in OF_PLAY if k in real})
            return out

        def addresses(of) -> dict[str, str]:
            return {a: _same(self.text(of[a], of, loader)) for a in ADDRESSES if a in of}

        try:
            for h, own, groups in self._hosts.values():
                h.vars, h.groups = own, groups
            for g, own in self._groups:
                g.vars = own
            v._fact_cache, v._nonpersistent_fact_cache = _Nothing(), {}
            clean = read()
            known = addresses(clean)
            if given:
                # Without the inputs first: an input completes an address, it does not replace one.
                v._extra_vars = {}
                known = {**known, **{a: t for a, t in addresses(read()).items() if t}}
                v._extra_vars = given
            turned = {w: t for w, t in ways.items() if self._turned(w, t, real, clean, loader)}
            if turned:
                # A platform's settings come with the group that group_by puts a device in.
                for h, _, groups in live:
                    h.groups = groups
                joined = read()
                turned = {
                    w: t
                    for w, t in turned.items()
                    if _leads(w, t)
                    # A jump host that the group's options replace is gone.
                    or (w.endswith("args") and _leads(w, self.text(clean.get(w, ""), clean, loader)))
                    or self._turned(w, t, real, joined, loader)
                }
        finally:
            v._fact_cache, v._nonpersistent_fact_cache, v._extra_vars = facts, set_facts, given
            for h, own, groups in live:
                h.vars, h.groups = own, groups
            for g, own in live_groups:
                g.vars = own
        return {t for t in known.values() if t}, turned

    def _turned(self, way, text, real, clean, loader) -> bool:
        if str(real[way]) in self.written.get(way, ()):
            return False
        if text and any(self.text(m, clean, loader) == text for m in self.made.get(way, ())):
            return False
        if way not in clean:
            # Ansible itself writes the default port for a device that a task is delegated to.
            from ansible import constants as C

            return way != "ansible_port" or text not in (str(C.DEFAULT_REMOTE_PORT), "5986")
        if self.text(clean[way], clean, loader) == text:
            return False
        # Another text of the same variables is a clock's or a dice's.
        todo, seen, words = [way], set(), set()
        while todo:
            name = todo.pop()
            if name in ANY_NAME or (name in real) != (name in clean):
                return True
            if name in seen or name not in real:
                continue
            seen.add(name)
            raw = str(real[name])
            if raw != str(clean[name]):
                return True
            if "{{" in raw or "{%" in raw:
                todo += WORD.findall(raw)
                words.update(WORD.findall(" ".join(TEMPLATE.findall(raw))))
        return not words & CHANGING

    def problem(self, name: str, addresses, ways, task, real, loader) -> str:
        """Why a connection to this device at these addresses is none this run may make."""
        turned: dict[str, str] = {}
        if name in CONTROLLER:
            known = set(CONTROLLER)
        elif not self.has(name):
            return f"{name} is outside the device scope of this operation"
        elif name not in self._hosts:
            # One the run added itself is known by its name alone.
            known, turned = set(), ways
        else:
            known, turned = self._without_the_run(name, task, real, loader, ways)
        for at in addresses:
            if at and _same(at) not in known | {_same(name)}:
                return (
                    f"the address of {name} is not the one its inventory and the code give, "
                    f"the run changed it (to {at}), and this operation has a device scope"
                )
        for way in sorted(turned):
            return (
                f"{way} of {name} is not what its inventory and the code give for it, "
                "and this operation has a device scope"
            )
        return ""

    @staticmethod
    def own(executor, variables):
        """The variables of the task's own host: of a delegated task, variables are the other's."""
        if not executor._task.delegate_to:
            return variables
        if hasattr(executor, "_job_vars"):
            return executor._job_vars
        # From 2.21 on.
        from ansible._internal._task import TaskContext

        return TaskContext.current().task_vars

    def check(self, executor, variables) -> str:
        loader, task = executor._loader, executor._task
        host = executor._host.name
        to = task.delegate_to or host
        connection = executor._connection
        found = []
        # One turned to local would run on the controller.
        ways = {w: self.text(variables[w], variables, loader) for w in variables if WAY.match(w)}
        if getattr(connection, "transport", "") != "local":
            for option in ("host", "remote_addr"):
                try:
                    found.append(connection.get_option(option))
                except Exception:  # noqa: BLE001 - this kind of connection has none
                    pass
            if not any(found):
                found.append(getattr(connection._play_context, "remote_addr", None))
        else:
            ways = {w: t for w, t in ways.items() if w == "ansible_connection"}
        # Modules that run on the controller take the address of the device from here.
        mine = self.own(executor, variables)
        if host not in CONTROLLER:
            named = [self.text(mine[a], mine, loader) for a in ADDRESSES if a in mine]
            if to != host:
                why = self.problem(host, named, {}, task, mine, loader)
                if why:
                    return why
            else:
                found = named + found
        if not found and not ways:
            return ""
        return self.problem(to, found, ways, task, variables, loader)


def keep_to(scope: Scope) -> None:
    """Every task works out its connection here, in processes that begin as copies of this one."""
    from ansible.errors import AnsibleError
    from ansible.executor.task_executor import TaskExecutor

    real = TaskExecutor._set_connection_options

    def checked(self, variables, templar):
        out = real(self, variables, templar)
        try:
            why = scope.check(self, variables)
        except Exception as e:  # noqa: BLE001 - an Ansible with other names inside
            why = f"the device scope could not be checked with this Ansible ({type(e).__name__})"
        if why:
            raise AnsibleError(f"Not run: {why}")
        return out

    TaskExecutor._set_connection_options = checked


class CallbackModule(CallbackBase):
    CALLBACK_VERSION = 2.0
    CALLBACK_TYPE = "aggregate"
    CALLBACK_NAME = "afs_inventory"
    CALLBACK_NEEDS_ENABLED = False
    _manager = None
    _scope = None

    def v2_playbook_on_play_start(self, play) -> None:
        if self._scope:
            self._scope.play = play

    def v2_playbook_on_task_start(self, task, is_conditional) -> None:
        if self._scope:
            self._scope.saw(task)

    def v2_playbook_on_handler_task_start(self, task) -> None:
        if self._scope:
            self._scope.saw(task)

    def _say(self, **event: object) -> None:
        """One line in the run's events, through the masks of the callback that writes them."""
        path = os.environ.get("AFD_EVENTS")
        if not path:
            return
        scrub = getattr(self._display, "_afd_scrub", None)
        if callable(scrub) and "unread" in event:
            event["unread"] = [{**u, "reason": scrub(u["reason"])} for u in event["unread"]]
        kind = "inventory" if "unread" in event else "afs_inventory"
        line = json.dumps({"event": kind, **event, "ts": round(time.time(), 3)})
        try:
            with open(path, "a", encoding="utf-8") as f:
                f.write(line + "\n")
        except OSError:
            pass

    def _wanted(self) -> list[str]:
        try:
            with open(os.environ["AFS_WANTED"], encoding="utf-8") as f:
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
            # With a comma a name is one pattern, whatever blanks or colons it has: as Ansible
            # reads it in the list of a run. Patterns are not asked for.
            if self._takes(manager, name + ","):
                continue
            # A text of several names with blanks between them, as Ansible reads one.
            words = name.split()
            if len(words) > 1 and all(self._takes(manager, w) for w in words):
                continue
            out.append(name)
        return out

    def _too_many(self, manager) -> str:
        """Why an input has more hosts than it takes; nothing when all have not. In doubt it has."""
        path = os.environ.get("AFS_AT_MOST")
        if not path:
            return ""
        try:
            with open(path, encoding="utf-8") as f:
                counts = json.load(f)
            for c in counts:
                most, hosts = int(c["max"]), set()
                for name in c["names"]:
                    # A name of both a host and a group is the group to Ansible.
                    if name == "all" or name in manager.groups:
                        of = manager.get_hosts(name + ",", ignore_limits=True, ignore_restrictions=True)
                        if most == 1 and [h.name for h in of] != [name]:
                            return f"{c['label']} takes one host, and {name} is a group of {len(of)}"
                        hosts.update(h.name for h in of)
                    elif name in manager.hosts:
                        hosts.add(name)
                    else:
                        of = manager.get_hosts(name + ",", ignore_limits=True, ignore_restrictions=True)
                        hosts.update([h.name for h in of] or [name])
                if len(hosts) > most:
                    return f"{c['label']} takes at most {most} hosts, and this is {len(hosts)}"
        except Exception:  # noqa: BLE001 - a limit nobody could check is not kept
            return "how many hosts the inputs name could not be counted on this inventory"
        return ""

    def _scoped(self, manager, plays, loader) -> str:
        """Holds the run to its device scope; else why it cannot be held."""
        path = os.environ.get("AFS_SCOPE")
        if not path:
            return ""
        try:
            with open(path, encoding="utf-8") as f:
                allow = [str(a) for a in json.load(f)]
            self._scope = Scope(allow, manager, plays[0].get_variable_manager())
            keep_to(self._scope)
        except Exception as e:  # noqa: BLE001 - a scope nobody could check is not kept
            return f"the device scope could not be checked with this Ansible ({type(e).__name__})"
        return ""

    def _refuse(self, why: str) -> None:
        sys.stdout.flush()
        self._display.display(f"{REFUSED}{why}")
        sys.stdout.flush()
        raise SystemExit(EXIT_CODE)

    def _names(self, manager) -> dict[str, list[str]]:
        return {
            "missing": self._missing(manager),
            "empty": [
                n
                for n in self._wanted()
                if n not in manager.hosts
                and n in manager.groups
                and not manager.groups[n].get_hosts()
            ],
        }

    def v2_playbook_on_start(self, playbook) -> None:
        try:
            plays = playbook.get_plays()
            manager = plays[0].get_variable_manager()._inventory
            unread = unread_sources(manager, playbook._loader)
        except (AttributeError, IndexError):
            # Another Ansible than these names are of: it goes on as it would without this check.
            if os.environ.get("AFS_AT_MOST"):
                self._refuse("how many hosts the inputs name could not be counted")
            if os.environ.get("AFS_SCOPE"):
                self._refuse("the device scope could not be checked with this Ansible")
            return
        if not unread:
            many = self._too_many(manager) or self._scoped(manager, plays, playbook._loader)
            if many:
                self._refuse(many)
            names = self._names(manager)
            if names["missing"]:
                self._manager = manager
            self._say(**names)
            return
        # What Ansible has warned of so far: it keeps it, to say each thing once.
        said = list(getattr(self._display, "_warns", None) or [])
        found = [{"file": _shown(p), "reason": reason_of(p, said)} for p in unread[:5]]
        self._say(unread=found)
        more = f" ({len(unread) - 1} more could not be read)" if len(unread) > 1 else ""
        first = found[0]
        line = (
            f"Ansible could not read the inventory {first['file']} to its end, so hosts "
            f"may be missing from it{more}: {first['reason']}"
        )
        if unread[0] not in [unfrackpath(str(s), follow=False) for s in manager._sources]:
            line += (
                ". If that file is no inventory, move it out of the folder, or name it in "
                "inventory_ignore_patterns of ansible.cfg"
            )
        self._refuse(line)

    def v2_playbook_on_stats(self, stats) -> None:
        if self._manager is not None:
            self._say(**self._names(self._manager))
`;

/** Puts the callback into the server's copy of the designer's probe. */
export async function addInventoryCheck(probeDir: string): Promise<void> {
  const dir = join(probeDir, 'callback_plugins');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'afs_inventory.py'), PLUGIN);
}

/** What the check said of the names a run is started for. */
export interface NamesSaid {
  /** The names the inventory did not have, as the check said last. */
  missing: string[];
  /** Those the run then added itself (add_host, group_by): Ansible warns of these too as it starts. */
  added: string[];
  /** AFS-569: the groups that are there and have no host: nothing to do there, and nothing amiss. */
  empty: string[];
  /** It looked: whatever it does not name is in the inventory Ansible read. */
  checked: boolean;
}

export function missingSaid(events: string): NamesSaid {
  let out: string[] = [];
  let empty: string[] = [];
  let checked = false;
  const names = (list: unknown) =>
    Array.isArray(list)
      ? [...new Set(list.filter((n): n is string => typeof n === 'string' && !!n))]
      : [];
  const ever = new Set<string>();
  for (const line of events.split('\n')) {
    if (!line.includes(NAMES_EVENT)) continue;
    try {
      const e = JSON.parse(line) as { event?: string; missing?: unknown; empty?: unknown };
      if (e.event === NAMES_EVENT && Array.isArray(e.missing)) {
        checked = true;
        out = names(e.missing);
        empty = names(e.empty);
      }
      for (const name of out) ever.add(name);
    } catch {
      // A line cut short says nothing.
    }
  }
  return { missing: out, added: [...ever].filter((n) => !out.includes(n)), empty, checked };
}

const some = (names: readonly string[]) =>
  `${names.slice(0, 20).join(', ')}${names.length > 20 ? ` and ${names.length - 20} more` : ''}`;

/** "Not in the inventory Ansible read, so nothing ran there: fw-09, sw-edge-07". */
export const missingWords = (names: readonly string[]): string =>
  `Not in the inventory Ansible read, so nothing ran there: ${some(names)}`;

/** The words for groups asked for that have no hosts: said in the output, and no failure. */
export const emptyWords = (names: readonly string[]): string =>
  `No hosts in the ${names.length === 1 ? 'group' : 'groups'} ${some(names)}, so nothing ran there`;

/** The words for names the server read as devices and Ansible did not: no failure (AFS-569). */
export const onlyReadWords = (names: readonly string[]): string =>
  `Read as devices by the server and not by Ansible, so nothing ran there: ${some(names)}. A file beside the inventory that is no inventory is often why`;

/** Whether a host pattern of only names, * and ? takes this host. */
export const globbed = (pattern: string, host: string) =>
  /^[\w.*?-]+$/.test(pattern) &&
  new RegExp(`^${pattern.replace(/[.-]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`).test(
    host,
  );

/** The hosts and groups a pattern names itself, but those it leaves out (`!`) or cuts down to (`&`). */
const namedIn = (pattern: string) =>
  patternWords(pattern).filter((w) => !/[*?!&~[\]]/.test(w) && w !== pattern);

/** What a run is started for. */
export interface Wanted {
  /** What was asked for by name: that the inventory lacks one is a run that did not do its work. */
  names: string[];
  /**
   * AFS-569: more devices the server read of the inventory for those names (all, the hosts of a
   * group). Its reading is not Ansible's: it took the words of a README for hosts. That Ansible has
   * none of a name here is said in the output, and is no failure.
   */
  read: string[];
}

/**
 * What a run is started for: the names of its targets and its limit, and the devices its groups
 * have as the server reads them. `held`: it was started for just the devices of its limit file, by
 * name, as is one again of some hosts.
 */
export function wantedNames(
  run: Pick<Run, 'targets' | 'limit' | 'typedHosts' | 'relaunchOf'>,
  limitHosts: readonly string[] | undefined,
  names: InventoryNames = { hosts: [], groups: {} },
  { named = true }: { named?: boolean } = {},
): Wanted {
  const device = (n: string) => !CONTROLLERS.has(n) && n !== 'all';
  const once = (list: readonly string[]) => [...new Set(list.filter(device))];
  const held = (limitHosts ?? []).filter(device);
  if (held.length && run.relaunchOf) return { names: once(held), read: [] };
  const read = (text: string) => {
    const asked: string[] = [];
    const groups: { name: string; hosts: string[] }[] = [];
    let whole = true;
    const items = hostNames(text);
    for (const name of items) {
      const got = hostsOf(name, names);
      const globs = got.patterns.flatMap((p) => names.hosts.filter((h) => globbed(p, h)));
      whole &&= got.patterns.every((p) => /^[\w.*?-]+$/.test(p));
      // "fw-01:fw-09": a name in a pattern is asked for as much as one between commas. Ansible cuts
      // it at its colons only where it stands alone: among others it is one name, and none has it.
      for (const p of got.patterns)
        if (items.length > 1 && /:/.test(p.replace(/\[[^\]]*\]/g, '')) && !p.startsWith('~'))
          asked.push(p);
        else asked.push(...namedIn(p).filter((n) => hostsOf(n, names).unknown.length));
      if (got.unknown.length || got.hosts.includes(name)) asked.push(name);
      else groups.push({ name: got.patterns.length ? '' : name, hosts: [...got.hosts, ...globs] });
    }
    return { asked, groups, whole, all: [...asked, ...groups.flatMap((g) => g.hosts)] };
  };
  const targets = read(run.targets.join(','));
  const limit = run.limit && !run.limit.startsWith('@') ? read(run.limit) : undefined;
  // A limit that only Ansible can read may leave any of a group out: only what is named counts.
  const inside = held.length
    ? new Set(held)
    : limit && (limit.whole ? new Set(limit.all) : new Set<string>());
  const within = (list: readonly string[]) =>
    inside ? list.filter((n) => inside.has(n)) : [...list];
  // Named, and left out by the limit of the same launch: nobody meant it to run.
  const meant = (list: readonly string[]) => (held.length || !limit?.whole ? list : within(list));
  const known = (n: string) => names.hosts.includes(n);
  const devices = within(targets.groups.flatMap((g) => g.hosts));
  // A group only Ansible knows (a dynamic inventory) is a name here too: Ansible has it then.
  const asked = once([
    ...meant(targets.asked.filter((n) => !known(n))),
    ...within(targets.asked.filter(known)),
    // The group itself is asked for: one Ansible does not have ran nowhere.
    ...targets.groups
      .filter((g) => g.name && (!inside || within(g.hosts).length))
      .map((g) => g.name),
    ...(limit?.asked ?? []).filter((n) => !known(n) || targets.all.includes(n)),
    ...(named ? held : []),
    ...meant(run.typedHosts?.hosts ?? []),
  ]);
  return { names: asked, read: once([...devices, ...held]).filter((n) => !asked.includes(n)) };
}
