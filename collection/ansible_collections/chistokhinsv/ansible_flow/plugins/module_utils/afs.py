# -*- coding: utf-8 -*-
# Copyright (c) 2026 Sergei Chistokhin
# MIT License (see https://opensource.org/license/mit)
"""Shared code of the chistokhinsv.ansible_flow modules and plugins.

The HTTP client of the Ansible Flow Server API, its errors, the lookups of objects by key or name,
the compare-and-patch helper the resource modules share, and the wait for a run.
Python standard library and ansible-core only.
"""

from __future__ import annotations

import json
import re
import socket
import ssl
import time
import uuid

from http.client import HTTPException
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urljoin, urlsplit

from ansible.module_utils.common.text.converters import to_native, to_text
from ansible.module_utils.basic import env_fallback
from ansible.module_utils.urls import ConnectionError as UrlsConnectionError
from ansible.module_utils.urls import SSLValidationError, open_url

API = "/api/v2"
# What an address copied from an API call may end with.
_API_SUFFIXES = ("/api/v1", "/api/v2")

# A run's states, as the server's queue names them (src/server/runs/queue.ts).
ACTIVE_STATES = ("queued", "running", "waiting")
FINAL_STATES = ("succeeded", "failed", "cancelled", "lost")
FAILED_STATES = ("failed", "cancelled", "lost")

# Answers worth asking again for a read (or a write with an idempotency key): the server or a proxy in front of it was busy.
_RETRY_STATUS = (502, 503, 504)

# How many redirects of one read are followed (never to another server: see _next).
_MAX_REDIRECTS = 5

# A run start sent again with its key gets the same run for a day: asked again for less than that.
_START_SECONDS = 6 * 60 * 60
# What an ended run did is asked for at least this long, however little of wait_timeout is left.
_READ_SECONDS = 60


def connection_argument_spec():
    """The options every module takes to reach the server (see the connection doc fragment)."""
    return dict(
        url=dict(type="str", fallback=(env_fallback, ["AFS_URL"])),
        token=dict(type="str", no_log=True, fallback=(env_fallback, ["AFS_TOKEN"])),
        validate_certs=dict(type="bool", default=True, fallback=(env_fallback, ["AFS_VALIDATE_CERTS"])),
        ca_path=dict(type="path", fallback=(env_fallback, ["AFS_CA_PATH"])),
        timeout=dict(type="int", default=30),
    )


class AFSError(Exception):
    """The server refused a request, or could not be reached.

    ``status`` is the HTTP status (0 when there was no answer), ``error`` the server's error code
    (``not_found``, ``taken``, ``invalid``...) and ``body`` the parsed answer, when it was JSON.
    ``no_answer`` tells a server that is away (or a proxy that says so) from one that refuses: only
    the first is worth asking again. ``run`` is what is known of the run the request was about.
    The message never carries the token: only the method, the path and what the server said.
    """

    def __init__(self, message, status=0, error=None, body=None, no_answer=False, run=None):
        super(AFSError, self).__init__(message)
        self.message = message
        self.status = status
        self.error = error
        self.body = body if isinstance(body, dict) else {}
        self.no_answer = no_answer
        self.run = run or {}

    def __str__(self):
        return self.message


class AFSClient(object):
    """A small client of the Ansible Flow Server API.

    Paths are given without the ``/api/v2`` prefix. JSON answers are parsed; 204 gives None.
    Reads are asked again on connection errors and 502/503/504, a few times; so are run starts, whose
    idempotency key keeps a resend from starting a second run.
    Before its first request it asks the server which API versions it speaks, and stops when v2 is
    not among them: an older server answers these addresses with another meaning, or its web page.
    """

    def __init__(self, url, token, validate_certs=True, ca_path=None, timeout=30, retries=2, retry_delay=2.0,
                 sleep=time.sleep):
        if not url:
            raise AFSError("No server address: set url or the AFS_URL environment variable")
        if not token:
            raise AFSError("No access token: set token or the AFS_TOKEN environment variable")
        self.base = url.rstrip("/")
        for suffix in _API_SUFFIXES:
            if self.base.endswith(suffix):
                self.base = self.base[: -len(suffix)]
        self._speaks_v2 = False
        self._token = token
        self.validate_certs = validate_certs
        self.ca_path = ca_path
        if ca_path and validate_certs and self.base.lower().startswith("https:"):
            try:
                ssl.create_default_context(cafile=ca_path)
            except (OSError, ValueError) as e:
                raise AFSError("ca_path %s cannot be used: %s" % (
                    ca_path, getattr(e, "strerror", None) or to_text(e)))
        self.timeout = timeout
        self.retries = retries
        self.retry_delay = retry_delay
        self._sleep = sleep

    @classmethod
    def from_module(cls, module):
        p = module.params
        try:
            return cls(p["url"], p["token"], p["validate_certs"], p.get("ca_path"), p["timeout"])
        except AFSError as e:
            module.fail_json(msg=to_native(e))

    # --- the request itself

    def page_url(self, path):
        """An address of the server's pages (not the API), such as a run's page."""
        return self.base + path

    def _scrub(self, text):
        """Never let the token into an error message, whatever the server echoed."""
        text = to_text(text, errors="surrogate_or_strict")
        return text.replace(self._token, "********") if self._token else text

    def _need_v2(self):
        """Stops, before anything is written, at a server without /api/v2 (before 2.0)."""
        if self._speaks_v2:
            return
        try:
            meta = self._send("GET", "/api/meta")
        except AFSError as e:
            if e.status not in (404, 410):
                raise
            meta = None
        # A 1.x server may answer an address it does not know with its web page: not a dict.
        meta = meta if isinstance(meta, dict) else {}
        apis = meta.get("apis")
        if not isinstance(apis, dict) or "v2" not in apis:
            raise AFSError(
                "%s does not speak /api/v2%s: this collection needs Ansible Flow Server 2.0 or newer. "
                "Use the collection of the server's own version" % (
                    self.base, " (it is version %s)" % meta["version"] if meta.get("version") else ""),
                error="unsupported_server")
        self._speaks_v2 = True

    def request(self, method, path, body=None, query=None, raw=False, idempotency_key=None):
        self._need_v2()
        return self._send(method, API + path, body=body, query=query, raw=raw, idempotency_key=idempotency_key)

    def _send(self, method, path, body=None, query=None, raw=False, idempotency_key=None):
        url = self.base + path
        if query:
            params = dict((k, v) for k, v in query.items() if v is not None)
            if params:
                url += "?" + urlencode(params)
        headers = {
            "Authorization": "Bearer %s" % self._token,
            "Accept": "text/plain" if raw else "application/json",
            "User-Agent": "chistokhinsv.ansible_flow",
        }
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key
        data = None
        if body is not None:
            data = json.dumps(body)
            headers["Content-Type"] = "application/json"
        where = "%s %s" % (method, path)
        attempts = 1 + (self.retries if method == "GET" or idempotency_key else 0)
        for attempt in range(attempts):
            last = attempt == attempts - 1
            try:
                resp = self._open(url, data, headers, method)
                status = resp.getcode()
                content = resp.read()
                return self._answer(status, content, raw)
            except HTTPError as e:
                if e.code in _RETRY_STATUS and not last:
                    self._sleep(self.retry_delay)
                    continue
                refusal = self._refusal(where, e)
                # A resend that arrived while the first request is still being answered.
                if refusal.error == "idempotency_in_progress" and not last:
                    self._sleep(self.retry_delay)
                    continue
                refusal.no_answer = e.code in _RETRY_STATUS or refusal.error == "idempotency_in_progress"
                raise refusal
            except SSLValidationError as e:
                raise AFSError(
                    "%s: the server's certificate could not be checked (%s). Set ca_path to the CA "
                    "that signed it, or validate_certs: false for a lab server" % (where, self._scrub(to_text(e))))
            except (URLError, UrlsConnectionError, socket.timeout, OSError, HTTPException) as e:
                if not last:
                    self._sleep(self.retry_delay)
                    continue
                raise AFSError("%s: cannot reach %s: %s" % (where, self.base, self._scrub(to_text(e))),
                               no_answer=True)
        raise AFSError("%s: no answer" % where)  # not reached

    def _open(self, url, data, headers, method):
        for hop in range(_MAX_REDIRECTS + 1):
            try:
                return open_url(
                    url,
                    data=data,
                    headers=headers,
                    method=method,
                    validate_certs=self.validate_certs,
                    ca_path=self.ca_path,
                    timeout=self.timeout,
                    follow_redirects="none",
                    use_proxy=True,
                    # A netrc entry for this host would replace the token's Authorization header.
                    use_netrc=False,
                )
            except HTTPError as e:
                if e.code not in (301, 302, 303, 307, 308) or hop == _MAX_REDIRECTS:
                    raise
                url = self._next(url, e, method)

    def _next(self, url, e, method):
        """Where a redirect goes, when it may be followed.

        open_url follows a redirect with every header, the token too, to whatever host it names. So
        it follows none, and only this server is asked again: its own address, or the same host over
        https in place of http. A write is not sent twice.
        """
        location = e.headers.get("location") if e.headers else None
        if not location:
            raise e
        to = urljoin(url, location)
        was, now = urlsplit(url), urlsplit(to)
        same = (was.scheme, was.netloc) == (now.scheme, now.netloc)
        upgraded = was.scheme == "http" and now.scheme == "https" and was.hostname == now.hostname
        if method == "GET" and (same or upgraded):
            return to
        raise AFSError(
            "%s redirects to %s://%s: the token is not sent there. If that is the server's address, set url to it" % (
                self.base, now.scheme, now.netloc.rsplit("@", 1)[-1]), status=e.code)

    @staticmethod
    def _answer(status, content, raw):
        if status == 204 or not content:
            return "" if raw else None
        text = to_text(content, errors="surrogate_or_replace")
        if raw:
            return text
        try:
            return json.loads(text)
        except ValueError:
            return text

    def _refusal(self, where, e):
        body = {}
        try:
            content = e.read()
            body = json.loads(to_text(content, errors="surrogate_or_replace")) if content else {}
        except Exception:  # pylint: disable=broad-except
            body = {}
        if not isinstance(body, dict):
            body = {}
        error = body.get("error")
        said = body.get("message") or error or getattr(e, "reason", None) or "no reason given"
        message = "%s answered %s%s: %s" % (where, e.code, " %s" % error if error else "", self._scrub(said))
        problems = body.get("problems")
        if isinstance(problems, list) and len(problems) > 1:
            extra = "; ".join(self._scrub(p.get("message", "")) for p in problems[1:] if isinstance(p, dict))
            if extra:
                message += " (also: %s)" % extra
        return AFSError(message, status=e.code, error=error, body=body)

    # --- verbs

    def get(self, path, query=None, missing_ok=False):
        try:
            return self.request("GET", path, query=query)
        except AFSError as e:
            if missing_ok and e.status == 404:
                return None
            raise

    def text(self, path):
        return self.request("GET", path, raw=True)

    def post(self, path, body=None):
        return self.request("POST", path, body=body if body is not None else {})

    def patch(self, path, body):
        return self.request("PATCH", path, body=body)

    def delete(self, path, missing_ok=True):
        try:
            self.request("DELETE", path)
            return True
        except AFSError as e:
            if missing_ok and e.status == 404:
                return False
            raise

    # --- finding things by key or name

    def workspace(self, key_or_id):
        """A workspace by key or id; None when there is none."""
        return self.get("/workspaces/%s" % seg(key_or_id), missing_ok=True)

    def need_workspace(self, key_or_id):
        found = self.workspace(key_or_id)
        if not found:
            raise AFSError("There is no workspace %s (or the token may not see it)" % key_or_id, status=404,
                           error="not_found")
        return found

    def project(self, workspace, key_or_id):
        """A project of a workspace by key or id; None when there is none."""
        for p in self.get("/workspaces/%s/projects" % seg(workspace)) or []:
            if key_or_id in (p.get("key"), p.get("id")):
                return p
        return None

    def need_project(self, workspace, key_or_id):
        found = self.project(workspace, key_or_id)
        if not found:
            raise AFSError("Workspace %s has no project %s" % (workspace, key_or_id), status=404,
                           error="not_found")
        return found

    def operation(self, project_id, name_or_id):
        for c in self.get("/projects/%s/operations" % seg(project_id)) or []:
            if _named(c, name_or_id):
                return c
        return None

    def need_operation(self, project_id, name_or_id, where=""):
        found = self.operation(project_id, name_or_id)
        if not found:
            raise AFSError("There is no operation %s%s" % (name_or_id, where), status=404,
                           error="not_found")
        return found

    def credential(self, workspace, name_or_id):
        for c in self.get("/workspaces/%s/credentials" % seg(workspace)) or []:
            if _named(c, name_or_id):
                return c
        return None

    def credential_id(self, workspace, name_or_id):
        found = self.credential(workspace, name_or_id)
        if not found:
            raise AFSError("Workspace %s has no credential %s" % (workspace, name_or_id), status=404,
                           error="not_found")
        return found["id"]

    def environment_id(self, workspace, name_or_id):
        for env in self.get("/workspaces/%s/environments" % seg(workspace)) or []:
            if _named(env, name_or_id):
                return env["id"]
        raise AFSError("Workspace %s has no execution environment %s" % (workspace, name_or_id), status=404,
                       error="not_found")

    def resolve_config(self, operation, workspace=None, project=None):
        """An operation by id, or by name in a project of a workspace."""
        if workspace and project:
            proj = self.need_project(workspace, project)
            return self.need_operation(proj["id"], operation, " in %s/%s" % (workspace, project))
        if workspace or project:
            raise AFSError("Name both workspace and project to find an operation by name")
        found = self.get("/operations/%s" % seg(operation), missing_ok=True)
        if not found:
            raise AFSError("There is no operation with id %s: to find one by name, give workspace "
                           "and project too" % operation, status=404, error="not_found")
        return found

    # --- runs

    def run(self, run_id):
        path = "/runs/%s" % seg(run_id)
        found = self.get(path)
        if not isinstance(found, dict):
            raise AFSError("GET %s: the answer is not a run but another page (a proxy's?)" % path, no_answer=True)
        return found

    def run_view(self, run_id):
        """How the run went, as the designer shows it; None before it started."""
        return self.get("/runs/%s/view" % seg(run_id), missing_ok=True)

    def run_approvals(self, run_id):
        return self.get("/runs/%s/approvals" % seg(run_id)) or []

    def start_run(self, path, check_path, body, wait=0, clock=time.monotonic):
        """Starts a run of the plan the server says these values make now, and of no other.

        The server wants a program's real run to name its plan (``expect``). When the commit, the
        inventory or the devices move between the two requests, it refuses and nothing runs.

        A start whose answer was lost may have made a run. It is sent again under the same key,
        which gives that run and never makes a second one, for up to ``wait`` seconds.
        """
        checked = self.post(check_path, body)
        body = dict(body, expect=checked["expect"])
        key = str(uuid.uuid4())
        try:
            return ask_until(lambda: self.request("POST", path, body=body, idempotency_key=key),
                             clock() + min(wait, _START_SECONDS), 5, self._sleep, clock)
        except AFSError as e:
            if e.no_answer:
                e.message += (". Whether this started a run is not known: look at the server's runs before "
                              "you start it again")
            raise

    def run_url(self, run_id):
        return self.page_url("/runs/%s" % seg(run_id))


def seg(value):
    """One path segment, quoted."""
    return quote(to_text(value), safe="")


def end_refused(module, e, result):
    """Ends a module that makes something with what the server refused.

    In check mode an earlier task made nothing, so the workspace, project, operation or credential
    this one names can be missing only for that: a playbook that sets a new server up stopped at its
    second task. It says so and answers that it would change something.
    """
    msg = to_native(e)
    if module.check_mode and module.params.get("state") == "present" and e.status == 404 and e.error == "not_found":
        module.warn("%s: in check mode an earlier task of this play may be the one that makes it. "
                    "This task was not checked further" % msg)
        after = dict(state="made, not checked further: %s" % msg)
        module.exit_json(changed=True, diff=dict(before={}, after=after), **{result: None})
    module.fail_json(msg=msg, status=e.status, error=e.error)


# --- compare and patch

_SHORT_COMMIT = re.compile(r"^[0-9a-f]{7,40}$")


def kept_text(value):
    """A text as the server keeps it: it takes the blanks and line ends around one away."""
    return to_text(value).strip()


def _named(thing, name_or_id):
    return name_or_id == thing.get("id") or kept_text(name_or_id) == kept_text(thing.get("name") or "")


def _same_field(field, have, want, unordered):
    """``_same`` for one field of an object. Both sides are read as the server keeps texts, so one
    that kept the blanks compares right too. Only a field's own text: a start value keeps its own."""
    if not isinstance(want, str):
        return _same(have, want, unordered)
    have, want = kept_text(have or ""), kept_text(want)
    # A short commit is kept as its full id.
    if field == "commit" and _SHORT_COMMIT.match(want.lower()):
        return have.lower().startswith(want.lower())
    return have == want


def _same(have, want, unordered=False):
    if isinstance(want, dict):
        if not isinstance(have, dict) or set(have) != set(want):
            return False
        return all(_same(have[k], want[k]) for k in want)
    if isinstance(want, list):
        if not isinstance(have, list) or len(have) != len(want):
            return False
        if unordered:
            return sorted(json.dumps(x, sort_keys=True) for x in have) == sorted(
                json.dumps(x, sort_keys=True) for x in want)
        return all(_same(h, w) for h, w in zip(have, want))
    return have == want


def changes_between(current, wanted, nullable=(), unordered=()):
    """What a PATCH must send to make ``current`` what ``wanted`` asks.

    ``wanted`` maps API field names to the values the user gave; None means "not given" and is
    left as it is. For a ``nullable`` field, an empty string asks to clear it: it compares equal
    to an absent field and is sent as null. ``unordered`` lists are compared as sets.
    """
    out = {}
    current = current or {}
    for field, want in wanted.items():
        if want is None:
            continue
        have = current.get(field)
        if field in nullable and isinstance(want, str) and not kept_text(want):
            if have not in (None, ""):
                out[field] = None
            continue
        if not _same_field(field, have, want, field in unordered):
            out[field] = want
    return out


def diff_of(current, changes, hidden=()):
    """A ``--diff`` before/after of the changed fields; ``hidden`` ones show as ``********``."""
    before, after = {}, {}
    for field, value in changes.items():
        before[field] = "********" if field in hidden else (current or {}).get(field)
        after[field] = "********" if field in hidden else value
    return dict(before=before, after=after)


def _masked(values, hidden):
    return dict((k, "********" if k in hidden else v) for k, v in values.items())


def ensure_present(check_mode, current, wanted, create, update, nullable=(), unordered=(), hidden=(), force=None):
    """Makes an object as ``wanted`` says: creates it when ``current`` is None, else patches only
    the fields that differ.

    ``create()`` makes it (and gets nothing: the caller knows its body); ``update(changes)`` sends
    the PATCH. ``force`` adds fields sent even when they compare equal (a write-only secret).
    Returns ``(changed, object, diff)``; in check mode nothing is sent and the object is what it
    would be.
    """
    if current is None:
        shown = dict((k, v) for k, v in wanted.items() if v is not None and v != "")
        diff = dict(before={}, after=_masked(shown, hidden))
        if check_mode:
            return True, shown, diff
        return True, create(), diff
    changes = changes_between(current, wanted, nullable, unordered)
    if force:
        changes.update(force)
    if not changes:
        return False, current, dict(before={}, after={})
    diff = diff_of(current, changes, hidden)
    if check_mode:
        after = dict(current)
        after.update(dict((k, v) for k, v in changes.items() if k not in hidden))
        return True, after, diff
    after = update(changes)
    if _unmoved(current, after, changes, hidden):
        return False, after, dict(before={}, after={})
    return True, after, diff


def _unmoved(before, after, changes, hidden):
    """Whether the server, asked for ``changes``, answers with what it had: it writes them its way."""
    if not isinstance(after, dict) or any(f in hidden or f not in after for f in changes):
        return False
    return all(_same(before.get(f), after[f]) for f in changes)


def ensure_absent(check_mode, current, delete):
    """Deletes an object when there is one. Returns ``(changed, diff)``."""
    if current is None:
        return False, dict(before={}, after={})
    if not check_mode:
        delete()
    return True, dict(before=current, after={})


# --- inputs of a launch or a schedule


def input_text(value):
    """A launch takes each input as text and reads it as the input's type: a host list as names
    separated by commas (it reads no JSON), another list as JSON or comma-separated items, a dict
    as JSON, booleans as true/false, numbers as digits. A list of plain names (no comma, quote or
    bracket in them) goes as names separated by commas, which both kinds of list read."""
    if isinstance(value, str):
        return value
    if isinstance(value, (list, tuple)) and all(
        isinstance(v, str) and v.strip() and not any(c in v for c in (",", "[", "]", '"', "'")) for v in value
    ):
        return ", ".join(v.strip() for v in value)
    return json.dumps(value)


def input_texts(inputs):
    """An input that is null (an Ansible variable nobody set) is not given: as text it reached the
    devices as the word "null"."""
    return dict((k, input_text(v)) for k, v in (inputs or {}).items() if v is not None)


# --- a run's outcome


def host_outcomes(view):
    """Each host's end, from a run's view: ok, failed (with the reason) or unreachable."""
    summary = (view or {}).get("summary") or {}
    failed = summary.get("outcome") or {}
    unreachable = set(summary.get("unreachable") or [])
    hosts = list(summary.get("hosts") or [])
    hosts += [h for h in list(failed) + sorted(unreachable) if h not in hosts]
    out = {}
    for host in hosts:
        if host in unreachable:
            out[host] = dict(status="unreachable")
        elif host in failed:
            out[host] = dict(status="failed", reason=failed[host])
        else:
            out[host] = dict(status="ok")
    return out


def ask_until(ask, deadline, interval, sleep, clock):
    """What ``ask`` gives, asked again until the deadline while the server gives no answer. A refusal
    ends it at once: asking again would be refused again."""
    while True:
        try:
            return ask()
        except AFSError as e:
            left = deadline - clock()
            if not e.no_answer or left <= 0:
                raise
            sleep(min(max(interval, 1), left))


def wait_for_run(client, run_id, timeout, interval, through_approvals=False, sleep=time.sleep,
                 clock=time.monotonic, number=None):
    """Asks for the run until it ends, or waits for an approval, or the time is up.

    Returns ``(run, timed_out)``. A run that waits for an approval is returned at once unless
    ``through_approvals``: then the wait goes on while someone decides.

    A server that is away meanwhile (it restarts, say) says nothing of the run, which goes on: it is
    asked again until the time is up. Without an answer the error says that the result is not known.
    """
    deadline = clock() + max(timeout, 0)
    while True:
        try:
            run = ask_until(lambda: client.run(run_id), deadline, interval, sleep, clock)
        except AFSError as e:
            url = client.run_url(run_id)
            e.run = dict(id=run_id, number=number, url=url, state="unknown")
            e.message = "The result of run %s is not known: it may still go, or have ended well or not. See %s (%s)" % (
                run_id if number is None else number, url, e.message)
            raise
        number = run.get("number", number)
        state = run.get("state")
        if state in FINAL_STATES:
            return run, False
        if state == "waiting" and not through_approvals:
            return run, False
        left = deadline - clock()
        if left <= 0:
            return run, True
        sleep(min(max(interval, 1), left))


def wait_result(client, run, timeout, interval, through_approvals=False, sleep=time.sleep,
                clock=time.monotonic):
    """Waits for the run and gives what the run modules return about it, with ``timed_out``."""
    deadline = clock() + max(timeout, 0)
    run, timed_out = wait_for_run(client, run["id"], timeout, interval, through_approvals, sleep, clock,
                                  number=run.get("number"))
    try:
        result = ask_until(lambda: run_result(client, run), max(deadline, clock() + _READ_SECONDS), interval,
                           sleep, clock)
    except AFSError as e:
        url = client.run_url(run["id"])
        e.run = dict(id=run["id"], number=run.get("number"), url=url, state=run.get("state"))
        e.message = "Run %s is %s, but what its hosts did could not be read. See %s (%s)" % (
            run.get("number"), run.get("state"), url, e.message)
        raise
    result["timed_out"] = timed_out
    return result


def run_result(client, run, with_view=True):
    """What the run modules return about one run."""
    run_id = run["id"]
    view = client.run_view(run_id) if with_view else None
    out = dict(
        run=run,
        id=run_id,
        number=run.get("number"),
        state=run.get("state"),
        url=client.run_url(run_id),
        hosts=host_outcomes(view),
        summary=(view or {}).get("summary"),
        # What the run gave back (its flow's outputs), per host.
        outputs=((view or {}).get("summary") or {}).get("outputs") or {},
        approvals=client.run_approvals(run_id) if run.get("state") == "waiting" else [],
    )
    if run.get("error"):
        out["error"] = run["error"]
    return out


# --- approvals


def decide_approval(client, run_id, node, decision, comment=None, check_mode=False, evidence_version=None):
    """Decides a run's approval, once.

    Returns ``(changed, gate)``. Already decided the same way: unchanged. Decided otherwise, timed
    out, or not this person's to decide: AFSError with the reason.

    ``evidence_version``: the version of the evidence the decider reviewed (AFS-446). A version
    that is not the approval's fails before anything is sent. An approval that was waiting before
    the server kept evidence must name one: its facts are read anew, and a decision is never of
    facts nobody saw.
    """
    gates = client.run_approvals(run_id)
    gate = None
    for g in gates:
        n = g.get("node") or {}
        if node in (n.get("key"), n.get("id")):
            gate = g
            break
    if gate is None:
        reached = ", ".join(sorted((g.get("node") or {}).get("key", "?") for g in gates)) or "none"
        raise AFSError("Run %s did not reach the approval %s (approvals reached: %s)" % (run_id, node, reached),
                       status=404, error="not_found")
    status = gate.get("status")
    if status == decision:
        return False, gate
    if status != "waiting":
        by = gate.get("decidedBy")
        raise AFSError("The approval %s of run %s is %s%s, not %s" % (
            node, run_id, status, " by %s" % by if by else "", decision), status=409, error="decided", body=gate)
    if not gate.get("mayDecide", True):
        raise AFSError("You may not decide the approval %s of run %s: %s" % (
            node, run_id, gate.get("why") or "no reason given"), status=403, error="forbidden", body=gate)
    evidence = gate.get("evidence") or {}
    current = evidence.get("version")
    if evidence_version is not None and current and evidence_version != current:
        raise AFSError("The evidence of the approval %s of run %s is now version %s, not %s: review it again, "
                       "then decide" % (node, run_id, current, evidence_version),
                       status=409, error="evidence_changed", body=gate)
    if evidence_version is None and current and evidence.get("state") == "current":
        raise AFSError("The approval %s of run %s was waiting before the server kept its evidence: review the "
                       "earlier check as it is now (version %s), then pass it as evidence_version"
                       % (node, run_id, current), status=409, error="evidence_required", body=gate)
    if check_mode:
        after = dict(gate)
        after["status"] = decision
        return True, after
    body = dict(decision=decision)
    if comment is not None:
        body["comment"] = comment
    if evidence_version is not None:
        body["evidenceVersion"] = evidence_version
    node_id = (gate.get("node") or {}).get("id") or node
    return True, client.post("/runs/%s/approvals/%s" % (seg(run_id), seg(node_id)), body)
