"""The Live boundary, with local tools and an in-process HTTP double."""

import json
from threading import Event, Thread
from unittest.mock import Mock

import pytest

from agent_lab import live_run as live
from agent_lab import openai_live, tools
from agent_lab.mock import MockLLM, _insufficient
from agent_lab.tablet_runs import Runs

MARKER = "unit-test-hidden"


@pytest.fixture(autouse=True)
def wire(monkeypatch):
    conn = Mock()
    monkeypatch.setattr(openai_live.http.client, "HTTPSConnection", conn)
    conn.return_value.getresponse.return_value.status = 200
    conn.return_value.getresponse.return_value.read.return_value = json.dumps(
        _insufficient()
    ).encode()
    return conn


def start(runs, body, path="/starts", owner="A"):
    return runs.request(owner, "POST", path, body)


def test_live_disabled_by_default_even_with_env(monkeypatch, wire):
    monkeypatch.setenv("OPENAI_API_KEY", MARKER)
    with Runs(None) as runs:
        assert runs.live is None
        assert start(runs, live.approved("step"))[0] == 403
    wire.assert_not_called()


def test_one_owner_one_start_one_configuration(wire):
    config = live.approved("step")
    with Runs(None, live_key=MARKER) as runs:
        assert runs.live == live.OFFER and MARKER not in str(runs.live)
        for delta in (
            {"consent": 1},
            {"consent": False},
            {"model": "custom"},
            {"scenario": "late"},
            {"source_revision": "other"},
            {"fixture": "secret"},
            {"prompt": "input"},
            {"pace": "fast"},
        ):
            assert start(runs, config | delta)[0] == 400
        assert start(runs, {k: v for k, v in config.items() if k != "consent"})[0] == 400
        code, ticket = start(runs, config)
        assert code == 200
        assert start(runs, ticket, "/runs", "B")[0] == 410
        for delta in ({"consent": 1}, {"pace": "continuous"}, {"consent": False}):
            assert start(runs, ticket | delta, "/runs")[0] == 409
        code, receipt = start(runs, ticket, "/runs")
        assert code == 202
        rid = receipt["run_id"]
        assert runs.request("B", "GET", "/runs/" + rid, None)[0] == 404
        assert start(runs, ticket, "/runs") == (code, receipt)
        assert len(runs.runs) == 1
        ctl = runs.runs[rid].controller
        assert ctl.inspect()["phase"] == "waiting"
        ctl.command("cancel", "cancel", 0)
        assert ctl._model._key is None
    wire.assert_not_called()


def test_unverified_sources_block_before_registration(monkeypatch, wire, tmp_path):
    monkeypatch.setattr(tools, "PROJECT", tmp_path)
    with Runs(None, live_key=MARKER) as runs:
        ticket = start(runs, live.approved("continuous"))[1]
        assert start(runs, ticket, "/runs")[0] == 403 and not runs.runs
    wire.assert_not_called()


def test_approval_checked_at_handoff(wire):
    spec = live.approved("step")
    ctl, tel, adapter = live.prepare(spec, MARKER)
    spec["consent"] = False
    ctl.command("a", "next", 0)
    assert not adapter.external_requests and ctl.status()["stop_reason"] == "model_error"
    assert adapter._key is None
    wire.return_value.request.assert_not_called()
    tel.close()


def test_real_controller_five_requests_sanitized_in_both_exports(wire):
    transport = wire.return_value

    def read(limit):
        body = transport.request.call_args.args[2]
        assert MARKER.encode() not in body
        reply = MockLLM().complete(body, timeout=1)
        return json.dumps(
            {
                **reply,
                "model": "gpt-5.4-mini-2026-03-17",
                "id": MARKER,
                "usage": {
                    "prompt_tokens": 1600,
                    "completion_tokens": 30,
                    "prompt_tokens_details": {"cached_tokens": 0},
                },
            }
        ).encode()

    transport.getresponse.return_value.read.side_effect = read
    from importlib.util import find_spec

    enable_export = bool(find_spec("grpc") and find_spec("opentelemetry.proto"))
    record = live.measure(MARKER, otlp=enable_export)
    assert record["grade"]["label"] == "correct"
    assert record["state"]["external_requests"] == transport.request.call_count == 5
    assert record["state"]["message_count"] == 11
    assert MARKER not in str(record)
    for raw in record.get("otlp", []):
        payload = bytes.fromhex(raw)
        assert MARKER.encode() not in payload and b"call_001" not in payload
    spans = record["snapshot"]["spans"]
    models = [s for s in spans if s["kind"] == "CLIENT"]
    assert [m["attributes"]["lab.message_count"] for m in models] == [2, 4, 6, 8, 10]
    assert all(m["attributes"]["gen_ai.usage.cache_read.input_tokens"] == 0 for m in models)
    assert all("gen_ai.tool.call.id" not in s["attributes"] for s in spans)


@pytest.mark.parametrize(
    "usage",
    [
        {},
        {
            "prompt_tokens": True,
            "completion_tokens": -1,
            "prompt_tokens_details": {"cached_tokens": 0},
        },
        {"prompt_tokens": 1, "prompt_tokens_details": {"cached_tokens": 2}},
        {"prompt_tokens": 1, "prompt_tokens_details": {"cached_tokens": False}},
    ],
)
def test_missing_or_invalid_cache_not_reported_as_zero(usage, wire):
    wire.return_value.getresponse.return_value.read.return_value = json.dumps(
        {"model": MARKER, "usage": usage, "choices": []}
    ).encode()
    r = live.measure(MARKER)
    assert r["state"]["stop_reason"] == "invalid_response"
    attrs = r["snapshot"]["spans"][0]["attributes"]
    assert "gen_ai.usage.cache_read.input_tokens" not in attrs
    assert "gen_ai.usage.output_tokens" not in attrs
    assert ("gen_ai.usage.input_tokens" in attrs) == (type(usage.get("prompt_tokens")) is int)
    assert MARKER not in str(r)


def test_cancel_during_request_keeps_metering_without_adoption(wire):
    called, resume = Event(), Event()

    def read(limit):
        called.set()
        assert resume.wait(5)
        return json.dumps(
            {**_insufficient(), "usage": {"prompt_tokens": 12, "completion_tokens": 7}}
        ).encode()

    wire.return_value.getresponse.return_value.read.side_effect = read
    ctl, tel, adapter = live.prepare(live.approved("continuous"), MARKER)
    thread = Thread(target=ctl.command, args=("one", "continue", 0))
    thread.start()
    assert called.wait(5)
    assert ctl.inspect()["external_requests"] == 1
    ctl.command("cancel", "cancel", 0)
    resume.set()
    thread.join(5)
    assert not thread.is_alive()
    assert adapter._key is None
    assert ctl.status()["stop_reason"] == "user_cancelled" and ctl.status()["report"] is None
    assert tel.snapshot()["spans"][0]["attributes"]["gen_ai.usage.input_tokens"] == 12
    tel.close()


@pytest.mark.parametrize("interruption", ["connect_failure", "cancel", "deadline"])
def test_connection_is_not_a_dispatch(wire, interruption):
    now = [0]
    ctl, tel, model = live.prepare(live.approved("continuous"), MARKER, clock=lambda: now[0])
    conn = wire.return_value
    connected = False

    def connect():
        nonlocal connected
        if interruption == "connect_failure":
            raise OSError(MARKER)
        if interruption == "cancel":
            ctl.command("stop", "cancel", 0)
        if interruption == "deadline":
            now[0] += 121
        connected = True

    # http.client starts a connection inside request() if none was opened explicitly.
    conn.connect.side_effect = connect
    conn.request.side_effect = lambda *args: None if connected else connect()
    ctl.command("start", "continue", 0)
    assert model.external_requests == 0
    conn.request.assert_not_called()
    conn.close.assert_called_once()
    assert (
        ctl.status()["stop_reason"]
        == {
            "connect_failure": "model_error",
            "cancel": "user_cancelled",
            "deadline": "deadline_exceeded",
        }[interruption]
    )
    assert MARKER not in str(ctl.inspect())
    tel.close()


def test_lower_budget_stops_before_second_request(wire):
    from agent_lab.mock import _call

    wire.return_value.getresponse.return_value.read.return_value = json.dumps(
        _call(1, "read_spec", name="review_wait_time")
    ).encode()
    record = live.measure(MARKER, max_requests=1)
    assert record["state"]["stop_reason"] == "request_limit"
    assert record["state"]["external_requests"] == 1
    assert wire.return_value.request.call_count == 1
