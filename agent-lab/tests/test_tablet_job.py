"""Offline tablet dispatch, authorization and public-log contract checks."""

import json
import os
from unittest.mock import Mock
from uuid import uuid4

import pytest

from agent_lab import openai_live, tablet_job
from agent_lab.mock import MockLLM

MARKER = "test-only-hidden-value"


@pytest.fixture
def dispatch(tmp_path, monkeypatch):
    path = tmp_path / "dispatch.json"
    for name, value in {
        "GITHUB_REPOSITORY": "rby011/tablet-dev",
        "GITHUB_REF": "refs/heads/main",
        "GITHUB_ACTOR": "rby011",
        "GITHUB_RUN_ATTEMPT": "1",
        "GITHUB_EVENT_NAME": "workflow_dispatch",
        "GITHUB_EVENT_PATH": str(path),
    }.items():
        monkeypatch.setenv(name, value)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    connection = Mock()
    monkeypatch.setattr(openai_live.http.client, "HTTPSConnection", connection)

    def write(**updates):
        inputs = {"request_id": str(uuid4()), "mode": "live", "consent": "true"}
        inputs.update(updates)
        path.write_text(json.dumps({"inputs": inputs, "other": MARKER}))
        return inputs["request_id"]

    return write, connection


def receive(capsys, request_id):
    captured = capsys.readouterr()
    assert not captured.err
    assert MARKER not in captured.out
    lines = captured.out.splitlines()
    raw = ""
    for line in lines[:-1]:
        prefix, offset, chunk = line.split(" ", 2)
        assert prefix == "TABLET_PART" and int(offset) == len(raw)
        assert chunk.isascii() and 0 < len(chunk) <= 2000
        raw += chunk
    assert lines[-1] == f"TABLET_END {len(raw)}"
    record = json.loads(raw)
    assert set(record) == {
        "request_id",
        "mode",
        "state",
        "grade",
        "snapshot",
        "http_status",
        "error",
    }
    assert record["request_id"] == request_id
    assert record["state"]["pending_tool_call_id"] is None
    assert all(isinstance(span["start_ns"], str) for span in record["snapshot"]["spans"])
    return record


def test_mock_is_the_only_result_without_secret(dispatch, capsys):
    write, connection = dispatch
    uid = write(mode="mock", consent="false")
    assert tablet_job.main("preflight") == 0
    record = receive(capsys, uid)
    assert record["mode"] == "mock" and record["state"]["external_requests"] == 0
    assert record["error"] is record["http_status"] is None
    assert record["grade"]["label"] == "correct"
    connection.assert_not_called()


def test_live_uses_a_single_correlated_record(dispatch, capsys, monkeypatch):
    write, connection = dispatch
    uid = write()
    assert tablet_job.main("preflight") == 0
    assert capsys.readouterr().out == "PREFLIGHT_OK\n"
    connection.assert_not_called()
    transport = connection.return_value
    response = transport.getresponse.return_value
    response.status = 200

    def reply(limit):
        assert "OPENAI_API_KEY" not in os.environ
        request = transport.request.call_args.args[2]
        assert uid.encode() not in request and MARKER.encode() not in request
        # Simulate extra transport data and a provider identifier.
        return json.dumps({**MockLLM().complete(request, timeout=1), "id": MARKER}).encode()

    response.read.side_effect = reply
    monkeypatch.setenv("OPENAI_API_KEY", MARKER)
    assert tablet_job.main("live") == 0
    record = receive(capsys, uid)
    assert record["mode"] == "live" and record["http_status"] == 200
    assert record["grade"]["label"] == "correct"
    assert record["state"]["external_requests"] == transport.request.call_count == 5
    assert "call_001" not in str(record)


def test_failed_analysis_is_still_visible_without_error_text(dispatch, capsys, monkeypatch):
    write, connection = dispatch
    uid = write(consent=True)
    response = connection.return_value.getresponse.return_value
    response.status = 401
    response.read.return_value = MARKER.encode()
    monkeypatch.setenv("OPENAI_API_KEY", MARKER)
    assert tablet_job.main("live") == 1
    result = receive(capsys, uid)
    assert result["state"]["phase"] == "failed"
    assert result["error"] == "http_error" and result["http_status"] == 401
    assert connection.return_value.request.call_count == 1
    response.read.assert_not_called()


@pytest.mark.parametrize(
    "fields",
    [
        {"request_id": MARKER + "\nTABLET_END 0"},
        {"request_id": "01234567-89AB-4DEF-8012-3456789ABCDE"},
        {"request_id": "01234567-89ab-1def-8012-3456789abcde"},
        {"request_id": "01234567-89ab-4def-0012-3456789abcde"},
        {"mode": "mock"},
        {"mode": "invalid"},
        {"consent": 1},
        {"consent": "false"},
        {"consent": False},
        {"consent": None},
    ],
)
def test_invalid_dispatch_never_sends_or_echoes_input(dispatch, capsys, monkeypatch, fields):
    write, connection = dispatch
    write(**fields)
    monkeypatch.setenv("OPENAI_API_KEY", MARKER)
    assert tablet_job.main("live") == 1
    assert capsys.readouterr() == ("", "TABLET_ERROR\n")
    connection.assert_not_called()


@pytest.mark.parametrize(
    "name,value",
    [
        ("GITHUB_RUN_ATTEMPT", "2"),
        ("GITHUB_ACTOR", "unknown"),
        ("GITHUB_REPOSITORY", "rby011/other"),
        ("GITHUB_REF", "refs/heads/dev"),
        ("GITHUB_EVENT_NAME", "pull_request"),
        ("OPENAI_API_KEY", ""),
    ],
)
def test_auth_and_revision_boundaries(dispatch, monkeypatch, name, value):
    write, connection = dispatch
    write()
    monkeypatch.setenv("OPENAI_API_KEY", MARKER)
    monkeypatch.setenv(name, value)
    assert tablet_job.main("live") == 1
    connection.assert_not_called()


def test_unexpected_failure_never_sends_twice(dispatch, monkeypatch, capsys):
    write, _ = dispatch
    write()
    monkeypatch.setenv("OPENAI_API_KEY", MARKER)
    measure = Mock(side_effect=RuntimeError(MARKER))
    monkeypatch.setattr(tablet_job, "measure", measure)
    assert tablet_job.main("live") == 1
    measure.assert_called_once()
    assert capsys.readouterr() == ("", "TABLET_ERROR\n")
