"""Exercise the new controllers and HTTP surface with the real SDK, no paid provider."""
import json
import subprocess
import time
from copy import deepcopy
from http.client import HTTPConnection
from threading import Event, Thread
from urllib.parse import urlencode

import pytest

from agent_lab import codespace_run as runs
from agent_lab.codespace import server
from agent_lab.codespace_store import _expected_log, _expected_span


@pytest.fixture(autouse=True)
def receipt(tmp_path, monkeypatch):
    path = tmp_path / "test-receipt.json"
    path.write_text(json.dumps({"digests": runs.tools.DIGESTS, "comparison": [3, 30, 24]}))
    monkeypatch.setattr(runs, "RECEIPT", path)


class MemoryStore:
    def __init__(self):
        self.history_by_id = {}
        self.rows = {}
        self.fail = False
        self.up = True

    def ping(self):
        if not self.up:
            raise RuntimeError("sensitive server information")

    def export(self, spans, logs):
        if self.fail:
            raise RuntimeError("sensitive transport failure")
        (source,) = spans
        span = _expected_span(source)
        key = (span["trace_id"], span["span_id"])
        assert key not in self.rows
        self.rows[key] = runs._plain(dict(span=span, logs=[_expected_log(log) for log in logs]))

    def read(self, trace_id, span_id):
        return self.rows[(trace_id, span_id)]

    def history(self, run_id=None):
        if run_id:
            return self.history_by_id.get(run_id)
        return [dict(run_id=r) for r in self.history_by_id]

    def persist(self, state):
        self.history_by_id[state["run_id"]] = deepcopy(state)


def wait(lab, condition=lambda s: s["phase"] != "running"):
    start = time.monotonic()
    while time.monotonic() - start < 12:
        state = lab.snapshot()
        if condition(state):
            return state
        time.sleep(.01)
    pytest.fail("worker did not complete")


@pytest.mark.parametrize("agent,count,n_spans,n_logs", [("A", 5, 11, 6), ("B", 6, 12, 6)])
@pytest.mark.parametrize("fixture", [False, True])
def test_step_order_and_mongo_receipts(monkeypatch, agent, count, n_spans, n_logs, fixture):
    monkeypatch.setenv("OPENAI_API_KEY", "MUST_NOT_ESCAPE")
    if fixture:
        monkeypatch.setattr(runs.tools._sandbox, "run_assertion", lambda *a, **kw: pytest.fail())
    lab = runs.Lab(MemoryStore(), fixture, 0)
    lab.start(agent)
    state = wait(lab)
    assert state["phase"] == "completed" and state["storage"] == "verified"
    assert state == lab.store.history(state["run_id"])
    assert len(lab.store.rows) == n_spans
    assert sum(len(doc["logs"]) for doc in lab.store.rows.values()) == n_logs
    steps = state["steps"]
    models = [s for s in steps if s["kind"] == "model"]
    assert [m["messages"] for m in models] == list(range(2, count * 2 + 1, 2))
    assert models[3 if agent == "A" else 4]["evidence"] == ["E01", "E02", "E03"]
    assert all(s["status"] == "verified" for s in steps)
    decisions = [s for s in steps if s["kind"] == "decision"]
    root = next(s for s in steps if s["kind"] == "root")
    assert all(s["span_id"] == root["span_id"] for s in decisions)
    assert [s["event"] for s in decisions] == root["span"]["events"]
    assert root["span"]["attributes"]["lab.external_requests"] == 0
    assert isinstance(root["span"]["end_ns"], str)
    test = next(s for s in steps if s["name"] in ("run_test", "run_tests"))
    assert test["span"]["attributes"]["lab.test.source"] == (
        "build_pytest" if fixture else "isolated_pytest"
    )
    assert "MUST_NOT_ESCAPE" not in json.dumps(state)
    assert all("messages" not in log for log in root["logs"])


def test_read_live_and_drop_without_reexecution(monkeypatch):
    lab = runs.Lab(MemoryStore(), True, 0)
    proceed, entered = Event(), Event()
    original = runs._GuidedFixture.execute_once

    def block(self, name, *args, **kwargs):
        if name == "read_spec":
            entered.set()
            assert proceed.wait(5)
        return original(self, name, *args, **kwargs)

    monkeypatch.setattr(runs._GuidedFixture, "execute_once", block)
    try:
        lab.start("A")
        assert entered.wait(5)
        assert lab.start("B") is None
        state = wait(lab, lambda s: s["steps"][0]["status"] == "verified")
        assert state["phase"] == "running"
        assert state["steps"][1]["status"] == "pending"  # decision on the open root
        assert state["steps"][-1]["name"] == "read_spec"
        assert state["steps"][-1]["status"] == "running"
        lab.store.fail = True
    finally:
        proceed.set()
    done = wait(lab)
    assert done["phase"] == "completed" and done["storage"] == "failed"
    assert done["steps"][1]["status"] == "failed"
    assert done["steps"][0]["status"] == "verified"
    assert len([x for x in done["steps"] if x["kind"] == "model"]) == 5
    assert "sensitive" not in json.dumps(done)


def test_only_permission_denial_selects_fixture(monkeypatch):
    for code, stderr, expected in ((0, b"", False), (1, b"Operation not permitted", True)):
        monkeypatch.setattr(subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(
            [], code, stderr=stderr
        ))
        assert runs.requires_fixture() is expected
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(
        [], 1, stderr=b"unexpected error"
    ))
    with pytest.raises(RuntimeError):
        runs.requires_fixture()


def test_forwarded_origin_receipt_and_history(monkeypatch):
    monkeypatch.setenv("CODESPACE_NAME", "test-abc")
    monkeypatch.setenv("GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN", "app.github.dev")
    lab = runs.Lab(MemoryStore(), True, 0)
    with server(lab, 0) as httpd:
        host = f"test-abc-{httpd.server_port}.app.github.dev"
        headers = {"Host": host, "Origin": "https://" + host, "Content-Type": "application/json",
                   "X-Lab-Request": "run", "Sec-Fetch-Site": "same-origin"}
        worker = Thread(target=httpd.serve_forever, daemon=True)
        worker.start()

        def http(path, data=None, override=None):
            conn = HTTPConnection("127.0.0.1", httpd.server_port, timeout=5)
            try:
                conn.request("POST" if data else "GET", path, data, {**headers, **(override or {})})
                res = conn.getresponse()
                assert res.getheader("Cache-Control") == "no-store"
                assert res.getheader("Access-Control-Allow-Origin") is None
                return res.status, res.read()
            finally:
                conn.close()

        try:
            assert http("/healthz")[0] == 200
            assert b"codespace.mjs" in http("/")[1]
            assert http("/../.env")[0] == 404
            assert http("/api/state", override={"Host": "attacker"})[0] == 403
            valid = '{"agent":"A"}'
            local = f"localhost:{httpd.server_port}"
            forwarded = {"Host": local, "Origin": f"https://{local}"}
            for override in ({"Origin": "https://sibling.app.github.dev"}, {"X-Lab-Request": ""},
                             {"Host": local, "Origin": "https://localhost:99999"},
                             {**forwarded, "Sec-Fetch-Site": "cross-site"},
                             {"Sec-Fetch-Site": "cross-site"}):
                assert http("/api/run", valid, override)[0] == 403
            for invalid in ('{"agent":"A","mode":"live"}', '{"agent":"C"}', 'bad'):
                assert http("/api/run", invalid)[0] == 400
            lab.store.up = False
            status, payload = http("/api/run", valid)
            assert status == 503 and b"sensitive" not in payload
            assert lab.snapshot()["phase"] == "idle"
            lab.store.up = True
            assert http("/api/run", valid, forwarded)[0] == 202
            state = wait(lab)
            row = state["steps"][-1]
            params = dict(run_id=state["run_id"], trace_id=row["trace_id"], span_id=row["span_id"])
            route = "/api/document?" + urlencode(params)
            assert http(route)[0] == 200
            assert http(route + "&run_id=")[0] == 400
            assert http("/api/document?" + urlencode(dict(params, run_id="a" * 32)))[0] == 404
            assert http("/api/run", '{"agent":"B"}')[0] == 202
            wait(lab)
            assert http(route)[0] == 200
            assert len(json.loads(http("/api/history")[1])) == 2
            assert json.loads(http("/api/history/" + state["run_id"])[1]) == state
        finally:
            httpd.shutdown()
            worker.join(5)


@pytest.mark.parametrize("agent,expected", [("A", 5), ("B", 6)])
def test_provider_consent_once_no_credentials_in_records(agent, expected, monkeypatch):
    from unittest.mock import Mock
    from agent_lab import openai_live

    # Exercise the actual controller, TLS adapter and usage parser. Replace only the socket.
    wire = Mock()
    monkeypatch.setattr(openai_live.http.client, "HTTPSConnection", wire)
    conn = wire.return_value
    response = conn.getresponse.return_value
    response.status = 200
    recorded = runs.Controller(tools=runs._GuidedFixture(), trace=True)
    recorded.command("one", "continue", 0)
    replies = iter(t["response"] for t in recorded.trace)

    def answer(limit):
        _, endpoint, request, headers = conn.request.call_args.args
        assert endpoint == "/v1/chat/completions"
        assert headers["Authorization"] == "Bearer test-key"
        assert "test-key" not in request.decode()
        output = next(replies) if agent == "A" else runs.autonomous.mock(request)
        return json.dumps(dict(output, usage={"prompt_tokens": 80, "completion_tokens": 20})).encode()

    response.read.side_effect = answer
    lab = runs.Lab(MemoryStore(), True, 0, key="test-key")
    lab.store.reserve_live = Mock(return_value=True)
    nonce = lab.view()["nonce"]
    for value in (1, None, False):
        with pytest.raises(PermissionError):
            lab.start(agent, mode="live", nonce=nonce, consent=value)
    with pytest.raises(PermissionError):
        lab.start(agent, mode="live", nonce="stale", consent=True)
    lab.store.reserve_live.assert_not_called()
    wire.assert_not_called()
    lab.start(agent, mode="live", nonce=nonce, consent=True)
    state = wait(lab)
    assert state["phase"] == "completed" and state["storage"] == "verified"
    assert state["steps"][0]["span"]["attributes"]["gen_ai.usage.input_tokens"] == 80
    assert state["steps"][0]["span"]["kind"] == "CLIENT"
    assert state["mode"] == "live" and conn.request.call_count == expected
    with pytest.raises(PermissionError):
        lab.start(agent, mode="live", nonce=nonce, consent=True)
    assert "test-key" not in str(lab.view()) and nonce not in str(lab.store.history_by_id)
    lab.store.reserve_live.assert_called_once()
    lab.store.reserve_live.return_value = False
    with pytest.raises(runs.DailyLimit):
        lab.start(agent, mode="live", nonce=lab.view()["nonce"], consent=True)
    assert conn.request.call_count == expected


def test_bad_build_observation_and_missing_key_fail_closed(monkeypatch):
    lab = runs.Lab(MemoryStore(), True, 0)
    with pytest.raises(PermissionError):
        lab.start("A", mode="live", nonce=None, consent=True)
    runs.RECEIPT.write_text('{"digests":{}, "comparison":[3,30,24]}')
    lab.start("A")
    assert wait(lab)["phase"] == "failed"
    assert not any(s["kind"] == "evaluation" for s in lab.snapshot()["steps"])
