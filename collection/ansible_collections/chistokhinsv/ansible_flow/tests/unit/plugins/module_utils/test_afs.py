# -*- coding: utf-8 -*-
# Copyright (c) 2026 Sergei Chistokhin
# MIT License (see https://opensource.org/license/mit)

from __future__ import annotations

import io
import json
import socket

from http.client import IncompleteRead
from urllib.error import HTTPError

import pytest

from ansible_collections.chistokhinsv.ansible_flow.plugins.module_utils import afs
from ansible_collections.chistokhinsv.ansible_flow.plugins.module_utils.afs import (
    AFSClient,
    AFSError,
    changes_between,
    decide_approval,
    diff_of,
    end_refused,
    ensure_present,
    host_outcomes,
    input_texts,
    run_result,
    wait_for_run,
    wait_result,
)

TOKEN = "afs_t0ken_s3cret_value"
URL = "https://afs.example.net"


class FakeResponse(object):
    def __init__(self, status, body):
        self.status = status
        self.body = body

    def getcode(self):
        return self.status

    def read(self):
        if self.body is None:
            return b""
        return self.body if isinstance(self.body, bytes) else json.dumps(self.body).encode()


def http_error(url, status, body):
    content = json.dumps(body).encode() if not isinstance(body, bytes) else body
    return HTTPError(url, status, "refused", {}, io.BytesIO(content))


@pytest.fixture
def calls(monkeypatch):
    """Records each request and answers from a queue of (status, body) or exceptions."""
    state = dict(answers=[], seen=[], meta=(200, {"version": "2.0.0", "apis": {"v2": {}, "v1": {}}}))

    def fake_open_url(url, data=None, headers=None, method=None, **kwargs):
        # Which API versions the server speaks: asked once before the first request, not recorded.
        if url.endswith("/api/meta"):
            status, body = state["meta"]
            if status >= 400:
                raise http_error(url, status, body)
            return FakeResponse(status, body)
        state["seen"].append(dict(url=url, data=json.loads(data) if data else None, headers=headers,
                                  method=method, kwargs=kwargs))
        answer = state["answers"].pop(0)
        if isinstance(answer, Exception):
            raise answer
        status, body = answer
        if status >= 400:
            raise http_error(url, status, body)
        return FakeResponse(status, body)

    monkeypatch.setattr(afs, "open_url", fake_open_url)
    return state


def client(**kwargs):
    return AFSClient(URL, TOKEN, sleep=lambda s: None, **kwargs)


# --- the client


def test_request_sends_bearer_token_and_json(calls):
    calls["answers"].append((201, {"id": "r1"}))
    out = client().post("/operations/c1/launch", {"mode": "check"})
    assert out == {"id": "r1"}
    seen = calls["seen"][0]
    assert seen["url"] == URL + "/api/v2/operations/c1/launch"
    assert seen["method"] == "POST"
    assert seen["headers"]["Authorization"] == "Bearer " + TOKEN
    assert seen["headers"]["Content-Type"] == "application/json"
    assert seen["data"] == {"mode": "check"}
    assert seen["kwargs"]["validate_certs"] is True
    assert seen["kwargs"]["timeout"] == 30
    # A netrc entry for the host would be sent in place of the token.
    assert seen["kwargs"]["use_netrc"] is False


@pytest.mark.parametrize("suffix", ["/api/v1/", "/api/v2"])
def test_base_url_with_api_prefix_and_query(calls, suffix):
    calls["answers"].append((200, []))
    AFSClient(URL + suffix, TOKEN).get("/runs", query={"state": "failed", "project": None, "limit": 5})
    url = calls["seen"][0]["url"]
    assert url.startswith(URL + "/api/v2/runs?")
    assert "state=failed" in url and "limit=5" in url and "project" not in url


@pytest.mark.parametrize("meta", [
    (404, {"error": "not_found", "message": "Nothing at /api/meta"}),
    (200, b"<!doctype html><title>Ansible Flow Server</title>"),
    (200, {"version": "3.0.0", "apis": {"v3": {}}}),
])
def test_a_server_without_v2_is_refused_before_any_write(calls, meta):
    calls["meta"] = meta
    with pytest.raises(AFSError) as e:
        client().post("/workspaces", {"key": "network"})
    assert "does not speak /api/v2" in str(e.value)
    assert calls["seen"] == []


def test_a_run_starts_with_the_plan_the_server_shows(calls):
    calls["answers"].extend([(200, {"plan": {}, "expect": "sha256:ab"}), (201, {"id": "r1"})])
    out = client().start_run("/operations/c1/launch", "/operations/c1/check", {"mode": "real"})
    assert out == {"id": "r1"}
    check, launch = calls["seen"]
    assert check["url"].endswith("/api/v2/operations/c1/check") and check["data"] == {"mode": "real"}
    assert launch["data"] == {"mode": "real", "expect": "sha256:ab"}
    assert launch["headers"]["Idempotency-Key"]


def test_a_run_start_is_resent_with_its_key(calls):
    calls["answers"].extend([
        (200, {"plan": {}, "expect": "sha256:ab"}),
        socket.timeout("timed out"),
        (409, {"error": "idempotency_in_progress", "message": "ask again"}),
        (201, {"id": "r1"}),
    ])
    assert client().start_run("/runs/r0/relaunch", "/runs/r0/relaunch/check", {})["id"] == "r1"
    assert len(set(c["headers"]["Idempotency-Key"] for c in calls["seen"][1:])) == 1


def test_a_changed_plan_is_not_run_again_by_itself(calls):
    calls["answers"].extend([
        (200, {"plan": {}, "expect": "sha256:ab"}),
        (409, {"error": "plan_changed", "message": "What this would run changed", "expect": "sha256:cd"}),
    ])
    with pytest.raises(AFSError) as e:
        client().start_run("/operations/c1/launch", "/operations/c1/check", {})
    assert e.value.error == "plan_changed"
    assert len(calls["seen"]) == 2


def test_204_gives_none(calls):
    calls["answers"].append((204, None))
    assert client().request("DELETE", "/grants/g1") is None


def test_error_carries_server_reason_and_code(calls):
    calls["answers"].append((409, {"error": "taken", "message": "The workspace has a credential \"x\" already"}))
    with pytest.raises(AFSError) as e:
        client().post("/workspaces/net/credentials", {"name": "x"})
    assert e.value.status == 409
    assert e.value.error == "taken"
    assert "POST /api/v2/workspaces/net/credentials answered 409 taken" in str(e.value)
    assert "already" in str(e.value)


def test_error_never_contains_the_token(calls):
    # A server (or a proxy) that echoes the header back must not leak it into the message.
    calls["answers"].append((401, {"error": "unauthorized", "message": "Bad token Bearer " + TOKEN}))
    with pytest.raises(AFSError) as e:
        client().get("/session")
    assert TOKEN not in str(e.value)
    assert TOKEN not in repr(e.value.args)
    assert "********" in str(e.value)


def test_unreachable_server_message_has_no_token(calls):
    calls["answers"].extend([socket.timeout("timed out with " + TOKEN)] * 3)
    with pytest.raises(AFSError) as e:
        client().get("/runs/r1")
    assert e.value.status == 0
    assert "cannot reach" in str(e.value)
    assert TOKEN not in str(e.value)


def test_reads_are_retried_on_busy_answers(calls):
    calls["answers"].extend([(503, {"error": "busy"}), (200, {"id": "r1", "state": "running"})])
    assert client().get("/runs/r1")["state"] == "running"
    assert len(calls["seen"]) == 2


def test_writes_are_not_retried(calls):
    calls["answers"].extend([(503, {"error": "busy"}), (201, {"id": "r2"})])
    with pytest.raises(AFSError):
        client().post("/operations/c1/launch", {})
    assert len(calls["seen"]) == 1


def test_missing_ok_gives_none_on_404(calls):
    calls["answers"].append((404, {"error": "not_found", "message": "No such workspace"}))
    assert client().workspace("nope") is None


def test_problems_of_a_refused_launch_are_listed(calls):
    calls["answers"].append((422, {"error": "not_ready", "message": "devices is required",
                                   "problems": [{"message": "devices is required"},
                                                {"message": "No inventory"}]}))
    with pytest.raises(AFSError) as e:
        client().post("/operations/c1/launch", {})
    assert "devices is required" in str(e.value) and "No inventory" in str(e.value)


def redirect(url, to, status=302):
    return HTTPError(url, status, "Found", {"location": to}, io.BytesIO(b""))


@pytest.mark.parametrize("to", [
    "https://elsewhere.example.org/api/v2/runs/r1",
    "https://afs.example.net:8443/api/v2/runs/r1",
    "http://afs.example.net/api/v2/runs/r1",
    "//elsewhere.example.org/api/v2/runs/r1",
])
def test_the_token_does_not_follow_a_redirect_elsewhere(calls, to):
    calls["answers"].append(redirect(URL, to))
    with pytest.raises(AFSError, match="the token is not sent there.*set url to it"):
        client().get("/runs/r1")
    assert [c["url"] for c in calls["seen"]] == [URL + "/api/v2/runs/r1"]
    # open_url itself would send every header along.
    assert calls["seen"][0]["kwargs"]["follow_redirects"] == "none"


def test_a_redirect_of_the_same_server_is_followed_for_reads_only(calls):
    calls["answers"] += [redirect(URL, "/afs/api/v2/runs/r1", 308), (200, {"id": "r1"})]
    assert client().get("/runs/r1") == {"id": "r1"}
    assert calls["seen"][1]["url"] == URL + "/afs/api/v2/runs/r1"
    calls["answers"].append(redirect(URL, "/afs/api/v2/projects/p1", 308))
    with pytest.raises(AFSError, match="redirects to"):
        client().post("/projects/p1", {"name": "x"})
    assert len(calls["seen"]) == 3


def test_plain_http_that_redirects_to_https_is_followed(calls):
    calls["answers"] += [redirect(URL, URL + "/api/v2/runs/r1", 308), (200, {"id": "r1"})]
    plain = AFSClient("http://afs.example.net:8080", TOKEN, sleep=lambda s: None)
    assert plain.get("/runs/r1") == {"id": "r1"}


def test_a_wrong_ca_path_is_named(tmp_path):
    missing = tmp_path / "no-such-ca.pem"
    with pytest.raises(AFSError) as e:
        client(ca_path=str(missing))
    assert "ca_path %s cannot be used: No such file" % missing in e.value.message
    other = tmp_path / "notes.txt"
    other.write_text(u"not a certificate")
    with pytest.raises(AFSError) as e:
        client(ca_path=str(other))
    assert str(other) in e.value.message


def test_no_token_is_refused_before_any_request():
    with pytest.raises(AFSError) as e:
        AFSClient(URL, "")
    assert "AFS_TOKEN" in str(e.value)


def test_resolve_config_by_name(calls):
    calls["answers"].extend([
        (200, [{"id": "p1", "key": "edge"}]),
        (200, [{"id": "c1", "name": "Patch edge"}, {"id": "c2", "name": "Backup"}]),
    ])
    assert client().resolve_config("Patch edge", "network", "edge")["id"] == "c1"
    assert calls["seen"][0]["url"].endswith("/api/v2/workspaces/network/projects")
    assert calls["seen"][1]["url"].endswith("/api/v2/projects/p1/operations")


def test_path_segments_are_quoted(calls):
    calls["answers"].append((200, []))
    client().get("/workspaces/%s/projects" % afs.seg("a b/c"))
    assert calls["seen"][0]["url"].endswith("/workspaces/a%20b%2Fc/projects")


# --- compare and patch


def test_changes_only_what_differs():
    current = {"name": "Network", "description": "Edge", "selfApprove": False, "projects": 2}
    wanted = {"name": "Network", "description": "Edge and core", "selfApprove": None}
    assert changes_between(current, wanted) == {"description": "Edge and core"}


def test_empty_string_clears_a_nullable_field():
    assert changes_between({"limit": "edge-r1"}, {"limit": ""}, nullable=("limit",)) == {"limit": None}
    # Already empty (absent on the server): nothing to send.
    assert changes_between({}, {"limit": ""}, nullable=("limit",)) == {}


@pytest.mark.parametrize("have, want", [
    ("The core network", "The core network\n"),
    ("Hello", " Hello "),
    # A server that kept the blanks (an older or a newer one) has them too, or not.
    ("Hello\n", "Hello\n"),
    ("Hello\n", "Hello"),
])
def test_a_text_is_compared_as_the_server_keeps_it(have, want):
    for field in ("name", "description", "gitUrl", "gitRef", "cron", "timezone", "flowFile", "limit"):
        assert changes_between({field: have}, {field: want}, nullable=("description",)) == {}
    assert changes_between({"name": "Hello"}, {"name": "Hello there\n"}) == {"name": "Hello there\n"}


def test_blanks_alone_clear_and_a_short_commit_is_its_full_one():
    assert changes_between({}, {"description": " \n"}, nullable=("description",)) == {}
    assert changes_between({"description": "x"}, {"description": "\n"}, nullable=("description",)) == {
        "description": None}
    full = {"commit": "c300821e56a6" + "0" * 28}
    assert changes_between(full, {"commit": "C300821"}) == {}
    assert changes_between(full, {"commit": "c300822"}) == {"commit": "c300822"}
    # Start values keep their blanks on the server.
    assert changes_between({"inputs": {"motd": "hi"}}, {"inputs": {"motd": "hi\n"}}) != {}


def test_what_the_server_answers_as_it_was_is_no_change():
    current = {"id": "s1", "timezone": "UTC"}
    changed, obj, diff = ensure_present(False, current, {"timezone": ""}, None, lambda c: dict(current))
    assert (changed, diff) == (False, {"before": {}, "after": {}})
    # A secret is never answered: sending it is a change.
    changed, obj, diff = ensure_present(False, current, {}, None, lambda c: dict(current),
                                        hidden=("secret",), force={"secret": {"token": "x"}})
    assert changed


def test_a_name_with_blanks_finds_its_object(calls):
    calls["answers"].append((200, [{"id": "c1", "name": "Nightly backup"}]))
    assert client().operation("p1", " Nightly backup\n")["id"] == "c1"


def test_unordered_lists_and_nested_dicts():
    current = {"credentials": ["a", "b"], "inputs": {"devices": ["r1", "r2"], "n": 3}}
    assert changes_between(current, {"credentials": ["b", "a"]}, unordered=("credentials",)) == {}
    assert changes_between(current, {"credentials": ["b", "a"]}) == {"credentials": ["b", "a"]}
    assert changes_between(current, {"inputs": {"devices": ["r1", "r2"], "n": 3}}) == {}
    assert changes_between(current, {"inputs": {"devices": ["r1"], "n": 3}}) == {
        "inputs": {"devices": ["r1"], "n": 3}}


def test_ensure_present_patches_once_and_is_idempotent():
    sent = []
    current = {"id": "w1", "name": "Network", "description": "Edge"}

    def update(changes):
        sent.append(changes)
        return dict(current, **changes)

    changed, obj, diff = ensure_present(False, current, {"name": "Network", "description": "Core"},
                                        lambda: None, update)
    assert changed and sent == [{"description": "Core"}]
    assert diff == {"before": {"description": "Edge"}, "after": {"description": "Core"}}
    changed, obj, diff = ensure_present(False, obj, {"name": "Network", "description": "Core"},
                                        lambda: None, update)
    assert not changed and len(sent) == 1


def test_ensure_present_check_mode_sends_nothing():
    def fail(*args):
        raise AssertionError("nothing is sent in check mode")

    changed, obj, diff = ensure_present(True, None, {"name": "Edge", "description": None}, fail, fail)
    assert changed and obj == {"name": "Edge"}
    changed, obj, diff = ensure_present(True, {"name": "Edge"}, {"name": "Edge 2"}, fail, fail)
    assert changed and obj == {"name": "Edge 2"}


def test_forced_secret_is_sent_and_hidden_in_diff():
    sent = []
    current = {"id": "k1", "name": "netops-ssh", "fields": {"username": "netops"}}
    changed, obj, diff = ensure_present(
        False, current, {"name": "netops-ssh", "fields": {"username": "netops"}}, lambda: None,
        lambda changes: sent.append(changes) or current, hidden=("secret",),
        force={"secret": {"password": "hunter2"}})
    assert changed and sent == [{"secret": {"password": "hunter2"}}]
    assert "hunter2" not in json.dumps(diff)


def test_diff_of_masks_hidden_fields():
    assert diff_of({"secret": None}, {"secret": {"x": "y"}}, hidden=("secret",)) == {
        "before": {"secret": "********"}, "after": {"secret": "********"}}


def test_input_texts():
    # A host list reads names separated by commas, not JSON: plain names go that way.
    assert input_texts({"devices": ["r1", "r2"], "n": 30, "dry": True, "name": "edge", "opts": {"a": 1}}) == {
        "devices": "r1, r2", "n": "30", "dry": "true", "name": "edge", "opts": '{"a": 1}'}
    # Items a comma would split stay JSON (a list input reads it).
    assert input_texts({"words": ["a, b", "c"]}) == {"words": '["a, b", "c"]'}
    # A variable nobody set is not given; an empty text is.
    assert input_texts({"n": None, "note": ""}) == {"note": ""}


# --- a run's outcome and the wait


def test_host_outcomes():
    view = {"summary": {"hosts": ["r1", "r2", "r3"], "outcome": {"r2": "open port fail of [backup]"},
                        "unreachable": ["r3"]}}
    assert host_outcomes(view) == {
        "r1": {"status": "ok"},
        "r2": {"status": "failed", "reason": "open port fail of [backup]"},
        "r3": {"status": "unreachable"},
    }
    assert host_outcomes(None) == {}


class FakeRuns(object):
    """A client whose run goes through the given states, one per look."""

    def __init__(self, states):
        self.states = list(states)
        self.looks = 0

    def run(self, run_id):
        self.looks += 1
        state = self.states.pop(0) if len(self.states) > 1 else self.states[0]
        return {"id": run_id, "number": 7, "state": state}


class Clock(object):
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


@pytest.mark.parametrize("states,final", [
    (["queued", "running", "succeeded"], "succeeded"),
    (["queued", "running", "failed"], "failed"),
    (["running", "cancelled"], "cancelled"),
    (["running", "lost"], "lost"),
])
def test_wait_until_the_run_ends(states, final):
    clock = Clock()
    runs = FakeRuns(states)
    run, timed_out = wait_for_run(runs, "r1", 600, 5, sleep=clock.sleep, clock=clock)
    assert run["state"] == final and not timed_out
    assert runs.looks == len(states)


def test_wait_returns_at_an_approval():
    clock = Clock()
    runs = FakeRuns(["running", "waiting", "running", "succeeded"])
    run, timed_out = wait_for_run(runs, "r1", 600, 5, sleep=clock.sleep, clock=clock)
    assert run["state"] == "waiting" and not timed_out


def test_wait_through_approvals():
    clock = Clock()
    runs = FakeRuns(["running", "waiting", "waiting", "running", "succeeded"])
    run, timed_out = wait_for_run(runs, "r1", 600, 5, through_approvals=True, sleep=clock.sleep, clock=clock)
    assert run["state"] == "succeeded" and not timed_out


def test_wait_times_out():
    clock = Clock()
    runs = FakeRuns(["running"])
    run, timed_out = wait_for_run(runs, "r1", 30, 10, sleep=clock.sleep, clock=clock)
    assert timed_out and run["state"] == "running"
    assert clock.now == 30
    assert runs.looks == 4


class AwayRuns(FakeRuns):
    """A run whose server does not answer some of the looks: a None among the states, or an error."""

    def run(self, run_id):
        found = super(AwayRuns, self).run(run_id)
        if found["state"] is None:
            raise AFSError("GET /runs/r1: cannot reach it: Connection refused", no_answer=True)
        if isinstance(found["state"], Exception):
            raise found["state"]
        return found

    def run_url(self, run_id):
        return URL + "/runs/" + run_id


def test_wait_goes_on_while_the_server_is_away():
    clock = Clock()
    runs = AwayRuns(["running"] + [None] * 20 + ["running", "succeeded"])
    run, timed_out = wait_for_run(runs, "r1", 600, 5, sleep=clock.sleep, clock=clock)
    assert run["state"] == "succeeded" and not timed_out


def test_wait_without_an_answer_says_the_result_is_not_known():
    clock = Clock()
    with pytest.raises(AFSError) as e:
        wait_for_run(AwayRuns(["running", None]), "r1", 30, 5, sleep=clock.sleep, clock=clock)
    assert clock.now == 30
    assert "result of run 7 is not known" in str(e.value)
    assert e.value.run == {"id": "r1", "number": 7, "url": URL + "/runs/r1", "state": "unknown"}


@pytest.mark.parametrize("status", [401, 403, 404])
def test_a_refusal_ends_the_wait_at_once(status):
    clock = Clock()
    with pytest.raises(AFSError) as e:
        wait_for_run(AwayRuns(["running", AFSError("no", status=status)]), "r1", 600, 5, sleep=clock.sleep, clock=clock)
    assert e.value.status == status and clock.now == 5


def test_an_ended_run_is_read_though_the_server_goes_away_then():
    clock = Clock()
    runs = AwayRuns(["succeeded"])
    views = [AFSError("busy", status=503, no_answer=True), {"summary": {"hosts": ["r1"]}}]

    def run_view(run_id):
        found = views.pop(0)
        if isinstance(found, Exception):
            raise found
        return found

    runs.run_view = run_view
    out = wait_result(runs, {"id": "r1", "number": 7}, 10, 5, sleep=clock.sleep, clock=clock)
    assert out["state"] == "succeeded" and out["hosts"] == {"r1": {"status": "ok"}} and out["timed_out"] is False


@pytest.mark.parametrize("answer,away", [
    ((502, b"<html>Bad gateway</html>"), True),
    ((503, {"error": "unavailable"}), True),
    ((504, {}), True),
    (ConnectionResetError("reset"), True),
    (IncompleteRead(b"{"), True),
    ((200, b"<!doctype html><title>Back soon</title>"), True),
    ((401, {"error": "unauthorized"}), False),
    ((404, {"error": "not_found"}), False),
])
def test_what_is_no_answer_and_what_is_a_refusal(calls, answer, away):
    calls["answers"].extend([answer] * 3)
    with pytest.raises(AFSError) as e:
        client().run("r1")
    assert e.value.no_answer is away


def test_a_lost_start_is_sent_again_while_the_task_waits_and_under_one_key(calls):
    clock = Clock()
    calls["answers"].extend([(200, {"expect": "sha256:ab"})] + [ConnectionResetError("reset")] * 12 + [(201, {"id": "r1"})])
    c = AFSClient(URL, TOKEN, sleep=clock.sleep)
    assert c.start_run("/operations/c1/launch", "/operations/c1/check", {}, wait=600, clock=clock)["id"] == "r1"
    assert len(set(x["headers"]["Idempotency-Key"] for x in calls["seen"][1:])) == 1


def test_a_start_without_an_answer_says_a_run_may_have_started(calls):
    calls["answers"].extend([(200, {"expect": "sha256:ab"})] + [ConnectionResetError("reset")] * 3)
    with pytest.raises(AFSError) as e:
        client().start_run("/operations/c1/launch", "/operations/c1/check", {})
    assert "Whether this started a run is not known" in str(e.value)


# --- approvals


class FakeApprovals(object):
    def __init__(self, gates):
        self.gates = gates
        self.posted = []

    def run_approvals(self, run_id):
        return self.gates

    def post(self, path, body):
        self.posted.append((path, body))
        gate = dict(self.gates[0], status=body["decision"], decidedBy="dana")
        return gate


def gate(status, **more):
    out = {"id": "g1", "node": {"id": "01NODE", "key": "approve-change", "title": "Approve"}, "status": status,
           "mayDecide": status == "waiting"}
    out.update(more)
    return out


def test_approve_a_waiting_approval():
    client = FakeApprovals([gate("waiting")])
    changed, after = decide_approval(client, "r1", "approve-change", "approved", "CHG-1042")
    assert changed and after["status"] == "approved"
    assert client.posted == [("/runs/r1/approvals/01NODE", {"decision": "approved", "comment": "CHG-1042"})]


def test_already_decided_the_same_way_is_unchanged():
    client = FakeApprovals([gate("approved", decidedBy="dana")])
    changed, after = decide_approval(client, "r1", "approve-change", "approved")
    assert not changed and client.posted == []


def test_decided_otherwise_fails_with_who():
    client = FakeApprovals([gate("rejected", decidedBy="omar")])
    with pytest.raises(AFSError) as e:
        decide_approval(client, "r1", "01NODE", "approved")
    assert "rejected by omar" in str(e.value) and e.value.status == 409
    assert client.posted == []


def test_not_mine_to_decide_fails_with_the_reason():
    client = FakeApprovals([gate("waiting", mayDecide=False, why="Only netops may decide this approval")])
    with pytest.raises(AFSError) as e:
        decide_approval(client, "r1", "approve-change", "approved")
    assert "Only netops" in str(e.value)


def test_unknown_approval_names_the_ones_reached():
    client = FakeApprovals([gate("waiting")])
    with pytest.raises(AFSError) as e:
        decide_approval(client, "r1", "other", "approved")
    assert "approve-change" in str(e.value) and e.value.status == 404


# AFS-446: an approval waiting since before the 2.0 upgrade reads its evidence anew ("current").
def test_an_upgraded_approval_needs_the_evidence_version_reviewed():
    upgraded = gate("waiting", evidence={"state": "current", "version": "v7"})
    client = FakeApprovals([upgraded])
    for check_mode in (True, False):
        with pytest.raises(AFSError) as e:
            decide_approval(client, "r1", "approve-change", "approved", check_mode=check_mode)
        assert e.value.error == "evidence_required" and "v7" in str(e.value)
    assert client.posted == []
    changed, after = decide_approval(client, "r1", "approve-change", "approved", evidence_version="v7")
    assert changed and client.posted == [("/runs/r1/approvals/01NODE",
                                          {"decision": "approved", "evidenceVersion": "v7"})]


def test_an_evidence_version_that_changed_decides_nothing():
    client = FakeApprovals([gate("waiting", evidence={"state": "kept", "version": "v8"})])
    for check_mode in (True, False):
        with pytest.raises(AFSError) as e:
            decide_approval(client, "r1", "approve-change", "approved", check_mode=check_mode,
                            evidence_version="v7")
        assert e.value.error == "evidence_changed" and e.value.status == 409
    assert client.posted == []
    # Kept evidence without a version given: decided as before.
    assert decide_approval(client, "r1", "approve-change", "approved")[0]


def test_check_mode_decides_nothing():
    client = FakeApprovals([gate("waiting")])
    changed, after = decide_approval(client, "r1", "approve-change", "rejected", check_mode=True)
    assert changed and after["status"] == "rejected" and client.posted == []


class FakeView(object):
    """A client with one ended run and its view."""

    def __init__(self, summary):
        self.summary = summary

    def run_view(self, run_id):
        return {"summary": self.summary}

    def run_approvals(self, run_id):
        return []

    def run_url(self, run_id):
        return URL + "/runs/" + run_id


def test_run_result_gives_the_outputs_per_host():
    view = FakeView({"hosts": ["r1", "r2"], "outcome": {}, "unreachable": [],
                     "outputs": {"r1": {"backup_file": "/b/r1.cfg"}}})
    out = run_result(view, {"id": "x1", "number": 3, "state": "succeeded"})
    assert out["outputs"] == {"r1": {"backup_file": "/b/r1.cfg"}}
    # A flow that gives nothing back, or a run not looked at closely: none.
    assert run_result(FakeView({"hosts": []}), {"id": "x2", "state": "succeeded"})["outputs"] == {}
    assert run_result(view, {"id": "x3", "state": "queued"}, with_view=False)["outputs"] == {}


# --- check mode on a server that is not set up yet


class Ended(Exception):
    pass


class FakeModule(object):
    def __init__(self, check_mode=True, state="present"):
        self.check_mode = check_mode
        self.params = dict(state=state)
        self.warnings = []

    def warn(self, text):
        self.warnings.append(text)

    def exit_json(self, **result):
        raise Ended(dict(result, failed=False))

    def fail_json(self, **result):
        raise Ended(dict(result, failed=True))


def refused(module, error):
    with pytest.raises(Ended) as e:
        end_refused(module, error, "credential")
    return e.value.args[0]


def missing(calls):
    calls["answers"].append((404, {"error": "not_found", "message": "no such workspace"}))
    with pytest.raises(AFSError) as e:
        client().need_workspace("network")
    return e.value


def test_check_mode_goes_on_without_what_an_earlier_task_would_make(calls):
    module = FakeModule()
    result = refused(module, missing(calls))
    assert (result["failed"], result["changed"], result["credential"]) == (False, True, None)
    assert "There is no workspace network" in module.warnings[0]
    assert "There is no workspace network" in result["diff"]["after"]["state"]


@pytest.mark.parametrize("module", [FakeModule(check_mode=False), FakeModule(state="absent")])
def test_a_missing_workspace_fails_otherwise(calls, module):
    result = refused(module, missing(calls))
    assert (result["failed"], result["status"], module.warnings) == (True, 404, [])


def test_check_mode_fails_on_other_refusals():
    result = refused(FakeModule(), AFSError("no", status=403, error="forbidden"))
    assert (result["failed"], result["error"]) == (True, "forbidden")
